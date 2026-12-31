// Fork Session (SA-737) in the bundled extension against a fake VS Code API (test/helpers/activation.js), with the
// end-to-end tests' stand-in as Claude Code: the tab before the fork starts, the fork it becomes, and what stays with the
// original. How a fork starts and what may go wrong is in forkStart.test.js and claudeChat.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const cp = require('child_process');
const { stopStandInsAndRemove, waitFor, stateSinceSent, deactivateBundle, activateWithSidebar, defaultsProbe } = require('./helpers/activation');

const ORIGINAL = '7f7f7f7f-1111-4222-8333-944455556601';
const at = (s) => new Date(Date.UTC(2026, 10, 1, 9, 0, s)).toISOString();
const user = (uuid, parentUuid, content, extra = {}) => ({ type: 'user', message: { role: 'user', content }, uuid, parentUuid, timestamp: at(1), isSidechain: false, permissionMode: 'plan', ...extra });
const said = (uuid, parentUuid, text, stop_reason = 'end_turn') => ({ type: 'assistant', message: { id: `m-${uuid}`, role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text }], stop_reason }, uuid, parentUuid, timestamp: at(2), isSidechain: false });
const calls = (uuid, parentUuid) => ({ type: 'assistant', message: { id: `m-${uuid}`, role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'tool_use', id: `t-${uuid}`, name: 'Bash', input: { command: 'sleep 9' } }], stop_reason: 'tool_use' }, uuid, parentUuid, timestamp: at(3), isSidechain: false });

// What a process can be in place of the stand-in as it is. HELD and FAILS wait for `go()`.
const STAND_IN = path.join(__dirname, 'e2e', 'stand-in-claude.mjs');
const WAIT = "import fs from 'node:fs';\nwhile (!fs.existsSync(process.env.FORK_TEST_GO)) await new Promise((r) => setTimeout(r, 20));\n";
const RUN = `await import(${JSON.stringify(require('url').pathToFileURL(STAND_IN).href)});\n`;
const HELD = WAIT + RUN;
const FAILS = `${WAIT}process.exit(1);\n`;
/** Dies after its `init`, with the fork's log only begun: a title and a mode, and no message. */
const BEGINS = `import fs from 'node:fs';
import path from 'node:path';
const id = process.argv[process.argv.indexOf('--session-id') + 1];
process.stdin.once('data', () => {
  const lines = [{ type: 'custom-title', customTitle: 'Fork: begun', sessionId: id }, { type: 'permission-mode', permissionMode: 'plan', sessionId: id }];
  fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'C--repo', id + '.jsonl'), lines.map((l) => JSON.stringify(l) + '\\n').join(''));
  const init = { type: 'system', subtype: 'init', session_id: id, cwd: process.cwd(), model: 'claude-sonnet-5', permissionMode: 'plan', tools: [], slash_commands: [], skills: [] };
  process.stdout.write(JSON.stringify(init) + '\\n', () => process.exit(1));
});
`;
const OTHER = '7f7f7f7f-1111-4222-8333-944455556609';
/** Forks under an id of its own, not the one asked for. */
const RENAMES = `process.argv[process.argv.indexOf('--session-id') + 1] = '${OTHER}';\n${RUN}`;
/** Makes the fork, with the conversation in its log, and dies before a word. */
const MAKES = `${WAIT}import path from 'node:path';
const id = process.argv[process.argv.indexOf('--session-id') + 1];
const from = process.argv[process.argv.indexOf('--resume') + 1];
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'C--repo');
const lines = fs.readFileSync(path.join(dir, from + '.jsonl'), 'utf8').replaceAll(from, id).split('\\n').slice(0, 2);
fs.writeFileSync(path.join(dir, id + '.jsonl'), lines.join('\\n') + '\\n');
fs.utimesSync(path.join(dir, id + '.jsonl'), new Date(Date.now() - 60000), new Date(Date.now() - 60000));
process.exit(1);
`;

