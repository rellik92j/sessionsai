const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const load = () => import('../scripts/usage-now.mjs');

// A synthetic get_usage `response`; the figures are made up.
const reply = (extra = {}) => ({
  subscription_type: 'plan',
  rate_limits_available: true,
  rate_limits: {
    five_hour: { utilization: 47.4, resets_at: '2026-12-04T07:20:00.000000+00:00' },
    seven_day: { utilization: 36, resets_at: '2026-12-07T18:00:00.000000+00:00' },
    seven_day_opus: null,
    some_code_named_window: { utilization: 5, resets_at: '2026-12-07T18:00:00.000000+00:00' },
  },
  ...extra,
});
const NOW = Date.parse('2026-12-04T05:00:00Z');

test('usage-now: formats the 5-hour and weekly windows, UTC and local with its offset', async () => {
  const { usageLine } = await load();
  assert.equal(
    usageLine(reply(), NOW, 'America/Phoenix'),
    // Dec 3 at 22:00 in Phoenix: the reset is on the next local day, so the local half names it.
    'Plan usage: 5-hour 47% (resets 07:20 UTC / Dec 4 00:20 UTC-7), weekly 36% (resets Dec 7 18:00 UTC / Dec 7 11:00 UTC-7)',
  );
});

test('usage-now: a window already reset, a model window and a half-hour zone', async () => {
  const { usageLine } = await load();
  const r = reply();
  r.rate_limits.five_hour.resets_at = '2026-12-04T04:00:00Z';
  r.rate_limits.seven_day_opus = { utilization: 120, resets_at: '2026-12-04T08:00:00Z' };
  assert.equal(
    usageLine(r, NOW, 'Asia/Kolkata'),
    'Plan usage: 5-hour 47% (reset), weekly 36% (resets Dec 7 18:00 UTC / Dec 7 23:30 UTC+5:30), weekly opus 100% (resets 08:00 UTC / 13:30 UTC+5:30)',
  );
});

test('usage-now: rate_limits_available false, or no figures, gives no line', async () => {
  const { usageLine } = await load();
  assert.equal(usageLine(reply({ rate_limits_available: false }), NOW), undefined);
  assert.equal(usageLine({ rate_limits: null }, NOW), undefined);
  assert.equal(usageLine({ rate_limits: { five_hour: { resets_at: 'x' } } }, NOW), undefined);
  assert.equal(usageLine(undefined, NOW), undefined);
});

test('usage-now: an error reply is the unavailable line, never 0%, and a failure is cached briefly', async () => {
  const { lineWithCache, unavailableLine, FAILURE_CACHE_MS } = await load();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-')), 'cache.json');
  let calls = 0;
  const check = async () => (calls++, { error: 'Claude Code could not report usage:\n  boom' });
  const first = await lineWithCache({ file, now: 1000, check });
  assert.equal(first, 'Plan usage: unavailable (Claude Code could not report usage: boom)');
  assert.equal(first, unavailableLine('Claude Code could not report usage: boom'));
  assert.ok(!first.includes('0%'));
  await lineWithCache({ file, now: 1000 + FAILURE_CACHE_MS - 1, check });
  assert.equal(calls, 1);
  await lineWithCache({ file, now: 1000 + FAILURE_CACHE_MS, check });
  assert.equal(calls, 2);
});

test('usage-now: a good line is cached for 5 minutes, then checked again', async () => {
  const { lineWithCache, CACHE_MS } = await load();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-')), 'cache.json');
  let calls = 0;
  const check = async () => `Plan usage: 5-hour ${++calls}%`;
  assert.equal(await lineWithCache({ file, now: 5000, check }), 'Plan usage: 5-hour 1%');
  assert.equal(await lineWithCache({ file, now: 5000 + CACHE_MS - 1, check }), 'Plan usage: 5-hour 1%');
  assert.equal(calls, 1);
  assert.equal(await lineWithCache({ file, now: 5000 + CACHE_MS, check }), 'Plan usage: 5-hour 2%');
});

test('usage-now: a cached line is dropped once its window has reset, and kept while it has not', async () => {
  const { lineWithCache, earliestReset, CACHE_MS } = await load();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-')), 'cache.json');
  let calls = 0;
  const resetsAt = 5000 + 60_000;
  const check = async () => ({ line: `Plan usage: 5-hour ${++calls}%`, resetsAt });
  assert.equal(await lineWithCache({ file, now: 5000, check }), 'Plan usage: 5-hour 1%');
  assert.equal(await lineWithCache({ file, now: resetsAt - 1, check }), 'Plan usage: 5-hour 1%');
  assert.equal(calls, 1);
  // Inside the 5 minutes, but the reset has passed: fetched afresh.
  assert.ok(resetsAt < 5000 + CACHE_MS);
  assert.equal(await lineWithCache({ file, now: resetsAt, check }), 'Plan usage: 5-hour 2%');
  // The earliest future reset of the windows shown; none when all are past or absent.
  assert.equal(earliestReset(reply(), NOW), Date.parse('2026-12-04T07:20:00Z'));
  assert.equal(earliestReset(reply(), Date.parse('2026-12-05T00:00:00Z')), Date.parse('2026-12-07T18:00:00Z'));
  assert.equal(earliestReset({}, NOW), undefined);
});

