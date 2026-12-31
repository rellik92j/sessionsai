// The bundled extension against a fake VS Code API (test/helpers/activation.js): starts that something changes under. Two
// starts of one session in an ordinary folder leave one process on it and lose no message, and a worker's start keeps to
// the vault its item was shown from.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { EventEmitter: NodeEmitter } = require('events');
const childProcess = require('child_process');
const {
  stopStandInsAndRemove,
  waitFor,
  stateSinceSent,
  deactivateBundle,
  writeSession,
  activateWithSidebar,
  vaultFlagFixture,
  useTmpDir,
  sessionStarts,
  messagePlaces,
} = require('./helpers/activation');

// ---------- Two vaults that both have the item's key (SA-556) ----------

/** SA-556: a repo, and two real agent vaults with an item DEMO-1 each, `one` set as the folder and with `more` items. `set` sets another. */
async function withTwoVaults(body, more = 0) {
  const f = vaultFlagFixture('claude-sessions-two-vaults-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const realSpawn = childProcess.spawn;
  const spawned = [];
  try {
    const { state } = f;
    const one = state.config['agentVault.folder'];
    const two = path.join(f.root, 'vault two');
    fs.rmSync(one, { recursive: true });
    const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
    for (const [dir, summary] of [[one, 'Synthetic thing of one'], [two, 'Synthetic thing of two']]) {
      const svc = new VaultService({ log: () => undefined });
      await svc.init(dir);
      await svc.createProject({ key: 'DEMO', name: 'Demo' });
      await svc.createItem({ project: 'DEMO', summary });
      for (let i = 0; dir === one && i < more; i++) await svc.createItem({ project: 'DEMO', summary: 'Another synthetic thing' });
      await svc.stopWatching();
      fs.writeFileSync(path.join(dir, 'PROTOCOL.md'), '# Protocol\n');
    }
    const git = (...args) => childProcess.execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: f.repo, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'Synthetic');
    Object.assign(state.config, {
      claudeCommand: process.execPath,
      'agentVault.startWorkerIn': 'terminal',
      'agentVault.projects': { DEMO: { folder: f.repo } },
      'agentVault.workerUsageWarnFiveHour': 0,
      'agentVault.workerUsageWarnWeekly': 0,
    });
    // The worker's agent: none.
    state.pick = (items) => items.find((i) => i.value === undefined) ?? items[0];
    state.onPanel = (p) => (p.visible = true);
    // A chat's claude: its arguments and what is written to it. It only waits.
    childProcess.spawn = (exe, args, opts) => {
      if (exe !== process.execPath || !args.includes('--input-format')) return realSpawn(exe, args, opts);
      const child = realSpawn(process.execPath, ['-e', "process.stdin.resume().on('end', () => process.exit(0))"], opts);
      const write = child.stdin.write;
      const rec = { args, child, text: '' };
      child.stdin.write = function (s, ...rest) {
        rec.text += s;
        return write.call(this, s, ...rest);
      };
      spawned.push(rec);
      return child;
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);
    const set = (dir) => {
      state.config['agentVault.folder'] = dir;
      state.changeConfig('agentVault.folder');
    };
    await body({
      f,
      state,
      vscode,
      one,
      two,
      set,
      warnings,
      spawned,
      /** The vault a `--mcp-config` value, JSON or a file, gives. */
      served: (args) => {
        const value = args[args.indexOf('--mcp-config') + 1];
        return JSON.parse(value.startsWith('{') ? value : fs.readFileSync(value, 'utf8')).mcpServers['agent-vault'].env.VAULT_DIR;
      },
      start: (...args) => state.commands['claudeSessions.vault.startWorker'](...args),
      worktrees: () => git('worktree', 'list', '--porcelain').match(/^worktree /gm).length,
    });
    assert.deepEqual(state.errors, []);
  } finally {
    childProcess.spawn = realSpawn;
    spawned.forEach((s) => s.child.kill());
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const SHOWN_IN_ANOTHER = 'Could not start a worker on DEMO-1: The agent vault folder changed since this item was shown. No worker was started.';

test("Start a Worker on a row, a panel or a picker's item of one vault starts nothing once another is open, though it has the key too (SA-556)", async () => {
  await withTwoVaults(async ({ state, vscode, one, two, set, warnings, served, start, worktrees }) => {
    const posted = [];
    let send;
    state.providers['claudeSessions.vault'].resolveWebviewView({
      visible: true,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((send = f), { dispose() {} }) },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    });
    send({ type: 'ready' });
    const shows = (posts, root) => waitFor(() => posts.at(-1)?.state?.kind === 'open' && posts.at(-1).state.root === root, `the rows of ${root}`, 30_000);
    await shows(posted, one);
    await state.commands['claudeSessions.vault.openItem']('DEMO-1');
    const panel = state.panels.at(-1);
    await panel.onMessage({ type: 'ready' });
    await waitFor(() => state.panelPosts.some((m) => m.state?.kind === 'open' && m.state.root === one), "the panel's item", 30_000);

    // Each page's click arrives after the folder changed, with the vault its page still showed.
    set(two);
    await shows(posted, two);
    const refused = async (what, go) => {
      warnings.length = 0;
      await go();
      await waitFor(() => warnings.length, `${what} to be refused`, 30_000);
      assert.deepEqual(warnings, [SHOWN_IN_ANOTHER], what);
      assert.deepEqual([state.terminals.length, worktrees()], [0, 1], what);
    };
    await refused('the view', () => send({ type: 'startWorker', key: 'DEMO-1', root: one }));
    await refused('the panel', () => panel.onMessage({ type: 'startWorker', root: one }));
    const { pick } = state;
    state.pick = (items, options) => {
      if (options.title !== 'Start a Worker on Vault Item') return pick(items, options);
      assert.equal(items[0].description, 'Synthetic thing of two');
      set(one);
      return items[0];
    };
    await refused('the picker', () => start());

    // From the vault that is open, each starts; so does a key alone, as from a keybinding.
    set(two);
    await shows(posted, two);
    warnings.length = 0;
    send({ type: 'startWorker', key: 'DEMO-1', root: two });
    await waitFor(() => state.terminals.length === 1, 'the worker', 30_000);
    assert.equal(served(state.terminals[0].shellArgs), two);
    set(one);
    await shows(posted, one);
    await start('DEMO-1');
    assert.equal(state.terminals.length, 2);
    assert.equal(served(state.terminals[1].shellArgs), one);
    assert.deepEqual(warnings, []);
  });
});

test("a worker started through a .cmd gets the vault server of its item's vault when the folder changes as its message is written (SA-556)", { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { handShim } = require('./helpers/cmdShims');
  const fsp = require('fs/promises');
  const realMkdtemp = fsp.mkdtemp;
  await withTwoVaults(async ({ f, state, one, two, set, warnings, served, start }) => {
    const shim = path.join(f.root, 'claude.cmd');
    fs.writeFileSync(shim, handShim(process.execPath, 'stub.js'));
    state.config.claudeCommand = shim;
    let dir;
    fsp.mkdtemp = async (...args) => {
      set(two);
      return (dir = await realMkdtemp(...args));
    };
    try {
      await start('DEMO-1');
    } finally {
      fsp.mkdtemp = realMkdtemp;
    }
    assert.equal(state.terminals.length, 1, warnings.join(' | '));
    assert.match(fs.readFileSync(path.join(dir, 'message.md'), 'utf8'), /Synthetic thing of one/);
    const line = [state.terminals[0].shellArgs].flat().join(' ');
    assert.equal(served(['--mcp-config', /--mcp-config "?([^"]*?\.json)/.exec(line)[1]]), one);
  });
});

