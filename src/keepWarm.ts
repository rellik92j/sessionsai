// Keeps a Claude Code session's prompt cache from expiring: a short no-persist ping process per refresh, on a schedule
// worked out from the wall clock, with a spend cap (docs/dev/keep-alive.md sections 4, 6, 7 and 9).
// No VS Code imports here, so it can be unit-tested with a fake clock and a fake spawner.

import { ChatOptions, OneShotResult, RECENT_WRITE_MS, runOneShot, Spawner } from './claudeChat';
import { modelKey, ratesFor, TTL_5M, UsageSummary } from './usage';

/** Per session, unless the caller passes its own (the `claudeSessions.keepWarm.spendCapUsd` setting). */
export const DEFAULT_SPEND_CAP_USD = 1;

/** A failed ping is tried once more after this long, if the cache still has time left. */
export const RETRY_MS = 30_000;

/**
 * The longest a timer is set for. Each tick works out the schedule again from the wall clock, so a timer that did not
 * count the time the computer slept, or a log that changed meanwhile, is caught within this.
 */
export const TICK_MAX_MS = 60_000;

/** A tick this much later than it was set for means the computer slept (or the host stalled) in between. */
export const LATE_MS = 2 * 60_000;

/**
 * A ping started with less than this left before the expiry might reach the API after it (claude.exe's start-up, MCP
 * servers, Windows): the cache counts as gone. SA-72's run measures the real spawn-to-request time.
 */
export const MIN_LEFT_MS = 60_000;

/**
 * How long a window waits after writing its claim to ping, before it reads the claims again. At least twice per ping
 * (see KeepWarm.claim), so a ping usually starts COORD_MS after it was due. globalState reaches other windows
 * asynchronously; this is well above the time that takes.
 */
export const SETTLE_MS = 2_000;
/** The usual rounds of a claim, and the most it takes when other windows' writes keep overwriting it. */
export const CLAIM_ROUNDS = 2;
export const CLAIM_ROUNDS_MAX = 4;
export const COORD_MS = CLAIM_ROUNDS * SETTLE_MS;

/**
 * A window that backs off for another window's claim tries again after RETRY_MS plus up to this much, at random, so
 * two windows that clashed once do not clash again at every retry.
 */
export const RETRY_JITTER_MS = 5_000;

/** A ping with no `result` by then is stopped, and counts as failed. */
export const PING_TIMEOUT_MS = 2 * 60_000;

/**
 * What each ping writes to the cache: the `-p` mode's own tail plus the ping message, past the end of the
 * conversation (keep-alive doc section 8, measured at 1,924). Every ping writes it, because each ping's text differs
 * (see pingText).
 */
export const PING_WRITE_TOKENS = 1_924;

/** A ping's reply, "ok", is a few output tokens. */
export const PING_OUTPUT_TOKENS = 5;

/** The cache read of a real turn after keep-warm counts as warm when it covers this share of the context before it. */
export const WARM_READ_SHARE = 0.9;

/**
 * The `globalState` keys where windows record their pings, so two windows do not both ping one session. One key per
 * session, so a write about one session, from a view that is behind, cannot overwrite another session's record.
 */
export const SHARED_PREFIX = 'keepWarm.pings.';
export const sharedKey = (sessionId: string): string => SHARED_PREFIX + sessionId;

/**
 * Where a window that stops records that its claims on a session, up to then, are void (KeepWarm.halt). A key of its
 * own per window and session, so the write cannot overwrite anything another window wrote: a write to the session's
 * record from a view that is behind could drop the winner's ping record there.
 */
export const RELEASED_PREFIX = 'keepWarm.released.';
export const releasedKey = (sessionId: string, windowId: string): string => `${RELEASED_PREFIX}${sessionId}.${windowId}`;

/** Shared records older than this are dropped: their cache has expired whatever the TTL. */
const SHARED_KEEP_MS = 2 * 60 * 60_000;

/**
 * How long before the expiry to ping: 10 minutes on the 1-hour TTL, 2 minutes on the 5-minute one (doc section 6).
 * The short margin leaves room past MIN_LEFT_MS and COORD_MS for one retry (RETRY_MS) of a failed or skipped ping.
 */
export function marginFor(ttlMs: number): number {
  return ttlMs > TTL_5M ? 10 * 60_000 : 2 * 60_000;
}

/** When the cache was last refreshed: the later of the log's last request and the last ping. */
export function lastWarmed(lastRequest: number | undefined, lastPing: number | undefined): number | undefined {
  if (lastRequest === undefined) {
    return lastPing;
  }
  return lastPing === undefined ? lastRequest : Math.max(lastRequest, lastPing);
}

/** When the next ping is due: `max(last logged request, last ping) + TTL - margin`. */
export function nextPingAt(lastRequest: number | undefined, lastPing: number | undefined, ttlMs: number): number | undefined {
  const base = lastWarmed(lastRequest, lastPing);
  return base === undefined ? undefined : base + ttlMs - marginFor(ttlMs);
}

/** When the cache expires if nothing refreshes it again: `max(last logged request, last ping) + TTL`. */
export function cacheExpiry(lastRequest: number | undefined, lastPing: number | undefined, ttlMs: number): number | undefined {
  const base = lastWarmed(lastRequest, lastPing);
  return base === undefined ? undefined : base + ttlMs;
}

