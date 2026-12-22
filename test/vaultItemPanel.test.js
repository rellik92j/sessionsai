// SA-469: an edit made in an item panel is written even when the panel is hidden or closed right after it, when no
// other view holds the vault. out/vaultItemPanel.js against a fake vscode module, with the real AgentVaultHost on a
// throwaway vault. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const RULES = path.join(EXT, BUNDLED_RULES_PATH);
const { VaultService } = require(HOST);

const temps = [];
test.after(() => {
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** What the panel uses of VS Code. `ui.pick` answers a picker from its rows; `ui.panels` are the panels made. */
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
    commands: { executeCommand: async () => undefined },
    window: {
      showWarningMessage: async (m) => void ui.warnings.push(m),
      showInformationMessage: async () => undefined,
      showInputBox: async () => ui.input,
      showQuickPick: async (rows) => ui.pick?.(rows),
      withProgress: (_opts, fn) => fn(),
      createWebviewPanel: () => {
        const on = {};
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
          reveal() {},
          send: (msg) => on.message(msg),
          hide() {
            panel.visible = false;
            on.viewState();
          },
          close() {
            panel.visible = false;
            on.dispose();
          },
        };
        ui.panels.push(panel);
        return panel;
      },
    },
  };
}

const ui = { panels: [], warnings: [], pick: undefined, input: undefined };
const { VaultItemPanels } = (() => {
  const vscode = fakeVscode(ui);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    return require('../out/vaultItemPanel');
  } finally {
    Module._load = originalLoad;
  }
})();

async function makeVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-panel-'));
  temps.push(root);
  const svc = new VaultService({ log: () => undefined });
  await svc.init(root);
  await svc.createProject({ key: 'SA', name: 'Synthetic' });
  await svc.createItem({ project: 'SA', summary: 'Synthetic item', labels: ['old'] });
  await svc.close();
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
  return root;
}

async function setup() {
  const root = await makeVault();
  const host = new AgentVaultHost({
    load: () => ({ host: require(HOST), rules: require(RULES) }),
    folder: () => root,
    probe: { isDirectory: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false, isFile: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  const panels = new VaultItemPanels({ extensionUri: { fsPath: EXT }, host, log: () => undefined, revealInOS: async () => undefined });
  ui.warnings.length = 0;
  return {
    host,
    /** SA-1's panel, the vault open and held by nothing else. */
    async open() {
      panels.open('SA-1');
      assert.equal((await host.whenSettled()).kind, 'open');
      return ui.panels.at(-1);
    },
    /** Runs `then` once, as soon as the edit has asked for its fresh read, and lets the release be acted on first. */
    betweenReadAndWrite(then) {
      const fresh = host.fresh.bind(host);
      host.fresh = async (key) => {
        host.fresh = fresh;
        const read = fresh(key);
        then();
        const got = await read;
        await new Promise((r) => setTimeout(r, 20));
        return got;
      };
    },
    /** SA-1 as another reader of the folder sees it. */
    async onDisk() {
      const svc = new VaultService({ log: () => undefined });
      try {
        return (await svc.open(root)).items.find((i) => i.key === 'SA-1');
      } finally {
        await svc.close();
      }
    },
  };
}

/** Waits for `check`, or fails naming `what`. */
async function waitFor(check, what) {
  const end = Date.now() + 30_000;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const row = (match) => (rows) => rows.find(match);
/** Every edit the panel makes: the page's message, the picker's and input box's answers, and what must be on disk after. */
const EDITS = [
  { msg: { type: 'addComment', body: 'A synthetic comment' }, saved: (i) => i.comments?.at(-1)?.body === 'A synthetic comment' },
  { msg: { type: 'saveSummary', text: 'Renamed', base: 'Synthetic item' }, saved: (i) => i.summary === 'Renamed' },
  { msg: { type: 'saveDescription', text: 'New text', base: '' }, saved: (i) => i.description === 'New text' },
  { msg: { type: 'pickPriority' }, pick: row((r) => r.priority === 'high'), saved: (i) => i.priority === 'high' },
  { msg: { type: 'pickLabels' }, pick: () => [], saved: (i) => !i.labels?.length },
  { msg: { type: 'pickStatus' }, pick: row((r) => r.status === 'in_progress'), saved: (i) => i.status === 'in_progress' },
  { msg: { type: 'pickAssignee' }, pick: row((r) => r.value === 'other'), input: 'a-synthetic-agent', saved: (i) => i.assignee === 'a-synthetic-agent' },
];

for (const [how, leave] of [
  ['hidden', (p) => p.hide()],
  ['closed', (p) => p.close()],
]) {
  test(`every edit still lands when its panel is ${how} between the fresh read and the write (SA-469)`, async () => {
    const s = await setup();
    try {
      for (const { msg, pick, input, saved } of EDITS) {
        const p = await s.open();
        ui.pick = pick;
        ui.input = input;
        s.betweenReadAndWrite(() => leave(p));
        p.send(msg);
        await waitFor(async () => ui.warnings.length || saved(await s.onDisk()), `${msg.type} to be written`);
        assert.deepEqual(ui.warnings, [], msg.type);
        await waitFor(() => s.host.state.kind === 'closed', 'the vault to be let go of');
        assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' }, `${msg.type}: the vault is let go of after the write`);
        if (how === 'hidden') {
          p.close();
        }
      }
    } finally {
      await s.host.dispose();
    }
  });
}

test('a save still lands when the window closes between the fresh read and the write, before dispose returns (SA-469)', async () => {
  const s = await setup();
  const p = await s.open();
  const root = s.host.state.root;
  let disposing;
  const fresh = s.host.fresh.bind(s.host);
  s.host.fresh = (key) => {
    const read = fresh(key);
    disposing = s.host.dispose();
    return read;
  };
  p.send({ type: 'addComment', body: 'A synthetic comment' });
  await disposing;
  assert.deepEqual(ui.warnings, []);
  assert.match(fs.readFileSync(path.join(root, 'items', 'SA-1.md'), 'utf8'), /A synthetic comment/);
  assert.deepEqual(s.host.state, { kind: 'closed' });
});

test('an edit that is cancelled or refused lets go of the vault too (SA-469)', async () => {
  const s = await setup();
  try {
    let p = await s.open();
    ui.pick = () => undefined;
    s.betweenReadAndWrite(() => p.close());
    p.send({ type: 'pickPriority' });
    assert.equal(s.host.state.kind, 'open');
    await waitFor(() => s.host.state.kind === 'closed', 'the cancelled edit to let go');
    assert.deepEqual(ui.warnings, []);
    assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });

    p = await s.open();
    p.send({ type: 'addComment', body: '   ' });
    p.close();
    await waitFor(() => ui.warnings.length, 'the refusal');
    assert.equal(ui.warnings.length, 1);
    assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });
  } finally {
    await s.host.dispose();
  }
});
