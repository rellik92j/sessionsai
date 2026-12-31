// Checks that Copilot CLI's questions (`ask_user`) reach the question card in a chat and that its answers get back to the
// model and into the session log, against a real `copilot` (docs/dev/copilot-chat.md, "Questions").
//
//   npx tsc -p . && node scripts/check-copilot-questions.mjs [--keep]
//   … --real <model>     one short turn with a real model instead, which uses AI credits
//
// It drives the extension's own CopilotChat (out/copilotChat.js) with throwaway folders and a stand-in model on localhost,
// so without --real it sends nothing to a real model; it leaves the user's Copilot CLI folder alone either way. It takes a
// minute or two. Exits 1 when something is not as expected. --keep leaves the folder. One "authentication changed" or
// "GitHub CLI token lookup timed out" error on a busy machine is Copilot CLI's login lookup being late: run it again.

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
const require = createRequire(import.meta.url);
const { CopilotChat } = require(path.join(out, 'copilotChat.js'));
const { parseCopilotTranscript } = require(path.join(out, 'copilotCliParser.js'));
const real = process.argv.includes('--real') ? process.argv[process.argv.indexOf('--real') + 1] : undefined;
if (process.argv.includes('--real') && !real) {
  console.error('--real needs a model.');
  process.exit(1);
}
// Under the home folder, as Copilot CLI counts the Temp folder as inside every session's.
const root = mkdtempSync(path.join(os.homedir(), '.check-copilot-questions-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const FORM = {
  message: 'A few things about the notes tool.',
  requestedSchema: {
    type: 'object',
    properties: {
      storage: { type: 'string', title: 'Storage', oneOf: [{ const: 'json', title: 'JSON file' }, { const: 'sqlite', title: 'SQLite' }] },
      features: { type: 'array', title: 'Features', items: { type: 'string', enum: ['tags', 'search'] } },
      git: { type: 'boolean', title: 'Use git?' },
      count: { type: 'integer', title: 'How many' },
      name: { type: 'string', title: 'Name' },
    },
    required: ['storage', 'name'],
  },
};
const PICKS = [{ options: [1] }, { options: [0], other: 'export' }, { options: [1] }, { options: [], other: '3' }, { options: [], skipped: true }];

/** What the model was told of each question, in order. */
const heard = [];
/** An OpenAI-shaped model that asks FORM at a message with "ask me", and else says ok. */
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const asked = JSON.parse(body || '{}');
    const last = asked.messages?.at(-1);
    const said = typeof last?.content === 'string' ? last.content : (last?.content ?? []).map((c) => c.text ?? '').join('\n');
    const chunk = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (last?.role === 'tool') heard.push(said);
    if (last?.role === 'user' && /\bask me\b/.test(said) && asked.tools?.some((t) => t.function?.name === 'ask_user')) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `c${Date.now()}`, type: 'function', function: { name: 'ask_user', arguments: JSON.stringify(FORM) } }] });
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

const w = { repo: path.join(root, 'repo'), home: path.join(root, 'home'), user: path.join(root, 'user') };
for (const dir of Object.values(w)) mkdirSync(dir, { recursive: true });
const env = { ...process.env, COPILOT_HOME: w.home, COPILOT_CACHE_HOME: path.join(root, 'cache'), HOME: w.user, USERPROFILE: w.user };
delete env.COPILOT_ALLOW_ALL;
// Copilot CLI unpacks itself into the scratch cache at its first start, which can take longer than a chat waits for one.
execFileSync('copilot', ['help', 'config'], { cwd: root, env, stdio: 'ignore', windowsHide: true });

