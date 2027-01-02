// The bundled extension against a fake VS Code API (test/helpers/activation.js): Chat here, from the first message to the
// end of the chat, with its menus, cards, notifications and plan usage.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { stopStandInsAndRemove, waitFor, wholeLines, stateSinceSent, writeSession, activateWithSidebar } = require('./helpers/activation');

test('Chat here: refuses a second writer, shows start errors in the tab, and spawns the CLI without a shell', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  try {
    fs.mkdirSync(repo);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the chat test' }, cwd: repo, uuid: 'l-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'l-2', timestamp: new Date().toISOString() },
    ]);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none') },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    // The first button, as a stray key presses it, refuses like Cancel (SA-647).
    const buttons = [];
    vscode.window.showWarningMessage = async (m, _options, ...items) => (warnings.push(m), buttons.push(items), buttons.length > 1 ? undefined : items[0]);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode: 'acceptEdits' });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);

    // The log was written moments ago, perhaps by another Claude Code: asked first, and refused when not confirmed.
    // Its time is set right before each send, so a slow run can't make it old (SA-856).
    const writtenNow = () => fs.utimesSync(log, new Date(), new Date());
    writtenNow();
    assert.equal(await chatSend('hello'), 'sendFailed');
    assert.match(warnings.pop(), /written \d+s ago.*fork its log/);
    assert.deepEqual(buttons, [["Don't Chat", 'Chat Anyway']]);
    // `/rc` then: taken at once (the box empties) and shown as turning on while the question is up (SA-94). Not
    // confirmed, it is off again, and `/rc` comes back only to an empty box, so nothing typed meanwhile is lost.
    writtenNow();
    assert.equal(await chatSend('/rc'), 'sent');
    assert.equal(posted('sendFailed').length, 0);
    assert.match(warnings.pop(), /written \d+s ago.*fork its log/);
    assert.deepEqual(warnings, []);
    const sentAt = state.panelPosts.findIndex((m) => m.type === 'sent');
    const turningOn = state.panelPosts.findIndex((m) => m.type === 'chatState' && m.remote?.state === 'starting');
    assert.ok(turningOn >= 0 && turningOn < state.panelPosts.findIndex((m) => m.type === 'chatRestore'), 'shown as turning on before the answer');
    assert.ok(sentAt >= 0 && sentAt < turningOn, 'the box emptied at once, before the question');
    assert.equal(posted('chatState').at(-1).remote, undefined, 'off again once refused');
    assert.deepEqual(posted('chatRestore').map((m) => [m.text, m.ifEmpty]), [['/rc', true]]);
    assert.ok(!posted('chatLive').some((m) => /tab-notice/.test(m.html)), 'the question said why; no notice as well');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);

    // Claude Code that cannot be found: the error shows in the tab, and the message goes back to the box.
    state.config.claudeCommand = path.join(root, 'missing', 'claude.exe');
    assert.equal(await chatSend('hello'), 'sent');
    await waitFor(() => posted('chatRestore').length, 'the message to come back');
    assert.equal(posted('chatRestore')[0].text, 'hello');
    await waitFor(() => posted('chatLive').some((m) => /needs the Claude Code executable/.test(m.html)), 'the error in the tab');

    // A real process, spawned without a shell in the session's folder: node, which rejects Claude Code's flags and
    // exits. Its exit code and stderr show in the tab, and the message it never took comes back.
    state.config.claudeCommand = process.execPath;
    assert.equal(await chatSend('hello again'), 'sent');
    await waitFor(() => posted('chatLive').some((m) => /exit code 9/.test(m.html)), 'the crash in the tab');
    assert.match(posted('chatLive').pop().html, /bad option: --resume/);
    await waitFor(() => posted('chatRestore').length, 'the message to come back');
    assert.equal(posted('chatRestore')[0].text, 'hello again');
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the chat to settle');
    const stateMsg = posted('chatState').at(-1);
    assert.equal(stateMsg.running, false);
    assert.equal(stateMsg.mode, 'acceptEdits', 'the mode the page asked for');

    // The permission mode can change while no chat runs.
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatMode', mode: 'plan' });
    assert.equal(posted('chatState').at(-1).mode, 'plan');
    await panel.onMessage({ command: 'chatMode', mode: 'bypassPermissions' });
    assert.equal(posted('chatState').length, 1, 'an unknown mode is ignored');

    // So can the model (SA-119): the picker shows the pick; a value that is no model is ignored.
    assert.match(panel.webview.html, /id="chat-model"/);
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatModel', model: 'sonnet' });
    assert.equal(posted('chatState').at(-1).model, 'sonnet');
    await panel.onMessage({ command: 'chatModel', model: '--evil' });
    assert.equal(posted('chatState').at(-1).model, 'sonnet', 'an unsafe model is ignored');

    // And the effort (SA-164): Default ('') until a level is picked; a value that is no level is ignored.
    assert.match(panel.webview.html, /id="chat-effort"/);
    assert.equal(posted('chatState').at(-1).effort, '');
    await panel.onMessage({ command: 'chatEffort', effort: 'xhigh' });
    assert.equal(posted('chatState').at(-1).effort, 'xhigh');
    await panel.onMessage({ command: 'chatEffort', effort: '--evil' });
    assert.equal(posted('chatState').at(-1).effort, 'xhigh', 'an unknown level is ignored');
    await panel.onMessage({ command: 'chatEffort', effort: '' });
    assert.equal(posted('chatState').at(-1).effort, '', 'back to Default');

    // `/rc` is the Remote Control button, not a turn: it starts Claude Code with no message (node here, which exits at
    // once), and the box empties without the text coming back. Remote Control then says it is off.
    assert.match(panel.webview.html, /id="chat-remote"/);
    assert.equal(await chatSend('/rc'), 'sent');
    await waitFor(() => posted('chatLive').some((m) => /Remote Control is off: Claude Code exited/.test(m.html)), 'Remote Control to go off');
    assert.equal(posted('chatRestore').length, 0, 'the command is not a message to give back');
    await waitFor(() => posted('chatState').at(-1)?.running === false, 'the process to exit');
    assert.equal(posted('chatState').at(-1).remote, undefined);
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatRemote', on: false });
    assert.equal(posted('chatState').at(-1).remote, undefined, 'off while off changes nothing');

    // `/clear` (or an alias) would move the chat to a new session this tab does not show (SA-115). It is not sent, so
    // no process starts; it stays in the box, and the tab says why, with a Continue in new session button.
    for (const text of ['/clear', '/reset', '/new', '/clear and start over']) {
      assert.equal(await chatSend(text), 'sendFailed', text);
      assert.match(posted('chatLive').at(-1).html, /tab-notice.*\/clear isn&#39;t sent from here.*Continue in new session/, text);
      assert.match(posted('chatLive').at(-1).html, /<button class="btn" data-notice="continueInNewSession"[^>]*>.*Continue in new session/, text);
      assert.ok(!posted('chatState').some((m) => m.running || m.busy), `${text} started Claude Code`);
      assert.equal(posted('chatRestore').length, 0, text);
    }
    // The button, and the top bar's, say where the one-click goes: a Chat here tab by default (SA-352). With
    // continueInNewSessionTarget sameTool, a new Claude Code session, as before; an open tab follows the change.
    const chatHereTitle = 'title="Continue in a new Chat here tab, with a handoff of where this one left off"';
    const sameToolTitle = 'Start a new Claude Code session with a handoff of where this one left off';
    assert.ok(posted('chatLive').at(-1).html.includes(`data-notice="continueInNewSession" ${chatHereTitle}`));
    assert.ok(panel.webview.html.includes(`data-cmd="continueInNewSession" ${chatHereTitle}`));
    state.panelPosts.length = 0;
    state.config.continueInNewSessionTarget = 'sameTool';
    state.changeConfig('continueInNewSessionTarget');
    assert.deepEqual(posted('continueTitle').map((m) => m.title), [sameToolTitle]);
    assert.ok(posted('chatLive').at(-1).html.includes(`data-notice="continueInNewSession" title="${sameToolTitle}"`));
    delete state.config.continueInNewSessionTarget;
    state.changeConfig('continueInNewSessionTarget');
    assert.ok(posted('chatLive').at(-1).html.includes(`data-notice="continueInNewSession" ${chatHereTitle}`));
    assert.deepEqual(warnings, [], 'no toast besides the tab notice');

    // Open in a terminal this extension started: Chat here refuses, naming the forked log.
    await state.commands['claudeSessions.resume']({ sessionKey: `claude:${ID}` });
    assert.equal(state.terminals.length, 1);
    assert.equal(await chatSend('hello'), 'sendFailed');
    assert.match(warnings.pop(), /open in a terminal.*fork its log/);
    // `/rc` there is refused the same way: the command stays in the box, and the chat says why. That notice is the one
    // message: no toast says it as well (SA-94). The Remote Control button is refused the same way.
    assert.equal(await chatSend('/rc'), 'sendFailed');
    assert.deepEqual(warnings, [], 'no toast besides the tab notice');
    assert.match(posted('chatLive').at(-1).html, /tab-notice.*Remote Control needs a running chat here, and this session is open in a terminal/);
    assert.ok(!posted('chatState').some((m) => m.remote), 'never shown as turning on');
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatRemote', on: true });
    assert.deepEqual(warnings, [], 'no toast for the button either');
    assert.match(posted('chatLive').at(-1).html, /tab-notice.*this session is open in a terminal/);
    // The notice's Show Terminal button (SA-99) brings that terminal forward, and leaves the notice as it was.
    assert.match(posted('chatLive').at(-1).html, /tab-notice.*<button class="btn" data-notice="showTerminal"[^>]*>.*Show Terminal/);
    const held = state.terminals.at(-1);
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'showTerminal' });
    assert.equal(held.shown, 2, 'shown once by Resume, once by the button');
    assert.equal(posted('chatLive').length, 0, 'the notice stays');
    // Closed since: the button shows nothing, and the notice says the terminal has closed, with no button.
    held.terminal.exitStatus = { code: 0 };
    await panel.onMessage({ command: 'showTerminal' });
    assert.equal(held.shown, 2, 'a closed terminal is not shown');
    assert.match(posted('chatLive').at(-1).html, /tab-notice.*That terminal has closed\. Turn Remote Control on again/);
    assert.doesNotMatch(posted('chatLive').at(-1).html, /data-notice/);
    assert.deepEqual(warnings, []);
    // Pressed again on the redrawn page (a click that was on its way): nothing changes.
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'showTerminal' });
    assert.equal(posted('chatLive').length, 0);
    // Resumed again: a new terminal has the session.
    await state.commands['claudeSessions.resume']({ sessionKey: `claude:${ID}` });
    assert.equal(state.terminals.length, 2);
    // The next message takes the notice away.
    assert.equal(await chatSend('hello'), 'sendFailed');
    warnings.pop();
    assert.ok(posted('chatLive').length && !posted('chatLive').some((m) => /tab-notice/.test(m.html)), 'the notice stayed');

    // Closing the window ends every chat process.
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Chat here with a Copilot CLI session: one process per message on the same session, the message on stdin, Stop kills the turn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-chat-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const ID = 'c0c0c0c0-1111-4222-8333-944455556666';
  const sessionDir = path.join(copilotDir, 'session-state', ID);
  const log = path.join(sessionDir, 'events.jsonl');
  // A stand-in for copilot: records its arguments and stdin, appends the turn to the session log as Copilot CLI does
  // (the same record ids on stdout and in the log), and replies; a "slow" message streams one delta and then hangs
  // until killed.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const n = Date.now() + '-' + process.pid;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(root)} + '/turn-' + n + '.json', JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd() }) + '\\n');
  const rec = (type, data, id) => ({ type, data, id, timestamp: new Date().toISOString(), parentId: null });
  const out = (r, logIt = true) => {
    if (logIt) fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(r) + '\\n');
    process.stdout.write(JSON.stringify(r) + '\\n');
  };
  out(rec('user.message', { content: input }, 'u-' + n));
  out(rec('assistant.message_start', { messageId: 'm-' + n }, 's-' + n), false);
  out(rec('assistant.message_delta', { messageId: 'm-' + n, deltaContent: 'Stand-in reply ' }, 'd-' + n), false);
  if (input.includes('slow')) {
    setInterval(() => {}, 1000);
    return;
  }
  out(rec('assistant.message', { messageId: 'm-' + n, content: 'Stand-in reply done.', toolRequests: [] }, 'a-' + n));
  process.stdout.write(JSON.stringify({ type: 'result', sessionId: ${JSON.stringify(ID)}, exitCode: 0 }) + '\\n');
  process.exit(0);
});
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.some((a) => String(a).startsWith('--resume='))) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn, ...args], opts);
    spawned.push({ args, opts, child });
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Copilot chat test"\n`);
    const t0 = new Date(Date.now() - 120_000).toISOString();
    fs.writeFileSync(
      log,
      [
        { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
        { type: 'user.message', data: { content: 'Start the Copilot chat test' }, id: 'e-2', timestamp: t0 },
        { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const session = { sessionKey: `copilot-cli:${ID}` };
    await state.commands['claudeSessions.openTranscript'](session);
    const panel = state.panels[0];
    assert.match(panel.webview.html, /id="chat-bar"/);
    assert.doesNotMatch(panel.webview.html, /id="chat-remote/, 'Remote Control is Claude Code only');
    // The @ menu (SA-318): offered, named for Copilot CLI so the page leaves out spaced paths and never quotes; the
    // folder's list comes as for Claude Code (the page filters it).
    assert.match(panel.webview.html, /id="mention-menu" role="listbox"[^>]*hidden/);
    const composerData = JSON.parse(/data-composer="([^"]*)"/.exec(panel.webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.equal(composerData.chat.mentions, 'copilot');
    fs.writeFileSync(path.join(repo, 'notes.md'), 'n\n');
    await panel.onMessage({ command: 'mentionFiles' });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'mentionFiles'), 'the @ list');
    assert.deepEqual(state.panelPosts.find((m) => m.type === 'mentionFiles').entries, ['notes.md']);
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const chatSend = async (text, permissionMode) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    // One file for each turn, of one line.
    const turns = () =>
      fs
        .readdirSync(root)
        .filter((f) => f.startsWith('turn-'))
        .sort()
        .flatMap((f) => wholeLines(path.join(root, f)))
        .map((l) => JSON.parse(l));
    const turnDone = (n) => waitFor(() => spawned.length >= n && !alive(spawned[n - 1].child) && posted('chatState').at(-1)?.busy === false, `turn ${n} to end`);

    // The message arrives intact on stdin; the command line has only the session and the output flags, no shell.
    const text = 'He said "hi" & \'yo\'\nline 2: %PATH% $HOME `tick` ^caret | pipe';
    assert.equal(await chatSend(text, 'read'), 'sent');
    await turnDone(1);
    assert.deepEqual(spawned[0].args, [`--resume=${ID}`, '--output-format', 'json', '--stream', 'on']);
    assert.equal(spawned[0].opts.shell, false);
    assert.equal(spawned[0].opts.cwd, repo);
    assert.equal(turns()[0].input, text);
    assert.ok(posted('chatLive').some((m) => /Stand-in reply/.test(m.html) && /<strong>Copilot<\/strong>/.test(m.html)), 'the reply streamed into the tab');
    assert.equal(posted('chatState').at(-1).running, false, 'no process between turns');
    assert.equal(posted('chatState').at(-1).mode, 'read');

    // A Copilot mode applies from the next message; a Claude Code mode is not one.
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatMode', mode: 'all' });
    assert.equal(posted('chatState').at(-1).mode, 'all');
    await panel.onMessage({ command: 'chatMode', mode: 'plan' });
    assert.equal(posted('chatState').length, 1, 'a Claude Code mode is ignored');

    // The next message is a new process on the same session, and the log has both turns.
    assert.equal(await chatSend('second', 'all'), 'sent');
    await turnDone(2);
    assert.deepEqual(spawned[1].args, [`--resume=${ID}`, '--output-format', 'json', '--stream', 'on', '--allow-all-tools']);
    const users = fs
      .readFileSync(log, 'utf8')
      .split('\n')
      .filter((l) => l.includes('"type":"user.message"'))
      .map((l) => JSON.parse(l).data.content);
    assert.deepEqual(users, ['Start the Copilot chat test', text, 'second']);
    assert.deepEqual(warnings, [], "the chat's own log writes are no other writer's");

    // Stop kills that turn's process.
    assert.equal(await chatSend('slow one', 'all'), 'sent');
    await waitFor(() => spawned.length === 3 && posted('chatState').at(-1)?.busy, 'the slow turn to start');
    await waitFor(() => turns().length === 3, 'the slow turn to take its message');
    await panel.onMessage({ command: 'chatStop' });
    await waitFor(() => !alive(spawned[2].child), 'the turn to be killed', 15000);
    await waitFor(() => posted('chatState').at(-1)?.busy === false && posted('chatState').at(-1)?.last === 'Last turn stopped', 'the stop to show');

    // Resume in a terminal: Chat here then refuses, naming the forked log.
    fs.utimesSync(log, old, old);
    await state.commands['claudeSessions.resume'](session);
    assert.equal(state.terminals.length, 1);
    assert.equal(state.terminals[0].sent, `${process.execPath} --resume ${ID}`);
    assert.equal(await chatSend('hello', 'all'), 'sendFailed');
    assert.match(warnings.pop(), /open in a terminal.*two GitHub Copilot CLI processes.*fork its log/);
    assert.equal(spawned.length, 3);

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.ok(spawned.every((s) => !alive(s.child)), 'no chat process outlives the window');
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned.map((s) => s.child));
  }
});

test('End chat on a Copilot CLI session ends the processes of what it had in the background, which Copilot CLI itself leaves (SA-781)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-background-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const ID = 'c0c0c0c0-2222-4222-8333-944455556666';
  const sessionDir = path.join(copilotDir, 'session-state', ID);
  const pidFile = path.join(root, 'server.pid');
  // A stand-in for Copilot CLI's runtime. A message starts a detached process, listed as running. Asked to stop it, it says
  // it has and leaves it: the real one ends a command's shell, and not what that ran.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const { spawn } = require('child_process');
const write = (m) => { const b = JSON.stringify({ jsonrpc: '2.0', ...m }); process.stdout.write('Content-Length: ' + Buffer.byteLength(b) + '\\r\\n\\r\\n' + b); };
const event = (type, data) => write({ method: 'session.event', params: { sessionId: ${JSON.stringify(ID)}, event: { type, id: type, data } } });
let tasks = [];
const answer = {
  connect: () => ({ ok: true, protocolVersion: 4, version: '1.0.123' }),
  'session.permissions.getMode': () => ({ mode: 'manual' }),
  'session.permissions.folderTrust.isTrusted': () => ({ trusted: true }),
  'user.settings.get': () => ({ settings: { sandbox: { value: { enabled: false }, default: { enabled: false }, isDefault: false } } }),
  'session.sandbox.getState': () => ({ config: { enabled: false } }),
  'session.tasks.list': () => ({ tasks }),
  'session.tasks.cancel': () => ({ cancelled: true }),
  'session.send': ({ prompt }) => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    tasks = [{ type: 'shell', id: '0', command: 'npm run dev', status: 'running', attachmentMode: 'detached', executionMode: 'background', pid: child.pid }];
    setTimeout(() => {
      event('user.message', { content: prompt });
      event('assistant.message', { messageId: 'm', content: 'The server is up.', toolRequests: [] });
      event('assistant.idle', {});
    }, 20);
    return { messageId: 'm-1' };
  },
  'runtime.shutdown': () => (setTimeout(() => process.exit(0), 50), null),
};
let input = Buffer.alloc(0);
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (d) => {
  input = Buffer.concat([input, d]);
  for (;;) {
    const head = input.indexOf('\\r\\n\\r\\n');
    const length = head < 0 ? NaN : Number(/Content-Length: (\\d+)/i.exec(input.toString('utf8', 0, head))[1]);
    if (!(input.length >= head + 4 + length)) return;
    const m = JSON.parse(input.toString('utf8', head + 4, head + 4 + length));
    input = input.subarray(head + 4 + length);
    if (m.id !== undefined && m.method) write({ id: m.id, result: answer[m.method]?.(m.params) ?? {} });
  }
});
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--headless')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let server;
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Copilot background test"\n`);
    const t0 = new Date(Date.now() - 120_000).toISOString();
    fs.writeFileSync(
      path.join(sessionDir, 'events.jsonl'),
      [
        { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
        { type: 'user.message', data: { content: 'Start the Copilot background test' }, id: 'e-2', timestamp: t0 },
      ]
        .map((r) => JSON.stringify(r) + '\n')
        .join(''),
    );
    // Written a while ago, so no other Copilot CLI has the session.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(sessionDir, 'events.jsonl'), old, old);
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const panel = state.panels[0];
    const bar = () => state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    await panel.onMessage({ command: 'chatSend', text: 'Start the server', permissionMode: 'all' });
    await waitFor(() => /npm run dev/.test(bar()?.background ?? ''), 'the bar to name the server', 15_000);
    server = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(alive(server));
    await panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => spawned[0].exitCode !== null, 'Copilot CLI to exit', 15_000);
    await waitFor(() => !alive(server), 'the server to end', 5000);
    assert.deepEqual(warnings, [], 'nothing is left to tell of');

    // One whose process is gone while Copilot CLI still lists it is not ended by its id, and the tab and a message say so.
    await waitFor(() => bar().running === false && !bar().finishing, 'the chat to have ended');
    await panel.onMessage({ command: 'chatSend', text: 'Start it again', permissionMode: 'all' });
    await waitFor(() => spawned.length === 2 && /npm run dev/.test(bar().background ?? ''), 'the bar to name the second server', 15_000);
    server = Number(fs.readFileSync(pidFile, 'utf8'));
    process.kill(server);
    await waitFor(() => !alive(server), 'the second server to be gone', 5000);
    await panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => warnings.length, 'the message', 15_000);
    const said = 'This may still be running, and SessionsAI can no longer stop it: "npm run dev".';
    assert.deepEqual(warnings, [`The chat with "Copilot background test" has ended. ${said}`]);
    await waitFor(() => /may still be running.*npm run dev/.test(state.panelPosts.filter((m) => m.type === 'chatLive').at(-1)?.html ?? ''), 'the tab to say so');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    if (server && alive(server)) {
      process.kill(server);
    }
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Chat here with a Copilot CLI session: the model picker lists help config, starts on the last model, and passes the pick as --model (SA-334)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-model-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const ID = 'c0c0c0c0-3434-4222-8333-944455556666';
  const sessionDir = path.join(copilotDir, 'session-state', ID);
  const log = path.join(sessionDir, 'events.jsonl');
  // A stand-in for copilot: `help config` prints a short model list; a turn with --model=gpt-refused, or the unlisted
  // typed-refused (SA-355), fails as a model the account does not have; any other turn takes its message and replies.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const args = process.argv.slice(2);