test("a worker in Chat here gets the vault server of its item's vault when the folder changes as its tab opens, and a message sent after one that wasn't reads the folder again (SA-556)", async () => {
  await withTwoVaults(async ({ f, state, one, two, set, warnings, spawned, served, start }) => {
    // With it git is asked before the process starts, so the change comes in between.
    fs.mkdirSync(path.join(f.repo, '.claude'));
    fs.writeFileSync(path.join(f.repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { allow: ['Bash(synthetic *)'] } }));
    state.config['agentVault.startWorkerIn'] = 'chatHere';
    const switchAs = (dir) => (state.onPanel = (p) => ((p.visible = true), set(dir)));
    switchAs(two);
    await start('DEMO-1');
    assert.equal(spawned.length, 1, warnings.join(' | '));
    assert.match(spawned[0].text, /Synthetic thing of one/);
    assert.equal(served(spawned[0].args), one);

    // Claude Code can't be found, so nothing starts and the message goes back to the box. Sent from there, it is a new start.
    state.config.claudeCommand = path.join(f.root, 'gone', 'claude.exe');
    switchAs(one);
    await start('DEMO-1');
    assert.equal(spawned.length, 1);
    state.config.claudeCommand = process.execPath;
    await state.panels.at(-1).onMessage({ command: 'chatSend', text: 'Go on' });
    await waitFor(() => spawned.length === 2, 'the second chat');
    assert.equal(served(spawned[1].args), one);
  });
});

// ---------- A worker in the folder itself (SA-865) ----------

