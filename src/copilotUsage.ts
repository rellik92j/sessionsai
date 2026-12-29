// Token usage and an estimated cost from GitHub Copilot CLI session logs (docs/dev/copilot-chat.md, "Usage records").
// No VS Code imports here so it can be unit-tested with plain Node.

import { RequestCost, TokenCounts, UsageSummary, dayKey } from './usage';

/**
 * Copilot CLI logs what each request cost in nano AI credits (`totalNanoAiu`): 1e9 per AI credit, and GitHub prices an
 * AI credit at $0.01. So dollars are nanoAiu / 1e11.
 */
export const NANO_AIU_PER_CREDIT = 1e9;
export const NANO_AIU_PER_USD = 1e11;
/** The prompt cache lifetime Copilot CLI 1.0.92 to 1.0.122 report (`cacheTtlSeconds`), for a call that names none. */
export const COPILOT_CACHE_TTL_MS = 30 * 60 * 1000;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const zero = (): TokenCounts => ({ input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 });
const timeOf = (v: unknown): number | undefined => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? undefined : t;
};

/** `tokenDetails` and `copilotUsage.tokenDetails` name the token types so; cache writes go in the 5-minute bucket. */
const TOKEN_TYPES: Record<string, keyof TokenCounts> = {
  input: 'input',
  cache_read: 'cacheRead',
  cache_write: 'cacheWrite5m',
  output: 'output',
};

/** One API request, from a `session.usage_record`. */
export interface CopilotCall {
  /** What the record is counted once by; absent when it has none of the ids. */
  key?: string;
  time?: number;
  model: string;
  /** Made by a subagent (`agentId`, `initiator: "sub-agent"`): counted in the session, not in a prompt's figure. */
  subagent: boolean;
  tokens: TokenCounts;
  /** Nano AI credits by token type, from `copilotUsage.tokenDetails`; what they leave out of `nano` is unsplit. */
  split: TokenCounts;
  /** Nano AI credits the request cost; undefined when the record has no `copilotUsage`. */
  nano?: number;
  /** Premium requests: the multiplier (`cost`) of a request the user started, 0 for the agent's own follow-ups. */
  premium: number;
  /** Prompt tokens sent (cache reads and writes included) and the model's prompt limit. */
  promptTokens: number;
  maxPromptTokens?: number;
  cacheRead: number;
  cacheExpires?: number;
  effort?: string;
}

/** A total no request record accounts for: a segment written before the CLI logged per-request records. */
interface Gap {
  time?: number;
  model?: string;
  nano: number;
}

/**
 * Collects a Copilot CLI session's usage from its log, in log order.
 *
 * Each `session.usage_record` is one request, subagents' included. `session.usage_checkpoint` and `session.shutdown`
 * carry the session's running totals (cumulative across resumes): what they hold beyond the records seen so far is a
 * stretch of the log with no records (Copilot CLI 1.0.92, or the first segment of a session started on 1.0.93), and
 * counts as a gap. A total below what is already counted adds nothing, so a total that turned out to be per segment can
 * undercount but never count twice. Records are deduped by `accounting` (`sourceSessionId` and `sequence`, then
 * `usageId`), then by record id.
 */
export class CopilotUsageCollector {
  private readonly seen = new Set<string>();
  private readonly calls: CopilotCall[] = [];
  private readonly gaps: Gap[] = [];
  private nano = 0;
  private premium = 0;
  private gapPremium = 0;
  private readonly tokens = zero();
  private readonly gapTokens = zero();
  private gapRequests = 0;
  private readonly nanoByModel = new Map<string, number>();
  /** The latest prompt-cache state a checkpoint gave, by model. */
  private readonly cacheState = new Map<string, { expires: number; ttlMs: number }>();
  private checkpointModel: string | undefined;
  /** The latest model any record names, for a gap no record ties to one. */
  private knownModel: string | undefined;