if (args[0] === 'help') {
  process.stdout.write('Configuration Settings:\\n\\n  \`model\`: AI model to use for Copilot CLI.\\n    - "gpt-example-6.2-sol"\\n    - "mai-example-2-flash"\\n    - "gpt-refused"\\n\\n');
  process.exit(0);
}
const rec = (type, data, id) => JSON.stringify({ type, data, id, timestamp: new Date().toISOString() }) + '\\n';
for (const refused of ['gpt-refused', 'typed-refused']) {
  if (args.includes('--model=' + refused)) {
    process.stdout.write(rec('session.error', { message: 'Model "' + refused + '" is not available.' }, 'err-' + process.pid));
    process.exit(1);
  }
}
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const n = process.pid;
  process.stdout.write(rec('user.message', { content: input }, 'u-' + n));
  process.stdout.write(rec('assistant.message', { messageId: 'm-' + n, model: 'mai-example-2-flash', content: 'Done.', toolRequests: [] }, 'a-' + n));
  process.exit(0);
});
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  const helps = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || args[0] === standIn) {
      return realSpawn(exe, args, opts);
    }
    if (args.includes('--headless')) {
      // Copilot CLI's long-lived runtime (SA-395) exits at once here: this test is about the per-message fallback's --model.
      return realSpawn(process.execPath, ['-e', 'process.exit(1)'], opts);
    }
    const child = realSpawn(process.execPath, [standIn, ...args], opts);
    (args[0] === 'help' ? helps : spawned).push({ args, opts, child });
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Copilot model test"\n`);
    const t0 = new Date(Date.now() - 120_000).toISOString();
    fs.writeFileSync(
      log,
      [
        { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
        { type: 'session.model_change', data: { previousModel: null, newModel: 'gpt-example-6.2-sol', source: 'startup' }, id: 'e-2', timestamp: t0 },
        { type: 'user.message', data: { content: 'Start the Copilot model test' }, id: 'e-3', timestamp: t0 },
        { type: 'assistant.message', data: { messageId: 'm0', model: 'gpt-example-6.2-sol', content: 'Ready.', toolRequests: [] }, id: 'e-4', timestamp: t0 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const panel = state.panels[0];
    assert.match(panel.webview.html, /class="chat-pick" id="chat-model"[^>]*data-role="Model"/);
    assert.match(panel.webview.html, /id="chat-effort"/);
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const lastState = () => posted('chatState').at(-1);

    // The list is read in the background, once, and every Copilot CLI tab is drawn again with it.
    await waitFor(() => lastState()?.copilotModelsState === 'ready', 'the model list');
    assert.deepEqual(lastState().copilotModels, [
      { id: 'gpt-example-6.2-sol', label: 'GPT Example 6.2 Sol' },
      { id: 'mai-example-2-flash', label: 'Mai Example 2 Flash' },
      { id: 'gpt-refused', label: 'GPT Refused' },
    ]);
    assert.equal(helps.length, 1);
    assert.deepEqual(helps[0].args, ['help', 'config']);
    // Nothing picked: the model the session was last set to, marked as last used, with Default pickable.
    assert.equal(lastState().model, 'gpt-example-6.2-sol');
    assert.equal(lastState().modelLastUsed, true);
    assert.equal(lastState().modelDefaultPickable, true);

    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode: 'read' });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    const turnDone = (n) => waitFor(() => spawned.length >= n && !alive(spawned[n - 1].child) && stateSinceSent(state.panelPosts)?.busy === false, `turn ${n} to end`);
    const modelArg = (n) => spawned[n].args.find((a) => a.startsWith('--model='));

    // The seed goes as --model.
    assert.equal(await chatSend('first'), 'sent');
    await turnDone(1);
    assert.equal(modelArg(0), '--model=gpt-example-6.2-sol');
    assert.equal(lastState().modelId, 'mai-example-2-flash', 'the model the turn answered with, for the tooltip');
    assert.equal(lastState().modelLastUsed, true, 'still nothing picked');

    // A pick applies from the next message; Default passes no --model, also with a chat in the tab.
    await panel.onMessage({ command: 'chatModel', model: 'auto' });
    assert.equal(lastState().model, 'auto');
    assert.equal(lastState().modelLastUsed, false);
    assert.equal(await chatSend('second'), 'sent');
    await turnDone(2);
    assert.equal(modelArg(1), '--model=auto');
    await panel.onMessage({ command: 'chatModel', model: '' });
    assert.equal(lastState().model, undefined);
    assert.equal(await chatSend('third'), 'sent');
    await turnDone(3);
    assert.equal(modelArg(2), undefined);
    assert.deepEqual(spawned[2].args, [`--resume=${ID}`, '--output-format', 'json', '--stream', 'on']);

    // SA-338: the effort picker starts on Default, takes Copilot CLI's own levels, and nothing else.
    assert.equal(lastState().effort, '');
    await panel.onMessage({ command: 'chatEffort', effort: 'minimal' });
    assert.equal(lastState().effort, 'minimal');
    await panel.onMessage({ command: 'chatEffort', effort: 'ultra' });
    assert.equal(lastState().effort, 'minimal');
    await panel.onMessage({ command: 'chatEffort', effort: '' });
    assert.equal(lastState().effort, '');

    // An id that cannot go on a command line is not taken, and the tab says why.
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatModel', model: 'gpt&calc' });
    assert.equal(lastState().model, undefined);
    assert.ok(posted('chatLive').some((m) => /has characters a shell could act on/.test(m.html)));

    // A model Copilot CLI refuses: the error shows in the tab, the message goes back to the box, the picker goes back to
    // the last model that went through (Default here), and the next message runs.
    await panel.onMessage({ command: 'chatModel', model: 'auto' });
    assert.equal(await chatSend('fourth'), 'sent');
    await turnDone(4);
    await panel.onMessage({ command: 'chatModel', model: 'gpt-refused' });
    assert.equal(await chatSend('refused one'), 'sent');
    await waitFor(() => spawned.length >= 5 && !alive(spawned[4].child) && lastState()?.modelRefused === 'gpt-refused', 'the refusal');
    assert.equal(modelArg(4), '--model=gpt-refused');
    assert.equal(lastState().model, 'auto', 'back on the last model that went through');
    await waitFor(() => posted('chatRestore').some((m) => m.text === 'refused one'), 'the message back in the box');
    assert.ok(posted('chatLive').some((m) => /Model &quot;gpt-refused&quot; is not available|Model "gpt-refused" is not available/.test(m.html)), 'the error shows');
    assert.ok(posted('chatLive').some((m) => /Copilot CLI refused the model gpt-refused on this account/.test(m.html)));
    assert.equal(await chatSend('after the refusal'), 'sent');
    await turnDone(6);
    assert.equal(modelArg(5), '--model=auto');

    // SA-355, Other model…: a box opens on the tab's pick, selected, and checks what is typed with the list's pattern.
    let box;
    state.input = (options) => ((box = options), undefined);
    await panel.onMessage({ command: 'chatModelOther' });
    assert.equal(box.value, 'auto');
    assert.deepEqual(box.valueSelection, [0, 4]);
    assert.equal(box.validateInput('typed-model-7'), undefined);
    assert.equal(box.validateInput('  typed-model-7 '), undefined, 'trimmed');
    assert.equal(box.validateInput(''), undefined, 'an empty box cancels');
    assert.match(box.validateInput('x&calc'), /letters, digits/);
    // Escape leaves the pick as it was.
    assert.equal(lastState().model, 'auto');
    // A typed id past the box's check is still not taken, and the tab says why.
    state.panelPosts.length = 0;
    state.input = () => 'x&calc';
    await panel.onMessage({ command: 'chatModelOther' });
    assert.equal(lastState().model, 'auto');
    assert.ok(posted('chatLive').some((m) => /has characters a shell could act on/.test(m.html)));
    // An id the list lacks is taken, offered in the tab's list from then on, and passed with the next turn.
    state.input = () => ' typed-model-7 ';
    await panel.onMessage({ command: 'chatModelOther' });
    assert.equal(lastState().model, 'typed-model-7');
    assert.deepEqual(lastState().copilotTyped, ['typed-model-7']);
    assert.equal(await chatSend('typed'), 'sent');
    await turnDone(7);
    assert.equal(modelArg(6), '--model=typed-model-7');
    await panel.onMessage({ command: 'chatModel', model: 'auto' });
    assert.deepEqual(lastState().copilotTyped, ['typed-model-7'], 'still offered after another pick');
    // A typed id Copilot CLI refuses goes the way of a listed one: back to the last good pick, the message back in the
    // box, and it leaves the tab's list.
    await panel.onMessage({ command: 'chatModel', model: 'typed-model-7' });
    state.input = () => 'typed-refused';
    await panel.onMessage({ command: 'chatModelOther' });
    assert.deepEqual(lastState().copilotTyped, ['typed-model-7', 'typed-refused']);
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatSend', text: 'typed refused one', permissionMode: 'read' });
    await waitFor(() => spawned.length >= 8 && !alive(spawned[7].child) && lastState()?.modelRefused === 'typed-refused', 'the typed refusal');
    assert.equal(modelArg(7), '--model=typed-refused');
    assert.equal(lastState().model, 'typed-model-7', 'back on the last model that went through');
    assert.deepEqual(lastState().copilotTyped, ['typed-model-7']);
    await waitFor(() => posted('chatRestore').some((m) => m.text === 'typed refused one'), 'the typed message back in the box');
    state.input = undefined;

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, [...spawned, ...helps].map((s) => s.child));
  }
});

test('Chat here: the plan usage limits from rate_limit_event and get_usage reach every Claude Code tab and are stored', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '5e5e5e5e-1111-4222-8333-944455556666';
  const OTHER = '5e5e5e5e-2222-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  // A stand-in for claude.exe: each turn sends a rate_limit_event (doc section 11) before its result, and a get_usage
  // request gets newer figures back. The shapes are the CLI's; the figures are made up.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const stdinLog = ${JSON.stringify(root)} + '/stdin-' + process.pid + '.log';
let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const reset = Math.floor(Date.now() / 1000) + 3 * 3600;
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(stdinLog, line + '\\n');
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: reset, status: 'allowed' }, seven_day: { utilization: 0.1, resetsAt: reset + 86400, status: 'allowed' } } }, uuid: 'rl-1', session_id: 's' });
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    } else if (msg.type === 'control_request' && msg.request.subtype === 'get_usage') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 55, resets_at: new Date(reset * 1000).toISOString() }, seven_day: { utilization: 11, resets_at: new Date((reset + 86400) * 1000).toISOString() } }, behaviors: null } } });
    } else if (msg.type === 'control_request' && msg.request.subtype === 'get_settings') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { effective: {} } } });
    }
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    calls.push({ args, cwd: opts?.cwd });
    return child;
  };
  const calls = [];
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  try {
    fs.mkdirSync(repo);
    for (const id of [ID, OTHER]) {
      writeSession(path.dirname(log), id, [
        { type: 'user', message: { content: `Start the limits test ${id.slice(9, 13)}` }, cwd: repo, uuid: `l-${id}-1`, timestamp: new Date().toISOString() },
        {
          type: 'assistant',
          message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 10, output_tokens: 5 } },
          uuid: `l-${id}-2`,
          timestamp: new Date().toISOString(),
        },
      ]);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(path.dirname(log), `${id}.jsonl`), old, old);
    }
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: {},
    };
    await activateWithSidebar(state);
    // Nothing read yet: the page has the place for them, with no figures.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${OTHER}` });
    const [panel, other] = state.panels;
    assert.match(panel.webview.html, /id="limits"[^>]*data-limits="null"/);
    assert.match(panel.webview.html, /id="strip-limits"/);
    const limitsPosts = () => state.panelPosts.filter((m) => m.type === 'limits');

    await panel.onMessage({ command: 'chatSend', text: 'hello' });
    const figures = () => limitsPosts().map((m) => m.limits.windows.map((w) => [w.label, w.usedPct]));
    await waitFor(() => limitsPosts().length >= 4, 'the event and the get_usage reply, in both tabs');
    // Each figure goes to both Claude Code tabs: the event's first, then the reply's.
    assert.deepEqual(figures(), [
      [['5-hour', 42], ['Weekly', 10]],
      [['5-hour', 42], ['Weekly', 10]],
      [['5-hour', 55], ['Weekly', 11]],
      [['5-hour', 55], ['Weekly', 11]],
    ]);
    assert.ok(limitsPosts()[2].limits.windows[0].resetsAt > Date.now(), 'with its reset time');
    const asked = wholeLines(path.join(root, `stdin-${spawned[0].pid}.log`)).map((l) => JSON.parse(l));
    assert.equal(asked.filter((m) => m.request?.subtype === 'get_usage').length, 1);
    // Stored for the next window, and a tab opened now starts with them.
    assert.deepEqual(state.memento.usageLimits.windows.map((w) => w.usedPct), [55, 11]);
    other.dispose();
    state.panels.length = 0;
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${OTHER}` });
    const reopened = state.panels[0].webview.html;
    const attr = /id="limits"[^>]*data-limits="([^"]*)"/.exec(reopened)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    assert.deepEqual(JSON.parse(attr).windows.map((w) => [w.id, w.usedPct]), [['five_hour', 55], ['seven_day', 11]]);
    // Opening tabs checked nothing by itself: the only process so far is the chat's.
    assert.equal(spawned.length, 1);

    // Check now, with the chat ended: one short process with no session, in the temp folder. A second click while it
    // runs starts nothing.
    await panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => !alive(spawned[0]), 'the chat process to exit');
    const reopenedPanel = state.panels[0];
    const before = state.panelPosts.length;
    const clicks = [reopenedPanel.onMessage({ command: 'checkLimits' }), reopenedPanel.onMessage({ command: 'checkLimits' })];
    await Promise.all(clicks);
    assert.equal(spawned.length, 2, 'one check process');
    const check = calls[1];
    assert.ok(!check.args.some((a) => a.startsWith('--resume')), `no session: ${check.args.join(' ')}`);
    for (const flag of ['--no-session-persistence', '--strict-mcp-config', '--setting-sources']) assert.ok(check.args.includes(flag), flag);
    // A new folder of its own under the temp folder, never the shared temp folder itself.
    assert.notEqual(path.resolve(check.cwd), path.resolve(os.tmpdir()));
    assert.equal(path.dirname(check.cwd), os.tmpdir());
    assert.ok(path.basename(check.cwd).startsWith('sessionsai-usage-'), check.cwd);
    const after = state.panelPosts.slice(before).filter((m) => m.type === 'limits' || m.type === 'limitsCheck');
    assert.deepEqual(
      after.map((m) => (m.type === 'limitsCheck' ? `check ${m.checking}${m.error ? ` ${m.error}` : ''}` : `limits ${m.limits.windows[0].usedPct}`)),
      ['check true', 'check true', 'limits 55', 'limits 55', 'check false', 'check false'],
    );
    await waitFor(() => !alive(spawned[1]), 'the check process to exit once it answered');
    await waitFor(() => !fs.existsSync(check.cwd), 'the check folder to be removed');
    await panel.dispose();
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("Chat here: the / menu offers Chat here's own commands, then what a turn's init listed, kept by folder for the next tab (SA-120)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-1111-4222-8333-944455556666';
  const OTHER = '7c7c7c7c-2222-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  // A stand-in whose every turn starts with an init listing the same commands and skills (doc section 18).
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type !== 'user') continue;
    out({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(ID)}, model: 'claude-test', permissionMode: 'default', slash_commands: ['demo-skill', 'compact', 'clear', 'color'], skills: ['demo-skill'], terminal_slash_commands: ['color'] });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  const composer = (html) => JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  try {
    fs.mkdirSync(repo);
    for (const id of [ID, OTHER]) {
      writeSession(path.dirname(log), id, [
        { type: 'user', message: { content: `Start the slash test ${id.slice(9, 13)}` }, cwd: repo, uuid: `s-${id}-1`, timestamp: new Date().toISOString() },
        { type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'text', text: 'Ready.' }] }, uuid: `s-${id}-2`, timestamp: new Date().toISOString() },
      ]);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(path.dirname(log), `${id}.jsonl`), old, old);
    }
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: {},
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${OTHER}` });
    const [panel, other] = state.panels;
    // Before any chat: the list box is in the page, with Chat here's own commands only.
    assert.match(panel.webview.html, /id="slash-menu" role="listbox"[^>]*hidden/);
    assert.deepEqual(composer(panel.webview.html).chat.commands.map((c) => c.name), ['rc', 'remote-control', 'clear', 'reset', 'new']);
    const posts = () => state.panelPosts.filter((m) => m.type === 'chatCommands');

    await panel.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => posts().length >= 2, 'the list, in both tabs of the folder');
    const menu = posts()[0].commands;
    assert.deepEqual(menu.map((c) => c.name), ['rc', 'remote-control', 'clear', 'reset', 'new', 'demo-skill', 'compact', 'color']);
    assert.equal(menu.find((c) => c.name === 'demo-skill').kind, 'skill');
    assert.equal(menu.find((c) => c.name === 'color').terminal, true);
    await waitFor(() => stateSinceSent(state.panelPosts)?.busy === false, 'the turn to end');
    // Another folder reported since (another window): this folder is no longer the newest stored.
    const ours = Object.keys(state.memento.slashCommands)[0];
    state.memento.slashCommands = { '/elsewhere': { commands: ['compact'], skills: [], terminal: [] }, ...state.memento.slashCommands };
    // The next turn's init lists the same: nothing more is sent, but the folder is stored as the newest again.
    // Wait on a chatState posted after this send: the last one before it already says idle, and the
    // send's busy post is only scheduled, so waiting on "the last post is idle" would return at once.
    const states = () => state.panelPosts.filter((m) => m.type === 'chatState');
    const before = states().length;
    await panel.onMessage({ command: 'chatSend', text: 'again' });
    await waitFor(() => states().slice(before).at(-1)?.busy === false && spawned.length === 1, 'the second turn');
    assert.equal(posts().length, 2);
    // Stored by folder, so a tab drawn later (here, or in the next window) starts with them.
    const stored = state.memento.slashCommands;
    assert.deepEqual(Object.keys(stored), [ours, '/elsewhere'], 'an unchanged list still moves its folder to newest');
    assert.deepEqual(stored[ours].commands, ['demo-skill', 'compact', 'clear', 'color']);
    other.dispose();
    state.panels.length = 0;
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${OTHER}` });
    assert.deepEqual(composer(state.panels[0].webview.html).chat.commands.map((c) => c.name), menu.map((c) => c.name));
    await panel.dispose();
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("Chat here: a folder with no list shows another folder's, marked, until a probe asked by the page brings its own (SA-187)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7d7d7d7d-1111-4222-8333-944455556666';
  const sessionDir = path.join(projectsDir, 'C--repo');
  // The probe's stand-in: it answers initialize with the folder's list and exits when stdin closes; any other line is
  // noted, since the probe must send none.
  const standIn = path.join(root, 'probe-stand-in.js');
  const notes = path.join(root, 'probe-notes.txt');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    fs.appendFileSync(${JSON.stringify(notes)}, (msg.request?.subtype || msg.type) + '\\n');
    if (msg.request?.subtype === 'initialize') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { commands: [
        { name: 'here-skill', description: 'A synthetic skill of this folder. (project)', argumentHint: '' },
        { name: 'user-skill', description: 'A synthetic user skill.', argumentHint: '' },
        { name: 'compact', description: 'Free up context', argumentHint: '', builtin: true },
      ] } } });
    } else if (msg.request?.subtype === 'get_settings') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { effective: {} } } });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args, cwd: opts?.cwd }));
    return child;
  };
  const composer = (html) => JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  try {
    fs.mkdirSync(path.join(repo, '.claude', 'skills', 'here-skill'), { recursive: true });
    writeSession(sessionDir, ID, [
      { type: 'user', message: { content: 'Start the probe test' }, cwd: repo, uuid: `s-${ID}-1`, timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: `m-${ID}`, content: [{ type: 'text', text: 'Ready.' }] }, uuid: `s-${ID}-2`, timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(sessionDir, `${ID}.jsonl`), old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      // Another folder's list: its own skill (marked `(project)`), a user skill and a built-in.
      memento: {
        slashCommands: {
          '/elsewhere': {
            commands: ['their-skill', 'user-skill', 'compact'],
            skills: ['their-skill', 'user-skill'],
            terminal: [],
            details: { 'their-skill': { description: 'Theirs. (project)' }, 'user-skill': { description: 'A synthetic user skill.' } },
          },
        },
      },
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const [panel] = state.panels;
    // Drawn with the other folder's list, without its own skill, and marked; opening the tab started nothing.
    const chat = composer(panel.webview.html).chat;
    assert.deepEqual(chat.commands.map((c) => c.name), ['rc', 'remote-control', 'clear', 'reset', 'new', 'user-skill', 'compact']);
    assert.equal(chat.commandsProvisional, true);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(spawned.length, 0);

    // `/` typed: the page asks, and one probe runs in the session's folder with no session.
    const asked = panel.onMessage({ command: 'slashCommands' });
    void panel.onMessage({ command: 'slashCommands' });
    await asked;
    assert.equal(spawned.length, 1, 'one probe for the folder');
    assert.equal(path.resolve(spawned[0].cwd), path.resolve(repo));
    assert.ok(spawned[0].args.includes('--no-session-persistence') && !spawned[0].args.includes('--resume'), spawned[0].args.join(' '));
    const posts = () => state.panelPosts.filter((m) => m.type === 'chatCommands');
    await waitFor(() => posts().length >= 1, 'the folder list');
    const menu = posts().at(-1);
    assert.equal(menu.provisional, undefined, 'no longer marked');
    assert.deepEqual(menu.commands.map((c) => c.name).slice(5), ['here-skill', 'user-skill', 'compact']);
    // here-skill has a skill folder; user-skill a stored list that says so.
    assert.equal(menu.commands.find((c) => c.name === 'here-skill').kind, 'skill');
    assert.equal(menu.commands.find((c) => c.name === 'user-skill').kind, 'skill');
    assert.equal(menu.commands.find((c) => c.name === 'compact').kind, 'command');
    assert.equal(menu.commands.find((c) => c.name === 'here-skill').description, 'A synthetic skill of this folder. (project)');
    // Stored for the folder, newest first; the probe was sent no turn, only initialize and whether a key helper is set,
    // and wrote no session log.
    const stored = state.memento.slashCommands;
    assert.equal(Object.keys(stored).length, 2);
    assert.deepEqual(stored[Object.keys(stored)[0]].commands, ['here-skill', 'user-skill', 'compact']);
    await waitFor(() => spawned[0].exitCode !== null, 'the probe to exit');
    assert.equal(fs.readFileSync(notes, 'utf8'), 'initialize\nget_settings\n');
    assert.deepEqual(fs.readdirSync(sessionDir), [`${ID}.jsonl`]);
    // The folder has its list: the page asking again starts nothing.
    await panel.onMessage({ command: 'slashCommands' });
    assert.equal(spawned.length, 1);
    await panel.dispose();
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("Chat here: a folder's stored / list is checked by a probe once per window when / is typed, and the menu follows a reply that differs (SA-193)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const folders = { repo: path.join(root, 'repo'), same: path.join(root, 'same'), broken: path.join(root, 'broken') };
  // Two sessions in repo, one each in the others.
  const IDS = {
    repo: '7d7d7d7d-1111-4222-8333-944455556601',
    repo2: '7d7d7d7d-1111-4222-8333-944455556602',
    same: '7d7d7d7d-1111-4222-8333-944455556603',
    broken: '7d7d7d7d-1111-4222-8333-944455556604',
  };
  // The probe's stand-in: in `broken` it fails before answering; elsewhere it lists here-skill, late-skill (a skill
  // added since the list was stored) and a built-in, and no MCP prompt, as the probe starts no MCP server. A chat's
  // turn (a user line) gets an init that lists the same three.
  const standIn = path.join(root, 'probe-stand-in.js');
  const reply = { commands: [
    { name: 'here-skill', description: 'A synthetic skill of this folder. (project)', argumentHint: '' },
    { name: 'late-skill', description: 'A synthetic skill added later. (project)', argumentHint: '' },
    { name: 'compact', description: 'Free up context', argumentHint: '', builtin: true },
  ] };
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    standIn,
    `const path = require('path');
