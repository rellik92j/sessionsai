// Prints one line with the plan's 5-hour and weekly usage, for a Claude Code SessionStart hook (SA-244):
//
//   Plan usage: 5-hour 47% (resets 07:20 UTC / 00:20 UTC-7), weekly 36% (resets Dec 7 18:00 UTC / Dec 7 11:00 UTC-7)
//
// It runs the same check as the extension's "Check now" (src/usageCheck.ts, docs/dev/claude-stream-json.md section
// 11): a throwaway `claude -p` stream-json process in an empty temp folder, sent `initialize` and `get_usage`. No turn
// runs, so it costs no tokens. The result is cached for 5 minutes in the temp folder, so a burst of sessions asks once.
// A failed check prints `Plan usage: unavailable (<reason>)`, never a made-up 0%, and the exit code is always 0, so a
// hook running this never blocks a session. Not part of the extension: not bundled, and `scripts/` is not packaged.
//
// A login with no 5-hour or weekly windows (a Team or Enterprise seat billed by usage) prints its monthly usage-credit
// spend instead, while that is switched on (SA-415):
//
//   Usage spend: $12.34 of $100.00 this month (12%)
//
// A plan with windows whose paid extra usage is on gets the same figure after its windows, `…; usage spend $1.00 of
// $20.00 this month (5%)`. A spend that is switched off, with no windows, is `Plan usage: unavailable (…)` saying so.
// The reply gives no monthly reset, so the cache's reset time comes from the usage limits only.
//
// A weekly limit for one model comes last, after every other figure, and at 0% too (SA-484):
//
//   Plan usage: 5-hour 47% (resets …), weekly 36% (resets …), weekly Fable 12% (resets …)
//
//   node scripts/usage-now.mjs            (CLAUDE_BIN names the executable when `claude` is not on PATH)
//   node scripts/usage-now.mjs --hook SubagentStart
//
// `--hook <Event>` (SubagentStart or SessionStart) prints the same line wrapped in hook JSON,
// `{"hookSpecificOutput":{"hookEventName":"<Event>","additionalContext":"<line>"}}` (SA-283). A SubagentStart hook needs
// it: Claude Code passes a subagent only the `additionalContext`, and drops plain output. A missing or unknown event
// prints the plain line, with a note on stderr, and still exits 0.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Not quite USAGE_CHECK_ARGS in src/usageCheck.ts, which reads the user's settings with hooks off, for a login set there
// (SA-775). `--setting-sources project` in an empty folder loads no user settings, so the check loads no hooks,
// including this one, and cannot start itself again.
export const CHECK_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'project', '--no-session-persistence', '--strict-mcp-config'];
export const TIMEOUT_MS = 30_000;
export const CACHE_MS = 5 * 60_000;
/** A failed check is remembered briefly, so a burst of sessions does not each wait out the timeout. */
export const FAILURE_CACHE_MS = 60_000;
export const CACHE_FILE = join(tmpdir(), 'sessionsai-usage-now.json');

const KNOWN_WINDOW = /^(five_hour|seven_day(_(opus|sonnet|haiku|fable))?)$/;
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : undefined);

/**
 * A reset time as ms since epoch, from an ISO date; undefined for anything else, and for a time outside the valid date
 * range, which the date formatters throw on. `unixSeconds` also takes a number, for `limits[]` entries only.
 */
function resetMs(v, { unixSeconds = false } = {}) {
  const ms = typeof v === 'string' ? Date.parse(v) : unixSeconds && typeof v === 'number' && v > 0 ? v * 1000 : NaN;
  return Number.isNaN(new Date(ms).getTime()) ? undefined : ms;
}

function label(id) {
  if (id === 'five_hour') return '5-hour';
  if (id === 'seven_day') return 'weekly';
  const model = /^seven_day_(\w+)$/.exec(id)?.[1];
  return model ? `weekly ${model}` : id;
}

/** "UTC-7", "UTC+5:30", or "UTC" for a time zone (the system's when `timeZone` is undefined) at `ms`. */
function offsetName(ms, timeZone) {
  const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' }).formatToParts(ms).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  return part.replace('GMT', 'UTC');
}

