// SA-312: what a Claude Code session last ran with (permission mode, model, effort), read from its log, and what Chat
// here's pickers start on from it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseSession } = require('../out/sessionParser');
const { lastUsedMode, lastUsedModel, lastUsedEffort, STANDARD_CONTEXT } = require('../out/lastUsed');

const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const prompt = (text, extra = {}) => ({ type: 'user', message: { role: 'user', content: text }, cwd: 'C:\\repo', timestamp: '2026-12-01T10:00:00.000Z', ...extra });
const reply = (id, extra = {}, usage = { input_tokens: 10, output_tokens: 5 }) => ({
  type: 'assistant',
  message: { id, role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Done.' }], usage },
  timestamp: '2026-12-01T10:00:05.000Z',
  ...extra,
});
const parse = (text) => parseSession(text, 'f', 'p', 'id');

test('the scan reads the last mode, model and effort of the main thread, skipping sidechains and odd shapes', () => {
  const s = parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'last-used-picks.jsonl'), 'utf8'));
  // The last permission-mode record and prompt said auto; the sidechain's bypassPermissions, an object for a mode and
  // an unknown record type do not count.
  assert.equal(s.permissionMode, 'auto');
  assert.equal(s.modeBeforePlan, undefined);
  // The last main-thread reply ran Haiku at medium; the subagent's Sonnet at max does not count.
  assert.equal(s.model, 'claude-haiku-5-5');
  assert.equal(s.usage.effort, 'medium');
  // The most prompt tokens one main-thread request sent.
  assert.equal(s.usage.peakContext, 3125);
  // The rest of the log still reads as before.
  assert.equal(s.promptCount, 2);
  assert.equal(s.lastPrompt, 'Now tidy the wording');
});

test('the scan: a mode from a prompt record alone, none at all, and the mode before plan', () => {
  assert.equal(parse(jsonl(prompt('hi', { permissionMode: 'acceptEdits' }), reply('m1'))).permissionMode, 'acceptEdits');
  const none = parse(jsonl(prompt('hi'), reply('m1')));
  assert.equal(none.permissionMode, undefined);
  assert.equal(none.usage.effort, undefined);
  const plan = parse(jsonl(prompt('hi', { permissionMode: 'acceptEdits' }), reply('m1'), { type: 'permission-mode', permissionMode: 'plan' }));
  assert.equal(plan.permissionMode, 'plan');
  assert.equal(plan.modeBeforePlan, 'acceptEdits');
  // Each record that names a mode counts, so a later reading of the same log can be told from an older one (SA-829).
  assert.deepEqual([none.modeNotes, plan.modeNotes], [undefined, 2]);
  // Plan approved: Claude Code writes the mode it goes on in.
  const approved = parse(jsonl(prompt('hi', { permissionMode: 'plan' }), reply('m1'), { type: 'permission-mode', permissionMode: 'auto' }));
  assert.equal(approved.permissionMode, 'auto');
  assert.equal(approved.modeBeforePlan, undefined);
  // An empty string is no mode.
  assert.equal(parse(jsonl(prompt('hi', { permissionMode: '' }))).permissionMode, undefined);
});

test('lastUsedMode: a mode the picker offers, the start mode, none, and modes Chat here never starts in', () => {
  const s = (permissionMode, modeBeforePlan) => ({ permissionMode, modeBeforePlan });
  assert.deepEqual(lastUsedMode(s('auto'), 'ask'), { mode: 'auto', beforePlan: undefined });
  assert.deepEqual(lastUsedMode(s('acceptEdits'), 'auto'), { mode: 'acceptEdits', beforePlan: undefined });
  // Claude Code's `default` is Ask me.
  assert.deepEqual(lastUsedMode(s('default'), 'auto'), { mode: 'ask', beforePlan: undefined });
  // The mode the tab starts in anyway: nothing to seed, so the picker stays as it was ("Claude Code default").
  assert.deepEqual(lastUsedMode(s('default'), 'ask'), {});
  assert.deepEqual(lastUsedMode(s('auto'), 'auto'), {});
  // `default` where the tab starts in Deny all: the log cannot tell the two apart, so Deny all stays.
  assert.deepEqual(lastUsedMode(s('default'), 'deny'), {});
  // Nothing recorded: the start mode.
  assert.deepEqual(lastUsedMode(s(undefined), 'ask'), {});
  // Never started in from the log: it is named for the tooltip instead.
  assert.deepEqual(lastUsedMode(s('bypassPermissions'), 'ask'), { unoffered: 'bypassPermissions' });
  assert.deepEqual(lastUsedMode(s('dontAsk'), 'auto'), { unoffered: 'dontAsk' });
  assert.deepEqual(lastUsedMode(s('someFutureMode'), 'ask'), { unoffered: 'someFutureMode' });
  // Claude Code's settings start the tab in bypassPermissions already (shown unlisted, as before): nothing to say.
  assert.deepEqual(lastUsedMode(s('bypassPermissions'), 'bypassPermissions'), {});
  // Plan, with the mode before it for the plan card's main approve button, and without one.
  assert.deepEqual(lastUsedMode(s('plan', 'acceptEdits'), 'ask'), { mode: 'plan', beforePlan: 'acceptEdits' });
  assert.deepEqual(lastUsedMode(s('plan', 'default'), 'ask'), { mode: 'plan', beforePlan: 'ask' });
  assert.deepEqual(lastUsedMode(s('plan'), 'ask'), { mode: 'plan', beforePlan: undefined });
  assert.deepEqual(lastUsedMode(s('plan', 'bypassPermissions'), 'ask'), { mode: 'plan', beforePlan: undefined });
});

