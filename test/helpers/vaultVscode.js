// A fake `vscode` module for the tests of the agent vault's edits: the item panel's and the vault tab's.
const path = require('node:path');
const Module = require('module');

/**
 * What the vault's panels, tab and view use of VS Code. `ui.pick` answers a picker from its rows, `ui.input` is what a
 * box is given (or a function that says), and `ui.confirm` answers a modal question from its action, the last of its
 * buttons (`ui.confirm(action, message, buttons)`); `ui.panels` are the panels made, `ui.warnings` the warnings shown, and `ui.ran` the commands run, which `ui.run` can answer or
 * refuse. `ui.quickPicks` are the quick picks built by hand, each driven through `type`, `move`, `enter` and `leave`.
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
      showWarningMessage: async (m, opts, ...buttons) => (opts?.modal ? ui.confirm?.(buttons.at(-1), m, buttons) : void ui.warnings.push(m)),
      showInformationMessage: async () => undefined,
      showInputBox: async () => (typeof ui.input === 'function' ? ui.input() : ui.input),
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
 *
 * Also as in VS Code 1.123.0 and 1.151.1, the window draws rows the extension set only once that is done, and then says
 * which row is active: the first one, and after it the one it was told, if that is another or none. While `ui.stuck`
 * is an array the window is stuck: each draw waits in it, for the test to call.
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
  let items = [];
  let activeItems = [];
  let sending;
  const say = (place) => {
    activeItems = [items[place]].filter(Boolean);
    fire('active', activeItems);
  };
  const send = () => {
    sending = undefined;
    const told = items.indexOf(activeItems[0]);
    const drawn = () => {
      if (!qp.disposed) {
        say(0);
        if (told) {
          say(told);
        }
      }
    };
    // From an immediate, so that what the window had sent before comes in first.
    setImmediate(() => (ui.stuck ? void ui.stuck.push(drawn) : drawn()));
  };
  const qp = {
    value: '',
    get items() {
      return items;
    },
    set items(rows) {
      items = rows;
      sending ??= setTimeout(send, 0);
    },
    get activeItems() {
      return activeItems;
    },
    set activeItems(rows) {
      activeItems = rows;
    },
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
      say(n);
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
