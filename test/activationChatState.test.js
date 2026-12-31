// The bundled extension against a fake VS Code API (test/helpers/activation.js): what a Chat here tab starts with (mode,
// model and effort, from the settings and the log), and what it shows once its process has ended.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');
const { emitCut } = require('./helpers/splitOutput');
const {
  defaultsProbes,
  defaultsProbe,
  stopStandInsAndRemove,
  waitFor,
  wholeLines,
  stateSinceSent,
  deactivateBundle,
  writeSession,
  activateWithSidebar,
} = require('./helpers/activation');

test('Chat here starts in the mode claudeSessions.chatPermissionMode names, read as a tab opens; a running chat keeps its own', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-chat-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ids = ['8a8a8a8a-1111-4222-8333-944455556661', '8a8a8a8a-1111-4222-8333-944455556662', '8a8a8a8a-1111-4222-8333-944455556663'];
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  // Claude Code's command line is recorded; the process is a node that exits at once.
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  try {
    fs.mkdirSync(repo);
    const old = new Date(Date.now() - 60_000);
    for (const [i, id] of ids.entries()) {
      const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
      writeSession(path.dirname(log), id, [
        { type: 'user', message: { content: `Start mode test ${i}` }, cwd: repo, uuid: `pm-${i}-1`, timestamp: old.toISOString() },
        { type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: 'Ready.' }] }, uuid: `pm-${i}-2`, timestamp: old.toISOString() },
      ]);
      fs.utimesSync(log, old, old);
    }
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, chatPermissionMode: 'auto' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    const open = (id) => state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const pageMode = (panel) => /&quot;chat&quot;:\{&quot;mode&quot;:&quot;(\w+)&quot;/.exec(panel.webview.html)?.[1];
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);

    // A new tab starts in the setting's mode, and so does the process the first message starts.
    await open(ids[0]);
    const a = state.panels[0];
    assert.equal(pageMode(a), 'auto');
    // The setting changes while the tab is open: the page still shows Auto and sends it, so the chat runs in Auto.
    state.config.chatPermissionMode = 'plan';
    state.panelPosts.length = 0;
    await a.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'auto' });
    await waitFor(() => spawned.length === 1, 'Claude Code to start');
    assert.equal(spawned[0][spawned[0].lastIndexOf('--permission-mode') + 1], 'auto');
    await waitFor(() => posted('chatState').at(-1)?.running === false, 'the process to exit');
    assert.equal(posted('chatState').at(-1).mode, 'auto', 'the chat kept its mode');

    // The chat promoted that tab; the next session opens in a new preview tab, in the setting's new mode.
    await open(ids[1]);
    const preview = state.panels[1];
    assert.ok(preview && preview !== a);
    assert.equal(pageMode(preview), 'plan');
    // The preview tab switching to another session reads the setting again for a mode it only started in.
    state.config.chatPermissionMode = 'acceptEdits';
    await open(ids[2]);
    assert.equal(state.panels.length, 2, 'the preview tab was reused');
    assert.equal(pageMode(preview), 'acceptEdits');
    // A mode picked in the tab stays with it as it switches; it never writes the setting.
    await preview.onMessage({ command: 'chatMode', mode: 'deny' });
    await open(ids[1]);
    assert.equal(pageMode(preview), 'deny');
    assert.equal(state.config.chatPermissionMode, 'acceptEdits');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root);
  }
});

test('Chat here pickers start on the mode, model and effort the session last ran with; a pick wins, and none recorded keeps the defaults (SA-312); the top bar names the last mode (SA-313)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-last-used-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ids = ['8a8a8a8a-1111-4222-8333-944455553121', '8a8a8a8a-1111-4222-8333-944455553122', '8a8a8a8a-1111-4222-8333-944455553123'];
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  const names = ['ANTHROPIC_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL'];
  const savedEnv = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  for (const k of names) delete process.env[k];
  try {
    // Claude Code's settings name the model and level, so the defaults are known without asking Claude Code.
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', effortLevel: 'medium' }));
    const old = new Date(Date.now() - 60_000);
    const t = old.toISOString();
    const logs = [
      // Last ran in Auto, on Haiku, at High.
      (i) => [
        { type: 'user', message: { content: `Last used ${i}` }, cwd: repo, uuid: `lu-${i}-1`, timestamp: t, permissionMode: 'default' },
        { type: 'permission-mode', permissionMode: 'auto' },
        { type: 'assistant', message: { id: `m${i}`, model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 5, output_tokens: 2 } }, effort: 'high', uuid: `lu-${i}-2`, timestamp: t },
      ],
      null,
      // Nothing recorded but the default model.
      (i) => [
        { type: 'user', message: { content: `Last used ${i}` }, cwd: repo, uuid: `lu-${i}-1`, timestamp: t },
        { type: 'assistant', message: { id: `m${i}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 5, output_tokens: 2 } }, uuid: `lu-${i}-2`, timestamp: t },
      ],
    ];
    for (const [i, id] of ids.entries()) {
      const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
      writeSession(path.dirname(log), id, (logs[i] ?? logs[0])(i));
      fs.utimesSync(log, old, old);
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
    const pageState = (panel) => JSON.parse(/"state":(\{[^{}]*\})/.exec(panel.webview.html.replace(/&quot;/g, '"'))[1]);
    const flag = (args, name) => (args.includes(name) ? args[args.lastIndexOf(name) + 1] : undefined);
    const send = async (panel, permissionMode) => {
      const n = spawned.length;
      await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode });
      await waitFor(() => spawned.length === n + 1, 'Claude Code to start');
      return spawned[n];
    };

    // The pickers start on Auto, Haiku and High, each marked as last used, and the first message resumes with them.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ids[0]}` }, true);
    const a = state.panels[0];
    const s = pageState(a);
    assert.equal(s.mode, 'auto');
    assert.equal(s.modeLastUsed, true);
    assert.equal(s.modeDefault, false);
    assert.equal(s.model, 'claude-haiku-5-5');
    assert.equal(s.modelLastUsed, true);
    assert.equal(s.modelDefaultPickable, true);
    assert.equal(s.effort, 'high');
    assert.equal(s.effortLastUsed, true);
    // The settings' own values still name the Default entries.
    assert.equal(s.defaultModel, 'opus');
    assert.equal(s.defaultEffort, 'medium');
    const first = await send(a, 'auto');
    assert.equal(flag(first, '--permission-mode'), 'auto');
    assert.equal(flag(first, '--model'), 'claude-haiku-5-5');
    assert.equal(flag(first, '--effort'), 'high');

    // Picks before sending win, Default included: no --model and no --effort.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ids[1]}` }, true);
    const b = state.panels[1];
    assert.equal(pageState(b).model, 'claude-haiku-5-5');
    state.panelPosts.length = 0;
    await b.onMessage({ command: 'chatMode', mode: 'acceptEdits', seq: 1 });
    await b.onMessage({ command: 'chatModel', model: '' });
    await b.onMessage({ command: 'chatEffort', effort: '' });
    const picked = state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    assert.equal(picked.mode, 'acceptEdits');
    assert.equal(picked.modeLastUsed, false);
    assert.equal(picked.model, undefined);
    assert.equal(picked.modelLastUsed, false);
    assert.equal(picked.effort, '');
    assert.equal(picked.effortLastUsed, false);
    const second = await send(b, 'acceptEdits');
    assert.equal(flag(second, '--permission-mode'), 'acceptEdits');
    assert.equal(flag(second, '--model'), undefined);
    assert.equal(flag(second, '--effort'), undefined);

    // Nothing recorded, and the default model: the pickers show the defaults, and no flag is passed.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ids[2]}` }, true);
    const c = state.panels[2];
    const n = pageState(c);
    assert.equal(n.mode, 'ask');
    assert.equal(n.modeDefault, true);
    assert.equal(n.modeLastUsed, false);
    assert.equal(n.model, undefined);
    assert.equal(n.modelLastUsed, false);
    assert.equal(n.effort, '');
    assert.equal(n.effortLastUsed, false);
    // SA-313: the top bar names the last mode beside the model, as the picker names it; with none recorded, nothing.
    const stripOf = (panel) => /<button class="strip-stats"[^>]*>(.*?)<\/button>/s.exec(panel.webview.html)[1];
    assert.match(stripOf(a), /class="model"[^>]*>.*?<span>claude-haiku-5-5 · high<\/span><\/span><span class="mode" data-mode-log="Auto" title="Permission mode this session last ran in: Auto"><i class="codicon codicon-shield"><\/i><span>Auto<\/span><\/span>/s);
    assert.doesNotMatch(stripOf(c), /class="mode"/);
    const third = await send(c, 'ask');
    assert.equal(flag(third, '--permission-mode'), undefined);
    assert.equal(flag(third, '--model'), undefined);
    assert.equal(flag(third, '--effort'), undefined);
    // The log records a mode, then another, while the tab is open: the top bar's update follows each, and one the
    // picker has no entry for keeps its CLI name.
    const cLog = path.join(projectsDir, 'C--repo', `${ids[2]}.jsonl`);
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const modeAfter = async (cli, shown) => {
      fs.appendFileSync(cLog, JSON.stringify({ type: 'permission-mode', permissionMode: cli }) + '\n');
      sessionWatcher.change.forEach((f) => f());
      const want = `<span class="mode" data-mode-log="${shown}" title="Permission mode this session last ran in: ${shown}"><i class="codicon codicon-shield"></i><span>${shown}</span></span>`;
      await waitFor(() => state.panelPosts.some((m) => m.type === 'update' && (m.strip || '').includes(want)), `the top bar to show ${shown}`, 5000);
    };
    await modeAfter('plan', 'Plan');
    await modeAfter('bypassPermissions', 'bypassPermissions');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    for (const k of names) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    await stopStandInsAndRemove(root);
  }
});

