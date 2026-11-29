// What the transcript's prompt cache tile and top-bar timer show about keep-warm, and the choices its menu offers
// (docs/dev/keep-alive.md section 9). No VS Code imports, so it can be unit-tested.

import { COORD_MS, estimateKeepWarm, KeptWarm, MIN_LEFT_MS } from './keepWarm';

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

/** The menu's durations: 30 minutes, 1 hour, 4 hours, and until stopped. */
export const KEEP_WARM_DURATIONS: readonly { label: string; ms?: number }[] = [
  { label: 'Keep warm for 30 min', ms: 30 * 60_000 },
  { label: 'Keep warm for 1 hour', ms: 60 * 60_000 },
  { label: 'Keep warm for 4 hours', ms: 4 * 60 * 60_000 },
  { label: 'Keep warm until I stop' },
];

export interface KeepWarmChoice {
  label: string;
  description?: string;
  detail?: string;
  /** Start with this duration (undefined: until stopped), or stop. */
  action: { start: true; durationMs?: number } | { stop: true };
}

/** "every 50 min", "every 3 min". */
const every = (ms: number): string => (ms >= 3_600_000 && ms % 3_600_000 === 0 ? `every ${ms / 3_600_000} h` : `every ${Math.round(ms / 60_000)} min`);

/**
 * The keep-warm menu for a session: Stop while it is kept warm, then each duration with what it costs (refreshes and
 * their price, from src/prices.json) and what a cold resume would cost instead. `sinceLastMs` is how long ago the
 * cache was last refreshed, so the first refresh comes sooner.
 */
export function keepWarmChoices(o: {
  model?: string;
  contextTokens?: number;
  ttlMs: number;
  sinceLastMs: number;
  spendCapUsd: number;
  current?: KeptWarm;
  /** Formats a time of day for "Kept warm until"; the caller's locale. */
  time: (at: number) => string;
}): KeepWarmChoice[] {
  const out: KeepWarmChoice[] = [];
  const cur = o.current;
  if (cur?.active) {
    out.push({
      label: '$(debug-stop) Stop keeping warm',
      description: `${cur.until === undefined ? 'kept warm until you stop' : `kept warm until ${o.time(cur.until)}`}, ${usd(cur.spent)} of ${usd(cur.spendCapUsd)} this run`,
      action: { stop: true },
    });
  }
  const cap = usd(o.spendCapUsd);
  for (const d of KEEP_WARM_DURATIONS) {
    const est =
      o.model && o.contextTokens !== undefined
        ? estimateKeepWarm({ model: o.model, contextTokens: o.contextTokens, ttlMs: o.ttlMs, durationMs: d.ms, sinceLastMs: o.sinceLastMs })
        : undefined;
    let description: string;
    let detail: string | undefined;
    if (!est) {
      description = o.model ? `cost unknown: no price for ${o.model}` : 'cost unknown';
    } else {
      if (d.ms === undefined) {
        description = `${usd(est.perPing)} a refresh, ${every(est.intervalMs)}, up to the ${cap} cap`;
      } else if (!est.pings) {
        description = 'no refresh needed in that time';
      } else {
        const capped = (est.total ?? 0) > o.spendCapUsd ? `, stops at the ${cap} cap` : '';
        description = `about ${est.pings} refresh${est.pings === 1 ? '' : 'es'}, ${usd(est.total ?? 0)}${capped}`;
      }
      detail = `A cold resume would cost ${usd(est.coldResume)} to write the context again, against ${usd(est.warmResume)} warm.`;
    }
    out.push({ label: d.label, description, detail, action: { start: true, durationMs: d.ms } });
  }
  return out;
}

/** Whether a cache that expires at `expiresAt` can still be kept warm at `now`: KeepWarm.start refuses it otherwise. */
export function canStartKeepWarm(expiresAt: number | undefined, now: number): boolean {
  return expiresAt !== undefined && now < expiresAt - MIN_LEFT_MS - COORD_MS;
}
