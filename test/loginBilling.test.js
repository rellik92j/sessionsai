// How the login is billed (src/loginBilling.ts, SA-160): from get_usage's reply and what initialize's `account` (or a
// turn's init) says. The fixture's shapes are Claude Code 2.1.333's, from its bundled schema and code and from checks
// with made-up credentials; every value is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { accountFromInitialize, accountFromInitKeySource, billingFrom, noApiKeyInUse, normalizeBilling, sameBilling, spendFromUsageReply } = require('../out/loginBilling');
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
  assert.deepEqual(billingFrom(noPlan, { apiKeySource: 'somethingNew' }), { billing: 'api', kind: 'API key (somethingNew)' });
  // A CLI whose initialize said nothing: the key source from a turn's init.
  assert.deepEqual(billingFrom(noPlan, accountFromInitKeySource(inits[0].apiKeySource)), { billing: 'api', kind: 'API key' });
});

test('Bedrock and Vertex are billed through the API', () => {
  const noPlan = reply('usage-no-plan');
  assert.deepEqual(billingFrom(noPlan, account('bedrock')), { billing: 'api', kind: 'Amazon Bedrock' });
  assert.deepEqual(billingFrom(noPlan, account('vertex')), { billing: 'api', kind: 'Google Vertex AI' });
  assert.deepEqual(billingFrom(noPlan, { apiProvider: 'foundry' }), { billing: 'api', kind: 'Microsoft Foundry' });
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
  for (const name of ['api-key', 'api-key-over-claude-ai', 'console', 'key-helper', 'bedrock', 'vertex']) {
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
  assert.deepEqual(billingFrom(reply('usage-pro'), account('pro')), { billing: 'plan', kind: 'Claude Pro' });
  assert.deepEqual(billingFrom(reply('usage-pro'), undefined), { billing: 'plan', kind: 'Claude Pro' });
  // A real Pro reply's shape: windows, and spend and extra_usage blocks with numbers but off. The windows, as before.
  const pro = reply('usage-pro-extra-off');
  assert.deepEqual(billingFrom(pro, account('pro')), { billing: 'plan', kind: 'Claude Pro' });
  assert.equal(spendFromUsageReply(pro), undefined, 'extra usage off is no spend figure');
  assert.deepEqual(limitsFromUsageReply(pro).windows.map((w) => [w.id, w.usedPct]), [['five_hour', 30], ['seven_day', 10]]);
  // The same with extra usage on: still the plan and its windows (its extra-usage spend is not shown).
  const on = structuredClone(pro);
  on.rate_limits.spend.enabled = true;
  on.rate_limits.extra_usage.is_enabled = true;
  assert.deepEqual(billingFrom(on, account('pro')), { billing: 'plan', kind: 'Claude Pro' });
  assert.deepEqual(limitsFromUsageReply(on).windows.map((w) => [w.id, w.usedPct]), [['five_hour', 30], ['seven_day', 10]]);
  // Pro and Max always have windows: one with none keeps the plan line, whatever extra usage it reports.
  assert.equal(billingFrom(reply('usage-pro-no-windows'), account('pro')), undefined);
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
  assert.deepEqual(normalizeBilling({ billing: 'api', at: NOW, reported: usage.reported }), { billing: 'api', at: NOW }, 'only usage billing has a figure');
  for (const junk of [undefined, null, {}, { billing: 'api' }, { billing: 'free', at: NOW }, { billing: 'api', at: 'now' }]) {
    assert.equal(normalizeBilling(junk), undefined, JSON.stringify(junk));
  }
  assert.equal(sameBilling(usage, { ...usage, at: NOW + 5 }), true);
  assert.equal(sameBilling(usage, { ...usage, reported: { ...usage.reported, used: 2 } }), false);
  assert.equal(sameBilling({ billing: 'api', kind: 'API key' }, { billing: 'api', kind: 'Console login' }), false);
  assert.equal(sameBilling(undefined, { billing: 'plan' }), false);
});
