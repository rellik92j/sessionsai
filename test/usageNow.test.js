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

// A synthetic get_usage `response` for a seat billed by usage (no plan windows), in the shape Claude Code sends; the
// figures are made up.
const seatReply = ({ spend = true, extra = true, enabled = true } = {}) => ({
  subscription_type: 'enterprise',
  rate_limits_available: true,
  rate_limits: {
    five_hour: null,
    seven_day: null,
    limits: [],
    ...(spend
      ? {
          spend: {
            used: { amount_minor: 1234, currency: 'USD', exponent: 2 },
            limit: { amount_minor: 10000, currency: 'USD', exponent: 2 },
            percent: 12.34,
            enabled,
          },
        }
      : {}),
    ...(extra ? { extra_usage: { used_credits: 1234, monthly_limit: 10000, utilization: 12.34, is_enabled: enabled, currency: 'USD' } } : {}),
  },
});

test('usage-now: a seat with no windows and its spend on gives the spend line, from spend or from extra_usage alone', async () => {
  const { usageLine, earliestReset } = await load();
  assert.equal(usageLine(seatReply(), NOW), 'Usage spend: $12.34 of $100.00 this month (12%)');
  assert.equal(usageLine(seatReply({ spend: false }), NOW), 'Usage spend: $12.34 of $100.00 this month (12%)');
  // The reply gives no monthly reset, so the cache keeps its plain lifetime.
  assert.equal(earliestReset(seatReply(), NOW), undefined);
  // No limit: the amount alone.
  const r = seatReply({ spend: false });
  delete r.rate_limits.extra_usage.monthly_limit;
  assert.equal(usageLine(r, NOW), 'Usage spend: $12.34 this month');
});

test('usage-now: a seat with no windows and its spend off gives no line, and a reason that says so', async () => {
  const { usageLine, noLineReason } = await load();
  const off = seatReply({ enabled: false });
  assert.equal(usageLine(off, NOW), undefined);
  assert.equal(noLineReason(off), 'this login has no plan usage limits, and its usage spend is switched off');
  assert.equal(noLineReason(seatReply({ spend: false, extra: false })), 'this login has no plan usage limits to show');
  assert.equal(noLineReason(reply({ rate_limits_available: false })), 'this login has no plan usage limits to show');
});

test('usage-now: plan windows alone are unchanged, and extra usage that is on follows them', async () => {
  const { usageLine } = await load();
  const windows = 'Plan usage: 5-hour 47% (resets 07:20 UTC / Dec 4 00:20 UTC-7), weekly 36% (resets Dec 7 18:00 UTC / Dec 7 11:00 UTC-7)';
  const plan = (extra) => {
    const r = reply();
    Object.assign(r.rate_limits, extra);
    return r;
  };
  // A Pro plan carries both blocks with numbers while extra usage is off: no spend.
  const off = plan({
    spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, limit: { amount_minor: 2000, currency: 'USD', exponent: 2 }, percent: 0, enabled: false },
    extra_usage: { used_credits: 0, monthly_limit: 2000, utilization: 0, is_enabled: false },
  });
  assert.equal(usageLine(off, NOW, 'America/Phoenix'), windows);
  const on = plan({ extra_usage: { used_credits: 100, monthly_limit: 2000, utilization: 5, is_enabled: true, currency: 'USD' } });
  assert.equal(usageLine(on, NOW, 'America/Phoenix'), `${windows}; usage spend $1.00 of $20.00 this month (5%)`);
  // On, but with a disabled_reason: not shown, as the extension's chat tab decides it.
  on.rate_limits.extra_usage.disabled_reason = 'out_of_credits';
  assert.equal(usageLine(on, NOW, 'America/Phoenix'), windows);
});

// The per-model weekly limit as Claude Code 2.1.354 sends it: once in `limits` and again in `model_scoped`, with the
// named model windows null. The figures are made up.
const FABLE_RESET = '2026-12-06T18:00:00+00:00';
const fableReply = ({ percent = 12, resets_at = FABLE_RESET } = {}) => {
  const r = reply();
  Object.assign(r.rate_limits, {
    seven_day_sonnet: null,
    limits: [
      { kind: 'session', group: 'session', percent: 47, severity: 'normal', resets_at: '2026-12-04T07:20:00+00:00', scope: null, is_active: true },
      { kind: 'weekly_all', group: 'weekly', percent: 36, severity: 'normal', resets_at: '2026-12-07T18:00:00+00:00', scope: null, is_active: false },
      { kind: 'weekly_scoped', group: 'weekly', percent, severity: 'normal', resets_at, scope: { model: { display_name: 'Fable' } }, is_active: false },
    ],
    model_scoped: [{ display_name: 'Fable', utilization: percent, utilization_precise: percent, resets_at }],
  });
  return r;
};
const PLAN = 'Plan usage: 5-hour 47% (resets 07:20 UTC / Dec 4 00:20 UTC-7), weekly 36% (resets Dec 7 18:00 UTC / Dec 7 11:00 UTC-7)';
const FABLE = (pct) => `weekly Fable ${pct}% (resets Dec 6 18:00 UTC / Dec 6 11:00 UTC-7)`;

