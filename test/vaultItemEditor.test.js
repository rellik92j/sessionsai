// SA-498: an item's status, priority, assignee and labels changed from its row or card in the vault's tab.
// out/vaultTab.js, out/vaultItemPanel.js and out/vaultItemEditor.js against a fake vscode module, with the real
// AgentVaultHost on throwaway vaults. The panel's own edits are in vaultItemPanel.test.js. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { withFakeVscode } = require('./helpers/vaultVscode');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const RULES = path.join(EXT, BUNDLED_RULES_PATH);
const { VaultService } = require(HOST);
const rules = require(RULES);

const ui = { panels: [], warnings: [], ran: [], pick: undefined, input: undefined, confirm: undefined };
const { VaultTab, VAULT_ROW_MENU, VaultItemPanels, VaultItemEditor } = withFakeVscode(ui, () => ({
  ...require('../out/vaultTab'),
  ...require('../out/vaultItemPanel'),
  ...require('../out/vaultItemEditor'),
}));

const temps = [];
test.after(() => {
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** Runs `change(svc)` on a vault as another program would. */
async function byAnotherWriter(root, change) {
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.open(root);
    return await change(svc);
  } finally {
    await svc.close();
  }
}

/** SA-1, to do; SA-2, which waits on it; SA-3, held by an agent. */
async function makeVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-edit-'));
  temps.push(root);
  const svc = new VaultService({ log: () => undefined });
  await svc.init(root);
  await svc.createProject({ key: 'SA', name: 'Synthetic' });
  await svc.createItem({ project: 'SA', summary: 'Synthetic item', labels: ['old'] });
  await svc.createItem({ project: 'SA', summary: 'Synthetic item that waits', dependsOn: ['SA-1'] });
  await svc.createItem({ project: 'SA', summary: 'Synthetic item in hand', assignee: 'first-agent' });
  await svc.close();
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
  return root;
}

const file = (root, key) => fs.readFileSync(path.join(root, 'items', `${key}.md`), 'utf8');