  /** Adds a record of any type; returns the request when it was a new `session.usage_record`. */
  add(r: any): CopilotCall | undefined {
    if (!r || typeof r !== 'object' || typeof r.type !== 'string') {
      return undefined;
    }
    const d = r.data && typeof r.data === 'object' ? r.data : {};
    const time = timeOf(r.timestamp);
    switch (r.type) {
      case 'session.usage_record':
        return this.record(r, d, time);
      case 'session.usage_checkpoint':
        this.checkpoint(d, time);
        return undefined;
      case 'session.shutdown':
        this.shutdown(d, time);
        return undefined;
    }
    return undefined;
  }

  private record(r: any, d: any, time: number | undefined): CopilotCall | undefined {
    const u = d.usage;
    if (!u || typeof u !== 'object' || typeof u.model !== 'string' || !u.model) {
      return undefined;
    }
    const acc = u.accounting && typeof u.accounting === 'object' ? u.accounting : {};
    const key =
      typeof acc.sourceSessionId === 'string' && isNum(acc.sequence)
        ? `seq:${acc.sourceSessionId}:${acc.sequence}`
        : typeof acc.usageId === 'string' && acc.usageId
          ? `usage:${acc.usageId}`
          : typeof r.id === 'string' && r.id
            ? `id:${r.id}`
            : undefined;
    if (key) {
      if (this.seen.has(key)) {
        return undefined;
      }
      this.seen.add(key);
    }
    const cacheRead = num(u.cacheReadTokens);
    const cacheWrite = num(u.cacheWriteTokens);
    const promptTokens = num(u.inputTokens);
    const tokens: TokenCounts = {
      // `inputTokens` counts cache reads and writes too; `tokenDetails`' input is the rest.
      input: Math.max(0, promptTokens - cacheRead - cacheWrite),
      cacheWrite5m: cacheWrite,
      cacheWrite1h: 0,
      cacheRead,
      output: num(u.outputTokens),
    };
    const split = zero();
    const cu = u.copilotUsage && typeof u.copilotUsage === 'object' ? u.copilotUsage : undefined;
    for (const row of Array.isArray(cu?.tokenDetails) ? cu.tokenDetails : []) {
      const k = row && typeof row.tokenType === 'string' ? TOKEN_TYPES[row.tokenType] : undefined;
      if (k && num(row.batchSize) > 0) {
        split[k] += (num(row.tokenCount) * num(row.costPerBatch)) / row.batchSize;
      }
    }
    const subagent = !!r.agentId || u.initiator === 'sub-agent' || u.interactionType === 'conversation-subagent';
    const call: CopilotCall = {
      key,
      time,
      model: u.model,
      subagent,
      tokens,
      split,
      nano: cu && isNum(cu.totalNanoAiu) ? cu.totalNanoAiu : undefined,
      premium: u.initiator === 'user' ? Math.max(0, num(u.cost)) : 0,
      promptTokens,
      maxPromptTokens: num(u.maxPromptTokens) > 0 ? u.maxPromptTokens : undefined,
      cacheRead,
      cacheExpires: timeOf(u.cacheExpiresAt),
      effort: typeof u.reasoningEffort === 'string' && u.reasoningEffort ? u.reasoningEffort : undefined,
    };
    this.calls.push(call);
    this.knownModel = call.model;
    this.nano += call.nano ?? 0;
    this.premium += call.premium;
    for (const k of Object.keys(tokens) as (keyof TokenCounts)[]) {
      this.tokens[k] += tokens[k];
    }
    this.nanoByModel.set(call.model, (this.nanoByModel.get(call.model) ?? 0) + (call.nano ?? 0));
    return call;
  }

