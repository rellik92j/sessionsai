// Checks that the permission button decides what Copilot CLI asks about in a chat, against a real `copilot`: for a session
// that has a permission mode of its own, and one that has none (docs/dev/copilot-chat.md, "The session's permission mode").
//
//   npx tsc -p . && node scripts/check-copilot-permissions.mjs [--keep]
//   … --session <id> --home <COPILOT_HOME> --cwd <folder> [--mode allow-all|assisted|manual]
//
// It drives the extension's own CopilotChat (out/copilotChat.js) with throwaway folders and a stand-in model on localhost,
// so it sends nothing to a real model and leaves the user's Copilot CLI folder alone. It takes a minute or two. Exits 1
// when a tool call ran, asked or was declined where it should not. --keep leaves the folder. One "authentication changed"
// or "GitHub CLI token lookup timed out" error on a busy machine is Copilot CLI's login lookup being late: run it again.
// The second form checks one session made by hand, in a scratch home: one whose mode was set in the terminal, say.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'out');
if (!existsSync(path.join(out, 'copilotChat.js'))) {
  console.error('No out/copilotChat.js. Run `npx tsc -p .` first.');
  process.exit(1);
}
const { CopilotChat } = createRequire(import.meta.url)(path.join(out, 'copilotChat.js'));
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
// Under the home folder, as Copilot CLI counts the Temp folder as inside every session's.
const root = mkdtempSync(path.join(os.homedir(), '.check-copilot-permissions-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** An OpenAI-shaped model that creates the file named in the last message (`create <path>`), and else says ok. */
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const asked = JSON.parse(body || '{}');
    const last = asked.messages?.at(-1);
    const said = typeof last?.content === 'string' ? last.content : (last?.content ?? []).map((c) => c.text ?? '').join('\n');
    const file = last?.role === 'user' ? /^create (.+)$/m.exec(said)?.[1].trim() : undefined;
    const chunk = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (file && asked.tools?.some((t) => t.function?.name === 'create')) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `c${Date.now()}`, type: 'function', function: { name: 'create', arguments: JSON.stringify({ path: file, file_text: 'hi\n' }) } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ role: 'assistant', content: 'ok' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const MODEL = {
  model: 'standin/standin-model',
  inference: {
    providers: [{ name: 'standin', type: 'openai', wireApi: 'completions', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'x' }],
    models: [{ id: 'standin-model', provider: 'standin', maxPromptTokens: 100_000, maxOutputTokens: 4_000 }],
  },
};

const makeWorld = (name) => {
  const w = { repo: path.join(root, name, 'repo'), home: path.join(root, name, 'home') };
  for (const dir of Object.values(w)) mkdirSync(dir, { recursive: true });
  return w;
};
const envOf = (w) => {
  const user = path.join(root, 'user');
  mkdirSync(user, { recursive: true });
  const env = {
    ...process.env,
    COPILOT_HOME: w.home,
    COPILOT_CACHE_HOME: path.join(root, 'cache'),
    HOME: user,
    USERPROFILE: user,
  };
  delete env.COPILOT_ALLOW_ALL;
  return env;
};

// Copilot CLI unpacks itself into the scratch cache at its first start, which can take longer than a chat waits for one.
execFileSync('copilot', ['help', 'config'], { cwd: root, env: envOf(makeWorld('unpack')), stdio: 'ignore', windowsHide: true });

/** A chat on `sessionId` (undefined for a new session) with the permission button on `mode`. */
function open(w, sessionId, mode) {
  const env = envOf(w);
  const st = { id: sessionId, idle: 0, log: [], unsent: [], notes: [] };
  const chat = new CopilotChat({
    sessionId,
    mode,
    runtime: true,
    env,
    launch: () => ({ exe: 'copilot', cwd: w.repo }),
    onSessionId: (id) => (st.id = id),
    askTrust: () => Promise.resolve('no'),
    onChange: () => undefined,
    onUnsent: (texts) => st.unsent.push(...texts),
    log: (line) => st.log.push(line),
    spawn: (exe, args, cwd) => {
      const child = (st.child = spawn(exe, args, { cwd, env, stdio: 'pipe', windowsHide: true }));
      const write = child.stdin.write.bind(child.stdin);
      // The two requests that open a session get the stand-in model; the rest goes as the chat wrote it.
      child.stdin.write = (data, ...rest) => {
        const text = String(data);
        const at = text.indexOf('\r\n\r\n');
        if (at < 0 || !/"session\.(create|resume)"/.test(text)) return write(data, ...rest);
        const message = JSON.parse(text.slice(at + 4));
        const body = JSON.stringify({ ...message, params: { ...message.params, ...MODEL } });
        return write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, ...rest);
      };
      child.stdout.on('data', (d) => {
        if (String(d).includes('"session.idle"')) st.idle++;
      });
      return child;
    },
  });
  return {
    st,
    /** A request of this script's own to the chat's runtime. */
    request: (name, params = {}) => chat.proc.rt.request(`session.permissions.${name}`, { sessionId: st.id, ...params }),
    setMode: (m) => chat.setMode(m),
    /** What came of a message, any card allowed: `asked`, `ran unasked` or `declined`. */
    async say(text, file) {
      const before = st.idle;
      let asked = false;
      chat.send(text);
      for (const start = Date.now(); st.idle === before && !st.unsent.length; await wait(50)) {
        const card = chat.live.pendingPermissions()[0];
        if (card) {
          asked = !existsSync(file);
          chat.answer(card.requestId, true);
        }
        if (Date.now() - start > 60_000) throw new Error(`no answer in a minute; the log ends ${st.log.slice(-4).join(' | ')}`);
      }
      st.notes.push(...chat.live.pieces.filter((p) => p.kind === 'notice' && !/^Declined /.test(p.text)).map((p) => p.text));
      await wait(200);
      if (st.unsent.length) throw new Error(`"${st.unsent.splice(0).join('", "')}" was not sent: ${st.notes.at(-1)}`);
      const there = !!file && existsSync(file);
      if (file) rmSync(file, { force: true });
      return asked ? (there ? 'asked' : 'asked, and the file is not there') : there ? 'ran unasked' : 'declined';
    },
    async end() {
      await chat.end();
    },
  };
}

let wrong = 0;
const check = (what, got, want) => {
  const ok = got === want;
  if (!ok) wrong++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${got}${ok ? '' : ` (expected ${want})`}`);
};
/** The records of the session's mode in its log. */
const modeRecords = (w, id) =>
  readFileSync(path.join(w.home, 'session-state', id, 'events.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.includes('"session.permissions_changed"'))
    .map((l) => JSON.stringify(JSON.parse(l).data));

/** Goes through the button's modes in a chat on the session `id`, whose own mode is `mode`. */
async function checkSession(name, w, id, mode) {
  const inside = path.join(w.repo, 'inside.txt');
  const outside = path.join(root, 'outside.txt');
  const records = modeRecords(w, id).join(' ');
  if (mode !== 'manual') console.log(`     ${name}: the record is ${records}`);
  const chat = open(w, id, 'ask');
  try {
    check(`${name}, Ask me, a file in the folder`, await chat.say(`create ${inside}`, inside), 'asked');
    check(`${name}, Ask me, a file outside it`, await chat.say(`create ${outside}`, outside), 'asked');
    check(`${name}: the runtime's mode`, (await chat.request('getMode')).mode, 'manual');
    for (const [button, wantInside] of [['read', 'declined'], ['edits', 'ran unasked'], ['all', 'ran unasked']]) {
      chat.setMode(button);
      check(`${name}, ${button}, a file in the folder`, await chat.say(`create ${inside}`, inside), wantInside);
      check(`${name}, ${button}, a file outside it`, await chat.say(`create ${outside}`, outside), 'declined');
    }
    check(`${name}: notes in the tab`, chat.st.notes.filter((n) => /^In the terminal, /.test(n)).length, mode === 'manual' ? 0 : 1);
    chat.st.notes.forEach((n) => console.log(`     ${n}`));
  } finally {
    await chat.end();
  }
  check(`${name}: the log's records of the mode stay as they were`, modeRecords(w, id).join(' '), records);
}

if (arg('--session')) {
  await checkSession('the session given', { repo: path.resolve(arg('--cwd')), home: path.resolve(arg('--home')) }, arg('--session'), arg('--mode') ?? 'allow-all');
} else {
  for (const mode of ['allow-all', 'assisted', 'manual']) {
    let chat;
    try {
      const w = makeWorld(mode);
      chat = open(w, undefined, 'ask');
      await chat.say('hello');
      if (mode !== 'manual') await chat.request('setMode', { mode });
      await chat.end();
      const id = chat.st.id;
      await checkSession(mode, w, id, mode);
      // As a terminal's resume of it: the session's own mode is still there.
      chat = open(w, id, 'ask');
      await chat.say('hello');
      const own = /^Permission mode: (\S+) in the session/m.exec(chat.st.log.join('\n'))?.[1] ?? 'manual';
      check(`${mode}: the mode it comes back in after that`, own, mode);
      await chat.end();
    } catch (err) {
      check(mode, err.message, 'no error');
      chat?.st.child?.kill();
    }
  }
}
server.close();
if (process.argv.includes('--keep')) console.log(`Kept ${root}`);
else rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(wrong ? `${wrong} wrong` : 'All as expected.');
process.exit(wrong ? 1 : 0);