test('a worker of a project whose work is done in the folder starts there, and a second one asks while its terminal, its tab or its session continued here is open (SA-865)', async () => {
  await withTwoVaults(async ({ f, state, warnings, spawned, start, worktrees }) => {
    state.infos = [];
    // In a worktree these would be passed with --settings.
    fs.mkdirSync(path.join(f.repo, '.claude'));
    fs.writeFileSync(path.join(f.repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(synthetic *)'] } }));
    state.config['agentVault.projects'] = { DEMO: { folder: f.repo, worktree: false } };
    const asks = async (key, about) => {
      const before = [state.terminals.length, spawned.length];
      warnings.length = 0;
      await start(key);
      assert.deepEqual(warnings, [`A worker on ${about} is still open in ${f.repo}. Two workers in one folder can write over each other's files. Start another?`]);
      assert.deepEqual([state.terminals.length, spawned.length], before, 'nothing started');
      warnings.length = 0;
    };

    await start('DEMO-1');
    assert.deepEqual(warnings, []);
    assert.equal(state.terminals.length, 1);
    const [{ cwd, shellArgs, terminal }] = state.terminals;
    assert.equal(cwd, f.repo);
    assert.ok(!shellArgs.includes('--settings'), shellArgs.join(' '));
    assert.match(shellArgs.at(-1), /through to in_review, then end with your final report\.$/);
    await asks('DEMO-2', 'DEMO-1');

    // Its terminal closes, and then its session is resumed in another.
    state.closeTerminal(terminal, { code: 0, reason: 2 });
    const id = shellArgs[shellArgs.indexOf('--session-id') + 1];
    const at = new Date(Date.now() - 600_000);
    writeSession(path.join(state.projectsDir, 'repo'), id, [{ type: 'user', message: { content: 'Work DEMO-1' }, cwd: f.repo, uuid: 'w-1', timestamp: at.toISOString() }]);
    fs.utimesSync(path.join(state.projectsDir, 'repo', `${id}.jsonl`), at, at);
    await state.commands['claudeSessions.refresh']();
    await state.commands['claudeSessions.resume']({ sessionKey: `claude:${id}` });
    assert.equal(state.terminals.length, 2, warnings.join(' | '));
    await asks('DEMO-2', 'DEMO-1');
    state.closeTerminal(state.terminals[1].terminal, { code: 0, reason: 2 });

    // In Chat here: as long as the tab is open, or its Claude Code still runs.
    state.config['agentVault.startWorkerIn'] = 'chatHere';
    await start('DEMO-2');
    assert.deepEqual(warnings, []);
    assert.equal(spawned.length, 1);
    assert.ok(!spawned[0].args.includes('--settings'), spawned[0].args.join(' '));
    assert.match(spawned[0].text, /Work DEMO-2/);
    await asks('DEMO-3', 'DEMO-2');
    const { child } = spawned[0];
    const ended = new Promise((resolve) => child.once('close', resolve));
    state.panels.at(-1).dispose();
    // Its tab is closed in the middle of a reply, which Claude Code is left to finish.
    await asks('DEMO-3', 'DEMO-2');
    child.kill();
    await ended;
    await new Promise(setImmediate);
    await start('DEMO-3');
    assert.deepEqual(warnings, []);
    assert.equal(spawned.length, 2);

    // No worktree was made or recorded, so there is none to remove.
    assert.equal(worktrees(), 1);
    assert.deepEqual(fs.readdirSync(path.join(f.repo, '.claude')), ['settings.json']);
    assert.ok(!fs.existsSync(path.join(f.storage, 'worker-worktrees')));
    state.infos.length = 0;
    await state.commands['claudeSessions.vault.removeWorkerWorktrees']();
    // None is said to be kept either.
    assert.deepEqual(state.infos, ['No worker worktree can be removed now.']);
    assert.ok(fs.existsSync(f.repo));
  }, 2);
});

// ---------- Two starts on one session in an ordinary folder (SA-619) ----------

/** What comes to it once it is `shut` waits until it is opened, or until `release` lets that one through. */
function testGate() {
  const held = [];
  let closed = false;
  return {
    get held() {
      return held.filter(Boolean).length;
    },
    shut: () => void (closed = true),
    open: () => ((closed = false), held.splice(0).forEach((go) => go?.())),
    release: (i) => (held[i]?.(), (held[i] = undefined)),
    pass: () => (closed ? new Promise((resolve) => held.push(resolve)) : undefined),
  };
}

/**
 * SA-619: a session of `source` in an ordinary folder, with the vault server on. Its chats are stand-ins in this process,
 * so nothing here depends on how fast a process starts, and a start's waits are gates: `list` is Claude Code's list of
 * running processes, `file` the vault server's file (every start in a terminal waits for it after its checks), `reply` a
 * chat's reply and `exit` its end. `most` is the most processes there were on the session at the moment one started.
 */
async function withOrdinarySession(source, body) {
  const f = vaultFlagFixture('claude-sessions-ordinary-folder-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const { state } = f;
  const copilot = source === 'copilot-cli';
  const id = copilot ? f.ID : 'dddd-6190';
  const session = { sessionKey: `${source}:${id}` };
  if (!copilot) {
    const at = new Date(Date.now() - 600_000);
    writeSession(path.join(state.projectsDir, 'repo'), id, [
      { type: 'user', message: { content: 'A session' }, cwd: f.repo, uuid: `${id}-1`, timestamp: at.toISOString() },
      { type: 'assistant', message: { id: 'm-1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done.' }] }, cwd: f.repo, uuid: `${id}-2`, timestamp: at.toISOString() },
    ]);
    fs.utimesSync(path.join(state.projectsDir, 'repo', `${id}.jsonl`), at, at);
  }
  state.progress = [];
  Object.assign(state.config, { claudeCommand: process.execPath, copilotCommand: process.execPath, reuseTranscriptTab: false });

  const gates = { list: testGate(), file: testGate(), reply: testGate(), exit: testGate() };
  const fsp = require('fs/promises');
  const real = { readdir: fsp.readdir, mkdir: fsp.mkdir, spawn: childProcess.spawn };
  const same = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(b).toLowerCase();
  fsp.readdir = async (dir, ...rest) => {
    if (same(dir, path.join(f.root, 'sessions'))) await gates.list.pass();
    return real.readdir(dir, ...rest);
  };
  fsp.mkdir = async (dir, ...rest) => {
    if (same(dir, path.join(f.storage, 'mcp'))) await gates.file.pass();
    return real.mkdir(dir, ...rest);
  };

  const chats = [];
  const alive = () => chats.filter((c) => c.exitCode === null && c.signalCode === null);
  const terminals = () => state.terminals.filter((t) => t.terminal.exitStatus === undefined);
  const now = { most: 0 };
  const count = () => (now.most = Math.max(now.most, alive().length + terminals().length));
  childProcess.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !Array.isArray(args)) {
      return real.spawn(exe, args, opts);
    }
    const child = Object.assign(new NodeEmitter(), { pid: 0, exitCode: null, signalCode: null, args, wrote: '', stdout: new NodeEmitter(), stderr: new NodeEmitter() });
    const exit = (code, signal = null) => {
      if (child.exitCode === null && child.signalCode === null) {
        Object.assign(child, { exitCode: code, signalCode: signal });
        setImmediate(() => (child.emit('exit', code, signal), child.emit('close', code, signal)));
      }
    };
    child.kill = () => (exit(null, 'SIGTERM'), true);
    const say = (...records) => alive().includes(child) && child.stdout.emit('data', records.map((r) => JSON.stringify(r) + '\n').join(''));
    child.stdin = Object.assign(new NodeEmitter(), { write: () => true, end: () => exit(0) });
    if (!args.includes('--output-format')) {
      // Copilot CLI's long-lived runtime, which ends at once so that a message has a process of its own, or its model list.
      setImmediate(() => exit(1));
      return child;
    }
    child.stdin.write = (text) => {
      child.wrote += text;
      const request = text.includes('"subtype":"remote_control","enabled":false') && JSON.parse(text).request_id;
      if (request) {
        // Its end waits for this answer.
        setImmediate(say, { type: 'control_response', response: { subtype: 'success', request_id: request, response: {} } });
      }
      if (!copilot && text.includes('"type":"user"')) {
        void Promise.resolve(gates.reply.pass()).then(() => setImmediate(say, { type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 1 }));
      }
      return true;
    };
    child.stdin.end = async () => {
      if (copilot) {
        const at = { timestamp: new Date().toISOString(), parentId: null };
        await new Promise(setImmediate);
        say({ type: 'user.message', data: { content: child.wrote }, id: `u-${chats.length}`, ...at });
        await gates.reply.pass();
        say({ type: 'assistant.message', data: { messageId: 'm', content: 'Done.', toolRequests: [] }, id: `a-${chats.length}`, ...at }, { type: 'result', sessionId: id, exitCode: 0 });
      }
      await gates.exit.pass();
      exit(0);
    };
    chats.push(child);
    count();
    return child;
  };

  try {
    const { vscode, send } = await activateWithSidebar(state);
    const createTerminal = vscode.window.createTerminal;
    vscode.window.createTerminal = (options) => {
      const made = createTerminal(options);
      count();
      return made;
    };
    // Every question gets the answer that goes ahead; `answer` can be set to give another.
    const asked = [];
    const answers = { answer: undefined };
    vscode.window.showWarningMessage = async (message, options, ...buttons) => {
      asked.push(message);
      return answers.answer ? answers.answer(message, buttons) : ['Wait for the Reply', 'End Chat and Resume', 'Resume Anyway', 'Send Anyway', 'Chat Anyway'].find((b) => buttons.includes(b));
    };
    const copied = [];
    vscode.env.clipboard.writeText = async (text) => void copied.push(text);
    const open = async () => {
      await state.commands['claudeSessions.openTranscript'](session);
      const panel = state.panels.at(-1);
      const posts = [];
      panel.webview.postMessage = async (m) => posts.push(m);
      return { panel, posts };
    };
    /** Ends what is left, so the next run starts clean. */
    const reset = async (panel) => {
      Object.values(gates).forEach((g) => g.open());
      terminals().forEach((t) => state.closeTerminal(t.terminal, { code: 0 }));
      await panel?.onMessage({ command: 'chatEnd' });
      alive().forEach((c) => c.kill());
      await waitFor(() => !alive().length, 'the chats to end');
      panel?.dispose();
      await new Promise((r) => setTimeout(r, 5));
      for (const list of [chats, state.terminals, state.infos, asked, copied, state.progress]) list.length = 0;
      now.most = 0;
    };
    await body({ f, state, vscode, id, session, gates, chats, alive, terminals, now, asked, answers, copied, open, reset, sidebar: send });
    assert.deepEqual(state.errors, []);
  } finally {
    Object.values(gates).forEach((g) => g.open());
    await deactivateBundle();
    Object.assign(fsp, { readdir: real.readdir, mkdir: real.mkdir });
    childProcess.spawn = real.spawn;
    undoTmp();
    await stopStandInsAndRemove(f.root);
  }
}

