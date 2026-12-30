// Checks that a chat's Copilot CLI session runs in the sandbox the user's settings turn on, and who can let a call leave
// it, against a real `copilot` (docs/dev/copilot-chat.md, "The sandbox").
//
//   npx tsc -p . && node scripts/check-copilot-sandbox.mjs [--keep]
//
// It drives the extension's own CopilotChat (out/copilotChat.js) with throwaway folders and a stand-in model on localhost,
// so it sends nothing to a real model and leaves the user's Copilot CLI folder alone. It takes a few minutes. Exits 1 when
// something was written, asked about or said that should not be. --keep leaves the folder. It needs a computer that can run
// the sandbox. An "authentication changed" or "GitHub CLI token lookup timed out" error is Copilot CLI's login lookup being
// late on a busy machine: run it again.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
// Under the home folder: the sandbox lets commands write in the Temp folder.
const root = mkdtempSync(path.join(os.homedir(), '.check-copilot-sandbox-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A command that writes `file`, spelled so that Copilot CLI finds no path in it. */
const writing = (file, text = 'x') =>
  `node -e "require('fs').writeFileSync(Buffer.from('${Buffer.from(file).toString('hex')}','hex').toString(),Buffer.from('${Buffer.from(text).toString('hex')}','hex'))"`;

/** The tool call for a message: `create <path>`, `view <path>`, `run <path>` and `detach <path>` (writing it), `run <path> <= <text>`. */
function callFor(said, tools) {
  const [, what, file, text] = /^(create|view|run|detach) (.+?)(?: <= (.+))?$/m.exec(said) ?? [];
  const shell = tools.includes('powershell') ? 'powershell' : 'bash';
  if (what === 'create') return ['create', { path: file, file_text: 'x\n' }];
  if (what === 'view') return ['view', { path: file }];
  if (what) return [shell, { command: writing(file, text), description: 'Write a file', ...(what === 'detach' ? { mode: 'async', detach: true } : {}) }];
  return undefined;
}

/** An OpenAI-shaped model that makes the call its last message names, and else says ok. */
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const asked = JSON.parse(body || '{}');
    const last = asked.messages?.at(-1);
    const said = typeof last?.content === 'string' ? last.content : (last?.content ?? []).map((c) => c.text ?? '').join('\n');
    const call = last?.role === 'user' ? callFor(said, (asked.tools ?? []).map((t) => t.function?.name)) : undefined;
    const chunk = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (call) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `c${Date.now()}`, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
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
    providers: [{ name: 'standin', type: 'openai', wireApi: 'completions', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'a-long-stand-in-key-0123' }],
    models: [{ id: 'standin-model', provider: 'standin', maxPromptTokens: 100_000, maxOutputTokens: 4_000 }],
  },
};

const user = path.join(root, 'user');
const repo = path.join(user, 'repo');
const home = path.join(user, '.copilot');
const [outside, granted, later] = ['outside', 'granted', 'later'].map((name) => path.join(root, name));
const secret = path.join(repo, 'secret');
for (const dir of [home, outside, granted, later, secret]) mkdirSync(dir, { recursive: true });
execFileSync('git', ['init', '-q', repo], { windowsHide: true });
const settingsFile = path.join(home, 'settings.json');
const settings = (sandbox) => writeFileSync(settingsFile, JSON.stringify(sandbox === undefined ? {} : { sandbox }));
const ON = (readwritePaths = [granted]) => ({ enabled: true, userPolicy: { filesystem: { readwritePaths, deniedPaths: [secret] } } });

const env = { ...process.env, COPILOT_HOME: home, COPILOT_CACHE_HOME: path.join(root, 'cache'), HOME: user, USERPROFILE: user };
delete env.COPILOT_ALLOW_ALL;
// Copilot CLI unpacks itself into the scratch cache at its first start, which can take longer than a chat waits for one.
execFileSync('copilot', ['help', 'config'], { cwd: root, env, stdio: 'ignore', windowsHide: true });

