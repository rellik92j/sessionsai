// Fork Session (SA-737) in the bundled extension against a fake VS Code API (test/helpers/activation.js), with the
// end-to-end tests' stand-in as Claude Code: the tab before the fork starts, the fork it becomes, and what stays with the
// original. How a fork starts and what may go wrong is in forkStart.test.js and claudeChat.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const { stopStandInsAndRemove, waitFor, deactivateBundle, activateWithSidebar } = require('./helpers/activation');

const ORIGINAL = '7f7f7f7f-1111-4222-8333-944455556601';
const at = (s) => new Date(Date.UTC(2026, 10, 1, 9, 0, s)).toISOString();
const user = (uuid, parentUuid, content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, uuid, parentUuid, timestamp: at(1), isSidechain: false, permissionMode: 'plan', ...extra });
const said = (uuid, parentUuid, text, stop_reason = 'end_turn') => ({ type: 'assistant', message: { id: `m-${uuid}`, role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text }], stop_reason }, uuid, parentUuid, timestamp: at(2), isSidechain: false });
const calls = (uuid, parentUuid) => ({ type: 'assistant', message: { id: `m-${uuid}`, role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'tool_use', id: `t-${uuid}`, name: 'Bash', input: { command: 'sleep 9' } }], stop_reason: 'tool_use' }, uuid, parentUuid, timestamp: at(3), isSidechain: false });

/** The bundle with one session, and `run(kit)`; each Claude Code process is the stand-in, on a config folder of its own. */
async function withOriginal(records, run, more = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-fork-tab-'));
  const projectsDir = path.join(root, 'projects');
  const repo = path.join(root, 'repo');
  const events = path.join(root, 'events.jsonl');
  const file = path.join(projectsDir, 'C--repo', `${ORIGINAL}.jsonl`);
  const realSpawn = cp.spawn;
  const starts = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    starts.push(args);
    return realSpawn(process.execPath, [path.join(__dirname, 'e2e', 'stand-in-claude.mjs'), ...args], { ...opts, env: { ...(opts.env ?? process.env), CLAUDE_CONFIG_DIR: root, SESSIONSAI_E2E_EVENTS: events } });
  };
  const state = {
    projectsDir,
    config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    warnings: [],
    terminals: [],
    infos: [],
    ...more,
  };
  try {
    fs.mkdirSync(repo);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const write = (...recs) => fs.appendFileSync(file, recs.map((r) => `${JSON.stringify({ cwd: repo, sessionId: ORIGINAL, ...r })}\n`).join(''));
    write(...records);
    const { vscode } = await activateWithSidebar(state);
    vscode.window.showWarningMessage = async (message, options) => void state.warnings.push([message, options?.detail].join('\n'));
    const posted = (type) => state.panelPosts.filter((m) => m.type === type);
    await run({
      root,
      state,
      file,
      starts,
      write,
      posted,
      noted: (event) => (fs.existsSync(events) ? fs.readFileSync(events, 'utf8') : '').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event === event),
      fork: () => state.commands['claudeSessions.forkSession']({ sessionKey: `claude:${ORIGINAL}` }),
      reload: () => state.commands['claudeSessions.refresh'](),
      logs: () => fs.readdirSync(projectsDir).flatMap((d) => fs.readdirSync(path.join(projectsDir, d)).filter((n) => n.endsWith('.jsonl'))),
      notice: () => posted('chatLive').at(-1)?.html ?? '',
      send: (panel, text) => panel.onMessage({ command: 'chatSend', text }),
    });
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root);
  }
}
const FIRST = [user('p1', null, 'Plan the release'), said('a1', 'p1', 'Here is the plan.')];
const NOT_STARTED = 'This fork has not started.';

