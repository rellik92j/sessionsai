// Checks a Copilot CLI chat with something running in the background, against a real `copilot`: messages over it, the turn
// Copilot CLI starts itself when it ends, a background subagent's question, and what Stop, End chat, a closing window and a
// crash leave running (docs/dev/copilot-chat.md, "Background work and Copilot's own turns").
//
//   npx tsc -p . && node scripts/check-copilot-background.mjs [--keep] [--only <case>]
//
// It drives the extension's own CopilotChat (out/copilotChat.js) with a throwaway repository and Copilot CLI home, and a
// stand-in model on localhost, so it sends nothing to a real model and leaves the user's Copilot CLI folder alone. The
// commands in the background are small node processes of its own, which end by themselves within two minutes. It takes
// about two minutes. Exits 1 when something is not as expected, with the chat's log of that case. --keep leaves the folder.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const load = createRequire(import.meta.url);
const { CopilotChat } = load(path.join(out, 'copilotChat.js'));
const { killCommandTrees } = load(path.join(out, 'copilotProcess.js'));
const { parseCopilotTranscript } = load(path.join(out, 'copilotCliParser.js'));
const root = mkdtempSync(path.join(os.tmpdir(), 'check-copilot-background-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, test, ms = 30_000) => {
  for (const start = Date.now(); !test(); await wait(25)) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`);
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
};

/**
 * An OpenAI-shaped model. `TOOL <name> <json> END` in the user's message is a call it makes; `SLOW` makes a reply take 4 s,
 * and so does anything it says after a tool's result in a turn of Copilot CLI's own. Else it says ok.
 */
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const asked = JSON.parse(body || '{}');
    const last = asked.messages?.at(-1);
    const text = typeof last?.content === 'string' ? last.content : (last?.content ?? []).map((c) => c.text ?? '').join(' ');
    const chunk = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const finish = () => {
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // A subagent's brief is inside the call that starts it, so its own call is written with BRIEF there.
    const call = /TOOL (\w+) (\{.*?\}) END/.exec(text) ?? (/BRIEF/.test(text) ? [0, 'powershell', JSON.stringify({ command: 'node sleep.js 1 sub', description: 'Look' })] : undefined);
    if (last?.role === 'user' && call) {
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `c${Date.now()}`, type: 'function', function: { name: call[1], arguments: call[2] } }] });
      chunk({}, 'tool_calls');
      res.end('data: [DONE]\n\n');
      return;
    }
    chunk({ role: 'assistant', content: 'ok' });
    if (/SLOW/.test(text) || (last?.role === 'tool' && /finished/.test(text))) setTimeout(finish, 4000);
    else finish();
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
const command = (seconds, name, more = {}) => `TOOL powershell ${JSON.stringify({ command: `node sleep.js ${seconds} ${name}`, description: 'Runs a while', mode: 'async', initial_wait: 1, ...more })} END`;

/** A chat in a repository and Copilot CLI home of its own. */
function open(name, mode = 'all') {
  const base = path.join(root, name);
  const [repo, home, user] = ['repo', 'home', 'user'].map((d) => path.join(base, d));
  for (const dir of [repo, home, user]) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(
    path.join(repo, 'sleep.js'),
    "const [, , seconds, name] = process.argv;\nrequire('fs').writeFileSync(`pid-${name}.txt`, String(process.pid));\nconsole.log('up');\nsetTimeout(() => console.log('finished'), Number(seconds) * 1000);\n",
  );
  const env = { ...process.env, COPILOT_HOME: home, COPILOT_CACHE_HOME: path.join(root, 'cache'), USERPROFILE: user, HOME: user };
  delete env.COPILOT_ALLOW_ALL;
  const st = { unsent: [], log: [], sends: 0 };
  const chat = new CopilotChat({
    mode,
    runtime: true,
    env,
    launch: () => ({ exe: 'copilot', cwd: repo }),
    onSessionId: (id) => (st.id = id),
    askTrust: () => Promise.resolve('no'),
    onChange: () => undefined,
    onUnsent: (texts) => st.unsent.push(...texts),
    log: (line) => st.log.push(`${new Date().toISOString().slice(17, 23)} ${line}`),
    killTrees: (pids) => killCommandTrees(pids),
    spawn: (exe, args, cwd) => {
      const child = (st.child = spawn(exe, args, { cwd, env, stdio: 'pipe', windowsHide: true }));
      const write = child.stdin.write.bind(child.stdin);
      // The request that opens the session gets the stand-in model; the rest goes as the chat wrote it.
      child.stdin.write = (data, ...rest) => {
        const text = String(data);
        if (text.includes('"session.send"')) st.sends++;
        const at = text.indexOf('\r\n\r\n');
        if (at < 0 || !/"session\.(create|resume)"/.test(text)) return write(data, ...rest);
        const message = JSON.parse(text.slice(at + 4));
        Object.assign(message.params, MODEL);
        const body = JSON.stringify(message);
        return write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, ...rest);
      };
      return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, get pid() { return child.pid; }, on: (e, f) => child.on(e, f), kill: () => child.kill() };
    },
  });
  const pidOf = (n) => {
    const file = path.join(repo, `pid-${n}.txt`);
    return existsSync(file) ? Number(readFileSync(file, 'utf8')) : undefined;
  };
  return {
    st,
    chat,
    async say(text) {
      const before = chat.status.lastTurn;
      chat.send(text);
      await until(`the end of the turn "${text.slice(0, 40)}" (the log ends ${st.log.slice(-3).join(' | ')})`, () => chat.status.lastTurn !== before && !chat.status.busy, 60_000);
      // On a busy computer Copilot CLI may not answer in time, and the message is not sent.
      if (chat.status.lastTurn.error) throw new Error(`the turn failed: ${chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text).join(' ')}`);
    },
    /** Starts the command and waits until it is up and in the chat's list; its process id. */
    async start(seconds, n, more) {
      await this.say(command(seconds, n, more));
      await until(`${n} to start`, () => pidOf(n) !== undefined);
      await until(`${n} in the list`, () => chat.status.background?.some((t) => t.name.endsWith(` ${n}`)));
      return pidOf(n);
    },
    /** The session's log. */
    log: () => readFileSync(path.join(home, 'session-state', st.id, 'events.jsonl'), 'utf8'),
    names: () => (chat.status.background ?? []).map((t) => t.name).join(', ') || 'nothing',
  };
}

let wrong = 0;
const check = (what, got, want) => {
  const ok = got === want;
  if (!ok) wrong++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${got}${ok ? '' : ` (expected ${want})`}`);
};
/** Whether the process is gone within `ms`, and after how long. */
async function gone(what, pid, ms = 5000) {
  const start = Date.now();
  await until('', () => !alive(pid), ms).catch(() => undefined);
  check(`${what}: gone`, !alive(pid), true);
  console.log(`     after ${Date.now() - start} ms`);
}

