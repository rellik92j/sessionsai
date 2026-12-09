// How the Overview labels its cost by the sources it counts (media/costLabel.js, SA-340): Claude Code at API prices,
// Copilot CLI as an estimate named in the label, and VS Code Chat, whose logs record no usage, called out as not counted.
const test = require('node:test');
const assert = require('node:assert/strict');
const { costLabel } = require('../media/costLabel.js');

const NOT_COUNTED = ' <span class="muted">VS Code Chat not counted</span>';

test('costLabel: Claude Code alone is plain Cost at API prices', () => {
  for (const shown of [undefined, [], ['claude']]) {
    const c = costLabel(shown);
    assert.equal(c.label, 'Cost');
    assert.equal(c.sub, 'at Claude API prices');
    assert.equal(c.title, 'What these sessions would cost at Claude API prices, subagents included');
  }
});

test('costLabel: Copilot CLI names the estimate in the label', () => {
  const only = costLabel(['copilot-cli']);
  assert.equal(only.label, 'Estimated cost');
  assert.equal(only.sub, 'estimated from Copilot AI credits');
  assert.match(only.title, /^Copilot CLI sessions: estimated from the AI credits/);
  assert.doesNotMatch(only.title, /Claude Code sessions/);

  const mixed = costLabel(['claude', 'copilot-cli']);
  assert.equal(mixed.label, 'Cost (Copilot estimated)');
  assert.equal(mixed.sub, 'at Claude API prices and Copilot estimates');
  assert.match(mixed.title, /^Claude Code sessions: what they would cost at Claude API prices\. Copilot CLI sessions: estimated/);
  assert.doesNotMatch(mixed.label, /Claude only|not counted/);
});

test('costLabel: VS Code Chat shown adds "VS Code Chat not counted", and only then', () => {
  const cases = [
    [['claude', 'vscode-chat'], 'Cost'],
    [['copilot-cli', 'vscode-chat'], 'Estimated cost'],
    [['claude', 'copilot-cli', 'vscode-chat'], 'Cost (Copilot estimated)'],
  ];
  for (const [shown, name] of cases) {
    const c = costLabel(shown);
    assert.equal(c.label, name + NOT_COUNTED, shown.join('+'));
    assert.match(c.title, /VS Code Chat logs record no token usage, so its sessions count as \$0\.$/, shown.join('+'));
  }
  // VS Code Chat alone: nothing priced, so the Claude Code wording stays out of the tooltip, but the label says it.
  const alone = costLabel(['vscode-chat']);
  assert.equal(alone.label, 'Cost' + NOT_COUNTED);
  assert.equal(alone.title, 'VS Code Chat logs record no token usage, so its sessions count as $0.');
  for (const shown of [['claude'], ['copilot-cli'], ['claude', 'copilot-cli']]) {
    assert.doesNotMatch(costLabel(shown).label, /not counted/, shown.join('+'));
  }
});