/** Answers the first message in Plan, and its log, the fork's, is there only as it exits. */
const LATE = `${WAIT}import path from 'node:path';
const id = process.argv[process.argv.indexOf('--session-id') + 1];
const from = process.argv[process.argv.indexOf('--resume') + 1];
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'C--repo');
const said = { type: 'assistant', message: { id: 'm-late', role: 'assistant', model: 'claude-sonnet-5', content: [{ type: 'text', text: 'Planned.' }], stop_reason: 'end_turn' }, uuid: 'late-2', parentUuid: 'late-1', timestamp: new Date().toISOString(), sessionId: id, cwd: process.cwd() };
process.on('exit', () => {
  const old = fs.readFileSync(path.join(dir, from + '.jsonl'), 'utf8').replaceAll(from, id);
  const asked = { type: 'user', message: { role: 'user', content: 'In the fork' }, uuid: 'late-1', parentUuid: 'a1', timestamp: new Date().toISOString(), permissionMode: 'plan', sessionId: id, cwd: process.cwd() };
  const log = path.join(dir, id + '.jsonl');
  fs.writeFileSync(log, old + [asked, said].map((l) => JSON.stringify(l) + '\\n').join(''));
  fs.utimesSync(log, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
});
const out = (o) => process.stdout.write(JSON.stringify({ session_id: id, ...o }) + '\\n');
process.stdin.once('data', () => {
  out({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'claude-sonnet-5', permissionMode: 'plan', tools: [], slash_commands: [], skills: [] });
  out(said);
  out({ type: 'result', subtype: 'success', is_error: false, result: 'Planned.' });
});
process.stdin.on('end', () => process.exit(0));
`;

/**
 * The bundle with one session, and `run(kit)`; each Claude Code process is the stand-in, on a config folder of its own.
 * `as`: what the first, second… process is instead.
 */
