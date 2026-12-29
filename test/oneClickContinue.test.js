// Where the one-click Continue in New Session goes, and what its tooltips say, for each value of the
// continueInNewSessionTarget setting (SA-352).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { resolveClaudeExecutable } = require('../out/claudeChat');
const {
  CHAT_HERE_CONTINUE_TITLE,
  claudeChatLaunch,
  continueFolderWarning,
  folderOpenHere,
  vscodeChatHandoff,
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

test('the setting hint is added only when the executable cannot be started from here, and only for a one-click tab', () => {
  const files = new Set();
  const env = (pathEnv) => ({ platform: 'win32', pathEnv, home: 'C:\\Users\\u', isFile: (p) => files.has(p) });
  const resolve = (pathEnv) => () => resolveClaudeExecutable('claude', env(pathEnv));
  const hinted = (where) => 'error' in where && where.error.endsWith(` ${ONE_CLICK_SAME_TOOL_HINT}`);

  // Not found: the hint, after the resolver's own error.
  const notFound = claudeChatLaunch('C:\\repo', true, true, resolve('C:\\empty'), true);
  assert.match(notFound.error, /^Claude Code was not found: no claude\.exe/);
  assert.ok(hinted(notFound), notFound.error);
  // Found, but only as an npm .cmd shim, which the chat refuses: the hint (the terminal runs the shim).
  files.add(path.join('C:\\npm', 'claude.cmd'));
  const shim = claudeChatLaunch('C:\\repo', true, true, resolve('C:\\npm'), true);
  assert.match(shim.error, /script shim/);
  assert.ok(hinted(shim), shim.error);
  // claudeSessions.claudeCommand is not an executable (a command line, or a path to no file): the hint.
  for (const command of ['npx claude', 'C:\\nowhere\\claude.exe']) {
    const notExe = claudeChatLaunch('C:\\repo', true, true, () => resolveClaudeExecutable(command, env('C:\\npm')), true);
    assert.match(notExe.error, /^Chat here needs the Claude Code executable itself, but claudeSessions\.claudeCommand is /);
    assert.ok(hinted(notExe), notExe.error);
  }
  // The folder is gone: no hint (the session's own tool would miss it as well), and the executable is not looked up.
  let looked = false;
  const gone = claudeChatLaunch('C:\\gone', false, true, () => ((looked = true), { exe: 'x' }), true);
  assert.equal(gone.error, 'The folder for this new session no longer exists (C:\\gone), so Claude Code cannot start there.');
  assert.equal(looked, false);
  assert.equal(claudeChatLaunch(undefined, false, true, resolve('C:\\npm'), true).error, 'The folder for this new session no longer exists (unknown), so Claude Code cannot start there.');
  // A tab picked by hand: the resolver's error alone.
  assert.equal(claudeChatLaunch('C:\\repo', true, true, resolve('C:\\npm'), false).error, shim.error.slice(0, -ONE_CLICK_SAME_TOOL_HINT.length - 1));
  assert.ok(!hinted(claudeChatLaunch('C:\\repo', true, true, resolve('C:\\empty'))));
  // Found: the executable in the session's folder.
  files.add(path.join('C:\\tools', 'claude.exe'));
  assert.deepEqual(claudeChatLaunch('C:\\repo', true, true, resolve('C:\\tools'), true), { exe: path.join('C:\\tools', 'claude.exe'), cwd: 'C:\\repo' });
  // A resumed session's tab keeps its own folder wording.
  assert.match(claudeChatLaunch('C:\\gone', false, false, resolve('C:\\tools')).error, /^The session's folder no longer exists \(C:\\gone\)\. Claude Code finds a session/);
});

test('Chat here warns about a folder that is known but gone, and not about a session that never had one', () => {
  const gone = "The session's folder no longer exists (C:\\gone). The new session starts in the default folder.";
  // Known but gone: the warning, word for word as before, for Chat here and the CLIs alike.
  assert.equal(continueFolderWarning('C:\\gone', false, 'chat-here'), gone);
  assert.equal(continueFolderWarning('C:\\gone', false, 'claude'), gone);
  assert.equal(continueFolderWarning('C:\\gone', false, 'copilot-cli'), gone);
  // Never had one (a VS Code chat from an empty window): Chat here says nothing.
  assert.equal(continueFolderWarning('', false, 'chat-here'), undefined);
  // A folder that is there, or a chat that takes no folder: nothing.
  assert.equal(continueFolderWarning('C:\\repo', true, 'chat-here'), undefined);
  assert.equal(continueFolderWarning('C:\\gone', false, 'vscode-chat'), undefined);
  assert.equal(continueFolderWarning('', false, 'claude-chat'), undefined);
});

const p = (...parts) => path.join(path.resolve('/'), 'repos', ...parts);

test('a session\'s folder is open here when it is a window folder or inside one', () => {
  assert.ok(folderOpenHere(p('app'), [p('app')]));
  assert.ok(folderOpenHere(p('app', 'packages', 'web'), [p('app')]), 'a subfolder of an open folder');
  assert.ok(folderOpenHere(p('app', '.claude', 'worktrees', 'fix'), [p('app')]), 'a worktree inside the open repository');
  assert.ok(folderOpenHere(p('api'), [p('app'), p('api')]), 'one of several folders');
  assert.ok(!folderOpenHere(p('app'), [p('app', 'packages')]), 'a parent of the open folder');
  assert.ok(!folderOpenHere(p('app-fix'), [p('app')]), 'a worktree beside the repository, whose name starts the same');
  assert.ok(!folderOpenHere(p('site'), [p('app'), p('api')]), 'none of several folders');
  assert.ok(!folderOpenHere(p('app'), []), 'a window with no folder');
  assert.ok(folderOpenHere('', [p('app')]) && folderOpenHere('', []), 'a session with no known folder belongs nowhere else');
});

test('on Windows, the folder open here may differ in case and slashes', { skip: process.platform !== 'win32' }, () => {
  assert.ok(folderOpenHere('C:\\Repos\\App', ['c:/repos/app/']));
  assert.ok(folderOpenHere('c:/repos/APP/src', ['C:\\Repos\\App']));
  assert.ok(folderOpenHere('C:\\Repos\\App', ['c:\\']), 'a drive opened as the folder');
  assert.ok(!folderOpenHere('D:\\Repos\\App', ['C:\\Repos\\App']));
});

test('a request for VS Code Chat is sent only when its folder is open here, and the notice says what to do', () => {
  // Open here, or no known folder: sent, or left for you to send, as asked, with nothing said.
  for (const send of [true, false]) {
    assert.deepEqual(vscodeChatHandoff(p('app'), true, [p('app')], send), { send });
    assert.deepEqual(vscodeChatHandoff('', false, [p('app')], send), { send });
  }
  // Elsewhere: never sent. The notice names the folder, and tells a message from a handoff alone.
  const sent = vscodeChatHandoff(p('app'), true, [p('site')], true);
  assert.equal(sent.send, false);
  assert.equal(
    sent.notice,
    `Your message was not sent. It is in a new chat's message box, and still in the transcript's too. The session ran in ${p('app')}, which isn't open in this window, so the chat would work in this window's folder instead. To work there, open that folder in VS Code and continue the session from that window. To go on here, send it from the chat.`,
  );
  const handoff = vscodeChatHandoff(p('app'), true, [p('site'), p('api')], false);
  assert.equal(handoff.send, false);
  assert.match(handoff.notice, /^The handoff is in a new chat's message box\. .*in this window's folders instead/);
  assert.match(vscodeChatHandoff(p('app'), true, [], true).notice, /would work with no folder open\. To work there, open that folder/);
  // A folder that is gone can't be opened, so that is not suggested.
  const gone = vscodeChatHandoff(p('app'), false, [p('site')], true);
  assert.equal(gone.send, false);
  assert.match(gone.notice, /which no longer exists, so/);
  assert.doesNotMatch(gone.notice, /open that folder/);
});
