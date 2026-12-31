// The `/` menu's probe (src/commandProbe.ts, SA-187): one short claude process in a folder with no list yet, asked
// `initialize` and nothing else, against a fake child, and once against the e2e stand-in `claude`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { emitCut, halves } = require('./helpers/splitOutput');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CommandsProber, COMMANDS_PROBE_ARGS } = require('../out/commandProbe');
const { commandsFromInitialize } = require('../out/slashCommands');

const fixture = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'commands-probe.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const REPLY = fixture.find((l) => l.type === 'control_response');
/** What every short check passes in `--settings`: no hook and no sign-in command runs. */
const OFF = { disableAllHooks: true, awsAuthRefresh: '', awsCredentialExport: '', gcpAuthRefresh: '', otelHeadersHelper: '', customHeadersHelper: '', proxyAuthHelper: '' };
/** The login fixture's `initialize` replies, by name. */
const LOGINS = Object.fromEntries(
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'login-billing.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((l) => l.type === 'control_response')
    .map((l) => [l.response.request_id.replace(/^initialize-/, ''), l]),
);

function fakeSpawner() {
  const spawns = [];
  const spawn = (exe, args, cwd, ...rest) => {
    // Only the chat process gets an env to add (file checkpoints, SA-322): this spawn inherits the environment unchanged.
    assert.deepEqual(rest, [], 'spawned with no env argument');
    const child = new EventEmitter();
    child.written = [];
    child.ended = false;
    child.killed = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => child.written.push(s),
      end: () => {
        child.ended = true;
        setImmediate(() => child.emit('exit', 0, null));
      },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    };
    child.requestId = () => JSON.parse(child.written[0]).request_id;
    /** Writes lines to stdout, split across chunks the way a pipe may. */
    child.say = (...lines) => {
      const text = lines.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
      halves(text).forEach((chunk) => child.stdout.emit('data', chunk));
    };
    /** The requests written after the first, as [subtype, id]. */
    child.later = () => child.written.slice(1).map((l) => JSON.parse(l)).map((m) => [m.request.subtype, m.request_id]);
    /** Answers an `initialize`, the probe's own or a later one, as the login fixture's `name`. */
    child.account = (name, id = child.requestId()) => child.say({ ...LOGINS[name], response: { ...LOGINS[name].response, request_id: id } });
    child.answer = (reply = REPLY) => child.say({ ...reply, response: { ...reply.response, request_id: child.requestId() } });
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

function makeProber(overrides = {}) {
  const spawner = fakeSpawner();
  const logs = [];
  const prober = new CommandsProber({ launch: () => ({ exe: '/bin/claude' }), spawn: spawner.spawn, log: (l) => logs.push(l), ...overrides });
  return { prober, spawns: spawner.spawns, logs };
}

const tick = () => new Promise((r) => setImmediate(r));
const until = async (f, what) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(f(), what);
};

test('a probe starts claude in the folder with no session, sends only initialize, and gives its reply', async () => {
  const { prober, spawns } = makeProber();
  const done = prober.probe('/work/demo', '/work/demo');
  assert.equal(prober.busy('/work/demo'), true);
  assert.equal(spawns.length, 1);
  const { exe, args, cwd, child } = spawns[0];
  assert.equal(exe, '/bin/claude');
  assert.equal(cwd, '/work/demo', 'in the folder itself, for its own commands');
  assert.deepEqual(args, [...COMMANDS_PROBE_ARGS]);
  assert.ok(!args.some((a) => a.startsWith('--resume')), 'no session is resumed');
  for (const flag of ['-p', '--no-session-persistence', '--strict-mcp-config']) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes('--setting-sources'), "the user's settings apply, for their skills and plugins");
  // Empty counts as not set. The key helper is left alone: it decides the login, and with it some of the list.
  assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), OFF);
  // One line, the initialize request, and never a user line: no turn runs, so no session is written.
  assert.equal(child.written.length, 1);
  assert.deepEqual(JSON.parse(child.written[0]), { type: 'control_request', request_id: child.requestId(), request: { subtype: 'initialize' } });
  // Hook events, a line not JSON, and a reply to another request are skipped.
  child.say(...fixture.filter((l) => l.type === 'system'), 'not json', { ...REPLY, response: { ...REPLY.response, request_id: 'someone-else' } });
  await tick();
  assert.equal(prober.busy('/work/demo'), true);
  child.answer();
  const r = await done;
  assert.equal(r.ok, true);
  assert.deepEqual(commandsFromInitialize(r.response).commands.slice(0, 3), ['user-skill', 'probe-skill', 'probe-cmd']);
  // Then stdin closes and it exits by itself.
  assert.equal(child.ended, true);
  assert.equal(child.killed, false);
  assert.equal(prober.busy('/work/demo'), false);
  assert.equal(child.written.length, 1, 'nothing more was written');
});

