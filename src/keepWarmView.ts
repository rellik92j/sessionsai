// What the transcript's prompt cache tile and top-bar timer show about keep-warm, and the choices its menu offers
// (docs/dev/keep-alive.md section 9). No VS Code imports, so it can be unit-tested.

import { COORD_MS, estimateKeepWarm, KeepWarmEstimate, KeptWarm, MIN_LEFT_MS } from './keepWarm';

/** The tile's view of one session's keep-warm, as the page gets it. */
export interface KeepWarmView {
  /** Running in this window. */
  active: boolean;
  /**
   * While active: `warm` (kept warm), `waiting` (on another window's refresh near the expiry), `watching` (this
   * window's refresh failed, and it looks for another window's) or `expired` (the expiry has passed, whatever the
   * scheduler is still waiting on: never shown as warm then).
   */
  state?: 'warm' | 'waiting' | 'watching' | 'expired';
  /** When the cache expires if nothing refreshes it again: the timer counts down to this, from the last refresh. */
  expiresAt?: number;
  /** When keep-warm stops by itself; undefined for "until I stop". */
  until?: number;
  /** "$0.02 of $1.00 this run". */
  spent: string;
  /** How many refreshes this window has run, failed ones included. */
  pings: number;
  /** Why it stopped, or how the next real turn went: one line under the tile. */
  note?: { text: string; tone: 'info' | 'warn' | 'ok' };
}

/** "$1.00", "$0.01", "$0.0058": two decimals, or up to four for a few tenths of a cent (as keep-warm's log has it). */
export function usd(v: number): string {
  const four = v.toFixed(4);
  return `$${v > 0 && v < 0.1 && !four.endsWith('00') ? four.replace(/0$/, '') : v.toFixed(2)}`;
}

/** What the tile shows for `k` at `now`; undefined when keep-warm was never started for the session here. */
export function keepWarmView(k: KeptWarm | undefined, now: number): KeepWarmView | undefined {
  if (!k) {
    return undefined;
  }
  const view: KeepWarmView = {
    active: k.active,
    expiresAt: k.expiresAt,
    until: k.until,
    spent: `${usd(k.spent)} of ${usd(k.spendCapUsd)} this run`,
    pings: k.pings.length,
  };
  if (k.active) {
    // A window waiting on another's claim stays active past the expiry until the claim lands or goes stale: from the
    // expiry on it is cold, and says so.
    view.state =
      k.expiresAt === undefined || now >= k.expiresAt ? 'expired' : k.watchingAfterFailure ? 'watching' : k.waitingOnClaim ? 'waiting' : 'warm';
  }
  if (k.nextTurn) {
    const share = k.nextTurn.expected > 0 ? Math.round((Math.min(k.nextTurn.cacheRead, k.nextTurn.expected) / k.nextTurn.expected) * 100) : 0;
    view.note = k.nextTurn.warm
      ? { text: `Your next turn read its context from the cache (${share}%).`, tone: 'ok' }
      : { text: `Your next turn did not read its context from the cache (${share}%): it was written again.`, tone: 'warn' };
  } else if (!k.active && k.stopped) {
    const spent = k.pings.length ? ` ${usd(k.spent)} on ${k.pings.length} refresh${k.pings.length === 1 ? '' : 'es'}.` : '';
    const plain = k.stopped.reason === 'user' || k.stopped.reason === 'duration';
    view.note = { text: `${k.stopped.message}${spent}`, tone: plain ? 'info' : 'warn' };
  }
  return view;
}

/**
 * When the session's prompt cache expires, for anything that judges it warm or cold: the log's last request + TTL
 * (`logExpires`), or the expiry keep-warm reports when that is later. Keep-warm's refreshes run with
 * `--no-session-persistence`, so the log never sees them. While keep-warm runs, its expiry counts from its last
 * successful refresh; once it has stopped, from the last refresh or request it knew of, so the cache reads cold again
 * once that has passed. Undefined when neither is known.
 */
export function cacheExpiresWith(logExpires: number | undefined, view: Pick<KeepWarmView, 'expiresAt'> | null | undefined): number | undefined {
  const kept = view?.expiresAt;
  if (!logExpires) {
    return kept;
  }
  return kept === undefined ? logExpires : Math.max(logExpires, kept);
}

/** The claudeSessions.keepWarm.defaultDuration values, one per duration in the menu. */
export type KeepWarmDurationId = '30m' | '1h' | '4h' | 'untilStopped';

/** The menu's durations: 30 minutes, 1 hour, 4 hours, and until stopped. */
export const KEEP_WARM_DURATIONS: readonly { id: KeepWarmDurationId; label: string; ms?: number }[] = [
  { id: '30m', label: 'Keep warm for 30 min', ms: 30 * 60_000 },
  { id: '1h', label: 'Keep warm for 1 hour', ms: 60 * 60_000 },
  { id: '4h', label: 'Keep warm for 4 hours', ms: 4 * 60 * 60_000 },
  { id: 'untilStopped', label: 'Keep warm until I stop' },
];

