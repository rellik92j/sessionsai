// Runs random sequences of Stop, Send now, End chat and the like against ClaudeChat with a made-up Claude Code, and counts
// messages that are lost, doubled, stopped when they should run, or that run on after Stop (SA-670). It also counts the
// messages sent after a Stop that run under "Stopping…", or whose error is then not shown. No real process. The exit code
// is 1 when it counts any.
//
//   node scripts/check-chat-stop.mjs [sequences] [seed] [folder with a compiled claudeChat.js, `out` by default]
//
// The made-up program does what docs/dev/claude-stream-json.md says of the real one: it runs one line at a time, answers an
// interrupt it reads between turns and begins the next turn all the same, stops a running turn and replays its message
// first, and now and then runs a turn of its own ahead of a message, with or without a replay. A turn can fail. Some
// messages are a command it answers itself, with no replay and a record that can come late. A stopped turn sometimes has no
// replay, which no real one was seen to do: the chat then waits for another turn, and that wait can run out, but only while
// the program has nothing left to do. A message sent with Send now runs as a turn of its own; not covered are one taken into
// a running turn, and lines that run together as one.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mock } from 'node:test';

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

/** How long the chat waits for another turn. Its timers run on a made-up clock, and only this one is short enough to end. */
const WAIT_MS = 5;

const settle = () => new Promise((r) => setImmediate(r));