/** Runs one case, and leaves nothing of it running. */
async function run(name, mode, fn) {
  const only = process.argv.indexOf('--only');
  if (only > 0 && process.argv[only + 1] !== name) return;
  const before = wrong;
  const w = open(name.replace(/\W+/g, '-'), mode);
  try {
    await fn(w);
  } catch (err) {
    check(name, err.message, 'no error');
  }
  if (wrong > before) console.log(w.st.log.map((l) => `     ${l}`).join('\n'));
  await Promise.race([w.chat.stopNow(), wait(8000)]);
  if (w.st.child?.exitCode === null) w.st.child.kill();
  for (const f of readdirSync(path.join(root, name.replace(/\W+/g, '-'), 'repo')).filter((n) => n.startsWith('pid-'))) {
    const pid = Number(readFileSync(path.join(root, name.replace(/\W+/g, '-'), 'repo', f), 'utf8'));
    try {
      if (alive(pid)) process.kill(pid);
    } catch {
      // Gone by now.
    }
  }
}

await run('messages and Stop', 'all', async (w) => {
  const attached = await w.start(100, 'one');
  check('a command in the background: the tab is free', w.chat.status.busy, false);
  await w.say('hello');
  check('a message over it is answered, and it goes on', alive(attached), true);
  const detached = await w.start(100, 'two', { detach: true });
  check('both are listed', w.names().split(', ').sort().join(', '), 'node sleep.js 100 one, node sleep.js 100 two');
  w.chat.send('SLOW please');
  await until('the reply', () => w.chat.live.pieces.some((p) => p.kind === 'text' && p.streaming));
  w.chat.interrupt();
  await gone('Stop during a reply, the attached command', attached);
  await until('the turn to end', () => !w.chat.status.busy, 5000);
  check('the detached one goes on', alive(detached), true);
  await until('the list', () => w.names() === 'node sleep.js 100 two', 5000);
  const again = await w.start(100, 'three');
  const sends = w.st.sends;
  w.chat.send('SLOW never taken');
  await until('the send', () => w.st.sends > sends);
  w.chat.interrupt();
  await gone('Stop as the message goes out, the attached command', again);
  await until('that turn to end', () => !w.chat.status.busy, 5000);
  // Copilot CLI can have taken it before Stop.
  check('the message is back in the box or in the log, once', w.st.unsent.length + w.log().split('"content":"SLOW never taken"').length - 1, 1);
  const runtime = w.st.child;
  const ended = w.chat.end();
  await gone('End chat, the detached command', detached);
  await ended;
  check('Copilot CLI exited by itself', runtime.exitCode, 0);
});

