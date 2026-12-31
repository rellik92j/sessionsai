// What the activation*.test.js files share: the bundled extension (dist/extension.js) loaded against a fake VS Code API,
// and the fixtures and waits their tests use. Requiring it sets up this test file's process: see the comments below.
const test = require('node:test');
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');

// These files run side by side, and the extension writes handoffs and messages for a command line in one folder under
// os.tmpdir(), named by the time alone. So each file has a temp folder of its own, where all its tests' folders go too.
const savedTemp = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
const ownTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-tests-'));
process.env.TMPDIR = process.env.TEMP = process.env.TMP = ownTemp;
test.after(() => {
  for (const [k, v] of Object.entries(savedTemp)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    fs.rmSync(ownTemp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    console.warn(`Left the test folder ${ownTemp} behind: ${err.code ?? err.message}`);
  }
});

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
// process (src/defaultsProbe.ts) started in the background as the tab is drawn. Check now reads the user's settings too, but runs in a
// `sessionsai-usage-` folder, which tells it apart. The tests count the processes
// their own cp.spawn sees, so a defaults probe is set aside here by its args and never reaches them: it is answered by
// a fake process, with `defaultsProbe.applied` (the model it was asked about, else that `model`), or, while that is
// unset, it fails as a Claude Code that cannot start does. `defaultsProbe.managed`, when set, is reported as the managed
// settings it applies (SA-192). While `defaultsProbe.hold` is a promise, the answer waits for it. `defaultsProbe.pid` is
// the fake process's id: with 0 a kill reaches its own `kill`, not the system. `defaultsProbes` lists every one started.
const { EventEmitter: NodeEmitter } = require('events');
const childProcess = require('child_process');
const defaultsProbes = [];
/** What a defaults probe is answered with, set by a test (above). */
const defaultsProbe = { applied: undefined, managed: undefined, hold: undefined, pid: 0 };
const isDefaultsProbe = (args, opts) =>
  Array.isArray(args) &&
  !path.basename(String(opts?.cwd ?? '')).startsWith('sessionsai-usage-') &&
  !args.includes('--resume') &&
  args.includes('--setting-sources') && args[args.indexOf('--setting-sources') + 1] === 'user';
function fakeDefaultsProbe(args, opts) {
  const applied = defaultsProbe.applied;
  const sources = defaultsProbe.managed ? [{ source: 'policySettings', settings: defaultsProbe.managed }] : undefined;
  const hold = defaultsProbe.hold;
  const child = new NodeEmitter();
  Object.assign(child, { pid: defaultsProbe.pid, exitCode: null, signalCode: null, stdout: new NodeEmitter(), stderr: new NodeEmitter() });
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
        const response = { effective: {}, applied: { ...applied, model }, ...(sources ? { sources } : {}) };
        child.stdout.emit('data', JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } }) + '\n');
      });
      return true;
    },
    end: () => exit(0),
  });
  defaultsProbes.push({ args, cwd: opts?.cwd, detached: opts?.detached, child });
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
      const wrapped = (exe, args, opts) => (isDefaultsProbe(args, opts) ? fakeDefaultsProbe(args, opts) : inner(exe, args, opts));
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

/**
 * The lines written so far to a file another process is still adding to, without one it has not ended yet: a file is
 * there, empty, before its first line is, and a line can be read half written (SA-638). None if there is no file.
 */
function wholeLines(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').slice(0, -1) : [];
}

/**
 * The chat bar's last state posted since the last message was taken (`sent`), or undefined. Wait on this for a turn to
 * end or its process to exit. The tab posts its state a moment after a change (LIVE_REDRAW_MS), so just after a send the
 * last state of all can still be the one from before the message, which says idle too (SA-618).
 */
function stateSinceSent(posts) {
  const sent = posts.findLastIndex((m) => m.type === 'sent');
  return sent < 0 ? undefined : posts.slice(sent).findLast((m) => m.type === 'chatState');
}

/** The last activation's context.subscriptions, until its window closes. */
let subscriptions = [];

/** Disposes what the last activation left in its subscriptions, its timers among them, once. */
function disposeSubscriptions() {
  for (const s of subscriptions.splice(0)) {
    s?.dispose?.();
  }
}

/**
 * Closes the window of the last activateWithSidebar: the extension's deactivate, then its subscriptions disposed, as VS
 * Code does. Without the second, a closed window's timers run on beside those of the next one (SA-669).
 */
async function deactivateBundle() {
  try {
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..', '..'), 'dist', 'extension.js')).deactivate();
  } finally {
    disposeSubscriptions();
  }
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

/**
 * Activates the bundle against fake VS Code with the given state; returns the sidebar's posts and message handler. One
 * window is open at a time: the timers of one a test closed by calling `deactivate` itself end here (SA-669).
 */
async function activateWithSidebar(state) {
  disposeSubscriptions();
  const extDir = process.env.EXT_DIR || path.join(__dirname, '..', '..');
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
    subscriptions = [];
    require(bundle).activate({
      subscriptions,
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

module.exports = {
  emptyConfigDir,
  defaultsProbes,
  defaultsProbe,
  stopStandInsAndRemove,
  fakeVscode,
  waitFor,
  wholeLines,
  stateSinceSent,
  deactivateBundle,
  removeTempFolder,
  waitForLoadedState,
  writeSession,
  relocate,
  activateWithSidebar,
  vaultFlagFixture,
  useTmpDir,
  sessionStarts,
  messagePlaces,
};