test('usage-now: a missing, garbled or future-dated cache file is no cache', async () => {
  const { readCache } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-'));
  assert.equal(readCache(path.join(dir, 'none.json'), 1), undefined);
  fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
  assert.equal(readCache(path.join(dir, 'bad.json'), 1), undefined);
  fs.writeFileSync(path.join(dir, 'future.json'), JSON.stringify({ at: 9000, ttl: 100, line: 'x' }));
  assert.equal(readCache(path.join(dir, 'future.json'), 1), undefined);
});

test('usage-now: runCheck against a stand-in process answers, errors, and cleans up its folder', async () => {
  const { runCheck } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-'));
  const stub = path.join(dir, 'stub.js');
  // Echoes the cwd it ran in, then answers get_usage the way the stand-in says (argv[2]).
  fs.writeFileSync(
    stub,
    `const mode = process.argv[2];
     let buf = '';
     process.stdin.on('data', (c) => {
       buf += c;
       for (const l of buf.split('\\n')) {
         if (!l.includes('get_usage')) continue;
         const id = JSON.parse(l).request_id;
         const response = mode === 'error' ? { subtype: 'error', request_id: id, error: 'nope' }
           : { subtype: 'success', request_id: id, response: { rate_limits_available: mode === 'ok', rate_limits: { five_hour: { utilization: 10, resets_at: '2026-12-04T07:00:00Z' } } } };
         process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n');
         require('fs').writeFileSync(process.argv[3], process.cwd());
         process.stdin.pause();
       }
     });`,
  );
  const run = (mode) => {
    const where = path.join(dir, `cwd-${mode}.txt`);
    return runCheck({ exe: process.execPath, args: [stub, mode, where], now: () => NOW, timeoutMs: 10_000 }).then((r) => ({ r, where }));
  };
  const ok = await run('ok');
  assert.match(ok.r.line, /^Plan usage: 5-hour 10% \(resets 07:00 UTC/);
  assert.deepEqual((await run('error')).r, { error: 'nope' });
  assert.match((await run('none')).r.error, /no plan usage limits/);
  // The check's folder is empty, in the temp folder, and gone once the process has exited.
  const cwd = fs.readFileSync(ok.where, 'utf8');
  assert.equal(path.dirname(cwd), fs.realpathSync(os.tmpdir()));
  for (let i = 0; i < 40 && fs.existsSync(cwd); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.existsSync(cwd), false);
});

test('usage-now: --hook names a known event, anything else falls back to the plain line with a warning', async () => {
  const { parseArgs } = await load();
  assert.deepEqual(parseArgs([]), {});
  assert.deepEqual(parseArgs(['--hook', 'SubagentStart']), { hook: 'SubagentStart' });
  assert.deepEqual(parseArgs(['--hook=SessionStart']), { hook: 'SessionStart' });
  for (const argv of [['--hook'], ['--hook', 'subagentstart'], ['--hook', 'SubagentStop'], ['--hook=']]) {
    const r = parseArgs(argv);
    assert.equal(r.hook, undefined, argv.join(' '));
    assert.match(r.warning, /--hook needs one of SubagentStart, SessionStart/);
  }
});

test('usage-now: hookOutput is one line of hook JSON carrying the line as additionalContext', async () => {
  const { hookOutput, unavailableLine } = await load();
  const line = 'Plan usage: 5-hour 47% (resets 07:20 UTC / 00:20 UTC-7), weekly 36% "quoted"';
  const out = hookOutput('SubagentStart', line);
  assert.ok(!out.includes('\n'));
  assert.deepEqual(JSON.parse(out), { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: line } });
  // A failed check is carried the same way.
  const failed = JSON.parse(hookOutput('SessionStart', unavailableLine('no answer within 30s')));
  assert.equal(failed.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(failed.hookSpecificOutput.additionalContext, 'Plan usage: unavailable (no answer within 30s)');
});

test('usage-now: the script exits 0 with hook JSON for --hook, and the plain line without it, when the check fails', async () => {
  const { spawnSync } = require('node:child_process');
  // Its own temp folder, so the real cache file is neither read nor written, and a claude that does not exist.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-'));
  const script = path.join(__dirname, '..', 'scripts', 'usage-now.mjs');
  const env = { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, CLAUDE_BIN: path.join(tmp, 'no-such-claude-binary') };
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { env, encoding: 'utf8', timeout: 20_000 });

  const hook = run('--hook', 'SubagentStart');
  assert.equal(hook.status, 0);
  const lines = hook.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.match(parsed.hookSpecificOutput.additionalContext, /^Plan usage: unavailable \(/);
  assert.equal(hook.stderr, '');

  // The failure is cached now (in `tmp`); the default output is that same plain line, not JSON.
  const plain = run();
  assert.equal(plain.status, 0);
  assert.equal(plain.stdout, `${parsed.hookSpecificOutput.additionalContext}\n`);
  assert.ok(fs.existsSync(path.join(tmp, 'sessionsai-usage-now.json')));

  const typo = run('--hook', 'SubagentStop');
  assert.equal(typo.status, 0);
  assert.equal(typo.stdout, plain.stdout);
  assert.match(typo.stderr, /--hook needs one of/);
});

test('usage-now: runCheck with no such executable, and one that never answers, are errors', async () => {
  const { runCheck } = await load();
  const missing = await runCheck({ exe: path.join(os.tmpdir(), 'no-such-claude-binary'), timeoutMs: 5000 });
  assert.match(missing.error, /could not start claude|exited with code/);
  const silent = await runCheck({ exe: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 300 });
  assert.match(silent.error, /no answer within/);
});
