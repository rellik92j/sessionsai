// Runs random sequences of Stop, Send now, End chat and the like against ClaudeChat with a made-up Claude Code, and counts
// messages that are lost, doubled, stopped when they should run, or that run on after Stop (SA-670). No real process.
//
//   node scripts/check-chat-stop.mjs [sequences] [seed] [folder with a compiled claudeChat.js, `out` by default]
//
// The made-up program does what docs/dev/claude-stream-json.md says of the real one: it runs one line at a time, answers an
// interrupt it reads between turns and begins the next turn all the same, stops a running turn and replays its message
// first, and now and then runs a turn of its own ahead of a message, with or without a replay. A message sent with Send
// now runs as a turn of its own; one taken into a running turn is not covered.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';

const [count = '3000', first = '1', folder = 'out'] = process.argv.slice(2);
const { ClaudeChat } = createRequire(import.meta.url)(path.resolve(folder, 'claudeChat.js'));

// Each look at the clock is a while later: the chat tells turns apart by when their prompts were logged.
let clock = Date.now();
Date.now = () => (clock += 20);

/** A small seeded generator, so that a sequence can be run again. */
function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const settle = () => new Promise((r) => setImmediate(r));

async function run(seed) {
  const next = random(seed);
  const chance = (p) => next() < p;
  const trace = [];
  const log = [];
  const ran = new Map();
  const back = [];
  /** Messages written before a Stop whose turn had not begun then. */
  const mustStop = new Set();
  let uuid = 0;
  const processes = [];

  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    // `input`: what was written and not read yet. `lines`: the messages read and not run yet. `turn`: the running one.
    const p = { child, input: [], lines: [], turn: undefined, closed: false, gone: false };
    child.stdin = Object.assign(new EventEmitter(), { write: (s) => void (p.closed || p.input.push(JSON.parse(s))), end: () => void (p.closed = true) });
    child.kill = () => exit(p);
    processes.push(p);
    return child;
  };
  const exit = (p) => {
    if (!p.gone) {
      p.gone = true;
      setImmediate(() => p.child.emit('exit', 0, null));
    }
  };
  const say = (p, ...events) => p.child.stdout.emit('data', events.map((e) => `${JSON.stringify(e)}\n`).join(''));
  const record = (content, extra) => log.push(JSON.stringify({ type: 'user', message: { role: 'user', content }, uuid: `u-${++uuid}`, timestamp: new Date(Date.now()).toISOString(), ...extra })) && `u-${uuid}`;
  const NOTE = '<task-notification>done</task-notification>';
  const origin = { kind: 'task-notification' };

  /** The made-up program does its next thing. */
  const step = (p) => {
    if (p.gone) return;
    const read = p.input.shift();
    if (read?.type === 'user') {
      if (chance(0.15)) p.lines.push({ own: chance(0.5) ? 'replay' : 'quiet' });
      p.lines.push({ text: read.message.content });
      return;
    }
    if (read) {
      trace.push(`reads ${read.request?.subtype}`);
      say(p, { type: 'control_response', response: { subtype: 'success', request_id: read.request_id, response: {} } });
      if (read.request?.subtype === 'interrupt' && p.turn) end(p, true);
      return;
    }
    if (p.turn) {
      if (!p.turn.replayed) return replay(p);
      if (chance(0.5)) end(p, false);
      return;
    }
    if (p.lines.length) {
      p.turn = p.lines.shift();
      trace.push(`begins ${p.turn.text ?? 'its own'}`);
      say(p, { type: 'system', subtype: 'init', session_id: 'sess-0001', model: 'm' });
      return;
    }
    if (p.closed) exit(p);
  };
  const replay = (p) => {
    p.turn.replayed = true;
    if (p.turn.own) {
      const id = record(NOTE, { origin });
      if (p.turn.own === 'replay') say(p, { type: 'user', message: { role: 'user', content: NOTE }, uuid: id, isReplay: true, isSynthetic: true, origin });
      return;
    }
    say(p, { type: 'user', message: { role: 'user', content: p.turn.text }, uuid: record(p.turn.text), isReplay: true });
  };
  const end = (p, stopped) => {
    if (!p.turn.replayed && !(p.turn.own && chance(0.5))) replay(p);
    if (p.turn.text) ran.set(p.turn.text, [...(ran.get(p.turn.text) ?? []), stopped]);
    trace.push(`${stopped ? 'stopped' : 'ended'} ${p.turn.text ?? 'its own'}`);
    p.turn = undefined;
    say(p, stopped ? { type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: null, terminal_reason: 'aborted_streaming' } : { type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  };

  const chat = new ClaudeChat({
    sessionId: 'sess-0001',
    mode: 'ask',
    launch: () => ({ exe: 'made-up' }),
    spawn,
    onChange: () => undefined,
    onUnsent: (texts) => back.push(...texts),
    log: () => undefined,
    readLog: () => log.join('\n'),
    // Never up: in this program the next turn always comes, if one is owed.
    earlyTurnWaitMs: 60_000,
  });
  const sent = [];
  const begun = () => new Set([...ran.keys(), ...processes.map((p) => p.turn?.text)]);
  /** Sent with Send now: Stop leaves these be, unless nothing else is left to stop. */
  const early = new Set();
  /** Sent after the last Stop: nothing may stop these. */
  const noStopSince = new Set();
  let ended = false;
  for (let i = 0; i < 40; i++) {
    const k = next();
    if (k < 0.12 && sent.length < 6 && !ended) {
      const text = `message ${sent.length + 1}`;
      sent.push(text);
      noStopSince.add(text);
      trace.push(`sends ${text}`);
      chat.send(text);
    } else if (k < 0.18) {
      const queued = chat.live.pieces.find((x) => x.kind === 'user' && x.queued);
      if (queued && chat.sendNow(queued.id)) {
        trace.push(`Send now ${queued.text}`);
        early.add(queued.text);
      }
    } else if (k < 0.27 && chat.status.busy) {
      trace.push('Stop');
      noStopSince.clear();
      const started = begun();
      const waits = [...processes.flatMap((p) => [...p.input.filter((m) => m.type === 'user').map((m) => m.message.content), ...p.lines.map((l) => l.text)])];
      chat.interrupt();
      // The message sent the ordinary way, not begun yet, has to be stopped.
      for (const text of waits) if (text && !started.has(text) && !early.has(text)) mustStop.add(text);
    } else if (k < 0.28 && processes.length) {
      trace.push('dies');
      exit(processes.at(-1));
    } else if (k < 0.285 && !ended) {
      trace.push('End chat');
      ended = true;
      void chat.end();
    } else {
      for (const p of processes) step(p);
    }
    await settle();
  }
  for (let i = 0; i < 400 && (chat.status.busy || chat.status.queued || processes.some((p) => !p.gone && (p.turn || p.lines.length || p.input.length || p.closed))); i++) {
    for (const p of processes) step(p);
    await settle();
  }
  const stuck = chat.status.busy;
  const logged = log.map((l) => JSON.parse(l).message.content);
  const count = (text) => logged.filter((l) => l === text).length + back.filter((b) => b === text).length;
  const bad = {
    lost: sent.filter((t) => count(t) === 0),
    twice: sent.filter((t) => count(t) > 1),
    ranOn: [...mustStop].filter((t) => ran.get(t)?.[0] === false),
    stoppedForNothing: [...noStopSince].filter((t) => ran.get(t)?.[0]),
    stuck: stuck ? ['the chat stays busy'] : [],
  };
  return { bad, trace, mustStop: mustStop.size };
}

const totals = {};
let watched = 0;
let shown = 0;
for (let i = 0; i < Number(count); i++) {
  const seed = Number(first) + i;
  const { bad, trace, mustStop } = await run(seed);
  watched += mustStop;
  for (const [what, texts] of Object.entries(bad)) {
    totals[what] = (totals[what] ?? 0) + texts.length;
    if (texts.length && shown < 3) {
      shown++;
      console.log(`seed ${seed}: ${what}: ${texts.join(', ')}\n  ${trace.join('\n  ')}`);
    }
  }
}
console.log(`${count} sequences from seed ${first}, ${watched} messages stopped before their turn began:`, JSON.stringify(totals));
process.exit(0);