if (path.basename(process.cwd()) === 'broken') {
  process.stderr.write('Error: synthetic failure\\n');
  process.exit(1);
}
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.request?.subtype === 'initialize') {
      process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: ${JSON.stringify(reply)} } }) + '\\n');
    } else if (msg.request?.subtype === 'get_settings') {
      process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { effective: {} } } }) + '\\n');
    } else if (msg.type === 'user') {
      process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(IDS.repo)}, model: 'claude-test', permissionMode: 'default', slash_commands: ['here-skill', 'late-skill', 'compact'], skills: ['here-skill', 'late-skill'], terminal_slash_commands: [] }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 }) + '\\n');
    }
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args, cwd: opts?.cwd }));
    return child;
  };
  const composer = (html) => JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  const key = (dir) => (process.platform === 'win32' ? path.normalize(dir).toLowerCase() : path.normalize(dir));
  const { commandsFromInitialize } = require('../out/slashCommands');
  try {
    for (const [name, dir] of Object.entries(folders)) {
      for (const skill of ['here-skill', 'late-skill']) fs.mkdirSync(path.join(dir, '.claude', 'skills', skill), { recursive: true });
      for (const id of Object.keys(IDS).filter((k) => k.replace(/2$/, '') === name).map((k) => IDS[k])) {
        const sessionDir = path.join(projectsDir, `C--${name}`);
        writeSession(sessionDir, id, [
          { type: 'user', message: { content: `Start the refresh test ${id.slice(-2)}` }, cwd: dir, uuid: `s-${id}-1`, timestamp: new Date().toISOString() },
          { type: 'assistant', message: { id: `m-${id}`, content: [{ type: 'text', text: 'Ready.' }] }, uuid: `s-${id}-2`, timestamp: new Date().toISOString() },
        ]);
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(path.join(sessionDir, `${id}.jsonl`), old, old);
      }
    }
    // Stored by an earlier window's chats, each with an MCP prompt the probe does not list: repo's and broken's lists
    // from before late-skill was added; same's as the probe will find it.
    const prompt = { description: 'Summarize a synthetic doc (MCP)', argumentHint: '<doc>' };
    const before = {
      commands: ['here-skill', 'mcp__docs__summarize', 'compact'],
      skills: ['here-skill'],
      terminal: [],
      details: { 'here-skill': { description: 'A synthetic skill of this folder. (project)' }, mcp__docs__summarize: prompt },
    };
    const probed = JSON.parse(JSON.stringify(commandsFromInitialize(reply, ['here-skill', 'late-skill'])));
    const sameBefore = { ...probed, commands: [...probed.commands, 'mcp__docs__summarize'], details: { ...probed.details, mcp__docs__summarize: prompt } };
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: {
        slashCommands: {
          [key(folders.repo)]: before,
          [key(folders.same)]: sameBefore,
          [key(folders.broken)]: before,
        },
      },
    };
    const posts = () => state.panelPosts.filter((m) => m.type === 'chatCommands');
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS.repo}` });
    const [panel] = state.panels;
    // Drawn with the stored list at once, not marked; opening the tab started nothing.
    const chat = composer(panel.webview.html).chat;
    assert.deepEqual(chat.commands.map((c) => c.name).slice(5), ['here-skill', 'mcp__docs__summarize', 'compact']);
    assert.equal(chat.commandsProvisional, undefined);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(spawned.length, 0);

    // `/` typed: one probe in the folder; its reply differs, so the menu follows it in place and it is stored. The
    // stored MCP prompt, which the probe cannot list, stays where it was, in the menu and in storage.
    await panel.onMessage({ command: 'slashCommands', provisional: false });
    assert.equal(spawned.length, 1, 'one probe for the folder');
    assert.equal(path.resolve(spawned[0].cwd), path.resolve(folders.repo));
    assert.equal(posts().length, 1, 'the menu is sent the new list');
    const menu = posts()[0];
    assert.equal(menu.provisional, undefined);
    assert.deepEqual(menu.commands.map((c) => c.name).slice(5), ['here-skill', 'mcp__docs__summarize', 'late-skill', 'compact']);
    assert.equal(menu.commands.find((c) => c.name === 'late-skill').kind, 'skill');
    assert.equal(menu.commands.find((c) => c.name === 'late-skill').description, 'A synthetic skill added later. (project)');
    assert.equal(menu.commands.find((c) => c.name === 'mcp__docs__summarize').description, prompt.description);
    assert.deepEqual(state.memento.slashCommands[key(folders.repo)].commands, ['here-skill', 'mcp__docs__summarize', 'late-skill', 'compact']);
    assert.deepEqual(state.memento.slashCommands[key(folders.repo)].details.mcp__docs__summarize, prompt);

    // Once per folder per window: the same tab asking again, and another tab in the folder, start nothing.
    await panel.onMessage({ command: 'slashCommands', provisional: false });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS.repo2}` });
    const second = state.panels[1];
    assert.deepEqual(composer(second.webview.html).chat.commands.map((c) => c.name).slice(5), ['here-skill', 'mcp__docs__summarize', 'late-skill', 'compact'], 'a tab drawn later has the new list');
    await second.onMessage({ command: 'slashCommands', provisional: false });
    assert.equal(spawned.length, 1, 'the folder was probed again');
    assert.equal(posts().length, 1);

    // A reply the same as the stored list but for its MCP prompt: probed, but the menu is sent nothing, and the stored
    // list is as it was.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS.same}` });
    await state.panels[2].onMessage({ command: 'slashCommands', provisional: false });
    assert.equal(spawned.length, 2);
    assert.equal(posts().length, 1, 'an unchanged list was sent');
    assert.deepEqual(state.memento.slashCommands[key(folders.same)], sameBefore);

    // A probe that fails: the stored list stays as it was, nothing is sent, no error is shown, and it is not tried again.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS.broken}` });
    const broken = state.panels[3];
    await broken.onMessage({ command: 'slashCommands', provisional: false });
    assert.equal(spawned.length, 3);
    assert.deepEqual(state.memento.slashCommands[key(folders.broken)], before);
    assert.equal(posts().length, 1);
    assert.equal(state.panelPosts.filter((m) => /error|fail/i.test(m.type)).length, 0, JSON.stringify(state.panelPosts.map((m) => m.type)));
    await broken.onMessage({ command: 'slashCommands', provisional: false });
    assert.equal(spawned.length, 3, 'the failed folder was probed again');

    // A chat's turn in repo: its init, which lists no MCP prompt, replaces the whole list, so the prompt goes.
    await panel.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => posts().length >= 2 && !posts().at(-1).commands.some((c) => c.name === 'mcp__docs__summarize'), 'the init list without the prompt');
    assert.ok(spawned[3].args.includes('--resume'), 'a chat, not a probe');
    assert.deepEqual(posts().at(-1).commands.map((c) => c.name).slice(5), ['here-skill', 'late-skill', 'compact']);
    assert.deepEqual(state.memento.slashCommands[key(folders.repo)].commands, ['here-skill', 'late-skill', 'compact']);
    await waitFor(() => stateSinceSent(state.panelPosts)?.busy === false, 'the turn to end');

    for (const p of state.panels) await p.dispose();
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("Chat here: the @ menu's list is the session folder's files, sent when the page asks, empty once the folder is gone (SA-124)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7d7d7d7d-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  const composer = (html) => JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  try {
    fs.mkdirSync(path.join(repo, 'my folder'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'notes.md'), 'n');
    fs.writeFileSync(path.join(repo, 'my folder', 'secret file.txt'), 's');
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'x');
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the mention test' }, cwd: repo, uuid: 'm-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm-a', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'm-2', timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir,
      // `hover.delay` is VS Code's workbench.hover.delay: the fake settings have one list for every section.
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, reuseTranscriptTab: false, 'hover.delay': 750 },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const [panel] = state.panels;
    // The page has the list box and the script that handles the mentions' text, loaded before transcript.js.
    assert.match(panel.webview.html, /id="mention-menu" role="listbox"[^>]*hidden/);
    assert.match(panel.webview.html, /src="[^"]*mentions\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*transcript\.js"/);
    assert.match(panel.webview.html, /src="[^"]*askState\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*mentions\.js"/);
    // The shared tooltips (SA-289) load first, with VS Code's hover delay on <body>.
    assert.match(panel.webview.html, /<script nonce="[^"]*" src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*resetText\.js"/);
    assert.match(panel.webview.html, /<link rel="stylesheet" href="[^"]*tooltip\.css">/);
    assert.match(panel.webview.html, /<body [^>]*data-hover-delay="750"/);
    assert.equal(composer(panel.webview.html).chat.mentions, 'claude');
    const lists = () => state.panelPosts.filter((m) => m.type === 'mentionFiles');
    // The temp folder is in no git repository, so the folder is walked, node_modules skipped.
    await panel.onMessage({ command: 'mentionFiles' });
    await waitFor(() => lists().length === 1, 'the list');
    assert.deepEqual(lists()[0].entries, ['my folder/', 'notes.md', 'my folder/secret file.txt']);
    assert.equal(lists()[0].truncated, false);
    // The folder gone: an empty list, and no error.
    fs.rmSync(repo, { recursive: true, force: true });
    await panel.onMessage({ command: 'mentionFiles' });
    await waitFor(() => lists().length === 2, 'the second list');
    assert.deepEqual(lists()[1].entries, []);
    await panel.dispose();
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    await stopStandInsAndRemove(root);
  }
});