await run('its own turn', 'all', async (w) => {
  await w.start(6, 'one');
  const before = w.chat.status.lastTurn;
  await until('a turn of its own', () => w.chat.status.ownTurn, 20_000);
  w.chat.send('hello');
  check('a message waits for it', w.chat.status.queued, 1);
  await until('the message to be answered', () => !w.chat.status.busy && !w.chat.status.queued && w.chat.status.lastTurn !== before, 30_000);
  check('nothing is left', w.names(), 'nothing');
  await until('the log', () => /"hello"/.test(w.log()), 5000);
  const [first] = parseCopilotTranscript(w.log()).filter((e) => e.role === 'user');
  check('the log has the notification', /"type":"system\.notification"/.test(w.log()), true);
  check("the first prompt's time leaves out the wait", first.turn === undefined || first.turn.durationMs < 5000, true);

  await w.start(6, 'two');
  await until('another turn of its own', () => w.chat.status.ownTurn, 20_000);
  w.chat.send('are you there');
  const start = Date.now();
  w.chat.interrupt();
  await until('Stop to end it', () => !w.chat.status.busy, 5000);
  check('Stop ends it, Copilot CLI stays', w.st.child.exitCode === null && Date.now() - start < 3000, true);
  check('the waiting message is back', w.st.unsent.join(), 'are you there');
});

await run('a message is taken back', 'all', async (w) => {
  const attached = await w.start(100, 'one');
  w.chat.send('SLOW please');
  await until('the reply', () => w.chat.live.pieces.some((p) => p.kind === 'text' && p.streaming));
  // One still in Copilot CLI's queue, as a message it did not take in time would be. Straight to the process: the chat
  // itself sends none during a reply.
  const { rt } = w.chat.proc;
  const { messageId } = await rt.request('session.send', { sessionId: w.st.id, prompt: 'taken back' });
  const reply = await rt.request('session.queue.withdrawMessage', { sessionId: w.st.id, messageId, expectedPrompt: 'taken back' });
  check('Copilot CLI takes it out of its queue', reply.removed, true);
  await until('the end of the reply', () => !w.chat.status.busy);
  await w.say('hello');
  check('it never ran', w.log().includes('taken back'), false);
  check('the command goes on', alive(attached), true);
});

await run('Stop at any moment', 'all', async (w) => {
  await w.say('hello');
  const back = [];
  for (const ms of [0, 2, 4, 6, 8, 10, 12, 15, 20, 30, 50, 100]) {
    const text = `SLOW after ${ms}`;
    const { sends } = w.st;
    w.chat.send(text);
    await until('the send', () => w.st.sends > sends);
    await wait(ms);
    w.chat.interrupt();
    await until('the turn to end', () => !w.chat.status.busy, 5000);
    await wait(100);
    const inBox = w.st.unsent.filter((t) => t === text).length;
    back.push(`${ms} ms: ${inBox ? 'back' : 'sent'}`);
    check(`Stop ${ms} ms after the send: in the box or in the log, once`, inBox + w.log().split(`"content":"${text}"`).length - 1, 1);
  }
  console.log(`     ${back.join(', ')}`);
  check('Copilot CLI stays', w.st.child.exitCode, null);
});

await run('a subagent asks', 'ask', async (w) => {
  await w.say(`TOOL task ${JSON.stringify({ agent_type: 'general-purpose', name: 'scout', description: 'Look around', prompt: 'BRIEF', mode: 'background' })} END`);
  await until('its question', () => w.chat.status.awaiting, 20_000);
  const [card] = w.chat.live.pendingPermissions();
  check('the card is a subagent’s, with no turn running', `${card.copilot.subagent}, ${w.chat.status.busy}`, 'true, false');
  await w.say('hello');
  check('a message is answered beside it', w.chat.live.pendingPermissions()[0] === card, true);
  w.chat.answer(card.requestId, true);
  await until('what it allowed to run', () => existsSync(path.join(root, 'a-subagent-asks', 'repo', 'pid-sub.txt')), 15_000);
  check('Allow reaches it', card.state, 'allowed');
});

await run('the window closes', 'all', async (w) => {
  const detached = await w.start(100, 'one', { detach: true });
  const start = Date.now();
  const done = w.chat.dispose();
  await gone('the detached command', detached);
  await done;
  check('all of it in under 4 s', Date.now() - start < 4000, true);
});

await run('a crash', 'all', async (w) => {
  const attached = await w.start(100, 'two');
  const detached = await w.start(100, 'one', { detach: true });
  process.kill(w.st.child.pid);
  await until('the exit', () => w.st.child.exitCode !== null || w.st.child.signalCode !== null);
  await wait(300);
  const said = w.chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text).join(' ');
  check('the detached command goes on', alive(detached), true);
  check('what the attached one ran goes on', alive(attached), true);
  check('the tab names both, the detached one with a process id', /may still be running.*"node sleep\.js 100 one" \(process \d+\)/.test(said) && /may still be running.*"node sleep\.js 100 two"(?! \(process)/.test(said), true);
});

server.close();
server.closeAllConnections();
if (process.argv.includes('--keep')) console.log(`Kept ${root}`);
else {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (err) {
    console.log(`Left ${root}: ${err.message}`);
  }
}
console.log(wrong ? `${wrong} wrong` : 'All as expected.');
process.exit(wrong ? 1 : 0);
