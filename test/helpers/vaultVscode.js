// A fake `vscode` module for the tests of the agent vault's edits: the item panel's and the vault tab's.
const path = require('node:path');
const Module = require('module');

/**
 * What the vault's panels and tab use of VS Code. `ui.pick` answers a picker from its rows, and `ui.confirm` a modal
 * question from its action; `ui.panels` are the panels made, `ui.warnings` the warnings shown, and `ui.ran` the
 * commands run. `ui.quickPicks` are the quick picks built by hand, each driven through `type`, `move`, `enter` and
 * `leave`.
 */
function fakeVscode(ui) {
  class ThemeIcon {
    constructor(id) {
      this.id = id;
    }
  }
  return {
    ThemeIcon,
    ViewColumn: { Active: -1 },
    ProgressLocation: { Notification: 15 },
    Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
    workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
    commands: { executeCommand: async (...args) => void ui.ran?.push(args) },
    window: {
      showWarningMessage: async (m, opts, action) => (opts?.modal ? ui.confirm?.(action, m) : void ui.warnings.push(m)),
      showInformationMessage: async () => undefined,
      showInputBox: async () => ui.input,
      showQuickPick: async (rows) => ui.pick?.(rows),
      createQuickPick: () => fakeQuickPick(ui),
      withProgress: (_opts, fn) => fn(),
      createWebviewPanel: () => {
        const on = {};
        let closed = false;
        const panel = {
          visible: true,
          posts: [],
          webview: {
            html: '',
            cspSource: 'vscode-resource:',
            asWebviewUri: (u) => u.fsPath,
            onDidReceiveMessage: (fn) => void (on.message = fn),
            postMessage: async (m) => void panel.posts.push(m),
          },
          onDidChangeViewState: (fn) => void (on.viewState = fn),
          onDidDispose: (fn) => void (on.dispose = fn),
          // As VS Code's does, it throws once the panel is closed.
          get active() {
            if (closed) {
              throw new Error('Webview is disposed');
            }
            return panel.visible;
          },
          revealed: 0,
          reveal() {
            panel.revealed++;
          },
          show() {
            panel.visible = true;
            on.viewState();
          },
          // As the page does, with the vault the text was started in (SA-482): `ui.root`, unless the message says.
          send: (msg) => on.message({ root: ui.root, ...msg }),
          hide() {
            panel.visible = false;
            on.viewState();
          },
          close() {
            panel.visible = false;
            closed = true;
            on.dispose();
          },
        };
        ui.panels.push(panel);
        return panel;
      },
    },
  };
}

/**
 * A quick pick built by hand. As in VS Code, a choice reaches the extension as a place in the list, looked up in the
 * rows it has set by then: `enter(n)` chooses the nth, `enter()` the one the user is on, or none.
 */
function fakeQuickPick(ui) {
  if (ui.failCreate) {
    throw new Error('a synthetic failure');
  }
  const on = { accept: [], hide: [], value: [], active: [] };
  const listen = (kind) => (fn) => {
    on[kind].push(fn);
    return { dispose: () => void on[kind].splice(on[kind].indexOf(fn), 1) };
  };
  const fire = (kind, arg) => [...on[kind]].forEach((fn) => fn(arg));
  const qp = {
    value: '',
    items: [],
    activeItems: [],
    selectedItems: [],
    shown: false,
    disposed: false,
    onDidAccept: listen('accept'),
    onDidHide: listen('hide'),
    onDidChangeValue: listen('value'),
    onDidChangeActive: listen('active'),
    show() {
      if (ui.failShow) {
        throw new Error('a synthetic failure');
      }
      qp.shown = true;
    },
    dispose() {
      if (!qp.disposed) {
        qp.disposed = true;
        fire('hide');
      }
    },
    type(text) {
      qp.value = text;
      fire('value', text);
    },
    move(n) {
      qp.activeItems = [qp.items[n]];
      fire('active', qp.activeItems);
    },
    enter(n = qp.items.indexOf(qp.activeItems[0])) {
      if (n >= 0) {
        qp.selectedItems = [qp.items[n]];
      }
      fire('accept');
    },
    /** Escape, or a click elsewhere. */
    leave: () => fire('hide'),
  };
  if (ui.refuseSortByLabel) {
    Object.defineProperty(qp, 'sortByLabel', {
      set() {
        throw new Error('a proposed API');
      },
    });
  }
  ui.quickPicks.push(qp);
  return qp;
}

/** What `load()` requires, given the fake as its `vscode`. */
function withFakeVscode(ui, load) {
  const vscode = fakeVscode(ui);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    return load();
  } finally {
    Module._load = originalLoad;
  }
}

module.exports = { withFakeVscode };