async function withOriginal(records, run, { as = [], ...more } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-fork-tab-'));
  const projectsDir = path.join(root, 'projects');
  const repo = path.join(root, 'repo');
  const file = path.join(projectsDir, 'C--repo', `${ORIGINAL}.jsonl`);
  const realSpawn = cp.spawn;
  const starts = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const instead = as[starts.push(args) - 1];
    const script = instead ? path.join(root, `process-${starts.length}.mjs`) : STAND_IN;
    if (instead) {
      fs.writeFileSync(script, instead);
    }
    return realSpawn(process.execPath, [script, ...args], { ...opts, env: { ...(opts.env ?? process.env), CLAUDE_CONFIG_DIR: root, FORK_TEST_GO: path.join(root, 'go') } });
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
    const reload = () => state.commands['claudeSessions.refresh']();
    await run({
      root,
      go: () => fs.writeFileSync(path.join(root, 'go'), ''),
      /** Until the tab is the session `id`'s own. */
      takes: async (panel, id) => {
        for (let i = 0; i < 100 && !isTab(panel, id); i++) {
          await reload();
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.ok(isTab(panel, id), 'the tab took the fork');
      },
      state,
      file,
      starts,
      write,
      posted,
      fork: () => state.commands['claudeSessions.forkSession']({ sessionKey: `claude:${ORIGINAL}` }),
      reload,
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
/** A reply of `model` after `tokens` of context. */
const replied = (model, tokens) => {
  const r = said('a1', 'p1', 'Here is the plan.');
  return { ...r, message: { ...r.message, model, usage: { input_tokens: 10, cache_read_input_tokens: tokens, output_tokens: 5 } } };
};
const NOT_STARTED = 'This fork has not started.';
const isTab = (panel, id) => panel.webview.html.includes(`data-session="claude:${id}"`);
const flagOf = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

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

test('Fork Session: the tab leaves the original from the first message on, before it has the fork', async () => {
  await withOriginal(
    FIRST,
    async ({ state, starts, write, posted, fork, reload, send, go, takes }) => {
      await fork();
      const [panel] = state.panels;
      await send(panel, 'Now in the fork');
      await waitFor(() => starts.length === 1, 'the fork to start');
      write(user('q9', 'a1', 'Only in the original'), said('b9', 'q9', 'Not for the fork'));
      await reload();
      // Longer than the pause between two reads of the original.
      await new Promise((r) => setTimeout(r, 2500));
      assert.ok(!isTab(panel, flagOf(starts[0], '--session-id')), 'the fork is still to come');
      assert.ok(!posted('update').some((m) => JSON.stringify(m).includes('Not for the fork')) && !panel.webview.html.includes('Not for the fork'));
      go();
      await takes(panel, flagOf(starts[0], '--session-id'));
    },
    { as: [HELD] },
  );
});

test('Fork Session: after a process that only began the log, the tab takes the fork the next one makes, not the empty log', async () => {
  await withOriginal(
    FIRST,
    async ({ state, starts, posted, fork, reload, send, go, takes }) => {
      await fork();
      const [panel] = state.panels;
      await send(panel, 'First try');
      await waitFor(() => posted('chatRestore').length, 'the message to come back');
      await reload();
      await send(panel, 'Second try');
      await waitFor(() => starts.length === 2, 'the second process');
      const [begun, id] = starts.map((args) => flagOf(args, '--session-id'));
      assert.notEqual(begun, id, 'an id with a log cannot be used again');
      // The sessions are read again before the second process has said its id.
      for (let i = 0; i < 5; i++) {
        await reload();
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(!isTab(panel, begun), 'not the log that was only begun');
      go();
      await takes(panel, id);
      assert.ok(panel.webview.html.includes('Here is the plan.'));
    },
    { as: [BEGINS, HELD] },
  );
});

test('Fork Session: the tab takes a fork that Claude Code made under another id than the one asked for', async () => {
  await withOriginal(
    FIRST,
    async ({ state, starts, fork, send, takes }) => {
      await fork();
      const [panel] = state.panels;
      await send(panel, 'Now in the fork');
      await waitFor(() => starts.length === 1, 'the fork to start');
      await takes(panel, OTHER);
      assert.ok(panel.webview.html.includes('Here is the plan.'));
    },
    { as: [RENAMES] },
  );
});

test("Fork Session: the original's permission mode stays when managed settings are reported after the tab opened", async () => {
  let report;
  Object.assign(defaultsProbe, { applied: { model: 'claude-sonnet-5', effort: 'medium' }, managed: { model: 'haiku' }, hold: new Promise((resolve) => (report = resolve)) });
  try {
    await withOriginal(FIRST, async ({ state, starts, posted, fork, send }) => {
      await fork();
      assert.notEqual(posted('chatState').at(-1)?.defaultModel, 'haiku');
      report();
      await waitFor(() => posted('chatState').at(-1)?.defaultModel === 'haiku', 'the managed settings');
      assert.equal(posted('chatState').at(-1).mode, 'plan');
      await send(state.panels[0], 'In the fork');
      await waitFor(() => starts.length === 1, 'the fork to start');
      assert.equal(flagOf(starts[0], '--permission-mode'), 'plan');
    });
  } finally {
    Object.assign(defaultsProbe, { applied: undefined, managed: undefined, hold: undefined });
  }
});

test("Fork Session: the original's permission mode stays when the chat is ended as the first process starts and fails", async () => {
  await withOriginal(
    FIRST,
    async ({ state, starts, posted, fork, send, go }) => {
      await fork();
      const [panel] = state.panels;
      await send(panel, 'First try');
      await waitFor(() => starts.length === 1, 'the first process');
      const ended = panel.onMessage({ command: 'chatEnd' });
      go();
      await ended;
      await waitFor(() => posted('chatRestore').length, 'the message to come back');
      await send(panel, 'Second try');
      await waitFor(() => starts.length === 2, 'the second process');
      assert.deepEqual(starts.map((args) => flagOf(args, '--permission-mode')), ['plan', 'plan']);
      assert.ok(starts[1].includes('--fork-session'));
    },
    { as: [FAILS] },
  );
});

test("Fork Session: the original's newest permission mode is the fork's, also when the tab read the log before the side bar did", async () => {
  await withOriginal(FIRST, async ({ state, starts, write, posted, fork, reload, send }) => {
    await fork();
    write(user('q1', 'a1', 'Go on planning'), said('b1', 'q1', 'More of the plan'));
    // The tab waits its pause out, and draws what is there then: the next turn too, which the side bar has not read.
    await reload();
    write(user('q2', 'b1', 'Now do it', { permissionMode: 'acceptEdits' }), said('b2', 'q2', 'Done as planned'));
    await waitFor(() => posted('update').some((m) => JSON.stringify(m).includes('Done as planned')), 'the later turn');
    assert.equal(posted('chatState').at(-1).mode, 'plan', 'as far as the side bar knows');
    await reload();
    await waitFor(() => posted('chatState').at(-1).mode === 'acceptEdits', 'the newest mode');
    await send(state.panels[0], 'In the fork');
    await waitFor(() => starts.length === 1, 'the fork to start');
    assert.equal(flagOf(starts[0], '--permission-mode'), 'acceptEdits');
  });
});

// The session accepted edits, and then went to Plan: a chat that starts in the older mode edits files without asking.
const EDITS = [user('p1', null, 'Do the release', { permissionMode: 'acceptEdits' }), said('a1', 'p1', 'Done.')];
const TO_PLAN = [user('q1', 'a1', 'Plan the next one', { permissionMode: 'plan' }), said('b1', 'q1', 'Here is the next plan.')];
const modes = (starts) => starts.map((args) => flagOf(args, '--permission-mode'));
/** Makes a log look written a while ago, so that Chat here does not ask whether it is open elsewhere. */
const age = (file) => fs.utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
const pageMode = (panel) => /"state":\{[^{}]*"mode":"(\w+)"/.exec(panel.webview.html.replace(/&quot;/g, '"'))?.[1];

test("Fork Session: Reload in the pause after the tab's last look at the original takes its newest permission mode", async () => {
  await withOriginal(EDITS, async ({ state, starts, write, fork, send }) => {
    await fork();
    const [panel] = state.panels;
    assert.equal(pageMode(panel), 'acceptEdits');
    write(...TO_PLAN);
    await panel.onMessage({ command: 'refresh' });
    await waitFor(() => pageMode(panel) === 'plan', 'the page to be drawn again');
    await send(panel, 'In the fork');
    await waitFor(() => starts.length === 1, 'the fork to start');
    assert.deepEqual(modes(starts), ['plan']);
  });
});

test("Fork Session: a message sent in the pause before the tab reads the original again starts in its newest permission mode", async () => {
  await withOriginal(EDITS, async ({ state, starts, write, posted, fork, reload, send }) => {
    await fork();
    write(...TO_PLAN);
    await reload();
    assert.equal(posted('chatState').at(-1)?.mode, 'plan');
    assert.ok(!posted('update').length, 'the log is not read again yet');
    await send(state.panels[0], 'In the fork');
    await waitFor(() => starts.length === 1, 'the fork to start');
    assert.deepEqual(modes(starts), ['plan']);
  });
});

for (const early of [false, true]) {
  test(`Fork Session: the original's mode changes as the first process starts and fails after End chat; the next message, sent ${early ? 'before' : 'after'} it exited, starts in the newest`, async () => {
    await withOriginal(
      EDITS,
      async ({ state, starts, write, posted, fork, reload, send, go }) => {
        await fork();
        const [panel] = state.panels;
        await send(panel, 'First try');
        await waitFor(() => starts.length === 1, 'the first process');
        write(...TO_PLAN);
        await reload();
        const ended = panel.onMessage({ command: 'chatEnd' });
        const second = early ? send(panel, 'Second try') : undefined;
        go();
        await ended;
        await waitFor(() => posted('chatRestore').length, 'the first message to come back');
        await (second ?? send(panel, 'Second try'));
        await waitFor(() => starts.length === 2, 'the second process');
        assert.deepEqual(modes(starts), ['acceptEdits', 'plan']);
        assert.ok(starts[1].includes('--fork-session'));
      },
      { as: [FAILS] },
    );
  });
}

test('Fork Session: a fork whose chat ended before the tab took it goes on in the mode that chat left it in', async () => {
  await withOriginal(
    EDITS,
    async ({ state, starts, fork, send, go, takes }) => {
      await fork();
      const [panel] = state.panels;
      await send(panel, 'In the fork');
      await waitFor(() => starts.length === 1, 'the fork to start');
      const ended = panel.onMessage({ command: 'chatEnd' });
      go();
      await ended;
      const id = flagOf(starts[0], '--session-id');
      await takes(panel, id);
      await send(panel, 'Go on');
      await waitFor(() => starts.length === 2, 'the second process');
      assert.equal(flagOf(starts[1], '--resume'), id);
      assert.deepEqual(modes(starts), ['acceptEdits', 'plan']);
    },
    { as: [LATE] },
  );
});

for (const by of ['the side bar', 'Reload']) {
  test(`Chat here: a tab that read the log before the side bar did starts in the session's newest permission mode, read by ${by}`, async () => {
    await withOriginal(EDITS, async ({ state, file, starts, write, reload, send }) => {
      write(...TO_PLAN);
      age(file);
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ORIGINAL}` });
      const [panel] = state.panels;
      assert.ok(panel.webview.html.includes('Here is the next plan.'));
      assert.equal(pageMode(panel), 'acceptEdits', 'as far as the side bar knows');
      await (by === 'Reload' ? panel.onMessage({ command: 'refresh' }) : reload());
      await waitFor(() => pageMode(panel) === 'plan' || state.panelPosts.some((m) => m.type === 'chatState' && m.mode === 'plan'), 'the newest mode');
      await send(panel, 'Go on');
      await waitFor(() => starts.length === 1, 'the chat to start');
      assert.deepEqual(modes(starts), ['plan']);
    });
  });
}

for (const when of ['before', 'after']) {
  test(`Fork Session: the original goes on ${when} the first process fails by itself; the next start has its newest mode, model and effort, and the error stays`, async () => {
    await withOriginal(
      EDITS,
      async ({ root, state, starts, write, posted, notice, fork, reload, send, go }) => {
        // With the default model and level known, those the original ran on are passed.
        fs.mkdirSync(path.join(root, 'repo', '.claude'));
        fs.writeFileSync(path.join(root, 'repo', '.claude', 'settings.json'), JSON.stringify({ model: 'claude-sonnet-5', effortLevel: 'medium' }));
        const goesOn = async () => {
          write(TO_PLAN[0], { ...TO_PLAN[1], effort: 'low', message: { ...TO_PLAN[1].message, model: 'claude-haiku-5-5', usage: { input_tokens: 5, output_tokens: 2 } } });
          await reload();
        };
        await fork();
        const [panel] = state.panels;
        await send(panel, 'First try');
        await waitFor(() => starts.length === 1, 'the first process');
        if (when === 'before') {
          await goesOn();
        }
        go();
        await waitFor(() => posted('chatRestore').length, 'the message to come back');
        if (when === 'after') {
          await goesOn();
        }
        await waitFor(() => posted('chatState').at(-1).mode === 'plan', 'the newest mode');
        assert.match(notice(), /exited|stopped|ended/i);
        await send(panel, 'Second try');
        await waitFor(() => starts.length === 2, 'the second process');
        assert.deepEqual(modes(starts), ['acceptEdits', 'plan']);
        assert.deepEqual([flagOf(starts[1], '--model'), flagOf(starts[1], '--effort')], ['claude-haiku-5-5', 'low']);
        assert.ok(starts[1].includes('--fork-session'));
      },
      { as: [FAILS] },
    );
  });
}

test('Fork Session: a process that failed after it made the fork: the next one goes on in the fork, in its own mode, not the original\'s newest', async () => {
  await withOriginal(
    EDITS,
    async ({ state, starts, write, posted, fork, reload, send, go }) => {
      await fork();
      const [panel] = state.panels;
      await send(panel, 'First try');
      await waitFor(() => starts.length === 1, 'the first process');
      write(...TO_PLAN);
      await reload();
      go();
      await waitFor(() => posted('chatRestore').length, 'the message to come back');
      await new Promise((r) => setTimeout(r, 500));
      await send(panel, 'Second try');
      await waitFor(() => starts.length === 2, 'the second process');
      assert.equal(flagOf(starts[1], '--resume'), flagOf(starts[0], '--session-id'));
      assert.deepEqual(modes(starts), ['acceptEdits', 'acceptEdits']);
    },
    { as: [MAKES] },
  );
});

test('Fork Session: a failed first process leaves its chat on the tab while the original stays as it was', async () => {
  await withOriginal(
    EDITS,
    async ({ state, starts, posted, fork, send, go }) => {
      await fork();
      await send(state.panels[0], 'First try');
      await waitFor(() => starts.length === 1, 'the first process');
      go();
      await waitFor(() => posted('chatRestore').length, 'the message to come back');
      await new Promise((r) => setTimeout(r, 500));
      // Marked as last used only with no chat on the tab.
      assert.ok(!posted('chatState').at(-1).modeLastUsed);
    },
    { as: [FAILS] },
  );
});

for (const again of [true, false]) {
  test(`Chat here: ${again ? 'the same session' : 'another session'} opened in the preview tab after a subagent's run starts in the mode it last ran in, not the setting's`, async () => {
    await withOriginal([...EDITS, ...TO_PLAN], async ({ state, file, starts, reload, send }) => {
      state.config.chatPermissionMode = 'acceptEdits';
      const next = path.join(path.dirname(file), `${OTHER}.jsonl`);
      fs.writeFileSync(next, fs.readFileSync(file, 'utf8').replaceAll(ORIGINAL, OTHER));
      const runs = path.join(path.dirname(file), ORIGINAL, 'subagents');
      fs.mkdirSync(runs, { recursive: true });
      const inRun = [user('r1', null, 'Look around'), said('r2', 'r1', 'Looked around.')].map((r) => ({ ...r, isSidechain: true, agentId: 'a1111111111111111', sessionId: ORIGINAL }));
      fs.writeFileSync(path.join(runs, 'agent-a1111111111111111.jsonl'), inRun.map((r) => `${JSON.stringify(r)}\n`).join(''));
      age(file);
      age(next);
      await reload();
      const open = (id) => state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
      await open(ORIGINAL);
      const [panel] = state.panels;
      assert.equal(pageMode(panel), 'plan');
      await panel.onMessage({ command: 'openSubagent', arg: 'a1111111111111111' });
      await waitFor(() => panel.webview.html.includes('Looked around.'), 'the run');
      await open(again ? ORIGINAL : OTHER);
      assert.equal(state.panels.length, 1);
      await send(panel, 'Go on');
      await waitFor(() => starts.length === 1, 'the chat to start');
      assert.deepEqual(modes(starts), ['plan']);
      assert.equal(pageMode(panel), 'plan');
    });
  });
}

for (const turn of [true, false]) {
  test(`Chat here: a process that failed before any turn, and the session's mode changed since ${turn ? 'by a turn' : 'with no turn'} in a terminal: the next chat starts in it`, async () => {
    await withOriginal(
      EDITS,
      async ({ state, file, starts, write, posted, reload, send, go }) => {
        age(file);
        await reload();
        await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ORIGINAL}` });
        const [panel] = state.panels;
        await send(panel, 'First try');
        await waitFor(() => starts.length === 1, 'the first process');
        go();
        await waitFor(() => posted('chatRestore').length, 'the message to come back');
        const now = new Date(Date.now() + 1000).toISOString();
        write(...(turn ? TO_PLAN.map((r) => ({ ...r, timestamp: now })) : [{ type: 'permission-mode', permissionMode: 'plan' }]));
        age(file);
        await reload();
        await waitFor(() => posted('chatState').at(-1).mode === 'plan', 'the newest mode');
        await send(panel, 'Second try');
        await waitFor(() => starts.length === 2, 'the second process');
        assert.deepEqual(modes(starts), ['acceptEdits', 'plan']);
      },
      { as: [FAILS] },
    );
  });
}

test('A permission mode picked in the tab stays when the session goes to another, in a fork not started and in an ordinary tab', async () => {
  for (const [forked, endChat] of [[true, true], [true, false], [false, true], [false, false]]) {
    await withOriginal(
      EDITS,
      async ({ state, file, starts, write, posted, fork, reload, send, go }) => {
        if (!forked) {
          write(...TO_PLAN);
          age(file);
        }
        await (forked ? fork() : state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ORIGINAL}` }));
        const [panel] = state.panels;
        await panel.onMessage({ command: 'chatMode', mode: 'auto', seq: 1 });
        if (forked) {
          write(...TO_PLAN);
        }
        await reload();
        await panel.onMessage({ command: 'refresh' });
        await send(panel, 'First try');
        await waitFor(() => starts.length === 1, 'the first process');
        const ended = endChat ? panel.onMessage({ command: 'chatEnd' }) : undefined;
        go();
        await ended;
        await waitFor(() => posted('chatRestore').length, 'the message to come back');
        if (!endChat) {
          write({ type: 'permission-mode', permissionMode: 'acceptEdits' });
          age(file);
          await reload();
          await new Promise((r) => setTimeout(r, 500));
        }
        assert.equal(posted('chatState').at(-1).mode, 'auto');
        await send(panel, 'Second try');
        await waitFor(() => starts.length === 2, 'the second process');
        assert.deepEqual(modes(starts), ['auto', 'auto'], forked ? 'the fork' : 'the ordinary tab');
      },
      { as: [FAILS] },
    );
  }
});

test("Fork Session: the original back from a terminal, its fork's pickers start where the original's do", async () => {
  await withOriginal([FIRST[0], replied('claude-haiku-4-5', 50_000)], async ({ root, state, starts, posted, fork, send }) => {
    const settings = path.join(root, 'repo', '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, JSON.stringify({ model: 'claude-haiku-4-5' }));
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ORIGINAL}` });
    await state.panels[0].onMessage({ command: 'chatToTerminal' });
    assert.equal(state.terminals.length, 1);
    await fork();
    // The terminal's /model changes the settings, so what the original ran on is no longer the default.
    fs.writeFileSync(settings, JSON.stringify({ model: 'opus' }));
    state.closeTerminal(state.terminals[0].terminal, { code: 0, reason: 2 });
    await waitFor(() => posted('chatState').at(-1).terminalOut === false && posted('chatState').at(-1).defaultModel === 'opus', 'the original to come back');
    await send(state.panels[1], 'In the fork');
    await waitFor(() => starts.length === 1, 'the fork to start');
    assert.equal(flagOf(starts[0], '--model'), 'claude-haiku-4-5');
  });
});

test('Fork Session: a turn that runs in the original is left out, and with nothing before it the fork is refused', async () => {
  const live = (root, status) => {
    // A Claude Code process with the original open, as its registry file says: this one's own pid, so it is alive.
    fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(root, 'sessions', `${process.ppid}.json`), JSON.stringify({ pid: process.ppid, sessionId: ORIGINAL, cwd: root, startedAt: Date.now(), updatedAt: Date.now(), kind: 'interactive', entrypoint: 'cli', status }));
  };
  const pr = (n) => ({ type: 'pr-link', prNumber: n, prUrl: `https://github.com/example/demo/pull/${n}`, prRepository: 'example/demo', timestamp: at(2) });
  await withOriginal([...FIRST, pr(21), user('p2', 'a1', 'Do step one'), calls('c2', 'p2'), pr(22)], async ({ root, state, starts, fork, send }) => {
    live(root, 'busy');
    await fork();
    const [panel] = state.panels;
    assert.ok(panel.webview.html.includes('That turn is not part of the fork.'));
    assert.ok(!panel.webview.html.includes('Do step one'));
    assert.ok(panel.webview.html.includes('example/demo/pull/21'), 'the pull request from before that turn');
    assert.ok(!panel.webview.html.includes('example/demo/pull/22'), "not that turn's own");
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
  await withOriginal([from([cleared]), ...FIRST], async ({ root, state, starts, fork, reload, send, notice }) => {
    await fork();
    const [panel] = state.panels;
    await send(panel, 'Edit file notes, please.');
    // The card, not the stand-in's `edit-asked` note: that can be there before the chat has read the request, and an
    // answer to a request the chat does not have yet is ignored, so the turn waited for good (SA-822).
    const asked = () => notice().match(/<button[^>]* data-perm="allow"[^>]* data-request="([^"]+)"/)?.[1];
    await waitFor(asked, 'the edit to be asked about');
    await panel.onMessage({ command: 'chatPermission', requestId: asked(), allow: true });
    await waitFor(() => stateSinceSent(state.panelPosts)?.busy === false, 'the turn to end');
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
