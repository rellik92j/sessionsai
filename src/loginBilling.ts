/**
 * How the Claude Code login is billed, as far as the transcript's Plan usage line needs to know (SA-160): a plan with
 * 5-hour and weekly windows, a login billed through the Claude API, or a Claude plan seat billed by usage. Read from
 * the `get_usage` control reply and the `initialize` reply's `account` (or a turn's `init`), formats Claude Code owns
 * (docs/dev/claude-stream-json.md section 11, "How the login is billed"): anything unknown is skipped, and a login that
 * fits no rule is left undecided, which keeps the plan line.
 */

import { limitsFromUsageReply } from './usageLimits';

/**
 * `plan`: a Claude subscription with usage windows. `api`: billed per token through the Claude API (an API key, a
 * Console login, a key from apiKeyHelper, or a cloud provider such as Bedrock or Vertex), which has no windows at all.
 * `usage`: a Claude plan seat (Team, Enterprise) whose organisation is billed by usage, with no windows either.
 */
export type Billing = 'plan' | 'api' | 'usage';

/**
 * Claude Code's own figure for what the login has spent this billing period, from `get_usage`'s
 * `rate_limits.extra_usage` (what /usage shows as "Usage credits"), in major units of `currency` (dollars, not cents).
 */
export interface ReportedSpend {
  used: number;
  /** The monthly limit Claude Code reports; absent when it reports none. */
  limit?: number;
  /** Claude Code's own % of the limit, 0–100 (it may pass 100); absent when it gives none. */
  pct?: number;
  /** ISO 4217 code, upper case. */
  currency: string;
  /** Claude Code's own words about the figure (`spend.disclaimer`), for the tooltip. */
  note?: string;
  /** The monthly spend limit has been reached (`extra_usage.spend_limit_reached`); a plan's extra usage only. */
  reached?: boolean;
}

export interface BillingInfo {
  billing: Billing;
  /** What kind of login was detected, for the line: "API key", "Console login", "Claude Enterprise, billed by usage". */
  kind?: string;
  /**
   * Claude Code's own spend figure, when it reports one: a seat's spend (`usage`), or a plan's paid extra usage beyond
   * its windows while that is on (`plan`, SA-161).
   */
  reported?: ReportedSpend;
}