test('lastUsedModel: the session model when it differs from the default, and never one that could drop a 1M window', () => {
  const s = (model, peakContext) => ({ model, usage: peakContext === undefined ? undefined : { peakContext } });
  // A model with no 1M form: started on, unless it is the default anyway (by alias or full name).
  assert.equal(lastUsedModel(s('claude-haiku-5-5'), 'opus[1m]'), 'claude-haiku-5-5');
  assert.equal(lastUsedModel(s('claude-haiku-5-5'), undefined), 'claude-haiku-5-5');
  assert.equal(lastUsedModel(s('claude-haiku-5-5'), 'haiku'), undefined);
  assert.equal(lastUsedModel(s('claude-haiku-5-5'), 'claude-haiku-5-5'), undefined);
  // Nothing recorded, or a value that cannot be passed as --model.
  assert.equal(lastUsedModel(s(undefined), 'opus'), undefined);
  assert.equal(lastUsedModel(s('-bad model'), 'opus'), undefined);
  // Above 200K tokens, the session ran with the 1M window: its [1m] form.
  assert.equal(lastUsedModel(s('claude-sonnet-5-5', STANDARD_CONTEXT + 1), 'opus'), 'claude-sonnet-5-5[1m]');
  // Haiku has no 1M form: passed as logged, whatever the peak.
  assert.equal(lastUsedModel(s('claude-haiku-4-5', 350_000), 'opus'), 'claude-haiku-4-5');
  // A family with a 1M form that stayed under 200K may have had either window: not started on.
  assert.equal(lastUsedModel(s('claude-sonnet-5-5', 150_000), 'opus'), undefined);
  assert.equal(lastUsedModel(s('claude-fable-5-1'), 'opus'), undefined);
  assert.equal(lastUsedModel(s('claude-opus-5', STANDARD_CONTEXT), 'haiku'), undefined);
  // The same model as the default, whatever its window: nothing, so the default (which may name [1m]) stays.
  assert.equal(lastUsedModel(s('claude-opus-5-6', 500_000), 'opus[1m]'), undefined);
  // The Opus before the one the alias stands for is another model (SA-483).
  assert.equal(lastUsedModel(s('claude-opus-5-5', 500_000), 'opus[1m]'), 'claude-opus-5-5[1m]');
  // Already in its [1m] form.
  assert.equal(lastUsedModel(s('claude-sonnet-5-5[1m]'), 'opus'), 'claude-sonnet-5-5[1m]');
});

test('the scan: the peak context counts only requests on the last model, so Opus past 200K then Haiku starts on plain Haiku', () => {
  const big = { input_tokens: 10, cache_read_input_tokens: 300_000, output_tokens: 5 };
  const opus = (id, usage) => {
    const r = reply(id, {}, usage);
    r.message.model = 'claude-opus-5-5';
    return r;
  };
  const switched = parse(jsonl(prompt('hi'), opus('m1', big), prompt('now on haiku'), reply('m2')));
  assert.equal(switched.model, 'claude-haiku-5-5');
  assert.equal(switched.usage.peakContext, 10);
  assert.equal(lastUsedModel(switched, 'opus'), 'claude-haiku-5-5');
  // Still on Opus at the end: its own peak counts, and it gets the [1m] form.
  const stayed = parse(jsonl(prompt('hi'), opus('m1', big), prompt('more'), opus('m2', { input_tokens: 10, output_tokens: 5 })));
  assert.equal(stayed.usage.peakContext, 300_010);
  assert.equal(lastUsedModel(stayed, 'haiku'), 'claude-opus-5-5[1m]');
});

test('lastUsedEffort: the last level when the picker offers it and it is not the default or managed', () => {
  const s = (effort) => ({ usage: { effort } });
  assert.equal(lastUsedEffort(s('medium'), 'high'), 'medium');
  assert.equal(lastUsedEffort(s('max'), undefined), 'max');
  assert.equal(lastUsedEffort(s('xhigh'), null), 'xhigh');
  assert.equal(lastUsedEffort(s('medium'), 'medium'), undefined);
  assert.equal(lastUsedEffort(s(undefined), 'high'), undefined);
  assert.equal(lastUsedEffort({}, 'high'), undefined);
  assert.equal(lastUsedEffort(s('ultra'), 'high'), undefined);
  // Managed settings give the level (SA-236): with nothing picked, theirs shows.
  assert.equal(lastUsedEffort(s('low'), 'high', true), undefined);
});