test('Fork Session: a tab with the conversation so far, which its first message makes a session of its own', async () => {
  await withOriginal(FIRST, async ({ state, file, starts, logs, posted, fork, reload, send, notice }) => {
    const before = fs.readFileSync(file);
    await fork();
    const [panel] = state.panels;
    assert.equal(panel.title, 'Fork: Plan the release');
    const page = panel.webview.html;
    for (const part of ['Here is the plan.', NOT_STARTED, 'Not started', 'Forked from Plan the release', 'placeholder="Message to start the fork"', '&quot;draft&quot;:&quot;fork&quot;']) {
      assert.ok(page.includes(part), part);
    }
    assert.doesNotMatch(page, /data-cmd="(resume|rename|copyId|continueInNewSession)"/);
    assert.deepEqual([starts.length, logs()], [0, [`${ORIGINAL}.jsonl`]], 'nothing runs, and nothing is written');
    // What the original has no say in here: its own actions, and the two commands that would leave the conversation behind.
    await panel.onMessage({ command: 'chatRewind', uuid: 'p1' });
    await send(panel, '/clear');
    assert.match(notice(), /it would leave the conversation above behind/);
    await send(panel, '/rewind');
    assert.match(notice(), /Rewind works here once the fork has started/);
    await panel.onMessage({ command: 'chatRemote', on: true });
    assert.match(notice(), /once this session has started/);
    assert.equal(starts.length, 0);

    await send(panel, 'Now in the fork');
    await waitFor(() => starts.length === 1, 'the fork to start');
    const args = starts[0];
    const after = (flag) => args[args.indexOf(flag) + 1];
    const id = after('--session-id');
    assert.deepEqual([after('--resume'), args.includes('--fork-session'), after('--name')], [ORIGINAL, true, 'Fork: Plan the release']);
    assert.ok(!args.includes('--resume-session-at'));
    assert.equal(after('--permission-mode'), 'plan', 'the mode the original ran in');
    await waitFor(() => !notice().includes(NOT_STARTED), 'the notice to go');
    const taken = `data-session="claude:${id}" data-adopted-from="claude:new-`;
    for (let i = 0; i < 100 && !panel.webview.html.includes(taken); i++) {
      await reload();
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(panel.webview.html.includes(taken), 'the tab took the fork');
    assert.ok(panel.webview.html.includes('Here is the plan.'));
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the turn to end');
    // Another start goes on in the fork.
    await panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => posted('chatState').at(-1)?.running === false, 'the chat to end');
    await send(panel, 'And again');
    await waitFor(() => starts.length === 2, 'the second process');
    assert.equal(starts[1][starts[1].indexOf('--resume') + 1], id);
    assert.ok(!starts[1].some((a) => ['--fork-session', '--session-id', '--name'].includes(a)));
    assert.deepEqual(logs().sort(), [`${ORIGINAL}.jsonl`, `${id}.jsonl`].sort(), 'one fork');
    assert.ok(fs.readFileSync(file).equals(before), "the original's log is as it was");
    assert.deepEqual(state.warnings, [], 'nothing was asked');
  });
});

test('Fork Session: closed before its first message, the tab leaves nothing behind', async () => {
  await withOriginal(FIRST, async ({ state, starts, logs, fork }) => {
    await fork();
    state.panels[0].dispose();
    assert.deepEqual([starts.length, logs()], [0, [`${ORIGINAL}.jsonl`]]);
  });
});

test('Fork Session: until its first message the tab follows the original, not at every change; and starts from what is there then', async () => {
  await withOriginal(FIRST, async ({ state, file, starts, logs, write, posted, fork, reload, send }) => {
    const reads = [];
    await fork();
    const [panel] = state.panels;
    const shows = (text) => posted('update').some((m) => JSON.stringify(m).includes(text)) || panel.webview.html.includes(text);
    const real = fs.promises.readFile;
    fs.promises.readFile = (f, ...rest) => (f === file && rest[0] === undefined && reads.push(Date.now()), real(f, ...rest));
    try {
      for (let i = 0; i < 8; i++) {
        write(user(`q${i}`, i ? `b${i - 1}` : 'a1', `Later ${i}`), said(`b${i}`, `q${i}`, `Answer ${i}`));
        await reload();
        await new Promise((r) => setTimeout(r, 100));
      }
      await waitFor(() => shows('Answer 7'), 'the later turns');
      const tabReads = reads.filter((t, i) => !i || t - reads[i - 1] > 20);
      assert.ok(tabReads.length >= 1 && tabReads.length <= 3, `read ${tabReads.length} times for 8 changes`);
    } finally {
      fs.promises.readFile = real;
    }
    await send(panel, 'Now in the fork');
    await waitFor(() => logs().length === 2, 'the fork to start');
    assert.equal(starts.length, 1);
    // Its own from here on.
    write(user('q9', 'b7', 'Only in the original'), said('b9', 'q9', 'Not for the fork'));
    await reload();
    await new Promise((r) => setTimeout(r, 2500));
    assert.ok(!shows('Not for the fork'));
  });
});

