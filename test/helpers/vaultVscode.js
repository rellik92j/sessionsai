// A fake `vscode` module for the tests of the agent vault's edits: the item panel's and the vault tab's.
const path = require('node:path');
const Module = require('module');

/**
 * What the vault's panels, tab and view use of VS Code. `ui.pick` answers a picker from its rows, `ui.input` is what a box
 * is given (or a function that says), and `ui.confirm` answers a modal question from its action; `ui.panels` are the panels made, `ui.warnings` the warnings shown, and `ui.ran` the
 * commands run, which `ui.run` can answer or refuse.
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
    commands: { executeCommand: async (...args) => (ui.ran?.push(args), ui.run?.(...args)) },
    window: {
      // The window has the OS focus unless `ui.elsewhere`.
      get state() {
        return { focused: !ui.elsewhere };
      },
      showWarningMessage: async (m, opts, action) => (opts?.modal ? ui.confirm?.(action, m) : void ui.warnings.push(m)),
      showInformationMessage: async () => undefined,
      showInputBox: async () => (typeof ui.input === 'function' ? ui.input() : ui.input),
      showQuickPick: async (rows) => ui.pick?.(rows),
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