test('Plan usage: old figures are checked by themselves while a Claude Code transcript is in view, quietly when no Claude Code is found', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const IDS = ['6f6f6f6f-1111-4222-8333-944455556666', '6f6f6f6f-2222-4222-8333-944455556666', '6f6f6f6f-3333-4222-8333-944455556666'];
  // A stand-in for claude.exe that only answers get_usage (the check), with made-up figures, and get_settings.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const reset = new Date(Date.now() + 3 * 3600_000).toISOString();
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type === 'control_request' && msg.request.subtype === 'get_usage') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { rate_limits_available: true, rate_limits: { five_hour: { utilization: 31, resets_at: reset } }, behaviors: null } } });
    } else if (msg.type === 'control_request' && msg.request.subtype === 'get_settings') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { effective: {} } } });
    }
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  const calls = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    calls.push({ args });
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  try {
    fs.mkdirSync(repo);
    for (const id of IDS) {
      writeSession(path.join(projectsDir, 'C--repo'), id, [
        { type: 'user', message: { content: `Start the auto check test ${id.slice(9, 13)}` }, cwd: repo, uuid: `a-${id}-1`, timestamp: new Date().toISOString() },
        { type: 'assistant', message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 10, output_tokens: 5 } }, uuid: `a-${id}-2`, timestamp: new Date().toISOString() },
      ]);
    }
    // Figures stored 20 minutes ago, older than the threshold (15 minutes).
    const old = { at: Date.now() - 20 * 60_000, windows: [{ id: 'five_hour', usedPct: 6, resetsAt: Date.now() + 3600_000 }] };
    const makeState = (claudeCommand) => ({
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand, reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: { usageLimits: old },
    });
    const bundle = path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js');

    // No Claude Code found: nothing starts, and the page gets no error, each time a tab is drawn.
    const missing = makeState(path.join(root, 'no-such-claude.exe'));
    missing.onPanel = (p) => (p.visible = true);
    await activateWithSidebar(missing);
    await missing.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    await missing.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[1]}` });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(spawned.length, 0, 'no process without Claude Code');
    assert.deepEqual(missing.panelPosts.filter((m) => m.type === 'limitsCheck'), [], 'nothing on the Plan usage line');
    await require(bundle).deactivate();
    assert.deepEqual(missing.errors, []);

    // A hidden tab checks nothing.
    const state = makeState(process.execPath);
    state.onPanel = (p) => (p.visible = false);
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(spawned.length, 0, 'a hidden tab started a check');

    // A tab in view does: one check, with no session, settings or MCP, as Check now.
    state.onPanel = (p) => (p.visible = true);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[1]}` });
    assert.equal(spawned.length, 1, 'one check process');
    assert.ok(!calls[0].args.some((a) => a.startsWith('--resume')), `no session: ${calls[0].args.join(' ')}`);
    for (const flag of ['--no-session-persistence', '--strict-mcp-config', '--setting-sources']) assert.ok(calls[0].args.includes(flag), flag);
    // The page started as checking, and a click meanwhile starts no second process.
    assert.match(state.panels[1].webview.html, /id="limits"[^>]*data-checking="1"/);
    await state.panels[1].onMessage({ command: 'checkLimits' });
    assert.equal(spawned.length, 1, 'a click during the check started another');
    await waitFor(() => state.panelPosts.some((m) => m.type === 'limitsCheck' && m.checking === false), 'the check to end');
    assert.deepEqual(state.memento.usageLimits.windows.map((w) => w.usedPct), [31]);
    assert.ok(Date.now() - state.memento.usageLimits.at < 10_000, 'stored as just read');
    // Fresh now: another tab in view checks nothing.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[2]}` });
    assert.equal(spawned.length, 1, 'fresh figures were checked again');
    await waitFor(() => !alive(spawned[0]), 'the check process to exit once it answered');
    await require(bundle).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("Plan usage: an API-billed login's check turns the line into this month's API spend, against the limit setting (SA-160); a plan's extra usage goes with its windows (SA-161)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const IDS = ['6e6e6e6e-1111-4222-8333-944455556666', '6e6e6e6e-2222-4222-8333-944455556666'];
  // A stand-in for claude.exe that only answers initialize, get_usage and get_settings, as the login the mode file names does (doc
  // section 11): an API key (no file), a plan with figures, a subscription's setup-token, or an Enterprise seat billed
  // by usage that reports its spend.
  const modeFile = path.join(root, 'mode');
  const setMode = (mode) => fs.writeFileSync(modeFile, mode);
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8') : 'api';
const NO_PLAN = { session: { total_cost_usd: 0 }, subscription_type: null, rate_limits_available: false, rate_limits: null, behaviors: null };
const ACCOUNT = {
  api: { tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' },
  plan: { subscriptionType: 'Claude Plan-test', apiProvider: 'firstParty' },
  'plan-extra': { subscriptionType: 'Claude Max', apiProvider: 'firstParty' },
  token: { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' },
  none: { tokenSource: 'none', apiProvider: 'firstParty' },
  helper: { tokenSource: 'apiKeyHelper', apiProvider: 'firstParty' },
  enterprise: { subscriptionType: 'Claude Enterprise', apiProvider: 'firstParty' },
}[mode];
const USAGE = {
  api: NO_PLAN,
  token: NO_PLAN,
  none: NO_PLAN,
  helper: NO_PLAN,
  plan: { subscription_type: 'plan-test', rate_limits_available: true, rate_limits: { five_hour: { utilization: 17, resets_at: new Date(Date.now() + 3600_000).toISOString() } }, behaviors: null },
  'plan-extra': {
    subscription_type: 'max',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 17, resets_at: new Date(Date.now() + 3600_000).toISOString() },
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25, currency: 'USD', decimal_places: 2, disabled_reason: null, spend_limit_reached: false },
      spend: { used: { amount_minor: 1250, currency: 'USD', exponent: 2 }, limit: { amount_minor: 5000, currency: 'USD', exponent: 2 }, percent: 25, severity: 'normal', enabled: true, disabled_reason: null, disclaimer: 'A synthetic disclaimer.' },
    },
    behaviors: null,
  },
  enterprise: {
    subscription_type: 'enterprise',
    rate_limits_available: true,
    rate_limits: {
      five_hour: null,
      seven_day: null,
      limits: [],
      extra_usage: { is_enabled: true, monthly_limit: 50000, used_credits: 12550, utilization: null, currency: 'USD', decimal_places: 2 },
      spend: { used: { amount_minor: 12550, currency: 'USD', exponent: 2 }, limit: { amount_minor: 50000, currency: 'USD', exponent: 2 }, percent: 25, severity: 'normal', enabled: true, disclaimer: 'A synthetic note.' },
    },
    behaviors: null,
  },
}[mode];
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type !== 'control_request') continue;
    const response = msg.request.subtype === 'initialize' ? { commands: [], account: ACCOUNT } : msg.request.subtype === 'get_usage' ? USAGE : msg.request.subtype === 'get_settings' ? { effective: {} } : undefined;
    if (response) out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  const attr = (html, name) => JSON.parse(new RegExp(`id="limits"[^>]*data-${name}="([^"]*)"`).exec(html)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  try {
    fs.mkdirSync(repo);
    for (const id of IDS) {
      writeSession(path.join(projectsDir, 'C--repo'), id, [
        { type: 'user', message: { content: `Start the API spend test ${id.slice(9, 13)}` }, cwd: repo, uuid: `p-${id}-1`, timestamp: new Date().toISOString() },
        { type: 'assistant', message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 1000, output_tokens: 500 } }, uuid: `p-${id}-2`, timestamp: new Date().toISOString() },
      ]);
    }
    const makeState = (config = {}) => ({
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, reuseTranscriptTab: false, ...config },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: {},
    });
    const bundle = path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js');
    const state = makeState();
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    const [panel] = state.panels;
    // Nothing known yet: the plan line, with no spend.
    assert.equal(attr(panel.webview.html, 'spend'), null);
    const spendPosts = () => state.panelPosts.filter((m) => m.type === 'apiSpend');

    // Check now: the login is API-billed. That is no failure, and the line shows this month's spend, with no limit.
    await panel.onMessage({ command: 'checkLimits' });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'limitsCheck' && m.checking === false), 'the check to end');
    assert.equal(state.panelPosts.find((m) => m.type === 'limitsCheck' && m.checking === false).error, undefined, 'no reason shown');
    assert.deepEqual(state.memento.usageBilling && { ...state.memento.usageBilling, at: 0 }, { billing: 'api', kind: 'API key', at: 0 }, 'stored for the next window');
    assert.equal(spendPosts().length, 1);
    const first = spendPosts()[0].spend;
    assert.equal(first.sessions, 2, 'both sessions spent this month');
    assert.ok(first.amount > 0, `spent ${first.amount}`);
    assert.equal(first.source, 'local');
    assert.equal(first.kind, 'API key', 'the kind of login, for the line');
    assert.equal('limit' in first, false);
    const now = new Date();
    const nextUtcMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
    assert.equal(first.resetsAt, nextUtcMonth, 'resets at 00:00 UTC on the 1st of next month (SA-185)');
    assert.equal(state.panelPosts.filter((m) => m.type === 'limits').length, 0, 'no plan figures');

    // A limit set: the line follows at once, and a tab opened now starts with it.
    state.config.apiSpendLimitUsd = 50;
    state.changeConfig('apiSpendLimitUsd');
    assert.equal(spendPosts().length, 2);
    assert.equal(spendPosts()[1].spend.limit, 50);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[1]}` });
    assert.equal(attr(state.panels[1].webview.html, 'spend').limit, 50);
    // The reset wording the line uses is loaded before the page's script (SA-185).
    assert.match(state.panels[1].webview.html, /src="[^"]*resetText\.js"><\/script>[\s\S]*src="[^"]*transcript\.js"/);
    // Nothing changed: nothing more is sent.
    state.changeConfig('apiSpendLimitUsd');
    assert.equal(spendPosts().length, 2);

    // "Set a monthly limit" opens the Settings editor on the setting.
    const opened = [];
    state.commands['workbench.action.openSettings'] = (q) => opened.push(q);
    await panel.onMessage({ command: 'openSpendLimitSetting' });
    assert.deepEqual(opened, ['claudeSessions.apiSpendLimitUsd']);

    // The login moved to an Enterprise seat billed by usage: Claude Code's own figure and limit, not the local sum.
    await waitFor(() => !alive(spawned[0]), 'the first check process to exit');
    setMode('enterprise');
    await panel.onMessage({ command: 'checkLimits' });
    await waitFor(() => spendPosts().at(-1).spend?.source === 'claude', "Claude Code's figure");
    const ent = spendPosts().at(-1).spend;
    assert.deepEqual(
      [ent.billing, ent.kind, ent.amount, ent.limit, ent.limitFrom, ent.pct, ent.currency, ent.note],
      ['usage', 'Claude Enterprise, billed by usage', 125.5, 500, 'claude', 25, 'USD', 'A synthetic note.'],
    );
    assert.equal(state.memento.usageBilling.billing, 'usage');

    // The login moved to a plan: the next check's figures bring the plan line back, and the spend goes.
    await waitFor(() => !alive(spawned[1]), 'the second check process to exit');
    setMode('plan');
    await panel.onMessage({ command: 'checkLimits' });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'limits'), 'the plan figures');
    assert.equal(spendPosts().at(-1).spend, null);
    assert.equal(state.memento.usageBilling.billing, 'plan');
    const limitsPosts = () => state.panelPosts.filter((m) => m.type === 'limits');
    assert.equal(limitsPosts().at(-1).limits.extra, undefined, 'no extra usage on this plan');
    await waitFor(() => !alive(spawned[2]), 'the third check process to exit');

    // A Max plan with paid extra usage on (SA-161): the windows, and Claude Code's extra-usage figure with them, on the
    // Plan usage line, not a spend line, and stored for the next window.
    setMode('plan-extra');
    await panel.onMessage({ command: 'checkLimits' });
    await waitFor(() => limitsPosts().at(-1).limits?.extra, 'the extra usage');
    const view = limitsPosts().at(-1).limits;
    assert.deepEqual(view.windows.map((w) => [w.id, w.usedPct]), [['five_hour', 17]]);
    assert.deepEqual(
      [view.extra.used, view.extra.limit, view.extra.pct, view.extra.currency, view.extra.note, view.extra.reached],
      [12.5, 50, 25, 'USD', 'A synthetic disclaimer.', undefined],
    );
    assert.equal(view.extra.resetsAt, nextUtcMonth, 'starts again at 00:00 UTC on the 1st of next month (SA-185)');
    assert.equal(spendPosts().at(-1).spend, null, 'still the plan line');
    assert.deepEqual([state.memento.usageBilling.billing, state.memento.usageBilling.kind, state.memento.usageBilling.reported.used], ['plan', 'Claude Max', 12.5]);
    await waitFor(() => !alive(spawned[3]), 'the fourth check process to exit');

    // Extra usage turned off: the next check takes it off the line, and the windows stay.
    setMode('plan');
    const before = limitsPosts().length;
    await panel.onMessage({ command: 'checkLimits' });
    await waitFor(() => limitsPosts().length > before && !limitsPosts().at(-1).limits.extra, 'the extra usage to go');
    assert.deepEqual(limitsPosts().at(-1).limits.windows.map((w) => w.id), ['five_hour']);
    assert.equal(state.memento.usageBilling.reported, undefined);
    await waitFor(() => !alive(spawned[4]), 'the fifth check process to exit');
    await require(bundle).deactivate();
    assert.deepEqual(state.errors, []);

    // A new window that knows nothing yet, with a limit set: the spend line, which only such a user sets it for.
    const fresh = makeState({ apiSpendLimitUsd: 20 });
    await activateWithSidebar(fresh);
    await fresh.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    assert.equal(attr(fresh.panels[0].webview.html, 'spend').limit, 20);
    assert.equal(spawned.length, 5, 'no check started by itself');
    await require(bundle).deactivate();
    assert.deepEqual(fresh.errors, []);

    // A subscription signed in with a setup-token gets the same get_usage reply as an API key, and keeps the plan line:
    // Check now says it has no plan usage limits to show, as before, no spend is shown, and a plan is stored.
    setMode('token');
    const tokenState = makeState();
    await activateWithSidebar(tokenState);
    await tokenState.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    await tokenState.panels[0].onMessage({ command: 'checkLimits' });
    await waitFor(() => tokenState.panelPosts.some((m) => m.type === 'limitsCheck' && m.checking === false), 'the setup-token check to end');
    assert.equal(tokenState.panelPosts.find((m) => m.type === 'limitsCheck' && m.checking === false).error, 'This login has no plan usage limits to show.');
    assert.equal(attr(tokenState.panels[0].webview.html, 'spend'), null);
    assert.deepEqual(tokenState.panelPosts.filter((m) => m.type === 'apiSpend'), []);
    assert.deepEqual(tokenState.memento.usageBilling && { ...tokenState.memento.usageBilling, at: 0 }, { billing: 'plan', at: 0 }, 'a plan, with no kind');
    await waitFor(() => !alive(spawned[5]), 'the setup-token check process to exit');
    await require(bundle).deactivate();
    assert.deepEqual(tokenState.errors, []);

    // An API key was used on this computer before, and the login is now a setup-token subscription: its check plainly
    // finds no API key in use, so the stored API billing becomes a plan and the line goes back to the compact plan row.
    const switched = makeState();
    switched.memento.usageBilling = { billing: 'api', kind: 'API key', at: Date.now() - 60_000 };
    await activateWithSidebar(switched);
    await switched.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    assert.equal(attr(switched.panels[0].webview.html, 'spend').kind, 'API key', 'the stored billing shows first');
    await switched.panels[0].onMessage({ command: 'checkLimits' });
    await waitFor(() => switched.panelPosts.some((m) => m.type === 'limitsCheck' && m.checking === false), 'the switched check to end');
    assert.equal(switched.panelPosts.find((m) => m.type === 'limitsCheck' && m.checking === false).error, 'This login has no plan usage limits to show.');
    assert.deepEqual({ ...switched.memento.usageBilling, at: 0 }, { billing: 'plan', at: 0 }, 'the stored API billing is now a plan, with no kind');
    assert.deepEqual(switched.panelPosts.filter((m) => m.type === 'apiSpend').map((m) => m.spend), [null], 'the spend line goes');
    await switched.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[1]}` });
    assert.equal(attr(switched.panels[1].webview.html, 'spend'), null, 'a tab opened now has the plan row');
    await waitFor(() => !alive(spawned[6]), 'the switched check process to exit');
    await require(bundle).deactivate();
    assert.deepEqual(switched.errors, []);

    // A chat found an API key and no check has: the key may be in a project's settings, which a check does not read. So a
    // check that finds no login at all leaves the line on API spend (SA-775).
    setMode('none');
    const project = makeState();
    project.memento.usageBilling = { billing: 'api', kind: 'API key', at: Date.now() - 60_000, fromChat: true };
    await activateWithSidebar(project);
    await project.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    await project.panels[0].onMessage({ command: 'checkLimits' });
    await waitFor(() => project.panelPosts.some((m) => m.type === 'limitsCheck' && m.checking === false), "the check beside a project's key to end");
    assert.equal(project.memento.usageBilling.billing, 'api');
    assert.deepEqual(project.panelPosts.filter((m) => m.type === 'apiSpend' && !m.spend), [], 'the spend line stays');
    await waitFor(() => !alive(spawned[7]), 'that check process to exit');
    // Then a key helper that has not returned yet: the same login as one that has. And a setup-token, which is another
    // login: the check brings the plan line back.
    const checkAs = async (mode) => {
      setMode(mode);
      const [n, ended] = [spawned.length, project.panelPosts.length];
      await project.panels[0].onMessage({ command: 'checkLimits' });
      await waitFor(() => project.panelPosts.slice(ended).some((m) => m.type === 'limitsCheck' && m.checking === false), `the ${mode} check to end`);
      await waitFor(() => !alive(spawned[n]), `the ${mode} check process to exit`);
      return { ...project.memento.usageBilling, at: 0 };
    };
    assert.deepEqual(await checkAs('helper'), { billing: 'api', kind: 'API key from apiKeyHelper', at: 0 });
    project.memento.usageBilling = { billing: 'api', kind: 'API key', at: Date.now(), fromChat: true };
    assert.deepEqual(await checkAs('token'), { billing: 'plan', at: 0 });
    await require(bundle).deactivate();
    assert.deepEqual(project.errors, []);

    // A spend limit set and nothing known: the spend line shows at first. A setup-token check finds no API key in use,
    // so the login is stored as a plan and the line is the plan row, the limit notwithstanding.
    const limited = makeState({ apiSpendLimitUsd: 20 });
    await activateWithSidebar(limited);
    await limited.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[0]}` });
    assert.equal(attr(limited.panels[0].webview.html, 'spend').limit, 20, 'the limit shows spend before anything is known');
    await limited.panels[0].onMessage({ command: 'checkLimits' });
    await waitFor(() => limited.panelPosts.some((m) => m.type === 'limitsCheck' && m.checking === false), 'the limited check to end');
    assert.equal(limited.panelPosts.find((m) => m.type === 'limitsCheck' && m.checking === false).error, 'This login has no plan usage limits to show.');
    assert.deepEqual({ ...limited.memento.usageBilling, at: 0 }, { billing: 'plan', at: 0 }, 'a plan is stored');
    assert.deepEqual(limited.panelPosts.filter((m) => m.type === 'apiSpend').map((m) => m.spend), [null], 'the spend line goes');
    await limited.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${IDS[1]}` });
    assert.equal(attr(limited.panels[1].webview.html, 'spend'), null, 'a tab opened now has the plan row, limit or not');
    // The limit changed: still the plan row.
    limited.config.apiSpendLimitUsd = 30;
    limited.changeConfig('apiSpendLimitUsd');
    assert.deepEqual(limited.panelPosts.filter((m) => m.type === 'apiSpend').map((m) => m.spend), [null]);
    await waitFor(() => !alive(spawned[10]), 'the limited check process to exit');
    assert.equal(spawned.length, 11, 'no check started by itself');
    await require(bundle).deactivate();
    assert.deepEqual(limited.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('New Session, Chat Here: a tab that starts nothing until its first message, which starts claude with no --resume; the tab then becomes the session it started', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-new-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const other = path.join(root, 'other');
  const NEW_ID = '5a5a5a5a-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${NEW_ID}.jsonl`);
  // A stand-in for claude.exe started with no --resume: on the first user line it writes the new session's log (a
  // bookkeeping record, then the prompt) before its init names the session, as Claude Code does (doc section 15).
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const path = require('path');
const log = ${JSON.stringify(log)};
const cwd = ${JSON.stringify(repo)};
const id = ${JSON.stringify(NEW_ID)};
let buf = '';
let n = 0;
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.includes('"type":"user"')) continue;
    const text = JSON.parse(line).message.content;
    n++;
    fs.mkdirSync(path.dirname(log), { recursive: true });
    if (!fs.existsSync(log)) fs.writeFileSync(log, JSON.stringify({ type: 'session-owner', sessionId: id }) + '\\n');
    const at = new Date().toISOString();
    fs.appendFileSync(log, JSON.stringify({ type: 'user', message: { role: 'user', content: text }, cwd, sessionId: id, uuid: 'nu-' + n, timestamp: at }) + '\\n');
    out({ type: 'system', subtype: 'init', session_id: id, model: 'claude-stand-in', permissionMode: 'acceptEdits', cwd });
    out({ type: 'user', message: { role: 'user', content: text }, session_id: id, uuid: 'nu-' + n, isReplay: true });
    fs.appendFileSync(log, JSON.stringify({ type: 'assistant', message: { id: 'nm-' + n, role: 'assistant', content: [{ type: 'text', text: 'Reply ' + n + '.' }] }, cwd, sessionId: id, uuid: 'na-' + n, timestamp: at }) + '\\n');
    out({ type: 'assistant', message: { id: 'nm-' + n, role: 'assistant', content: [{ type: 'text', text: 'Reply ' + n + '.' }] }, session_id: id, uuid: 'na-' + n });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, session_id: id });
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args, cwd: opts?.cwd }));
    return child;
  };
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(other);
    fs.mkdirSync(projectsDir);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, chatPermissionMode: 'acceptEdits' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode, posted: sidebarPosts } = await activateWithSidebar(state);
    const folder = (p) => ({ name: path.basename(p), uri: { ...vscode.Uri.file(p), scheme: 'file' } });
    const sidebarIds = () => (sidebarPosts.filter((m) => m.type === 'state').pop()?.groups ?? []).flatMap((g) => g.sessions.map((s) => s.id));

    // Several workspace folders: the folder is picked. Dismissing the picker opens nothing.
    vscode.workspace.workspaceFolders = [folder(repo), folder(other)];
    let pickTitle;
    state.pick = (items, options) => ((pickTitle = options?.title), undefined);
    assert.equal(await state.commands['claudeSessions.newChatSession'](), false);
    assert.match(pickTitle, /: folder$/);
    assert.equal(state.panels.length, 0);

    // A single folder is used as it is, with no picker; the tab starts nothing, and closing it leaves nothing behind.
    vscode.workspace.workspaceFolders = [folder(repo)];
    state.pick = () => assert.fail('no picker for a single folder');
    assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
    const closed = state.panels[0];
    await waitFor(() => closed.webview.html.includes('id="composer"'), 'the new tab to be drawn');
    closed.dispose();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(spawned.length, 0, 'no process for a tab closed before its first message');
    assert.deepEqual(fs.readdirSync(projectsDir), [], 'no session written');

    assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
    const panel = state.panels[1];
    await waitFor(() => panel.webview.html.includes('id="composer"'), 'the new tab to be drawn');
    const html = panel.webview.html;
    assert.equal(panel.title, 'New session');
    assert.match(html, /data-session="claude:new-[0-9a-f]+"/);
    assert.match(html, /Your first message below starts it/);
    assert.match(html, /placeholder="Message to start a new Claude Code session"/);
    for (const cmd of ['resume', 'continueInNewSession', 'openInClaudeCode', 'rename', 'copyId', 'openRawFile']) {
      assert.ok(!html.includes(`data-cmd="${cmd}"`), `no ${cmd} button before the session exists`);
    }
    assert.ok(!html.includes('id="chat-remote"'), 'no Remote Control button before the session exists');
    const composer = JSON.parse(html.match(/data-composer="([^"]*)"/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    assert.deepEqual(composer.targets.map((t) => t.id), ['here'], 'Chat here is the only target');
    assert.equal(composer.chat.mode, 'acceptEdits', 'the permission-mode setting applies from the first turn');

    // Session actions sent anyway are ignored; `/rc` and `/clear` stay in the box with a notice, and start nothing.
    const chatSend = async (text, permissionMode = 'acceptEdits') => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    await panel.onMessage({ command: 'resume' });
    await panel.onMessage({ command: 'copyId' });
    assert.equal(await chatSend('/rc'), 'sendFailed');
    assert.match(state.panelPosts.find((m) => m.type === 'chatLive').html, /Remote Control can be turned on once this session has started/);
    assert.equal(await chatSend('/clear'), 'sendFailed');
    assert.match(state.panelPosts.find((m) => m.type === 'chatLive').html, /nothing for \/clear to clear/);
    assert.equal(spawned.length, 0);
    assert.deepEqual(state.terminals, []);

    // Before the first message, Default can be picked back after another model (SA-312, SA-315).
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatModel', model: 'sonnet' });
    assert.equal(state.panelPosts.filter((m) => m.type === 'chatState').at(-1).model, 'sonnet');
    await panel.onMessage({ command: 'chatModel', model: '' });
    const pickedBack = state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    assert.equal(pickedBack.model, undefined, 'Default shown again');
    assert.equal(pickedBack.modelDefaultPickable, true, 'Default can be picked in a new session tab');

    // The first message starts claude in the folder with Chat here's flags, no --resume and no --model.
    assert.equal(await chatSend('Start something new'), 'sent');
    await waitFor(() => spawned.length === 1, 'the chat process to start');
    assert.ok(!spawned[0].args.includes('--resume'), spawned[0].args.join(' '));
    assert.ok(!spawned[0].args.includes('--model'), `Default picked back passes no --model: ${spawned[0].args.join(' ')}`);
    assert.ok(!spawned[0].args.includes('--name'), `no handoff, no name: ${spawned[0].args.join(' ')}`);
    assert.equal(spawned[0].args[spawned[0].args.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.ok(spawned[0].args.includes('--permission-prompt-tool') && spawned[0].args.includes('--replay-user-messages'));
    assert.equal(spawned[0].cwd, repo);

    // Its init names the session: the tab becomes that session's own, and the sidebar lists it, with no refresh.
    await waitFor(() => panel.webview.html.includes(`data-session="claude:${NEW_ID}"`), 'the tab to take the new session');
    assert.match(panel.webview.html, /data-adopted-from="claude:new-[0-9a-f]+"/, 'the page carries the box over from the stand-in key');
    assert.ok(panel.webview.html.includes('data-cmd="resume"'), 'the session actions are back');
    assert.ok(panel.webview.html.includes('id="chat-remote"'), 'and so is Remote Control');
    await waitFor(() => sidebarIds().includes(`claude:${NEW_ID}`), 'the sidebar to list the new session');
    await waitFor(() => panel.title === 'Start something new', 'the tab to be titled by its first prompt');

    // The next message goes to the same process, and a restart (another mode) resumes the new session.
    assert.equal(await chatSend('And another thing'), 'sent');
    await waitFor(() => wholeLines(log).some((l) => l.includes('And another thing')), 'the second prompt in the log');
    assert.equal(spawned.length, 1);
    await panel.onMessage({ command: 'chatMode', mode: 'plan' });
    await waitFor(() => spawned[0].exitCode !== null, 'the first process to exit for the new mode');
    assert.equal(await chatSend('In plan mode', 'plan'), 'sent');
    await waitFor(() => spawned.length === 2, 'the restarted process');
    const resume = spawned[1].args.indexOf('--resume');
    assert.equal(spawned[1].args[resume + 1], NEW_ID);
    assert.equal(spawned[1].args[spawned[1].args.indexOf('--permission-mode') + 1], 'plan');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('New Session, Chat Here: with agents found, the agent is picked and the first process starts with --agent; with none, no agent step', async () => {
  const fixtures = path.join(__dirname, 'fixtures', 'claude-agents');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-new-agent-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'bare');
  const configDir = path.join(root, 'config');
  const NEW_ID = '5b5b5b5b-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${NEW_ID}.jsonl`);
  // Writes each prompt and reply to the new session's log, recording the agent as Claude Code does (an agent-setting record).
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const path = require('path');
const log = ${JSON.stringify(log)};
const cwd = ${JSON.stringify(repo)};
const id = ${JSON.stringify(NEW_ID)};
let buf = '';
let n = 0;
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.includes('"type":"user"')) continue;
    const text = JSON.parse(line).message.content;
    n++;
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const at = new Date().toISOString();
    fs.appendFileSync(log, JSON.stringify({ type: 'agent-setting', agentSetting: 'planner', sessionId: id }) + '\\n');
    fs.appendFileSync(log, JSON.stringify({ type: 'user', message: { role: 'user', content: text }, cwd, sessionId: id, uuid: 'au-' + n + process.pid, timestamp: at }) + '\\n');
    out({ type: 'system', subtype: 'init', session_id: id, model: 'claude-stand-in', permissionMode: 'default', cwd });
    out({ type: 'user', message: { role: 'user', content: text }, session_id: id, uuid: 'au-' + n + process.pid, isReplay: true });
    fs.appendFileSync(log, JSON.stringify({ type: 'assistant', message: { id: 'am-' + n + process.pid, role: 'assistant', content: [{ type: 'text', text: 'Reply.' }] }, cwd, sessionId: id, uuid: 'aa-' + n + process.pid, timestamp: at }) + '\\n');
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, session_id: id });
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args, cwd: opts?.cwd }));
    return child;
  };
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    fs.cpSync(path.join(fixtures, 'project'), path.join(repo, '.claude', 'agents'), { recursive: true });
    fs.mkdirSync(bare);
    fs.mkdirSync(projectsDir);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    const folder = (p) => ({ name: path.basename(p), uri: { ...vscode.Uri.file(p), scheme: 'file' } });

    // A folder with no agents, and none in the user's folder: no agent step.
    vscode.workspace.workspaceFolders = [folder(bare)];
    state.pick = () => assert.fail('no agent step without agents');
    assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
    await waitFor(() => state.panels[0]?.webview.html.includes('id="composer"'), 'the agentless tab to be drawn');
    assert.ok(!state.panels[0].webview.html.includes('chip agent'), 'no agent chip');
    state.panels[0].dispose();

    // The project's agents are offered, with Default first and no typed name; cancelling opens nothing.
    vscode.workspace.workspaceFolders = [folder(repo)];
    let offered;
    let pickTitle;
    state.pick = (items, options) => ((offered = items), (pickTitle = options?.title), undefined);
    assert.equal(await state.commands['claudeSessions.newChatSession'](), false);
    assert.equal(state.panels.length, 1);
    assert.match(pickTitle, /: agent$/);
    assert.match(offered[0].label, /Default \(no agent\)/);
    assert.deepEqual(offered.slice(1).map((p) => p.value), ['planner', 'ship-it']);
    assert.ok(!offered.some((p) => /Enter an agent name/.test(p.label)), 'no typed name: print mode ignores an unknown agent');

    // Picking one: the tab shows it, and the first process starts with --agent.
    state.pick = (items) => items.find((p) => p.value === 'planner');
    assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
    const panel = state.panels[1];
    await waitFor(() => panel.webview.html.includes('id="composer"'), 'the new tab to be drawn');
    assert.match(panel.webview.html, /class="chip agent"[^>]*><i class="codicon codicon-hubot"><\/i>planner</);
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatSend', text: 'Plan it' });
    await waitFor(() => spawned.length === 1, 'the chat process to start');
    assert.ok(!spawned[0].args.includes('--resume'));
    assert.equal(spawned[0].args[spawned[0].args.indexOf('--agent') + 1], 'planner');
    // Once adopted, the session's own log names the agent, so the chip stays.
    await waitFor(() => panel.webview.html.includes(`data-session="claude:${NEW_ID}"`), 'the tab to take the new session');
    assert.match(panel.webview.html, /class="chip agent"[^>]*><i class="codicon codicon-hubot"><\/i>planner</);

    // A restart resumes the session, which keeps its agent, so --agent is not passed again.
    await waitFor(() => state.panelPosts.some((m) => m.type === 'chatState' && m.busy === false), 'the first turn to end');
    await panel.onMessage({ command: 'chatMode', mode: 'plan' });
    await waitFor(() => spawned[0].exitCode !== null, 'the first process to exit for the new mode');
    await panel.onMessage({ command: 'chatSend', text: 'More', permissionMode: 'plan' });
    await waitFor(() => spawned.length === 2, 'the restarted process');
    assert.equal(spawned[1].args[spawned[1].args.indexOf('--resume') + 1], NEW_ID);
    assert.ok(!spawned[1].args.includes('--agent'), spawned[1].args.join(' '));
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    if (savedConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    }
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Continue in New Session, Chat Here: the picker and the message box open a new Claude Code tab in the session folder that sends the handoff at once; a missing folder, a cancelled step and a closed tab are reported', async () => {
  const fixtures = path.join(__dirname, 'fixtures', 'claude-agents');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-continue-here-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'bare');
  const other = path.join(root, 'other');
  const gone = path.join(root, 'gone');
  const configDir = path.join(root, 'config');
  // Each chat process is its own new session, with an id of its own: the n-th one started gets NEW_ID(n).
  const NEW_ID = (n) => `5c5c5c5c-1111-4222-8333-9444555500${String(n).padStart(2, '0')}`;
  const logOf = (n) => path.join(projectsDir, 'C--new', `${NEW_ID(n)}.jsonl`);
  // Writes each prompt and a reply to its session's log, as the new-session stand-ins above do. Started with --name,
  // it also logs the name as the session's custom title, as Claude Code does (claude-stream-json.md section 15a).
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const path = require('path');
const [id, log, cwd, name] = process.argv.slice(2);
let buf = '';
let n = 0;
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.includes('"type":"user"')) continue;
    const text = JSON.parse(line).message.content;
    n++;
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const at = new Date().toISOString();
    fs.appendFileSync(log, JSON.stringify({ type: 'user', message: { role: 'user', content: text }, cwd, sessionId: id, uuid: 'cu-' + n + process.pid, timestamp: at }) + '\\n');
    out({ type: 'system', subtype: 'init', session_id: id, model: 'claude-stand-in', permissionMode: 'default', cwd });
    out({ type: 'user', message: { role: 'user', content: text }, session_id: id, uuid: 'cu-' + n + process.pid, isReplay: true });
    fs.appendFileSync(log, JSON.stringify({ type: 'assistant', message: { id: 'cm-' + n + process.pid, role: 'assistant', content: [{ type: 'text', text: 'Summarised.' }] }, cwd, sessionId: id, uuid: 'ca-' + n + process.pid, timestamp: at }) + '\\n');
    if (name) {
      fs.appendFileSync(log, JSON.stringify({ type: 'custom-title', customTitle: name, sessionId: id }) + '\\n' + JSON.stringify({ type: 'agent-name', agentName: name, sessionId: id }) + '\\n');
    }
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, session_id: id });
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  const nameOf = (args) => (args.includes('--name') ? args[args.indexOf('--name') + 1] : undefined);
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const n = spawned.length + 1;
    const child = realSpawn(process.execPath, [standIn, NEW_ID(n), logOf(n), opts?.cwd ?? '', nameOf(args) ?? ''], opts);
    spawned.push(Object.assign(child, { args, cwd: opts?.cwd }));
    return child;
  };
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    fs.cpSync(path.join(fixtures, 'project'), path.join(repo, '.claude', 'agents'), { recursive: true });
    fs.mkdirSync(bare);
    fs.mkdirSync(other);
    const ts = new Date(Date.now() - 120_000).toISOString();
    const source = (dir, id, cwd, prompt) =>
      writeSession(path.join(projectsDir, dir), id, [
        { type: 'user', message: { content: prompt }, cwd, uuid: `${id}-1`, timestamp: ts },
        { type: 'assistant', message: { id: `${id}-m`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready when you are.' }] }, cwd, uuid: `${id}-2`, timestamp: ts },
      ]);
    source('C--repo', 'here-repo', repo, 'Plan the release');
    source('C--gone', 'here-gone', gone, 'A folder since deleted');
    // A VS Code chat from an empty window: a session that never had a folder.
    const userDir = path.join(root, 'Code', 'User');
    const emptyWindow = path.join(userDir, 'globalStorage', 'emptyWindowChatSessions');
    fs.mkdirSync(emptyWindow, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'vscode-chat', '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'), path.join(emptyWindow, '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'));
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: userDir, claudeCommand: process.execPath, reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: { 'composerTarget.claude': 'vscode-chat' },
    };
    const { vscode, last } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const folder = (p) => ({ name: path.basename(p), uri: { ...vscode.Uri.file(p), scheme: 'file' } });
    vscode.workspace.workspaceFolders = [folder(bare)];
    const inRepo = { sessionKey: 'claude:here-repo' };
    const inGone = { sessionKey: 'claude:here-gone' };
    const continueWith = (s) => state.commands['claudeSessions.continueInNewSessionWithModel'](s);
    const firstPrompt = async (n) => {
      await waitFor(() => fs.existsSync(logOf(n)) && fs.readFileSync(logOf(n), 'utf8').includes('"type":"assistant"'), `session ${n}'s first turn`);
      return JSON.parse(fs.readFileSync(logOf(n), 'utf8').split('\n')[0]).message.content;
    };

    // The picker: Chat here right after the Claude Code CLI (no Claude Code extension here), and it takes no model or
    // effort step. With agents in the folder, the agent step comes next; cancelling it opens nothing.
    let tools;
    const titles = [];
    state.pick = (items, options) => (titles.push(options.title), (tools ??= items), undefined);
    assert.equal(await continueWith(inRepo), false);
    assert.deepEqual(tools.map((i) => i.value), ['claude', 'chat-here', 'copilot-cli', 'vscode-chat']);
    const row = tools[1];
    assert.match(row.label, /^\$\(comment\) Chat here$/);
    assert.equal(row.description, 'SessionsAI tab');
    assert.match(row.detail, /new Claude Code session in a transcript tab/);
    titles.length = 0;
    state.pick = (items, options) => (titles.push(options.title), titles.length === 1 ? items.find((i) => i.value === 'chat-here') : undefined);
    assert.equal(await continueWith(inRepo), false);
    assert.deepEqual(titles, ['Continue in New Session: tool', 'Continue in New Session, Chat Here: agent']);
    assert.equal(state.panels.length, 0, 'no tab for a cancelled agent step');
    assert.equal(spawned.length, 0);

    // Picked with an agent: a new tab in the session's own folder, whose chat starts at once, as a new session (no
    // --resume) with the agent, and is sent the handoff; no terminal. The tab then becomes that session's.
    state.pick = (items) => items.find((i) => i.value === 'chat-here') ?? items.find((i) => i.value === 'planner');
    assert.equal(await continueWith(inRepo), true);
    const panel = state.panels.at(-1);
    // Named as the terminal path names it, and the tab says so from the start (SA-353).
    assert.equal(panel.title, 'Continued: Plan the release', 'the new tab is titled with the name at once');
    await waitFor(() => spawned.length === 1, 'the chat process to start');
    assert.ok(!spawned[0].args.includes('--resume'), spawned[0].args.join(' '));
    assert.equal(spawned[0].args[spawned[0].args.indexOf('--agent') + 1], 'planner');
    assert.equal(nameOf(spawned[0].args), 'Continued: Plan the release');
    assert.equal(spawned[0].cwd, repo);
    const handoff = await firstPrompt(1);
    assert.match(handoff, /^I'm continuing work from an earlier Claude Code session \("Plan the release"\)/);
    assert.match(handoff, /## Your last reply\nReady when you are\./);
    assert.match(handoff, /wait for my instruction\.$/);
    await waitFor(() => panel.webview.html.includes(`data-session="claude:${NEW_ID(1)}"`), 'the tab to take the new session');
    // The logged name is the session's title once the tab has the session: the tab and the sidebar row.
    // The reload `init` starts can read the log before the stand-in has appended the name (under load, SA-405); then,
    // as in VS Code, the log's watcher reports that append, and the model's reload brings the name in.
    await waitFor(() => fs.readFileSync(logOf(1), 'utf8').includes('"type":"custom-title"'), 'the name in the log');
    state.watchers.find((w) => !w.disposed && w.pattern.pattern === '*/*.jsonl').change.forEach((f) => f());
    await waitFor(() => panel.title === 'Continued: Plan the release', 'the adopted tab to keep the name');
    const card = () => last('state')?.groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${NEW_ID(1)}`);
    await waitFor(() => card()?.title === 'Continued: Plan the release', 'the sidebar row to be named');
    assert.deepEqual(state.terminals, []);
    assert.equal(state.memento['composerTarget.claude'], 'vscode-chat', "the picker leaves the message box's remembered target alone");

    // A folder that no longer exists: the CLI's warning, and the tab opens in the window's one folder, which has no
    // agents, so there is no agent step.
    state.pick = (items) => items.find((i) => i.value === 'chat-here');
    assert.equal(await continueWith(inGone), true);
    assert.match(warnings.pop(), /The session's folder no longer exists \(.*gone\)\. The new session starts in the default folder\./);
    await waitFor(() => spawned.length === 2, 'the second chat process');
    assert.equal(spawned[1].cwd, bare);
    assert.ok(!spawned[1].args.includes('--agent'), spawned[1].args.join(' '));
    assert.match(await firstPrompt(2), /\("A folder since deleted"\)/);

    // With several folders open, the folder is picked; cancelling that opens nothing.
    vscode.workspace.workspaceFolders = [folder(bare), folder(other)];
    titles.length = 0;
    const panelsBefore = state.panels.length;
    state.pick = (items, options) => (titles.push(options.title), items.find((i) => i.value === 'chat-here'));
    assert.equal(await continueWith(inGone), false);
    assert.deepEqual(titles, ['Continue in New Session: tool', 'Continue in New Session, Chat Here: folder']);
    assert.equal(state.panels.length, panelsBefore);
    warnings.length = 0;
    vscode.workspace.workspaceFolders = [folder(bare)];

    // The message box: New Chat here session is a target, after the Claude Code CLI, and is no CLI (no model step).
    await state.commands['claudeSessions.openTranscript'](inRepo);
    const box = JSON.parse(/data-composer="([^"]*)"/.exec(state.panels.at(-1).webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.deepEqual(box.targets.map((t) => t.id), ['here', 'claude', 'chat-here', 'copilot-cli', 'vscode-chat']);
    assert.deepEqual(box.targets[2], { id: 'chat-here', label: 'New Chat here session', icon: 'comment', same: false, cli: false });
    // Closed, so the next open of this session draws a new page rather than showing this one.
    state.panels.at(-1).dispose();
    // Sending to it asks for the agent (the folder has some), sends the handoff with the message at once, and is
    // remembered as the box's target; a model pick asked for anyway is not offered.
    titles.length = 0;
    state.pick = (items, options) => (titles.push(options.title), items[0]);
    assert.equal(await state.commands['claudeSessions.sendMessage'](inRepo, 'Now add the tests.', 'chat-here', 'handoff', true), true);
    assert.deepEqual(titles, ['Continue in New Session, Chat Here: agent']);
    await waitFor(() => spawned.length === 3, 'the third chat process');
    assert.ok(!spawned[2].args.includes('--agent'), 'Default is no agent');
    assert.ok(!spawned[2].args.includes('--model'), spawned[2].args.join(' '));
    assert.equal(nameOf(spawned[2].args), 'Continued: Plan the release', 'the message box names it too');
    const sent = await firstPrompt(3);
    assert.match(sent, /^I'm continuing work from an earlier Claude Code session/);
    assert.match(sent, /Carry on with my next request:\n\nNow add the tests\.$/);
    assert.equal(state.memento['composerTarget.claude'], 'chat-here');
    await state.commands['claudeSessions.openTranscript'](inGone);
    const remembered = JSON.parse(/data-composer="([^"]*)"/.exec(state.panels.at(-1).webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(remembered.target, 'chat-here', 'the remembered target is the next box default');
    // A remembered target this build does not know (a later one's) falls back to the default.
    state.memento['composerTarget.claude'] = 'some-later-target';
    await state.commands['claudeSessions.openTranscript'](inRepo);
    const unknown = JSON.parse(/data-composer="([^"]*)"/.exec(state.panels.at(-1).webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    assert.equal(unknown.target, 'here');

    // The new tab closes before the handoff can be sent: no process, and a warning says so rather than nothing.
    state.onPanel = (p) => {
      let html = '';
      Object.defineProperty(p.webview, 'html', {
        get: () => html,
        set: (v) => ((html = v), p.dispose?.()),
        configurable: true,
      });
    };
    state.pick = (items) => items.find((i) => i.value === 'chat-here') ?? items[0];
    assert.equal(await continueWith(inRepo), false);
    delete state.onPanel;
    assert.equal(spawned.length, 3, 'no process for a closed tab');
    assert.match(warnings.pop(), /closed before the handoff could be sent/);

    // The one-click Continue in New Session (SA-352), with continueInNewSessionTarget unset (chatHere): a new Chat here
    // tab in the session's folder, sent the handoff at once. No step at all, not even the agent step this folder has
    // agents for, so no --agent; and no terminal.
    titles.length = 0;
    state.pick = (items, options) => (titles.push(options.title), undefined);
    assert.equal(await state.commands['claudeSessions.continueInNewSession'](inRepo), true);
    assert.deepEqual(titles, [], 'no picker');
    await waitFor(() => spawned.length === 4, 'the one-click chat process');
    assert.ok(!spawned[3].args.includes('--resume'), spawned[3].args.join(' '));
    assert.ok(!spawned[3].args.includes('--agent'), spawned[3].args.join(' '));
    assert.equal(nameOf(spawned[3].args), 'Continued: Plan the release', 'and the one-click');
    assert.equal(spawned[3].cwd, repo);
    assert.match(await firstPrompt(4), /^I'm continuing work from an earlier Claude Code session \("Plan the release"\)/);
    // From a transcript's top bar, the same; the transcript's tab then closes, as it does for every target.
    await state.commands['claudeSessions.openTranscript'](inRepo);
    const fromTab = state.panels.filter((p) => p.webview.html.includes('data-session="claude:here-repo"')).at(-1);
    let closed = false;
    const dispose = fromTab.dispose;
    fromTab.dispose = (...a) => ((closed = true), dispose?.apply(fromTab, a));
    await fromTab.onMessage({ command: 'continueInNewSession' });
    await waitFor(() => spawned.length === 5, 'the top bar one-click chat process');
    assert.equal(spawned[4].cwd, repo);
    assert.ok(closed, 'the transcript closed');
    assert.deepEqual(state.terminals, []);
    // The sidebar card's tooltip says so for every tool; with sameTool, the tooltips from before, word for word.
    const chatHereTitle = 'Continue in a new Chat here tab, with a handoff of where this one left off';
    assert.deepEqual(last('state').continueTitles, { claude: chatHereTitle, 'copilot-cli': chatHereTitle, 'vscode-chat': chatHereTitle });
    state.config.continueInNewSessionTarget = 'sameTool';
    state.changeConfig('continueInNewSessionTarget');
    await waitFor(() => last('state').continueTitles.claude !== chatHereTitle, 'the sidebar to follow the setting');
    assert.deepEqual(last('state').continueTitles, {
      claude: 'Continue in a new session: starts the CLI with a handoff of where this one left off',
      'copilot-cli': 'Continue in a new session: starts the CLI with a handoff of where this one left off',
      'vscode-chat': 'Continue in a new chat, with a handoff of where this one left off',
    });
    delete state.config.continueInNewSessionTarget;
    state.changeConfig('continueInNewSessionTarget');

    // A session that never had a folder (the VS Code chat from an empty window): no "folder no longer exists" warning,
    // from the one-click or the picker's Chat here; the tab opens quietly in the window's one folder. A session whose
    // folder is known but gone still gets the warning, from the one-click too.
    const noFolder = { sessionKey: 'vscode-chat:63869299-99f3-491c-89c4-bb361f7147f7' };
    warnings.length = 0;
    assert.equal(await state.commands['claudeSessions.continueInNewSession'](noFolder), true);
    await waitFor(() => spawned.length === 6, 'the no-folder one-click chat process');
    assert.equal(spawned[5].cwd, bare);
    assert.match(await firstPrompt(6), /^I'm continuing work from an earlier/);
    state.pick = (items) => items.find((i) => i.value === 'chat-here');
    assert.equal(await continueWith(noFolder), true);
    await waitFor(() => spawned.length === 7, 'the no-folder picked chat process');
    assert.equal(spawned[6].cwd, bare);
    assert.deepEqual(warnings, [], 'no folder warning for a session that never had a folder');
    assert.equal(await state.commands['claudeSessions.continueInNewSession'](inGone), true);
    await waitFor(() => spawned.length === 8, 'the gone-folder one-click chat process');
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings.pop(), /The session's folder no longer exists \(.*gone\)\. The new session starts in the default folder\./);

    // Continuing a continued session keeps one "Continued: " prefix, as the terminal path does.
    assert.equal(await state.commands['claudeSessions.continueInNewSession']({ sessionKey: `claude:${NEW_ID(1)}` }), true);
    await waitFor(() => spawned.length === 9, 'the continued-again chat process');
    assert.equal(nameOf(spawned[8].args), 'Continued: Plan the release');
    assert.equal(state.panels.at(-1).title, 'Continued: Plan the release');

    // No Claude Code to start: the one-click tab's start error names the setting that takes the one-click back to the
    // session's own tool. A Chat here tab picked by hand has no such line: it was asked for.
    state.config.claudeCommand = path.join(root, 'missing', 'claude.exe');
    // Each check reads the start error the new tab itself posted: other open tabs post chatLive too (an empty one, say),
    // in an order that depends on timing.
    const hint = /set claudeSessions\.continueInNewSessionTarget to sameTool/;
    const startError = /needs the Claude Code executable/;
    let tabPosts;
    state.onPanel = (panel) => {
      const own = (tabPosts = []);
      const post = panel.webview.postMessage;
      panel.webview.postMessage = (m) => (own.push(m), post(m));
    };
    const errorPost = () => tabPosts?.filter((m) => m.type === 'chatLive' && startError.test(m.html)).at(-1);
    await state.commands['claudeSessions.continueInNewSession'](inRepo);
    await waitFor(() => errorPost(), 'the one-click tab start error');
    assert.match(errorPost().html, hint);
    tabPosts = undefined;
    state.pick = (items) => items.find((i) => i.value === 'chat-here') ?? items[0];
    await continueWith(inRepo);
    await waitFor(() => errorPost(), 'the picked tab start error');
    assert.doesNotMatch(errorPost().html, hint);
    delete state.onPanel;
    state.config.claudeCommand = process.execPath;
    assert.equal(spawned.length, 9);

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    if (savedConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    }
    await stopStandInsAndRemove(root, spawned);
  }
});

/**
 * Claude Code logs a turn's prompt as the turn starts, but replays it (with its uuid) only just before the first
 * assistant message (doc section 1), and the reply's own record may come only when the reply ends. A log read in
 * between used to show the prompt twice, once logged and once as the pending bubble, until the reply's end. `fresh`:
 * the chat is a new session's (New Session, Chat Here), else a resumed one's.
 */
async function promptShownOnce(fresh) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-once-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = fresh ? '6b6b6b6b-1111-4222-8333-944455556666' : '6c6c6c6c-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  const go = path.join(root, 'go');
  const release = path.join(root, 'release');
  // Logs each prompt at once, then waits for `go` before replaying it, then for `release` before the reply.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const path = require('path');
const log = ${JSON.stringify(log)};
const id = ${JSON.stringify(ID)};
const cwd = ${JSON.stringify(repo)};
const out = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
const wait = (file) => new Promise((r) => { const t = setInterval(() => { if (fs.existsSync(file)) { fs.unlinkSync(file); clearInterval(t); r(); } }, 15); });
let buf = '';
let chain = Promise.resolve();
let n = 0;
async function turn(text) {
  const k = ++n + '-' + process.pid;
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.appendFileSync(log, JSON.stringify({ type: 'user', message: { role: 'user', content: text }, cwd, sessionId: id, uuid: 'u-' + k, timestamp: new Date().toISOString() }) + '\\n');
  out({ type: 'system', subtype: 'init', session_id: id, model: 'claude-stand-in', permissionMode: 'default', cwd });
  await wait(${JSON.stringify(go)});
  out({ type: 'user', message: { role: 'user', content: text }, session_id: id, uuid: 'u-' + k, isReplay: true });
  await wait(${JSON.stringify(release)});
  const message = { id: 'm-' + k, role: 'assistant', content: [{ type: 'text', text: 'Answer ' + k + '.' }] };
  fs.appendFileSync(log, JSON.stringify({ type: 'assistant', message, cwd, sessionId: id, uuid: 'a-' + k, timestamp: new Date().toISOString() }) + '\\n');
  out({ type: 'assistant', message, session_id: id, uuid: 'a-' + k });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, session_id: id });
}
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.includes('"type":"user"')) { const text = JSON.parse(line).message.content; chain = chain.then(() => turn(text)); }
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(projectsDir);
    if (!fresh) {
      const old = new Date(Date.now() - 3_600_000).toISOString();
      writeSession(path.dirname(log), ID, [
        { type: 'user', message: { content: 'An older prompt' }, cwd: repo, sessionId: ID, uuid: 'o-1', timestamp: old },
        { type: 'assistant', message: { id: 'om', content: [{ type: 'text', text: 'Older answer.' }] }, cwd: repo, sessionId: ID, uuid: 'o-2', timestamp: old },
      ]);
      const t = new Date(Date.now() - 60_000);
      fs.utimesSync(log, t, t);
    }
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ name: 'repo', uri: { ...vscode.Uri.file(repo), scheme: 'file' } }];
    if (fresh) {
      await state.commands['claudeSessions.newChatSession']();
    } else {
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    }
    const panel = state.panels[0];
    await waitFor(() => panel.webview.html.includes('id="composer"'), 'the tab to be drawn');
    const conversation = () => panel.webview.html.split('<main class="conversation">')[1]?.split('</main>')[0] ?? '';
    const drawnPending = () => JSON.parse(panel.webview.html.match(/data-composer="([^"]*)"/)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')).chat.live;
    const pendingNow = () => state.panelPosts.filter((m) => m.type === 'chatLive').at(-1)?.html ?? drawnPending();
    const bubbles = (html, text) => (html.match(/class="msg user chat-pending"[\s\S]*?<\/div><\/div>/g) ?? []).filter((b) => b.includes(text)).length;
    const turnOver = () => state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy === false;

    for (const text of ['what is 1+1', 'and 2+2', 'then 3+3']) {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text });
      await waitFor(() => wholeLines(log).some((l) => l.includes(text)), `"${text}" in the log`);
      // The log is read (Reload, or the watcher) after the prompt was logged and before Claude Code replays it.
      await waitFor(() => !fresh || panel.webview.html.includes(`data-session="claude:${ID}"`), 'the new tab to take its session');
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'refresh' });
      await waitFor(() => conversation().includes(text), `"${text}" in the logged conversation`);
      assert.equal(bubbles(pendingNow(), text), 0, `"${text}" is logged, and also shown pending (before the replay)`);
      // The replay comes; the reply is still running and has written nothing more to the log.
      fs.writeFileSync(go, '');
      await waitFor(() => !fs.existsSync(go), 'the replay');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(bubbles(pendingNow(), text), 0, `"${text}" is logged, and also shown pending (after the replay)`);
      fs.writeFileSync(release, '');
      await waitFor(turnOver, `the turn of "${text}" to end`);
    }
    assert.equal(spawned.length, 1, 'one process for every message');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
}

test('Chat here: a prompt the log already shows is not shown again as pending while the reply runs (resumed session)', () => promptShownOnce(false));
test('Chat here: a prompt the log already shows is not shown again as pending while the reply runs (new session)', () => promptShownOnce(true));

test('Chat here: Resume, Send to the CLI and Open in Claude Code ask to end the chat, which holds the session until its process exits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7d7d7d7d-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  // A stand-in for claude.exe that stays up between turns, answers each message with a result, and on stdin EOF
  // writes to the session log (as Claude Code does) and exits a moment later: the window the guards must cover.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.includes('"type":"user"')) {
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 }) + '\\n');
    }
  }
});
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ type: 'system', subtype: 'stand-in', uuid: 's-' + process.pid }) + '\\n');
  setTimeout(() => process.exit(0), 400);
});
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const earlierExited = spawned.every((c) => c.exitCode !== null || c.signalCode !== null);
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { earlierExited }));
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  try {
    fs.mkdirSync(repo);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the guard test' }, cwd: repo, uuid: 'g-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'g-2', timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: root } } },
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    let answer;
    let buttons;
    vscode.window.showWarningMessage = async (m, _options, ...items) => (warnings.push(m), (buttons = items), answer);
    const opened = [];
    state.commands['claude-vscode.editor.open'] = (...a) => opened.push(a);
    const session = { sessionKey: `claude:${ID}` };
    await state.commands['claudeSessions.openTranscript'](session);
    const panel = state.panels[0];
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    const turnDone = () => waitFor(() => posted('chatState').at(-1)?.busy === false && posted('chatState').at(-1)?.running, 'the turn to end');

    assert.equal(await chatSend('hello'), 'sent');
    await turnDone();
    assert.equal(spawned.length, 1);

    // Declined: each refuses, starts nothing, and the chat carries on.
    const held = /being chatted with in its transcript tab.*fork its log/;
    assert.equal(await state.commands['claudeSessions.resume'](session), false);
    assert.match(warnings.pop(), held);
    assert.deepEqual(buttons, ['Keep Chatting', 'End Chat and Resume']);
    // The first button, as a stray key presses it, declines like Cancel, and the sidebar has the keyboard again (SA-647).
    answer = 'Keep Chatting';
    let keyboards = 0;
    state.commands['claudeSessions.list.focus'] = () => void keyboards++;
    assert.equal(await state.commands['claudeSessions.resume']({ ...session, webview: 'claudeSessions.list' }), false);
    assert.match(warnings.pop(), held);
    assert.equal(keyboards, 1);
    assert.equal(await state.commands['claudeSessions.sendMessage'](session, 'to the CLI', 'claude', 'same', false), false);
    assert.match(warnings.pop(), held);
    answer = undefined;
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), false);
    assert.match(warnings.pop(), held);
    assert.deepEqual(state.terminals, []);
    assert.deepEqual(opened, []);
    assert.ok(alive(spawned[0]), 'the chat process is still up');

    // Accepted: the chat ends, its process has exited, and only then does the session open elsewhere.
    answer = 'End Chat and Resume';
    // The session's folder is open in this window, so nothing else is asked.
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: repo, scheme: 'file' } }];
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), true);
    vscode.workspace.workspaceFolders = [];
    assert.match(warnings.pop(), held);
    assert.ok(!alive(spawned[0]), 'exited before the session opened elsewhere');
    assert.equal(opened[0][0], ID);
    answer = undefined;

    // Chatting again: the old process's own last log write is no other writer's, so nothing is asked.
    assert.equal(await chatSend('again'), 'sent');
    await turnDone();
    assert.equal(spawned.length, 2);
    assert.deepEqual(warnings, []);

    // End chat lets go of the process only once it has exited: until then the session is held, and a new message
    // waits for it rather than putting a second process on the log.
    const ending = panel.onMessage({ command: 'chatEnd' });
    assert.equal(await state.commands['claudeSessions.resume'](session), false);
    assert.match(warnings.pop(), held, 'still held while its process exits');
    assert.equal(await chatSend('third'), 'sent');
    await ending;
    // The waiting message starts its process once the old one has exited, which can land after `ending` settles on
    // a slow machine, so wait for it rather than expect it already there.
    await waitFor(() => spawned.length >= 3, 'the waiting message to start its process');
    assert.equal(spawned.length, 3);
    assert.ok(spawned[2].earlierExited, 'the new process started after the old one exited');
    await turnDone();
    assert.deepEqual(warnings, []);

    // Closing the tab: held until the process exits, and window close waits for that shutdown.
    panel.dispose();
    assert.equal(await state.commands['claudeSessions.resume'](session), false);
    assert.match(warnings.pop(), held);
    assert.ok(alive(spawned[2]));
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.ok(spawned.every((c) => !alive(c)), 'no chat process outlives the window');
    assert.deepEqual(state.terminals, []);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Chat here: a chat ended mid-reply lets the reply finish; Resume can wait for it or stop it now, and window close interrupts after a grace period', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '8e8e8e8e-1111-4222-8333-944455556666';
  const OTHER = '8e8e8e8e-2222-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  const release = path.join(root, 'release');
  // A stand-in for claude.exe that records every stdin line, answers a "slow" message only once the test creates the
  // release file (or on an interrupt, as a stopped turn), and on stdin EOF writes to the log and exits a moment later.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const stdinLog = ${JSON.stringify(root)} + '/stdin-' + process.pid + '.log';
const release = ${JSON.stringify(release)};
let buf = '';
let poll;
const result = (extra) => process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, ...extra }) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(stdinLog, line + '\\n');
    if (line.includes('"type":"user"')) {
      if (!line.includes('slow')) {
        result();
        continue;
      }
      poll = setInterval(() => {
        if (fs.existsSync(release)) {
          fs.unlinkSync(release);
          clearInterval(poll);
          poll = undefined;
          result();
        }
      }, 20);
    } else if (line.includes('"subtype":"interrupt"') && poll) {
      clearInterval(poll);
      poll = undefined;
      result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
    }
  }
});
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ type: 'system', subtype: 'stand-in', uuid: 's-' + process.pid }) + '\\n');
  setTimeout(() => process.exit(0), 200);
});
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  const stdinOf = (child) => {
    const file = path.join(root, `stdin-${child.pid}.log`);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  const interrupted = (child) => /"subtype":"interrupt"/.test(stdinOf(child));
  try {
    fs.mkdirSync(repo);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the finish test' }, cwd: repo, uuid: 'f-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'f-2', timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    // Another session in the folder, for the preview tab to switch to (2b).
    writeSession(path.dirname(log), OTHER, [
      { type: 'user', message: { content: 'Another session' }, cwd: repo, uuid: 'o-1', timestamp: old.toISOString() },
    ]);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: root } } },
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    let answer;
    vscode.window.showWarningMessage = async (m, ...rest) => (warnings.push({ m, buttons: rest.filter((x) => typeof x === 'string') }), answer);
    const opened = [];
    state.commands['claude-vscode.editor.open'] = (...a) => opened.push(a);
    const session = { sessionKey: `claude:${ID}` };
    const other = { sessionKey: `claude:${OTHER}` };
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const openChat = async (text) => {
      await state.commands['claudeSessions.openTranscript'](session);
      const panel = state.panels.at(-1);
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text });
      assert.ok(posted('sent').length, `sent: ${text}`);
      await waitFor(() => spawned.length && stdinOf(spawned.at(-1)).includes(text), `the stand-in to get "${text}"`);
      return { panel, child: spawned.at(-1) };
    };
    const replying = /Claude is still replying in the chat.*fork its log/;
    // The session's folder is open in this window, so Open in Claude Code asks nothing else.
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: repo, scheme: 'file' } }];

    // 1. Closing the tab mid-reply: no interrupt, the process keeps going, and the session stays held.
    let { child } = await openChat('slow one');
    state.panels.at(-1).dispose();
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(alive(child), 'the reply carries on after the tab closed');
    assert.ok(!interrupted(child), 'no interrupt line on stdin');
    // Cancel: nothing happens. Asked from the sidebar's right-click menu, the sidebar has the keyboard again (SA-528).
    let keyboards = 0;
    state.commands['claudeSessions.list.focus'] = () => void keyboards++;
    const fromMenu = { ...session, webview: 'claudeSessions.list' };
    assert.equal(await state.commands['claudeSessions.resume'](fromMenu), false);
    assert.equal(keyboards, 1);
    const asked = warnings.pop();
    assert.match(asked.m, replying);
    assert.deepEqual(asked.buttons, ['Keep Chatting', 'Wait for the Reply', 'Stop It Now']);
    assert.ok(alive(child) && !interrupted(child));
    // The first button, as a stray key presses it, does the same (SA-647): the chat is not even ending.
    answer = 'Keep Chatting';
    assert.equal(await state.commands['claudeSessions.resume'](fromMenu), false);
    assert.equal(keyboards, 2);
    assert.equal(warnings.length, 1);
    warnings.length = 0;
    assert.ok(!state.progress?.length, 'nothing waits for the reply');
    assert.ok(alive(child) && !interrupted(child));
    // Wait, then cancel the wait: nothing opens, and the reply still finishes.
    answer = 'Wait for the Reply';
    state.cancelProgress = true;
    assert.equal(await state.commands['claudeSessions.resume'](session), false);
    state.cancelProgress = false;
    assert.deepEqual(state.terminals, []);
    assert.ok(alive(child) && !interrupted(child));
    // Wait: the action goes ahead only once the reply is in and the process has exited.
    let done = false;
    const waiting = state.commands['claudeSessions.openInClaudeCode'](fromMenu).then((r) => ((done = true), r));
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(done, false, 'waits for the reply');
    assert.equal(keyboards, 3, 'the sidebar has the keyboard while it waits');
    assert.match(state.progress.at(-1).title, /Waiting for Claude to finish replying/);
    assert.equal(state.progress.at(-1).cancellable, true);
    fs.writeFileSync(release, '');
    assert.equal(await waiting, true);
    assert.ok(!alive(child), 'exited before the session opened elsewhere');
    assert.ok(!interrupted(child), 'the reply was never interrupted');
    assert.equal(opened.length, 1);
    assert.equal(keyboards, 3, 'and the chat keeps it when it opens');

    // 2. End chat mid-reply, with the tab open: the reply finishes there. Stop It Now interrupts it.
    ({ child } = await openChat('slow two'));
    const panel = state.panels.at(-1);
    state.panelPosts.length = 0;
    const ending = panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => posted('chatState').at(-1)?.finishing === true, 'the chat bar to show the reply finishing');
    assert.ok(!interrupted(child));
    answer = 'Stop It Now';
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), true);
    assert.match(warnings.pop().m, replying);
    assert.ok(interrupted(child), 'stopped with the interrupt');
    assert.ok(!alive(child), 'exited before the session opened elsewhere');
    assert.equal(opened.length, 2);
    await ending;
    assert.equal(posted('chatState').at(-1)?.finishing, false);
    answer = undefined;

    // 2b. SA-246: the tab closed mid-reply and the session opened again. The new tab shows the reply finishing (Queue on
    // Send, Stop); the preview tab switched to another session leaves it behind, and takes it up again coming back. Stop
    // there interrupts it, and once the process has exited the bar is the usual idle one.
    ({ child } = await openChat('slow four'));
    state.panels.at(-1).dispose();
    await state.commands['claudeSessions.openTranscript'](session);
    const reopened = state.panels.at(-1);
    // The chat bar's state the page is built with.
    const pageState = () => {
      const attr = /data-composer="([^"]*)"/.exec(reopened.webview.html)[1];
      const json = attr.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      return JSON.parse(json).chat.state;
    };
    assert.equal(pageState().finishing, true, 'the reopened tab shows the reply finishing');
    assert.equal(pageState().busy, true, 'Send reads Queue');
    await state.commands['claudeSessions.openTranscript'](other);
    assert.equal(state.panels.at(-1), reopened, 'the preview tab took the other session');
    assert.equal(pageState().finishing, false, "the other session's tab shows nothing of it");
    await state.commands['claudeSessions.openTranscript'](session);
    assert.equal(pageState().finishing, true, 'shown again back on the session');
    state.panelPosts.length = 0;
    await reopened.onMessage({ command: 'chatStop' });
    await waitFor(() => interrupted(child), 'Stop in the reopened tab to interrupt the reply');
    await waitFor(() => !alive(child), 'the process to exit');
    await waitFor(() => posted('chatState').at(-1)?.finishing === false, 'the reopened tab to show the usual bar');
    assert.equal(posted('chatState').at(-1).busy, false);
    // SA-249: a stopped reply is not notified, nor are the ones above that finished with no tab showing them.
    assert.deepEqual(state.infos, [], 'no reply-finished notification without a tab showing it, or after Stop');

    // 2c. SA-249: the reply finishes while the reopened tab is not in front: one reply-finished notification, whose
    // Show brings that tab back. In front, none.
    const finished = () => state.infos.filter((m) => /^Claude finished replying in "/.test(m));
    ({ child } = await openChat('slow five'));
    state.panels.at(-1).dispose();
    await state.commands['claudeSessions.openTranscript'](session);
    const behind = state.panels.at(-1);
    Object.assign(behind, { active: false, viewColumn: 2 });
    const reveals = [];
    behind.reveal = (...args) => reveals.push(args);
    state.infoPick = (m, items) => (/finished replying/.test(m) ? items[0] : undefined);
    fs.writeFileSync(release, '');
    await waitFor(() => !alive(child), 'the process to exit');
    await waitFor(() => finished().length, 'the reply-finished notification');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(finished().length, 1, 'notified once');
    assert.deepEqual(reveals, [[2, false]], 'Show brought the reopened tab back');
    state.infoPick = undefined;
    state.infos.length = 0;
    ({ child } = await openChat('slow six'));
    state.panels.at(-1).dispose();
    await state.commands['claudeSessions.openTranscript'](session);
    state.panels.at(-1).active = true;
    fs.writeFileSync(release, '');
    await waitFor(() => !alive(child), 'the process to exit');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(state.infos, [], 'nothing notified while the reopened tab is in front');

    // 3. Window close mid-reply: the reply gets a grace period, then the interrupt; nothing outlives the window.
    ({ child } = await openChat('slow three'));
    const started = Date.now();
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.ok(Date.now() - started >= 1000, 'the running turn was given its grace period');
    assert.ok(interrupted(child), 'then interrupted');
    assert.ok(spawned.every((c) => !alive(c)), 'no chat process outlives the window');
    assert.deepEqual(state.terminals, []);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Chat here: permission cards are answered from the tab in order, and Stop or closing the tab denies an open one', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '9f9f9f9f-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  // A stand-in for claude.exe that records every stdin line. A message naming N calls asks permission for N tool calls
  // at once and holds the turn until every request is answered (or interrupted), as Claude Code does.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const stdinLog = ${JSON.stringify(root)} + '/stdin-' + process.pid + '.log';
let buf = '';
let seq = 0;
let open = null;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const result = (extra) => out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, ...extra });
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(stdinLog, line + '\\n');
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      const n = Number((/(\\d) calls/.exec(msg.message.content) || [])[1] || 0);
      open = new Set();
      for (let k = 0; k < n; k++) {
        const id = 'q' + ++seq;
        open.add(id);
        out({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo ' + id }, description: 'Run ' + id, tool_use_id: 'toolu_' + id } });
      }
      if (/a question/.test(msg.message.content)) {
        const id = 'q' + ++seq;
        open.add(id);
        out({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', display_name: 'AskUserQuestion', input: { questions: [{ question: 'Which colour?', header: 'Colour', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }], multiSelect: false }] }, tool_use_id: 'toolu_' + id, requires_user_interaction: true } });
      } else if (!n) { open = null; result(); }
    } else if (msg.type === 'control_response' && open) {
      open.delete(msg.response.request_id);
      if (!open.size) { open = null; result(); }
    } else if (msg.type === 'control_request' && msg.request.subtype === 'interrupt' && open) {
      open = null;
      result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
    }
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 100));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args }));
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  const answers = (child) => {
    const file = path.join(root, `stdin-${child.pid}.log`);
    const lines = wholeLines(file).map((l) => JSON.parse(l));
    // The chat's own get_usage request after a turn (SA-83), and its initialize as a process starts (SA-142), are not answers.
    return lines
      .filter((m) => m.type !== 'user' && m.request?.subtype !== 'get_usage' && m.request?.subtype !== 'initialize')
      .map((m) => (m.type === 'control_request' ? m.request.subtype : `${m.response.request_id}:${m.response.response.behavior}:${m.response.response.message ?? ''}`));
  };
  try {
    fs.mkdirSync(repo);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the card test' }, cwd: repo, uuid: 'c-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'c-2', timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const lastLive = () => posted('chatLive').at(-1)?.html ?? '';
    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text });
      assert.ok(posted('sent').length, `sent: ${text}`);
    };
    const answer = (requestId, allow) => panel.onMessage({ command: 'chatPermission', requestId, allow });

    // "Ask me" (the default): two requests at once show two cards; only the first can be answered.
    await chatSend('Run 2 calls');
    await waitFor(() => /data-perm="allow" data-request="q1"/.test(lastLive()) && /data-request="q2"/.test(lastLive()), 'two cards');
    const child = spawned[0];
    // The setting's default leaves the mode to Claude Code's settings (none here, so its own default): no flag at all.
    assert.ok(!child.args.includes('--permission-mode'), child.args.join(' '));
    assert.match(lastLive(), /Claude wants to use <strong>Bash<\/strong>[\s\S]*echo q1/);
    assert.match(lastLive(), /Waiting: answer the request above first/);
    await waitFor(() => posted('chatState').at(-1)?.awaiting === 2, 'the chat bar to wait for an answer');
    assert.deepEqual(answers(child), [], 'nothing answered yet: the turn waits');
    await answer('q2', true);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(answers(child), [], 'the second card cannot jump the first');
    await answer('q1', true);
    await waitFor(() => /data-perm="deny" data-request="q2"/.test(lastLive()), 'the second card to become answerable');
    await answer('q2', false);
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the turn to end');
    assert.deepEqual(answers(child), ['q1:allow:', 'q2:deny:The user declined this tool call. Carry on without it, or ask the user if you need it.']);
    assert.match(lastLive(), /Allowed[\s\S]*Denied/);

    // Stop with two cards open: both denied, then the interrupt; the process stays for the next turn.
    await chatSend('Run 2 calls again');
    await waitFor(() => /data-request="q3"/.test(lastLive()) && /data-request="q4"/.test(lastLive()), 'two more cards');
    await panel.onMessage({ command: 'chatStop' });
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the stopped turn to end');
    // The turn ends with the second deny, before the stand-in has written down the interrupt.
    await waitFor(() => answers(child).length >= 5, 'the stand-in to note the interrupt');
    assert.deepEqual(answers(child).slice(2).map((a) => a.split(':').slice(0, 2).join(':')), ['q3:deny', 'q4:deny', 'interrupt']);
    assert.match(answers(child)[2], /stopped the turn before answering/);
    assert.ok(alive(child));

    // Claude asks a question (AskUserQuestion, SA-114): a question card, answered with the answers, not a plain Allow.
    await chatSend('Ask a question');
    await waitFor(() => /data-ask="submit" data-request="q5"/.test(lastLive()), 'a question card');
    assert.match(lastLive(), /Claude has a question for you[\s\S]*Which colour\?[\s\S]*Red[\s\S]*Cool/);
    await answer('q5', true);
    await panel.onMessage({ command: 'chatAnswer', requestId: 'q5', picks: [{ options: [0, 1] }] });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(answers(child).length, 5, 'neither a plain Allow nor two picks for one choice is sent');
    await panel.onMessage({ command: 'chatAnswer', requestId: 'q5', picks: [{ options: [], other: 'Green' }] });
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the answered turn to end');
    assert.equal(answers(child)[5], 'q5:allow:');
    const stdin = wholeLines(path.join(root, `stdin-${child.pid}.log`)).map((l) => JSON.parse(l));
    assert.deepEqual(stdin.find((m) => m.response?.request_id === 'q5').response.response.updatedInput.answers, { 'Which colour?': 'Green' });
    assert.ok(posted('chatLive').some((m) => /Answers sent/.test(m.html)), 'the card said the answers went');

    // Deny with note (SA-118): the typed note goes to Claude in the deny message, and the card shows it.
    await chatSend('Run 1 calls');
    await waitFor(() => /data-deny-note="open" data-request="q6"/.test(lastLive()), 'a card with Deny with note');
    await panel.onMessage({ command: 'chatDenyNote', requestId: 'q6', note: '  Use the scratch folder instead.  ' });
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the turn denied with a note to end');
    assert.equal(answers(child)[6], 'q6:deny:The user declined this tool call and said: Use the scratch folder instead.');
    assert.ok(posted('chatLive').some((m) => /Denied[\s\S]*You said: Use the scratch folder instead\./.test(m.html)), 'the card shows the note');

    // Closing the tab with a card open: denied at once, the reply finishes, and the process exits.
    await chatSend('Run 1 calls');
    await waitFor(() => /data-request="q7"/.test(lastLive()), 'a card');
    panel.dispose();
    await waitFor(() => !alive(child), 'the process to exit after the tab closed');
    assert.match(answers(child).at(-1), /^q7:deny:Not approved: the chat was closed/);
    assert.equal(answers(child).length, 8, 'the reply was let finish, not interrupted');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.ok(spawned.every((c) => !alive(c)));
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Chat here: View diff and Edit, then allow on an Edit card open diffs, send the edited input, and close with the card (SA-123)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const storage = path.join(root, 'storage');
  const ID = '7e7e7e7e-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  const notes = path.join(repo, 'notes.txt');
  // A stand-in that asks to Edit notes.txt (`edit`, or `edit nowhere` for an old_string not in it) and ends the turn
  // once the request is answered, recording every stdin line.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const stdinLog = ${JSON.stringify(root)} + '/stdin-' + process.pid + '.log';
let buf = '';
let seq = 0;
let open = null;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(stdinLog, line + '\\n');
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      open = 'e' + ++seq;
      const old = /nowhere/.test(msg.message.content) ? 'nowhere' : 'helo';
      out({ type: 'control_request', request_id: open, request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: ${JSON.stringify(notes)}, old_string: old, new_string: 'hello' }, description: 'Edit notes.txt', tool_use_id: 'toolu_' + open } });
    } else if (msg.type === 'control_response' && msg.response.request_id === open) {
      open = null;
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    }
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 100));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  const replies = (child) => {
    const file = path.join(root, `stdin-${child.pid}.log`);
    return wholeLines(file).map((l) => JSON.parse(l)).filter((m) => m.type === 'control_response');
  };
  // Editor tabs: vscode.diff opens one, close() and a test's own close fire onDidChangeTabs.
  const tabs = [];
  const tabListeners = [];
  const closeTabs = (gone) => {
    for (const t of gone) tabs.splice(tabs.indexOf(t), 1);
    tabListeners.forEach((f) => f({ opened: [], closed: gone, changed: [] }));
  };
  const diffs = [];
  try {
    fs.mkdirSync(repo);
    fs.writeFileSync(notes, 'alpha\nhelo world\nomega\n');
    // Copies an earlier window left behind: one two days old goes on activation, one an hour old (another window's,
    // perhaps still open) stays.
    const staleCopy = path.join(storage, 'proposed-edits', 'stale001', 'old.txt');
    const recentCopy = path.join(storage, 'proposed-edits', 'recent01', 'new.txt');
    for (const [file, age] of [
      [staleCopy, 2 * 24 * 3600_000],
      [recentCopy, 3600_000],
    ]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'left behind\n');
      const t = new Date(Date.now() - age);
      fs.utimesSync(file, t, t);
      fs.utimesSync(path.dirname(file), t, t);
    }
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the diff test' }, cwd: repo, uuid: 'd-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'd-2', timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      globalStorage: storage,
      tabGroups: {
        get all() {
          return [{ tabs }];
        },
        close: async (gone) => (closeTabs([...gone]), true),
        onDidChangeTabs: (f) => (tabListeners.push(f), { dispose() {} }),
      },
    };
    await activateWithSidebar(state);
    await waitFor(() => !fs.existsSync(path.dirname(staleCopy)), 'the stale copy to be cleared on activation');
    assert.ok(fs.existsSync(recentCopy), 'a recent copy stays: other windows share the folder');
    state.commands['vscode.diff'] = async (left, right, title, options) => {
      diffs.push({ left, right, title, options });
      tabs.push({ input: { original: left, modified: right } });
    };
    const content = (uri) => (uri.scheme === 'sessionsai-proposed' ? state.contentProviders['sessionsai-proposed'].provideTextDocumentContent(uri) : fs.readFileSync(uri.fsPath, 'utf8'));
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const lastLive = () => state.panelPosts.filter((m) => m.type === 'chatLive').at(-1)?.html ?? '';
    const diff = (requestId, action) => panel.onMessage({ command: 'chatDiff', requestId, action });

    // 1. View diff: the file now against the file with the change, read-only, titled with the file's name.
    await panel.onMessage({ command: 'chatSend', text: 'edit please' });
    await waitFor(() => /data-perm-diff="view" data-request="e1"/.test(lastLive()), 'an Edit card with View diff');
    const child = spawned[0];
    assert.match(lastLive(), /data-perm-diff="edit" data-request="e1"[\s\S]*Edit, then allow/);
    await diff('e2', 'view');
    assert.equal(diffs.length, 0, 'a card that is not waiting opens nothing');
    await diff('e1', 'view');
    assert.equal(diffs.length, 1);
    assert.equal(diffs[0].title, "notes.txt (now) ↔ Claude's proposal");
    assert.equal(content(diffs[0].left), 'alpha\nhelo world\nomega\n');
    assert.equal(content(diffs[0].right), 'alpha\nhello world\nomega\n');
    // A text diff whatever editor the file type is associated with (SA-172), beside the transcript, and nothing that
    // sets inline or side by side: that stays the user's diffEditor.renderSideBySide.
    assert.deepEqual(diffs[0].options, { preview: false, viewColumn: -2, override: true });

    // 2. Edit, then allow: the right side is a file of the extension's own, in its storage folder; the card then offers
    // Allow with my edits, which sends the text as it stands, saved or not.
    await diff('e1', 'edit');
    assert.equal(diffs.length, 2);
    const copy = diffs[1].right.fsPath;
    assert.ok(copy.startsWith(path.join(storage, 'proposed-edits')), copy);
    assert.equal(path.basename(copy), 'notes.txt');
    assert.equal(content(diffs[1].right), 'alpha\nhello world\nomega\n');
    assert.match(diffs[1].title, /notes\.txt \(now\) ↔ your edit/);
    assert.deepEqual(diffs[1].options, { preview: false, viewColumn: -2, override: true });
    assert.match(lastLive(), /data-perm-diff="allow" data-request="e1"[\s\S]*Allow with my edits/);
    let saved = false;
    state.textDocuments = [{ uri: diffs[1].right, isDirty: true, getText: () => 'alpha\nhello, world\nomega\n', save: async () => ((saved = true), true) }];
    await diff('e1', 'allow');
    await waitFor(() => replies(child).length === 1, 'the allow with the edited input');
    assert.deepEqual(replies(child)[0].response.response, {
      behavior: 'allow',
      updatedInput: { file_path: notes, old_string: 'helo world\n', new_string: 'hello, world\n' },
    });
    await waitFor(() => tabs.length === 0, 'both diffs to close once the card is answered');
    assert.ok(saved, 'unsaved edits were saved first, so closing asks nothing');
    await waitFor(() => !fs.existsSync(path.dirname(copy)), 'the editable copy to be deleted');
    assert.match(lastLive(), /Allowed with your edits/);
    assert.equal(fs.readFileSync(notes, 'utf8'), 'alpha\nhelo world\nomega\n', 'the extension never writes the file itself');
    state.textDocuments = [];

    // 3. Closing the editable diff without answering drops the copy, and the card offers Edit, then allow again. Deny
    // then closes the read-only diff.
    await waitFor(() => !/data-perm-diff/.test(lastLive()), 'the answered card without diff buttons');
    await panel.onMessage({ command: 'chatSend', text: 'edit again' });
    await waitFor(() => /data-perm-diff="edit" data-request="e2"/.test(lastLive()), 'the next Edit card');
    await diff('e2', 'edit');
    const second = diffs.at(-1).right.fsPath;
    assert.ok(fs.existsSync(second));
    closeTabs([...tabs]);
    await waitFor(() => !fs.existsSync(path.dirname(second)), 'the copy to go with its tab');
    await waitFor(() => /data-perm-diff="edit" data-request="e2"/.test(lastLive()) && !/data-perm-diff="allow"/.test(lastLive()), 'Edit, then allow again');
    assert.equal(replies(child).length, 1, 'closing the diff answered nothing');
    await diff('e2', 'allow');
    assert.equal(replies(child).length, 1, 'Allow with my edits with no editable diff open sends nothing');
    await diff('e2', 'view');
    assert.equal(tabs.length, 1);
    await panel.onMessage({ command: 'chatPermission', requestId: 'e2', allow: false });
    await waitFor(() => replies(child).length === 2, 'the deny');
    assert.equal(replies(child)[1].response.response.behavior, 'deny');
    await waitFor(() => tabs.length === 0, 'Deny to close the diff');

    // 4. The right side edited back to the file as it is: nothing to change, so Allow with my edits denies, telling
    // Claude the user kept the file, and the card says so.
    await panel.onMessage({ command: 'chatSend', text: 'edit to revert' });
    await waitFor(() => /data-perm-diff="edit" data-request="e3"/.test(lastLive()), 'the third Edit card');
    await diff('e3', 'edit');
    state.textDocuments = [{ uri: diffs.at(-1).right, isDirty: true, getText: () => 'alpha\r\nhelo world\r\nomega\r\n', save: async () => true }];
    await diff('e3', 'allow');
    await waitFor(() => replies(child).length === 3, 'the deny for a file kept as it is');
    assert.deepEqual(replies(child)[2].response.response, { behavior: 'deny', message: 'The user reviewed the change and kept the file as it is.' });
    await waitFor(() => /Denied\. You kept the file as it is/.test(lastLive()), 'the card to say the file was kept');
    await waitFor(() => tabs.length === 0, 'the diff to close');
    state.textDocuments = [];

    // 5. An edit whose text is not in the file still opens, and the card says it won't apply as proposed. Plain Allow
    // sends the input unchanged and closes the diff.
    await panel.onMessage({ command: 'chatSend', text: 'edit nowhere' });
    await waitFor(() => /data-perm-diff="view" data-request="e4"/.test(lastLive()), 'an Edit card that will not apply');
    await diff('e4', 'view');
    assert.equal(content(diffs.at(-1).right), 'alpha\nhelo world\nomega\n', 'the right side is the file unchanged');
    await waitFor(() => /won't apply as proposed: the text it replaces is not in the file\./.test(lastLive()), 'the card to say it will not apply');
    await panel.onMessage({ command: 'chatPermission', requestId: 'e4', allow: true });
    await waitFor(() => replies(child).length === 4, 'the allow');
    assert.deepEqual(replies(child)[3].response.response.updatedInput, { file_path: notes, old_string: 'nowhere', new_string: 'hello' });
    await waitFor(() => tabs.length === 0, 'Allow to close the diff');

    panel.dispose();
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("Chat here: Claude's to-do list follows the turn in the panel above the message box, and a blocking hook says why (SA-121)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '6d6d6d6d-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  // A stand-in that writes a two-item TodoWrite, a blocking PreToolUse hook, then (on a timer) the list all done, then
  // the turn's result. Nothing goes to the log, so the list comes from the stream alone.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const todo = (id, uuid, a, b) => out({ type: 'assistant', uuid, message: { id: 'm-' + id, role: 'assistant', content: [{ type: 'tool_use', id, name: 'TodoWrite', input: { todos: [{ content: 'Read the notes', status: a, activeForm: 'Reading' }, { content: 'Write the summary', status: b, activeForm: 'Writing' }] } }] } });
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type !== 'user') continue;
    out({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(ID)}, model: 'claude-test', permissionMode: 'default' });
    todo('t1', 'a-1', 'in_progress', 'pending');
    out({ type: 'system', subtype: 'hook_response', hook_id: 'h1', hook_name: 'PreToolUse:Bash', hook_event: 'PreToolUse', output: 'No shell here', stdout: '', stderr: 'No shell here', exit_code: 2, outcome: 'error' });
    setTimeout(() => todo('t2', 'a-2', 'completed', 'completed'), 600);
    setTimeout(() => out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 }), 1500);
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 100));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args }));
    return child;
  };
  try {
    fs.mkdirSync(repo);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the to-do test' }, cwd: repo, uuid: 'd-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm0', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'd-2', timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // The panel is in the page, hidden until there is a list; the page starts with none.
    assert.match(panel.webview.html, /<section class="chat-todos" id="chat-todos" aria-label="Claude's to-do list" hidden><\/section>/);
    assert.match(panel.webview.html, /&quot;todos&quot;:&quot;&quot;/);
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const lastTodos = () => posted('chatLive').at(-1)?.todos;
    await panel.onMessage({ command: 'chatSend', text: 'Plan it' });
    assert.ok(spawned[0].args.includes('--include-hook-events'));
    await waitFor(() => /0 of 2 done/.test(lastTodos() ?? ''), 'the first list');
    assert.match(lastTodos(), /todos-now">Read the notes</);
    await waitFor(() => /PreToolUse:Bash hook blocked this: No shell here/.test(posted('chatLive').at(-1)?.html ?? ''), 'the hook notice');
    await waitFor(() => /2 of 2 done/.test(lastTodos() ?? ''), 'the list all done, still shown while the turn runs');
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the turn to end');
    await waitFor(() => lastTodos() === '', 'the finished list to hide');
    // The block outlives its turn, until the next message.
    assert.match(posted('chatLive').at(-1).html, /chat-hook blocked/);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Chat here notifies of a finished reply or a waiting card only while its tab is not in front, once each, and Show brings that tab back (SA-116)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7e7e7e7e-1111-4222-8333-944455556666';
  const OTHER = '7e7e7e7e-2222-4222-8333-944455556666';
  // A stand-in for claude.exe: a message naming "a call" asks permission for one Bash call and holds the turn until it
  // is answered (or interrupted); a message naming "a plan" asks to approve a plan; any other message ends at once.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
let seq = 0;
let open = null;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const result = (extra) => out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, ...extra });
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type === 'user') {
      const tool = /a call/.test(msg.message.content) ? 'Bash' : /a plan/.test(msg.message.content) ? 'ExitPlanMode' : undefined;
      if (tool) {
        open = 'q' + ++seq;
        out({ type: 'control_request', request_id: open, request: { subtype: 'can_use_tool', tool_name: tool, input: tool === 'Bash' ? { command: 'echo ' + open } : { plan: 'Do it' }, tool_use_id: 'toolu_' + open } });
      } else {
        result();
      }
    } else if (msg.type === 'control_response' && open === msg.response.request_id && msg.response.response.behavior === 'allow') {
      open = null;
      result();
    } else if (msg.type === 'control_request' && msg.request.subtype === 'interrupt' && open) {
      open = null;
      result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
    }
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 100));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  try {
    fs.mkdirSync(repo);
    const dir = path.join(projectsDir, 'C--repo');
    for (const [id, text] of [
      [ID, 'Notify me about this'],
      [OTHER, 'Another session'],
    ]) {
      writeSession(dir, id, [
        { type: 'user', message: { content: text }, cwd: repo, uuid: `${id}-1`, timestamp: new Date().toISOString() },
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: `${id}-2`, timestamp: new Date().toISOString() },
      ]);
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(path.join(dir, `${id}.jsonl`), old, old);
    }
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    Object.assign(panel, { active: true, viewColumn: 1 });
    const reveals = [];
    panel.reveal = (...args) => reveals.push(args);
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const lastLive = () => posted('chatLive').at(-1)?.html ?? '';
    const idle = (what) => waitFor(() => posted('chatState').at(-1)?.busy === false, what);
    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text });
      assert.ok(posted('sent').length, `sent: ${text}`);
    };
    const answer = (requestId) => panel.onMessage({ command: 'chatPermission', requestId, allow: true });
    const settle = () => new Promise((r) => setTimeout(r, 150));

    // In front (the active tab of a focused window): nothing is notified, a card nor the end of the turn.
    await chatSend('Make a call');
    await waitFor(() => /data-request="q1"/.test(lastLive()), 'the first card');
    await answer('q1');
    await idle('the first turn to end');
    await settle();
    assert.deepEqual(state.infos, [], 'nothing notified while the tab is in front');

    // Another tab active: the card is notified once, however often the chat changes meanwhile, and so is the end.
    panel.active = false;
    await chatSend('Make a call again');
    await waitFor(() => /data-request="q2"/.test(lastLive()), 'the second card');
    await settle();
    assert.deepEqual(state.infos, ['Claude wants to use Bash in "Notify me about this".']);
    await answer('q2');
    await idle('the second turn to end');
    await settle();
    assert.deepEqual(state.infos.slice(1), ['Claude finished replying in "Notify me about this".'], 'the card is not notified again');

    // A card that came while the tab was in front is not notified once the reader looks away.
    panel.active = true;
    await chatSend('Make a call once more');
    await waitFor(() => /data-request="q3"/.test(lastLive()), 'the third card');
    panel.active = false;
    state.infos.length = 0;
    await answer('q3');
    await idle('the third turn to end');
    await settle();
    assert.deepEqual(state.infos, ['Claude finished replying in "Notify me about this".'], 'only the turn, which ended out of view');

    // The tab is active but the window is not focused: a plan card is notified, and its Show brings this tab back,
    // with the keyboard, while another session's tab was opened meanwhile.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${OTHER}` });
    assert.equal(state.panels.length, 2, 'the chat keeps its own tab');
    const other = state.panels[1];
    const otherReveals = [];
    other.reveal = (...args) => otherReveals.push(args);
    panel.active = true;
    state.windowFocused = false;
    state.infos.length = 0;
    state.infoPick = (m, items) => (/plan/.test(m) ? items[0] : undefined);
    await chatSend('Write a plan');
    await waitFor(() => /data-request="q4"/.test(lastLive()), 'the plan card');
    await settle();
    assert.deepEqual(state.infos, ['Claude has a plan for you to approve in "Notify me about this".']);
    assert.deepEqual(reveals, [[1, false]], 'Show revealed the chat tab and focused it');
    assert.deepEqual(otherReveals, [], 'not the other tab');
    state.infoPick = undefined;

    // Stop: the stopped turn is not notified.
    await panel.onMessage({ command: 'chatStop' });
    await idle('the stopped turn to end');
    await settle();
    assert.equal(state.infos.length, 1, 'a stopped turn is not news');

    // claudeSessions.chatNotifications off: nothing, however far out of view.
    state.config.chatNotifications = false;
    await chatSend('Make a call, quietly');
    await waitFor(() => /data-request="q5"/.test(lastLive()), 'the quiet card');
    await answer('q5');
    await idle('the quiet turn to end');
    await settle();
    assert.equal(state.infos.length, 1, 'the setting turns it off');

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Chat here sends the last editor\'s file and selected lines with a message, as the chip showed them (SA-345)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-editor-context-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '8a8a8a8a-1111-4222-8333-944455556690';
  // A stand-in for claude.exe: records its stdin and ends each turn with a result.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const stdinLog = ${JSON.stringify(root)} + '/stdin-' + process.pid + '.log';