test('Fork Session: a turn that runs in the original is left out, and with nothing before it the fork is refused', async () => {
  const live = (root, status) => {
    // A Claude Code process with the original open, as its registry file says: this one's own pid, so it is alive.
    fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(root, 'sessions', `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: ORIGINAL, cwd: root, startedAt: Date.now(), updatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli', status }));
  };
  await withOriginal([...FIRST, user('p2', 'a1', 'Do step one'), calls('c2', 'p2')], async ({ root, state, starts, fork, send }) => {
    live(root, 'busy');
    await fork();
    const [panel] = state.panels;
    assert.ok(panel.webview.html.includes('That turn is not part of the fork.'));
    assert.ok(!panel.webview.html.includes('Do step one'));
    await send(panel, 'Instead');
    await waitFor(() => starts.length === 1, 'the fork to start');
    assert.equal(starts[0][starts[0].indexOf('--resume-session-at') + 1], 'a1');
    assert.deepEqual(state.warnings, [], 'the original may stay open');
  });
  await withOriginal([user('p1', null, 'Plan the release'), calls('c1', 'p1')], async ({ root, state, fork }) => {
    live(root, 'busy');
    await fork();
    assert.equal(state.panels.length, 0);
    assert.match(state.infos.at(-1), /still answering this session's first message/);
  });
});

test('Fork Session: with the original gone the message comes back and says why, and the page stays', async () => {
  await withOriginal(FIRST, async ({ state, file, starts, posted, fork, reload, send, notice }) => {
    await fork();
    const [panel] = state.panels;
    fs.rmSync(file);
    await reload();
    await send(panel, 'Too late');
    await waitFor(() => posted('chatRestore').length, 'the message to come back');
    assert.match(JSON.stringify(posted('chatRestore').at(-1)), /Too late/);
    await waitFor(() => /the original session(&#39;|')s log is gone\. Your message is back in the box\./.test(notice()), 'the reason');
    assert.equal(starts.length, 0);
    assert.ok(panel.webview.html.includes('Here is the plan.'));
  });
});

test("Fork Session: rewinding files in the fork says that the original's later changes go too", async () => {
  // The original was itself started with /clear, so its fork's record opens with that entry (docs/dev/claude-fork.md section 6).
  const cleared = { type: 'claude_code_session', id: '7f7f7f7f-1111-4222-8333-944455556602', via: 'clear' };
  const from = (sessions) => ({ type: 'derived-from', v: 1, sessions });
  await withOriginal([from([cleared]), ...FIRST], async ({ root, state, starts, posted, noted, fork, reload, send }) => {
    await fork();
    const [panel] = state.panels;
    await send(panel, 'Edit file notes, please.');
    await waitFor(() => starts.length === 1 && noted('edit-asked').length === 1, 'the edit to be asked about');
    await panel.onMessage({ command: 'chatPermission', requestId: noted('edit-asked')[0].requestId, allow: true });
    await waitFor(() => posted('chatState').at(-1)?.busy === false, 'the turn to end');
    const id = starts[0][starts[0].indexOf('--session-id') + 1];
    const own = fs.readdirSync(path.join(root, 'projects')).map((d) => path.join(root, 'projects', d, `${id}.jsonl`)).find((p) => fs.existsSync(p));
    fs.appendFileSync(own, `${JSON.stringify({ sessionId: id, ...from([cleared, { type: 'claude_code_session', id: ORIGINAL, via: 'fork' }]) })}\n`);
    for (let i = 0; i < 100 && !panel.webview.html.includes(`data-session="claude:${id}"`); i++) {
      await reload();
      await new Promise((r) => setTimeout(r, 50));
    }
    await reload();
    const prompt = fs.readFileSync(own, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'user' && JSON.stringify(r.message).includes('Edit file notes'));
    await panel.onMessage({ command: 'chatRewind', uuid: prompt.uuid, seen: prompt.uuid, prompt: 'Edit file notes, please.' });
    await waitFor(() => state.warnings.length === 1, 'the question');
    assert.match(state.warnings[0], /This session is a fork, and its files are shared with the original\./);
  });
});

/** A reply of `model` after `tokens` of context. */
const replied = (model, tokens) => {
  const r = said('a1', 'p1', 'Here is the plan.');
  return { ...r, message: { ...r.message, model, usage: { input_tokens: 10, cache_read_input_tokens: tokens, output_tokens: 5 } } };
};

test('Fork Session: a fork starts with the --model that going on in the original gets, so never in a smaller window', async () => {
  for (const [settings, model, tokens, expected] of [
    // It may have run with the 1M window, which its log does not say: naming it could take that window away.
    ['haiku', 'claude-sonnet-4-5', 190_000, undefined],
    ['haiku', 'claude-sonnet-4-5', 210_000, 'claude-sonnet-4-5[1m]'],
    ['sonnet', 'claude-haiku-4-5', 50_000, 'claude-haiku-4-5'],
    ['claude-haiku-4-5', 'claude-haiku-4-5', 50_000, undefined],
  ]) {
    await withOriginal([FIRST[0], replied(model, tokens)], async ({ root, state, file, starts, fork, reload, send }) => {
      fs.mkdirSync(path.join(root, 'repo', '.claude'));
      fs.writeFileSync(path.join(root, 'repo', '.claude', 'settings.json'), JSON.stringify({ model: settings }));
      // Not written just now, or the original's tab asks before it sends.
      fs.utimesSync(file, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
      await reload();
      await fork();
      await send(state.panels[0], 'In the fork');
      await waitFor(() => starts.length === 1, 'the fork to start');
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ORIGINAL}` });
      await send(state.panels[1], 'In the original');
      await waitFor(() => starts.length === 2, 'the original to go on');
      const [forked, resumed] = starts.map((args) => (args.includes('--model') ? args[args.indexOf('--model') + 1] : undefined));
      assert.deepEqual([starts[0].includes('--fork-session'), starts[1].includes('--fork-session')], [true, false]);
      assert.equal(resumed, expected, `${model} at ${tokens}, resumed`);
      assert.equal(forked, resumed, `${model} at ${tokens}, forked`);
    });
  }
});

