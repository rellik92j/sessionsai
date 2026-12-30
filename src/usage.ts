// Token usage, API-priced cost, context fill and prompt-cache state from Claude Code session logs.
// No VS Code imports here so it can be unit-tested with plain Node.

import prices from './prices.json';

/** USD per million tokens. */
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

interface Price extends Rates {
  /** Context window in tokens. */
  context: number;
  /** Fast mode bills at twice the standard rates on the models that offer it. */
  fast?: boolean;
  /** Rates for prompts (input plus cache reads and writes) over `above` tokens. */
  long?: Rates & { above: number };
}

const M = 1_000_000;
const K200 = 200_000;

// Claude API list prices (https://platform.claude.com/docs/en/about-claude/pricing), keyed by model id without the
// "claude-" prefix and date suffix. scripts/sync-prices.mjs refreshes them from LiteLLM's price map; models it no
// longer lists, such as retired ones, are kept.
const PRICES: Record<string, Price> = prices;

const WEB_SEARCH_PRICE = 0.01;
/** The prompt cache's two lifetimes. */
export const TTL_5M = 5 * 60 * 1000;
export const TTL_1H = 60 * 60 * 1000;

/** "claude-opus-4-1-20250805", "us.anthropic.claude-sonnet-4-5-20250929-v1:0" or "claude-opus-5-5[1m]" -> price key. */
export function modelKey(model: string): string {
  let m = model.toLowerCase();
  const i = m.lastIndexOf('claude-');
  if (i >= 0) {
    m = m.slice(i + 'claude-'.length);
  }
  return m
    .replace(/\[.*\]$/, '')
    .replace(/@.*$/, '')
    .replace(/-v\d+(:\d+)?$/, '')
    .replace(/-\d{8}$/, '');
}