/**
 * The text of ping `n`, sent at `at`. It differs on every ping on purpose (keep-alive doc section 8): an identical
 * text would hit the previous ping's own entry, which ends about 1.9k tokens past the conversation, and it is unproven
 * that such a hit also refreshes the terminal's shorter entry. A text that differs makes the request diverge right
 * after the conversation, so each ping falls back to the terminal's entry and refreshes it, for PING_WRITE_TOKENS
 * written each time.
 */
export function pingText(n: number, at: number): string {
  return `Keep-alive ping ${n} at ${new Date(at).toISOString()}. Reply with only: ok`;
}

// ---------- estimates ----------

export interface KeepWarmEstimate {
  /** One ping: the context read from the cache, PING_WRITE_TOKENS written, a few output tokens. USD. */
  perPing: number;
  /** The context read from the cache on the next real turn, when it is still warm. */
  warmResume: number;
  /** The context written to the cache again on the next real turn, once it has expired. */
  coldResume: number;
  /** What expiry costs the next turn: coldResume - warmResume. */
  coldResumeExtra: number;
  /** How many pings cost as much as that extra. */
  breakEvenPings: number;
  /** Time between pings. */
  intervalMs: number;
  /** Pings over `durationMs`, and what they cost, when a duration was given. */
  pings?: number;
  total?: number;
}

/**
 * Cost estimates from `src/prices.json` for keeping a session of `contextTokens` on `model` warm (doc section 4).
 * `sinceLastMs` is how long ago the cache was last refreshed, so the first ping comes sooner. Undefined for an unpriced
 * model.
 */
export function estimateKeepWarm(o: { model: string; contextTokens: number; ttlMs: number; durationMs?: number; sinceLastMs?: number }): KeepWarmEstimate | undefined {
  const ctx = Math.max(0, o.contextTokens);
  const r = ratesFor(o.model, ctx + PING_WRITE_TOKENS);
  if (!r) {
    return undefined;
  }
  const write = o.ttlMs > TTL_5M ? r.cacheWrite1h : r.cacheWrite5m;
  const perPing = (ctx * r.cacheRead + PING_WRITE_TOKENS * write + PING_OUTPUT_TOKENS * r.output) / 1e6;
  const warmResume = (ctx * r.cacheRead) / 1e6;
  const coldResume = (ctx * write) / 1e6;
  const coldResumeExtra = coldResume - warmResume;
  const intervalMs = o.ttlMs - marginFor(o.ttlMs);
  const est: KeepWarmEstimate = {
    perPing,
    warmResume,
    coldResume,
    coldResumeExtra,
    breakEvenPings: perPing > 0 ? coldResumeExtra / perPing : Infinity,
    intervalMs,
  };
  if (o.durationMs !== undefined) {
    const first = Math.max(0, intervalMs - Math.max(0, o.sinceLastMs ?? 0));
    const pings = o.durationMs < first ? 0 : Math.floor((o.durationMs - first) / intervalMs) + 1;
    est.pings = pings;
    est.total = pings * perPing;
  }
  return est;
}

// ---------- the scheduler ----------

/** What the scheduler needs to know about a session at each tick, read fresh every time. */
export interface SessionCacheState {
  /** Time of the log's last main-thread API request. */
  lastRequest?: number;
  /** The cache's lifetime, from the log's last cache write (usage.ts). */
  ttlMs?: number;
  /** The model of the log's last main-thread request: a ping on any other would miss the cache. */
  model?: string;
  /** Context of that request, and how much of it was read from the cache. */
  contextTokens?: number;
  cacheRead?: number;
  /** When the log file was last written. */
  logWrittenAt?: number;
  /** Why the session has another writer right now ("the in-view chat is replying", "it is open in a terminal"). */
  busy?: string;
}

/** The parts of a parsed session (SessionInfo) the scheduler reads; the caller adds the log's mtime and `busy`. */
export function sessionCacheState(info: { model?: string; usage?: UsageSummary }): SessionCacheState {
  const u = info.usage;
  return {
    lastRequest: u?.cache?.lastRequest,
    ttlMs: u?.cache?.ttlMs,
    model: u?.lastModel ?? info.model,
    contextTokens: u?.context?.tokens,
    cacheRead: u?.lastCacheRead,
  };
}

/** `globalState`, or a fake. */
export interface SharedState {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void> | void;
  /** Every key, to drop the records of sessions long since stopped. Optional: without it nothing else is pruned. */
  keys?(): readonly string[];
}

/** A session's pings, as every window sees them (under sharedKey(sessionId)). */
export interface SharedPing {
  /** The last ping that refreshed the cache: which window ran it, and when it started. */
  window?: string;
  at?: number;
  /**
   * Windows about to ping the session or pinging it now, each with when it claimed. Kept per window, and each window
   * changes only its own entry, so a claim lost to another window's write can be put back (KeepWarm.claim).
   */
  claims?: Record<string, number>;
}

