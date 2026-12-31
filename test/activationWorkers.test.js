// The bundled extension against a fake VS Code API (test/helpers/activation.js): a worker's session continued after the
// window was closed. It gets its repo's settings again, and starts that meet leave one process on it.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const {
  defaultsProbes,
  defaultsProbe,
  stopStandInsAndRemove,
  waitFor,
  deactivateBundle,
  writeSession,
  activateWithSidebar,
  vaultFlagFixture,
  sessionStarts,
  messagePlaces,
} = require('./helpers/activation');
const { sharedGlobalState, wait } = require('./helpers/globalState');

/** Whether what is started is Git, which is given by its full path. */
const isGit = (file) => path.parse(file).name === 'git';

/**
 * SA-604: a repo with a worker's worktree that Start a Worker made in a terminal, a session logged in it, and one in a
 * worktree made by hand; then the window closed and opened again, with only its globalState left. `body` gets the ways to
 * start Claude Code in each session's folder. The settings files are in no commit. `startEnv` gives variables to have in the
 * environment while the worker starts, and `window` what is to be there before the first window opens, given its state.
 */
async function withContinuedWorker(storageName, body, startEnv, window) {
  const { execFileSync } = require('child_process');
  const f = vaultFlagFixture('claude-sessions-continued-worker-', storageName);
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
  const standIn = path.join(f.root, 'stand-in.js');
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
  try {
    const { state } = f;
    const vault = state.config['agentVault.folder'];
    fs.rmSync(vault, { recursive: true });
    const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
    const svc = new VaultService({ log: () => undefined });
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic thing' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: f.repo, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'Synthetic');
    const dotClaude = path.join(f.repo, '.claude');
    fs.mkdirSync(dotClaude);
    fs.writeFileSync(path.join(dotClaude, 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(synthetic-shared *)'] } }));
    fs.writeFileSync(path.join(dotClaude, 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(synthetic-local *)'] } }));
    Object.assign(state.config, {
      claudeCommand: process.execPath,
      'agentVault.startWorkerIn': 'terminal',
      'agentVault.projects': { DEMO: { folder: f.repo } },
      'agentVault.workerUsageWarnFiveHour': 0,
      'agentVault.workerUsageWarnWeekly': 0,
      reuseTranscriptTab: false,
    });
    state.pick = (items) => items.find((i) => i.value === undefined) ?? items[0];
    await window?.(state);
    await activateWithSidebar(state);
    const added = startEnv?.(f.root) ?? {};
    const before = Object.fromEntries(Object.keys(added).map((name) => [name, process.env[name]]));
    Object.assign(process.env, added);
    try {
      await state.commands['claudeSessions.vault.startWorker']('DEMO-1');
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    const worktrees = path.join(dotClaude, 'worktrees');
    const [rec] = (fs.existsSync(worktrees) ? fs.readdirSync(worktrees) : []).map((name) => ({ path: path.join(worktrees, name) }));
    const first = state.terminals.pop();
    await deactivateBundle();

    // The sessions, last answered three minutes ago with a 5-minute cache: a keep-warm refresh is due.
    const byHand = path.join(f.root, 'by-hand');
    git('worktree', 'add', '--quiet', '--detach', byHand);
    const at = new Date(Date.now() - 185_000);
    const log = (id, cwd) => {
      writeSession(path.join(state.projectsDir, id), id, [
        { type: 'user', message: { content: `A session ${id}` }, cwd, uuid: `${id}-1`, timestamp: at.toISOString() },
        {
          type: 'assistant',
          message: {
            id: `m-${id}`,
            model: 'claude-opus-5-5',
            content: [{ type: 'text', text: 'Done.' }],
            usage: { input_tokens: 10, cache_creation_input_tokens: 30_000, cache_creation: { ephemeral_5m_input_tokens: 30_000 }, cache_read_input_tokens: 0, output_tokens: 50 },
          },
          cwd,
          uuid: `${id}-2`,
          timestamp: at.toISOString(),
        },
      ]);
      fs.utimesSync(path.join(state.projectsDir, id, `${id}.jsonl`), at, at);
      return { sessionKey: `claude:${id}` };
    };
    const worker = rec && log('bbbb-6040', rec.path);
    const other = log('cccc-6040', byHand);
    Object.assign(state, { providers: {}, commands: {}, panels: [], terminals: [], terminalClosed: [], infos: [] });
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const logged = [];
    vscode.window.createOutputChannel = () => ({ appendLine: (l) => logged.push(l), show() {}, dispose() {} });
    const terminal = async (start) => {
      assert.notEqual(await start(), false);
      const t = state.terminals.pop();
      assert.ok(t, `no terminal: ${state.errors.join(' | ')} ${warnings.join(' | ')}`);
      state.closeTerminal(t.terminal, { code: 0 });
      return t.sent ? t.sent.match(/"[^"]*"|\S+/g).map((a) => a.replace(/^"|"$/g, '')) : t.shellArgs;
    };
    const open = async (session) => {
      await state.commands['claudeSessions.openTranscript'](session);
      return state.panels.at(-1);
    };
    /** The process `start` starts, once it has started; the chat ended and its tab closed after `more`. */
    const chat = async (panel, start, more = async () => undefined) => {
      const n = spawned.length;
      await start();
      await waitFor(() => spawned.length > n, 'a claude process');
      const child = spawned[n];
      await more(child);
      await (panel ?? state.panels.at(-1)).onMessage({ command: 'chatEnd' });
      await waitFor(() => child.exitCode !== null, 'the chat to end');
      (panel ?? state.panels.at(-1)).dispose();
      return child.args;
    };
    const ways = {
      // First, while the cache still has time left.
      'a keep-warm ping': async (s) => {
        const panel = await open(s);
        const pick = state.pick;
        state.pick = (items) => items.find((i) => i.label === 'Keep warm for 1 hour');
        const n = spawned.length;
        await panel.onMessage({ command: 'keepWarmMenu' });
        state.pick = pick;
        await waitFor(() => spawned.length > n, 'the refresh to run', 30_000);
        await waitFor(() => spawned[n].exitCode !== null, 'the refresh to end');
        await panel.onMessage({ command: 'keepWarmStop' });
        panel.dispose();
        assert.ok(spawned[n].args.includes('--no-session-persistence'));
        return spawned[n].args;
      },
      'Chat here in a new tab': async (s) => {
        const panel = await open(s);
        return chat(panel, () => panel.onMessage({ command: 'chatSend', text: 'Go on' }));
      },
      Resume: (s) => terminal(() => state.commands['claudeSessions.resume'](s)),
      'Send to the session in a terminal': (s) => terminal(() => state.commands['claudeSessions.sendMessage'](s, 'Go on', 'claude', 'same', false)),
      'Continue in terminal': async (s) => {
        const panel = await open(s);
        const args = await terminal(() => panel.onMessage({ command: 'chatToTerminal' }));
        panel.dispose();
        return args;
      },
      'Send as a new session in a terminal': (s) => terminal(() => state.commands['claudeSessions.sendMessage'](s, 'Go on', 'claude', 'handoff', false)),
      'Send as a new session in Chat here': (s) => chat(undefined, () => state.commands['claudeSessions.sendMessage'](s, 'Go on', 'chat-here', 'handoff', false)),
      'one-click Continue in New Session': (s) => chat(undefined, () => state.commands['claudeSessions.continueInNewSession'](s)),
    };
    await body({ vscode, state, git, rec, first, worker, other, ways, warnings, logged, spawned, open, dotClaude, storage: path.join(f.storage, 'worker-settings') });
  } finally {
    await deactivateBundle();
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(f.root, spawned);
  }
}

/** The settings a start was given, read from the one `--settings` file on its line; undefined for none. */
function settingsGiven(args) {
  const at = args.flatMap((a, i) => (a === '--settings' ? [i] : []));
  assert.ok(at.length <= 1, args.join(' '));
  return at.length ? JSON.parse(fs.readFileSync(args[at[0] + 1], 'utf8')) : undefined;
}

test("a worker's session gets its repo's settings from every place that continues it after a restart, and one in a hand-made worktree from none (SA-604)", async () => {
  await withContinuedWorker('storage', async ({ state, git, rec, first, worker, other, ways, warnings, logged, spawned, open, dotClaude, storage }) => {
    const both = { permissions: { ask: ['Bash(synthetic-shared *)'], allow: ['Bash(synthetic-local *)'] } };
    assert.ok(rec, 'the worktree is recorded');
    assert.deepEqual(settingsGiven(first.shellArgs), both, 'the first start');
    for (const [name, start] of Object.entries(ways)) {
      const args = await start(worker);
      assert.deepEqual(settingsGiven(args), both, name);
      assert.ok(!args.join(' ').includes('synthetic-'), `${name}: only the file's path is on the line`);
      assert.equal(settingsGiven(await start(other)), undefined, `${name}, in a worktree made by hand`);
    }
    assert.deepEqual(warnings, []);
    assert.deepEqual(state.errors, []);
    assert.ok(logged.some((l) => l.includes('Starting: ') && l.includes('--settings')));
    assert.ok(!logged.join('\
').includes('synthetic-'), 'nor in the log');

    // A later process of the same tab reads the files again. The tab holds its file; the terminals above let go of theirs.
    const change = (rule) => fs.writeFileSync(path.join(dotClaude, 'settings.json'), JSON.stringify({ permissions: { ask: [rule] } }));
    const panel = await open(worker);
    const age = () => {
      const old = new Date(Date.now() - 48 * 3600_000);
      for (const name of fs.readdirSync(storage)) fs.utimesSync(path.join(storage, name), old, old);
    };
    const send = async () => {
      const n = spawned.length;
      await panel.onMessage({ command: 'chatSend', text: 'Go on' });
      await waitFor(() => spawned.length > n, 'a claude process');
      return spawned[n];
    };
    change('Bash(synthetic-second *)');
    const one = await send();
    assert.deepEqual(settingsGiven(one.args).permissions.ask, ['Bash(synthetic-second *)']);
    assert.equal(fs.readdirSync(storage).length, 2);
    age();
    change('Bash(synthetic-third *)');
    await ways['Send as a new session in a terminal'](worker);
    assert.deepEqual(
      fs.readdirSync(storage).map((n) => JSON.parse(fs.readFileSync(path.join(storage, n), 'utf8')).permissions.ask[0]).sort(),
      ['Bash(synthetic-second *)', 'Bash(synthetic-third *)'],
      "the tab's file is kept, and the one no tab or terminal holds any more went",
    );
    await panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => one.exitCode !== null, 'the chat to end');
    const two = await send();
    assert.deepEqual(settingsGiven(two.args).permissions.ask, ['Bash(synthetic-third *)']);
    await panel.onMessage({ command: 'chatEnd' });
    await waitFor(() => two.exitCode !== null, 'the chat to end');
    panel.dispose();

    // Another repo at the worktree's path gets nothing of this one's, and the user is told.
    git('worktree', 'remove', '--force', rec.path);
    fs.mkdirSync(rec.path);
    require('child_process').execFileSync('git', ['init', '-q'], { cwd: rec.path });
    assert.equal(settingsGiven(await ways['Continue in terminal'](worker)), undefined);
    assert.equal(settingsGiven(await ways['Chat here in a new tab'](worker)), undefined);
    assert.equal(warnings.length, 1, warnings.join(' | '));
    assert.match(warnings[0], /that folder is no longer a worktree of /);
  });
});

/** The files that record the worktrees Start a Worker made. */
const recordFiles = (state) => {
  const dir = path.join(state.globalStorage, 'worker-worktrees');
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((n) => path.join(dir, n)) : [];
};

/**
 * The window's values are kept as VS Code keeps them (test/helpers/globalState.js), and another one is saved `before` ms
 * before the worktree is there. Git's first answer about the settings is held until that one has come back, so the settings
 * are read then. `more`: a further value is saved at that moment.
 */
for (const [when, { before, more }] of Object.entries({
  'another value first': { before: 300 },
  'another value at the same time': { before: 0 },
  'another value first, and one more during the start': { before: 300, more: true },
})) {
  test(`a worker gets its repo's settings, now and after a restart, whatever else is saved then: ${when}`, async () => {
    const cp = require('child_process');
    const realExecFile = cp.execFile;
    const shared = sharedGlobalState({ echoMs: 40, flushMs: 100, storeMs: 400 });
    let window = shared.window();
    let held;
    try {
      await withContinuedWorker(
        'storage',
        async ({ state, first, worker, ways, warnings }) => {
          cp.execFile = realExecFile;
          assert.ok(held, 'git was asked about the settings');
          const both = { permissions: { ask: ['Bash(synthetic-shared *)'], allow: ['Bash(synthetic-local *)'] } };
          assert.deepEqual(settingsGiven(first.shellArgs), both, 'the first start');
          await shared.settled();
          assert.deepEqual(settingsGiven(await ways.Resume(worker)), both, 'once everything is saved');
          assert.equal(recordFiles(state).length, 1);
          await deactivateBundle();
          window = shared.window();
          Object.assign(state, { providers: {}, commands: {}, panels: [], terminals: [], terminalClosed: [], infos: [] });
          await activateWithSidebar(state);
          assert.deepEqual(settingsGiven(await ways.Resume(worker)), both, 'after a restart');
          assert.deepEqual(warnings, []);
        },
        undefined,
        (state) => {
          Object.defineProperty(state, 'memento', { get: () => window.value });
          state.mementoUpdate = (key, value) => window.update(key, value);
          cp.execFile = (file, args, opts, done) => {
            if (isGit(file) && args.includes('worktree') && args.includes('add')) {
              const save = async () => {
                void window.update('synthetic', 1);
                await wait(before);
              };
              return realExecFile(file, args, opts, (...answer) => void save().then(() => done(...answer)));
            }
            if (!isGit(file) || !(args.includes('index.lock') || args.includes('ls-files'))) {
              return realExecFile(file, args, opts, done);
            }
            held ??= (async () => {
              const loads = window.loads;
              for (const end = Date.now() + 5000; window.loads === loads && Date.now() < end; ) await wait(2);
              if (more) await window.update('synthetic-2', 1);
            })();
            // As git would: about where its lock would be, then that it tracks no settings.local.json.
            void held.then(() => done(null, args.includes('index.lock') ? path.join(opts.cwd, 'no-such-index.lock') : '', ''));
            return { on() {} };
          };
        },
      );
    } finally {
      cp.execFile = realExecFile;
    }
  });
}

test("a worker's folder and its terminal are its own repo's while VS Code's environment names another (SA-788)", async () => {
  const { execFileSync } = require('child_process');
  let other;
  await withContinuedWorker(
    'storage',
    async ({ git, rec, first }) => {
      assert.ok(rec, 'the worktree is recorded');
      const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: rec.path, encoding: 'utf8' }).trim();
      assert.equal(common, git('rev-parse', '--path-format=absolute', '--git-common-dir').trim());
      assert.ok(!fs.existsSync(path.join(other, '.git', 'worktrees')), 'the other repo got no worktree');
      // null takes a variable out of what a terminal gets from VS Code.
      for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) assert.equal(first.env[name], null, name);
      assert.ok(!('PATH' in first.env) && !('Path' in first.env));
      assert.equal(settingsGiven(first.shellArgs).permissions.allow[0], 'Bash(synthetic-local *)');
    },
    (root) => {
      other = path.join(root, 'other');
      fs.mkdirSync(other);
      execFileSync('git', ['init', '-q'], { cwd: other });
      const dot = path.join(other, '.git');
      return { GIT_DIR: dot, GIT_WORK_TREE: other, GIT_INDEX_FILE: path.join(dot, 'index') };
    },
  );
});

test("a storage path a shell could act on leaves a worker's settings off Resume's typed line, says so once, and still resumes (SA-604)", async () => {
  await withContinuedWorker('st$x', async ({ worker, ways, warnings, dotClaude }) => {
    const args = await ways.Resume(worker);
    assert.deepEqual(args.slice(-2), ['--resume', 'bbbb-6040']);
    assert.ok(!args.includes('--settings'), args.join(' '));
    await ways.Resume(worker);
    // Other settings go in a file with another name, in the same folder.
    fs.writeFileSync(path.join(dotClaude, 'settings.json'), JSON.stringify({ permissions: { ask: ['Bash(synthetic-second *)'] } }));
    await ways.Resume(worker);
    const said = warnings.filter((w) => /could not be passed/.test(w));
    assert.equal(said.length, 1, warnings.join(' | '));
    assert.match(said[0], /the folder of its file, .*st\$x.worker-settings, has .*, which a shell could act on/);
    // Nothing is typed for the others.
    assert.ok(settingsGiven(await ways['Continue in terminal'](worker)));
    assert.ok(settingsGiven(await ways['Chat here in a new tab'](worker)));
  });
});

/**
 * SA-604: every pair of starts of one session in a worker's worktree, where each waits for git before it looks whether
 * something else has the session. With `during`, git's answer is held back until both have begun, so they go on side by
 * side; with `late`, the second begins as the first gets its answer. Whichever has the session by then, the other must
 * find it and say so, and each message must be with one of them, on the clipboard, or still in its box.
 */
async function startInPairs(when, wanted = () => true) {
  await withContinuedWorker('storage', async ({ vscode, state, worker, spawned, open, warnings }) => {
    const cp = require('child_process');
    const realExecFile = cp.execFile;
    const git = { asked: 0, answered: 0, held: undefined };
    cp.execFile = (file, args, opts, done) => {
      if (!isGit(file) || !(args.includes('index.lock') || args.includes('ls-files'))) {
        return realExecFile(file, args, opts, done);
      }
      // Answered here, as git would: about where its lock would be, then that it tracks no settings.local.json.
      const lock = args.includes('index.lock');
      git.asked += lock ? 0.5 : 0;
      const answer = () =>
        setTimeout(() => {
          git.answered += lock ? 0 : 0.5;
          done(null, lock ? path.join(opts.cwd, 'no-such-index.lock') : '', '');
        }, when === 'late' ? 30 : 5);
      return git.held ? void git.held.push(answer) : void answer();
    };
    const spawn = cp.spawn;
    cp.spawn = (...args) => {
      const child = spawn(...args);
      if (child.args) {
        child.wrote = '';
        const write = child.stdin.write;
        child.stdin.write = (text, ...rest) => ((child.wrote += text), write.call(child.stdin, text, ...rest));
      }
      return child;
    };
    const copied = [];
    vscode.env.clipboard.writeText = async (text) => void copied.push(text);
    const starts = sessionStarts(state, worker, 'claude', 'bbbb-6040-1');
    const wrong = [];
    try {
      for (const [first, a] of Object.entries(starts)) {
        for (const [second, b] of Object.entries(starts)) {
          if (!wanted(a, b)) {
            continue;
          }
          const pair = `${first}, then ${second}`;
          const panel = await open(worker);
          const posts = [];
          panel.webview.postMessage = async (m) => posts.push(m);
          const [asked, answered, before] = [git.asked, git.answered, spawned.length];
          for (const list of [state.terminals, copied, warnings, state.infos]) list.length = 0;
          const chats = () => spawned.slice(before);
          const running = () => chats().filter((c) => c.exitCode === null && c.signalCode === null);
          git.held = [];
          const begun = [a.go(panel, 'The first message')];
          await waitFor(() => git.asked > asked, `${pair}: git to be asked`);
          if (when === 'during') {
            begun.push(b.go(panel, 'The second message'));
            await new Promise((r) => setTimeout(r, 20));
          }
          const held = git.held;
          git.held = undefined;
          held.forEach((run) => run());
          if (when === 'late') {
            await waitFor(() => git.answered > answered, `${pair}: git to answer`);
            begun.push(b.go(panel, 'The second message'));
          }
          // A rewind waits for its process, which never answers it, until the chat ends.
          const started = () => running().length + state.terminals.length > 0;
          const results = await Promise.all(begun.map((p, i) => ([a, b][i].endless ? Promise.race([p, waitFor(started, `${pair}: a process`)]) : p)));
          await new Promise((r) => setTimeout(r, 30));
          // A message for a chat that is replying is written once the reply has ended.
          const queued = () => a.says === 'in chat' && b.says === 'in chat' && !chats()[0].wrote.includes('The second message');
          await waitFor(() => !queued(), `${pair}: the second message to be sent`);

          const terminals = state.terminals.filter((t) => t.terminal.exitStatus === undefined);
          if (terminals.length + running().length !== 1) {
            wrong.push(`${pair}: ${terminals.length} terminals and ${running().length} chats on one session`);
          }
          [a, b].forEach((start, i) => {
            const text = ['The first message', 'The second message'][i];
            const at = messagePlaces(start, text, results[i], { chats: chats(), terminals: state.terminals, copied, posts });
            if (start.says && at.length !== 1) {
              wrong.push(`${pair}: "${text}" is ${at.length ? `in ${at.join(' and ')}` : 'nowhere'}`);
            }
          });
          const told = [...warnings, ...posts.map((m) => JSON.stringify(m))].join('\n');
          const finds = terminals.length
            ? a.terminal && b.terminal
              ? terminals[0].shown > 1
              : chats().length > 0 || /open in a terminal/.test(told)
            : !a.terminal && !b.terminal || /is being chatted with|is still replying/.test(told);
          if (!finds) {
            wrong.push(`${pair}: one says nothing of the other`);
          }
          for (const t of terminals) state.closeTerminal(t.terminal, { code: 0 });
          running().forEach((c) => c.kill());
          await panel.onMessage({ command: 'chatEnd' });
          await waitFor(() => running().length === 0, `${pair}: the chat to end`);
          await Promise.all(begun);
          panel.dispose();
        }
      }
      assert.deepEqual(wrong, []);
    } finally {
      cp.execFile = realExecFile;
      cp.spawn = spawn;
    }
  });
}

test("a start of a worker's session while a chat with it waits for git puts one process on it, and no message is lost or sent twice (SA-604)", () => startInPairs('during', (a) => !a.terminal));

test("a start of a worker's session while a terminal for it waits for git puts one process on it, and no message is lost or sent twice (SA-604)", () => startInPairs('during', (a) => a.terminal));

// Two starts in one tab share its chat, which the first of these covers.
test("a start of a worker's session that begins as another gets git's answer puts one process on it, and no message is lost or sent twice (SA-604)", () => startInPairs('late', (a, b) => a.terminal || b.terminal));

test("a message sent from the preview tab of a worker's session goes to that session when another one is opened while git is asked (SA-604)", async () => {
  await withContinuedWorker('storage', async ({ state, worker, other, spawned, open, rec }) => {
    const cp = require('child_process');
    const realExecFile = cp.execFile;
    const held = [];
    try {
      state.config.reuseTranscriptTab = true;
      const panel = await open(worker);
      cp.execFile = (file, ...rest) => (isGit(file) ? void held.push(() => realExecFile(file, ...rest)) : realExecFile(file, ...rest));
      const sent = panel.onMessage({ command: 'chatSend', text: 'Go on' });
      await waitFor(() => held.length > 0, 'git to be asked');
      const second = await open(other);
      cp.execFile = realExecFile;
      held.forEach((run) => run());
      await sent;
      assert.notEqual(second, panel, 'the other session has a tab of its own');
      assert.deepEqual(spawned.map((c) => [c.cwd.toLowerCase(), c.args[c.args.indexOf('--resume') + 1]]), [[rec.path.toLowerCase(), 'bbbb-6040']]);
    } finally {
      cp.execFile = realExecFile;
      spawned.forEach((c) => c.kill());
    }
  });
});

test('a tab opened while a worker start asks Claude Code for the managed settings shows what it said, keeps what the user did, and asks nothing again (SA-610)', async () => {
  await withContinuedWorker('storage', async ({ state, worker, other, open, ways, dotClaude }) => {
    // An entry the managed settings could take out, so that the start asks for them, and nothing else has yet.
    fs.writeFileSync(path.join(dotClaude, 'settings.json'), JSON.stringify({ sandbox: { excludedCommands: ['synthetic'] } }));
    const before = defaultsProbes.length;
    const asked = () => defaultsProbes.slice(before).filter((p) => !p.args.includes('--model')).length;
    /** Opens a tab; `posts` is what its page is sent from then on, and `drawn` how often the page itself is set again. */
    const tab = async (session) => {
      const panel = await open(session);
      const t = { panel, posts: [], drawn: 0, last: () => t.posts.filter((m) => m.type === 'chatState').at(-1) };
      const { postMessage, html } = panel.webview;
      panel.webview.postMessage = (m) => (t.posts.push(m), postMessage(m));
      Object.defineProperty(panel.webview, 'html', { get: () => html, set: () => t.drawn++ });
      return t;
    };
    let release;
    Object.assign(defaultsProbe, { applied: { model: 'claude-opus-5-5', effort: 'medium' }, managed: { permissions: { defaultMode: 'plan' } }, hold: new Promise((resolve) => (release = resolve)) });
    try {
      const started = ways.Resume(worker);
      await waitFor(() => defaultsProbes.length > before, 'the question about the managed settings');
      assert.ok(!defaultsProbes[before].args.includes('--model'));
      const plain = await tab(other);
      const picked = await tab({ sessionKey: 'claude:aaaa-4490' });
      await picked.panel.onMessage({ command: 'chatMode', mode: 'acceptEdits', seq: 1 });
      assert.notEqual(picked.last().defaultModel, 'claude-opus-5-5');
      const posts = [plain, picked].map((t) => t.posts.length);
      release();
      assert.deepEqual(settingsGiven(await started).sandbox, { excludedCommands: ['synthetic'] });
      await waitFor(() => plain.last()?.defaultModel === 'claude-opus-5-5' && plain.last().mode === 'plan', 'the tab to show the model and the mode');
      await waitFor(() => picked.last().defaultModel === 'claude-opus-5-5', 'the other tab to show the model');
      assert.deepEqual([picked.last().mode, picked.last().modeSeq], ['acceptEdits', 1], 'the mode picked stays');
      // The pages get the state of the chat bar, and nothing that would touch the message box or draw them anew.
      await new Promise((r) => setTimeout(r, 200));
      for (const [i, t] of [plain, picked].entries()) {
        const sent = t.posts.slice(posts[i]);
        assert.deepEqual([...new Set(sent.map((m) => m.type))], ['chatState']);
        assert.ok(sent.length <= 3, `drawn ${sent.length} times`);
        assert.equal(t.drawn, 0);
      }
      assert.equal(asked(), 1, 'it was asked once');
      plain.panel.dispose();
      picked.panel.dispose();
    } finally {
      release();
      Object.assign(defaultsProbe, { applied: undefined, managed: undefined, hold: undefined });
    }
  });
});
