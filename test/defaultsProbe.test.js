// The chat bar's defaults probe (src/defaultsProbe.ts, SA-266): one short claude process with no session, in a new
// empty folder of its own, asked `get_settings` and nothing else, for the model and effort Claude Code applies where
// no settings file decides. Against a fake child, and once against the e2e stand-in `claude`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { emitCut, halves } = require('./helpers/splitOutput');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DefaultsProber, DEFAULTS_PROBE_ARGS, DEFAULTS_PROBE_DIR_PREFIX, appliedFromSettings, managedFromSettings, defaultsProbeArgs } = require('../out/defaultsProbe');

const fixture = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'get-settings.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
const reply = (id) => fixture.find((l) => l.response.request_id === id);

function fakeSpawner() {
  const spawns = [];
  const spawn = (exe, args, cwd, ...rest) => {
    // Only the chat process gets an env to add (file checkpoints, SA-322): this spawn inherits the environment unchanged.
    assert.deepEqual(rest, [], 'spawned with no env argument');
    const child = new EventEmitter();
    child.written = [];
    child.ended = false;
    child.killed = false;
    child.cwdExisted = fs.existsSync(cwd);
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
    child.answer = (r = reply('own-level')) => child.say({ ...r, response: { ...r.response, request_id: child.requestId() } });
    spawns.push({ exe, args, cwd, child });
    return child;
  };
  return { spawns, spawn };
}

function makeProber(overrides = {}) {
  const spawner = fakeSpawner();
  const logs = [];
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'defaults-probe-test-'));
  const prober = new DefaultsProber({ launch: () => ({ exe: '/bin/claude' }), spawn: spawner.spawn, log: (l) => logs.push(l), tempRoot, ...overrides });
  return { prober, spawns: spawner.spawns, logs, tempRoot };
}

const tick = () => new Promise((r) => setImmediate(r));
const until = async (f, what) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(f(), what);
};

test('the args: no session, no turn, the user settings only, hooks off, and --model only when given', () => {
  for (const args of [defaultsProbeArgs(), defaultsProbeArgs('claude-haiku-5-5')]) {
    assert.ok(!args.some((a) => a.startsWith('--resume') || a === '--session-id' || a === '--continue'), args.join(' '));
    for (const flag of ['-p', '--no-session-persistence', '--strict-mcp-config']) assert.ok(args.includes(flag), flag);
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user', "no project's settings or hooks");
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), { disableAllHooks: true });
  }
  assert.deepEqual(defaultsProbeArgs(), [...DEFAULTS_PROBE_ARGS]);
  assert.deepEqual(defaultsProbeArgs('claude-haiku-5-5').slice(-2), ['--model', 'claude-haiku-5-5']);
});

test("appliedFromSettings reads the applied model and effort, and skips everything else", () => {
  assert.deepEqual(appliedFromSettings(reply('own-level').response.response), { model: 'claude-haiku-5-5', effort: 'medium' });
  assert.deepEqual(appliedFromSettings(reply('no-level').response.response), { model: 'claude-haiku-4-5', effort: null }, 'a model with no level');
  assert.deepEqual(appliedFromSettings(reply('no-model-given').response.response), { model: 'claude-opus-5-5', effort: 'medium' }, 'an unknown field is skipped');
  assert.equal(appliedFromSettings(reply('older-cli').response.response), undefined, 'an older CLI with no applied block');
  for (const bad of [undefined, null, 'text', [], { applied: [] }, { applied: { model: '-rf', effort: 'Not A Level!' } }, { applied: { model: 7, effort: 3 } }]) {
    assert.equal(appliedFromSettings(bad), undefined, JSON.stringify(bad));
  }
  assert.deepEqual(appliedFromSettings({ applied: { model: 'claude-opus-5-5', effort: 42 } }), { model: 'claude-opus-5-5' });
});