/**
 * Runs pairs of starts of one session in an ordinary folder. `when`, the second start begins:
 * - `together`: in the same tick as the first, both then waiting for the list of running processes;
 * - `past`: once the first, in a terminal, is past its checks; the second's own checks end after that terminal has opened;
 * - `reply`: while the first waits for the chat's running reply to end (Wait for the Reply);
 * - `idle`: while the first waits for an idle chat to exit;
 * - `view`: in the 250 ms that Resume from the Sessions view waits after End Chat and Resume (SA-542); the chat, which
 *   either may end, exits after them.
 * There must never be two processes on the session, both starts must end, each message must be in one place, and a click
 * asks at most one question about the chat it ends.
 */
async function ordinaryPairs(source, when, wanted) {
  await withOrdinarySession(source, async ({ state, id, session, gates, chats, alive, terminals, now, asked, answers, copied, open, reset, sidebar }) => {
    const starts = sessionStarts(state, session, source === 'claude' ? 'claude' : 'copilot-cli', `${id}-1`);
    if (source !== 'claude') {
      delete starts['Remote Control'];
      delete starts.Rewind;
    }
    const firsts = when === 'view' ? { 'Resume from the Sessions view': { terminal: true, go: () => state.commands['claudeSessions.resume']({ ...session, webviewSection: 'session', webview: 'claudeSessions.list' }) } } : starts;
    let shown = 0;
    state.commands['claudeSessions.list.focus'] = () => void shown++;
    const wrong = [];
    let ran = 0;
    for (const [first, a] of Object.entries(firsts)) {
      for (const [second, b] of Object.entries(starts)) {
        if (!wanted(a, b, second)) {
          continue;
        }
        ran++;
        const pair = `${first}, then ${second}`;
        const { panel, posts } = await open();
        const [one, two] = ['The first message', 'The second message'];
        // A question about a chat the pair itself started is left unanswered: that chat keeps the session.
        answers.answer = when === 'together' || when === 'past' ? () => undefined : undefined;
        if (when === 'reply' || when === 'idle' || when === 'view') {
          if (when === 'reply') gates.reply.shut();
          await panel.onMessage({ command: 'chatSend', text: 'An earlier message' });
          await waitFor(() => chats.at(-1)?.wrote.includes('An earlier message'), `${pair}: the earlier message to be sent`);
          await waitFor(() => (when === 'reply' ? gates.reply.held === 1 : stateSinceSent(posts)?.busy === false), `${pair}: the chat to be ready`);
          if (when !== 'reply') gates.exit.shut();
        } else {
          gates.list.shut();
          gates.file.shut();
        }
        shown = 0;
        if (when === 'view') sidebar({ type: 'keyboard', on: false, menu: true });
        const begun = [a.go(panel, one)];
        if (when === 'past') {
          gates.list.open();
          await waitFor(() => gates.file.held === 1, `${pair}: the first to pass its checks`);
          gates.list.shut();
        } else if (when !== 'together') {
          await waitFor(() => (when === 'reply' ? state.progress.length : when === 'idle' ? gates.exit.held : shown) > 0, `${pair}: the first to wait`);
        }
        begun.push(b.go(panel, two));
        // Long enough for the second to come to where it waits; it is late to nothing when it takes longer.
        await new Promise((r) => setTimeout(r, when === 'view' ? 300 : 10));
        if (when === 'past') {
          gates.file.release(0);
          await waitFor(() => terminals().length === 1, `${pair}: the first terminal`);
        }
        Object.values(gates).forEach((g) => g.open());
        const over = () => alive().length + terminals().length > 0;
        const results = await Promise.all(begun.map((p, i) => ([a, b][i].endless ? Promise.race([p, waitFor(over, `${pair}: a process`)]) : p)));
        await new Promise((r) => setTimeout(r, 10));
        if (when === 'together' && !a.terminal && !b.terminal) {
          await waitFor(() => b.says !== 'in chat' || chats.some((c) => c.wrote.includes(two)), `${pair}: the second message to be sent`);
        }

        // A Copilot CLI chat has no process between two messages.
        const left = alive().length + terminals().length;
        if (now.most > 1 || (source === 'claude' ? left !== 1 : left > 1) || chats.length + state.terminals.length === 0) {
          wrong.push(`${pair}: ${now.most} processes at once, ${terminals().length} terminals and ${alive().length} chats left`);
        }
        [a, b].forEach((start, i) => {
          const text = [one, two][i];
          const at = messagePlaces(start, text, results[i], { chats, terminals: state.terminals, copied, posts });
          if (start.says && at.length !== 1) {
            wrong.push(`${pair}: "${text}" is ${at.length ? `in ${at.join(' and ')}` : 'nowhere'}`);
          }
        });
        const about = asked.filter((m) => /is being chatted with|is still replying/.test(m)).length;
        const clicks = [a, b].filter((s) => s.terminal).length;
        const told = asked.filter((m) => /is open in a terminal/.test(m)).length;
        if (about > clicks || told > 1) {
          wrong.push(`${pair}: ${about} questions about the chat from ${clicks} clicks, and ${told} times that a terminal has it`);
        }
        await reset(panel);
        await Promise.all(begun);
      }
    }
    assert.deepEqual(wrong, []);
    assert.ok(ran > 0);
  });
}

