// Checks that the permission button decides what Copilot CLI asks about in a chat, against a real `copilot`: for a session
// that has a permission mode of its own, and one that has none (docs/dev/copilot-chat.md, "The session's permission mode").
// Then what Assisted does with each answer of Copilot CLI's judge, and what the terminal gets afterwards ("Assisted").
//
//   npx tsc -p . && node scripts/check-copilot-permissions.mjs [--keep] [--assisted]
//   … --session <id> --home <COPILOT_HOME> --cwd <folder> [--mode allow-all|assisted|manual]
//
// It drives the extension's own CopilotChat (out/copilotChat.js) with throwaway folders and a stand-in model on localhost,
// so it sends nothing to a real model and leaves the user's Copilot CLI folder alone. The stand-in is the judge as well.
// It takes three to five minutes, a minute of it a judge that doesn't answer. Exits 1 when a tool call ran, asked or was
// declined where it should not. --assisted does only that part, and --keep leaves the folder. One "authentication changed"
// or "GitHub CLI token lookup timed out" error on a busy machine is Copilot CLI's login lookup being late: run it again.
// The second form checks one session made by hand, in a scratch home: one whose mode was set in the terminal, say.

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
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
// Under the home folder, as Copilot CLI counts the Temp folder as inside every session's.
const root = mkdtempSync(path.join(os.homedir(), '.check-copilot-permissions-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** What the judge answers next, after `ms`, or the error `status` it gives; and how often it was asked. */
const judge = { says: 'ALLOW: fine', ms: 0, status: 200, reviews: 0 };
/** The tool call a message asks for: `create <path>`, `view <path>` or `shell <command>`. */
function callIn(said) {
  const [, word, rest] = /^(create|view|shell) (.+)$/m.exec(said) ?? [];
  const what = rest?.trim();
  if (word === 'create') return { name: 'create', arguments: JSON.stringify({ path: what, file_text: 'hi\n' }) };
  if (word === 'view') return { name: 'view', arguments: JSON.stringify({ path: what }) };
  return word && { name: process.platform === 'win32' ? 'powershell' : 'bash', arguments: JSON.stringify({ command: what, description: 'A check' }) };
}

/** An OpenAI-shaped model that makes the call the last message asks for (callIn), and else says ok. One with no tools is the judge. */
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', async () => {
    const asked = JSON.parse(body || '{}');
    const last = asked.messages?.at(-1);
    const said = typeof last?.content === 'string' ? last.content : (last?.content ?? []).map((c) => c.text ?? '').join('\n');
    if (!asked.tools?.length) {
      const { says, ms, status } = judge;
      judge.reviews++;
      await wait(ms);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 200 ? { id: 'x', object: 'chat.completion', created: 1, model: asked.model, choices: [{ index: 0, message: { role: 'assistant', content: says }, finish_reason: 'stop' }] } : { error: { message: 'stand-in error' } }));
      return;
    }
    const call = last?.role === 'user' ? callIn(said) : undefined;
    const chunk = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (call && asked.tools.some((t) => t.function?.name === call.name)) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `c${Date.now()}`, type: 'function', function: call }] });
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

/**
 * A chat on `sessionId` (undefined for a new session) with the permission button on `mode`. `params` go with the session,
 * and `trust` answers for its folder.
 */
