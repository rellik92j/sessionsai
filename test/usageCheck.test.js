// "Check now" (src/usageCheck.ts): one short claude process with no session, asked get_usage, against a fake child.
// The replies are the fixture's get_usage lines (real shapes, made-up figures), with the check's own request id.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { emitCut, halves } = require('./helpers/splitOutput');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { UsageChecker, spawnUsageCheck, USAGE_CHECK_ARGS, USAGE_AUTO_CHECK_MS, autoCheckDue, shortReason } = require('../out/usageCheck');
const { SHORT_CHECK_DIR_OLD_MS } = require('../out/shortCheck');

/** Every check folder these tests make goes under this one, removed at the end. */
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-check-test-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
/** The check folders still under ROOT. */
const leftover = () => fs.readdirSync(ROOT);

const fixture = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'rate-limits.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
/**
 * The fixture's get_usage replies: with figures, an API-billed login's (no plan limits, no subscription), an older
 * CLI's refusal, and a subscription login's with no figures to give.
 */
const [REPLY, NO_LIMITS, REFUSED, NO_SCOPE] = fixture.filter((l) => l.type === 'control_response');
/** The login fixture's control replies (initialize's account, get_usage), by request id. */
const BILLING = Object.fromEntries(
  fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'login-billing.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((l) => l.type === 'control_response')
    .map((l) => [l.response.request_id, l]),
);