/** Local calendar day of a time, as "2026-10-05". */
export function dayKey(time: number): string {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Calendar month of a time in UTC, as "2026-10". Anthropic's monthly spend limits start again at 00:00 UTC on the 1st
 * (docs/dev/claude-stream-json.md section 11), so a month's spend is split there, not at local midnight.
 */
export function utcMonthKey(time: number): string {
  const d = new Date(time);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** 00:00 UTC on the 1st of the month `monthsAhead` from the one `time` is in (in UTC), ms since epoch. */
export function utcMonthStart(time: number, monthsAhead = 0): number {
  const d = new Date(time);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + monthsAhead, 1);
}

function priceFor(model: string): Price | undefined {
  return PRICES[modelKey(model)];
}

/** The model's list rates for a prompt of `promptTokens` (long-context rates above their threshold); undefined when unpriced. */
export function ratesFor(model: string, promptTokens: number): Rates | undefined {
  const p = priceFor(model);
  if (!p) {
    return undefined;
  }
  const r: Rates = p.long && promptTokens > p.long.above ? p.long : p;
  return { input: r.input, output: r.output, cacheRead: r.cacheRead, cacheWrite5m: r.cacheWrite5m, cacheWrite1h: r.cacheWrite1h };
}

export interface TokenCounts {
  input: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
}

/** One API request's cost, for adding sessions together without counting a request twice (repeatedRequests.ts). */
export interface RequestCost {
  /** The same in every log that holds the request; absent for a cost no request of the log accounts for. */
  id?: string;
  /** When it was sent, ms since epoch. */
  time: number;
  /** Model price key, or the name Copilot CLI uses. */
  model: string;
  cost: number;
}

/** Cost by local day and model, and by UTC month: `UsageSummary`'s `daily` and `monthly`. */
export type CostByTime = Pick<UsageSummary, 'daily' | 'monthly'>;

export function addCost(to: CostByTime, { time, model, cost }: RequestCost): void {
  const day = (to.daily[dayKey(time)] ??= {});
  day[model] = (day[model] ?? 0) + cost;
  const month = utcMonthKey(time);
  to.monthly[month] = (to.monthly[month] ?? 0) + cost;
}

export interface UsageSummary {
  /** Tokens across the whole session, subagents included. */
  tokens: TokenCounts;
  /**
   * What those tokens would cost at Claude API prices, by category (USD). For Copilot CLI (`pricing: 'copilot'`), the
   * logged AI credits by category, cache writes in `cacheWrite5m`, and `unsplit` for what the log does not split.
   */
  costs: TokenCounts & { webSearch: number; unsplit?: number };
  cost: number;
  /** Part of `cost` spent by subagents. */
  subagentCost: number;
  /** Distinct API requests. */
  requests: number;
  /** Models seen with no known price; their tokens are counted but not costed. */
  unpriced: string[];
  /** How full the context window was at the last main-thread request. */
  context?: { tokens: number; limit: number };
  /**
   * The most prompt tokens any main-thread request on the last request's model sent. Above 200K the session ran that
   * model with a 1M context window, which the log's model id does not say (SA-312). Requests on other models are left
   * out, so a session that went past 200K on one model and then switched to another does not count as 1M on it.
   */
  peakContext?: number;
  /** Prompt tokens the last main-thread request read from the cache. */
  lastCacheRead?: number;
  /** The model of the last main-thread request: the one whose cache that request used. */
  lastModel?: string;
  /**
   * When the last main-thread request was sent, and the TTL of the cache it was using; the cache expires at the sum.
   * See `UsageCollector` for how the send time is found.
   */
  cache?: { lastRequest: number; ttlMs: number };
  /** Effort level of the last request, when the log records it. */
  effort?: string;
  /** Cost by local day ("2026-10-05") and model price key, for the overview; requests with no time are left out. */
  daily: Record<string, Record<string, number>>;
  /**
   * Cost by UTC calendar month ("2026-10", utcMonthKey), for the monthly spend line: a local day cannot be split at the
   * month boundary Anthropic bills by, which falls in the middle of one everywhere but UTC. Requests with no time are
   * left out, as from `daily`.
   */
  monthly: Record<string, number>;
  /**
   * 'copilot': a Copilot CLI session's figures (copilotUsage.ts). Its cost is an estimate from the AI credits Copilot
   * CLI logged (1 credit = $0.01), not Claude API prices; absent for Claude Code.
   */
  pricing?: 'copilot';
  /** Copilot CLI only: the AI credits the log records, subagents included. */
  credits?: number;
  /** Copilot CLI only: premium requests, a count that is never priced. */
  premiumRequests?: number;
}

/**
 * What is kept of a request's logged `usage`: every figure `UsageCollector` reads. A subagent log's requests are kept
 * between reads of it (subagentLogs.ts), so a figure it starts to read must be added here and in `requestUsage`.
 */
export interface RequestUsage {
  input: number;
  /** All cache writes, whatever their TTL. */
  cacheWrites: number;
  /** Those with a one-hour TTL; logs from before the breakdown existed have none, so theirs count as 5-minute writes. */
  cacheWrite1h: number;
  cacheRead: number;
  output: number;
  searches: number;
  speed?: string;
  geo?: string;
}

/** One API request, as the lines that log it give it. */
export interface LoggedRequest {
  id: string;
  model: string;
  usage: RequestUsage;
  time?: number;
}

interface Request extends LoggedRequest {
  subagent: boolean;
}

const zero = (): TokenCounts => ({ input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function requestUsage(usage: any): RequestUsage {
  const u: RequestUsage = {
    input: num(usage.input_tokens),
    cacheWrites: num(usage.cache_creation_input_tokens),
    cacheWrite1h: num(usage.cache_creation?.ephemeral_1h_input_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    output: num(usage.output_tokens),
    searches: num(usage.server_tool_use?.web_search_requests),
  };
  if (typeof usage.speed === 'string') {
    u.speed = usage.speed;
  }
  if (typeof usage.inference_geo === 'string') {
    u.geo = usage.inference_geo;
  }
  return u;
}

/**
 * The longest a reply's first block may land after the record before it and still be taken to answer it. Past this,
 * the record is assumed to belong to something else and the request is timed from its first block instead. The
 * longest wait seen in real logs was under two minutes (a long thinking block).
 */
export const MAX_FIRST_BLOCK_WAIT_MS = 15 * 60 * 1000;

const timeOf = (r: any): number | undefined => {
  const t = typeof r?.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
  return Number.isNaN(t) ? undefined : t;
};

/** The API request an assistant record belongs to, timed by the record; undefined for one that says no usage or model. */
export function loggedRequest(r: any): LoggedRequest | undefined {
  const msg = r?.message;
  const usage = msg?.usage;
  const model = msg?.model;
  if (!usage || typeof model !== 'string' || model.startsWith('<')) {
    return undefined;
  }
  const id = msg.id ?? r.requestId ?? r.uuid;
  return typeof id === 'string' ? { id, model, usage: requestUsage(usage), time: timeOf(r) } : undefined;
}

/**
 * Collects the usage of every API request in a session. Claude Code logs one line per content block, each repeating
 * the message's usage, so requests are keyed by message id.
 *
 * A request is timed from when it was sent (docs/dev/keep-alive.md, section 6). The cache entry is written after the
 * request reaches the API and before its first output token, so the send time is the earliest the real write can be:
 * timing from it can only make the shown expiry and keep-warm's ping early, never late. Each block is logged only
 * once it has finished streaming, so even the first block lands after the request began: by seconds usually, by
 * minutes after a long thinking block. The send time is taken from the main-thread records written before the
 * reply's first block (`sent()`): the `api-request` record where Claude Code writes one, otherwise the latest prompt,
 * tool result, attachment or local command that went out with the request.
 */
export class UsageCollector {
  private readonly requests = new Map<string, Request>();
  private effort: string | undefined;
  /** The main-thread records logged since the last new reply, which the next new reply is timed from. */
  private pending: { t: number; apiRequest: boolean }[] = [];

  /**
   * Notes a main-thread record other than a reply (`api-request`, a `user` prompt or tool result, an `attachment`, a
   * `system` record); one without a timestamp is ignored. The next new reply is timed from them (`sentTime`).
   */
  sent(r: any): void {
    const t = timeOf(r);
    if (t !== undefined) {
      this.pending.push({ t, apiRequest: r.type === 'api-request' });
    }
  }

  /**
   * When a main-thread reply whose first block was logged at `first` was sent. Only records stamped no later than
   * the first block, and at most MAX_FIRST_BLOCK_WAIT_MS before it, qualify. Of those, the latest `api-request` is
   * taken; without one, the latest other record. Records Claude Code writes on the side while a reply streams
   * (`file-history-delta`, `pr-link`, `queue-operation`, some attachments) can be stamped after the `api-request` or
   * after the first block, so they never win over an `api-request`, and those stamped after the first block never
   * qualify at all.
   */
  private sentTime(first: number | undefined): number | undefined {
    const pending = this.pending;
    this.pending = [];
    if (first === undefined) {
      return undefined;
    }
    let api: number | undefined;
    let other: number | undefined;
    for (const { t, apiRequest } of pending) {
      if (t > first || first - t > MAX_FIRST_BLOCK_WAIT_MS) {
        continue;
      }
      if (apiRequest) {
        api = api === undefined ? t : Math.max(api, t);
      } else {
        other = other === undefined ? t : Math.max(other, t);
      }
    }
    return api ?? other ?? first;
  }

  /** Adds an assistant record; `subagent` for sidechain records and subagent logs. */
  add(r: any, subagent: boolean): void {
    const req = loggedRequest(r);
    if (!req) {
      return;
    }
    this.addRequest(req, subagent);
    if (!subagent && typeof r.effort === 'string') {
      this.effort = r.effort;
    }
  }

  /** Adds one request, or the next line of one already added: the later line's figures count. */
  addRequest(req: LoggedRequest, subagent: boolean): void {
    const prev = this.requests.get(req.id);
    this.requests.set(req.id, {
      ...req,
      // Later blocks of a reply keep the time its first one gave it. A subagent's request is timed from its first
      // block: only the day it fell on is read.
      time: prev ? (prev.time ?? req.time) : subagent ? req.time : this.sentTime(req.time),
      subagent,
    });
  }

  /**
   * The requests added so far, in the order they began, each once. Adding them to another collector gives what adding
   * their lines there one by one would, whatever it already holds.
   */
  added(): LoggedRequest[] {
    return [...this.requests.values()].map(({ subagent: _, ...req }) => req);
  }

  /** `requestCosts`, when given, is filled with each request that has a time and a cost: those in `daily`. */
  summary(requestCosts?: RequestCost[]): UsageSummary | undefined {
    if (!this.requests.size) {
      return undefined;
    }
    const tokens = zero();
    const costs = { ...zero(), webSearch: 0 };
    let subagentCost = 0;
    const byTime: CostByTime = { daily: {}, monthly: {} };
    const unpriced = new Set<string>();
    let last: Request | undefined;
    let ttlMs: number | undefined;
    const peaks = new Map<string, number>();

    for (const [id, req] of this.requests) {
      const u = req.usage;
      const w1h = u.cacheWrite1h;
      const w5 = Math.max(0, u.cacheWrites - w1h);
      const t: TokenCounts = { input: u.input, cacheWrite5m: w5, cacheWrite1h: w1h, cacheRead: u.cacheRead, output: u.output };
      for (const k of Object.keys(tokens) as (keyof TokenCounts)[]) {
        tokens[k] += t[k];
      }
      const p = priceFor(req.model);
      let cost = u.searches * WEB_SEARCH_PRICE;
      costs.webSearch += u.searches * WEB_SEARCH_PRICE;
      if (p) {
        const prompt = t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead;
        const r: Rates = p.long && prompt > p.long.above ? p.long : p;
        const mult = (u.speed === 'fast' && p.fast ? 2 : 1) * (u.geo === 'us' ? 1.1 : 1);
        const c: TokenCounts = {
          input: (t.input * r.input * mult) / M,
          cacheWrite5m: (t.cacheWrite5m * r.cacheWrite5m * mult) / M,
          cacheWrite1h: (t.cacheWrite1h * r.cacheWrite1h * mult) / M,
          cacheRead: (t.cacheRead * r.cacheRead * mult) / M,
          output: (t.output * r.output * mult) / M,
        };
        for (const k of Object.keys(c) as (keyof TokenCounts)[]) {
          costs[k] += c[k];
          cost += c[k];
        }
      } else {
        unpriced.add(req.model);
      }
      if (req.time !== undefined && cost > 0) {
        const one = { id, time: req.time, model: modelKey(req.model), cost };
        addCost(byTime, one);
        requestCosts?.push(one);
      }
      if (req.subagent) {
        subagentCost += cost;
        continue;
      }
      last = req;
      peaks.set(req.model, Math.max(peaks.get(req.model) ?? 0, t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead));
      if (w5 + w1h > 0) {
        ttlMs = w1h > 0 ? TTL_1H : TTL_5M;
      }
    }

    const cost = costs.input + costs.cacheWrite5m + costs.cacheWrite1h + costs.cacheRead + costs.output + costs.webSearch;
    const summary: UsageSummary = { tokens, costs, cost, subagentCost, requests: this.requests.size, unpriced: [...unpriced], effort: this.effort, ...byTime };
    if (last) {
      const u = last.usage;
      const used = u.input + u.cacheRead + u.cacheWrites;
      const limit = priceFor(last.model)?.context ?? K200;
      // Older models could run with a 1M window (beta); never show more than 100%.
      summary.context = { tokens: used, limit: used > limit ? M : limit };
      summary.lastCacheRead = u.cacheRead;
      summary.lastModel = last.model;
      summary.peakContext = peaks.get(last.model) ?? 0;
      if (last.time !== undefined && ttlMs !== undefined) {
        summary.cache = { lastRequest: last.time, ttlMs };
      }
    }
    return summary;
  }
}