for (const [source, name] of [['claude', 'Claude Code'], ['copilot-cli', 'Copilot CLI']]) {
  test(`${name}: two starts of a session in an ordinary folder at once put one process on it, and no message is lost or sent twice (SA-619)`, () =>
    ordinaryPairs(source, 'together', (a, b) => a.terminal || b.terminal));
  test(`${name}: a start of a session in an ordinary folder while a terminal for it is about to open puts one process on it, and no message is lost or sent twice (SA-619)`, () =>
    ordinaryPairs(source, 'past', (a) => a.terminal));
  // Rewind is not offered during a reply.
  test(`${name}: a start of a session while another waits for its chat's reply puts one process on it, and no message is lost or sent twice (SA-619)`, () =>
    ordinaryPairs(source, 'reply', (a, b, second) => a.terminal && second !== 'Rewind'));
}

test('a start of a session while another waits for its idle chat to exit puts one process on it, and no message is lost or sent twice (SA-619)', () =>
  ordinaryPairs('claude', 'idle', (a) => a.terminal));

test('a start of a session just after End Chat and Resume from the Sessions view puts one process on it, and no message is lost or sent twice (SA-619)', () =>
  ordinaryPairs('claude', 'view', () => true));

for (const source of ['claude', 'copilot-cli']) {
  test(`Resume told to wait for the reply waits for one a message has started since too, asks once, and can be cancelled (${source}, SA-619)`, async () => {
    await withOrdinarySession(source, async ({ state, session, gates, chats, alive, terminals, now, asked, open, reset }) => {
      const run = async () => {
        const { panel } = await open();
        gates.reply.shut();
        await panel.onMessage({ command: 'chatSend', text: 'An earlier message' });
        await waitFor(() => gates.reply.held === 1, 'the first reply to run');
        const resumed = state.commands['claudeSessions.resume'](session);
        await waitFor(() => state.progress.length === 1, 'Resume to wait');
        const sent = panel.onMessage({ command: 'chatSend', text: 'Meanwhile' });
        // The message's chat takes the session: Resume is past its checks, and held, until that chat runs.
        gates.file.shut();
        gates.reply.release(0);
        await sent;
        await waitFor(() => chats.at(-1).wrote.includes('Meanwhile') && gates.reply.held === 1, 'the chat of the message');
        await waitFor(() => gates.file.held === 1, 'Resume to pass its checks');
        return { panel, resumed };
      };
      // The chat keeps the session: Resume waits again, asking nothing, until the user cancels that.
      let { panel, resumed } = await run();
      state.cancelProgress = true;
      gates.file.open();
      assert.equal(await resumed, false);
      state.cancelProgress = false;
      assert.equal(state.progress.length, 2);
      assert.equal(asked.length, 1, asked.join('\n'));
      assert.equal(alive().length, 1);
      assert.equal(state.terminals.length, 0);
      await reset(panel);

      // Its reply ends: the terminal opens, and the message has had its reply.
      ({ panel, resumed } = await run());
      gates.file.open();
      await waitFor(() => state.progress.length === 2, 'Resume to wait again');
      assert.equal(state.terminals.length, 0);
      gates.reply.open();
      assert.equal(await resumed, true);
      assert.equal(asked.length, 1, asked.join('\n'));
      assert.deepEqual([alive().length, terminals().length, now.most], [0, 1, 1]);
      await reset(panel);
    });
  });
}

