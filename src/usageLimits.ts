/**
 * The plan's usage limits (the 5-hour and weekly windows the terminal's status line shows), read from what a Claude
 * Code stream-json process sends: a `rate_limit_event`, or the reply to a `get_usage` control request
 * (docs/dev/claude-stream-json.md section 11). Both are formats Claude Code owns: anything unknown is skipped.
 */

import type { ReportedSpend } from './loginBilling';
import { utcMonthStart } from './usage';

/** One usage window. */
export interface LimitWindow {
  /** The CLI's key: `five_hour`, `seven_day`, `seven_day_<model>`. */
  id: string;
  /** How much of the window is used, 0–100. */
  usedPct: number;
  /** When the window resets, ms since epoch. */
  resetsAt?: number;
  /** `allowed`, `allowed_warning`, `rejected`, as the CLI says it. */
  status?: string;
}

export interface UsageLimits {
  /** When the figures were read, ms since epoch. */
  at: number;
  /** Empty when an event carried only `overageResetsAt`, as for a login with no plan windows. */
  windows: LimitWindow[];
  /**
   * When paid usage beyond the plan (extra usage, a seat's spend) starts again at 0, ms since epoch, as the API last told
   * Claude Code: a `rate_limit_event`'s `overageResetsAt`. The only reset time Claude Code reports for a monthly figure
   * (doc section 11); monthReset checks it before using it.
   */
  overageResetsAt?: number;
}

/** A window id worth showing: the 5-hour window, the weekly one, and a weekly one per model. Code-named keys are not. */
const KNOWN_WINDOW = /^(five_hour|seven_day(_(opus|sonnet|haiku|fable))?)$/;

/** Shown first, in this order; any other known window after them. */
const ORDER = ['five_hour', 'seven_day'];

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const clampPct = (n: number): number => Math.max(0, Math.min(100, n));