test('one probe per folder at a time: a second ask joins the running one; another folder gets its own', async () => {
  const { prober, spawns } = makeProber();
  const a = prober.probe('/a', '/a');
  assert.equal(prober.probe('/a', '/a'), a);
  assert.equal(spawns.length, 1);
  const b = prober.probe('/b', '/b');
  assert.notEqual(b, a);
  assert.equal(spawns.length, 2);
  spawns[0].child.answer();
  spawns[1].child.answer();
  assert.equal((await a).ok, true);
  assert.equal((await b).ok, true);
  // Done: a later ask starts a new one.
  prober.probe('/a', '/a');
  assert.equal(spawns.length, 3);
  spawns[2].child.answer();
});

test('a failed probe gives why, is logged, and is not tried again for that folder until retryMs has passed', async () => {
  let now = 1_000;
  const { prober, spawns, logs } = makeProber({ now: () => now, retryMs: 60_000 });
  const first = prober.probe('/a', '/a');
  spawns[0].child.stderr.emit('data', 'Error: something synthetic went wrong\n');
  spawns[0].child.emit('exit', 1, null);
  const r = await first;
  assert.equal(r.ok, false);
  assert.match(r.error, /exited with code 1 before it answered: Error: something synthetic went wrong/);
  assert.ok(logs.some((l) => /Commands probe in \/a failed: .*code 1/.test(l)), logs.join('\n'));
  now += 59_000;
  assert.equal(prober.probe('/a', '/a'), undefined, 'too soon');
  assert.equal(spawns.length, 1);
  now += 2_000;
  const again = prober.probe('/a', '/a');
  assert.ok(again);
  spawns[1].child.answer();
  assert.equal((await again).ok, true);
});

test('a refusal, no executable, a spawn that throws, and no answer in time are failures', async () => {
  {
    const { prober, spawns } = makeProber();
    const p = prober.probe('/a', '/a');
    spawns[0].child.say({ type: 'control_response', response: { subtype: 'error', request_id: spawns[0].child.requestId(), error: 'Unsupported request: initialize' } });
    const r = await p;
    assert.deepEqual(r, { ok: false, error: 'Claude Code refused initialize: Unsupported request: initialize' });
    assert.equal(spawns[0].child.ended, true);
  }
  {
    const { prober, spawns } = makeProber({ launch: () => ({ error: 'Claude Code was not found.' }) });
    assert.deepEqual(await prober.probe('/a', '/a'), { ok: false, error: 'Claude Code was not found.' });
    assert.equal(spawns.length, 0);
  }
  {
    const { prober } = makeProber({
      spawn: () => {
        throw new Error('spawn EINVAL');
      },
    });
    assert.deepEqual(await prober.probe('/a', '/a'), { ok: false, error: 'Could not start Claude Code: spawn EINVAL' });
  }
  {
    const { prober, spawns } = makeProber({ timeoutMs: 20 });
    const r = await prober.probe('/a', '/a');
    assert.equal(r.ok, false);
    assert.match(r.error, /did not answer within 1s/);
    assert.equal(spawns[0].child.killed, true);
  }
});

