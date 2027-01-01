// Checks the notice Claude Code logs when it is started again on a session whose background agents hadn't finished, and
// the line the transcript shows for it (SA-896). It runs the real Claude Code with the chat's own code. The findings are in
// docs/dev/claude-stream-json.md ("The notices a resume writes") and docs/dev/claude-fork.md. Not part of the extension.
//
//   npm run compile
//   node scripts/check-unfinished-agents-notice.mjs --dir <scratch-dir> [--claude <program>] [--raw] [case]...
//
// Cases: one, several, ended, mid-turn, still-open, fork, fork-still-open, shell, shells, agents-and-shells, stopped. All of
// them when none is named. `--raw` prints each notice's ids, status and summary. The exit code is 1 when a case doesn't do
// what it should.
//
// No model is called. Claude Code talks to a small server (stand-in-claude-api.mjs, a made-up key) and keeps its logs
// under <scratch-dir>/config, so ~/.claude is not touched. Delete <scratch-dir> afterwards.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { doing, startStandInApi } from './stand-in-claude-api.mjs';

const require = createRequire(import.meta.url);
const { ClaudeChat } = require('../out/claudeChat.js');
const { parseTranscript } = require('../out/sessionParser.js');

const argv = process.argv.slice(2);
const option = (name) => {
  const at = argv.indexOf(name);
  return at < 0 ? undefined : argv.splice(at, 2)[1];
};
const [dir, exe = 'claude'] = [option('--dir'), option('--claude')];
const raw = argv.includes('--raw');
const picked = argv.filter((a) => !a.startsWith('--'));
if (!dir) {
  console.error('usage: node scripts/check-unfinished-agents-notice.mjs --dir <scratch-dir> [--claude <program>] [--raw] [case]...');
  process.exit(2);
}
const ROOT = path.resolve(dir).replace(/^[a-z]:/, (d) => d.toUpperCase());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = await startStandInApi();