test('usage-now: a per-model weekly limit follows the other figures, once, at 0% too', async () => {
  const { usageLine } = await load();
  const line = (r) => usageLine(r, NOW, 'America/Phoenix');
  assert.equal(line(fableReply()), `${PLAN}, ${FABLE(12)}`);
  assert.equal(line(fableReply({ percent: 0 })), `${PLAN}, ${FABLE(0)}`);
  assert.equal(line(fableReply({ resets_at: null })), `${PLAN}, weekly Fable 12%`);
  assert.equal(line(fableReply({ resets_at: '2026-12-04T04:00:00Z' })), `${PLAN}, weekly Fable 12% (reset)`);
  // After the spend too, so nothing that was there before moves.
  const spend = fableReply();
  spend.rate_limits.extra_usage = { used_credits: 100, monthly_limit: 2000, utilization: 5, is_enabled: true, currency: 'USD' };
  assert.equal(line(spend), `${PLAN}; usage spend $1.00 of $20.00 this month (5%); ${FABLE(12)}`);
  // With no plan windows: after a seat's spend, or alone.
  const seat = seatReply();
  seat.rate_limits.model_scoped = fableReply().rate_limits.model_scoped;
  assert.equal(line(seat), `Usage spend: $12.34 of $100.00 this month (12%); ${FABLE(12)}`);
  const alone = { rate_limits: { model_scoped: fableReply().rate_limits.model_scoped } };
  assert.equal(line(alone), `Plan usage: ${FABLE(12)}`);
});

test('usage-now: per-model limits come from limits[] only when model_scoped is absent, and bad entries are skipped', async () => {
  const { usageLine, earliestReset } = await load();
  const line = (r) => usageLine(r, NOW, 'America/Phoenix');
  const r = fableReply();
  delete r.rate_limits.model_scoped;
  assert.equal(line(r), `${PLAN}, ${FABLE(12)}`);
  // limits[] may give its reset in Unix seconds.
  r.rate_limits.limits[2].resets_at = Date.parse(FABLE_RESET) / 1000;
  assert.equal(line(r), `${PLAN}, ${FABLE(12)}`);
  assert.equal(earliestReset(r, Date.parse('2026-12-05T00:00:00Z')), Date.parse(FABLE_RESET));
  // An empty list is an answer: there are none.
  r.rate_limits.model_scoped = [];
  assert.equal(line(r), PLAN);
  r.rate_limits.model_scoped = [null, 'x', {}, { display_name: ' ', utilization: 5 }, { display_name: 'Fable', utilization: null }, { display_name: 7, utilization: 5 }];
  assert.equal(line(r), PLAN);
  delete r.rate_limits.model_scoped;
  r.rate_limits.limits = [null, 'x', { kind: 'weekly_scoped', percent: 5, scope: null }, { kind: 'weekly_scoped', percent: 5, scope: { model: null } }];
  assert.equal(line(r), PLAN);
  // A repeated name, and a model with a named window of its own, show once.
  r.rate_limits.seven_day_opus = { utilization: 9, resets_at: null };
  r.rate_limits.model_scoped = [
    { display_name: 'Opus 5', utilization: 9, resets_at: null },
    { display_name: 'Fable', utilization: 3, resets_at: null },
    { display_name: 'Fable', utilization: 4, resets_at: null },
  ];
  assert.equal(line(r), `${PLAN}, weekly opus 9%, weekly Fable 3%`);
});

test('usage-now: a reset time outside the valid date range is no reset, for every window', async () => {
  const { usageLine, earliestReset } = await load();
  // Finite as milliseconds, but past the last valid date (8.64e15 ms).
  const FAR = 8700000000000;
  for (const bad of [FAR, Number.MAX_VALUE, '+275760-09-13T00:00:00.001Z']) {
    const fallback = fableReply({ resets_at: bad });
    delete fallback.rate_limits.model_scoped;
    assert.equal(usageLine(fallback, NOW, 'America/Phoenix'), `${PLAN}, weekly Fable 12%`);
    assert.equal(earliestReset(fallback, NOW), Date.parse('2026-12-04T07:20:00Z'));
    const r = fableReply({ resets_at: bad });
    r.rate_limits.five_hour.resets_at = bad;
    r.rate_limits.seven_day.resets_at = bad;
    r.rate_limits.seven_day_opus = { utilization: 9, resets_at: bad };
    assert.equal(usageLine(r, NOW), 'Plan usage: 5-hour 47%, weekly 36%, weekly opus 9%, weekly Fable 12%');
    assert.equal(earliestReset(r, NOW), undefined);
  }
});