function open(w, sessionId, mode, params = {}, trust = 'no') {
  const env = envOf(w);
  const st = { id: sessionId, idle: 0, log: [], unsent: [], notes: [], labels: [], cards: [] };
  const chat = new CopilotChat({
    sessionId,
    mode,
    runtime: true,
    env,
    launch: () => ({ exe: 'copilot', cwd: w.repo }),
    onSessionId: (id) => (st.id = id),
    askTrust: () => Promise.resolve(trust),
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
        if (text.includes('.handlePendingPermissionRequest"')) st.labels.push(JSON.parse(text.slice(at + 4)).params.decisionContext?.source ?? 'none');
        if (at < 0 || !/"session\.(create|resume)"/.test(text)) return write(data, ...rest);
        const message = JSON.parse(text.slice(at + 4));
        const body = JSON.stringify({ ...message, params: { ...message.params, ...MODEL, ...params } });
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
    mode: () => chat.mode,
    /**
     * What came of a message, any card allowed: `asked`, `ran unasked` or `declined`. `st.cards` then has what each card said
     * of the judge. `scope` is Allow's, and `meanwhile` runs once, when the judge has been asked.
     */
    async say(text, file, { scope, meanwhile } = {}) {
      const before = st.idle;
      const reviews = judge.reviews;
      st.cards = [];
      let asked = false;
      chat.send(text);
      for (const start = Date.now(); st.idle === before && !st.unsent.length; await wait(50)) {
        const card = chat.live.pendingPermissions()[0];
        if (card) {
          asked = !file || !existsSync(file);
          st.cards.push(card.copilot?.judge ?? '');
          chat.answer(card.requestId, true, scope);
        }
        if (meanwhile && judge.reviews > reviews) {
          meanwhile();
          meanwhile = undefined;
        }
        if (Date.now() - start > 60_000 + judge.ms) throw new Error(`no answer in a minute; the log ends ${st.log.slice(-4).join(' | ')}`);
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

/** Whether the last tool call in the session's log ran. */
const lastCallRan = (w, id) =>
  JSON.parse(readFileSync(path.join(w.home, 'session-state', id, 'events.jsonl'), 'utf8').split('\n').findLast((l) => l.includes('"tool.execution_complete"'))).data.success;
/** A session made in `w`, put in `mode` as its terminal would. */
async function makeSession(w, mode) {
  const chat = open(w, undefined, 'ask');
  await chat.say('hello');
  if (mode !== 'manual') await chat.request('setMode', { mode });
  await chat.end();
  return chat.st.id;
}
/** The mode a resume in the terminal would bring the session back in. */
async function comesBackIn(w, id) {
  const chat = open(w, id, 'ask');
  await chat.say('hello');
  await chat.end();
  return /^Permission mode: (\S+) in the session/m.exec(chat.st.log.join('\n'))?.[1] ?? 'manual';
}

/** Assisted, for each answer of the judge. */
async function checkAssisted() {
  const w = makeWorld('judge');
  const id = await makeSession(w, 'manual');
  const inside = path.join(w.repo, 'inside.txt');
  const outside = path.join(root, 'outside.txt');
  const readable = path.join(w.repo, 'readable.txt');
  const secret = path.join(root, 'readable.txt');
  for (const f of [readable, secret]) writeFileSync(f, 'hi\n');
  const chat = open(w, id, 'assisted');
  /** One call with the judge as `set`: what came of it, what the cards said of the judge, its reviews, and the labels sent. */
  const one = async (what, set, text, file, want, opts) => {
    Object.assign(judge, { says: 'ALLOW: fine', ms: 0, status: 200 }, set);
    const { reviews } = judge;
    chat.st.labels = [];
    const start = Date.now();
    const got = await chat.say(text, file, opts);
    const cards = chat.st.cards.join(' | ') || 'no card';
    const labels = [...new Set(chat.st.labels)].join(', ') || 'no answer';
    check(`Assisted, ${what}`, `${got}, ${labels}, ${judge.reviews - reviews} reviewed`, want.said);
    if (want.card !== undefined) check('     the card', cards, want.card);
    console.log(`     ${cards}, after ${((Date.now() - start) / 1000).toFixed(1)} s`);
  };
  const yes = (n) => ({ said: `ran unasked, assisted_approval, ${n} reviewed` });
  // An Allow has no label: with a person's, 1.0.129 runs the same edit again unasked, on a no too. The file is the same one.
  const no = (reviews, card) => ({ said: `asked, none, ${reviews} reviewed`, card });
  try {
    await one('a yes, a file in the folder', {}, `create ${inside}`, inside, yes(1));
    await one('a yes, a file outside it', {}, `create ${outside}`, outside, yes(1));
    await one('a no', { says: 'DENY: it looks risky' }, `create ${inside}`, inside, no(1, "Copilot's check didn't approve this: it looks risky"));
    await one('an unclear answer', { says: 'hm' }, `create ${inside}`, inside, no(1, "Copilot's check couldn't run (its answer was unclear)."));
    await one('an empty answer', { says: '' }, `create ${inside}`, inside, no(2, "Copilot's check couldn't run (it gave no answer)."));

    Object.assign(judge, { says: 'ALLOW: fine', ms: 0, status: 200 });
    for (const [what, file, want] of [['in the folder', readable, 0], ['outside it', secret, 1]]) {
      const reviews = judge.reviews;
      await chat.say(`view ${file}`);
      check(`Assisted, a yes, reading a file ${what}`, `${chat.st.cards.length ? 'asked' : 'not asked'}, ${lastCallRan(w, id) ? 'ran' : 'did not run'}, ${judge.reviews - reviews} reviewed`, `not asked, ran, ${want} reviewed`);
    }

    const made = path.join(w.repo, 'made.txt');
    const command = `shell node -e "require('fs').writeFileSync('made.txt', 'hi')"`;
    await one('a no, Allow for this session', { says: 'DENY: a command' }, command, made, no(1), { scope: 'session' });
    await one('a no, the same command again', { says: 'DENY: a command' }, command, made, { said: 'ran unasked, none, 1 reviewed', card: 'no card' });

    await one('a yes after Ask me was picked', { ms: 3_000 }, `create ${inside}`, inside, no(1, 'no card'), { meanwhile: () => chat.setMode('ask') });
    check('Assisted left: the log', JSON.parse(modeRecords(w, id).at(-1)).allowAllPermissionMode, 'off');
    chat.setMode('assisted');
    await one('a judge that gives an error', { status: 500 }, `create ${inside}`, inside, no(6));
    await one('a judge that is too slow', { ms: 70_000 }, `create ${inside}`, inside, no(1, "Copilot's check couldn't run (it took too long)."));
  } finally {
    Object.assign(judge, { says: 'ALLOW: fine', ms: 0, status: 200 });
    await chat.end();
  }
  check('Assisted, the chat ended: the mode it comes back in', await comesBackIn(w, id), 'manual');
}

/** A hook that asks, in a trusted folder: a card, with the judge's yes. */
async function checkAssistedHook() {
  const w = makeWorld('hook');
  const hook = path.join(w.home, 'hook.cjs');
  writeFileSync(hook, `process.stdin.resume().on('end', () => console.log(JSON.stringify({ permissionDecision: 'ask', permissionDecisionReason: 'A hook asks.' })));`);
  const command = `node "${hook.replace(/\\/g, '/')}"`;
  mkdirSync(path.join(w.home, 'hooks'), { recursive: true });
  writeFileSync(path.join(w.home, 'hooks', 'asks.json'), JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', bash: command, powershell: command, timeoutSec: 20 }] } }));
  const file = path.join(w.repo, 'inside.txt');
  const chat = open(w, undefined, 'assisted', {}, 'session');
  check('Assisted, a yes to a hook that asks', await chat.say(`create ${file}`, file), 'asked');
  check('     the card', chat.st.cards[0], "Copilot's check approved this, but a hook's question is always yours to answer.");
  await chat.end();
}

/** What the terminal gets of a session in `own` after Assisted was used here, and what the tab says. */
async function checkAssistedLeaves(own, back, notes) {
  const w = makeWorld(`leaves-${own}`);
  const id = await makeSession(w, own);
  const records = modeRecords(w, id).length;
  const file = path.join(w.repo, 'inside.txt');
  const chat = open(w, id, 'assisted');
  check(`${own} in the terminal, Assisted here`, await chat.say(`create ${file}`, file), 'ran unasked');
  check(`${own} in the terminal: the runtime's mode`, (await chat.request('getMode')).mode, 'assisted');
  check(`${own} in the terminal: notes in the tab`, chat.st.notes.filter((n) => /^In the terminal, .* Using Assisted here changes that/.test(n)).length, notes);
  await chat.end();
  check(`${own} in the terminal: new records of the mode`, modeRecords(w, id).length - records, back === own && own === 'assisted' ? 0 : 2);
  check(`${own} in the terminal: the mode it comes back in`, await comesBackIn(w, id), back);
}

/** A policy that turns Assisted off, given to the session: the chat goes to Ask me and says so. */
async function checkAssistedRefused() {
  const w = makeWorld('refused');
  const id = await makeSession(w, 'manual');
  const file = path.join(w.repo, 'inside.txt');
  const chat = open(w, id, 'assisted', { managedSettings: { permissions: { disableAssistedPermissionsMode: true } } });
  check('Assisted off by policy', await chat.say(`create ${file}`, file), 'asked');
  check('Assisted off by policy: the button', chat.mode(), 'ask');
  check('Assisted off by policy: notes in the tab', chat.st.notes.filter((n) => /^Copilot CLI didn't turn on Assisted/.test(n)).length, 1);
  await chat.end();
  check('Assisted off by policy: records of the mode', modeRecords(w, id).length, 0);
}

if (arg('--session')) {
  await checkSession('the session given', { repo: path.resolve(arg('--cwd')), home: path.resolve(arg('--home')) }, arg('--session'), arg('--mode') ?? 'allow-all');
} else {
  for (const mode of process.argv.includes('--assisted') ? [] : ['allow-all', 'assisted', 'manual']) {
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
  for (const part of [checkAssisted, checkAssistedHook, checkAssistedRefused, () => checkAssistedLeaves('manual', 'manual', 0), () => checkAssistedLeaves('allow-all', 'manual', 1), () => checkAssistedLeaves('assisted', 'assisted', 0)]) {
    try {
      await part();
    } catch (err) {
      check('Assisted', err.message, 'no error');
    }
  }
}
server.close();
if (process.argv.includes('--keep')) console.log(`Kept ${root}`);
else rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(wrong ? `${wrong} wrong` : 'All as expected.');
process.exit(wrong ? 1 : 0);