export interface KeepWarmDeps {
  /** This window, to tell its records from other windows'. */
  windowId: string;
  now(): number;
  setTimer(f: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** The session's state now; undefined when it is gone. */
  state(sessionId: string): SessionCacheState | undefined;
  /** Where its ping process starts: claude.exe and the session's own folder. */
  launch(sessionId: string): ReturnType<ChatOptions['launch']>;
  /**
   * Options that go first on a ping's command line, asked at each ping: the agent vault server's `--mcp-config` while
   * the chats get it (SA-430), and a worker's repo settings (SA-604), whose `deny` rules can take tools away. A ping must
   * start with the same tools and server instructions as the session's own processes, or it warms a different cache
   * prefix. Each ping with the server starts a short-lived one.
   */
  startArgs?(sessionId: string): readonly string[];
  /** What has to be known before `startArgs` is asked, as a chat's start waits for it (SA-604); undefined for nothing. */
  prepare?(sessionId: string): Promise<void> | undefined;
  spawn: Spawner;
  shared: SharedState;
  log(line: string): void;
  /** In [0, 1), for the back-off jitter. Math.random when left out. */
  random?(): number;
  /** Something about this session's keep-warm changed: a ping, a skip, a stop, a next-turn report. */
  onChange?(sessionId: string): void;
}

export type StopReason = 'duration' | 'spendCap' | 'expired' | 'slept' | 'failed' | 'model' | 'user' | 'window' | 'gone';

export interface PingRecord {
  n: number;
  at: number;
  ok: boolean;
  /** This ping's cost from turnCost(), when the result carried it. */
  cost?: number;
  /** Summed over the ping's API requests. */
  cacheRead: number;
  cacheWrite: number;
  /** What `init` reported. */
  model?: string;
  permissionMode?: string;
  error?: string;
}

/** How the first real turn after keep-warm started went: did it read the context from the cache? */
export interface NextTurnReport {
  at: number;
  cacheRead: number;
  /** The context before that turn: what should have been in the cache. */
  expected: number;
  warm: boolean;
}

/** One session's keep-warm, as the UI shows it. */
export interface KeptWarm {
  sessionId: string;
  active: boolean;
  startedAt: number;
  /** When it stops by itself; undefined for "until I stop". */
  until?: number;
  spendCapUsd: number;
  /** What this window's pings have cost, failed ones included. */
  spent: number;
  pings: PingRecord[];
  ttlMs: number;
  /** When the cache expires if nothing refreshes it (the timer shows this, not the log's last request + TTL). */
  expiresAt?: number;
  /** When the next ping is due (it may still be skipped). */
  nextPingAt?: number;
  /** The last ping, this window's or another's. */
  lastPing?: number;
  /** The last skipped ping and why. */
  lastSkip?: { at: number; why: string };
  stopped?: { reason: StopReason; message: string; at: number };
  nextTurn?: NextTurnReport;
  /**
   * Running, but waiting on another window's live claim near the expiry rather than refreshing the cache itself
   * (waitOnClaim). The expiry above has not moved for it, so once it passes the cache is cold, whatever `active` says.
   */
  waitingOnClaim?: boolean;
  /**
   * Running, but only watching for another window's refresh after this window's own failed: a failed retry, or a
   * failure with no time left to retry.
   */
  watchingAfterFailure?: boolean;
}

interface Entry extends KeptWarm {
  timer?: unknown;
  /** When the current timer was meant to fire, to spot a sleep. */
  timerFor?: number;
  pinging: boolean;
  retried: boolean;
  /** The log's last request when keep-warm started, to spot the next real turn. */
  baseline?: number;
  /** The context at the last tick, for the next-turn report. */
  context?: number;
  /** The first refresh goes now rather than at the schedule's time (StartOptions.pingNow). */
  pingNow?: boolean;
  /** Waiting on another window's live claim, looking again every SETTLE_MS (waitOnClaim), so the wait is logged once. */
  waitingOnClaim?: boolean;
  /** This window gave way in claim() and left its claim in the shared record to go stale; halt() voids it. */
  claimLeft?: boolean;
  /**
   * This window's ping failed, and either it was already the retry or there is no time left to retry it. Rather than
   * stop at once, it looks at the shared record every SETTLE_MS until its last moment to start a refresh: if another
   * window's ping (or a real turn) has moved the expiry past `expiry` by then, it carries on covering the session; if
   * not, it stops with `message` (tick()).
   */
  failedWatch?: { expiry: number; message: string };
}

export interface StartOptions {
  /** Undefined: until stopped. */
  durationMs?: number;
  spendCapUsd?: number;
  /**
   * Refresh once straight away, then on the schedule from that ping. Every other rule still holds: a writer still
   * skips it, and the spend cap still counts it. SA-72's timed check uses it to ping at about 0, 50 and 100 minutes.
   */
  pingNow?: boolean;
}

/** "$1.00", "$0.01", "$0.0058": two decimals, or up to four for a few tenths of a cent. */
const usd = (v: number): string => {
  const four = v.toFixed(4);
  return `$${v < 0.1 && !four.endsWith('00') ? four.replace(/0$/, '') : v.toFixed(2)}`;
};

const STOP_MESSAGES: Record<Exclude<StopReason, 'failed' | 'model' | 'expired'>, string> = {
  duration: 'Stopped keeping the cache warm: the chosen time is up.',
  spendCap: 'Stopped keeping the cache warm: the next refresh would pass the spend cap.',
  slept: 'The cache expired while the computer was asleep, so keep-warm stopped. A refresh cannot bring an expired cache back.',
  user: 'Stopped keeping the cache warm.',
  window: 'Stopped keeping the cache warm: the window closed.',
  gone: 'Stopped keeping the cache warm: the session is no longer there.',
};

/**
 * Keeps sessions' prompt caches warm. Each kept-warm session has one timer; every tick reads the session's state again
 * and works out from the wall clock whether to stop, wait, skip or ping. A ping is one no-persist `-p` process through
 * runOneShot, in the session's own folder, with no `--model`.
 */
export class KeepWarm {
  private readonly entries = new Map<string, Entry>();
  /** Stops a running ping when the window closes (dispose). */
  private readonly aborter = new AbortController();

