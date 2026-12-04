// Claude's plans (ExitPlanMode) in the logged transcript (SA-228): the plan as markdown and whether it was approved,
// drawn as the chat's plan card, not as a tool row whose decline reads as a failure. Record shapes from Claude Code
// 2.1.3xx logs: a terminal rejection with the user's note (toolDenialKind, userFeedback, permissionDecision), an
// approval (toolUseResult {plan, isAgent, filePath}, then a plan_mode_exit attachment and a permission-mode record),
// and Chat here's own deny message. The words, ids and paths are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { loggedPlan, renderLoggedPlan, settleLoggedPlan, planModeName } = require('../out/loggedPlans');

const read = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', name), 'utf8');
const toolsOf = (entries) => entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
const plans = () => toolsOf(parseTranscript(read('exit-plan-mode.jsonl')));

test('a plan the user rejected at the terminal is declined with their note, not failed', () => {
  const [rejected] = plans();
  assert.equal(rejected.name, 'ExitPlanMode');
  assert.deepEqual(rejected.plan, {
    plan: '# Greeting\n\n1. Add a **greet** function.\n2. Test it.',
    outcome: 'declined',
    note: 'Name the function hello, not greet.',
  });
  const html = renderLoggedPlan(rejected.plan, rejected.id);
  assert.match(html, /class="chat-permission logged-plan denied"/);
  assert.match(html, /Plan not approved/);
  assert.match(html, /You said: Name the function hello, not greet\./);
  assert.doesNotMatch(html, /Failed|codicon-error/);
  assert.doesNotMatch(html, /data-ask-call/, 'only a call with no result yet is marked for the page to hide');
});

test('an approved plan is drawn as markdown, with the mode the session went on in', () => {
  const approved = plans()[1];
  assert.deepEqual(approved.plan, { plan: '# Greeting\n\n1. Add a **hello** function.\n2. Test it.', outcome: 'approved', mode: 'auto' });
  const html = renderLoggedPlan(approved.plan, approved.id);
  assert.match(html, /class="chat-permission logged-plan allowed"/);
  assert.match(html, /<div class="perm-plan md"><h1>Greeting<\/h1>\n<ol>\n<li>Add a <strong>hello<\/strong> function\.<\/li>/);
  assert.match(html, /perm-outcome allowed[\s\S]*Plan approved: Claude went on in Auto/);
  assert.doesNotMatch(html, /&quot;plan&quot;|\\n/, 'no raw JSON');
  assert.doesNotMatch(html, /<input|<button/, 'nothing to answer in the transcript');
});

test("Chat here's Keep planning with note is declined with the note; a mode logged after the next prompt is not the plan's", () => {
  const [, , kept, approved] = plans();
  assert.deepEqual(kept.plan, { plan: '# Farewell\n\n- Say goodbye.', outcome: 'declined', note: 'Wave as well.' });
  assert.match(renderLoggedPlan(kept.plan), /Plan not approved[\s\S]*You said: Wave as well\./);
  // Its permission-mode record comes after the user's next prompt, when they may have picked another mode.
  assert.deepEqual(approved.plan, { plan: '# Farewell\n\n- Say goodbye.\n- Wave.', outcome: 'approved' });
  const html = renderLoggedPlan(approved.plan);
  assert.match(html, /<span>Plan approved<\/span>/);
  assert.doesNotMatch(html, /went on in/);
});

test('a call with no plan in its input takes it from toolUseResult; a hook, an error and no result yet', () => {
  const [, , , , older, hooked, failed, open] = plans();
  assert.deepEqual(older.plan, { plan: 'Tidy up.', outcome: 'approved' });
  assert.equal(hooked.plan.outcome, 'hook');
  assert.match(renderLoggedPlan(hooked.plan), /Plan not approved\. Declined by a hook/);
  assert.deepEqual(failed.plan, { plan: 'Again.', outcome: 'error', told: 'You are not in plan mode. This tool is only for exiting plan mode after writing a plan.' });
  assert.match(renderLoggedPlan(failed.plan), /Plan not approved[\s\S]*Claude was told: You are not in plan mode\./);
  // The log ends before the last call's result: the plan, and no outcome yet.
  assert.deepEqual(open.plan, { plan: '# Last\n\nOne more step.' });
  const html = renderLoggedPlan(open.plan, open.id);
  assert.match(html, /logged-plan pending" data-ask-call="toolu_01PlanFixture00000000008"/);
  assert.match(html, /No answer recorded/);
});

test('every ExitPlanMode call is a plan card, plan or not; odd shapes never throw, and text is escaped', () => {
  for (const input of [undefined, null, 'x', [], {}, { plan: '' }, { plan: '   ' }, { plan: 3 }]) {
    assert.deepEqual(loggedPlan(input), {}, JSON.stringify(input));
  }
  const empty = loggedPlan({});
  settleLoggedPlan(empty, { text: 'User has approved your plan.', isError: false }, 'Error: x');
  assert.deepEqual(empty, { outcome: 'approved' });
  const html = renderLoggedPlan(empty);
  assert.doesNotMatch(html, /perm-plan/, 'no plan, no empty box');
  assert.match(html, /Plan approved/);

  const raw = loggedPlan({ plan: '<script>bad()</script> and <b>bold</b>' });
  settleLoggedPlan(raw, { text: 'x', isError: true, declined: true, declinedBy: 'user', note: '<i>no</i>' });
  const shown = renderLoggedPlan(raw);
  assert.doesNotMatch(shown, /<script|<b>bold|<i>no/);
  assert.match(shown, /&lt;script&gt;/);
  assert.match(shown, /You said: &lt;i&gt;no&lt;\/i&gt;/);

  assert.equal(planModeName('default'), 'Ask me');
  assert.equal(planModeName('acceptEdits'), 'Accept edits');
  for (const odd of ['plan', 'dontAsk', 'toString', '__proto__', undefined]) {
    assert.equal(planModeName(odd), undefined, String(odd));
  }
  const unnamed = { outcome: 'approved', mode: 'toString' };
  assert.match(renderLoggedPlan(unnamed), /<span>Plan approved<\/span>/);
});