  /** Adds what a running total holds beyond the counted nano AI credits, split over models by `byModel`. */
  private fillNano(total: unknown, time: number | undefined, byModel: Map<string, number>, fallback: string | undefined): void {
    if (!isNum(total)) {
      return;
    }
    const counted = this.nano + this.gaps.reduce((n, g) => n + g.nano, 0);
    const gap = total - counted;
    if (gap <= 0) {
      return;
    }
    // A model's share is what its own total holds beyond what it has counted.
    const over = [...byModel].map(([m, t]) => [m, t - (this.nanoByModel.get(m) ?? 0)] as const).filter(([, n]) => n > 0);
    const sum = over.reduce((n, [, v]) => n + v, 0);
    const parts: [string | undefined, number][] = sum > 0 ? over.map(([m, v]) => [m, (gap * v) / sum]) : [[fallback, gap]];
    for (const [model, nano] of parts) {
      this.gaps.push({ time, model, nano });
      if (model) {
        this.nanoByModel.set(model, (this.nanoByModel.get(model) ?? 0) + nano);
      }
    }
  }

  private fillPremium(total: unknown): void {
    if (isNum(total) && total > this.premium + this.gapPremium) {
      this.gapPremium = total - this.premium;
    }
  }

  private checkpoint(d: any, time: number | undefined): void {
    for (const m of Array.isArray(d.modelCacheState) ? d.modelCacheState : []) {
      const expires = timeOf(m?.cacheExpiresAt);
      if (typeof m?.modelId === 'string' && m.modelId && expires !== undefined) {
        this.cacheState.set(m.modelId, { expires, ttlMs: num(m.cacheTtlSeconds) > 0 ? m.cacheTtlSeconds * 1000 : COPILOT_CACHE_TTL_MS });
        this.checkpointModel = m.modelId;
        this.knownModel = m.modelId;
      }
    }
    this.fillNano(d.totalNanoAiu, time, new Map(), this.checkpointModel ?? this.lastMain()?.model);
    this.fillPremium(d.totalPremiumRequests);
  }

  private shutdown(d: any, time: number | undefined): void {
    const metrics = d.modelMetrics && typeof d.modelMetrics === 'object' ? d.modelMetrics : {};
    const byModel = new Map<string, number>();
    let requests = 0;
    let anyCount = false;
    for (const [model, m] of Object.entries<any>(metrics)) {
      if (isNum(m?.totalNanoAiu)) {
        byModel.set(model, m.totalNanoAiu);
      }
      if (isNum(m?.requests?.count)) {
        requests += m.requests.count;
        anyCount = true;
      }
    }
    const fallback = typeof d.currentModel === 'string' && d.currentModel ? d.currentModel : (this.checkpointModel ?? this.lastMain()?.model);
    this.knownModel = fallback ?? this.knownModel;
    // A checkpoint that named no model left its gap without one: the shutdown's per-model totals say whose it was.
    for (const g of this.gaps) {
      if (!g.model) {
        // The model whose own total is furthest above what it has counted.
        const over = [...byModel].map(([m, t]) => [m, t - (this.nanoByModel.get(m) ?? 0)] as const).filter(([, v]) => v > 0);
        const model = over.sort((a, b) => b[1] - a[1])[0]?.[0] ?? fallback;
        if (model) {
          g.model = model;
          this.nanoByModel.set(model, (this.nanoByModel.get(model) ?? 0) + g.nano);
        }
      }
    }
    this.fillNano(d.totalNanoAiu, time, byModel, fallback);
    this.fillPremium(d.totalPremiumRequests);
    const td = d.tokenDetails && typeof d.tokenDetails === 'object' ? d.tokenDetails : {};
    for (const [type, k] of Object.entries(TOKEN_TYPES)) {
      const total = td[type]?.tokenCount;
      if (isNum(total) && total > this.tokens[k] + this.gapTokens[k]) {
        this.gapTokens[k] = total - this.tokens[k];
      }
    }
    if (anyCount && requests > this.calls.length + this.gapRequests) {
      this.gapRequests = requests - this.calls.length;
    }
  }