/** The default duration when the setting is missing or not one of the four. */
export const DEFAULT_KEEP_WARM_DURATION: KeepWarmDurationId = '1h';

/** The setting's value as a duration id: anything else is the default. */
export function toDurationId(v: unknown): KeepWarmDurationId {
  return KEEP_WARM_DURATIONS.find((d) => d.id === v)?.id ?? DEFAULT_KEEP_WARM_DURATION;
}

export interface KeepWarmChoice {
  label: string;
  description?: string;
  detail?: string;
  /** The duration claudeSessions.keepWarm.defaultDuration names: the menu has it selected, so Enter starts it. */
  isDefault?: boolean;
  /** Start with this duration (undefined: until stopped), ask for a number of hours first (`custom`), or stop. */
  action: { start: true; durationMs?: number } | { start: true; custom: true } | { stop: true };
}

/**
 * The most hours the custom choice takes. A day covers any working session, longer runs are what "until I stop" is
 * for, and a mistyped 100 should be refused rather than started. The spend cap bounds every run whatever its length.
 */
export const MAX_CUSTOM_KEEP_WARM_HOURS = 24;

/** The custom choice's label in the menu. */
export const CUSTOM_KEEP_WARM_LABEL = 'Keep warm for a custom time…';

/** What the menu's estimates are worked out from: the session's model, context and cache, and the spend cap. */
export interface KeepWarmMenuInput {
  model?: string;
  contextTokens?: number;
  ttlMs: number;
  sinceLastMs: number;
  spendCapUsd: number;
  current?: KeptWarm;
  /** The duration to mark as the default (claudeSessions.keepWarm.defaultDuration); none marked when not given. */
  defaultId?: KeepWarmDurationId;
  /** Formats a time of day for "Kept warm until"; the caller's locale. */
  time: (at: number) => string;
}

/** "every 50 min", "every 3 min". */
const every = (ms: number): string => (ms >= 3_600_000 && ms % 3_600_000 === 0 ? `every ${ms / 3_600_000} h` : `every ${Math.round(ms / 60_000)} min`);

const estimateFor = (o: KeepWarmMenuInput, durationMs: number | undefined): KeepWarmEstimate | undefined =>
  o.model && o.contextTokens !== undefined
    ? estimateKeepWarm({ model: o.model, contextTokens: o.contextTokens, ttlMs: o.ttlMs, durationMs, sinceLastMs: o.sinceLastMs })
    : undefined;

const costUnknown = (o: KeepWarmMenuInput): string => (o.model ? `cost unknown: no price for ${o.model}` : 'cost unknown');

/** One run's estimate in a line: "about 3 refreshes, $0.45", with where the cap stops it, or what a refresh costs. */
function estimateLine(o: KeepWarmMenuInput, est: KeepWarmEstimate, durationMs: number | undefined): string {
  const cap = usd(o.spendCapUsd);
  if (durationMs === undefined) {
    return `${usd(est.perPing)} a refresh, ${every(est.intervalMs)}, up to the ${cap} cap`;
  }
  if (!est.pings) {
    return 'no refresh needed in that time';
  }
  const capped = (est.total ?? 0) > o.spendCapUsd ? `, stops at the ${cap} cap` : '';
  return `about ${est.pings} refresh${est.pings === 1 ? '' : 'es'}, ${usd(est.total ?? 0)}${capped}`;
}

const coldResumeLine = (est: KeepWarmEstimate): string =>
  `A cold resume would cost ${usd(est.coldResume)} to write the context again, against ${usd(est.warmResume)} warm.`;

/**
 * The keep-warm menu for a session: Stop while it is kept warm, then each duration with what it costs (refreshes and
 * their price, from src/prices.json) and what a cold resume would cost instead, then a custom number of hours.
 * `sinceLastMs` is how long ago the cache was last refreshed, so the first refresh comes sooner. The `defaultId`
 * duration says it is the default.
 */