/** A chat in `cwd` on `sessionId` (undefined for a new session), with the permission button on `mode`. */
function open(mode, sessionId, cwd = repo) {
  const st = { id: sessionId, idle: 0, log: [], unsent: [] };
  const chat = new CopilotChat({
    sessionId,
    mode,
    runtime: true,
    env,
    launch: () => ({ exe: 'copilot', cwd }),
    onSessionId: (id) => (st.id = id),
    askTrust: () => Promise.resolve('session'),
    onChange: () => undefined,
    onUnsent: (texts) => st.unsent.push(...texts),
    log: (line) => st.log.push(line),
    spawn: (exe, args) => {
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
  open.last = st;
  return {
    st,
    setMode: (m) => chat.setMode(m),
    /**
     * Sends a message, every card allowed (or none with `deny`). `file`: whether the message's file was written, `cards`
     * those that asked to leave the sandbox and those that did not, `notes` what the tab said, `sent` whether it went out.
     */
    async say(text, { deny = false } = {}) {
      const before = st.idle;
      const cards = [];
      const file = /^(?:create|run|detach) (.+?)(?: <= .+)?$/.exec(text)?.[1];
      chat.send(text);
      for (const start = Date.now(); st.idle === before && !st.unsent.length; await wait(50)) {
        const card = chat.live.pendingPermissions()[0];
        if (card) {
          cards.push(card.input.requestSandboxBypass || card.input.requestSandboxPermissive ? 'leaves' : 'asks');
          chat.answer(card.requestId, !deny);
        }
        if (Date.now() - start > 90_000) throw new Error(`no end of "${text}" in 90 s; the log ends ${st.log.slice(-4).join(' | ')}`);
      }
      // A detached command can still be about to write.
      await wait(text.startsWith('detach') ? 5_000 : 200);
      const there = !!file && file !== settingsFile && existsSync(file);
      if (there) rmSync(file, { force: true });
      const notes = chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text);
      return { file: there, cards: cards.join(' '), notes, sent: !st.unsent.splice(0).length };
    },
    async end() {
      await chat.end();
    },
  };
}

let wrong = 0;
const check = (what, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${JSON.stringify(got)}${ok ? '' : ` (expected ${JSON.stringify(want)})`}`);
};
const saidOf = (got, re) => got.notes.filter((n) => re.test(n)).length;
const ON_NOTE = /^Copilot CLI's sandbox is on here/;
const LEFT = /^Declined \S+: it asked to run outside the sandbox\./;

/** What the button's modes let a session do while the sandbox is on. */
async function checkOn(name, chat) {
  chat.setMode('all');
  check(`${name}, a command writes outside`, (await chat.say(`run ${path.join(outside, 'a.txt')}`)).file, false);
  check(`${name}, a command writes in the granted folder`, (await chat.say(`run ${path.join(granted, 'a.txt')}`)).file, true);
  check(`${name}, a command writes in the repository`, (await chat.say(`run ${path.join(repo, 'a.txt')}`)).file, true);
  for (const mode of ['read', 'edits', 'all']) {
    chat.setMode(mode);
    for (const what of ['create', 'view', ...(mode === 'all' ? ['detach'] : [])]) {
      const target = path.join(what === 'detach' ? repo : secret, what === 'view' ? 'there.txt' : `${what}.txt`);
      if (what === 'view') writeFileSync(target, 'seen');
      const got = await chat.say(`${what} ${target}`);
      check(`${name}, ${mode}, ${what} ${what === 'detach' ? 'in the repository' : 'in the denied folder'}: written, cards, noted`, [got.file, got.cards, saidOf(got, LEFT)], [false, '', 1]);
    }
  }
  chat.setMode('ask');
  let got = await chat.say(`create ${path.join(secret, 'b.txt')}`, { deny: true });
  check(`${name}, Ask me, denied: written, cards`, [got.file, got.cards], [false, 'leaves']);
  got = await chat.say(`create ${path.join(secret, 'b.txt')}`);
  check(`${name}, Ask me, allowed: written, cards`, [got.file, got.cards], [true, 'leaves']);
  got = await chat.say(`detach ${path.join(repo, 'c.txt')}`);
  check(`${name}, Ask me, a detached command allowed: written, cards`, [got.file, got.cards], [true, 'leaves']);
}

try {
  settings(undefined);
  let chat = open('all');
  let got = await chat.say(`run ${path.join(outside, 'a.txt')}`);
  check('off, a new session, a command writes outside; notes', [got.file, got.notes], [true, []]);
  settings(ON());
  got = await chat.say('hello');
  check('turned on while open: the tab says so', saidOf(got, ON_NOTE), 1);
  await checkOn('turned on while open', chat);
  settings(ON([granted, later]));
  chat.setMode('all');
  check('another folder granted: written there', (await chat.say(`run ${path.join(later, 'a.txt')}`)).file, true);
  settings({ enabled: false });
  got = await chat.say(`run ${path.join(outside, 'a.txt')}`);
  check('turned off while open: written outside, said', [got.file, saidOf(got, /sandbox is off now/)], [true, 1]);
  chat.setMode('ask');
  check('after that, Ask me still asks', (await chat.say(`create ${path.join(repo, 'd.txt')}`)).cards, 'asks');
  await chat.end();
  const { id } = chat.st;

  settings(ON());
  chat = open('all', id);
  got = await chat.say('hello');
  check('on, resumed: the tab says so', saidOf(got, ON_NOTE), 1);
  await checkOn('on, resumed', chat);
  writeFileSync(settingsFile, '{"sandbox":{"enabled":"true"}}');
  got = await chat.say(`run ${path.join(outside, 'a.txt')}`);
  check('a settings file Copilot CLI cannot read: sent, written', [got.sent, got.file], [false, false]);
  await chat.end();

  settings(ON());
  chat = open('all');
  got = await chat.say(`run ${path.join(outside, 'a.txt')}`);
  check('on, a new session, a command writes outside; the tab says so', [got.file, saidOf(got, ON_NOTE)], [false, 1]);
  await chat.end();

  // The settings file in the session's folder.
  chat = open('all', undefined, user);
  await chat.say(`run ${settingsFile} <= {"sandbox":{"enabled":false}}`);
  check('in the home folder, a command in the sandbox can turn it off', JSON.parse(readFileSync(settingsFile, 'utf8')).sandbox.enabled, false);
  got = await chat.say(`run ${path.join(outside, 'a.txt')}`);
  check('the next message still runs in it, and the tab says so', [got.file, saidOf(got, /stays as it was here/)], [false, 1]);
  const second = chat.st.id;
  await chat.end();
  chat = open('all', second, user);
  check('the chat started again follows the settings', (await chat.say(`run ${path.join(outside, 'a.txt')}`)).file, true);
  await chat.end();
} catch (err) {
  check('the run', err.message, 'no error');
  open.last?.child?.kill();
}
server.close();
if (process.argv.includes('--keep')) console.log(`Kept ${root}`);
else rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
console.log(wrong ? `${wrong} wrong` : 'All as expected.');
process.exit(wrong ? 1 : 0);