test('dispose kills a running probe, and no probe starts after it', async () => {
  const { prober, spawns } = makeProber();
  const p = prober.probe('/a', '/a');
  prober.dispose();
  assert.equal(spawns[0].child.killed, true);
  assert.equal((await p).ok, false);
  assert.equal(prober.probe('/b', '/b'), undefined);
  assert.equal(spawns.length, 1);
});

test('against the stand-in claude: the list comes back and no session log is written', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'commands-probe-'));
  const config = path.join(root, 'config');
  const folder = path.join(root, 'work');
  fs.mkdirSync(config);
  fs.mkdirSync(folder);
  const eventsFile = path.join(root, 'events.jsonl');
  const standIn = path.join(__dirname, 'e2e', 'stand-in-claude.mjs');
  try {
    const prober = new CommandsProber({
      launch: () => ({ exe: standIn }),
      spawn: (exe, args, cwd) => spawn(process.execPath, [exe, ...args], { cwd, stdio: 'pipe', windowsHide: true, env: { ...process.env, CLAUDE_CONFIG_DIR: config, SESSIONSAI_E2E_EVENTS: eventsFile } }),
      log: () => undefined,
    });
    const r = await prober.probe(folder, folder);
    assert.equal(r.ok, true, r.error);
    const list = commandsFromInitialize(r.response, ['e2e-skill']);
    assert.ok(list.commands.includes('e2e-skill') && list.commands.includes('compact'), JSON.stringify(list.commands));
    assert.equal(list.details['e2e-command'].argumentHint, '<name>');
    // The process has exited by itself once stdin closed.
    // Without a line the stand-in has not ended yet: this is read while it writes (SA-638).
    const seen = () => fs.readFileSync(eventsFile, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l).event);
    for (let i = 0; i < 100 && !seen().includes('commands-probe-exit'); i++) await new Promise((res) => setTimeout(res, 50));
    assert.deepEqual(seen(), ['commands-probe-start', 'commands-probe-initialize', 'commands-probe-exit']);
    // Nothing under the config folder: no projects folder, so no session log.
    assert.deepEqual(fs.readdirSync(config), []);
  } finally {
    // On Windows the stand-in can still hold its folder for a moment after it exits (EPERM), so retry, and never let
    // a cleanup error replace the test's own result.
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      console.warn(`Left the test folder ${root} behind: ${err.code ?? err.message}`);
    }
  }
});

test('a reply and an error are whole when a character was cut between chunks (SA-750)', async () => {
  const { prober, spawns, logs } = makeProber();
  const done = prober.probe('/a', '/a');
  const response = { commands: [{ name: 'notes', description: 'Écrit une note 🎨', argumentHint: '' }] };
  emitCut(spawns[0].child.stdout, JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: spawns[0].child.requestId(), response } }) + '\n', '🎨');
  assert.deepEqual(await done, { ok: true, response });

  const failed = prober.probe('/b', '/b');
  emitCut(spawns[1].child.stderr, 'Error: it broke\n日本 is gone\n', '日');
  spawns[1].child.emit('exit', 1, null);
  assert.match((await failed).error, / before it answered: 日本 is gone$/);
  assert.ok(!logs.join('').includes('\uFFFD'), logs.join('\n'));
});

// ---------- What a probe's process started ends with it, and the session's folder stays (SA-842) ----------

/** A probe in a folder of its own, answered as `login`, by a process that stays until its stdin is closed or it is killed. */
async function answered(t, login, overrides) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'commands-probe-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const c = makeProber({ helperMs: 60_000, helperAskMs: 5, exitMs: 60_000, ...overrides });
  const done = c.prober.probe(folder, folder);
  const { child } = c.spawns[0];
  let gone = false;
  child.on('exit', () => (gone = true));
  child.account(login);
  assert.equal((await done).ok, true);
  /** Waits for the process to go; its folder is the session's, and is still there. */
  const exited = async () => {
    await until(() => gone, 'the process to exit');
    assert.ok(fs.existsSync(folder), "the session's folder stays");
  };
  return { ...c, folder, child, exited };
}

