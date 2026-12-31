// The bundled extension against a fake VS Code API (test/helpers/activation.js): command lines. Copy Resume Command, and
// what a terminal is started with or has typed into it, through a shell or a script too.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const {
  emptyConfigDir,
  stopStandInsAndRemove,
  waitFor,
  deactivateBundle,
  writeSession,
  relocate,
  activateWithSidebar,
  vaultFlagFixture,
  useTmpDir,
} = require('./helpers/activation');

test('Copy Resume Command upper-cases a lowercase drive letter on Windows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copy-drive-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  try {
    // cmd.exe keeps `cd "c:\..."` as typed, and Claude Code keys ~/.claude.json by that folder, case-sensitively.
    const loggedCwd = 'c:\\work\\demo';
    writeSession(path.join(projectsDir, 'c--work-demo'), 'drive-0001', [
      { type: 'user', message: { content: 'A session logged with a lowercase drive letter' }, cwd: loggedCwd, timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { vscode } = await activateWithSidebar(state);
    const copied = [];
    vscode.env.clipboard.writeText = async (t) => copied.push(t);
    await state.commands['claudeSessions.copyResumeCommand']({ sessionKey: 'claude:drive-0001' });
    const folder = process.platform === 'win32' ? 'C:\\work\\demo' : loggedCwd;
    assert.deepEqual(copied, [`cd "${folder}" && claude --resume drive-0001`]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Copy Resume Command leaves out a folder a shell could act on, for both tools, and says so (SA-566)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copy-folder-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  const vault = path.join(root, 'vault');
  const at = '2026-11-19T09:00:00.000Z';
  const base = process.platform === 'win32' ? 'C:\\work\\' : '/work/';
  const ORDINARY = `${base}R&D [caf\u00e9] (new) u\u0308ber`;
  const BAD = `${base}$(echo HIT)`;
  const sessions = { ok: ORDINARY, bad: BAD };
  // Each of these is copied with its cd. A `\` at the end would escape the closing quote in Git Bash; a bare root keeps it.
  const kept = { ok: ORDINARY };
  if (process.platform === 'win32') {
    Object.assign(sessions, { slash: `${base}a;echo HIT;\\`, root: 'C:\\' });
    Object.assign(kept, { slash: `${base}a;echo HIT;`, root: 'C:\\' });
  }
  try {
    fs.mkdirSync(path.join(vault, 'items'), { recursive: true });
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    for (const [id, cwd] of Object.entries(sessions)) {
      writeSession(path.join(projectsDir, `work-${id}`), `claude-${id}`, [{ type: 'user', message: { content: `A session in the ${id} folder` }, cwd, timestamp: at }]);
      const dir = path.join(copilotDir, 'session-state', `copilot-${id}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: copilot-${id}\ncwd: ${JSON.stringify(cwd)}\nsummary: "A session in the ${id} folder"\n`);
      const events = [
        { type: 'session.start', data: { sessionId: `copilot-${id}`, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd } }, id: 'e-1', timestamp: at },
        { type: 'user.message', data: { content: `A session in the ${id} folder` }, id: 'e-2', timestamp: at },
      ];
      fs.writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    }
    const state = {
      projectsDir,
      globalStorage: path.join(root, 'storage'),
      memento: {},
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), 'agentVault.folder': vault, 'agentVault.giveToSessions': false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    const { vscode } = await activateWithSidebar(state);
    const copied = [];
    vscode.env.clipboard.writeText = async (t) => copied.push(t);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);

    // The agent vault server's config file never goes on a copied line, so the line is the same with the server on.
    for (const server of [false, true]) {
      state.config['agentVault.giveToSessions'] = server;
      for (const [source, tool] of [['claude', 'claude'], ['copilot-cli', 'copilot']]) {
        const what = `${tool}, server ${server ? 'on' : 'off'}`;
        for (const [id, folder] of Object.entries(kept)) {
          const line = `cd "${folder}" && ${tool} --resume ${tool}-${id}`;
          await state.commands['claudeSessions.copyResumeCommand']({ sessionKey: `${source}:${tool}-${id}` });
          assert.deepEqual(copied.splice(0), [line], what);
          await state.commands['claudeSessions.openTranscript']({ sessionKey: `${source}:${tool}-${id}` });
          let shown;
          state.pick = (items) => void (shown = items.find((i) => i.label === '$(terminal) Copy resume command').description);
          await state.panels.at(-1).onMessage({ command: 'continueInNewSessionWithModel' });
          assert.equal(shown, line, what);
          assert.deepEqual(warnings, [], what);
        }

        await state.commands['claudeSessions.copyResumeCommand']({ sessionKey: `${source}:${tool}-bad` });
        assert.deepEqual(copied.splice(0), [`${tool} --resume ${tool}-bad`], what);
        assert.equal(warnings.length, 1, what);
        assert.match(warnings.pop(), /folder has "\$", which a shell could act on, so the resume command was copied without the cd/);

        // The transcript's ⌄ menu shows the line it copies, and runs the same command.
        await state.commands['claudeSessions.openTranscript']({ sessionKey: `${source}:${tool}-bad` });
        let entry;
        state.pick = (items) => (entry = items.find((i) => i.label === '$(terminal) Copy resume command'));
        await state.panels.at(-1).onMessage({ command: 'continueInNewSessionWithModel' });
        assert.equal(entry.description, `${tool} --resume ${tool}-bad`, what);
        assert.deepEqual(copied.splice(0), [entry.description], what);
        assert.equal(warnings.splice(0).length, 1, what);
      }
    }
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.terminals, []);
  } finally {
    // A vault host left open keeps this file's process running (SA-494).
    await deactivateBundle();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test(
  'every Claude Code and Copilot CLI launch starts in its folder with an upper-case drive letter on Windows',
  { skip: process.platform !== 'win32' && 'drive letters are Windows only' },
  async () => {
    // Claude Code compares folders case-sensitively: ~/.claude.json's project keys, and the Agent tool's check that an
    // isolation worktree is where git says it is (git says C:/...). VS Code gives c:\..., so every launch below starts
    // from a session or workspace folder given as c:\... and must start its process or terminal in C:\....
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-drive-'));
    const lower = (p) => p[0].toLowerCase() + p.slice(1);
    const upperDrive = /^[A-Z]:\\/;
    const projectsDir = path.join(root, 'claude');
    const copilotDir = path.join(root, 'copilot');
    const repo = path.join(root, 'repo');
    const LOW = lower(repo);
    const UP = repo[0].toUpperCase() + repo.slice(1);
    const CLAUDE_ID = 'd1d1d1d1-1111-4222-8333-944455556666';
    const COPILOT_ID = 'd2d2d2d2-1111-4222-8333-944455556666';
    // A stand-in for both CLIs: answers each Claude Code user message with a result, and exits when stdin ends.
    const standIn = path.join(root, 'stand-in.js');
    fs.writeFileSync(
      standIn,
      `let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.includes('"type":"user"')) process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 1 }) + '\\n');
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 20));
setInterval(() => {}, 1000);
`,
    );
    const cp = require('child_process');
    const realSpawn = cp.spawn;
    const spawned = [];
    cp.spawn = (exe, args, opts) => {
      // `copilot help config` (SA-334) reads the model picker's list; it is no launch in a session's folder.
      if (exe !== process.execPath || args[0] === standIn || args[0] === 'help') {
        return realSpawn(exe, args, opts);
      }
      // Copilot CLI's long-lived runtime (SA-395) exits at once here, so the chat falls back to a process per message.
      const child = args.includes('--headless') ? realSpawn(process.execPath, ['-e', 'process.exit(1)'], opts) : realSpawn(process.execPath, [standIn], opts);
      spawned.push(Object.assign(child, { args, cwd: opts?.cwd }));
      return child;
    };
    const savedTemp = { TEMP: process.env.TEMP, TMP: process.env.TMP };
    const restoreTemp = () => {
      for (const [k, v] of Object.entries(savedTemp)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    try {
      fs.mkdirSync(repo);
      const old = new Date(Date.now() - 120_000);
      writeSession(path.join(projectsDir, 'c--repo'), CLAUDE_ID, [
        { type: 'user', message: { content: 'A Claude Code session in a lower-case folder' }, cwd: LOW, uuid: 'dl-1', timestamp: old.toISOString() },
        { type: 'assistant', message: { id: 'dm-1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready.' }] }, cwd: LOW, uuid: 'dl-2', timestamp: old.toISOString() },
      ]);
      fs.utimesSync(path.join(projectsDir, 'c--repo', `${CLAUDE_ID}.jsonl`), old, old);
      const sessionDir = path.join(copilotDir, 'session-state', COPILOT_ID);
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${COPILOT_ID}\ncwd: ${LOW}\nsummary: "A Copilot CLI session in a lower-case folder"\n`);
      const events = path.join(sessionDir, 'events.jsonl');
      fs.writeFileSync(
        events,
        [
          { type: 'session.start', data: { sessionId: COPILOT_ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: LOW } }, id: 'e-1', timestamp: old.toISOString() },
          { type: 'user.message', data: { content: 'A Copilot CLI session in a lower-case folder' }, id: 'e-2', timestamp: old.toISOString() },
          { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: old.toISOString() },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      fs.utimesSync(events, old, old);
      const state = {
        projectsDir,
        config: { copilotDir, vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, copilotCommand: process.execPath, reuseTranscriptTab: false, continueInNewSessionTarget: 'sameTool' },
        providers: {},
        commands: {},
        panels: [],
        panelPosts: [],
        errors: [],
        terminals: [],
        infos: [],
        memento: {},
      };
      const { vscode } = await activateWithSidebar(state);
      vscode.workspace.workspaceFolders = [{ name: 'repo', uri: { ...vscode.Uri.file(LOW), scheme: 'file' } }];
      const claude = { sessionKey: `claude:${CLAUDE_ID}` };
      const copilot = { sessionKey: `copilot-cli:${COPILOT_ID}` };
      const alive = (child) => child.exitCode === null && child.signalCode === null;
      /** Sends `text` from `panel`'s Chat here and resolves to the process it started. */
      const chatStart = async (panel, text) => {
        const n = spawned.length;
        await panel.onMessage({ command: 'chatSend', text });
        await waitFor(() => spawned.length > n, `a process for "${text}"`);
        return spawned[n];
      };

      // Check now, under a temp folder given as c:\...: the check's own folder is the one that is upper-cased. The
      // stand-in never answers it, so it is left running until the window closes.
      await state.commands['claudeSessions.openTranscript'](claude);
      const claudePanel = state.panels.at(-1);
      process.env.TEMP = process.env.TMP = lower(root);
      const checking = claudePanel.onMessage({ command: 'checkLimits' });
      await waitFor(() => spawned.length === 1, 'the usage check to start');
      restoreTemp();
      assert.ok(!spawned[0].args.includes('--resume'), 'the check is no session');
      assert.match(spawned[0].cwd, upperDrive, 'Check now');
      assert.ok(spawned[0].cwd.startsWith(UP.slice(0, 2)), spawned[0].cwd);

      // Chat here, resumed: a Claude Code session logged in c:\....
      const resumed = await chatStart(claudePanel, 'resumed');
      assert.ok(resumed.args.includes('--resume'), resumed.args.join(' '));
      assert.equal(resumed.cwd, UP, 'Chat here, resumed');
      await claudePanel.onMessage({ command: 'chatEnd' });
      await waitFor(() => !alive(resumed), 'the resumed chat to end');

      // Chat here with a Copilot CLI session logged in c:\....
      await state.commands['claudeSessions.openTranscript'](copilot);
      const copilotPanel = state.panels.at(-1);
      const runtime = await chatStart(copilotPanel, 'copilot');
      assert.ok(runtime.args.includes('--headless'), runtime.args.join(' '));
      assert.equal(runtime.cwd, UP, 'Chat here, Copilot CLI runtime');
      await waitFor(() => spawned.length > spawned.indexOf(runtime) + 1, 'the per-message fallback');
      const turn = spawned[spawned.indexOf(runtime) + 1];
      assert.ok(turn.args.includes(`--resume=${COPILOT_ID}`), turn.args.join(' '));
      assert.equal(turn.cwd, UP, 'Chat here, Copilot CLI');
      await waitFor(() => !alive(turn), 'the Copilot CLI turn to end');

      // New Session (Chat Here) in the window's one folder, c:\....
      assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
      const newPanel = state.panels.at(-1);
      await waitFor(() => newPanel.webview.html.includes('id="composer"'), 'the new tab to be drawn');
      const started = await chatStart(newPanel, 'new');
      assert.ok(!started.args.includes('--resume'), started.args.join(' '));
      assert.equal(started.cwd, UP, 'New Session (Chat Here)');
      await newPanel.onMessage({ command: 'chatEnd' });
      await waitFor(() => !alive(started), 'the new chat to end');

      // The terminals: Send to the CLI, Resume, Continue in New Session (both CLIs), and New Claude Code Session.
      const closeTerminals = () => state.terminals.forEach((t) => (t.terminal.exitStatus = { code: 0 }));
      assert.equal(await state.commands['claudeSessions.sendMessage'](claude, 'to the CLI', 'claude', 'same', false), true);
      assert.equal(await state.commands['claudeSessions.sendMessage'](copilot, 'to the CLI', 'copilot-cli', 'same', false), true);
      closeTerminals();
      assert.equal(await state.commands['claudeSessions.resume'](claude), true);
      assert.equal(await state.commands['claudeSessions.resume'](copilot), true);
      assert.equal(await state.commands['claudeSessions.continueInNewSession'](claude), true);
      assert.equal(await state.commands['claudeSessions.continueInNewSession'](copilot), true);
      state.pick = (items) => items[0];
      assert.equal(await state.commands['claudeSessions.newClaudeSession'](), true);
      assert.deepEqual(
        state.terminals.map((t) => [t.name.split(' · ')[0], t.cwd]),
        [
          ['Claude Code', UP],
          ['GitHub Copilot CLI', UP],
          ['Claude Code', UP],
          ['GitHub Copilot CLI', UP],
          ['Claude Code', UP],
          ['GitHub Copilot CLI', UP],
          ['Claude Code', UP],
        ],
      );
      assert.equal(spawned.length, 5, 'the terminals start no process of their own');

      await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
      await checking;
      assert.deepEqual(state.errors, []);
    } finally {
      restoreTemp();
      cp.spawn = realSpawn;
      await stopStandInsAndRemove(root, spawned);
    }
  },
);

test('a Claude Code session id a shell could act on is refused by Resume, Copy Resume Command and Send to the CLI', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-shell-id-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const BAD = 'bad-0002&echo-injected';
  try {
    const dir = path.join(projectsDir, 'C--work-demo');
    const demo = path.join(root, 'demo');
    fs.mkdirSync(demo, { recursive: true });
    const log = (prompt) => [{ type: 'user', message: { content: prompt }, cwd: demo, timestamp: '2026-11-19T09:00:00.000Z' }];
    writeSession(dir, 'good-0001', log('A session with a plain id'));
    // Windows allows `&` in a file name, so a log named this way is a session whose id is that name.
    writeSession(dir, BAD, log('A session whose log name has a shell character'));
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, closeTranscriptOnResume: false }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { vscode, last } = await activateWithSidebar(state);
    assert.ok(last('state').groups.flatMap((g) => g.sessions).some((c) => c.id === `claude:${BAD}`), 'the session is listed');
    const copied = [];
    vscode.env.clipboard.writeText = async (t) => copied.push(t);
    const refused = /id, "bad-0002&echo-injected", has characters a shell could run as a command, so it is not put on a command line and Claude Code is not started/;

    // A plain id still resumes and copies as before.
    await state.commands['claudeSessions.resume']({ sessionKey: 'claude:good-0001' });
    assert.equal(state.terminals.pop().sent, 'claude --resume good-0001');
    await state.commands['claudeSessions.copyResumeCommand']({ sessionKey: 'claude:good-0001' });
    assert.match(copied.pop(), /claude --resume good-0001$/);
    assert.deepEqual(state.errors, []);

    await state.commands['claudeSessions.resume']({ sessionKey: `claude:${BAD}` });
    assert.equal(state.terminals.length, 0, 'Resume started a terminal');
    assert.match(state.errors.pop(), refused);
    await state.commands['claudeSessions.copyResumeCommand']({ sessionKey: `claude:${BAD}` });
    assert.deepEqual(copied, [], 'Copy Resume Command put the line on the clipboard');
    assert.match(state.errors.pop(), refused);

    // The transcript's Send to the Claude Code CLI, into this session.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${BAD}` });
    const panel = state.panels[state.panels.length - 1];
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'send', text: 'Carry on', target: 'claude', mode: 'same' });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the page to hear sent or sendFailed');
    assert.ok(state.panelPosts.some((m) => m.type === 'sendFailed'), 'the message was not given back to the box');
    assert.equal(state.terminals.length, 0, 'Send started a terminal');
    assert.match(state.errors.pop(), refused);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a session id that starts with a dash is listed and opens, but nothing starts on it, for both tools (SA-587)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-dash-id-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  const demo = path.join(root, 'demo');
  const BAD = '--sa587-as-id';
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const started = [];
  cp.spawn = (exe, args, opts) => {
    if (args.some((a) => String(a).includes(BAD))) {
      started.push(args);
    }
    return realSpawn(exe, args, opts);
  };
  try {
    fs.mkdirSync(demo, { recursive: true });
    const at = '2026-11-19T09:00:00.000Z';
    writeSession(path.join(projectsDir, 'C--work-demo'), BAD, [{ type: 'user', message: { content: 'A log named like an option' }, cwd: demo, timestamp: at }]);
    const dir = path.join(copilotDir, 'session-state', BAD);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${BAD}\ncwd: ${demo}\n`);
    writeSession(dir, 'events', [
      { type: 'session.start', data: { sessionId: BAD, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: demo } }, id: 'e-1', timestamp: at },
      { type: 'user.message', data: { content: 'A folder named like an option' }, id: 'e-2', timestamp: at },
    ]);
    // Not just written, or Chat here would first ask whether the session is open somewhere else.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(projectsDir, 'C--work-demo', `${BAD}.jsonl`), old, old);
    fs.utimesSync(path.join(dir, 'events.jsonl'), old, old);
    const state = {
      projectsDir,
      // Node stands in for both tools: were one started, it would run and exit at once.
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), closeTranscriptOnResume: false, claudeCommand: process.execPath, copilotCommand: process.execPath },
      providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [],
    };
    const { vscode, last } = await activateWithSidebar(state);
    const copied = [];
    vscode.env.clipboard.writeText = async (t) => copied.push(t);
    for (const [source, target, tool, text] of [
      ['claude', 'claude', 'Claude Code', 'A log named like an option'],
      ['copilot-cli', 'copilot-cli', 'Copilot CLI', 'A folder named like an option'],
    ]) {
      const sessionKey = `${source}:${BAD}`;
      const refused = new RegExp(`id, "${BAD}", starts with "-", which ${tool} would read as an option, so it is not put on a command line and ${tool} is not started`);
      const refusedOnce = (what) => {
        assert.equal(state.errors.length, 1, `${what}: ${JSON.stringify(state.errors)}`);
        assert.match(state.errors.pop(), refused, what);
        assert.equal(state.terminals.length, 0, `${what} started a terminal`);
      };
      assert.ok(last('state').groups.flatMap((g) => g.sessions).some((c) => c.id === sessionKey), 'the session is listed');
      await state.commands['claudeSessions.openTranscript']({ sessionKey });
      const panel = state.panels[state.panels.length - 1];
      assert.ok(panel.webview.html.includes(text), 'the transcript opens');
      assert.deepEqual(state.errors, []);

      await state.commands['claudeSessions.resume']({ sessionKey });
      refusedOnce('Resume');
      await state.commands['claudeSessions.copyResumeCommand']({ sessionKey });
      refusedOnce('Copy Resume Command');
      assert.deepEqual(copied, []);
      await panel.onMessage({ command: 'chatToTerminal' });
      refusedOnce('Continue in terminal');
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'send', text: 'Carry on', target, mode: 'same' });
      await waitFor(() => state.panelPosts.some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the page to hear sent or sendFailed');
      assert.ok(state.panelPosts.some((m) => m.type === 'sendFailed'), 'the message was not given back to the box');
      refusedOnce('Send');

      // Chat here says so in the tab.
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text: 'Carry on' });
      const live = () => state.panelPosts.filter((m) => m.type === 'chatLive').map((m) => m.html).join('').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      await waitFor(() => refused.test(live()), 'the refusal in the tab');
      assert.deepEqual(state.errors, []);
      assert.equal(state.terminals.length, 0);
    }
    assert.deepEqual(started, [], 'the id reached a command line');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
  } finally {
    cp.spawn = realSpawn;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Continue in Copilot CLI: shell syntax in the session title never reaches the command line', async () => {
  const id = 'b380c8e3-1729-4e04-a560-1517aa38fb97';
  // A renamed session (user_named) keeps its name as typed, so the title is exactly this. Quoted in the YAML, where an
  // unquoted " #" would start a comment.
  for (const [name, expected] of [
    // On Windows & goes too: a .cmd script in a folder with a space can lose the quotes (SA-541).
    ['a $(calc) b 50% `x` Fix #1 & more', `Continued: a (calc) b 50 x Fix #1 ${process.platform === 'win32' ? '' : '& '}more`],
    ['$`%!', 'Continued'],
  ]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-name-'));
    const copilotDir = path.join(root, 'copilot');
    try {
      const folder = path.join(copilotDir, 'session-state', id);
      fs.cpSync(path.join(__dirname, 'fixtures', 'copilot-cli', id), folder, { recursive: true });
      relocate(copilotDir, 'C:\\Users\\bisch', path.join(root, 'home'));
      const yaml = path.join(folder, 'workspace.yaml');
      fs.writeFileSync(yaml, fs.readFileSync(yaml, 'utf8').replace(/^name: .*$/m, () => `name: ${JSON.stringify(name)}`).replace(/^user_named: false$/m, 'user_named: true'));
      const state = {
        projectsDir: path.join(root, 'claude'),
        config: { copilotDir, vscodeUserDir: path.join(root, 'none'), continueInNewSessionTarget: 'sameTool' },
        providers: {},
        commands: {},
        panels: [],
        panelPosts: [],
        errors: [],
        terminals: [],
        infos: [],
      };
      await activateWithSidebar(state);
      await state.commands['claudeSessions.continueInNewSession']({ sessionKey: `copilot-cli:${id}` });
      const t = state.terminals.pop();
      assert.ok(t, name);
      const line = t.sent;
      assert.doesNotMatch(line, /[\r\n]/);
      const match = /--name "([^"]*)" -i "/.exec(line);
      assert.ok(match, `no --name "…" -i in: ${line}`);
      const [, sent] = match;
      assert.equal(sent, expected);
      assert.doesNotMatch(sent, /[$`%!]/);
      assert.match(line, /^copilot --add-dir "[^"]+" --name "[^"]*" -i "Read the handoff in [^"]+\.md: /);
      fs.rmSync(/Read the handoff in (.+?\.md):/.exec(line)[1]);
      // The terminal tab is not a shell, so its name keeps the title as it was.
      assert.ok(t.name.includes(`Continued: ${name}`.slice(0, 30 + 'Continued: '.length)), t.name);
      assert.deepEqual(state.errors, []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('New Claude Code Session: folder, model, effort and agent, started as argv in that folder', async () => {
  const fixtures = path.join(__dirname, 'fixtures', 'claude-agents');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-new-'));
  // The projects folder and every folder a session starts in are under the temp root. This test needs user agents,
  // so it points CLAUDE_CONFIG_DIR at its own folder with some, then puts back the file's empty sandbox.
  const configDir = path.join(root, 'config');
  const projectsDir = path.join(configDir, 'projects');
  const repo = path.join(root, 'repo');
  const other = path.join(root, 'other');
  const picked = path.join(root, 'picked');
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.cpSync(path.join(fixtures, 'project'), path.join(repo, '.claude', 'agents'), { recursive: true });
    fs.cpSync(path.join(fixtures, 'user'), path.join(configDir, 'agents'), { recursive: true });
    fs.mkdirSync(other);
    fs.mkdirSync(picked);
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
    const folder = (p) => ({ name: path.basename(p), uri: { ...vscode.Uri.file(p), scheme: 'file' } });
    // A virtual folder has no path a terminal can start in, so it is not offered.
    vscode.workspace.workspaceFolders = [folder(repo), folder(other), { name: 'remote', uri: { ...vscode.Uri.file('/r'), scheme: 'vscode-vfs' } }];
    let dialogs = [];
    let dialogAnswer;
    vscode.window.showOpenDialog = async (options) => (dialogs.push(options), dialogAnswer);
    let shown = [];
    const answer = (values) => (items, options) => (shown.push({ items, title: options.title }), items.find((i) => i.value === values[shown.length - 1]));
    const run = async (values) => {
      shown = [];
      dialogs = [];
      state.pick = answer(values);
      return state.commands['claudeSessions.newClaudeSession']();
    };
    const OTHER_FOLDER = '\0other-folder';
    const OTHER_AGENT = '\0other-agent';

    // Workspace folders first, then a folder dialog; model, effort and agent counted from 1 after it.
    assert.equal(await run([repo, 'opus', 'high', 'ship-it']), true);
    assert.deepEqual(shown.map((s) => s.title), [
      'New Claude Code Session: folder',
      'New Claude Code Session (1/3): model',
      'New Claude Code Session (2/3): effort',
      'New Claude Code Session (3/3): agent',
    ]);
    assert.deepEqual(shown[0].items.map((i) => i.value), [repo, other, OTHER_FOLDER]);
    // No session is being continued, so none of its model or effort is offered.
    assert.ok(!shown[1].items.some((i) => i.description === 'used by this session'));
    assert.ok(!shown[2].items.some((i) => i.description === 'used by this session'));
    // The agents of the chosen folder, then the user's.
    assert.deepEqual(shown[3].items.map((i) => [i.value, i.description]).slice(1, -1), [
      ['planner', 'project agent'],
      ['ship-it', 'project agent'],
      ['reviewer', 'user agent'],
    ]);
    let t = state.terminals.pop();
    assert.equal(t.shellPath, 'claude');
    assert.deepEqual(t.shellArgs, ['--model', 'opus', '--effort', 'high', '--agent', 'ship-it']);
    assert.equal(t.cwd, repo);
    assert.equal(t.name, 'Claude Code · repo');
    assert.equal(t.sent, undefined, 'argv, never sendText');

    // All defaults: claude with no arguments, in the folder chosen.
    assert.equal(await run([other, undefined, undefined, undefined]), true);
    t = state.terminals.pop();
    assert.deepEqual(t.shellArgs, []);
    assert.equal(t.cwd, other);
    // That folder has no project agents: only the user's are listed, including the planner the repo's own one hid.
    assert.deepEqual(shown[3].items.map((i) => [i.value, i.description]).slice(1, -1), [
      ['planner', 'user agent'],
      ['reviewer', 'user agent'],
    ]);

    // A typed agent name, and the claudeCommand setting split into executable and leading arguments.
    state.config.claudeCommand = 'npx claude';
    state.input = () => '  plugin:helper ';
    assert.equal(await run([repo, undefined, 'max', OTHER_AGENT]), true);
    t = state.terminals.pop();
    assert.equal(t.shellPath, 'npx');
    assert.deepEqual(t.shellArgs, ['claude', '--effort', 'max', '--agent', 'plugin:helper']);
    delete state.config.claudeCommand;
    state.input = undefined;

    // "Choose a folder…" opens a folder dialog; the folder picked there is where the session starts.
    dialogAnswer = [vscode.Uri.file(picked)];
    assert.equal(await run([OTHER_FOLDER, 'sonnet', undefined, undefined]), true);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].canSelectFolders, true);
    assert.equal(dialogs[0].canSelectFiles, false);
    t = state.terminals.pop();
    assert.equal(t.cwd, picked);
    assert.deepEqual(t.shellArgs, ['--model', 'sonnet']);

    // No folder open: straight to the dialog, with no folder step.
    vscode.workspace.workspaceFolders = undefined;
    assert.equal(await run(['haiku', undefined, undefined]), true);
    assert.equal(dialogs.length, 1);
    assert.equal(shown[0].title, 'New Claude Code Session (1/3): model');
    t = state.terminals.pop();
    assert.equal(t.cwd, picked);
    assert.deepEqual(t.shellArgs, ['--model', 'haiku']);

    // Cancelling at any step opens nothing: the dialog, then each quick pick in turn.
    dialogAnswer = undefined;
    assert.equal(await run([]), false);
    assert.equal(dialogs.length, 1);
    vscode.workspace.workspaceFolders = [folder(repo)];
    assert.equal(await run([OTHER_FOLDER]), false);
    assert.equal(dialogs.length, 1);
    for (let step = 0; step < 4; step++) {
      // Answers the steps before `step` with their first value and cancels `step` itself.
      shown = [];
      state.pick = (items, options) => (shown.push(options.title), shown.length - 1 < step ? items[0] : undefined);
      assert.equal(await state.commands['claudeSessions.newClaudeSession'](), false);
      assert.equal(shown.length, step + 1);
    }
    assert.equal(state.terminals.length, 0);
    assert.deepEqual(state.errors, []);
  } finally {
    process.env.CLAUDE_CONFIG_DIR = emptyConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Continue in terminal: the chat ends, the session goes to a terminal and comes back to Chat here, idle, busy, closed by hand or exited at once (SA-218); the terminal is an editor tab beside the transcript, or in the panel when terminalLocation says so (SA-219)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-out-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const ID = '2182182a-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  // The chat's stand-in: stays up between turns, answers each message, and exits when its stdin closes.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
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
    spawned.push(Object.assign(child, { args }));
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  // The terminal's Claude Code, as Claude Code's registry of live sessions lists it: this test's own process stands in.
  const entry = path.join(registry, `${process.pid}.json`);
  const register = (status) =>
    fs.writeFileSync(entry, JSON.stringify({ pid: process.pid, sessionId: ID, cwd: repo, startedAt: Date.parse('2026-11-20T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status }));
  const unregister = () => fs.rmSync(entry, { force: true });
  try {
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.mkdirSync(registry, { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ model: 'haiku' }));
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the round trip' }, cwd: repo, uuid: 'o-1', timestamp: new Date().toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'o-2', timestamp: new Date().toISOString() },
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
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), typeof answer === 'function' ? answer(m, items) : answer);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // The transcript is the active editor, in the first group; CLI terminals open as editor tabs, the default (SA-219).
    panel.active = true;
    panel.viewColumn = 1;
    state.config.terminalLocation = 'editor';
    let disposed = false;
    const ownDispose = panel.dispose;
    panel.dispose = () => ((disposed = true), ownDispose?.());
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    const turnDone = () => waitFor(() => posted('chatState').at(-1)?.busy === false && posted('chatState').at(-1)?.running, 'the turn to end');
    const lastLive = () => posted('chatLive').at(-1)?.html ?? '';
    const lastState = () => posted('chatState').at(-1);
    const goOut = async () => {
      state.panelPosts.length = 0;
      const before = state.terminals.length;
      await panel.onMessage({ command: 'chatToTerminal' });
      assert.equal(state.terminals.length, before + 1, 'a terminal started');
      assert.equal(lastState().terminalOut, true);
      return state.terminals.at(-1);
    };
    const cameBack = async () => {
      await waitFor(() => posted('backHere').length > 0, 'the tab to come back to Chat here');
      assert.equal(lastState().terminalOut, false);
    };
    // The page offers it: a Claude Code session that has started.
    assert.match(panel.webview.html.replace(/&quot;/g, '"'), /"terminal":true/);

    // A chat with a picked model and effort is running, idle.
    await panel.onMessage({ command: 'chatModel', model: 'opus' });
    await panel.onMessage({ command: 'chatEffort', effort: 'high' });
    assert.equal(await chatSend('hello'), 'sent');
    await turnDone();
    assert.equal(spawned.length, 1);
    assert.equal(lastState().defaultModel, 'haiku');

    // Going out: the idle chat ends without a question, and only once its process has exited does Claude Code start,
    // as the terminal's own process, resuming the session with the tab's model and effort and no message.
    if (process.platform === 'win32') {
      // Through a script whose own path cmd could act on (SA-532): refused before anything, so the chat stays as it is.
      const shim = path.join(root, 'a&rem', 'claude.cmd');
      fs.mkdirSync(path.dirname(shim));
      fs.writeFileSync(shim, '@rem\r\n');
      state.config.claudeCommand = shim;
      const before = state.terminals.length;
      const refused = /^Claude Code was not started\. .*the script's path, .* has "&"/;
      await panel.onMessage({ command: 'chatToTerminal' });
      assert.match(state.errors.pop(), refused);
      // Send to the terminal from the message box, too.
      assert.equal(await state.commands['claudeSessions.sendMessage']({ sessionKey: `claude:${ID}` }, 'Go on', 'claude', 'same', false), false);
      assert.match(state.errors.pop(), refused);
      state.config.claudeCommand = process.execPath;
      assert.equal(state.terminals.length, before, 'no terminal');
      assert.deepEqual(warnings, [], 'nothing asked about the chat');
      assert.ok(alive(spawned[0]), 'the chat goes on');
      assert.notEqual(lastState().terminalOut, true);
    }
    let t = await goOut();
    assert.deepEqual(warnings, [], 'an idle chat ends without asking');
    assert.ok(!alive(spawned[0]), 'the chat process exited first');
    assert.equal(t.shellPath, process.execPath);
    assert.deepEqual(t.shellArgs, ['--resume', ID, '--model', 'opus', '--effort', 'high']);
    assert.equal(t.sent, undefined, 'argv, never typed into a shell');
    assert.equal(t.shown, 1);
    // An editor tab beside the transcript, taking the keyboard (SA-219).
    assert.deepEqual(t.location, { viewColumn: -2 }, 'ViewColumn.Beside, beside the active transcript');
    assert.equal(disposed, false, 'the tab stays open');
    assert.deepEqual(posted('sendFailed').concat(posted('sent'), posted('chatRestore')), [], 'the box is left as it is');
    // The tab says where the session is, with Show Terminal and Back to chat here.
    assert.match(lastLive(), /tab-notice.*This session is open in a terminal\. Come back here to carry on chatting\./);
    assert.match(lastLive(), /data-notice="showTerminal"[^>]*>.*Show Terminal.*data-notice="backToChat"[^>]*>.*Back to chat here/);
    await panel.onMessage({ command: 'showTerminal' });
    assert.equal(t.shown, 2);
    // The ⌃ menu's item again only brings the terminal forward.
    await panel.onMessage({ command: 'chatToTerminal' });
    assert.equal(t.shown, 3);
    assert.equal(state.terminals.length, 1);

    // While out: a message stays in the box, with no toast and no process; the pickers still answer.
    register('idle');
    assert.equal(await chatSend('while out'), 'sendFailed');
    assert.deepEqual(warnings, [], 'the notice says it; no toast does');
    assert.equal(spawned.length, 1);
    assert.ok(posted('chatLive').every((m) => /This session is open in a terminal/.test(m.html)), 'the notice stays');
    await panel.onMessage({ command: 'chatEffort', effort: 'max' });
    assert.equal(lastState().effort, 'max');
    // The terminal changes Claude Code's settings meanwhile.
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ model: 'sonnet' }));

    // Back while idle: /exit, then its Enter on its own; the session is still out until the process has ended.
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'backToChat' });
    assert.deepEqual(warnings, []);
    assert.deepEqual(t.typed, ['/exit']);
    await waitFor(() => t.typed.length === 2, 'the Enter after /exit');
    assert.deepEqual(t.typed, ['/exit', '\r']);
    assert.match(lastLive(), /Waiting for Claude Code in the terminal to exit/);
    assert.doesNotMatch(lastLive(), /data-notice="backToChat"/, 'no second /exit while one is on its way');
    assert.equal(await chatSend('too soon'), 'sendFailed', 'two processes never hold the session');
    assert.equal(spawned.length, 1);
    // The terminal's Claude Code exits (its registry file goes with it), and the terminal closes.
    unregister();
    state.panelPosts.length = 0;
    state.closeTerminal(t.terminal, { code: 0, reason: 2 });
    await cameBack();
    assert.equal(t.disposed, true, 'its process ended, so its tab is closed');
    assert.doesNotMatch(lastLive(), /tab-notice/, 'the notice is gone');
    assert.equal(lastState().defaultModel, 'sonnet', "the pickers' defaults are read again");
    assert.equal(lastState().model, 'opus', 'a model picked in the tab stays picked');
    assert.equal(lastState().effort, 'max');
    // The next message resumes the session in a new chat.
    assert.equal(await chatSend('back here'), 'sent');
    await turnDone();
    assert.equal(spawned.length, 2);
    assert.deepEqual(spawned[1].args.slice(spawned[1].args.indexOf('--resume'), spawned[1].args.indexOf('--resume') + 2), ['--resume', ID]);

    // Another editor made active meanwhile: the column after the transcript's, or its own when it is in the last one.
    panel.active = false;
    panel.viewColumn = 2;
    t = await goOut();
    assert.deepEqual(t.location, { viewColumn: 3 });
    t.terminal.exitStatus = { code: 0, reason: 2 };
    await panel.onMessage({ command: 'backToChat' });
    await cameBack();
    panel.viewColumn = 9;
    t = await goOut();
    assert.deepEqual(t.location, { viewColumn: 9 });
    t.terminal.exitStatus = { code: 0, reason: 2 };
    await panel.onMessage({ command: 'backToChat' });
    await cameBack();
    panel.active = true;
    panel.viewColumn = 1;

    // The user keeps CLI terminals in the panel: Continue in terminal follows the setting, and the terminal still
    // closes once its process has ended (SA-219). The rest of this test runs with the panel setting.
    state.config.terminalLocation = 'panel';
    t = await goOut();
    assert.equal(t.location, 1, 'TerminalLocation.Panel, not beside the transcript');
    assert.equal(t.shown, 1);
    await panel.onMessage({ command: 'showTerminal' });
    assert.equal(t.shown, 2, 'Show Terminal finds it in the panel');
    register('idle');
    await panel.onMessage({ command: 'backToChat' });
    await waitFor(() => t.typed?.length === 2, 'the Enter after /exit');
    assert.deepEqual(t.typed, ['/exit', '\r'], 'Back to chat here reaches it in the panel');
    unregister();
    state.panelPosts.length = 0;
    state.closeTerminal(t.terminal, { code: 0, reason: 2 });
    await cameBack();
    assert.equal(t.disposed, true, 'its process ended, so it is closed in the panel too');

    // Back while busy, Exit When Done: asked first; /exit goes once the process is idle.
    t = await goOut();
    register('busy');
    answer = (_m, items) => items.find((i) => i === 'Exit When Done');
    state.panelPosts.length = 0;
    const back = panel.onMessage({ command: 'backToChat' });
    await waitFor(() => warnings.length === 1, 'the question');
    assert.match(warnings.pop(), /still working in the terminal.*Exit it once this turn is done, or close the terminal now/);
    await waitFor(() => (state.progress ?? []).length > 0, 'the progress notification');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.typed, undefined, 'nothing typed while it works');
    register('idle');
    await back;
    assert.deepEqual(t.typed, ['/exit']);
    unregister();
    state.closeTerminal(t.terminal, { code: 0, reason: 2 });
    await cameBack();
    answer = undefined;

    // Back while busy, Close Terminal Now: the terminal is closed, nothing typed, and the session comes back.
    t = await goOut();
    register('busy');
    answer = (_m, items) => items.find((i) => i === 'Close Terminal Now');
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'backToChat' });
    warnings.pop();
    assert.equal(t.disposed, true);
    assert.equal(t.typed, undefined);
    // Its process is still in the live scan (killed, its registry file not gone yet): the tab waits for that, so a
    // message sent the moment it is back is not asked about as a second writer.
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(posted('backHere').length, 0, 'back before the terminal process left the live scan');
    assert.match(lastLive(), /Waiting for Claude Code in the terminal to exit/);
    assert.equal(await chatSend('still ending'), 'sendFailed');
    assert.deepEqual(warnings, []);
    unregister();
    await cameBack();
    assert.doesNotMatch(lastLive(), /tab-notice/);
    answer = undefined;

    // Back while busy, dismissed: nothing happens, and the session stays out.
    t = await goOut();
    register('busy');
    await panel.onMessage({ command: 'backToChat' });
    warnings.pop();
    assert.equal(t.typed, undefined);
    assert.equal(lastState().terminalOut, true);
    unregister();

    // Closed by hand: the same way back, with no note.
    state.panelPosts.length = 0;
    state.closeTerminal(t.terminal, { code: undefined, reason: 3 });
    await cameBack();
    assert.doesNotMatch(lastLive(), /tab-notice/);

    // Exits at once by itself (a failed start): found by the look at the terminal, and the tab says so.
    t = await goOut();
    state.panelPosts.length = 0;
    t.terminal.exitStatus = { code: 1, reason: 2 };
    await cameBack();
    assert.match(lastLive(), /tab-notice.*Claude Code in the terminal exited at once \(exit code 1\)\. The session is back in Chat here\./);
    assert.doesNotMatch(lastLive(), /data-notice/);
    assert.equal(t.disposed, undefined, 'a failed start stays open, so what it printed can be read');

    // Back to chat here on a terminal already gone just clears the notice.
    t = await goOut();
    t.terminal.exitStatus = { code: 0, reason: 2 };
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'backToChat' });
    await cameBack();
    assert.doesNotMatch(lastLive(), /tab-notice/, 'no note: it was asked for');
    assert.equal(t.typed, undefined);

    // A launch that fails with no exit code from VS Code (shellPath not found, say): still news, with no code to give.
    t = await goOut();
    state.panelPosts.length = 0;
    t.terminal.exitStatus = { code: undefined, reason: 2 };
    await cameBack();
    assert.match(lastLive(), /tab-notice.*Claude Code in the terminal exited at once\. The session is back in Chat here\./);
    assert.doesNotMatch(lastLive(), /exit code/);

    // Remote Control while out: refused, with no notice of its own (the out notice says it all) and `/rc` left in the
    // box, so nothing stale is left once the session is back.
    t = await goOut();
    register('idle');
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatRemote', on: true });
    assert.equal(await chatSend('/rc'), 'sendFailed');
    assert.ok(posted('chatLive').every((m) => !/Remote Control needs/.test(m.html)), 'no Remote Control notice while out');
    assert.match(lastLive(), /This session is open in a terminal/);
    assert.notEqual(lastState().remote?.state, 'starting');
    assert.equal(spawned.length, 2, 'no chat process for it');
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'backToChat' });
    await waitFor(() => t.typed?.length === 2, 'the Enter after /exit');
    unregister();
    state.closeTerminal(t.terminal, { code: 0, reason: 2 });
    await cameBack();
    assert.doesNotMatch(lastLive(), /tab-notice/, 'no stale Remote Control notice once back');

    // Exit When Done, and the terminal is closed during the wait: the wait stops and nothing is typed into it.
    t = await goOut();
    register('busy');
    answer = (_m, items) => items.find((i) => i === 'Exit When Done');
    const progressBefore = (state.progress ?? []).length;
    state.panelPosts.length = 0;
    const waiting = panel.onMessage({ command: 'backToChat' });
    await waitFor(() => (state.progress ?? []).length > progressBefore, 'the progress notification');
    warnings.pop();
    state.closeTerminal(t.terminal, { code: undefined, reason: 3 });
    unregister();
    await waiting;
    await cameBack();
    assert.equal(t.typed, undefined, 'no /exit typed into an ended terminal');
    assert.doesNotMatch(lastLive(), /tab-notice/);
    answer = undefined;

    // A terminal that already has the session (the sidebar's Resume): Continue in terminal only brings it forward.
    assert.equal(await state.commands['claudeSessions.resume']({ sessionKey: `claude:${ID}` }), true);
    const held = state.terminals.at(-1);
    assert.equal(held.sent, `${process.execPath} --resume ${ID}`, 'typed into a shell');
    assert.equal(held.location, 1, 'Resume still goes where terminalLocation says: the panel');
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatToTerminal' });
    assert.equal(state.terminals.at(-1), held, 'no second terminal');
    assert.equal(held.shown, 2);
    assert.ok(!posted('chatState').some((m) => m.terminalOut), 'not out: the terminal was not opened from here');
    assert.doesNotMatch(lastLive(), /backToChat/);

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(warnings, []);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    unregister();
    await stopStandInsAndRemove(root, spawned);
  }
});

test('Continue in terminal from a Copilot CLI tab: between turns at once, during a turn after Wait/Stop; Copilot CLI is the terminal process, /exit brings it back, and a failed start names copilotCommand (SA-335)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-out-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const ID = 'c335c335-1111-4222-8333-944455556666';
  const UNSAFE = 'c335&calc';
  // A session whose log names the model it was last set to (SA-334's seed), and nothing picked in its tab.
  const SEEDED = 'c335c335-2222-4333-8444-a55566667777';
  // A stand-in for copilot's chat turn: replies at once, or hangs on a "slow" message until killed.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const n = Date.now() + '-' + process.pid;
  const rec = (type, data, id) => JSON.stringify({ type, data, id, timestamp: new Date().toISOString(), parentId: null }) + '\\n';
  process.stdout.write(rec('user.message', { content: input }, 'u-' + n));
  process.stdout.write(rec('assistant.message_delta', { messageId: 'm-' + n, deltaContent: 'Stand-in reply ' }, 'd-' + n));
  if (input.includes('slow')) {
    setInterval(() => {}, 1000);
    return;
  }
  process.stdout.write(rec('assistant.message', { messageId: 'm-' + n, content: 'Stand-in reply done.', toolRequests: [] }, 'a-' + n));
  process.stdout.write(JSON.stringify({ type: 'result', sessionId: 'x', exitCode: 0 }) + '\\n');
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
    spawned.push({ args, child });
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  try {
    fs.mkdirSync(repo);
    const t0 = new Date(Date.now() - 120_000).toISOString();
    for (const id of [ID, UNSAFE, SEEDED]) {
      const dir = path.join(copilotDir, 'session-state', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${repo}\nsummary: "Copilot out ${id.slice(-4)}"\n`);
      const file = path.join(dir, 'events.jsonl');
      const modelChange =
        id === SEEDED
          ? [{ type: 'session.model_change', data: { previousModel: null, newModel: 'gpt-example-6.2-sol', source: 'startup' }, id: 'e-1b', timestamp: t0 }]
          : [];
      // A later answer from another model, so the session's answering model (`model`) differs from the
      // one it was set to (`selectedModel`): the seed must read the latter.
      const laterAnswer =
        id === SEEDED
          ? [
              { type: 'user.message', data: { content: 'And again' }, id: 'e-4', timestamp: t0 },
              { type: 'assistant.message', data: { messageId: 'm1', model: 'gpt-example-answerer', content: 'Done.', toolRequests: [] }, id: 'e-5', timestamp: t0 },
            ]
          : [];
      fs.writeFileSync(
        file,
        [
          { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
          ...modelChange,
          { type: 'user.message', data: { content: 'Start the round trip' }, id: 'e-2', timestamp: t0 },
          { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
          ...laterAnswer,
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(file, old, old);
    }
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath, terminalLocation: 'panel' },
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
    let answer;
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), typeof answer === 'function' ? answer(m, items) : answer);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const panel = state.panels[0];
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    const chatSend = async (text) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode: 'read' });
      return state.panelPosts.find((m) => m.type === 'sent' || m.type === 'sendFailed')?.type;
    };
    const lastLive = () => posted('chatLive').at(-1)?.html ?? '';
    const lastState = () => posted('chatState').at(-1);
    const turnDone = (n) => waitFor(() => spawned.length >= n && !alive(spawned[n - 1].child) && lastState()?.busy === false, `turn ${n} to end`);
    const cameBack = async () => {
      await waitFor(() => posted('backHere').length > 0, 'the tab to come back to Chat here');
      assert.equal(lastState().terminalOut, false);
    };
    // The page offers it in the ⌃ menu: a Copilot CLI session that has started.
    assert.match(panel.webview.html.replace(/&quot;/g, '"'), /"terminal":true/);

    // Between turns: the chat has no process, so the terminal starts at once with no question. Copilot CLI is the
    // terminal's own process, resuming the session with no model (nothing picked, and the session names none) and no message.
    assert.equal(await chatSend('hello'), 'sent');
    await turnDone(1);
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatToTerminal' });
    assert.deepEqual(warnings, [], 'between turns, nothing to ask');
    assert.equal(state.terminals.length, 1);
    let t = state.terminals[0];
    assert.equal(t.shellPath, process.execPath);
    assert.deepEqual(t.shellArgs, ['--resume', ID]);
    assert.equal(t.sent, undefined, 'argv, never typed into a shell');
    assert.equal(t.cwd.toLowerCase(), repo.toLowerCase());
    assert.equal(t.iconPath?.id, 'copilot', 'the Copilot icon');
    assert.match(t.name, /^GitHub Copilot CLI · /);
    assert.equal(t.location, 1, 'terminalLocation panel');
    assert.equal(lastState().terminalOut, true);
    assert.deepEqual(posted('sendFailed').concat(posted('sent'), posted('chatRestore')), [], 'the box is left as it is');
    assert.match(lastLive(), /tab-notice.*This session is open in a terminal\./);
    assert.match(lastLive(), /data-notice="backToChat"[^>]*title="Exit GitHub Copilot CLI in the terminal/);

    // While out, Chat here refuses: the message stays in the box and no turn starts.
    assert.equal(await chatSend('while out'), 'sendFailed');
    assert.deepEqual(warnings, []);
    assert.equal(spawned.length, 1);

    // Back to chat here: /exit at once (Copilot CLI records no busy state to ask about), then its Enter.
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'backToChat' });
    assert.deepEqual(warnings, [], 'no busy question');
    assert.deepEqual(t.typed, ['/exit']);
    await waitFor(() => t.typed.length === 2, 'the Enter after /exit');
    assert.match(lastLive(), /Waiting for GitHub Copilot CLI in the terminal to exit/);
    state.panelPosts.length = 0;
    state.closeTerminal(t.terminal, { code: 0, reason: 2 });
    await cameBack();
    assert.doesNotMatch(lastLive(), /tab-notice/);
    assert.equal(await chatSend('back here'), 'sent');
    await turnDone(2);

    // A failed start (exits at once with a code): the session comes back with a note naming the setting.
    await panel.onMessage({ command: 'chatToTerminal' });
    t = state.terminals.at(-1);
    state.panelPosts.length = 0;
    t.terminal.exitStatus = { code: 1, reason: 2 };
    await cameBack();
    assert.match(lastLive(), /GitHub Copilot CLI in the terminal exited at once \(exit code 1\)\. If it could not start, check the claudeSessions\.copilotCommand setting\. The session is back in Chat here\./);

    // During a turn: asked to wait for the reply or stop it. Dismissed starts nothing.
    assert.equal(await chatSend('slow one'), 'sent');
    await waitFor(() => spawned.length === 3 && lastState()?.busy, 'the slow turn to start');
    const before = state.terminals.length;
    await panel.onMessage({ command: 'chatToTerminal' });
    assert.match(warnings.pop(), /Copilot is still replying.*two GitHub Copilot CLI processes/);
    assert.equal(state.terminals.length, before, 'cancelled: no terminal');
    assert.ok(alive(spawned[2].child), 'and the reply runs on');
    // Stop It Now: the turn is killed, then the terminal starts.
    answer = (_m, items) => items.find((i) => i === 'Stop It Now');
    await panel.onMessage({ command: 'chatToTerminal' });
    warnings.pop();
    answer = undefined;
    await waitFor(() => !alive(spawned[2].child), 'the turn to be killed', 15000);
    assert.equal(state.terminals.length, before + 1);
    t = state.terminals.at(-1);
    assert.deepEqual(t.shellArgs, ['--resume', ID]);
    assert.equal(lastState().terminalOut, true);
    t.terminal.exitStatus = { code: 0, reason: 2 };
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'backToChat' });
    await cameBack();

    // SA-334: the tab's model pick goes with it as `--model <id>`; Default passes none; an id a shell could act on is
    // never taken by the picker, so the terminal starts on the last safe pick.
    const toTerminal = async (model) => {
      await panel.onMessage({ command: 'chatModel', model });
      await panel.onMessage({ command: 'chatToTerminal' });
      const out = state.terminals.at(-1);
      out.terminal.exitStatus = { code: 0, reason: 2 };
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'backToChat' });
      await cameBack();
      return out.shellArgs;
    };
    assert.deepEqual(await toTerminal('gpt-example-2'), ['--resume', ID, '--model', 'gpt-example-2']);
    assert.deepEqual(await toTerminal('auto'), ['--resume', ID, '--model', 'auto']);
    assert.deepEqual(await toTerminal(''), ['--resume', ID], 'Default passes no --model');
    assert.deepEqual(await toTerminal('x&calc'), ['--resume', ID], 'an unsafe id is not taken, so Default stays');

    // With nothing picked, the session's own last selected model (its session.model_change) goes with it.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${SEEDED}` });
    const seededPanel = state.panels.at(-1);
    assert.notEqual(seededPanel, panel);
    await seededPanel.onMessage({ command: 'chatToTerminal' });
    const seededOut = state.terminals.at(-1);
    assert.deepEqual(seededOut.shellArgs, ['--resume', SEEDED, '--model', 'gpt-example-6.2-sol'], 'the seeded model, before any pick');
    seededOut.terminal.exitStatus = { code: 0, reason: 2 };
    state.panelPosts.length = 0;
    await seededPanel.onMessage({ command: 'backToChat' });
    await cameBack();

    // A session id a shell could run as a command is refused, as for Resume, and no terminal starts.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${UNSAFE}` });
    const unsafePanel = state.panels.at(-1);
    assert.notEqual(unsafePanel, panel);
    const terminalsBefore = state.terminals.length;
    await unsafePanel.onMessage({ command: 'chatToTerminal' });
    assert.equal(state.terminals.length, terminalsBefore);
    assert.match(state.errors.pop(), /has characters a shell could run as a command/);

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(warnings, []);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned.map((s) => s.child));
  }
});

