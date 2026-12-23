// SA-469: an edit made in an item panel is written even when the panel is hidden or closed right after it, when no
// other view holds the vault, and never to another vault when the folder setting changes meanwhile.
// out/vaultItemPanel.js against a fake vscode module, with the real AgentVaultHost on throwaway vaults. All items are
// synthetic.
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
const { makeBigVault } = require('./helpers/bigVault');

const temps = [];
test.after(() => {
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/**
 * What the panel uses of VS Code. `ui.pick` answers a picker from its rows, and `ui.confirm` a modal question from its
 * action; `ui.panels` are the panels made, and `ui.warnings` the warnings shown.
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
    commands: { executeCommand: async () => undefined },
    window: {
      showWarningMessage: async (m, opts, action) => (opts?.modal ? ui.confirm?.(action, m) : void ui.warnings.push(m)),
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
          // As the page does, with the vault the text was started in (SA-482): `ui.root`, unless the message says.
          send: (msg) => on.message({ root: ui.root, ...msg }),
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

const ui = { panels: [], warnings: [], pick: undefined, input: undefined, confirm: undefined };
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

async function setup(root, key = 'SA-1') {
  root ??= await makeVault();
  ui.root = root;
  let folder = root;
  const host = new AgentVaultHost({
    load: () => ({ host: require(HOST), rules: require(RULES) }),
    folder: () => folder,
    probe: { isDirectory: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false, isFile: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  const panels = new VaultItemPanels({ extensionUri: { fsPath: EXT }, host, log: () => undefined, revealInOS: async () => undefined });
  ui.warnings.length = 0;
  return {
    host,
    root,
    setFolder: (f) => void (folder = f),
    /** Points the folder setting at `next`, and waits until that vault is open. */
    async switchTo(next) {
      folder = next;
      host.folderChanged();
      assert.deepEqual(await host.whenSettled(), { kind: 'open', root: next });
    },
    /** The item's panel (SA-1 unless `setup` was given another), the vault open and held by nothing else. */
    async open() {
      panels.open(key);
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
    /** The item as another reader of the folder sees it. */
    async onDisk() {
      const svc = new VaultService({ log: () => undefined });
      try {
        await svc.open(root);
        return svc.read((v) => v.getItem(key));
      } finally {
        await svc.close();
      }
    },
  };
}

/** Waits for `check`, or fails naming `what`. */
async function waitFor(check, what, ms = 30_000) {
  const end = Date.now() + ms;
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

const itemFile = (root) => fs.readFileSync(path.join(root, 'items', 'SA-1.md'), 'utf8');

for (const [how, leave] of [
  ['hidden', (p) => p.hide()],
  ['closed', (p) => p.close()],
  ['visible', () => undefined],
]) {
  test(`an edit waiting on a picker or question writes to neither vault when the folder changes, its panel ${how} (SA-469)`, async () => {
    const s = await setup();
    const other = await makeVault();
    try {
      // The user answers after the panel is left and the setting names another vault, which has an SA-1 too.
      const answerLate = (answer) => async (arg) => {
        leave(s.panel);
        await s.switchTo(other);
        return answer(arg);
      };
      for (const { msg, pick, confirm } of [
        { msg: { type: 'pickPriority' }, pick: row((r) => r.priority === 'high') },
        // The base is not what is on disk, so Save asks to overwrite.
        { msg: { type: 'saveSummary', text: 'Renamed', base: 'An older summary' }, confirm: (action) => action },
      ]) {
        const before = [itemFile(s.root), itemFile(other)];
        s.panel = await s.open();
        ui.warnings.length = 0;
        ui.pick = pick && answerLate(pick);
        ui.confirm = confirm && answerLate(confirm);
        s.panel.send(msg);
        const files = () => [itemFile(s.root), itemFile(other)];
        await waitFor(() => ui.warnings.length || files().join() !== before.join(), `${msg.type} to end`);
        assert.deepEqual(files(), before, `${msg.type}: both vaults are as they were`);
        assert.equal(ui.warnings.length, 1);
        assert.match(ui.warnings[0], /SA-1: The agent vault folder changed while this edit was open\. Nothing was changed\.$/);
        if (how === 'visible') {
          // `failed` is what makes the page keep a draft, with the reason beside it.
          const result = s.panel.posts.find((m) => m.type === 'editResult');
          assert.equal(result.outcome, 'failed');
          assert.match(result.error, /folder changed/);
        }
        if (how !== 'closed') {
          s.panel.close();
        }
        assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' }, `${msg.type}: the vault is let go of`);
        s.setFolder(s.root);
      }
    } finally {
      ui.confirm = undefined;
      await s.host.dispose();
    }
  });
}

test('a folder changed during the fresh read stops the edit, saying so, and writes to neither vault (SA-481)', async () => {
  const s = await setup();
  const other = await makeVault();
  try {
    const p = await s.open();
    const before = [itemFile(s.root), itemFile(other)];
    let switched;
    s.betweenReadAndWrite(() => void (switched = s.switchTo(other)));
    p.send({ type: 'addComment', body: 'A synthetic comment' });
    await waitFor(() => ui.warnings.length, 'the refusal');
    await switched;
    assert.match(ui.warnings[0], /SA-1: The agent vault folder changed while this edit was open\. Nothing was changed\.$/);
    assert.deepEqual([itemFile(s.root), itemFile(other)], before);
  } finally {
    await s.host.dispose();
  }
});

test('a closed item past the first 500 of a vault can be edited, moved and commented on (SA-481)', { timeout: 5 * 60_000 }, async () => {
  const items = Array.from({ length: 505 }, (_, i) => ({ summary: `Synthetic ${i}`, status: i < 20 ? 'todo' : 'done' }));
  items.push({ summary: 'Synthetic item', status: 'done', priority: 'lowest' });
  const root = await makeBigVault(items);
  temps.push(root);
  const s = await setup(root, 'SA-506');
  try {
    const p = await s.open();
    ui.pick = (rows) => rows[0];
    // Each edit reads the whole vault several times, which took over 45 seconds on a busy machine: hence a limit of its own,
    // above the 3 minutes other tests get and below the 6 a test file gets (helpers/fileLimit.cjs). The edits share one
    // wait that ends before it, so that a stuck edit is still named.
    const end = Date.now() + 4 * 60_000;
    for (const [msg, saved] of [
      [{ type: 'addComment', body: 'A synthetic comment' }, /^    body: A synthetic comment$/m],
      [{ type: 'saveSummary', text: 'Renamed', base: 'Synthetic item' }, /^summary: Renamed$/m],
      // Last, since only a closed item is past the first 500.
      [{ type: 'pickStatus' }, /^status: (?!done)/m],
    ]) {
      p.posts.length = 0;
      p.send(msg);
      await waitFor(() => p.posts.some((m) => m.type === 'editResult'), `${msg.type} to be answered`, end - Date.now());
      assert.deepEqual(ui.warnings, [], msg.type);
      assert.match(fs.readFileSync(path.join(root, 'items', 'SA-506.md'), 'utf8'), saved, `${msg.type} is on disk`);
    }
    p.close();
  } finally {
    await s.host.dispose();
  }
});

test('an edit sent while the vault is still opening is refused, and nothing is written once it opens (SA-469)', async () => {
  const s = await setup();
  try {
    const before = itemFile(s.root);
    const opened = s.open();
    ui.panels.at(-1).send({ type: 'addComment', body: 'A synthetic comment' });
    await opened;
    await waitFor(() => ui.warnings.length, 'the refusal');
    assert.match(ui.warnings[0], /was not open when this edit began/);
    assert.equal(itemFile(s.root), before);
  } finally {
    await s.host.dispose();
  }
});

test('text started in one vault goes to another only when the user agrees, and is kept when not (SA-482)', async () => {
  const s = await setup();
  const other = await makeVault();
  const asked = [];
  try {
    const p = await s.open();
    p.send({ type: 'ready' });
    await waitFor(() => p.posts.some((m) => m.state?.kind === 'open'), 'the first state');
    assert.equal(p.posts.find((m) => m.state?.kind === 'open').state.root, s.root, 'the page is told which vault it shows');
    await s.switchTo(other);
    // The same item in both vaults still gives the page a new state: the vault is part of it.
    await waitFor(() => p.posts.some((m) => m.state?.root === other), 'the other vault\'s state');

    const send = async (msg, answer) => {
      ui.confirm = (action, m) => (asked.push([m, action]), answer ? action : undefined);
      asked.length = 0;
      const n = p.posts.length;
      p.send(msg);
      await waitFor(() => p.posts.slice(n).some((m) => m.type === 'editResult'), `${msg.type} to be answered`);
      return p.posts.slice(n).find((m) => m.type === 'editResult').outcome;
    };
    const first = itemFile(s.root);
    for (const [msg, action, saved] of [
      [{ type: 'addComment', body: 'A synthetic comment' }, 'Add Here', /A synthetic comment/],
      // Each starts from the text both vaults have, so "changed on disk" alone would not ask.
      [{ type: 'saveSummary', text: 'Renamed', base: 'Synthetic item' }, 'Overwrite', /^summary: Renamed$/m],
      [{ type: 'saveDescription', text: 'New text', base: '' }, 'Overwrite', /New text/],
    ]) {
      const before = itemFile(other);
      assert.equal(await send(msg, false), 'cancelled', msg.type);
      assert.equal(itemFile(other), before, `${msg.type}: Cancel writes nothing`);
      assert.equal(asked.length, 1);
      assert.ok(asked[0][0].includes(s.root), `${msg.type}: the question names the vault the text came from`);
      assert.equal(asked[0][1], action);
      assert.equal(await send(msg, true), 'saved', msg.type);
      assert.equal(asked.length, 1, `${msg.type}: one question`);
      assert.match(itemFile(other), saved);
    }
    // Text started in this vault is not asked about; text that names no vault is.
    assert.equal(await send({ type: 'addComment', body: 'Started here', root: other }, false), 'saved');
    assert.equal(asked.length, 0);
    assert.equal(await send({ type: 'addComment', body: 'From nowhere', root: undefined }, false), 'cancelled');
    assert.equal(asked.length, 1);
    assert.equal(itemFile(s.root), first, 'the first vault is as it was');
    assert.deepEqual(ui.warnings, []);
  } finally {
    ui.confirm = undefined;
    await s.host.dispose();
  }
});

/** Changes the item on disk as another program would, and gives the item back. */
async function byAnotherWriter(root, change) {
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.open(root);
    await change(svc);
  } finally {
    await svc.close();
  }
}

test('a priority or an assignee another writer changed while it was being chosen is replaced only when the user agrees (SA-498)', async () => {
  const s = await setup();
  const asked = [];
  try {
    const p = await s.open();
    const send = async (type) => {
      const n = p.posts.length;
      asked.length = 0;
      p.send({ type });
      await waitFor(() => p.posts.slice(n).some((m) => m.type === 'editResult'), `${type} to be answered`);
      return p.posts.slice(n).find((m) => m.type === 'editResult').outcome;
    };
    /** Answers the picker with `match`, after another writer has made `change`. */
    const lateThan = (change, match) => async (rows) => {
      await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', change));
      return rows.find(match);
    };
    for (const { type, other, match, action, question, kept, saved } of [
      {
        type: 'pickPriority',
        other: { priority: 'low' },
        match: (r) => r.priority === 'high',
        action: 'Set Anyway',
        question: /^SA-1's priority changed to Low while you were choosing\. Set it to High anyway\?$/,
        kept: /^priority: low$/m,
        saved: /^priority: high$/m,
      },
      {
        type: 'pickAssignee',
        other: { assignee: 'another-agent' },
        match: (r) => r.value === 'other',
        action: 'Change Anyway',
        question: /^SA-1's assignee changed to another-agent while you were choosing\. Assign it to a-synthetic-agent anyway\?$/,
        kept: /^assignee: another-agent$/m,
        saved: /^assignee: a-synthetic-agent$/m,
      },
    ]) {
      for (const agree of [false, true]) {
        await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { priority: 'medium', assignee: null }));
        await waitFor(() => s.host.item('SA-1').priority === 'medium' && !s.host.item('SA-1').assignee, 'the item to be as it began');
        ui.pick = lateThan(other, match);
        ui.input = 'a-synthetic-agent';
        ui.confirm = (a, m) => (asked.push([a, m]), agree ? a : undefined);
        assert.equal(await send(type), agree ? 'saved' : 'cancelled', type);
        assert.equal(asked.length, 1, `${type}: one question`);
        assert.equal(asked[0][0], action);
        assert.match(asked[0][1], question);
        assert.match(itemFile(s.root), agree ? saved : kept);
      }
    }
    assert.deepEqual(ui.warnings, []);
  } finally {
    ui.confirm = undefined;
    ui.input = undefined;
    await s.host.dispose();
  }
});

test('an item deleted while an edit of it was open is said to be gone, and nothing is written (SA-498)', async () => {
  const s = await setup();
  try {
    const p = await s.open();
    ui.pick = async (rows) => {
      await byAnotherWriter(s.root, (svc) => svc.deleteItem('SA-1'));
      return rows.find((r) => r.priority === 'high');
    };
    p.send({ type: 'pickPriority' });
    await waitFor(() => ui.warnings.length, 'the refusal');
    assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: SA-1 is no longer in the vault.']);
    assert.equal(p.posts.find((m) => m.type === 'editResult').outcome, 'failed');
    assert.equal(fs.existsSync(path.join(s.root, 'items', 'SA-1.md')), false);
  } finally {
    await s.host.dispose();
  }
});