  constructor(private readonly deps: KeepWarmDeps) {}

  /**
   * Starts keeping a session warm. Refused (with the reason) when its cache state is unknown or the cache has already
   * expired: a ping then pays the full write, and cannot recreate a terminal's entry.
   */
  start(sessionId: string, opts: StartOptions = {}): { ok: true } | { ok: false; error: string } {
    const s = this.deps.state(sessionId);
    const now = this.deps.now();
    // A ping another window is running now has not refreshed anything yet (it is only a claim); tick() waits for it.
    const lastPing = this.sharedPing(sessionId)?.at;
    if (!s || s.ttlMs === undefined || lastWarmed(s.lastRequest, lastPing) === undefined) {
      return { ok: false, error: "This session's log does not say when its prompt cache was last used." };
    }
    const expiry = cacheExpiry(s.lastRequest, lastPing, s.ttlMs)!;
    if (now >= expiry - MIN_LEFT_MS - COORD_MS) {
      return { ok: false, error: 'The prompt cache has already expired. A refresh cannot bring it back; the next turn writes it again.' };
    }
    this.pruneShared(sessionId, now);
    const old = this.entries.get(sessionId);
    if (old?.timer !== undefined) {
      this.deps.clearTimer(old.timer);
    }
    const e: Entry = {
      sessionId,
      active: true,
      startedAt: now,
      until: opts.durationMs === undefined ? undefined : now + opts.durationMs,
      spendCapUsd: opts.spendCapUsd ?? DEFAULT_SPEND_CAP_USD,
      spent: 0,
      pings: [],
      ttlMs: s.ttlMs,
      lastPing,
      pinging: false,
      retried: false,
      baseline: s.lastRequest,
      context: s.contextTokens,
      pingNow: opts.pingNow,
    };
    this.entries.set(sessionId, e);
    this.deps.log(`keep-warm ${sessionId}: started${e.until ? ` until ${new Date(e.until).toISOString()}` : ' until stopped'}, cap ${usd(e.spendCapUsd)}`);
    void this.tick(sessionId);
    return { ok: true };
  }

  /** The user's stop. */
  stop(sessionId: string): void {
    const e = this.entries.get(sessionId);
    if (e?.active) {
      this.halt(e, 'user');
    }
  }

  /**
   * The window is closing: stop everything, take back any claim another window would wait on, and stop a ping that is
   * running, so its process and its timeout do not outlive the extension host.
   */
  dispose(): void {
    for (const e of this.entries.values()) {
      if (e.active) {
        this.halt(e, 'window');
      }
    }
    this.aborter.abort();
  }

  /**
   * Drops the shared records and stop notes that have nothing left in them, as start() does. A window's id is new on
   * every launch, so this also drops, on activation, the notes of windows long since closed.
   */
  prune(): void {
    this.pruneShared('', this.deps.now());
  }

  /** The session's keep-warm, running or stopped (with its reason), if it was ever started in this window. */
  get(sessionId: string): KeptWarm | undefined {
    const e = this.entries.get(sessionId);
    return e && this.snapshot(e);
  }

  /** Every session kept warm now. */
  active(): KeptWarm[] {
    return [...this.entries.values()].filter((e) => e.active).map((e) => this.snapshot(e));
  }

  /**
   * The session's log changed: if a real turn has come since keep-warm started, report whether it read the context
   * from the cache. Works after keep-warm has stopped as well, until the report is made.
   */
  observe(sessionId: string): void {
    const e = this.entries.get(sessionId);
    const s = e && this.deps.state(sessionId);
    if (e && s) {
      this.checkNextTurn(e, s);
    }
  }

  // ---------- inside ----------

  private snapshot(e: Entry): KeptWarm {
    const s = e.active ? this.deps.state(e.sessionId) : undefined;
    const ttl = s?.ttlMs ?? e.ttlMs;
    return {
      sessionId: e.sessionId,
      active: e.active,
      startedAt: e.startedAt,
      until: e.until,
      spendCapUsd: e.spendCapUsd,
      spent: e.spent,
      pings: e.pings.map((p) => ({ ...p })),
      ttlMs: ttl,
      expiresAt: e.active ? cacheExpiry(s?.lastRequest, e.lastPing, ttl) : e.expiresAt,
      nextPingAt: e.active ? nextPingAt(s?.lastRequest, e.lastPing, ttl) : undefined,
      lastPing: e.lastPing,
      lastSkip: e.lastSkip,
      stopped: e.stopped,
      nextTurn: e.nextTurn,
      waitingOnClaim: e.active && e.waitingOnClaim ? true : undefined,
      watchingAfterFailure: e.active && e.failedWatch ? true : undefined,
    };
  }