test('Copilot CLI killed in Assisted, then Continue in terminal and back: a message says so, and the next one in Ask me takes the session out of Assisted (SA-895)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-assisted-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const ID = 'c0c0c0c0-3333-4222-8333-944455556666';
  const sessionDir = path.join(copilotDir, 'session-state', ID);
  // The mode the session's log has. A resume brings it back, and setMode writes it unless the session is in it already.
  const logged = path.join(root, 'mode.txt');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const { FrameReader, frame } = require(${JSON.stringify(path.join(__dirname, '..', 'out', 'copilotRuntime'))});
const write = (m) => process.stdout.write(frame({ jsonrpc: '2.0', ...m }));
const event = (type, data) => write({ method: 'session.event', params: { sessionId: ${JSON.stringify(ID)}, event: { type, id: type + process.pid, data } } });
const logged = ${JSON.stringify(logged)};
let mode = 'manual';
const answer = {
  connect: () => ({ ok: true, protocolVersion: 4, version: '1.0.129' }),
  'session.resume': () => ((mode = fs.readFileSync(logged, 'utf8')), {}),
  'session.permissions.getMode': () => ({ mode }),
  'session.permissions.setMode': (p) => {
    if (p.mode !== mode) fs.writeFileSync(logged, p.mode);
    mode = p.mode;
    return { success: true, mode };
  },
  'session.permissions.clearResumeEscalation': () => ((mode = 'manual'), { success: true }),
  'session.permissions.folderTrust.isTrusted': () => ({ trusted: true }),
  'user.settings.get': () => ({ settings: { sandbox: { value: { enabled: false }, default: { enabled: false }, isDefault: false } } }),
  'session.sandbox.getState': () => ({ config: { enabled: false } }),
  'session.tasks.list': () => ({ tasks: [] }),
  'session.send': ({ prompt }) => {
    setTimeout(() => {
      event('user.message', { content: prompt });
      event('assistant.message', { messageId: 'm', content: 'Done.', toolRequests: [] });
      event('assistant.idle', {});
    }, 20);
    return { messageId: 'm-1' };
  },
  'runtime.shutdown': () => (setTimeout(() => process.exit(0), 50), null),
};
const reader = new FrameReader();
process.stdin.on('end', () => process.exit(0));
process.stdin.on('data', (d) => {
  for (const m of reader.push(d)) if (m.id !== undefined && m.method) write({ id: m.id, result: answer[m.method]?.(m.params) ?? {} });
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
    spawned.push(realSpawn(process.execPath, [standIn], opts));
    return spawned.at(-1);
  };
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(logged, 'manual');
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Copilot crash test"\n`);
    const log = path.join(sessionDir, 'events.jsonl');
    const old = new Date(Date.now() - 120_000);
    fs.writeFileSync(
      log,
      [
        { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.129', context: { cwd: repo } }, id: 'e-1', timestamp: old.toISOString() },
        { type: 'user.message', data: { content: 'Start the Copilot crash test' }, id: 'e-2', timestamp: old.toISOString() },
      ]
        .map((r) => JSON.stringify(r) + '\n')
        .join(''),
    );
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath, terminalLocation: 'panel' },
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
    const turn = async (text, permissionMode) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode });
      await waitFor(() => state.panelPosts.some((m) => m.type === 'chatState' && m.busy) && bar().busy === false, `the turn "${text}" to end`, 15_000);
    };
    const toTerminalAndBack = async () => {
      await panel.onMessage({ command: 'chatToTerminal' });
      const out = state.terminals.at(-1);
      assert.deepEqual([out.shellArgs, bar().terminalOut], [['--resume', ID], true]);
      out.terminal.exitStatus = { code: 0, reason: 2 };
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'backToChat' });
      await waitFor(() => state.panelPosts.some((m) => m.type === 'backHere'), 'the tab to come back to Chat here');
    };

    await turn('one', 'assisted');
    assert.equal(fs.readFileSync(logged, 'utf8'), 'assisted');
    spawned[0].kill();
    await waitFor(() => bar().running === false, 'the tab to know that it is gone', 15_000);
    assert.deepEqual(warnings, []);

    await toTerminalAndBack();
    const said =
      'About the chat with "Copilot crash test": Copilot CLI ended before it could take this session out of Assisted, so the session still runs with Assisted permissions in the terminal. A message sent in the chat with another mode picked changes that. You can also type /permissions manual there.';
    assert.deepEqual(warnings, [said]);
    await toTerminalAndBack();
    assert.deepEqual(warnings, [said], 'once');
    assert.deepEqual([spawned.length, fs.readFileSync(logged, 'utf8')], [1, 'assisted'], 'no process is started for it');

    await panel.onMessage({ command: 'chatMode', mode: 'ask' });
    await turn('two', 'ask');
    assert.deepEqual([spawned.length, fs.readFileSync(logged, 'utf8')], [2, 'manual'], 'the chat still knew that the mode was its own');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual([warnings, state.errors], [[said], []]);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('a Copilot CLI model id is checked before Send (resume with a message) or Continue in Copilot CLI types it into a shell; Claude Code is unchanged (SA-362)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-model-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const projectsDir = path.join(root, 'claude');
  // The message and handoff files go under os.tmpdir(); pointed here, the test can count them.
  const tmp = path.join(root, 'tmp');
  const ID = 'c362c362-1111-4222-8333-944455556666';
  // A session whose log names a model with shell syntax: it is never offered as "used by this session".
  const ODD = 'c362c362-2222-4333-8444-a55566667777';
  // A session whose folder is gone: Continue in Copilot CLI would warn about it, and read its log, before the handoff.
  const GONE = 'c362c362-3333-4444-8555-b66677778888';
  const CLAUDE_ID = 'aaaa-3620';
  // A stand-in for a Chat here turn with Copilot CLI that hangs until killed, so the tab's chat is mid-reply.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(standIn, "process.stdin.resume();\nsetInterval(() => {}, 1000);\n");
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.some((a) => String(a).startsWith('--resume='))) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn, ...args], opts);
    spawned.push(child);
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  // Which session logs are read, so the early refusal can be told from a later one.
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  const reads = [];
  fsp.readFile = (file, ...rest) => (reads.push(String(file)), realReadFile(file, ...rest));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  };
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(tmp);
    const t0 = new Date(Date.now() - 600_000).toISOString();
    for (const [id, model] of [[ID, 'gpt-example-6.2-sol'], [ODD, 'x&calc'], [GONE, 'gpt-example-6.2-sol']]) {
      const dir = path.join(copilotDir, 'session-state', id);
      const cwd = id === GONE ? path.join(root, 'gone') : repo;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\nsummary: "Copilot model ${id.slice(-4)}"\n`);
      const file = path.join(dir, 'events.jsonl');
      fs.writeFileSync(
        file,
        [
          { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd } }, id: 'e-1', timestamp: t0 },
          { type: 'session.model_change', data: { previousModel: null, newModel: model, source: 'startup' }, id: 'e-1b', timestamp: t0 },
          { type: 'user.message', data: { content: 'Start the model check' }, id: 'e-2', timestamp: t0 },
          { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      const old = new Date(Date.now() - 600_000);
      fs.utimesSync(file, old, old);
    }
    writeSession(path.join(projectsDir, 'repo'), CLAUDE_ID, [{ type: 'user', message: { content: 'A Claude Code session' }, cwd: repo, timestamp: t0 }]);
    const state = {
      projectsDir,
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: 'copilot' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    // Every question asked is recorded; `answer` picks a button (none by default, which cancels).
    const warnings = [];
    let answer;
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), typeof answer === 'function' ? answer(m, items) : answer);
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;
    const written = () => {
      const dir = path.join(tmp, 'claude-sessions-handoffs');
      return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
    };
    const OTHER = '\0other';
    let boxes;
    let shown;
    // Answers each pick by value in turn (undefined is Default) and the model box with `typed`; returns what started.
    const run = async (start, picks, typed) => {
      boxes = [];
      shown = [];
      const answers = [...picks];
      state.pick = (items) => {
        shown.push(items);
        const value = answers.shift();
        return items.find((i) => i.value === value);
      };
      state.input = (options) => (boxes.push(options), typed);
      const before = state.terminals.length;
      const ok = await start();
      const t = state.terminals.length > before ? state.terminals.at(-1) : undefined;
      if (t) {
        // Ended, so the next Send opens a new terminal rather than typing into this one.
        t.terminal.exitStatus = { code: 0 };
      }
      return { ok, t };
    };
    const session = { sessionKey: `copilot-cli:${ID}` };
    // The message has a double quote, so Send puts it in a message file first: a refused model must write none.
    const send = (s = session) => state.commands['claudeSessions.sendMessage'](s, 'Say "next"', 'copilot-cli', 'same', true);
    const cont = () => state.commands['claudeSessions.continueInNewSessionWithModel'](session);

    // Send, resuming the session: the model it used, a typed safe id, and a typed unsafe id.
    let r = await run(send, ['gpt-example-6.2-sol', undefined]);
    assert.equal(r.ok, true);
    assert.match(r.t.sent, /^copilot --resume c362c362-1111-4222-8333-944455556666 --add-dir "[^"]+" --model "gpt-example-6\.2-sol" -i "/);
    assert.equal(boxes.length, 0);
    assert.equal(written(), 1, 'the message file');
    r = await run(send, [OTHER, undefined], '  gpt-example-2 ');
    assert.equal(r.ok, true);
    assert.match(r.t.sent, / --model "gpt-example-2" -i "/);
    const validate = boxes[0].validateInput;
    assert.equal(typeof validate, 'function', 'the Copilot CLI box checks what is typed');
    assert.match(validate('x&calc'), /letters, digits, "\.", "_" and "-"/);
    for (const bad of ['a"b', 'a b', '%PATH%', '$(x)', '`x`', 'a|b', '-model', 'x'.repeat(101)]) {
      assert.equal(typeof validate(bad), 'string', bad);
    }
    // An id that is only too long says so, rather than sending the user looking for a bad character.
    assert.equal(validate('x'.repeat(101)), 'A model id is at most 100 characters.');
    assert.equal(validate('x'.repeat(100)), undefined);
    for (const good of ['gpt-example-2', '  auto  ', '', '   ']) {
      assert.equal(validate(good), undefined, JSON.stringify(good));
    }
    assert.equal(written(), 2);
    r = await run(send, [OTHER, undefined], 'x&calc');
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 2, 'no message file');
    assert.match(state.errors.pop(), /^The model "x&calc" has characters a shell could act on, so it is not put on a command line and Copilot CLI is not started\./);

    // With the session's Chat here tab mid-reply, a refused model ends nothing: no Wait/Stop question is asked (and
    // Stop It Now would be the answer if it were), the reply runs on, and no message file is written.
    state.config.copilotCommand = process.execPath;
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const panel = state.panels.at(-1);
    state.panelPosts.length = 0;
    await panel.onMessage({ command: 'chatSend', text: 'slow one', permissionMode: 'read' });
    await waitFor(() => spawned.length === 1 && state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy, 'the Chat here turn to start');
    answer = (_m, items) => items.find((i) => i === 'Stop It Now');
    r = await run(send, [OTHER, undefined], 'x&calc');
    answer = undefined;
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 2, 'no message file');
    assert.match(state.errors.pop(), /^The model "x&calc" has characters a shell could act on/);
    assert.deepEqual(warnings, [], 'the chat is not asked to end');
    await new Promise((res) => setTimeout(res, 200));
    assert.ok(alive(spawned[0]), 'the reply runs on');
    assert.equal(state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy, true, 'the tab is still replying');
    // Stop It Now from the tab, so the turn ends as the user would end it.
    await panel.onMessage({ command: 'chatStop' });
    await waitFor(() => !alive(spawned[0]), 'the turn to be stopped', 15000);
    state.config.copilotCommand = 'copilot';

    // Continue in New Session with Tool or Model, to GitHub Copilot CLI: the same three.
    r = await run(cont, ['copilot-cli', 'gpt-example-6.2-sol', undefined]);
    assert.equal(r.ok, true);
    assert.match(r.t.sent, /^copilot --add-dir "[^"]+" --model "gpt-example-6\.2-sol" --name "Continued: /);
    assert.equal(written(), 3, 'the handoff file');
    r = await run(cont, ['copilot-cli', OTHER, undefined], 'gpt-example-2');
    assert.equal(r.ok, true);
    assert.match(r.t.sent, / --model "gpt-example-2" --name "Continued: /);
    assert.equal(typeof boxes[0].validateInput, 'function');
    assert.equal(written(), 4);
    r = await run(cont, ['copilot-cli', OTHER, undefined], 'x&calc');
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 4, 'no handoff file');
    assert.match(state.errors.pop(), /^The model "x&calc" has characters a shell could act on/);

    // A session whose folder is gone: the refusal comes first, so there is no folder warning and its log is not read.
    reads.length = 0;
    warnings.length = 0;
    r = await run(() => state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `copilot-cli:${GONE}` }), ['copilot-cli', OTHER, undefined], 'x&calc');
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 4, 'no handoff file');
    assert.match(state.errors.pop(), /^The model "x&calc" has characters a shell could act on/);
    assert.deepEqual(warnings, [], 'no folder warning');
    assert.deepEqual(reads.filter((f) => f.includes(GONE)), [], 'the log is not read');

    // A session whose own model has shell syntax: that model is not offered, so only Default and Other model are.
    r = await run(() => send({ sessionKey: `copilot-cli:${ODD}` }), ['(no such row, so the step is cancelled)']);
    assert.equal(r.ok, false, 'cancelled at the model step');
    assert.deepEqual(shown[0].map((i) => i.value), [undefined, OTHER]);

    // Claude Code: its box has no check, and the model is an argument (never typed into a shell), as before.
    r = await run(() => state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${CLAUDE_ID}` }), ['claude', OTHER, undefined, undefined], 'x&calc');
    assert.equal(r.ok, true);
    assert.equal(boxes[0].validateInput, undefined);
    assert.equal(r.t.sent, undefined, 'argv, never sendText');
    assert.deepEqual(r.t.shellArgs.slice(0, 2), ['--model', 'x&calc']);
    assert.deepEqual(state.errors, []);

    // SA-388: Copilot CLI's effort step offers its own levels, and the one picked goes on the command line.
    r = await run(send, ['gpt-example-6.2-sol', 'minimal']);
    assert.equal(r.ok, true);
    assert.deepEqual(shown[1].map((i) => i.value), [undefined, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.match(r.t.sent, / --model "gpt-example-6\.2-sol" --reasoning-effort minimal -i "/);
    r = await run(cont, ['copilot-cli', OTHER, 'none'], 'gpt-example-2');
    assert.equal(r.ok, true);
    assert.match(r.t.sent, / --model "gpt-example-2" --reasoning-effort none --name "Continued: /);
    // Auto, typed in any case, refuses every level: there is no effort step, and no --reasoning-effort.
    r = await run(send, [OTHER, undefined], ' Auto ');
    assert.equal(r.ok, true);
    assert.equal(shown.length, 2, 'no effort step for Auto, only the model and the agent (SA-676)');
    assert.ok(!shown[1].some((i) => i.value === 'high'));
    assert.match(r.t.sent, / --model "Auto" -i "/);
    assert.doesNotMatch(r.t.sent, /--reasoning-effort/);
    r = await run(cont, ['copilot-cli', OTHER, undefined], 'auto');
    assert.equal(r.ok, true);
    assert.equal(shown.length, 3, 'the tool, model and agent steps only');
    assert.match(r.t.sent, / --model "auto" --name "Continued: /);
    assert.doesNotMatch(r.t.sent, /--reasoning-effort/);
    // SA-541: one word with a bracket is typed with quotes that PowerShell and Git Bash drop again before a .cmd script
    // gets it, and cmd acts on it there. So on Windows it goes in a file, and elsewhere on the line as before.
    const word = 'x)else,rem';
    const files = written();
    r = await run(() => state.commands['claudeSessions.sendMessage'](session, word, 'copilot-cli', 'same', true), [undefined, undefined]);
    assert.equal(r.ok, true);
    if (process.platform === 'win32') {
      assert.equal(written(), files + 1, 'the message file');
      assert.ok(!r.t.sent.includes(word), r.t.sent);
      const file = / -i "My next message is in (.+?\.md)\. Read it and do what it asks\."$/.exec(r.t.sent);
      assert.ok(file, r.t.sent);
      assert.equal(fs.readFileSync(file[1], 'utf8'), word);
    } else {
      assert.equal(written(), files, 'no message file');
      assert.equal(r.t.sent, `copilot --resume ${ID} -i "${word}"`);
    }
    // Claude Code keeps its own levels.
    r = await run(() => state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${CLAUDE_ID}` }), ['claude', undefined, undefined, undefined]);
    assert.deepEqual(shown[2].map((i) => i.value), [undefined, 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(state.errors, []);
  } finally {
    restore();
    cp.spawn = realSpawn;
    fsp.readFile = realReadFile;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("Copilot CLI agents: the personal ones are of the terminal's COPILOT_HOME, or else its home folder, on both routes and when resuming, and are left out when that can't be told (SA-676)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-home-'));
  const [repo, copilotDir, own, terminal, home, away, tmp] = ['repo', 'copilot', 'own', 'terminal', 'home', 'away', 'tmp'].map((d) => path.join(root, d));
  const ID = 'c676c676-5555-4666-8777-d88899990000';
  const homeVariable = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const saved = { COPILOT_HOME: process.env.COPILOT_HOME, [homeVariable]: process.env[homeVariable] };
  let undoTmp;
  Object.assign(process.env, { COPILOT_HOME: own, [homeVariable]: home });
  try {
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(tmp);
    for (const [dir, name] of [[own, 'vscode-one'], [terminal, 'terminal-one'], [path.join(own, 'sub'), 'sub-one'], [path.join(home, '.copilot'), 'home-one'], [path.join(away, '.copilot'), 'away-one'], [path.join(root, '.github'), 'above-one'], [path.join(repo, '.github'), 'project-one']]) {
      fs.mkdirSync(path.join(dir, 'agents'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'agents', `${name}.md`), '---\ndescription: d\n---\nBody.\n');
    }
    const dir = path.join(copilotDir, 'session-state', ID);
    const t0 = new Date(Date.now() - 600_000).toISOString();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Copilot home check"\n`);
    const records = [
      { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
      { type: 'user.message', data: { content: 'Start the home check' }, id: 'e-2', timestamp: t0 },
      { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
    ];
    fs.writeFileSync(path.join(dir, 'events.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: 'copilot' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    undoTmp = useTmpDir(tmp);
    // VS Code's terminal settings, by the part after `terminal.integrated.`; each is read for this platform.
    let settings = {};
    const { getConfiguration } = vscode.workspace;
    vscode.workspace.getConfiguration = (section, ...rest) =>
      String(section).startsWith('terminal.integrated.') ? { get: () => settings[section.slice('terminal.integrated.'.length)] } : getConfiguration(section, ...rest);

    const session = { sessionKey: `copilot-cli:${ID}` };
    const send = (mode) => () => state.commands['claudeSessions.sendMessage'](session, 'Go on', 'copilot-cli', mode, true);
    const routes = {
      'Continue in New Session': [() => state.commands['claudeSessions.continueInNewSessionWithModel'](session), ['copilot-cli', undefined, undefined]],
      'Send to a new session': [send('handoff'), [undefined, undefined]],
      'Send to this session': [send('same'), [undefined, undefined]],
    };
    const profile = (env) => ({ defaultProfile: 'Mine', profiles: { Mine: { path: 'sh', env } } });
    const unknown = "Your personal agents aren't listed: can't tell which folder the terminal has them in";
    for (const [what, set, personal] of [
      ['no setting', {}, 'vscode-one'],
      ['a folder of its own', { env: { COPILOT_HOME: terminal } }, 'terminal-one'],
      ['a variable', { env: { COPILOT_HOME: '${env:COPILOT_HOME}/sub' } }, 'sub-one'],
      ['taken away', { env: { COPILOT_HOME: null } }, 'home-one'],
      ["the default profile's", { env: { COPILOT_HOME: own }, ...profile({ COPILOT_HOME: terminal }) }, 'terminal-one'],
      ['a variable only VS Code knows', { env: { COPILOT_HOME: '${workspaceFolder}/x' } }, undefined],
      ['one of the profiles, and no default', { profiles: profile({ COPILOT_HOME: terminal }).profiles }, undefined],
      ['a home folder of its own', { env: { COPILOT_HOME: null, [homeVariable]: away } }, 'away-one'],
      ['a home folder only VS Code knows', { env: { COPILOT_HOME: null, [homeVariable]: '${userHome}' } }, undefined],
      ['no home folder', { env: { COPILOT_HOME: null, [homeVariable]: null } }, undefined],
      ['a home folder of its own that COPILOT_HOME goes before', { env: { COPILOT_HOME: terminal, [homeVariable]: away } }, 'terminal-one'],
    ]) {
      settings = set;
      for (const [route, [start, answers]] of Object.entries(routes)) {
        const about = `${route}, ${what}`;
        const picks = [...answers, personal ?? '\0other-agent'];
        let step;
        let box;
        state.pick = (items, options) => {
          step = { items, ...options };
          const value = picks.shift();
          return items.find((i) => i.value === value);
        };
        state.input = (options) => ((box = options), 'typed-one');
        assert.equal(await start(), true, about);
        const t = state.terminals.at(-1);
        t.terminal.exitStatus = { code: 0 };
        assert.deepEqual(step.items.slice(1, -1).map((i) => i.value), [...(personal ? [personal] : []), 'project-one'], about);
        assert.match(t.sent, new RegExp(` --agent "${personal ?? 'typed-one'}" `), about);
        if (personal) {
          assert.match(step.placeHolder, /^GitHub Copilot CLI agent for /, about);
        } else {
          assert.equal(step.placeHolder, unknown, about);
          assert.match(box.validateInput('typed-one').message, /^No agent "typed-one" was found here, and your personal agents couldn't be looked up\. /, about);
          assert.equal(box.validateInput('project-one'), undefined, about);
        }
      }
    }
    // Outside a repository Copilot CLI looks in the parents up to the terminal's home folder. It is the session's own folder
    // here, or not known; the folder above has an agent, and is not to be looked in.
    fs.rmdirSync(path.join(repo, '.git'));
    for (const value of [repo, '${userHome}']) {
      settings = { env: { COPILOT_HOME: terminal, [homeVariable]: value } };
      const picks = ['copilot-cli', undefined, undefined, undefined];
      let step;
      state.pick = (items) => {
        step = items;
        const pick = picks.shift();
        return items.find((i) => i.value === pick);
      };
      assert.equal(await routes['Continue in New Session'][0](), true, value);
      state.terminals.at(-1).terminal.exitStatus = { code: 0 };
      assert.deepEqual(step.slice(1, -1).map((i) => i.value), ['terminal-one', 'project-one'], value);
    }
    assert.deepEqual(state.errors, []);
  } finally {
    undoTmp?.();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Copilot CLI agents: an agent step on both routes and when resuming, typed as --agent, and refused before anything starts when a shell could act on it (SA-676)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-agents-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const projectsDir = path.join(root, 'claude');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  const ID = 'c676c676-1111-4222-8333-944455556666';
  const GONE = 'c676c676-3333-4444-8555-b66677778888';
  const CLAUDE_ID = 'aaaa-6760';
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  const reads = [];
  fsp.readFile = (file, ...rest) => (reads.push(String(file)), realReadFile(file, ...rest));
  const saved = { COPILOT_HOME: process.env.COPILOT_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  let undoTmp;
  process.env.COPILOT_HOME = path.join(root, 'copilot-home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  const agent = (dir, name, front = 'description: Does a job.') => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), `---\n${front}\n---\nBody.\n`);
  };
  try {
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(tmp);
    fs.mkdirSync(bin);
    agent(path.join(repo, '.github', 'agents'), 'docs.agent.md', 'name: Docs Writer\ndescription: Writes the docs.');
    agent(path.join(repo, '.github', 'agents'), 'two words.md');
    agent(path.join(repo, '.github', 'agents'), 'quiet.md', 'description: Not offered.\nuser-invocable: false');
    agent(path.join(repo, '.github', 'agents'), 'a&calc.md');
    agent(path.join(repo, '.github', 'agents'), 'broken.md', 'description: Use when: broken');
    agent(path.join(repo, '.claude', 'agents'), 'reviewer.md', 'name: reviewer\ndescription: Reviews a diff.\ntools: Read, Bash');
    // Written for both tools, as Add Agents does (SA-881).
    agent(path.join(repo, '.claude', 'agents'), 'worker.md', 'name: worker\ndescription: Does an item.\ntools: Read, Bash, mcp__vault__*, shell, vault/get_item');
    agent(path.join(process.env.COPILOT_HOME, 'agents'), 'mine.md');
    agent(path.join(process.env.CLAUDE_CONFIG_DIR, 'agents'), 'claude-only.md', 'name: claude-only');
    const t0 = new Date(Date.now() - 600_000).toISOString();
    for (const id of [ID, GONE]) {
      const dir = path.join(copilotDir, 'session-state', id);
      const cwd = id === GONE ? path.join(root, 'gone') : repo;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\nsummary: "Copilot agents ${id.slice(-4)}"\n`);
      fs.writeFileSync(
        path.join(dir, 'events.jsonl'),
        [
          { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd } }, id: 'e-1', timestamp: t0 },
          { type: 'user.message', data: { content: 'Start the agent check' }, id: 'e-2', timestamp: t0 },
          { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
    }
    writeSession(path.join(projectsDir, 'repo'), CLAUDE_ID, [{ type: 'user', message: { content: 'A Claude Code session' }, cwd: repo, timestamp: t0 }]);
    const state = {
      projectsDir,
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: 'copilot' },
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
    undoTmp = useTmpDir(tmp);
    const written = () => {
      const dir = path.join(tmp, 'claude-sessions-handoffs');
      return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
    };
    const OTHER = '\0other-agent';
    let shown;
    let boxes;
    const run = async (start, picks, typed) => {
      shown = [];
      boxes = [];
      const answers = [...picks];
      state.pick = (items, options) => {
        shown.push({ items, ...options });
        const value = answers.shift();
        return items.find((i) => i.value === value);
      };
      state.input = (options) => (boxes.push(options), typed);
      const before = state.terminals.length;
      const ok = await start();
      const t = state.terminals.length > before ? state.terminals.at(-1) : undefined;
      if (t) {
        t.terminal.exitStatus = { code: 0 };
      }
      return { ok, t };
    };
    const session = (id = ID) => ({ sessionKey: `copilot-cli:${id}` });
    const send = (mode, s = session()) => state.commands['claudeSessions.sendMessage'](s, 'Say "next"', 'copilot-cli', mode, true);
    const cont = (s = session()) => state.commands['claudeSessions.continueInNewSessionWithModel'](s);
    const CLAUDE_ROW = '.claude/agents · written for Claude Code, some tools may not work';
    const rows = [
      ['mine', 'personal agent', 'Does a job.'],
      ['docs', '.github/agents', 'Docs Writer · Writes the docs.'],
      ['two words', '.github/agents', 'Does a job.'],
      ['reviewer', CLAUDE_ROW, 'Reviews a diff.'],
      ['worker', '.claude/agents', 'Does an item.'],
    ];
    const listed = () => shown.at(-1).items.map((i) => [i.value, i.description, i.detail]);

    // Continue in New Session with Tool or Model. Hidden, broken and unsafe ones, and Claude Code's own user agents, are not offered.
    let r = await run(cont, ['copilot-cli', undefined, 'low', 'reviewer']);
    assert.equal(r.ok, true);
    assert.deepEqual(shown.map((s) => s.title), ['Continue in New Session: tool', 'Continue in New Session (1/3): model', 'Continue in New Session (2/3): effort', 'Continue in New Session (3/3): agent']);
    assert.match(shown[3].items[0].label, /Default \(no agent\)$/);
    assert.deepEqual(listed().slice(1, -1), rows);
    assert.deepEqual(listed().at(-1).slice(0, 2), [OTHER, 'any agent Copilot CLI knows, as for copilot --agent']);
    assert.equal(shown[3].placeHolder, 'GitHub Copilot CLI agent for the new session (copilot --agent)');
    assert.match(r.t.sent, /^copilot --add-dir "[^"]+" --reasoning-effort low --agent "reviewer" --name "Continued: [^"]+" -i "/);
    r = await run(cont, ['copilot-cli', undefined, undefined, undefined]);
    assert.equal(r.ok, true);
    assert.doesNotMatch(r.t.sent, /--agent/, 'Default passes none');
    // From a Claude Code session too, and with Auto, which has no effort step.
    r = await run(() => cont({ sessionKey: `claude:${CLAUDE_ID}` }), ['copilot-cli', '\0other', 'two words'], 'auto');
    assert.match(r.t.sent, / --model "auto" --agent "two words" --name "/);
    // Cancelled at the agent step: nothing starts.
    r = await run(cont, ['copilot-cli', undefined, undefined, '(no such row)']);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(shown.length, 4);

    // Send with a model and effort into a new session.
    r = await run(() => send('handoff'), [undefined, undefined, 'mine']);
    assert.deepEqual(shown.map((s) => s.title), ['Send (1/3): model', 'Send (2/3): effort', 'Send (3/3): agent']);
    assert.match(r.t.sent, /^copilot --add-dir "[^"]+" --agent "mine" --name "Continued: /);

    // Into this same session: the first row keeps what the session has, by passing nothing.
    r = await run(() => send('same'), [undefined, undefined, undefined]);
    assert.match(shown[2].items[0].label, /Keep the session's agent$/);
    assert.deepEqual(listed().slice(1, -1), rows);
    assert.equal(shown[2].placeHolder, 'GitHub Copilot CLI agent for this session (copilot --agent)');
    assert.match(r.t.sent, new RegExp(`^copilot --resume ${ID} --add-dir "[^"]+" -i "`));
    r = await run(() => send('same'), [undefined, 'high', 'docs']);
    assert.match(r.t.sent, new RegExp(`^copilot --resume ${ID} --add-dir "[^"]+" --reasoning-effort high --agent "docs" -i "`));

    // A typed name. The box refuses what cannot be typed into a shell, and warns of a name that isn't found here.
    r = await run(cont, ['copilot-cli', undefined, undefined, OTHER], '  plugin:helper ');
    assert.match(r.t.sent, / --agent "plugin:helper" --name "/);
    const { validateInput, prompt } = boxes[0];
    assert.equal(prompt, 'Agent name, as for copilot --agent');
    for (const fine of ['', '  ', 'docs', ' reviewer ', 'Docs Writer']) {
      assert.equal(validateInput(fine), undefined, JSON.stringify(fine));
    }
    assert.deepEqual(validateInput('plugin:helper'), {
      message: 'No agent "plugin:helper" was found here. If Copilot CLI doesn\'t know the name either, it goes ahead without an agent.',
      severity: vscode.InputBoxValidationSeverity.Warning,
    });
    assert.equal(validateInput('Docs').severity, vscode.InputBoxValidationSeverity.Warning, 'ids are case-sensitive');
    assert.deepEqual(validateInput('quiet'), {
      message: '"quiet" is set not to be offered (user-invocable: false), but Copilot CLI starts with it.',
      severity: vscode.InputBoxValidationSeverity.Info,
    });
    for (const bad of ['a&calc', 'a"b', '$(x)', '-x', 'a/b']) {
      assert.match(validateInput(bad), /^An agent's name may only have letters/, bad);
    }

    // Past the box all the same: refused before a file is written, the folder is warned about or a log is read.
    const files = written();
    for (const [tool, start] of [
      [['copilot-cli'], () => cont()],
      [['copilot-cli'], () => cont(session(GONE))],
      [[], () => send('handoff')],
      [[], () => send('same')],
      [[], () => send('same', session(GONE))],
    ]) {
      reads.length = 0;
      warnings.length = 0;
      r = await run(start, [...tool, undefined, undefined, OTHER], 'a&calc');
      assert.equal(r.ok, false);
      assert.equal(r.t, undefined, 'no terminal');
      assert.match(state.errors.pop(), /^The agent "a&calc" is not put on a command line, where a shell could act on it, and Copilot CLI is not started\. An agent's name may only have /);
      assert.deepEqual(warnings, []);
      assert.deepEqual(reads.filter((f) => f.endsWith('events.jsonl')), [], 'no log is read');
    }
    assert.equal(written(), files, 'no file is written');

    // The session's folder is gone: only the user's own agents, and those of the folder the terminal starts in instead.
    vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: repo }, name: 'repo' }];
    r = await run(() => cont(session(GONE)), ['copilot-cli', undefined, undefined, 'docs']);
    assert.match(r.t.sent, / --agent "docs" --name "/);

    // copilot is a script SessionsAI doesn't know: a name with a space is neither offered nor taken (SA-565).
    if (process.platform === 'win32') {
      const own = path.join(bin, 'copilot.cmd');
      fs.writeFileSync(own, '@echo off\r\nset "args=%*"\r\nif defined args echo %args%\r\n');
      state.config.copilotCommand = own;
      r = await run(cont, ['copilot-cli', undefined, undefined, OTHER], 'two words');
      assert.equal(r.ok, false);
      assert.deepEqual(listed().slice(1, -1).map(([v]) => v), ['mine', 'docs', 'reviewer', 'worker']);
      assert.match(boxes[0].validateInput('two words'), /^An agent's name can't have a space here/);
      assert.match(state.errors.pop(), /^The agent "two words" is not put on a command line.* can't have a space here/);
      state.config.copilotCommand = 'copilot';
    }

    // No agents at all: the step still has the default and a typed name.
    fs.rmSync(path.join(repo, '.github'), { recursive: true });
    fs.rmSync(path.join(repo, '.claude'), { recursive: true });
    fs.rmSync(process.env.COPILOT_HOME, { recursive: true });
    r = await run(cont, ['copilot-cli', undefined, undefined, undefined]);
    assert.equal(r.ok, true);
    assert.deepEqual(listed().map(([v]) => v), [undefined, OTHER]);
    assert.equal(shown[3].placeHolder, "No agents found in this project or Copilot CLI's own agents folder");
    assert.deepEqual(state.errors, []);
  } finally {
    undoTmp?.();
    fsp.readFile = realReadFile;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a temp folder with characters a shell acts on is refused before Send (with a message file) or Continue in Copilot CLI types it into a shell; Claude Code is unchanged (SA-366)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-tmp-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const projectsDir = path.join(root, 'claude');
  // A real folder whose name a shell would expand: `$x` in PowerShell and POSIX shells, `%y%` in cmd.
  const tmp = path.join(root, 'tmp$x%y%');
  const ID = 'c366c366-1111-4222-8333-944455556666';
  // A session whose folder is gone: Continue in Copilot CLI would warn about it, and read its log, before the handoff.
  const GONE = 'c366c366-3333-4444-8555-b66677778888';
  const CLAUDE_ID = 'aaaa-3660';
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(standIn, "process.stdin.resume();\nsetInterval(() => {}, 1000);\n");
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.some((a) => String(a).startsWith('--resume='))) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn, ...args], opts);
    spawned.push(child);
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  const reads = [];
  fsp.readFile = (file, ...rest) => (reads.push(String(file)), realReadFile(file, ...rest));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  };
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(tmp);
    const t0 = new Date(Date.now() - 600_000).toISOString();
    for (const id of [ID, GONE]) {
      const dir = path.join(copilotDir, 'session-state', id);
      const cwd = id === GONE ? path.join(root, 'gone') : repo;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${cwd}\nsummary: "Copilot temp ${id.slice(-4)}"\n`);
      const file = path.join(dir, 'events.jsonl');
      fs.writeFileSync(
        file,
        [
          { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd } }, id: 'e-1', timestamp: t0 },
          { type: 'user.message', data: { content: 'Start the temp check' }, id: 'e-2', timestamp: t0 },
          { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      const old = new Date(Date.now() - 600_000);
      fs.utimesSync(file, old, old);
    }
    writeSession(path.join(projectsDir, 'repo'), CLAUDE_ID, [{ type: 'user', message: { content: 'A Claude Code session' }, cwd: repo, timestamp: t0 }]);
    const state = {
      projectsDir,
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: 'copilot' },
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
    let answer;
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), typeof answer === 'function' ? answer(m, items) : answer);
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = tmp;
    assert.equal(os.tmpdir(), tmp, 'the extension sees the unsafe temp folder');
    const handoffs = path.join(tmp, 'claude-sessions-handoffs');
    const written = () => (fs.existsSync(handoffs) ? fs.readdirSync(handoffs).length : 0);
    // Answers each pick by value in turn (undefined is Default); returns what started.
    const run = async (start, picks) => {
      const answers = [...picks];
      state.pick = (items) => {
        const value = answers.shift();
        return items.find((i) => i.value === value);
      };
      const before = state.terminals.length;
      const ok = await start();
      const t = state.terminals.length > before ? state.terminals.at(-1) : undefined;
      if (t) {
        t.terminal.exitStatus = { code: 0 };
      }
      return { ok, t };
    };
    const refusal = /^The temporary folder .+ has "\$", which a shell could act on, so nothing is typed into a terminal and Copilot CLI is not started\. .*TEMP and TMP/;
    const session = { sessionKey: `copilot-cli:${ID}` };
    const send = (text) => state.commands['claudeSessions.sendMessage'](session, text, 'copilot-cli', 'same', true);

    // Send with a message that needs a file (it has a double quote): refused, with no file and no terminal.
    let r = await run(() => send('Say "next"'), [undefined, undefined]);
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 0, 'no message file');
    assert.match(state.errors.pop(), refusal);

    // A short message with `!` (history expansion in bash and zsh) needs a file too, so it is refused the same way (SA-369).
    r = await run(() => send('next please!'), [undefined, undefined]);
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 0, 'no message file');
    assert.match(state.errors.pop(), refusal);

    // A short plain message needs no folder, so the temp folder does not matter.
    r = await run(() => send('next please'), [undefined, undefined]);
    assert.equal(r.ok, true);
    assert.equal(r.t.sent, `copilot --resume ${ID} -i "next please"`);
    assert.equal(written(), 0);
    assert.deepEqual(state.errors, []);

    // With the session's terminal still open, Send puts even a quoted message on the clipboard: no folder is typed, so
    // the temp folder is not checked.
    const copied = [];
    vscode.env.clipboard.writeText = async (text) => copied.push(text);
    assert.equal(await send('next please'), true);
    const live = state.terminals.at(-1).terminal;
    assert.equal(live.exitStatus, undefined, 'the terminal is still open');
    r = await run(() => send('Say "again"'), [undefined, undefined]);
    assert.equal(r.ok, true);
    assert.equal(r.t, undefined, 'no new terminal');
    assert.deepEqual(copied, ['Say "again"']);
    assert.equal(written(), 0, 'no message file');
    assert.deepEqual(state.errors, []);
    // So does one with `!` (SA-369).
    r = await run(() => send('again!'), [undefined, undefined]);
    assert.equal(r.ok, true);
    assert.equal(r.t, undefined, 'no new terminal');
    assert.deepEqual(copied, ['Say "again"', 'again!']);
    assert.equal(written(), 0, 'no message file');
    assert.deepEqual(state.errors, []);

    // The Chat here tab is mid-reply and the terminal closes while Send asks to stop it: the folder, not checked while
    // the terminal was open, is checked then, so nothing is typed.
    state.config.copilotCommand = process.execPath;
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const panel = state.panels.at(-1);
    const replying = async (n) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text: `slow ${n}`, permissionMode: 'read' });
      await waitFor(() => spawned.length === n && state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy, 'the Chat here turn to start');
    };
    // The tab will not start a turn while the terminal has the session, so the terminal is closed for that, then counted
    // as open again: the state Send sees if the terminal's end has not been reported yet.
    live.exitStatus = { code: 0 };
    await replying(1);
    live.exitStatus = undefined;
    warnings.length = 0;
    answer = (_m, items) => ((live.exitStatus = { code: 0 }), items.find((i) => i === 'Stop It Now'));
    r = await run(() => send('Say "late"'), [undefined, undefined]);
    answer = undefined;
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 0, 'no message file');
    assert.match(state.errors.pop(), refusal);
    assert.equal(warnings.length, 1, 'asked to stop the reply');
    await waitFor(() => !alive(spawned[0]), 'the turn to be stopped', 15000);

    // With the session's Chat here tab mid-reply, the refusal ends nothing: no Wait/Stop question, the reply runs on.
    await replying(2);
    answer = (_m, items) => items.find((i) => i === 'Stop It Now');
    warnings.length = 0;
    r = await run(() => send('x'.repeat(501)), [undefined, undefined]);
    answer = undefined;
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 0, 'no message file');
    assert.match(state.errors.pop(), refusal);
    assert.deepEqual(warnings, [], 'the chat is not asked to end');
    await new Promise((res) => setTimeout(res, 200));
    assert.ok(alive(spawned[1]), 'the reply runs on');
    await panel.onMessage({ command: 'chatStop' });
    await waitFor(() => !alive(spawned[1]), 'the turn to be stopped', 15000);
    state.config.copilotCommand = 'copilot';

    // Continue in New Session with Tool or Model, to GitHub Copilot CLI: refused before the log is read.
    reads.length = 0;
    r = await run(() => state.commands['claudeSessions.continueInNewSessionWithModel'](session), ['copilot-cli', undefined, undefined]);
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.equal(written(), 0, 'no handoff file');
    assert.match(state.errors.pop(), refusal);
    assert.deepEqual(reads.filter((f) => f.includes(ID)), [], 'the log is not read');

    // A session whose folder is gone: the refusal comes first, so there is no folder warning either.
    warnings.length = 0;
    r = await run(() => state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `copilot-cli:${GONE}` }), ['copilot-cli', undefined, undefined]);
    assert.equal(r.ok, false);
    assert.equal(r.t, undefined, 'no terminal');
    assert.match(state.errors.pop(), refusal);
    assert.deepEqual(warnings, [], 'no folder warning');
    assert.deepEqual(reads.filter((f) => f.includes(GONE)), [], 'the log is not read');

    // Claude Code: the handoff and the message are arguments (never typed into a shell), so the temp folder is not checked.
    r = await run(() => state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${CLAUDE_ID}` }), ['claude', undefined, undefined, undefined]);
    assert.equal(r.ok, true);
    assert.equal(r.t.sent, undefined, 'argv, never sendText');
    r = await run(() => state.commands['claudeSessions.sendMessage']({ sessionKey: `claude:${CLAUDE_ID}` }, 'Say "next" for $HOME', 'claude', 'same', true), [undefined, undefined, undefined]);
    assert.equal(r.ok, true);
    assert.equal(r.t.sent, undefined, 'argv, never sendText');
    assert.ok(r.t.shellArgs.includes('Say "next" for $HOME'));
    assert.deepEqual(state.errors, []);

    // With a safe temp folder, a short message with a character off the inline allowlist goes through the file, which
    // carries it unchanged; the shell line names only the folder and the file (SA-369).
    const safeTmp = path.join(root, 'safe-tmp');
    fs.mkdirSync(safeTmp);
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = safeTmp;
    for (const message of ['next please!', 'fix&calc', 'C:\\temp\\']) {
      r = await run(() => send(message), [undefined, undefined]);
      assert.equal(r.ok, true, message);
      const line = r.t.sent;
      const [, dir] = /--add-dir "([^"]+)"/.exec(line);
      const [, file] = /-i "My next message is in (.+?\.md)\. Read it and do what it asks\."$/.exec(line);
      assert.ok(file.startsWith(dir), message);
      assert.ok(dir.startsWith(safeTmp), message);
      assert.equal(fs.readFileSync(file, 'utf8'), message);
      assert.ok(!line.includes(message), `${message} is not on the shell line`);
    }
    assert.deepEqual(state.errors, []);
  } finally {
    restore();
    cp.spawn = realSpawn;
    fsp.readFile = realReadFile;
    await stopStandInsAndRemove(root, spawned);
  }
});

// The early check above returns before the launch, so no run can reach a Copilot CLI target without a folder. This
// reads the source instead: a missing folder must stop the Copilot target, never fall through to the Claude Code launch.
test('Continue in Copilot CLI without a checked folder returns false rather than falling through to Claude Code (SA-366)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'extension.ts'), 'utf8').replace(/\r\n/g, '\n');
  const start = src.indexOf('const continueInNewSession = async (');
  assert.ok(start >= 0, 'continueInNewSession is in src/extension.ts');
  const body = src.slice(start, src.indexOf('\n  };\n', start));
  const launch = body.search(/await claudeTerminal\(\s*command\b/);
  assert.ok(launch >= 0, 'the Claude Code launch is in continueInNewSession');
  assert.doesNotMatch(body, /target === 'copilot-cli' && copilotDir/, 'the Copilot dispatch does not depend on the folder, so it cannot be skipped');
  const dispatch = /if \(target === 'copilot-cli'\) \{\s*(?:\/\/[^\n]*\s*)*if \(!copilot \|\| !copilotDir\) \{\s*return false;\s*\}\s*return continueInCopilot\(/.exec(body);
  assert.ok(dispatch, 'a Copilot CLI target with no folder returns false before continueInCopilot');
  assert.ok(dispatch.index < launch, 'and before the Claude Code launch');
});

const escapeRegExp = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

test('Send to a terminal for a Copilot CLI session types --additional-mcp-config "@<file>" first, then --resume (SA-449)', async () => {
  const f = vaultFlagFixture('claude-sessions-copilot-vault-send-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  try {
    const { vscode } = await activateWithSidebar(f.state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const session = { sessionKey: `copilot-cli:${f.ID}` };
    const send = async (text, pickModel, picks = []) => {
      const answers = [...picks];
      f.state.pick = (items) => {
        const value = answers.shift();
        return items.find((i) => i.value === value);
      };
      const before = f.state.terminals.length;
      assert.equal(await f.state.commands['claudeSessions.sendMessage'](session, text, 'copilot-cli', 'same', pickModel), true);
      assert.equal(f.state.terminals.length, before + 1, 'a new terminal');
      const t = f.state.terminals.at(-1);
      // Ended, so the next Send opens a new terminal rather than typing into this one.
      t.terminal.exitStatus = { code: 0 };
      return t;
    };

    // A short plain message: the flag, then --resume, then the message.
    let t = await send('next step', false);
    const file = f.configFile();
    assert.ok(file, 'the config file is written under global storage');
    assert.equal(t.sent, `copilot --additional-mcp-config "@${file}" --resume ${f.ID} -i "next step"`);
    assert.equal(t.shellArgs, undefined, 'typed into the shell');
    const entry = JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers['agent-vault'];
    assert.equal(entry.type, 'stdio');
    assert.equal(entry.env.VAULT_DIR, f.state.config['agentVault.folder']);

    // A message that goes through a file, with a model and a level picked: the flag still comes first, before --resume,
    // --add-dir, --model and --reasoning-effort (Copilot CLI's --allow-tool and friends are variadic).
    // Other model, typed in its box.
    f.state.input = () => 'gpt-example-6.2-sol';
    t = await send('Say "next"', true, ['\0other', 'low']);
    assert.match(t.sent, new RegExp(`^copilot --additional-mcp-config "@${escapeRegExp(file)}" --resume ${f.ID} --add-dir "[^"]+" --model "gpt-example-6\\.2-sol" --reasoning-effort low -i "`));
    assert.equal((t.sent.match(/--additional-mcp-config/g) ?? []).length, 1, 'once');

    // Turned off: the plain line, with no flag.
    f.state.config['agentVault.giveToSessions'] = false;
    t = await send('plain again', false);
    assert.equal(t.sent, `copilot --resume ${f.ID} -i "plain again"`);
    assert.deepEqual(warnings, []);
    assert.deepEqual(f.state.errors, []);
  } finally {
    // However the test ended: a vault host left open keeps this file's process running (SA-494).
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a config file path a shell could act on drops --additional-mcp-config: Chat here through a .cmd shim, Resume, Send, Continue in terminal and Continue in Copilot CLI; said once (SA-449)', async () => {
  // `&` chains a command in cmd.exe, and unsafeShellPath refuses it on every platform.
  const f = vaultFlagFixture('claude-sessions-copilot-vault-unsafe-', 'storage&x');
  const undoTmp = useTmpDir(f.tmp);
  // A Chat here process exits at once, before any handshake: only its command line matters here.
  const exitAtOnce = path.join(f.root, 'exit.js');
  fs.writeFileSync(exitAtOnce, 'process.exit(1);\n');
  // On Windows, an npm-style shim: Chat here runs it through cmd.exe (shell: true), so its path must pass unsafeShellPath.
  const shim = path.join(f.root, 'bin', 'copilot.cmd');
  fs.mkdirSync(path.dirname(shim));
  fs.writeFileSync(shim, '@exit /b 1\r\n');
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const chats = [];
  cp.spawn = (exe, args, opts) => {
    const copilot = exe === process.execPath || exe === `"${shim}"`;
    const chat = Array.isArray(args) && (args.includes('--headless') || args.some((a) => String(a).startsWith('--resume=')));
    if (!copilot || !chat) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [exitAtOnce], { ...opts, shell: false });
    chats.push({ exe, args, shell: !!opts?.shell, child });
    return child;
  };
  const unsafeWarnings = (warnings) => warnings.filter((m) => /config file's path, .* has "&", which a shell could act on/.test(m));
  try {
    f.state.config.copilotCommand = process.execPath;
    const { vscode } = await activateWithSidebar(f.state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);

    // Chat here with Copilot CLI as an executable: no shell, so the path is one argument whatever it holds, and the flag
    // is given, unquoted, first.
    await f.state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${f.CHAT_ID}` });
    const panel = f.state.panels.at(-1);
    const chatSend = async (text) => {
      const before = chats.length;
      f.state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode: 'read' });
      await waitFor(() => chats.length > before, 'a Chat here process');
      await waitFor(() => chats.every((c) => c.child.exitCode !== null || c.child.signalCode !== null), 'the Chat here processes to exit');
      await waitFor(() => f.state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy === false, 'the turn to end');
      return chats.slice(before);
    };
    let started = await chatSend('hello');
    const file = f.configFile();
    assert.ok(file, 'the config file is written');
    assert.ok(file.includes('&'), 'under a path with "&"');
    for (const c of started) {
      assert.equal(c.shell, false);
      assert.deepEqual(c.args.slice(0, 2), ['--additional-mcp-config', `@${file}`], c.args.join(' '));
    }
    assert.deepEqual(unsafeWarnings(warnings), [], 'nothing refused without a shell');

    if (process.platform === 'win32') {
      // Through the .cmd shim: cmd.exe would act on "&", so no flag at all, and the rest of the command line as before.
      f.state.config.copilotCommand = shim;
      started = await chatSend('again');
      assert.ok(started.length > 0);
      for (const c of started) {
        assert.equal(c.exe, `"${shim}"`);
        assert.equal(c.shell, true);
        assert.ok(!c.args.includes('--additional-mcp-config'), c.args.join(' '));
        assert.ok(!c.args.some((a) => String(a).includes(file)), 'the path is on no argument');
      }
      assert.equal(unsafeWarnings(warnings).length, 1, 'the refusal is said');
    }

    // The terminal paths: each gets its plain command line, with no flag and no path.
    f.state.config.copilotCommand = 'copilot';
    const newTerminal = async (run) => {
      const before = f.state.terminals.length;
      assert.ok(await run(), 'started');
      assert.equal(f.state.terminals.length, before + 1, 'a new terminal');
      const t = f.state.terminals.at(-1);
      t.terminal.exitStatus = { code: 0 };
      const line = t.sent ?? t.shellArgs.join(' ');
      assert.doesNotMatch(line, /--additional-mcp-config|--mcp-config/);
      assert.equal(t.env, undefined, 'and with no server it is told of no rules (SA-523)');
      assert.ok(!line.includes(file), 'the path is not on the command line');
      return t;
    };
    const session = { sessionKey: `copilot-cli:${f.ID}` };
    // Resume (sidebar).
    let t = await newTerminal(() => f.state.commands['claudeSessions.resume'](session));
    assert.equal(t.sent, `copilot --resume ${f.ID}`);
    // Send to a terminal.
    t = await newTerminal(() => f.state.commands['claudeSessions.sendMessage'](session, 'next step', 'copilot-cli', 'same', false));
    assert.equal(t.sent, `copilot --resume ${f.ID} -i "next step"`);
    // Continue in New Session, to GitHub Copilot CLI: no flag, and no --session-id, which is there only to record it.
    const answers = ['copilot-cli', undefined, undefined];
    f.state.pick = (items) => {
      const value = answers.shift();
      return items.find((i) => i.value === value);
    };
    t = await newTerminal(() => f.state.commands['claudeSessions.continueInNewSessionWithModel'](session));
    assert.match(t.sent, /^copilot --add-dir "[^"]+" --name "Continued: /);
    assert.doesNotMatch(t.sent, /--session-id/);
    // Continue in terminal, from the Chat here tab's ⌃ menu: Copilot CLI is the terminal's own process, which may be a
    // .cmd shim, so the same check.
    f.state.config.copilotCommand = process.execPath;
    t = await newTerminal(async () => (await panel.onMessage({ command: 'chatToTerminal' }), true));
    assert.equal(t.shellPath, process.execPath);
    assert.deepEqual(t.shellArgs, ['--resume', f.CHAT_ID]);
    // Claude Code's Resume types its line too (SA-430): plain as well.
    t = await newTerminal(() => f.state.commands['claudeSessions.resume']({ sessionKey: `claude:${f.CLAUDE_ID}` }));
    assert.match(t.sent, new RegExp(`^claude .*--resume ${f.CLAUDE_ID}`));

    // Said once in the window, naming the path and the character, however many starts it refused.
    const said = unsafeWarnings(warnings);
    assert.equal(said.length, 1, warnings.join('\n'));
    assert.ok(said[0].includes(file));
    assert.deepEqual(f.state.errors, []);
  } finally {
    // However the test ended: a vault host left open keeps this file's process running (SA-494).
    await deactivateBundle();
    cp.spawn = realSpawn;
    undoTmp();
    await stopStandInsAndRemove(f.root, chats.map((c) => c.child));
  }
});