test('A chat that starts in Plan from the setting approves its plan into Ask me, whatever Plan was once picked over in the tab (SA-189)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-plan-start-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  const repo = path.join(root, 'repo');
  const A = '8b8b8b8b-1111-4222-8333-944455556661';
  const B = '8b8b8b8b-1111-4222-8333-944455556662';
  const C = 'c2c2c2c2-1111-4222-8333-944455556666';
  // A stand-in for claude.exe: a message naming "a plan" asks to approve one and holds the turn; any other ends at once.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type === 'user' && /a plan/.test(msg.message.content)) {
      out({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', input: { plan: 'Do it' }, tool_use_id: 'toolu_p1' } });
    } else if (msg.type === 'user') {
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
    spawned.push({ args, child });
    return child;
  };
  try {
    fs.mkdirSync(repo);
    const old = new Date(Date.now() - 60_000);
    for (const [i, id] of [A, B].entries()) {
      const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
      writeSession(path.dirname(log), id, [
        { type: 'user', message: { content: `Plan start test ${i}` }, cwd: repo, uuid: `ps-${i}-1`, timestamp: old.toISOString() },
        { type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: 'Ready.' }] }, uuid: `ps-${i}-2`, timestamp: old.toISOString() },
      ]);
      fs.utimesSync(log, old, old);
    }
    const sessionDir = path.join(copilotDir, 'session-state', C);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${C}\ncwd: ${repo}\nsummary: "Copilot detour"\n`);
    const copilotLog = path.join(sessionDir, 'events.jsonl');
    fs.writeFileSync(
      copilotLog,
      [
        { type: 'session.start', data: { sessionId: C, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: old.toISOString() },
        { type: 'user.message', data: { content: 'Copilot detour' }, id: 'e-2', timestamp: old.toISOString() },
        { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: old.toISOString() },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    fs.utimesSync(copilotLog, old, old);
    const state = {
      projectsDir,
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, chatPermissionMode: 'auto' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    const open = (key) => state.commands['claudeSessions.openTranscript']({ sessionKey: key });
    const pageMode = (panel) => /&quot;chat&quot;:\{&quot;mode&quot;:&quot;(\w+)&quot;/.exec(panel.webview.html)?.[1];
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);

    // The preview tab opens in Auto, and Plan is picked over it: the tab remembers Auto for a plan card.
    await open(`claude:${A}`);
    const preview = state.panels[0];
    assert.equal(pageMode(preview), 'auto');
    await preview.onMessage({ command: 'chatMode', mode: 'plan' });
    // The setting now says Plan. The tab passes through a Copilot CLI session, which has no Plan, so the pick is
    // dropped, and back on a Claude Code session the tab starts in Plan from the setting, with no Plan picked.
    state.config.chatPermissionMode = 'plan';
    await open(`copilot-cli:${C}`);
    assert.equal(state.panels.length, 1, 'the preview tab was reused');
    assert.equal(pageMode(preview), 'ask');
    await open(`claude:${B}`);
    assert.equal(state.panels.length, 1, 'the preview tab was reused again');
    assert.equal(pageMode(preview), 'plan');

    // The chat starts in Plan, and its plan card's main button is Ask me, not the Auto Plan was once picked over.
    state.panelPosts.length = 0;
    await preview.onMessage({ command: 'chatSend', text: 'Write a plan', permissionMode: 'plan' });
    await waitFor(() => spawned.length === 1, 'Claude Code to start');
    assert.equal(spawned[0].args[spawned[0].args.lastIndexOf('--permission-mode') + 1], 'plan');
    const lastLive = () => posted('chatLive').at(-1)?.html ?? '';
    await waitFor(() => /data-request="p1"/.test(lastLive()), 'the plan card');
    assert.match(lastLive(), /class="btn primary" data-perm="allow" data-plan-mode="ask"/);
    assert.equal((lastLive().match(/btn primary/g) ?? []).length, 1);
    await preview.onMessage({ command: 'chatStop' });
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned.map((s) => s.child));
  }
});

test("Chat here with the setting's default follows Claude Code's settings: no flags, and the pickers show what they give", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-follow-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const id = '8a8a8a8a-1111-4222-8333-944455556671';
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  const savedEnv = { ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL, CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL };
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  try {
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ model: 'haiku', effortLevel: 'low', modelSettings: { opus: { effortLevel: 'xhigh' } }, permissions: { defaultMode: 'acceptEdits' } }));
    const old = new Date(Date.now() - 60_000);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Follow settings test' }, cwd: repo, uuid: 'fs-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'fs-2', timestamp: old.toISOString() },
    ]);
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const panel = state.panels[0];
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    // Before any message: the page shows the project settings' mode, model and effort, marked as Claude Code's.
    const html = panel.webview.html.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    assert.match(html, /"chat":\{"mode":"acceptEdits"/);
    assert.match(html, /"modeDefault":true/);
    assert.match(html, /"modeSource":"from the project's \.claude\/settings\.json"/);
    assert.match(html, /"defaultModel":"haiku"/);
    assert.match(html, /"defaultEffort":"low"/);
    assert.doesNotMatch(html, /"model":"claude-sonnet-5-5"/, "the log's model is not shown: Claude Code resumes on the settings' one");

    // The page sends the mode it shows: not a pick, so the process gets none of the three flags.
    await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'acceptEdits' });
    await waitFor(() => spawned.length === 1, 'Claude Code to start');
    for (const flag of ['--permission-mode', '--model', '--effort']) {
      assert.ok(!spawned[0].includes(flag), `${flag} in ${spawned[0].join(' ')}`);
    }
    await waitFor(() => stateSinceSent(state.panelPosts)?.running === false, 'the process to exit');
    assert.equal(posted('chatState').at(-1).mode, 'acceptEdits');
    assert.equal(posted('chatState').at(-1).modeDefault, true);

    // A mode picked in the tab ends that: the next process starts in it, and the picker no longer marks it.
    await panel.onMessage({ command: 'chatMode', mode: 'plan' });
    assert.equal(posted('chatState').at(-1).modeDefault, false);
    await panel.onMessage({ command: 'chatSend', text: 'again', permissionMode: 'plan' });
    await waitFor(() => spawned.length === 2, 'Claude Code to start again');
    assert.equal(spawned[1][spawned[1].lastIndexOf('--permission-mode') + 1], 'plan');

    // SA-234: the effort default follows the model picked, through the settings' modelSettings; a picked effort stays.
    await waitFor(() => stateSinceSent(state.panelPosts)?.running === false, 'the second process to exit');
    await panel.onMessage({ command: 'chatModel', model: 'opus' });
    assert.equal(posted('chatState').at(-1).defaultEffort, 'xhigh');
    assert.match(posted('chatState').at(-1).defaultEffortSource, /for opus under modelSettings/);
    await panel.onMessage({ command: 'chatModel', model: 'sonnet' });
    assert.equal(posted('chatState').at(-1).defaultEffort, 'low');
    await panel.onMessage({ command: 'chatEffort', effort: 'max' });
    await panel.onMessage({ command: 'chatModel', model: 'opus' });
    assert.equal(posted('chatState').at(-1).effort, 'max', 'a picked effort is unchanged');
    assert.equal(posted('chatState').at(-1).defaultEffort, 'xhigh');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopStandInsAndRemove(root);
  }
});

test("SA-266: with no settings level for the model, the effort chip names the model's own default as Claude Code reports it, asked in the background", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-own-default-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const config = path.join(root, 'config');
  const id = '8a8a8a8a-1111-4222-8333-944455556672';
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  const savedEnv = { ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL, CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  const probesBefore = defaultsProbes.length;
  try {
    // Only the user's own top-level effortLevel, which Claude Code applies to older models alone (SA-235).
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify({ effortLevel: 'low' }));
    process.env.CLAUDE_CONFIG_DIR = config;
    fs.mkdirSync(repo, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Own default test' }, cwd: repo, uuid: 'od-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'od-2', timestamp: old.toISOString() },
    ]);
    fs.utimesSync(log, old, old);
    defaultsProbe.applied = { model: 'claude-opus-5-5', effort: 'medium' };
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const panel = state.panels[0];
    const last = () => state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    // Drawn before any answer: whose default it is, with no level, and why the user's low does not count.
    const html = panel.webview.html.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    assert.match(html, /"defaultEffortOwn":true/);
    assert.match(html, /"defaultEffortModel":"Sonnet 5\.5"/);
    assert.match(html, /"defaultEffortSkipped":"low"/);
    assert.doesNotMatch(html, /"defaultEffort":"low"/, "the user's top-level level is not this model's");
    // Then the answers: the model's own level, and the model a chat with no --model starts on.
    await waitFor(() => last()?.defaultEffort === 'medium', 'the probe to answer');
    const s = last();
    assert.equal(s.defaultEffortOwn, true);
    assert.equal(s.defaultEffortSource, undefined, 'no settings file is named');
    assert.equal(s.defaultModelOwn, true);
    await waitFor(() => last()?.defaultModel === 'claude-opus-5-5', 'the model probe to answer');
    const mine = defaultsProbes.slice(probesBefore);
    assert.deepEqual(mine.map((p) => (p.args.includes('--model') ? p.args[p.args.indexOf('--model') + 1] : '(none)')).sort(), ['(none)', 'claude-sonnet-5-5']);
    for (const p of mine) {
      assert.ok(!p.args.some((a) => a.startsWith('--resume') || a === '--session-id'), p.args.join(' '));
      assert.ok(p.args.includes('--no-session-persistence'));
      assert.match(path.basename(p.cwd), /^sessionsai-defaults-/);
      assert.equal(path.resolve(path.dirname(p.cwd)), path.resolve(os.tmpdir()));
      await waitFor(() => !fs.existsSync(p.cwd), 'the probe folder to be removed');
    }
    assert.equal(spawned.length, 0, 'the probes are no chat');

    // A legacy model: the user's level counts, so no probe and no own default.
    await panel.onMessage({ command: 'chatModel', model: 'claude-sonnet-4-6' });
    assert.equal(last().defaultEffort, 'low');
    assert.equal(last().defaultEffortOwn, false);
    assert.equal(defaultsProbes.length, probesBefore + 2, 'nothing asked for a model the settings decide');

    // A probe that fails: the chip says whose default it is, and the chat starts and sends as before.
    defaultsProbe.applied = undefined;
    await panel.onMessage({ command: 'chatModel', model: 'claude-fable-5-2' });
    await waitFor(() => defaultsProbes.length === probesBefore + 3, 'a probe for the new model');
    await waitFor(() => defaultsProbes.at(-1).child.exitCode === 1, 'the probe to fail');
    assert.equal(last().defaultEffortOwn, true);
    assert.equal(last().defaultEffort, undefined);
    assert.equal(last().defaultEffortModel, 'Fable 5.2');
    await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'default' });
    await waitFor(() => spawned.length === 1, 'Claude Code to start');
    assert.ok(!spawned[0].includes('--effort'), 'no level is passed for Default');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    defaultsProbe.applied = undefined;
    cp.spawn = realSpawn;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopStandInsAndRemove(root);
  }
});

test("closing the window ends the chips' and the / menu's short checks with everything they started (SA-842)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-check-tree-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const id = '8a8a8a8a-1111-4222-8333-944455556673';
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const realExecFile = cp.execFile;
  const realKill = process.kill;
  // Ids of no real process: a kill that takes the whole tree goes by the id, and is caught here instead.
  const CHIPS = 2 ** 30;
  const MENU = CHIPS + 1;
  const children = new Map();
  const treeKills = [];
  const caught = (pid) => {
    treeKills.push(pid);
    children.get(pid).kill();
  };
  let menu;
  cp.execFile = (file, args, ...rest) => {
    if (file !== 'taskkill' || !children.has(Number(args[1]))) return realExecFile(file, args, ...rest);
    assert.deepEqual(args, ['/pid', args[1], '/T', '/F']);
    caught(Number(args[1]));
  };
  process.kill = (pid, signal) => (children.has(-pid) ? caught(-pid) : realKill.call(process, pid, signal));
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) return realSpawn(exe, args, opts);
    // The `/` menu's check, which never answers.
    const child = Object.assign(new EventEmitter(), { pid: MENU, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter() });
    child.stdin = Object.assign(new EventEmitter(), { write: () => true, end: () => undefined });
    child.kill = () => {
      child.signalCode = 'SIGTERM';
      setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    };
    menu = { args, cwd: opts.cwd, detached: opts.detached, env: opts.env };
    children.set(MENU, child);
    return child;
  };
  const probesBefore = defaultsProbes.length;
  try {
    const old = new Date(Date.now() - 60_000);
    fs.mkdirSync(repo, { recursive: true });
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Check tree test' }, cwd: repo, uuid: 'ct-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'ct-2', timestamp: old.toISOString() },
    ]);
    fs.utimesSync(log, old, old);
    // The chips' check does not answer either.
    Object.assign(defaultsProbe, { hold: new Promise(() => {}), pid: CHIPS });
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    await waitFor(() => defaultsProbes.length > probesBefore, "the chips' check to start");
    assert.equal(defaultsProbes.length, probesBefore + 1);
    const chips = defaultsProbes[probesBefore];
    children.set(CHIPS, chips.child);
    const asked = state.panels[0].onMessage({ command: 'slashCommands', provisional: true });
    await waitFor(() => menu, "the menu's check to start");
    assert.equal(path.resolve(menu.cwd), path.resolve(repo));
    assert.equal(menu.env, undefined, 'the environment is inherited unchanged');
    // Elsewhere than on Windows each leads a process group of its own, which is what a kill ends.
    for (const check of [chips, menu]) assert.equal(!!check.detached, process.platform !== 'win32');
    await deactivateBundle();
    await asked;
    assert.deepEqual([...new Set(treeKills)].sort(), [CHIPS, MENU]);
    await waitFor(() => !fs.existsSync(chips.cwd), "the chips' check's folder to be removed");
    assert.ok(fs.existsSync(repo), "the session's folder stays");
    assert.deepEqual(state.errors, []);
  } finally {
    Object.assign(defaultsProbe, { hold: undefined, pid: 0 });
    cp.spawn = realSpawn;
    cp.execFile = realExecFile;
    process.kill = realKill;
    await stopStandInsAndRemove(root);
  }
});

test('SA-257: a mode pick is numbered back to the page, and a Send with a mode from before it does not undo it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-modeseq-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const id = '8a8a8a8a-1111-4222-8333-944455556672';
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  try {
    fs.mkdirSync(repo, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Mode pick test' }, cwd: repo, uuid: 'ms-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'ms-2', timestamp: old.toISOString() },
    ]);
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const panel = state.panels[0];
    const last = () => state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    const html = panel.webview.html.replace(/&quot;/g, '"');
    assert.match(html, /"modeSeq":0/, 'the first page starts counting from the state it is drawn with');

    // The pick's number comes back with the state that shows it.
    await panel.onMessage({ command: 'chatMode', mode: 'plan', seq: 1 });
    assert.equal(last().mode, 'plan');
    assert.equal(last().modeSeq, 1);
    // A refused mode still comes back numbered, so the page's picker lets go of it, and the mode stays.
    await panel.onMessage({ command: 'chatMode', mode: 'no-such-mode', seq: 2 });
    assert.equal(last().modeSeq, 2);
    assert.equal(last().mode, 'plan');

    // A Send whose mode the page showed from before the last pick is no pick: the turn runs in Plan.
    await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'ask', modeSeq: 0 });
    await waitFor(() => spawned.length === 1, 'Claude Code to start');
    assert.equal(spawned[0][spawned[0].lastIndexOf('--permission-mode') + 1], 'plan');
    // The stand-in exits at once, so the turn fails and its message goes back to the box.
    const restored = () => state.panelPosts.filter((m) => m.type === 'chatRestore').length;
    await waitFor(() => restored() === 1 && stateSinceSent(state.panelPosts)?.running === false, 'the process to exit');
    assert.equal(last().mode, 'plan');

    // A Send that is up to date with the picks still picks the mode it carries.
    await panel.onMessage({ command: 'chatSend', text: 'again', permissionMode: 'acceptEdits', modeSeq: 2 });
    await waitFor(() => spawned.length === 2, 'Claude Code to start again');
    assert.equal(spawned[1][spawned[1].lastIndexOf('--permission-mode') + 1], 'acceptEdits');
    await waitFor(() => restored() === 2 && stateSinceSent(state.panelPosts)?.running === false, 'the second process to exit');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root);
  }
});

test('The e2e stand-in variables for claude and the managed settings folder count in development mode only (SA-245)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-e2e-env-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const managed = path.join(root, 'managed');
  const standIn = path.join(root, 'stand-in-claude.mjs');
  const id = '8a8a8a8a-1111-4222-8333-944455556672';
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  const names = ['SESSIONSAI_E2E_CLAUDE', 'SESSIONSAI_E2E_MANAGED_SETTINGS', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL'];
  const savedEnv = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  process.env.SESSIONSAI_E2E_CLAUDE = standIn;
  process.env.SESSIONSAI_E2E_MANAGED_SETTINGS = managed;
  try {
    fs.writeFileSync(standIn, '');
    fs.mkdirSync(managed, { recursive: true });
    fs.writeFileSync(path.join(managed, 'managed-settings.json'), JSON.stringify({ modelSettings: { haiku: { effortLevel: 'max' } } }));
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ model: 'haiku', effortLevel: 'low' }));
    const old = new Date(Date.now() - 60_000);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Stand-in variables test' }, cwd: repo, uuid: 'e2e-1', timestamp: old.toISOString() },
      // The model the settings' alias stands for, so the session's last model (SA-312) is not another one to start on.
      { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'e2e-2', timestamp: old.toISOString() },
    ]);
    fs.utimesSync(log, old, old);
    // Production is 1 and Development 2 in the fake's ExtensionMode, as in VS Code's.
    for (const [extensionMode, development] of [
      [1, false],
      [2, true],
    ]) {
      spawned.length = 0;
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
        extensionMode,
      };
      await activateWithSidebar(state);
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
      const panel = state.panels[0];
      const html = panel.webview.html.replace(/&quot;/g, '"');
      const mode = development ? 'development' : 'production';
      // The managed settings in the stand-in folder set Haiku's effort in development; in production that folder is
      // not read, so the project's level is the default.
      if (development) {
        assert.match(html, /"defaultEffort":"max"/, mode);
        assert.match(html, /"effortManaged":true/, mode);
        assert.match(html, /"effort":""/, `${mode}: nothing picked`);
        // SA-475: a level picked over the managed one is the one shown, and the chat starts at it.
        await panel.onMessage({ command: 'chatEffort', effort: 'high' });
        const picked = state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
        assert.deepEqual([picked.effort, picked.defaultEffort, picked.effortManaged], ['high', 'max', true], mode);
      } else {
        assert.doesNotMatch(html, /"defaultEffort":"max"/, `${mode}: the stand-in managed folder was read`);
      }
      // The chat starts the stand-in script in development, and claudeCommand in production.
      await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'default' });
      await waitFor(() => spawned.length >= 1, `Claude Code to start in ${mode} mode`);
      assert.equal(spawned[0][0] === standIn, development, `${mode}: started ${spawned[0].join(' ')}`);
      const flag = spawned[0].indexOf('--effort');
      assert.equal(flag < 0 ? undefined : spawned[0][flag + 1], development ? 'high' : undefined, `${mode}: started ${spawned[0].join(' ')}`);
      await waitFor(() => stateSinceSent(state.panelPosts)?.running === false, `the process to exit in ${mode} mode`);
      await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
      assert.deepEqual(state.errors, [], mode);
    }
  } finally {
    cp.spawn = realSpawn;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopStandInsAndRemove(root);
  }
});

test('The e2e stand-in variables for copilot and Reveal Log count in development mode only (SA-256)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-e2e-env-copilot-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const standIn = path.join(root, 'stand-in-copilot.mjs');
  const record = path.join(root, 'reveal.jsonl');
  const ID = 'c0c0c0c0-1111-4222-8333-944455556690';
  const sessionDir = path.join(copilotDir, 'session-state', ID);
  const log = path.join(sessionDir, 'events.jsonl');
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (!args || !args.some((a) => String(a).startsWith('--resume='))) {
      return realSpawn(exe, args, opts);
    }
    spawned.push({ exe, args });
    return realSpawn(process.execPath, ['-e', ''], { ...opts, shell: false });
  };
  const names = ['SESSIONSAI_E2E_COPILOT', 'SESSIONSAI_E2E_REVEAL'];
  const savedEnv = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  process.env.SESSIONSAI_E2E_COPILOT = standIn;
  process.env.SESSIONSAI_E2E_REVEAL = record;
  try {
    fs.writeFileSync(standIn, '');
    fs.mkdirSync(repo);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Stand-in variables test"\n`);
    const t0 = new Date(Date.now() - 120_000).toISOString();
    fs.writeFileSync(
      log,
      [
        { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
        { type: 'user.message', data: { content: 'Stand-in variables test' }, id: 'e-2', timestamp: t0 },
        { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    // Production is 1 and Development 2 in the fake's ExtensionMode, as in VS Code's.
    for (const [extensionMode, development] of [
      [1, false],
      [2, true],
    ]) {
      spawned.length = 0;
      fs.rmSync(record, { force: true });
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
        extensionMode,
      };
      await activateWithSidebar(state);
      const mode = development ? 'development' : 'production';
      const revealed = [];
      state.commands.revealFileInOS = (u) => revealed.push(u.fsPath);

      // Reveal Log records to the stand-in file in development, and opens the file manager in production.
      await state.commands['claudeSessions.revealLog']({ sessionKey: `copilot-cli:${ID}` });
      const recorded = fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
      if (development) {
        assert.deepEqual(revealed, [], `${mode}: the file manager opened`);
        assert.equal(recorded.length, 1, mode);
        assert.equal(recorded[0].event, 'reveal-log', mode);
        assert.equal(path.resolve(recorded[0].file), path.resolve(log), mode);
      } else {
        assert.deepEqual(recorded, [], `${mode}: the stand-in file was written`);
        assert.deepEqual(revealed.map((f) => path.resolve(f)), [path.resolve(log)], mode);
      }

      // The chat starts the stand-in script in development, and copilotCommand in production.
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
      const panel = state.panels[0];
      await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'read' });
      await waitFor(() => spawned.length >= 1, `Copilot CLI to start in ${mode} mode`);
      assert.equal(spawned[0].exe, process.execPath, mode);
      assert.equal(spawned[0].args[0] === standIn, development, `${mode}: started ${spawned[0].args.join(' ')}`);
      await waitFor(() => stateSinceSent(state.panelPosts)?.busy === false, `the turn to end in ${mode} mode`);
      await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    }
  } finally {
    cp.spawn = realSpawn;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopStandInsAndRemove(root);
  }
});

