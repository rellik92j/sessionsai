/**
 * The plan's usage limits (the 5-hour and weekly windows the terminal's status line shows), read from what a Claude
 * Code stream-json process sends: a `rate_limit_event`, or the reply to a `get_usage` control request
 * (docs/dev/claude-stream-json.md section 11). Both are formats Claude Code owns: anything unknown is skipped.
 */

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
  windows: LimitWindow[];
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
}

/** The window's reset time has passed by `now`: the figure read before it no longer holds. */
export function isReset(w: LimitWindow, now = Date.now()): boolean {
  return w.resetsAt !== undefined && w.resetsAt <= now;
}

export function limitsView(limits: UsageLimits | undefined, now = Date.now()): LimitsView | undefined {
  return limits && { at: limits.at, windows: limits.windows.map((w) => ({ ...w, label: windowLabel(w.id), reset: isReset(w, now) })) };
}

/**
 * A `rate_limit_event`: `rate_limit_info.unifiedWindows`, whose `utilization` is a fraction and `resetsAt` Unix
 * seconds. An event without `unifiedWindows` gives the one window it names at its top level, if it has a figure.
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
  return windows.length ? { at: now, windows: sorted(windows) } : undefined;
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
 * How the login is billed, as far as the Plan usage line needs to know: `plan`, a Claude subscription with usage
 * windows, or `api`, billed per token (an API key, a Console login, Bedrock or Vertex), which has no windows at all.
 */
export type Billing = 'plan' | 'api';

/**
 * What a `get_usage` reply says about the billing (doc section 11): `plan` when it has plan limits, `api` when it says
 * plan limits do not apply (`rate_limits_available: false`) and names no subscription (`subscription_type` null or
 * absent). Undefined otherwise: a subscription login that has no figures to give (missing profile scope) is not
 * API-billed, and a reply of any other shape says nothing either way.
 */
export function billingFromUsageReply(response: unknown): Billing | undefined {
  const r = obj(response);
  if (!r) {
    return undefined;
  }
  if (r.rate_limits_available === true || limitsFromUsageReply(r)) {
    return 'plan';
  }
  const sub = r.subscription_type;
  return r.rate_limits_available === false && (sub === null || sub === undefined || sub === '') ? 'api' : undefined;
}

/** The billing as stored (globalState): which, and when it was learned, so the newer of two windows' wins. */
export interface StoredBilling {
  billing: Billing;
  at: number;
}

/** Stored billing read back; undefined when it is not usable. */
export function normalizeBilling(v: unknown): StoredBilling | undefined {
  const o = obj(v);
  const at = finite(o?.at);
  return o && at !== undefined && (o.billing === 'plan' || o.billing === 'api') ? { billing: o.billing, at } : undefined;
}

/**
 * The newest figures: `next`'s windows, and `prev`'s for any window `next` does not mention (an event carries only
 * some), unless `prev` is newer. A window whose reset has passed by `now` is dropped either way.
 */
export function mergeLimits(prev: UsageLimits | undefined, next: UsageLimits, now = Date.now()): UsageLimits {
  if (prev && prev.at > next.at) {
    return prev;
  }
  const ids = new Set(next.windows.map((w) => w.id));
  const kept = (prev?.windows ?? []).filter((w) => !ids.has(w.id) && !isReset(w, now));
  return { at: next.at, windows: sorted([...next.windows, ...kept]) };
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
  return windows.length ? { at, windows: sorted(windows) } : undefined;
}

/** The control request that asks a running process for its usage data, without the slow scan of local transcripts. */
export function usageRequestLine(requestId: string): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n';
}
