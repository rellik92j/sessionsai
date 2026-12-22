/**
 * The usage warning before Start a Worker (SA-460): whether the plan's 5-hour or weekly usage is at or over the
 * thresholds the user set, and what the warning says. The figures are the ones SessionsAI already keeps (every chat's
 * rate_limit_event and get_usage, Check now); when they are old, one Check now style check brings them up to date, which
 * runs no turn and costs no tokens. No VS Code imports, so it can be unit-tested with plain Node.
 */

import { isReset, LimitWindow, UsageLimits, windowLabel } from './usageLimits';

/** Stored figures read longer ago than this are checked again before a worker starts: usage-now.mjs's cache lifetime. */
export const WORKER_USAGE_MAX_AGE_MS = 5 * 60_000;

/** The defaults: the orchestrator's thresholds, so a worker started here gets the same check one started by it does. */
export const WORKER_USAGE_WARN_DEFAULTS = { fiveHour: 85, weekly: 97 } as const;

/** The windows the warning reads: the 5-hour window and the overall weekly one. Per-model weekly windows are not. */
const GATED = ['five_hour', 'seven_day'] as const;

export interface UsageWarnThresholds {
  /** Warn at or over this % of the 5-hour window; 0 for never. */
  fiveHour: number;
  /** Warn at or over this % of the weekly window; 0 for never. */
  weekly: number;
}

/** A threshold as the setting gives it: a number from 0 to 100, else the default. */
export function threshold(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100 ? v : fallback;
}

/** The warning is off for both windows, so there is nothing to read. */
export function usageWarnOff(t: UsageWarnThresholds): boolean {
  return t.fiveHour <= 0 && t.weekly <= 0;
}

/**
 * Whether stored figures can be used as they are at `now`: read within `maxAgeMs`, and neither the 5-hour nor the
 * weekly window has reset since (a reset window's figure no longer holds).
 */
export function usageFresh(limits: UsageLimits | undefined, now: number, maxAgeMs = WORKER_USAGE_MAX_AGE_MS): boolean {
  if (!limits || !limits.windows.some((w) => (GATED as readonly string[]).includes(w.id))) {
    return false;
  }
  if (now - limits.at > maxAgeMs || limits.at > now) {
    return false;
  }
  return !limits.windows.some((w) => (GATED as readonly string[]).includes(w.id) && isReset(w, now));
}

/**
 * The windows at or over their threshold at `now`: the 5-hour window against `fiveHour`, the weekly one against
 * `weekly`. A threshold of 0 never warns, and a window whose reset has passed is not counted.
 */
export function usageGate(limits: UsageLimits | undefined, now: number, t: UsageWarnThresholds): LimitWindow[] {
  const hits: LimitWindow[] = [];
  for (const id of GATED) {
    const limit = id === 'five_hour' ? t.fiveHour : t.weekly;
    const w = limits?.windows.find((x) => x.id === id);
    if (!w || limit <= 0 || isReset(w, now) || !Number.isFinite(w.usedPct)) {
      continue;
    }
    if (w.usedPct >= limit) {
      hits.push(w);
    }
  }
  return hits;
}

/** "in 1 h 12 min", "in 5 min", "in 3 days 4 h": how long until `at`. */
export function untilText(at: number, now: number): string {
  const min = Math.max(1, Math.round((at - now) / 60_000));
  if (min < 60) {
    return `in ${min} min`;
  }
  const h = Math.floor(min / 60);
  if (h < 24) {
    const m = min % 60;
    return `in ${h} h${m ? ` ${m} min` : ''}`;
  }
  const d = Math.floor(h / 24);
  const rh = h % 24;
  return `in ${d} ${d === 1 ? 'day' : 'days'}${rh ? ` ${rh} h` : ''}`;
}

/** A reset time in local time: "04:50", or "Dec 21 11:00" when it is not today. `timeZone` is for tests. */
export function resetText(at: number, now: number, timeZone?: string): string {
  const opts = timeZone ? { timeZone } : {};
  const clock = new Intl.DateTimeFormat('en-GB', { ...opts, hour: '2-digit', minute: '2-digit', hour12: false }).format(at);
  const day = (t: number) => new Intl.DateTimeFormat('en-US', { ...opts, month: 'short', day: 'numeric' }).format(t);
  return day(at) === day(now) ? clock : `${day(at)} ${clock}`;
}

/** One window's figure for the warning: "5-hour 88% (resets 04:50, in 1 h 12 min)". */
export function windowText(w: LimitWindow, now: number, timeZone?: string): string {
  const resets = w.resetsAt !== undefined && w.resetsAt > now ? ` (resets ${resetText(w.resetsAt, now, timeZone)}, ${untilText(w.resetsAt, now)})` : '';
  return `${windowLabel(w.id).toLowerCase()} ${Math.round(w.usedPct)}%${resets}`;
}

/** The modal's message and detail for the windows over their thresholds. */
export function usageWarning(key: string, hits: LimitWindow[], t: UsageWarnThresholds, now: number, timeZone?: string): { message: string; detail: string } {
  const figures = hits.map((w) => windowText(w, now, timeZone)).join(' and ');
  const limits = hits.map((w) => `${windowLabel(w.id).toLowerCase()} ${w.id === 'five_hour' ? t.fiveHour : t.weekly}%`).join(', ');
  return {
    message: `Your plan's usage is high: ${figures}. Start a worker on ${key} anyway?`,
    detail: `A worker can use a large share of a usage window. SessionsAI warns at ${limits} (the claudeSessions.agentVault.workerUsageWarnFiveHour and workerUsageWarnWeekly settings).`,
  };
}