test("Chat here with Copilot CLI: a skill's description is whole in the `/` menu when a character was cut between chunks (SA-750)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-skill-text-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const ID = 'c0c0c0c0-1111-4222-8333-944455557501';
  const sessionDir = path.join(copilotDir, 'session-state', ID);
  const skills = [{ name: 'notes', description: 'Écrit une note 🎨', source: 'personal-copilot', enabled: true }];
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  // `copilot skill list --json` is a fake that prints its list in two chunks, cut inside a character.
  cp.spawn = (exe, args, opts) => {
    if (args?.[0] !== 'skill') return realSpawn(process.execPath, ['-e', ''], { ...opts, shell: false });
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: null, stdin: null, kill: () => true });
    setImmediate(() => {
      emitCut(child.stdout, JSON.stringify(skills), '🎨');
      child.emit('close', 0, null);
    });
    return child;
  };
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Skill text test"\n`);
    const timestamp = new Date(Date.now() - 120_000).toISOString();
    const records = [
      { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp },
      { type: 'user.message', data: { content: 'Skill text test' }, id: 'e-2', timestamp },
    ];
    fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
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
    await state.panels[0].onMessage({ command: 'slashCommands' });
    const menu = () => state.panelPosts.filter((m) => m.type === 'chatCommands').at(-1)?.commands;
    await waitFor(() => menu()?.length === 1, "the menu's list");
    assert.equal(menu()[0].description, skills[0].description);
    await deactivateBundle();
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root);
  }
});

