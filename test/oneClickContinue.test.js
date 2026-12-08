// Where the one-click Continue in New Session goes, and what its tooltips say, for each value of the
// continueInNewSessionTarget setting (SA-352).
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CHAT_HERE_CONTINUE_TITLE,
  ONE_CLICK_SAME_TOOL_HINT,
  oneClickContinueSetting,
  oneClickContinueTarget,
  oneClickContinueTitle,
  SOURCE_IDS,
} = require('../out/sources');

test('chatHere, unset or a value this build does not know: Chat here, for a session from every tool', () => {
  for (const setting of ['chatHere', undefined, null, 'bogus', 42]) {
    assert.equal(oneClickContinueSetting(setting), 'chatHere', String(setting));
    for (const source of SOURCE_IDS) {
      assert.equal(oneClickContinueTarget(source, setting), 'chat-here', `${source} with ${setting}`);
    }
  }
});

test("sameTool: the session's own tool, as before Chat here was the default", () => {
  assert.equal(oneClickContinueSetting('sameTool'), 'sameTool');
  assert.equal(oneClickContinueTarget('claude', 'sameTool'), 'claude');
  assert.equal(oneClickContinueTarget('copilot-cli', 'sameTool'), 'copilot-cli');
  assert.equal(oneClickContinueTarget('vscode-chat', 'sameTool'), 'vscode-chat');
});

test('the tooltips name Chat here by default, and keep the earlier wording word for word with sameTool', () => {
  assert.equal(CHAT_HERE_CONTINUE_TITLE, 'Continue in a new Chat here tab, with a handoff of where this one left off');
  for (const source of SOURCE_IDS) {
    for (const place of ['card', 'topBar']) {
      assert.equal(oneClickContinueTitle(place, source, undefined), CHAT_HERE_CONTINUE_TITLE);
      assert.equal(oneClickContinueTitle(place, source, 'chatHere'), CHAT_HERE_CONTINUE_TITLE);
    }
  }
  const cli = 'Continue in a new session: starts the CLI with a handoff of where this one left off';
  assert.equal(oneClickContinueTitle('card', 'claude', 'sameTool'), cli);
  assert.equal(oneClickContinueTitle('card', 'copilot-cli', 'sameTool'), cli);
  assert.equal(oneClickContinueTitle('card', 'vscode-chat', 'sameTool'), 'Continue in a new chat, with a handoff of where this one left off');
  assert.equal(oneClickContinueTitle('topBar', 'claude', 'sameTool'), 'Start a new Claude Code session with a handoff of where this one left off');
  assert.equal(oneClickContinueTitle('topBar', 'copilot-cli', 'sameTool'), 'Start a new GitHub Copilot CLI session with a handoff of where this one left off');
  assert.equal(oneClickContinueTitle('topBar', 'vscode-chat', 'sameTool'), 'Start a new chat with a handoff of where this one left off');
});

test("a one-click tab that cannot start Claude Code is told the setting's name and value", () => {
  assert.match(ONE_CLICK_SAME_TOOL_HINT, /claudeSessions\.continueInNewSessionTarget to sameTool\.$/);
});