/** A reset time as the line shows it: UTC and local, the day only when it is not today (in that zone). */
export function formatReset(ms, now, timeZone) {
  const one = (zone) => {
    const opts = zone === undefined && timeZone === undefined ? {} : { timeZone: zone ?? timeZone };
    const clock = new Intl.DateTimeFormat('en-GB', { ...opts, hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
    const day = (t) => new Intl.DateTimeFormat('en-US', { ...opts, month: 'short', day: 'numeric' }).format(t);
    const date = day(ms) === day(now) ? '' : `${day(ms)} `;
    return `${date}${clock} ${zone === 'UTC' ? 'UTC' : offsetName(ms, timeZone)}`;
  };
  return `${one('UTC')} / ${one(undefined)}`;
}

// The spend figure, read by the same rules as spendFrom in src/loginBilling.ts (copied, since this script is not bundled
// and cannot import TypeScript): `rate_limits.spend` (`used` and `limit` as `{amount_minor, currency, exponent}`,
// `percent`) while `enabled`, or else `rate_limits.extra_usage` (`used_credits` and `monthly_limit` in minor units of
// `currency`, with `decimal_places`, and `utilization`) while `is_enabled`. Both blocks come with numbers even when they
// are off, as on a Pro plan without extra usage, so neither counts by being there.
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const currencyCode = (v) => (typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : undefined);
const places = (v) => {
  const n = finite(v);
  return n !== undefined && Number.isInteger(n) && n >= 0 && n <= 6 ? n : undefined;
};

/** How many minor units make one of `currency` (100 for USD, 1 for JPY); 100 when it is unknown. */
function minorPerMajor(currency) {
  try {
    return 10 ** (new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2);
  } catch {
    return 100;
  }
}

function amount(v) {
  const o = obj(v);
  const minor = finite(o?.amount_minor);
  const currency = currencyCode(o?.currency);
  if (!o || minor === undefined || minor < 0 || !currency) return undefined;
  const exp = places(o.exponent);
  return { value: minor / (exp !== undefined ? 10 ** exp : minorPerMajor(currency)), currency };
}

/** `{ used, limit?, pct?, currency }` in major units from `rate_limits`, or undefined; `reached` reads a block that is off. */
function spendFrom(limits, reached) {
  const e = obj(limits?.extra_usage);
  const s = obj(limits?.spend);
  const used = s && (s.enabled === true || reached) ? amount(s.used) : undefined;
  if (s && used) {
    const out = { used: used.value, currency: used.currency };
    const limit = amount(s.limit);
    if (limit && limit.currency === used.currency && limit.value > 0) {
      out.limit = limit.value;
      const pct = finite(s.percent);
      if (pct !== undefined && pct >= 0) out.pct = pct;
    }
    return out;
  }
  const usedMinor = finite(e?.used_credits);
  if (!e || (e.is_enabled !== true && !reached) || usedMinor === undefined || usedMinor < 0) return undefined;
  const currency = currencyCode(e.currency) ?? 'USD';
  const dp = places(e.decimal_places);
  const per = dp !== undefined ? 10 ** dp : minorPerMajor(currency);
  const out = { used: usedMinor / per, currency };
  const limitMinor = finite(e.monthly_limit);
  if (limitMinor !== undefined && limitMinor > 0) {
    out.limit = limitMinor / per;
    const pct = finite(e.utilization);
    if (pct !== undefined && pct >= 0) out.pct = pct;
  }
  return out;
}

/**
 * A plan's paid extra usage, shown beside its windows only while it is on: `is_enabled` or `enabled`, and no
 * `disabled_reason` on either block, as extraUsageFromUsageReply in src/loginBilling.ts decides it. A plan whose monthly
 * limit has been reached and turned extra usage off shows no spend here; the extension's chat tab says so.
 */
function planSpend(limits) {
  const e = obj(limits.extra_usage);
  const s = obj(limits.spend);
  const reason = (b) => typeof b?.disabled_reason === 'string' && b.disabled_reason.trim() !== '';
  if (!(e?.is_enabled === true || s?.enabled === true) || reason(e) || reason(s)) return undefined;
  return spendFrom(limits, false);
}

/** "$12.34 of $100.00 this month (12%)", or "$12.34 this month" with no limit. */
export function formatSpend({ used, limit, pct, currency }) {
  let money;
  try {
    money = (n) => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(n);
  } catch {
    money = (n) => `${n.toFixed(2)} ${currency}`;
  }
  const of = limit === undefined ? '' : ` of ${money(limit)}`;
  const share = limit === undefined || pct === undefined ? '' : ` (${Math.round(pct)}%)`;
  return `${money(used)}${of} this month${share}`;
}

/** The 5-hour, weekly and named per-model windows in `rate_limits` that have a figure, in the line's order. */
function namedWindows(limits) {
  const ids = ['five_hour', 'seven_day', ...Object.keys(limits).filter((k) => k !== 'five_hour' && k !== 'seven_day').sort()];
  return ids
    .filter((id) => KNOWN_WINDOW.test(id) && finite(obj(limits[id])?.utilization) !== undefined)
    .map((id) => ({ id, name: label(id), used: limits[id].utilization, at: resetMs(limits[id].resets_at) }));
}

const modelKey = (name) => name.toLowerCase().split(/[^a-z0-9]+/)[0];

/**
 * The weekly limits for one model, which have no key of their own in `rate_limits` (docs/dev/claude-stream-json.md,
 * "Per-model weekly limits"): `model_scoped`, as src/usageLimits.ts reads it, or, in a reply without that list, the
 * `weekly_scoped` entries of `limits` it is built from. Unlike the extension's Plan usage line, one at 0% is kept: an
 * agent running on that model needs to know the limit is there. Left out: an entry with no name or figure, a repeated
 * name, and a model that already has a named window (`seven_day_opus` beside "Opus").
 */
function modelWindows(limits) {
  const entries = Array.isArray(limits.model_scoped)
    ? limits.model_scoped.map((m) => ({ name: m?.display_name, used: finite(m?.utilization) ?? finite(m?.utilization_precise), at: resetMs(m?.resets_at) }))
    : (Array.isArray(limits.limits) ? limits.limits : [])
        .filter((l) => l?.kind === 'weekly_scoped')
        .map((l) => ({ name: l.scope?.model?.display_name, used: finite(l.percent) ?? finite(l.percent_precise), at: resetMs(l.resets_at, { unixSeconds: true }) }));
  const named = new Set(namedWindows(limits).map((w) => w.id));
  const seen = new Set();
  const windows = [];
  for (const { name: raw, used, at } of entries) {
    const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 40).trim() : '';
    if (!name || used === undefined || seen.has(name) || named.has(`seven_day_${modelKey(name)}`)) continue;
    seen.add(name);
    windows.push({ name: `weekly ${name}`, used, at });
  }
  return windows;
}

/**
 * The line for a `get_usage` reply's `response`, or undefined when it has no figures (`rate_limits_available: false`,
 * no `rate_limits`, or no known window with a number and no spend that is on). A login with plan windows gets
 * `Plan usage: …`, with `; usage spend …` after the windows while its extra usage is on. A login with no windows (a
 * Team or Enterprise seat billed by usage) gets `Usage spend: $12.34 of $100.00 this month (12%)` while its spend is on.
 * Per-model weekly limits follow all of that, so the figures before them read the same with or without them.
 * `timeZone` is for tests; the system's by default.
 */
export function usageLine(response, now = Date.now(), timeZone) {
  const r = obj(response);
  const limits = obj(r?.rate_limits);
  if (!r || !limits || r.rate_limits_available === false) return undefined;
  const show = (windows) =>
    windows
      .map(({ name, used, at }) => {
        const resets = at === undefined ? '' : at <= now ? ' (reset)' : ` (resets ${formatReset(at, now, timeZone)})`;
        return `${name} ${Math.round(Math.max(0, Math.min(100, used)))}%${resets}`;
      })
      .join(', ');
  const plan = show(namedWindows(limits));
  const models = show(modelWindows(limits));
  // With no plan windows, a seat's spend: read as loginBilling's spendFromUsageReply reads it.
  const spend = plan ? planSpend(limits) : spendFrom(limits, obj(limits.extra_usage)?.spend_limit_reached === true);
  if (!plan && !spend) return models ? `Plan usage: ${models}` : undefined;
  const line = plan ? `Plan usage: ${plan}${spend ? `; usage spend ${formatSpend(spend)}` : ''}` : `Usage spend: ${formatSpend(spend)}`;
  return models ? `${line}${spend ? ';' : ','} ${models}` : line;
}

/** Why a successful reply gave no line (usageLine undefined), for the unavailable line. */
export function noLineReason(response) {
  const r = obj(response);
  const limits = obj(r?.rate_limits);
  const s = obj(limits?.spend);
  const e = obj(limits?.extra_usage);
  const off = (s || e) && s?.enabled !== true && e?.is_enabled !== true && e?.spend_limit_reached !== true;
  if (r && limits && r.rate_limits_available !== false && off) {
    return 'this login has no plan usage limits, and its usage spend is switched off';
  }
  return 'this login has no plan usage limits to show';
}

/** The earliest future `resets_at` among the windows `usageLine` shows (ms since epoch), or undefined when none has one. */
export function earliestReset(response, now = Date.now()) {
  const limits = obj(obj(response)?.rate_limits);
  if (!limits) return undefined;
  const times = [...namedWindows(limits), ...modelWindows(limits)].map((w) => w.at).filter((at) => at !== undefined && at > now);
  return times.length ? Math.min(...times) : undefined;
}

export const unavailableLine = (reason) => `Plan usage: unavailable (${String(reason).replace(/\s+/g, ' ').trim().slice(0, 120)})`;

/**
 * The cached line, when it is younger than its lifetime and no window it shows has reset since (`resetsAt`, ms); undefined
 * for none, an old one, a passed reset, or a file that is not ours.
 */
export function readCache(file, now = Date.now()) {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof c?.line === 'string' && typeof c.at === 'number' && typeof c.ttl === 'number' && now >= c.at && now - c.at < c.ttl) {
      if (typeof c.resetsAt === 'number' && now >= c.resetsAt) return undefined;
      return c.line;
    }
  } catch {
    // No file, or not JSON: no cache.
  }
  return undefined;
}