/** Waits for `check`, or fails naming `what`. */
async function waitFor(check, what, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const settle = (ms = 100) => new Promise((r) => setTimeout(r, ms));

async function setup() {
  const root = await makeVault();
  let folder = root;
  const host = new AgentVaultHost({
    load: () => ({ host: require(HOST), rules }),
    folder: () => folder,
    probe: { isDirectory: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false, isFile: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  const log = () => undefined;
  const editor = new VaultItemEditor({ host, log });
  const deps = { extensionUri: { fsPath: EXT }, host, editor, log };
  const tab = new VaultTab({ ...deps, folder: () => folder });
  const panels = new VaultItemPanels({ ...deps, revealInOS: async () => undefined });
  Object.assign(ui, { pick: undefined, input: undefined, confirm: undefined });
  ui.warnings.length = 0;
  ui.ran.length = 0;
  tab.open();
  const page = ui.panels.at(-1);
  const states = () => page.posts.filter((m) => m.type === 'state');
  const s = {
    root,
    host,
    tab,
    panels,
    page,
    states,
    /** The row the page shows for `key`. */
    row: (key) => states().at(-1).state.model.rows.find((r) => r.key === key),
    /** One of the menu's actions on the row of `key`, drawn from the vault in `from`. */
    menu: (what, key, from = root) => tab.menuCommand(what, { webviewSection: 'vaultItem', vaultItemKey: key, vaultRoot: from }),
    /** The page has loaded and shows the vault as read. */
    async shows() {
      const n = page.posts.length;
      page.send({ type: 'ready', view: null, seq: 0 });
      await waitFor(() => page.posts.slice(n).some((m) => m.state?.kind === 'open' && !m.state.updating), 'the rows');
    },
    async switchTo(next) {
      folder = next;
      host.folderChanged();
      assert.deepEqual(await host.whenSettled(), { kind: 'open', root: next });
    },
  };
  await s.shows();
  return s;
}

test('each edit from a row opens its picker from the rows shown, and then shows what was written', async () => {
  const s = await setup();
  try {
    let reads = 0;
    const fresh = s.host.fresh.bind(s.host);
    s.host.fresh = (key) => (reads++, fresh(key));
    let offered;
    const choose = (match) => (rows) => {
      offered = rows;
      assert.equal(reads, 0, 'the picker opened before any read');
      return rows.find(match);
    };
    for (const { what, key, pick, input, confirm, check, disk, say } of [
      { what: 'priority', key: 'SA-1', pick: choose((r) => r.priority === 'high'), check: (r) => r.priority === 'high', disk: /^priority: high$/m, say: 'SA-1 now has high priority' },
      { what: 'labels', key: 'SA-1', pick: () => [], check: (r) => !r.labels.length, disk: /^(?!labels:\s*\n\s*- old)/m, say: 'SA-1 now has no labels' },
      { what: 'assignee', key: 'SA-1', pick: choose((r) => r.value === 'other'), input: 'second-agent', check: (r) => r.assignee === 'second-agent', disk: /^assignee: second-agent$/m, say: 'SA-1 is now assigned to second-agent' },
      // Replacing an assignee asks first.
      { what: 'assignee', key: 'SA-3', pick: choose((r) => r.value === 'second-agent'), confirm: /^first-agent holds SA-3\. Reassign it to second-agent\?$/, check: (r) => r.assignee === 'second-agent', disk: /^assignee: second-agent$/m, say: 'SA-3 is now assigned to second-agent' },
      { what: 'status', key: 'SA-1', pick: choose((r) => r.status === 'done'), check: (r) => r.status === 'done' && r.closed && !r.ready, disk: /^status: done$/m, say: 'SA-1 is now Done' },
    ]) {
      reads = 0;
      ui.pick = pick;
      ui.input = input;
      const asked = [];
      ui.confirm = (action, m) => (asked.push(m), action);
      const n = s.page.posts.length;
      await s.menu(what, key);
      assert.deepEqual(ui.warnings, [], what);
      assert.equal(asked.length, confirm ? 1 : 0);
      assert.equal(s.page.revealed, asked.length, `${what}: after a question, and only then, the tab takes the keyboard back`);
      s.page.revealed = 0;
      if (confirm) assert.match(asked[0], confirm);
      const edited = s.page.posts.slice(n).filter((m) => m.edited);
      assert.deepEqual(edited.map((m) => m.edited), [{ key, say }], `${what}: the page is told once, as soon as the edit ends`);
      assert.ok(check(edited[0].state.model.rows.find((r) => r.key === key)), `${what}: the row shows ${JSON.stringify(s.row(key))}`);
      assert.match(file(s.root, key), disk);
      if (what === 'status') assert.deepEqual(offered.map((r) => r.status), [...rules.TRANSITIONS.todo], "only the workflow's moves");
    }
    // Finishing SA-1 made the item that waits on it ready, with nothing read again.
    const { model } = s.states().findLast((m) => m.edited).state;
    const two = model.rows.find((r) => r.key === 'SA-2');
    assert.deepEqual([two.ready, two.waitingOn], [true, []]);
    assert.equal(model.projects[0].open, 2);
    assert.deepEqual(model.sections.find((x) => x.status === 'done').entries.map((e) => e.key), ['SA-1']);
    assert.ok(model.board.together[0].cells[model.board.columns.findIndex((c) => c.status === 'done')].includes('SA-1'));
    // Read from disk afterwards, the rows are the same.
    await s.shows();
    assert.deepEqual(s.states().at(-1).state.model.rows, model.rows);
  } finally {
    await s.host.dispose();
  }
});

test('a status changed by another writer while the picker is open writes nothing and asks again', async () => {
  const s = await setup();
  try {
    const offered = [];
    ui.pick = async (rows) => {
      offered.push(rows.map((r) => r.status));
      if (offered.length > 1) return undefined;
      await byAnotherWriter(s.root, (svc) => svc.transition('SA-1', 'blocked'));
      return rows.find((r) => r.status === 'done');
    };
    await s.menu('status', 'SA-1');
    assert.deepEqual(offered, [[...rules.TRANSITIONS.todo], [...rules.TRANSITIONS.blocked]]);
    assert.match(file(s.root, 'SA-1'), /^status: blocked$/m);
    assert.ok(!s.page.posts.some((m) => m.edited));
  } finally {
    await s.host.dispose();
  }
});

test('a row does not change while its write is running, and keeps the old value when the write fails', async () => {
  const s = await setup();
  try {
    const writes = [];
    const update = s.host.updateItem.bind(s.host);
    s.host.updateItem = (...args) => new Promise((resolve, reject) => writes.push({ go: () => resolve(update(...args)), reject }));
    ui.pick = (rows) => rows.find((r) => r.priority === 'high');
    const n = s.page.posts.length;
    let done = s.menu('priority', 'SA-1');
    await waitFor(() => writes.length, 'the write to start');
    await settle();
    assert.equal(s.page.posts.length, n, 'nothing is posted while it runs');
    writes[0].reject(new Error('the write lock is held'));
    await done;
    assert.equal(s.page.posts.length, n, 'nor when it fails: the row and the keyboard are as they were');
    assert.equal(s.row('SA-1').priority, 'medium');
    assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: the write lock is held']);

    // The next one works, so the failed one let go of the item.
    done = s.menu('priority', 'SA-1');
    await waitFor(() => writes.length === 2, 'the second write to start');
    writes[1].go();
    await done;
    assert.equal(s.row('SA-1').priority, 'high');
    assert.equal(ui.warnings.length, 1);
  } finally {
    await s.host.dispose();
  }
});

for (const [how, leave] of [
  ['hidden', (p) => p.hide()],
  ['closed', (p) => p.close()],
]) {
  test(`an edit from a tab ${how} during the write still finishes, or says why not`, async () => {
    const s = await setup();
    try {
      const update = s.host.updateItem.bind(s.host);
      ui.pick = (rows) => rows.find((r) => r.priority === 'high');
      s.host.updateItem = (...args) => {
        const write = update(...args);
        leave(s.page);
        return write;
      };
      await s.menu('priority', 'SA-1');
      assert.deepEqual(ui.warnings, []);
      assert.match(file(s.root, 'SA-1'), /^priority: high$/m);
      assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' }, 'the vault is let go of after the write');

      if (how === 'hidden') {
        // Shown again: the rows it had, the edited one as written, before the vault is read.
        const n = s.page.posts.length;
        s.page.show();
        await s.shows();
        const first = s.page.posts.slice(n).find((m) => m.state?.kind === 'open');
        assert.equal(first.state.updating, true);
        assert.equal(first.state.model.rows.find((r) => r.key === 'SA-1').priority, 'high');
      } else {
        s.tab.open();
        assert.equal((await s.host.whenSettled()).kind, 'open');
      }
      s.host.updateItem = async () => {
        leave(ui.panels.at(-1));
        throw new Error('the write lock is held');
      };
      ui.pick = (rows) => rows.find((r) => r.priority === 'low');
      await s.menu('priority', 'SA-1');
      assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: the write lock is held']);
      assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });
    } finally {
      await s.host.dispose();
    }
  });
}

test('an item has one edit at a time, whether from its panel or from the tab', async () => {
  const s = await setup();
  try {
    s.panels.open('SA-1');
    const panel = ui.panels.at(-1);
    let answer;
    ui.pick = () => new Promise((resolve) => (answer = resolve));
    panel.send({ type: 'pickPriority' });
    await waitFor(() => answer, "the panel's picker");
    await s.menu('status', 'SA-1');
    assert.deepEqual(ui.warnings, ['Could not change the status of SA-1: Another change to this item is still being made.']);
    // Another item is free.
    const first = answer;
    ui.pick = (rows) => rows.find((r) => r.priority === 'low');
    await s.menu('priority', 'SA-2');
    assert.match(file(s.root, 'SA-2'), /^priority: low$/m);

    // The other way round, the panel says so itself.
    first(undefined);
    await waitFor(() => panel.posts.some((m) => m.type === 'editResult'), "the panel's edit to end");
    panel.posts.length = 0;
    answer = undefined;
    ui.pick = () => new Promise((resolve) => (answer = resolve));
    const fromTab = s.menu('priority', 'SA-1');
    await waitFor(() => answer, "the tab's picker");
    panel.send({ type: 'pickStatus' });
    await waitFor(() => panel.posts.some((m) => m.type === 'editResult'), "the panel's answer");
    assert.deepEqual(panel.posts.find((m) => m.type === 'editResult'), { type: 'editResult', op: 'status', outcome: 'failed', error: 'Another change to this item is still being made.' });
    answer(undefined);
    await fromTab;
    assert.equal(ui.warnings.length, 1);
  } finally {
    await s.host.dispose();
  }
});

test("a row drawn from another vault is refused with a warning, and neither vault is written", async () => {
  const s = await setup();
  const other = await makeVault();
  try {
    const files = () => [s.root, other].map((r) => file(r, 'SA-1'));
    const before = files();
    // The menu was open while the folder changed.
    await s.switchTo(other);
    ui.pick = () => assert.fail('a picker opened');
    for (const what of ['status', 'priority', 'assignee', 'labels']) {
      ui.warnings.length = 0;
      await s.menu(what, 'SA-1');
      assert.deepEqual(ui.warnings, [`Could not change the ${what} of SA-1: The agent vault folder changed since this item was shown. Nothing was changed.`]);
    }
    ui.warnings.length = 0;
    await s.menu('open', 'SA-1');
    assert.deepEqual(ui.warnings, ['Could not open SA-1: the agent vault folder changed since this item was shown.']);
    assert.deepEqual(ui.ran, []);

    // And while the picker was open.
    await s.shows();
    ui.warnings.length = 0;
    ui.pick = async (rows) => {
      await s.switchTo(s.root);
      return rows.find((r) => r.priority === 'high');
    };
    await s.menu('priority', 'SA-1', other);
    assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: The agent vault folder changed while this edit was open. Nothing was changed.']);
    assert.deepEqual(files(), before);
  } finally {
    await s.host.dispose();
  }
});

test('an edit asked for while the vault is still opening waits for it', async () => {
  const s = await setup();
  try {
    s.page.hide();
    assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });
    s.page.show();
    ui.pick = (rows) => rows.find((r) => r.priority === 'high');
    assert.notEqual(s.host.state.kind, 'open');
    await s.menu('priority', 'SA-1');
    assert.deepEqual(ui.warnings, []);
    assert.match(file(s.root, 'SA-1'), /^priority: high$/m);
  } finally {
    await s.host.dispose();
  }
});