test('Resume Anyway is asked once when a message takes the session meanwhile (SA-619)', async () => {
  await withOrdinarySession('claude', async ({ f, state, id, session, gates, chats, terminals, now, asked, open, reset }) => {
    // This test's own process stands in for a Claude Code in another window.
    const registry = path.join(f.root, 'sessions');
    fs.mkdirSync(registry);
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, cwd: f.repo, startedAt: Date.now() - 60_000, kind: 'interactive', entrypoint: 'cli', status: 'idle' }));
    const { panel } = await open();
    gates.file.shut();
    const resumed = state.commands['claudeSessions.resume'](session);
    await waitFor(() => gates.file.held === 1, 'Resume to pass its checks');
    await panel.onMessage({ command: 'chatSend', text: 'Meanwhile' });
    await waitFor(() => chats.length === 1, 'the chat');
    gates.file.open();
    assert.equal(await resumed, true);
    assert.equal(terminals().length, 1);
    assert.equal(now.most, 1);
    // Resume's, the message's own, and Resume's about the chat it then found.
    assert.equal(asked.length, 3, asked.join('\n'));
    assert.equal(asked.filter((m) => /Resuming it here as well/.test(m)).length, 1, asked.join('\n'));
    await reset(panel);
  });
});

test('through a script, a Send that loses to another start says only that its message is on the clipboard, and leaves no file (SA-619)', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const { handShim } = require('./helpers/cmdShims');
  await withOrdinarySession('claude', async ({ f, state, vscode, session, gates, terminals, copied, reset }) => {
    const shim = path.join(f.root, 'claude.cmd');
    fs.writeFileSync(shim, handShim(process.execPath, 'stub.js'));
    state.config.claudeCommand = shim;
    const text = 'Say "x" & rem';
    const written = () => {
      const dir = path.join(f.tmp, 'claude-sessions-handoffs');
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    };
    const send = () => state.commands['claudeSessions.sendMessage'](session, text, 'claude', 'same', false);
    const fsp = require('fs/promises');
    const realMkdtemp = fsp.mkdtemp;
    const made = [];
    t.after(() => (fsp.mkdtemp = realMkdtemp));
    fsp.mkdtemp = async (...args) => {
      const dir = await realMkdtemp(...args);
      made.push(dir);
      return dir;
    };
    gates.file.shut();
    const sent = send();
    await waitFor(() => gates.file.held === 1, 'Send to pass its checks');
    assert.deepEqual(written(), [], 'the message is written only after the vault server is read (SA-556)');
    assert.deepEqual(state.infos, [], 'nothing is said of a file no session may read');
    const resumed = state.commands['claudeSessions.resume'](session);
    await waitFor(() => gates.file.held === 2, 'Resume to pass its checks');
    gates.file.release(1);
    assert.equal(await resumed, true);
    gates.file.open();
    assert.equal(await sent, true);
    assert.equal(terminals().length, 1);
    assert.deepEqual(copied, [text]);
    assert.equal(state.infos.length, 1, state.infos.join('\n'));
    assert.match(state.infos[0], /Your message is on the clipboard/);
    assert.equal(made.length, 1, 'the message was written');
    assert.deepEqual(written(), []);
    await reset();

    // One that opens its terminal says where the message is, and leaves it there.
    assert.equal(await send(), true);
    const file = path.join(f.tmp, 'claude-sessions-handoffs', written()[0], 'message.md');
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(state.infos.length, 1, state.infos.join('\n'));
    assert.ok(state.infos[0].includes(file));
    assert.deepEqual(copied, []);

    // A terminal that VS Code refuses to open leaves no file either.
    await reset();
    fs.rmSync(path.join(f.tmp, 'claude-sessions-handoffs'), { recursive: true });
    vscode.window.createTerminal = () => {
      throw new Error('synthetic');
    };
    await assert.rejects(send, /synthetic/);
    assert.deepEqual(written(), []);
  });
});