test("Chat here with Copilot CLI: a folder it doesn't trust is asked about once for two tabs; after Don't Trust only the user's own skills are there (SA-691)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-trust-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const eventsFile = path.join(root, 'events.jsonl');
  const IDS = ['c0c0c0c0-1111-4222-8333-944455556691', 'c0c0c0c0-1111-4222-8333-944455556692'];
  const env = { SESSIONSAI_E2E_COPILOT: path.join(__dirname, 'e2e', 'stand-in-copilot.mjs'), SESSIONSAI_E2E_EVENTS: eventsFile, COPILOT_HOME: copilotDir, COPILOT_ALLOW_ALL: undefined, SESSIONSAI_E2E_SKILLS_CLOCK: path.join(copilotDir, 'e2e-skills-clock') };
  const savedEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  const setEnv = (values) => {
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  setEnv(env);
  const events = (name) => wholeLines(eventsFile).map((l) => JSON.parse(l)).filter((e) => e.event === name);
  try {
    fs.mkdirSync(repo);
    fs.writeFileSync(eventsFile, '');
    const old = new Date(Date.now() - 60_000);
    for (const id of IDS) {
      const dir = path.join(copilotDir, 'session-state', id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${repo}\nsummary: "Folder trust ${id.at(-1)}"\n`);
      const at = new Date(Date.now() - 120_000).toISOString();
      const records = [
        { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: at },
        { type: 'user.message', data: { content: 'Folder trust test' }, id: 'e-2', timestamp: at },
      ];
      fs.writeFileSync(path.join(dir, 'events.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      fs.utimesSync(path.join(dir, 'events.jsonl'), old, old);
    }
    fs.writeFileSync(path.join(copilotDir, 'e2e-folder-untrusted.txt'), '');
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath, reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      extensionMode: 2,
    };
    const { vscode } = await activateWithSidebar(state);
    const asked = [];
    vscode.window.showWarningMessage = (message, options, ...buttons) => new Promise((answer) => asked.push({ message, options, buttons, answer }));
    for (const id of IDS) await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${id}` });
    const [one, two] = state.panels;
    /** The names in the `/` menu, as last sent to the pages. */
    const menu = () => state.panelPosts.filter((m) => m.type === 'chatCommands').at(-1)?.commands.map((c) => c.name);
    // Before anything is asked the menu has the project's skill too: picking it is how the question comes up.
    await one.onMessage({ command: 'slashCommands' });
    await waitFor(() => menu()?.length === 2, "the menu's list");
    assert.deepEqual(menu(), ['e2e-copilot-skill', 'e2e-copilot-notes']);

    await one.onMessage({ command: 'chatSend', text: '/e2e-copilot-skill and /e2e-copilot-notes', permissionMode: 'ask' });
    await two.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'ask' });
    await waitFor(() => events('runtime-start').length === 2 && asked.length > 0, 'both runtimes, and the question');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(asked.length, 1, 'both tabs share the question');
    assert.deepEqual(asked[0].buttons, ["Don't Trust", 'Trust for This Session', 'Trust and Remember']);
    assert.equal(asked[0].options.modal, true);
    assert.ok(asked[0].options.detail.includes(repo));
    assert.deepEqual(events('start'), [], 'neither message goes before the answer');
    asked[0].answer("Don't Trust");
    await waitFor(() => events('start').length === 2, 'both messages to go');
    for (const s of events('start')) {
      assert.equal(s.options.enableConfigDiscovery, false);
      assert.deepEqual(s.options.hooks, { enableRepositoryHooks: false });
      assert.deepEqual(s.options.skills.directories.slice(0, 1), [path.join(copilotDir, 'skills')]);
    }
    await waitFor(() => events('skill').length === 2, 'the skills the message names');
    assert.deepEqual(events('skill').map((e) => [e.name, e.loaded]), [['e2e-copilot-skill', false], ['e2e-copilot-notes', true]]);
    await waitFor(() => menu()?.length === 1, 'the menu to follow');
    assert.deepEqual(menu(), ['e2e-copilot-notes']);
    // `skill list` names the project's skills whatever the trust: read again, the menu still leaves them out.
    const reads = events('skill-list').length;
    fs.writeFileSync(path.join(copilotDir, 'e2e-skills-clock'), String(12 * 60_000));
    await two.onMessage({ command: 'slashCommands' });
    await waitFor(() => events('skill-list').length === reads + 1, 'the list to be read again');
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(menu(), ['e2e-copilot-notes']);
    assert.deepEqual(events('folder-trusted'), []);
    assert.equal(asked.length, 1);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
  } finally {
    setEnv(savedEnv);
    await stopStandInsAndRemove(root);
  }
});

test("Chat here: Default on the effort chip restarts a process that was given a level, with no --effort, so it runs at its settings' level (SA-242)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-effort-default-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '8a8a8a8a-1111-4222-8333-944455556680';
  // A stand-in for claude.exe: records its stdin, ends each turn with a result, and answers apply_flag_settings with
  // the empty success Claude Code gives (doc section 16a).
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
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    } else if (msg.type === 'control_request' && msg.request.subtype === 'apply_flag_settings') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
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
    spawned.push({ args, child });
    return child;
  };
  const alive = (child) => child.exitCode === null && child.signalCode === null;
  const savedEnv = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  try {
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ effortLevel: 'low' }));
    const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
    const old = new Date(Date.now() - 60_000);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Start the effort default test' }, cwd: repo, uuid: 'ed-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'ed-2', timestamp: old.toISOString() },
    ]);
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
    const stdin = (n) => wholeLines(path.join(root, `stdin-${spawned[n].child.pid}.log`)).map((l) => JSON.parse(l));
    const effortSets = (n) => stdin(n).filter((m) => m.request?.subtype === 'apply_flag_settings');

    await panel.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => spawned.length === 1 && stdin(0).some((m) => m.type === 'user') && stateSinceSent(state.panelPosts)?.busy === false, 'the first turn to end');
    assert.ok(!spawned[0].args.includes('--effort'), 'nothing picked: no --effort');

    // A level goes to the running process as apply_flag_settings, with no restart.
    await panel.onMessage({ command: 'chatEffort', effort: 'high' });
    await waitFor(() => effortSets(0).length === 1, 'the effort request');
    assert.deepEqual(effortSets(0)[0].request.settings, { effortLevel: 'high' });
    assert.ok(alive(spawned[0].child));

    // Default sends no null (Claude Code would run at the model's own default): the process is closed between turns.
    await panel.onMessage({ command: 'chatEffort', effort: '' });
    assert.equal(posted('chatState').at(-1).effort, '', 'back to Default');
    assert.equal(posted('chatState').at(-1).defaultEffort, 'low', "the chip's Default is the settings' level");
    await waitFor(() => !alive(spawned[0].child), 'the process given a level to exit');
    assert.equal(effortSets(0).length, 1, 'no apply_flag_settings for Default');

    // The next message resumes the conversation in a process with no --effort, which runs at the settings' level.
    await panel.onMessage({ command: 'chatSend', text: 'again' });
    await waitFor(() => spawned.length === 2 && stdin(1).some((m) => m.type === 'user'), 'the second message to reach the new process');
    assert.equal(spawned[1].args[spawned[1].args.indexOf('--resume') + 1], ID);
    assert.ok(!spawned[1].args.includes('--effort'), spawned[1].args.join(' '));
    assert.deepEqual(effortSets(1), []);
    assert.deepEqual(stdin(1).filter((m) => m.type === 'user').map((m) => m.message.content), ['again']);

    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    if (savedEnv === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = savedEnv;
    await stopStandInsAndRemove(root, spawned.map((s) => s.child));
  }
});

/**
 * A Claude Code session last on Haiku 5.5 at `last`, open in its tab with nothing picked, for the SA-478 tests: `project`
 * is the folder's settings, `managed` what Claude Code reports as managed settings, and `late` holds its report until
 * `report()`. Its stand-in for claude.exe records its stdin, ends each turn with a reply and a result, answers
 * `set_model` and `apply_flag_settings`, exits at once on a message "exit", and starts a turn that says nothing more on a
 * message starting "hold". A turn's reply has the ids
 * `loggedReply(<the message>)` logs it under; after a message "agent", a turn of Claude Code's own follows (a background
 * agent reporting back), with the reply "hand-back". It writes no log: `logged` does. Runs `body`, then takes
 * everything down.
 */