test('Fork Session: what is picked in the original\'s own tab goes along', async () => {
  await withOriginal(
    FIRST,
    async ({ state, starts, fork, send }) => {
      await fork();
      await send(state.panels[0], 'As it was');
      await waitFor(() => starts.length === 1, 'the fork to start');
      const flag = (i, name) => (starts[i].includes(name) ? starts[i][starts[i].indexOf(name) + 1] : undefined);
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ORIGINAL}` });
      const own = state.panels[1];
      await own.onMessage({ command: 'chatMode', mode: 'acceptEdits' });
      await own.onMessage({ command: 'chatModel', model: 'opus' });
      await own.onMessage({ command: 'chatEffort', effort: 'low' });
      await fork();
      await send(state.panels[2], 'As picked');
      await waitFor(() => starts.length === 2, 'the second fork');
      assert.deepEqual(['--permission-mode', '--model', '--effort'].map((f) => flag(1, f)), ['acceptEdits', 'opus', 'low']);
      assert.notEqual(flag(0, '--session-id'), flag(1, '--session-id'));
    },
  );
});

test('Fork Session is in the card menu and in the transcript’s ⌄, for Claude Code sessions only', async () => {
  const menus = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes.menus;
  assert.match(menus['webview/context'].find((m) => m.command === 'claudeSessions.forkSession').when, /webviewSection == 'session' && sessionSource == 'claude'/);
  assert.equal(menus.commandPalette.find((m) => m.command === 'claudeSessions.forkSession').when, 'false');
  await withOriginal(FIRST, async ({ state }) => {
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ORIGINAL}` });
    let row;
    state.pick = (items) => (row = items.find((i) => /Fork Session/.test(i.label)));
    await state.panels[0].onMessage({ command: 'continueInNewSessionWithModel' });
    assert.equal(row.detail, 'In a new Chat here tab. This session does not change.');
    assert.equal(state.panels[1].title, 'Fork: Plan the release');
    assert.ok(!state.panels[0].disposed, "the original's tab stays");
    // From the card's menu the picker has no such row: the menu has its own.
    row = undefined;
    await state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${ORIGINAL}` });
    assert.equal(row, undefined);
  });
});