/** What `initialize`'s `account` (or a turn's `init`) says about the login. Every field is optional. */
export interface LoginAccount {
  /** The plan's display name for a claude.ai login: "Claude Pro", "Claude Enterprise". */
  subscriptionType?: string;
  /**
   * Where the bearer token comes from when it is not a claude.ai login: `CLAUDE_CODE_OAUTH_TOKEN` (setup-token),
   * `apiKeyHelper`, or `none` with no login or an API key.
   */
  tokenSource?: string;
  /**
   * Where the API key in use comes from: `ANTHROPIC_API_KEY`, `/login managed key` (a Console login), `apiKeyHelper`. A
   * key from apiKeyHelper is named here only once the helper has returned (keyInUse).
   */
  apiKeySource?: string;
  /** `firstParty`, or a cloud provider (`bedrock`, `vertex`, `foundry`, …). */
  apiProvider?: string;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** A short string field, or undefined: empty, too long or another type is skipped. */
function text(v: unknown, max = 80): string | undefined {
  return typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined;
}

/**
 * Claude Code's disclaimer is markdown, and the tooltips it goes into are plain text: a link `[text](url)` becomes
 * `text: url`, and `**bold**`, `__bold__` and `` `code` `` lose their markers. Anything else is left as it is.
 */
export function plainNote(markdown: string): string {
  return markdown
    .replace(/\[([^\]\n]*)\]\(\s*([^)\s]+)[^)]*\)/g, (_m, label: string, url: string) => (label.trim() ? `${label.trim()}: ${url}` : url))
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, (_m, a: string | undefined, b: string | undefined) => a ?? b ?? '')
    .replace(/`([^`\n]+)`/g, '$1');
}

/** The note from a reply or from storage, as plain text. */
function noteText(v: unknown): string | undefined {
  const raw = text(v, 400);
  return raw ? plainNote(raw) : undefined;
}

/** The login as `initialize`'s reply describes it (`response.account`); undefined when it has none. */
export function accountFromInitialize(response: unknown): LoginAccount | undefined {
  const a = obj(obj(response)?.account);
  if (!a) {
    return undefined;
  }
  const out: LoginAccount = {};
  for (const k of ['subscriptionType', 'tokenSource', 'apiKeySource', 'apiProvider'] as const) {
    const v = text(a[k]);
    if (v) {
      out[k] = v;
    }
  }
  return out;
}

/** A turn's `init` names the API key source too (`none` with no key); the login as far as that goes. */
export function accountFromInitKeySource(apiKeySource: string | undefined): LoginAccount | undefined {
  const v = text(apiKeySource);
  return v ? { apiKeySource: v } : undefined;
}

/** How many minor units make one of `currency` (100 for USD and EUR, 1 for JPY); 100 when it is unknown. */
function minorPerMajor(currency: string): number {
  try {
    const digits = new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
    return 10 ** digits;
  } catch {
    return 100;
  }
}

/** A currency code as sent, upper case; undefined when it is not three letters. */
function currencyCode(v: unknown): string | undefined {
  return typeof v === 'string' && /^[A-Za-z]{3}$/.test(v) ? v.toUpperCase() : undefined;
}

/** A small whole number of decimal places (an `exponent`, `decimal_places`), or undefined. */
function places(v: unknown): number | undefined {
  const n = finite(v);
  return n !== undefined && Number.isInteger(n) && n >= 0 && n <= 6 ? n : undefined;
}

/** `{amount_minor, currency, exponent}` (the `spend` block's amounts) in major units, or undefined. */
function amount(v: unknown): { value: number; currency: string } | undefined {
  const o = obj(v);
  const minor = finite(o?.amount_minor);
  const currency = currencyCode(o?.currency);
  if (!o || minor === undefined || minor < 0 || !currency) {
    return undefined;
  }
  const exp = places(o.exponent);
  return { value: minor / (exp !== undefined ? 10 ** exp : minorPerMajor(currency)), currency };
}

/**
 * Claude Code's spend figure from a `get_usage` reply, only while extra usage is on (`spend.enabled`,
 * `extra_usage.is_enabled`) or its limit has been reached (`extra_usage.spend_limit_reached`): both blocks come with
 * numbers even when it is off, as on a Pro plan without extra usage. Read from `rate_limits.spend` (`used` and `limit`
 * as `{amount_minor, currency, exponent}`, `percent`, `disclaimer`), or else from `rate_limits.extra_usage` (`used_credits`
 * and `monthly_limit` in minor units of `currency`, with `decimal_places`). Undefined when there is neither.
 */
export function spendFromUsageReply(response: unknown): ReportedSpend | undefined {
  const rl = obj(obj(response)?.rate_limits);
  return spendFrom(rl, obj(rl?.extra_usage)?.spend_limit_reached === true);
}

/**
 * The spend figure from `rate_limits` (spendFromUsageReply), each block read only while it is on, or whatever it says
 * when `reached` (its limit reached, which may have turned extra usage off).
 */
function spendFrom(rl: Record<string, unknown> | undefined, reached: boolean): ReportedSpend | undefined {
  const e = obj(rl?.extra_usage);
  const s = obj(rl?.spend);
  const used = s && (s.enabled === true || reached) ? amount(s.used) : undefined;
  if (s && used) {
    const out: ReportedSpend = { used: used.value, currency: used.currency };
    const limit = amount(s.limit);
    if (limit && limit.currency === used.currency && limit.value > 0) {
      out.limit = limit.value;
      const pct = finite(s.percent);
      if (pct !== undefined && pct >= 0) {
        out.pct = pct;
      }
    }
    const note = noteText(s.disclaimer);
    if (note) {
      out.note = note;
    }
    return out;
  }
  const usedMinor = finite(e?.used_credits);
  if (!e || (e.is_enabled !== true && !reached) || usedMinor === undefined || usedMinor < 0) {
    return undefined;
  }
  const code = currencyCode(e.currency) ?? 'USD';
  const dp = places(e.decimal_places);
  const per = dp !== undefined ? 10 ** dp : minorPerMajor(code);
  const out: ReportedSpend = { used: usedMinor / per, currency: code };
  const limitMinor = finite(e.monthly_limit);
  if (limitMinor !== undefined && limitMinor > 0) {
    out.limit = limitMinor / per;
    const pct = finite(e.utilization);
    if (pct !== undefined && pct >= 0) {
      out.pct = pct;
    }
  }
  return out;
}

/**
 * The `disabled_reason` that Claude Code's /usage counts as the monthly limit reached, as `spend_limit_reached` is
 * (SA-176; the other reasons in the 2.1.333 bundle are in doc section 11).
 */
const REACHED_REASON = 'org_spend_cap_reached';

/**
 * A plan's paid extra usage beyond its windows (SA-161, SA-176), as Claude Code's own /usage shows it under "Usage
 * credits": the spend figure spendFromUsageReply reads, with its monthly limit taken from `extra_usage.monthly_limit`
 * when `spend` gives none in the figure's currency.
 *
 * - On (`is_enabled` or `enabled`, and no `disabled_reason` on either block): the figure.
 * - Reached (`extra_usage.spend_limit_reached`, or `disabled_reason` `org_spend_cap_reached` on either block): marked
 *   `reached`, but only with a monthly limit, as /usage says the limit is hit only then. With none, an "on" figure is
 *   the amount alone, as /usage's "Unlimited" or "$X spent" is.
 * - Off: undefined, except reached with a monthly limit, which shows as reached, as /usage does
 *   (`!is_enabled && !(reached && monthly_limit)` hides it): the server may turn extra usage off once the limit is
 *   hit, and that is when "reached" matters.
 *
 * A Pro reply carries both blocks with numbers even when it is off, so neither counts by being there (doc section 11).
 */
export function extraUsageFromUsageReply(response: unknown): ReportedSpend | undefined {
  const rl = obj(obj(response)?.rate_limits);
  const e = obj(rl?.extra_usage);
  const s = obj(rl?.spend);
  const reasonOf = (block: Record<string, unknown> | undefined) => {
    const reason = block?.disabled_reason;
    return typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : undefined;
  };
  const reasons = [reasonOf(e), reasonOf(s)];
  const reached = e?.spend_limit_reached === true || reasons.includes(REACHED_REASON);
  const on = (e?.is_enabled === true || s?.enabled === true) && reasons.every((r) => r === undefined);
  if (!on && !reached) {
    return undefined;
  }
  const spend = spendFrom(rl, reached);
  if (!spend) {
    return undefined;
  }
  if (spend.limit === undefined) {
    withMonthlyLimit(spend, e);
  }
  if (spend.limit === undefined) {
    // No monthly limit: never "reached", and while off, no figure at all.
    return on ? spend : undefined;
  }
  return reached ? { ...spend, reached: true } : spend;
}

/**
 * Fills in a figure's missing limit from `extra_usage.monthly_limit` (minor units, `decimal_places`), when that block's
 * currency is the figure's: a figure read from `spend` whose `limit` was missing, zero, or in another currency.
 */
function withMonthlyLimit(spend: ReportedSpend, e: Record<string, unknown> | undefined): void {
  const limitMinor = finite(e?.monthly_limit);
  const code = currencyCode(e?.currency) ?? 'USD';
  if (limitMinor === undefined || limitMinor <= 0 || code !== spend.currency) {
    return;
  }
  const dp = places(e?.decimal_places);
  spend.limit = limitMinor / (dp !== undefined ? 10 ** dp : minorPerMajor(code));
  const pct = finite(e?.utilization);
  if (pct !== undefined && pct >= 0) {
    spend.pct = pct;
  }
}

/**
 * Where the API key in use comes from, or undefined with none. Claude Code answers `initialize` without waiting for an
 * `apiKeyHelper`, and then names the helper as the `tokenSource` alone, with no `apiKeySource` yet (SA-775).
 */
function keyInUse(account: LoginAccount | undefined): string | undefined {
  const key = account?.apiKeySource;
  if (key && key !== 'none') {
    return key;
  }
  return account?.tokenSource === 'apiKeyHelper' ? 'apiKeyHelper' : undefined;
}

/**
 * Whether an `apiKeyHelper` may still have been running when `initialize` answered: no key is named yet, and the token
 * source is the helper, or a token from the environment, which Claude Code names instead of a helper it has started too.
 */
export function keyHelperPending(account: LoginAccount | undefined): boolean {
  const { apiKeySource: key, tokenSource: token } = account ?? {};
  return (!key || key === 'none') && !!token && token !== 'none' && token !== 'claude.ai';
}

/** The kind of API key, as the line names it. */
function keyKind(source: string): string {
  switch (source) {
    case 'ANTHROPIC_API_KEY':
      return 'API key';
    case '/login managed key':
      return 'Console login';
    case 'apiKeyHelper':
      return 'API key from apiKeyHelper';
    default:
      return `API key (${source})`;
  }
}

/** A cloud provider's name, as the line names it. */
function providerKind(provider: string): string {
  switch (provider) {
    case 'bedrock':
      return 'Amazon Bedrock';
    case 'vertex':
      return 'Google Vertex AI';
    case 'foundry':
      return 'Microsoft Foundry';
    default:
      return `${provider} provider`;
  }
}

/** The plan's name: the account's display name ("Claude Enterprise"), or one made from `subscription_type`. */
function planName(sub: string, account: LoginAccount | undefined): string {
  if (account?.subscriptionType && /^Claude\b/.test(account.subscriptionType)) {
    return account.subscriptionType;
  }
  return `Claude ${sub[0].toUpperCase()}${sub.slice(1)}`;
}

/** Plans whose every login has 5-hour and weekly windows: one with none is not taken for usage billing. */
const WINDOWED_PLANS = new Set(['pro', 'max']);

/**
 * How the login is billed, from a successful `get_usage` reply and what `initialize` (or `init`) said about the
 * account. Undefined when that does not decide it, which keeps today's plan line:
 *
 * - plan figures in the reply: `plan`, with its paid extra usage while that is on (extraUsageFromUsageReply);
 * - a cloud provider (`apiProvider` not `firstParty`): `api`;
 * - a plan named in the reply (`subscription_type`), whose usage page answered (`rate_limits` an object) with no
 *   windows: `usage`, with Claude Code's spend figure when `extra_usage` has one. Never for Pro or Max, which always
 *   have windows: one with none keeps the plan line;
 * - no plan named and `rate_limits_available: false`, with an API key in use (keyInUse): `api`. A token from
 *   `claude setup-token` (CLAUDE_CODE_OAUTH_TOKEN) gives the very same reply, but no API key: it is a subscription, so it
 *   is left undecided.
 */
export function billingFrom(response: unknown, account?: LoginAccount): BillingInfo | undefined {
  const r = obj(response);
  if (!r) {
    return undefined;
  }
  const sub = text(r.subscription_type)?.toLowerCase();
  if (limitsFromUsageReply(r)) {
    const extra = extraUsageFromUsageReply(r);
    return { billing: 'plan', ...(sub ? { kind: planName(sub, account) } : {}), ...(extra ? { reported: extra } : {}) };
  }
  const provider = account?.apiProvider;
  if (provider && provider !== 'firstParty') {
    return { billing: 'api', kind: providerKind(provider) };
  }
  if (sub) {
    if (r.rate_limits_available === false || !obj(r.rate_limits)) {
      // No figures to give (a token without the profile scope), or the usage page did not answer: says nothing.
      return undefined;
    }
    if (WINDOWED_PLANS.has(sub)) {
      return undefined;
    }
    const reported = spendFromUsageReply(r);
    return { billing: 'usage', kind: `${planName(sub, account)}, billed by usage`, ...(reported ? { reported } : {}) };
  }
  const key = keyInUse(account);
  if (r.rate_limits_available === false && key) {
    return { billing: 'api', kind: keyKind(key) };
  }
  return undefined;
}

/**
 * Whether a successful `get_usage` reply that has no figures to give (`rate_limits_available: false`) and decides
 * nothing (billingFrom undefined) comes from a login whose `account` plainly has no API key in use on Anthropic's own
 * API: `apiProvider` `firstParty`, and no key in use (keyInUse), as for a subscription signed in with a
 * setup-token. A billing learned earlier as `api` or `usage` (an API key used before on this computer) no longer holds
 * then, and goes back to unknown. False when the account is not known, or names a cloud provider or a key.
 */
export function noApiKeyInUse(response: unknown, account: LoginAccount | undefined): boolean {
  const r = obj(response);
  if (!r || r.rate_limits_available !== false || billingFrom(r, account) !== undefined) {
    return false;
  }
  return account?.apiProvider === 'firstParty' && !keyInUse(account);
}

/**
 * Whether `account` names a login that is not an API key: a claude.ai plan, or a bearer token such as a setup-token's.
 * False when nothing is signed in (`tokenSource` `none`), as a check finds when the key is only in a project's settings.
 */
export function otherLoginInUse(account: LoginAccount | undefined): boolean {
  const token = account?.tokenSource;
  return !keyInUse(account) && (!!account?.subscriptionType || (!!token && token !== 'none'));
}

/** The billing as stored (globalState): what was learned, and when, so the newer of two windows' wins. */
export interface StoredBilling extends BillingInfo {
  at: number;
  /**
   * An `api` billing that a chat found and no usage check has: its key or provider may be set in a project's own settings,
   * which a check does not read. So a check that finds no login at all does not undo it (noKeyOverrides, SA-775).
   */
  fromChat?: true;
}

/**
 * What to store for a billing just learned at `at`, from a chat (`fromChat`) or a usage check. An `api` billing from a
 * chat is marked so, unless a check had already found the same one: then the check sees that login too.
 */
export function learnedBilling(before: StoredBilling | undefined, info: BillingInfo, at: number, fromChat: boolean): StoredBilling {
  const checked = before?.billing === 'api' && !before.fromChat && before.kind === info.kind;
  return { ...info, at, ...(fromChat && info.billing === 'api' && !checked ? { fromChat: true as const } : {}) };
}

/**
 * Whether a login that plainly uses no API key (noApiKeyInUse) turns what was learned before into a plan. A `plan` stays
 * as it is. So does an `api` that only a chat has found, unless `sure`: a check reads no project's settings, so it cannot
 * see a key set there. `sure` is a chat's own word, or a check that found another login (otherLoginInUse), such as the
 * setup-token someone has switched to.
 */
export function noKeyOverrides(before: StoredBilling | undefined, sure: boolean): boolean {
  return before?.billing !== 'plan' && (sure || !before?.fromChat);
}

function normalizeSpend(v: unknown): ReportedSpend | undefined {
  const o = obj(v);
  const used = finite(o?.used);
  if (!o || used === undefined || used < 0 || typeof o.currency !== 'string' || !/^[A-Z]{3}$/.test(o.currency)) {
    return undefined;
  }
  const out: ReportedSpend = { used, currency: o.currency };
  const limit = finite(o.limit);
  if (limit !== undefined && limit > 0) {
    out.limit = limit;
    const pct = finite(o.pct);
    if (pct !== undefined && pct >= 0) {
      out.pct = pct;
    }
  }
  const note = noteText(o.note);
  if (note) {
    out.note = note;
  }
  // "Reached" only with a monthly limit (SA-176): one stored by an older build without a limit is dropped.
  if (o.reached === true && out.limit !== undefined) {
    out.reached = true;
  }
  return out;
}

/** Stored billing read back, field by field; undefined when it is not usable. */
export function normalizeBilling(v: unknown): StoredBilling | undefined {
  const o = obj(v);
  const at = finite(o?.at);
  if (!o || at === undefined || (o.billing !== 'plan' && o.billing !== 'api' && o.billing !== 'usage')) {
    return undefined;
  }
  const out: StoredBilling = { billing: o.billing, at };
  const kind = text(o.kind);
  if (kind) {
    out.kind = kind;
  }
  // A seat's spend, or a plan's extra usage; an API-billed login has no figure of Claude Code's.
  const reported = o.billing !== 'api' ? normalizeSpend(o.reported) : undefined;
  if (reported) {
    out.reported = reported;
  }
  if (o.fromChat === true && o.billing === 'api') {
    out.fromChat = true;
  }
  return out;
}

/** The same billing, kind and figure, whenever each was learned. */
export function sameBilling(a: BillingInfo | undefined, b: BillingInfo | undefined): boolean {
  const key = (x: BillingInfo | undefined) => (x ? JSON.stringify([x.billing, x.kind ?? null, x.reported ?? null]) : '');
  return key(a) === key(b);
}