// ---------- The preview tab moves on while a start in it waits (SA-619) ----------

/**
 * Opens a session of `source` in the shared preview tab of an ordinary folder. `other` is the second session there, which
 * nothing has, and `showOther` opens it from the sidebar, which gives the tab it is in. A start that never ends is a failure
 * here, not a hang: `ended` gives it a time, and the terminals, which such a start keeps finding, are closed after the test.
 */
async function withPreviewTab(source, body) {
  await withOrdinarySession(source, async (o) => {
    const { f, state, terminals, open } = o;
    state.config.reuseTranscriptTab = true;
    const other = source === 'claude' ? f.CLAUDE_ID : f.CHAT_ID;
    const showOther = async () => {
      const before = state.panels.length;
      const titles = state.panels.map((p) => p.title);
      void state.commands['claudeSessions.openTranscript']({ sessionKey: `${source}:${other}` });
      const moved = () => (state.panels.length > before ? state.panels.at(-1) : state.panels.find((p, i) => p.title !== titles[i]));
      await waitFor(moved, 'the other session to be shown');
      return moved();
    };
    const ended = async (start, what) => {
      let over = false;
      void start.then(() => (over = true));
      await waitFor(() => over, what);
    };
    const resumedIn = (chat) => chat.args.find((arg, i) => chat.args[i - 1] === '--resume' || arg.startsWith('--resume='))?.replace('--resume=', '');
    try {
      await body({ ...o, ...(await open()), other, showOther, ended, resumedIn });
    } finally {
      terminals().forEach((t) => state.closeTerminal(t.terminal, { code: 0 }));
    }
  });
}

