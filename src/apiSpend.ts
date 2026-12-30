// This month's spend for a login with no plan windows, for the transcript's Plan usage line (SA-160): one billed
// through the Claude API, or a Claude plan seat billed by usage. Claude Code reports no spend for an API-billed login
// (docs/dev/claude-stream-json.md section 11), so that figure is summed from the cost the extension already works out
// for each Claude Code session on this machine, and the limit comes from a setting. For a seat billed by usage, Claude
// Code's own figure is used when it reports one. No VS Code imports here, so it can be unit-tested with plain Node.

import type { StoredBilling } from './loginBilling';
import { countedOnce } from './repeatedRequests';
import { SessionInfo } from './sessionParser';
import { utcMonthKey, utcMonthStart } from './usage';
import { monthReset } from './usageLimits';

/** This month's spend as the page gets it. */
export interface SpendView {
  /**
   * `local`: summed at Claude API list prices from this machine's Claude Code sessions, this calendar month in UTC (the
   * month Anthropic bills by). `claude`: Claude Code's own figure for the account (get_usage's `extra_usage`), from
   * every machine.
   */
  source: 'local' | 'claude';
  /** What was spent, in `currency`. */
  amount: number;
  /** ISO 4217 code: always USD for `local`. */
  currency: string;
  /** The monthly limit, in `currency`; absent when there is none. */
  limit?: number;
  /** Where the limit comes from: Claude Code (`claude` figures), or the claudeSessions.apiSpendLimitUsd setting (`local`). */
  limitFrom?: 'claude' | 'setting';
  /** Claude Code's own % of its limit, when it gives one; otherwise the page works it out. */
  pct?: number;
  /** Claude Code sessions with any cost this month (`local` only). */
  sessions?: number;
  /** When the figure's month started: 00:00 UTC on the 1st, ms since epoch. */
  from: number;
  /**
   * When the figure goes back to 0: 00:00 UTC on the 1st of the next month, or for Claude Code's figure the reset a
   * rate_limit_event reported, when one did (monthReset). Claude Code's figure is of the month it was read in, so this
   * may have passed: the page then shows it as reset, not as the new month's (SA-775).
   */
  resetsAt: number;
  /** How the login is billed, when a check or a chat has said: through the API, or a plan billed by usage. */
  billing?: 'api' | 'usage';
  /** The kind of login detected: "API key", "Console login", "Claude Enterprise, billed by usage". */
  kind?: string;
  /** Claude Code's own words about its figure (`claude` only), for the tooltip. */
  note?: string;
}

/**
 * The cost of every Claude Code session in `now`'s month, in UTC (each session's `usage.monthly`, which is by UTC
 * month): a session started last month counts only what it spent this month, split at the request. So for someone in
 * UTC-7 a request at 6 PM on the 31st counts in the next month, as the account's own figure does. Sessions of other
 * tools, which are not billed to the account, are left out. A request that a fork's log repeats counts once, in the
 * original (repeatedRequests.ts), so a fork that made none of its own this month is not one of the sessions. A session with no usage, and a figure that is not a finite
 * number, are skipped.
 */
export function monthSpend(sessions: readonly SessionInfo[], now = Date.now()): { usd: number; sessions: number; from: number; resetsAt: number } {
  const month = utcMonthKey(now);
  const once = countedOnce(sessions);
  let usd = 0;
  let count = 0;
  for (const s of sessions) {
    if (s.source !== 'claude') {
      continue;
    }
    const c = (once.get(s) ?? s.usage)?.monthly?.[month];
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
      usd += c;
      count++;
    }
  }
  return { usd, sessions: count, from: utcMonthStart(now), resetsAt: utcMonthStart(now, 1) };
}

/** The setting's limit in US dollars, or undefined for none: anything but a positive finite number is none. */
export function spendLimit(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * The view the page draws. With Claude Code's own figure (a seat billed by usage that reports one), that figure and
 * its limit, if it reports one; the setting is not used. Otherwise this month's local sum, against the setting's
 * limit when one is set. `billing` is what was learned, if anything: a limit set before any
 * check has said is shown against the local sum with no kind. `overageResetsAt` is the reset a rate_limit_event last
 * reported for paid usage, which Claude Code's figure takes when it fits (monthReset). That figure's month is the one it
 * was read in (`billing.at`), which may be over by `now`. The local sum always runs to 00:00 UTC on the 1st, the boundary
 * it is split at.
 */
export function spendView(sessions: readonly SessionInfo[], limit: unknown, billing?: StoredBilling, now = Date.now(), overageResetsAt?: number): SpendView {
  const setting = spendLimit(limit);
  const who = billing && billing.billing !== 'plan' ? { billing: billing.billing, ...(billing.kind ? { kind: billing.kind } : {}) } : {};
  const reported = billing?.billing === 'usage' ? billing.reported : undefined;
  if (billing && reported) {
    // Claude Code's figure stands on its own: the setting, which is for a local sum, is not mixed in.
    return {
      source: 'claude',
      amount: reported.used,
      currency: reported.currency,
      ...(reported.limit !== undefined ? { limit: reported.limit, limitFrom: 'claude' as const } : {}),
      ...(reported.limit !== undefined && reported.pct !== undefined ? { pct: reported.pct } : {}),
      // A monthly figure, starting again at 00:00 UTC on the 1st unless the API said otherwise (doc section 11).
      from: utcMonthStart(billing.at),
      resetsAt: monthReset(billing.at, overageResetsAt),
      ...who,
      ...(reported.note ? { note: reported.note } : {}),
    };
  }
  const m = monthSpend(sessions, now);
  return {
    source: 'local',
    amount: m.usd,
    currency: 'USD',
    ...(setting !== undefined ? { limit: setting, limitFrom: 'setting' as const } : {}),
    sessions: m.sessions,
    from: m.from,
    resetsAt: m.resetsAt,
    ...who,
  };
}