test('an item deleted meanwhile is said to be gone', async () => {
  const s = await setup();
  try {
    for (const [what, key, choose] of [
      ['priority', 'SA-2', (rows) => rows.find((r) => r.priority === 'high')],
      // Labels are written with no read of their own first: core finds the item gone.
      ['labels', 'SA-3', (rows) => [rows[0]]],
    ]) {
      ui.warnings.length = 0;
      ui.pick = async (rows) => {
        await byAnotherWriter(s.root, (svc) => svc.deleteItem(key));
        return choose(rows);
      };
      await s.menu(what, key);
      assert.equal(ui.warnings.length, 1);
      assert.match(ui.warnings[0], new RegExp(`^Could not change the ${what} of ${key}: .*${key}`));
      assert.equal(fs.existsSync(path.join(s.root, 'items', `${key}.md`)), false);
    }
  } finally {
    await s.host.dispose();
  }
});

test('Open Item opens the item, and a context that names no item or no vault does nothing', async () => {
  const s = await setup();
  try {
    await s.menu('open', 'SA-1');
    assert.deepEqual(ui.ran, [['claudeSessions.vault.openItem', 'SA-1']]);
    ui.pick = () => assert.fail('a picker opened');
    for (const arg of [undefined, null, 'SA-1', {}, { vaultItemKey: 'SA-1' }, { vaultItemKey: '../SA-1', vaultRoot: s.root }, { vaultItemKey: 1, vaultRoot: s.root }]) {
      await s.tab.menuCommand('status', arg);
      await s.tab.menuCommand('open', arg);
    }
    assert.equal(ui.ran.length, 1);
    assert.deepEqual(ui.warnings, []);
  } finally {
    await s.host.dispose();
  }
});

test('the menu of a row or card: Open Item, then the four changes, in the vault tab only and not in the palette', () => {
  const { contributes } = require('../package.json');
  const ids = Object.keys(VAULT_ROW_MENU);
  const titles = ids.map((id) => contributes.commands.find((c) => c.command === id)?.title);
  assert.deepEqual(titles, ['Open Item', 'Change Status…', 'Change Priority…', 'Assign…', 'Labels…']);
  const entries = contributes.menus['webview/context'].filter((m) => m.command.startsWith('claudeSessions.vault.row.'));
  assert.deepEqual(entries.map((m) => m.command), ids);
  assert.deepEqual([...entries].sort((a, b) => a.group.localeCompare(b.group)).map((m) => m.command), ids, 'the groups keep that order');
  for (const m of entries) assert.equal(m.when, "webviewId == 'claudeSessions.vaultTab' && webviewSection == 'vaultItem'");
  for (const id of ids) assert.equal(contributes.menus.commandPalette.find((m) => m.command === id)?.when, 'false');
});
