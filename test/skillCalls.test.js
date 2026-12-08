const test = require('node:test');
const assert = require('node:assert/strict');
const { SkillCalls, copilotCallSucceeded, skillCallLoaded } = require('../out/tools');
const { parseSession } = require('../out/sessionParser');
const { collectHandoffFacts } = require('../out/handoff');

const use = (id, skill, name = 'Skill') => ({ type: 'tool_use', id, name, input: { skill } });
const result = (id, isError) => ({ type: 'tool_result', tool_use_id: id, content: 'x', ...(isError ? { is_error: true } : {}) });

test('SkillCalls: a call with an id and a result that is not an error gives its skill, once', () => {
  const calls = new SkillCalls();
  calls.call(use('t1', 'ship-change'));
  assert.equal(calls.size, 1);
  assert.equal(calls.result(result('t1')), 'ship-change');
  assert.equal(calls.size, 0);
  // The same result again: the call was forgotten.
  assert.equal(calls.result(result('t1')), undefined);
});

test('SkillCalls: the name is returned as logged, a leading / included', () => {
  const calls = new SkillCalls();
  calls.call(use('t1', '/ship-change'));
  assert.equal(calls.result(result('t1')), '/ship-change');
});

test('SkillCalls: an error result gives nothing and forgets the call', () => {
  const calls = new SkillCalls();
  calls.call(use('t1', 'missing-skill'));
  assert.equal(calls.result(result('t1', true)), undefined);
  assert.equal(calls.size, 0);
});

test('SkillCalls: a call with no result yet gives nothing', () => {
  const calls = new SkillCalls();
  calls.call(use('t1', 'ship-change'));
  assert.equal(calls.result(result('other')), undefined);
  assert.equal(calls.size, 1);
});

test('SkillCalls: a call with no id, no, an empty or a blank skill name, or another tool is ignored', () => {
  const calls = new SkillCalls();
  calls.call({ type: 'tool_use', name: 'Skill', input: { skill: 'ship-change' } });
  calls.call(use('t2', ''));
  calls.call(use('t7', '  '));
  calls.call({ type: 'tool_use', id: 't3', name: 'Skill', input: {} });
  calls.call({ type: 'tool_use', id: 't4', name: 'Skill' });
  calls.call(use('t5', 'ship-change', 'Read'));
  calls.call({ type: 'text', id: 't6', name: 'Skill', input: { skill: 'ship-change' } });
  calls.call(null);
  assert.equal(calls.size, 0);
  for (const id of ['t2', 't3', 't4', 't5', 't6', 't7']) {
    assert.equal(calls.result(result(id)), undefined);
  }
});

test('SkillCalls: only a tool_result block answers a call', () => {
  const calls = new SkillCalls();
  calls.call(use('t1', 'ship-change'));
  assert.equal(calls.result({ type: 'text', tool_use_id: 't1' }), undefined);
  assert.equal(calls.result(undefined), undefined);
  assert.equal(calls.size, 1);
});

test('a Skill call with an empty or whitespace-only name is left out of skill: and the handoff alike', () => {
  // Each blank call gets a result that is not an error, so only the name keeps it out.
  const log =
    [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [use('t1', ''), use('t3', '   '), use('t2', 'ship-change')] } },
      { type: 'user', uuid: 'u2', message: { role: 'user', content: [result('t1'), result('t3'), result('t2')] } },
    ]
      .map((r) => JSON.stringify(r))
      .join('\n') + '\n';
  assert.deepEqual(parseSession(log, 'f', 'p', '0f0f0f0f-3333-4333-8444-955566667777').skills, ['ship-change']);
  assert.deepEqual(collectHandoffFacts(log).skills, ['ship-change']);
});

test('copilotCallSucceeded: success: false or an error fails the call', () => {
  assert.equal(copilotCallSucceeded({ toolCallId: 'c1', success: true }), true);
  assert.equal(copilotCallSucceeded({ toolCallId: 'c1' }), true);
  assert.equal(copilotCallSucceeded({ toolCallId: 'c1', success: false }), false);
  assert.equal(copilotCallSucceeded({ toolCallId: 'c1', error: { message: 'boom' } }), false);
  assert.equal(copilotCallSucceeded({ toolCallId: 'c1', error: 'boom' }, true), false);
  assert.equal(copilotCallSucceeded(undefined), true);
});

test('copilotCallSucceeded: a skill call reporting found: "false" failed, whatever success says', () => {
  const tel = (found) => ({ success: true, toolTelemetry: { properties: { found } } });
  assert.equal(copilotCallSucceeded(tel('true'), true), true);
  assert.equal(copilotCallSucceeded(tel('false'), true), false);
  assert.equal(copilotCallSucceeded(tel(false), true), false);
  // Only a skill call is judged by found.
  assert.equal(copilotCallSucceeded(tel('false')), true);
  // Telemetry missing or the wrong shape does not fail a call.
  assert.equal(copilotCallSucceeded({ success: true, toolTelemetry: null }, true), true);
  assert.equal(copilotCallSucceeded({ success: true, toolTelemetry: { properties: 'x' } }, true), true);
});

test('skillCallLoaded: a parsed skill call counts only with a non-blank skill and a result that is not an error', () => {
  const part = (over) => ({ kind: 'tool_use', name: 'Skill', input: '{}', args: { skill: 'ship-change' }, ...over });
  assert.equal(skillCallLoaded(part({ result: { text: 'ok', isError: false } })), true);
  assert.equal(skillCallLoaded(part({ name: 'skill', result: { text: 'ok', isError: false } })), true);
  // No result yet (still running, or a call with no id that nothing could pair).
  assert.equal(skillCallLoaded(part({})), false);
  assert.equal(skillCallLoaded(part({ id: undefined })), false);
  assert.equal(skillCallLoaded(part({ result: { text: 'Unknown skill', isError: true } })), false);
  assert.equal(skillCallLoaded(part({ args: { skill: '' }, result: { text: 'ok', isError: false } })), false);
  assert.equal(skillCallLoaded(part({ args: { skill: '  ' }, result: { text: 'ok', isError: false } })), false);
  assert.equal(skillCallLoaded(part({ args: { skill: '', name: 'ship-change' }, result: { text: 'ok', isError: false } })), false);
  assert.equal(skillCallLoaded(part({ args: undefined, result: { text: 'ok', isError: false } })), false);
  assert.equal(skillCallLoaded(part({ name: 'Read', result: { text: 'ok', isError: false } })), false);
});