test('usage-now: Unix seconds are a reset time only in limits[]', async () => {
  const { usageLine, earliestReset } = await load();
  const seconds = Date.parse(FABLE_RESET) / 1000;
  const r = fableReply({ resets_at: seconds });
  r.rate_limits.five_hour.resets_at = seconds;
  r.rate_limits.seven_day.resets_at = seconds;
  r.rate_limits.seven_day_opus = { utilization: 9, resets_at: seconds };
  assert.equal(usageLine(r, NOW, 'America/Phoenix'), 'Plan usage: 5-hour 47%, weekly 36%, weekly opus 9%, weekly Fable 12%');
  assert.equal(earliestReset(r, NOW), undefined);
  delete r.rate_limits.model_scoped;
  assert.equal(usageLine(r, NOW, 'America/Phoenix'), `Plan usage: 5-hour 47%, weekly 36%, weekly opus 9%, ${FABLE(12)}`);
  assert.equal(earliestReset(r, NOW), Date.parse(FABLE_RESET));
});

test('usage-now: the cache refetches once a per-model limit has reset', async () => {
  const { lineWithCache, earliestReset, usageLine } = await load();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-')), 'cache.json');
  // The model's reset comes first, a minute away.
  const resetsAt = NOW + 60_000;
  const r = fableReply({ resets_at: new Date(resetsAt).toISOString() });
  assert.equal(earliestReset(r, NOW), resetsAt);
  let calls = 0;
  const check = async () => (calls++, { line: usageLine(r, NOW), resetsAt: earliestReset(r, NOW) });
  await lineWithCache({ file, now: NOW, check });
  await lineWithCache({ file, now: resetsAt - 1, check });
  assert.equal(calls, 1);
  await lineWithCache({ file, now: resetsAt, check });
  assert.equal(calls, 2);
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
           : mode === 'seat' || mode === 'seat-off'
           ? { subtype: 'success', request_id: id, response: { rate_limits_available: true, rate_limits: { five_hour: null, seven_day: null, extra_usage: { used_credits: 500, monthly_limit: 1000, utilization: 50, is_enabled: mode === 'seat' } } } }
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
  assert.deepEqual((await run('seat')).r, { line: 'Usage spend: $5.00 of $10.00 this month (50%)', resetsAt: undefined });
  assert.match((await run('seat-off')).r.error, /usage spend is switched off/);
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

test('usage-now: the script survives an out-of-range reset and an error while building the line, and leaves no folder', async () => {
  const { spawnSync } = require('node:child_process');
  const script = path.join(__dirname, '..', 'scripts', 'usage-now.mjs');
  // Runs the script as a hook against a stand-in `claude` that answers get_usage with `rateLimits`.
  const run = (rateLimits, env = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-'));
    const tmp = path.join(dir, 'tmp');
    fs.mkdirSync(tmp);
    const stub = path.join(dir, 'stub.js');
    fs.writeFileSync(
      stub,
      `require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
         const m = JSON.parse(l);
         if (m.request.subtype !== 'get_usage') return;
         const response = { subtype: 'success', request_id: m.request_id, response: { rate_limits: ${JSON.stringify(rateLimits)} } };
         process.stdout.write(JSON.stringify({ type: 'control_response', response }) + '\\n');
       });`,
    );
    const win = process.platform === 'win32';
    const bin = path.join(dir, win ? 'claude.cmd' : 'claude');
    fs.writeFileSync(bin, win ? `@"${process.execPath}" "${stub}"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${stub}"\n`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [script, '--hook', 'SubagentStart'], {
      env: { ...process.env, TMP: tmp, TEMP: tmp, TMPDIR: tmp, CLAUDE_BIN: bin, ...env },
      encoding: 'utf8',
      timeout: 40_000,
    });
    assert.equal(r.status, 0, r.stderr);
    // Only the cache file is left: the check's folder is gone.
    assert.deepEqual(fs.readdirSync(tmp), ['sessionsai-usage-now.json']);
    return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
  };
  const five_hour = { utilization: 47, resets_at: null };
  const limits = [{ kind: 'weekly_scoped', percent: 12, resets_at: 8700000000000, scope: { model: { display_name: 'Fable' } } }];
  assert.equal(run({ five_hour, limits }), 'Plan usage: 5-hour 47%, weekly Fable 12%');
  assert.equal(run({ five_hour: { utilization: 47, resets_at: 8700000000000 } }), 'Plan usage: 5-hour 47%');

  // Any error while the line is built: here, a date formatter that throws.
  const breakDates = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-now-test-')), 'break-dates.cjs');
  fs.writeFileSync(breakDates, "Intl.DateTimeFormat = function () { throw new Error('boom'); };");
  const line = run({ five_hour: { utilization: 47, resets_at: '2099-01-01T00:00:00Z' } }, { NODE_OPTIONS: `--require "${breakDates.replace(/\\/g, '/')}"` });
  assert.equal(line, 'Plan usage: unavailable (could not read the usage reply: boom)');
});

test('usage-now: runCheck with no such executable, and one that never answers, are errors', async () => {
  const { runCheck } = await load();
  const missing = await runCheck({ exe: path.join(os.tmpdir(), 'no-such-claude-binary'), timeoutMs: 5000 });
  assert.match(missing.error, /could not start claude|exited with code/);
  const silent = await runCheck({ exe: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], timeoutMs: 300 });
  assert.match(silent.error, /no answer within/);
});