/** `settings`: what a get_settings request is answered with at once (no key helper set by default); null for no answer. */
function fakeSpawner({ exitOnEnd = true, settings = { effective: {} } } = {}) {
  const spawns = [];
  const spawn = (exe, args, cwd, ...rest) => {
    // Only the chat process gets an env to add (file checkpoints, SA-322): this spawn inherits the environment unchanged.
    assert.deepEqual(rest, [], 'spawned with no env argument');
    const child = new EventEmitter();
    child.written = [];
    child.ended = false;
    child.killed = false;
    child.stdin = Object.assign(new EventEmitter(), {
      write: (s) => {
        child.written.push(s);
        const { request, request_id } = JSON.parse(s);
        if (settings && request.subtype === 'get_settings') child.say({ type: 'control_response', response: { subtype: 'success', request_id, response: settings } });
      },
      end: () => {
        child.ended = true;
        if (exitOnEnd) setImmediate(() => child.emit('exit', 0, null));
      },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    };
    /** The id of the request the check wrote with this subtype. */
    const idOf = (subtype) => child.written.map((l) => JSON.parse(l)).find((m) => m.request.subtype === subtype).request_id;
    /** The get_usage request id the check wrote. */
    child.requestId = () => idOf('get_usage');
    /** Answers the check's `initialize` with one of the login fixture's replies (SA-160). */
    child.account = (name, id = idOf('initialize')) => child.say({ ...BILLING[`initialize-${name}`], response: { ...BILLING[`initialize-${name}`].response, request_id: id } });
    /** The requests written after the first two, as [subtype, id]. */
    child.later = () => child.written.slice(2).map((l) => JSON.parse(l)).map((m) => [m.request.subtype, m.request_id]);
    /** Writes lines to stdout, split across chunks the way a pipe may. */
    child.say = (...lines) => {
      const text = lines.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n';
      halves(text).forEach((chunk) => child.stdout.emit('data', chunk));
    };
    /** A fixture reply, answering the check's own request. */
    child.answer = (reply) => child.say({ ...reply, response: { ...reply.response, request_id: child.requestId() } });
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

function makeChecker(overrides = {}, spawner = fakeSpawner()) {
  const logs = [];
  const checker = new UsageChecker({ launch: () => ({ exe: '/bin/claude' }), tempRoot: ROOT, spawn: spawner.spawn, log: (l) => logs.push(l), accountWaitMs: 30, ...overrides });
  return { checker, spawns: spawner.spawns, logs };
}

const tick = () => new Promise((r) => setImmediate(r));

test('a check starts claude with no session in a new folder of its own, asks get_usage, and reads the reply', async () => {
  const { checker, spawns } = makeChecker();
  const done = checker.check();
  assert.equal(checker.busy, true);
  assert.equal(spawns.length, 1);
  const { exe, args, cwd, child } = spawns[0];
  assert.equal(exe, '/bin/claude');
  // A new folder under the temp root, never the root itself, there while the process runs.
  assert.equal(path.dirname(cwd), ROOT);
  assert.ok(path.basename(cwd).startsWith('sessionsai-usage-'), cwd);
  assert.ok(fs.statSync(cwd).isDirectory());
  if (process.platform !== 'win32') assert.equal(fs.statSync(cwd).mode & 0o777, 0o700, 'only this user can open it');
  assert.deepEqual(args, [...USAGE_CHECK_ARGS]);
  assert.ok(!args.some((a) => a.startsWith('--resume')), 'no session is resumed');
  for (const flag of ['--no-session-persistence', '--strict-mcp-config']) assert.ok(args.includes(flag), flag);
  // The user's own settings, as a chat reads them, for a key or a provider set there (SA-775); no hook of theirs runs.
  assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
  // Nor does a command that signs in to a cloud provider or supplies its credentials or headers: empty is not set.
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.equal(settings.disableAllHooks, true);
  for (const key of ['awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'customHeadersHelper', 'proxyAuthHelper']) assert.equal(settings[key], '', key);
  assert.ok(!('apiKeyHelper' in settings), 'the key helper decides the login');
  // `initialize` first, for the account (SA-160), then get_usage, both at once.
  assert.equal(JSON.parse(child.written[0]).request.subtype, 'initialize');
  assert.deepEqual(JSON.parse(child.written[1]), { type: 'control_request', request_id: child.requestId(), request: { subtype: 'get_usage', skip_behaviors: true } });
  // Other lines, one not JSON and a reply to some other request come first: all skipped.
  child.say('not json', { type: 'system', subtype: 'unknown_thing' }, { ...REPLY, response: { ...REPLY.response, request_id: 'someone-else' } });
  await tick();
  assert.equal(checker.busy, true);
  child.answer(REPLY);
  const r = await done;
  assert.equal(r.ok, true);
  assert.deepEqual(r.limits.windows.map((w) => [w.id, w.usedPct]), [['five_hour', 61], ['seven_day', 9]]);
  assert.ok(r.limits.at > Date.now() - 5000, 'read now');
  // Then stdin closes and the process exits by itself, so the next click starts a new check.
  assert.equal(child.ended, true);
  assert.equal(child.killed, false);
  assert.equal(checker.busy, false);
  // Once it has exited, its folder is removed.
  await tick();
  assert.equal(fs.existsSync(cwd), false, 'the folder is removed');
});

test('a click while a check runs is ignored: no second process', async () => {
  const { checker, spawns } = makeChecker();
  const first = checker.check();
  assert.equal(checker.check(), undefined);
  assert.equal(checker.check(), undefined);
  assert.equal(spawns.length, 1);
  spawns[0].child.answer(REPLY);
  assert.equal((await first).ok, true);
  // Once it has answered, a new click checks again.
  const second = checker.check();
  assert.ok(second);
  assert.equal(spawns.length, 2);
  spawns[1].child.answer(REPLY);
  await second;
});

test('a check fails with the reason: no CLI, refused, no limits, early exit, and timeout', async () => {
  // The executable could not be found: nothing is spawned.
  let c = makeChecker({ launch: () => ({ error: 'Claude Code CLI not found.' }) });
  assert.deepEqual(await c.checker.check(), { ok: false, error: 'Claude Code CLI not found.' });
  assert.equal(c.spawns.length, 0);
  assert.equal(c.checker.busy, false);

  // spawn() throws (a .cmd shim with no shell), and the error event (ENOENT) after it returned.
  c = makeChecker({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
  });
  assert.deepEqual(await c.checker.check(), { ok: false, error: 'Could not start Claude Code: spawn EINVAL' });
  c = makeChecker();
  let done = c.checker.check();
  c.spawns[0].child.emit('error', new Error('spawn claude ENOENT'));
  assert.deepEqual(await done, { ok: false, error: 'Could not start Claude Code: spawn claude ENOENT' });

  // An older CLI refuses get_usage.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.answer(REFUSED);
  assert.deepEqual(await done, { ok: false, error: 'Claude Code could not report usage: Unsupported request: get_usage' });

  // A subscription login with no figures to give (no profile scope) has no plan limits to show.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.answer(NO_SCOPE);
  assert.deepEqual(await done, { ok: false, error: 'This login has no plan usage limits to show.' });

  // The process exits before it answers: the last stderr line says why.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.stderr.emit('data', 'Error: not logged in\n');
  c.spawns[0].child.emit('exit', 1, null);
  assert.deepEqual(await done, { ok: false, error: 'Claude Code exited with code 1 before it answered: Error: not logged in' });

  // No answer in time: the process is killed.
  c = makeChecker({ timeoutMs: 20 });
  done = c.checker.check();
  assert.deepEqual(await done, { ok: false, error: 'Claude Code did not answer within 1s.' });
  assert.equal(c.spawns[0].child.killed, true);
  assert.equal(c.checker.busy, false);
});

test('an API-key login is an answer, not a failure: initialize says a key is in use (SA-160)', async () => {
  const { checker, spawns, logs } = makeChecker();
  let done = checker.check();
  spawns[0].child.account('api-key');
  spawns[0].child.answer(NO_LIMITS);
  assert.deepEqual(await done, { ok: true, billing: { billing: 'api', kind: 'API key' } });
  assert.equal(spawns[0].child.ended, true, 'stdin closed, as after any answer');
  assert.ok(logs.includes('Usage check: API billing (API key), no plan limits apply'), logs.join('\n'));

  // The account may come after get_usage's reply: the check waits for it.
  done = checker.check();
  spawns[1].child.answer(NO_LIMITS);
  await tick();
  assert.equal(checker.busy, true, 'waiting for the account');
  spawns[1].child.account('console');
  assert.deepEqual(await done, { ok: true, billing: { billing: 'api', kind: 'Console login' } });

  // A plan's figures need no account.
  const plan = checker.check();
  spawns[2].child.answer(REPLY);
  const r = await plan;
  assert.deepEqual(r.ok && r.billing, { billing: 'plan', kind: 'Claude Plan-test' });
  assert.equal(r.limits.windows.length, 2);
});

test('a setup-token subscription, which gets the same get_usage reply as an API key, has no plan limits to show (SA-160)', async () => {
  const { checker, spawns } = makeChecker();
  let done = checker.check();
  spawns[0].child.account('setup-token');
  spawns[0].child.answer(NO_LIMITS);
  // Marked as a login with no API key in use, so a billing learned earlier as API goes back to unknown.
  assert.deepEqual(await done, { ok: false, error: 'This login has no plan usage limits to show.', noApiKey: true, otherLogin: true });
  // No login at all is not another login: the key may be in a project's settings (SA-775).
  const none = makeChecker();
  done = none.checker.check();
  none.spawns[0].child.account('no-login');
  none.spawns[0].child.answer(NO_LIMITS);
  assert.deepEqual(await done, { ok: false, error: 'This login has no plan usage limits to show.', noApiKey: true });
  // An older CLI that never answers initialize, or refuses it: the same, once the short wait is over, but unmarked:
  // nothing says no key is in use.
  done = checker.check();
  spawns[1].child.answer(NO_LIMITS);
  assert.deepEqual(await done, { ok: false, error: 'This login has no plan usage limits to show.' });
  done = checker.check();
  const initId = JSON.parse(spawns[2].child.written[0]).request_id;
  spawns[2].child.say({ type: 'control_response', response: { subtype: 'error', request_id: initId, error: 'Unsupported request: initialize' } });
  spawns[2].child.answer(NO_LIMITS);
  assert.deepEqual(await done, { ok: false, error: 'This login has no plan usage limits to show.' });
});

/** Waits until `f` returns something truthy, and returns it. */
async function until(f) {
  for (let i = 0; i < 500; i++) {
    const v = f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.fail(`never: ${f}`);
}

/**
 * A check answered as `login` (undefined: `initialize` is refused), by a process that stays until it is killed or its
 * stdin is closed. It answers get_settings only where a test does.
 */
async function answered(login, overrides) {
  const c = makeChecker({ helperMs: 60_000, helperAskMs: 5, exitMs: 60_000, ...overrides }, fakeSpawner({ settings: null }));
  const done = c.checker.check();
  const { child, cwd } = c.spawns[0];
  if (login) child.account(login);
  else child.say({ type: 'control_response', response: { subtype: 'error', request_id: JSON.parse(child.written[0]).request_id, error: 'made up' } });
  child.answer(NO_LIMITS);
  return { ...c, child, cwd, result: await done };
}

const HELPER_BILLING = { ok: true, billing: { billing: 'api', kind: 'API key from apiKeyHelper' } };

test('a key helper still running at the answer is given time to finish, and the answer does not wait for it (SA-843)', async () => {
  const { checker, child, cwd, logs, result } = await answered('key-helper-pending');
  assert.deepEqual(result, HELPER_BILLING);
  assert.equal(checker.busy, false);
  // Claude Code is asked again until it names the helper's key, one question at a time.
  const [subtype, id] = await until(() => child.later()[0]);
  assert.equal(subtype, 'initialize');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(child.later().length, 1);
  child.account('key-helper-pending', id);
  await until(() => child.later().length === 2);
  assert.deepEqual([child.ended, child.killed], [false, false], 'still running');
  child.account('key-helper', child.later()[1][1]);
  assert.deepEqual([child.ended, child.killed], [true, false], 'left to exit by itself');
  await until(() => !fs.existsSync(cwd));
  assert.equal(child.later().length, 2);
  assert.ok(!/apiKeyHelper (failed|was)/.test(logs.join('\n')), logs.join('\n'));
});

test('a key helper that does not finish is ended with the check, and is not said to have failed (SA-843)', async () => {
  const { child, cwd, logs, result } = await answered('key-helper-pending', { helperMs: 40 });
  assert.deepEqual(result, HELPER_BILLING);
  await until(() => child.killed);
  assert.equal(child.ended, false, 'never left to exit by itself, which would leave the helper');
  // What Claude Code writes when its helper is killed.
  child.stderr.emit('data', 'apiKeyHelper failed: exited 1\n');
  await until(() => !fs.existsSync(cwd));
  assert.ok(logs.some((l) => /apiKeyHelper was still running/.test(l)), logs.join('\n'));
  assert.ok(!logs.some((l) => /stderr/.test(l)), logs.join('\n'));
});

test('closing the window while a key helper is waited for ends every check still there, and their folders go (SA-843)', async () => {
  const { checker, spawns, child, cwd } = await answered('key-helper-pending');
  const second = checker.check();
  spawns[1].child.account('key-helper-pending');
  spawns[1].child.answer(NO_LIMITS);
  await second;
  assert.deepEqual([child.killed, spawns[1].child.killed], [false, false], 'a new check does not end the helper of the last one');
  checker.dispose();
  assert.deepEqual([child.killed, spawns[1].child.killed], [true, true]);
  await until(() => !fs.existsSync(cwd) && !fs.existsSync(spawns[1].cwd));
});

/** Answers the check's get_settings, its first request after the answer. */
const settings = (child, response) => {
  const [subtype, id] = child.later()[0];
  assert.equal(subtype, 'get_settings');
  child.say({ type: 'control_response', response: { request_id: id, ...response } });
};
const HELPER_SET = { subtype: 'success', response: { effective: { apiKeyHelper: 'made-up-command' } } };

test('a setup-token login is not killed when no key helper is set; with one, the helper gets its time (SA-843)', async () => {
  const none = await answered('setup-token');
  settings(none.child, { subtype: 'success', response: { effective: {} } });
  assert.deepEqual([none.child.ended, none.child.killed], [true, false]);
  await until(() => !fs.existsSync(none.cwd));
  const { child, cwd, logs } = await answered('setup-token');
  settings(child, { subtype: 'success', response: { effective: { apiKeyHelper: 'made-up-command', env: { X: 'made-up-secret' } } } });
  assert.deepEqual([child.ended, child.killed], [false, false]);
  const [, id] = await until(() => child.later()[1]);
  child.account('key-helper', id);
  assert.deepEqual([child.ended, child.killed], [true, false]);
  await until(() => !fs.existsSync(cwd));
  assert.ok(!/made-up/.test(logs.join('\n')), 'the settings are not logged');
});

test('a login that does not name the key helper is no sign that it has finished: only the settings can say none is set (SA-842)', async () => {
  // Claude Code starts a helper on these too, and never says when it has ended. Undefined: `initialize` is refused.
  for (const login of ['bedrock', 'vertex', 'api-key', 'console', 'no-login', 'no-account', undefined]) {
    const none = await answered(login);
    settings(none.child, { subtype: 'success', response: { effective: {} } });
    assert.deepEqual([none.child.ended, none.child.killed], [true, false], `${login}: no helper set`);
    await until(() => !fs.existsSync(none.cwd));

    // One set, or a CLI that doesn't say: the usage line has its answer, and the process is ended with what it started.
    for (const response of [HELPER_SET, { subtype: 'success', response: {} }, { subtype: 'error', error: 'Unsupported request: get_settings' }]) {
      const { checker, child, cwd, logs } = await answered(login, { helperMs: 60 });
      assert.equal(checker.busy, false);
      settings(child, response);
      const [, id] = await until(() => child.later()[1]);
      if (login) child.account(login, id);
      else child.say({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'made up' } });
      assert.deepEqual([child.ended, child.killed], [false, false], `${login}: may still be running`);
      await until(() => child.killed);
      assert.equal(child.ended, false, `${login}: never left to exit by itself`);
      await until(() => !fs.existsSync(cwd));
      assert.ok(!/was still running|made-up/.test(logs.join('\n')), logs.join('\n'));
      assert.ok(logs.some((l) => /apiKeyHelper may still have been running/.test(l)), logs.join('\n'));
    }
  }
});

test("the check's process is killed with what it started (SA-775)", async (t) => {
  // Starts a process of its own that never ends, says its pid, and stays. On Windows, Node ends its children with itself
  // unless they are detached, which Claude Code does not: detached there, a plain kill leaves it. Elsewhere detached
  // would take it out of the process group that the check ends.
  const script =
    "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' }); console.log(String(c.pid)); setInterval(() => {}, 1000);";
  const proc = spawnUsageCheck(process.execPath, ['-e', script], ROOT);
  const exited = new Promise((r) => proc.on('exit', r));
  const pid = Number(await new Promise((r) => proc.stdout.on('data', (d) => r(String(d)))));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  t.after(() => alive() && process.kill(pid));
  assert.ok(alive());
  proc.kill();
  await exited;
  for (let i = 0; alive() && i < 100; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(alive(), false);
});

test("a failing helper's own words are kept out of the log and the reason (SA-775)", async () => {
  const { checker, spawns, logs } = makeChecker();
  const done = checker.check();
  const { child } = spawns[0];
  child.stderr.emit('data', 'Warning: something else\napiKeyHel');
  child.stderr.emit('data', 'per failed: exited 3: made-up-secret one\nmade-up-secret two\n');
  child.stderr.emit('data', 'made-up-secret three');
  child.emit('exit', 1, null);
  assert.deepEqual(await done, { ok: false, error: 'Claude Code exited with code 1 before it answered: apiKeyHelper failed' });
  assert.deepEqual(logs.filter((l) => /stderr/.test(l)), ['Usage check stderr: Warning: something else', 'Usage check stderr: apiKeyHelper failed']);
  assert.ok(!/made-up-secret/.test(logs.join('\n')));
  await tick();
});

test("a check's folder that could not be removed goes later, or at the next check; so does an old one of another window (SA-775)", async (t) => {
  const real = fs.rmSync;
  let busy = true;
  t.after(() => {
    fs.rmSync = real;
  });
  fs.rmSync = (dir, opts) => {
    if (busy && path.dirname(String(dir)) === ROOT) throw new Error('EBUSY: made up');
    return real(dir, opts);
  };
  const run = async (c, n) => {
    const done = c.checker.check();
    c.spawns[n].child.answer(REPLY);
    await done;
    await tick();
    return c.spawns[n].cwd;
  };
  // Tried again by itself a little later.
  let c = makeChecker({ dirRetryMs: 20 });
  let cwd = await run(c, 0);
  assert.ok(fs.existsSync(cwd));
  busy = false;
  for (let i = 0; fs.existsSync(cwd) && i < 100; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.existsSync(cwd), false);
  // At the next check. An old empty folder goes then too; a new one may be another window's running check, and one with
  // anything in it is not touched.
  busy = true;
  c = makeChecker({ dirRetryMs: 60_000 });
  cwd = await run(c, 0);
  busy = false;
  const [old, young, full] = ['old', 'young', 'full'].map((n) => path.join(ROOT, `sessionsai-usage-${n}`));
  for (const dir of [old, young, full]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(full, 'x'), '');
  const then = new Date(Date.now() - SHORT_CHECK_DIR_OLD_MS - 60_000);
  for (const dir of [old, full]) fs.utimesSync(dir, then, then);
  await run(c, 1);
  assert.deepEqual([cwd, old, young, full].map((dir) => fs.existsSync(dir)), [false, false, true, true]);
  for (const dir of [young, full]) real(dir, { recursive: true });
});

test("a seat billed by usage is an answer, with Claude Code's spend figure (SA-160)", async () => {
  const { checker, spawns, logs } = makeChecker();
  const done = checker.check();
  spawns[0].child.account('enterprise');
  spawns[0].child.answer(BILLING['usage-enterprise-spend-limit']);
  const r = await done;
  assert.deepEqual(r, { ok: true, billing: { billing: 'usage', kind: 'Claude Enterprise, billed by usage', reported: { used: 125.5, currency: 'USD', limit: 500, pct: 25, note: 'Synthetic disclaimer about how spend is counted.' } } });
  assert.ok(logs.includes('Usage check: Claude Enterprise, billed by usage, no plan limits apply'), logs.join('\n'));
});

test('a process that does not exit after answering is killed; dispose() kills a running check', async () => {
  const spawner = fakeSpawner({ exitOnEnd: false });
  let c = makeChecker({ exitMs: 20 }, spawner);
  const done = c.checker.check();
  c.spawns[0].child.answer(REPLY);
  assert.equal((await done).ok, true);
  assert.equal(c.spawns[0].child.ended, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(c.spawns[0].child.killed, true);

  // The window closes mid-check.
  c = makeChecker();
  const running = c.checker.check();
  c.checker.dispose();
  assert.deepEqual(await running, { ok: false, error: 'The check was stopped.' });
  assert.equal(c.spawns[0].child.killed, true);
  assert.equal(c.checker.check(), undefined, 'no check after dispose');
});

test('the check folder is removed after every outcome, and none is made when there is no CLI', async () => {
  const removed = async () => {
    await tick();
    await tick();
    assert.deepEqual(leftover(), [], 'no check folder is left behind');
  };
  // The tests above left none behind, once their last exits have arrived.
  await removed();
  // No CLI: no folder at all.
  let c = makeChecker({ launch: () => ({ error: 'Claude Code CLI not found.' }) });
  await c.checker.check();
  assert.deepEqual(leftover(), []);

  // spawn() throws: removed at once.
  c = makeChecker({
    spawn: () => {
      throw new Error('spawn EINVAL');
    },
  });
  assert.equal((await c.checker.check()).ok, false);
  assert.deepEqual(leftover(), []);

  // ENOENT after spawn() returned.
  c = makeChecker();
  let done = c.checker.check();
  assert.equal(leftover().length, 1, 'the folder is there while the check runs');
  c.spawns[0].child.emit('error', new Error('spawn claude ENOENT'));
  await done;
  await removed();

  // A refusal, then the exit that follows the closed stdin.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.answer(REFUSED);
  await done;
  await removed();

  // An exit before the answer.
  c = makeChecker();
  done = c.checker.check();
  c.spawns[0].child.emit('exit', 1, null);
  await done;
  await removed();

  // A timeout: killed, then removed when the exit arrives.
  c = makeChecker({ timeoutMs: 20 });
  await c.checker.check();
  await removed();

  // The window closes mid-check.
  c = makeChecker();
  done = c.checker.check();
  c.checker.dispose();
  await done;
  await removed();
});

test('dispose() in the grace period after the answer still kills the process, and its folder goes', async () => {
  const c = makeChecker({ exitMs: 60_000 }, fakeSpawner({ exitOnEnd: false }));
  const done = c.checker.check();
  const { child, cwd } = c.spawns[0];
  child.answer(REPLY);
  assert.equal((await done).ok, true);
  // Answered and stdin closed, but the process has not exited yet. The next click may start a new check...
  assert.equal(c.checker.busy, false);
  assert.equal(child.ended, true);
  assert.equal(child.killed, false);
  assert.ok(fs.existsSync(cwd));
  // ...and closing the window now kills it at once, rather than leaving it to the (here 60 s) timer.
  c.checker.dispose();
  assert.equal(child.killed, true);
  await tick();
  assert.equal(fs.existsSync(cwd), false);
});

test('a long failure reason is cut to one short line for the Plan usage line', () => {
  assert.equal(shortReason('Claude Code exited with code 1.'), 'Claude Code exited with code 1.');
  const long = `Claude Code exited with code 1 before it answered: ${'x'.repeat(300)}`;
  const cut = shortReason(long);
  assert.equal(cut.length, 120);
  assert.ok(cut.endsWith('…'));
  assert.ok(long.startsWith(cut.slice(0, -1)));
  assert.equal(shortReason('one\n  two\r\nthree'), 'one two three');
});

test('the check by itself is due once the figures are older than the threshold, and not again sooner than that', () => {
  assert.equal(USAGE_AUTO_CHECK_MS, 15 * 60_000);
  const MIN = 60_000;
  const T = Date.parse('2026-11-29T10:00:00Z');
  // A fake clock: the figures were read at T; nothing has been tried since.
  let now = T;
  let tried;
  const due = () => autoCheckDue(now, T, tried);
  now = T + 14 * MIN;
  assert.equal(due(), false, 'not yet old');
  now = T + 15 * MIN;
  assert.equal(due(), true, 'old at the threshold itself');
  // A check starts and fails (no new figures): not tried again for another threshold.
  tried = now;
  now += 14 * MIN;
  assert.equal(due(), false, 'a failed check is not retried sooner');
  now += MIN;
  assert.equal(due(), true, 'tried again a threshold later');
  // Check now a minute ago resets the clock, even with old figures.
  tried = now - MIN;
  assert.equal(due(), false);
  // New figures from any source (a chat turn, another window): not due until they are old in turn.
  assert.equal(autoCheckDue(now, now - MIN, undefined), false);
  // No figures read yet: never due by itself.
  assert.equal(autoCheckDue(now, undefined, undefined), false);
  // A shorter threshold is honoured.
  assert.equal(autoCheckDue(T + 2 * MIN, T, undefined, MIN), true);
});

test('a refusal and an error are whole when a character was cut between chunks (SA-750)', async () => {
  let c = makeChecker();
  let done = c.checker.check();
  emitCut(c.spawns[0].child.stdout, JSON.stringify({ ...REFUSED, response: { ...REFUSED.response, request_id: c.spawns[0].child.requestId(), error: 'usage indisponible 🎨' } }) + '\n', '🎨');
  assert.deepEqual(await done, { ok: false, error: 'Claude Code could not report usage: usage indisponible 🎨' });

  c = makeChecker();
  done = c.checker.check();
  emitCut(c.spawns[0].child.stderr, 'Error: it broke\n日本 is gone\n', '日');
  c.spawns[0].child.emit('exit', 1, null);
  assert.match((await done).error, / before it answered: 日本 is gone$/);
  assert.ok(!c.logs.join('').includes('\uFFFD'), c.logs.join('\n'));
});