/** A reset time as ms since epoch: Unix seconds (the event), or an ISO date (get_usage). */
function resetMs(v: unknown): number | undefined {
  const n = finite(v);
  if (n !== undefined) {
    return n > 0 ? n * 1000 : undefined;
  }
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

function sorted(windows: LimitWindow[]): LimitWindow[] {
  const rank = (id: string) => (ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length);
  return windows.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
}

/** Short names for the page: "5-hour", "Weekly", "Weekly Opus". */
export function windowLabel(id: string): string {
  if (id === 'five_hour') {
    return '5-hour';
  }
  if (id === 'seven_day') {
    return 'Weekly';
  }
  const model = /^seven_day_(\w+)$/.exec(id)?.[1];
  return model ? `Weekly ${model[0].toUpperCase()}${model.slice(1)}` : id;
}

/**
 * The usage limits as the transcript page gets them: each window with its label, and `reset` once its reset time has
 * passed by `now`. A reset window's figure is from before the reset, so the page shows it as reset, not as that figure.
 * The page also marks a window reset itself when its reset time passes while it is open.
 */
export interface LimitsView {
  at: number;
  windows: (LimitWindow & { label: string; reset: boolean })[];
  /**
   * The plan's paid extra usage while it is on (SA-161): Claude Code's figure from the last get_usage reply, drawn after
   * the windows. `at` is when that reply came; `resetsAt` when that month's figure starts again (monthReset).
   */
  extra?: ReportedSpend & { at: number; resetsAt: number };
}

/**
 * When the monthly cycle that ends at `reset` began: the same UTC day and time a calendar month before, or the last
 * day of that month when it is shorter (a reset on Mar 31 began Feb 28, not "Feb 31", which would be Mar 3).
 */
function cycleStart(reset: number): number {
  const r = new Date(reset);
  const year = r.getUTCFullYear();
  const month = r.getUTCMonth() - 1;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Date.UTC(year, month, Math.min(r.getUTCDate(), lastDay), r.getUTCHours(), r.getUTCMinutes(), r.getUTCSeconds(), r.getUTCMilliseconds());
}

/**
 * When a monthly figure read at `at` starts again at 0: the reset Claude Code reported (`reported`, a
 * rate_limit_event's `overageResetsAt`) when it ends the cycle `at` falls in, i.e. it is after `at` and `at` is no
 * earlier than a calendar month before it; otherwise 00:00 UTC on the 1st of the next month, where Anthropic's monthly
 * spend limits start again (doc section 11). A reset reported for the next cycle is not this figure's: a figure read on
 * Oct 31 ends on Nov 1, even when the reset known by then is Dec 1. Not local midnight: for someone in UTC-7 the 1st at
 * 00:00 UTC is 5 PM on the last day of the month, and in UTC+10, 10 AM on the 1st.
 */
export function monthReset(at: number, reported?: number): number {
  return reported !== undefined && Number.isFinite(reported) && reported > at && at >= cycleStart(reported) ? reported : utcMonthStart(at, 1);
}

/** The window's reset time has passed by `now`: the figure read before it no longer holds. */
export function isReset(w: LimitWindow, now = Date.now()): boolean {
  return w.resetsAt !== undefined && w.resetsAt <= now;
}

/**
 * `extra` is the plan's extra usage as last read, with when it was read; with no windows known it still shows, so the
 * view is undefined only when there is neither. Its reset is the overage reset in `limits`, when that fits (monthReset).
 */
export function limitsView(limits: UsageLimits | undefined, now = Date.now(), extra?: ReportedSpend & { at: number }): LimitsView | undefined {
  // Figures with no window (an event that carried only the overage reset) are no figures to show.
  if (!limits?.windows.length && !extra) {
    return undefined;
  }
  const windows = (limits?.windows ?? []).map((w) => ({ ...w, label: windowLabel(w.id), reset: isReset(w, now) }));
  // The month's end after the figure was read: one read last month no longer holds, and the page shows it as reset.
  return { at: limits?.at ?? extra?.at ?? now, windows, ...(extra ? { extra: { ...extra, resetsAt: monthReset(extra.at, limits?.overageResetsAt) } } : {}) };
}

/**
 * A `rate_limit_event`: `rate_limit_info.unifiedWindows`, whose `utilization` is a fraction and `resetsAt` Unix
 * seconds. An event without `unifiedWindows` gives the one window it names at its top level, if it has a figure.
 * `overageResetsAt` (Unix seconds) is kept as well, and an event with only that gives it with no windows.
 */
export function limitsFromRateLimitEvent(ev: unknown, now = Date.now()): UsageLimits | undefined {
  const info = obj(obj(ev)?.rate_limit_info);
  if (!info) {
    return undefined;
  }
  const windows: LimitWindow[] = [];
  const unified = obj(info.unifiedWindows);
  if (unified) {
    for (const [id, raw] of Object.entries(unified)) {
      const w = obj(raw);
      const used = finite(w?.utilization);
      if (!w || used === undefined || !KNOWN_WINDOW.test(id)) {
        continue;
      }
      windows.push({ id, usedPct: clampPct(Math.round(used * 1000) / 10), resetsAt: resetMs(w.resetsAt), status: typeof w.status === 'string' ? w.status : undefined });
    }
  } else {
    const id = typeof info.rateLimitType === 'string' ? info.rateLimitType : undefined;
    const used = finite(info.utilization);
    if (id && used !== undefined && KNOWN_WINDOW.test(id)) {
      windows.push({ id, usedPct: clampPct(Math.round(used * 1000) / 10), resetsAt: resetMs(info.resetsAt), status: typeof info.status === 'string' ? info.status : undefined });
    }
  }
  // Only a number counts here: the event's times are all Unix seconds.
  const overage = finite(info.overageResetsAt) !== undefined ? resetMs(info.overageResetsAt) : undefined;
  if (!windows.length && overage === undefined) {
    return undefined;
  }
  return { at: now, windows: sorted(windows), ...(overage !== undefined ? { overageResetsAt: overage } : {}) };
}

/**
 * The reply to `get_usage` (the `response` of its `control_response`): `rate_limits.<window>`, whose `utilization`
 * is a percentage and `resets_at` an ISO date. Undefined when the account has no rate limits to show.
 */
export function limitsFromUsageReply(response: unknown, now = Date.now()): UsageLimits | undefined {
  const r = obj(response);
  const limits = obj(r?.rate_limits);
  if (!r || !limits || r.rate_limits_available === false) {
    return undefined;
  }
  const windows: LimitWindow[] = [];
  for (const [id, raw] of Object.entries(limits)) {
    const w = obj(raw);
    const used = finite(w?.utilization);
    if (!w || used === undefined || !KNOWN_WINDOW.test(id)) {
      continue;
    }
    windows.push({ id, usedPct: clampPct(used), resetsAt: resetMs(w.resets_at) });
  }
  return windows.length ? { at: now, windows: sorted(windows) } : undefined;
}

/**
 * The newest figures: `next`'s windows, and `prev`'s for any window `next` does not mention (an event carries only
 * some), unless `prev` is newer. A window whose reset has passed by `now` is dropped either way. So is the overage
 * reset: `next`'s, or else `prev`'s while it is still to come (get_usage carries none).
 */
export function mergeLimits(prev: UsageLimits | undefined, next: UsageLimits, now = Date.now()): UsageLimits {
  if (prev && prev.at > next.at) {
    return prev;
  }
  const ids = new Set(next.windows.map((w) => w.id));
  const kept = (prev?.windows ?? []).filter((w) => !ids.has(w.id) && !isReset(w, now));
  const overage = [next.overageResetsAt, prev?.overageResetsAt].find((t) => t !== undefined && t > now);
  return { at: next.at, windows: sorted([...next.windows, ...kept]), ...(overage !== undefined ? { overageResetsAt: overage } : {}) };
}

/** Stored figures read back (globalState), checked field by field; undefined when they are not usable. */
export function normalizeLimits(v: unknown): UsageLimits | undefined {
  const o = obj(v);
  const at = finite(o?.at);
  if (!o || at === undefined || !Array.isArray(o.windows)) {
    return undefined;
  }
  const windows: LimitWindow[] = [];
  for (const raw of o.windows) {
    const w = obj(raw);
    const used = finite(w?.usedPct);
    if (!w || typeof w.id !== 'string' || !KNOWN_WINDOW.test(w.id) || used === undefined) {
      continue;
    }
    windows.push({ id: w.id, usedPct: clampPct(used), resetsAt: finite(w.resetsAt), status: typeof w.status === 'string' ? w.status : undefined });
  }
  const overage = finite(o.overageResetsAt);
  const keep = overage !== undefined && overage > 0;
  return windows.length || keep ? { at, windows: sorted(windows), ...(keep ? { overageResetsAt: overage } : {}) } : undefined;
}

/** The control request that asks a running process for its usage data, without the slow scan of local transcripts. */
export function usageRequestLine(requestId: string): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n';
}