async function withEffortSession({ last, project, managed, late = false }, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-effort-held-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const id = '8a8a8a8a-1111-4222-8333-944455554780';
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const stdinLog = ${JSON.stringify(root)} + '/stdin-' + process.pid + '.log';
let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const reply = (msg, response) => out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(stdinLog, line + '\\n');
    const msg = JSON.parse(line);
    const answer = (id) => {
      out({ type: 'assistant', message: { id: 'm-' + id, role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }, uuid: 'he-' + id });
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    };
    if (msg.type === 'user' && msg.message.content === 'exit') {
      process.exit(0);
    } else if (msg.type === 'user' && msg.message.content.startsWith('hold')) {
      out({ type: 'system', subtype: 'init' });
    } else if (msg.type === 'user') {
      answer(msg.message.content);
      if (msg.message.content === 'agent') {
        setTimeout(() => {
          out({ type: 'system', subtype: 'init' });
          answer('hand-back');
        }, 50);
      }
    } else if (msg.type === 'control_request' && msg.request.subtype === 'set_model') {
      reply(msg, { model: msg.request.model === 'opus' ? 'claude-opus-5-6' : msg.request.model });
    } else if (msg.type === 'control_request' && msg.request.subtype === 'apply_flag_settings') {
      reply(msg, {});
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
    // `said`: it has printed something, and the chat has read it.
    spawned.push({ args, child, said: new Promise((resolve) => child.stdout.once('data', resolve)) });
    return child;
  };
  const names = ['ANTHROPIC_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL'];
  const savedEnv = Object.fromEntries(names.map((k) => [k, process.env[k]]));
  for (const k of names) delete process.env[k];
  let report = () => {};
  try {
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    if (project) {
      fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify(project));
    }
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    const old = new Date(Date.now() - 60_000);
    let changes = 0;
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Start the held effort test' }, cwd: repo, uuid: 'he-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Ready.' }], usage: { input_tokens: 5, output_tokens: 2 } }, effort: last, uuid: 'he-2', timestamp: old.toISOString() },
    ]);
    fs.utimesSync(log, old, old);
    defaultsProbe.applied = { model: 'claude-haiku-5-5', effort: 'medium' };
    defaultsProbe.managed = managed;
    defaultsProbe.hold = late ? new Promise((resolve) => (report = resolve)) : undefined;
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const panel = state.panels[0];
    const chip = () => state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    const effortOf = (args) => (args.includes('--effort') ? args[args.lastIndexOf('--effort') + 1] : undefined);
    const users = (n) => {
      const file = path.join(root, `stdin-${spawned[n].child.pid}.log`);
      return wholeLines(file).map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
    };
    await body({
      state,
      panel,
      chip,
      /** Asks for the session's transcript again, which draws its tab anew. */
      reopen: () => state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` }),
      spawned,
      report: () => report(),
      /** What the nth Claude Code process was given as `--effort`. */
      given: (n) => effortOf(spawned[n].args),
      effortOf,
      exited: (n) => spawned[n].child.exitCode !== null || spawned[n].child.signalCode !== null,
      /**
       * Adds records to the session's log as of now, and tells the extension the log changed. The file is left dated a
       * minute ago, so that no start asks about a log written moments ago.
       */
      logged: (...records) => {
        const at = new Date().toISOString();
        fs.appendFileSync(log, records.map((r) => JSON.stringify({ cwd: repo, timestamp: at, ...r }) + '\n').join(''));
        const seen = new Date(old.getTime() + (changes += 1000));
        fs.utimesSync(log, seen, seen);
        state.watchers.find((w) => !w.disposed && w.pattern.pattern === '*/*.jsonl').change.forEach((f) => f());
      },
      /** Sends a message and waits for its turn to end in the nth process. */
      turn: async (text, n) => {
        await panel.onMessage({ command: 'chatSend', text });
        await waitFor(() => spawned.length === n + 1 && users(n).includes(text) && stateSinceSent(state.panelPosts)?.busy === false, `the turn "${text}" to end in process ${n + 1}`);
      },
    });
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    report();
    defaultsProbe.applied = undefined;
    defaultsProbe.managed = undefined;
    defaultsProbe.hold = undefined;
    cp.spawn = realSpawn;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopStandInsAndRemove(root, spawned.map((s) => s.child));
  }
}

/** A reply as Claude Code logs it, for `logged`. */
const loggedReply = (id, model, effort) => ({
  type: 'assistant',
  message: { id: `m-${id}`, model, content: [{ type: 'text', text: 'Done.' }], usage: { input_tokens: 5, output_tokens: 2 } },
  effort,
  uuid: `he-${id}`,
});

const OPUS_MANAGED_LOW = { modelSettings: { 'claude-opus-5-6': { effortLevel: 'low' } } };

for (const c of [
  {
    name: 'given the last-used level, then switched to a model managed settings give another',
    session: { last: 'high', project: { model: 'haiku', effortLevel: 'medium' }, managed: OPUS_MANAGED_LOW },
    given: 'high',
    toOpus: true,
    default: { level: 'low', managed: true },
    then: 'default',
  },
  {
    name: 'the same, continued in a terminal',
    session: { last: 'high', project: { model: 'haiku', effortLevel: 'medium' }, managed: OPUS_MANAGED_LOW },
    given: 'high',
    toOpus: true,
    default: { level: 'low', managed: true },
    then: 'terminal',
  },
  {
    name: 'given none on a managed model, then switched to one with no managed effort',
    session: { last: 'high', project: { model: 'haiku', effortLevel: 'medium' }, managed: { modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' } } } },
    given: undefined,
    toOpus: true,
    default: { level: 'medium', managed: false },
    then: 'terminal',
  },
  {
    name: 'given the last-used level, then Claude Code reports a managed one',
    session: { last: 'high', project: { model: 'haiku', effortLevel: 'medium' }, managed: { effortLevel: 'low' }, late: true },
    given: 'high',
    default: { level: 'low', managed: true },
    then: 'default',
  },
  {
    name: "given none as the last-used level was the model's default, then switched to a model with another default, no managed settings",
    session: { last: 'low', project: { model: 'haiku', effortLevel: 'medium', modelSettings: { 'claude-haiku-5-5': { effortLevel: 'low' } } } },
    given: undefined,
    toOpus: true,
    default: { level: 'medium', managed: false },
    then: 'terminal',
  },
  {
    name: "given none before Claude Code reported the model's own default, no settings",
    session: { last: 'high', late: true },
    given: undefined,
    default: { level: 'medium', managed: false },
    then: 'terminal',
  },
]) {
  test(`Chat here: the effort chip stays on what the running chat was given: ${c.name} (SA-478)`, async () => {
    await withEffortSession(c.session, async ({ state, panel, chip, spawned, report, given, effortOf, exited, turn }) => {
      if (!c.session.late) {
        // Claude Code has reported its managed settings before the chat starts.
        await waitFor(() => chip(), 'Claude Code to report');
        assert.equal(chip().effort, c.given ?? '', 'the chip before the chat');
        assert.equal(chip().effortLastUsed, !!c.given, 'marked as last used only when the chat will start at it');
      }
      await turn('hello', 0);
      assert.equal(given(0), c.given);
      if (c.session.late) {
        report();
      }
      if (c.toOpus) {
        await panel.onMessage({ command: 'chatModel', model: 'opus' });
        await waitFor(() => chip().modelId === 'claude-opus-5-6', 'the switch to Opus');
      }
      await waitFor(() => chip().defaultEffort === c.default.level, `Default to be ${c.default.level}`);
      // The process keeps what it was given, so the chip says that; Default names what a process given none runs at.
      const shown = () => ({ effort: chip().effort, managed: chip().effortManaged, default: chip().defaultEffort, used: chip().usedEffort, startsAt: chip().effortLastUsed });
      const want = { effort: c.given ?? '', managed: c.default.managed, default: c.default.level, used: c.session.last, startsAt: false };
      assert.deepEqual(shown(), want);
      assert.equal(spawned.length, 1, 'no restart');

      if (c.then === 'terminal') {
        // Continue in terminal carries on at the level the chat ran at.
        await panel.onMessage({ command: 'chatToTerminal' });
        await waitFor(() => state.terminals.length === 1, 'the terminal');
        assert.equal(effortOf(state.terminals[0].shellArgs), c.given);
        return;
      }
      // Default drops the level: the process is closed between turns, and the next one is given none.
      await panel.onMessage({ command: 'chatEffort', effort: '' });
      assert.deepEqual(shown(), { ...want, effort: '' }, 'Default is the managed level, not the last-used one');
      await waitFor(() => exited(0), 'the process given a level to exit');
      await turn('again', 1);
      assert.equal(given(1), undefined);
      assert.deepEqual(shown(), { ...want, effort: '' });
    });
  });
}

test('Chat here: the effort chip and the next --effort agree when a chat with a last-used level is resumed in its tab (SA-478)', async () => {
  const session = { last: 'high', project: { model: 'haiku', effortLevel: 'medium' }, managed: OPUS_MANAGED_LOW };
  await withEffortSession(session, async ({ panel, chip, given, exited, logged, turn }) => {
    await waitFor(() => chip(), 'Claude Code to report');
    await turn('hello', 0);
    assert.equal(given(0), 'high');
    await panel.onMessage({ command: 'chatModel', model: 'opus' });
    await waitFor(() => chip().modelId === 'claude-opus-5-6', 'the switch to Opus');
    logged({ type: 'user', message: { content: 'hello' }, uuid: 'he-3' }, loggedReply('hello', 'claude-opus-5-6', 'high'));

    // Claude Code exits by itself: the tab keeps its chat, whose next process gets the same level. The log changing
    // after that with no new message in it (a rename) is not the session going on elsewhere.
    await panel.onMessage({ command: 'chatSend', text: 'exit' });
    await waitFor(() => exited(0) && chip().running === false, 'the process to exit');
    assert.equal(chip().effort, 'high');
    logged({ type: 'custom-title', customTitle: 'Renamed since', sessionId: 'x' });
    await waitFor(() => panel.title === 'Renamed since', 'the rename to show');
    assert.equal(chip().effort, 'high');
    await turn('again', 1);
    assert.equal(given(1), 'high');
    assert.equal(chip().effort, 'high');

    // End chat: the next chat is a new one, on the Opus picked, which starts at the managed level.
    await panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => exited(1) && chip().running === false && !chip().finishing, 'the chat to end');
    assert.equal(chip().effort, '');
    assert.equal(chip().defaultEffort, 'low');
    await turn('once more', 2);
    assert.equal(given(2), undefined);
    assert.equal(chip().effort, '');
  });
});

test("Chat here: a chat's own replies are never taken for another writer's once its process has exited (SA-478)", async () => {
  // On Opus the managed level is what a chat taken off the tab would leave the chip on, so High says it was kept.
  const session = { last: 'high', project: { model: 'haiku', effortLevel: 'medium' }, managed: OPUS_MANAGED_LOW };
  await withEffortSession(session, async ({ state, panel, chip, given, exited, logged, turn }) => {
    await waitFor(() => chip(), 'Claude Code to report');
    await turn('hello', 0);
    await panel.onMessage({ command: 'chatModel', model: 'opus' });
    await waitFor(() => chip().modelId === 'claude-opus-5-6', 'the switch to Opus');
    // Logged after its turn's result, while the chat is idle.
    logged(loggedReply('hello', 'claude-opus-5-6', 'high'));
    // A background agent reports back: Claude Code runs a turn the chat did not send.
    state.panelPosts.length = 0;
    await turn('agent', 0);
    await waitFor(() => state.panelPosts.some((m) => m.type === 'chatLive' && m.html.split('Done.').length > 2), 'the turn of its own');
    await waitFor(() => chip().busy === false, 'that turn to end');
    logged(loggedReply('agent', 'claude-opus-5-6', 'high'), loggedReply('hand-back', 'claude-opus-5-6', 'max'));
    await waitFor(() => chip().usedEffort === 'max', 'its reply to be read');

    await panel.onMessage({ command: 'chatMode', mode: 'plan' });
    await waitFor(() => exited(0) && chip().running === false, 'the process to exit');
    state.panelPosts.length = 0;
    logged({ type: 'custom-title', customTitle: 'Read once more', sessionId: 'x' });
    await waitFor(() => panel.title === 'Read once more' && chip(), 'the log to be read after the exit');
    assert.equal(chip().effort, 'high');
    await turn('again', 1);
    assert.equal(given(1), 'high');
  });
});

test('Chat here: a message whose process died before it ran is back in the box, and one the log has a record of is not (SA-533)', async () => {
  await withEffortSession({ last: 'high' }, async ({ state, panel, exited, spawned, logged }) => {
    const box = () => state.panelPosts.filter((m) => m.type === 'chatRestore').map((m) => m.text);
    const live = () => state.panelPosts.filter((m) => m.type === 'chatLive').at(-1)?.html ?? '';
    // Sends `text` and ends the process once a turn has started; `log` writes what the log has by then.
    const die = async (text, i, log = () => {}) => {
      state.panelPosts.length = 0;
      await panel.onMessage({ command: 'chatSend', text });
      await waitFor(() => spawned[i], 'the process');
      await spawned[i].said;
      log();
      spawned[i].child.kill();
      await waitFor(() => exited(i) && /Claude Code stopped in the middle of the turn/.test(live()), 'the exit to show');
      await new Promise((r) => setTimeout(r, 20));
    };
    // Nothing in the log: the turn that had started was not its own.
    await die('hold this one', 0);
    assert.deepEqual(box(), ['hold this one']);
    assert.doesNotMatch(live(), /hold this one/, 'not in the chat as well');
    // The log has it: it ran.
    await die('hold that one', 1, () => logged({ type: 'user', message: { role: 'user', content: 'hold that one' }, uuid: 'he-9' }));
    assert.deepEqual(box(), []);
  });
});

for (const c of [
  { name: 'a start that failed', failedStart: true, error: /needs the Claude Code executable/ },
  { name: 'an exit in the middle of a turn', error: /Claude Code stopped in the middle of the turn/ },
]) {
  test(`Chat here: the error of ${c.name} stays until the next message once the session went on elsewhere (SA-478)`, async () => {
    const session = { last: 'high', project: { model: 'haiku', effortLevel: 'medium' } };
    await withEffortSession(session, async ({ state, panel, chip, reopen, spawned, given, exited, logged, turn }) => {
      const live = () => state.panelPosts.filter((m) => m.type === 'chatLive').at(-1)?.html ?? '';
      await waitFor(() => chip(), 'the chip');
      if (c.failedStart) {
        state.config.claudeCommand = path.join(state.projectsDir, 'no-claude-here.exe');
        await panel.onMessage({ command: 'chatSend', text: 'hello' });
      } else {
        await panel.onMessage({ command: 'chatSend', text: 'exit' });
        await waitFor(() => exited(0), 'the process to exit');
      }
      await waitFor(() => c.error.test(live()), 'the error');
      const started = spawned.length;
      // A reply from elsewhere is never stamped with the very millisecond the chat ended in.
      await new Promise((r) => setTimeout(r, 20));
      logged({ type: 'user', message: { content: 'elsewhere' }, uuid: 'he-3' }, loggedReply('elsewhere', 'claude-haiku-4-5', 'low'));
      await waitFor(() => chip().effort === 'low' && chip().effortLastUsed, 'the chip to follow the reply from elsewhere');
      assert.match(live(), c.error);
      // The next log update leaves it, and a page drawn anew has it.
      logged(loggedReply('later', 'claude-haiku-4-5', 'max'));
      await waitFor(() => chip().effort === 'max', 'a later reply to be read');
      assert.match(live(), c.error);
      await reopen();
      assert.match(panel.webview.html, c.error);

      state.config.claudeCommand = process.execPath;
      await turn('and here', started);
      assert.equal(given(started), 'max');
      await waitFor(() => /and here/.test(live()), 'the message');
      assert.doesNotMatch(live(), c.error);
    });
  });
}

for (const c of [
  { name: 'in the terminal it was continued in, after a mode picked while idle ended its process', exit: 'plan', terminal: true },
  { name: 'in the terminal it was continued in, after its process exited by itself', exit: 'itself', terminal: true },
  { name: 'in a terminal the tab did not start, after a mode picked while idle ended its process', exit: 'plan', terminal: false },
  { name: 'in a terminal the tab did not start, before a mode picked while idle ended its process', exit: 'plan', terminal: false, before: true },
  { name: 'in a terminal the tab did not start, before its process was killed while idle', exit: 'killed', terminal: false, before: true },
]) {
  test(`Chat here: a chat whose process has exited gives way to what the session last ran with once the session went on ${c.name} (SA-478)`, async () => {
    const session = { last: 'high', project: { model: 'haiku', effortLevel: 'medium' } };
    await withEffortSession(session, async ({ state, panel, chip, spawned, given, effortOf, exited, logged, turn }) => {
      await waitFor(() => chip(), 'the chip');
      await turn('hello', 0);
      assert.equal(given(0), 'high');
      logged({ type: 'user', message: { content: 'hello' }, uuid: 'he-0' }, loggedReply('hello', 'claude-haiku-5-5', 'high'));
      const elsewhere = () =>
        logged({ type: 'user', message: { content: 'in the terminal' }, uuid: 'he-3' }, loggedReply('elsewhere', 'claude-haiku-4-5', 'low'));
      if (c.before) {
        // The reply from elsewhere comes while the chat's process is up and idle: the process keeps its level.
        elsewhere();
        await waitFor(() => chip().usedEffort === 'low', 'the reply from elsewhere to be read');
        assert.equal(chip().effort, 'high', 'the next message would run at it');
      }
      if (c.exit === 'plan') {
        await panel.onMessage({ command: 'chatMode', mode: 'plan' });
      } else if (c.exit === 'killed') {
        spawned[0].child.kill();
      } else {
        await panel.onMessage({ command: 'chatSend', text: 'exit' });
      }
      await waitFor(() => exited(0) && chip().running === false, 'the process to exit');
      if (!c.before) {
        assert.equal(chip().effort, 'high', 'the next process would get the same level');
      }

      const goOut = async (n) => {
        await panel.onMessage({ command: 'chatToTerminal' });
        assert.equal(state.terminals.length, n);
        return state.terminals[n - 1];
      };
      const comeBack = async (t) => {
        state.panelPosts.length = 0;
        state.closeTerminal(t.terminal, { code: 0, reason: 2 });
        await waitFor(() => state.panelPosts.some((m) => m.type === 'backHere'), 'the tab to come back to Chat here');
      };
      const first = c.terminal ? await goOut(1) : undefined;
      if (first) {
        assert.equal(effortOf(first.shellArgs), 'high');
      }
      if (!c.before) {
        // A reply from elsewhere is never stamped with the very millisecond the process exited in.
        await new Promise((r) => setTimeout(r, 20));
        elsewhere();
      }
      if (first) {
        await comeBack(first);
      }
      await waitFor(() => chip()?.usedEffort === 'low', 'the reply from elsewhere to be read');
      await waitFor(() => chip().effort === 'low', 'the chip to follow it');
      assert.equal(chip().effortLastUsed, true);
      assert.equal(chip().model, 'claude-haiku-4-5', 'the model follows too');
      if (c.exit === 'plan') {
        assert.equal(chip().mode, 'plan', 'a mode picked in the tab stays');
      }
      // With no chat left in the tab, each later reply from elsewhere still reaches the chip.
      for (const effort of ['max', 'low']) {
        logged(loggedReply(`later-${effort}`, 'claude-haiku-4-5', effort));
        await waitFor(() => chip().effort === effort, `the chip to follow a later reply at ${effort}`);
      }

      const again = await goOut(c.terminal ? 2 : 1);
      assert.equal(effortOf(again.shellArgs), 'low', 'Continue in terminal');
      await comeBack(again);
      assert.equal(spawned.length, 1);
      await turn('and here', 1);
      assert.equal(given(1), 'low', 'the next message');
      assert.equal(chip().effort, 'low');
    });
  });
}

test('Chat here: what a chat left behind still showed goes with one read of the log, and its error stays (SA-503)', async () => {
  const session = { last: 'high', project: { model: 'haiku', effortLevel: 'medium' } };
  await withEffortSession(session, async ({ state, chip, spawned, exited, logged, turn }) => {
    const lives = () => state.panelPosts.filter((m) => m.type === 'chatLive');
    await waitFor(() => chip(), 'the chip');
    // Its reply never reaches the log, so the chat still shows it when the session goes on in a terminal.
    await turn('hello', 0);
    spawned[0].child.kill();
    await waitFor(() => exited(0) && chip().running === false, 'the process to exit');
    assert.match(lives().at(-1).html, /Done\./);
    await new Promise((r) => setTimeout(r, 20));
    logged({ type: 'user', message: { content: 'elsewhere' }, uuid: 'he-3' }, loggedReply('elsewhere', 'claude-haiku-4-5', 'low'));
    await waitFor(() => chip().effort === 'low', 'the chip to follow the reply from elsewhere');
    await waitFor(() => !/Done\./.test(lives().at(-1).html), 'what was left of the chat to go');
    assert.match(lives().at(-1).html, /Claude Code exited/);
    const seen = lives().length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(lives().length, seen, 'and nothing is drawn again and again');
  });
});

/**
 * A Claude Code session open in a tab, for the tests of what the tab shows once an ended chat's process has exited
 * (SA-503). The stand-in for claude.exe says "Reply to <message>." at once and finishes the turn, for a message with
 * "slow" in it only when `release()` is called; with "thinking" it waits for a `release()` before it says anything too.
 * It logs the prompt as the turn starts and the reply as it finishes, under the uuids on its stdout, and exits a moment
 * after its stdin closes. With "lost" in the message it exits with code 1 instead of finishing, the reply unlogged; with
 * "unlogged" the prompt is not logged either. No watcher fires, so the log is read only when the extension asks for it.
 * `draft` opens a new session's tab instead, whose log the stand-in starts. `hold()` makes the draws' reads of the log
 * wait until the function it returns is called; `reads.fail` makes them fail.
 */
async function withEndingChat({ draft = false } = {}, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-ending-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '8b8b8b8b-1111-4222-8333-944455555030';
  const OTHER = '8b8b8b8b-2222-4222-8333-944455555030';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  const release = path.join(root, 'release');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
const log = ${JSON.stringify(log)};
const release = ${JSON.stringify(release)};
const common = { cwd: ${JSON.stringify(repo)}, sessionId: ${JSON.stringify(ID)} };
const out = (o) => process.stdout.write(JSON.stringify({ session_id: common.sessionId, ...o }) + '\\n');
const logged = (o) => fs.appendFileSync(log, JSON.stringify({ ...common, timestamp: new Date().toISOString(), ...o }) + '\\n');
let buf = '';
let n = 0;
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (msg.type !== 'user') continue;
    const text = msg.message.content;
    const id = process.pid + '-' + ++n;
    const prompt = { type: 'user', message: { role: 'user', content: text }, uuid: 'eu-' + id };
    const reply = { type: 'assistant', message: { id: 'em-' + id, role: 'assistant', content: [{ type: 'text', text: 'Reply to ' + text + '.' }] }, uuid: 'ea-' + id };
    if (!text.includes('unlogged')) logged(prompt);
    out({ type: 'system', subtype: 'init', model: 'claude-stand-in' });
    out({ ...prompt, isReplay: true });
    const whenReleased = (then) => {
      const poll = setInterval(() => {
        if (!fs.existsSync(release)) return;
        fs.unlinkSync(release);
        clearInterval(poll);
        then();
      }, 20);
    };
    const finish = () => {
      if (/lost|unlogged/.test(text)) process.exit(1);
      logged(reply);
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    };
    const say = () => {
      out(reply);
      if (text.includes('slow')) whenReleased(finish);
      else finish();
    };
    if (text.includes('thinking')) whenReleased(say);
    else say();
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
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  const reads = { gate: undefined, fail: false };
  fsp.readFile = async (file, ...rest) => {
    if (file === log) {
      await reads.gate;
      if (reads.fail) {
        throw new Error('synthetic: the log cannot be read');
      }
    }
    return realReadFile(file, ...rest);
  };
  let openGate = () => {};
  try {
    fs.mkdirSync(repo);
    const old = new Date(Date.now() - 60_000);
    fs.mkdirSync(path.dirname(log), { recursive: true });
    writeSession(path.dirname(log), OTHER, [{ type: 'user', message: { content: 'Another session' }, cwd: repo, uuid: 'eo-1', timestamp: old.toISOString() }]);
    if (!draft) {
      writeSession(path.dirname(log), ID, [
        { type: 'user', message: { content: 'Start the ending test' }, cwd: repo, uuid: 'e-1', timestamp: old.toISOString() },
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'e-2', timestamp: old.toISOString() },
      ]);
      fs.utimesSync(log, old, old);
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
    /** Follows what a panel's page shows: `frames` has its logged part and its pending part after each change to it. */
    state.onPanel = (panel) => {
      let html = '';
      let base = '';
      let blocks = [];
      let live = '';
      panel.frames = [];
      const changed = (more) => panel.frames.push({ logged: base + blocks.join(''), live, ...more });
      Object.defineProperty(panel.webview, 'html', {
        get: () => html,
        set: (v) => {
          html = v;
          const attr = /data-composer="([^"]*)"/.exec(v)?.[1] ?? '{}';
          live = JSON.parse(attr.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')).chat?.live ?? '';
          base = v.replace(attr, '');
          blocks = [];
          changed();
        },
      });
      panel.webview.postMessage = async (m) => {
        state.panelPosts.push(m);
        if (m.type === 'chatState') {
          panel.bar = m;
        } else if (m.type === 'chatLive') {
          live = m.html;
          changed({ todos: m.todos });
        } else if (m.type === 'update') {
          m.patch?.blocks.forEach((b) => (blocks[b.index] = b.html));
          changed({ fromLive: m.fromLive, added: m.patch?.blocks.map((b) => b.index) ?? [] });
        }
      };
    };
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ name: 'repo', uri: { ...vscode.Uri.file(repo), scheme: 'file' } }];
    const open = async (id = ID, command = 'openTranscript') => {
      await state.commands[`claudeSessions.${command}`]({ sessionKey: `claude:${id}` });
      return state.panels.at(-1);
    };
    if (draft) {
      assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
    } else {
      await open();
    }
    const last = (panel) => panel.frames.at(-1);
    await body({
      state,
      panel: state.panels[0],
      open,
      OTHER,
      log,
      spawned,
      last,
      alive: (n) => spawned[n].exitCode === null && spawned[n].signalCode === null,
      reads,
      hold: () => ((reads.gate = new Promise((r) => (openGate = r))), () => ((reads.gate = undefined), openGate())),
      release: () => fs.writeFileSync(release, ''),
      /** Sends a message from the box and waits until its reply shows. */
      say: async (panel, text) => {
        await panel.onMessage({ command: 'chatSend', text });
        await waitFor(() => last(panel).live.includes(`Reply to ${text}.`), `the reply to "${text}" to show`);
      },
      /** Ends the chat mid-reply. Resolves once the bar says the reply is finishing; `ending` once the process is gone. */
      endChat: async (panel) => {
        const ending = panel.onMessage({ command: 'chatEnd' });
        await waitFor(() => panel.bar?.finishing === true, 'the bar to show the reply finishing');
        return { ending };
      },
      /** The panel's frames since `from`, none of which may leave `text` out. */
      neverBlank: (panel, from, text) =>
        panel.frames.slice(from).forEach((f, i) => assert.ok(f.logged.includes(text) || f.live.includes(text), `"${text}" is missing after change ${i}: ${f.live}`)),
      /** That the logged entry with `text` came in marked as one that was on screen live. */
      cameFromLive: (panel, text) => {
        const at = panel.frames.findIndex((f) => f.logged.includes(text));
        const f = panel.frames[at];
        assert.ok(f, `"${text}" is not in the logged part`);
        assert.ok(f.fromLive?.length, `"${text}" would play the entrance animation`);
        assert.deepEqual(f.fromLive, f.added.filter((i) => f.fromLive.includes(i)));
      },
    });
    openGate();
    await deactivateBundle();
    assert.deepEqual(state.errors, []);
  } finally {
    openGate();
    fsp.readFile = realReadFile;
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
}

/** How often `text` is in `html`. */
const timesIn = (html, text) => html.split(text).length - 1;

for (const hidden of [false, true]) {
  test(`Chat here: after End chat the reply stays until the logged one takes its place${hidden ? ', in a tab that is not in front' : ''} (SA-503)`, async () => {
    await withEndingChat({}, async ({ panel, say, endChat, release, last, alive, neverBlank, cameFromLive }) => {
      await say(panel, 'slow one');
      if (hidden) {
        panel.visible = false;
        panel.active = false;
      }
      const from = panel.frames.length;
      const { ending } = await endChat(panel);
      release();
      await ending;
      assert.ok(!alive(0));
      assert.equal(panel.bar.finishing, false, 'the bar does not wait for the log');
      await waitFor(() => last(panel).logged.includes('Reply to slow one.') && !last(panel).live, 'the logged reply to take over');
      neverBlank(panel, from, 'Reply to slow one.');
      cameFromLive(panel, 'Reply to slow one.');
      assert.equal(timesIn(last(panel).logged, 'Reply to slow one.'), 1);
      assert.equal(last(panel).todos, '');
    });
  });
}

for (const c of [
  { name: 'the log has only the prompt', text: 'slow lost one', prompt: true },
  { name: 'the log did not change', text: 'slow unlogged one', prompt: false },
  { name: 'the log cannot be read', text: 'slow one', fail: true, prompt: false },
]) {
  test(`Chat here: after End chat a reply the page cannot get from the log goes once that was tried: ${c.name} (SA-503)`, async () => {
    await withEndingChat({}, async ({ panel, say, endChat, release, last, alive, reads }) => {
      await say(panel, c.text);
      const { ending } = await endChat(panel);
      reads.fail = !!c.fail;
      const from = panel.frames.length;
      release();
      await ending;
      assert.ok(!alive(0));
      assert.ok(panel.frames.slice(from).some((f) => f.live.includes('Reply to')), 'still shown as the process exited');
      await waitFor(() => !last(panel).live, 'the live reply to go');
      assert.ok(!last(panel).logged.includes('Reply to slow'), 'not kept as if it were logged');
      assert.equal(last(panel).logged.includes(c.text), c.prompt);
    });
  });
}

test('Chat here: after End chat a message that waited shows below the old reply, with the new chat at work, and nothing shows twice (SA-503)', async () => {
  await withEndingChat({}, async ({ panel, say, endChat, release, last, spawned, hold, neverBlank, cameFromLive }) => {
    await say(panel, 'slow one');
    const from = panel.frames.length;
    const { ending } = await endChat(panel);
    const sent = panel.onMessage({ command: 'chatSend', text: 'slow two, thinking' });
    await waitFor(() => /waits for the previous reply to finish/.test(last(panel).live), 'the message to wait');
    const letGo = hold();
    release();
    await ending;
    await sent;
    await waitFor(() => spawned.length === 2 && last(panel).live.includes('chat-typing'), 'the new chat to show its working dots');
    assert.ok(last(panel).live.indexOf('Reply to slow one.') >= 0, 'the old reply is still there');
    assert.ok(last(panel).live.indexOf('Reply to slow one.') < last(panel).live.indexOf('chat-typing'), 'above the dots');
    release();
    await waitFor(() => last(panel).live.includes('Reply to slow two, thinking.'), 'the new chat to reply');
    const both = panel.frames.slice(from).filter((f) => f.live.includes('Reply to slow one.') && /slow two/.test(f.live));
    for (const f of both) {
      assert.ok(f.live.indexOf('Reply to slow one.') < f.live.indexOf('slow two'), 'the old reply stays above the new message');
    }
    letGo();
    await waitFor(() => last(panel).logged.includes('Reply to slow one.') && !last(panel).live.includes('slow one'), 'the logged reply to take over');
    neverBlank(panel, from, 'Reply to slow one.');
    cameFromLive(panel, 'Reply to slow one.');
    assert.equal(timesIn(last(panel).live, 'Reply to slow two, thinking.'), 1, 'the new chat is left as it was');
    release();
  });
});

test('Chat here: a message sent by hand before the ended chat is read from the log shows once, below the old reply (SA-503)', async () => {
  await withEndingChat({}, async ({ panel, say, endChat, release, last, spawned, hold, neverBlank, cameFromLive }) => {
    await say(panel, 'slow one');
    const from = panel.frames.length;
    const { ending } = await endChat(panel);
    const letGo = hold();
    release();
    await ending;
    assert.equal(panel.bar.finishing, false);
    assert.ok(last(panel).live.includes('Reply to slow one.'));
    const at = panel.frames.length;
    await panel.onMessage({ command: 'chatSend', text: 'by hand, slow' });
    await waitFor(() => spawned.length === 2 && last(panel).live.includes('Reply to by hand, slow.'), 'the new chat to reply');
    for (const f of panel.frames.slice(at)) {
      assert.equal(timesIn(f.live, 'Reply to slow one.'), 1);
      assert.ok(!f.live.includes('by hand') || f.live.indexOf('Reply to slow one.') < f.live.indexOf('by hand'), 'the old reply stays above');
    }
    letGo();
    await waitFor(() => last(panel).logged.includes('Reply to slow one.') && !last(panel).live.includes('slow one'), 'the logged reply to take over');
    neverBlank(panel, from, 'Reply to slow one.');
    cameFromLive(panel, 'Reply to slow one.');
    const { logged, live } = last(panel);
    assert.equal((logged + live).match(/class="bubble">(?:<[^>]+>)*by hand/g)?.length, 1, 'the new prompt shows once');
    assert.equal(timesIn(live, 'Reply to by hand, slow.'), 1);
    release();
  });
});

test('Chat here: a tab that took up an ended chat keeps its reply until the log has it, and a closed or switched one is left alone (SA-503)', async () => {
  await withEndingChat({}, async ({ state, panel, open, OTHER, say, endChat, release, last, hold, neverBlank, cameFromLive }) => {
    // The tab closed mid-reply and the session opened again, in a preview tab.
    await say(panel, 'slow one');
    const { ending } = await endChat(panel);
    panel.dispose();
    const second = await open();
    assert.notEqual(second, panel);
    await waitFor(() => last(second)?.live.includes('Reply to slow one.'), 'the reopened tab to show the finishing reply');
    const from = second.frames.length;
    const closedAt = panel.frames.length;
    release();
    await ending;
    await waitFor(() => last(second).logged.includes('Reply to slow one.') && !last(second).live, 'the logged reply to take over');
    neverBlank(second, from, 'Reply to slow one.');
    cameFromLive(second, 'Reply to slow one.');
    assert.equal(panel.frames.length, closedAt, 'nothing goes to the closed tab');

    // The preview tab switches to another session before the read is drawn: nothing of the ended chat goes with it.
    await say(second, 'slow two');
    const { ending: ending2 } = await endChat(second);
    second.dispose();
    const third = await open();
    const letGo = hold();
    release();
    await ending2;
    await waitFor(() => third.bar?.finishing === false, 'the process to be gone');
    assert.ok(last(third).live.includes('Reply to slow two.'));
    const switching = open(OTHER);
    letGo();
    await switching;
    assert.equal(state.panels.at(-1), third, 'the preview tab took the other session');
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(third.webview.html.includes('Another session'));
    assert.equal(last(third).live, '');
    assert.ok(!last(third).logged.includes('Reply to slow two.'));
  });
});

test("Chat here: End chat in a new session's first reply keeps the reply as the tab takes the session (SA-503)", async () => {
  await withEndingChat({ draft: true }, async ({ panel, say, endChat, release, last, neverBlank }) => {
    await waitFor(() => panel.frames.length, 'the new tab to be drawn');
    await say(panel, 'slow one');
    const from = panel.frames.length;
    const { ending } = await endChat(panel);
    release();
    await ending;
    await waitFor(() => last(panel).logged.includes('Reply to slow one.') && !last(panel).live, 'the logged reply to take over');
    neverBlank(panel, from, 'Reply to slow one.');
  });
});

test('Chat here: End chat with nothing left to log reads no log, and neither does closing the window mid-reply (SA-503)', async () => {
  await withEndingChat({}, async ({ state, panel, last, log, alive, say, release }) => {
    await panel.onMessage({ command: 'chatSend', text: 'quick' });
    await waitFor(() => panel.bar?.running && panel.bar.busy === false && last(panel).live.includes('Reply to quick.'), 'the turn to end');
    await state.commands['claudeSessions.refresh']();
    await waitFor(() => last(panel).logged.includes('Reply to quick.') && !last(panel).live, 'the log to be read');
    const more = (n) => fs.appendFileSync(log, JSON.stringify({ type: 'assistant', message: { id: `x${n}`, content: [{ type: 'text', text: `Unread ${n}.` }] }, uuid: `x-${n}`, timestamp: new Date().toISOString() }) + '\n');
    more(1);
    await panel.onMessage({ command: 'chatEnd' });
    assert.ok(!alive(0));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!last(panel).logged.includes('Unread 1.'), 'no read of its own');

    await say(panel, 'slow end');
    more(2);
    release();
    await deactivateBundle();
    assert.ok(!alive(1));
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!last(panel).logged.includes('Unread 2.'), 'no read as the window closes');
  });
});

test("following Claude Code's settings: the mode picker's tooltip names the settings file only while Claude Code reports the mode it gives (SA-209)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-reported-mode-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ids = ['8a8a8a8a-1111-4222-8333-944455556673', '8a8a8a8a-1111-4222-8333-944455556674'];
  // A stand-in for claude.exe that starts each turn with an init in the mode the file `report-mode` names, then ends it.
  const reportMode = path.join(root, 'report-mode');
  const standIn = path.join(root, 'stand-in.js');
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
    if (msg.type !== 'user') continue;
    out({ type: 'system', subtype: 'init', session_id: 'reported-mode-session', model: 'claude-test', permissionMode: fs.readFileSync(${JSON.stringify(reportMode)}, 'utf8') });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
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
    // The project's settings give Auto.
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'auto' } }));
    const old = new Date(Date.now() - 60_000);
    for (const id of ids) {
      const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
      writeSession(path.dirname(log), id, [
        { type: 'user', message: { content: 'Reported mode test' }, cwd: repo, uuid: `rm-1-${id}`, timestamp: old.toISOString() },
        { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: `rm-2-${id}`, timestamp: old.toISOString() },
      ]);
      fs.utimesSync(log, old, old);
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
    };
    await activateWithSidebar(state);
    const fromFile = "from the project's .claude/settings.json";
    /** Opens session `id`'s transcript, sends a message, and gives the chat bar's state once the turn has ended. */
    const turnIn = async (id) => {
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
      const panel = state.panels.at(-1);
      const html = panel.webview.html.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
      assert.match(html, /"chat":\{"mode":"auto"/, 'before the first message: the mode the file gives');
      assert.ok(html.includes(`"modeSource":"${fromFile}"`), 'before the first message: the file is named');
      const n = state.panelPosts.length;
      await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'auto' });
      await waitFor(() => state.panelPosts.slice(n).some((m) => m.type === 'chatState' && m.running && m.last), 'the turn to end');
      return state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    };

    // Claude Code takes the file's Auto: the tooltip still names the file.
    fs.writeFileSync(reportMode, 'auto');
    const took = await turnIn(ids[0]);
    assert.equal(took.mode, 'auto');
    assert.equal(took.modeDefault, true);
    assert.equal(took.modeSource, fromFile);

    // Claude Code does not take it and starts in its default: the picker shows Ask me, and no file is named for it.
    fs.writeFileSync(reportMode, 'default');
    const refused = await turnIn(ids[1]);
    assert.equal(refused.mode, 'ask');
    assert.equal(refused.modeDefault, true, 'still no mode picked');
    assert.equal(refused.modeSource, "Claude Code reports this mode, not the one its settings files give");
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('an alias key under modelSettings counts for a newer model of its family once the chat reports it (SA-237)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-alias-effort-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const id = '8a8a8a8a-1111-4222-8333-944455556675';
  // A stand-in that reports a newer Opus than the extension's alias table knows, then ends the turn.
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
    out({ type: 'system', subtype: 'init', session_id: 'alias-effort-session', model: 'claude-opus-9-1', permissionMode: 'default' });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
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
  const savedEnv = { ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL, CLAUDE_CODE_EFFORT_LEVEL: process.env.CLAUDE_CODE_EFFORT_LEVEL, ANTHROPIC_DEFAULT_OPUS_MODEL: process.env.ANTHROPIC_DEFAULT_OPUS_MODEL };
  for (const k of Object.keys(savedEnv)) delete process.env[k];
  try {
    // The settings' model is that Opus by its full name; its effort is set under the alias only.
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-9-1', effortLevel: 'low', modelSettings: { opus: { effortLevel: 'high' } } }));
    const old = new Date(Date.now() - 60_000);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Alias effort test' }, cwd: repo, uuid: 'ae-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'ae-2', timestamp: old.toISOString() },
    ]);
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const panel = state.panels[0];
    // Before any message, nothing reports the model: the alias is what the copied table has it stand for, not this one.
    const html = panel.webview.html.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    assert.match(html, /"defaultEffort":"low"/);
    const n = state.panelPosts.length;
    await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'ask' });
    await waitFor(() => state.panelPosts.slice(n).some((m) => m.type === 'chatState' && m.running && m.last), 'the turn to end');
    // The chat reports the newer Opus: the `opus` key counts for it.
    const s = state.panelPosts.filter((m) => m.type === 'chatState').at(-1);
    assert.equal(s.defaultEffort, 'high');
    assert.match(s.defaultEffortSource, /for opus under modelSettings/);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a setting left unset follows the user's Claude Code settings, even when VS Code still has an earlier version's default", async () => {
  // After an update applied with Restart Extensions, VS Code keeps the replaced version's default for a setting until
  // the window reloads: `get` gives 0.5.100's `ask` for claudeSessions.chatPermissionMode (SA-207). Only the user's
  // ~/.claude/settings.json (CLAUDE_CONFIG_DIR here) sets a mode, and no project settings do.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-stale-default-'));
  const projectsDir = path.join(root, 'claude');
  const configDir = path.join(root, 'config');
  const repo = path.join(root, 'repo');
  const id = '8a8a8a8a-1111-4222-8333-944455556672';
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'auto' } }));
    const old = new Date(Date.now() - 60_000);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    writeSession(path.dirname(log), id, [
      { type: 'user', message: { content: 'Stale default test' }, cwd: repo, uuid: 'sd-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'sd-2', timestamp: old.toISOString() },
    ]);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath, reuseTranscriptTab: false },
      registeredDefaults: { chatPermissionMode: 'ask' },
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
    const page = (panel) => panel.webview.html.replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    /** Before any message, the tab shows Auto from the user's settings, marked as Claude Code's default. */
    const showsUserAuto = (panel, where) => {
      const html = page(panel);
      assert.match(html, /"chat":\{"mode":"auto"/, `${where}: the mode before the first message`);
      assert.match(html, /"modeDefault":true/, `${where}: not marked as Claude Code's default`);
      assert.match(html, /"modeSource":"from your ~\/\.claude\/settings\.json"/, `${where}: where the mode came from`);
    };
    const sendFrom = async (panel, text) => {
      const n = spawned.length;
      await panel.onMessage({ command: 'chatSend', text, permissionMode: 'auto' });
      await waitFor(() => spawned.length > n, `Claude Code to start for "${text}"`);
      return spawned[n];
    };

    // Chat here on an existing session's transcript.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const existing = state.panels.at(-1);
    showsUserAuto(existing, 'an existing session');
    const resumed = await sendFrom(existing, 'hello');
    assert.ok(resumed.includes('--resume'), resumed.join(' '));
    assert.ok(!resumed.includes('--permission-mode'), `an existing session started with ${resumed.join(' ')}`);

    // New Session, Chat Here: the sidebar's button and the command palette both run this command.
    assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
    const fresh = state.panels.at(-1);
    await waitFor(() => fresh.webview.html.includes('id="composer"'), 'the new tab to be drawn');
    showsUserAuto(fresh, 'a new session');
    const started = await sendFrom(fresh, 'new');
    assert.ok(!started.includes('--resume'), started.join(' '));
    assert.ok(!started.includes('--permission-mode'), `a new session started with ${started.join(' ')}`);

    // A mode the user set still wins, whatever Claude Code's settings say.
    state.config.chatPermissionMode = 'ask';
    assert.equal(await state.commands['claudeSessions.newChatSession'](), true);
    const set = page(state.panels.at(-1));
    assert.match(set, /"chat":\{"mode":"ask"/);
    assert.match(set, /"modeDefault":false/);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    await stopStandInsAndRemove(root);
  }
});