  private changed(e: Entry): void {
    this.deps.onChange?.(e.sessionId);
  }

  private halt(e: Entry, reason: StopReason, message?: string): void {
    const now = this.deps.now();
    if (e.timer !== undefined) {
      this.deps.clearTimer(e.timer);
      e.timer = undefined;
    }
    const s = this.deps.state(e.sessionId);
    e.expiresAt = cacheExpiry(s?.lastRequest, e.lastPing, s?.ttlMs ?? e.ttlMs);
    e.active = false;
    e.stopped = { reason, message: message ?? STOP_MESSAGES[reason as keyof typeof STOP_MESSAGES] ?? 'Stopped keeping the cache warm.', at: now };
    if (e.pinging) {
      // Take back this window's claim, so another window does not wait on a ping nobody will finish recording.
      void this.dropClaim(e.sessionId);
    } else if (e.claimLeft) {
      // The claim left behind when this window gave way would hold the other window off for minutes after this one has
      // gone (its retry skips on it, and near the end it waits on it). Taking it out of the record could overwrite a
      // ping record this view has not received yet, so this window voids its claims under a key only it writes.
      e.claimLeft = false;
      void this.deps.shared.update(releasedKey(e.sessionId, this.deps.windowId), now);
    }
    this.deps.log(`keep-warm ${e.sessionId}: stopped (${reason}): ${e.stopped.message} Spent ${usd(e.spent)} on ${e.pings.length} ping(s).`);
    this.changed(e);
  }

  private schedule(e: Entry, at: number): void {
    if (e.timer !== undefined) {
      this.deps.clearTimer(e.timer);
    }
    const now = this.deps.now();
    const fire = Math.min(at, now + TICK_MAX_MS);
    e.timerFor = fire;
    e.timer = this.deps.setTimer(() => {
      e.timer = undefined;
      void this.tick(e.sessionId);
    }, Math.max(0, fire - now));
  }

  /**
   * A shared record as this build reads it: a last ping kept while its cache could still be warm, and only the claims
   * young enough that their ping could still be running. Undefined when nothing is left; anything malformed is dropped.
   */
  private cleanShared(r: unknown, now: number): SharedPing | undefined {
    if (!r || typeof r !== 'object') {
      return undefined;
    }
    const o = r as Record<string, unknown>;
    const out: SharedPing = {};
    if (typeof o.at === 'number' && typeof o.window === 'string' && now - o.at <= SHARED_KEEP_MS) {
      out.window = o.window;
      out.at = o.at;
    }
    if (o.claims && typeof o.claims === 'object') {
      for (const [w, at] of Object.entries(o.claims as Record<string, unknown>)) {
        if (typeof at === 'number' && now - at < PING_TIMEOUT_MS + COORD_MS) {
          (out.claims ??= {})[w] = at;
        }
      }
    }
    return out.at !== undefined || out.claims ? out : undefined;
  }

  /** The session's shared record, without the claims their windows have since voided by stopping (halt()). */
  private sharedPing(sessionId: string): SharedPing | undefined {
    const r = this.cleanShared(this.deps.shared.get(sharedKey(sessionId)), this.deps.now());
    if (!r?.claims) {
      return r;
    }
    for (const [w, at] of Object.entries(r.claims)) {
      const released = this.deps.shared.get<unknown>(releasedKey(sessionId, w));
      if (typeof released === 'number' && at < released) {
        delete r.claims[w];
      }
    }
    if (!Object.keys(r.claims).length) {
      delete r.claims;
    }
    return r.at !== undefined || r.claims ? r : undefined;
  }

  /**
   * Drops other sessions' records that have nothing left in them (SHARED_KEEP_MS for a ping, a few minutes for a
   * claim), so stopped sessions do not leave keys behind for good. A record written since, that this window's view
   * has not caught up with, is at worst a claim the other window writes again (claim()). A window's note that it
   * stopped is dropped once every claim it could void has gone stale anyway.
   */
  private pruneShared(sessionId: string, now: number): void {
    const keys = this.deps.shared.keys?.() ?? [];
    for (const k of keys) {
      if (k.startsWith(SHARED_PREFIX) && k !== sharedKey(sessionId) && !this.cleanShared(this.deps.shared.get(k), now)) {
        void this.deps.shared.update(k, undefined);
      } else if (k.startsWith(RELEASED_PREFIX)) {
        const at = this.deps.shared.get<unknown>(k);
        if (typeof at !== 'number' || now - at >= PING_TIMEOUT_MS + COORD_MS) {
          void this.deps.shared.update(k, undefined);
        }
      }
    }
  }

  /** Changes the session's shared record through `f`, leaving every other window's part of it as this window sees it. */
  private async updateShared(sessionId: string, f: (r: SharedPing) => SharedPing): Promise<void> {
    const cur = this.sharedPing(sessionId);
    const next = this.cleanShared(f({ ...cur, claims: { ...cur?.claims } }), this.deps.now());
    await this.deps.shared.update(sharedKey(sessionId), next);
  }

  private putClaim(sessionId: string, at: number): Promise<void> {
    return this.updateShared(sessionId, (r) => ({ ...r, claims: { ...r.claims, [this.deps.windowId]: at } }));
  }

