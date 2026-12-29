// Loads the bundled extension (dist/extension.js) against a fake VS Code API and drives the sidebar and
// transcript webviews. Catches packaging problems such as a dependency failing to load at activation.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');

// The user's agents are read from CLAUDE_CONFIG_DIR/agents (else ~/.claude/agents). Every test here starts with that
// pointed at an empty temp folder, so agents on this machine never add a step to a picker a test drives.
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
const emptyConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-config-'));
process.env.CLAUDE_CONFIG_DIR = emptyConfigDir;
test.after(() => {
  if (savedConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  }
  fs.rmSync(emptyConfigDir, { recursive: true, force: true });
});

// On Windows a line typed for `copilot` depends on every file by that name on the PATH (SA-565). So every test starts with
// one good one there, an empty file that is only looked at, and without the folders on this machine that have another.
const savedPathEnv = process.env.PATH;
const copilotOnPath = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-path-'));
if (process.platform === 'win32') {
  fs.writeFileSync(path.join(copilotOnPath, 'copilot.exe'), '');
  const has = (dir) => ['.exe', '.cmd', '.bat'].some((ending) => fs.existsSync(path.join(dir, `copilot${ending}`)));
  process.env.PATH = [copilotOnPath, ...savedPathEnv.split(';').filter((dir) => !dir || !has(dir))].join(';');
}
test.after(() => {
  process.env.PATH = savedPathEnv;
  fs.rmSync(copilotOnPath, { recursive: true, force: true });
});

// SA-266: a Claude Code tab's chips ask Claude Code what it applies where no settings file decides, with one short
// process (src/defaultsProbe.ts) started in the background as the tab is drawn. The tests below count the processes
// their own cp.spawn sees, so a defaults probe is set aside here by its args and never reaches them: it is answered by
// a fake process, with `defaultsProbeApplied` (the model it was asked about, else that `model`), or, while that is
// unset, it fails as a Claude Code that cannot start does. `defaultsProbeManaged`, when set, is reported as the managed
// settings it applies (SA-192). While `defaultsProbeHold` is a promise, the answer waits for it. `defaultsProbes` lists
// every one started.
const { EventEmitter: NodeEmitter } = require('events');
const childProcess = require('child_process');
const defaultsProbes = [];
let defaultsProbeApplied;
let defaultsProbeManaged;
let defaultsProbeHold;
const isDefaultsProbe = (args) =>
  Array.isArray(args) && !args.includes('--resume') && args.includes('--setting-sources') && args[args.indexOf('--setting-sources') + 1] === 'user';
function fakeDefaultsProbe(args, opts) {
  const applied = defaultsProbeApplied;
  const sources = defaultsProbeManaged ? [{ source: 'policySettings', settings: defaultsProbeManaged }] : undefined;
  const hold = defaultsProbeHold;
  const child = new NodeEmitter();
  Object.assign(child, { pid: 0, exitCode: null, signalCode: null, stdout: new NodeEmitter(), stderr: new NodeEmitter() });
  const exit = (code, signal = null) => {
    if (child.exitCode === null && child.signalCode === null) {
      Object.assign(child, { exitCode: code, signalCode: signal });
      setImmediate(() => child.emit('exit', code, signal));
    }
  };
  child.kill = () => exit(null, 'SIGTERM');
  child.stdin = Object.assign(new NodeEmitter(), {
    write: (line) => {
      const msg = JSON.parse(line);
      setImmediate(async () => {
        await hold;
        if (!applied) {
          child.stderr.emit('data', 'Error: synthetic, no Claude Code in this test\n');
          return exit(1);
        }
        const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : applied.model;
        const response = { applied: { ...applied, model }, ...(sources ? { sources } : {}) };
        child.stdout.emit('data', JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } }) + '\n');
      });
      return true;
    },
    end: () => exit(0),
  });
  defaultsProbes.push({ args, cwd: opts?.cwd, child });
  return child;
}
{
  // Whatever a test assigns to cp.spawn is kept, and a defaults probe is sent past it. Reading cp.spawn gives that
  // function behind the same check, so a test's `realSpawn` (read before it assigns its own) is the real one.
  let current = childProcess.spawn;
  Object.defineProperty(childProcess, 'spawn', {
    configurable: true,
    enumerable: true,
    get: () => {
      const inner = current;
      const wrapped = (exe, args, opts) => (isDefaultsProbe(args) ? fakeDefaultsProbe(args, opts) : inner(exe, args, opts));
      wrapped.inner = inner;
      return wrapped;
    },
    set: (f) => {
      current = f.inner ?? f;
    },
  });
}

/**
 * The `finally` of a Chat here test: stops the stand-in processes still running, waits for them to exit, then removes
 * the test's temp folder. It never throws. On Windows a stand-in that is still running (or still exiting) holds its
 * working folder, so removing the folder fails with EPERM, and an error thrown from a `finally` would replace the
 * test's own failure, the one that left the stand-in running. A folder that still cannot be removed is left behind,
 * with a warning.
 */
async function stopStandInsAndRemove(root, children = []) {
  const running = children.filter((c) => c.exitCode === null && c.signalCode === null);
  await Promise.all(
    running.map(
      (c) =>
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000);
          c.once('exit', () => (clearTimeout(timer), resolve()));
          c.kill();
        }),
    ),
  );
  try {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    console.warn(`Left the test folder ${root} behind: ${err.code ?? err.message}`);
  }
}

function fakeVscode(state) {
  class EventEmitter {
    constructor() {
      this.listeners = [];
      this.event = (f) => (this.listeners.push(f), { dispose() {} });
    }
    fire(x) {
      this.listeners.forEach((f) => f(x));
    }
  }
  const disposable = { dispose() {} };
  /** Closes a fake terminal: sets its exit status (unless it has one) and tells onDidCloseTerminal's listeners. */
  const closeTerminal = (terminal, exitStatus) => {
    terminal.exitStatus ??= exitStatus;
    (state.terminalClosed ?? []).forEach((f) => f(terminal));
  };
  state.closeTerminal = closeTerminal;
  const uri = (p) => ({ fsPath: p, toString: () => 'file://' + p });
  const webview = (posted) => ({
    cspSource: 'vscode-webview:',
    options: {},
    html: '',
    asWebviewUri: (u) => uri(u.fsPath),
    onDidReceiveMessage: (f) => ((webview.handler = f), disposable),
    postMessage: async (m) => posted.push(m),
  });
  return {
    EventEmitter,
    Uri: {
      file: uri,
      joinPath: (b, ...p) => uri(path.join(b.fsPath, ...p)),
      parse: uri,
      from: (c) => ({ ...c, fsPath: c.path, toString: () => `${c.scheme}:${c.path}?${c.query ?? ''}` }),
    },
    ThemeIcon: class {
      constructor(id) {
        this.id = id;
      }
    },
    RelativePattern: class {
      constructor(base, pattern) {
        this.base = base;
        this.pattern = pattern;
      }
    },
    ViewColumn: { Active: -1, Beside: -2 },
    TerminalLocation: { Panel: 1 },
    ProgressLocation: { Notification: 15 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    InputBoxValidationSeverity: { Info: 1, Warning: 2, Error: 3 },
    extensions: { getExtension: (id) => state.extensions?.[id], onDidChange: () => disposable },
    env: { clipboard: { writeText: async () => {} }, openExternal: async () => {} },
    workspace: {
      workspaceFolders: [],
      // Every source reads from temp folders (state.config), never from this machine's real sessions.
      // A setting the user has not set gives the caller's default, or the one VS Code has registered for it when a test
      // lists one in state.registeredDefaults (an earlier version's, as after Restart Extensions, SA-207).
      getConfiguration: () => ({
        get: (k, d) =>
          k === 'projectsDir'
            ? state.projectsDir
            : k in (state.config ?? {})
              ? state.config[k]
              : k in (state.registeredDefaults ?? {})
                ? state.registeredDefaults[k]
                : d,
        // What the user set is the user settings' value (state.config). A test adds a value set in another place
        // ({ workspaceValue, ... }) in state.inspect[key], as a setting set in more than one place.
        inspect: (k) => ({
          key: `claudeSessions.${k}`,
          defaultValue: state.registeredDefaults?.[k],
          globalValue: state.config?.[k],
          ...(state.inspect?.[k] ?? {}),
        }),
        // Writes are kept in state.updates (and where they went, in state.updateTargets), and read back by get, as a
        // real setting would be.
        update: async (k, v, target) => {
          (state.updates ??= []).push([k, v]);
          (state.updateTargets ??= []).push(target);
          if (v === undefined) delete (state.config ??= {})[k];
          else (state.config ??= {})[k] = v;
          // As VS Code does, the change is reported before the write's promise settles; only where a test asks.
          if (state.reportUpdates) state.changeConfig(k);
        },
      }),
      // Watchers are kept in state.watchers, so a test can fire one as if its files had changed on disk.
      createFileSystemWatcher: (pattern) => {
        const w = { pattern, change: [], create: [], disposed: false };
        (state.watchers ??= []).push(w);
        return {
          onDidCreate: (f) => (w.create.push(f), disposable),
          onDidChange: (f) => (w.change.push(f), disposable),
          onDidDelete: () => disposable,
          dispose: () => (w.disposed = true),
        };
      },
      // Listeners are kept, so state.changeConfig(key) can report a setting changed as if by hand.
      onDidChangeConfiguration: (f) => {
        (state.configListeners ??= []).push(f);
        state.changeConfig ??= (key) =>
          state.configListeners.forEach((l) => l({ affectsConfiguration: (s) => s === 'claudeSessions' || s === `claudeSessions.${key}` }));
        return disposable;
      },
      onDidChangeWorkspaceFolders: () => disposable,
      // A test fires state.closeDocument as if a document had closed (Chat here's editor context, SA-345).
      onDidCloseTextDocument: (state.closeDocument = new EventEmitter()).event,
      // The notebooks a test lists in state.notebookDocuments.
      get notebookDocuments() {
        return state.notebookDocuments ?? [];
      },
      // Providers are kept by scheme, so a test can read a virtual document the extension serves.
      registerTextDocumentContentProvider: (scheme, provider) => (((state.contentProviders ??= {})[scheme] = provider), disposable),
      // The open documents a test lists in state.textDocuments.
      get textDocuments() {
        return state.textDocuments ?? [];
      },
      // What a document is opened from (an untitled one's { content, language }, or a URI) is kept in state.opened,
      // and stands for the document.
      openTextDocument: async (options) => ((state.opened ??= []).push(options), options),
    },
    window: {
      registerWebviewViewProvider: (id, provider) => ((state.providers[id] = provider), disposable),
      createWebviewPanel: () => {
        const panel = { webview: webview(state.panelPosts), reveal() {}, title: '' };
        panel.onDidDispose = (f) => ((panel.dispose = f), disposable);
        panel.webview.onDidReceiveMessage = (f) => ((panel.onMessage = f), disposable);
        // A test sets panel.visible and calls panel.viewState() as if the panel were hidden or shown.
        panel.onDidChangeViewState = (f) => ((panel.viewState = f), disposable);
        state.panels.push(panel);
        // A test can change a new panel before the extension uses it (make setting its page take time, say).
        state.onPanel?.(panel);
        return panel;
      },
      // A test fires state.terminalClosed's listeners (closeTerminal) as if a terminal had closed.
      onDidCloseTerminal: (f) => ((state.terminalClosed ??= []).push(f), disposable),
      // A test fires these as if the window lost focus or another terminal became the active one.
      onDidChangeWindowState: (state.windowState = new EventEmitter()).event,
      onDidChangeActiveTerminal: (state.activeTerminal = new EventEmitter()).event,
      // The text editor a test sets in state.activeTextEditor, and these fired as if it changed or its selection did.
      get activeTextEditor() {
        return state.activeTextEditor;
      },
      onDidChangeActiveTextEditor: (state.activeEditor = new EventEmitter()).event,
      // The text editors a test lists in state.visibleTextEditors, and this fired as if that list changed.
      get visibleTextEditors() {
        return state.visibleTextEditors ?? [];
      },
      onDidChangeVisibleTextEditors: (state.visibleEditors = new EventEmitter()).event,
      onDidChangeTextEditorSelection: (state.editorSelection = new EventEmitter()).event,
      // `shown` counts show() calls; `sent` is the last sendText and `typed` every one; `terminal` is the object
      // returned, so a test can close it (exitStatus). dispose() closes it as an extension would (no exit code).
      createTerminal: (options) => {
        const terminal = {
          show() { options.shown = (options.shown ?? 0) + 1; },
          sendText(t) { options.sent = t; (options.typed ??= []).push(t); },
          dispose() {
            options.disposed = true;
            closeTerminal(terminal, { code: undefined, reason: 4 });
          },
        };
        state.terminals.push(Object.assign(options, { terminal }));
        return terminal;
      },
      showErrorMessage: (m) => state.errors.push(m),
      showWarningMessage: async () => undefined,
      // state.infoPick, when set, answers a notification's buttons (a function of the text and the buttons).
      showInformationMessage: async (m, ...items) => (state.infos?.push(m), state.infoPick?.(m, items)),
      // Focused unless a test sets state.windowFocused to false.
      state: {
        get focused() {
          return state.windowFocused !== false;
        },
      },
      // A progress notification: kept in state.progress; state.cancelProgress cancels it as soon as it shows.
      withProgress: (options, task) => {
        const listeners = [];
        const token = { isCancellationRequested: false, onCancellationRequested: (f) => (listeners.push(f), disposable) };
        (state.progress ??= []).push(options);
        if (state.cancelProgress) {
          setTimeout(() => {
            token.isCancellationRequested = true;
            listeners.forEach((f) => f());
          }, 0);
        }
        return task({ report() {} }, token);
      },
      setStatusBarMessage() {},
      // Each call is kept in state.shownDocuments; state.showTextDocument, when a test sets it, gives the editor.
      showTextDocument: async (doc, options) => ((state.shownDocuments ??= []).push({ doc, options }), state.showTextDocument?.(doc, options)),
      // Tests answer quick picks by setting state.pick to a function of the items and options.
      showQuickPick: async (items, options) => state.pick?.(items, options),
      // A quick pick built by hand is answered the same way: state.pick gets its items and { title, placeHolder,
      // activeItems }, and what it returns is accepted (undefined dismisses it). Each one is kept in state.quickPicks;
      // its type(value) runs its onDidChangeValue listeners, as typing in the box does.
      createQuickPick: () => {
        const accept = [];
        const hide = [];
        const change = [];
        const qp = {
          value: '',
          items: [],
          activeItems: [],
          selectedItems: [],
          type: (value) => ((qp.value = value), change.forEach((f) => f(value))),
          onDidAccept: (f) => (accept.push(f), disposable),
          onDidHide: (f) => (hide.push(f), disposable),
          onDidChangeValue: (f) => (change.push(f), disposable),
          onDidChangeActive: () => disposable,
          onDidTriggerItemButton: () => disposable,
          // Enter on the row the user is on.
          enter: () => ((qp.selectedItems = qp.activeItems.slice(0, 1)), accept.forEach((f) => f())),
          hide: () => hide.forEach((f) => f()),
          dispose() {},
          // Where a test sets state.drive, it gets the quick pick instead, and drives it with type() and enter().
          show: () =>
            state.drive ? void state.drive(qp) : void Promise.resolve(state.pick?.(qp.items, { title: qp.title, placeHolder: qp.placeholder, activeItems: qp.activeItems })).then((picked) => {
              if (picked) {
                qp.selectedItems = [picked];
                accept.forEach((f) => f());
              } else {
                qp.hide();
              }
            }),
        };
        (state.quickPicks ??= []).push(qp);
        return qp;
      },
      // The status bar items made, so a test can read what they show.
      createStatusBarItem: (alignment, priority) => {
        const item = { alignment, priority, text: '', visible: false, show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {} };
        (state.statusBar ??= []).push(item);
        return item;
      },
      // Tests answer input boxes the same way, with state.input.
      showInputBox: async (options) => state.input?.(options),
      // Editor tabs, only where a test sets state.tabGroups (a fake with `all`, `close` and `onDidChangeTabs`).
      get tabGroups() {
        return state.tabGroups;
      },
    },
    commands: {
      registerCommand: (id, f) => ((state.commands[id] = f), disposable),
      executeCommand: async (id, ...args) => state.commands[id]?.(...args),
    },
    _webview: webview,
  };
}

/**
 * Resolves once `condition()` is truthy, checking every 10 ms; throws after `timeout` ms naming `what`. Use it in place
 * of a fixed sleep wherever the step has something to wait for: a slow CI runner can take longer than any fixed sleep.
 * A step that checks nothing happened (a cancelled pick) has nothing to wait for and keeps its sleep.
 */
async function waitFor(condition, what, timeout = 10000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeout) {
      throw new Error(`timed out after ${timeout} ms waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The extension's deactivate, on the bundle the last activateWithSidebar loaded: what closing the window runs. */
function deactivateBundle() {
  return require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
}

/**
 * Removes a test's temp folder, for the tests that open an agent vault in it (SA-464). On Windows, Node 24's rmSync
 * gave up on EPERM within a few milliseconds whatever maxRetries said, so the retries are here, for a few seconds
 * (a virus scanner or the indexer opening a new file). A folder that still will not go is left and noted rather than
 * failing a test that passed: what held it is tested where it lives (vaultHost.test.js).
 */
async function removeTempFolder(root, t, ms = 5000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (err) {
      if (Date.now() > deadline || !['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(err.code)) {
        t.diagnostic(`left the temp folder ${path.basename(root)}: ${err.code ?? err.message}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

/** The sidebar's last `state` post, once the session store has finished loading. */
async function waitForLoadedState(posted) {
  const last = () => posted.filter((m) => m.type === 'state').pop();
  await waitFor(() => last()?.loaded === true, 'the sidebar to post a loaded state');
  return last();
}

function writeSession(dir, id, lines) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

/**
 * Moves the session folder `from` recorded in fixtures copied under `dir` to `to`, an empty folder it creates, so a
 * test never reads a real folder (C:\repo, a home folder) and its .claude/agents. Rewrites the raw and JSON forms.
 */
function relocate(dir, from, to) {
  fs.mkdirSync(to, { recursive: true });
  const json = (s) => JSON.stringify(s).slice(1, -1);
  for (const name of fs.readdirSync(dir, { recursive: true })) {
    const file = path.join(dir, name);
    if (fs.statSync(file).isFile()) {
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, text.split(json(from)).join(json(to)).split(from).join(to));
    }
  }
}

test('bundled extension activates, fills the sidebar, and renders a transcript', async () => {
  // EXT_DIR lets this run against an unpacked .vsix to check what actually ships.
  const extDir = process.env.EXT_DIR || path.join(__dirname, '..');
  const bundle = path.join(extDir, 'dist', 'extension.js');
  assert.ok(fs.existsSync(bundle), 'run `npm run bundle` first');

  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-'));
  // The session's folder: an empty temp folder, so no project agents.
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-repo-'));
  const ts = new Date().toISOString();
  writeSession(path.join(projectsDir, 'C--repo'), 'aaaa-1111', [
    { type: 'user', message: { content: 'Add a **dark mode** toggle' }, cwd: repo, gitBranch: 'main', timestamp: ts },
    {
      type: 'assistant',
      message: {
        id: 'm1',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'Done:\n\n```ts\nconst x = 1;\n```' }],
        usage: { input_tokens: 10, cache_creation_input_tokens: 20000, cache_creation: { ephemeral_1h_input_tokens: 20000 }, cache_read_input_tokens: 0, output_tokens: 500 },
      },
      effort: 'high',
      timestamp: ts,
    },
    { type: 'ai-title', aiTitle: 'Dark mode toggle' },
  ]);

  const noSources = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-none-'));
  const state = {
    projectsDir,
    config: { copilotDir: noSources, vscodeUserDir: noSources, continueInNewSessionTarget: 'sameTool' },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
  };
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[bundle];
    const ext = require(bundle);
    // globalState: a plain object, so the test can see what is remembered.
    const globalState = { get: (k) => state.memento?.[k], update: async (k, v) => ((state.memento ??= {})[k] = v) };
    ext.activate({ subscriptions: [], extensionUri: vscode.Uri.file(extDir), globalState });

    // SA-433: the agent vault's host code is neither bundled nor loaded at activation; a vault view loads it on first use.
    const vaultFiles = /[\\/]vendor[\\/]vault[\\/](host|rules)\.cjs$/;
    assert.deepEqual(Object.keys(require.cache).filter((f) => vaultFiles.test(f)), []);
    assert.doesNotMatch(fs.readFileSync(bundle, 'utf8'), /var VaultService = class|chokidar/);

    const provider = state.providers['claudeSessions.list'];
    assert.ok(provider, 'sidebar webview provider registered');

    const posted = [];
    let handler;
    const view = {
      visible: true,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((handler = f), { dispose() {} }) },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    };
    provider.resolveWebviewView(view);
    assert.match(view.webview.html, /sidebar\.js/);
    assert.match(view.webview.html, /codicon\.css/);
    // The shared tooltips (SA-289): their stylesheet, and their script before the page's own, which writes the titles.
    assert.match(view.webview.html, /tooltip\.css/);
    assert.match(view.webview.html, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*viewKeyboard\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*sidebar\.js"/);

    handler({ type: 'ready' });
    const msg = await waitForLoadedState(posted);
    assert.ok(msg, 'state posted to sidebar');
    assert.equal(msg.loaded, true);
    assert.equal(msg.total, 1);
    assert.equal(msg.groups[0].sessions[0].title, 'Dark mode toggle');

    await state.commands['claudeSessions.openTranscript']({ sessionId: 'aaaa-1111' });
    const html = state.panels[0]?.webview.html ?? '';
    assert.match(html, /<strong>dark mode<\/strong>/);
    assert.match(html, /hljs-keyword/);
    assert.doesNotMatch(html, /data-highlight/);
    // Usage stats: context, a warm 1-hour cache, cost (10 input at $4, 20k 1h writes at $8 and 500 output at $20 per MTok = $0.17).
    assert.match(html, /claude-opus-5-5 · high/);
    assert.match(html, /20k<span> \/ 1M<\/span>/);
    assert.match(html, /class="stat cache" data-expires="\d+"/);
    assert.match(html, /<div class="stat-value">\$0\.17<\/div>/);
    // The same stats, compact, in the sticky top bar, with a second tool-call switch.
    assert.match(html, /<div class="topbar-stats"><button class="strip-stats" id="to-top"[^>]*>.*claude-opus-5-5 · high.*20k \/ 1M · 2%.*\$0\.17/);
    // Each figure's text in a span of its own, which a narrow bar cuts short, and its whole value in the title.
    assert.match(html, /<span class="model" title="Model: claude-opus-5-5 · high"><i class="codicon codicon-sparkle"><\/i><span>claude-opus-5-5 · high<\/span><\/span>/);
    assert.match(html, /<span title="Context window at the last request: 20k \/ 1M · 2%"><i class="codicon codicon-pie-chart"><\/i><span>20k \/ 1M · 2%<\/span><\/span>/);
    assert.match(html, /<span title="Cost at Claude API prices: \$0\.17"><i class="codicon codicon-credit-card"><\/i><span>\$0\.17<\/span><\/span>/);
    assert.match(html, /<span title="Tokens in and out: (\S+ in · \S+ out)"><i class="codicon codicon-symbol-numeric"><\/i><span>\1<\/span><\/span>/);
    assert.equal(html.match(/data-tools-toggle/g)?.length ?? 0, 0, 'no tool calls in this session, so no switches');
    const card = msg.groups[0].sessions[0];
    assert.ok(Math.abs(card.cost - 0.17004) < 1e-6);
    assert.ok(card.cacheExpires > Date.now());

    // Search: the sidebar sends the query, the host answers with matching ids, snippets and highlight words.
    const search = (query) => {
      handler({ type: 'search', query });
      return posted.filter((m) => m.type === 'searchResults').pop();
    };
    let results = search('"x = 1" toggle');
    assert.equal(results.query, '"x = 1" toggle');
    // Results are session keys, which stay unique across sources.
    assert.deepEqual(results.ids, ['claude:aaaa-1111']);
    assert.deepEqual(results.highlight, ['x = 1', 'toggle']);
    assert.match(results.snippets['claude:aaaa-1111'], /x = 1/);
    // Matched on the card alone: no snippet.
    results = search('dark OR nothing');
    assert.deepEqual(results.ids, ['claude:aaaa-1111']);
    assert.deepEqual(results.snippets, {});
    assert.deepEqual(search('"toggle dark"').ids, []);
    assert.deepEqual(search('toggle -const').ids, []);

    // Right-clicking a file searches the sidebar for its name, quoted when it has spaces.
    await state.commands['claudeSessions.searchForFile'](vscode.Uri.file(path.join(repo, 'toggle.ts')));
    assert.deepEqual(posted.filter((m) => m.type === 'setQuery').pop(), { type: 'setQuery', query: 'toggle.ts' });
    await state.commands['claudeSessions.searchForFile'](vscode.Uri.file(path.join(repo, 'dark mode.md')));
    assert.equal(posted.filter((m) => m.type === 'setQuery').pop().query, '"dark mode.md"');

    // Opening from a search passes the words on to the transcript page.
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111', highlight: ['const', 42] });
    await waitFor(() => /data-highlight=/.test(state.panels[0].webview.html), 'the transcript to render with highlights');
    assert.equal(state.panels.length, 1, 'existing panel reused');
    assert.match(state.panels[0].webview.html, /<body class="line-full reduce-motion-auto" data-session="[^"]*" data-highlight="\[&quot;const&quot;\]">/);
    assert.deepEqual(state.errors, []);

    // The transcriptLineWidth setting becomes a class on the page; an unknown value falls back to full.
    state.config = { ...(state.config ?? {}), transcriptLineWidth: 'narrow' };
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111' });
    await waitFor(() => !/line-full/.test(state.panels[0].webview.html), 'the transcript to render again');
    assert.match(state.panels[0].webview.html, /<body class="line-narrow reduce-motion-auto"/);
    state.config.transcriptLineWidth = 'huge';
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111' });
    await waitFor(() => !/line-narrow/.test(state.panels[0].webview.html), 'the transcript to render again');
    assert.match(state.panels[0].webview.html, /<body class="line-full reduce-motion-auto"/);
    delete state.config.transcriptLineWidth;

    // chatQuestionLayout: one question at a time unless it says stacked, and an open tab follows a change (SA-488).
    assert.doesNotMatch(state.panels[0].webview.html, /ask-stacked/);
    state.config.chatQuestionLayout = 'stacked';
    state.changeConfig('chatQuestionLayout');
    const layouts = () => state.panelPosts.filter((m) => m.type === 'questionLayout').map((m) => m.value);
    assert.deepEqual(layouts(), ['stacked']);
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111' });
    await waitFor(() => /<body class="[^"]* ask-stacked"/.test(state.panels[0].webview.html), 'the page to be drawn stacked');
    state.config.chatQuestionLayout = 'sideways';
    state.changeConfig('chatQuestionLayout');
    assert.deepEqual(layouts(), ['stacked', 'oneAtATime'], 'an unknown value is the default');
    delete state.config.chatQuestionLayout;

    // Transcripts share one preview tab until kept open (Keep open button, or keepOpen from a double-click).
    const open = (id, ...args) =>
      state.commands['claudeSessions.openTranscript']({ ...sessionA, id, title: `Session ${id}` }, ...args);
    const sessionA = { id: 'aaaa-1111', filePath: path.join(projectsDir, 'C--repo', 'aaaa-1111.jsonl'), projectDir: 'C--repo', cwd: repo, promptCount: 1 };
    const keepButton = /data-cmd="keepOpen"/;
    assert.match(state.panels[0].webview.html, keepButton, 'first tab is the preview');
    await open('bbbb');
    assert.equal(state.panels.length, 1, 'preview tab reused for another session');
    assert.equal(state.panels[0].title, 'Session bbbb');
    await state.panels[0].onMessage({ command: 'keepOpen' });
    await waitFor(() => !keepButton.test(state.panels[0].webview.html), 'the kept tab to render again');
    assert.doesNotMatch(state.panels[0].webview.html, keepButton, 'kept tab drops the button');
    await open('cccc');
    assert.equal(state.panels.length, 2, 'next transcript gets a new preview tab');
    await open('bbbb');
    assert.equal(state.panels.length, 2, 'kept session is focused, not reopened');
    assert.equal(state.panels[1].title, 'Session cccc', 'preview untouched');
    await open('cccc', [], true);
    assert.equal(state.panels.length, 2, 'keepOpen on the previewed session promotes it');
    assert.doesNotMatch(state.panels[1].webview.html, keepButton);
    await state.commands['claudeSessions.openTranscriptInNewTab']({ ...sessionA, id: 'dddd', title: 'Session dddd' });
    await open('eeee');
    assert.equal(state.panels.length, 4);
    assert.doesNotMatch(state.panels[2].webview.html, keepButton, 'Open in New Tab keeps it open');
    assert.match(state.panels[3].webview.html, keepButton);
    state.panels[3].dispose();
    await open('ffff');
    assert.equal(state.panels.length, 5, 'closing the preview tab means a new one next time');
    assert.deepEqual(state.errors, []);

    // A new tab is focused again once its first page has loaded, as long as it is still the active tab; the pages
    // after it (a rebuild, another session in the preview tab) leave focus alone.
    const reveals = (panel) => {
      const calls = [];
      panel.reveal = (...args) => calls.push(args);
      return calls;
    };
    const fresh = state.panels[4];
    const freshReveals = reveals(fresh);
    Object.assign(fresh, { active: true, viewColumn: 1 });
    await fresh.onMessage({ command: 'pageLoaded' });
    assert.deepEqual(freshReveals, [[1, false]], 'the new tab takes the keyboard once its page has loaded');
    await fresh.onMessage({ command: 'pageLoaded' });
    assert.equal(freshReveals.length, 1, 'a later page does not take focus again');
    fresh.dispose();
    await open('gggg');
    assert.equal(state.panels.length, 6, 'gggg opens in a new preview tab');
    const background = state.panels[5];
    const backgroundReveals = reveals(background);
    background.active = false;
    await background.onMessage({ command: 'pageLoaded' });
    assert.deepEqual(backgroundReveals, [], 'a tab that is no longer active is not brought forward');
    // A page that loads late after it was set leaves focus alone: by then the reader may be typing in a terminal or
    // the sidebar, which does not make the tab inactive.
    background.dispose();
    await open('hhhh');
    assert.equal(state.panels.length, 7, 'hhhh opens in a new preview tab');
    const late = state.panels[6];
    const lateReveals = reveals(late);
    Object.assign(late, { active: true, viewColumn: 1 });
    const realNow = Date.now;
    Date.now = () => realNow() + 2_000;
    try {
      await late.onMessage({ command: 'pageLoaded' });
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(lateReveals, [], 'a page that loads 2 s after it was set does not take the keyboard');

    // The time spent before the page is set (reading a big log, a slow git call) does not count: the reader is waiting
    // for the tab, so a page set 2 s after the tab opened still takes the keyboard when it loads at once (SA-70).
    // The fake's clock jumps 2 s as the extension sets the new tab's page.
    late.dispose();
    let skew = 0;
    Date.now = () => realNow() + skew;
    state.onPanel = (panel) => {
      let html = '';
      Object.defineProperty(panel.webview, 'html', {
        get: () => html,
        set: (v) => {
          if (!html) skew += 2_000;
          html = v;
        },
      });
    };
    let slowReveals;
    try {
      await open('iiii');
      const slow = state.panels[7];
      assert.equal(state.panels.length, 8, 'iiii opens in a new preview tab');
      slowReveals = reveals(slow);
      Object.assign(slow, { active: true, viewColumn: 1 });
      await slow.onMessage({ command: 'pageLoaded' });
      slow.dispose();
    } finally {
      Date.now = realNow;
      delete state.onPanel;
    }
    assert.equal(skew, 2_000, 'the page was set 2 s after the tab opened');
    assert.deepEqual(slowReveals, [[1, false]], 'a page set late but loaded at once takes the keyboard');

    // Opens a new preview tab for `id`, does `meanwhile` before its page loads, and returns the tab's reveals.
    const loadAfter = async (id, meanwhile, loaded = {}) => {
      await open(id);
      const panel = state.panels[state.panels.length - 1];
      const calls = reveals(panel);
      Object.assign(panel, { active: true, viewColumn: 1 });
      await meanwhile();
      calls.length = 0; // only what the page's load does
      await panel.onMessage({ command: 'pageLoaded', ...loaded });
      panel.dispose();
      return calls;
    };
    // The reader clicks or types somewhere else while the page loads: it stays there, though the tab is still active.
    assert.deepEqual(await loadAfter('jjjj', () => handler({ type: 'input' })), [], 'a click in the sidebar meanwhile keeps the keyboard there');
    assert.deepEqual(await loadAfter('kkkk', () => state.windowState.fire({ focused: false })), [], 'the window losing focus meanwhile');
    assert.deepEqual(await loadAfter('llll', () => state.activeTerminal.fire({})), [], 'another terminal becoming active meanwhile');
    // The reader clicked in the page before it loaded: a picker that click opened would close if the page took focus.
    assert.deepEqual(await loadAfter('tttt', () => {}, { touched: true }), [], 'a page already clicked in does not take the keyboard again');
    assert.deepEqual(await loadAfter('uuuu', () => {}, { touched: false }), [[1, false]], 'a page nobody touched takes it');
    // A click before the tab opened (the one that opens it) does not count, and neither does the second click of a
    // double-click, which asks for the same tab again.
    handler({ type: 'input' });
    const doubleClick = async () => {
      handler({ type: 'input' });
      await open('mmmm', [], true);
    };
    assert.deepEqual(await loadAfter('mmmm', doubleClick), [[1, false]], 'the second click of a double-click meanwhile');

    // Continue in new session, with continueInNewSessionTarget sameTool (state.config), so the session's own tool as
    // before Chat here was the default: the CLI is the terminal's process, with the handoff as one argument.
    await state.panels[0].onMessage({ command: 'continueInNewSession' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    const t = state.terminals.pop();
    assert.ok(t, 'terminal created');
    assert.equal(t.shellPath, 'claude');
    assert.equal(t.sent, undefined, 'nothing typed into a shell');
    assert.deepEqual(t.shellArgs.slice(0, 2), ['--name', 'Continued: Session bbbb']);
    const handoff = t.shellArgs[2];
    assert.equal(t.shellArgs.length, 3);
    assert.match(handoff, /## My last request\nAdd a \*\*dark mode\*\* toggle/);
    assert.match(handoff, /## Your last reply\nDone:/);
    assert.match(handoff, /wait for my instruction\.$/);
    assert.deepEqual(state.errors, []);

    // With model: tool, model, effort and agent picks (Default agent), then --model and --effort ahead of the handoff.
    const titles = [];
    state.pick = (items, options) => {
      titles.push(options.title);
      if (titles.length === 3) {
        assert.deepEqual(items.map((i) => i.label).slice(1), ['Low', 'Medium', 'High', 'Extra high', 'Max']);
        assert.equal(items.find((i) => i.value === 'xhigh').description, 'xhigh');
      }
      return items.find((i) => i.value === ['claude', 'sonnet', 'xhigh'][titles.length - 1]);
    };
    await state.panels[0].onMessage({ command: 'continueInNewSessionWithModel' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    const tm = state.terminals.pop();
    assert.equal(titles.length, 4, 'tool, model, effort, agent');
    assert.deepEqual(tm.shellArgs.slice(0, 6), ['--model', 'sonnet', '--effort', 'xhigh', '--name', 'Continued: Session bbbb']);
    // Default for both adds no flags; cancelling starts nothing.
    state.pick = (items) => items[0];
    await state.panels[0].onMessage({ command: 'continueInNewSessionWithModel' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    assert.equal(state.terminals.pop().shellArgs[0], '--name');
    state.pick = () => undefined;
    await state.panels[0].onMessage({ command: 'continueInNewSessionWithModel' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(state.terminals.length, 0);
    // Continuing a continued session doesn't stack the prefix.
    await state.commands['claudeSessions.continueInNewSession']({ ...sessionA, title: 'Continued: Continued: Session aaaa' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    assert.deepEqual(state.terminals.pop().shellArgs.slice(0, 2), ['--name', 'Continued: Session aaaa']);

    // Message box: the page says where it sends; sending resumes this session with the message as one argument.
    const composerData = (html) =>
      JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    const box = composerData(state.panels[0].webview.html);
    assert.equal(box.target, 'here', 'Chat here by default, for a Claude Code session');
    assert.deepEqual(box.targets.map((t) => [t.id, t.same]), [['here', true], ['claude', true], ['chat-here', false], ['copilot-cli', false], ['vscode-chat', false]]);
    assert.deepEqual(box.chat.modes.map((m) => m.id), ['ask', 'acceptEdits', 'plan', 'auto', 'deny']);
    assert.equal(box.chat.mode, 'ask', '"Ask me" by default');
    assert.match(state.panels[0].webview.html, /id="chat-live"/);
    assert.match(state.panels[0].webview.html, /id="chat-mode"/);
    // The pickers are chips that open a list (SA-212), in the one composer-menu of the chat bar, not native selects.
    for (const [id, role] of [['chat-mode', 'Permission mode'], ['chat-model', 'Model'], ['chat-effort', 'Effort']]) {
      assert.match(state.panels[0].webview.html, new RegExp(`<button type="button" class="chat-pick" id="${id}" aria-haspopup="listbox" aria-expanded="false" aria-controls="chat-pick-menu" data-role="${role}"`));
    }
    assert.match(state.panels[0].webview.html, /<div class="composer-menu chat-pick-menu" id="chat-pick-menu" role="listbox" hidden>/);
    assert.doesNotMatch(state.panels[0].webview.html, /<select/);
    // SA-213: the chips sit in a toolbar inside the message box, before Send, and their list opens from the box. The
    // status row above the box holds the state, Stop, and Remote Control and End chat as icon-only named buttons.
    {
      const html = state.panels[0].webview.html;
      const boxHtml = html.slice(html.indexOf('<div class="composer-box">'), html.indexOf('id="composer-status"'));
      assert.match(boxHtml, /id="chat-pickers"[^>]*hidden>[^]*id="chat-mode"[^]*id="chat-model"[^]*id="chat-effort"[^]*<\/div>\s*<div class="composer-actions">/);
      assert.match(boxHtml, /id="chat-pick-menu"/);
      const bar = /<div class="chat-bar" id="chat-bar" hidden>([^]*?)\n {2}<\/div>/.exec(html)[1];
      assert.doesNotMatch(bar, /chat-pick/, 'no picker in the status row');
      assert.match(bar, /id="chat-state"[^]*id="chat-stop"[^]*id="chat-remote"[^]*id="chat-end"/);
      assert.match(bar, /id="chat-remote" aria-label="Remote Control" aria-pressed="false" hidden><i class="codicon codicon-remote" aria-hidden="true"><\/i><\/button>/);
      assert.match(bar, /id="chat-end" aria-label="End chat" title="End chat: closes the Claude Code process behind it" hidden><i class="codicon codicon-close" aria-hidden="true"><\/i><\/button>/);
    }
    // The model picker (SA-119): the aliases, and the session's own model from its log until one is picked.
    assert.match(state.panels[0].webview.html, /id="chat-model"/);
    assert.deepEqual(box.chat.models.map((m) => m.id), ['opus', 'sonnet', 'haiku', 'fable']);
    assert.equal(box.chat.state.model, undefined, 'no model in this log, none picked: the page shows Default');
    assert.equal(box.context, 0);
    assert.equal(typeof box.cacheExpires, 'number', 'when the prompt cache lapses, for the default');
    assert.equal(typeof box.contextTokens, 'number', 'and how big the conversation is');
    state.config = { ...(state.config ?? {}), closeTranscriptOnResume: false };
    const sendBox = async (msg) => {
      state.panelPosts.length = 0;
      await state.panels[0].onMessage({ command: 'send', ...msg });
      await waitFor(() => state.panelPosts.some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the page to hear sent or sendFailed');
      return state.panelPosts.map((m) => m.type).filter((t) => t === 'sent' || t === 'sendFailed').pop();
    };
    assert.equal(await sendBox({ text: 'Add tests\nfor it', target: 'claude', mode: 'same' }), 'sent');
    const rt = state.terminals.pop();
    assert.equal(rt.shellPath, 'claude');
    assert.deepEqual(rt.shellArgs, ['--resume', 'bbbb', 'Add tests\nfor it']);
    assert.equal(rt.sent, undefined, 'nothing typed into a shell');
    // A new session with a handoff that ends with the message.
    assert.equal(await sendBox({ text: 'Next step', target: 'claude', mode: 'handoff' }), 'sent');
    const ht = state.terminals.pop();
    assert.deepEqual(ht.shellArgs.slice(0, 2), ['--name', 'Continued: Session bbbb']);
    assert.match(ht.shellArgs[2], /Carry on with my next request:\n\nNext step$/);
    // VS Code Chat can't take a message into this session, so it gets a handoff, sent at once; and is remembered.
    let chatOpen;
    state.commands['workbench.action.chat.newChat'] = () => {};
    state.commands['workbench.action.chat.open'] = (o) => (chatOpen = o);
    assert.equal(await sendBox({ text: 'Over to chat', target: 'vscode-chat', mode: 'same' }), 'sent');
    assert.equal(chatOpen.isPartialQuery, false);
    assert.match(chatOpen.query, /Over to chat$/);
    assert.equal(state.memento['composerTarget.claude'], 'vscode-chat');
    await state.panels[0].onMessage({ command: 'refresh' });
    await waitFor(() => composerData(state.panels[0].webview.html).target !== 'here', 'the transcript to render again');
    assert.equal(composerData(state.panels[0].webview.html).target, 'vscode-chat', 'the last tool chosen is the next default');
    // Nothing to send, or an unknown target: nothing happens and the page keeps the text.
    assert.equal(await sendBox({ text: '   ', target: 'claude', mode: 'same' }), 'sendFailed');
    assert.equal(await sendBox({ text: 'x', target: 'nope', mode: 'same' }), 'sendFailed');
    assert.equal(state.terminals.length, 0);
    delete state.config.closeTranscriptOnResume;
    delete state.memento['composerTarget.claude'];
    assert.deepEqual(state.errors, []);

    // Overview: one editor tab, filled when its page is ready, for the range the page asks for.
    const panelsBefore = state.panels.length;
    await state.commands['claudeSessions.openOverview']();
    await state.commands['claudeSessions.openOverview']();
    const overview = state.panels[state.panels.length - 1];
    assert.equal(state.panels.length, panelsBefore + 1, 'overview opened once');
    assert.match(overview.webview.html, /overview\.js/);
    assert.match(overview.webview.html, /tooltip\.css/);
    assert.match(overview.webview.html, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*overview\.js"/);
    state.panelPosts.length = 0;
    overview.onMessage({ type: 'ready', range: 7, scope: 'workspace' });
    const ov = state.panelPosts.filter((m) => m.type === 'state').pop();
    assert.ok(ov, 'state posted to overview');
    assert.equal(ov.scope, 'all', 'no folder open, so the workspace scope shows all projects');
    assert.equal(ov.hasWorkspace, false);
    assert.equal(ov.overview.range, 7);
    assert.equal(ov.overview.totals.sessions, 1);
    assert.ok(Math.abs(ov.overview.totals.cost - 0.17004) < 1e-6);
    assert.match(ov.overview.projects[0].name, /repo/);
    assert.deepEqual(ov.overview.models.map((m) => m.model), ['opus-5-5']);
    // Project filter: keys from allProjects; unknown ones are dropped.
    const repoKey = ov.overview.allProjects[0].key;
    overview.onMessage({ type: 'setFilters', range: 30, scope: 'pick', projects: [repoKey, 'nowhere'] });
    const filtered = state.panelPosts.filter((m) => m.type === 'state').pop();
    assert.equal(filtered.scope, 'pick');
    assert.equal(filtered.overview.range, 30);
    assert.deepEqual(filtered.overview.filter, [repoKey]);
    assert.equal(filtered.overview.totals.sessions, 1);
    // With a folder open, the workspace scope shows only sessions started inside it.
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(path.join(projectsDir, 'elsewhere')) }];
    overview.onMessage({ type: 'setFilters', range: 30, scope: 'workspace' });
    const ws = state.panelPosts.filter((m) => m.type === 'state').pop();
    assert.equal(ws.scope, 'workspace');
    assert.deepEqual(ws.workspaceKeys, []);
    assert.equal(ws.overview.totals.sessions, 0);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(repo) }];
    overview.onMessage({ type: 'setFilters', range: 30, scope: 'workspace' });
    assert.equal(state.panelPosts.filter((m) => m.type === 'state').pop().overview.totals.sessions, 1);
    vscode.workspace.workspaceFolders = [];

    // Assets referenced by the webviews must exist on disk.
    for (const f of ['media/sidebar.js', 'media/sidebar.css', 'media/transcript.js', 'media/askState.js', 'media/transcript.css', 'media/overview.js', 'media/costLabel.js', 'media/overview.css', 'media/tooltip.js', 'media/tooltip.css', 'node_modules/@vscode/codicons/dist/codicon.css', 'node_modules/@vscode/codicons/dist/codicon.ttf']) {
      assert.ok(fs.existsSync(path.join(extDir, f)), `${f} exists`);
    }
  } finally {
    Module._load = originalLoad;
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(noSources, { recursive: true, force: true });
  }
});

/** Activates the bundle against fake VS Code with the given state; returns the sidebar's posts and message handler. */
async function activateWithSidebar(state) {
  const extDir = process.env.EXT_DIR || path.join(__dirname, '..');
  const bundle = path.join(extDir, 'dist', 'extension.js');
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[bundle];
    // A test that sets state.memento gets a globalState kept in it. `state.mementoUpdate` replaces its writes.
    const globalState = state.memento && {
      get: (k) => state.memento[k],
      update: state.mementoUpdate ?? (async (k, v) => (v === undefined ? delete state.memento[k] : (state.memento[k] = v))),
      keys: () => Object.keys(state.memento),
    };
    require(bundle).activate({
      subscriptions: [],
      extensionUri: vscode.Uri.file(extDir),
      ...(globalState ? { globalState } : {}),
      ...(state.globalStorage ? { globalStorageUri: vscode.Uri.file(state.globalStorage) } : {}),
      ...(state.extensionMode ? { extensionMode: state.extensionMode } : {}),
    });
  } finally {
    Module._load = originalLoad;
  }
  const posted = [];
  let handler;
  // Kept so a test can read the page the sidebar was given (webview.html).
  const webview = { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((handler = f), { dispose() {} }) };
  state.providers['claudeSessions.list'].resolveWebviewView({
    visible: true,
    webview,
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
    show() {},
  });
  handler({ type: 'ready' });
  await waitForLoadedState(posted);
  return { vscode, posted, webview, send: handler, last: (type) => posted.filter((m) => m.type === type).pop() };
}

test('the --agent agent is a label on the sidebar card, the transcript header and the Overview rows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-agent-label-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  try {
    const dir = path.join(projectsDir, 'C--work-demo');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'agent-setting.jsonl'), path.join(dir, 'agent-0001.jsonl'));
    const demo = path.join(root, 'demo');
    relocate(dir, 'C:\\work\\demo', demo);
    // Renamed but started without --agent: agent-name holds its name, which is no agent.
    writeSession(dir, 'plain-0002', [
      { type: 'custom-title', customTitle: 'Tidy the docs' },
      { type: 'agent-name', agentName: 'Tidy the docs' },
      { type: 'user', message: { content: 'Tidy the README' }, cwd: demo, timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { send, last } = await activateWithSidebar(state);
    const cards = last('state').groups.flatMap((g) => g.sessions);
    const card = (id) => cards.find((c) => c.id === `claude:${id}`);
    assert.equal(card('agent-0001').agent, 'planner');
    // A rename is the title, exactly as typed, whether or not the session ran under --agent.
    assert.equal(card('agent-0001').title, 'Plan the release');
    assert.equal(card('plain-0002').agent, undefined, 'no agent, no label');
    assert.equal(card('plain-0002').title, 'Tidy the docs');
    send({ type: 'search', query: 'planner' });
    assert.deepEqual(last('searchResults').ids, ['claude:agent-0001'], 'the label is searchable');

    const chip = /<span class="chip agent" title="Agent"><i class="codicon codicon-hubot"><\/i>planner<\/span>/;
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:agent-0001' });
    assert.match(state.panels[0].webview.html, chip);
    assert.match(state.panels[0].webview.html, /<h1>Plan the release<\/h1>/);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:plain-0002' });
    assert.doesNotMatch(state.panels[0].webview.html, /chip agent/);
    assert.match(state.panels[0].webview.html, /<h1>Tidy the docs<\/h1>/);

    await state.commands['claudeSessions.openOverview']();
    const overview = state.panels[state.panels.length - 1];
    overview.onMessage({ type: 'ready', range: 0, scope: 'all' });
    const ov = state.panelPosts.filter((m) => m.type === 'state').pop().overview;
    assert.deepEqual(ov.recentSessions.map((s) => [s.id, s.agent, s.title]), [['claude:agent-0001', 'planner', 'Plan the release'], ['claude:plain-0002', undefined, 'Tidy the docs']]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an item panel holds the vault only while it is visible, and one hold at most (SA-435)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-panel-'));
  const state = { config: {}, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    const { VaultItemPanels } = require('../out/vaultItemPanel');
    let holds = 0;
    let most = 0;
    const host = {
      state: { kind: 'closed' },
      acquire() {
        most = Math.max(most, ++holds);
        let held = true;
        return { dispose: () => held && ((held = false), holds--) };
      },
      onDidChangeState: () => ({ dispose() {} }),
      onChanged: () => ({ dispose() {} }),
    };
    state.onPanel = (p) => (p.visible = true);
    const panels = new VaultItemPanels({ extensionUri: vscode.Uri.file(root), host, log() {}, revealInOS: async () => {} });
    panels.open('DEMO-1');
    assert.equal(holds, 1);
    const p = state.panels[0];
    p.visible = false;
    p.viewState();
    assert.equal(holds, 0);
    p.visible = true;
    p.viewState();
    p.viewState();
    assert.equal(holds, 1);
    panels.open('DEMO-1');
    assert.equal(state.panels.length, 1, 'an open item is revealed, not opened twice');
    p.dispose();
    assert.equal(holds, 0);
    assert.equal(most, 1);
    assert.deepEqual(panels.openKeys, []);
  } finally {
    Module._load = originalLoad;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Agent Vault view (SA-434): its page, the vault held only while visible, its rows, and a row opening the item panel (SA-435) and its edits (SA-436)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-view-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  // How long a wait on the vault gets: see `edit` below.
  const VAULT_WAIT_MS = 30_000;
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic ready thing' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic taken thing', assignee: 'ext-worker@a-branch' });
    // For the item panel (SA-435): a HANDOFF, a URL, a stream path the guard refuses, and an item link.
    await svc.updateItem('DEMO-1', { description: '## Synthetic\n\nSee [the page](https://example.com/page).' });
    await svc.addComment('DEMO-1', 'HANDOFF\nState: synthetic');
    await svc.addLink('DEMO-1', { type: 'url', target: 'https://example.com/x', label: 'PR #1' });
    await svc.addLink('DEMO-1', { type: 'file', target: 'C:\\x\\evil.exe::$DATA' });
    await svc.addLink('DEMO-1', { type: 'item', target: 'DEMO-2' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    writeSession(path.join(projectsDir, 'C--work-demo'), 'vault-0001', [
      { type: 'user', message: { content: 'Plan the work' }, cwd: path.join(root, 'demo'), timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    // The view's core comes through requireOnOwnRepo, never a plain `require`, whose Git commands would follow a variable
    // that names another repository (SA-554). A cached file's `require` comes through `_load` too.
    const required = [];
    const originalLoad = Module._load;
    t.mock.method(Module, '_load', function (request, ...rest) {
      required.push(request);
      return originalLoad.call(this, request, ...rest);
    });
    const { vscode } = await activateWithSidebar(state);
    const provider = state.providers['claudeSessions.vault'];
    assert.ok(provider, 'the Agent Vault view is registered');
    assert.ok(state.commands['claudeSessions.vault.openItem'], 'and its open command');
    // Contributed beside Sessions, collapsed until opened; the command is in the palette once a vault folder is set.
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes;
    assert.deepEqual(manifest.views.claudeSessions.map((v) => v.id), ['claudeSessions.list', 'claudeSessions.vault']);
    assert.equal(manifest.views.claudeSessions[1].visibility, 'collapsed');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.openItem')?.when, "config.claudeSessions.agentVault.folder != ''");
    // Start a Worker (SA-438): registered, in the palette once a folder is set, with its three settings.
    assert.ok(state.commands['claudeSessions.vault.startWorker'], 'and its start-a-worker command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.startWorker')?.when, "config.claudeSessions.agentVault.folder != ''");
    const props = (Array.isArray(manifest.configuration) ? manifest.configuration[0] : manifest.configuration).properties;
    assert.equal(props['claudeSessions.agentVault.startWorkerIn'].default, 'chatHere');
    assert.equal(props['claudeSessions.agentVault.workerWorktree'].default, true);
    assert.equal(props['claudeSessions.agentVault.projects'].scope, 'machine');
    // Removing finished workers' worktrees (SA-459): registered, in the palette and the view's title menu, its setting on.
    assert.ok(state.commands['claudeSessions.vault.addAgents'], 'and its add-agents command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.addAgents')?.when, "config.claudeSessions.agentVault.folder != ''");
    assert.equal(manifest.menus['view/title'].find((m) => m.command === 'claudeSessions.vault.addAgents')?.when, "view == claudeSessions.vault && config.claudeSessions.agentVault.folder != ''");
    assert.ok(state.commands['claudeSessions.vault.removeWorkerWorktrees'], 'and its remove-worktrees command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.removeWorkerWorktrees')?.when, "config.claudeSessions.agentVault.folder != ''");
    assert.equal(manifest.menus['view/title'].find((m) => m.command === 'claudeSessions.vault.removeWorkerWorktrees')?.when, 'view == claudeSessions.vault');
    assert.equal(props['claudeSessions.agentVault.offerWorkerWorktreeRemoval'].default, true);

    const posted = [];
    let send;
    let visibility;
    const view = {
      visible: false,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((send = f), { dispose() {} }) },
      onDidChangeVisibility: (f) => ((visibility = f), { dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    };
    provider.resolveWebviewView(view);
    const html = view.webview.html;
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    assert.doesNotMatch(html, /unsafe-inline/);
    assert.match(html, /codicon\.css/);
    assert.match(html, /tooltip\.css/);
    assert.match(html, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultFilter\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultPage\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultRowMenu\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*viewKeyboard\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vault\.js"/);
    assert.match(html, /<body class="reduce-motion-[a-z]+"/);

    // Resolved while hidden (a collapsed view is never resolved at all): the vault is not opened.
    send({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(posted.filter((m) => m.type === 'state' && m.state.kind === 'open').length, 0);

    // Shown: it opens the vault and posts the rows.
    view.visible = true;
    visibility();
    send({ type: 'ready' });
    const open = () => posted.filter((m) => m.type === 'state' && m.state.kind === 'open').pop();
    await waitFor(() => open(), 'the view to post the open vault', VAULT_WAIT_MS);
    Module._load.mock.restore();
    assert.deepEqual(required.map((r) => /[\\/]vendor[\\/]vault[\\/](\w+)\.cjs$/.exec(r)?.[1]).filter(Boolean), ['rules']);
    const model = open().state.model;
    assert.deepEqual(model.ready.map((r) => r.key), ['DEMO-1']);
    assert.deepEqual(model.groups.find((g) => g.status === 'todo').rows.map((r) => [r.key, r.assignee]), [['DEMO-1', undefined], ['DEMO-2', 'ext-worker@a-branch']]);
    assert.equal(view.description, '1 ready');

    // A row's menu runs the vault tab's commands (SA-513), told apart by the webview it was in: only a picker of the
    // view's rows switches its Escape key binding on.
    const contexts = [];
    state.commands.setContext = (key, on) => void (key === 'claudeSessions.vaultRowPicker' && contexts.push(on));
    let pickers = 0;
    const { showQuickPick } = vscode.window;
    vscode.window.showQuickPick = async () => void pickers++;
    for (const [webview, seen] of [['claudeSessions.vaultTab', []], ['claudeSessions.vault', [true, false]]]) {
      await state.commands['claudeSessions.vault.row.priority']({ webview, webviewSection: 'vaultItem', vaultItemKey: 'DEMO-1', vaultRoot: open().state.root });
      assert.deepEqual(contexts, seen, webview);
    }
    assert.equal(pickers, 2);
    vscode.window.showQuickPick = showQuickPick;

    // A row opens the item's panel (SA-435), not its file.
    state.onPanel = (p) => (p.visible = true);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);
    const external = [];
    vscode.env.openExternal = async (u) => void external.push(u.fsPath);
    send({ type: 'open', key: 'DEMO-1' });
    await waitFor(() => state.panels.length === 1, 'the item panel to open');
    const panel = state.panels[0];
    assert.equal(panel.iconPath.id, 'tasklist');
    assert.equal(state.shownDocuments?.length ?? 0, 0, 'no editor was opened');
    const panelHtml = panel.webview.html;
    const panelCsp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(panelHtml)?.[1] ?? '';
    // The whole policy: the formatted description editor (SA-522) must not loosen it.
    assert.match(panelCsp, /^default-src 'none'; style-src [^;' ]+; font-src [^;' ]+; script-src 'nonce-[A-Za-z0-9+/=]+'$/);
    assert.match(panelHtml, /data-description-editor="[^"]*dist[^"]*webview[^"]*descriptionEditor\.js"/);
    assert.doesNotMatch(panelHtml, /unsafe-inline/);
    assert.match(panelHtml, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultItem\.js"/);
    assert.match(panelHtml, /<body class="reduce-motion-[a-z]+"/);
    await panel.onMessage({ type: 'ready' });
    const itemState = (key) => state.panelPosts.filter((m) => m.type === 'state' && m.state.kind === 'open' && m.state.model.key === key).pop();
    await waitFor(() => itemState('DEMO-1'), 'the panel to post the item', VAULT_WAIT_MS);
    const item = itemState('DEMO-1').state.model;
    assert.equal(panel.title, 'DEMO-1 Synthetic ready thing');
    assert.equal(item.pinned, 0);
    assert.equal(item.comments[0].handoff, true);
    assert.match(item.descriptionHtml, /<h2>Synthetic<\/h2>/);
    assert.deepEqual(item.links.map((l) => [l.type, l.status]), [['url', undefined], ['file', undefined], ['item', 'todo']]);
    assert.deepEqual(item.backlinks, []);

    // The same row again reveals the panel rather than opening a second one.
    send({ type: 'open', key: 'DEMO-1' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(state.panels.length, 1);

    // Links: the URL opens; the stream path is refused before anything opens; the item link opens its panel.
    await panel.onMessage({ type: 'openLink', i: 0 });
    assert.deepEqual(external, ['https://example.com/x']);
    await panel.onMessage({ type: 'openLink', i: 1 });
    assert.match(warnings.at(-1), /colon/);
    await panel.onMessage({ type: 'openHref', href: 'command:workbench.action.quit' });
    assert.equal(external.length, 1, 'a command: link in markdown was opened');
    await panel.onMessage({ type: 'openHref', href: 'https://example.com/page' });
    assert.deepEqual(external, ['https://example.com/x', 'https://example.com/page']);
    await panel.onMessage({ type: 'openLink', i: 99 });
    await panel.onMessage({ type: 'openLink', i: 2 });
    assert.equal(state.panels.length, 2);
    await state.panels[1].onMessage({ type: 'ready' });
    await waitFor(() => itemState('DEMO-2'), 'the item link to open DEMO-2\'s panel', VAULT_WAIT_MS);
    assert.equal(state.panels[1].title, 'DEMO-2 Synthetic taken thing');
    state.panels[1].dispose();

    // Edits (SA-436). What is on disk is read back through a second VaultService, as an agent would see it.
    const rules = require(path.join(__dirname, '..', 'vendor', 'vault', 'rules.cjs'));
    const onDisk = async (key) => (await svc.snapshot()).items.find((i) => i.key === key);
    const results = () => state.panelPosts.filter((m) => m.type === 'editResult');
    const lastResult = () => results().at(-1);
    // The page's message, and the panel's answer to it: the next editResult for that edit.
    const opOf = (type) => ({ saveSummary: 'summary', saveDescription: 'description', addComment: 'comment' })[type] ?? type.slice(4).toLowerCase();
    // Each write is a vault commit, a git process. Under load (32 test processes and 24 CPU burners, SA-465) an answer
    // took up to 8.8 s, near the default 10 s deadline, and a full suite beside other workers is busier still. The
    // answer is the signal; the longer deadline only says how long a stuck write gets before the test names it.
    const edit = async (msg) => {
      const before = results().length;
      // The page sends the vault each text was started in (SA-482): the one its state named.
      panel.onMessage({ root: itemState('DEMO-1').state.root, ...msg });
      await waitFor(() => results().slice(before).some((r) => r.op === opOf(msg.type)), `the answer to ${msg.type}`, VAULT_WAIT_MS);
    };
    let modal;
    vscode.window.showWarningMessage = async (m, ...rest) => {
      warnings.push(m);
      return typeof rest[0] === 'object' && rest[0]?.modal ? modal?.(m, rest.slice(1)) : undefined;
    };
    state.infos = [];

    // A save carries no key the panel listens to: a forged one still writes DEMO-1 only.
    await edit({ type: 'saveSummary', text: '  Renamed ready thing ', base: 'Synthetic ready thing', key: 'DEMO-2' });
    assert.deepEqual(lastResult(), { type: 'editResult', op: 'summary', outcome: 'saved' });
    assert.equal((await onDisk('DEMO-1')).summary, 'Renamed ready thing');
    assert.equal((await onDisk('DEMO-2')).summary, 'Synthetic taken thing');
    // A summary that isn't one line is refused here, before the vault.
    await edit({ type: 'saveSummary', text: 'two\nlines', base: 'Renamed ready thing' });
    assert.equal(lastResult().outcome, 'failed');
    assert.match(lastResult().error, /one line/);

    // The status picker offers only the workflow's moves from todo, and writes the one picked.
    let offered;
    state.pick = (items) => ((offered = items.map((i) => i.status)), items.find((i) => i.status === 'in_progress'));
    await edit({ type: 'pickStatus' });
    assert.deepEqual(offered, [...rules.TRANSITIONS.todo]);
    assert.ok(!offered.includes('in_review'));
    assert.equal((await onDisk('DEMO-1')).status, 'in_progress');
    assert.equal(lastResult().outcome, 'saved');

    // Another writer moves it while the picker is open: nothing is written, and the picker opens again from there.
    const picks = [];
    state.pick = async (items) => {
      picks.push(items.map((i) => i.status));
      if (picks.length === 1) {
        await svc.transition('DEMO-1', 'blocked');
        return items.find((i) => i.status === 'done');
      }
      return undefined;
    };
    await edit({ type: 'pickStatus' });
    assert.deepEqual(picks, [[...rules.TRANSITIONS.in_progress], [...rules.TRANSITIONS.blocked]]);
    assert.match(state.infos.at(-1), /DEMO-1 moved to Blocked while the picker was open/);
    assert.equal((await onDisk('DEMO-1')).status, 'blocked');
    assert.equal(lastResult().outcome, 'cancelled');

    // Priority; and while one picker is open, a second edit is refused rather than run beside it.
    let release;
    state.pick = (items) => new Promise((r) => (release = () => r(items.find((i) => i.priority === 'high'))));
    const first = edit({ type: 'pickPriority' });
    await waitFor(() => release, 'the priority picker');
    await edit({ type: 'pickLabels' });
    assert.deepEqual(lastResult(), { type: 'editResult', op: 'labels', outcome: 'failed', error: 'Another change to this item is still being made.' });
    release();
    await first;
    assert.equal((await onDisk('DEMO-1')).priority, 'high');

    // Labels: ticked and new ones become labels to add and remove. The picker opens from the item as the panel last heard
    // of it (SA-514), so wait for the panel to show the label another writer set.
    await svc.updateItem('DEMO-1', { labels: ['old-label'] });
    await waitFor(() => itemState('DEMO-1').state.model.fields.labels.includes('old-label'), 'the panel to show the new label', VAULT_WAIT_MS);
    state.pick = (items, options) => {
      assert.equal(options.canPickMany, true);
      assert.equal(items.find((i) => i.value === 'old-label').picked, true);
      return items.filter((i) => i.label.includes('New label'));
    };
    state.input = (options) => (assert.equal(options.validateInput('a,b'), 'A label has no comma.'), 'fresh-label');
    await edit({ type: 'pickLabels' });
    assert.deepEqual((await onDisk('DEMO-1')).labels, ['fresh-label']);

    // Assignee: typed, then replacing it asks first (Cancel keeps it; Unassign clears it).
    state.pick = (items) => items.find((i) => i.label.includes('Someone else'));
    state.input = (options) => (assert.equal(options.validateInput('me'), '"me" names nobody: use a name.'), 'ext-worker@typed');
    await edit({ type: 'pickAssignee' });
    assert.equal((await onDisk('DEMO-1')).assignee, 'ext-worker@typed');
    state.pick = (items) => items.find((i) => i.value === null);
    modal = () => undefined;
    await edit({ type: 'pickAssignee' });
    assert.equal((await onDisk('DEMO-1')).assignee, 'ext-worker@typed');
    assert.match(warnings.at(-1), /ext-worker@typed holds DEMO-1\. Unassign it\?/);
    modal = (m, actions) => actions[0];
    await edit({ type: 'pickAssignee' });
    assert.equal((await onDisk('DEMO-1')).assignee, undefined);

    // The description changed on disk while it was being edited: Cancel writes nothing, Overwrite writes the draft.
    await svc.updateItem('DEMO-1', { description: 'Written by an agent meanwhile' });
    modal = () => undefined;
    await edit({ type: 'saveDescription', text: 'My draft', base: '## Synthetic\n\nSee [the page](https://example.com/page).' });
    assert.equal(lastResult().outcome, 'cancelled');
    assert.match(warnings.at(-1), /DEMO-1's description changed on disk while you were editing it/);
    assert.equal((await onDisk('DEMO-1')).description, 'Written by an agent meanwhile');
    modal = (m, actions) => actions.at(-1);
    await edit({ type: 'saveDescription', text: 'My draft\r\n', base: '## Synthetic\n\nSee [the page](https://example.com/page).' });
    assert.equal(lastResult().outcome, 'saved');
    assert.equal((await onDisk('DEMO-1')).description, 'My draft');
    // Unchanged since the editor opened (as core stores it): no question asked.
    const asked = warnings.length;
    await edit({ type: 'saveDescription', text: 'My second draft', base: 'My draft\r\n  ' });
    assert.equal(warnings.length, asked);
    assert.equal((await onDisk('DEMO-1')).description, 'My second draft');
    // The preview is drawn by the panel's markdown renderer.
    panel.onMessage({ type: 'preview', text: '## Previewed', n: 3 });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'preview' && m.n === 3), 'the preview');
    assert.match(state.panelPosts.filter((m) => m.type === 'preview').at(-1).html, /<h2>Previewed<\/h2>/);

    // Comments (SA-454): signed with the comment author setting, "user" when unset, at application scope; never "me".
    assert.equal(props['claudeSessions.agentVault.commentAuthor'].default, 'user');
    assert.equal(props['claudeSessions.agentVault.commentAuthor'].scope, 'application');
    assert.deepEqual(itemState('DEMO-1').state.commentAs, { author: 'user' });
    const commentsOn = async (key) => ((await onDisk(key)).comments ?? []).map((c) => [c.author, c.body]);
    const before = (await commentsOn('DEMO-1')).length;
    // A forged key is not read: the comment goes on the panel's own item.
    await edit({ type: 'addComment', body: '  A synthetic review  ', key: 'DEMO-2' });
    assert.deepEqual(lastResult(), { type: 'editResult', op: 'comment', outcome: 'saved' });
    assert.deepEqual((await commentsOn('DEMO-1')).at(-1), ['user', 'A synthetic review']);
    assert.deepEqual(await commentsOn('DEMO-2'), []);
    // A blank body is refused before the vault.
    await edit({ type: 'addComment', body: ' \n ' });
    assert.equal(lastResult().outcome, 'failed');
    assert.match(lastResult().error, /empty/);
    assert.match(warnings.at(-1), /^Could not add the comment to DEMO-1: /);
    // "me" in the setting: the page is told why, and nothing is signed with it.
    state.config['agentVault.commentAuthor'] = 'me';
    state.changeConfig('agentVault.commentAuthor');
    await waitFor(() => 'problem' in (itemState('DEMO-1')?.state.commentAs ?? {}), 'the page to be told "me" is no name', VAULT_WAIT_MS);
    assert.match(itemState('DEMO-1').state.commentAs.problem, /names nobody/);
    await edit({ type: 'addComment', body: 'Would be unsigned' });
    assert.equal(lastResult().outcome, 'failed');
    assert.match(lastResult().error, /names nobody.*Comment Author/);
    // A name: the page says it, and the next comment carries it.
    state.config['agentVault.commentAuthor'] = '  e2e-reviewer ';
    state.changeConfig('agentVault.commentAuthor');
    await waitFor(() => itemState('DEMO-1')?.state.commentAs?.author === 'e2e-reviewer', 'the page to be told the new name', VAULT_WAIT_MS);
    await edit({ type: 'addComment', body: 'HANDOFF\nState: synthetic, from the panel' });
    assert.equal(lastResult().outcome, 'saved');
    assert.equal((await commentsOn('DEMO-1')).length, before + 2);
    assert.deepEqual((await commentsOn('DEMO-1')).at(-1), ['e2e-reviewer', 'HANDOFF\nState: synthetic, from the panel']);
    delete state.config['agentVault.commentAuthor'];
    let openedCommentSetting;
    state.commands['workbench.action.openSettings'] = (q) => (openedCommentSetting = q);
    await panel.onMessage({ type: 'openCommentSetting' });
    assert.equal(openedCommentSetting, 'claudeSessions.agentVault.commentAuthor');
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);

    // From the palette: a typed key in any case; a key that names nothing opens nothing and says so.
    state.drive = (qp) => (qp.type('demo-2'), qp.enter());
    await state.commands['claudeSessions.vault.openItem']();
    delete state.drive;
    assert.equal(state.panels.length, 3);
    await state.commands['claudeSessions.vault.openItem']('DEMO-99');
    assert.equal(state.panels.length, 3);
    assert.equal(warnings.at(-1), 'The agent vault has no item DEMO-99.');
    state.panels[2].dispose();
    // Hidden, then closed: the panel lets the vault go.
    panel.visible = false;
    panel.viewState();
    panel.dispose();

    // Hidden again: the page is gone until it says ready, so nothing more is posted to it.
    view.visible = false;
    visibility();
    const count = posted.length;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(posted.length, count);

    // The no-vault states, and the setting the page's button opens.
    let openedSetting;
    state.commands['workbench.action.openSettings'] = (q) => (openedSetting = q);
    send({ type: 'openSetting' });
    assert.equal(openedSetting, 'claudeSessions.agentVault.folder');
    delete state.config['agentVault.folder'];
    state.changeConfig('agentVault.folder');
    view.visible = true;
    visibility();
    send({ type: 'ready' });
    await waitFor(() => posted.at(-1)?.state?.kind === 'none', 'the no-folder state');
    assert.match(posted.at(-1).state.reason, /empty/);
    assert.equal(view.description, undefined);
    state.config['agentVault.folder'] = projectsDir;
    state.changeConfig('agentVault.folder');
    await waitFor(() => posted.at(-1)?.state?.kind === 'refused', 'the not-a-vault state');
    assert.match(posted.at(-1).state.reason, /not a vault/);
    view.visible = false;
    visibility();
    assert.deepEqual(state.errors, []);

    // The extension stops: the Escape key binding is off, whatever was open.
    contexts.length = 0;
    await deactivateBundle();
    assert.deepEqual(contexts, [false]);
  } finally {
    await svc.stopWatching();
    // SA-464: however the test ended, the window closes. A view or panel still holding the vault (a test that failed
    // part-way) leaves its watcher open, which can hold the folder and keeps this process from exiting.
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test('the agent vault\'s editor tab (SA-496): one per window, its rows and orders, the vault held only while it is visible', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-tab-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  const VAULT_WAIT_MS = 30_000;
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic epic', type: 'epic', status: 'in_progress' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic child', parent: 'DEMO-1' });
    await svc.createItem({ project: 'DEMO', summary: 'A synthetic finished thing', status: 'done' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    fs.mkdirSync(projectsDir, { recursive: true });
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    await activateWithSidebar(state);

    // The command and the view's title icon, both only once a vault folder is set.
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes;
    const id = 'claudeSessions.vault.openTab';
    const folderSet = "config.claudeSessions.agentVault.folder != ''";
    assert.equal(manifest.commands.find((c) => c.command === id)?.icon, '$(table)');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === id)?.when, folderSet);
    const icon = manifest.menus['view/title'].find((m) => m.command === id);
    assert.equal(icon?.when, `view == claudeSessions.vault && ${folderSet}`);
    assert.match(icon.group, /^navigation/);

    state.onPanel = (p) => (p.visible = true);
    state.commands[id]();
    assert.equal(state.panels.length, 1);
    const panel = state.panels[0];
    assert.equal(panel.iconPath.id, 'table');
    let revealed = 0;
    panel.reveal = () => revealed++;
    state.commands[id]();
    assert.equal(state.panels.length, 1, 'a second open brings the same tab forward');
    assert.equal(revealed, 1);

    const { html } = panel.webview;
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    assert.doesNotMatch(html, /unsafe-inline/);
    const files = [...html.matchAll(/(?:src|href)="[^"]*?([\w.]+\.(?:js|css))"/g)].map((m) => m[1]);
    assert.deepEqual(files, ['codicon.css', 'vault.css', 'vaultTab.css', 'tooltip.css', 'tooltip.js', 'vaultFilter.js', 'vaultPage.js', 'vaultRowMenu.js', 'vaultTabRows.js', 'vaultTabDrag.js', 'vaultTab.js']);

    // Its rows, by status until asked otherwise.
    const states = () => state.panelPosts.filter((m) => m.type === 'state');
    const isOpen = (m) => m?.state.kind === 'open' && !m.state.updating;
    const shows = (what, check = () => true) => waitFor(() => isOpen(states().at(-1)) && check(states().at(-1).state.model), what, VAULT_WAIT_MS);
    const entries = (sections) => sections.flatMap((s) => s.entries.map((e) => [e.key, e.depth]));
    panel.onMessage({ type: 'ready', view: null, seq: 0 });
    await shows('the tab to post the open vault');
    const { model } = states().at(-1).state;
    assert.deepEqual(model.rows.map((r) => [r.key, r.ready, r.closed]).sort(), [['DEMO-1', false, false], ['DEMO-2', true, false], ['DEMO-3', false, true]]);
    assert.deepEqual(model.view, { group: 'status', sort: null });
    assert.deepEqual(model.sections.map((s) => s.status), ['in_progress', 'in_review', 'blocked', 'todo', 'done', 'disregard']);

    // Another order is answered at once, with the rows it has and which request it answers.
    const view = { group: 'parent', sort: { column: 'key', dir: 'desc' } };
    const before = state.panelPosts.length;
    panel.onMessage({ type: 'arrange', view, seq: 1 });
    assert.equal(state.panelPosts.length, before + 1);
    const order = state.panelPosts.at(-1);
    assert.deepEqual([order.type, order.view, order.seq], ['order', view, 1]);
    assert.deepEqual(entries(order.sections), [['DEMO-3', 0], ['DEMO-1', 0], ['DEMO-2', 1]]);

    // A change on disk: the new rows, in the order asked for last.
    await svc.open(vault);
    await svc.updateItem('DEMO-2', { summary: 'Changed on disk' });
    await svc.stopWatching();
    await shows('the change on disk', (m) => m.rows.some((r) => r.summary === 'Changed on disk'));
    assert.deepEqual(states().at(-1).state.model.view, view);
    assert.equal(states().at(-1).seq, 1);

    // Hidden: nothing more is posted, and the vault is let go of. Shown again: the last rows at once, then as read.
    panel.visible = false;
    panel.viewState();
    await new Promise((r) => setTimeout(r, 100));
    const hiddenAt = state.panelPosts.length;
    panel.visible = true;
    panel.viewState();
    panel.onMessage({ type: 'ready', view, seq: 0 });
    await shows('the tab shown again to be up to date');
    const back = state.panelPosts.slice(hiddenAt).filter((m) => m.type === 'state');
    assert.equal(back[0].state.kind, 'open', 'the rows it had show while the vault opens');
    assert.equal(back[0].state.updating, true);
    assert.ok(!back.some((m) => m.state.kind === 'opening'));
    assert.deepEqual(back.at(-1).state.model.view, view);

    // Shown again with another folder set: never the old vault's rows.
    panel.visible = false;
    panel.viewState();
    state.config['agentVault.folder'] = projectsDir;
    state.changeConfig('agentVault.folder');
    const otherAt = state.panelPosts.length;
    panel.visible = true;
    panel.viewState();
    panel.onMessage({ type: 'ready', view, seq: 0 });
    await waitFor(() => states().at(-1)?.state.kind === 'refused', 'the not-a-vault state', VAULT_WAIT_MS);
    assert.ok(!state.panelPosts.slice(otherAt).some((m) => m.state?.kind === 'open'), "another vault's rows were shown");
    delete state.config['agentVault.folder'];
    state.changeConfig('agentVault.folder');
    await waitFor(() => states().at(-1)?.state.kind === 'none', 'the no-folder state', VAULT_WAIT_MS);

    // Closed and opened again: a new tab, back to the first order.
    panel.dispose();
    state.config['agentVault.folder'] = vault;
    state.changeConfig('agentVault.folder');
    state.commands[id]();
    assert.equal(state.panels.length, 2);
    state.panels[1].onMessage({ type: 'ready', view: null, seq: 0 });
    await shows('the new tab to post the vault');
    assert.deepEqual(states().at(-1).state.model.view, { group: 'status', sort: null });

    // Cards moved one right after the other as the window closes are all saved by the time deactivate is done (SA-527).
    const drops = [['DEMO-1', 'in_progress', 'blocked'], ['DEMO-2', 'todo', 'in_progress'], ['DEMO-3', 'done', 'todo']];
    drops.forEach(([key, from, to], i) => state.panels[1].onMessage({ type: 'move', id: String(i + 1), key, root: vault, from, to }));
    await deactivateBundle();
    for (const [key, , to] of drops) assert.match(fs.readFileSync(path.join(vault, 'items', `${key}.md`), 'utf8'), new RegExp(`^status: ${to}$`, 'm'), key);
    assert.deepEqual(state.errors, []);
  } finally {
    await svc.stopWatching();
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test('the vault tab holds the vault only while it is visible, and one hold at most (SA-496)', async () => {
  const state = { config: {}, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    const { VaultTab } = require('../out/vaultTab');
    let holds = 0;
    let most = 0;
    const host = {
      state: { kind: 'closed' },
      acquire() {
        most = Math.max(most, ++holds);
        let held = true;
        return { dispose: () => held && ((held = false), holds--) };
      },
      onDidChangeState: () => ({ dispose() {} }),
      onChanged: () => ({ dispose() {} }),
    };
    state.onPanel = (p) => (p.visible = true);
    const tab = new VaultTab({ extensionUri: vscode.Uri.file(os.tmpdir()), host, folder: () => '', log() {} });
    assert.equal(holds, 0, 'held before the tab is opened');
    tab.open();
    tab.open();
    assert.equal(holds, 1);
    const p = state.panels[0];
    for (const visible of [false, true, true, false, true]) {
      p.visible = visible;
      p.viewState();
      assert.equal(holds, visible ? 1 : 0);
    }
    p.dispose();
    assert.equal(holds, 0);
    assert.equal(most, 1);

    // Closed while the vault is read and something else holds it: nothing is posted to the closed page, whether the
    // read then succeeds or fails, and the rows it read are not kept.
    host.state = { kind: 'open', root: os.tmpdir() };
    Object.assign(host, { ready: () => [], dependencies: () => [], rules: () => require('../vendor/vault/rules.cjs') });
    for (const end of ['resolve', 'reject']) {
      const read = {};
      host.snapshot = () => new Promise((resolve, reject) => Object.assign(read, { resolve, reject }));
      tab.open();
      const page = state.panels.at(-1);
      page.onMessage({ type: 'ready', view: null, seq: 0 });
      assert.ok(read[end], 'the tab reads the vault');
      page.dispose();
      const posted = state.panelPosts.length;
      read[end](end === 'resolve' ? { items: [], projects: [], errors: [] } : new Error('the read failed'));
      await new Promise((r) => setImmediate(r));
      assert.equal(state.panelPosts.length, posted, `posted to a closed tab after a read that ${end}s`);
      assert.equal(tab.base, undefined);
    }
  } finally {
    Module._load = originalLoad;
  }
});

test('SA-452: the Agent Vault view is revealed once when its folder is first set, and its welcome picks the folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-reveal-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  try {
    fs.mkdirSync(path.join(vault, 'items'), { recursive: true });
    writeSession(path.join(projectsDir, 'C--work-demo'), 'reveal-0001', [
      { type: 'user', message: { content: 'Plan the work' }, cwd: path.join(root, 'demo'), timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], memento: {} };
    const { vscode } = await activateWithSidebar(state);
    const reveals = [];
    state.commands['claudeSessions.vault.focus'] = (options) => reveals.push(options);
    const vaultFiles = /[\\/]vendor[\\/]vault[\\/](host|rules)\.cjs$/;
    const loaded = () => Object.keys(require.cache).filter((f) => vaultFiles.test(f));
    const before = loaded().length;

    // Another setting changing reveals nothing.
    state.changeConfig('sources');
    assert.deepEqual(reveals, []);
    // Empty to a value: revealed once, without taking focus, and remembered. Nothing of the vault is loaded for it.
    state.config['agentVault.folder'] = vault;
    state.changeConfig('agentVault.folder');
    assert.deepEqual(reveals, [{ preserveFocus: true }]);
    assert.equal(state.memento['agentVault.viewRevealed'], true);
    assert.equal(loaded().length, before);
    // A value to another value is not "first set"; nor is empty to a value again once it has been revealed.
    state.config['agentVault.folder'] = projectsDir;
    state.changeConfig('agentVault.folder');
    delete state.config['agentVault.folder'];
    state.changeConfig('agentVault.folder');
    state.config['agentVault.folder'] = vault;
    state.changeConfig('agentVault.folder');
    assert.equal(reveals.length, 1);

    // The welcome's Pick Vault Folder…: a folder dialog, and the folder it returns written to the user settings.
    delete state.config['agentVault.folder'];
    const posted = [];
    let send;
    const view = {
      visible: true,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((send = f), { dispose() {} }) },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    };
    state.providers['claudeSessions.vault'].resolveWebviewView(view);
    send({ type: 'ready' });
    await waitFor(() => posted.at(-1)?.state?.kind === 'none', 'the no-folder state');
    const dialogs = [];
    let answer;
    vscode.window.showOpenDialog = async (options) => (dialogs.push(options), answer);
    state.updates = [];
    // Cancelled: nothing is written.
    send({ type: 'pickFolder' });
    await waitFor(() => dialogs.length === 1, 'the folder dialog');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(state.updates, []);
    assert.equal(dialogs[0].canSelectFolders, true);
    assert.equal(dialogs[0].canSelectFiles, false);
    assert.equal(dialogs[0].canSelectMany, false);
    // Picked: the folder goes in the user settings, and the view follows the change.
    answer = [vscode.Uri.file(vault)];
    state.reportUpdates = true;
    send({ type: 'pickFolder' });
    await waitFor(() => state.updates.length === 1, 'the setting to be written');
    assert.deepEqual(state.updates, [['agentVault.folder', vault]]);
    assert.equal(state.updateTargets.at(-1), vscode.ConfigurationTarget.Global);
    await waitFor(() => posted.at(-1)?.state?.kind !== 'none' && posted.at(-1)?.state?.kind !== undefined, 'the view to leave the no-folder state');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('SA-499: Create Agent Vault… from the welcome and the palette makes a vault, sets its folder, and gives it to sessions only on a click', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-create-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    const manifest = require('../package.json').contributes;
    assert.ok(manifest.commands.some((c) => c.command === 'claudeSessions.vault.create' && c.title === 'Create Agent Vault…'));
    assert.ok(!manifest.menus.commandPalette.some((m) => m.command === 'claudeSessions.vault.create'), 'the palette always has it');
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], memento: {}, reportUpdates: true, updates: [] };
    const { vscode } = await activateWithSidebar(state);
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
    await waitFor(() => posted.at(-1)?.state?.kind === 'none', 'the no-folder state');
    let folder;
    let turnOn;
    const offers = [];
    vscode.window.showOpenDialog = async () => [vscode.Uri.file(folder)];
    state.input = (o) => o.value || 'Demo';
    state.infoPick = (text, items) => {
      if (/^Create an agent vault in /.test(text)) return 'Create Without History';
      offers.push(text);
      return turnOn && items.find((i) => i === 'Turn On');
    };
    for (const [name, start] of [
      ['from-view', () => send({ type: 'createVault' })],
      ['from-palette', () => state.commands['claudeSessions.vault.create']()],
    ]) {
      folder = path.join(root, name);
      fs.mkdirSync(folder);
      turnOn = name === 'from-palette';
      start();
      await waitFor(() => offers.length >= (turnOn ? 2 : 1), `the vault ${name} to be made`, 30_000);
      assert.ok(fs.existsSync(path.join(folder, 'projects', 'DEMO.md')) && fs.existsSync(path.join(folder, 'PROTOCOL.md')));
      if (turnOn) await waitFor(() => state.updates.length === 3, 'the switch to be turned on');
      assert.equal(state.config['agentVault.folder'], folder);
      assert.equal(state.config['agentVault.giveToSessions'], turnOn ? true : undefined);
      await waitFor(() => posted.at(-1)?.state?.kind === 'open' && posted.at(-1).state.root === folder, 'the view to show the new vault', 30_000);
    }
    assert.deepEqual(state.updates.map(([k]) => k), ['agentVault.folder', 'agentVault.folder', 'agentVault.giveToSessions']);
    assert.ok(state.updateTargets.every((target) => target === vscode.ConfigurationTarget.Global));
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test("the sidebar and the transcript follow VS Code's Reduce Motion setting, at load and on change", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-reduce-motion-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  try {
    writeSession(path.join(projectsDir, 'C--work-demo'), 'motion-0001', [
      { type: 'user', message: { content: 'Run the tests' }, cwd: path.join(root, 'demo'), timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    // `reduceMotion` is VS Code's workbench.reduceMotion: the fake settings have one list for every section.
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, reduceMotion: 'on' }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { webview, posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:motion-0001' });
    const page = () => state.panels[0].webview.html;
    // At load, the setting is a class on each page's <body>, which their CSS keys off (not the system's media query alone).
    assert.match(webview.html, /<body class="reduce-motion-on"/);
    assert.match(page(), /<body class="[^"]*\breduce-motion-on\b/);
    // Changed while they are open: each page is told, without a rebuild.
    const change = (value) => {
      if (value === undefined) delete state.config.reduceMotion;
      else state.config.reduceMotion = value;
      state.configListeners.forEach((l) => l({ affectsConfiguration: (s) => s === 'workbench.reduceMotion' || s === 'workbench' }));
    };
    const told = (list) => list.filter((m) => m.type === 'reduceMotion').map((m) => m.value);
    change('off');
    // Anything other than on or off is auto, VS Code's default: the system's setting decides.
    change('sometimes');
    change(undefined);
    assert.deepEqual(told(posted), ['off', 'auto', 'auto']);
    assert.deepEqual(told(state.panelPosts), ['off', 'auto', 'auto']);
    // A page built after the change starts with it.
    state.config.reduceMotion = 'off';
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:motion-0001' });
    assert.match(page(), /<body class="[^"]*\breduce-motion-off\b/);
    // A change to another workbench setting tells the pages nothing.
    state.configListeners.forEach((l) => l({ affectsConfiguration: (s) => s === 'workbench.hover.delay' || s === 'workbench' }));
    assert.equal(told(posted).length, 3);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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

test('Copy Log Path and Reveal Log are hidden from the command palette, as they need a session to act on (SA-138)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'package.json'), 'utf8'));
  const palette = (cmd) => pkg.contributes.menus.commandPalette.find((m) => m.command === cmd)?.when;
  assert.equal(palette('claudeSessions.copyLogPath'), 'false');
  assert.equal(palette('claudeSessions.revealLog'), 'false');
});

test('Copy Log Path, Reveal Log and Copy Resume Command, from the sidebar and from the transcript ⌄ menu (SA-122)', async () => {
  const fixtures = path.join(__dirname, 'fixtures');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copy-log-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  const userDir = path.join(root, 'Code', 'User');
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const claudeDir = path.join(projectsDir, 'C--repo');
    writeSession(claudeDir, 'copy-0001', [{ type: 'user', message: { content: 'A session to copy from' }, cwd: repo, timestamp: new Date().toISOString() }]);
    fs.cpSync(path.join(fixtures, 'copilot-cli'), path.join(copilotDir, 'session-state'), { recursive: true });
    const chats = path.join(userDir, 'workspaceStorage', 'abc123', 'chatSessions');
    fs.mkdirSync(chats, { recursive: true });
    fs.copyFileSync(path.join(fixtures, 'vscode-chat', '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'), path.join(chats, '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'));
    const state = { projectsDir, config: { copilotDir, vscodeUserDir: userDir, closeTranscriptOnResume: false }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { vscode, last } = await activateWithSidebar(state);
    const cards = last('state').groups.flatMap((g) => g.sessions);
    const copilot = cards.find((c) => c.source === 'copilot-cli');
    const chat = cards.find((c) => c.source === 'vscode-chat');
    assert.ok(copilot && chat, 'a Copilot CLI session and a VS Code chat are listed');
    const copied = [];
    vscode.env.clipboard.writeText = async (t) => copied.push(t);
    const revealed = [];
    state.commands.revealFileInOS = (u) => revealed.push(u.fsPath);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => warnings.push(m);
    const claudeLog = path.join(claudeDir, 'copy-0001.jsonl');

    // From the sidebar's right-click menu (the card's context is its sessionKey).
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: 'claude:copy-0001' });
    assert.equal(copied.pop(), claudeLog);
    await state.commands['claudeSessions.revealLog']({ sessionKey: 'claude:copy-0001' });
    assert.equal(revealed.pop(), claudeLog);
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: copilot.id });
    assert.match(copied.pop(), /session-state[\\/].+\.jsonl$/);
    await state.commands['claudeSessions.revealLog']({ sessionKey: copilot.id });
    assert.match(revealed.pop(), /session-state[\\/].+\.jsonl$/);
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: chat.id });
    assert.match(copied.pop(), /chatSessions[\\/]63869299-99f3-491c-89c4-bb361f7147f7\.jsonl$/);
    assert.deepEqual(warnings, []);

    // The transcript's ⌄ menu: after the tools, a line, then the three entries; a VS Code chat has no resume command.
    const menuOf = async (key, pickLabel) => {
      await state.commands['claudeSessions.openTranscript']({ sessionKey: key });
      const panel = state.panels.at(-1);
      let items;
      state.pick = (list) => ((items = list), pickLabel && list.find((i) => i.label === pickLabel));
      await panel.onMessage({ command: 'continueInNewSessionWithModel' });
      return items;
    };
    let items = await menuOf('claude:copy-0001', '$(terminal) Copy resume command');
    const sep = items.findIndex((i) => i.kind === vscode.QuickPickItemKind.Separator);
    assert.ok(sep > 0, 'a separator after the tools');
    assert.deepEqual(
      items.slice(sep + 1).map((i) => i.label),
      ['$(terminal) Copy resume command', '$(copy) Copy log path', '$(folder-opened) Reveal log in file explorer'],
    );
    const resumeLine = copied.pop();
    assert.match(resumeLine, /^cd ".+" && claude --resume copy-0001$/);
    assert.equal(items.find((i) => i.label === '$(terminal) Copy resume command').description, resumeLine, 'the menu describes what is copied');
    assert.deepEqual(state.terminals, [], 'nothing was continued');
    await menuOf('claude:copy-0001', '$(copy) Copy log path');
    assert.equal(copied.pop(), claudeLog);
    await menuOf(copilot.id, '$(folder-opened) Reveal log in file explorer');
    assert.match(revealed.pop(), /session-state[\\/].+\.jsonl$/);
    items = await menuOf(chat.id);
    assert.deepEqual(
      items.slice(items.findIndex((i) => i.kind === vscode.QuickPickItemKind.Separator) + 1).map((i) => i.label),
      ['$(copy) Copy log path', '$(folder-opened) Reveal log in file explorer'],
    );

    // The same command from the sidebar offers none of them.
    state.pick = (list) => ((items = list), undefined);
    await state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: 'claude:copy-0001' });
    assert.ok(!items.some((i) => /Copy|Reveal/.test(i.label)), 'the sidebar\'s Continue with Tool or Model has no copy entries');

    // A log gone from disk: the ⌄ menu leaves its two entries out, and the commands say so and copy nothing.
    await menuOf('claude:copy-0001');
    fs.rmSync(claudeLog);
    state.pick = (list) => ((items = list), undefined);
    await state.panels.at(-1).onMessage({ command: 'continueInNewSessionWithModel' });
    assert.ok(!items.some((i) => /log/.test(i.label)), 'no log entries for a log that is gone');
    assert.ok(items.some((i) => i.label === '$(terminal) Copy resume command'));
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: 'claude:copy-0001' });
    await state.commands['claudeSessions.revealLog']({ sessionKey: 'claude:copy-0001' });
    assert.deepEqual(copied, []);
    assert.deepEqual(revealed, []);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /This session's log is no longer there/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Copilot CLI and VS Code Chat sessions: source chips, filters, search, transcripts and actions', async () => {
  const fixtures = path.join(__dirname, 'fixtures');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-sources-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  const userDir = path.join(root, 'Code', 'User');
  try {
    // One Claude session whose id is also a Copilot session's id, to check keys keep them apart.
    const shared = 'b380c8e3-1729-4e04-a560-1517aa38fb97';
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    writeSession(path.join(projectsDir, 'C--repo'), shared, [
      { type: 'user', message: { content: 'Fix the login race' }, cwd: repo, timestamp: new Date().toISOString() },
    ]);
    fs.cpSync(path.join(fixtures, 'copilot-cli'), path.join(copilotDir, 'session-state'), { recursive: true });
    // The fixtures ran in a home folder and C:\Users\me\repo; here those are empty temp folders.
    relocate(copilotDir, 'C:\\Users\\bisch', path.join(root, 'home'));
    relocate(copilotDir, 'C:\\Users\\me\\repo', path.join(root, 'me-repo'));
    const chats = path.join(userDir, 'workspaceStorage', 'abc123', 'chatSessions');
    fs.mkdirSync(chats, { recursive: true });
    fs.copyFileSync(path.join(fixtures, 'vscode-chat', '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'), path.join(chats, '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'));
    const site = path.join(root, 'work', 'site');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'workspaceStorage', 'abc123', 'workspace.json'), JSON.stringify({ folder: pathToFileURL(site).href }));
    // An empty chat in an empty window: hidden like any empty session.
    const empty = path.join(userDir, 'globalStorage', 'emptyWindowChatSessions');
    fs.mkdirSync(empty, { recursive: true });
    fs.writeFileSync(path.join(empty, 'e0.jsonl'), JSON.stringify({ kind: 0, v: { version: 3, sessionId: 'e0', customTitle: 'Untouched', requests: [] } }) + '\n');

    const state = {
      projectsDir,
      config: { copilotDir, vscodeUserDir: userDir, continueInNewSessionTarget: 'sameTool' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { posted, send, last } = await activateWithSidebar(state);
    let msg = last('state');
    const cards = msg.groups.flatMap((g) => g.sessions);
    const bySource = (src) => cards.filter((c) => c.source === src);
    assert.equal(bySource('claude').length, 1);
    assert.equal(bySource('copilot-cli').length, 2, 'the real capture and the synthetic one with tool calls');
    assert.equal(bySource('vscode-chat').length, 1, 'the empty chat is hidden');
    assert.equal(new Set(cards.map((c) => c.id)).size, cards.length, 'keys are unique across sources');
    assert.ok(cards.some((c) => c.id === `claude:${shared}`) && cards.some((c) => c.id === `copilot-cli:${shared}`));
    assert.deepEqual(msg.sources.map((x) => [x.id, x.count, x.on]), [['claude', 1, true], ['copilot-cli', 2, true], ['vscode-chat', 1, true]]);
    const chat = bySource('vscode-chat')[0];
    assert.equal(chat.title, 'Chat session overview');
    assert.match(chat.projectPath, /work[\\/]site$/);

    // Chips filter for this window only.
    send({ type: 'setSources', value: ['copilot-cli'] });
    msg = last('state');
    assert.equal(msg.total, 2);
    assert.deepEqual(msg.sources.map((x) => x.on), [false, true, false]);
    assert.deepEqual(msg.sources.map((x) => x.count), [1, 2, 1], 'counts ignore the source filter');
    send({ type: 'setSources', value: ['nonsense'] });
    assert.equal(last('state').total, 0);
    assert.equal(last('state').hiddenBySource, true);
    send({ type: 'setSources', value: null });
    assert.equal(last('state').total, 4, 'anything but a list means every source');

    // source: narrows the search and is never highlighted.
    send({ type: 'search', query: 'source:copilot' });
    let results = last('searchResults');
    assert.deepEqual(results.ids.sort(), bySource('copilot-cli').map((c) => c.id).sort());
    assert.deepEqual(results.highlight, []);
    send({ type: 'search', query: '-source:claude -source:cli' });
    assert.deepEqual(last('searchResults').ids, [chat.id]);
    send({ type: 'search', query: 'login source:chat' });
    assert.deepEqual(last('searchResults').ids, []);

    // Transcripts render with each source's parser and branding.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: chat.id });
    let html = state.panels[0].webview.html;
    assert.match(html, /source-avatar/);
    assert.match(html, /<strong>Copilot<\/strong>/);
    assert.match(html, /<span>Open in Chat<\/span>/);
    assert.match(html, /data-cmd="continueInNewSession" title="Start a new chat/);
    // Keep-warm is for Claude Code sessions only (keep-alive doc section 9).
    assert.doesNotMatch(html, /data-keep-warm/);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${shared}` });
    html = state.panels[0].webview.html;
    assert.match(html, /GitHub Copilot CLI/);
    assert.match(html, /Create Chat Session/);
    assert.doesNotMatch(html, /data-keep-warm/);
    // "Chat here" is offered for a Copilot CLI session too, with Copilot's own modes, Ask me first.
    assert.match(html, /id="chat-live"/);
    assert.match(html, /id="chat-bar"/);
    const copilotBox = JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    assert.equal(copilotBox.target, 'here');
    assert.deepEqual(copilotBox.targets.map((x) => x.id).slice(0, 2), ['here', 'copilot-cli']);
    assert.equal(copilotBox.chat.mode, 'ask');
    assert.deepEqual(copilotBox.chat.modes.map((m) => m.id), ['ask', 'read', 'edits', 'all']);
    // A model picker (SA-334), whose list comes with the chat state, and an effort picker with Copilot CLI's levels (SA-338).
    assert.deepEqual(copilotBox.chat.models, []);
    assert.equal(copilotBox.chat.modelsFor, 'copilot');
    assert.match(html, /class="chat-pick" id="chat-model"[^>]*data-role="Model"/);
    assert.match(html, /class="chat-pick" id="chat-mode"[^>]*data-role="Tool permissions"/);
    assert.deepEqual(copilotBox.chat.efforts, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.match(html, /class="chat-pick" id="chat-effort"[^>]*data-role="Effort"/);
    assert.equal(copilotBox.chat.tool, 'GitHub Copilot CLI');
    assert.equal(copilotBox.chat.assistant, 'Copilot');
    // A VS Code chat has no CLI to run here: not offered, and refused if asked for.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: chat.id });
    assert.doesNotMatch(state.panels[0].webview.html, /id="chat-live"|id="chat-bar"|&quot;here&quot;/);
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'hello' });
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${shared}` });
    // Images go only to Claude Code (SA-74): a Copilot CLI box takes none, and a message carrying some is refused
    // before any Copilot process starts.
    assert.equal(copilotBox.chat.images, null);
    assert.match(state.panels[0].webview.html, /id="composer-images"/);
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'look', images: [{ mediaType: 'image/png', data: 'AAAA' }] });
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    // A Claude Code box takes them, within its limits; one the extension's own check refuses is not sent.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${shared}` });
    const claudeBox = JSON.parse(/data-composer="([^"]*)"/.exec(state.panels[0].webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    assert.deepEqual(claudeBox.chat.images, { types: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], maxBytes: 10 * 1024 * 1024, max: 8, maxTotalBytes: 25 * 1024 * 1024 });
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'look', images: [{ mediaType: 'image/bmp', data: 'AAAA' }] });
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${shared}` });

    // Open in Claude Code Chat refuses other sources; resuming Copilot runs its CLI in the session's folder.
    const copilotSession = { sessionKey: `copilot-cli:${shared}` };
    await state.commands['claudeSessions.openInClaudeCode'](copilotSession);
    assert.equal(state.terminals.length, 0);
    assert.match(state.infos.pop(), /only for Claude Code sessions/);
    await state.commands['claudeSessions.resume'](copilotSession);
    const t = state.terminals.pop();
    assert.equal(t.sent, `copilot --resume ${shared}`);
    assert.match(t.name, /^GitHub Copilot CLI · /);
    await state.commands['claudeSessions.resume']({ sessionKey: `claude:${shared}` });
    assert.equal(state.terminals.pop().sent, `claude --resume ${shared}`);
    // A chat from another workspace offers that folder's window instead of opening here.
    await state.commands['claudeSessions.resume']({ sessionKey: chat.id });
    assert.match(state.infos.pop(), /VS Code opens a chat only in the window of its own folder/);

    // Continue in New Session, Copilot CLI: one shell line pointing at the handoff file, which the CLI may read.
    await state.commands['claudeSessions.continueInNewSession'](copilotSession);
    const ct = state.terminals.pop();
    assert.match(ct.name, /^GitHub Copilot CLI · Continued: Create Chat Session/);
    const line = ct.sent;
    assert.doesNotMatch(line, /\n/);
    const [, dir] = /--add-dir "([^"]+)"/.exec(line);
    const [, file] = /Read the handoff in (.+?\.md):/.exec(line);
    assert.ok(file.startsWith(dir));
    assert.match(line, /--name "Continued: Create Chat Session" -i "/);
    const copilotHandoff = fs.readFileSync(file, 'utf8');
    fs.rmSync(file);
    assert.match(copilotHandoff, /^I'm continuing work from an earlier GitHub Copilot CLI session \("Create Chat Session"\)/);
    assert.match(copilotHandoff, /## My last request\nThis is a chat session/);
    assert.match(copilotHandoff, /## Your last reply\nHello!/);

    // VS Code Chat: a new chat in agent mode with the handoff typed in but not sent.
    const chatOpens = [];
    state.commands['workbench.action.chat.newChat'] = () => chatOpens.push('new');
    state.commands['workbench.action.chat.open'] = (o) => chatOpens.push(o);
    await state.commands['claudeSessions.continueInNewSession']({ sessionKey: chat.id });
    assert.equal(chatOpens[0], 'new');
    assert.equal(chatOpens[1].mode, 'agent');
    assert.equal(chatOpens[1].isPartialQuery, true);
    assert.match(chatOpens[1].query, /^I'm continuing work from an earlier VS Code Chat session \("Chat session overview"\)/);

    // Into another tool: pick Claude Code for the Copilot session; the earlier replies are Copilot's, not "yours".
    state.pick = (items) => items.find((i) => i.value === 'claude') ?? items[0];
    await state.commands['claudeSessions.continueInNewSessionWithModel'](copilotSession);
    const cc = state.terminals.pop();
    assert.equal(cc.shellPath, 'claude');
    const crossHandoff = cc.shellArgs[cc.shellArgs.length - 1];
    assert.match(crossHandoff, /## Copilot's last reply\nHello!/);
    // A VS Code chat as the target takes no model or effort.
    let picks = 0;
    state.pick = (items) => (picks++, items.find((i) => i.value === 'vscode-chat'));
    chatOpens.length = 0;
    await state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${shared}` });
    assert.equal(picks, 1);
    assert.match(chatOpens[1].query, /earlier Claude Code session/);
    assert.match(chatOpens[1].query, /## Claude's last reply|## My last request/);

    // The Claude Code chat is offered only with the Claude Code extension, right after its CLI, and takes no model or
    // effort; the handoff goes into a new tab's input box as the open command's second argument.
    let tools;
    state.pick = (items) => ((tools = items), undefined);
    await state.commands['claudeSessions.continueInNewSessionWithModel'](copilotSession);
    assert.ok(!tools.some((i) => i.value === 'claude-chat'));
    state.extensions = { 'anthropic.claude-code': { extensionUri: { fsPath: root } } };
    const claudeOpens = [];
    state.commands['claude-vscode.editor.open'] = (...args) => claudeOpens.push(args);
    picks = 0;
    state.pick = (items) => ((tools = items), picks++, items.find((i) => i.value === 'claude-chat'));
    await state.commands['claudeSessions.continueInNewSessionWithModel'](copilotSession);
    assert.deepEqual(tools.map((i) => i.value), ['copilot-cli', 'claude', 'claude-chat', 'chat-here', 'vscode-chat']);
    assert.match(tools[1].label, /Claude Code CLI$/);
    assert.equal(picks, 1);
    assert.equal(state.terminals.length, 0, 'no terminal');
    assert.equal(claudeOpens.length, 1);
    const [sessionId, prompt] = claudeOpens[0];
    assert.equal(sessionId, undefined, 'a new conversation, not a resumed one');
    assert.match(prompt, /^I'm continuing work from an earlier GitHub Copilot CLI session/);
    assert.match(prompt, /## Copilot's last reply\nHello!/);
    state.extensions = undefined;

    // The overview labels its cost by the sources counted in the projects it shows, not by every source present.
    await state.commands['claudeSessions.openOverview']();
    const overview = state.panels[state.panels.length - 1];
    assert.match(overview.webview.html, /src="[^"]*costLabel\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*tooltip\.js"/);
    const overviewState = () => state.panelPosts.filter((m) => m.type === 'state' && m.overview).pop();
    overview.onMessage({ type: 'ready', range: 0, scope: 'all' });
    assert.deepEqual(overviewState().shownSources, ['claude', 'copilot-cli', 'vscode-chat']);
    const keyOf = (re) => overviewState().overview.allProjects.find((p) => re.test(p.name))?.key;
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: [keyOf(/^repo$/)] });
    assert.deepEqual(overviewState().shownSources, ['claude'], 'only the Claude Code project is shown');
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: [keyOf(/^repo$/), keyOf(/^site$/)] });
    assert.deepEqual(overviewState().shownSources, ['claude', 'vscode-chat']);
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'all', sources: ['claude', 'copilot-cli'] });
    assert.deepEqual(overviewState().shownSources, ['claude', 'copilot-cli'], 'a source turned off is not counted');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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

test('Rename Session for a Copilot CLI session: workspace.yaml, the sidebar and the tab; refused while Copilot CLI has it open', async () => {
  const id = 'b380c8e3-1729-4e04-a560-1517aa38fb97';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-rename-'));
  const copilotDir = path.join(root, 'copilot');
  try {
    const folder = path.join(copilotDir, 'session-state', id);
    fs.cpSync(path.join(__dirname, 'fixtures', 'copilot-cli', id), folder, { recursive: true });
    relocate(copilotDir, 'C:\\Users\\bisch', path.join(root, 'home'));
    const yamlPath = path.join(folder, 'workspace.yaml');
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none') },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode, last } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.source === 'copilot-cli');
    assert.equal(card().title, 'Create Chat Session');

    // The sidebar's right-click menu offers it for Copilot CLI sessions, not VS Code chats.
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const when = pkg.contributes.menus['webview/context'].find((m) => m.command === 'claudeSessions.rename').when;
    assert.match(when, /sessionSource != 'vscode-chat'$/);

    // The transcript's pencil.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${id}` });
    const panel = state.panels.at(-1);
    assert.match(panel.webview.html, /data-cmd="rename"/);
    let box;
    state.input = (options) => ((box = options), 'Login fix: part #2');
    await panel.onMessage({ command: 'rename' });
    assert.equal(box.prompt, 'New name for this GitHub Copilot CLI session');
    // The name Copilot CLI generated is offered for editing, as an AI title is for Claude Code.
    assert.equal(box.value, 'Create Chat Session');
    const yaml = fs.readFileSync(yamlPath, 'utf8');
    assert.match(yaml, /^name: "Login fix: part #2"$/m);
    assert.match(yaml, /^user_named: true$/m);
    assert.match(yaml, /^mc_session_id: b380c8e3/m, 'other keys kept');
    assert.equal(card().title, 'Login fix: part #2');
    // The tab is drawn again after the rename, without the message waiting for it.
    for (let i = 0; i < 100 && panel.title !== 'Login fix: part #2'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(panel.title, 'Login fix: part #2');
    assert.deepEqual(warnings, []);

    // From the sidebar while Copilot CLI has it open (this process stands in for it): refused, the file untouched.
    fs.writeFileSync(path.join(folder, `inuse.${process.pid}.lock`), '');
    state.input = () => 'Never written';
    assert.equal(await state.commands['claudeSessions.rename']({ sessionKey: `copilot-cli:${id}` }), false);
    assert.equal(fs.readFileSync(yamlPath, 'utf8'), yaml);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Copilot CLI has this session open\. Rename it there with \/rename/);
    assert.equal(card().title, 'Login fix: part #2');
    state.input = undefined;
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude Code agents: an agent step after effort for a new Claude Code CLI session, passed as --agent', async () => {
  const fixtures = path.join(__dirname, 'fixtures', 'claude-agents');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-agents-'));
  const projectsDir = path.join(root, 'projects');
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'bare');
  // The user's agents are read from CLAUDE_CONFIG_DIR/agents, so this keeps the test away from ~/.claude/agents.
  const configDir = path.join(root, 'config');
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    fs.cpSync(path.join(fixtures, 'project'), path.join(repo, '.claude', 'agents'), { recursive: true });
    fs.cpSync(path.join(fixtures, 'user'), path.join(configDir, 'agents'), { recursive: true });
    fs.mkdirSync(bare);
    const id = 'aaaa-2222';
    const ts = new Date().toISOString();
    writeSession(path.join(projectsDir, 'repo'), id, [{ type: 'user', message: { content: 'Plan the release' }, cwd: repo, timestamp: ts }]);
    writeSession(path.join(projectsDir, 'bare'), 'bbbb-3333', [{ type: 'user', message: { content: 'No agents here' }, cwd: bare, timestamp: ts }]);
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
    await activateWithSidebar(state);
    const session = { sessionKey: `claude:${id}` };
    const continueWithModel = (s = session) => state.commands['claudeSessions.continueInNewSessionWithModel'](s);
    const OTHER = '\0other-agent';

    // Tool, then model, effort and agent counted from 1: the agent step lists Default first, the project's agents,
    // the user's, and a typed name last.
    let shown = [];
    const answer = (values) => (items, options) => (shown.push({ items, title: options.title }), items.find((i) => i.value === values[shown.length - 1]));
    state.pick = answer(['claude', undefined, 'high', 'ship-it']);
    await continueWithModel();
    assert.deepEqual(shown.map((s) => s.title), [
      'Continue in New Session: tool',
      'Continue in New Session (1/3): model',
      'Continue in New Session (2/3): effort',
      'Continue in New Session (3/3): agent',
    ]);
    const agentStep = shown[3].items;
    assert.match(agentStep[0].label, /Default \(no agent\)$/);
    assert.equal(agentStep[0].value, undefined);
    assert.deepEqual(agentStep.slice(1).map((i) => [i.value, i.description]), [
      ['planner', 'project agent'],
      ['ship-it', 'project agent'],
      ['reviewer', 'user agent'],
      [OTHER, 'any agent Claude Code knows, as for claude --agent'],
    ]);
    assert.match(agentStep[4].label, /Enter an agent name…$/);
    assert.match(agentStep[3].detail, /^Reviews a diff/);
    let t = state.terminals.pop();
    assert.equal(t.shellPath, 'claude');
    assert.deepEqual(t.shellArgs.slice(0, 6), ['--effort', 'high', '--agent', 'ship-it', '--name', 'Continued: Plan the release']);

    // Default (no agent) adds no flag.
    shown = [];
    state.pick = answer(['claude', undefined, undefined, undefined]);
    await continueWithModel();
    t = state.terminals.pop();
    assert.equal(shown.length, 4);
    assert.deepEqual(t.shellArgs.slice(0, 2), ['--name', 'Continued: Plan the release']);

    // A typed name, trimmed. An empty name, or Esc in the name box, goes back to the list rather than cancelling.
    shown = [];
    state.pick = answer(['claude', undefined, undefined, OTHER, OTHER, OTHER]);
    const typed = ['   ', undefined, '  plugin:helper  '];
    state.input = () => typed.shift();
    await continueWithModel();
    assert.equal(shown.length, 6, 'the agent list came back twice');
    assert.deepEqual(state.terminals.pop().shellArgs.slice(0, 4), ['--agent', 'plugin:helper', '--name', 'Continued: Plan the release']);
    state.input = undefined;

    // Cancelling the agent step starts nothing.
    shown = [];
    state.pick = (items, options) => (shown.push(options.title), shown.length < 4 ? items.find((i) => i.value === 'claude') ?? items[0] : undefined);
    await continueWithModel();
    assert.equal(shown.length, 4);
    assert.equal(state.terminals.length, 0);

    // No agents in the session's folder or the user's: the step still shows, with Default and a typed name.
    fs.rmSync(path.join(configDir, 'agents'), { recursive: true });
    shown = [];
    state.pick = answer(['claude', undefined, undefined, undefined]);
    await continueWithModel({ sessionKey: 'claude:bbbb-3333' });
    assert.equal(shown[3].title, 'Continue in New Session (3/3): agent');
    assert.deepEqual(shown[3].items.map((i) => i.value), [undefined, OTHER]);
    assert.deepEqual(state.terminals.pop().shellArgs.slice(0, 2), ['--name', 'Continued: No agents here']);

    // Copilot CLI as the target: no agent step (its custom agents are a different thing), and the count says so.
    shown = [];
    state.pick = answer(['copilot-cli', undefined, undefined, 'planner']);
    await continueWithModel();
    assert.deepEqual(shown.slice(1).map((s) => s.title), ['Continue in New Session (1/2): model', 'Continue in New Session (2/2): effort']);
    assert.doesNotMatch(state.terminals.pop().sent, /--agent/);

    // Send with a model into a new Claude Code session: model, effort, agent.
    await state.commands['claudeSessions.openTranscript'](session);
    const send = async (mode) => {
      shown = [];
      state.pick = answer([undefined, undefined, 'ship-it']);
      await state.panels[0].onMessage({ command: 'send', text: 'Go on', target: 'claude', mode, pickModel: true });
      await waitFor(() => state.terminals.length > 0, 'a terminal');
      return state.terminals.pop();
    };
    t = await send('handoff');
    assert.deepEqual(shown.map((s) => s.title), ['Send (1/3): model', 'Send (2/3): effort', 'Send (3/3): agent']);
    assert.deepEqual(t.shellArgs.slice(0, 4), ['--agent', 'ship-it', '--name', 'Continued: Plan the release']);
    // Resuming this same session: Claude Code ignores --agent with --resume, so there is no agent step.
    t = await send('same');
    assert.deepEqual(shown.map((s) => s.title), ['Send (1/2): model', 'Send (2/2): effort']);
    assert.deepEqual(t.shellArgs, ['--resume', id, 'Go on']);
    assert.deepEqual(state.errors, []);
  } finally {
    if (savedConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('subagent runs render as their own collapsible speakers in the transcript', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-subagents-'));
  const projectsDir = path.join(root, 'claude');
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), projectsDir, { recursive: true });
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    const { send, last } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:5e1f0c2a-1111-4222-8333-944455556666' });
    const html = state.panels[0].webview.html;
    const blocks = [...html.matchAll(/<div class="msg subagent">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]);
    assert.equal(blocks.length, 2);
    assert.match(blocks[0], /<strong>release-checker<\/strong><span class="pill subagent-pill">subagent<\/span>/);
    assert.match(blocks[0], /<span class="subagent-desc">Check release 1\.2\.0<\/span>/);
    assert.match(blocks[0], /class="subagent-prompt" open><summary>.*Prompt/, 'a short prompt is shown open');
    assert.match(blocks[0], /Check that release 1\.2\.0 is ready to ship/);
    // It ran in the background: the launch says so, and its reply is its own block where it arrived.
    assert.match(blocks[0], /codicon-run-all"><\/i>background<\/span>/);
    assert.match(blocks[0], /Started in the background/);
    assert.doesNotMatch(blocks[0], /88 of 88 pass/);
    // A one-off agent: generic label, no pill; its own log names the model it ran on, with no effort recorded (SA-278).
    assert.match(
      blocks[1],
      /<strong>Subagent<\/strong><span class="subagent-model" role="img" aria-label="Model claude-sonnet-5-5" title="Model: claude-sonnet-5-5 · Effort: not recorded \(its latest request\)">Sonnet<\/span><time/,
      'a one-off agent: generic label, no pill, and the model its log records',
    );
    assert.match(blocks[1], /Faster search/);
    const handbacks = [...html.matchAll(/<div class="msg subagent handback">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]);
    assert.equal(handbacks.length, 1);
    assert.match(handbacks[0], /<strong>release-checker<\/strong><span class="pill subagent-pill">subagent<\/span><span class="pill subagent-pill"><i class="codicon codicon-reply"><\/i>reply<\/span>/);
    assert.match(handbacks[0], /<span class="subagent-desc">Reply: Check release 1\.2\.0<\/span>/);
    assert.match(handbacks[0], /88 of 88 pass/);
    assert.match(handbacks[0], /<details class="subagent-card" open>/, 'a short reply is shown open');
    assert.doesNotMatch(handbacks[0], /subagent-prompt/, 'the prompt is shown once, at the launch');
    assert.doesNotMatch(html, /FOREIGN REPLY|OTHER SESSION REPLY|Subagent hand-back/);
    // Order: the main reply is split around each run, so it doesn't read as one block.
    const order = ['have the release checker look first', 'release-checker</strong>', 'While that runs', '<strong>Subagent</strong>', 'Reply: Check release 1.2.0', 'Both agents are done', 'Docs Lead'].map((s) => html.indexOf(s));
    assert.ok(order.every((i) => i > 0), `all found: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.equal((html.match(/<div class="msg assistant">/g) ?? []).length, 3);

    // A long reply starts collapsed, with a one-line preview in its header.
    const sub = path.join(projectsDir, 'C--repo', '5e1f0c2a-1111-4222-8333-944455556666', 'subagents');
    const longLog = fs
      .readFileSync(path.join(sub, 'agent-a2222222222222222.jsonl'), 'utf8')
      .replace('- Faster search', `- Faster search${'\\n- more'.repeat(40)}`);
    fs.writeFileSync(path.join(sub, 'agent-a2222222222222222.jsonl'), longLog);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:5e1f0c2a-1111-4222-8333-944455556666' });
    const again = state.panels[0].webview.html;
    assert.match(again, /<details class="subagent-card">\s*<summary>[\s\S]*?<span class="subagent-preview">## Notes for 1\.2\.0 - Faster search - more/);

    // Background runs that hand back later: each reply where it arrived, a long one collapsed.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:9b9b9b9b-1111-4222-8333-944455556666' });
    const bg = state.panels[0].webview.html;
    const replies = [...bg.matchAll(/<div class="msg subagent handback">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]);
    assert.deepEqual(
      replies.map((b) => /<strong>([^<]*)<\/strong>/.exec(b)[1]),
      ['ext-worker', 'Subagent', 'ext-worker', 'reviewer', 'Subagent'],
    );
    assert.match(replies[0], /<details class="subagent-card">\s*<summary>[\s\S]*?<span class="subagent-preview">\*\*SA-1 is done up to the merge/, 'a long reply starts collapsed');
    assert.match(replies[2], /<details class="subagent-card" open>[\s\S]*Lint fixed in a second commit/);
    const bgOrder = ['waiting for their reports', 'SA-1 is done up to the merge', 'Asking it to fix the lint', 'no entry for 0.4.7', 'Noted: the changelog', 'Lint fixed', 'Verdict on PR #47', 'shared fixture moved', 'Ready for you to merge'].map((s) => bg.indexOf(s));
    assert.ok(bgOrder.every((i) => i > 0), `all found: ${bgOrder}`);
    assert.deepEqual([...bgOrder].sort((a, b) => a - b), bgOrder);
    assert.doesNotMatch(bg, /task-notification|Subagent hand-back/);

    // Searching for a subagent's reply finds the session.
    send({ type: 'search', query: '"88 of 88"' });
    assert.deepEqual(last('searchResults').ids, ['claude:5e1f0c2a-1111-4222-8333-944455556666']);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent's full run opens from the transcript as a read-only transcript of its own log", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-subagent-run-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5e1f0c2a-1111-4222-8333-944455556666';
  const BG = '9b9b9b9b-1111-4222-8333-944455556666';
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), projectsDir, { recursive: true });
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
      // Claude Code is installed, so the parent page has its Open in chat button and the run's page must not.
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: root } } },
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const parent = panel.webview.html;
    // Launch, hand-back and the one-off drafter each offer their run; the side panel's Subagents rows open the same.
    const opens = [...parent.matchAll(/<button class="subagent-open" data-cmd="openSubagent" data-arg="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(opens, ['a1111111111111111', 'a2222222222222222', 'a1111111111111111']);
    const side = /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(parent)[0];
    assert.deepEqual([...side.matchAll(/data-cmd="openSubagent" data-arg="([^"]+)"/g)].map((m) => m[1]), ['a1111111111111111', 'a2222222222222222']);
    assert.match(parent, /data-cmd="resume"/);

    await panel.onMessage({ command: 'openSubagent', arg: 'a1111111111111111' });
    assert.equal(state.panels.length, 1, 'opens in the preview tab, like any transcript');
    const run = panel.webview.html;
    assert.equal(panel.title, 'release-checker: Check release 1.2.0');
    assert.match(run, /<h1>release-checker: Check release 1\.2\.0<\/h1>/);
    assert.match(run, /<span class="chip agent" title="Agent type"><i class="codicon codicon-hubot"><\/i>release-checker<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-5-5" title="Model: claude-opus-5-5 · Effort: not recorded \(its latest request\)">Opus<\/span>/, 'the model its log records, as on its card (SA-281)');
    const parentTitle = /<h1>(.*?)<\/h1>/.exec(parent)[1];
    assert.ok(run.includes(`<i class="codicon codicon-arrow-left"></i>${parentTitle}</button>`), 'a chip names the session that ran it');
    assert.match(run, /<span>Back to session<\/span>/);
    // Its tool calls and text, in order, with the main session as the one prompting it.
    const order = ['Main session', 'Check that release 1.2.0 is ready to ship', '<strong>release-checker</strong>', 'npm test', '88 passing', '88 of 88 pass'].map((s) => run.indexOf(s));
    assert.ok(order.every((i) => i > 0), `all found: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    // Read-only: nothing that resumes, continues, sends to or renames it.
    for (const cmd of ['resume', 'continueInNewSession', 'continueInNewSessionWithModel', 'openInClaudeCode', 'rename']) {
      assert.doesNotMatch(run, new RegExp(`data-cmd="${cmd}"`), cmd);
    }
    assert.doesNotMatch(run, /id="composer"/);
    // Its own message box (SA-279) says why it can't send: the run has handed back. One sent anyway is refused.
    assert.match(run, /<footer class="composer run-message" id="run-message" data-blocked="This subagent has finished/);
    assert.match(run, /<textarea id="run-message-input"[^>]* disabled>/);
    const runPosts = state.panelPosts.length;
    await panel.onMessage({ command: 'runMessage', text: 'Also check the docs.' });
    const refused = state.panelPosts.slice(runPosts).filter((m) => m.type === 'runMessageState');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].refused, true);
    assert.match(refused[0].blocked, /has finished/);
    assert.ok(!state.panelPosts.slice(runPosts).some((m) => m.type === 'runMessageSent'), 'nothing was sent');
    // And the messages are ignored even if one arrives.
    for (const command of ['resume', 'continueInNewSession', 'openInClaudeCode', 'rename']) {
      await panel.onMessage({ command });
    }
    await panel.onMessage({ command: 'send', text: 'hello', target: 'claude', mode: 'same' });
    // No chat either: the page has no chat, and a chat message is ignored.
    assert.doesNotMatch(run, /id="chat-live"|id="chat-bar"/);
    const postsBefore = state.panelPosts.length;
    await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'auto' });
    assert.equal(state.panelPosts.length, postsBefore, 'no reply, no chat');
    assert.equal(state.terminals.length, 0, 'nothing was resumed or sent');
    assert.equal(panel.webview.html, run);

    // Back to the session that ran it.
    await panel.onMessage({ command: 'openParent' });
    assert.match(panel.webview.html, /data-cmd="resume"/);
    assert.equal(/<h1>(.*?)<\/h1>/.exec(panel.webview.html)[1], parentTitle);

    // A run whose log is missing has no open control, and asking for it anyway shows a message, not an error.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${BG}` });
    const bg = panel.webview.html;
    const reviewer = [...bg.matchAll(/<div class="msg subagent[^"]*">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]).filter((b) => b.includes('<strong>reviewer</strong>'));
    assert.equal(reviewer.length, 2);
    assert.ok(reviewer.every((b) => !b.includes('subagent-open')));
    await panel.onMessage({ command: 'openSubagent', arg: 'a7777777777777777' });
    assert.equal(panel.webview.html, bg);
    assert.match(state.infos.at(-1), /no longer on disk/);

    // The worker's run: the main session's follow-up is its own prompt, between its two replies; Keep open keeps it.
    await panel.onMessage({ command: 'openSubagent', arg: 'a5555555555555555' });
    const worker = panel.webview.html;
    assert.equal((worker.match(/<div class="msg user"/g) ?? []).length, 2);
    assert.ok(worker.indexOf('SA-1 is done up to the merge') < worker.indexOf('Fix the lint warning'));
    assert.ok(worker.indexOf('Fix the lint warning') < worker.indexOf('Lint fixed in a second commit'));
    await panel.onMessage({ command: 'keepOpen' });
    await panel.onMessage({ command: 'openParent' });
    assert.equal(state.panels.length, 2, 'the kept run stays; the session opens in a new preview tab');
    assert.match(state.panels[1].webview.html, /data-cmd="resume"/);

    // A log deleted after the page rendered: a message, no throw.
    fs.rmSync(path.join(projectsDir, 'C--repo', BG, 'subagents', 'agent-a6666666666666666.jsonl'));
    await state.panels[1].onMessage({ command: 'openSubagent', arg: 'a6666666666666666' });
    assert.match(state.infos.at(-1), /no longer on disk/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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

test('a reply from the other branch of a forked log renders under its own prompt, marked as the other branch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-forked-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '2b2b2b2b-1111-4222-8333-944455556666';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'forked-session.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const mark = 'codicon-git-branch"></i>other branch</span>';
    const pill = html.indexOf(mark);
    assert.ok(pill > 0, 'the forked reply is marked');
    assert.equal(html.indexOf(mark, pill + 1), -1, 'only the forked reply is marked');
    // The other writer's "No response requested." is not shown above the real answer; the later one, closing an
    // interrupted turn that nothing else answered, still is.
    const order = ['Explain the whole config pipeline', 'other branch</span>', 'reads, merges, then validates', 'Which file holds the defaults?', 'defaults.ts', 'Now run the config tests', 'No response requested.', 'Try the tests again'].map((s) => html.indexOf(s));
    assert.ok(order.every((at) => at > 0), String(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a prompt typed while Claude was mid-turn renders as a user message marked as sent mid-turn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-queued-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '0e0e0e0e-1111-4222-8333-944455556666';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'queued-prompt.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    const { send, last } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+"(?: data-seen="[^"]*")?><div class="msg-meta">([\s\S]*?)<\/div><div class="bubble">([\s\S]*?)<\/div><\/div>/g)];
    assert.equal(users.length, 3);
    assert.doesNotMatch(users[0][1], /sent mid-turn/);
    assert.match(users[0][1], /turn-chip/, 'the prompt that started the turn carries its cost');
    assert.match(users[1][1], /codicon-history"><\/i>sent mid-turn<\/span>/);
    assert.doesNotMatch(users[1][1], /turn-chip/, 'a queued prompt has no cost of its own');
    assert.match(users[1][2], /read the handoff file if there is one/);
    assert.doesNotMatch(users[2][1], /sent mid-turn/);
    // SA-332: each carries what Claude Code knows it by as the latest prompt seen; the queued one, its source_uuid.
    const seen = [...html.matchAll(/<div class="msg user" id="msg-\d+" data-seen="([^"]*)">/g)].map((m) => m[1]);
    assert.deepEqual(seen, ['85af937e-8f2c-485c-9aff-4e34b5696db9', 'c67799aa-6531-4e1e-8135-8257ee3e0b05', '0effb273-7a47-4ebb-90e1-6cc7d5ff952c']);

    send({ type: 'search', query: '"read the handoff file if there is one"' });
    assert.deepEqual(last('searchResults').ids, [`claude:${ID}`]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SA-332: a slash command renders with the id Claude Code knows it by, and no Rewind button', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-seen-command-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a332000-aaaa-4000-8000-000000000001';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--work-sample'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'rewind-latest-command.jsonl'), path.join(projectsDir, 'C--work-sample', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\work\\sample', path.join(root, 'sample'));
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+" data-seen="([^"]*)"><div class="msg-meta">([\s\S]*?)<\/div><div class="bubble">([\s\S]*?)<\/div>/g)];
    assert.deepEqual(
      users.map((m) => m[1]),
      ['5a332000-0000-4000-8000-000000000001', '5a332000-0000-4000-8000-000000000003', '5a332000-0000-4000-8000-000000000005', '5a332000-0000-4000-8000-000000000009'],
    );
    assert.match(users[1][2], /data-rewind="5a332000-0000-4000-8000-000000000003"/);
    assert.doesNotMatch(users[2][2], /msg-rewind/, 'a command has no Rewind button');
    assert.doesNotMatch(users[3][2], /msg-rewind/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SA-408: a prompt taken into a running turn renders a Rewind button on its source_uuid, marked mid-turn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-mid-turn-rewind-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a332100-aaaa-4000-8000-000000000001';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--work-sample'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'rewind-latest-queued.jsonl'), path.join(projectsDir, 'C--work-sample', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\work\\sample', path.join(root, 'sample'));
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+" data-seen="([^"]*)"><div class="msg-meta">([\s\S]*?)<\/div><div class="bubble">([\s\S]*?)<\/div>/g)];
    assert.equal(users.length, 3);
    const queued = users[2];
    assert.equal(queued[1], '5a332100-0000-4000-8000-0000000000cc');
    // With the prompt that started its turn, whose files Code Only puts back (SA-418).
    assert.match(queued[2], /data-rewind="5a332100-0000-4000-8000-0000000000cc" data-mid-turn="1" data-turn-prompt="5a332100-0000-4000-8000-000000000003"/);
    assert.match(queued[2], /sent mid-turn/);
    // A typed prompt's button is not marked.
    assert.match(users[1][2], /data-rewind="5a332100-0000-4000-8000-000000000003" title=/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SA-418: Code Only on a mid-turn message dry-runs and restores the starting prompt's checkpoint, never the message's own id", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-mid-turn-code-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a418000-aaaa-4000-8000-000000000001';
  // A stand-in for claude: every rewind_files answers with one changed file, and every request is written to a file.
  const got = path.join(root, 'requests.jsonl');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.type !== 'control_request') continue;
    fs.appendFileSync(${JSON.stringify(got)}, JSON.stringify(m.request) + '\\n');
    const response = m.request.subtype === 'rewind_files' ? { canRewind: true, filesChanged: ['notes.txt'], insertions: 0, deletions: 1 } : {};
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } }) + '\\n');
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
    if (exe !== process.execPath || args[0] === standIn || args[0] === 'help') return realSpawn(exe, args, opts);
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--work-sample'), { recursive: true });
    const log = path.join(projectsDir, 'C--work-sample', `${ID}.jsonl`);
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'mid-turn-turn-starters.jsonl'), log);
    relocate(projectsDir, 'C:\\work\\sample', path.join(root, 'sample'));
    const old = new Date(Date.now() - 120_000);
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
    const { vscode } = await activateWithSidebar(state);
    const asked = [];
    let stray = false;
    vscode.window.showWarningMessage = async (message, options, ...buttons) => {
      asked.push({ message, detail: options?.detail, buttons });
      return stray ? buttons[0] : buttons.includes('Code Only') ? 'Code Only' : undefined;
    };
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const files = () => (fs.existsSync(got) ? fs.readFileSync(got, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []).filter((r) => /^rewind_/.test(r.subtype));
    const buttonOf = (text) => {
      const m = new RegExp(`<div class="msg-meta">(?:(?!</div>)[\\s\\S])*?data-rewind="([^"]*)" data-mid-turn="1"(?: data-turn-prompt="([^"]*)")?(?:(?!</div>)[\\s\\S])*</div><div class="bubble">(?:(?!</div>)[\\s\\S])*${text}`).exec(panel.webview.html);
      assert.ok(m, `no mid-turn Rewind button on "${text}"`);
      return { uuid: m[1], turnPrompt: m[2] ?? '' };
    };
    const press = (b, turnPromptText) => panel.onMessage({ command: 'chatRewind', ...b, seen: '5a418000-0000-4000-8000-0000000000c9', prompt: 'the message', images: [], midTurn: true, turnPromptText });

    // Started by a slash command: its record's checkpoint is the one asked for, both times, and the conversation stays.
    const three = buttonOf('Mid-turn three');
    assert.equal(three.uuid, '5a418000-0000-4000-8000-0000000000c3');
    assert.ok(three.turnPrompt);
    await press(three, '/mk');
    assert.deepEqual(asked.at(-1).buttons, ["Don't Rewind", 'Conversation Only', 'Code Only']);
    assert.match(asked.at(-1).detail, /It puts back 1 file Claude changed since “\/mk”, in later turns too/);
    assert.deepEqual(files().map((r) => [r.subtype, r.user_message_id, !!r.dry_run]), [
      ['rewind_files', three.turnPrompt, true],
      ['rewind_files', three.turnPrompt, false],
    ]);

    // The page does not show that prompt: it is named plainly, and Code Only still goes to it.
    await press(three, '');
    assert.match(asked.at(-1).detail, /since the prompt that started this turn, in later turns too/);
    assert.deepEqual(files().slice(2).map((r) => [r.subtype, r.user_message_id, !!r.dry_run]), [
      ['rewind_files', three.turnPrompt, true],
      ['rewind_files', three.turnPrompt, false],
    ]);

    // Started by a task notification: nothing is asked of Claude Code, and only Conversation Only is offered.
    const four = buttonOf('Mid-turn four');
    assert.equal(four.turnPrompt, '');
    await press(four, '');
    assert.deepEqual(asked.at(-1).buttons, ["Don't Rewind", 'Conversation Only']);
    assert.match(asked.at(-1).detail, /this turn wasn't started by one/);
    assert.equal(files().length, 4);
    assert.equal(asked.length, 3);

    // A stray key presses the first button: after the dry run, nothing is asked of Claude Code (SA-647).
    stray = true;
    await press(three, '/mk');
    assert.equal(asked.length, 4);
    assert.deepEqual(files().slice(4).map((r) => [r.subtype, !!r.dry_run]), [['rewind_files', true]]);
    assert.deepEqual(state.errors, []);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('an Edit or Write the user changed before allowing it renders what ran, with a note (SA-157)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-user-modified-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '6b6b6b6b-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'user-modified-edits.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const rows = [...html.matchAll(/<details class="tool[^"]*">([\s\S]*?)<\/details>/g)].map((m) => m[1]);
    assert.equal(rows.length, 3);
    const [edit, write, plain] = rows;
    // The Edit: the applied text, not Claude's proposal, flagged in the row and noted in its body.
    assert.match(edit, /<span class="tool-edited" title="You changed Claude&#39;s proposal before allowing it\. This is what ran\.">/);
    assert.match(edit, /<div class="tool-edited-note">[\s\S]*?This is what ran\.<\/span><\/div><div class="pane-label">Change <span>−1 \+1<\/span><button class="tool-open-diff"[^>]*>[\s\S]*?<\/button><\/div>/);
    // As a line diff from the logged hunks (SA-167): numbered, with the line after it as context.
    assert.match(edit, /<tr class="add"><td class="ln"><\/td><td class="ln">1<\/td><td class="sign">\+<\/td><td class="code"><span class="w">farewell<\/span> world<\/td><\/tr>/);
    assert.match(edit, /<tr class="ctx"><td class="ln">2<\/td><td class="ln">2<\/td><td class="sign"> <\/td><td class="code">second line<\/td><\/tr>/);
    assert.doesNotMatch(edit, /goodbye world/);
    // The Write: the content it wrote, a new file, so every line added.
    assert.match(write, /class="tool-edited"/);
    assert.match(write, /<tr class="add"><td class="ln"><\/td><td class="ln">3<\/td><td class="sign">\+<\/td><td class="code">The version the user kept\.<\/td><\/tr>/);
    assert.doesNotMatch(write, /A first draft/);
    // An Edit allowed as proposed has no note.
    assert.doesNotMatch(plain, /tool-edited/);
    assert.match(plain, /<tr class="add"><td class="ln"><\/td><td class="ln">1<\/td><td class="sign">\+<\/td><td class="code"># <span class="w">Project notes<\/span><\/td><\/tr>/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Open diff on an edit's row opens it in VS Code's text diff editor, with no git and no file on disk (SA-168)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-edit-diff-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    // The files the session edited are not on disk, and the folder is no repository.
    relocate(projectsDir, 'C:\\repo', repo);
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
    await activateWithSidebar(state);
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // Every edit row offers it: the Edit, the MultiEdit, both Writes, the Edit of a large file and the old-style one.
    const ids = [...panel.webview.html.matchAll(/<button class="tool-open-diff" data-cmd="openEditDiff" data-arg="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids, [
      'toolu_01PatchEditFixture000001',
      'toolu_01PatchMultiEditFixture01',
      'toolu_01PatchWriteCreateFixture1',
      'toolu_01PatchWriteUpdateFixture1',
      'toolu_01PatchEditLargeFixture01',
      'toolu_01PatchEditOldStyleFixture',
    ]);
    const provider = state.contentProviders['sessionsai-edit'];
    const open = async (id) => {
      await panel.onMessage({ command: 'openEditDiff', arg: id });
      await waitFor(() => diffs.length > 0, `the diff of ${id} to open`);
      const d = diffs.pop();
      return { ...d, before: await provider.provideTextDocumentContent(d.left), after: await provider.provideTextDocumentContent(d.right) };
    };
    // With the file before: the whole file before the call against the whole file after it.
    const edit = await open('toolu_01PatchEditFixture000001');
    assert.equal(edit.title, 'app.ts, edit 1 of 2');
    assert.equal(edit.left.scheme, 'sessionsai-edit');
    assert.equal(edit.right.scheme, 'sessionsai-edit');
    // Both sides keep the file's path, so its name and language.
    const appPath = `/${path.join(repo, 'app.ts').replace(/\\/g, '/').replace(/^\/+/, '')}`;
    assert.equal(edit.left.path, appPath);
    assert.equal(edit.right.path, appPath);
    assert.notEqual(edit.left.query, edit.right.query);
    assert.match(edit.before, /^const a = 1;\nconst b = 2;\n[\s\S]*ONLY-IN-THE-FILE-BEFORE/);
    assert.equal(edit.after, edit.before.replace('const b = 2;', 'const b = 20;'));
    // A text diff beside the transcript whatever the file type's editor association (SA-172), and no layout: inline or
    // side by side stays the user's diffEditor.renderSideBySide.
    assert.deepEqual(edit.options, { preview: true, viewColumn: -2, override: true });
    assert.equal((await open('toolu_01PatchMultiEditFixture01')).title, 'app.ts, edit 2 of 2');
    const created = await open('toolu_01PatchWriteCreateFixture1');
    assert.equal(created.title, 'notes.md, edit 1 of 1');
    assert.deepEqual([created.before, created.after], ['', '# Notes\n\nA first draft.\n']);
    // Without it: the old text against the new text alone, and the title says so.
    const large = await open('toolu_01PatchEditLargeFixture01');
    assert.equal(large.title, 'large.ts, edit 1 of 1, changed text only');
    assert.deepEqual([large.before, large.after], ['const limit = 5;', 'const limit = 50;']);
    // An id the page did not draw opens nothing.
    await panel.onMessage({ command: 'openEditDiff', arg: 'toolu_not_drawn' });
    assert.equal(diffs.length, 0);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Show this session's edits opens a file's whole change in the text diff editor, or says why it cannot (SA-169)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-whole-change-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-3333-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    // The files the session changed are not on disk, and the folder is no repository.
    relocate(projectsDir, 'C:\\repo', repo);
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
    await activateWithSidebar(state);
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => /data-cmd="showEdits"/.test(panel.webview.html), "the changed files with Show this session's edits");
    // Offered where the log has the file before the first change or the edits' text, so for the files a Write created
    // or overwrote too. Both actions' tooltips say where they read from and up to when.
    const offered = [...panel.webview.html.matchAll(/data-cmd="showEdits" data-arg="([^"]+)"/g)].map((m) => path.basename(m[1]));
    assert.deepEqual(offered, ['app.ts', 'notes.md', 'config.json', 'large.ts', 'old.txt']);
    assert.match(panel.webview.html, /data-cmd="compareFile"[^>]*title="Compare with before the session: [^"]*from git, so changes made since show too"/);
    assert.match(panel.webview.html, /data-cmd="showEdits"[^>]*title="Show this session's edits: [^"]*from the session's log, so changes made since do not show"/);
    const provider = state.contentProviders['sessionsai-edit'];
    const show = async (name) => {
      await panel.onMessage({ command: 'showEdits', arg: path.join(repo, name) });
    };
    const open = async (name) => {
      await show(name);
      await waitFor(() => diffs.length > 0, `the whole change of ${name} to open`);
      const d = diffs.pop();
      return { ...d, before: await provider.provideTextDocumentContent(d.left), after: await provider.provideTextDocumentContent(d.right) };
    };
    // A file the session edited twice: the file before the first edit against the file after the second.
    const app = await open('app.ts');
    assert.equal(app.title, 'app.ts (before the session) ↔ after its 2 changes');
    const appPath = `/${path.join(repo, 'app.ts').replace(/\\/g, '/').replace(/^\/+/, '')}`;
    assert.deepEqual([app.left.scheme, app.left.path, app.right.scheme, app.right.path], ['sessionsai-edit', appPath, 'sessionsai-edit', appPath]);
    assert.match(app.before, /^const a = 1;\nconst b = 2;\n[\s\S]*const d = 4;/);
    assert.equal(app.after, app.before.replace('const b = 2;', 'const b = 20;').replace('const d = 4;', 'const d = 40;').replace('const f = 6;', 'const f = 60;'));
    // A text diff beside the transcript whatever the file type's editor association (SA-172).
    assert.deepEqual(app.options, { preview: true, viewColumn: -2, override: true });
    // Compare with before the session on a file outside any git repository falls back to the same whole-change diff (SA-221).
    await panel.onMessage({ command: 'compareFile', arg: path.join(repo, 'app.ts') });
    await waitFor(() => diffs.length > 0, 'the fallback whole change of app.ts to open');
    const compared = diffs.pop();
    assert.equal(compared.title, app.title);
    assert.deepEqual([compared.left.scheme, compared.left.path, compared.right.scheme, compared.right.path], [app.left.scheme, app.left.path, app.right.scheme, app.right.path]);
    assert.equal(await provider.provideTextDocumentContent(compared.left), app.before);
    assert.equal(await provider.provideTextDocumentContent(compared.right), app.after);
    assert.deepEqual(compared.options, app.options);
    // A file it created: empty before.
    const notes = await open('notes.md');
    assert.equal(notes.title, 'notes.md (new in the session) ↔ after its change');
    assert.deepEqual([notes.before, notes.after], ['', '# Notes\n\nA first draft.\n']);
    // No file before the first edit: the edits as a diff-text document, which says why. It is served read-only from
    // memory, not opened untitled, so its tab closes without asking to save (SA-197), under the file's path with
    // ".diff" added, which titles the tab and gives it the diff language.
    const before = (state.opened ?? []).length;
    await show('large.ts');
    await waitFor(() => (state.opened ?? []).length > before, 'the edits as a diff-text document');
    const doc = state.opened.at(-1);
    assert.equal(doc.content, undefined, 'opened untitled');
    const largePath = `/${path.join(repo, 'large.ts').replace(/\\/g, '/').replace(/^\/+/, '')} (this session's edits).diff`;
    assert.deepEqual([doc.scheme, doc.path], ['sessionsai-edit', largePath]);
    const content = await provider.provideTextDocumentContent(doc);
    assert.match(content, /^--- .*large\.ts \(before the session's edits\)\n\+\+\+ .*\n# This log does not record the file before the edits, /);
    assert.match(content, /-const limit = 5;\n\+const limit = 50;/);
    // Opened again with the same edits: the same URI, so VS Code shows the open document rather than a second one.
    await show('large.ts');
    await waitFor(() => state.opened.length > before + 1, 'the edits document to open again');
    assert.equal(state.opened.at(-1).toString(), doc.toString());
    assert.equal(diffs.length, 0);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Open diff and Show this session's edits open beside the transcript's group even while another group is the active one (SA-268)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-beside-transcript-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-5555-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', repo);
    // The group VS Code has as active, which a test sets: the transcript's, or the last diff's while VS Code has not yet
    // seen the click in the transcript.
    const active = { viewColumn: 1 };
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
      tabGroups: { all: [], activeTabGroup: active, close: async () => true, onDidChangeTabs: () => ({ dispose() {} }) },
    };
    await activateWithSidebar(state);
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ title, column: options.viewColumn });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => /data-cmd="showEdits"/.test(panel.webview.html), "the changed files with Show this session's edits");
    const open = async (message) => {
      await panel.onMessage(message);
      await waitFor(() => diffs.length > 0, `the diff for ${JSON.stringify(message)} to open`);
      return diffs.pop().column;
    };
    const editDiff = { command: 'openEditDiff', arg: 'toolu_01PatchEditFixture000001' };
    const wholeChange = { command: 'showEdits', arg: path.join(repo, 'app.ts') };
    // The transcript in the first column, and its group the active one: Beside, as before.
    panel.viewColumn = 1;
    assert.equal(await open(editDiff), -2);
    assert.equal(await open(wholeChange), -2);
    // The diff's group still the active one: the column after the transcript's, where that diff is, not beside it.
    active.viewColumn = 2;
    assert.equal(await open(editDiff), 2);
    assert.equal(await open(wholeChange), 2);
    // The transcript in the second column, with a group before it: still the column after its own.
    panel.viewColumn = 2;
    active.viewColumn = 3;
    assert.equal(await open(editDiff), 3);
    active.viewColumn = 1;
    assert.equal(await open(wholeChange), 3);
    // A panel VS Code reports no column for (not shown): Beside.
    panel.viewColumn = undefined;
    assert.equal(await open(editDiff), -2);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Review all changes opens every changed file's whole change in the multi-file changes editor, naming the files it cannot show (SA-171)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-review-all-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-4444-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', repo);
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
    await activateWithSidebar(state);
    const opened = [];
    const diffs = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    state.commands['vscode.diff'] = async (left, right, title) => diffs.push({ left, right, title });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // The action is in the Files changed heading, before its count.
    await waitFor(() => /data-cmd="reviewChanges"/.test(panel.webview.html), 'the Files changed heading with Review all changes');
    assert.match(panel.webview.html, /<details class="side-section" data-section="changed" open>\s*<summary>[^]*?<span>Files changed<\/span><button class="icon-btn side-head-action" data-cmd="reviewChanges" title="Review all changes: [^"]*"[^>]*>[^]*?<span class="side-count">5<\/span><\/summary>/);
    // The heading's own icon is not the button's, so the button does not read as the same glyph repeated.
    const heading = panel.webview.html.match(/data-section="changed" open>\s*<summary>([^]*?)<\/summary>/)[1];
    assert.deepEqual([...heading.matchAll(/codicon-([\w-]+)/g)].map((m) => m[1]), ['diff', 'diff-multiple']);
    const provider = state.contentProviders['sessionsai-edit'];
    const read = async (u) => (u ? provider.provideTextDocumentContent(u) : undefined);
    await panel.onMessage({ command: 'reviewChanges' });
    await waitFor(() => opened.length === 1, 'the changes editor to open');
    // Titled by the session, one entry per file whose log has the file before the session, in Files changed's order.
    assert.ok(panel.title);
    assert.equal(opened[0].title, `Changes in ${panel.title}`);
    const names = opened[0].resources.map(([file]) => path.basename(file.fsPath));
    assert.deepEqual(names, ['app.ts', 'notes.md', 'config.json']);
    // Each entry opens the file on disk, and its sides are the whole-change diff's own, from the same provider.
    const [app, notes, config] = opened[0].resources;
    assert.equal(app[0].fsPath, path.join(repo, 'app.ts'));
    assert.deepEqual([app[1].scheme, app[2].scheme], ['sessionsai-edit', 'sessionsai-edit']);
    const appBefore = await read(app[1]);
    assert.match(appBefore, /^const a = 1;\nconst b = 2;\n[\s\S]*const d = 4;/);
    assert.equal(await read(app[2]), appBefore.replace('const b = 2;', 'const b = 20;').replace('const d = 4;', 'const d = 40;').replace('const f = 6;', 'const f = 60;'));
    // A file the session created has no left side, so the editor marks it added.
    assert.equal(notes[1], undefined);
    assert.equal(await read(notes[2]), '# Notes\n\nA first draft.\n');
    assert.equal(await read(config[1]), '{\n  "name": "demo",\n  "debug": false\n}\n');
    // The files it cannot show are named once it is open, not dropped.
    await waitFor(() => state.infos.some((m) => /could not be shown/.test(m)), 'the message naming the files left out');
    assert.deepEqual(
      state.infos.filter((m) => /could not be shown/.test(m)),
      ["2 files could not be shown: large.ts, old.txt. The log does not record the whole file before the session's edits, or between two of them; Show this session's edits on each lists its edits."],
    );
    // The same URIs Show this session's edits opens for one file.
    await panel.onMessage({ command: 'showEdits', arg: path.join(repo, 'app.ts') });
    await waitFor(() => diffs.length === 1, "app.ts's whole change to open");
    assert.deepEqual([diffs[0].left.toString(), diffs[0].right.toString()], [app[1].toString(), app[2].toString()]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Review all changes of two sessions in a row keeps both reviews' sides, the last 3 reviews', until their tab closes (SA-171)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-review-twice-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const IDS = ['7c7c7c7c-5555-4333-8444-955566667771', '7c7c7c7c-5555-4333-8444-955566667772', '7c7c7c7c-5555-4333-8444-955566667773', '7c7c7c7c-5555-4333-8444-955566667774'];
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    for (const id of IDS) {
      fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${id}.jsonl`));
    }
    relocate(projectsDir, 'C:\\repo', repo);
    const state = {
      projectsDir,
      // A tab per session.
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    const opened = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    for (const id of IDS) {
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    }
    const panels = state.panels.slice(0, IDS.length);
    assert.equal(new Set(panels).size, IDS.length);
    for (const panel of panels) {
      await waitFor(() => /data-cmd="reviewChanges"/.test(panel.webview.html), 'each tab with Review all changes');
    }
    const provider = state.contentProviders['sessionsai-edit'];
    const GONE = "This edit's text is not loaded any more. Open its diff again from the transcript.";
    // Each review's app.ts after side: the same text, under a URI of that session's own log.
    const appAfter = (review) => review.resources.find(([file]) => path.basename(file.fsPath) === 'app.ts')[2];
    const review = async (panel) => {
      const before = opened.length;
      await panel.onMessage({ command: 'reviewChanges' });
      await waitFor(() => opened.length === before + 1, 'the changes editor to open');
      return opened.at(-1);
    };
    // Two sessions' reviews back to back: the first editor still reads its sides after the second has opened.
    const first = await review(panels[0]);
    const second = await review(panels[1]);
    assert.notEqual(appAfter(first).toString(), appAfter(second).toString());
    const text = await provider.provideTextDocumentContent(appAfter(second));
    assert.match(text, /const b = 20;/);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), text);
    // A tab's reviews are dropped when it closes, and the others' stay.
    await panels[1].dispose();
    assert.equal(await provider.provideTextDocumentContent(appAfter(second)), GONE);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), text);
    // The last 3 reviews are kept: a fourth drops the oldest.
    const third = await review(panels[2]);
    const fourth = await review(panels[3]);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), text);
    const again = await review(panels[2]);
    assert.equal(again.resources.length, third.resources.length);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), GONE);
    assert.equal(await provider.provideTextDocumentContent(appAfter(third)), text);
    assert.equal(await provider.provideTextDocumentContent(appAfter(fourth)), text);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a logged call a PreToolUse hook refused renders as declined, not failed (SA-140)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-hook-refused-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a5a5a5a-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'hook-blocked.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const rows = [...html.matchAll(/<details class="tool([^"]*)">\s*<summary>[\s\S]*?<span class="tool-name">([^<]*)<\/span>[\s\S]*?<i class="codicon codicon-([\w-]+) status \w+" title="([^"]*)"><\/i>/g)].map((m) => [
      m[2],
      m[1].trim(),
      m[3],
      m[4],
    ]);
    assert.deepEqual(rows, [
      ['Bash', 'declined', 'circle-slash', 'Declined by a hook'],
      ['Glob', 'failed', 'error', 'Failed'],
      ['Glob', '', 'check', 'Succeeded'],
    ]);
    assert.match(html, /3 tool calls <span class="failed-count">· 1 failed<\/span> <span class="declined-count">· 1 declined<\/span>/);
    assert.match(html, /<div class="pane-label">Declined by a hook <span>1 lines<\/span><\/div><pre class="error">PreToolUse:Bash hook error: /);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a logged call the user denied renders as declined, with the note they gave under its row (SA-229)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-user-denied-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '7c7c7c7c-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'user-denied.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const rows = [
      ...html.matchAll(
        /<details class="tool([^"]*)">\s*<summary>[\s\S]*?<span class="tool-name">([^<]*)<\/span>[\s\S]*?<i class="codicon codicon-([\w-]+) status \w+" title="([^"]*)"><\/i>[\s\S]*?<\/details>(?:<div class="tool-declined-note">[\s\S]*?<span>([^<]*)<\/span><\/div>)?/g,
      ),
    ].map((m) => [m[2], m[1].trim(), m[3], m[4], m[5]]);
    assert.deepEqual(rows, [
      ['Bash', 'declined', 'circle-slash', 'Declined', undefined],
      ['Write', 'declined', 'circle-slash', 'Declined', 'You said: Move it to notes/archive instead.'],
      ['Edit', 'declined', 'circle-slash', 'Declined', undefined],
      ['Bash', 'declined', 'circle-slash', 'Declined', 'You said: Keep the old notes, just list them.'],
      ['Read', 'failed', 'error', 'Failed', undefined],
      ['Glob', '', 'check', 'Succeeded', undefined],
    ]);
    assert.match(html, /6 tool calls <span class="failed-count">· 1 failed<\/span> <span class="declined-count">· 4 declined<\/span>/);
    assert.match(html, /<div class="pane-label">Declined <span>1 lines<\/span><\/div><pre class="error">The user declined this tool call\./);
    assert.doesNotMatch(html, /Declined by a hook/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a message from another session that arrived mid-turn renders as a session message from its sender', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-queued-peer-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '0f0f0f0f-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'queued-peer-message.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    const { send, last } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const peers = [...html.matchAll(/<div class="msg peer">[\s\S]*?<strong>([^<]*)<\/strong><span class="pill">session message<\/span>[\s\S]*?<div class="peer-card">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/g)];
    assert.equal(peers.length, 2);
    assert.equal(peers[0][1], 'Project Lead — split the parser work');
    assert.match(peers[0][2], /start on the parser scope now/);
    assert.match(peers[1][2], /Hold off on the Copilot reader/);

    send({ type: 'search', query: '"start on the parser scope now"' });
    assert.deepEqual(last('searchResults').ids, [`claude:${ID}`]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a prompt's images: thumbnails with no bytes in the page, each image sent when the page asks for it by id, the placeholder when it cannot be read", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-images-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '0f0f0f0f-2222-4333-8444-955566667777';
  const BAD = '1b1b1b1b-3333-4444-8555-966677778888';
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
  const log = path.join(projectsDir, 'C--work-demo', `${ID}.jsonl`);
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'image-prompt.jsonl'), log);
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'image-unreadable.jsonl'), path.join(projectsDir, 'C--work-demo', `${BAD}.jsonl`));
    relocate(projectsDir, 'C:\\work\\demo', path.join(root, 'demo'));
    // A log with a line torn in the middle of a character before its second image (written after relocate, which
    // would decode and re-encode it): that image is read from its place in the bytes on disk all the same.
    const TORN = '2c2c2c2c-4444-4555-8666-977788889999';
    const tornLines = fs
      .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'image-bom-multibyte.jsonl'), 'utf8')
      .split(JSON.stringify('C:\\work\\demo').slice(1, -1))
      .join(JSON.stringify(path.join(root, 'demo')).slice(1, -1))
      .split('\n');
    fs.writeFileSync(
      path.join(projectsDir, 'C--work-demo', `${TORN}.jsonl`),
      Buffer.concat([Buffer.from(tornLines[0] + '\n{"type":"assistant","text":"'), Buffer.from('🎨').subarray(0, 2), Buffer.from('\n' + tornLines.slice(1).join('\n'))]),
    );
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
    const { posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${TORN}` });
    const tornPanel = state.panels[0];
    assert.deepEqual([...tornPanel.webview.html.matchAll(/data-image="([^"]+)"/g)].map((m) => m[1]), ['0.1', '3.1']);
    const tornN = state.panelPosts.filter((m) => m.type === 'images').length;
    await tornPanel.onMessage({ command: 'loadImages', ids: ['0.1', '3.1'] });
    await waitFor(() => state.panelPosts.filter((m) => m.type === 'images').length > tornN, 'the torn log images reply');
    assert.deepEqual(state.panelPosts.filter((m) => m.type === 'images').pop().images, [
      { id: '0.1', src: `data:image/png;base64,${PNG}` },
      { id: '3.1', src: `data:image/png;base64,${PNG}` },
    ]);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[state.panels.length - 1];
    const html = panel.webview.html;
    // Thumbnails in the order sent, by line and block; the page has none of the bytes.
    assert.deepEqual([...html.matchAll(/<button type="button" class="prompt-image" data-image="([^"]+)"/g)].map((m) => m[1]), ['1.1', '4.0', '4.1', '6.1']);
    assert.ok(!html.includes(PNG), 'no image data in the first render');
    assert.doesNotMatch(html, /data:image\//);
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+"(?: data-seen="[^"]*")?>[\s\S]*?<div class="bubble">([\s\S]*?)<\/div><\/div>/g)].map((m) => m[1]);
    assert.equal(users.length, 3);
    // The thumbnails take the placeholder's place.
    assert.match(users[0], /Which colour is on the left of this picture\?/);
    assert.doesNotMatch(users[0], /\[image\]/);
    assert.doesNotMatch(users[1], /\[2 images\]/);
    assert.match(users[1], /aria-label="Image 1, open full size"[\s\S]*aria-label="Image 2, open full size"/);
    assert.match(users[2], /And this one, \[Image #4\]\?/);
    // The CSP is as it was: images from the webview's own source and data: URIs.
    assert.match(html, /img-src [^;]* data:;/);

    const images = () => state.panelPosts.filter((m) => m.type === 'images');
    const ask = async (ids) => {
      const before = images().length;
      await panel.onMessage({ command: 'loadImages', ids });
      await waitFor(() => images().length > before, 'the images reply');
      return images().pop().images;
    };
    // Only ids the page was drawn with are read; anything else, a path among them, gets no image.
    assert.deepEqual(await ask(['1.1', '4.1', '1.1', '9.9', '../../secret.png', 7]), [
      { id: '1.1', src: `data:image/png;base64,${PNG}` },
      { id: '4.1', src: `data:image/png;base64,${PNG}` },
      { id: '9.9' },
      { id: '../../secret.png' },
    ]);
    const before = images().length;
    await panel.onMessage({ command: 'loadImages', ids: 'all' });
    await panel.onMessage({ command: 'loadImages' });
    assert.equal(images().length, before, 'nothing to answer');

    // The log rewritten under the page: the record on that line is another one now, so no image for it.
    const text = fs.readFileSync(log, 'utf8');
    fs.writeFileSync(log, text.replace('a1000000-0000-4000-8000-000000000011', 'a1000000-0000-4000-8000-0000000000ff'));
    assert.deepEqual(await ask(['4.0', '6.1']), [{ id: '4.0' }, { id: '6.1', src: `data:image/png;base64,${PNG}` }]);
    // Rewritten with a line more at the top: every image's bytes moved, so none is read at the old place.
    fs.writeFileSync(log, '{"type":"summary","summary":"Rewritten"}\n' + text);
    assert.deepEqual(await ask(['1.1', '6.1']), [{ id: '1.1' }, { id: '6.1' }]);
    fs.writeFileSync(log, text);
    assert.deepEqual(await ask(['6.1']), [{ id: '6.1', src: `data:image/png;base64,${PNG}` }]);

    // A prompt with an image arrives while the tab is open: the update draws its thumbnail, and it can be asked for.
    const next = JSON.parse(text.trimEnd().split('\n')[6]);
    next.uuid = 'a1000000-0000-4000-8000-000000000020';
    next.parentUuid = 'a1000000-0000-4000-8000-000000000014';
    next.timestamp = '2026-11-29T10:05:00.000Z';
    next.message.content = [{ type: 'text', text: 'One more' }, { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'R0lGODlhAQABAAAAACw=' } }];
    fs.appendFileSync(log, JSON.stringify(next) + '\n');
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const states = posted.filter((m) => m.type === 'state').length;
    sessionWatcher.change.forEach((f) => f());
    await waitFor(() => posted.filter((m) => m.type === 'state').length > states, 'the model to reload', 5000);
    await waitFor(() => state.panelPosts.some((m) => m.type === 'update'), 'the tab to post an update');
    const update = state.panelPosts.find((m) => m.type === 'update');
    const added = update.patch.blocks.map((b) => b.html).join('');
    assert.match(added, /data-image="8\.1"/);
    assert.ok(!added.includes('R0lGODlh'), 'no image data in the update either');
    assert.deepEqual(await ask(['8.1']), [{ id: '8.1', src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }]);

    // A session whose images cannot all be drawn: a bitmap and an image by URL are the placeholder from the start; data
    // that is not base64 is a thumbnail the extension then has no image for, which the page turns into the placeholder.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${BAD}` });
    const badPanel = state.panels[state.panels.length - 1];
    const badHtml = badPanel.webview.html;
    assert.deepEqual([...badHtml.matchAll(/data-image="([^"]+)"/g)].map((m) => m[1]), ['0.3', '2.0', '5.1']);
    assert.equal([...badHtml.matchAll(/<span class="prompt-image-missing">\[image\]<\/span>/g)].length, 3, 'the bitmap, the URL and the block with no source');
    const badAsk = async (ids) => {
      const n = images().length;
      await badPanel.onMessage({ command: 'loadImages', ids });
      await waitFor(() => images().length > n, 'the images reply');
      return images().pop().images;
    };
    assert.deepEqual(await badAsk(['2.0', '0.1', '4.1']), [{ id: '2.0' }, { id: '0.1' }, { id: '4.1' }]);
    // An id from the other tab is not one this tab drew.
    assert.deepEqual(await badAsk(['1.1']), [{ id: '1.1' }]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Copilot CLI prompt's images (SA-341): thumbnails from the log's assets, or from the attachment's file, the placeholder when neither is there", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-images-'));
  const copilotDir = path.join(root, 'copilot');
  const ID = '5c1e7d20-8a4b-4f36-9e12-3b7d0c6a9f51';
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
  try {
    const shots = path.join(root, 'shots');
    fs.mkdirSync(shots);
    const dir = path.join(copilotDir, 'session-state', ID);
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(__dirname, 'fixtures', 'copilot-cli-images');
    fs.writeFileSync(path.join(dir, 'events.jsonl'), fs.readFileSync(path.join(src, 'events.jsonl'), 'utf8').split('/work/garden/shots').join(JSON.stringify(shots).slice(1, -1)));
    fs.copyFileSync(path.join(src, 'workspace.yaml'), path.join(dir, 'workspace.yaml'));
    fs.writeFileSync(path.join(shots, 'leaf.png'), Buffer.from(PNG, 'base64'));
    const state = { projectsDir: path.join(root, 'claude'), config: { copilotDir, vscodeUserDir: path.join(root, 'none') }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const panel = state.panels[state.panels.length - 1];
    const html = panel.webview.html;
    // Thumbnails by prompt line and attachment index; the page has none of the bytes, and the CSP is as it was.
    assert.deepEqual([...html.matchAll(/<button type="button" class="prompt-image" data-image="([^"]+)"/g)].map((m) => m[1]), ['2.0', '4.0', '4.5', '4.7', '6.0', '8.0', '8.1', '11.0']);
    assert.ok(!html.includes(PNG), 'no image data in the first render');
    assert.match(html, /img-src [^;]* data:;/);
    const bubbles = [...html.matchAll(/<div class="msg user" id="msg-\d+"(?: data-seen="[^"]*")?>[\s\S]*?<div class="bubble">([\s\S]*?)<\/div><\/div><\/div>/g)].map((m) => m[1]);
    // Not the subagent's task, which is on its card (SA-343), nor the message from another agent, which is its own row
    // with its thumbnail (SA-386).
    assert.equal(bubbles.length, 4);
    assert.match(bubbles[1], /Compare @shots\/leaf\.png/);
    assert.match(html, /<div class="msg peer">[\s\S]*?<strong>Another agent<\/strong><span class="pill">agent message<\/span>[\s\S]*?Look at \[image 1\] here[\s\S]*?data-image="11\.0"/);
    assert.ok(bubbles.every((b) => !/\[(image|\d+ images)\]/.test(b)), "the thumbnails take the placeholder text's place");
    const images = () => state.panelPosts.filter((m) => m.type === 'images');
    const ask = async (ids) => {
      const before = images().length;
      await panel.onMessage({ command: 'loadImages', ids });
      await waitFor(() => images().length > before, 'the images reply');
      return images().pop().images;
    };
    const uri = `data:image/png;base64,${PNG}`;
    // From the asset, from the file, none for a missing file or one the page was not drawn with.
    assert.deepEqual(await ask(['2.0', '4.0', '4.5', '6.0', '8.0', '8.1', '1.0', path.join(shots, 'leaf.png')]), [
      { id: '2.0', src: uri },
      { id: '4.0', src: uri },
      { id: '4.5' },
      { id: '6.0', src: uri },
      { id: '8.0', src: uri },
      { id: '8.1' },
      { id: '1.0' },
      { id: path.join(shots, 'leaf.png') },
    ]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an open transcript follows its log as it grows, redrawing only what changed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-live-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '1a1a1a1a-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  try {
    // The session so far: a prompt, a Read with its result, and an Edit still waiting for its result.
    const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'live-session.jsonl'), 'utf8').trimEnd().split('\n');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, lines.slice(0, 5).join('\n') + '\n');
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
    const repo = JSON.stringify(path.join(root, 'repo')).slice(1, -1);
    const rest = lines.slice(5).map((l) => l.split('C:\\\\repo').join(repo));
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
    const { posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const page = panel.webview.html;
    // The page's blocks as drawn: one per entry, a prompt and the reply so far.
    const conversation = /<main class="conversation">\n([\s\S]*)\n<\/main>/.exec(page)[1];
    const pageBlocks = conversation.split(/\n?<div class="block" data-block="\d+">/).slice(1).map((b) => b.replace(/<\/div>$/, ''));
    const shown = pageBlocks.length;
    assert.equal(shown, 2);
    assert.match(page, /codicon-circle-large-outline status pending/, 'the Edit has no result yet');

    // The session watcher fires; the model re-reads the logs, and each open tab looks at its own.
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const reload = async () => {
      const before = posted.filter((m) => m.type === 'state').length;
      sessionWatcher.change.forEach((f) => f());
      await waitFor(() => posted.filter((m) => m.type === 'state').length > before, 'the model to reload', 5000);
    };
    const updates = () => state.panelPosts.filter((m) => m.type === 'update');

    // Nothing changed on disk: the tab is left alone.
    await reload();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(updates().length, 0, 'a log that did not change is not redrawn');

    // The Edit's result, the reply, the turn's end, a second prompt and its answer arrive.
    fs.appendFileSync(log, rest.join('\n') + '\n');
    await reload();
    await waitFor(() => updates().length === 1, 'the tab to post an update');
    assert.equal(panel.webview.html, page, 'the page is patched in place, not rebuilt');
    const { patch, heroStats, side, composer, title } = updates()[0];
    assert.ok(patch.length > shown, `new entries: ${patch.length} after ${shown}`);
    assert.equal(patch.added, patch.length - shown);
    const indexes = patch.blocks.map((b) => b.index);
    assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b), 'in order');
    for (const b of patch.blocks.filter((x) => x.index < shown)) {
      assert.notEqual(b.html, pageBlocks[b.index], `block ${b.index} is only resent because it changed`);
    }
    // An earlier entry changed: the Edit's result landed on the tool call already on the page, and the reply that
    // followed it joined the same entry.
    const edit = patch.blocks.find((b) => b.index < shown && /tool-name">Edit</.test(b.html));
    assert.ok(edit, 'the Edit block is resent');
    assert.match(edit.html, /codicon-check status ok/);
    assert.match(edit.html, /<strong>loadConfig<\/strong>/);
    const added = patch.blocks.filter((b) => b.index >= shown).map((b) => b.html).join('');
    assert.match(added, /Now run the tests/);
    assert.match(added, /All 12 tests pass\./);
    // The rest of the page follows too: usage, side panel, the message box's view of the context.
    assert.match(heroStats, /class="stats"/);
    assert.match(side, /data-section="prompts"/);
    assert.equal(typeof composer.contextTokens, 'number');
    assert.equal(title, /<h1>(.*?)<\/h1>/.exec(page)[1]);

    // And once it is up to date, another reload sends nothing.
    await reload();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(updates().length, 1);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent run's tab follows the run's own log", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-live-run-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5e1f0c2a-1111-4222-8333-944455556666';
  const AGENT = 'a1111111111111111';
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), projectsDir, { recursive: true });
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await panel.onMessage({ command: 'openSubagent', arg: AGENT });
    const page = panel.webview.html;
    const runLog = path.join(projectsDir, 'C--repo', ID, 'subagents', `agent-${AGENT}.jsonl`);
    const watcher = state.watchers.find((w) => w.pattern.pattern === path.basename(runLog) && !w.disposed);
    assert.ok(watcher, "the tab watches the run's log");
    assert.equal(watcher.pattern.base.fsPath, path.dirname(runLog));

    const updates = () => state.panelPosts.filter((m) => m.type === 'update');
    fs.appendFileSync(
      runLog,
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        agentId: AGENT,
        sessionId: ID,
        parentUuid: 'r1u4',
        message: { role: 'assistant', id: 'msg_live_r9', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Release 1.2.0 handed over to the main session.' }] },
        uuid: 'r1a9',
        timestamp: '2026-11-20T10:02:00.000Z',
      }) + '\n',
    );
    watcher.change.forEach((f) => f());
    await waitFor(() => updates().length === 1, "the run's tab to post an update");
    assert.equal(panel.webview.html, page);
    const { patch, composer } = updates()[0];
    // The reply joins the agent's last entry, after its tool call: that one block is redrawn.
    assert.equal(patch.blocks.length, 1);
    assert.equal(patch.blocks[0].index, patch.length - 1);
    assert.match(patch.blocks[0].html, /Release 1\.2\.0 handed over to the main session\./);
    assert.equal(composer, undefined, 'a run has no message box');

    // Going back to the session stops watching the run.
    await panel.onMessage({ command: 'openParent' });
    assert.ok(watcher.disposed);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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
    assert.equal(await chatSend('hello'), 'sendFailed');
    assert.match(warnings.pop(), /written \d+s ago.*fork its log/);
    assert.deepEqual(buttons, [["Don't Chat", 'Chat Anyway']]);
    // `/rc` then: taken at once (the box empties) and shown as turning on while the question is up (SA-94). Not
    // confirmed, it is off again, and `/rc` comes back only to an empty box, so nothing typed meanwhile is lost.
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
  fs.writeFileSync(${JSON.stringify(root)} + '/turn-' + n + '.json', JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd() }));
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
    const turns = () =>
      fs
        .readdirSync(root)
        .filter((f) => f.startsWith('turn-'))
        .sort()
        .map((f) => JSON.parse(fs.readFileSync(path.join(root, f), 'utf8')));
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
    const turnDone = (n) => waitFor(() => spawned.length >= n && !alive(spawned[n - 1].child) && lastState()?.busy === false, `turn ${n} to end`);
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
    const asked = fs.readFileSync(path.join(root, `stdin-${spawned[0].pid}.log`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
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
    await waitFor(() => state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy === false, 'the turn to end');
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
    // Stored for the folder, newest first; the probe was sent initialize alone, and wrote no session log.
    const stored = state.memento.slashCommands;
    assert.equal(Object.keys(stored).length, 2);
    assert.deepEqual(stored[Object.keys(stored)[0]].commands, ['here-skill', 'user-skill', 'compact']);
    await waitFor(() => spawned[0].exitCode !== null, 'the probe to exit');
    assert.equal(fs.readFileSync(notes, 'utf8'), 'initialize\n');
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
    await waitFor(() => state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy === false, 'the turn to end');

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
  // A stand-in for claude.exe that only answers get_usage (the check), with made-up figures.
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
  // A stand-in for claude.exe that only answers initialize and get_usage, as the login the mode file names does (doc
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
  enterprise: { subscriptionType: 'Claude Enterprise', apiProvider: 'firstParty' },
}[mode];
const USAGE = {
  api: NO_PLAN,
  token: NO_PLAN,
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
    const response = msg.request.subtype === 'initialize' ? { commands: [], account: ACCOUNT } : msg.request.subtype === 'get_usage' ? USAGE : undefined;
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
    await waitFor(() => !alive(spawned[7]), 'the limited check process to exit');
    assert.equal(spawned.length, 8, 'no check started by itself');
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
    await waitFor(() => fs.readFileSync(log, 'utf8').includes('And another thing'), 'the second prompt in the log');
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
      await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes(text), `"${text}" in the log`);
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
    r = await run(send, [OTHER, 'high'], ' Auto ');
    assert.equal(r.ok, true);
    assert.equal(shown.length, 1, 'no effort step for Auto');
    assert.match(r.t.sent, / --model "Auto" -i "/);
    assert.doesNotMatch(r.t.sent, /--reasoning-effort/);
    r = await run(cont, ['copilot-cli', OTHER, 'high'], 'auto');
    assert.equal(r.ok, true);
    assert.equal(shown.length, 2, 'the tool and model steps only');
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
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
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
    const stdin = fs.readFileSync(path.join(root, `stdin-${child.pid}.log`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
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
    return (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((m) => m.type === 'control_response');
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

test('Compare with before the session opens a text diff, whatever editor the file type is associated with (SA-172)', async () => {
  // The temp folder as the OS gives it: on a Windows runner that is a short (8.3) name, which git's --show-toplevel
  // spells out in full, so this also covers a session whose path is spelled differently from git's (SA-174).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-compare-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const notes = path.join(repo, 'docs', 'notes.md');
  const ID = '3c3c3c3c-1111-4222-8333-944455556666';
  try {
    // A repository whose one commit is from two days ago, and a session an hour ago that edited docs/notes.md.
    fs.mkdirSync(path.dirname(notes), { recursive: true });
    fs.writeFileSync(notes, '# Notes\n\nhelo world\n');
    const dayBefore = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
    const gitEnv = { ...process.env, GIT_AUTHOR_DATE: dayBefore, GIT_COMMITTER_DATE: dayBefore };
    const run = (...args) => require('child_process').execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: gitEnv, stdio: 'pipe' });
    run('init', '-q');
    run('add', '.');
    run('commit', '-q', '-m', 'Add notes');
    fs.writeFileSync(notes, '# Notes\n\nhello world\n');
    const at = new Date(Date.now() - 3600_000).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), ID, [
      { type: 'user', message: { content: 'Fix the typo in the notes' }, cwd: repo, uuid: 'c-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_c1', name: 'Edit', input: { file_path: notes, old_string: 'helo world', new_string: 'hello world' } }] }, cwd: repo, uuid: 'c-2', timestamp: at },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_c1', content: 'The file has been updated.' }] }, cwd: repo, uuid: 'c-3', timestamp: at },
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
    await activateWithSidebar(state);
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => /data-cmd="compareFile"/.test(panel.webview.html), 'the changed file with its Compare action');
    await panel.onMessage({ command: 'compareFile', arg: notes });
    await waitFor(() => diffs.length === 1, 'the compare diff to open');
    const [d] = diffs;
    assert.match(d.title, /^notes\.md \(at [0-9a-f]{7}, before the session\) ↔ now$/);
    // The left side keeps the file's name, so the diff has the file's language; the right side is the file itself.
    assert.equal(d.left.scheme, 'sessionsai-git');
    assert.equal(d.left.path, '/docs/notes.md');
    assert.equal(d.right.fsPath, notes);
    assert.equal((await state.contentProviders['sessionsai-git'].provideTextDocumentContent(d.left)).replace(/\r\n/g, '\n'), '# Notes\n\nhelo world\n');
    // The default text editor, not the markdown preview an association could name, and no layout: inline or side by
    // side stays the user's diffEditor.renderSideBySide.
    assert.deepEqual(d.options, { override: true });
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Compare with before the session finds the file when the session's path reaches its repository through a junction or symlink (SA-174)", async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-compare-link-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repository-with-a-long-name');
  // The session reached the repository through a link, so its paths are spelled differently from the top level git
  // prints, which is the link's target. A short (8.3) name or a subst drive differs from git's in the same way.
  const link = path.join(root, 'via-link');
  const notes = path.join(link, 'docs', 'notes.md');
  const gone = path.join(link, 'old', 'gone.md');
  const ID = '3c3c3c3c-1111-4222-8333-944455557777';
  try {
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'old'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'notes.md'), '# Notes\n\nhelo world\n');
    fs.writeFileSync(path.join(repo, 'old', 'gone.md'), 'old text\n');
    const dayBefore = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
    const gitEnv = { ...process.env, GIT_AUTHOR_DATE: dayBefore, GIT_COMMITTER_DATE: dayBefore };
    const run = (...args) => require('child_process').execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: gitEnv, stdio: 'pipe' });
    run('init', '-q');
    run('add', '.');
    run('commit', '-q', '-m', 'Add notes');
    // A junction needs no admin rights on Windows; elsewhere the type is ignored and this is a symlink.
    fs.symlinkSync(repo, link, 'junction');
    fs.writeFileSync(notes, '# Notes\n\nhello world\n');
    // The second file's folder is gone since, so the repository is found from a folder above it.
    fs.rmSync(path.join(repo, 'old'), { recursive: true, force: true });
    const at = new Date(Date.now() - 3600_000).toISOString();
    writeSession(path.join(projectsDir, 'C--via-link'), ID, [
      { type: 'user', message: { content: 'Fix the typo in the notes' }, cwd: link, uuid: 'l-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [
        { type: 'tool_use', id: 'toolu_l1', name: 'Edit', input: { file_path: notes, old_string: 'helo world', new_string: 'hello world' } },
        { type: 'tool_use', id: 'toolu_l2', name: 'Write', input: { file_path: gone, content: 'new text\n' } },
      ] }, cwd: link, uuid: 'l-2', timestamp: at },
      { type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'toolu_l1', content: 'The file has been updated.' },
        { type: 'tool_result', tool_use_id: 'toolu_l2', content: 'The file has been written.' },
      ] }, cwd: link, uuid: 'l-3', timestamp: at },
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
    await activateWithSidebar(state);
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => (panel.webview.html.match(/data-cmd="compareFile"/g) || []).length >= 2, 'both changed files with their Compare actions');
    const provide = (uri) => state.contentProviders['sessionsai-git'].provideTextDocumentContent(uri);

    await panel.onMessage({ command: 'compareFile', arg: notes });
    await waitFor(() => diffs.length === 1, 'the compare diff to open');
    assert.match(diffs[0].title, /^notes\.md \(at [0-9a-f]{7}, before the session\) ↔ now$/);
    assert.equal(diffs[0].left.path, '/docs/notes.md');
    assert.equal((await provide(diffs[0].left)).replace(/\r\n/g, '\n'), '# Notes\n\nhelo world\n');
    // The right side keeps the session's own spelling.
    assert.equal(diffs[0].right.fsPath, notes);

    await panel.onMessage({ command: 'compareFile', arg: gone });
    await waitFor(() => diffs.length === 2, 'the compare diff of the file whose folder is gone');
    assert.match(diffs[1].title, /^gone\.md \(at [0-9a-f]{7}, before the session\) ↔ deleted$/);
    assert.equal(diffs[1].left.path, '/old/gone.md');
    assert.equal((await provide(diffs[1].left)).replace(/\r\n/g, '\n'), 'old text\n');
    assert.equal(await provide(diffs[1].right), '');
    assert.deepEqual(state.errors, []);
  } finally {
    // Remove the link itself first, so the cleanup never walks through it.
    try {
      fs.unlinkSync(link);
    } catch {
      fs.rmSync(link, { force: true });
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("A session's commit opens in the multi-file changes editor, its message from the row's action (SA-170)", async () => {
  // The long form of the temp folder: --show-toplevel spells out a short (8.3) name, and this test compares the paths
  // it is given with its own.
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-commit-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const plain = path.join(root, 'plain');
  const ID = '4d4d4d4d-1111-4222-8333-944455556666';
  const PLAIN_ID = '4e4e4e4e-1111-4222-8333-944455556666';
  try {
    // A root commit; one that changes, adds, deletes and renames a file; and a merge of a side branch.
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(plain, { recursive: true });
    const run = (...args) =>
      require('child_process')
        .execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' })
        .toString()
        .trim();
    const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }), fs.writeFileSync(path.join(repo, rel), text));
    run('init', '-q');
    write('a.txt', 'one\n');
    write('b.txt', 'gone\n');
    write('old.md', '# Notes\n\nThese lines stay the same through the rename.\nSo git sees it as one.\n');
    run('add', '.');
    run('commit', '-q', '-m', 'Start the notes');
    const first = run('rev-parse', 'HEAD');
    write('a.txt', 'one\ntwo\n');
    write('c.txt', 'new\n');
    fs.rmSync(path.join(repo, 'b.txt'));
    fs.mkdirSync(path.join(repo, 'docs'));
    run('mv', 'old.md', 'docs/notes.md');
    run('add', '-A');
    run('commit', '-q', '-m', 'Change, add, delete and rename');
    const second = run('rev-parse', 'HEAD');
    run('checkout', '-q', '-b', 'side');
    write('side.txt', 'from the side\n');
    run('add', '.');
    run('commit', '-q', '-m', 'Side work');
    run('checkout', '-q', '-');
    write('a.txt', 'one\ntwo\nthree\n');
    run('commit', '-q', '-am', 'Main work');
    run('merge', '-q', '--no-ff', '-m', 'Merge the side work', 'side');
    const merge = run('rev-parse', 'HEAD');
    const at = new Date(Date.now() - 3600_000).toISOString();
    // The session made the second commit; git commit's output names its hash, which puts it in Session details.
    writeSession(path.join(projectsDir, 'C--repo'), ID, [
      { type: 'user', message: { content: 'Commit the notes' }, cwd: repo, uuid: 'g-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_g1', name: 'Bash', input: { command: 'git commit -am "Change, add, delete and rename"' } }] }, cwd: repo, uuid: 'g-2', timestamp: at },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_g1', content: `[main ${second.slice(0, 7)}] Change, add, delete and rename\n 4 files changed` }] }, cwd: repo, uuid: 'g-3', timestamp: at },
    ]);
    writeSession(path.join(projectsDir, 'C--plain'), PLAIN_ID, [{ type: 'user', message: { content: 'No repository here' }, cwd: plain, uuid: 'p-1', timestamp: at }]);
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
    await activateWithSidebar(state);
    const opened = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // The Commits row opens the changes; its hover action shows the message.
    await waitFor(() => /data-cmd="showCommitMessage"/.test(panel.webview.html), 'the commit row with its message action');
    assert.match(panel.webview.html, new RegExp(`<li class="has-actions"><button class="side-row" data-cmd="showCommit" data-arg="${second.slice(0, 7)}"`));
    const read = async (u) => (u ? (await state.contentProviders['sessionsai-git'].provideTextDocumentContent(u)).replace(/\r\n/g, '\n') : undefined);
    // Each entry as [the file it opens, left text, right text], by the path the entry is listed under.
    const entries = async (resources) =>
      Object.fromEntries(
        await Promise.all(resources.map(async ([file, left, right]) => [path.relative(repo, file.fsPath).split(path.sep).join('/'), [await read(left), await read(right)]])),
      );

    await panel.onMessage({ command: 'showCommit', arg: second.slice(0, 7) });
    await waitFor(() => opened.length === 1, 'the changes editor to open');
    assert.equal(opened[0].title, `${second.slice(0, 7)} Change, add, delete and rename`);
    assert.deepEqual(await entries(opened[0].resources), {
      'a.txt': ['one\n', 'one\ntwo\n'],
      'b.txt': ['gone\n', undefined], // deleted: no right side
      'c.txt': [undefined, 'new\n'], // added: no left side
      'docs/notes.md': ['# Notes\n\nThese lines stay the same through the rename.\nSo git sees it as one.\n', '# Notes\n\nThese lines stay the same through the rename.\nSo git sees it as one.\n'],
    });
    // Both sides are read from the commit and its parent, by full hash, under the file's own path.
    const renamed = opened[0].resources.find(([file]) => file.fsPath.endsWith('notes.md'));
    assert.equal(renamed[1].scheme, 'sessionsai-git');
    assert.deepEqual(JSON.parse(renamed[1].query).rev, first);
    assert.equal(JSON.parse(renamed[1].query).rel, 'old.md');
    assert.equal(renamed[2].path, '/docs/notes.md');
    assert.equal(JSON.parse(renamed[2].query).rev, second);

    // The root commit compares against nothing; the merge against its first parent, so only the side's file shows.
    await panel.onMessage({ command: 'showCommit', arg: first });
    await waitFor(() => opened.length === 2, 'the root commit to open');
    assert.equal(opened[1].title, `${first.slice(0, 7)} Start the notes`);
    assert.deepEqual(Object.keys(await entries(opened[1].resources)).sort(), ['a.txt', 'b.txt', 'old.md']);
    assert.ok(opened[1].resources.every(([, left]) => left === undefined));
    await panel.onMessage({ command: 'showCommit', arg: merge });
    await waitFor(() => opened.length === 3, 'the merge to open');
    assert.deepEqual(await entries(opened[2].resources), { 'side.txt': [undefined, 'from the side\n'] });
    assert.equal(JSON.parse(opened[2].resources[0][2].query).rev, merge);

    // The row's action shows the message and the stat, with no patch, in a read-only document the extension serves
    // rather than an untitled one, so its tab closes without asking to save (SA-190).
    await panel.onMessage({ command: 'showCommitMessage', arg: second });
    await waitFor(() => state.opened?.length === 1, 'the commit message to open');
    const message = state.opened[0];
    assert.equal(message.scheme, 'sessionsai-git');
    assert.equal(message.path, `/commit ${second.slice(0, 7)}`);
    const shown = await read(message);
    assert.match(shown, /Change, add, delete and rename/);
    assert.match(shown, /4 files changed/);
    assert.doesNotMatch(shown, /^@@/m);
    // Served once from what the click read; read again (the tab restored in a new window), it runs git itself.
    assert.equal(await read(message), shown);

    // An unknown hash, and a folder with no repository, give git's own reason, as before; nothing opens.
    await panel.onMessage({ command: 'showCommit', arg: 'deadbeef' });
    await waitFor(() => state.infos.length === 1, 'the unknown hash message');
    assert.match(state.infos[0], new RegExp(`^Could not show commit deadbeef in ${repo.replace(/[\\.]/g, '\\$&')}: fatal: `));
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${PLAIN_ID}` });
    await state.panels.at(-1).onMessage({ command: 'showCommit', arg: second });
    await waitFor(() => state.infos.length === 2, 'the no-repository message');
    assert.match(state.infos[1], /^Could not show commit [0-9a-f]{40} in .*plain: fatal: not a git repository/);
    assert.equal(opened.length, 3);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('A signed commit still opens in the changes editor with log.showSignature set (SA-170)', async (t) => {
  const { execFileSync, spawnSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-signed-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const key = path.join(root, 'key');
  const ID = '4f4f4f4f-1111-4222-8333-944455556666';
  // log.showSignature=true from the environment, as a user's git config would set it; the extension's git inherits it.
  const showSignature = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'log.showSignature', GIT_CONFIG_VALUE_0: 'true' };
  const saved = Object.fromEntries(Object.keys(showSignature).map((k) => [k, process.env[k]]));
  try {
    const keygen = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', key], { stdio: 'pipe' });
    if (keygen.error) {
      t.skip('ssh-keygen is not installed');
      return;
    }
    assert.equal(keygen.status, 0, String(keygen.stderr));
    fs.mkdirSync(repo, { recursive: true });
    const run = (...args) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`, ...args], { cwd: repo, stdio: 'pipe' })
        .toString()
        .trim();
    run('init', '-q');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    run('add', '.');
    run('commit', '-q', '--no-gpg-sign', '-m', 'Start');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    run('commit', '-q', '-S', '-am', 'Signed change');
    const signed = run('rev-parse', 'HEAD');
    // Without --no-show-signature, git puts the signature check ahead of the hash: the output the fix guards against.
    const plain = execFileSync('git', ['show', '-s', '--format=%H', signed], { cwd: repo, stdio: 'pipe', env: { ...process.env, ...showSignature } }).toString();
    assert.notEqual(plain.trim(), signed, 'git printed no signature lines, so this test would prove nothing');
    const at = new Date(Date.now() - 3600_000).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), ID, [
      { type: 'user', message: { content: 'Commit it' }, cwd: repo, uuid: 's-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: { command: 'git commit -S -am "Signed change"' } }] }, cwd: repo, uuid: 's-2', timestamp: at },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: `[main ${signed.slice(0, 7)}] Signed change\n 1 file changed` }] }, cwd: repo, uuid: 's-3', timestamp: at },
    ]);
    Object.assign(process.env, showSignature);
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
    await activateWithSidebar(state);
    const opened = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await panel.onMessage({ command: 'showCommit', arg: signed.slice(0, 7) });
    await waitFor(() => opened.length === 1 || state.infos.length > 0, 'the changes editor to open');
    assert.deepEqual(state.infos, []);
    assert.equal(opened[0].title, `${signed.slice(0, 7)} Signed change`);
    assert.deepEqual(
      opened[0].resources.map(([file, left, right]) => [path.basename(file.fsPath), JSON.parse(left.query).rev, JSON.parse(right.query).rev]),
      [['a.txt', run('rev-parse', 'HEAD~1'), signed]],
    );
    assert.deepEqual(state.errors, []);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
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
    await waitFor(() => posted('chatState').at(-1)?.running === false, 'the process to exit');
    assert.equal(posted('chatState').at(-1).mode, 'acceptEdits');
    assert.equal(posted('chatState').at(-1).modeDefault, true);

    // A mode picked in the tab ends that: the next process starts in it, and the picker no longer marks it.
    await panel.onMessage({ command: 'chatMode', mode: 'plan' });
    assert.equal(posted('chatState').at(-1).modeDefault, false);
    await panel.onMessage({ command: 'chatSend', text: 'again', permissionMode: 'plan' });
    await waitFor(() => spawned.length === 2, 'Claude Code to start again');
    assert.equal(spawned[1][spawned[1].lastIndexOf('--permission-mode') + 1], 'plan');

    // SA-234: the effort default follows the model picked, through the settings' modelSettings; a picked effort stays.
    await waitFor(() => posted('chatState').at(-1)?.running === false, 'the second process to exit');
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
    defaultsProbeApplied = { model: 'claude-opus-5-5', effort: 'medium' };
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
    defaultsProbeApplied = undefined;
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
    defaultsProbeApplied = undefined;
    cp.spawn = realSpawn;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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
    await waitFor(() => restored() === 1 && last()?.running === false, 'the process to exit');
    assert.equal(last().mode, 'plan');

    // A Send that is up to date with the picks still picks the mode it carries.
    await panel.onMessage({ command: 'chatSend', text: 'again', permissionMode: 'acceptEdits', modeSeq: 2 });
    await waitFor(() => spawned.length === 2, 'Claude Code to start again');
    assert.equal(spawned[1][spawned[1].lastIndexOf('--permission-mode') + 1], 'acceptEdits');
    await waitFor(() => restored() === 2 && last()?.running === false, 'the second process to exit');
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
      await waitFor(() => state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.running === false, `the process to exit in ${mode} mode`);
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
      await waitFor(() => state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy === false, `the turn to end in ${mode} mode`);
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
    const stdin = (n) => {
      const file = path.join(root, `stdin-${spawned[n].child.pid}.log`);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    };
    const effortSets = (n) => stdin(n).filter((m) => m.request?.subtype === 'apply_flag_settings');

    await panel.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => spawned.length === 1 && stdin(0).some((m) => m.type === 'user') && posted('chatState').at(-1)?.busy === false, 'the first turn to end');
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
    defaultsProbeApplied = { model: 'claude-haiku-5-5', effort: 'medium' };
    defaultsProbeManaged = managed;
    defaultsProbeHold = late ? new Promise((resolve) => (report = resolve)) : undefined;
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
      const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
      return lines.map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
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
        await waitFor(() => spawned.length === n + 1 && users(n).includes(text) && chip()?.busy === false, `the turn "${text}" to end in process ${n + 1}`);
      },
    });
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    report();
    defaultsProbeApplied = undefined;
    defaultsProbeManaged = undefined;
    defaultsProbeHold = undefined;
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
    const stdin = (n) => {
      const f = path.join(root, `stdin-${spawned[n].child.pid}.log`);
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    };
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
    await waitFor(() => spawned.length === 1 && sentUsers().length === 1 && posted('chatState').at(-1)?.busy === false, 'the first turn to end');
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
    await waitFor(() => sentUsers().length === 2 && posted('chatState').at(-1)?.busy === false, 'the second turn to end');
    await panel.onMessage({ command: 'chatSend', text: '/review now', context: chip.id });
    await waitFor(() => sentUsers().length === 3 && posted('chatState').at(-1)?.busy === false, 'the third turn to end');
    await panel.onMessage({ command: 'chatSend', text: 'Compare with @notes.txt', context: chip.id });
    await waitFor(() => sentUsers().length === 4 && posted('chatState').at(-1)?.busy === false, 'the fourth turn to end');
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

test('a session live in another Claude Code process: shown on its card and transcript, and every action asks first', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-live-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = 'b7000000-1111-4222-8333-944455556666';
  try {
    const dir = path.join(projectsDir, 'C--repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'background-tasks.jsonl'), path.join(dir, `${id}.jsonl`));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    // This test's own process stands in for the terminal's Claude Code: its pid is alive. Started before the launches.
    fs.mkdirSync(registry, { recursive: true });
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-11-20T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'idle' };
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      warnings: [],
    };
    const { vscode, last } = await activateWithSidebar(state);
    // Modal warnings are recorded; state.answer picks the button.
    vscode.window.showWarningMessage = async (message, ...items) => (state.warnings.push(message), (state.buttons = items.slice(1)), state.answer?.(message, items));
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    assert.deepEqual(card().live, { label: 'Live in a terminal · idle', busy: false });

    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const html = state.panels[0].webview.html;
    const notice = /<div class="live-elsewhere" id="live-elsewhere" role="status">([\s\S]*?)<\/ul><\/div>/.exec(html)?.[1] ?? '';
    assert.match(notice, /Live in a terminal · idle/);
    assert.match(notice, /reviewer &quot;Review the pull request&quot;/);
    assert.match(notice, /ext-worker &quot;Build the feature&quot;.*waiting on its own background work/);
    assert.match(notice, /background shell &quot;Run the tests in watch mode&quot;/);
    assert.doesNotMatch(notice, /Draft the notes|Check the release|npm run build|Wait a while/, 'what finished, handed back, failed or was stopped is not listed');

    const named = /^"Start the review, the notes and the tests in the background\." is live in a terminal \(idle\), with 2 subagents and 1 background shell still running: reviewer "Review the pull request"/;
    // Resume (the sidebar's hover button, right-click and Ctrl+Enter, the top bar and the palette all run this command):
    // asks, and nothing starts.
    const session = { sessionKey: `claude:${id}` };
    assert.equal(await state.commands['claudeSessions.resume'](session), false);
    assert.match(state.warnings.pop(), named);
    assert.equal(state.terminals.length, 0);
    // Open in Claude Code Chat asks the same way.
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), false);
    assert.match(state.warnings.pop(), /Opening it in the Claude Code chat as well would put a second Claude Code process/);
    // The message box's Send to the CLI.
    assert.equal(await state.commands['claudeSessions.sendMessage'](session, 'Carry on', 'claude', 'same', false), false);
    assert.match(state.warnings.pop(), /Sending your message to it from here would/);
    assert.equal(state.terminals.length, 0);
    // Chat here refuses unless told to go ahead, and the message stays in the box. The preview tab is the session's own
    // from the press on (SA-619).
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'hello' });
    assert.match(state.warnings.pop(), /Chatting here as well would put a second Claude Code process/);
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['promoted', 'sendFailed']);
    // The first button of each, as a stray key presses it, does nothing either, and the sidebar has the keyboard again
    // when its menu asked (SA-647).
    state.answer = (_m, items) => items[1];
    let keyboards = 0;
    state.commands['claudeSessions.list.focus'] = () => void keyboards++;
    assert.equal(await state.commands['claudeSessions.resume']({ ...session, webview: 'claudeSessions.list' }), false);
    assert.deepEqual(state.buttons, ["Don't Resume", 'Resume Anyway']);
    assert.equal(keyboards, 1);
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), false);
    assert.deepEqual(state.buttons, ["Don't Open", 'Open Anyway']);
    assert.equal(await state.commands['claudeSessions.sendMessage'](session, 'Carry on', 'claude', 'same', false), false);
    assert.deepEqual(state.buttons, ["Don't Send", 'Send Anyway']);
    assert.equal(state.terminals.length, 0);
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'hello' });
    assert.deepEqual(state.buttons, ["Don't Chat", 'Chat Anyway']);
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    assert.equal(state.warnings.length, 4);
    state.warnings.length = 0;
    // Going ahead anyway resumes.
    state.answer = (_m, items) => items.find((i) => i === 'Resume Anyway');
    assert.equal(await state.commands['claudeSessions.resume'](session), true);
    assert.equal(state.terminals.length, 1);
    state.answer = undefined;

    // The process exits (cleanly: its file goes): the card and the open transcript stop saying so.
    fs.rmSync(path.join(registry, `${process.pid}.json`));
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    assert.ok(watcher, 'the registry folder is watched');
    watcher.change.forEach((f) => f());
    await waitFor(() => !card().live, 'the card to stop showing the session live');
    await waitFor(() => state.panelPosts.some((m) => m.type === 'liveElsewhere' && m.html === ''), 'the transcript to drop its notice');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Session details: a subagent's row shows its tokens and tool uses, and its current step while it runs, following its own log", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-progress-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '0e0e0e0e-1111-4222-8333-944455556666';
  const AGENT = 'a7777777777777777';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Find where tokens are counted.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_prog_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Find the token counting', prompt: 'Find where the usage tile counts tokens.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:59.000Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    fs.writeFileSync(runLog, runLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_prog_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    fs.writeFileSync(regFile, JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    const { last } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    const first = agentsOf(state.panels[0].webview.html);
    assert.match(first, /class="side-row subagent-row running" data-cmd="openSubagent" data-arg="a7777777777777777"/);
    // The model its log records (with no effort there) as a chip on the title line; then who it is and what it did.
    assert.match(
      first,
      /<span class="side-main">[^<]*<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-4-1" title="Model: claude-opus-4-1 · Effort: not recorded \(its latest request\)">Opus<\/span><span class="side-sub">general-purpose · 2 tool uses · 6\.2k in · 70 out<\/span>/,
    );
    assert.match(first, /<span class="side-step"><i class="codicon codicon-loading codicon-modifier-spin" title="Running"><\/i><span>Bash: npm test<\/span><\/span>/);

    // The run's log grows: only the side panel is sent, with the new step and counts.
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.ok(watcher, "the tab watches the session's subagent logs");
    assert.equal(watcher.pattern.base.fsPath, dir);
    const sides = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string' && !m.patch).map((m) => agentsOf(m.side));
    fs.appendFileSync(runLog, runLines.slice(6, 10).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => sides().some((s) => s.includes('Grep formatTokens')), 'the row to show the new step');
    assert.match(sides().at(-1), /3 tool uses · 9\.5k in · 90 out/);

    // The process exits: the run cannot be running any more, so its step goes and its counts stay.
    fs.rmSync(regFile);
    const regWatcher = state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    regWatcher.change.forEach((f) => f());
    await waitFor(() => !card().live, 'the card to stop showing the session live');
    await waitFor(() => !sides().at(-1).includes('side-step'), 'the step to go once the process has exited');
    assert.match(sides().at(-1), /3 tool uses · 9\.5k in · 90 out/);
    // Live again: the step is back.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    regWatcher.change.forEach((f) => f());
    await waitFor(() => sides().at(-1).includes('Grep formatTokens'), 'the step to come back');

    // It ends its turn: the step goes, the final totals stay.
    fs.appendFileSync(runLog, runLines.slice(10).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => /3 tool uses · 13k in · 105 out/.test(sides().at(-1)), 'the final totals');
    assert.doesNotMatch(sides().at(-1), /side-step|subagent-row running/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a foreground subagent still running shows as running on its card and Agent row, following its own log, until its reply arrives", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-running-card-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '0e0e0e0e-1111-4222-8333-944455556666';
  const AGENT = 'a7777777777777777';
  // A second run that finished with nothing to say: the same record shapes, under its own id.
  const DONE = 'a8888888888888888';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332', isSidechain: false };
    const agentCall = (msgId, callId, description, uuid, timestamp) => ({
      ...common,
      type: 'assistant',
      message: {
        id: msgId,
        role: 'assistant',
        model: 'claude-opus-4-1',
        content: [{ type: 'tool_use', id: callId, name: 'Agent', input: { subagent_type: 'general-purpose', description, prompt: `${description}, please.` } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 3, output_tokens: 5 },
      },
      uuid,
      timestamp,
    });
    const agentResult = (callId, agentId, text, uuid, timestamp) => ({
      ...common,
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            tool_use_id: callId,
            type: 'tool_result',
            content: [...(text ? [{ type: 'text', text }] : []), { type: 'text', text: `agentId: ${agentId} (use SendMessage with to: '${agentId}' to continue this agent)` }],
          },
        ],
      },
      toolUseResult: { status: 'completed', agentId, agentType: 'general-purpose' },
      uuid,
      timestamp,
    });
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Check the prices, then find where tokens are counted.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      agentCall('msg_main_0', 'toolu_done_agent', 'Check the price table', 'm2', '2026-10-05T09:59:51.000Z'),
      agentResult('toolu_done_agent', DONE, '', 'm3', '2026-10-05T09:59:55.000Z'),
      agentCall('msg_main_1', 'toolu_prog_agent', 'Find the token counting', 'm4', '2026-10-05T09:59:59.000Z'),
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    fs.writeFileSync(runLog, runLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_prog_agent' }));
    fs.writeFileSync(path.join(sub, `agent-${DONE}.jsonl`), runLines.slice(0, 7).join('\n').split(AGENT).join(DONE) + '\n');
    fs.writeFileSync(path.join(sub, `agent-${DONE}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Check the price table', toolUseId: 'toolu_done_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    fs.writeFileSync(regFile, JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    const { last, posted } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });

    /** The subagent card with this description in `html`: from its message to the next one. */
    const cardOf = (html, desc) => {
      const at = html.indexOf(`<span class="subagent-desc">${desc}</span>`);
      if (at < 0) {
        return '';
      }
      const start = html.lastIndexOf('<div class="msg subagent', at);
      const end = html.indexOf('<div class="msg ', at);
      return html.slice(start, end < 0 ? undefined : end);
    };
    const RUNNING_ROW = /codicon-loading codicon-modifier-spin status running" title="Running"/;
    const page = state.panels[0].webview.html;
    const running = cardOf(page, 'Find the token counting');
    assert.match(running, /<div class="subagent-reply running"><i class="codicon codicon-loading codicon-modifier-spin"><\/i><span>Running · Bash: npm test<\/span><\/div>/);
    assert.match(running, /class="pill subagent-pill running"/);
    assert.doesNotMatch(running, /No reply recorded/);
    assert.match(cardOf(page, 'Check the price table'), /No reply recorded\./, 'a run that ended without a reply still says so');
    assert.equal(page.split('status running" title="Running"').length - 1, 1, "only the running call's Agent row shows it running");

    // Its log grows: the card follows with its new step, without the main log changing.
    const patches = () => state.panelPosts.filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => b.html));
    const latestCard = () => patches().map((h) => cardOf(h, 'Find the token counting')).filter(Boolean).at(-1) ?? '';
    /** The block with the Agent call's row, as last sent. */
    const latestRow = () => patches().filter((h) => h.includes('class="tool-group"') && h.includes('Find the token counting')).at(-1) ?? '';
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    fs.appendFileSync(runLog, runLines.slice(6, 10).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('Running · Grep formatTokens'), 'the card to show the new step');

    // The process exits before the run ends: it will not answer now, so the card says no reply was recorded.
    fs.rmSync(regFile);
    const regWatcher = state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    regWatcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('No reply recorded.'), 'the card to stop showing the run as running');
    assert.doesNotMatch(latestCard(), /subagent-reply running|subagent-pill running/);
    assert.doesNotMatch(latestRow(), RUNNING_ROW, 'the Agent row is back to no result');
    assert.match(latestRow(), /status pending" title="No result recorded"/);

    // Live again, then the run ends and its result reaches the main log: the card shows the reply, the row its tick.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    regWatcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('Running · Grep formatTokens'), 'the card to show the run running again');
    fs.appendFileSync(runLog, runLines.slice(10).join('\n') + '\n');
    fs.appendFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(agentResult('toolu_prog_agent', AGENT, 'The tile adds prompt and output tokens in renderStats.', 'm5', '2026-10-05T10:00:30.000Z')) + '\n');
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const states = posted.filter((m) => m.type === 'state').length;
    sessionWatcher.change.forEach((f) => f());
    await waitFor(() => posted.filter((m) => m.type === 'state').length > states, 'the model to reload', 5000);
    await waitFor(() => latestCard().includes('The tile adds prompt and output tokens in renderStats.'), 'the reply to arrive on the card');
    assert.match(latestCard(), /<div class="pane-label">Reply<\/div>/);
    assert.doesNotMatch(latestCard(), /Running|No reply recorded/);
    await waitFor(() => /status ok" title="Succeeded"/.test(latestRow()), 'the Agent row to show its result');
    assert.doesNotMatch(latestRow(), RUNNING_ROW);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent resumed by the session: a foreground one's card keeps its reply while its Agents row runs, a background one's cards stay as they were, and the run's own Stop comes on (SA-581)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-resumed-card-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '5b5b5b5b-1111-4222-8333-958155556666';
  const FG = 'a5810000000000011';
  const BG = 'a5810000000000012';
  const HALTED = 'a5810000000000013';
  // A stand-in for claude.exe that answers each message and stays up until its stdin closes.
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
    try {
      if (JSON.parse(line).type === 'user') process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 }) + '\\n');
    } catch {}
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
    spawned.push(child);
    return child;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    let n = 0;
    const t0 = Date.parse('2026-10-05T10:00:00.000Z');
    /** The next record, a second after the last. */
    const rec = (r) => ({ sessionId: id, cwd: 'C:\\repo', version: '2.1.357', isSidechain: false, uuid: `r${++n}`, timestamp: new Date(t0 + n * 1000).toISOString(), ...r });
    const said = (content, stop_reason = 'tool_use') => ({ type: 'assistant', message: { id: `msg_${n}`, role: 'assistant', model: 'claude-opus-4-1', content, stop_reason, usage: { input_tokens: 3, output_tokens: 5 } } });
    const call = (callId, name, input) => rec(said([{ type: 'tool_use', id: callId, name, input }]));
    const result = (callId, text, toolUseResult) => rec({ type: 'user', message: { role: 'user', content: [{ tool_use_id: callId, type: 'tool_result', content: [{ type: 'text', text }] }] }, toolUseResult });
    const agent = (callId, description, more) => call(callId, 'Agent', { subagent_type: 'general-purpose', description, prompt: `${description}, please.`, ...more });
    const handback = `<agent-message from="${BG}">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n  THE BACKGROUND REPLY.\n</agent-message>`;
    const note = (agentId, callId, more) => rec({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<task-id>${agentId}</task-id>\n${callId ? `<tool-use-id>${callId}</tool-use-id>\n` : ''}${more}\n</task-notification>` });
    const ENDED = '<status>completed</status>\n<summary>Agent finished</summary>';
    const send = (callId, to) => [
      call(callId, 'SendMessage', { to, summary: 'One more', message: 'One more file.' }),
      result(callId, '{"success":true}', { success: true, message: `Resuming agent ${to.slice(0, 7)}`, resumedAgentId: to, revivedAgentId: to, pin: { id: to, name: to, ref: 'e58100' } }),
    ];
    writeSession(dir, id, [
      rec({ type: 'user', message: { role: 'user', content: 'Review the change.' } }),
      agent('toolu_fg', 'Read the change'),
      result('toolu_fg', 'THE FIRST REPLY.', { status: 'completed', agentId: FG, agentType: 'general-purpose' }),
      agent('toolu_halted', 'Read the tests'),
      result('toolu_halted', '[Request interrupted by user for tool use]', { status: 'completed', agentId: HALTED, agentType: 'general-purpose' }),
      agent('toolu_bg', 'Check the docs', { run_in_background: true }),
      result('toolu_bg', `Async agent launched successfully.\nagentId: ${BG}`, { isAsync: true, status: 'async_launched', agentId: BG, description: 'Check the docs' }),
      rec({ type: 'user', isMeta: true, message: { role: 'user', content: `Another Claude session sent a message:\n${handback}` }, origin: { kind: 'peer', from: BG, body: 'THE BACKGROUND REPLY.', handback: true, handbackReportText: 'THE BACKGROUND REPLY.' } }),
      note(BG, 'toolu_bg', ENDED),
    ]);
    const mainLog = path.join(dir, `${id}.jsonl`);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = (agentId) => path.join(sub, `agent-${agentId}.jsonl`);
    const append = (file, ...recs) => fs.appendFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const own = (agentId, r) => rec({ isSidechain: true, agentId, ...r });
    const works = (agentId) => own(agentId, said([{ type: 'tool_use', id: `toolu_own_${n}`, name: 'Bash', input: { command: 'git show' } }]));
    const start = (agentId, callId, description, ...rest) => {
      append(runLog(agentId), own(agentId, { type: 'user', message: { role: 'user', content: `${description}, please.` } }), ...rest);
      fs.writeFileSync(path.join(sub, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description, toolUseId: callId, requestShape: agentId === BG ? 'background' : 'foreground' }));
    };
    start(FG, 'toolu_fg', 'Read the change', own(FG, said([{ type: 'text', text: 'THE FIRST REPLY.' }], 'end_turn')));
    start(HALTED, 'toolu_halted', 'Read the tests', works(HALTED), own(HALTED, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }));
    start(BG, 'toolu_bg', 'Check the docs', own(BG, said([{ type: 'tool_use', id: 'toolu_back', name: 'SubagentHandback', input: { message: 'THE BACKGROUND REPLY.' } }])));
    /** What a resumed run's own log gets: the message, by the main session or the user, and its next call. */
    const takesUp = (agentId, kind) => append(runLog(agentId), own(agentId, { type: 'user', isMeta: true, origin: { kind }, message: { role: 'user', content: 'One more file.' } }), works(agentId));
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(mainLog, old, old);
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const main = state.panels[0];
    /** The last card with this description in `html`, without its Stop. */
    const cardOf = (html, desc) => {
      const at = html.indexOf(`<span class="subagent-desc">${desc}</span>`);
      if (at < 0) return '';
      const from = html.lastIndexOf('<div class="msg subagent', at);
      return html.slice(from, html.indexOf('</details>\n      </div>\n    </div>', at));
    };
    const STOP = /<button class="subagent-stop[\s\S]*?<\/button>/;
    /** The card as the page shows it now: its page, then what was posted to it since. */
    const card = (desc) => {
      const patched = postsOf.get(main).filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => cardOf(b.html, desc))).filter(Boolean);
      return patched.at(-1) ?? cardOf(main.webview.html, desc);
    };
    const plain = (desc) => card(desc).replace(STOP, '');
    const rowRuns = (agentId) => {
      const side = postsOf.get(main).filter((m) => m.type === 'update' && m.side).at(-1)?.side ?? main.webview.html;
      return new RegExp(`class="side-row subagent-row running"[^>]*data-agent="${agentId}"`).test(side);
    };
    const mainChanged = () => state.watchers.filter((w) => !w.disposed && w.pattern.pattern === '*/*.jsonl').forEach((w) => w.change.forEach((f) => f()));
    const logs = async (...recs) => {
      append(mainLog, ...recs);
      mainChanged();
    };

    // A chat here with the session, and the foreground run's view beside it.
    const handled = main.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(main).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(main).some((m) => m.type === 'sent'), 'the chat started');
    await main.onMessage({ command: 'openSubagent', arg: FG });
    const run = state.panels.at(-1);
    assert.notEqual(run, main);
    const runStop = () => {
      const stop = postsOf.get(run).filter((m) => m.type === 'runStopState').at(-1);
      return stop ? stop.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(run.webview.html)?.[1];
    };
    assert.match(runStop(), /has finished/);
    const first = Object.fromEntries(['Read the change', 'Read the tests', 'Check the docs', 'Reply: Check the docs'].map((d) => [d, plain(d)]));
    assert.match(first['Read the change'], /<div class="pane-label">Reply<\/div>[\s\S]*THE FIRST REPLY\./);
    assert.match(first['Read the tests'], /Stopped before it replied\./);
    assert.match(first['Check the docs'], /Started in the background\./);
    assert.match(first['Reply: Check the docs'], /THE BACKGROUND REPLY\./);

    // The session resumes both foreground runs: their rows run, and their cards still say what their calls returned.
    takesUp(FG, 'coordinator');
    takesUp(HALTED, 'coordinator');
    await logs(...send('toolu_send1', FG), ...send('toolu_send2', HALTED));
    await waitFor(() => rowRuns(FG) && rowRuns(HALTED), "the resumed runs' rows to run");
    await waitFor(() => runStop() === '', "the run's own Stop to come on");
    await waitFor(() => STOP.test(card('Read the change')), "the card's Stop to come on");
    assert.equal(plain('Read the change'), first['Read the change']);
    assert.equal(plain('Read the tests'), first['Read the tests']);
    // Its end takes them back.
    append(runLog(FG), own(FG, said([{ type: 'tool_use', id: 'toolu_back2', name: 'SubagentHandback', input: { message: 'THE SECOND REPLY.' } }])));
    await logs(note(FG, 'toolu_send1', ENDED), note(HALTED, 'toolu_send2', ENDED));
    await waitFor(() => !rowRuns(FG) && !rowRuns(HALTED), 'their rows to stop running');
    await waitFor(() => /has finished/.test(runStop()), "the run's own Stop to go off");

    // A background run: its launch and its reply read the same while it runs again, resumed by the session or the user.
    takesUp(BG, 'coordinator');
    await logs(...send('toolu_send3', BG));
    await waitFor(() => rowRuns(BG), "the background run's row to run");
    assert.equal(plain('Check the docs'), first['Check the docs']);
    assert.equal(plain('Reply: Check the docs'), first['Reply: Check the docs']);
    await logs(note(BG, 'toolu_send3', ENDED));
    await waitFor(() => !rowRuns(BG), 'its row to stop running');
    takesUp(BG, 'human');
    await logs(note(BG, undefined, '<summary>Agent "Check the docs" was resumed by the user</summary>'));
    await waitFor(() => rowRuns(BG), 'its row to run once the user resumed it');
    assert.equal(plain('Check the docs'), first['Check the docs']);
    assert.equal(plain('Reply: Check the docs'), first['Reply: Check the docs']);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a run's view offers no Stop, its own or its nested run's, without this window's chat or while another process has the session; its nested card follows its log (SA-302)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-nested-stop-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '3c3c3c3c-1111-4222-8333-944455556666';
  const OUTER = 'a3020000000000001';
  const INNER = 'a3020000000000002';
  const FIXTURE_ID = '0e0e0e0e-1111-4222-8333-944455556666';
  // The nested run's log: the shapes of subagent-progress.jsonl, under this run's ids.
  const innerLines = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8')
    .split(FIXTURE_ID)
    .join(id)
    .split('a7777777777777777')
    .join(INNER)
    .split('\n')
    .filter(Boolean);
  // A stand-in for claude.exe that answers each message and stays up until its stdin closes.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === 'user') {
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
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
    spawned.push(child);
    return child;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332' };
    const agentCall = (agentId, callId, description, uuid) => ({
      ...common,
      ...(agentId ? { isSidechain: true, agentId } : { isSidechain: false }),
      type: 'assistant',
      message: {
        id: `msg_${uuid}`,
        role: 'assistant',
        model: 'claude-opus-4-1',
        content: [{ type: 'tool_use', id: callId, name: 'Agent', input: { subagent_type: 'general-purpose', description, prompt: `${description}, please.` } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 3, output_tokens: 5 },
      },
      uuid,
      timestamp: '2026-10-05T09:59:59.000Z',
    });
    // The main session waits on the outer run, a foreground call, and the outer run on the nested one.
    writeSession(dir, id, [
      { ...common, isSidechain: false, type: 'user', message: { role: 'user', content: 'Plan the release.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      agentCall(undefined, 'toolu_outer', 'Plan the release', 'm2'),
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(sub, `agent-${OUTER}.jsonl`),
      [
        { ...common, isSidechain: true, agentId: OUTER, type: 'user', message: { role: 'user', content: 'Plan the release, please.' }, uuid: 'o1', timestamp: '2026-10-05T09:59:55.000Z' },
        agentCall(OUTER, 'toolu_nested', 'Find the token counting', 'o2'),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    fs.writeFileSync(path.join(sub, `agent-${OUTER}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Plan the release', toolUseId: 'toolu_outer', spawnDepth: 1 }));
    const innerLog = path.join(sub, `agent-${INNER}.jsonl`);
    fs.writeFileSync(innerLog, innerLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(
      path.join(sub, `agent-${INNER}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_nested', parentAgentId: OUTER, spawnDepth: 2 }),
    );
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(dir, `${id}.jsonl`), old, old);
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: repo, startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    // Each panel's own posts, as the run's and the session's pages are told apart here.
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), items.find((i) => i === 'Chat Anyway'));
    const regWatcher = () => state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    const liveChanged = () => regWatcher().change.forEach((f) => f());

    /** The nested run's card in `html`: from its message to the next one. */
    const cardOf = (html) => {
      const at = html.indexOf('<span class="subagent-desc">Find the token counting</span>');
      if (at < 0) {
        return '';
      }
      const start = html.lastIndexOf('<div class="msg subagent', at);
      const end = html.indexOf('<div class="msg ', at);
      return html.slice(start, end < 0 ? undefined : end);
    };
    /** The nested card and the run's own Stop as `panel` shows them now: its page, then what was posted to it since. */
    const runView = (panel) => {
      const posts = postsOf.get(panel);
      const patched = posts.filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => cardOf(b.html))).filter(Boolean);
      const stopState = posts.filter((m) => m.type === 'runStopState').at(-1);
      return {
        card: patched.at(-1) ?? cardOf(panel.webview.html),
        stop: stopState ? stopState.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(panel.webview.html)?.[1],
      };
    };
    const NO_CHAT = /not running in Chat here in this window/;
    // SA-305: while another process has the session, the reason says it runs there.
    const ELSEWHERE = /open in another process .* so it can only be messaged or stopped from there/;
    const STOP_ON_CARD = new RegExp(`class="[^"]*subagent-stop[^"]*"[^>]*data-arg="${INNER}"`);

    // (a) No chat in this window and no process with the session: neither the nested card nor the run offers a Stop.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const first = state.panels[0];
    await first.onMessage({ command: 'openSubagent', arg: OUTER });
    assert.match(first.webview.html, /id="run-stop"/, "the outer run's view is open");
    let v = runView(first);
    assert.ok(v.card, 'the nested run has its card in the run view');
    assert.match(v.card, new RegExp(`data-arg="${INNER}"`), "the card carries the nested run's agent id");
    assert.doesNotMatch(v.card, STOP_ON_CARD);
    assert.match(v.stop, NO_CHAT);

    // (b) The session open in another Claude Code process (a terminal's): the nested run runs, and still no Stop.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    liveChanged();
    await waitFor(() => /class="pill subagent-pill running"/.test(runView(first).card), 'the nested card to show it running');
    // The card's patch and the run's Stop state are posted from separate refreshes, in no set order (SA-311).
    await waitFor(() => ELSEWHERE.test(runView(first).stop ?? ''), "the run's Stop to say another process has the session");
    v = runView(first);
    assert.doesNotMatch(v.card, STOP_ON_CARD);
    assert.match(v.stop, ELSEWHERE);

    // (c) A chat here as well, started anyway: this window's chat is up, but the process that runs the subagents is the
    // other one, so the run's own Stop stays off as the card's does, and a press anyway asks nothing.
    await first.onMessage({ command: 'openParent' });
    const handled = first.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(first).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(first).some((m) => m.type === 'sent'), 'the chat started');
    assert.ok(warnings.some((w) => /Chatting here as well/.test(w)), 'it asked first');
    assert.equal(spawned.length, 1);
    await first.onMessage({ command: 'openSubagent', arg: OUTER });
    const run = state.panels.at(-1);
    assert.notEqual(run, first, "the chat's tab stays; the run opens beside it");
    await waitFor(() => /class="pill subagent-pill running"/.test(runView(run).card), 'the nested card to show it running');
    await waitFor(() => ELSEWHERE.test(runView(run).stop ?? ''), "the run's Stop to say another process has the session");
    v = runView(run);
    assert.doesNotMatch(v.card, STOP_ON_CARD);
    assert.match(v.stop, ELSEWHERE, "the run's own Stop follows the card's rule");
    warnings.length = 0;
    state.infos.length = 0;
    await run.onMessage({ command: 'stopSubagent', arg: OUTER });
    await run.onMessage({ command: 'stopSubagent', arg: INNER });
    assert.deepEqual(warnings, [], 'no confirm opened');
    assert.equal(state.infos.filter((m) => ELSEWHERE.test(m)).length, 2, `each press says why: ${JSON.stringify(state.infos)}`);

    // (d) The other process exits: this window's chat is the session's only one, so both Stops come on.
    fs.rmSync(regFile);
    liveChanged();
    await waitFor(() => STOP_ON_CARD.test(runView(run).card), 'the Stop on the nested card');
    await waitFor(() => runView(run).stop === '', "the run's own Stop to come on");

    // Point 2: the outer run waits on the nested one, so its own log does not change; the nested log's growth alone
    // moves its card's step on, through the run view's watch on the runs it started itself.
    const subWatchers = state.watchers.filter((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.equal(subWatchers.length, 2, "the session's tab and the run's tab each watch the subagent logs");
    assert.match(runView(run).card, /Running · Bash: npm test/);
    fs.appendFileSync(innerLog, innerLines.slice(6, 10).join('\n') + '\n');
    subWatchers.at(-1).change.forEach((f) => f({ fsPath: innerLog }));
    await waitFor(() => /Running · Grep formatTokens/.test(runView(run).card), "the nested card to show the new step");
    // A run of the session that this one did not start leaves the run's view alone.
    const otherLog = path.join(sub, 'agent-a3020000000000009.jsonl');
    fs.writeFileSync(otherLog, innerLines.slice(0, 2).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, 'agent-a3020000000000009.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Elsewhere', toolUseId: 'toolu_other', spawnDepth: 1 }));
    const html = run.webview.html;
    const before = postsOf.get(run).length;
    subWatchers.at(-1).create.forEach((f) => f({ fsPath: otherLog }));
    subWatchers.at(-1).change.forEach((f) => f({ fsPath: otherLog }));
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(run.webview.html, html, 'the run view was not drawn again');
    assert.equal(postsOf.get(run).length, before, 'nothing was posted to the run view');
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a background run's Send and Stop are off while another process has the session open, a chat here or not, and a press is checked again (SA-305)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-run-elsewhere-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '3c3c3c3c-1111-4222-8333-930555556666';
  const BG = 'a3050000000000001';
  const SHELL = 'b647shell';
  const INNER = 'a3050000000000002';
  const LATE = 'a3050000000000003';
  const FIXTURE_ID = '0e0e0e0e-1111-4222-8333-944455556666';
  const innerLines = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8')
    .split(FIXTURE_ID)
    .join(id)
    .split('a7777777777777777')
    .join(INNER)
    .split('\n')
    .filter(Boolean);
  // A stand-in for claude.exe that answers each message, notes every line it is sent, and stays up until stdin closes.
  const stdinLog = path.join(root, 'stdin.log');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(${JSON.stringify(stdinLog)}, line + '\\n');
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === 'user') {
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
`,
  );
  const sentLines = () => (fs.existsSync(stdinLog) ? fs.readFileSync(stdinLog, 'utf8') : '');
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  // How many lines the chat has written to the stand-in's stdin so far. The stand-in notes each one in its log only
  // once it has read it, which under load can be well after the write (SA-360).
  let written = 0;
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    const write = child.stdin.write;
    child.stdin.write = function (chunk, ...rest) {
      written += String(chunk).split('\n').length - 1;
      return write.call(this, chunk, ...rest);
    };
    return child;
  };
  /** The stand-in's log once it has noted every line the chat has written to it so far. */
  const settledLines = async () => {
    await waitFor(() => sentLines().split('\n').length - 1 >= written, 'the stand-in to note every line it was sent');
    return sentLines();
  };
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  const metaReads = new Map();
  const metaReadsDone = new Map();
  fsp.readFile = function (f, ...rest) {
    const read = realReadFile.call(this, f, ...rest);
    if (typeof f === 'string' && f.endsWith('.meta.json')) {
      const name = path.basename(f);
      metaReads.set(name, (metaReads.get(name) ?? 0) + 1);
      const done = () => metaReadsDone.set(name, (metaReadsDone.get(name) ?? 0) + 1);
      read.then(done, done);
    }
    return read;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.337' };
    // The main session started BG in the background, and BG waits on a nested run of its own.
    writeSession(dir, id, [
      { ...common, isSidechain: false, type: 'user', message: { role: 'user', content: 'Watch the release in the background.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      {
        ...common,
        isSidechain: false,
        type: 'assistant',
        message: {
          id: 'msg_m2',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Watch the release', prompt: 'Watch it.', run_in_background: true } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:51.000Z',
      },
      {
        ...common,
        isSidechain: false,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: 'toolu_bg', type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${BG}` }] },
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: BG, description: 'Watch the release' },
        uuid: 'm3',
        timestamp: '2026-10-05T09:59:52.000Z',
      },
      // And a background shell, for the confirm of its Stop (SA-647).
      {
        ...common,
        isSidechain: false,
        type: 'assistant',
        message: {
          id: 'msg_m4',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_shell', name: 'Bash', input: { command: 'npx serve docs', description: 'Serve the docs', run_in_background: true } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm4',
        timestamp: '2026-10-05T09:59:52.100Z',
      },
      {
        ...common,
        isSidechain: false,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: 'toolu_shell', type: 'tool_result', content: `Command running in background with ID: ${SHELL}.` }] },
        toolUseResult: { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: SHELL },
        uuid: 'm5',
        timestamp: '2026-10-05T09:59:52.200Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(sub, `agent-${BG}.jsonl`),
      [
        { ...common, isSidechain: true, agentId: BG, type: 'user', message: { role: 'user', content: 'Watch it.' }, uuid: 'b1', timestamp: '2026-10-05T09:59:53.000Z' },
        {
          ...common,
          isSidechain: true,
          agentId: BG,
          type: 'assistant',
          message: {
            id: 'msg_b2',
            role: 'assistant',
            model: 'claude-opus-4-1',
            content: [{ type: 'tool_use', id: 'toolu_nested', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Find the token counting', prompt: 'Find it.' } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 3, output_tokens: 5 },
          },
          uuid: 'b2',
          timestamp: '2026-10-05T09:59:54.000Z',
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    fs.writeFileSync(path.join(sub, `agent-${BG}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Watch the release', toolUseId: 'toolu_bg', spawnDepth: 1, requestShape: 'background' }));
    fs.writeFileSync(path.join(sub, `agent-${INNER}.jsonl`), innerLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(
      path.join(sub, `agent-${INNER}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_nested', parentAgentId: BG, spawnDepth: 2 }),
    );
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(dir, `${id}.jsonl`), old, old);
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: repo, startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'idle' };
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    const { vscode } = await activateWithSidebar(state);
    let confirm = async () => undefined;
    const warnings = [];
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), confirm(m, items));
    const regWatcher = () => state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    const liveChanged = () => regWatcher().change.forEach((f) => f());

    // A chat here with the session, and the background run's view beside it.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const main = state.panels[0];
    const handled = main.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(main).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(main).some((m) => m.type === 'sent'), 'the chat started');
    // Its turn ends with a get_usage request the chat writes once the reply is in, so the lines it sends of its own
    // accord are all written before (a) takes what was sent so far (SA-360).
    await waitFor(() => {
      const posts = postsOf.get(main);
      const sent = posts.findIndex((m) => m.type === 'sent');
      return posts.slice(sent).filter((m) => m.type === 'chatState').at(-1)?.busy === false;
    }, 'the first turn to end');
    assert.deepEqual(warnings, [], 'nothing else had the session, so it asked nothing');
    await main.onMessage({ command: 'openSubagent', arg: BG });
    const run = state.panels.at(-1);
    assert.notEqual(run, main);
    /** The run's box and Stop as its page shows them now: its page, then what was posted to it since. */
    const runView = () => {
      const posts = postsOf.get(run);
      const send = posts.filter((m) => m.type === 'runMessageState').at(-1);
      const stop = posts.filter((m) => m.type === 'runStopState').at(-1);
      return {
        send: send ? send.blocked : /id="run-message" data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
        stop: stop ? stop.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
      };
    };
    const ELSEWHERE = /open in another process .* so it can only be messaged or stopped from there\. A message sent from here would start a second copy of it\./;
    await waitFor(() => runView().send === '' && runView().stop === '', 'the box to take a message and Stop to be on');

    // (a) A terminal's Claude Code opens the session too: the subagent runs in that process, so neither works from here.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    liveChanged();
    await waitFor(() => ELSEWHERE.test(runView().send ?? ''), 'the box to say the session is open in another process');
    await waitFor(() => ELSEWHERE.test(runView().stop ?? ''), 'Stop to say the same');
    // A press anyway is refused, its text given back, and nothing reaches this window's chat.
    const before = await settledLines();
    await run.onMessage({ command: 'runMessage', text: 'Also check the docs.' });
    const refused = postsOf.get(run).filter((m) => m.type === 'runMessageState' && m.refused).at(-1);
    assert.ok(refused, 'the press was refused');
    assert.match(refused.blocked, ELSEWHERE);
    assert.equal(refused.text, 'Also check the docs.');
    assert.ok(!postsOf.get(run).some((m) => m.type === 'runMessageSent'), 'nothing was sent');
    state.infos.length = 0;
    await run.onMessage({ command: 'stopSubagent', arg: BG });
    assert.deepEqual(warnings, [], 'no confirm opened');
    assert.ok(state.infos.some((m) => ELSEWHERE.test(m)), `the press says why: ${JSON.stringify(state.infos)}`);
    // A grace period for a write the press might still make; then what was written is compared once the stand-in has it.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await settledLines(), before, 'the chat was sent nothing');

    // (b) That process exits: both come back on.
    fs.rmSync(regFile);
    liveChanged();
    await waitFor(() => runView().send === '' && runView().stop === '', 'the box and Stop to come back on');

    // The confirm's first button, as a stray key presses it, stops nothing (SA-647).
    confirm = async (_m, [, ...buttons]) => (assert.deepEqual(buttons, ['Keep It Running', 'Stop Subagent']), buttons[0]);
    await run.onMessage({ command: 'stopSubagent', arg: BG });
    assert.equal(warnings.length, 1, 'the confirm opened');
    warnings.length = 0;
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(await settledLines(), /stop_task/, 'no stop_task was sent');

    // The same for the background shell's confirm. Its Stop also needs the live scan to see this window's chat.
    const ownFile = path.join(registry, `${spawned[0].pid}.json`);
    fs.writeFileSync(ownFile, JSON.stringify({ ...entry, pid: spawned[0].pid }));
    liveChanged();
    await waitFor(() => postsOf.get(main).some((m) => JSON.stringify(m).includes('stopShell')), "the shell's Stop to show");
    confirm = async (_m, [, ...buttons]) => (assert.deepEqual(buttons, ['Keep It Running', 'Stop Shell']), buttons[0]);
    await main.onMessage({ command: 'stopShell', arg: SHELL });
    assert.deepEqual(warnings, ['Stop the background shell "Serve the docs"?'], 'the confirm opened');
    warnings.length = 0;
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(await settledLines(), /stop_task/, 'no stop_task was sent');
    fs.rmSync(ownFile);
    liveChanged();

    // (c) Stop pressed, and the terminal opens the session while its confirm is up: checked again after it, so no
    // stop_task goes, and the message says why.
    confirm = async (m, items) => {
      fs.writeFileSync(regFile, JSON.stringify(entry));
      liveChanged();
      await waitFor(() => ELSEWHERE.test(runView().stop ?? ''), 'the live scan to see the other process');
      return items.find((i) => i === 'Stop Subagent');
    };
    state.infos.length = 0;
    await run.onMessage({ command: 'stopSubagent', arg: BG });
    assert.equal(warnings.length, 1, 'the confirm opened');
    assert.ok(state.infos.some((m) => ELSEWHERE.test(m)), `the press says why: ${JSON.stringify(state.infos)}`);
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(await settledLines(), /stop_task/, 'no stop_task was sent');
    fs.rmSync(regFile);
    liveChanged();
    await waitFor(() => runView().send === '', 'the box to come back on');

    // A message from the box now goes through this window's chat.
    await run.onMessage({ command: 'runMessage', text: 'Also check the docs.' });
    await waitFor(() => postsOf.get(run).some((m) => m.type === 'runMessageSent'), 'the message to go');
    await waitFor(() => /message-for-subagent/.test(sentLines()) && sentLines().includes(BG), 'the chat to be asked to pass it on');

    // A log whose meta file comes after it: its meta file is read once, not on each of the log's changes, until the
    // meta file itself arrives (SA-302 review).
    const subWatchers = state.watchers.filter((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.equal(subWatchers.length, 2, "the session's tab and the run's tab each watch the subagent logs");
    const metaWatchers = state.watchers.filter((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.meta.json`);
    assert.equal(metaWatchers.length, 1, "only the run's tab watches the meta files");
    const lateLog = path.join(sub, `agent-${LATE}.jsonl`);
    const lateMeta = `agent-${LATE}.meta.json`;
    fs.writeFileSync(lateLog, innerLines.slice(0, 2).join('\n').split(INNER).join(LATE) + '\n');
    for (let i = 0; i < 3; i++) {
      subWatchers.at(-1)[i ? 'change' : 'create'].forEach((f) => f({ fsPath: lateLog }));
      // Each event's read, if it made one, has come back before the next event arrives (SA-360).
      await waitFor(() => (metaReadsDone.get(lateMeta) ?? 0) >= (metaReads.get(lateMeta) ?? 0), 'the meta file read to come back');
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(metaReads.get(lateMeta), 1, 'its missing meta file was read once');
    // Its meta file arrives, naming the run as its parent: read then, and the run's page is drawn again to take it in.
    fs.writeFileSync(path.join(sub, lateMeta), JSON.stringify({ agentType: 'general-purpose', description: 'Late', toolUseId: 'toolu_late', parentAgentId: BG, spawnDepth: 2 }));
    const posts = postsOf.get(run).length;
    const html = run.webview.html;
    metaWatchers[0].create.forEach((f) => f({ fsPath: path.join(sub, lateMeta) }));
    await waitFor(() => (metaReads.get(lateMeta) ?? 0) >= 2, 'its meta file to be read when it arrives');
    await waitFor(() => postsOf.get(run).length > posts || run.webview.html !== html, 'the run view to be drawn again');
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    fsp.readFile = realReadFile;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a terminal's background subagent stays running after a resume's \"didn't finish\" notice while the terminal holds the session, and ends with it (SA-306)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-resume-orphan-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '3d3d3d3d-1111-4222-8333-930655556666';
  const BG = 'a3060000000000011';
  const FIXTURE_ID = '0e0e0e0e-1111-4222-8333-944455556666';
  const ownLines = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8')
    .split(FIXTURE_ID)
    .join(id)
    .split('a7777777777777777')
    .join(BG)
    .split('\n')
    .filter(Boolean);
  // The main log's resume records, as the fixture has them, moved to this session and agent.
  const resume = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'resume-unfinished-notice.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l.split('e3060000-1111-4222-8333-944455556666').join(id).split('a3060000000000001').join(BG)))
    .filter((r) => (r.type === 'queue-operation' && r.timestamp >= '2026-12-05T11:00:04') || r.origin?.kind === 'task-notification')
    .map((r) => ({ ...r, timestamp: r.timestamp.replace('2026-12-05T11:00:04', '2026-10-05T10:00:10') }));
  assert.equal(resume.length, 3, 'its enqueue, dequeue and user record');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    try {
      if (JSON.parse(line).type === 'user') out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    } catch {}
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
    spawned.push(child);
    return child;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.337', isSidechain: false };
    // The terminal started BG in the background and ended its turn; a process that resumed the session since wrote
    // that BG "didn't finish before the previous session ended". BG's own log has not ended.
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Start the sleeper in the background.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_m2',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { subagent_type: 'sleeper', description: 'Sleep a while', prompt: 'go', run_in_background: true } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:51.000Z',
      },
      {
        ...common,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: 'toolu_bg', type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${BG}` }] },
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: BG, description: 'Sleep a while' },
        uuid: 'm3',
        timestamp: '2026-10-05T09:59:52.000Z',
      },
      {
        ...common,
        type: 'assistant',
        message: { id: 'msg_m4', role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'text', text: 'It is running.' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 5 } },
        uuid: 'm4',
        timestamp: '2026-10-05T09:59:53.000Z',
      },
      ...resume,
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `agent-${BG}.jsonl`), ownLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${BG}.meta.json`), JSON.stringify({ agentType: 'sleeper', description: 'Sleep a while', toolUseId: 'toolu_bg', spawnDepth: 1, requestShape: 'background' }));
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(dir, `${id}.jsonl`), old, old);
    // The terminal: this test's own process stands in for it, started before the launch.
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    fs.writeFileSync(regFile, JSON.stringify({ pid: process.pid, sessionId: id, cwd: repo, startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'idle' }));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    const { vscode, last } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), items.find((i) => i === 'Chat Anyway'));
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');

    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const main = state.panels[0];
    // The notice as the page last got it: drawn with the page, then posted on each change.
    const notice = () =>
      postsOf.get(main).filter((m) => m.type === 'liveElsewhere').at(-1)?.html ??
      /<div class="live-elsewhere" id="live-elsewhere" role="status">([\s\S]*?)<\/ul><\/div>/.exec(main.webview.html)?.[1] ??
      '';
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    const row = () => agentsOf(postsOf.get(main).filter((m) => m.type === 'update' && typeof m.side === 'string').at(-1)?.side ?? main.webview.html);
    const RUNNING_ROW = new RegExp(`class="side-row subagent-row running" data-cmd="openSubagent" data-arg="${BG}"`);
    // The Live notice lists it with its step, and its Session details row runs.
    assert.match(notice(), /Live in a terminal · idle/);
    assert.match(notice(), /sleeper &quot;Sleep a while&quot;/, 'the notice lists the agent');
    assert.match(notice(), /Bash: npm test/, "with its step from its own log");
    assert.match(row(), RUNNING_ROW, 'its row runs');

    // Chat Anyway: the warning names it as still running, and the chat starts.
    const handled = main.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(main).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(main).some((m) => m.type === 'sent'), 'the chat started');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /is live in a terminal \(idle\), with 1 subagent still running: sleeper "Sleep a while"/);
    await new Promise((r) => setTimeout(r, 300));
    assert.match(notice(), /sleeper &quot;Sleep a while&quot;/, 'still listed with a chat here');
    assert.match(row(), RUNNING_ROW);

    // Its run's view: Send and Stop say the session is open in another process, not that it has finished.
    await main.onMessage({ command: 'openSubagent', arg: BG });
    const run = state.panels.at(-1);
    assert.notEqual(run, main);
    const runView = () => {
      const posts = postsOf.get(run);
      const send = posts.filter((m) => m.type === 'runMessageState').at(-1);
      const stop = posts.filter((m) => m.type === 'runStopState').at(-1);
      return {
        send: send ? send.blocked : /id="run-message" data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
        stop: stop ? stop.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
      };
    };
    const ELSEWHERE = /open in another process .* so it can only be messaged or stopped from there/;
    const FINISHED = /This subagent has finished/;
    await waitFor(() => ELSEWHERE.test(runView().send ?? '') && ELSEWHERE.test(runView().stop ?? ''), 'Send and Stop to name the other process');
    assert.doesNotMatch(runView().send, FINISHED);
    assert.doesNotMatch(runView().stop, FINISHED);

    // The terminal exits with no word of the agent ending: nothing that predates its launch holds the session, so the
    // notice was right. It leaves the notice, its row stops running, and its run's view says it has finished.
    fs.rmSync(regFile);
    state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry).change.forEach((f) => f());
    await waitFor(() => !card().live, 'the card to stop showing the session live');
    await waitFor(() => !/Sleep a while/.test(notice()), 'the agent to leave the notice');
    await waitFor(() => !RUNNING_ROW.test(row()), 'its row to stop running');
    await waitFor(() => FINISHED.test(runView().send ?? '') && FINISHED.test(runView().stop ?? ''), 'Send and Stop to say it has finished');
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a subagent's card and Session details row show the model and effort its log records: nothing before its first request, then the latest pair", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-model-effort-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '2b2b2b2b-1111-4222-8333-944455556666';
  const AGENT = 'a9999999999999999';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-model-effort.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.340', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Have someone review the prices.' }, uuid: 'm1', timestamp: '2026-10-09T08:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        effort: 'high',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'toolu_me_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Review the price table', prompt: 'Review the price table.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-09T08:59:59.000Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    // Only its prompt so far: no request has run, so nothing says which model it is on.
    fs.writeFileSync(runLog, runLines.slice(0, 1).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', model: 'sonnet', description: 'Review the price table', toolUseId: 'toolu_me_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    fs.writeFileSync(regFile, JSON.stringify({ pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-09T08:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' }));
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { last } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    const cardOf = (html) => {
      const at = html.indexOf('<span class="subagent-desc">Review the price table</span>');
      return at < 0 ? '' : html.slice(html.lastIndexOf('<div class="msg subagent', at), at);
    };
    const page = state.panels[0].webview.html;
    assert.match(cardOf(page), /subagent-pill running/);
    assert.doesNotMatch(cardOf(page), /subagent-model/, "before its first request: nothing, and never meta.json's requested model");
    assert.doesNotMatch(agentsOf(page), /subagent-model|Sonnet/);

    // Its first request: the card is redrawn with the model and effort, and the row shows them too.
    const patches = () => state.panelPosts.filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => b.html));
    const latestCard = () => patches().map(cardOf).filter(Boolean).at(-1) ?? '';
    const sides = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string' && !m.patch).map((m) => agentsOf(m.side));
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    fs.appendFileSync(runLog, runLines.slice(1, 4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('Opus · med'), 'the card to show the model and effort');
    assert.match(
      latestCard(),
      /running<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-5-5, effort medium" title="Model: claude-opus-5-5 · Effort: medium \(its latest request\)">Opus · med<\/span>(<time[^]*?<\/time>)?<button class="subagent-open"/,
    );
    await waitFor(() => sides().some((s) => s.includes('Opus · med')), 'the row to show the model and effort');
    assert.match(sides().at(-1), /<\/span><span class="subagent-model"[^>]*>Opus · med<\/span><span class="side-sub">general-purpose · 1 tool use · /);

    // A later request on another model and effort: the latest pair shows, the earlier one is in the tooltip.
    fs.appendFileSync(runLog, runLines.slice(4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => sides().at(-1).includes('Sonnet · high'), 'the row to follow the change');
    assert.match(sides().at(-1), /title="Model: claude-sonnet-5-5 · Effort: high \(its latest request\)\nEarlier in this run: Opus 5\.5 · med">Sonnet · high</);
    await waitFor(() => latestCard().includes('Sonnet · high'), 'the card to follow the change');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent's Open run tab shows its card's model and effort chip in the header: nothing before its first request, then the latest pair", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-run-model-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const id = '2b2b2b2b-1111-4222-8333-944455556666'; // the fixture run log's session
  const AGENT = 'a9999999999999999';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-model-effort.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.340', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Have someone review the prices.' }, uuid: 'm1', timestamp: '2026-10-09T08:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'toolu_me_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Review the price table', prompt: 'Review the price table.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-09T08:59:59.000Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    // Only its prompt so far: nothing says which model it is on, and meta.json's requested model is never a guess.
    fs.writeFileSync(runLog, runLines.slice(0, 1).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', model: 'sonnet', description: 'Review the price table', toolUseId: 'toolu_me_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const panel = state.panels[0];
    await panel.onMessage({ command: 'openSubagent', arg: AGENT });
    assert.deepEqual(state.infos, []);
    const chipsOf = (html) => /<div class="chips">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    const page = panel.webview.html;
    assert.match(page, /<body class="[^"]*subagent-run/);
    assert.match(chipsOf(page), /<span class="chip agent" title="Agent type">/);
    assert.doesNotMatch(chipsOf(page), /subagent-model|Sonnet/, 'nothing before its first request');

    // Its first request: the header gains the chip its card has, right after the agent type.
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `agent-${AGENT}.jsonl`);
    // A redraw either rebuilds the page (its first tool call adds the tool switch) or posts the header's chips.
    const shownChips = (has) => [chipsOf(panel.webview.html), ...state.panelPosts.filter((m) => m.type === 'update' && typeof m.chips === 'string').map((m) => m.chips)].find((c) => c.includes(has));
    fs.appendFileSync(runLog, runLines.slice(1, 4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => shownChips('Opus · med'), 'the header to show the model and effort');
    assert.match(
      shownChips('Opus · med'),
      /general-purpose<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-5-5, effort medium" title="Model: claude-opus-5-5 · Effort: medium \(its latest request\)">Opus · med<\/span><button class="chip parent"/,
    );

    // A later request on another model and effort: the latest pair shows, the earlier one is in its tooltip.
    fs.appendFileSync(runLog, runLines.slice(4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => shownChips('Sonnet · high'), 'the header to follow the change');
    assert.match(shownChips('Sonnet · high'), /title="Model: claude-sonnet-5-5 · Effort: high \(its latest request\)\nEarlier in this run: Opus 5\.5 · med">Sonnet · high</);
    assert.doesNotMatch(shownChips('Sonnet · high'), /Opus · med</);

    // The session's own tab has no such chip in its header: it is the run's.
    await panel.onMessage({ command: 'openParent' });
    assert.doesNotMatch(chipsOf(panel.webview.html), /subagent-model/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Session details: a run whose log changes before it is tied to its Agent call is drawn in once it is, and rows keep updating under writes that never pause", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-progress-late-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '0e0e0e0e-1111-4222-8333-944455556666';
  const AGENT = 'a7777777777777777';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Find where tokens are counted.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_prog_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Find the token counting', prompt: 'Find where the usage tile counts tokens.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:59.000Z',
      },
    ]);
    // The run's first lines are on disk, but its meta file, which ties it to the Agent call, is not yet.
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    fs.writeFileSync(runLog, runLines.slice(0, 3).join('\n') + '\n');
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    const { last } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    assert.doesNotMatch(agentsOf(state.panels[0].webview.html), /data-agent=/, 'the run is not tied to its call yet');

    // The meta file arrives and the log grows: the change comes from a log the rows do not know, so the page is drawn again.
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_prog_agent' }));
    fs.appendFileSync(runLog, runLines.slice(3, 6).join('\n') + '\n');
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.ok(watcher, "the tab watches the session's subagent logs");
    const uri = { fsPath: runLog, scheme: 'file', path: runLog };
    const sides = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string').map((m) => agentsOf(m.side));
    watcher.change.forEach((f) => f(uri));
    await waitFor(() => sides().some((s) => s.includes(`data-agent="${AGENT}"`) && s.includes('Bash: npm test')), 'the late-linked run to get its row');

    // Writes every 100 ms for 2.5 s, never pausing for the 500 ms debounce: the row still follows, at least every 1.5 s.
    const before = sides().length;
    const seen = [];
    for (let n = 0; n < 25; n++) {
      fs.appendFileSync(
        runLog,
        JSON.stringify({
          parentUuid: null,
          isSidechain: true,
          agentId: AGENT,
          sessionId: id,
          type: 'assistant',
          uuid: `burst-${n}`,
          timestamp: '2026-10-05T10:00:30.000Z',
          message: { id: `msg_burst_${n}`, type: 'message', role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'tool_use', id: `toolu_burst_${n}`, name: 'Grep', input: { pattern: `burst${n}` } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } },
        }) + '\n',
      );
      watcher.change.forEach((f) => f(uri));
      await new Promise((r) => setTimeout(r, 100));
      seen.push(sides().length);
    }
    assert.ok(seen.at(-1) - before >= 1, `the rows were redrawn while the writes went on (redraws seen: ${seen.join(',')})`);
    assert.ok(sides().slice(before).some((s) => /Grep burst\d+/.test(s)), 'a redraw during the writes shows a step from them');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a log that changed is read within 5 s while another session keeps writing, and 1.5 s after the last write otherwise', async (t) => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-busy-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-busy-repo-'));
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const prompt = (content) => ({ type: 'user', message: { content }, cwd: repo, timestamp: '2026-12-01T10:00:00.000Z' });
    writeSession(dir, 'open-aaaa', [prompt('The open one')]);
    writeSession(dir, 'busy-bbbb', [prompt('The busy one')]);
    const none = path.join(projectsDir, 'none');
    const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:open-aaaa' });
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === '*/*.jsonl');
    const append = (id, text) => {
      fs.appendFileSync(path.join(dir, `${id}.jsonl`), text);
      watcher.change.forEach((f) => f());
    };
    const updates = () => JSON.stringify(state.panelPosts.filter((m) => m.type === 'update'));

    // A fake clock for the wait, so a busy machine changes nothing. The file reads it leads to are real: they are waited
    // for with setImmediate and performance.now, which stay real.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const settle = async (done, what) => {
      const start = performance.now();
      while (!done()) {
        assert.ok(performance.now() - start < 10_000, `timed out waiting for ${what}`);
        await new Promise((r) => setImmediate(r));
      }
    };
    const pause = (ms) => {
      const start = performance.now();
      return settle(() => performance.now() - start >= ms, 'the pause');
    };

    // The open session gets a message and the first half of a next line; the other one is then written every 0.5 s.
    const next = JSON.stringify(prompt('The line finished later'));
    append('open-aaaa', JSON.stringify(prompt('Shown while the other writes')) + '\n' + next.slice(0, -40));
    for (let at = 500; at < 5000; at += 500) {
      t.mock.timers.tick(500);
      append('busy-bbbb', JSON.stringify(prompt(`Busy at ${at}`)) + '\n');
    }
    t.mock.timers.tick(499);
    await pause(100);
    assert.ok(!updates().includes('Shown while'), 'not read before the limit');
    t.mock.timers.tick(1);
    await settle(() => updates().includes('Shown while the other writes'), 'the open transcript to show the message at the limit');
    assert.ok(!updates().includes('The line finished'), 'the half-written line is left out');

    // Its second half arrives, with nothing else written: the ordinary wait, and the line is whole.
    await pause(50);
    append('open-aaaa', next.slice(-40) + '\n');
    t.mock.timers.tick(1499);
    await pause(100);
    assert.ok(!updates().includes('The line finished'), 'not read before the ordinary wait is over');
    t.mock.timers.tick(1);
    await settle(() => updates().includes('The line finished later'), 'the finished line');
    assert.deepEqual(state.errors, []);
  } finally {
    t.mock.timers.reset();
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('transcript zoom: Ctrl+wheel steps and the commands reach every open tab, and the level is kept in transcriptZoom', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['zoom-aaaa', 'zoom-bbbb']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: `Question in ${id}` }, cwd: repo, timestamp: ts },
      { type: 'assistant', message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'An answer.' }] }, timestamp: ts },
    ]);
  }
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none, transcriptZoom: 125 },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:zoom-aaaa' });
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:zoom-bbbb' });
    assert.equal(state.panels.length, 2, 'two tabs');
    // The saved level is set before the page draws anything.
    for (const p of state.panels) {
      assert.match(p.webview.html, /<body[^>]*>\n<script nonce="[^"]+">document\.body\.style\.zoom = '1\.25'; document\.body\.style\.setProperty\('--zoom', '1\.25'\);[^<]*<\/script>/);
    }
    const zooms = () => state.panelPosts.filter((m) => m.type === 'zoom');

    // Ctrl+wheel in one tab: one step, sent to both tabs, shown with the badge.
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    assert.deepEqual(zooms(), [
      { type: 'zoom', value: 150, show: true },
      { type: 'zoom', value: 150, show: true },
    ]);
    await state.panels[1].onMessage({ command: 'zoom', step: -1 });
    assert.equal(zooms().at(-1).value, 125);
    // Not a step: ignored.
    await state.panels[0].onMessage({ command: 'zoom', step: 5 });
    assert.equal(zooms().length, 4);

    // The commands, and the limits.
    await state.commands['claudeSessions.zoomOutTranscript']();
    assert.equal(zooms().at(-1).value, 110);
    for (let i = 0; i < 10; i++) await state.commands['claudeSessions.zoomOutTranscript']();
    assert.equal(zooms().at(-1).value, 70, 'stops at 70%');
    for (let i = 0; i < 12; i++) await state.commands['claudeSessions.zoomInTranscript']();
    assert.equal(zooms().at(-1).value, 200, 'stops at 200%');

    // Written once the steps stop, not on every one.
    assert.deepEqual(state.updates ?? [], []);
    await waitFor(() => state.updates?.length, 'the level to be written to the setting');
    assert.deepEqual(state.updates, [['transcriptZoom', 200]]);
    // A tab opened now starts at it.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:zoom-aaaa' });
    assert.match(state.panels[0].webview.html, /document\.body\.style\.zoom = '2'/);

    // Reset: 100%, and the setting goes back to its default rather than holding 100.
    await state.commands['claudeSessions.resetTranscriptZoom']();
    assert.equal(zooms().at(-1).value, 100);
    await waitFor(() => state.updates.length === 2, 'the reset to be written');
    assert.deepEqual(state.updates[1], ['transcriptZoom', undefined]);

    // The page says when it has the keyboard, for the Ctrl+0 keybinding's context.
    const contexts = [];
    state.commands.setContext = (k, v) => contexts.push([k, v]);
    await state.panels[0].onMessage({ command: 'pageFocus', focused: true });
    await state.panels[1].onMessage({ command: 'pageFocus', focused: true });
    await state.panels[0].onMessage({ command: 'pageFocus', focused: false });
    await state.panels[1].onMessage({ command: 'pageFocus', focused: false });
    assert.deepEqual(contexts, [
      ['claudeSessions.transcriptFocus', true],
      ['claudeSessions.transcriptFocus', false],
    ]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Paste as Plain Text: on the message box's right-click menu only, hidden from the palette, and the clipboard's text goes to the active tab (SA-226)", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'package.json'), 'utf8'));
  const cmd = 'claudeSessions.pastePlainText';
  assert.equal(pkg.contributes.commands.find((c) => c.command === cmd)?.title, 'Paste as Plain Text');
  assert.equal(pkg.contributes.menus.commandPalette.find((m) => m.command === cmd)?.when, 'false', 'hidden from the command palette');
  const entries = pkg.contributes.menus['webview/context'].filter((m) => m.command === cmd);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].when, "webviewId == 'claudeSessions.transcript' && webviewSection == 'composer'", 'the transcript\'s message box only');
  assert.match(entries[0].group, /^5_cutcopypaste@/, "beside VS Code's own Cut, Copy and Paste");

  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-paste-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-paste-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['paste-aaaa', 'paste-bbbb']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: `Question in ${id}` }, cwd: repo, timestamp: ts },
      { type: 'assistant', message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'An answer.' }] }, timestamp: ts },
    ]);
  }
  const none = path.join(projectsDir, 'none');
  const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
  try {
    const { vscode } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:paste-aaaa' });
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:paste-bbbb' });
    assert.equal(state.panels.length, 2, 'two tabs');
    // The box, and only the box, names the section the menu entry asks for.
    for (const p of state.panels) {
      assert.match(p.webview.html, /<textarea id="composer-input"[^>]* data-vscode-context="\{&quot;webviewSection&quot;:&quot;composer&quot;\}"/);
      assert.equal(p.webview.html.match(/data-vscode-context=/g).length, 1, 'no other part of the page is the composer section');
    }
    const posts = state.panels.map((p) => {
      const mine = [];
      p.webview.postMessage = async (m) => mine.push(m);
      return mine;
    });
    const pastes = (i) => posts[i].filter((m) => m.type === 'pastePlainText');
    // Excel's cells as text: tabs and line breaks kept as they are.
    const cells = 'a\tb\r\n1\t2';
    let reads = 0;
    vscode.env.clipboard.readText = async () => (reads++, cells);

    // No transcript tab active (the menu can't show then): nothing is read or sent.
    await state.commands[cmd]({ webview: 'claudeSessions.transcript', webviewSection: 'composer' });
    assert.equal(reads, 0);
    assert.deepEqual([pastes(0), pastes(1)], [[], []]);

    // The second tab was right-clicked, so it is the active one: it alone gets the text.
    state.panels[1].active = true;
    await state.commands[cmd]({ webview: 'claudeSessions.transcript', webviewSection: 'composer' });
    assert.deepEqual(pastes(1), [{ type: 'pastePlainText', text: cells }]);
    assert.deepEqual(pastes(0), [], 'the tab not right-clicked gets nothing');

    // An empty clipboard (an image alone, say) sends nothing.
    vscode.env.clipboard.readText = async () => '';
    await state.commands[cmd]({ webview: 'claudeSessions.transcript', webviewSection: 'composer' });
    assert.equal(pastes(1).length, 1);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('pin button: it writes pinTranscriptHeader, which every transcript tab follows, and which pins the header of a page drawn later', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-pin-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-pin-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['pin-a', 'pin-b']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [{ type: 'user', message: { content: `Question ${id}` }, cwd: repo, timestamp: ts }]);
  }
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none, reuseTranscriptTab: false },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
    reportUpdates: true,
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:pin-a' });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:pin-b' });
    assert.equal(state.panels.length, 2);
    const [a, b] = state.panels;
    // Off by default: the button is there, not pressed, and the page isn't pinned.
    assert.match(a.webview.html, /id="pin-header"[^>]*aria-pressed="false"/);
    assert.doesNotMatch(a.webview.html, /header-pinned/);

    // Pressing it in one tab writes the setting (the page has pinned itself), and every tab hears the change.
    await a.onMessage({ command: 'pinHeader', on: true });
    assert.deepEqual(state.updates, [['pinTranscriptHeader', true]]);
    const pinPosts = () => state.panelPosts.filter((m) => m.type === 'pinHeader');
    assert.deepEqual(pinPosts().map((m) => m.value), [true, true], 'both tabs follow');

    // A page drawn from now on starts pinned, with the button pressed.
    await b.onMessage({ command: 'refresh' });
    await waitFor(() => /<body class="[^"]*header-pinned/.test(b.webview.html), 'the page to be drawn pinned');
    assert.match(b.webview.html, /id="pin-header"[^>]*aria-pressed="true"[^>]*><i class="codicon codicon-pinned">/);

    // Unpinning writes it back; anything but true counts as off.
    await b.onMessage({ command: 'pinHeader', on: 'yes' });
    assert.deepEqual(state.updates.at(-1), ['pinTranscriptHeader', false]);
    assert.deepEqual(pinPosts().slice(-2).map((m) => m.value), [false, false]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Session details width: a drag writes transcriptDetailsWidth, which every tab follows and a page drawn later starts at', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-side-width-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-side-width-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['side-a', 'side-b']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [{ type: 'user', message: { content: `Question ${id}` }, cwd: repo, timestamp: ts }]);
  }
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none, reuseTranscriptTab: false },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
    reportUpdates: true,
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:side-a' });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:side-b' });
    const [a, b] = state.panels;
    // The default: 300, and a handle before the panel that a keyboard and a screen reader can reach.
    assert.match(a.webview.html, /document\.body\.dataset\.sideWidth = '300';/);
    assert.match(a.webview.html, /<div class="side-sash" id="side-sash" role="separator" aria-orientation="vertical" aria-controls="side" aria-label="Resize Session details" aria-valuemin="300" aria-valuenow="300" tabindex="0"><\/div>\s*<aside class="side" id="side"/);

    // A drag that ends at 480 writes the setting, to the user settings, and both tabs hear it.
    await a.onMessage({ command: 'sideWidth', value: 480.4 });
    assert.deepEqual(state.updates, [['transcriptDetailsWidth', 480]]);
    assert.deepEqual(state.updateTargets, [1], 'written to the user settings (ConfigurationTarget.Global)');
    const widthPosts = () => state.panelPosts.filter((m) => m.type === 'sideWidth').map((m) => m.value);
    assert.deepEqual(widthPosts(), [480, 480], 'both tabs follow');

    // A page drawn from now on starts at it.
    await b.onMessage({ command: 'refresh' });
    await waitFor(() => /document\.body\.dataset\.sideWidth = '480';/.test(b.webview.html), 'the page to be drawn at 480');
    assert.match(b.webview.html, /aria-valuenow="480"/);

    // Out of range or not a number: kept within 300..2000, or nothing written.
    await a.onMessage({ command: 'sideWidth', value: 5000 });
    assert.deepEqual(state.updates.at(-1), ['transcriptDetailsWidth', 2000]);
    const writes = state.updates.length;
    await a.onMessage({ command: 'sideWidth', value: 'wide' });
    assert.equal(state.updates.length, writes, 'a width that is not a number writes nothing');

    // Back to the default (a double-click) removes the setting rather than writing 300.
    await a.onMessage({ command: 'sideWidth', value: 300 });
    assert.deepEqual(state.updates.at(-1), ['transcriptDetailsWidth', undefined]);
    assert.deepEqual(widthPosts().slice(-2), [300, 300]);

    // A width the workspace sets stays the workspace's.
    state.inspect = { transcriptDetailsWidth: { workspaceValue: 400 } };
    await a.onMessage({ command: 'sideWidth', value: 300 });
    assert.deepEqual(state.updates.at(-1), ['transcriptDetailsWidth', 300]);
    assert.equal(state.updateTargets.at(-1), 2, 'written to the workspace settings (ConfigurationTarget.Workspace)');

    // An edit by hand reaches the open tabs, and one out of range or not a number is drawn within range.
    state.config.transcriptDetailsWidth = 'huge';
    state.changeConfig('transcriptDetailsWidth');
    assert.deepEqual(widthPosts().slice(-2), [300, 300]);
    state.config.transcriptDetailsWidth = 120;
    state.changeConfig('transcriptDetailsWidth');
    assert.deepEqual(widthPosts().slice(-2), [300, 300]);
    state.config.transcriptDetailsWidth = 650;
    state.changeConfig('transcriptDetailsWidth');
    assert.deepEqual(widthPosts().slice(-2), [650, 650]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('transcript zoom: a transcriptZoom edit made while a zoom step waits to be written is kept, and our own write is not taken for one', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-edit-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-edit-repo-'));
  const ts = new Date().toISOString();
  writeSession(path.join(projectsDir, 'C--repo'), 'zoom-edit', [
    { type: 'user', message: { content: 'A question' }, cwd: repo, timestamp: ts },
    { type: 'assistant', message: { id: 'm-zoom-edit', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'An answer.' }] }, timestamp: ts },
  ]);
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
    // Our own writes report a change, as in VS Code.
    reportUpdates: true,
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:zoom-edit' });
    const zooms = () => state.panelPosts.filter((m) => m.type === 'zoom');

    // A step, then an edit by hand before the step's write is due (it waits for the wheel to stop).
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    assert.deepEqual(zooms().at(-1), { type: 'zoom', value: 110, show: true });
    state.config.transcriptZoom = 150;
    state.changeConfig('transcriptZoom');
    assert.deepEqual(zooms().at(-1), { type: 'zoom', value: 150, show: false }, 'the tab follows the edit at once');
    // Well past the write's delay: the waiting write was dropped, so the edit stays.
    await new Promise((r) => setTimeout(r, 900));
    assert.deepEqual(state.updates ?? [], [], 'no write after the edit');
    assert.equal(state.config.transcriptZoom, 150, 'the edit is kept');
    assert.equal(zooms().at(-1).value, 150);

    // A step from there is written as usual, and the change its own write reports does not move the tabs.
    const before = zooms().length;
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    await waitFor(() => state.updates?.length === 1, 'the step to be written');
    assert.deepEqual(state.updates, [['transcriptZoom', 175]]);
    assert.equal(zooms().length, before + 1, 'only the step itself was sent to the tab');

    // A late report of that write, while the next step waits, is not taken for an edit: the next step is still written.
    // The same holds for any report that leaves the setting's value as it was (a Global change under a workspace's own level).
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    state.changeConfig('transcriptZoom');
    assert.equal(zooms().at(-1).value, 200, 'the tab stays at the step');
    await waitFor(() => state.updates.length === 2, 'the next step to be written');
    assert.deepEqual(state.updates[1], ['transcriptZoom', 200]);

    // Once an edit has replaced our write's level, an edit back to that level is an edit too, not a late report.
    state.config.transcriptZoom = 130;
    state.changeConfig('transcriptZoom');
    assert.equal(zooms().at(-1).value, 130, 'the tab follows the edit to 130');
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    assert.equal(zooms().at(-1).value, 150);
    state.config.transcriptZoom = 200;
    state.changeConfig('transcriptZoom');
    assert.deepEqual(zooms().at(-1), { type: 'zoom', value: 200, show: false }, 'the tab follows the edit back to 200');
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(state.updates.length, 2, 'the waiting step to 150 was dropped');
    assert.equal(state.config.transcriptZoom, 200, 'the edit back to 200 is kept');
    assert.equal(zooms().at(-1).value, 200);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("keep-warm from the transcript: the cache tile's and timer's menu, start and stop, the ⌄ entry, the spend cap and window close", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const WARM = 'a1a1a1a1-1111-4222-8333-944455556666';
  const COLD = 'b2b2b2b2-1111-4222-8333-944455556666';
  const session = (id, at) => {
    const ts = new Date(at).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: `Keep-warm test ${id.slice(0, 4)}` }, cwd: repo, uuid: `${id}-1`, timestamp: ts },
      {
        type: 'assistant',
        message: {
          id: `m-${id}`,
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 10, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_1h_input_tokens: 120_000 }, cache_read_input_tokens: 0, output_tokens: 50 },
        },
        cwd: repo,
        uuid: `${id}-2`,
        timestamp: ts,
      },
    ]);
  };
  try {
    fs.mkdirSync(repo);
    session(WARM, Date.now() - 2 * 60_000);
    session(COLD, Date.now() - 3 * 3_600_000);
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
      // A stop note from a window closed long ago, and one from a window that stopped a moment ago (SA-95 review).
      memento: { 'keepWarm.released.old-session.old-window': Date.now() - 3_600_000, 'keepWarm.released.s.recent-window': Date.now() - 1_000 },
    };
    const { vscode } = await activateWithSidebar(state);
    assert.ok(!('keepWarm.released.old-session.old-window' in state.memento), 'a stale stop note is dropped on activation');
    assert.ok('keepWarm.released.s.recent-window' in state.memento, 'a recent one is kept');
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${WARM}` }, [], true);
    const panel = state.panels[0];
    // The tile and the top-bar timer offer it (transcript.js turns them into buttons while the cache is warm).
    assert.match(panel.webview.html, /class="stat cache" data-expires="\d+" data-last="\d+" data-keep-warm="64000"/);
    assert.match(panel.webview.html, /<span class="cache" data-expires="\d+" data-keep-warm="64000"/);
    assert.match(panel.webview.html, /data-cmd="keepWarmStop"[^>]*hidden/);
    assert.doesNotMatch(panel.webview.html, /data-keep-warm-view/, 'not started yet');
    const views = () => state.panelPosts.filter((m) => m.type === 'keepWarm').map((m) => m.view);

    // The tile's click: the four durations, each with its estimate, and the cap in the prompt.
    let asked;
    state.pick = (items, options) => ((asked = { items, options }), items.find((i) => i.label === 'Keep warm for 1 hour'));
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.deepEqual(
      asked.items.map((i) => i.label),
      ['Keep warm for 30 min', 'Keep warm for 1 hour', 'Keep warm for 4 hours', 'Keep warm until I stop', 'Keep warm for a custom time…'],
    );
    assert.equal(asked.options.title, 'Keep Prompt Cache Warm');
    assert.match(asked.options.placeHolder, /Up to \$1\.00 a run/);
    assert.match(asked.items[2].description, /^about \d+ refreshes, \$\d/);
    assert.match(asked.items[1].detail, /^A cold resume would cost \$\d+\.\d+ to write the context again/);
    let v = views().at(-1);
    assert.equal(v.active, true);
    assert.equal(v.state, 'warm');
    assert.equal(v.spent, '$0.00 of $1.00 this run');
    assert.ok(Math.abs(v.until - (Date.now() + 3_600_000)) < 10_000, 'kept warm for an hour');
    assert.ok(v.expiresAt > Date.now(), 'the timer counts down to the expiry');
    // A rebuilt page starts with it.
    await panel.onMessage({ command: 'refresh' });
    await waitFor(() => /data-keep-warm-view="[^"]*&quot;active&quot;:true/.test(panel.webview.html), 'the page to carry the view');
    // The message box judges the cache by the same expiry as the tile, so it never calls a kept-warm cache expired.
    const box = JSON.parse(/data-composer="([^"]*)"/.exec(panel.webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.equal(box.cacheExpires, v.expiresAt);

    // The menu again: Stop comes first. The tile's Stop button stops it too.
    state.pick = (items) => ((asked = { items }), items[0]);
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(asked.items[0].label, '$(debug-stop) Stop keeping warm');
    assert.match(asked.items[0].description, /^kept warm until .+, \$0\.00 of \$1\.00 this run$/);
    v = views().at(-1);
    assert.equal(v.active, false);
    assert.deepEqual(v.note, { text: 'Stopped keeping the cache warm.', tone: 'info' });

    // The ⌄ menu in the transcript ends with a keep-warm entry, which opens the same menu. The spend cap comes from the
    // setting, and each start is a run of its own.
    state.config['keepWarm.spendCapUsd'] = 0.5;
    const picks = [];
    state.pick = (items, options) => {
      picks.push({ items, options });
      return picks.length === 1 ? items.at(-1) : items.find((i) => i.label === 'Keep warm until I stop');
    };
    await panel.onMessage({ command: 'continueInNewSessionWithModel' });
    assert.equal(picks[0].items.at(-1).label, '$(watch) Keep prompt cache warm…');
    assert.equal(picks[1].options.title, 'Keep Prompt Cache Warm');
    assert.match(picks[1].options.placeHolder, /Up to \$0\.50 a run/);
    v = views().at(-1);
    assert.equal(v.active, true);
    assert.equal(v.until, undefined, 'until stopped');
    assert.equal(v.spent, '$0.00 of $0.50 this run');
    await panel.onMessage({ command: 'keepWarmStop' });
    assert.equal(views().at(-1).active, false);
    assert.deepEqual(state.terminals, [], 'nothing was continued');

    // The custom choice asks for hours: the box checks what is typed, and Escape starts nothing.
    const custom = (items) => items.find((i) => i.label === 'Keep warm for a custom time…');
    let box2;
    state.pick = custom;
    state.input = (options) => ((box2 = options), undefined);
    const before = views().length;
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(box2.title, 'Keep Prompt Cache Warm');
    assert.match(box2.prompt, /from 0\.02 \(a minute\) up to 24, such as 1\.5\. \$\d+\.\d+ a refresh, every 50 min, up to the \$0\.50 cap\.$/);
    assert.deepEqual(box2.validateInput('0'), { message: 'Enter a number of hours above 0.', severity: 3 });
    assert.deepEqual(box2.validateInput('25'), { message: 'Enter at most 24 hours. For longer, choose Keep warm until I stop.', severity: 3 });
    assert.equal(box2.validateInput('two').severity, 3);
    assert.equal(box2.validateInput('').severity, 3, 'Enter on an empty box keeps it open');
    assert.match(box2.validateInput('0.0001').message, /at least 1 minute/);
    const hint = box2.validateInput('2.5');
    assert.equal(hint.severity, 1);
    assert.match(hint.message, /^Kept warm until .+: about \d+ refresh/);
    assert.equal(views().length, before, 'Escape started nothing');
    // While a run goes, Escape leaves it running.
    state.pick = (items) => items.find((i) => i.label === 'Keep warm for 30 min');
    await panel.onMessage({ command: 'keepWarmMenu' });
    const running = views().at(-1);
    assert.equal(running.active, true);
    state.pick = custom;
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.deepEqual(views().at(-1), running, 'the 30-minute run is left as it was');
    // A valid entry starts a run of that length, under the same cap.
    state.input = () => '2.5';
    await panel.onMessage({ command: 'keepWarmMenu' });
    v = views().at(-1);
    assert.equal(v.active, true);
    assert.ok(Math.abs(v.until - (Date.now() + 2.5 * 3_600_000)) < 10_000, 'kept warm for two and a half hours');
    assert.equal(v.spent, '$0.00 of $0.50 this run');
    await panel.onMessage({ command: 'keepWarmStop' });
    delete state.input;
    // From the sidebar, the same command offers no keep-warm entry (the sidebar's own entries are SA-71's).
    picks.length = 0;
    state.pick = (items) => (picks.push({ items }), undefined);
    await state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${WARM}` });
    assert.ok(!picks[0].items.some((i) => /Keep prompt cache warm/.test(i.label)));

    // A cold cache: no menu, a message saying a refresh cannot bring it back, and no ⌄ entry.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${COLD}` }, [], true);
    const cold = state.panels[1];
    picks.length = 0;
    await cold.onMessage({ command: 'keepWarmMenu' });
    assert.deepEqual(picks, []);
    assert.match(state.infos.at(-1), /already expired/);
    await cold.onMessage({ command: 'continueInNewSessionWithModel' });
    assert.ok(!picks[0].items.some((i) => /Keep prompt cache warm/.test(i.label)));

    // Window close stops it, and says so.
    state.pick = (items) => items.find((i) => i.label === 'Keep warm for 4 hours');
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(views().at(-1).active, true);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    v = views().at(-1);
    assert.equal(v.active, false);
    assert.match(v.note.text, /the window closed/);
    assert.deepEqual(warnings, []);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keep-warm's refresh moves the message box's cache expiry past the log's, which never sees it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-ping-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = 'e5e5e5e5-1111-4222-8333-944455556666';
  // A stand-in for claude.exe: answers the one user message (the refresh) with a result, and exits when stdin ends.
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
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args }));
    return child;
  };
  try {
    fs.mkdirSync(repo);
    // The last request wrote a 5-minute cache three and a half minutes ago: by the log, it expires in 90 s, and the
    // first refresh is due already (2 minutes before the expiry).
    const at = new Date(Date.now() - 210_000);
    const ts = at.toISOString();
    const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Keep-warm refresh test' }, cwd: repo, uuid: `${ID}-1`, timestamp: ts },
      {
        type: 'assistant',
        message: {
          id: `m-${ID}`,
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 10, cache_creation_input_tokens: 30_000, cache_creation: { ephemeral_5m_input_tokens: 30_000 }, cache_read_input_tokens: 0, output_tokens: 50 },
        },
        cwd: repo,
        uuid: `${ID}-2`,
        timestamp: ts,
      },
    ]);
    // A log written just now has another writer, and keep-warm would skip the refresh.
    fs.utimesSync(log, at, at);
    const logExpires = at.getTime() + 5 * 60_000;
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
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` }, [], true);
    const panel = state.panels[0];
    const box = () =>
      JSON.parse(/data-composer="([^"]*)"/.exec(panel.webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.equal(box().cacheExpires, logExpires, 'before any refresh, the log says when the cache expires');

    const views = () => state.panelPosts.filter((m) => m.type === 'keepWarm').map((m) => m.view);
    state.pick = (items) => items.find((i) => i.label === 'Keep warm for 1 hour');
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(views().at(-1)?.active, true, 'keep-warm started');
    // The refresh runs (after the claim's few seconds) and succeeds: the cache now expires 5 minutes after it.
    await waitFor(() => views().at(-1)?.pings === 1, 'the refresh to run', 30_000);
    const v = views().at(-1);
    assert.equal(v.active, true);
    assert.equal(v.state, 'warm');
    assert.equal(spawned.length, 1, 'one refresh process');
    assert.ok(spawned[0].args.includes('--no-session-persistence'), 'the refresh leaves the log alone');
    assert.ok(v.expiresAt > logExpires + 60_000, `the refresh moved the expiry past the log's: ${v.expiresAt - logExpires} ms`);

    // A page drawn now starts its message box from keep-warm's expiry, not the log's, which the refresh never reached.
    await panel.onMessage({ command: 'refresh' });
    await waitFor(() => /data-keep-warm-view="[^"]*&quot;pings&quot;:1/.test(panel.webview.html), 'the page to carry the view');
    assert.equal(box().cacheExpires, v.expiresAt, "the message box judges the cache by keep-warm's refresh");

    await panel.onMessage({ command: 'keepWarmStop' });
    assert.equal(views().at(-1).active, false);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(warnings, []);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('keep-warm from the sidebar, the command palette and the status bar, with the default duration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-entry-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const WARM = 'c3c3c3c3-1111-4222-8333-944455556666';
  const WARM2 = 'd4d4d4d4-1111-4222-8333-944455556666';
  const COLD = 'e5e5e5e5-1111-4222-8333-944455556666';
  const session = (id, at, title) => {
    const ts = new Date(at).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: title }, cwd: repo, uuid: `${id}-1`, timestamp: ts },
      {
        type: 'assistant',
        message: {
          id: `m-${id}`,
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 10, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_1h_input_tokens: 120_000 }, cache_read_input_tokens: 0, output_tokens: 50 },
        },
        cwd: repo,
        uuid: `${id}-2`,
        timestamp: ts,
      },
      { type: 'ai-title', aiTitle: title },
    ]);
  };
  const contexts = [];
  try {
    fs.mkdirSync(repo);
    session(WARM, Date.now() - 2 * 60_000, 'Warm one');
    session(WARM2, Date.now() - 5 * 60_000, 'Warm two');
    session(COLD, Date.now() - 3 * 3_600_000, 'Cold one');
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none') },
      providers: {},
      commands: { setContext: (k, v) => contexts.push([k, v]) },
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: {},
    };
    const { posted } = await activateWithSidebar(state);
    const cards = () => Object.fromEntries(posted.filter((m) => m.type === 'state').pop().groups.flatMap((g) => g.sessions).map((c) => [c.id.split(':').pop(), c]));
    const bar = () => state.statusBar.find((i) => i.command === 'claudeSessions.stopKeepingSessionsWarm');
    const keptWarmContext = () => contexts.filter(([k]) => k === 'claudeSessions.keepingWarm').pop()?.[1];
    const ctx = (id) => ({ webviewSection: 'session', sessionKey: `claude:${id}`, sessionSource: 'claude' });

    // The cards: a warm session offers keep-warm until a minute and the claim before its expiry; a cold one does not.
    let c = cards();
    assert.equal(c[WARM].canKeepWarm, true);
    assert.ok(Math.abs(c[WARM].keepWarmOfferUntil - (c[WARM].cacheExpires - 64_000)) < 2, 'offered until the lead before the expiry');
    assert.equal(c[WARM].keptWarm, undefined);
    assert.equal(c[COLD].canKeepWarm, undefined);
    assert.ok(bar(), 'a status bar item is made');
    assert.equal(bar().visible, false, 'hidden while nothing is kept warm');

    // The right-click entries are for Claude Code sessions only, and each needs its context key.
    const pkg = JSON.parse(fs.readFileSync(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'package.json'), 'utf8'));
    const menu = (cmd) => pkg.contributes.menus['webview/context'].find((m) => m.command === cmd)?.when ?? '';
    assert.match(menu('claudeSessions.keepWarm'), /sessionSource == 'claude' && sessionCanKeepWarm$/);
    assert.match(menu('claudeSessions.stopKeepWarm'), /sessionSource == 'claude' && sessionKeptWarm$/);
    const palette = (cmd) => pkg.contributes.menus.commandPalette.find((m) => m.command === cmd)?.when;
    assert.equal(palette('claudeSessions.keepWarm'), 'false');
    assert.equal(palette('claudeSessions.stopKeepingSessionsWarm'), 'claudeSessions.keepingWarm');
    assert.equal(palette('claudeSessions.keepSessionWarm'), undefined, 'always in the palette');
    assert.equal(pkg.contributes.configuration.properties['claudeSessions.keepWarm.defaultDuration'].default, '1h');

    // Sidebar right-click, Keep Prompt Cache Warm…: the menu has the default duration (1 hour) selected; Enter starts it.
    let asked;
    state.pick = (items, options) => ((asked = { items, options }), options.activeItems?.[0]);
    await state.commands['claudeSessions.keepWarm'](ctx(WARM));
    assert.equal(asked.options.title, 'Keep Prompt Cache Warm');
    assert.equal(asked.options.activeItems[0].label, 'Keep warm for 1 hour');
    assert.match(asked.options.activeItems[0].description, / · default$/);
    assert.equal(asked.items.filter((i) => / · default$/.test(i.description)).length, 1, 'one default');
    c = cards();
    assert.match(c[WARM].keptWarm.summary, /^until .+ · \$0\.00 of \$1\.00 this run$/);
    assert.equal(c[WARM].keptWarm.state, 'warm');
    assert.equal(c[WARM].canKeepWarm, true, 'the menu stays offered, with Stop first');
    assert.equal(c[WARM].keepWarmOfferUntil, undefined);
    assert.equal(bar().visible, true);
    assert.equal(bar().text, '$(flame) 1 kept warm, $0.00');
    assert.match(bar().tooltip, /Warm one: until .+ · \$0\.00 of \$1\.00 this run/);
    assert.equal(keptWarmContext(), true);

    // Sidebar right-click, Stop Keeping Warm.
    await state.commands['claudeSessions.stopKeepWarm'](ctx(WARM));
    assert.equal(cards()[WARM].keptWarm, undefined);
    assert.equal(bar().visible, false);
    assert.equal(keptWarmContext(), false);

    // Palette, Keep Session's Prompt Cache Warm…: only the warm Claude Code sessions, most recent first; the default
    // duration comes from the setting.
    state.config['keepWarm.defaultDuration'] = '4h';
    const picks = [];
    state.pick = (items, options) => {
      picks.push({ items, options });
      return picks.length === 1 ? items[0] : options.activeItems[0];
    };
    await state.commands['claudeSessions.keepSessionWarm']();
    assert.deepEqual(picks[0].items.map((i) => i.label), ['Warm one', 'Warm two']);
    assert.equal(picks[0].options.title, "Keep Session's Prompt Cache Warm");
    assert.match(picks[0].items[0].description, /^cache \d+m left · /);
    assert.equal(picks[1].options.activeItems[0].label, 'Keep warm for 4 hours');
    assert.ok(cards()[WARM].keptWarm);
    // A setting that is none of the four falls back to 1 hour.
    state.config['keepWarm.defaultDuration'] = 'forever';
    picks.length = 0;
    await state.commands['claudeSessions.keepSessionWarm']();
    assert.match(picks[0].items[0].description, /^kept warm until .+ · \$0\.00 of \$1\.00 this run · /, 'a kept-warm session says so');
    assert.equal(picks[1].items[0].label, '$(debug-stop) Stop keeping warm');
    assert.equal(picks[1].options.activeItems[0].label, 'Keep warm for 1 hour');
    picks.length = 0;
    state.pick = (items, options) => (picks.push({ items, options }), picks.length === 1 ? items.find((i) => i.label === 'Warm two') : options.activeItems[0]);
    await state.commands['claudeSessions.keepSessionWarm']();
    assert.equal(bar().text, '$(flame) 2 kept warm, $0.00');

    // The status bar's click (and the palette's Stop Keeping Sessions Warm): each session with its end and spend, and
    // Stop all. Picking one stops that one.
    assert.equal(bar().command, 'claudeSessions.stopKeepingSessionsWarm');
    state.pick = (items, options) => ((asked = { items, options }), items.find((i) => i.label === '$(debug-stop) Warm two'));
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.equal(asked.options.title, 'Prompt Caches Kept Warm');
    assert.deepEqual(asked.items.map((i) => i.label), ['$(debug-stop) Warm one', '$(debug-stop) Warm two', '$(debug-stop) Stop all']);
    assert.match(asked.items[0].description, /^until .+ · \$0\.00 of \$1\.00 this run$/);
    assert.equal(asked.items[2].description, '2 kept warm, $0.00');
    assert.equal(cards()[WARM2].keptWarm, undefined);
    assert.ok(cards()[WARM].keptWarm);
    assert.equal(bar().text, '$(flame) 1 kept warm, $0.00');
    // With one left, no Stop all; dismissing stops nothing.
    state.pick = (items) => ((asked = { items }), undefined);
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.deepEqual(asked.items.map((i) => i.label), ['$(debug-stop) Warm one']);
    assert.ok(cards()[WARM].keptWarm);
    // Stop all.
    state.pick = (items, options) => (options?.activeItems ? options.activeItems[0] : items.find((i) => i.label === 'Warm two'));
    await state.commands['claudeSessions.keepSessionWarm']();
    state.pick = (items) => items.at(-1);
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.equal(cards()[WARM].keptWarm, undefined);
    assert.equal(cards()[WARM2].keptWarm, undefined);
    assert.equal(bar().visible, false);
    // Nothing kept warm: the list says so.
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.equal(state.infos.at(-1), 'No session is kept warm in this window.');

    // A cold session from the sidebar: no menu, the message instead.
    picks.length = 0;
    state.pick = (items) => (picks.push(items), undefined);
    await state.commands['claudeSessions.keepWarm'](ctx(COLD));
    assert.deepEqual(picks, []);
    assert.match(state.infos.at(-1), /already expired/);
    assert.deepEqual(state.errors, []);
  } finally {
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('window close waits at most 3 s for a keep-warm globalState write that never settles', async () => {
  // SA-100. Only the ping's exit was bounded: a hung write (the stop note other windows read) held window close until
  // VS Code's own shutdown limit. The writes now share the ping's 3 s limit.
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-close-'));
  try {
    const writes = [];
    const state = {
      projectsDir,
      config: { copilotDir: path.join(projectsDir, 'none'), vscodeUserDir: path.join(projectsDir, 'none') },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      // A stale stop note, which activation drops: that keep-warm write never settles.
      memento: { 'keepWarm.released.old-session.old-window': Date.now() - 3_600_000 },
      mementoUpdate: (k) => (writes.push(k), k.startsWith('keepWarm.') ? new Promise(() => {}) : Promise.resolve()),
    };
    await activateWithSidebar(state);
    assert.deepEqual(writes, ['keepWarm.released.old-session.old-window'], 'a keep-warm write is pending');
    const started = Date.now();
    const closed = await Promise.race([
      require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js'))
        .deactivate()
        .then(() => true),
      new Promise((r) => setTimeout(() => r(false), 6_000)),
    ]);
    const took = Date.now() - started;
    assert.ok(closed, 'window close finished despite the hung write');
    assert.ok(took >= 2_500 && took < 4_500, `waited for the write up to the limit (${took} ms)`);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test("The Sessions view's … menu: Settings opens this extension's settings, and Permission Mode for New Chats… writes the user setting new chats start in (SA-208)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-new-chat-mode-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const id = '8d8d8d8d-1111-4222-8333-944455556661';
  const userSettings = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
  try {
    // The one workspace folder's project settings start chats in Accept edits; the user's, in Auto.
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
    fs.writeFileSync(userSettings, JSON.stringify({ permissions: { defaultMode: 'auto' } }));
    const old = new Date(Date.now() - 60_000);
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: 'New chat mode test' }, cwd: repo, uuid: 'ncm-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'ncm-2', timestamp: old.toISOString() },
    ]);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), chatPermissionMode: 'plan' },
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
    vscode.workspace.workspaceFolders = [folder(repo)];

    // Settings opens the Settings editor on this extension's settings, by the id package.json gives it.
    const opened = [];
    state.commands['workbench.action.openSettings'] = (query) => opened.push(query);
    await state.commands['claudeSessions.openSettings']();
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.deepEqual(opened, [`@ext:${pkg.publisher}.${pkg.name}`]);

    // The picker: Claude Code's settings first, saying what the folder's settings give, then the five modes, with
    // the setting's mode marked and active, so Enter keeps it.
    let shown;
    const choose = async (label) => {
      state.pick = (items, options) => ((shown = { items, options }), label && items.find((i) => i.label === label));
      await state.commands['claudeSessions.chooseNewChatPermissionMode']();
    };
    await choose('Auto');
    assert.deepEqual(
      shown.items.map((i) => [i.label, i.description]),
      [
        ["Claude Code's settings", undefined],
        ['Ask me', undefined],
        ['Accept edits', undefined],
        ['Plan', 'current'],
        ['Auto', undefined],
        ['Decline prompts', undefined],
      ],
    );
    assert.equal(shown.items[0].detail, "Accept edits, from the project's .claude/settings.json");
    assert.equal(shown.options.title, 'Permission Mode for New Chats');
    assert.deepEqual(shown.options.activeItems.map((i) => i.label), ['Plan']);
    // The pick is written to the user settings.
    assert.deepEqual(state.updates, [['chatPermissionMode', 'auto']]);
    assert.deepEqual(state.updateTargets, [vscode.ConfigurationTarget.Global]);
    assert.equal(state.config.chatPermissionMode, 'auto');

    // A transcript opened now starts its chat in the mode picked.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    assert.equal(/&quot;chat&quot;:\{&quot;mode&quot;:&quot;(\w+)&quot;/.exec(state.panels[0].webview.html)?.[1], 'auto');

    // Dismissed, nothing is written.
    await choose(undefined);
    assert.deepEqual(shown.options.activeItems.map((i) => i.label), ['Auto']);
    assert.equal(state.updates.length, 1);

    // Claude Code's settings removes the setting, its default. With no single workspace folder, the detail is the
    // user's settings, and says a project may set another.
    vscode.workspace.workspaceFolders = [];
    await choose("Claude Code's settings");
    assert.equal(shown.items[0].detail, "Auto, from your ~/.claude/settings.json; a project's own .claude settings can set another");
    assert.deepEqual(state.updates.at(-1), ['chatPermissionMode', undefined]);
    assert.ok(!('chatPermissionMode' in state.config));
    await choose(undefined);
    assert.deepEqual(shown.items.filter((i) => i.description === 'current').map((i) => i.label), ["Claude Code's settings"]);
    // With nothing set, an earlier version's registered default (Ask me, as after Restart Extensions) is not the
    // current row: a new chat ignores it too, and follows Claude Code's settings (SA-207).
    state.registeredDefaults = { chatPermissionMode: 'ask' };
    await choose(undefined);
    assert.deepEqual(shown.items.filter((i) => i.description === 'current').map((i) => i.label), ["Claude Code's settings"]);
    assert.deepEqual(shown.options.activeItems.map((i) => i.label), ["Claude Code's settings"]);
    assert.deepEqual(state.infos, []);

    // A workspace's own value still wins in this window: the pick is saved, and the user is told.
    state.inspect = { chatPermissionMode: { workspaceValue: 'deny' } };
    await choose('Accept edits');
    assert.deepEqual(state.updates.at(-1), ['chatPermissionMode', 'acceptEdits']);
    assert.equal(state.infos.length, 1);
    assert.match(state.infos[0], /this workspace's own claudeSessions\.chatPermissionMode \(deny\) still applies/);
    // The workspace's value is the one a new chat here starts in, so it is the row marked current.
    await choose(undefined);
    assert.deepEqual(shown.items.filter((i) => i.description === 'current').map((i) => i.label), ['Decline prompts']);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(userSettings, { force: true });
    await stopStandInsAndRemove(root);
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
    await waitFor(() => fs.readFileSync(log, 'utf8').includes('And a second one'), 'the second prompt in the log');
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

test('a Copilot CLI session shows its estimated cost on the card and in the header, with no keep-warm or handoff nudge (SA-340)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-usage-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    // The usage fixture, moved so its last request was a minute ago and its prompt cache is still warm.
    const base = Date.parse('2026-11-20T10:01:20.000Z');
    const shift = Date.now() - 60 * 1000 - base;
    const text = fs
      .readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-usage', 'records.jsonl'), 'utf8')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (t) => new Date(Date.parse(t) + shift).toISOString())
      .replace(/\/work\/demo/g, root.replace(/\\/g, '/'));
    const id = '5c0a1e2f-3b4d-4e6f-8a9b-0c1d2e3f4a5b';
    fs.mkdirSync(path.join(copilotDir, 'session-state', id), { recursive: true });
    fs.writeFileSync(path.join(copilotDir, 'session-state', id, 'events.jsonl'), text);
    const state = { projectsDir, config: { copilotDir, vscodeUserDir: path.join(root, 'none') }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { last } = await activateWithSidebar(state);
    const card = last('state').groups.flatMap((g) => g.sessions).find((c) => c.source === 'copilot-cli');
    assert.ok(card, 'the Copilot CLI session is listed');
    assert.ok(Math.abs(card.cost - 0.00485475) < 1e-12);
    assert.ok(card.cacheExpires > Date.now(), 'the card knows the cache is warm');
    assert.equal(card.canKeepWarm, undefined, 'no keep-warm for Copilot CLI');

    await state.commands['claudeSessions.openTranscript']({ sessionKey: card.id });
    const html = state.panels.at(-1).webview.html;
    assert.match(html, /Estimated cost/);
    assert.match(html, /0\.49 AI credits · 5 requests · 2 premium requests/);
    assert.match(html, /Not split by type/);
    assert.match(html, /this is not your bill/);
    assert.doesNotMatch(html, /Cost at API prices|Cost at Claude API prices/);
    assert.match(html, /30-minute cache/);
    assert.doesNotMatch(html, /data-keep-warm=/);
    // The per-prompt chip on the second prompt: the main agent's three requests only.
    assert.match(html, /class="turn-chip" title="Answering this prompt: 3 requests[^"]*Estimated from the AI credits Copilot CLI logged/);
    // The message box takes no handoff hint from a Copilot CLI session's context or cache.
    const attr = html.match(/data-composer="([^"]*)"/)[1];
    const box = JSON.parse(attr.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.equal(box.cacheExpires, 0);
    assert.equal(box.contextTokens, 0);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/**
 * SA-449: a temp folder with an agent vault (items/ and PROTOCOL.md), a Copilot CLI session for the terminal paths, one
 * for Chat here, and a Claude Code session; the extension's global storage is `storageName` under it, so a test can give
 * the config file's path a character a shell acts on.
 */
function vaultFlagFixture(prefix, storageName) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(root, 'repo');
  const copilotDir = path.join(root, 'copilot');
  const projectsDir = path.join(root, 'claude');
  const vault = path.join(root, 'vault');
  const storage = path.join(root, storageName);
  const tmp = path.join(root, 'tmp');
  const ID = 'c449c449-1111-4222-8333-944455556666';
  const CHAT_ID = 'c449c449-2222-4333-8444-a55566667777';
  const CLAUDE_ID = 'aaaa-4490';
  fs.mkdirSync(repo);
  fs.mkdirSync(tmp);
  fs.mkdirSync(path.join(vault, 'items'), { recursive: true });
  fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
  const t0 = new Date(Date.now() - 600_000).toISOString();
  for (const id of [ID, CHAT_ID]) {
    const dir = path.join(copilotDir, 'session-state', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${id}\ncwd: ${repo}\nsummary: "Copilot vault flag ${id.slice(-4)}"\n`);
    const file = path.join(dir, 'events.jsonl');
    fs.writeFileSync(
      file,
      [
        { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', context: { cwd: repo } }, id: 'e-1', timestamp: t0 },
        { type: 'user.message', data: { content: 'Start the vault flag check' }, id: 'e-2', timestamp: t0 },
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
    globalStorage: storage,
    memento: {},
    config: {
      copilotDir,
      vscodeUserDir: path.join(root, 'none'),
      copilotCommand: 'copilot',
      claudeCommand: 'claude',
      'agentVault.folder': vault,
      'agentVault.giveToSessions': true,
    },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
  };
  // The config file SessionsAI wrote, once there is one.
  const configFile = () => {
    const dir = path.join(storage, 'mcp');
    const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^agent-vault-[0-9a-f]{12}\.json$/.test(n)) : [];
    return names.length === 1 ? path.join(dir, names[0]) : undefined;
  };
  return { root, repo, storage, tmp, ID, CHAT_ID, CLAUDE_ID, state, configFile };
}

/** Points os.tmpdir() at `dir` (Continue in Copilot CLI and Send write their files there); returns the undo. */
function useTmpDir(dir) {
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
  };
}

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
  // As stat answers for a file in Microsoft\WindowsApps.
  const alias = path.join(f.root, 'WindowsApps', 'demo-shell');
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
    // The command typed is the one that was checked, also when the setting changes before the line is typed.
    for (const start of [send('copilot-cli', text), cont('copilot-cli')]) {
      let reads = 0;
      Object.defineProperty(state.config, 'copilotCommand', { configurable: true, enumerable: true, get: () => (reads++ ? copilot : good) });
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

test('SA-437: a session on an item\'s branch gets its tag on the row, its chip and HANDOFF in the transcript, and a row in the item panel; with no folder, none of it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-links-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const bundle = path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic linked thing', status: 'in_progress', assignee: 'ext-worker@synthetic-branch' });
    await svc.addComment('DEMO-1', 'HANDOFF\nState: synthetic handoff', 'ext-worker@synthetic-branch');
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const cwd = path.join(root, 'demo');
    fs.mkdirSync(cwd, { recursive: true });
    writeSession(path.join(projectsDir, 'C--work-demo'), 'link-0001', [
      { type: 'user', message: { content: 'Build the synthetic thing' }, cwd, gitBranch: 'synthetic-branch', timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    writeSession(path.join(projectsDir, 'C--work-demo'), 'link-0002', [
      { type: 'user', message: { content: 'Something else' }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:00.000Z' },
    ]);
    const card = (posted, id) => posted.filter((m) => m.type === 'state' && m.loaded).pop()?.groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);

    // No folder: no tag, and the vault is never opened for the rows.
    {
      const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
      const { posted } = await activateWithSidebar(state);
      await new Promise((r) => setTimeout(r, 200));
      const c = card(posted, 'link-0001');
      assert.ok(c, 'the session is listed');
      assert.ok(!('vault' in c) && !('vaultRuns' in c), `a tag with no folder: ${JSON.stringify(c.vault)}`);
      await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:link-0001' });
      await waitFor(() => /class="chips"/.test(state.panels[0]?.webview.html ?? ''), 'the transcript');
      assert.doesNotMatch(state.panels[0].webview.html, /chip vault|data-section="vaultItems"/);
      assert.deepEqual(state.errors, []);
      await require(bundle).deactivate();
    }

    // With the folder: the row's tag, once the vault has opened after the first post.
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { vscode, posted, send } = await activateWithSidebar(state);
    await waitFor(() => card(posted, 'link-0001')?.vault, 'the row\'s vault tag', 15000);
    assert.deepEqual(card(posted, 'link-0001').vault, { key: 'DEMO-1', status: 'in_progress', summary: 'Synthetic linked thing', more: 0 });
    assert.ok(!card(posted, 'link-0002').vault, 'a session on main got a tag');
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes;
    assert.match(manifest.menus['webview/context'].find((m) => m.command === 'claudeSessions.openSessionVaultItem')?.when ?? '', /sessionVaultItems/);

    // The tag opens the item's panel, through the extension's own list.
    send({ type: 'run', command: 'openVaultItem', id: 'claude:link-0001' });
    await waitFor(() => state.panels.some((p) => /data-key="DEMO-1"/.test(p.webview.html)), 'the item panel');
    const itemPanel = state.panels.find((p) => /data-key="DEMO-1"/.test(p.webview.html));
    await itemPanel.onMessage({ type: 'ready' });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'state' && m.state.kind === 'open' && m.state.model.sessions?.length), 'the Sessions section');
    const model = state.panelPosts.filter((m) => m.type === 'state' && m.state.kind === 'open').pop().state.model;
    assert.deepEqual(model.sessions.map((r) => [r.sessionKey, r.tag, r.role]), [['claude:link-0001', 'on its branch', 'owned']]);

    // The transcript: the chip and the HANDOFF; its row opens the session's transcript.
    await itemPanel.onMessage({ type: 'openSession', i: 0 });
    await waitFor(() => state.panels.some((p) => /chip vault s-in_progress/.test(p.webview.html)), 'the transcript chip');
    const html = state.panels.find((p) => /chip vault s-in_progress/.test(p.webview.html)).webview.html;
    assert.match(html, /data-cmd="openVaultItem" data-arg="0"/);
    assert.match(html, /data-section="vaultItems"/);
    assert.match(html, /State: synthetic handoff/);

    // A link in that HANDOFF opens by the item panel's rule (SA-641).
    const transcript = state.panels.find((p) => /chip vault s-in_progress/.test(p.webview.html));
    const external = [];
    const warnings = [];
    vscode.env.openExternal = async (u) => void external.push(u.fsPath);
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);
    await transcript.onMessage({ command: 'openVaultHref', arg: 'vscode://settings/editor.fontSize' });
    assert.deepEqual([external, warnings.length], [[], 1], 'a vscode: link in the HANDOFF was not refused');
    await transcript.onMessage({ command: 'openVaultHref', arg: 'https://example.com/handoff' });
    assert.deepEqual([external, warnings.length], [['https://example.com/handoff'], 1]);
    assert.deepEqual(state.errors, []);
    await require(bundle).deactivate();
  } finally {
    await svc.stopWatching().catch(() => undefined);
    // SA-464: the window closes however the test ended, so no watcher outlives it; the folder goes once the vault lets go.
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test('SA-461: vault:KEY in the Search Sessions quick pick lists the sidebar\'s sessions, each marked worked on or touched; with no folder, none', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-pick-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const bundle = path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic linked thing', status: 'in_progress', assignee: 'ext-worker@synthetic-branch' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const cwd = path.join(root, 'demo');
    fs.mkdirSync(cwd, { recursive: true });
    const dir = path.join(projectsDir, 'C--work-demo');
    writeSession(dir, 'pick-0001', [
      { type: 'user', message: { content: 'Build the synthetic thing' }, cwd, gitBranch: 'synthetic-branch', timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    // A reviewer's session on main that only commented on the item.
    writeSession(dir, 'pick-0002', [
      { type: 'user', message: { content: 'Review the synthetic thing' }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:00.000Z' },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_pick_1', name: 'mcp__agent-vault__vault_add_comment', input: { key: 'DEMO-1', author: 'reviewer', body: 'A synthetic review' } }] }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:01.000Z' },
      { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_pick_1', type: 'tool_result', content: '{}' }] }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:02.000Z' },
    ]);
    writeSession(dir, 'pick-0003', [
      { type: 'user', message: { content: 'Review something else' }, cwd, gitBranch: 'elsewhere', timestamp: '2026-11-19T07:00:00.000Z' },
    ]);
    const card = (posted, id) => posted.filter((m) => m.type === 'state' && m.loaded).pop()?.groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    /** Opens Search Sessions, types each query in turn, and gives back the rows each one leaves: [title, description]. */
    const search = async (state, ...queries) => {
      const results = [];
      state.pick = () => {
        const qp = state.quickPicks.at(-1);
        for (const q of queries) {
          qp.type(q);
          results.push(qp.items.map((p) => [p.label, p.description]));
        }
        return undefined;
      };
      await state.commands['claudeSessions.search']();
      await waitFor(() => results.length === queries.length, 'the quick pick');
      return { placeholder: state.quickPicks.at(-1).placeholder, results };
    };

    // No folder: vault:DEMO-1 matches nothing, -vault:DEMO-1 everything, as in the sidebar.
    {
      const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
      const { posted } = await activateWithSidebar(state);
      await waitFor(() => card(posted, 'pick-0003'), 'the sessions');
      const { placeholder, results } = await search(state, 'vault:DEMO-1', '-vault:DEMO-1');
      assert.match(placeholder, /vault:SA-12/);
      assert.deepEqual(results[0], []);
      assert.equal(results[1].length, 3);
      assert.deepEqual(state.errors, []);
      await require(bundle).deactivate();
    }

    // With the folder and the sidebar holding the vault: the worker's session, marked worked on, and the reviewer's, marked touched.
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { posted } = await activateWithSidebar(state);
    await waitFor(() => card(posted, 'pick-0001')?.vault, 'the row\'s vault tag', 15000);
    const { results } = await search(state, 'vault:demo-1', 'vault:DEMO-1 review', '');
    const [all, review, cleared] = results;
    assert.deepEqual(all.map(([label]) => label).sort(), ['Build the synthetic thing', 'Review the synthetic thing']);
    const [, touched] = all.find(([label]) => label.startsWith('Review'));
    const [, owned] = all.find(([label]) => label.startsWith('Build'));
    assert.match(touched, /^\$\(eye\) touched DEMO-1 · /);
    assert.match(owned, /^\$\(tasklist\) worked on DEMO-1 · /);
    assert.doesNotMatch(owned, /touched|eye/);
    assert.deepEqual(review.map(([label]) => label), ['Review the synthetic thing'], 'with a word as well, only the sessions both hold for');
    assert.equal(cleared.length, 3, 'an empty box lists every session again');
    assert.ok(cleared.every(([, d]) => !/touched/.test(d)), 'with the box cleared, no mark');
    assert.deepEqual(state.errors, []);
    await require(bundle).deactivate();
  } finally {
    await svc.stopWatching().catch(() => undefined);
    // SA-464: the window closes however the test ended, so no watcher outlives it; the folder goes once the vault lets go.
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test("SA-528: what a session's right-click menu opens gives the sidebar the keyboard back when it is given up or stays there, and from anywhere else asks for nothing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-menu-keyboard-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const id = 'f6f6f6f6-1111-4222-8333-944455556666';
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    for (const summary of ['One synthetic thing', 'Another synthetic thing']) {
      await svc.createItem({ project: 'DEMO', summary, status: 'in_progress', assignee: 'ext-worker@synthetic-branch' });
    }
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const cwd = path.join(root, 'repo');
    fs.mkdirSync(cwd);
    const common = { cwd, gitBranch: 'synthetic-branch', timestamp: new Date(Date.now() - 2 * 60_000).toISOString() };
    const usage = { input_tokens: 10, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_1h_input_tokens: 120_000 }, cache_read_input_tokens: 0, output_tokens: 50 };
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { ...common, type: 'user', message: { content: 'Build the synthetic thing' }, uuid: 'm-1' },
      { ...common, type: 'assistant', message: { id: 'm-a', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Done.' }], usage }, uuid: 'm-2' },
    ]);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    // This test's own process stands in for a terminal's Claude Code with the session open.
    fs.mkdirSync(registry);
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, cwd, startedAt: Date.now() - 60_000, kind: 'interactive', entrypoint: 'cli', status: 'idle' }));

    const steps = [];
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [], memento: {},
    };
    let written;
    state.commands.setContext = (key, on) => void (key === 'claudeSessions.sessionRowPicker' && steps.push(on ? 'on' : 'off'));
    state.commands['claudeSessions.list.focus'] = () => void steps.push(fs.statSync(log).size === written ? 'keyboard' : 'keyboard, after the write');
    const { vscode, last, send } = await activateWithSidebar(state);
    assert.deepEqual(steps, ['off'], 'off when the extension starts');
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.vault?.more === 1 && card().live, "the card's two items and its live tag", 15_000);

    let answers = [];
    const next = (kind) => (items, options) => {
      steps.push(kind);
      const answer = answers.shift();
      return typeof answer === 'function' ? answer(items, options) : answer;
    };
    state.pick = next('picker');
    state.input = next('box');
    vscode.window.showWarningMessage = async (m, options, ...buttons) => (options?.modal ? next('question')(buttons) : undefined);
    const row = (label) => (items) => items.find((i) => i.label?.includes(label)) ?? assert.fail(`no "${label}" in ${items.map((i) => i.label)}`);
    const first = (items) => items[0];

    /** Runs `command` on the session from `webview`'s menu (or with none), and says what happened. */
    const run = async (command, webview, given) => {
      steps.length = 0;
      answers = [...given];
      written = fs.statSync(log).size;
      // As the page says when its menu opens.
      send({ type: 'keyboard', on: false, menu: true });
      await state.commands[`claudeSessions.${command}`]({ webviewSection: 'session', sessionKey: `claude:${id}`, sessionSource: 'claude', ...(webview ? { webview } : {}) });
      assert.deepEqual(answers, [], `${command}: every answer was asked for`);
      // A session whose terminal is open is only shown again, with no question.
      state.terminals.splice(0).forEach((x) => x.terminal.dispose());
      return [...steps];
    };
    const picker = ['on', 'picker', 'off'];
    const box = ['on', 'box', 'off'];
    const cases = [
      ['rename', 'given up', [undefined], box],
      ['rename', 'saved', ['A new name'], [...box, 'keyboard']],
      ['keepWarm', 'given up', [undefined], picker],
      ['keepWarm', 'custom hours given up', [row('custom time'), undefined], [...picker, ...box]],
      ['keepWarm', 'custom hours', [row('custom time'), '1.5'], [...picker, ...box, 'keyboard']],
      ['keepWarm', 'started', [row('Keep warm for 1 hour')], [...picker, 'keyboard']],
      ['keepWarm', 'stopped', [row('Stop keeping')], [...picker, 'keyboard']],
      ['continueInNewSessionWithModel', 'given up', [undefined], picker],
      ['continueInNewSessionWithModel', 'given up at the model', [row('CLI'), undefined], [...picker, ...picker]],
      ['continueInNewSessionWithModel', "another model's name given up", [row('CLI'), row('Other model'), undefined], [...picker, ...picker, ...box]],
      ['continueInNewSessionWithModel', 'given up at the effort', [row('CLI'), row('Sonnet'), undefined], [...picker, ...picker, ...picker]],
      ['continueInNewSessionWithModel', "an agent's name given up, then the agent", [row('CLI'), row('Sonnet'), row('Low'), row('Enter an agent name'), undefined, undefined], [...picker, ...picker, ...picker, ...picker, ...box, ...picker]],
      ['continueInNewSessionWithModel', 'gone ahead', [row('CLI'), row('Sonnet'), row('Low'), row('Default')], [...picker, ...picker, ...picker, ...picker]],
      ['openSessionVaultItem', 'given up', [undefined], picker],
      ['openSessionVaultItem', 'chosen', [first], picker],
      ['resume', 'given up', [undefined], ['question', 'keyboard']],
      // The first button does nothing, as a stray key presses it (SA-647).
      ['resume', 'given up by the first button', [first], ['question', 'keyboard']],
      ['resume', 'gone ahead', [(buttons) => buttons.find((b) => b === 'Resume Anyway')], ['question']],
      ['openInClaudeCode', 'given up', [undefined], ['question', 'keyboard']],
    ];
    for (const [command, what, given, expected] of cases) {
      assert.deepEqual(await run(command, 'claudeSessions.list', given), expected, `${command}, ${what}, from the sidebar's menu`);
    }
    // From the card's own buttons and Ctrl+Enter (SA-542), which the page asks for while it has the keyboard.
    const click = async (command, given, expected, what) => {
      steps.length = 0;
      answers = [...given];
      send({ type: 'keyboard', on: true });
      send({ type: 'run', command, id: `claude:${id}` });
      await waitFor(() => steps.length >= expected.length, `${command}, ${what}, from the card: ${expected.join(', ')}`);
      await new Promise((res) => setTimeout(res, 100));
      assert.deepEqual(steps, expected, `${command}, ${what}, from the card`);
      assert.deepEqual(answers, []);
      state.terminals.splice(0).forEach((x) => x.terminal.dispose());
    };
    await click('pickVaultItem', [undefined], picker, 'given up');
    await click('pickVaultItem', [first], picker, 'chosen');
    await click('resume', [undefined], ['question', 'keyboard'], 'given up');
    await click('resume', [first], ['question', 'keyboard'], 'given up by the first button');
    await click('resume', [(buttons) => buttons.find((b) => b === 'Resume Anyway')], ['question'], 'gone ahead');
    await click('openInClaudeCode', [undefined], ['question', 'keyboard'], 'given up');
    // As a transcript's menu runs them, with no sidebar: only what is asked, as before.
    for (const [command, what, given, expected] of cases) {
      const asked = expected.filter((s) => ['picker', 'box', 'question'].includes(s));
      const named = given.map((g) => (g === 'A new name' ? 'Another name' : g));
      assert.deepEqual(await run(command, command === 'rename' ? 'claudeSessions.transcript' : undefined, named), asked, `${command}, ${what}, from elsewhere`);
    }
    // From the palette, which asks for the session first.
    steps.length = 0;
    answers = [first, undefined];
    await state.commands['claudeSessions.rename']();
    assert.deepEqual(steps, ['picker', 'box']);

    // The system's folder dialog, the only way with no folder open and the session's own gone.
    fs.rmSync(cwd, { recursive: true });
    let dialogs = 0;
    vscode.window.showOpenDialog = async () => void dialogs++;
    assert.deepEqual(await run('continueInNewSessionWithModel', 'claudeSessions.list', [row('Chat here')]), [...picker, 'keyboard'], 'the folder dialog given up');
    assert.equal(dialogs, 1);
    await click('continueInNewSession', [], ['keyboard'], 'the folder dialog given up');
    assert.equal(dialogs, 2);
    assert.deepEqual(state.errors, []);

    steps.length = 0;
    await deactivateBundle();
    assert.deepEqual(steps, ['off'], 'off when the extension stops');
  } finally {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    await svc.stopWatching().catch(() => undefined);
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

/**
 * SA-604: a repo with a worker's worktree that Start a Worker made in a terminal, a session logged in it, and one in a
 * worktree made by hand; then the window closed and opened again, with only its globalState left. `body` gets the ways to
 * start Claude Code in each session's folder. The settings files are in no commit.
 */
async function withContinuedWorker(storageName, body) {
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
    await activateWithSidebar(state);
    await state.commands['claudeSessions.vault.startWorker']('DEMO-1');
    const [rec] = state.memento['agentVault.workerWorktrees'] ?? [];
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
 * The six ways to start `session` (Claude Code's, or the four Copilot CLI's have too), given its tab: a message in `says`,
 * and `endless` for one that waits for its process, which never answers it. `target` is Send's, `uuid` Rewind's prompt.
 */
function sessionStarts(state, session, target, uuid) {
  return {
    'Chat here': { says: 'in chat', go: (panel, text) => panel.onMessage({ command: 'chatSend', text }) },
    'Remote Control': { go: (panel) => panel.onMessage({ command: 'chatRemote', on: true }) },
    Rewind: { endless: true, go: (panel) => panel.onMessage({ command: 'chatRewind', uuid, prompt: 'A session', images: [] }) },
    Resume: { terminal: true, go: () => state.commands['claudeSessions.resume'](session) },
    Send: { terminal: true, says: 'to a terminal', go: (_, text) => state.commands['claudeSessions.sendMessage'](session, text, target, 'same', false) },
    'Continue in terminal': { terminal: true, go: (panel) => panel.onMessage({ command: 'chatToTerminal' }) },
  };
}

/** Every place `text` ended up, sent by a start (`says`) that returned `result`: just one, or it was lost or doubled. */
function messagePlaces({ says }, text, result, { chats, terminals, copied, posts }) {
  return [
    ...chats.filter((c) => c.wrote.includes(text)).map(() => 'chat'),
    ...terminals.filter((t) => t.shellArgs?.includes(text) || t.sent?.includes(text)).map(() => 'terminal'),
    ...copied.filter((c) => c === text).map(() => 'clipboard'),
    ...(says === 'in chat' && posts.some((m) => m.type === 'sendFailed' || (m.type === 'chatRestore' && m.text.includes(text))) ? ['its box'] : []),
    ...(says === 'to a terminal' && result === false ? ['its box'] : []),
  ];
}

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
      if (file !== 'git' || !(args.includes('index.lock') || args.includes('ls-files'))) {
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
      cp.execFile = (file, ...rest) => (file === 'git' ? void held.push(() => realExecFile(file, ...rest)) : realExecFile(file, ...rest));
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

// ---------- Two vaults that both have the item's key (SA-556) ----------

/** SA-556: a repo, and two real agent vaults with an item DEMO-1 each, `one` set as the folder. `set` sets another. */
async function withTwoVaults(body) {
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
          await waitFor(() => (when === 'reply' ? gates.reply.held === 1 : posts.findLast((m) => m.type === 'chatState')?.busy === false), `${pair}: the chat to be ready`);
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