for (const [source, name] of [['claude', 'Claude Code'], ['copilot-cli', 'Copilot CLI']]) {
  test(`${name}: a message checked while its session opens in a terminal and the preview tab is asked to show another one goes back to its box (SA-619)`, async () => {
    await withPreviewTab(source, async ({ state, session, gates, chats, terminals, now, asked, panel, posts, showOther, ended, reset }) => {
      gates.file.shut();
      const resumed = state.commands['claudeSessions.resume'](session);
      await waitFor(() => gates.file.held === 1, 'Resume to pass its checks');
      gates.list.shut();
      const sent = panel.onMessage({ command: 'chatSend', text: 'For the first session' });
      await waitFor(() => gates.list.held > 0, 'the message to be checked');
      const second = await showOther();
      gates.file.open();
      assert.equal(await resumed, true);
      assert.equal(terminals().length, 1);
      gates.list.open();
      await ended(sent, 'the message to be refused');
      assert.deepEqual(posts.filter((m) => m.type === 'sent' || m.type === 'sendFailed').map((m) => m.type), ['sendFailed']);
      assert.equal(chats.length, 0, 'no chat was started, on either session');
      assert.equal(now.most, 1);
      assert.equal(asked.filter((m) => /is open in a terminal/.test(m)).length, 1, asked.join('\n'));
      assert.notEqual(second, panel, 'the other session has a tab of its own');
      second.dispose();
      await reset(panel);
    });
  });

  test(`${name}: a message that waits for its session's ended chat goes to that session when the preview tab is asked to show another one (SA-619)`, async () => {
    await withPreviewTab(source, async ({ id, gates, chats, now, panel: first, open, showOther, ended, resumedIn, reset }) => {
      gates.reply.shut();
      await first.onMessage({ command: 'chatSend', text: 'An earlier message' });
      await waitFor(() => gates.reply.held === 1, 'the reply to run');
      first.dispose();
      // Open again, in a new preview tab, while the closed tab's chat finishes its reply.
      const { panel, posts } = await open();
      const sent = panel.onMessage({ command: 'chatSend', text: 'For the first session' });
      await waitFor(() => posts.some((m) => m.type === 'sent'), 'the message to wait');
      const second = await showOther();
      gates.reply.open();
      await ended(sent, 'the message to be sent');
      await waitFor(() => chats.some((c) => c.wrote.includes('For the first session')), 'a chat to get the message');
      assert.deepEqual(chats.map((c) => [resumedIn(c), c.wrote.includes('For the first session')]), [[id, false], [id, true]]);
      assert.equal(now.most, 1);
      assert.notEqual(second, panel, 'the other session has a tab of its own');
      second.dispose();
      await reset(panel);
    });
  });
}

test('a rewind checked while the preview tab is asked to show another session starts its own session (SA-619)', async () => {
  await withPreviewTab('claude', async ({ id, gates, chats, panel, showOther, resumedIn, reset }) => {
    gates.list.shut();
    const rewound = panel.onMessage({ command: 'chatRewind', uuid: `${id}-1`, prompt: 'A session', images: [] });
    await waitFor(() => gates.list.held > 0, 'the rewind to be checked');
    const second = await showOther();
    gates.list.open();
    await waitFor(() => chats.length === 1, 'the chat to start');
    assert.equal(resumedIn(chats[0]), id);
    assert.notEqual(second, panel, 'the other session has a tab of its own');
    second.dispose();
    await reset(panel);
    await rewound;
  });
});