  private lastMain(): CopilotCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      if (!this.calls[i].subagent) {
        return this.calls[i];
      }
    }
    return undefined;
  }

  /** What was spent and when: each request, then each gap, which has no id. One with no time or no cost is left out. */
  requestCosts(): RequestCost[] {
    const out: RequestCost[] = [];
    const add = (id: string | undefined, time: number | undefined, model: string | undefined, nano: number) => {
      if (time !== undefined && model && nano > 0) {
        out.push({ ...(id ? { id } : {}), time, model, cost: nano / NANO_AIU_PER_USD });
      }
    };
    for (const c of this.calls) {
      add(c.key, c.time, c.model, c.nano ?? 0);
    }
    for (const g of this.gaps) {
      add(undefined, g.time, g.model ?? this.knownModel ?? 'unknown model', g.nano);
    }
    return out;
  }

  /** The session's usage; undefined when the log records none (no request records, and no total above zero). */
  summary(): UsageSummary | undefined {
    const gapNano = this.gaps.reduce((n, g) => n + g.nano, 0);
    const gapTokenCount = Object.values(this.gapTokens).reduce((n, v) => n + v, 0);
    if (!this.calls.length && gapNano <= 0 && gapTokenCount <= 0) {
      return undefined;
    }
    const usd = (nano: number) => nano / NANO_AIU_PER_USD;
    const tokens = zero();
    const split = zero();
    let unsplit = gapNano;
    let subagentNano = 0;
    const unpriced = new Set<string>();
    const daily: Record<string, Record<string, number>> = {};
    for (const { time, model, cost } of this.requestCosts()) {
      const day = (daily[dayKey(time)] ??= {});
      day[model] = (day[model] ?? 0) + cost;
    }
    for (const c of this.calls) {
      for (const k of Object.keys(tokens) as (keyof TokenCounts)[]) {
        tokens[k] += c.tokens[k];
      }
      if (c.nano === undefined) {
        unpriced.add(c.model);
        continue;
      }
      let detailed = 0;
      for (const k of Object.keys(split) as (keyof TokenCounts)[]) {
        split[k] += c.split[k];
        detailed += c.split[k];
      }
      // Rates rounded in the log, or a record with no per-type rows: the rest of the request's figure.
      if (c.nano - detailed > 0.5) {
        unsplit += c.nano - detailed;
      }
      if (c.subagent) {
        subagentNano += c.nano;
      }
    }
    for (const k of Object.keys(tokens) as (keyof TokenCounts)[]) {
      tokens[k] += this.gapTokens[k];
    }
    const totalNano = this.nano + gapNano;
    const costs = {
      input: usd(split.input),
      cacheWrite5m: usd(split.cacheWrite5m),
      cacheWrite1h: 0,
      cacheRead: usd(split.cacheRead),
      output: usd(split.output),
      webSearch: 0,
      unsplit: usd(unsplit),
    };
    const summary: UsageSummary = {
      tokens,
      costs,
      cost: usd(totalNano),
      subagentCost: usd(subagentNano),
      requests: this.calls.length + this.gapRequests,
      unpriced: [...unpriced],
      daily,
      // Copilot CLI is not billed to a Claude account, so nothing goes in the monthly Claude API spend.
      monthly: {},
      pricing: 'copilot',
      credits: totalNano / NANO_AIU_PER_CREDIT,
      premiumRequests: this.premium + this.gapPremium,
    };
    const last = this.lastMain();
    if (last) {
      summary.effort = last.effort;
      summary.lastModel = last.model;
      summary.lastCacheRead = last.cacheRead;
      if (last.maxPromptTokens) {
        summary.context = { tokens: last.promptTokens, limit: Math.max(last.maxPromptTokens, last.promptTokens) };
      }
    }
    const model = last?.model ?? this.checkpointModel;
    const state = model ? this.cacheState.get(model) : undefined;
    const ttlMs = state?.ttlMs ?? COPILOT_CACHE_TTL_MS;
    const expires = Math.max(last?.cacheExpires ?? 0, state?.expires ?? 0);
    if (expires > 0) {
      summary.cache = { lastRequest: expires - ttlMs, ttlMs };
    }
    return summary;
  }
}

/** The usage a Copilot CLI log records; undefined when it records none. */
export function copilotUsage(records: Iterable<any>): UsageSummary | undefined {
  const c = new CopilotUsageCollector();
  for (const r of records) {
    c.add(r);
  }
  return c.summary();
}
