// The stand-in for Claude Code of the permission mode tests (activationMode.test.js, activationModeOrders.test.js), and the
// log records of the session they start from.
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const timers = require('timers');

const ID = '8a8a8a8a-1111-4222-8333-944455556601';
const NEW = '8a8a8a8a-1111-4222-8333-944455556602';

/**
 * A Claude Code that answers each message at once, and does what the message says: `to:<mode>` changes its mode as Claude
 * does by itself, `grant` asks for an edit that Accept edits would allow, `plancard` asks to approve a plan, `die` exits
 * after the reply. With a file `held` in the config folder it waits for `go` before its first message, with `slow` before
 * it exits, and with `latelog` it writes its log as it exits. With `hidden` its settings give Accept edits where the
 * extension can't read it. As the real one does, it logs a mode it is answered into.
 */
const CLAUDE = `const fs = require('fs');
const path = require('path');
const root = process.env.CLAUDE_CONFIG_DIR;
const flag = (n) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : undefined);
const is = (name) => fs.existsSync(path.join(root, name));
const until = async (name) => { while (!is(name)) await new Promise((r) => setTimeout(r, 10)); };
const forks = process.argv.includes('--fork-session');
const id = flag('--session-id') ?? flag('--resume') ?? '${NEW}';
const log = (of) => path.join(root, 'projects', 'C--repo', of + '.jsonl');
const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')).permissions?.defaultMode; } catch {} };
let mode = flag('--permission-mode') ?? (is('hidden') ? 'acceptEdits' : undefined) ?? read(path.join(process.cwd(), '.claude', 'settings.json')) ?? 'default';
const late = [];
const write = (f) => (is('latelog') ? late.push(f) : f());
process.on('exit', () => late.forEach((f) => f()));
const put = (r) => write(() => fs.appendFileSync(log(id), JSON.stringify({ sessionId: id, cwd: process.cwd(), ...r }) + '\\n'));
const out = (o) => process.stdout.write(JSON.stringify({ session_id: id, ...o }) + '\\n');
let n = 0;
let card;
const finish = (text) => {
  const said = { type: 'assistant', message: { id: 'm-' + process.pid + '-' + n, role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Reply.' }], stop_reason: 'end_turn' }, uuid: 'r-' + process.pid + '-' + n, timestamp: new Date().toISOString() };
  out(said);
  put(said);
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Reply.' });
  if (/die/.test(text)) setTimeout(() => process.exit(0), 50);
};
const turn = async (text) => {
  if (!n++) {
    if (is('held')) await until('go');
    if (forks) write(() => fs.writeFileSync(log(id), fs.readFileSync(log(flag('--resume')), 'utf8').replaceAll(flag('--resume'), id)));
  }
  out({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'claude-sonnet-5', permissionMode: mode, tools: [], slash_commands: [], skills: [] });
  const asked = { type: 'user', message: { role: 'user', content: text }, uuid: 'u-' + process.pid + '-' + n, timestamp: new Date().toISOString() };
  put({ ...asked, permissionMode: mode });
  out({ ...asked, isReplay: true });
  for (const [, to] of text.matchAll(/to:(\\w+)/g)) {
    mode = to;
    out({ type: 'system', subtype: 'status', status: null, permissionMode: mode });
    put({ type: 'permission-mode', permissionMode: mode });
  }
  // It asks for an edit only in a mode that does, and to approve a plan only in Plan.
  const plan = /plancard/.test(text) && mode === 'plan';
  if (!plan && !(/grant/.test(text) && ['default', 'plan'].includes(mode))) return finish(text);
  card = { text, plan };
  const grants = { permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] };
  const request = plan ? { tool_name: 'ExitPlanMode', input: { plan: 'The plan' } } : { tool_name: 'Write', input: { file_path: 'x.txt', content: 'x' }, ...grants };
  out({ type: 'control_request', request_id: 'card', request: { subtype: 'can_use_tool', tool_use_id: 't' + n, ...request } });
};
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  const lines = buf.split('\\n');
  buf = lines.pop();
  for (const m of lines.filter(Boolean).map((l) => JSON.parse(l))) {
    if (m.type === 'user') {
      const c = m.message.content;
      turn(typeof c === 'string' ? c : c.map((b) => b.text ?? '').join(''));
    } else if (m.type === 'control_response' && card) {
      const { text, plan } = card;
      card = undefined;
      const answer = m.response.response;
      if (answer.behavior === 'allow') {
        mode = answer.updatedPermissions?.find((g) => g.type === 'setMode')?.mode ?? (plan ? 'default' : mode);
        put({ type: 'permission-mode', permissionMode: mode });
      }
      finish(text);
    }
  }
});
process.stdin.on('end', async () => {
  if (is('slow')) await until('go');
  process.exit(0);
});
`;

const asked = (mode, extra = {}) => ({ type: 'user', message: { role: 'user', content: 'Do the release' }, uuid: 'p1', parentUuid: null, timestamp: new Date(Date.UTC(2026, 10, 1)).toISOString(), ...(mode ? { permissionMode: mode } : {}), ...extra });
const answered = (extra = {}) => ({ type: 'assistant', message: { id: 'm-a1', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }, uuid: 'a1', parentUuid: 'p1', timestamp: new Date(Date.UTC(2026, 10, 1, 0, 1)).toISOString(), ...extra });

/**
 * Runs CLAUDE in this process instead of one of its own, for the test that starts hundreds. `tell` hears what it prints
 * before the extension does: `init` and `status` with the mode, `result`, and `exit`. The set `gates` has the names of the
 * files it finds, `held`, `slow` and `go` say, so each process has its own.
 */
function claudeHere(args, { cwd, env }, tell, gates) {
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter() });
  const on = {};
  const alive = () => child.exitCode === null;
  const process = {
    argv: ['node', 'claude.cjs', ...args],
    env,
    pid: ++claudeHere.count,
    cwd: () => cwd,
    on: (event, f) => (on[event] = f),
    stdin: { on: (event, f) => (on[event] = f) },
    stdout: {
      write: (line) => {
        if (!alive()) return;
        const said = JSON.parse(line);
        tell(said.type === 'system' ? said.subtype : said.type, said.permissionMode);
        setImmediate(() => child.stdout.emit('data', line));
      },
    },
    exit: (code) => {
      if (alive()) {
        on.exit();
        child.exitCode = code;
        tell('exit');
        setImmediate(() => child.emit('exit', code, null));
      }
    },
  };
  child.stdin = Object.assign(new EventEmitter(), { write: (line) => alive() && setImmediate(on.data, line), end: () => setImmediate(() => alive() && on.end()) });
  child.kill = () => process.exit(1);
  // Its waits for a file (until) are not the global's: a test that replaces that one to follow timers has no end to wait for.
  const later = (f, ms) => (ms > 10 ? setTimeout : timers.setTimeout)(() => alive() && f(), ms);
  const files = { ...fs, existsSync: (file) => gates.has(path.basename(file)) };
  new Function('require', 'process', 'setTimeout', CLAUDE)((name) => (name === 'fs' ? files : require(name)), process, later);
  return child;
}
claudeHere.count = 0;

module.exports = { ID, NEW, CLAUDE, asked, answered, claudeHere };