const running = new Set();
let cwd;
let failures = 0;
const check = (what, ok, detail = '') => {
  failures += ok ? 0 : 1;
  console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${what}${!ok && detail ? `: ${detail}` : ''}`);
};

/** One chat with the real Claude Code: a new session, or one resumed, or a fork of it. */
class Run {
  constructor(sessionId, extra = []) {
    this.sessionId = sessionId;
    this.turns = 0;
    this.chat = new ClaudeChat({
      sessionId, mode: 'ask', model: 'haiku', launch: () => ({ exe, cwd }),
      extraArgs: ['--setting-sources', 'project', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', '--allowedTools', 'Bash', ...extra],
      spawn: (program, args, folder) => {
        const child = spawn(program, args, { cwd: folder, env: api.env(ROOT), windowsHide: true });
        running.add(child);
        this.child = child;
        this.exited = new Promise((r) => child.on('exit', r)).then(() => running.delete(child));
        return child;
      },
      onSessionId: (id) => (this.sessionId = id),
      onChange() {}, onUnsent() {}, log() {}, onTurnEnd: () => this.turns++,
    });
  }
  async say(text) {
    const turns = this.turns;
    this.chat.send(text);
    await until(`the turn for "${text.slice(0, 20)}" to end`, () => this.turns > turns && !this.chat.status.busy);
  }
  async kill() {
    this.child.kill();
    await this.exited;
  }
}
async function until(what, test, ms = 40_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (test()) return;
  check(what, false, `not within ${ms / 1000} s`);
  throw new Error('given up');
}

/** A session's log, and what the transcript makes of it. */
function read(id) {
  const projects = path.join(ROOT, 'config', 'projects');
  const file = readdirSync(projects, { recursive: true }).find((f) => path.basename(f) === `${id}.jsonl`);
  const text = file ? readFileSync(path.join(projects, file), 'utf8') : '';
  const notices = text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'user' && r.origin?.kind === 'task-notification').map((r) => r.message.content);
  return { text, notices, entries: parseTranscript(text, { sessionId: id }) };
}
/** The same, and prints the notices with `--raw`. */
function logged(id) {
  const log = read(id);
  if (raw) log.notices.forEach((n) => console.log(`        ${n.match(/<(task-id|tool-use-id|status|summary)>.*/g).join(' ')}`));
  return log;
}

/** The line in session `id`: once, naming `names`, straight before the prompt "hello", for a notice with `status`. */
function shows(id, names, status) {
  const { notices, entries } = logged(id);
  const lines = entries.filter((e) => e.unfinished);
  const ours = notices.filter((n) => !n.includes('background shell command'));
  check('the log has the notice once', ours.length === 1, `${ours.length} times`);
  check(`its status is ${status}`, ours[0]?.includes(`<status>${status}</status>`));
  check('the transcript has one line for it', lines.length === 1, `${lines.length} lines`);
  check('it names the agents', JSON.stringify(lines[0]?.unfinished.agents.map((a) => a.description)) === JSON.stringify(names), JSON.stringify(lines[0]?.unfinished));
  const next = entries[entries.indexOf(lines[0]) + 1];
  check('the next message comes straight after it', next?.role === 'user' && next.parts[0].text === 'hello', JSON.stringify(next?.parts));
}

/** An agent that talks for about a minute, in the background. */
const talks = { text: 'these are the words of an agent that has a lot to say and takes its time to say all of them', slow: 3000 };
const agent = (description) => ({ name: 'Agent', input: { description, prompt: `Do this. ${doing(talks)}`, subagent_type: 'general-purpose', run_in_background: true } });
const start = (...names) => doing({ tools: names.map(agent) }, { text: 'started' });
/** A command that waits for a minute, in the background. */
const shell = { name: 'Bash', input: { command: 'node -e "setTimeout(() => {}, 60000)"', description: 'Wait', run_in_background: true } };
const NAMES = ['Review the diff', 'Check <a> & "b"', 'Draft the notes'];

/** A session whose agents still run once its turn is over. */
async function launched(...names) {
  const r = new Run();
  await r.say(start(...names));
  return r;
}
/** Waits until an agent of `r` has a log of its own. Without one a resume's notice says `failed`, as a fork's does. */
const agentRuns = (r) =>
  until('the agent to run', () => r.sessionId && readdirSync(path.join(ROOT, 'config', 'projects'), { recursive: true }).some((f) => f.includes(r.sessionId) && /agent-[^\\/]*\.jsonl$/.test(f)));
async function resumed(id) {
  const r = new Run(id);
  await r.say('hello');
  return r;
}
async function forked(id) {
  const fork = randomUUID();
  const r = new Run(id, ['--fork-session', '--session-id', fork]);
  await r.say('hello');
  await r.chat.stopNow();
  return fork;
}

const cases = {
  async one() {
    const first = await launched(NAMES[0]);
    await first.kill();
    const second = await resumed(first.sessionId);
    shows(first.sessionId, [NAMES[0]], 'stopped');
    await second.chat.stopNow();
    await (await resumed(first.sessionId)).chat.stopNow();
    check('another start adds none', read(first.sessionId).notices.length === 1);
  },
  async several() {
    const first = await launched(...NAMES);
    await first.kill();
    await resumed(first.sessionId);
    shows(first.sessionId, NAMES, 'stopped');
  },
  async ended() {
    const first = await launched(NAMES[0]);
    await first.chat.stopNow();
    await resumed(first.sessionId);
    shows(first.sessionId, [NAMES[0]], 'stopped');
  },
  async 'mid-turn'() {
    const first = new Run();
    first.chat.send(doing({ tools: [agent(NAMES[0])] }, talks));
    await agentRuns(first);
    await first.kill();
    await resumed(first.sessionId);
    shows(first.sessionId, [NAMES[0]], 'stopped');
  },
  /** The first process still runs them, so "didn't finish" is wrong; the line's own words are true. */
  async 'still-open'() {
    const first = await launched(NAMES[0]);
    await resumed(first.sessionId);
    check('the first process is still there', first.child.exitCode === null);
    shows(first.sessionId, [NAMES[0]], 'stopped');
  },
  async fork() {
    const first = await launched(...NAMES);
    await first.kill();
    shows(await forked(first.sessionId), NAMES, 'failed');
  },
  async 'fork-still-open'() {
    const first = await launched(NAMES[0]);
    shows(await forked(first.sessionId), [NAMES[0]], 'failed');
    check("the original's log has no notice", !read(first.sessionId).notices.length);
  },
  /** A background command's notice is another one (SA-900). */
  async shell() {
    const first = new Run();
    await first.say(doing({ tools: [shell] }, { text: 'started' }));
    await first.kill();
    await resumed(first.sessionId);
    const { notices, entries } = logged(first.sessionId);
    check("the log has a notice, with the command's tool call", notices.length === 1 && notices[0].includes('<tool-use-id>'), `${notices.length} notices`);
    check('the transcript has no line for it', !entries.some((e) => e.unfinished));
  },
  /** Several commands share a notice, which has no tool call and one id too many. */
  async shells() {
    const first = new Run();
    await first.say(doing({ tools: [shell, shell] }, { text: 'started' }));
    await first.kill();
    await resumed(first.sessionId);
    const { notices, entries } = logged(first.sessionId);
    check('the log has one notice for both, without a tool call', notices.length === 1 && !notices[0].includes('<tool-use-id>'), `${notices.length} notices`);
    check('the transcript has no line for it', !entries.some((e) => e.unfinished));
  },
  async 'agents-and-shells'() {
    const first = new Run();
    await first.say(doing({ tools: [agent(NAMES[0]), agent(NAMES[2]), shell, shell] }, { text: 'started' }));
    await first.kill();
    await resumed(first.sessionId);
    shows(first.sessionId, [NAMES[0], NAMES[2]], 'stopped');
  },
  /** Stop in the chat stops the turn and its agents, and the next start says so. They didn't just fail to finish. */
  async stopped() {
    const first = new Run();
    first.chat.send(doing({ tools: [agent(NAMES[0])] }, talks));
    await agentRuns(first);
    first.chat.interrupt();
    await until('the turn to stop', () => !first.chat.status.busy);
    await first.chat.stopNow();
    await resumed(first.sessionId);
    const { notices, entries } = logged(first.sessionId);
    check('the log has a notice that it was stopped', notices.length === 1 && /<summary>.* was stopped<\/summary>/.test(notices[0]), `${notices.length} notices`);
    check('the transcript has no line for it', !entries.some((e) => e.unfinished));
  },
};

try {
  for (const name of picked.length ? picked : Object.keys(cases)) {
    if (!cases[name]) throw new Error(`no case ${name}`);
    cwd = path.join(ROOT, `${name}-${Date.now()}`);
    mkdirSync(cwd, { recursive: true });
    console.log(`\n== ${name}`);
    await cases[name]().catch((e) => e.message === 'given up' || check('no error', false, e.stack));
    running.forEach((child) => child.kill());
  }
} finally {
  running.forEach((child) => child.kill());
  api.close();
}
console.log(failures ? `\n${failures} failed.` : '\nAll as they should be.');
process.exitCode = failures ? 1 : 0;