test('a key helper still running at the answer is given time to finish, and the menu does not wait for it', async (t) => {
  const { prober, folder, child, exited, logs } = await answered(t, 'key-helper-pending');
  assert.equal(prober.busy(folder), false);
  await until(() => child.later().length === 1, 'the login to be asked again');
  assert.equal(child.later()[0][0], 'initialize');
  child.account('key-helper-pending', child.later()[0][1]);
  await until(() => child.later().length === 2, 'it to be asked once more');
  assert.deepEqual([child.ended, child.killed], [false, false], 'still running');
  child.account('key-helper', child.later()[1][1]);
  assert.deepEqual([child.ended, child.killed], [true, false]);
  await exited();
  assert.ok(!logs.some((l) => /apiKeyHelper (failed|was)/.test(l)), logs.join('\n'));
});

test('stdin is closed at the answer when no key helper can be running, and for a setup-token once the settings say so', async (t) => {
  for (const login of ['api-key', 'key-helper', 'no-login', 'bedrock']) {
    const { child, exited } = await answered(t, login);
    assert.deepEqual([child.ended, child.killed, child.later()], [true, false, []], login);
    await exited();
  }
  const { child, exited } = await answered(t, 'setup-token');
  const [subtype, request_id] = child.later()[0];
  assert.equal(subtype, 'get_settings');
  assert.equal(child.ended, false);
  child.say({ type: 'control_response', response: { subtype: 'success', request_id, response: { effective: {} } } });
  assert.deepEqual([child.ended, child.killed], [true, false]);
  await exited();
});

test('a key helper that does not finish is ended with the process: after the limit, and when the window closes', async (t) => {
  for (const close of [false, true]) {
    const { prober, child, exited, logs } = await answered(t, 'key-helper-pending', close ? {} : { helperMs: 40 });
    if (close) {
      assert.equal(child.killed, false);
      prober.dispose();
      assert.equal(child.killed, true, 'at once');
    }
    await until(() => child.killed, 'the process to be killed');
    // What Claude Code writes when its helper is killed.
    child.stderr.emit('data', 'apiKeyHelper failed: exited 1\n');
    await exited();
    assert.equal(child.ended, false, 'never left to exit by itself, which would leave the helper');
    assert.equal(logs.some((l) => /apiKeyHelper was still running/.test(l)), !close);
    assert.ok(!logs.some((l) => /stderr/.test(l)), logs.join('\n'));
  }
});

test('after a timeout or dispose, an answer that still comes starts no wait for a helper', async () => {
  for (const close of [false, true]) {
    const { prober, spawns } = makeProber({ timeoutMs: close ? 60_000 : 20, helperAskMs: 1 });
    const done = prober.probe('/a', '/a');
    const { child } = spawns[0];
    // A kill takes a moment: the exit has not come yet.
    child.kill = () => (child.killed = true);
    if (close) prober.dispose();
    await until(() => child.killed, 'the process to be killed');
    child.account('key-helper-pending');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual([child.ended, child.later()], [false, []]);
    child.emit('exit', null, 'SIGTERM');
    await done;
  }
});

test("a failing helper's own words are kept out of the log and the reason", async () => {
  const { prober, spawns, logs } = makeProber();
  const done = prober.probe('/a', '/a');
  const { child } = spawns[0];
  child.stderr.emit('data', 'Warning: something else\napiKeyHel');
  child.stderr.emit('data', 'per failed: exited 3: made-up-secret one\nmade-up-secret two\n');
  child.stderr.emit('data', 'made-up-secret three');
  child.emit('exit', 1, null);
  assert.deepEqual(await done, { ok: false, error: 'Claude Code exited with code 1 before it answered: apiKeyHelper failed' });
  assert.deepEqual(logs.filter((l) => /stderr/.test(l)), ['Commands probe stderr: Warning: something else', 'Commands probe stderr: apiKeyHelper failed']);
  assert.ok(!/made-up-secret/.test(logs.join('\n')));
});