test("Copilot CLI processes given the agent vault server are pointed at its rules, after the user's own instructions folders; nothing else is (SA-523)", async () => {
  const NAME = 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS';
  const f = vaultFlagFixture('claude-sessions-copilot-vault-rules-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const saved = process.env[NAME];
  process.env[NAME] = '/from-vscode';
  const exitAtOnce = path.join(f.root, 'exit.js');
  fs.writeFileSync(exitAtOnce, 'process.exit(1);\n');
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const chats = [];
  cp.spawn = (exe, args, opts) => {
    const chat = exe === process.execPath && Array.isArray(args) && (args.includes('--headless') || args.some((a) => String(a).startsWith('--resume=')));
    if (!chat) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [exitAtOnce], opts);
    chats.push({ args, env: opts.env, child });
    return child;
  };
  try {
    const { config, commands } = f.state;
    config.copilotCommand = process.execPath;
    const { vscode } = await activateWithSidebar(f.state);
    const copied = [];
    vscode.env.clipboard.writeText = async (t) => copied.push(t);
    const dir = path.join(f.storage, 'copilot-instructions');
    const written = path.join(dir, '.github', 'instructions', 'agent-vault.instructions.md');

    // Chat here: the runtime, and the process per message it falls back to here, both given the server.
    await commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${f.CHAT_ID}` });
    const panel = f.state.panels.at(-1);
    const chatSend = async (text) => {
      const before = chats.length;
      f.state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text, permissionMode: 'read' });
      await waitFor(() => chats.length > before, 'a Chat here process');
      await waitFor(() => chats.every((c) => c.child.exitCode !== null || c.child.signalCode !== null), 'the Chat here processes to exit');
      await waitFor(() => f.state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy === false, 'the turn to end');
      return chats.slice(before);
    };
    for (const c of await chatSend('hello')) {
      assert.equal(c.args[0], '--additional-mcp-config');
      assert.equal(c.env[NAME], `/from-vscode,${dir}`);
      const rest = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => k !== NAME));
      assert.deepEqual(rest(c.env), rest(process.env), 'the rest of the environment is inherited');
    }
    assert.match(fs.readFileSync(written, 'utf8'), /vault_get_protocol/);
    // The next process, with the switch off, gets no server and isn't told.
    config['agentVault.giveToSessions'] = false;
    for (const c of await chatSend('again')) {
      assert.ok(!c.args.includes('--additional-mcp-config'));
      assert.equal(c.env, undefined, 'the environment as it is');
    }
    config['agentVault.giveToSessions'] = true;

    // The terminals. Their variables win over the user's terminal setting, so its value is what ours goes after.
    const setting = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
    const session = { sessionKey: `copilot-cli:${f.ID}` };
    const newTerminal = async (run) => {
      const before = f.state.terminals.length;
      assert.ok(await run(), 'started');
      assert.equal(f.state.terminals.length, before + 1, 'a new terminal');
      const t = f.state.terminals.at(-1);
      t.terminal.exitStatus = { code: 0 };
      return t;
    };
    const starts = {
      Resume: () => newTerminal(() => commands['claudeSessions.resume'](session)),
      Send: () => newTerminal(() => commands['claudeSessions.sendMessage'](session, 'next step', 'copilot-cli', 'same', false)),
      'Continue in New Session': () => {
        const answers = ['copilot-cli', undefined, undefined];
        f.state.pick = (items) => {
          const value = answers.shift();
          return items.find((i) => i.value === value);
        };
        return newTerminal(() => commands['claudeSessions.continueInNewSessionWithModel'](session));
      },
      'Continue in terminal': async () => {
        config.copilotCommand = process.execPath;
        try {
          return await newTerminal(async () => (await panel.onMessage({ command: 'chatToTerminal' }), true));
        } finally {
          config.copilotCommand = 'copilot';
        }
      },
    };
    config.copilotCommand = 'copilot';
    for (const [name, start] of Object.entries(starts)) {
      delete config[setting];
      assert.deepEqual((await start()).env, { [NAME]: `/from-vscode,${dir}` }, name);
      config[setting] = { [NAME]: '/from-the-setting' };
      assert.deepEqual((await start()).env, { [NAME]: `/from-the-setting,${dir}` }, name);
    }

    // A Claude Code session hears of the rules from the server itself, and a copied command is the user's own.
    assert.equal((await newTerminal(() => commands['claudeSessions.resume']({ sessionKey: `claude:${f.CLAUDE_ID}` }))).env, undefined);
    await commands['claudeSessions.copyResumeCommand'](session);
    assert.ok(copied.at(-1).includes(`copilot --resume ${f.ID}`) && !copied.at(-1).includes(NAME), copied.at(-1));

    // The switch off: no terminal is told either.
    config['agentVault.giveToSessions'] = false;
    for (const [name, start] of Object.entries(starts)) {
      assert.equal((await start()).env, undefined, name);
    }
    assert.deepEqual(f.state.errors, []);
  } finally {
    await deactivateBundle();
    cp.spawn = realSpawn;
    undoTmp();
    if (saved === undefined) delete process.env[NAME];
    else process.env[NAME] = saved;
    await stopStandInsAndRemove(f.root, chats.map((c) => c.child));
  }
});

test('Claude Code terminals through a .cmd on Windows: npm\'s is left out, another gets only safe text, a file or a refusal (SA-532)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { claudeNewSessionArgs, claudeResumeArgs } = require('../out/agents');
  const { windowsCommandLine } = require('../out/terminalCommand');
  const { handShim, npmExeShim, PACKAGE } = require('./helpers/cmdShims');
  const f = vaultFlagFixture('claude-sessions-cmd-shim-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  const reads = [];
  fsp.readFile = (file, ...rest) => (reads.push(String(file)), realReadFile(file, ...rest));
  try {
    const { state } = f;
    const hand = path.join(f.root, 'hand', 'claude.cmd');
    const npm = path.join(f.root, 'npm', 'claude.cmd');
    const program = path.join(f.root, 'npm', PACKAGE, 'bin', 'claude.exe');
    fs.mkdirSync(path.dirname(hand));
    fs.mkdirSync(path.dirname(program), { recursive: true });
    fs.writeFileSync(hand, handShim(process.execPath, 'stub.js'));
    fs.writeFileSync(npm, npmExeShim(`${PACKAGE}\\bin\\claude.exe`));
    fs.writeFileSync(program, '');
    // Three of the repo's agents, two with a name cmd would act on. What follows the "&" does nothing.
    const agents = path.join(f.repo, '.claude', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'odd.md'), '---\nname: a&rem\ndescription: Synthetic.\n---\n');
    fs.writeFileSync(path.join(agents, 'block.md'), '---\nname: a)else,rem\ndescription: Synthetic.\n---\n');
    fs.writeFileSync(path.join(agents, 'plain.md'), '---\nname: plain\ndescription: Synthetic.\n---\n');
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: f.repo }, name: 'repo' }];
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const session = { sessionKey: `claude:${f.CLAUDE_ID}` };
    const OTHER = '\0other';
    const handoffs = path.join(f.tmp, 'claude-sessions-handoffs');
    const written = () => (fs.existsSync(handoffs) ? fs.readdirSync(handoffs) : []);
    /** Runs `start` with each step answered by its title, and gives what it returned and the terminal it opened. */
    const run = async (start, { agent, model } = {}) => {
      state.pick = (items, options) => {
        const value = /agent$/.test(options.title) ? agent : /model$/.test(options.title) ? (model ? OTHER : undefined) : /effort$/.test(options.title) ? undefined : /folder$/.test(options.title) ? f.repo : 'claude';
        const row = items.find((i) => i.value === value);
        assert.ok(row, `${options.title} has ${value}`);
        return row;
      };
      state.input = () => model;
      const before = state.terminals.length;
      const ok = await start();
      const t = state.terminals.length > before ? state.terminals.at(-1) : undefined;
      if (t) t.terminal.exitStatus = { code: 0 };
      assert.equal(t?.sent, undefined, 'never typed');
      return { ok, t };
    };
    const fresh = () => state.commands['claudeSessions.newClaudeSession']();
    const cont = () => state.commands['claudeSessions.continueInNewSessionWithModel'](session);
    const send = (text) => () => state.commands['claudeSessions.sendMessage'](session, text, 'claude', 'same', true);
    const text = 'Say "x" & rem %TEMP% ^\nand more';

    // npm's shim: the program itself, with everything as it is on one quoted line.
    state.config.claudeCommand = npm;
    const real = fs.realpathSync.native(program);
    let r = await run(fresh, { agent: 'a&rem' });
    const config = f.configFile();
    assert.equal(r.t.shellPath, real);
    const id = /--session-id (\S+)/.exec(r.t.shellArgs)[1];
    assert.equal(r.t.shellArgs, windowsCommandLine(['--mcp-config', config, '--session-id', id, '--agent', 'a&rem']));
    r = await run(send(text), { model: 'x&rem' });
    assert.equal(r.t.shellPath, real);
    assert.equal(r.t.shellArgs, windowsCommandLine(claudeResumeArgs(f.CLAUDE_ID, { model: 'x&rem' }, text, ['--mcp-config', config])));
    r = await run(send('update'));
    assert.equal(r.t.shellPath, real);
    assert.equal(r.t.shellArgs, `${windowsCommandLine(['--mcp-config', config, '--resume', f.CLAUDE_ID])} "update "`);
    r = await run(cont, { agent: 'a&rem' });
    assert.equal(r.t.shellPath, real);
    assert.ok(r.t.shellArgs.includes(' --agent a&rem --name "Continued: A Claude Code session" "I\'m continuing work'), r.t.shellArgs.slice(0, 400));
    assert.deepEqual(written(), [], 'no file');
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.infos, []);

    // Another script: a name or model cmd could act on starts nothing, writes nothing and reads no log.
    state.config.claudeCommand = hand;
    reads.length = 0;
    for (const [start, picks, what, ch = '&'] of [
      [fresh, { agent: 'a&rem' }, 'the agent name, "a&rem"'],
      [fresh, { model: 'x&rem' }, 'the model name, "x&rem"'],
      [fresh, { agent: 'a)else,rem' }, 'the agent name, "a)else,rem"', ')'],
      [cont, { agent: 'a)else,rem' }, 'the agent name, "a)else,rem"', ')'],
      [send(text), { model: 'x)else,rem' }, 'the model name, "x)else,rem"', ')'],
      [cont, { agent: 'a&rem' }, 'the agent name, "a&rem"'],
      [cont, { model: 'x&rem' }, 'the model name, "x&rem"'],
      [send(text), { model: 'x&rem' }, 'the model name, "x&rem"'],
    ]) {
      r = await run(start, picks);
      assert.equal(r.ok, false);
      assert.equal(r.t, undefined, 'no terminal');
      assert.ok(state.errors.pop().includes(`and ${what}, has "${ch}", which the Windows command prompt could act on`));
    }
    assert.deepEqual(written(), []);
    assert.deepEqual(reads.filter((file) => file.includes(f.CLAUDE_ID)), [], 'the log is not read');
    assert.deepEqual(state.infos, []);

    // What it can be given goes on the line; a message that cannot goes in a file, in a folder with nothing else.
    r = await run(fresh, { agent: 'plain' });
    assert.equal(r.t.shellPath, hand);
    assert.deepEqual([...r.t.shellArgs.slice(0, 3), ...r.t.shellArgs.slice(4)], ['--mcp-config', config, '--session-id', '--agent', 'plain']);
    r = await run(send('Go on, please.'));
    assert.deepEqual(r.t.shellArgs, ['--mcp-config', config, '--resume', f.CLAUDE_ID, 'Go on, please.']);
    // A word that is one of Claude Code's own commands gets a space, so that it is not run (SA-586).
    r = await run(send('update'));
    assert.deepEqual(r.t.shellArgs, ['--mcp-config', config, '--resume', f.CLAUDE_ID, 'update ']);
    assert.deepEqual(written(), []);
    assert.deepEqual(state.infos, [], 'nothing to tell');
    const inFile = (args, which) => {
      const dir = args[args.indexOf('--add-dir') + 1];
      assert.equal(path.dirname(dir), handoffs);
      assert.deepEqual(fs.readdirSync(dir), ['message.md']);
      const file = path.join(dir, 'message.md');
      assert.equal(args.at(-1), `My ${which} message is in ${file}. Read it and do what it asks.`);
      const told = state.infos.pop();
      assert.ok(told.includes(file) && told.includes('may read that folder') && told.includes('claudeSessions.claudeCommand'), told);
      return { dir, message: fs.readFileSync(file, 'utf8') };
    };
    r = await run(send(text));
    const sent = inFile(r.t.shellArgs, 'next');
    assert.equal(sent.message, text, 'unchanged');
    assert.deepEqual(r.t.shellArgs.slice(0, -1), ['--mcp-config', config, '--add-dir', sent.dir, '--resume', f.CLAUDE_ID]);
    // One with no space gets no quotes from VS Code, so a bracket is enough.
    r = await run(send('x)else,rem'));
    assert.equal(inFile(r.t.shellArgs, 'next').message, 'x)else,rem');
    r = await run(cont, { agent: 'plain' });
    const handoff = inFile(r.t.shellArgs, 'first');
    assert.match(handoff.message, /^I'm continuing work/);
    assert.notEqual(handoff.dir, sent.dir, 'a folder each');
    const newId = r.t.shellArgs[r.t.shellArgs.indexOf('--session-id') + 1];
    assert.deepEqual(r.t.shellArgs, claudeNewSessionArgs({ agent: 'plain' }, 'Continued: A Claude Code session', r.t.shellArgs.at(-1), ['--mcp-config', config, '--add-dir', handoff.dir], newId));
    assert.equal(written().length, 3);

    // A script only a relative PATH entry finds, from each start's own folder (the second is the PATH's last ";").
    const savedPath = process.env.PATH;
    state.config.claudeCommand = 'claude';
    try {
      for (const [entry, dir] of [['node_modules\\.bin;', 'node_modules\\.bin'], ['', '.']]) {
        const there = path.join(f.repo, dir, 'claude.cmd');
        fs.mkdirSync(path.dirname(there), { recursive: true });
        fs.writeFileSync(there, handShim(process.execPath, 'stub.js'));
        process.env.PATH = `${entry}${f.tmp};`;
        for (const start of [fresh, cont]) {
          r = await run(start, { agent: 'a&rem' });
          assert.equal(r.t, undefined, 'no terminal');
          assert.match(state.errors.pop(), /runs through a script here \(.*claude\.cmd\), and the agent name/i);
        }
        r = await run(send(text));
        assert.equal(r.t.shellPath, 'claude');
        assert.equal(inFile(r.t.shellArgs, 'next').message, text);
        fs.rmSync(there);
      }
    } finally {
      process.env.PATH = savedPath;
      state.config.claudeCommand = hand;
    }

    // A temporary folder cmd could act on: only a message that needs the file is refused.
    const odd = path.join(f.root, 'tmp & rem');
    fs.mkdirSync(odd);
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = odd;
    for (const start of [send(text), cont]) {
      r = await run(start);
      assert.equal(r.ok, false);
      assert.equal(r.t, undefined, 'no terminal');
      assert.match(state.errors.pop(), /the path of the temporary folder, ".*tmp & rem.*", has "&"/);
    }
    assert.deepEqual(fs.readdirSync(odd), []);
    assert.ok((await run(send('Go on, please.'))).t);
    assert.deepEqual(state.errors, []);
    assert.deepEqual(warnings, []);
  } finally {
    fsp.readFile = realReadFile;
    // However the test ended: a vault host left open keeps this file's process running (SA-494).
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("with the session's folder gone, the folder claude is looked up from is the terminal's (SA-532)", { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { handShim } = require('./helpers/cmdShims');
  const { launchFolder } = require('../out/launchFolder');
  const f = vaultFlagFixture('claude-sessions-gone-folder-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const savedPath = process.env.PATH;
  const realHome = os.homedir;
  try {
    const { state } = f;
    state.config['agentVault.giveToSessions'] = false;
    const dir = (...parts) => {
      const d = path.join(f.root, ...parts);
      fs.mkdirSync(d, { recursive: true });
      return d;
    };
    const [first, home, own, none, tools, odd] = [dir('first'), dir('home'), dir('own'), dir('none'), dir('tools'), dir('a&rem,x')];
    fs.writeFileSync(path.join(tools, 'claude.exe'), '');
    fs.writeFileSync(path.join(odd, 'claude.cmd'), handShim(process.execPath, 'stub.js'));
    os.homedir = () => home;
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const folder = { uri: { scheme: 'file', fsPath: first }, name: 'first' };
    vscode.workspace.workspaceFolders = [folder];
    fs.rmSync(f.repo, { recursive: true });
    const session = { sessionKey: `claude:${f.CLAUDE_ID}` };
    const text = 'Say "x" & rem\nand more';
    state.config.continueInNewSessionTarget = 'sameTool';
    await state.commands['claudeSessions.openTranscript'](session);
    const panel = state.panels[0];
    const send = () => state.commands['claudeSessions.sendMessage'](session, text, 'claude', 'same', false);
    const inTerminal = () => panel.onMessage({ command: 'chatToTerminal' });
    const inNew = () => state.commands['claudeSessions.continueInNewSession'](session);
    const run = async (start) => {
      const before = state.terminals.length;
      await start();
      const t = state.terminals.length > before ? state.terminals.at(-1) : undefined;
      if (t) t.terminal.exitStatus = { code: 0 };
      return t;
    };

    // An empty entry first, then a script in a folder cmd would act on: the real path is checked, and nothing starts.
    process.env.PATH = `;${odd}`;
    for (const start of [send, inTerminal, inNew]) {
      assert.equal(await run(start), undefined, 'no terminal');
      assert.match(state.errors.pop(), /the script's path, ".*a&rem,x\\claude\.cmd", has "&"/i);
    }
    assert.deepEqual(warnings, [], 'refused before the folder warning');

    // An empty entry before a real claude.exe: started directly, with the message as it is, in the chosen folder.
    process.env.PATH = `${none};;${tools}`;
    for (const [start, warning] of [[send, /no longer exists .*resuming may fail/], [inTerminal, /no longer exists .*resuming may fail/], [inNew, /no longer exists .*default folder/]]) {
      const t = await run(start);
      assert.equal(t.shellPath, 'claude');
      assert.ok(!t.shellArgs.includes('--add-dir'), 'no file');
      assert.equal(t.cwd, launchFolder(first));
      assert.match(warnings.pop(), warning);
    }
    assert.deepEqual(state.infos, []);

    // The folder the terminal gets is the one the script is found in. terminal.integrated.cwd does not move it: VS Code
    // ignores that setting for an extension's terminal.
    process.env.PATH = `;${tools}`;
    const file = (d) => path.join(d, 'claude.cmd');
    const shim = handShim(process.execPath, 'stub.js');
    for (const [folders, setting, want] of [
      [[folder], undefined, first],
      [[folder], own, first],
      [[], undefined, home],
      [[], own, home],
      [[{ uri: { scheme: 'file', fsPath: f.repo }, name: 'gone' }], undefined, home],
    ]) {
      vscode.workspace.workspaceFolders = folders;
      state.config.cwd = setting;
      fs.writeFileSync(file(want), shim);
      const t = await run(send);
      assert.equal(t.cwd, launchFolder(want), String(setting));
      const told = state.infos.pop();
      assert.ok(told.toLowerCase().includes(`(${file(want)})`.toLowerCase()), told);
      fs.rmSync(file(want));
    }

    // With claude found before any relative entry, VS Code chooses the folder, as before.
    process.env.PATH = `${tools};`;
    vscode.workspace.workspaceFolders = [folder];
    state.config.cwd = undefined;
    for (const start of [send, inTerminal, inNew]) {
      assert.equal((await run(start)).cwd, undefined);
    }
    assert.deepEqual(state.errors, []);
  } finally {
    os.homedir = realHome;
    process.env.PATH = savedPath;
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a message or an agent in double quotes reaches Claude Code as one argument in every terminal start (SA-535)', async () => {
  const { claudeResumeArgs, claudeStartArgs } = require('../out/agents');
  const { windowsCommandLine } = require('../out/terminalCommand');
  const f = vaultFlagFixture('claude-sessions-quoted-', 'storage');
  try {
    const { state } = f;
    state.config['agentVault.giveToSessions'] = false;
    // A name that is on no PATH, so it is started as a program is.
    state.config.claudeCommand = 'demo-claude';
    const agent = '"x --model haiku y"';
    const agents = path.join(f.repo, '.claude', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'quoted.md'), `---\nname: '${agent}'\ndescription: Synthetic.\n---\n`);
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: f.repo }, name: 'repo' }];
    const session = { sessionKey: `claude:${f.CLAUDE_ID}` };
    state.pick = (items, options) => {
      const value = /agent$/.test(options.title) ? agent : /(model|effort)$/.test(options.title) ? undefined : /folder$/.test(options.title) ? f.repo : 'claude';
      const row = items.find((i) => i.value === value);
      assert.ok(row, `${options.title} has ${value}`);
      return row;
    };
    const run = async (command, ...args) => {
      assert.notEqual(await state.commands[`claudeSessions.${command}`](...args), false, command);
      const t = state.terminals.pop();
      t.terminal.exitStatus = { code: 0 };
      assert.equal(t.shellPath, 'demo-claude');
      assert.equal(t.sent, undefined, 'never typed');
      return t.shellArgs;
    };
    // VS Code takes a string on Windows only.
    const given = (args) => (process.platform === 'win32' ? windowsCommandLine(args) : args);
    const text = '"one two" and "three"';
    assert.deepEqual(await run('sendMessage', session, text, 'claude', 'same', false), given(claudeResumeArgs(f.CLAUDE_ID, {}, text)));
    assert.deepEqual(await run('newClaudeSession'), given(claudeStartArgs({ agent })));
    const continued = await run('continueInNewSessionWithModel', session);
    const lead = ['--agent', agent, '--name', 'Continued: A Claude Code session'];
    if (process.platform === 'win32') {
      assert.ok(continued.startsWith(`${windowsCommandLine(lead)} "I'm continuing work`), continued.slice(0, 200));
    } else {
      assert.deepEqual(continued.slice(0, -1), lead);
    }
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Send gives Claude Code a message that starts with a dash after "--", and one word with a space after it (SA-553, SA-586)', async () => {
  const f = vaultFlagFixture('claude-sessions-dash-', 'storage');
  try {
    const { state } = f;
    // A name that is on no PATH, so it is started as a program is.
    state.config.claudeCommand = 'demo-claude';
    await activateWithSidebar(state);
    const session = { sessionKey: `claude:${f.CLAUDE_ID}` };
    const send = async (text) => {
      assert.notEqual(await state.commands['claudeSessions.sendMessage'](session, text, 'claude', 'same', false), false);
      const t = state.terminals.pop();
      t.terminal.exitStatus = { code: 0 };
      assert.equal(t.sent, undefined, 'never typed');
      return t.shellArgs;
    };
    for (const text of ['- fix this', '- one\n- two', '--dangerously-skip-permissions']) {
      const args = await send(text);
      assert.deepEqual(args, ['--mcp-config', f.configFile(), '--resume', f.CLAUDE_ID, '--', text]);
    }
    for (const [text, want] of [['fix - this', 'fix - this'], ['update', 'update '], ['stop', 'stop '], ['/compact', '/compact']]) {
      assert.deepEqual(await send(text), ['--mcp-config', f.configFile(), '--resume', f.CLAUDE_ID, want]);
    }
    assert.deepEqual(state.errors, []);
    assert.deepEqual(state.infos, [], 'no file');
  } finally {
    await deactivateBundle();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a variable in claudeCommand is filled in for a line quoted here, or the start is refused before anything is made (SA-535)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { execFileSync } = require('child_process');
  const f = vaultFlagFixture('claude-sessions-setting-variable-', 'storage');
  try {
    const { state } = f;
    const vault = state.config['agentVault.folder'];
    fs.rmSync(vault, { recursive: true });
    const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
    const svc = new VaultService({ log: () => undefined });
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Say why ${name} is empty' });
    await svc.createItem({ project: 'DEMO', summary: 'A plain thing' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: f.repo, encoding: 'utf8' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'Synthetic');
    Object.assign(state.config, {
      claudeCommand: 'demo-claude --add-dir ${workspaceFolder}',
      'agentVault.giveToSessions': false,
      'agentVault.startWorkerIn': 'terminal',
      'agentVault.projects': { DEMO: { folder: f.repo } },
      'agentVault.workerUsageWarnFiveHour': 0,
      'agentVault.workerUsageWarnWeekly': 0,
    });
    state.pick = (items) => items.find((i) => i.value === undefined) ?? items[0];
    const { vscode } = await activateWithSidebar(state);
    const asked = [];
    vscode.window.showWarningMessage = async (m, ...rest) => {
      asked.push(m);
      return rest.includes('Start Anyway') ? 'Start Anyway' : undefined;
    };
    const folder = (name, p) => ({ uri: { scheme: 'file', fsPath: p }, name });
    vscode.workspace.workspaceFolders = [folder('my code', 'c:\\work\\my code')];
    const session = { sessionKey: `claude:${f.CLAUDE_ID}` };
    const send = (text, mode = 'same') => state.commands['claudeSessions.sendMessage'](session, text, 'claude', mode, false);
    const last = () => {
      const t = state.terminals.pop();
      t.terminal.exitStatus = { code: 0 };
      return t.shellArgs;
    };
    const text = 'Why is ${name} empty?';
    assert.equal(await send(text), true);
    assert.equal(last(), `--add-dir "C:\\work\\my code" --resume ${f.CLAUDE_ID} "Why is "$"{name} empty?"`);

    // With two folders VS Code picks one, and the start cannot tell which.
    vscode.workspace.workspaceFolders = [folder('a', 'c:\\a'), folder('b', 'c:\\b')];
    const why = /^Claude Code was not started\. The claudeSessions\.claudeCommand setting has \$\{workspaceFolder\}\. /;
    assert.equal(await send(text), false);
    // A handoff, whose text is known only after the log is read.
    assert.equal(await send(text, 'handoff'), false);
    assert.equal(state.errors.length, 2);
    for (const e of state.errors.splice(0)) assert.match(e, why);
    const worktrees = () => git('worktree', 'list', '--porcelain').match(/^worktree /gm).length;
    await state.commands['claudeSessions.vault.startWorker']('DEMO-1');
    assert.equal(asked.length, 1, asked.join(' | '));
    assert.match(asked[0], why);
    assert.equal(worktrees(), 1, 'no worktree was made');
    assert.equal(state.terminals.length, 0);

    // Text that needs no quoting here goes in an array, for VS Code to fill in.
    assert.equal(await send('Go on'), true);
    assert.deepEqual(last(), ['--add-dir', '${workspaceFolder}', '--resume', f.CLAUDE_ID, 'Go on']);
    await state.commands['claudeSessions.vault.startWorker']('DEMO-2');
    assert.deepEqual(last().slice(0, 2), ['--add-dir', '${workspaceFolder}']);
    assert.equal(worktrees(), 2);
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('the agent vault server\'s config path is checked before a start makes anything, and the last check is never silent (SA-535)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const f = vaultFlagFixture('claude-sessions-odd-storage-', 'st${x}y');
  try {
    const { state } = f;
    const GIVE = 'agentVault.giveToSessions';
    state.config.claudeCommand = 'demo-claude --add-dir ${file}';
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: f.repo }, name: 'repo' }];
    state.pick = (items, options) => items.find((i) => i.value === (/folder$/.test(options.title) ? f.repo : undefined)) ?? items[0];
    const session = { sessionKey: `claude:${f.CLAUDE_ID}` };
    state.config.continueInNewSessionTarget = 'sameTool';
    await state.commands['claudeSessions.openTranscript'](session);
    const panel = state.panels[0];
    const starts = {
      Send: () => state.commands['claudeSessions.sendMessage'](session, 'Go on', 'claude', 'same', false),
      'Continue in New Session': () => state.commands['claudeSessions.continueInNewSession'](session),
      'New Claude Code Session': () => state.commands['claudeSessions.newClaudeSession'](),
      'Continue in terminal': () => panel.onMessage({ command: 'chatToTerminal' }),
    };
    const why = /^Claude Code was not started\. The claudeSessions\.claudeCommand setting has \$\{file\}\. .* write \$\{env:NAME\} in the setting/;
    const run = async (what) => {
      await starts[what]();
      const t = state.terminals.pop();
      if (t) t.terminal.exitStatus = { code: 0 };
      return t?.shellArgs;
    };
    const made = () => ['mcp', 'agent-vault-sessions'].filter((d) => fs.existsSync(path.join(f.storage, d)));

    for (const what of Object.keys(starts)) {
      assert.equal(await run(what), undefined, what);
      assert.equal(state.errors.length, 1, what);
      assert.match(state.errors.pop(), why, what);
      assert.deepEqual(made(), [], what);
    }

    // With the server off nothing needs quoting: the array, as before. The setting is read last for the server's file.
    let reads = 0;
    let onAt = Infinity;
    Object.defineProperty(state.config, GIVE, { get: () => ++reads >= onAt, configurable: true, enumerable: true });
    for (const what of Object.keys(starts)) {
      reads = 0;
      onAt = Infinity;
      assert.deepEqual((await run(what))?.slice(0, 2), ['--add-dir', '${file}'], what);
      // Turned on after the checks: only claudeShell, the last one, sees the path.
      onAt = reads;
      reads = 0;
      assert.equal(await run(what), undefined, what);
      assert.equal(state.errors.length, 1, what);
      assert.match(state.errors.pop(), why, what);
      assert.deepEqual(made().slice(0, 1), ['mcp'], `${what} got past the checks`);
      await waitFor(() => made().length === 2, 'the record');
      for (const d of made()) fs.rmSync(path.join(f.storage, d), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } finally {
    await deactivateBundle();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a Windows app alias, which cannot be read, starts Claude Code as before (SA-532)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const f = vaultFlagFixture('claude-sessions-alias-', 'storage');
  const realStat = fs.statSync;
  const savedPath = process.env.PATH;
  // As stat answers for a file in Microsoft\WindowsApps, which lstat finds.
  const alias = path.join(f.root, 'WindowsApps', 'demo-shell');
  fs.mkdirSync(path.dirname(alias));
  fs.writeFileSync(`${alias}.exe`, '');
  fs.statSync = (p, ...rest) => {
    if (String(p).toLowerCase() === `${alias}.exe`.toLowerCase()) {
      throw Object.assign(new Error(`EACCES: permission denied, stat '${p}'`), { code: 'EACCES' });
    }
    return realStat(p, ...rest);
  };
  try {
    const { state } = f;
    state.config['agentVault.giveToSessions'] = false;
    // The alias comes first, so a script of that name later on the PATH is not what starts.
    const later = path.join(f.root, 'later');
    fs.mkdirSync(later);
    fs.writeFileSync(path.join(later, 'demo-shell.cmd'), '@rem\r\n');
    process.env.PATH = `${path.dirname(alias)};${later}`;
    await activateWithSidebar(state);
    for (const [setting, start] of [
      ['demo-shell -Command claude', ['demo-shell', '-Command', 'claude']],
      [`${alias}.exe`, [`${alias}.exe`]],
    ]) {
      state.config.claudeCommand = setting;
      const ok = await state.commands['claudeSessions.sendMessage']({ sessionKey: `claude:${f.CLAUDE_ID}` }, 'Go "on" & on', 'claude', 'same', false);
      assert.notEqual(ok, false);
      const t = state.terminals.pop();
      t.terminal.exitStatus = { code: 0 };
      assert.deepEqual([t.shellPath, ...t.shellArgs], [...start, '--resume', f.CLAUDE_ID, 'Go "on" & on']);
    }
    assert.deepEqual(state.errors, []);
  } finally {
    fs.statSync = realStat;
    process.env.PATH = savedPath;
    await deactivateBundle();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('through a script, a path of SessionsAI\'s own with a bracket and no space leaves the vault server out (SA-532)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { handShim } = require('./helpers/cmdShims');
  const f = vaultFlagFixture('claude-sessions-bracket-', 'sto(r)age');
  try {
    const { state } = f;
    const shim = path.join(f.root, 'claude.cmd');
    fs.writeFileSync(shim, handShim(process.execPath, 'stub.js'));
    state.config.claudeCommand = shim;
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    await state.commands['claudeSessions.sendMessage']({ sessionKey: `claude:${f.CLAUDE_ID}` }, 'Go on, please.', 'claude', 'same', false);
    assert.deepEqual(state.terminals.at(-1).shellArgs, ['--resume', f.CLAUDE_ID, 'Go on, please.']);
    assert.equal(warnings.filter((m) => /config file's path, .* has "\(", which a shell could act on/.test(m)).length, 1, warnings.join('\n'));
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('through a script that adds quotes of its own, Send and Continue put one word or fixed text on the line, for both tools (SA-565)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { quotingShims, npmNodeShim } = require('./helpers/cmdShims');
  const f = vaultFlagFixture('claude-sessions-quoting-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  try {
    const { state } = f;
    state.config['agentVault.giveToSessions'] = false;
    const claude = path.join(f.root, 'by hand', 'claude565.cmd');
    const copilot = path.join(f.root, 'cp', 'copilot565.cmd');
    const good = path.join(f.root, 'cp', 'copilot565-npm.cmd');
    const { set } = quotingShims(process.execPath, 'stub.js');
    for (const [file, text] of [[claude, set], [copilot, set], [good, npmNodeShim('stub.js')]]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    Object.assign(state.config, { claudeCommand: claude, copilotCommand: copilot });
    // A session such a start named, continued again.
    const AGAIN = 'aaaa-5650';
    writeSession(path.join(f.root, 'claude', 'repo'), AGAIN, [{ type: 'user', message: { content: 'Continued-Fix-the-login' }, cwd: f.repo, timestamp: new Date(Date.now() - 600_000).toISOString() }]);
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ uri: { scheme: 'file', fsPath: f.repo }, name: 'repo' }];
    const handoffs = path.join(f.tmp, 'claude-sessions-handoffs');
    const written = () => (fs.existsSync(handoffs) ? fs.readdirSync(handoffs).length : 0);
    const run = async (start) => {
      const before = state.terminals.length;
      const ok = await start();
      const t = state.terminals.length > before ? state.terminals.at(-1) : undefined;
      if (t) t.terminal.exitStatus = { code: 0 };
      return { ok, t };
    };
    const pickWith = (tool, agent) => {
      state.pick = (items, options) => items.find((i) => i.value === (/tool$/.test(options.title) ? tool : /agent$/.test(options.title) ? agent : undefined));
    };
    const at = { claude: { sessionKey: `claude:${f.CLAUDE_ID}` }, 'copilot-cli': { sessionKey: `copilot-cli:${f.ID}` } };
    const send = (tool, text) => () => state.commands['claudeSessions.sendMessage'](at[tool], text, tool, 'same', false);
    const cont = (tool) => () => state.commands['claudeSessions.continueInNewSessionWithModel'](at[tool]);
    const text = 'x ) else rem';

    // Claude Code: the name as one word.
    pickWith('claude', undefined);
    let r = await run(cont('claude'));
    assert.equal(r.t.shellArgs[r.t.shellArgs.indexOf('--name') + 1], 'Continued-A-Claude-Code-session');
    state.infos.length = 0;

    // One word stays on the line when it can go there as it was typed.
    const handedOff = written();
    for (const message of ['2', 'ok.', "it's"]) {
      r = await run(send('claude', message));
      assert.deepEqual(r.t.shellArgs, ['--resume', f.CLAUDE_ID, message]);
    }
    assert.equal(written(), handedOff);
    assert.deepEqual(state.infos, []);

    // Any other message is in a file: one that could be a command's name (SA-586) and one that starts with a dash (SA-553)
    // too. What the line has instead is several words and starts with no dash, so it needs no space and no "--".
    for (const message of [text, 'update', 'next', '--continue', '- one\n- two']) {
      r = await run(send('claude', message));
      assert.deepEqual([r.t.shellArgs[0], ...r.t.shellArgs.slice(2, -1)], ['--add-dir', '--resume', f.CLAUDE_ID]);
      const own = path.join(r.t.shellArgs[1], 'message.md');
      assert.equal(r.t.shellArgs.at(-1), `My next message is in ${own}. Read it and do what it asks.`);
      assert.equal(fs.readFileSync(own, 'utf8'), message, 'as it was typed');
      assert.ok(state.infos.pop().includes(own));
    }

    // Copilot CLI: the same, on a typed line.
    r = await run(send('copilot-cli', text));
    const typed = / --add-dir "([^"]+)" -i "My next message is in (.+?\.md)\. Read it and do what it asks\."$/.exec(r.t.sent);
    assert.ok(typed, r.t.sent);
    assert.equal(fs.readFileSync(typed[2], 'utf8'), text);
    r = await run(send('copilot-cli', 'next'));
    assert.equal(r.t.sent, `${copilot} --resume ${f.ID} -i "next"`);
    pickWith('copilot-cli');
    r = await run(cont('copilot-cli'));
    assert.match(r.t.sent, / --name "Continued-[^ "]+" -i "Read the handoff in /);
    assert.deepEqual(state.errors, []);

    // An agent with a space, or a temporary folder with a space and a bracket, starts and writes nothing.
    const agents = path.join(f.repo, '.claude', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'spaced.md'), '---\nname: my agent\ndescription: Synthetic.\n---\n');
    const files = written();
    pickWith('claude', 'my agent');
    r = await run(cont('claude'));
    assert.deepEqual([r.ok, r.t], [false, undefined]);
    assert.match(state.errors.pop(), /the agent name, "my agent", has a space\. SessionsAI doesn't recognise this script/);
    assert.equal(written(), files);
    const odd = path.join(f.root, 'tmp (x) y');
    fs.mkdirSync(odd);
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = odd;
    for (const [tool, why] of [['claude', /the path of the temporary folder, .* has "\("/], ['copilot-cli', /^The temporary folder .* has "\("\..* set claudeSessions\.copilotCommand to the full path of copilot\.exe/]]) {
      pickWith(tool, undefined);
      for (const start of [send(tool, text), ...(tool === 'claude' ? [send(tool, '--continue'), send(tool, 'next')] : []), cont(tool)]) {
        r = await run(start);
        assert.deepEqual([r.ok, r.t], [false, undefined]);
        assert.match(state.errors.pop(), why);
      }
    }
    assert.ok((await run(send('claude', '2'))).t, 'a message that stays on the line needs no file');
    assert.ok((await run(send('copilot-cli', 'next'))).t, 'nor does one word for Copilot CLI');
    assert.deepEqual(fs.readdirSync(odd), []);

    // A script npm writes keeps its line: the message, the name and that folder as before.
    Object.assign(state.config, { claudeCommand: good, copilotCommand: good });
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = f.tmp;
    pickWith('claude', undefined);
    r = await run(() => state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${AGAIN}` }));
    assert.equal(r.t.shellArgs[r.t.shellArgs.indexOf('--name') + 1], 'Continued: Fix-the-login', 'one "Continued"');
    process.env.TMPDIR = process.env.TEMP = process.env.TMP = odd;
    pickWith('copilot-cli');
    r = await run(send('copilot-cli', text));
    assert.equal(r.t.sent, `${good} --resume ${f.ID} -i "${text}"`);
    r = await run(cont('copilot-cli'));
    assert.match(r.t.sent, / --name "Continued: /);
    // The command typed is the one that was checked, also when the setting changes before the line is typed. The agent step
    // reads it once of its own, before the start does, to know which names it can offer (SA-676).
    for (const [start, before] of [[send('copilot-cli', text), 0], [cont('copilot-cli'), 1]]) {
      let reads = 0;
      Object.defineProperty(state.config, 'copilotCommand', { configurable: true, enumerable: true, get: () => (reads++ > before ? copilot : good) });
      r = await run(start);
      assert.ok(r.t.sent.startsWith(`${good} `), r.t.sent);
    }
    assert.deepEqual(state.errors, []);
  } finally {
    // However the test ended: a vault host left open keeps this file's process running (SA-494).
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('through a script that adds quotes of its own, a path of SessionsAI\'s own with a space and a bracket leaves the vault server out (SA-565)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { quotingShims, npmNodeShim } = require('./helpers/cmdShims');
  const f = vaultFlagFixture('claude-sessions-quoting-path-', 'sto (r) age');
  const undoTmp = useTmpDir(f.tmp);
  try {
    const { state } = f;
    const shim = path.join(f.root, 'stub565.cmd');
    Object.assign(state.config, { claudeCommand: shim, copilotCommand: shim });
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const claude = { sessionKey: `claude:${f.CLAUDE_ID}` };
    const copilot = { sessionKey: `copilot-cli:${f.ID}` };
    const starts = [
      () => state.commands['claudeSessions.resume'](claude),
      () => state.commands['claudeSessions.resume'](copilot),
      () => state.commands['claudeSessions.sendMessage'](claude, 'next', 'claude', 'same', false),
      () => state.commands['claudeSessions.sendMessage'](copilot, 'next', 'copilot-cli', 'same', false),
    ];
    const lines = async () => {
      const out = [];
      for (const start of starts) {
        await start();
        const t = state.terminals.at(-1);
        t.terminal.exitStatus = { code: 0 };
        out.push(t.sent ?? t.shellArgs.join(' '));
      }
      return out;
    };
    fs.writeFileSync(shim, npmNodeShim('stub.js'));
    for (const line of await lines()) {
      assert.match(line, /mcp-config "?@?.*sto \(r\) age/);
    }
    assert.deepEqual(warnings, []);
    fs.writeFileSync(shim, quotingShims(process.execPath, 'stub.js').set);
    for (const line of await lines()) {
      assert.doesNotMatch(line, /mcp-config/);
    }
    assert.equal(warnings.filter((m) => /config file's path, .* has "\(", which a shell could act on/.test(m)).length, 1, warnings.join('\n'));
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Start a Worker in a terminal: a start that fails at the last check says so, and leaves no worktree or held settings file (SA-532)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { handShim } = require('./helpers/cmdShims');
  const { execFileSync } = require('child_process');
  const f = vaultFlagFixture('claude-sessions-worker-throws-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const fsp = require('fs/promises');
  const realMkdtemp = fsp.mkdtemp;
  try {
    const { state } = f;
    const vault = state.config['agentVault.folder'];
    fs.rmSync(vault, { recursive: true });
    const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
    const svc = new VaultService({ log: () => undefined });
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic & rem thing' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: f.repo, encoding: 'utf8' });
    const settings = path.join(f.repo, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, '{"model":"opus"}');
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'Synthetic');
    const shim = path.join(f.root, 'claude.cmd');
    fs.writeFileSync(shim, handShim(process.execPath, 'stub.js'));
    Object.assign(state.config, { claudeCommand: shim, 'agentVault.startWorkerIn': 'terminal', 'agentVault.projects': { DEMO: { folder: f.repo } }, 'agentVault.workerUsageWarnFiveHour': 0, 'agentVault.workerUsageWarnWeekly': 0 });
    state.pick = (items) => items.find((i) => i.value === undefined) ?? items[0];
    await activateWithSidebar(state);
    const start = () => state.commands['claudeSessions.vault.startWorker']('DEMO-1');
    const worktrees = () => git('worktree', 'list', '--porcelain').match(/^worktree /gm).length;
    const held = path.join(f.storage, 'worker-settings');

    // A folder no check has seen: only claudeShell, the last one, can stop it.
    const odd = path.join(f.tmp, 'odd&rem');
    fsp.mkdtemp = async () => (fs.mkdirSync(odd), odd);
    await start();
    assert.deepEqual(state.errors, ['Claude Code was not started: its command line has a character the Windows command prompt could act on.']);
    assert.equal(state.terminals.length, 0);
    assert.equal(worktrees(), 1, 'the worktree went again');
    const [first] = fs.readdirSync(held);
    assert.ok(first, 'its settings file was written');

    // Not held: the next start's clean-up takes it, now that it is old.
    fsp.mkdtemp = realMkdtemp;
    const old = new Date(Date.now() - 48 * 3600_000);
    fs.utimesSync(path.join(held, first), old, old);
    fs.writeFileSync(settings, '{"model":"haiku"}');
    await start();
    assert.equal(state.errors.length, 1);
    assert.equal(state.terminals.length, 1);
    assert.equal(worktrees(), 2);
    const files = fs.readdirSync(held);
    assert.equal(files.length, 1, files.join(', '));
    assert.notEqual(files[0], first);
  } finally {
    fsp.mkdtemp = realMkdtemp;
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
