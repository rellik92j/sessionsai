// This month's spend for a login with no plan windows, for the transcript's Plan usage line (SA-160): one billed
// through the Claude API, or a Claude plan seat billed by usage. Claude Code reports no spend for an API-billed login
// (docs/dev/claude-stream-json.md section 11), so that figure is summed from the cost the extension already works out
// for each Claude Code session on this machine, and the limit comes from a setting. For a seat billed by usage, Claude
// Code's own figure is used when it reports one. No VS Code imports here, so it can be unit-tested with plain Node.

import type { StoredBilling } from './loginBilling';
import { SessionInfo } from './sessionParser';
import { dayKey } from './usage';

/** This month's spend as the page gets it. */
export interface SpendView {
  /**
   * `local`: summed at Claude API list prices from this machine's Claude Code sessions, this calendar month (local
   * time). `claude`: Claude Code's own figure for the account (get_usage's `extra_usage`), from every machine.
   */
  source: 'local' | 'claude';
  /** What was spent, in `currency`. */
  amount: number;
  /** ISO 4217 code: always USD for `local`. */
  currency: string;
  /** The monthly limit, in `currency`; absent when there is none. */
  limit?: number;
  /** Where the limit comes from: Claude Code, or the claudeSessions.apiSpendLimitUsd setting. */
  limitFrom?: 'claude' | 'setting';
  /** Claude Code's own % of its limit, when it gives one; otherwise the page works it out. */
  pct?: number;
  /** Claude Code sessions with any cost this month (`local` only). */
  sessions?: number;
  /** When the month started: midnight on the 1st, local time, ms since epoch. */
  from: number;
  /** When the next month starts, which is when the figure goes back to 0. */
  resetsAt: number;
  /** How the login is billed, when a check or a chat has said: through the API, or a plan billed by usage. */
  billing?: 'api' | 'usage';
  /** The kind of login detected: "API key", "Console login", "Claude Enterprise, billed by usage". */
  kind?: string;
  /** Claude Code's own words about its figure (`claude` only), for the tooltip. */
  note?: string;
}

/** Midnight on the 1st of the month `monthsAhead` from the one `now` is in, local time. */
function monthStart(now: number, monthsAhead = 0): number {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth() + monthsAhead, 1).getTime();
}

/**
 * The cost of every Claude Code session on the days of `now`'s month (each session's `usage.daily`, which is by local
 * day and model): a session started last month counts only what it spent this month. Sessions of other tools, which
 * are not billed to the account, are left out. Days of other months, a session with no usage, and a figure that is not
 * a finite number are skipped.
 */
export function monthSpend(sessions: readonly SessionInfo[], now = Date.now()): { usd: number; sessions: number; from: number; resetsAt: number } {
  const prefix = dayKey(now).slice(0, 8);
  let usd = 0;
  let count = 0;
  for (const s of sessions) {
    if (s.source !== 'claude') {
      continue;
    }
    let spent = 0;
    for (const [day, perModel] of Object.entries(s.usage?.daily ?? {})) {
      if (!day.startsWith(prefix)) {
        continue;
      }
      for (const c of Object.values(perModel ?? {})) {
        if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
          spent += c;
        }
      }
    }
    if (spent > 0) {
      usd += spent;
      count++;
    }
  }
  return { usd, sessions: count, from: monthStart(now), resetsAt: monthStart(now, 1) };
}

/** The setting's limit in US dollars, or undefined for none: anything but a positive finite number is none. */
export function spendLimit(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * The view the page draws. With Claude Code's own figure (a seat billed by usage that reports one), that figure and
 * its limit, or the setting's limit when it reports none and the figure is in US dollars. Otherwise this month's local
 * sum, against the setting's limit when one is set. `billing` is what was learned, if anything: a limit set before any
 * check has said is shown against the local sum with no kind.
 */
export function spendView(sessions: readonly SessionInfo[], limit: unknown, billing?: StoredBilling, now = Date.now()): SpendView {
  const setting = spendLimit(limit);
  const who = billing && billing.billing !== 'plan' ? { billing: billing.billing, ...(billing.kind ? { kind: billing.kind } : {}) } : {};
  const reported = billing?.billing === 'usage' ? billing.reported : undefined;
  if (reported) {
    const own = reported.limit !== undefined;
    const lim = own ? reported.limit : reported.currency === 'USD' ? setting : undefined;
    return {
      source: 'claude',
      amount: reported.used,
      currency: reported.currency,
      ...(lim !== undefined ? { limit: lim, limitFrom: own ? ('claude' as const) : ('setting' as const) } : {}),
      ...(own && reported.pct !== undefined ? { pct: reported.pct } : {}),
      // Claude Code's own /usage draws this figure as monthly, starting again on the 1st (doc section 11).
      from: monthStart(now),
      resetsAt: monthStart(now, 1),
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