async function run(seed) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout'] });
  const next = random(seed);
  const chance = (p) => next() < p;
  const trace = [];
  const log = [];
  const ran = new Map();
  const back = [];
  /** Messages written before a Stop whose turn had not begun then. */
  const mustStop = new Set();
  /** Sent after the last Stop: nothing may stop these. */
  const noStopSince = new Set();
  const underStopping = [];
  const errorHidden = [];
  let uuid = 0;
  const processes = [];

  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    // `input`: what was written and not read yet. `lines`: the messages read and not run yet. `turn`: the running one.
    // `late`: the commands answered and not logged yet.
    const p = { child, input: [], lines: [], turn: undefined, late: [], closed: false, gone: false };
    child.stdin = Object.assign(new EventEmitter(), { write: (s) => void (p.closed || p.input.push(JSON.parse(s))), end: () => void (p.closed = true) });
    child.kill = () => exit(p);
    processes.push(p);
    return child;
  };
  const exit = (p) => {
    if (!p.gone) {
      p.gone = true;
      // A command whose turn had begun has run, for the chat too: it doesn't give it back (takeBackWaiting).
      if (p.turn?.command) p.late.push(p.turn.text);
      // A prompt is logged as its turn starts, so its own is there by now.
      if (p.turn?.own && !p.turn.replayed) record(NOTE, { origin });
      p.late.splice(0).forEach(record);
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
    p.late.splice(0).forEach(record);
    const read = p.input.shift();
    if (read?.type === 'user') {
      if (chance(0.15)) p.lines.push({ own: chance(0.5) ? 'replay' : 'quiet' });
      p.lines.push({ text: read.message.content, command: read.message.content.startsWith('/') });
      return;
    }
    if (read) {
      trace.push(`reads ${read.request?.subtype}`);
      say(p, { type: 'control_response', response: { subtype: 'success', request_id: read.request_id, response: {} } });
      if (read.request?.subtype === 'interrupt' && p.turn && !p.turn.command) end(p, true);
      return;
    }
    if (p.turn?.command) return answer(p);
    if (p.turn) {
      if (!p.turn.replayed) return replay(p);
      if (chance(0.5)) end(p, false);
      return;
    }
    if (p.lines.length) {
      p.turn = p.lines.shift();
      trace.push(`begins ${p.turn.text ?? 'its own'}`);
      say(p, { type: 'system', subtype: 'init', session_id: 'sess-0001', model: 'm' });
      if (noStopSince.has(p.turn.text) && chat.status.stopping) underStopping.push(p.turn.text);
      if (p.turn.command && chance(0.5)) answer(p);
      return;
    }
    if (p.closed) exit(p);
  };
  /** A command that asks no model, such as `/context`: an interrupt doesn't stop it. */
  const answer = (p) => {
    const { text } = p.turn;
    p.turn = undefined;
    trace.push(`answers ${text}`);
    ran.set(text, [...(ran.get(text) ?? []), undefined]);
    if (chance(0.5)) record(text);
    else p.late.push(text);
    say(p, { type: 'assistant', message: { id: `m-${++uuid}`, role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'made up' }] } }, { type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: 'made up' });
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
    const { text, own } = p.turn;
    let how = stopped ? 'stopped' : 'ended';
    if (!p.turn.replayed && !own && stopped && chance(0.4)) {
      // One sent with Send now is always logged here: with no trace of it either, the chat loses it (SA-700).
      const logged = chance(0.5) || early.has(text);
      if (logged) record(text);
      how += logged ? ', logged with no replay,' : ', with no trace of it,';
    } else if (!p.turn.replayed && !(own && chance(0.5))) replay(p);
    if (text) ran.set(text, [...(ran.get(text) ?? []), stopped]);
    const failed = !stopped && !!text && chance(0.2);
    trace.push(`${failed ? 'failed' : how} ${text ?? 'its own'}`);
    p.turn = undefined;
    if (stopped) say(p, { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, stop_reason: null, terminal_reason: 'aborted_streaming' });
    else if (failed) say(p, { type: 'result', subtype: 'success', is_error: true, num_turns: 1, result: 'API Error: 529 overloaded' });
    else say(p, { type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok' });
    if (failed && noStopSince.has(text) && !chat.status.lastTurn?.error) errorHidden.push(text);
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
    earlyTurnWaitMs: WAIT_MS,
  });
  /** The wait for another turn runs out, unless one is still to come: the real wait is long enough for that. */
  const waitEnds = () => {
    if (chat.earlyWait && !processes.some((p) => !p.gone && (p.turn || p.lines.length || p.input.length || p.late.length))) {
      trace.push('the wait ends');
      waitsEnded++;
      mock.timers.tick(WAIT_MS);
    }
  };
  const sent = [];
  const begun = () => new Set([...ran.keys(), ...processes.map((p) => p.turn?.text)]);
  /** Sent with Send now: Stop leaves these be, unless nothing else is left to stop. */
  const early = new Set();
  let ended = false;
  for (let i = 0; i < 40; i++) {
    const k = next();
    if (k < 0.12 && sent.length < 6 && !ended) {
      const text = `${chance(0.15) ? '/context' : 'message'} ${sent.length + 1}`;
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
      for (const text of waits) if (text && !text.startsWith('/') && !started.has(text) && !early.has(text)) mustStop.add(text);
    } else if (k < 0.28 && processes.length) {
      trace.push('dies');
      exit(processes.at(-1));
    } else if (k < 0.285 && !ended) {
      trace.push('End chat');
      ended = true;
      void chat.end();
    } else {
      if (chance(0.3)) waitEnds();
      for (const p of processes) step(p);
    }
    await settle();
  }
  for (let i = 0; i < 400 && (chat.status.busy || chat.status.queued || processes.some((p) => !p.gone && (p.turn || p.lines.length || p.input.length || p.late.length || p.closed))); i++) {
    waitEnds();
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
    underStopping,
    errorHidden,
    stuck: stuck ? ['the chat stays busy'] : [],
  };
  return { bad, trace, mustStop: mustStop.size };
}

const totals = {};
let watched = 0;
let waitsEnded = 0;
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
console.log(`${count} sequences from seed ${first}, ${watched} messages stopped before their turn began, ${waitsEnded} waits that ran out:`, JSON.stringify(totals));
process.exit(Object.values(totals).some((n) => n > 0) ? 1 : 0);