test('Chat here with a Copilot CLI session ignores claudeSessions.chatPermissionMode: it starts in Ask me', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-mode-'));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const ID = 'c1c1c1c1-1111-4222-8333-944455556666';
  const sessionDir = path.join(copilotDir, 'session-state', ID);
  const log = path.join(sessionDir, 'events.jsonl');
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  // Copilot CLI's command line is recorded; the process is a node that exits at once.
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.some((a) => String(a).startsWith('--resume='))) {
      return realSpawn(exe, args, opts);
    }
    spawned.push(args);
    return realSpawn(process.execPath, ['-e', ''], opts);
  };
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'workspace.yaml'), `id: ${ID}\ncwd: ${repo}\nsummary: "Copilot start mode test"\n`);
    const t0 = new Date(Date.now() - 120_000).toISOString();
    fs.writeFileSync(
      log,
      [
        { type: 'session.start', data: { sessionId: ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
        { type: 'user.message', data: { content: 'Start the Copilot start mode test' }, id: 'e-2', timestamp: t0 },
        { type: 'assistant.message', data: { messageId: 'm0', content: 'Ready.', toolRequests: [] }, id: 'e-3', timestamp: t0 },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(log, old, old);
    const state = {
      projectsDir: path.join(root, 'claude'),
      // "all" is a Copilot CLI mode name too (Allow all tools): the setting is Claude Code's only, whatever it says.
      config: { copilotDir, vscodeUserDir: path.join(root, 'none'), copilotCommand: process.execPath, chatPermissionMode: 'all' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    const open = () => state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const pageMode = (panel) => /&quot;chat&quot;:\{&quot;mode&quot;:&quot;(\w+)&quot;/.exec(panel.webview.html)?.[1];
    await open();
    const panel = state.panels[0];
    assert.equal(pageMode(panel), 'ask', 'the picker starts in Ask me');
    // A message with no mode from the page runs in the tab's own mode: no tool flag, and no Claude Code flag.
    await panel.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => spawned.length === 1, 'Copilot CLI to start');
    assert.ok(!spawned[0].some((a) => /^--allow-(all-tools|tool)/.test(a)), `tools were allowed: ${spawned[0].join(' ')}`);
    assert.ok(!spawned[0].includes('--permission-mode'), 'Copilot CLI was given a Claude Code permission mode');
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root);
  }
});