  /** Removes this window's claim; with `ping`, also records that this window's ping, started then, refreshed the cache. */
  private dropClaim(sessionId: string, ping?: number): Promise<void> {
    return this.updateShared(sessionId, (r) => {
      const claims = { ...r.claims };
      delete claims[this.deps.windowId];
      const last = ping === undefined ? { window: r.window, at: r.at } : { window: this.deps.windowId, at: ping };
      return { ...last, claims: Object.keys(claims).length ? claims : undefined };
    });
  }

  /** Waits on this entry's timer, so Stop and window close cancel the wait (and what comes after it). */
  private wait(e: Entry, ms: number): Promise<void> {
    return new Promise((resolve) => {
      e.timerFor = undefined;
      e.timer = this.deps.setTimer(() => {
        e.timer = undefined;
        resolve();
      }, ms);
    });
  }

  /**
   * Claims the next ping of the session for this window, and says whether to go ahead. Two windows kept warm from the
   * same log are due at the same moment, and globalState reaches the other window late, so a claim is not enough by
   * itself: both would see no claim but their own. So the window writes its claim, waits SETTLE_MS, and reads the
   * claims again, CLAIM_ROUNDS times. Only an earlier claim from another window, by claim time and then window id,
   * makes this one back off. A claim that another window's write has overwritten is written again, merged with what is
   * there by then, and waited on for another round, so the windows end up seeing each other's claims and only the
   * first goes ahead. If writes keep crossing for CLAIM_ROUNDS_MAX rounds (globalState slower than SETTLE_MS), the
   * window goes ahead as long as it sees no earlier claim: two pings cost one extra refresh, while two windows that
   * both back off would let the cache expire.
   */
  private async claim(e: Entry, at: number): Promise<boolean> {
    const me = this.deps.windowId;
    e.pinging = true;
    // This claim replaces any left behind, and is taken back once the ping is over.
    e.claimLeft = false;
    await this.putClaim(e.sessionId, at);
    for (let round = 1; ; round++) {
      await this.wait(e, SETTLE_MS);
      if (!e.active) {
        return false;
      }
      const claims = this.sharedPing(e.sessionId)?.claims ?? {};
      const first = Object.entries(claims).some(([w, t]) => w !== me && (t < at || (t === at && w < me)));
      if (first) {
        e.pinging = false;
        // The other window's ping is the refresh pingNow asked for.
        e.pingNow = false;
        // The claim is left to go stale rather than taken back: a write now, from a view the winner's ping record
        // has not reached yet, could overwrite that record in the other windows. If this window stops before it goes
        // stale, halt() voids it.
        e.claimLeft = true;
        const now = this.deps.now();
        e.lastSkip = { at: now, why: 'another window is refreshing it' };
        this.deps.log(`keep-warm ${e.sessionId}: skipped a refresh: another window claimed it first`);
        this.changed(e);
        if (e.active) {
          // Back after the jitter, or sooner if that would be too late to step in should the other window's ping fail
          // (tick() then waits on its claim).
          const back = now + this.retryJitter();
          const s = this.deps.state(e.sessionId);
          const expiry = s && cacheExpiry(s.lastRequest, e.lastPing, e.ttlMs);
          this.schedule(e, expiry !== undefined && back >= expiry - MIN_LEFT_MS - COORD_MS ? now + SETTLE_MS : back);
        }
        return false;
      }
      const mine = claims[me] === at;
      if (round >= (mine ? CLAIM_ROUNDS : CLAIM_ROUNDS_MAX)) {
        return true;
      }
      if (!mine) {
        await this.putClaim(e.sessionId, at);
      }
    }
  }

  private skip(e: Entry, now: number, why: string): void {
    e.lastSkip = { at: now, why };
    this.deps.log(`keep-warm ${e.sessionId}: skipped a refresh: ${why}`);
    this.changed(e);
  }

  /**
   * Another window's claim is live and this window cannot wait RETRY_MS for it: it looks again every SETTLE_MS until
   * the claim resolves. A ping record moves the expiry on and the schedule carries on from it; a claim gone with no
   * ping leaves this window to refresh the cache if there is still time, or to stop as expired if not (tick()).
   * Logged once per claim waited on.
   */
  private waitOnClaim(e: Entry, now: number, why: string): void {
    if (!e.waitingOnClaim) {
      e.waitingOnClaim = true;
      e.lastSkip = { at: now, why: 'another window is refreshing it' };
      this.deps.log(`keep-warm ${e.sessionId}: waiting on another window's refresh: ${why}`);
      this.changed(e);
    }
    this.schedule(e, now + SETTLE_MS);
  }

  /** RETRY_MS plus up to RETRY_JITTER_MS, at random: how long a window that gave way to another waits. */
  private retryJitter(): number {
    const r = (this.deps.random ?? Math.random)();
    return RETRY_MS + Math.floor(Math.min(Math.max(r, 0), 1) * RETRY_JITTER_MS);
  }

  /** Why something else is writing the session now, if it is: its turn refreshes the cache by itself. */
  private writer(s: SessionCacheState, now: number): string | undefined {
    return (
      s.busy ??
      (s.logWrittenAt !== undefined && now - s.logWrittenAt < RECENT_WRITE_MS ? `its log was written ${Math.max(1, Math.round((now - s.logWrittenAt) / 1000))}s ago` : undefined)
    );
  }