// SA-192: Claude Code's own composed managed tier, whichever source it came from.
test('managedFromSettings reads the policySettings source, null for none, undefined when the reply cannot say', () => {
  assert.deepEqual(managedFromSettings(reply('managed').response.response), { model: 'sonnet', effortLevel: 'high', permissions: { defaultMode: 'plan', deny: ['Bash(rm:*)'] } });
  assert.equal(managedFromSettings(reply('own-level').response.response), null, 'sources with no policySettings: none apply');
  assert.equal(managedFromSettings(reply('older-cli').response.response), null);
  assert.equal(managedFromSettings(reply('no-sources').response.response), undefined, 'no sources list: an older CLI');
  assert.equal(managedFromSettings(reply('managed-malformed').response.response), undefined, 'a policySettings entry that is not an object');
  for (const bad of [undefined, null, 'text', [], { sources: 'x' }, { sources: {} }]) {
    assert.equal(managedFromSettings(bad), undefined, JSON.stringify(bad));
  }
});

test('the prober keeps the managed settings with the answer, and leaves them out when the reply cannot say', async () => {
  const { prober, spawns, tempRoot } = makeProber();
  try {
    const a = prober.probe(undefined, 's');
    spawns[0].child.answer(reply('managed'));
    const r = await a;
    assert.deepEqual(r.managed, { model: 'sonnet', effortLevel: 'high', permissions: { defaultMode: 'plan', deny: ['Bash(rm:*)'] } });
    assert.deepEqual(prober.managed(undefined), r.managed);
    const b = prober.probe('claude-opus-5-5', 's');
    spawns[1].child.answer(reply('no-sources'));
    const rb = await b;
    assert.ok(rb.ok && !('managed' in rb), 'no managed key from an older CLI');
    assert.equal(prober.managed('claude-opus-5-5'), undefined);
    assert.equal(prober.managed('claude-haiku-5-5'), undefined, 'no answer yet');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a probe runs in a new folder of its own, sends only get_settings, keeps the answer, and removes the folder', async () => {
  const { prober, spawns, tempRoot } = makeProber();
  try {
    const done = prober.probe('claude-haiku-5-5', 'stamp-1');
    assert.equal(prober.busy('Claude-Haiku-5-5'), true, 'keyed by the name in lower case');
    assert.equal(spawns.length, 1);
    const { exe, args, cwd, child } = spawns[0];
    assert.equal(exe, '/bin/claude');
    assert.deepEqual(args, defaultsProbeArgs('claude-haiku-5-5'));
    assert.equal(path.dirname(cwd), tempRoot);
    assert.ok(path.basename(cwd).startsWith(DEFAULTS_PROBE_DIR_PREFIX));
    assert.equal(child.cwdExisted, true);
    // One line, the get_settings request, and never a user line: no turn runs, so no session is written.
    assert.equal(child.written.length, 1);
    assert.deepEqual(JSON.parse(child.written[0]), { type: 'control_request', request_id: child.requestId(), request: { subtype: 'get_settings' } });
    // A line not JSON, another event, and a reply to another request are skipped.
    child.say('not json', { type: 'system', subtype: 'hook_started' }, { ...reply('no-level'), response: { ...reply('no-level').response, request_id: 'someone-else' } });
    await tick();
    assert.equal(prober.answer('claude-haiku-5-5'), undefined);
    child.answer();
    const r = await done;
    // SA-192: the reply lists sources with no policySettings entry, so no managed settings apply.
    assert.deepEqual(r, { ok: true, applied: { model: 'claude-haiku-5-5', effort: 'medium' }, managed: null });
    assert.equal(prober.managed('claude-haiku-5-5'), null);
    assert.deepEqual(prober.answer('claude-haiku-5-5'), { model: 'claude-haiku-5-5', effort: 'medium' });
    // Then stdin closes, it exits by itself, and its folder goes.
    assert.equal(child.ended, true);
    assert.equal(child.killed, false);
    await until(() => !fs.existsSync(cwd), 'the folder to be removed');
    assert.equal(child.written.length, 1, 'nothing more was written');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('one probe per model at a time; an answer stands for freshMs under its stamp, and a new stamp asks again', async () => {
  let now = 1_000;
  const { prober, spawns, tempRoot } = makeProber({ now: () => now, freshMs: 60_000 });
  try {
    const a = prober.probe(undefined, 's1');
    assert.equal(prober.probe(undefined, 's1'), a, 'joins the running one');
    assert.equal(prober.probe('', 's1'), a, "'' is no model too");
    const b = prober.probe('opus', 's1');
    assert.notEqual(b, a);
    assert.equal(spawns.length, 2);
    assert.ok(!spawns[0].args.includes('--model'));
    spawns[0].child.answer(reply('no-model-given'));
    spawns[1].child.answer();
    await a;
    await b;
    assert.deepEqual(prober.answer(undefined), { model: 'claude-opus-5-5', effort: 'medium' });
    now += 59_000;
    assert.equal(prober.probe(undefined, 's1'), undefined, 'still fresh');
    const again = prober.probe(undefined, 's2');
    assert.ok(again, 'a new stamp: the CLI or the settings changed');
    assert.deepEqual(prober.answer(undefined), { model: 'claude-opus-5-5', effort: 'medium' }, 'the old answer stays until the new one');
    spawns[2].child.answer(reply('no-level'));
    await again;
    assert.deepEqual(prober.answer(undefined), { model: 'claude-haiku-4-5', effort: null });
    assert.equal(prober.managed(undefined, 's2', true), null);
    now += 61_000;
    assert.equal(prober.managed(undefined, 's2'), null, 'the last answer, however old');
    assert.equal(prober.managed(undefined, 's2', true), undefined, 'not when it has to be fresh (SA-610)');
    assert.ok(prober.probe(undefined, 's2'), 'stale: asked again');
    spawns[3].child.answer();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a failed probe gives why, is logged, keeps no answer, and is not tried again under its stamp until retryMs', async () => {
  let now = 1_000;
  const { prober, spawns, logs, tempRoot } = makeProber({ now: () => now, retryMs: 60_000 });
  try {
    const first = prober.probe('claude-fable-5-2', 's1');
    spawns[0].child.stderr.emit('data', 'Error: something synthetic went wrong\n');
    spawns[0].child.emit('exit', 1, null);
    const r = await first;
    assert.equal(r.ok, false);
    assert.match(r.error, /exited with code 1 before it answered: Error: something synthetic went wrong/);
    assert.ok(logs.some((l) => /Defaults probe for claude-fable-5-2 failed: .*code 1/.test(l)), logs.join('\n'));
    assert.equal(prober.answer('claude-fable-5-2'), undefined);
    await until(() => !fs.existsSync(spawns[0].cwd), 'the folder to be removed after a failure too');
    now += 59_000;
    assert.equal(prober.probe('claude-fable-5-2', 's1'), undefined, 'too soon');
    assert.ok(prober.probe('claude-fable-5-2', 's2'), 'a new stamp is tried at once');
    spawns[1].child.answer();
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('a refusal, a reply with no applied block, no executable, a spawn that throws, and no answer in time are failures', async () => {
  const { prober, spawns, tempRoot } = makeProber();
  try {
    {
      const p = prober.probe('a');
      spawns[0].child.say({ type: 'control_response', response: { subtype: 'error', request_id: spawns[0].child.requestId(), error: 'Unsupported request: get_settings' } });
      assert.deepEqual(await p, { ok: false, error: 'Claude Code refused get_settings: Unsupported request: get_settings' });
      assert.equal(spawns[0].child.ended, true);
    }
    {
      const p = prober.probe('b');
      spawns[1].child.answer(reply('older-cli'));
      assert.equal((await p).ok, false);
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  {
    const { prober, spawns, tempRoot } = makeProber({ launch: () => ({ error: 'Claude Code was not found.' }) });
    assert.deepEqual(await prober.probe('a'), { ok: false, error: 'Claude Code was not found.' });
    assert.equal(spawns.length, 0);
    assert.deepEqual(fs.readdirSync(tempRoot), [], 'no folder made');
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  {
    const { prober, tempRoot } = makeProber({
      spawn: () => {
        throw new Error('spawn EINVAL');
      },
    });
    assert.deepEqual(await prober.probe('a'), { ok: false, error: 'Could not start Claude Code: spawn EINVAL' });
    assert.deepEqual(fs.readdirSync(tempRoot), [], 'its folder removed');
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  {
    const { prober, spawns, tempRoot } = makeProber({ timeoutMs: 20 });
    const r = await prober.probe('a');
    assert.equal(r.ok, false);
    assert.match(r.error, /did not answer within 1s/);
    assert.equal(spawns[0].child.killed, true);
    await until(() => fs.readdirSync(tempRoot).length === 0, 'the folder to be removed');
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
  {
    const { prober, spawns, tempRoot } = makeProber();
    assert.equal(prober.probe('-rf'), undefined, 'no model name, nothing on the command line');
    assert.equal(spawns.length, 0);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('dispose kills a running probe, and no probe starts after it', async () => {
  const { prober, spawns, tempRoot } = makeProber();
  try {
    const p = prober.probe('a');
    prober.dispose();
    assert.equal(spawns[0].child.killed, true);
    assert.equal((await p).ok, false);
    assert.equal(prober.probe('b'), undefined);
    assert.equal(spawns.length, 1);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('against the stand-in claude: the model and its own level come back, and nothing is left behind', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'defaults-probe-'));
  const config = path.join(root, 'config');
  const temp = path.join(root, 'temp');
  fs.mkdirSync(config);
  fs.mkdirSync(temp);
  // The user's own top-level level, which Claude Code does not apply to a current model (SA-235).
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ effortLevel: 'low' }));
  const eventsFile = path.join(root, 'events.jsonl');
  const standIn = path.join(__dirname, 'e2e', 'stand-in-claude.mjs');
  try {
    const prober = new DefaultsProber({
      launch: () => ({ exe: standIn }),
      tempRoot: temp,
      spawn: (exe, args, cwd) => spawn(process.execPath, [exe, ...args], { cwd, stdio: 'pipe', windowsHide: true, env: { ...process.env, CLAUDE_CONFIG_DIR: config, SESSIONSAI_E2E_EVENTS: eventsFile } }),
      log: () => undefined,
    });
    const r = await prober.probe('opus');
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.applied, { model: 'claude-opus-stand-in', effort: 'medium' });
    // Without a line the stand-in has not ended yet: this is read while it writes (SA-638).
    const seen = () => fs.readFileSync(eventsFile, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l).event);
    for (let i = 0; i < 100 && !seen().includes('defaults-probe-exit'); i++) await new Promise((res) => setTimeout(res, 50));
    assert.deepEqual(seen(), ['defaults-probe-start', 'defaults-probe-asked', 'defaults-probe-exit']);
    // No session: nothing new under the config folder (no projects folder, so no log), and the probe's folder is gone.
    assert.deepEqual(fs.readdirSync(config), ['settings.json']);
    await until(() => fs.readdirSync(temp).length === 0, "the probe's folder to be removed");
  } finally {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (err) {
      console.warn(`Left the test folder ${root} behind: ${err.code ?? err.message}`);
    }
  }
});

test('a refusal and an error are whole when a character was cut between chunks (SA-750)', async () => {
  const { prober, spawns, logs, tempRoot } = makeProber();
  try {
    const refused = prober.probe('claude-a', 's');
    emitCut(spawns[0].child.stdout, JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: spawns[0].child.requestId(), error: 'réglages 🎨' } }) + '\n', '🎨');
    assert.match((await refused).error, /réglages 🎨$/);

    const failed = prober.probe('claude-b', 's');
    emitCut(spawns[1].child.stderr, 'Error: it broke\n日本 is gone\n', '日');
    spawns[1].child.emit('exit', 1, null);
    assert.match((await failed).error, / before it answered: 日本 is gone$/);
    assert.ok(!logs.join('').includes('\uFFFD'), logs.join('\n'));
    await until(() => !fs.existsSync(spawns[0].cwd) && !fs.existsSync(spawns[1].cwd), 'both folders to be removed');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