export function writeCache(file, line, ttl, now = Date.now(), resetsAt) {
  try {
    writeFileSync(file, JSON.stringify({ at: now, ttl, line, ...(resetsAt === undefined ? {} : { resetsAt }) }));
  } catch {
    // An unwritable temp folder only means no cache.
  }
}

/**
 * The cached line, or a new check's, cached for its lifetime or until its earliest reset. `check` resolves to a line, to
 * `{ line, resetsAt }`, or to `{ error }`.
 */
export async function lineWithCache({ file = CACHE_FILE, now = Date.now(), check }) {
  const cached = readCache(file, now);
  if (cached) return cached;
  const result = await check();
  if (typeof result === 'string' || typeof result.line === 'string') {
    const line = typeof result === 'string' ? result : result.line;
    writeCache(file, line, CACHE_MS, now, typeof result === 'string' ? undefined : result.resetsAt);
    return line;
  }
  const line = unavailableLine(result.error);
  writeCache(file, line, FAILURE_CACHE_MS, now);
  return line;
}

/** Runs the check: resolves to `{ line, resetsAt }`, or `{ error }`. Never rejects, and removes its folder. */
export function runCheck({ exe = process.env.CLAUDE_BIN || 'claude', timeoutMs = TIMEOUT_MS, args = CHECK_ARGS, now = Date.now } = {}) {
  return new Promise((resolve) => {
    let dir;
    try {
      dir = mkdtempSync(join(tmpdir(), 'sessionsai-usage-now-'));
    } catch (err) {
      resolve({ error: `no temp folder: ${err.message}` });
      return;
    }
    let done = false;
    let child;
    let timer;
    let result;
    let killTimer;
    // Resolves once the process has gone and its folder is removed: Windows will not remove a folder a running process is
    // in, and the caller may exit right after, which would leave the process and the folder behind.
    const gone = () => {
      clearTimeout(killTimer);
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Left in the temp folder.
      }
      resolve(result);
    };
    const finish = (r) => {
      if (done) return;
      done = true;
      result = r;
      clearTimeout(timer);
      // No pid: it never started (spawn failed), so there is no exit to wait for.
      if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
        gone();
        return;
      }
      child.once('exit', gone);
      try {
        child.stdin.end();
      } catch {
        // Closed already.
      }
      killTimer = setTimeout(() => child.kill(), 1000);
    };
    try {
      // A .cmd shim on Windows needs a shell; the arguments are fixed, so it takes no outside input.
      child = spawn(exe, args, { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], shell: /\.(cmd|bat)$/i.test(exe), windowsHide: true });
    } catch (err) {
      finish({ error: `could not start claude: ${err.message}` });
      return;
    }
    let buf = '';
    let stderr = '';
    child.stdin.on('error', () => undefined);
    child.stderr.on('data', (c) => (stderr = (stderr + String(c)).slice(-400)));
    child.stdout.on('data', (c) => {
      buf += String(c);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        const r = obj(ev?.response);
        if (ev?.type !== 'control_response' || !r || r.request_id !== 'usage-now') continue;
        if (r.subtype === 'error') {
          finish({ error: typeof r.error === 'string' && r.error.trim() ? r.error : 'claude refused the request' });
        } else {
          let answer;
          try {
            const at = now();
            const line = usageLine(r.response, at);
            answer = line === undefined ? { error: noLineReason(r.response) } : { line, resetsAt: earliestReset(r.response, at) };
          } catch (err) {
            // Thrown in this handler, it would end the script with an error and leave the folder behind.
            answer = { error: `could not read the usage reply: ${err?.message ?? err}` };
          }
          finish(answer);
        }
      }
    });
    child.on('error', (err) => finish({ error: `could not start claude: ${err.message}` }));
    child.on('exit', (code, signal) => {
      const why = stderr.trim().split(/\r?\n/).pop();
      finish({ error: `claude ${signal ? `stopped (${signal})` : `exited with code ${code}`} before it answered${why ? `: ${why}` : ''}` });
    });
    timer = setTimeout(() => finish({ error: `no answer within ${Math.round(timeoutMs / 1000)}s` }), timeoutMs);
    try {
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'usage-now-initialize', request: { subtype: 'initialize' } }) + '\n');
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'usage-now', request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n');
    } catch (err) {
      finish({ error: `could not ask claude: ${err.message}` });
    }
  });
}