let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(stdinLog, line + '\\n');
    if (JSON.parse(line).type === 'user') out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 50));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push({ args, child });
    return child;
  };
  try {
    fs.mkdirSync(repo, { recursive: true });
    const file = path.join(repo, 'src', 'demo.js');
    const doc = { uri: { scheme: 'file', fsPath: file, path: '/src/demo.js' }, getText: () => 'function beta() {}\nfunction gamma() {}\n' };
    // Lines 2 and 3 picked with Shift+Down: the selection ends at the start of line 4, which is not in it.
    const editor = { document: doc, selection: { start: { line: 1, character: 0 }, end: { line: 3, character: 0 }, isEmpty: false } };
    const old = new Date(Date.now() - 60_000);
    writeSession(path.join(projectsDir, 'C--repo'), ID, [
      { type: 'user', message: { content: 'Start the editor context test' }, cwd: repo, uuid: 'ec-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'ec-2', timestamp: old.toISOString() },
    ]);
    fs.utimesSync(path.join(projectsDir, 'C--repo', `${ID}.jsonl`), old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      activeTextEditor: editor,
      // demo.js open in two editor groups; a test step closes its tabs one by one.
      tabGroups: {
        get all() {
          return groups;
        },
        close: async () => true,
        onDidChangeTabs: (f) => (tabListeners.push(f), { dispose() {} }),
      },
    };
    const groups = [{ tabs: [{ input: { uri: doc.uri } }] }, { tabs: [{ input: { uri: doc.uri } }] }];
    const tabListeners = [];
    const tabsChanged = () => tabListeners.forEach((f) => f({ opened: [], closed: [], changed: [] }));
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    assert.match(panel.webview.html, /id="composer-context"/);
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const stdin = (n) => wholeLines(path.join(root, `stdin-${spawned[n].child.pid}.log`)).map((l) => JSON.parse(l));
    const sentUsers = () => stdin(0).filter((m) => m.type === 'user').map((m) => m.message.content);

    // The page loads: its chip names the file as the session's folder does, and the lines.
    await panel.onMessage({ command: 'pageLoaded' });
    const chip = posted('editorContext').at(-1);
    assert.equal(chip.label, 'src/demo.js:2-3');
    assert.ok(chip.id > 0);
    assert.match(chip.title, /lines 2 to 3 of .*demo\.js/);

    // Focusing the transcript tab leaves no active text editor: the last one's context stays.
    state.activeTextEditor = undefined;
    state.activeEditor.fire(undefined);
    await new Promise((r) => setTimeout(r, 300));
    await panel.onMessage({ command: 'pageLoaded' });
    assert.deepEqual(posted('editorContext').at(-1), chip);

    // Sent with the chip's number: the typed text, then Claude Code's own selection block.
    await panel.onMessage({ command: 'chatSend', text: 'What does this do?', context: chip.id });
    await waitFor(() => spawned.length === 1 && sentUsers().length === 1 && stateSinceSent(state.panelPosts)?.busy === false, 'the first turn to end');
    assert.deepEqual(sentUsers()[0], [
      { type: 'text', text: 'What does this do?' },
      {
        type: 'text',
        text: '<ide_selection>The user selected the lines 2 to 3 from src/demo.js:\nfunction beta() {}\nfunction gamma() {}\n\n\nThis may or may not be related to the current task.</ide_selection>',
      },
    ]);
    // The pending bubble shows the chip, not the block.
    const live = posted('chatLive').map((m) => m.html).join('');
    assert.match(live, /prompt-context-chip[^>]*><i[^>]*><\/i><span>src\/demo\.js:2-3<\/span>/);
    assert.doesNotMatch(live, /ide_selection/);

    // Dismissed (no number), a slash command, or an @ mention (Claude Code reads one only in a message of text alone):
    // the message goes as typed.
    await panel.onMessage({ command: 'chatSend', text: 'again' });
    await waitFor(() => sentUsers().length === 2 && stateSinceSent(state.panelPosts)?.busy === false, 'the second turn to end');
    await panel.onMessage({ command: 'chatSend', text: '/review now', context: chip.id });
    await waitFor(() => sentUsers().length === 3 && stateSinceSent(state.panelPosts)?.busy === false, 'the third turn to end');
    await panel.onMessage({ command: 'chatSend', text: 'Compare with @notes.txt', context: chip.id });
    await waitFor(() => sentUsers().length === 4 && stateSinceSent(state.panelPosts)?.busy === false, 'the fourth turn to end');
    assert.deepEqual(sentUsers().slice(1), ['again', '/review now', 'Compare with @notes.txt']);

    // Another file, nothing selected: a new number, the file alone. Closing it clears the chip.
    const other = { document: { uri: { scheme: 'file', fsPath: path.join(repo, 'README.md'), path: '/README.md' }, getText: () => '' }, selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, isEmpty: true } };
    state.editorSelection.fire({ textEditor: other });
    await waitFor(() => posted('editorContext').at(-1).label === 'README.md', 'the chip to follow the other file');
    assert.ok(posted('editorContext').at(-1).id > chip.id);
    // An output panel, say, names no file: the last one stays.
    state.activeEditor.fire({ document: { uri: { scheme: 'output', fsPath: 'x', path: 'x' }, getText: () => 'log' }, selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 }, isEmpty: false } });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(posted('editorContext').at(-1).label, 'README.md');
    state.closeDocument.fire(other.document);
    assert.deepEqual(posted('editorContext').at(-1), { type: 'editorContext', id: 0 });
    state.editorSelection.fire({ textEditor: editor });
    await waitFor(() => posted('editorContext').at(-1).label === 'src/demo.js:2-3', 'the chip to come back');

    // VS Code can keep a document open after its tab closes, so tabs are watched too. Closing demo.js in one group
    // keeps the chip while the other group still shows it; closing the last tab clears it.
    const shown = posted('editorContext').at(-1);
    groups[0].tabs = [];
    tabsChanged();
    assert.deepEqual(posted('editorContext').at(-1), shown);
    // A diff tab whose changed side is demo.js still shows it.
    groups[1].tabs = [{ input: { original: { scheme: 'git', path: '/src/demo.js' }, modified: doc.uri } }];
    tabsChanged();
    assert.deepEqual(posted('editorContext').at(-1), shown);
    // Closing the last tab, in VS Code's order: the tab change fires while visibleTextEditors still lists the closed
    // editor, so the chip stays; the visible editors' change that follows clears it.
    const demoEditor = { document: { uri: { scheme: 'file', fsPath: file, path: '/src/demo.js' } } };
    state.visibleTextEditors = [demoEditor];
    groups[1].tabs = [{ input: { uri: other.document.uri } }];
    tabsChanged();
    assert.deepEqual(posted('editorContext').at(-1), shown);
    state.visibleTextEditors = [];
    state.visibleEditors.fire([]);
    assert.deepEqual(posted('editorContext').at(-1), { type: 'editorContext', id: 0 });
    groups[1].tabs.push({ input: { uri: doc.uri } });
    tabsChanged();
    state.editorSelection.fire({ textEditor: editor });
    await waitFor(() => posted('editorContext').at(-1).label === 'src/demo.js:2-3', 'the chip to come back once the file is open again');
    // A click in the file just before it closes: the selection still settling when its last tab goes must not bring
    // the chip back once it settles.
    const clicked = { document: doc, selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 }, isEmpty: true } };
    state.editorSelection.fire({ textEditor: clicked });
    groups[1].tabs = [{ input: { uri: other.document.uri } }];
    tabsChanged();
    assert.deepEqual(posted('editorContext').at(-1), { type: 'editorContext', id: 0 });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(posted('editorContext').at(-1), { type: 'editorContext', id: 0 });
    groups[1].tabs.push({ input: { uri: doc.uri } });
    tabsChanged();
    state.editorSelection.fire({ textEditor: editor });
    await waitFor(() => posted('editorContext').at(-1).label === 'src/demo.js:2-3', 'the chip to come back after the click case');

    // A tab whose input cannot be read (a merge editor, say) shows no file, but a visible text editor still showing
    // demo.js keeps the chip; with neither, it clears.
    groups[0].tabs = [];
    groups[1].tabs = [{ input: { base: doc.uri } }];
    state.visibleTextEditors = [demoEditor];
    tabsChanged();
    assert.equal(posted('editorContext').at(-1).label, 'src/demo.js:2-3');
    state.visibleTextEditors = [];
    state.visibleEditors.fire([]);
    assert.deepEqual(posted('editorContext').at(-1), { type: 'editorContext', id: 0 });

    // A notebook cell: its chip names the notebook and the cell, and it matches the notebook's tab. A notebook diff
    // tab keeps it; closing the notebook's last tab clears it.
    const nbFile = path.join(repo, 'nb.ipynb');
    const nbUri = { scheme: 'file', fsPath: nbFile, path: '/nb.ipynb', toString: () => 'file:///nb.ipynb' };
    const cellDoc = { uri: { scheme: 'vscode-notebook-cell', fsPath: nbFile, path: '/nb.ipynb', toString: () => 'vscode-notebook-cell:/nb.ipynb#W1' }, getText: () => 'x = 1' };
    state.notebookDocuments = [
      {
        uri: nbUri,
        getCells: () => [
          { index: 0, document: { uri: { toString: () => 'vscode-notebook-cell:/nb.ipynb#W0' } } },
          { index: 1, document: cellDoc },
        ],
      },
    ];
    const cellEditor = { document: cellDoc, selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 }, isEmpty: false } };
    groups[0].tabs = [{ input: { uri: nbUri } }];
    groups[1].tabs = [{ input: { original: { scheme: 'git', path: '/nb.ipynb' }, modified: nbUri } }];
    state.editorSelection.fire({ textEditor: cellEditor });
    await waitFor(() => posted('editorContext').at(-1).label === 'nb.ipynb (cell 2):1', 'the chip to name the notebook cell');
    const cellChip = posted('editorContext').at(-1);
    groups[0].tabs = [];
    tabsChanged();
    assert.deepEqual(posted('editorContext').at(-1), cellChip);
    groups[1].tabs = [];
    tabsChanged();
    assert.deepEqual(posted('editorContext').at(-1), { type: 'editorContext', id: 0 });

    // The setting off: the chip goes, and a number the page still had sends nothing.
    state.config.chatEditorContext = false;
    state.changeConfig('chatEditorContext');
    assert.deepEqual(posted('editorContext').at(-1), { type: 'editorContext', id: 0 });
    await panel.onMessage({ command: 'chatSend', text: 'off now', context: chip.id });
    await waitFor(() => sentUsers().length === 5, 'the fifth message');
    assert.equal(sentUsers()[4], 'off now');

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned.map((s) => s.child));
  }
});

