// How the login is billed (src/loginBilling.ts, SA-160): from get_usage's reply and what initialize's `account` (or a
// turn's init) says. The fixture's shapes are Claude Code 2.1.333's, from its bundled schema and code and from checks
// with made-up credentials; every value is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { accountFromInitialize, accountFromInitKeySource, billingFrom, extraUsageFromUsageReply, keyHelperPending, learnedBilling, noApiKeyInUse, noKeyOverrides, normalizeBilling, otherLoginInUse, plainNote, sameBilling, spendFromUsageReply } = require('../out/loginBilling');
const { limitsFromUsageReply } = require('../out/usageLimits');

const lines = fs
  .readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'login-billing.jsonl'), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l));
/** A control reply's `response`, by its request id. */
const reply = (id) => {
  const line = lines.find((l) => l.type === 'control_response' && l.response.request_id === id);
  assert.ok(line, id);
  return line.response.response;
};
const account = (name) => accountFromInitialize(reply(`initialize-${name}`));
const inits = lines.filter((l) => l.type === 'system' && l.subtype === 'init');

test("initialize's account is read field by field", () => {
  assert.deepEqual(account('api-key'), { tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' });
  assert.deepEqual(account('setup-token'), { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' });
  // The email and organisation are not kept.
  assert.deepEqual(account('enterprise'), { subscriptionType: 'Claude Enterprise', apiProvider: 'firstParty' });
  assert.deepEqual(account('bedrock'), { apiProvider: 'bedrock' });
  assert.equal(account('no-account'), undefined, 'an older CLI');
  for (const junk of [undefined, null, 'x', [], { account: 'x' }, { account: [] }]) assert.equal(accountFromInitialize(junk), undefined, JSON.stringify(junk));
  assert.deepEqual(accountFromInitialize({ account: { apiKeySource: 7, tokenSource: '', apiProvider: 'x'.repeat(200) } }), {}, 'fields of another type, empty or too long');
  assert.deepEqual(accountFromInitKeySource(inits[0].apiKeySource), { apiKeySource: 'ANTHROPIC_API_KEY' });
  assert.equal(accountFromInitKeySource(undefined), undefined);
});

test('an API key, a Console login and a key from apiKeyHelper are billed through the API', () => {
  const noPlan = reply('usage-no-plan');
  assert.deepEqual(billingFrom(noPlan, account('api-key')), { billing: 'api', kind: 'API key' });
  assert.deepEqual(billingFrom(noPlan, account('api-key-over-claude-ai')), { billing: 'api', kind: 'API key' }, 'the key is used over a claude.ai login');
  assert.deepEqual(billingFrom(noPlan, account('console')), { billing: 'api', kind: 'Console login' });
  assert.deepEqual(billingFrom(noPlan, account('key-helper')), { billing: 'api', kind: 'API key from apiKeyHelper' });
  // Claude Code answers before the helper has returned: only the token source names it (SA-775).
  assert.deepEqual(billingFrom(noPlan, account('key-helper-pending')), { billing: 'api', kind: 'API key from apiKeyHelper' });
  assert.deepEqual(billingFrom(noPlan, { apiKeySource: 'somethingNew' }), { billing: 'api', kind: 'API key (somethingNew)' });
  // A CLI whose initialize said nothing: the key source from a turn's init.
  assert.deepEqual(billingFrom(noPlan, accountFromInitKeySource(inits[0].apiKeySource)), { billing: 'api', kind: 'API key' });
});

test('which logins may leave an apiKeyHelper running, and which are another login than an API key (SA-775)', () => {
  // A token from the environment is named instead of a helper that Claude Code has started as well.
  assert.deepEqual(['key-helper-pending', 'setup-token', 'key-helper', 'api-key', 'api-key-over-claude-ai', 'console', 'no-login', 'bedrock', 'pro'].map((n) => keyHelperPending(account(n))), [true, true, false, false, false, false, false, false, false]);
  assert.equal(keyHelperPending(undefined), false);
  assert.deepEqual(['setup-token', 'pro', 'enterprise', 'no-login', 'key-helper-pending', 'key-helper', 'api-key-over-claude-ai', 'bedrock'].map((n) => otherLoginInUse(account(n))), [true, true, true, false, false, false, false, false]);
  assert.equal(otherLoginInUse(undefined), false);
});

test('Bedrock and Vertex are billed through the API', () => {
  const noPlan = reply('usage-no-plan');
  assert.deepEqual(billingFrom(noPlan, account('bedrock')), { billing: 'api', kind: 'Amazon Bedrock' });
  assert.deepEqual(billingFrom(noPlan, account('vertex')), { billing: 'api', kind: 'Google Vertex AI' });
  assert.deepEqual(billingFrom(noPlan, { apiProvider: 'foundry' }), { billing: 'api', kind: 'Microsoft Foundry' });
});

test("a check that finds no login does not undo an API billing only a chat has found, as a project's settings may hold the key (SA-775)", () => {
  const api = { billing: 'api', kind: 'API key from apiKeyHelper' };
  // A chat finds the key, and no check has: marked, also through storage.
  const chat = learnedBilling(undefined, api, 1, true);
  assert.deepEqual(chat, { ...api, at: 1, fromChat: true });
  assert.deepEqual(normalizeBilling(JSON.parse(JSON.stringify(chat))), chat);
  assert.equal(noKeyOverrides(chat, false), false, 'a check reads no project settings');
  assert.equal(noKeyOverrides(chat, true), true, 'a chat with no key, or a check that finds a setup-token, says the login has changed');
  assert.deepEqual(learnedBilling(chat, api, 2, true), { ...api, at: 2, fromChat: true }, 'still only a chat');
  // A check finds the same key (the user's settings, the environment): it would see it go, so its word counts.
  const checked = learnedBilling(chat, api, 3, false);
  assert.deepEqual(checked, { ...api, at: 3 });
  assert.equal(noKeyOverrides(checked, false), true);
  assert.deepEqual(learnedBilling(checked, api, 4, true), { ...api, at: 4 }, 'a later chat does not take that back');
  assert.equal(learnedBilling(checked, { billing: 'api', kind: 'Amazon Bedrock' }, 5, true).fromChat, true, 'another login does');
  // Only an API billing is marked. A plan stays as it is, and with nothing known a check's word counts.
  assert.deepEqual(learnedBilling(chat, { billing: 'plan' }, 6, true), { billing: 'plan', at: 6 });
  assert.equal(noKeyOverrides({ billing: 'plan', at: 6 }, true), false);
  assert.equal(noKeyOverrides({ billing: 'usage', at: 6 }, false), true);
  assert.equal(noKeyOverrides(undefined, false), true);
  assert.deepEqual(normalizeBilling({ billing: 'usage', at: 6, fromChat: true }), { billing: 'usage', at: 6 });
});

test('a subscription signed in with a setup-token gets the same get_usage reply, and is not taken for API billing', () => {
  const noPlan = reply('usage-no-plan');
  assert.equal(billingFrom(noPlan, account('setup-token')), undefined);
  // Its turns' init says `none` for the key; nor is a reply with nothing known about the account.
  assert.equal(billingFrom(noPlan, accountFromInitKeySource(inits[1].apiKeySource)), undefined);
  assert.equal(billingFrom(noPlan, undefined), undefined);
  assert.equal(billingFrom(noPlan, account('no-account')), undefined);
});

test('a login that plainly uses no API key on firstParty clears an API billing learned earlier; nothing else does', () => {
  const noPlan = reply('usage-no-plan');
  // A setup-token subscription, from initialize, and with a turn's init `none` merged in as the chat does.
  assert.equal(noApiKeyInUse(noPlan, account('setup-token')), true);
  assert.equal(noApiKeyInUse(noPlan, { ...account('setup-token'), ...accountFromInitKeySource(inits[1].apiKeySource) }), true);
  // An Enterprise login whose token has no figures to give is no API key either.
  assert.equal(noApiKeyInUse(reply('usage-enterprise-no-scope'), account('enterprise')), true);
  // A key in use, a cloud provider, or a reply that decides the billing: not this rule.
  for (const name of ['api-key', 'api-key-over-claude-ai', 'console', 'key-helper', 'key-helper-pending', 'bedrock', 'vertex']) {
    assert.equal(noApiKeyInUse(noPlan, account(name)), false, name);
  }
  assert.equal(noApiKeyInUse(reply('usage-pro'), account('pro')), false, 'figures: a plan');
  assert.equal(noApiKeyInUse(reply('usage-enterprise-spend-limit'), account('enterprise')), false, 'billed by usage');
  // Nothing known about the account, or only init's `none` (which a cloud provider also says): not plain.
  assert.equal(noApiKeyInUse(noPlan, undefined), false);
  assert.equal(noApiKeyInUse(noPlan, account('no-account')), false);
  assert.equal(noApiKeyInUse(noPlan, accountFromInitKeySource(inits[1].apiKeySource)), false);
  // A usage page that did not answer (rate_limits_available true, rate_limits null) may be passing: not plain either.
  assert.equal(noApiKeyInUse(reply('usage-enterprise-unanswered'), account('enterprise')), false);
  for (const junk of [undefined, null, 'x', [], {}]) assert.equal(noApiKeyInUse(junk, account('setup-token')), false, JSON.stringify(junk));
});

test('a plan with figures is a plan, named by the account', () => {
  // Extra usage on (an older shape, extra_usage only, in cents): the plan, with that figure (SA-161).
  const proExtra = { used: 0, currency: 'USD', limit: 20, pct: 0 };
  assert.deepEqual(billingFrom(reply('usage-pro'), account('pro')), { billing: 'plan', kind: 'Claude Pro', reported: proExtra });
  assert.deepEqual(billingFrom(reply('usage-pro'), undefined), { billing: 'plan', kind: 'Claude Pro', reported: proExtra });
  // A real Pro reply's shape: windows, and spend and extra_usage blocks with numbers but off. The windows, as before,
  // and no figure.
  const pro = reply('usage-pro-extra-off');
  assert.deepEqual(billingFrom(pro, account('pro')), { billing: 'plan', kind: 'Claude Pro' });
  assert.equal(spendFromUsageReply(pro), undefined, 'extra usage off is no spend figure');
  assert.equal(extraUsageFromUsageReply(pro), undefined);
  assert.deepEqual(limitsFromUsageReply(pro).windows.map((w) => [w.id, w.usedPct]), [['five_hour', 30], ['seven_day', 10]]);
  // Pro and Max always have windows: one with none keeps the plan line, whatever extra usage it reports.
  assert.equal(billingFrom(reply('usage-pro-no-windows'), account('pro')), undefined);
});

test("a Pro or Max plan's extra usage while it is on: Claude Code's figure beside the windows, never because the blocks are there (SA-161)", () => {
  // The real reply's shape with extra usage on: the figure from spend, with its disclaimer; the windows as before.
  const on = reply('usage-max-extra-on');
  assert.deepEqual(billingFrom(on, { subscriptionType: 'Claude Max', apiProvider: 'firstParty' }), {
    billing: 'plan',
    kind: 'Claude Max',
    reported: { used: 12.5, currency: 'USD', limit: 50, pct: 25, note: 'Synthetic disclaimer about extra usage.' },
  });
  assert.equal(billingFrom(on, undefined).kind, 'Claude Max', 'named from subscription_type with no account');
  assert.deepEqual(limitsFromUsageReply(on).windows.map((w) => [w.id, w.usedPct]), [['five_hour', 30], ['seven_day', 10]]);
  // The monthly limit reached: marked so, whatever severity says.
  assert.deepEqual(extraUsageFromUsageReply(reply('usage-max-extra-reached')), { used: 50, currency: 'USD', limit: 50, pct: 100, note: 'Synthetic disclaimer about extra usage.', reached: true });
  // Reached while extra usage is off, as Claude Code's /usage shows it: a reached row only with a monthly limit known.
  // The real Pro "off" reply with the limit reached (its $20.00 limit in both blocks): the figure, as reached.
  const proOff = reply('usage-pro-extra-off');
  const offAtLimit = structuredClone(proOff);
  offAtLimit.rate_limits.extra_usage.spend_limit_reached = true;
  assert.deepEqual(extraUsageFromUsageReply(offAtLimit), { used: 0, currency: 'USD', limit: 20, pct: 0, note: 'Synthetic disclaimer.', reached: true });
  assert.equal(billingFrom(offAtLimit, account('pro')).reported.reached, true);
  // The limit known from one block alone is enough.
  const limitInSpendOnly = structuredClone(offAtLimit);
  delete limitInSpendOnly.rate_limits.extra_usage.monthly_limit;
  assert.equal(extraUsageFromUsageReply(limitInSpendOnly).reached, true, 'spend.limit alone');
  const limitInExtraOnly = structuredClone(offAtLimit);
  delete limitInExtraOnly.rate_limits.spend.limit;
  assert.deepEqual(extraUsageFromUsageReply(limitInExtraOnly), { used: 0, currency: 'USD', limit: 20, pct: 0, note: 'Synthetic disclaimer.', reached: true }, 'extra_usage.monthly_limit alone');
  // The same with no monthly limit (missing, null or zero in both blocks): no row.
  for (const none of [undefined, null, 0]) {
    const noLimit = structuredClone(offAtLimit);
    noLimit.rate_limits.extra_usage.monthly_limit = none;
    noLimit.rate_limits.spend.limit = none === 0 ? { amount_minor: 0, currency: 'USD', exponent: 2 } : none;
    assert.equal(extraUsageFromUsageReply(noLimit), undefined, `reached while off, no limit (${none})`);
    assert.deepEqual(billingFrom(noLimit, account('pro')), { billing: 'plan', kind: 'Claude Pro' });
  }
  // Off and not reached: no row, with or without a disabled_reason.
  assert.equal(extraUsageFromUsageReply(proOff), undefined, 'off, not reached');
  const offNoReason = structuredClone(proOff);
  offNoReason.rate_limits.extra_usage.disabled_reason = null;
  delete offNoReason.rate_limits.spend.disabled_reason;
  assert.equal(extraUsageFromUsageReply(offNoReason), undefined, 'off with no reason, not reached');
  // No monthly limit, in euros, from extra_usage alone: the amount, with no limit.
  assert.deepEqual(billingFrom(reply('usage-pro-extra-unlimited'), account('pro')).reported, { used: 8.4, currency: 'EUR' });
  // On, but with a reason it is off on either block: none, and the line is the windows alone.
  assert.equal(extraUsageFromUsageReply(reply('usage-pro-extra-on-disabled-reason')), undefined);
  assert.deepEqual(billingFrom(reply('usage-pro-extra-on-disabled-reason'), account('pro')), { billing: 'plan', kind: 'Claude Pro' });
  const spendOff = structuredClone(on);
  spendOff.rate_limits.spend.disabled_reason = 'synthetic_reason';
  assert.equal(extraUsageFromUsageReply(spendOff), undefined, 'a reason on spend alone');
  // Missing or malformed blocks: none, or the other block's figure.
  const noBlocks = structuredClone(on);
  delete noBlocks.rate_limits.extra_usage;
  delete noBlocks.rate_limits.spend;
  assert.deepEqual(billingFrom(noBlocks, account('pro')), { billing: 'plan', kind: 'Claude Pro' });
  const nulls = structuredClone(on);
  nulls.rate_limits.extra_usage = null;
  nulls.rate_limits.spend = null;
  assert.equal(extraUsageFromUsageReply(nulls), undefined);
  const spendOnly = structuredClone(on);
  delete spendOnly.rate_limits.extra_usage;
  spendOnly.rate_limits.spend.used = { amount_minor: 1234, currency: 'jpy', exponent: 0 };
  spendOnly.rate_limits.spend.limit = { amount_minor: 10000, currency: 'JPY', exponent: 0 };
  assert.deepEqual(extraUsageFromUsageReply(spendOnly), { used: 1234, currency: 'JPY', limit: 10000, pct: 25, note: 'Synthetic disclaimer about extra usage.' });
  const badSpend = structuredClone(on);
  badSpend.rate_limits.spend.used = 'x';
  assert.deepEqual(extraUsageFromUsageReply(badSpend), { used: 12.5, currency: 'USD', limit: 50, pct: 25 }, 'a bad spend amount falls back to extra_usage');
  for (const junk of [undefined, null, 'x', [], {}, { rate_limits: 'x' }, { rate_limits: { extra_usage: [], spend: 7 } }]) {
    assert.equal(extraUsageFromUsageReply(junk), undefined, JSON.stringify(junk));
  }
});

test('"reached" on the Extra usage figure only with a monthly limit, as Claude Code\'s /usage says it (SA-176)', () => {
  const proOff = reply('usage-pro-extra-off');
  const pro = account('pro');
  // 1. On, the limit reached, and no monthly limit in either block: the amount alone, never "reached" (/usage shows
  // "Unlimited" for Pro and Max, "$X spent" for Team and Enterprise).
  const noLimit = reply('usage-pro-extra-reached-no-limit');
  assert.deepEqual(extraUsageFromUsageReply(noLimit), { used: 12.5, currency: 'USD', note: 'Synthetic disclaimer.' });
  assert.deepEqual(billingFrom(noLimit, pro), { billing: 'plan', kind: 'Claude Pro', reported: { used: 12.5, currency: 'USD', note: 'Synthetic disclaimer.' } });
  const noLimitExtraOnly = structuredClone(noLimit);
  delete noLimitExtraOnly.rate_limits.spend;
  assert.deepEqual(extraUsageFromUsageReply(noLimitExtraOnly), { used: 12.5, currency: 'USD' }, 'from extra_usage alone');
  // The same reply with the limit at 0 is no limit either.
  const zeroLimit = structuredClone(noLimit);
  zeroLimit.rate_limits.extra_usage.monthly_limit = 0;
  zeroLimit.rate_limits.spend.limit = { amount_minor: 0, currency: 'USD', exponent: 2 };
  assert.equal(extraUsageFromUsageReply(zeroLimit).reached, undefined, 'a limit of 0');
  // With a limit, reached as before.
  const withLimit = structuredClone(noLimit);
  withLimit.rate_limits.extra_usage.monthly_limit = 1250;
  assert.deepEqual(extraUsageFromUsageReply(withLimit), { used: 12.5, currency: 'USD', limit: 12.5, note: 'Synthetic disclaimer.', reached: true });

  // 2. The limit known only from extra_usage.monthly_limit (with decimal_places): the figure takes it, so it reads
  // "$X of $Y", on or off.
  const offAtLimit = structuredClone(proOff);
  offAtLimit.rate_limits.extra_usage.spend_limit_reached = true;
  offAtLimit.rate_limits.spend.limit = { amount_minor: 2000, currency: 'EUR', exponent: 2 };
  assert.deepEqual(extraUsageFromUsageReply(offAtLimit), { used: 0, currency: 'USD', limit: 20, pct: 0, note: 'Synthetic disclaimer.', reached: true }, 'spend.limit in another currency');
  offAtLimit.rate_limits.extra_usage.currency = 'EUR';
  assert.equal(extraUsageFromUsageReply(offAtLimit), undefined, 'no limit in the figure\'s currency: none while off');
  const onNoSpendLimit = structuredClone(reply('usage-max-extra-on'));
  delete onNoSpendLimit.rate_limits.spend.limit;
  assert.deepEqual(extraUsageFromUsageReply(onNoSpendLimit), { used: 12.5, currency: 'USD', limit: 50, pct: 25, note: 'Synthetic disclaimer about extra usage.' }, 'on, the limit from extra_usage');
  const yen = structuredClone(onNoSpendLimit);
  yen.rate_limits.spend.used = { amount_minor: 1234, currency: 'JPY', exponent: 0 };
  Object.assign(yen.rate_limits.extra_usage, { currency: 'JPY', decimal_places: 0, monthly_limit: 10000, utilization: null });
  assert.deepEqual(extraUsageFromUsageReply(yen), { used: 1234, currency: 'JPY', limit: 10000, note: 'Synthetic disclaimer about extra usage.' }, 'decimal_places 0');

  // 3. disabled_reason "org_spend_cap_reached" counts as reached, with spend_limit_reached false.
  const cap = reply('usage-pro-extra-org-cap-reached');
  const capped = { used: 20, currency: 'USD', limit: 20, pct: 100, note: 'Synthetic disclaimer.', reached: true };
  assert.deepEqual(extraUsageFromUsageReply(cap), capped);
  assert.deepEqual(billingFrom(cap, pro), { billing: 'plan', kind: 'Claude Pro', reported: capped });
  for (const [block, other] of [['extra_usage', 'spend'], ['spend', 'extra_usage']]) {
    const one = structuredClone(cap);
    one.rate_limits[other].disabled_reason = 'synthetic_reason';
    assert.equal(extraUsageFromUsageReply(one).reached, true, `the reason on ${block} alone`);
  }
  // Subject to the first rule: with no monthly limit, no row while off.
  const capNoLimit = structuredClone(cap);
  capNoLimit.rate_limits.extra_usage.monthly_limit = null;
  capNoLimit.rate_limits.spend.limit = null;
  assert.equal(extraUsageFromUsageReply(capNoLimit), undefined, 'org cap, no limit');
  // Other reasons are off, not reached, as /usage reads them (doc section 11).
  for (const reason of ['org_level_disabled_until', 'out_of_credits', 'org_level_disabled', 'member_level_disabled']) {
    const other = structuredClone(cap);
    other.rate_limits.extra_usage.disabled_reason = reason;
    other.rate_limits.spend.disabled_reason = reason;
    assert.equal(extraUsageFromUsageReply(other), undefined, reason);
  }
});

test("an Enterprise seat billed by usage (a real reply's shape): Claude Code's own spend figure and limit, from rate_limits.spend", () => {
  const b = billingFrom(reply('usage-enterprise-spend-limit'), account('enterprise'));
  assert.deepEqual(b, {
    billing: 'usage',
    kind: 'Claude Enterprise, billed by usage',
    reported: { used: 125.5, currency: 'USD', limit: 500, pct: 25, note: 'Synthetic disclaimer about how spend is counted.' },
  });
  // An older shape with extra_usage only, in cents.
  assert.deepEqual(billingFrom(reply('usage-enterprise-extra-usage-only'), account('enterprise')).reported, { used: 125.5, currency: 'USD', limit: 500, pct: 25.1 });
  // Spend and extra usage off, with numbers: still billed by usage (no windows), but no figure of Claude Code's.
  assert.deepEqual(billingFrom(reply('usage-enterprise-spend-off'), account('enterprise')), { billing: 'usage', kind: 'Claude Enterprise, billed by usage' });
  // No limit reported: the amount alone.
  assert.deepEqual(billingFrom(reply('usage-enterprise-spend'), account('enterprise')), { billing: 'usage', kind: 'Claude Enterprise, billed by usage', reported: { used: 42, currency: 'USD' } });
  // A plan name, no windows and no spend reported: still billed by usage, and the line sums this computer's sessions.
  assert.deepEqual(billingFrom(reply('usage-enterprise-nothing'), account('enterprise')), { billing: 'usage', kind: 'Claude Enterprise, billed by usage' });
  // With no account, the plan's name comes from subscription_type.
  assert.equal(billingFrom(reply('usage-enterprise-nothing'), undefined).kind, 'Claude Enterprise, billed by usage');
  // A Team seat in euros: minor units of its currency.
  assert.deepEqual(billingFrom(reply('usage-team-eur'), undefined), { billing: 'usage', kind: 'Claude Team, billed by usage', reported: { used: 10, currency: 'EUR', limit: 200, pct: 5 } });
});

test('an Enterprise login with no figures to give, or whose usage page did not answer, says nothing', () => {
  assert.equal(billingFrom(reply('usage-enterprise-no-scope'), account('enterprise')), undefined);
  assert.equal(billingFrom(reply('usage-enterprise-unanswered'), account('enterprise')), undefined);
  for (const junk of [undefined, null, 'x', [], {}, { rate_limits_available: 'no' }]) assert.equal(billingFrom(junk, account('api-key')), undefined, JSON.stringify(junk));
});

test('a spend figure only while extra usage is on, or its limit reached; never because the blocks are there', () => {
  const with_ = (extra_usage, spend) => ({ rate_limits: { extra_usage, ...(spend ? { spend } : {}) } });
  assert.equal(spendFromUsageReply(with_({ is_enabled: false, monthly_limit: 2000, used_credits: 150, utilization: 7.5, currency: 'USD' })), undefined);
  assert.equal(spendFromUsageReply(with_({ is_enabled: true, used_credits: null })), undefined);
  assert.equal(spendFromUsageReply(with_({ is_enabled: true, used_credits: -1 })), undefined);
  assert.equal(spendFromUsageReply({ rate_limits: { spend: { enabled: false, used: { amount_minor: 5, currency: 'USD', exponent: 2 } } } }), undefined);
  // Off because the limit was reached: still the figure, from spend when it is there.
  const money = (amount_minor, currency = 'USD', exponent = 2) => ({ amount_minor, currency, exponent });
  assert.deepEqual(
    spendFromUsageReply(with_({ is_enabled: false, spend_limit_reached: true, monthly_limit: 1000, used_credits: 1000, utilization: 100, currency: 'USD' }, { enabled: false, used: money(1000), limit: money(1000), percent: 100 })),
    { used: 10, currency: 'USD', limit: 10, pct: 100 },
  );
  assert.deepEqual(spendFromUsageReply(with_({ is_enabled: false, spend_limit_reached: true, monthly_limit: 1000, used_credits: 1000, utilization: 100, currency: 'USD' })), { used: 10, currency: 'USD', limit: 10, pct: 100 });
  // spend: the exponent decides the unit; a limit in another currency, or of 0, is no limit; a bad amount falls back
  // to extra_usage.
  assert.deepEqual(spendFromUsageReply({ rate_limits: { spend: { enabled: true, used: money(1234, 'eur', 3), limit: money(5000, 'GBP'), percent: 9 } } }), { used: 1.234, currency: 'EUR' });
  assert.deepEqual(spendFromUsageReply({ rate_limits: { spend: { enabled: true, used: money(100), limit: money(0), percent: 9 } } }), { used: 1, currency: 'USD' });
  assert.deepEqual(spendFromUsageReply(with_({ is_enabled: true, used_credits: 300, currency: 'USD', decimal_places: 2 }, { enabled: true, used: { amount_minor: 'x' } })), { used: 3, currency: 'USD' });
  // extra_usage: decimal_places when sent, else the currency's; a currency that is not a code is US dollars.
  assert.deepEqual(spendFromUsageReply(with_({ is_enabled: true, used_credits: 250, currency: '$$' })), { used: 2.5, currency: 'USD' });
  assert.deepEqual(spendFromUsageReply(with_({ is_enabled: true, used_credits: 250, monthly_limit: 1000, currency: 'JPY' })), { used: 250, currency: 'JPY', limit: 1000 });
  assert.deepEqual(spendFromUsageReply(with_({ is_enabled: true, used_credits: 250, currency: 'USD', decimal_places: 0 })), { used: 250, currency: 'USD' });
});

test('stored billing is read back only when usable, and compared without its time', () => {
  const NOW = 1_800_000_000_000;
  assert.deepEqual(normalizeBilling({ billing: 'api', at: NOW, kind: 'API key' }), { billing: 'api', at: NOW, kind: 'API key' });
  assert.deepEqual(normalizeBilling({ billing: 'plan', at: NOW, extra: 1 }), { billing: 'plan', at: NOW });
  const usage = { billing: 'usage', at: NOW, kind: 'Claude Enterprise, billed by usage', reported: { used: 1.5, currency: 'USD', limit: 10, pct: 15, note: 'A note.' } };
  assert.deepEqual(normalizeBilling(usage), usage);
  assert.deepEqual(normalizeBilling({ ...usage, reported: { used: 'x', currency: 'USD' } }), { billing: 'usage', at: NOW, kind: usage.kind }, 'a bad figure is dropped');
  assert.deepEqual(normalizeBilling({ billing: 'api', at: NOW, reported: usage.reported }), { billing: 'api', at: NOW }, 'API billing has no figure');
  // A plan's extra usage (SA-161), reached or not; `reached` is kept only when true.
  const plan = { billing: 'plan', at: NOW, kind: 'Claude Max', reported: { used: 50, currency: 'USD', limit: 50, pct: 100, reached: true } };
  assert.deepEqual(normalizeBilling(plan), plan);
  assert.deepEqual(normalizeBilling({ ...plan, reported: { used: 5, currency: 'USD', reached: 'yes' } }).reported, { used: 5, currency: 'USD' });
  // "Reached" with no monthly limit, as an older build stored it (SA-176): dropped.
  assert.deepEqual(normalizeBilling({ ...plan, reported: { used: 5, currency: 'USD', reached: true } }).reported, { used: 5, currency: 'USD' });
  assert.equal(sameBilling(plan, { ...plan, reported: { ...plan.reported, reached: undefined } }), false, 'reaching the limit is a change');
  assert.equal(sameBilling(plan, { billing: 'plan', kind: 'Claude Max' }), false, 'extra usage turned off is a change');
  for (const junk of [undefined, null, {}, { billing: 'api' }, { billing: 'free', at: NOW }, { billing: 'api', at: 'now' }]) {
    assert.equal(normalizeBilling(junk), undefined, JSON.stringify(junk));
  }
  assert.equal(sameBilling(usage, { ...usage, at: NOW + 5 }), true);
  assert.equal(sameBilling(usage, { ...usage, reported: { ...usage.reported, used: 2 } }), false);
  assert.equal(sameBilling({ billing: 'api', kind: 'API key' }, { billing: 'api', kind: 'Console login' }), false);
  assert.equal(sameBilling(undefined, { billing: 'plan' }), false);
});

test("Claude Code's markdown disclaimer reads as plain text in the tooltip note (SA-414)", () => {
  assert.equal(
    plainNote('Usage credits cover you when you hit your plan limits. [Learn more](https://example.com/synthetic)'),
    'Usage credits cover you when you hit your plan limits. Learn more: https://example.com/synthetic',
  );
  assert.equal(plainNote('See [one](https://example.com/a) and [two](https://example.com/b).'), 'See one: https://example.com/a and two: https://example.com/b.');
  assert.equal(plainNote('A **bold** and `code` note.'), 'A bold and code note.');
  assert.equal(plainNote('Synthetic note with no markup (see above) [1].'), 'Synthetic note with no markup (see above) [1].');
  const r = { rate_limits: { spend: { enabled: true, used: { amount_minor: 100, currency: 'USD', exponent: 2 }, disclaimer: 'Synthetic. [Learn more](https://example.com/synthetic)' } } };
  assert.equal(spendFromUsageReply(r).note, 'Synthetic. Learn more: https://example.com/synthetic');
});
