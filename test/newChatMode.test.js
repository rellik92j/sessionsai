const test = require('node:test');
const assert = require('node:assert/strict');
const { newChatModeItems, claudeCodeModeDetail, settingValueFor } = require('../out/newChatMode');

test("the picker lists Claude Code's settings first, then the five modes in the chat picker's order", () => {
  const items = newChatModeItems(undefined, {}, true);
  assert.deepEqual(
    items.map((i) => [i.value, i.label]),
    [
      ['claudeCode', "Claude Code's settings"],
      ['ask', 'Ask me'],
      ['acceptEdits', 'Accept edits'],
      ['plan', 'Plan'],
      ['auto', 'Auto'],
      ['deny', 'Decline prompts'],
    ],
  );
  assert.ok(items.every((i) => i.detail.length > 0), 'every row says what it does');
});

test('the row the setting names is marked current; a missing or unknown value is Claude Code\'s settings', () => {
  const current = (setting) => newChatModeItems(setting, {}, true).filter((i) => i.current).map((i) => [i.value, i.description]);
  assert.deepEqual(current('plan'), [['plan', 'current']]);
  assert.deepEqual(current('deny'), [['deny', 'current']]);
  assert.deepEqual(current('claudeCode'), [['claudeCode', 'current']]);
  assert.deepEqual(current(undefined), [['claudeCode', 'current']]);
  assert.deepEqual(current('bypassPermissions'), [['claudeCode', 'current']]);
  assert.deepEqual(current(42), [['claudeCode', 'current']]);
  assert.ok(newChatModeItems('plan', {}, true).filter((i) => !i.current).every((i) => i.description === undefined));
});

test("the Claude Code row's detail names the mode its settings give, as the chat's picker names it, and the file", () => {
  assert.equal(claudeCodeModeDetail({ mode: { value: 'auto', source: 'user' } }, true), 'Auto, from your ~/.claude/settings.json');
  assert.equal(claudeCodeModeDetail({ mode: { value: 'acceptEdits', source: 'project' } }, true), "Accept edits, from the project's .claude/settings.json");
  assert.equal(claudeCodeModeDetail({ mode: { value: 'plan', source: 'local' } }, true), "Plan, from the project's .claude/settings.local.json");
  // Claude Code's `default` is the picker's Ask me.
  assert.equal(claudeCodeModeDetail({ mode: { value: 'default', source: 'managed' } }, true), 'Ask me, from managed settings');
  // A mode the picker has no entry for keeps its CLI name.
  assert.equal(claudeCodeModeDetail({ mode: { value: 'dontAsk', source: 'user' } }, true), 'dontAsk, from your ~/.claude/settings.json');
  // No settings file sets one: Claude Code's own default, Ask me.
  assert.equal(claudeCodeModeDetail({}, true), 'Ask me: none of your Claude Code settings sets a mode');
  // The model and effort the settings give do not matter here.
  assert.equal(claudeCodeModeDetail({ model: { value: 'haiku', source: 'user' } }, true), 'Ask me: none of your Claude Code settings sets a mode');
  // Read with no project folder, a project's own settings may still set another.
  assert.equal(claudeCodeModeDetail({ mode: { value: 'auto', source: 'user' } }, false), "Auto, from your ~/.claude/settings.json; a project's own .claude settings can set another");
  assert.equal(claudeCodeModeDetail({}, false), "Ask me: none of your Claude Code settings sets a mode; a project's own .claude settings can set another");
  assert.equal(newChatModeItems('ask', { mode: { value: 'auto', source: 'user' } }, true)[0].detail, 'Auto, from your ~/.claude/settings.json');
});

test("picking Claude Code's settings removes the setting (its default); a mode is written as itself", () => {
  assert.equal(settingValueFor('claudeCode'), undefined);
  for (const m of ['ask', 'acceptEdits', 'plan', 'auto', 'deny']) {
    assert.equal(settingValueFor(m), m);
  }
});