  private checkNextTurn(e: Entry, s: SessionCacheState): void {
    if (e.nextTurn || s.lastRequest === undefined || e.baseline === undefined || s.lastRequest <= e.baseline) {
      if (!e.nextTurn && s.contextTokens !== undefined) {
        e.context = s.contextTokens;
      }
      return;
    }
    const expected = e.context ?? 0;
    const cacheRead = s.cacheRead ?? 0;
    e.nextTurn = { at: s.lastRequest, cacheRead, expected, warm: expected > 0 && cacheRead >= WARM_READ_SHARE * expected };
    this.deps.log(`keep-warm ${e.sessionId}: the next turn read ${cacheRead} of ${expected} tokens from the cache (${e.nextTurn.warm ? 'warm' : 'not warm'})`);
    this.changed(e);
  }

  private async tick(sessionId: string): Promise<void> {
    const e = this.entries.get(sessionId);
    if (!e?.active || e.pinging) {
      return;
    }
    const now = this.deps.now();
    const late = e.timerFor !== undefined && now - e.timerFor > LATE_MS;
    e.timerFor = undefined;
    const s = this.deps.state(sessionId);
    if (!s) {
      return this.halt(e, 'gone');
    }
    this.checkNextTurn(e, s);
    if (s.ttlMs !== undefined) {
      e.ttlMs = s.ttlMs;
    }
    // Another window's later ping counts as this one's.
    const other = this.sharedPing(sessionId);
    if (other?.at !== undefined && other.window !== this.deps.windowId && other.at > (e.lastPing ?? -Infinity)) {
      e.lastPing = other.at;
    }
    const expiry = cacheExpiry(s.lastRequest, e.lastPing, e.ttlMs)!;
    if (e.until !== undefined && now >= e.until) {
      return this.halt(e, 'duration');
    }
    // Another window's claim that has not gone stale: its ping may be running now.
    const othersClaim = Object.keys(other?.claims ?? {}).some((w) => w !== this.deps.windowId);
    if (!othersClaim) {
      e.waitingOnClaim = false;
    }
    // The last moment this window could start a refresh: the claim takes COORD_MS before the ping starts.
    const lastStart = expiry - MIN_LEFT_MS - COORD_MS;
    if (e.failedWatch) {
      if (expiry > e.failedWatch.expiry) {
        // Another window's ping (or a real turn) has refreshed the cache: this window carries on from it.
        e.failedWatch = undefined;
        e.retried = false;
        this.deps.log(`keep-warm ${sessionId}: the cache was refreshed after this window's failed refresh; carrying on`);
        this.changed(e);
      } else if (now < lastStart) {
        this.schedule(e, Math.min(now + SETTLE_MS, lastStart));
        return;
      }
    }
    if (now >= lastStart) {
      if (e.failedWatch && !othersClaim) {
        // Nothing refreshed the cache after this window's own refresh failed: stop as that failure, as before the watch.
        // This comes before the sleep check, so a sleep during the watch does not hide the failure's message.
        return this.halt(e, 'failed', e.failedWatch.message);
      }
      if (late) {
        return this.halt(e, 'slept');
      }
      if (othersClaim) {
        // Too late for this window, but the other window's ping, once its record lands, moves the expiry on.
        return this.waitOnClaim(e, now, 'the cache has too little time left for this window to refresh it');
      }
      const why = e.lastSkip && now - e.lastSkip.at < e.ttlMs ? ` The refresh was skipped because ${e.lastSkip.why}.` : '';
      return this.halt(e, 'expired', `The cache expired before it could be refreshed, so keep-warm stopped.${why}`);
    }
    const due = e.pingNow ? now : nextPingAt(s.lastRequest, e.lastPing, e.ttlMs)!;
    if (now < due) {
      // A failed refresh that the schedule has moved past (pingNow's, or one a real turn made moot) is not retried.
      e.retried = false;
      this.schedule(e, e.until === undefined ? due : Math.min(due, e.until));
      return;
    }
    // Due (or a retry): skip while something else writes the session; its turn refreshes the cache by itself.
    const writer = this.writer(s, now);
    if (writer) {
      this.skip(e, now, writer);
      this.schedule(e, now + RETRY_MS);
      return;
    }
    if (othersClaim) {
      // Jitter, so two windows waiting on each other do not stay in step.
      const back = now + this.retryJitter();
      if (back < lastStart) {
        this.skip(e, now, 'another window is refreshing it');
        this.schedule(e, back);
        return;
      }
      // Coming back after the jitter would be too late to refresh the cache if the other window's ping fails.
      return this.waitOnClaim(e, now, 'it will refresh the cache itself if that one fails');
    }
    const cost = e.pings.filter((p) => p.ok && p.cost !== undefined).pop()?.cost;
    const estimate =
      cost ?? (s.model && s.contextTokens !== undefined ? estimateKeepWarm({ model: s.model, contextTokens: s.contextTokens, ttlMs: e.ttlMs })?.perPing : undefined) ?? 0;
    if (e.spent + estimate > e.spendCapUsd) {
      return this.halt(e, 'spendCap', `Stopped keeping the cache warm: the next refresh (about ${usd(estimate)}) would pass the ${usd(e.spendCapUsd)} spend cap. Spent ${usd(e.spent)}.`);
    }
    const lastRequest = s.lastRequest;
    const prepared = this.deps.prepare?.(sessionId);
    if (!(await this.claim(e, now))) {
      return;
    }
    if (prepared) {
      await prepared;
      if (!e.active) {
        // Stopped after the claim was made: halt() has taken it back.
        return;
      }
    }
    // The claim took COORD_MS. If anything changed meanwhile (a real turn, a writer, the time left), let the
    // schedule decide again, from the start.
    const s2 = this.deps.state(sessionId);
    const at = this.deps.now();
    if (!s2 || this.writer(s2, at) || s2.lastRequest !== lastRequest || at >= cacheExpiry(s2.lastRequest, e.lastPing, e.ttlMs)! - MIN_LEFT_MS) {
      e.pinging = false;
      await this.dropClaim(sessionId);
      return this.tick(sessionId);
    }
    await this.ping(e, s2, at);
  }

