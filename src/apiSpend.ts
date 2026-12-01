// What an API-billed login has spent this month, for the transcript's Plan usage line (SA-160). Claude Code reports
// no spend or spend limit for such a login (docs/dev/claude-stream-json.md section 11), so the figure is summed from
// the cost the extension already works out for each Claude Code session on this machine, and the limit comes from a
// setting. No VS Code imports here, so it can be unit-tested with plain Node.

import { SessionInfo } from './sessionParser';
import { dayKey } from './usage';

/** This month's spend as the page gets it. */
export interface SpendView {
  /** US dollars at Claude API list prices, this calendar month (local time), from this machine's Claude Code sessions. */
  usd: number;
  /** Claude Code sessions with any cost this month. */
  sessions: number;
  /** The monthly limit from the setting; absent when none is set. */
  limitUsd?: number;
  /** When the month started: midnight on the 1st, local time, ms since epoch. */
  from: number;
  /** When the next month starts, which is when the figure goes back to $0. */
  resetsAt: number;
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

/** The view the page draws: this month's spend, with the limit when one is set. */
export function spendView(sessions: readonly SessionInfo[], limit: unknown, now = Date.now()): SpendView {
  const limitUsd = spendLimit(limit);
  return { ...monthSpend(sessions, now), ...(limitUsd !== undefined ? { limitUsd } : {}) };
}
