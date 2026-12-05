/**
 * The plan's usage limits (the 5-hour and weekly windows the terminal's status line shows), read from what a Claude
 * Code stream-json process sends: a `rate_limit_event`, or the reply to a `get_usage` control request
 * (docs/dev/claude-stream-json.md section 11). Both are formats Claude Code owns: anything unknown is skipped.
 */

import type { ReportedSpend } from './loginBilling';
import { utcMonthStart } from './usage';

/** One usage window. */
export interface LimitWindow {
  /**
   * The CLI's key: `five_hour`, `seven_day`, `seven_day_<model>`; or `model:<display_name>` for a per-model weekly
   * window from get_usage's `model_scoped` (SA-162), named as the reply names it.
   */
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
  /**
   * Set on a get_usage reply that carried `model_scoped` (an array, even an empty one): it says which per-model windows
   * there are, so mergeLimits drops the older ones it leaves out. A reply without it (Claude Code answered from cached
   * data) and a rate_limit_event say nothing about them, and the older ones are kept. Never stored.
   */
  modelScoped?: true;
}

/** A window id worth showing: the 5-hour window, the weekly one, and a weekly one per model. Code-named keys are not. */
const NAMED_WINDOW = /^(five_hour|seven_day(_(opus|sonnet|haiku|fable))?)$/;
/** A per-model weekly window from `model_scoped`, keyed by the reply's own name for it (SA-162). */
const MODEL_PREFIX = 'model:';
/** Longer names than this are cut: the name is the server's, and the line has little room. */
const MODEL_NAME_MAX = 40;

const isKnownWindow = (id: string): boolean => NAMED_WINDOW.test(id) || (id.startsWith(MODEL_PREFIX) && id.length > MODEL_PREFIX.length && id.length <= MODEL_PREFIX.length + MODEL_NAME_MAX);
const isModelWindow = (id: string): boolean => id.startsWith(MODEL_PREFIX);

/** Shown first, in this order; then the named per-model windows, then the `model_scoped` ones. */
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
  const rank = (id: string) => (ORDER.includes(id) ? ORDER.indexOf(id) : isModelWindow(id) ? ORDER.length + 1 : ORDER.length);
  return windows.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
}

/** Short names for the page: "5-hour", "Weekly", "Weekly Opus"; a `model_scoped` window as "Weekly <display_name>". */
export function windowLabel(id: string): string {
  if (id === 'five_hour') {
    return '5-hour';
  }
  if (id === 'seven_day') {
    return 'Weekly';
  }
  if (isModelWindow(id)) {
    return `Weekly ${id.slice(MODEL_PREFIX.length)}`;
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

/** The model a name is about, for comparing: "Opus" and "Opus 4.5" are both `opus`. */
const modelKey = (name: string): string => name.trim().toLowerCase().split(/[^a-z0-9]+/)[0] ?? '';

/**
 * The windows with no limit shown twice (SA-162): a `model_scoped` window for a model that also has its own named
 * window (`seven_day_opus` beside "Opus") is left out, as the named one is also kept up to date by rate_limit_events.
 * The 5-hour and weekly windows never come from `model_scoped`, which holds only per-model limits.
 */
function withoutRepeats(windows: LimitWindow[]): LimitWindow[] {
  const named = new Set(windows.map((w) => /^seven_day_(\w+)$/.exec(w.id)?.[1]).filter((m): m is string => !!m));
  return named.size ? windows.filter((w) => !isModelWindow(w.id) || !named.has(modelKey(w.id.slice(MODEL_PREFIX.length)))) : windows;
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
  const windows = withoutRepeats(limits?.windows ?? []).map((w) => ({ ...w, label: windowLabel(w.id), reset: isReset(w, now) }));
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
      if (!w || used === undefined || !NAMED_WINDOW.test(id)) {
        continue;
      }
      windows.push({ id, usedPct: clampPct(Math.round(used * 1000) / 10), resetsAt: resetMs(w.resetsAt), status: typeof w.status === 'string' ? w.status : undefined });
    }
  } else {
    const id = typeof info.rateLimitType === 'string' ? info.rateLimitType : undefined;
    const used = finite(info.utilization);
    if (id && used !== undefined && NAMED_WINDOW.test(id)) {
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
 * The per-model weekly windows in a get_usage reply's `rate_limits.model_scoped` (SA-162): `[{display_name,
 * utilization, utilization_precise?, resets_at}]`, `utilization` a percentage and `resets_at` an ISO date or null.
 * Claude Code builds it from the usage endpoint's `limits[]`, keeping only `weekly_scoped` limits scoped to a model
 * (doc section 11), so it never repeats the 5-hour or weekly window. An entry with no name or no figure is skipped,
 * as Claude Code's /usage skips one whose utilization is null; so is a second entry with the same name. So is one
 * that the line would show as 0% (user, 2026-12-05): unlike /usage, a per-model limit shows only once it has some use,
 * so a Pro line does not carry a row at 0% all week. Undefined when there is no array: nothing is known about them.
 */
function modelScopedWindows(raw: unknown): LimitWindow[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const windows: LimitWindow[] = [];
  for (const entry of raw) {
    const m = obj(entry);
    const name = typeof m?.display_name === 'string' ? m.display_name.replace(/\s+/g, ' ').trim().slice(0, MODEL_NAME_MAX).trim() : '';
    const figure = finite(m?.utilization) ?? finite(m?.utilization_precise);
    const used = figure === undefined ? undefined : clampPct(figure);
    const id = MODEL_PREFIX + name;
    // Math.round is how the page shows a percentage, so "shows as 0%" is under 0.5.
    if (!m || !name || used === undefined || Math.round(used) === 0 || windows.some((w) => w.id === id)) {
      continue;
    }
    windows.push({ id, usedPct: used, resetsAt: resetMs(m.resets_at) });
  }
  return windows;
}

/**
 * The reply to `get_usage` (the `response` of its `control_response`): `rate_limits.<window>`, whose `utilization`
 * is a percentage and `resets_at` an ISO date, and the per-model windows in `model_scoped` (modelScopedWindows).
 * Undefined when the account has no rate limits to show: per-model windows alone are not plan figures, so they do not
 * change how the login is taken to be billed (loginBilling).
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
    if (!w || used === undefined || !NAMED_WINDOW.test(id)) {
      continue;
    }
    windows.push({ id, usedPct: clampPct(used), resetsAt: resetMs(w.resets_at) });
  }
  if (!windows.length) {
    return undefined;
  }
  const perModel = modelScopedWindows(limits.model_scoped);
  return { at: now, windows: sorted([...windows, ...(perModel ?? [])]), ...(perModel ? { modelScoped: true as const } : {}) };
}

/**
 * The newest figures: `next`'s windows, and `prev`'s for any window `next` does not mention (an event carries only
 * some), unless `prev` is newer. A window whose reset has passed by `now` is dropped either way. So is a per-model
 * window `next` leaves out when `next` says which there are (`modelScoped`). So is the overage reset: `next`'s, or
 * else `prev`'s while it is still to come (get_usage carries none).
 */
export function mergeLimits(prev: UsageLimits | undefined, next: UsageLimits, now = Date.now()): UsageLimits {
  if (prev && prev.at > next.at) {
    return prev;
  }
  const ids = new Set(next.windows.map((w) => w.id));
  const kept = (prev?.windows ?? []).filter((w) => !ids.has(w.id) && !isReset(w, now) && !(next.modelScoped && isModelWindow(w.id)));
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
    if (!w || typeof w.id !== 'string' || !isKnownWindow(w.id) || used === undefined) {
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