  /** One ping, once claim() has said go: `e.pinging` is already set, and this window's claim is in the shared record. */
  private async ping(e: Entry, s: SessionCacheState, now: number): Promise<void> {
    const n = e.pings.length + 1;
    const record: PingRecord = { n, at: now, ok: false, cacheRead: 0, cacheWrite: 0 };
    let wrongModel = false;
    e.pingNow = false;
    this.deps.log(`keep-warm ${e.sessionId}: ping ${n}`);
    const r: OneShotResult = await runOneShot({
      sessionId: e.sessionId,
      launch: () => this.deps.launch(e.sessionId),
      startArgs: () => this.deps.startArgs?.(e.sessionId) ?? [],
      spawn: this.deps.spawn,
      log: this.deps.log,
      text: pingText(n, now),
      timeoutMs: PING_TIMEOUT_MS,
      signal: this.aborter.signal,
      checkInit: (init) => {
        record.model = init.model;
        record.permissionMode = init.permissionMode;
        // Confirms that ONE_SHOT_ARGS' --permission-mode wins over chatArgs' own (PR #108 review).
        this.deps.log(`keep-warm ${e.sessionId}: ping ${n} init: model ${init.model ?? '?'}, permissionMode ${init.permissionMode ?? '?'}`);
        if (s.model && init.model && modelKey(init.model) !== modelKey(s.model)) {
          wrongModel = true;
          return `The refresh would run on ${init.model}, not the session's ${s.model}, and miss its cache.`;
        }
        return undefined;
      },
    });
    e.pinging = false;
    const turn = r.turn;
    record.ok = r.ok;
    record.cost = turn?.cost;
    record.model = record.model ?? turn?.model ?? (r.ok ? undefined : r.model);
    for (const q of turn?.requests ?? []) {
      record.cacheRead += q.cacheRead;
      record.cacheWrite += q.cacheWrite;
    }
    if (!r.ok) {
      record.error = r.error;
    }
    e.pings.push(record);
    e.spent += turn?.cost ?? 0;
    const end = this.deps.now();
    this.deps.log(
      `keep-warm ${e.sessionId}: ping ${n} ${r.ok ? 'ok' : `failed: ${r.error}`}; cache read ${record.cacheRead}, write ${record.cacheWrite}, cost ${record.cost === undefined ? '?' : usd(record.cost)}, spent ${usd(e.spent)}`,
    );
    if (r.ok) {
      // Recorded even when keep-warm was stopped while it ran: the cache was refreshed all the same.
      e.lastPing = now;
      await this.dropClaim(e.sessionId, now);
    }
    if (!e.active) {
      // Stopped while the ping ran; halt() has already said so.
      const st = this.deps.state(e.sessionId);
      e.expiresAt = cacheExpiry(st?.lastRequest ?? s.lastRequest, e.lastPing, e.ttlMs);
      this.changed(e);
      return;
    }
    if (r.ok) {
      e.retried = false;
      this.changed(e);
      if (e.spent >= e.spendCapUsd) {
        return this.halt(e, 'spendCap', `Stopped keeping the cache warm: it reached the ${usd(e.spendCapUsd)} spend cap.`);
      }
      return this.tick(e.sessionId);
    }
    await this.dropClaim(e.sessionId);
    this.changed(e);
    if (wrongModel) {
      return this.halt(e, 'model', `Stopped keeping the cache warm: ${r.error}`);
    }
    const expiry = cacheExpiry(this.deps.state(e.sessionId)?.lastRequest ?? s.lastRequest, e.lastPing, e.ttlMs)!;
    const message = `Stopped keeping the cache warm: the refresh failed${e.retried ? ' twice' : ''} (${r.error}).`;
    if (e.retried || end + RETRY_MS >= expiry - MIN_LEFT_MS - COORD_MS) {
      // The retry failed too, or there is no time left to retry. Another window may still be keeping the session warm,
      // and this one could take over from it later, so watch for its ping until this window's last moment to refresh
      // (tick()); stop as failed if none comes. The watch adds no pings.
      e.failedWatch = { expiry, message };
      this.deps.log(
        `keep-warm ${e.sessionId}: ${e.retried ? 'the retry failed too' : 'no time left to retry'}; watching for another window's refresh before stopping`,
      );
      return this.tick(e.sessionId);
    }
    e.retried = true;
    this.schedule(e, end + RETRY_MS);
  }
}