/** A chat on `sessionId` (undefined for a new session) with the permission button on `mode`. */
function open(sessionId, mode, extra = {}) {
  const st = { id: sessionId, idle: 0, log: [], unsent: [] };
  const chat = new CopilotChat({
    sessionId,
    mode,
    runtime: true,
    env,
    ...extra,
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
        if (real || at < 0 || !/"session\.(create|resume)"/.test(text)) return write(data, ...rest);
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
  const until = async (what, test) => {
    for (const start = Date.now(); !test(); await wait(50)) {
      if (st.unsent.length) throw new Error(`the message was not sent; the log ends ${st.log.slice(-4).join(' | ')}`);
      if (Date.now() - start > 120_000) throw new Error(`no ${what} in two minutes; the log ends ${st.log.slice(-4).join(' | ')}`);
    }
  };
  return {
    st,
    chat,
    /** Sends `text` and waits for the question's card. */
    async ask(text) {
      const before = st.idle;
      chat.send(text);
      await until('question', () => chat.live.pendingPermissions()[0] || st.idle > before);
      return chat.live.pendingPermissions()[0];
    },
    /** Waits until the turn is over. */
    done: (before) => until('end of the turn', () => st.idle > before),
  };
}

let wrong = 0;
const check = (what, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) wrong++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${JSON.stringify(got)}${ok ? '' : ` (expected ${JSON.stringify(want)})`}`);
};
const logOf = (id) => readFileSync(path.join(w.home, 'session-state', id, 'events.jsonl'), 'utf8');
/** The logged questions of a session, as the transcript shows them. */
const loggedAsks = (id) => parseCopilotTranscript(logOf(id)).flatMap((e) => e.parts).flatMap((p) => (p.ask ? [p.ask] : []));

let c;
try {
  if (real) {
    c = open(undefined, 'ask', { model: real, effort: 'low' });
    const card = await c.ask(
      'Use the ask_user tool once, to ask me two things in one form: which storage a notes tool should use (JSON file or SQLite), and what to call it (free text). Run no other tool and write no files. Then reply with my two answers in one short line.',
    );
    check('a card is shown', !!card?.questions?.length, true);
    if (card) {
      card.questions.forEach((q) => console.log(`     ${q.question}: ${q.options.map((o) => o.label).join(' / ') || '(text)'}`));
      const before = c.st.idle;
      const picks = card.questions.map((q) => (q.options.length ? { options: [q.options.length - 1] } : { options: [], other: 'jotter' }));
      check('the answers are taken', c.chat.answerQuestions(card.requestId, picks), true);
      await c.done(before);
    }
    await c.chat.end();
    const log = logOf(c.st.id).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    console.log(`     the log's question: ${JSON.stringify(loggedAsks(c.st.id))}`);
    console.log(`     the reply: ${log.filter((e) => e.type === 'assistant.message' && e.data.content).at(-1)?.data.content}`);
    const nano = log.flatMap((e) => [...JSON.stringify(e).matchAll(/"totalNanoAiu":(\d+)/g)].map((m) => Number(m[1])));
    console.log(`     AI credits: ${nano.length ? nano.at(-1) / 1e9 : 'not in the log'}`);
  } else {
    // A new session, then the same one opened again in each of the other modes: the card shows in all four.
    let id;
    for (const mode of ['ask', 'read', 'edits', 'all']) {
      c = open(id, mode);
      const card = await c.ask('ask me');
      id = c.st.id;
      check(`${mode}, the card's questions`, card?.questions?.map((q) => q.question), ['Storage', 'Features', 'Use git?', 'How many', 'Name']);
      const before = c.st.idle;
      check(`${mode}, the answers are taken`, c.chat.answerQuestions(card.requestId, PICKS), true);
      await c.done(before);
      check(`${mode}, what the model is told`, heard.pop(), 'User responded: storage=sqlite, features=tags, export, git=false, count=3');
      await c.chat.end();
      check(`${mode}, the session log`, loggedAsks(id).at(-1)?.questions.map((q) => q.answer ?? q.unanswered), ['SQLite', 'tags, export', 'No', '3', 'skipped']);
    }

    c = open(id, 'ask');
    let card = await c.ask('ask me');
    let before = c.st.idle;
    c.chat.answer(card.requestId, false);
    await c.done(before);
    check('Skip, what the model is told', heard.pop(), 'User cancelled the request.');
    check('Skip, the session log', loggedAsks(id).at(-1)?.outcome, 'skipped');

    card = await c.ask('ask me');
    before = c.st.idle;
    c.chat.interrupt();
    await c.done(before);
    check('Stop, the card', c.chat.live.pieces.find((p) => p.requestId === card.requestId)?.state, 'denied');
    check('Stop, the model is told nothing', heard.length, 0);

    card = await c.ask('ask me');
    check('a question after Stop', !!card, true);
    await c.chat.end();
    check('End chat, the card', c.chat.live.pieces.find((p) => p.requestId === card.requestId)?.state, 'denied');
    check('End chat, the process is gone', c.st.child.exitCode !== null || c.st.child.signalCode !== null, true);
    console.log(`     after End chat the model heard ${JSON.stringify(heard.splice(0))}`);

    c = open(id, 'ask');
    card = await c.ask('ask me');
    check('a question in the session opened again', !!card, true);
    before = c.st.idle;
    c.chat.answerQuestions(card.requestId, PICKS);
    await c.done(before);
    check('its answer', heard.pop()?.startsWith('User responded: storage=sqlite'), true);
    await c.chat.end();

    // The user's own setting against questions counts here too.
    const settings = path.join(w.home, 'settings.json');
    const had = existsSync(settings) ? JSON.parse(readFileSync(settings, 'utf8')) : {};
    writeFileSync(settings, JSON.stringify({ ...had, askUser: false }));
    c = open(undefined, 'ask');
    check('"askUser": false, a question', !!(await c.ask('ask me')), false);
    await c.chat.end();
  }
} catch (err) {
  check('the run', err.message, 'no error');
  c?.st.child?.kill();
}
server.close();
if (process.argv.includes('--keep')) console.log(`Kept ${root}`);
else rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(wrong ? `${wrong} wrong` : 'All as expected.');
process.exit(wrong ? 1 : 0);