test('Chat here: a message sent while an ended chat finishes its reply shows as waiting, then starts a new chat (SA-32)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7d7d7d7d-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  const release = path.join(root, 'release');
  // A stand-in for claude.exe that records every stdin line. A "card" message first asks permission for one tool call;
  // a "slow" one (after that answer, if any) is answered only once the test creates the release file, or on an
  // interrupt as a stopped turn. On stdin EOF it writes to the log and exits a moment later.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const stdinLog = ${JSON.stringify(root)} + '/stdin-' + process.pid + '.log';
const release = ${JSON.stringify(release)};
let buf = '';
let poll;
let asking = false;
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const result = (extra) => out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5, ...extra });
const slow = () => {
  poll = setInterval(() => {
    if (fs.existsSync(release)) {
      fs.unlinkSync(release);
      clearInterval(poll);
      poll = undefined;
      result();
    }
  }, 20);
};
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(stdinLog, line + '\\n');
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      const text = msg.message.content;
      if (text.includes('card')) {
        asking = true;
        out({ type: 'control_request', request_id: 'q-' + process.pid, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' }, description: 'Say hi', tool_use_id: 'toolu_' + process.pid } });
      } else if (text.includes('slow')) {
        slow();
      } else {
        result();
      }
    } else if (msg.type === 'control_response' && asking) {
      asking = false;
      slow();
    } else if (msg.type === 'control_request' && msg.request.subtype === 'interrupt' && (poll || asking)) {
      clearInterval(poll);
      poll = undefined;
      asking = false;
      result({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_streaming' });
    }
  }
});
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ type: 'system', subtype: 'stand-in', uuid: 's-' + process.pid }) + '\\n');
  setTimeout(() => process.exit(0), 200);
});
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  const stdinOf = (child) => {
    const file = path.join(root, `stdin-${child.pid}.log`);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  try {
    fs.mkdirSync(repo);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the waiting test' }, cwd: repo, uuid: 'w-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'w-2', timestamp: new Date().toISOString() },
    ]);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: root } } },
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    let answer;
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), answer);
    const opened = [];
    state.commands['claude-vscode.editor.open'] = (...args) => opened.push(args);
    // The session's folder is open in this window, so Open in Claude Code asks nothing else.
    vscode.workspace.workspaceFolders = [{ uri: { fsPath: repo, scheme: 'file' } }];
    const session = { sessionKey: `claude:${ID}` };
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const lastLive = () => posted('chatLive').at(-1)?.html ?? '';
    const lastState = () => posted('chatState').at(-1) ?? {};
    const WAITS = /waits for the previous reply to finish/g;
    let panel;
    /** Sends from the box; a waiting send is taken (the box empties) before it is answered, so this returns its promise. */
    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      const handled = panel.onMessage({ command: 'chatSend', text });
      await waitFor(() => posted('sent').length || posted('sendFailed').length, `an answer to "${text}"`);
      assert.equal(posted('sendFailed').length, 0, `sent: ${text}`);
      return { handled };
    };
    /** Ends the chat mid-reply: the bar shows the reply finishing. */
    const endChat = async () => {
      const ending = panel.onMessage({ command: 'chatEnd' });
      await waitFor(() => lastState().finishing === true, 'the chat bar to show the reply finishing');
      return { ending };
    };

    // 1. A reply with a permission card, ended mid-turn: the card is denied, the reply finishes, and two messages sent
    //    meanwhile show at once as waiting, below the reply, with the bar saying a new chat starts after it.
    await state.commands['claudeSessions.openTranscript'](session);
    panel = state.panels.at(-1);
    await (await chatSend('slow card one')).handled;
    await waitFor(() => /data-perm="allow"/.test(lastLive()), 'a permission card');
    const first = spawned[0];
    const { ending } = await endChat();
    await waitFor(() => /The chat was ended before it was answered/.test(lastLive()), 'the open card to be denied');
    const a = await chatSend('next **message**');
    assert.equal(posted('sent').length, 1, 'taken at once, before the old process has exited');
    assert.equal(lastLive().match(WAITS)?.length, 1, 'shown at once, marked as waiting');
    assert.ok(lastLive().indexOf('The chat was ended before') < lastLive().indexOf('next <strong>message</strong>'), 'below the finishing reply');
    assert.doesNotMatch(lastLive(), /data-perm="allow"/, 'no card left to answer');
    assert.equal(lastState().finishing, true);
    assert.equal(lastState().waiting, 1);
    const b = await chatSend('and another');
    assert.equal(lastLive().match(WAITS)?.length, 2);
    assert.equal(lastState().waiting, 2);
    // `/rc` meanwhile: Remote Control needs the new chat, which has not started. The command stays in the box, the
    // waiting messages still show, and the chat says why.
    const beforeRc = state.panelPosts.length;
    await panel.onMessage({ command: 'chatSend', text: '/rc' });
    const rcPosts = state.panelPosts.slice(beforeRc);
    assert.deepEqual(rcPosts.filter((m) => m.type === 'sent' || m.type === 'sendFailed').map((m) => m.type), ['sendFailed'], '/rc stays in the box');
    assert.match(lastLive(), /tab-notice.*Remote Control needs a running chat here\. What you sent meanwhile starts a new chat/);
    assert.equal(lastLive().match(WAITS)?.length, 2, 'the waiting messages still show');
    assert.ok(lastLive().indexOf('and another') < lastLive().indexOf('tab-notice'), 'the notice comes last');
    assert.equal(lastState().waiting, 2);
    assert.ok(!stdinOf(first).includes('remote_control'), 'nothing asked the ended chat');
    assert.equal(spawned.length, 1, 'no new process while the old one is up');
    assert.ok(!stdinOf(first).includes('next'), 'nothing of it went to the ended chat');
    // The reply finishes and the process exits; then both go, in order, to a new chat, and the marker goes away.
    fs.writeFileSync(release, '');
    await Promise.all([ending, a.handled, b.handled]);
    await waitFor(() => spawned.length === 2 && stdinOf(spawned[1]).includes('and another'), 'a new chat to get both messages');
    assert.ok(!alive(first), 'the ended chat had exited first');
    assert.ok(stdinOf(spawned[1]).indexOf('next **message**') < stdinOf(spawned[1]).indexOf('and another'));
    await waitFor(() => lastState().busy === false && lastState().running, 'the new chat to answer');
    assert.doesNotMatch(lastLive(), WAITS);
    assert.doesNotMatch(lastLive(), /tab-notice/, 'the notice went with the wait');
    assert.equal(lastState().waiting, 0);
    assert.equal(posted('sent').length, 1, 'the box was emptied once, not again when the wait ended');
    assert.deepEqual(posted('chatRestore'), [], 'nothing came back to the box');
    assert.deepEqual(warnings, [], 'its own log writes did not count as another writer');

    // 2. Stop on the finishing reply: the waiting message is sent right after.
    await (await chatSend('slow two')).handled;
    await waitFor(() => stdinOf(spawned[1]).includes('slow two'), 'the second chat to get "slow two"');
    const second = spawned[1];
    const { ending: ending2 } = await endChat();
    const c = await chatSend('after the stop');
    assert.equal(lastLive().match(WAITS)?.length, 1);
    await panel.onMessage({ command: 'chatStop' });
    await Promise.all([ending2, c.handled]);
    await waitFor(() => spawned.length === 3 && stdinOf(spawned[2]).includes('after the stop'), 'a new chat to get it after the stop');
    assert.match(stdinOf(second), /"subtype":"interrupt"/);
    assert.ok(!alive(second));
    await waitFor(() => lastState().busy === false && lastState().running, 'the new chat to answer');
    assert.doesNotMatch(lastLive(), WAITS);

    // 3. The session let go of elsewhere (Open in Claude Code, Stop It Now) while a message waits: it would take the
    //    session straight back, so it returns to the box instead and starts nothing.
    await (await chatSend('slow four')).handled;
    await waitFor(() => stdinOf(spawned[2]).includes('slow four'), 'the third chat to get "slow four"');
    assert.equal(spawned.length, 3);
    const fourth = spawned[2];
    const { ending: ending4 } = await endChat();
    const e = await chatSend('taken back');
    answer = 'Stop It Now';
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), true);
    answer = undefined;
    assert.match(warnings.pop(), /Claude is still replying in the chat/);
    await Promise.all([ending4, e.handled]);
    assert.ok(!alive(fourth));
    assert.equal(opened.length, 1);
    assert.deepEqual(posted('chatRestore').map((m) => m.text), ['taken back']);
    assert.doesNotMatch(lastLive(), WAITS);
    assert.equal(lastState().waiting, 0);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(spawned.length, 3, 'no new chat');
    assert.ok(spawned.every((x) => !stdinOf(x).includes('taken back')));

    // 4. The tab closed while a message waits: it is never sent. (Chat here starts a new chat first.)
    await (await chatSend('slow five')).handled;
    await waitFor(() => spawned.length === 4 && stdinOf(spawned[3]).includes('slow five'), 'a new chat to get "slow five"');
    const fifth = spawned[3];
    const { ending: ending5 } = await endChat();
    const d = await chatSend('never sent');
    assert.equal(lastLive().match(WAITS)?.length, 1);
    panel.dispose();
    fs.writeFileSync(release, '');
    await Promise.all([ending5, d.handled]);
    await waitFor(() => !alive(fifth), 'the ended chat to exit');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(spawned.length, 4, 'no new chat for a closed tab');
    assert.ok(spawned.every((x) => !stdinOf(x).includes('never sent')));

    // 5. `/rc` while an ended chat finishes, with nothing waiting (SA-94): taken at once, so the box empties and the
    //    bar shows Remote Control turning on. Nothing empties the box again or gives anything back to it, so text typed
    //    after `/rc` stays. Once the old process has exited a new chat starts, with no turn, and is asked for it.
    await state.commands['claudeSessions.openTranscript'](session);
    panel = state.panels.at(-1);
    await (await chatSend('slow six')).handled;
    await waitFor(() => spawned.length === 5 && stdinOf(spawned[4]).includes('slow six'), 'a new chat to get "slow six"');
    const sixth = spawned[4];
    const { ending: ending6 } = await endChat();
    state.panelPosts.length = 0;
    const rcSent = panel.onMessage({ command: 'chatSend', text: '/rc' });
    await waitFor(() => posted('sent').length, '/rc to be taken');
    assert.equal(posted('sendFailed').length, 0);
    assert.equal(lastState().remote?.state, 'starting', 'shown as turning on at once');
    assert.equal(lastState().finishing, true, 'while the ended chat still finishes');
    assert.equal(lastState().waiting, 0, '/rc is not a waiting message');
    // Asked again meanwhile: the first request carries on.
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatSend', text: '/rc' });
    assert.deepEqual(posted('sent').length, 1);
    assert.ok(alive(sixth) && !stdinOf(sixth).includes('remote_control'), 'nothing asked the ended chat');
    assert.equal(spawned.length, 5, 'no new process while the old one is up');
    state.panelPosts.length = 0;
    fs.writeFileSync(release, '');
    await Promise.all([ending6, rcSent]);
    await waitFor(() => spawned.length === 6 && stdinOf(spawned[5]).includes('"remote_control"'), 'the new chat to be asked for Remote Control');
    assert.ok(!alive(sixth), 'the ended chat had exited first');
    assert.equal(stdinOf(spawned[5]).match(/"remote_control"/g).length, 1, 'asked once');
    assert.ok(!stdinOf(spawned[5]).includes('"type":"user"'), 'no turn for /rc');
    assert.equal(lastState().remote?.state, 'starting', 'turning on in the new chat');
    assert.deepEqual(posted('sent'), [], 'the box was not emptied again');
    assert.deepEqual(posted('sendFailed'), []);
    assert.deepEqual(posted('chatRestore'), [], 'nothing came back to the box');

    // 6. `/rc` while an ended chat finishes, then the session let go of elsewhere (Open in Claude Code, Wait for the
    //    Reply): the pending start would take the session straight back as a second writer, so it is dropped, `/rc`
    //    comes back to an empty box, and no new chat starts once the old process has exited.
    await panel.onMessage({ command: 'chatSend', text: '/rc off' });
    assert.equal(lastState().remote, undefined, 'Remote Control off again');
    await (await chatSend('slow seven')).handled;
    await waitFor(() => stdinOf(spawned[5]).includes('slow seven'), 'the sixth chat to get "slow seven"');
    const seventh = spawned[5];
    const { ending: ending7 } = await endChat();
    const asked7 = stdinOf(seventh).match(/"remote_control"/g).length;
    state.panelPosts.length = 0;
    const rc7 = panel.onMessage({ command: 'chatSend', text: '/rc' });
    await waitFor(() => posted('sent').length, '/rc to be taken');
    assert.equal(lastState().remote?.state, 'starting');
    answer = 'Wait for the Reply';
    const resumed = state.commands['claudeSessions.openInClaudeCode'](session);
    await waitFor(() => warnings.length, 'Open in Claude Code to ask about the reply');
    answer = undefined;
    assert.match(warnings.pop(), /Claude is still replying in the chat/);
    fs.writeFileSync(release, '');
    assert.equal(await resumed, true);
    await Promise.all([ending7, rc7]);
    assert.ok(!alive(seventh));
    assert.equal(opened.length, 2);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(spawned.length, 6, 'no new chat: the session went to Claude Code, and a chat here would be a second writer');
    assert.equal(stdinOf(seventh).match(/"remote_control"/g).length, asked7, 'nothing asked the ended chat');
    assert.deepEqual(posted('chatRestore').map((m) => [m.text, m.ifEmpty]), [['/rc', true]], '/rc back, only to an empty box');
    assert.equal(lastState().remote, undefined, 'no longer shown as turning on');

    // 7. `/rc` while an ended chat finishes, then a message: it waits, and the chat it starts once the old process has
    //    exited takes Remote Control too. Nothing comes back to the box and no notice says it was refused.
    await (await chatSend('slow eight')).handled;
    await waitFor(() => spawned.length === 7 && stdinOf(spawned[6]).includes('slow eight'), 'a new chat to get "slow eight"');
    const eighth = spawned[6];
    const { ending: ending8 } = await endChat();
    state.panelPosts.length = 0;
    const rc8 = panel.onMessage({ command: 'chatSend', text: '/rc' });
    await waitFor(() => posted('sent').length, '/rc to be taken');
    const f = await chatSend('after the rc');
    assert.equal(lastState().waiting, 1);
    assert.equal(lastState().remote?.state, 'starting', 'still shown as turning on while the message waits');
    state.panelPosts.length = 0;
    fs.writeFileSync(release, '');
    await Promise.all([ending8, rc8, f.handled]);
    await waitFor(() => spawned.length === 8 && stdinOf(spawned[7]).includes('"remote_control"'), 'the new chat to be asked for Remote Control');
    assert.ok(!alive(eighth), 'the ended chat had exited first');
    assert.ok(stdinOf(spawned[7]).includes('after the rc'), 'the message went to the new chat');
    assert.equal(stdinOf(spawned[7]).match(/"remote_control"/g).length, 1, 'asked once');
    assert.ok(!stdinOf(eighth).includes('remote_control'), 'nothing asked the ended chat');
    assert.deepEqual(posted('chatRestore'), [], 'nothing came back to the box');
    assert.doesNotMatch(lastLive(), /tab-notice/, 'no notice that it was refused');
    assert.equal(lastState().remote?.state, 'starting', 'turning on in the new chat');

    // 8. `/rc`, a message, then `/rc` again while the ended chat finishes (SA-98): the second `/rc` is taken and ignored,
    //    as it is with nothing waiting. No notice tells the user to turn it on later while the bar says it is turning
    //    on, and the chat the message starts is asked for Remote Control once.
    await panel.onMessage({ command: 'chatSend', text: '/rc off' });
    assert.equal(lastState().remote, undefined, 'Remote Control off again');
    await (await chatSend('slow nine')).handled;
    await waitFor(() => stdinOf(spawned[7]).includes('slow nine'), 'the eighth chat to get "slow nine"');
    const ninth = spawned[7];
    const asked9 = stdinOf(ninth).match(/"remote_control"/g).length;
    const { ending: ending9 } = await endChat();
    state.panelPosts.length = 0;
    const rc9 = panel.onMessage({ command: 'chatSend', text: '/rc' });
    await waitFor(() => posted('sent').length, '/rc to be taken');
    const g = await chatSend('after the rc, again');
    assert.equal(lastState().waiting, 1);
    const beforeRc9 = state.panelPosts.length;
    await panel.onMessage({ command: 'chatSend', text: '/rc' });
    const rc9Posts = state.panelPosts.slice(beforeRc9);
    assert.deepEqual(rc9Posts.filter((m) => m.type === 'sent' || m.type === 'sendFailed').map((m) => m.type), ['sent'], 'the second /rc is taken');
    assert.ok(rc9Posts.every((m) => m.type !== 'chatLive' || !/tab-notice/.test(m.html)), 'no notice to turn it on later');
    assert.doesNotMatch(lastLive(), /tab-notice/);
    assert.equal(lastState().remote?.state, 'starting', 'still shown as turning on');
    assert.equal(lastState().waiting, 1, 'the message still waits');
    assert.equal(spawned.length, 8, 'no new process while the old one is up');
    state.panelPosts.length = 0;
    fs.writeFileSync(release, '');
    await Promise.all([ending9, rc9, g.handled]);
    await waitFor(() => spawned.length === 9 && stdinOf(spawned[8]).includes('"remote_control"'), 'the new chat to be asked for Remote Control');
    assert.ok(!alive(ninth), 'the ended chat had exited first');
    assert.ok(stdinOf(spawned[8]).includes('after the rc, again'), 'the message went to the new chat');
    assert.equal(stdinOf(spawned[8]).match(/"remote_control"/g).length, 1, 'asked once, for both /rc');
    assert.equal(stdinOf(ninth).match(/"remote_control"/g).length, asked9, 'nothing asked the ended chat');
    assert.deepEqual(posted('chatRestore'), [], 'nothing came back to the box');
    assert.doesNotMatch(lastLive(), /tab-notice/);

    // 9. `/rc`, a message, then `/rc off` while the ended chat finishes (SA-98): the message still starts a new chat
    //    once the old process has exited, and that chat is not asked for Remote Control. (The button is hidden while a
    //    message waits, and the turning-on strip has no Turn off, so `/rc off` is the way to turn it off here.)
    await panel.onMessage({ command: 'chatSend', text: '/rc off' });
    assert.equal(lastState().remote, undefined, 'Remote Control off again');
    await (await chatSend('slow ten')).handled;
    await waitFor(() => stdinOf(spawned[8]).includes('slow ten'), 'the ninth chat to get "slow ten"');
    const tenth = spawned[8];
    const asked10 = stdinOf(tenth).match(/"remote_control"/g).length;
    const { ending: ending10 } = await endChat();
    state.panelPosts.length = 0;
    const rc10 = panel.onMessage({ command: 'chatSend', text: '/rc' });
    await waitFor(() => posted('sent').length, '/rc to be taken');
    const h = await chatSend('after the rc off');
    assert.equal(lastState().remote?.state, 'starting');
    assert.equal(lastState().waiting, 1);
    await panel.onMessage({ command: 'chatSend', text: '/rc off' });
    assert.equal(lastState().remote, undefined, 'no longer shown as turning on');
    assert.equal(lastState().waiting, 1, 'the message still waits');
    state.panelPosts.length = 0;
    fs.writeFileSync(release, '');
    await Promise.all([ending10, rc10, h.handled]);
    await waitFor(() => spawned.length === 10 && stdinOf(spawned[9]).includes('after the rc off'), 'the message to start a new chat');
    await waitFor(() => lastState().busy === false && lastState().running, 'the new chat to answer');
    assert.ok(!alive(tenth), 'the ended chat had exited first');
    assert.ok(!stdinOf(spawned[9]).includes('remote_control'), 'the new chat was not asked for Remote Control');
    assert.equal(stdinOf(tenth).match(/"remote_control"/g).length, asked10, 'nothing asked the ended chat');
    assert.equal(lastState().remote, undefined);
    assert.deepEqual(posted('chatRestore'), [], 'nothing came back to the box');

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.ok(spawned.every((x) => !alive(x)));
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('New Session, Chat Here (GitHub Copilot CLI): the first turn starts a session with no --resume, the tab takes it, and the next turn resumes it (SA-336)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-new-copilot-'));
  const repo = path.join(root, 'repo');
  const other = path.join(root, 'other');
  const copilotDir = path.join(root, 'copilot');
  const NEW_ID = 'c0c0c0c0-1111-4222-8333-9444555566a1';
  const sessionDir = path.join(copilotDir, 'session-state', NEW_ID);
  const log = path.join(sessionDir, 'events.jsonl');
  // A stand-in for one Copilot CLI turn: with no --resume it makes the session (session.start), with one it resumes it;
  // either way it logs and prints the message and a reply, then the result line.
  const standIn = path.join(root, 'stand-in-copilot.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const sessionDir = ${JSON.stringify(sessionDir)};
const log = ${JSON.stringify(log)};
const id = ${JSON.stringify(NEW_ID)};
const cwd = ${JSON.stringify(repo)};
const resume = process.argv.some((a) => a.startsWith('--resume='));
let text = '';
process.stdin.on('data', (d) => (text += d));
process.stdin.on('end', () => {
  const n = Date.now();
  const at = new Date().toISOString();
  const out = (r) => {
    process.stdout.write(JSON.stringify(r) + '\\n');
    if (!r.ephemeral && r.type !== 'result') fs.appendFileSync(log, JSON.stringify(r) + '\\n');
  };
  fs.mkdirSync(sessionDir, { recursive: true });
  if (!resume) {
    fs.writeFileSync(sessionDir + '/workspace.yaml', 'id: ' + id + '\\ncwd: ' + cwd + '\\n');
    out({ type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', selectedModel: 'auto', context: { cwd } }, id: 's-' + n, timestamp: at });
  } else {
    out({ type: 'session.resume', data: { selectedModel: 'auto', context: { cwd } }, id: 'r-' + n, timestamp: at });
  }
  out({ type: 'user.message', data: { content: text }, id: 'u-' + n, timestamp: at });
  out({ type: 'assistant.message', data: { messageId: 'm-' + n, content: 'Reply to ' + text, toolRequests: [] }, id: 'a-' + n, timestamp: at });
  out({ type: 'result', sessionId: id, exitCode: 0 });
  process.exit(0);
});
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (!args || !args.includes('--output-format')) {
      // Anything else asked of the copilot stand-in (its model list) gets nothing.
      return String(exe).replace(/"/g, '') === process.execPath ? realSpawn(process.execPath, ['-e', ''], { ...opts, shell: false }) : realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn, ...args], { ...opts, shell: false });
    spawned.push(Object.assign(child, { args, cwd: opts?.cwd }));
    return child;
  };
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(other);
    fs.mkdirSync(path.join(copilotDir, 'session-state'), { recursive: true });
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode, posted: sidebarPosts } = await activateWithSidebar(state);
    const folder = (p) => ({ name: path.basename(p), uri: { ...vscode.Uri.file(p), scheme: 'file' } });
    const sidebarIds = () => (sidebarPosts.filter((m) => m.type === 'state').pop()?.groups ?? []).flatMap((g) => g.sessions.map((s) => s.id));

    // The same folder step as the Claude Code one: picked among several, and cancelling it opens nothing.
    vscode.workspace.workspaceFolders = [folder(repo), folder(other)];
    let pickTitle;
    state.pick = (items, options) => ((pickTitle = options?.title), undefined);
    assert.equal(await state.commands['claudeSessions.newCopilotChatSession'](), false);
    assert.match(pickTitle, /Copilot CLI.*: folder$/);
    assert.equal(state.panels.length, 0);

    // One folder: no picker, and no agent step. The tab starts nothing until its first message.
    vscode.workspace.workspaceFolders = [folder(repo)];
    state.pick = () => assert.fail('no picker for a single folder, and no agent step');
    assert.equal(await state.commands['claudeSessions.newCopilotChatSession'](), true);
    const panel = state.panels[0];
    await waitFor(() => panel.webview.html.includes('id="composer"'), 'the new tab to be drawn');
    const html = panel.webview.html;
    assert.equal(panel.title, 'New session');
    assert.match(html, /data-session="copilot-cli:new-[0-9a-f]+"/);
    assert.match(html, /placeholder="Message to start a new GitHub Copilot CLI session"/);
    assert.match(html, /A new GitHub Copilot CLI session in repo\. Your first message below starts it/);
    assert.match(html, /title="GitHub Copilot CLI starts when you send the first message"/);
    assert.ok(!html.includes('Claude Code'), 'nothing on the page says Claude Code');
    for (const cmd of ['resume', 'continueInNewSession', 'rename', 'copyId', 'openRawFile', 'chatToTerminal']) {
      assert.ok(!html.includes(`data-cmd="${cmd}"`), `no ${cmd} button before the session exists`);
    }
    const composer = JSON.parse(html.match(/data-composer="([^"]*)"/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    assert.deepEqual(composer.targets.map((t) => t.id), ['here'], 'Chat here is the only target');
    assert.equal(spawned.length, 0);

    const chatSend = async (text, permissionMode = 'edits') => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    // A model picked before the first message applies to it, as does the permission mode.
    await panel.onMessage({ command: 'chatModel', model: 'gpt-example-1' });
    assert.equal(await chatSend('Start a Copilot session'), 'sent');
    await waitFor(() => spawned.length === 1, 'the first turn to start');
    assert.ok(!spawned[0].args.some((a) => a.startsWith('--resume')), spawned[0].args.join(' '));
    assert.ok(spawned[0].args.includes('--allow-tool=write'), spawned[0].args.join(' '));
    assert.ok(spawned[0].args.includes('--model=gpt-example-1'), spawned[0].args.join(' '));
    assert.equal(path.resolve(spawned[0].cwd), path.resolve(repo));

    // The session it started becomes the tab's, and the sidebar lists it.
    await waitFor(() => panel.webview.html.includes(`data-session="copilot-cli:${NEW_ID}"`), 'the tab to take the new session');
    // The tab takes the session on the stand-in's stdout `user.message`, and reloads at once. The stand-in appends that
    // line to the log just after printing it, so on a busy machine the reload can find only `session.start`, a session
    // the sidebar hides as empty (SA-465). VS Code's watcher then reports the log's change; the fake one does not, so
    // once the turn has ended, and its log with it, the test reports the change as VS Code would.
    await waitFor(() => spawned[0].exitCode !== null, 'the first turn to end');
    const stateWatcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === '*/{events.jsonl,workspace.yaml}');
    assert.ok(stateWatcher, 'the session-state folder is watched');
    stateWatcher.create.forEach((f) => f());
    await waitFor(() => sidebarIds().includes(`copilot-cli:${NEW_ID}`), 'the sidebar to list the new session');
    await waitFor(() => panel.title === 'Start a Copilot session', 'the tab to be titled by its first prompt');

    // The next message resumes it, and both prompts are in one log.
    assert.equal(await chatSend('And a second one'), 'sent');
    await waitFor(() => spawned.length === 2, 'the second turn to start');
    assert.equal(spawned[1].args[0], `--resume=${NEW_ID}`);
    await waitFor(() => wholeLines(log).some((l) => l.includes('And a second one')), 'the second prompt in the log');
    assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('"type":"user.message"')).length, 2);
    assert.deepEqual(fs.readdirSync(path.join(copilotDir, 'session-state')), [NEW_ID], 'one session');
    await waitFor(() => spawned[1].exitCode !== null, 'the second turn to end');

    // With no copilot to start, the first message of a new tab says so in the tab and goes back to the box.
    state.config.copilotCommand = 'no-such-copilot-sa336';
    assert.equal(await state.commands['claudeSessions.newCopilotChatSession'](), true);
    const missing = state.panels.at(-1);
    assert.notEqual(missing, panel);
    await waitFor(() => missing.webview.html.includes('id="composer"'), 'the second new tab to be drawn');
    state.panelPosts.length = 0;
    await missing.onMessage({ command: 'chatSend', text: 'Nobody home', permissionMode: 'read' });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'chatLive' && /Copilot CLI was not found/.test(m.html)), 'the start error in the tab');
    await waitFor(() => state.panelPosts.some((m) => m.type !== 'chatLive' && JSON.stringify(m).includes('Nobody home')), 'the message back in the box');
    assert.equal(spawned.length, 2);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});