export function keepWarmChoices(o: KeepWarmMenuInput): KeepWarmChoice[] {
  const out: KeepWarmChoice[] = [];
  const cur = o.current;
  if (cur?.active) {
    out.push({
      label: '$(debug-stop) Stop keeping warm',
      description: `${cur.until === undefined ? 'kept warm until you stop' : `kept warm until ${o.time(cur.until)}`}, ${usd(cur.spent)} of ${usd(cur.spendCapUsd)} this run`,
      action: { stop: true },
    });
  }
  for (const d of KEEP_WARM_DURATIONS) {
    const est = estimateFor(o, d.ms);
    const description = est ? estimateLine(o, est, d.ms) : costUnknown(o);
    const isDefault = d.id === o.defaultId;
    out.push({
      label: d.label,
      description: isDefault ? `${description} · default` : description,
      detail: est && coldResumeLine(est),
      ...(isDefault ? { isDefault } : {}),
      action: { start: true, durationMs: d.ms },
    });
  }
  const est = estimateFor(o, undefined);
  out.push({
    label: CUSTOM_KEEP_WARM_LABEL,
    description: est ? `enter a number of hours, up to ${MAX_CUSTOM_KEEP_WARM_HOURS}` : costUnknown(o),
    detail: est && coldResumeLine(est),
    action: { start: true, custom: true },
  });
  return out;
}

/** The custom choice's input box prompt: what one refresh costs, how often, and the cap. */
export function customKeepWarmPrompt(o: KeepWarmMenuInput): string {
  const est = estimateFor(o, undefined);
  const hours = `Hours to keep the cache warm, from 0.02 (a minute) up to ${MAX_CUSTOM_KEEP_WARM_HOURS}, such as 1.5.`;
  return est ? `${hours} ${usd(est.perPing)} a refresh, ${every(est.intervalMs)}, up to the ${usd(o.spendCapUsd)} cap.` : `${hours} Up to ${usd(o.spendCapUsd)} a run.`;
}

/**
 * The shortest custom run: one minute. Anything shorter ends before the user could see it started, and a run shorter
 * than a refresh interval needs no refresh anyway, so a longer floor would not make the run any more useful.
 */
export const MIN_CUSTOM_KEEP_WARM_MS = 60_000;

const HOURS_HINT = 'Enter a number of hours, such as 2 or 1.5.';

/**
 * Reads what was typed in the custom choice's input box as hours: a number of at least a minute and up to
 * MAX_CUSTOM_KEEP_WARM_HOURS, decimals allowed, an "h" or "hours" after it too. An empty box is an error as well, so
 * Enter keeps the box open with the hint instead of closing it like Escape.
 */
export function parseKeepWarmHours(text: string): { ms: number } | { error: string } {
  const t = text.trim().replace(/\s*(h|hrs?|hours?)$/i, '');
  // A leading minus is a number, just not one above 0, so it gets that message and not the general one.
  if (/^-\s*(\d+(\.\d*)?|\.\d+)$/.test(t)) {
    return { error: 'Enter a number of hours above 0.' };
  }
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(t)) {
    return { error: HOURS_HINT };
  }
  const h = Number(t);
  if (!(h > 0)) {
    return { error: 'Enter a number of hours above 0.' };
  }
  if (h * 3_600_000 < MIN_CUSTOM_KEEP_WARM_MS) {
    return { error: 'Enter at least 1 minute, which is 0.02 hours.' };
  }
  if (h > MAX_CUSTOM_KEEP_WARM_HOURS) {
    return { error: `Enter at most ${MAX_CUSTOM_KEEP_WARM_HOURS} hours. For longer, choose Keep warm until I stop.` };
  }
  return { ms: Math.round(h * 3_600_000) };
}

/**
 * What the custom choice's input box says under what was typed: why it is refused, or when the run would end and its
 * estimate ("Kept warm until 16:00: about 2 refreshes, $0.30").
 */
export function checkKeepWarmHours(o: KeepWarmMenuInput, text: string, now: number): { ms: number; message: string } | { error: string } {
  const r = parseKeepWarmHours(text);
  if ('error' in r) {
    return r;
  }
  const est = estimateFor(o, r.ms);
  return { ms: r.ms, message: `Kept warm until ${o.time(now + r.ms)}: ${est ? estimateLine(o, est, r.ms) : costUnknown(o)}` };
}

/** The status bar's text while sessions are kept warm: "2 kept warm, $0.06"; undefined while none is. */
export function keptWarmStatus(kept: readonly KeptWarm[]): string | undefined {
  const active = kept.filter((k) => k.active);
  return active.length ? `${active.length} kept warm, ${usd(active.reduce((n, k) => n + k.spent, 0))}` : undefined;
}

/** One kept-warm session's end and spend, for the status bar's list and the sidebar card: "until 14:30 · $0.02 of $1.00 this run". */
export function keptWarmSummary(k: KeptWarm, time: (at: number) => string): string {
  return `${k.until === undefined ? 'until you stop' : `until ${time(k.until)}`} · ${usd(k.spent)} of ${usd(k.spendCapUsd)} this run`;
}

/** Whether a cache that expires at `expiresAt` can still be kept warm at `now`: KeepWarm.start refuses it otherwise. */
export function canStartKeepWarm(expiresAt: number | undefined, now: number): boolean {
  return expiresAt !== undefined && now < expiresAt - MIN_LEFT_MS - COORD_MS;
}
