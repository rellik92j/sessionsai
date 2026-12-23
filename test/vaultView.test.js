// SA-450: the Agent Vault view holds the agent vault open only while it shows, with at most one hold at a time, and
// lets it go when hidden or disposed. out/vaultView.js against a fake vscode module and a host that counts its holds.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('module');

const EXT = path.join(__dirname, '..');

function fakeVscode() {
  return {
    Uri: { joinPath: (base, ...parts) => ({ fsPath: path.join(base.fsPath, ...parts) }) },
    workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
    commands: { executeCommand: async () => undefined },
    window: {},
  };
}

function load() {
  const vscode = fakeVscode();
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    for (const m of ['vaultView', 'vaultRowMenu', 'motion', 'tooltips']) delete require.cache[path.join(EXT, 'out', `${m}.js`)];
    return require(path.join(EXT, 'out', 'vaultView.js'));
  } finally {
    Module._load = originalLoad;
  }
}

/** A host whose `acquire()` counts the holds taken and still held. Its vault is never open, so posting needs nothing. */
function countingHost() {
  const host = {
    acquired: 0,
    released: 0,
    get held() {
      return this.acquired - this.released;
    },
    maxHeld: 0,
    state: { kind: 'idle' },
    onDidChangeState: () => ({ dispose() {} }),
    onChanged: () => ({ dispose() {} }),
    acquire() {
      host.acquired++;
      host.maxHeld = Math.max(host.maxHeld, host.held);
      let done = false;
      return {
        dispose() {
          // A hold disposed twice would release someone else's.
          assert.equal(done, false, 'a hold was disposed twice');
          done = true;
          host.released++;
        },
      };
    },
  };
  return host;
}

/** A webview view whose visibility the test sets, firing the view's listeners as VS Code would. */
function fakeView(visible) {
  const on = { visibility: [], dispose: [] };
  const view = {
    visible,
    description: undefined,
    webview: {
      options: undefined,
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (u) => u,
      onDidReceiveMessage: () => ({ dispose() {} }),
      postMessage: async () => true,
    },
    onDidChangeVisibility: (fn) => (on.visibility.push(fn), { dispose() {} }),
    onDidDispose: (fn) => (on.dispose.push(fn), { dispose() {} }),
    show(v) {
      view.visible = v;
      for (const fn of on.visibility) fn();
    },
    dispose() {
      view.visible = false;
      for (const fn of on.dispose) fn();
    },
  };
  return view;
}

const { VaultView } = load();
const newView = (host) => new VaultView({ fsPath: EXT }, host, {});

test('showing and hiding the view many times keeps at most one hold, and hidden it holds none', () => {
  const host = countingHost();
  const vv = newView(host);
  const view = fakeView(true);
  vv.resolveWebviewView(view);
  assert.equal(host.held, 1, 'a shown view holds the vault');
  for (let i = 0; i < 20; i++) {
    view.show(false);
    assert.equal(host.held, 0, 'a hidden view still holds the vault');
    view.show(true);
    assert.equal(host.held, 1);
    // VS Code can report the same visibility twice; that takes no second hold.
    view.show(true);
    assert.equal(host.held, 1);
  }
  assert.equal(host.maxHeld, 1, 'more than one hold was taken at once');
  assert.equal(host.acquired, 21);
});

test('disposing the view lets its hold go, and a hidden view disposed releases nothing more', () => {
  const host = countingHost();
  const vv = newView(host);
  const view = fakeView(true);
  vv.resolveWebviewView(view);
  view.dispose();
  assert.equal(host.held, 0, 'a disposed view still holds the vault');

  const hidden = fakeView(false);
  vv.resolveWebviewView(hidden);
  assert.equal(host.held, 0, 'a view resolved hidden holds the vault');
  hidden.show(true);
  hidden.show(false);
  hidden.dispose();
  assert.equal(host.held, 0);
  assert.equal(host.maxHeld, 1);
});

test('a view resolved again (VS Code recreating it) still holds the vault once', () => {
  const host = countingHost();
  const vv = newView(host);
  const first = fakeView(true);
  vv.resolveWebviewView(first);
  first.dispose();
  const second = fakeView(true);
  vv.resolveWebviewView(second);
  assert.equal(host.held, 1);
  second.dispose();
  assert.equal(host.held, 0);
  assert.equal(host.maxHeld, 1);
});