/** The hook events whose JSON output can carry `additionalContext`, as `--hook` takes them. */
export const HOOK_EVENTS = ['SubagentStart', 'SessionStart'];

/**
 * The command line: `{ hook }` for `--hook <Event>` or `--hook=<Event>` with a known event, `{}` for none, and
 * `{ warning }` (and no hook, so the plain line) for a missing or unknown one. Other arguments are ignored.
 */
export function parseArgs(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== '--hook' && !a.startsWith('--hook=')) continue;
    const event = a === '--hook' ? argv[i + 1] : a.slice('--hook='.length);
    if (HOOK_EVENTS.includes(event)) return { hook: event };
    return { warning: `usage-now: --hook needs one of ${HOOK_EVENTS.join(', ')}${event ? `, not "${event}"` : ''}; printing the plain line` };
  }
  return {};
}

/** The one line of hook JSON that hands `line` to the session or subagent as added context. */
export function hookOutput(event, line) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: line } });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { hook, warning } = parseArgs(process.argv.slice(2));
  if (warning) console.error(warning);
  let line;
  try {
    line = await lineWithCache({ check: () => runCheck() });
  } catch (err) {
    line = unavailableLine(err?.message ?? err);
  }
  console.log(hook ? hookOutput(hook, line) : line);
  process.exit(0);
}
