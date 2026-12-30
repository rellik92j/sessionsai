// SA-498: an item's status, priority, assignee and labels changed from its row or card in the vault's tab, and from its
// row in the Agent Vault view (SA-513).
// out/vaultTab.js, out/vaultItemPanel.js and out/vaultItemEditor.js against a fake vscode module, with the real
// AgentVaultHost on throwaway vaults. The panel's own edits are in vaultItemPanel.test.js. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./helpers/gitAnswers');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { makeBigVault } = require('./helpers/bigVault');
const { withFakeVscode } = require('./helpers/vaultVscode');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const RULES = path.join(EXT, BUNDLED_RULES_PATH);
const { BriefVaultService } = require('./helpers/briefVault');
const rules = require(RULES);

const ui = { panels: [], warnings: [], ran: [], pick: undefined, input: undefined, confirm: undefined };
const { VaultTab, VaultView, VAULT_ROW_MENU, OPEN_VAULT_ITEM_COMMAND, ROW_PICKER_CONTEXT, SESSION_PICKER_CONTEXT, ITEM_PICKER_CONTEXT, FOCUS_ITEM_PANEL_COMMAND, RowPickers, menuWebview, VaultItemPanels, VaultItemEditor, KEYBOARD_SETTLES_MS } = withFakeVscode(ui, () => ({
  ...require('../out/vaultTab'),
  ...require('../out/rowPickers'),
  ...require('../out/vaultRowMenu'),
  ...require('../out/vaultView'),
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
  const svc = new BriefVaultService({ log: () => undefined });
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
  const svc = new BriefVaultService({ log: () => undefined });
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

function resetUi() {
  Object.assign(ui, { pick: undefined, input: undefined, confirm: undefined, run: undefined, elsewhere: undefined });
  ui.warnings.length = 0;
  ui.ran.length = 0;
}

const newHost = (folder) =>
  new AgentVaultHost({
    load: () => ({ host: require(HOST), rules }),
    folder,
    probe: { isDirectory: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false, isFile: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });

async function setup(make = makeVault) {
  const root = await make();
  let folder = root;
  const host = newHost(() => folder);
  const log = () => undefined;
  const editor = new VaultItemEditor({ host, log });
  const deps = { extensionUri: { fsPath: EXT }, host, editor, log };
  const tab = new VaultTab({ ...deps, folder: () => folder });
  const panels = new VaultItemPanels({ ...deps, pickers: new RowPickers(ITEM_PICKER_CONTEXT), revealInOS: async () => undefined });
  resetUi();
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

// ---------- two vaults with the same key (SA-644) ----------

/** No edit is left marked as running. */
const noneLeft = ({ editing, inTurn }) => assert.deepEqual([[...editing], [...inTurn.keys()]], [[], []]);

/** ONE, the vault of `s`, with the priority picker of its SA-1 open, asked for in the tab or in the item's panel. */
async function pickerOpenInOne(s, where) {
  let choose;
  ui.pick = (rows) => new Promise((resolve) => (choose = (priority) => resolve(rows.find((r) => r.priority === priority))));
  let over;
  if (where === 'tab') over = s.menu('priority', 'SA-1');
  else {
    s.panels.open('SA-1');
    const panel = ui.panels.at(-1);
    panel.send({ type: 'pickPriority' });
    over = waitFor(() => panel.posts.some((m) => m.type === 'editResult' && m.op === 'priority'), "the panel's edit to end");
  }
  await waitFor(() => choose, "ONE's picker");
  return { choose, over };
}

for (const where of ['tab', 'panel']) {
  test(`an edit in one vault is written while a picker of another's item with the same key is open, asked for in the ${where}`, async () => {
    const s = await setup();
    const { editor } = s.tab.deps;
    const two = await makeVault();
    try {
      const before = file(s.root, 'SA-1');
      const one = await pickerOpenInOne(s, where);
      await s.switchTo(two);
      await s.shows();
      ui.pick = (rows) => rows.find((r) => r.priority === 'low');
      await s.menu('priority', 'SA-1', two);
      assert.deepEqual(ui.warnings, []);
      assert.match(file(two, 'SA-1'), /^priority: low$/m);
      // From the item's panel, which goes by the vault open now.
      s.panels.open('SA-1');
      const panel = ui.panels.at(-1);
      panel.posts.length = 0;
      ui.pick = (rows) => rows.find((r) => r.status === 'blocked');
      panel.send({ type: 'pickStatus' });
      await waitFor(() => panel.posts.some((m) => m.type === 'editResult' && m.op === 'status'), "the panel's answer");
      assert.match(file(two, 'SA-1'), /^status: blocked$/m);
      assert.equal(editor.editing.size, 1, "ONE's own is still running");

      // ONE's is over: refused, since its vault is no longer open, and nothing of it is left.
      const written = file(two, 'SA-1');
      one.choose('high');
      await one.over;
      assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: The agent vault folder changed while this edit was open. Nothing was changed.']);
      assert.deepEqual([file(s.root, 'SA-1'), file(two, 'SA-1')], [before, written]);
      noneLeft(editor);
    } finally {
      await s.host.dispose();
    }
  });
}

test('an edit given up after the vault folder changed leaves its item free once its vault is open again', async () => {
  const s = await setup();
  try {
    const one = await pickerOpenInOne(s, 'tab');
    await s.switchTo(await makeVault());
    await s.switchTo(s.root);
    await s.shows();
    // Still one edit at a time in ONE, although its folder was another in between.
    await s.menu('status', 'SA-1');
    assert.deepEqual(ui.warnings.splice(0), ['Could not change the status of SA-1: Another change to this item is still being made.']);
    await s.switchTo(await makeVault());
    one.choose(undefined);
    await one.over;
    noneLeft(s.tab.deps.editor);
    await s.switchTo(s.root);
    await s.shows();
    ui.pick = (rows) => rows.find((r) => r.priority === 'high');
    await s.menu('priority', 'SA-1');
    assert.deepEqual(ui.warnings, []);
    assert.match(file(s.root, 'SA-1'), /^priority: high$/m);
  } finally {
    await s.host.dispose();
  }
});

test('one vault opened through a link and by its own folder is one vault: its item has one edit at a time', async () => {
  const s = await setup();
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-link-')), 'vault');
  temps.push(path.dirname(link));
  fs.symlinkSync(s.root, link, 'junction');
  try {
    const one = await pickerOpenInOne(s, 'tab');
    await s.switchTo(link);
    await s.shows();
    ui.pick = () => assert.fail('a picker opened');
    await s.menu('priority', 'SA-1', link);
    assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: Another change to this item is still being made.']);
    one.choose(undefined);
    await one.over;
    noneLeft(s.tab.deps.editor);
  } finally {
    await s.host.dispose();
    fs.unlinkSync(link);
  }
});

test("a card is moved in one vault after the move of another's card with the same key failed", async () => {
  const s = await setup();
  const two = await makeVault();
  const { transition } = s.host;
  try {
    const before = file(s.root, 'SA-1');
    let fail;
    s.host.transition = () => new Promise((_, reject) => (fail = () => reject(new Error('the write lock is held'))));
    const inOne = drop(s);
    await waitFor(() => fail, "ONE's write to start");
    await s.switchTo(two);
    await s.shows();
    s.host.transition = transition;
    const inTwo = drop(s, { root: two, to: 'blocked' });
    // A second move of ONE's card is still given up with the first. It says so itself, since the page has loaded again.
    const again = drop(s, { to: 'done' });
    fail();
    assert.deepEqual((await Promise.all([inOne, inTwo, again])).map((m) => m.ok), [false, true, false]);
    assert.deepEqual(ui.warnings, [
      'Could not change the status of SA-1: the write lock is held',
      'Could not change the status of SA-1: its move before this one was not saved, so this one was not made.',
    ]);
    assert.match(file(two, 'SA-1'), /^status: blocked$/m);
    assert.equal(file(s.root, 'SA-1'), before);
    noneLeft(s.tab.deps.editor);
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

// ---------- a card dragged to another column (SA-518) ----------

let moves = 0;
/** What the page sends when a card is dropped, and the answer to it. */
async function drop(s, more = {}) {
  const msg = { type: 'move', id: String(++moves), key: 'SA-1', root: s.root, from: 'todo', to: 'in_progress', ...more };
  const page = ui.panels.at(-1);
  page.send(msg);
  await waitFor(() => page.posts.some((m) => m.type === 'moveEnded' && m.id === msg.id), 'the answer to the drop');
  return page.posts.find((m) => m.type === 'moveEnded' && m.id === msg.id);
}
const columnOf = (model, key) => model.board.columns.find((_, i) => model.board.together[0].cells[i].includes(key))?.status;

test('a dropped card is moved, and the page gets its rows before the answer', async () => {
  const s = await setup();
  try {
    const n = s.page.posts.length;
    assert.deepEqual(await drop(s), { type: 'moveEnded', id: String(moves), key: 'SA-1', ok: true });
    const posts = s.page.posts.slice(n);
    const at = posts.findIndex((m) => m.edited);
    assert.deepEqual(posts[at].edited, { key: 'SA-1', say: 'SA-1 is now In Progress', move: String(moves) });
    assert.equal(columnOf(posts[at].state.model, 'SA-1'), 'in_progress');
    assert.ok(at < posts.findIndex((m) => m.type === 'moveEnded'));
    assert.match(file(s.root, 'SA-1'), /^status: in_progress$/m);
    assert.deepEqual(ui.warnings, []);
  } finally {
    await s.host.dispose();
  }
});

test('a dropped card is refused, with a warning and nothing written, when it can no longer go there', async () => {
  const s = await setup();
  const other = await makeVault();
  try {
    const refused = async (more, warning) => {
      const before = [s.root, other].map((r) => file(r, 'SA-1'));
      ui.warnings.length = 0;
      assert.equal((await drop(s, more)).ok, false);
      assert.equal(ui.warnings.length, 1);
      assert.match(ui.warnings[0], warning);
      assert.deepEqual([s.root, other].map((r) => file(r, 'SA-1')), before);
    };
    await refused({ to: 'in_review' }, /^Could not change the status of SA-1: The vault's workflow has no move from To do to In review\.$/);
    await refused({ to: 'someday' }, /no move from To do to Someday/);
    await refused({ to: 'todo' }, /no move from To do to To do/);
    await refused({ key: 'SA-99' }, /SA-99 is no longer in the vault/);
    await refused({ root: other }, /The agent vault folder changed since this item was shown\. Nothing was changed\.$/);
    // Another writer got there first, also when the workflow would allow the move from there.
    await byAnotherWriter(s.root, (svc) => svc.transition('SA-1', 'blocked'));
    await refused({}, /^Could not change the status of SA-1: it moved to Blocked while you were dragging it\. Nothing was changed\.$/);
    // The vault refuses the write itself.
    s.host.transition = async () => {
      throw new Error('the write lock is held');
    };
    await refused({ from: 'blocked' }, /^Could not change the status of SA-1: the write lock is held$/);

    // A message that names no card, vault or status is no drop.
    const n = s.page.posts.length;
    ui.warnings.length = 0;
    for (const bad of [{ key: '../SA-1' }, { key: 1 }, { root: undefined }, { from: null }, { to: 7 }, { id: 3 }]) s.page.send({ type: 'move', id: 'x', key: 'SA-1', root: s.root, from: 'blocked', to: 'todo', ...bad });
    await settle();
    assert.equal(s.page.posts.slice(n).filter((m) => m.type === 'moveEnded').length, 0);
    assert.deepEqual(ui.warnings, []);
  } finally {
    await s.host.dispose();
  }
});

test('a card dropped while another is being saved waits for it, and so does the same card', async () => {
  const s = await setup();
  try {
    let go;
    const transition = s.host.transition.bind(s.host);
    s.host.transition = (...args) => new Promise((resolve) => (go = () => resolve(transition(...args))));
    const first = drop(s);
    await waitFor(() => go, 'the first write to start');
    s.host.transition = transition;
    // From a page that loaded again since, and shows the card where it was.
    const again = drop(s, { to: 'blocked' });
    const other = drop(s, { key: 'SA-2', to: 'blocked' });
    // Any other change to a card that is being saved, or waits to be, is refused.
    await s.menu('priority', 'SA-1');
    await s.menu('priority', 'SA-2');
    assert.deepEqual(ui.warnings.splice(0), ['SA-1', 'SA-2'].map((key) => `Could not change the priority of ${key}: Another change to this item is still being made.`));
    assert.match(file(s.root, 'SA-2'), /^status: todo$/m);
    go();
    assert.deepEqual([(await first).ok, (await again).ok, (await other).ok], [true, false, true]);
    assert.deepEqual(ui.warnings, ['Could not change the status of SA-1: it moved to In progress while you were dragging it. Nothing was changed.']);
    assert.match(file(s.root, 'SA-1'), /^status: in_progress$/m);
    assert.match(file(s.root, 'SA-2'), /^status: blocked$/m);
  } finally {
    await s.host.dispose();
  }
});

// ---------- a card ranked within its column (SA-527) ----------

/** What the page sends when a card is ranked, by a drop or from the keyboard, and the answer to it. */
async function rank(s, key, place, more = {}) {
  const msg = { type: 'rank', id: String(++moves), key, root: s.root, status: 'todo', ...place, ...more };
  s.page.send(msg);
  await waitFor(() => s.page.posts.some((m) => m.type === 'moveEnded' && m.id === msg.id), 'the answer to the ranking');
  return s.page.posts.find((m) => m.type === 'moveEnded' && m.id === msg.id).ok;
}

/** SA-1 to SA-10, some of them ranked: to do 5 2 | 1 3 4 6, in progress 8 | 7, done 9 | 10, as `|` ends the ranked ones. */
async function makeRanked() {
  const ranks = { 5: 1024, 8: 2048, 2: 3072, 9: 4096 };
  const statuses = { 7: 'in_progress', 8: 'in_progress', 9: 'done', 10: 'done' };
  const root = await makeBigVault(Array.from({ length: 10 }, (_, i) => ({ summary: `Synthetic item ${i + 1}`, status: statuses[i + 1] ?? 'todo', rank: ranks[i + 1] })));
  temps.push(root);
  return root;
}
const updatedOf = (text) => /^updated: (.*)$/m.exec(text)[1];
const filesOf = (root) => Object.fromEntries(fs.readdirSync(path.join(root, 'items')).map((f) => [f.slice(0, -3), fs.readFileSync(path.join(root, 'items', f), 'utf8')]));
/** Each column's keys as numbers, in the order of the desktop app's board, from the vault as another program reads it. */
const boardOf = (root) =>
  byAnotherWriter(root, async (svc) => {
    const [{ columns }] = rules.boardLanes(svc.listItems({ limit: 500 }).items, ['SA'], false);
    return Object.fromEntries(columns.map((c) => [c.status, c.items.map((i) => Number(i.key.slice(3))).join(' ')]));
  });

test('a ranked card goes where it was dropped, writing only the items that need a rank', async () => {
  const s = await setup(makeRanked);
  try {
    const between = [];
    const { moveItem } = s.host;
    s.host.moveItem = (key, position) => (between.push(position), moveItem.call(s.host, key, position));
    let board = await boardOf(s.root);
    assert.deepEqual([board.todo, board.in_progress, board.done], ['5 2 1 3 4 6', '8 7', '9 10']);
    // Each: the card, where, the column after, the files written, and what core was asked for.
    for (const [key, place, status, want, written, position] of [
      ['SA-6', { after: 'SA-5' }, 'todo', '5 6 2 1 3 4', ['SA-6'], { after: 'SA-5', before: 'SA-8' }],
      ['SA-3', { before: 'SA-5' }, 'todo', '3 5 6 2 1 4', ['SA-3'], { before: 'SA-5' }],
      ['SA-5', { after: 'SA-1' }, 'todo', '3 6 2 1 5 4', ['SA-1', 'SA-5'], { after: 'SA-1', before: 'SA-4' }],
      ['SA-3', { after: 'SA-4' }, 'todo', '6 2 1 5 4 3', ['SA-3', 'SA-4'], { after: 'SA-4', before: 'SA-7' }],
      ['SA-8', { after: 'SA-7' }, 'in_progress', '7 8', ['SA-7', 'SA-8'], {}],
      ['SA-10', { before: 'SA-9' }, 'done', '10 9', ['SA-10'], { before: 'SA-9' }],
    ]) {
      const what = `${key} ${JSON.stringify(place)}`;
      const before = filesOf(s.root);
      const n = s.page.posts.length;
      assert.equal(await rank(s, key, place, { status }), true, what);
      const after = filesOf(s.root);
      const changed = Object.keys(after).filter((k) => after[k] !== before[k]);
      assert.deepEqual(changed.sort(), written, what);
      assert.deepEqual(changed.filter((k) => updatedOf(after[k]) !== updatedOf(before[k])), [key], `${what}: Updated`);
      assert.deepEqual(between.at(-1), position, what);
      const was = board;
      board = await boardOf(s.root);
      assert.deepEqual(board, { ...was, [status]: want }, what);
      // The page has the new order, with every rank just given, before it hears that the write is over.
      const posts = s.page.posts.slice(n);
      const at = posts.findIndex((m) => m.edited);
      assert.deepEqual(posts[at].edited, { key, say: `${key} is saved in its new place`, move: String(moves) });
      assert.ok(at < posts.findIndex((m) => m.type === 'moveEnded'));
      const { columns, together } = posts[at].state.model.board;
      for (const [i, c] of columns.entries()) assert.equal(together[0].cells[i].map((k) => k.slice(3)).join(' '), board[c.status], `${what}: ${c.status}`);
    }
    // Where it is already: nothing is written, but the page is told, since the cards it shows can be older.
    const before = filesOf(s.root);
    const n = between.length;
    assert.equal(await rank(s, 'SA-2', { after: 'SA-6' }), true);
    assert.equal(await rank(s, 'SA-2', { before: 'SA-1' }), true);
    assert.equal(between.length, n);
    assert.deepEqual(filesOf(s.root), before);
    assert.deepEqual(ui.warnings, []);
  } finally {
    await s.host.dispose();
  }
});

test('a card is not ranked, and nothing is written, once it or the card beside it has left the column', async () => {
  const s = await setup(makeRanked);
  const other = await makeRanked();
  try {
    const refused = async (place, warning, more) => {
      const before = [s.root, other].map(filesOf);
      ui.warnings.length = 0;
      assert.equal(await rank(s, 'SA-1', place, more), false);
      assert.equal(ui.warnings.length, 1);
      assert.match(ui.warnings[0], warning);
      assert.deepEqual([s.root, other].map(filesOf), before);
    };
    await byAnotherWriter(s.root, async (svc) => {
      await svc.transition('SA-3', 'blocked');
      await svc.transition('SA-4', 'done');
      await svc.deleteItem('SA-6');
    });
    await refused({ after: 'SA-3' }, /^Could not change the rank of SA-1: SA-3, which it was to go next to, moved to Blocked\. Nothing was changed\.$/);
    await refused({ before: 'SA-4' }, /SA-4, which it was to go next to, moved to Done\. Nothing was changed\.$/);
    await refused({ after: 'SA-6' }, /SA-6, which it was to go next to, is no longer in the vault\. Nothing was changed\.$/);
    await refused({ after: 'SA-5' }, /The agent vault folder changed since this item was shown\. Nothing was changed\.$/, { root: other });
    fs.writeFileSync(path.join(s.root, 'items', 'SA-2.md'), 'not an item');
    await refused({ after: 'SA-2' }, /SA-2 is in the agent vault, but its file could not be read/);
    // The write itself fails.
    const { moveItem } = s.host;
    s.host.moveItem = async () => {
      throw new Error('the write lock is held');
    };
    await refused({ before: 'SA-5' }, /^Could not change the rank of SA-1: the write lock is held$/);
    s.host.moveItem = moveItem;
    await byAnotherWriter(s.root, (svc) => svc.transition('SA-1', 'in_progress'));
    await refused({ after: 'SA-5' }, /^Could not change the rank of SA-1: it moved to In progress before its new place was saved\. Nothing was changed\.$/);
    await byAnotherWriter(s.root, (svc) => svc.deleteItem('SA-1'));
    await refused({ after: 'SA-5' }, /SA-1 is no longer in the vault/);

    // A message that does not name one card and one other beside it is none.
    const n = s.page.posts.length;
    ui.warnings.length = 0;
    const good = { type: 'rank', id: 'x', key: 'SA-5', root: s.root, status: 'todo' };
    for (const bad of [{}, { after: 'SA-5' }, { after: 'SA-2', before: 'SA-3' }, { after: '../SA-2' }, { before: 2 }, { before: null }, { after: 'SA-2', key: 1 }, { after: 'SA-2', root: null }, { after: 'SA-2', status: 7 }, { after: 'SA-2', id: 3 }]) s.page.send({ ...good, ...bad });
    await settle();
    assert.equal(s.page.posts.slice(n).filter((m) => m.type === 'moveEnded').length, 0);
    assert.deepEqual(ui.warnings, []);
  } finally {
    await s.host.dispose();
  }
});

test('cards ranked while another is being saved end up in the order they were ranked in, whatever becomes of the others', async () => {
  // Each: what is asked for without waiting for an answer, then the answers and the columns they lead to.
  const rankOf = (key, place, more) => ({ type: 'rank', key: `SA-${key}`, status: 'todo', ...place, ...more });
  const [after, before] = [(n) => ({ after: `SA-${n}` }), (n) => ({ before: `SA-${n}` })];
  for (const [what, asked, oks, todo, warnings = [], failing] of [
    ['down, between two', [rankOf(2, after(1)), rankOf(5, after(3)), rankOf(2, after(3))], [true, true, true], '1 3 2 5 4 6'],
    ['down, to the end', [rankOf(5, after(2)), rankOf(1, after(6)), rankOf(3, after(6))], [true, true, true], '2 5 4 6 3 1'],
    ['up', [rankOf(5, after(2)), rankOf(6, before(1)), rankOf(4, before(1))], [true, true, true], '2 5 6 4 1 3'],
    ['up, to the top', [rankOf(1, after(3)), rankOf(6, before(5)), rankOf(4, before(5))], [true, true, true], '6 4 5 2 3 1'],
    ['one that fails', [rankOf(5, after(2)), rankOf(1, after(6)), rankOf(3, after(6))], [false, true, true], '5 2 4 6 3 1', [/^Could not change the rank of SA-5: the write lock is held$/], 'SA-5'],
    ['the same card twice', [rankOf(5, after(1)), rankOf(4, after(1)), rankOf(5, after(4))], [true, true, true], '2 1 4 5 3 6'],
    ['the same card twice, the first one failing', [rankOf(5, after(1)), rankOf(4, after(1)), rankOf(5, after(4))], [false, true, false], '5 2 1 4 3 6', [/^Could not change the rank of SA-5: the write lock is held$/], 'SA-5'],
    ['its neighbour then moved to another column', [rankOf(5, after(2)), rankOf(6, after(1)), { type: 'move', key: 'SA-1', from: 'todo', to: 'in_progress' }], [true, true, true], '2 5 6 3 4'],
  ]) {
    const s = await setup(makeRanked);
    try {
      const { moveItem } = s.host;
      s.host.moveItem = async (...args) => {
        if (args[0] === failing) throw new Error('the write lock is held');
        return moveItem.apply(s.host, args);
      };
      const n = s.page.posts.length;
      const ids = asked.map((msg) => {
        const id = String(++moves);
        s.page.send({ id, root: s.root, ...msg });
        return id;
      });
      const ended = () => s.page.posts.slice(n).filter((m) => m.type === 'moveEnded');
      await waitFor(() => ended().length === ids.length, `the answers: ${what}`);
      assert.deepEqual(ended().map((m) => [m.id, m.ok]), ids.map((id, i) => [id, oks[i]]), what);
      assert.equal((await boardOf(s.root)).todo, todo, what);
      assert.equal(ui.warnings.length, warnings.length, what);
      warnings.forEach((w, i) => assert.match(ui.warnings[i], w));
    } finally {
      await s.host.dispose();
    }
  }
});

test('cards that wait to be saved are saved all the same when the tab is closed', async () => {
  const s = await setup(makeRanked);
  try {
    for (const [key, after] of [['SA-5', 'SA-2'], ['SA-1', 'SA-6'], ['SA-3', 'SA-6']]) s.page.send({ type: 'rank', id: String(++moves), key, root: s.root, status: 'todo', after });
    s.page.close();
    await waitFor(() => !s.tab.deps.editor.inTurn.size, 'the rankings to end');
    assert.equal((await boardOf(s.root)).todo, '2 5 4 6 3 1');
    assert.deepEqual(ui.warnings, []);
    assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' }, 'the vault is let go of after the last one');
  } finally {
    await s.host.dispose();
  }
});

/** Three cards moved one right after the other, as the page asks for them, and what the vault has once all are saved. */
const THREE = [
  ['drops', [['SA-1', 'in_progress'], ['SA-3', 'blocked'], ['SA-4', 'done']].map(([key, to]) => ({ type: 'move', key, from: 'todo', to })), { todo: '5 2 6', blocked: '3' }],
  ['rankings', [['SA-5', 'SA-2'], ['SA-1', 'SA-6'], ['SA-3', 'SA-6']].map(([key, after]) => ({ type: 'rank', key, status: 'todo', after })), { todo: '2 5 4 6 3 1' }],
];
const ask = (s, asked) => asked.forEach((msg) => s.page.send({ id: String(++moves), root: s.root, ...msg }));

for (const [what, asked, want] of THREE) {
  test(`${what} that wait their turn are saved when the window closes, before dispose returns`, async () => {
    for (const locked of [false, true]) {
      const s = await setup(makeRanked);
      // Another program holds the vault's write lock for a while.
      const lock = path.join(s.root, '.write-lock');
      if (locked) fs.mkdirSync(lock);
      ask(s, asked);
      const disposing = s.host.dispose();
      // Asked for once the window is closing: not begun.
      ask(s, [{ type: 'move', key: 'SA-2', from: 'todo', to: 'blocked' }]);
      if (locked) {
        await settle(500);
        fs.rmdirSync(lock);
      }
      await disposing;
      const board = await boardOf(s.root);
      for (const [status, keys] of Object.entries(want)) assert.equal(board[status], keys, `${status}, ${locked ? 'locked' : 'not locked'}`);
      assert.deepEqual(ui.warnings, ['Could not change the status of SA-2: The window is closing. Nothing was changed.']);
      assert.deepEqual(s.host.state, { kind: 'closed' });
      assert.throws(() => s.host.acquire(), /disposed/);
    }
  });
}

test('a move that hangs does not hold up the closing window for ever, and the moves after it are not begun', async () => {
  const s = await setup(makeRanked);
  let fail;
  let begun = 0;
  s.host.transition = () => (begun++, new Promise((_, reject) => (fail = reject)));
  const before = filesOf(s.root);
  ask(s, THREE[0][1]);
  await waitFor(() => begun, 'the first write to start');
  await s.host.dispose(100);
  assert.deepEqual(s.host.state, { kind: 'closed' });
  fail(new Error('a synthetic end'));
  await waitFor(() => !s.tab.deps.editor.inTurn.size, 'the moves to end');
  assert.equal(begun, 1);
  assert.deepEqual(ui.warnings.map((w) => /^Could not change the status of (SA-\d+): /.exec(w)[1]), ['SA-1', 'SA-3', 'SA-4']);
  assert.deepEqual(filesOf(s.root), before);
});

test('a move given up since the one before it of the same card failed says so, unless the first warning covers it', async () => {
  const rankAfter = (n) => ({ type: 'rank', key: 'SA-5', status: 'todo', after: `SA-${n}` });
  const dropOn = (to) => ({ type: 'move', key: 'SA-5', from: 'todo', to });
  const RELOAD = 'the page loads again';
  const failed = (op) => `Could not change the ${op} of SA-5: the write lock is held`;
  const givenUp = (op) => `Could not change the ${op} of SA-5: its move before this one was not saved, so this one was not made.`;
  for (const [asked, warnings] of [
    // Presses that follow each other in one page.
    [[rankAfter(1), rankAfter(3), rankAfter(4)], [failed('rank')]],
    // The page that loaded since shows the card where it was.
    [[rankAfter(1), RELOAD, dropOn('blocked')], [failed('rank'), givenUp('status')]],
    [[rankAfter(1), RELOAD, rankAfter(3)], [failed('rank'), givenUp('rank')]],
    [[rankAfter(1), RELOAD, rankAfter(3), rankAfter(4)], [failed('rank'), givenUp('rank')]],
    [[dropOn('in_progress'), RELOAD, dropOn('blocked')], [failed('status'), givenUp('status')]],
    // Dropped on another column, then ranked in it.
    [[dropOn('in_progress'), { ...rankAfter(7), status: 'in_progress' }], [failed('status'), givenUp('rank')]],
  ]) {
    const s = await setup(makeRanked);
    const what = JSON.stringify(asked);
    try {
      const before = filesOf(s.root);
      let fail;
      let begun = 0;
      s.host.moveItem = s.host.transition = () => (begun++, new Promise((_, reject) => (fail = () => reject(new Error('the write lock is held')))));
      for (const msg of asked) {
        if (msg === RELOAD) {
          await waitFor(() => fail, 'the first write to start');
          await s.shows();
        } else ask(s, [msg]);
      }
      const n = s.page.posts.length;
      await waitFor(() => fail, 'the first write to start');
      fail();
      const count = asked.filter((msg) => msg !== RELOAD).length;
      const ended = () => s.page.posts.slice(n).filter((m) => m.type === 'moveEnded');
      await waitFor(() => ended().length === count, `the answers: ${what}`);
      assert.deepEqual(ended().map((m) => m.ok), Array(count).fill(false), what);
      assert.deepEqual(ui.warnings, warnings, what);
      assert.equal(begun, 1, what);
      assert.deepEqual(filesOf(s.root), before, what);
    } finally {
      await s.host.dispose();
    }
  }
});

test('another program that moves a card just before the write is not written over, and no card lands in the wrong place', async () => {
  // Each: what moves between the host's read and its write, then what the ranking of SA-6 between SA-1 and SA-3 leads to.
  for (const [key, status, ok, warning, column] of [
    ['SA-6', 'in_review', true, /^SA-6 was ranked, but another program had just moved it to In review\. It keeps that status\.$/, '5 2 1 3 4'],
    ['SA-1', 'done', false, /^Could not change the rank of SA-6: Cannot place SA-6 after SA-1 and before SA-3/, '5 2 3 4 6'],
    ['SA-1', 'in_review', true, undefined, '5 2 6 3 4'],
    ['SA-3', 'done', true, undefined, '5 2 1 6 4'],
  ]) {
    const s = await setup(makeRanked);
    try {
      const { moveItem } = s.host;
      let moved;
      s.host.moveItem = async (...args) => {
        await byAnotherWriter(s.root, async (svc) => {
          if (status === 'in_review') await svc.transition(key, 'in_progress');
          await svc.transition(key, status);
        });
        moved = filesOf(s.root);
        return moveItem.apply(s.host, args);
      };
      const what = `${key} to ${status}`;
      assert.equal(await rank(s, 'SA-6', { after: 'SA-1' }), ok, what);
      assert.equal(ui.warnings.length, warning ? 1 : 0, what);
      if (warning) assert.match(ui.warnings[0], warning);
      if (!ok) assert.deepEqual(filesOf(s.root), moved, `${what}: nothing written`);
      assert.match(file(s.root, key), new RegExp(`^status: ${status}$`, 'm'), what);
      assert.equal((await boardOf(s.root)).todo, column, what);
    } finally {
      await s.host.dispose();
    }
  }
});

for (const [how, leave] of [
  ['loads again', () => undefined],
  ['is hidden', (p) => p.hide()],
  ['is closed', (p) => p.close()],
]) {
  test(`a drop is still saved when its page ${how} meanwhile, and the next page shows what is on disk`, async () => {
    const s = await setup();
    try {
      let go;
      const transition = s.host.transition.bind(s.host);
      s.host.transition = (...args) => new Promise((resolve) => (go = () => resolve(transition(...args))));
      s.page.send({ type: 'move', id: 'old', key: 'SA-1', root: s.root, from: 'todo', to: 'in_progress' });
      await waitFor(() => go, 'the write to start');
      leave(s.page);
      const n = s.page.posts.length;
      if (how === 'loads again') {
        await s.shows();
        const shown = s.page.posts.slice(n).filter((m) => m.state?.kind === 'open');
        assert.deepEqual(new Set(shown.map((m) => columnOf(m.state.model, 'SA-1'))), new Set(['todo']), 'not saved yet: where it is on disk');
      }
      go();
      await waitFor(() => /^status: in_progress$/m.test(file(s.root, 'SA-1')), 'the write');
      await waitFor(() => !s.tab.deps.editor.editing.size, 'the edit to end');
      if (how !== 'loads again') assert.equal(s.page.posts.length, n, 'nothing is sent to a page that has gone');
      assert.deepEqual(ui.warnings, []);
      if (how === 'is closed') s.tab.open();
      else if (how === 'is hidden') s.page.show();
      const page = ui.panels.at(-1);
      const from = page.posts.length;
      page.send({ type: 'ready', view: null, seq: 0 });
      await waitFor(() => page.posts.slice(from).some((m) => m.state?.kind === 'open' && !m.state.updating), 'the rows');
      for (const m of page.posts.slice(from)) if (m.state?.kind === 'open') assert.equal(columnOf(m.state.model, 'SA-1'), 'in_progress');
    } finally {
      await s.host.dispose();
    }
  });
}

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

test('the menu of a row or card: Open Item, then the four changes, in the vault tab and the Agent Vault view and not in the palette', () => {
  const { contributes } = require('../package.json');
  const ids = Object.keys(VAULT_ROW_MENU);
  const titles = ids.map((id) => contributes.commands.find((c) => c.command === id)?.title);
  assert.deepEqual(titles, ['Open Item', 'Change Status…', 'Change Priority…', 'Assign…', 'Labels…']);
  const entries = contributes.menus['webview/context'].filter((m) => m.command.startsWith('claudeSessions.vault.row.'));
  assert.deepEqual(entries.map((m) => m.command), ids);
  assert.deepEqual([...entries].sort((a, b) => a.group.localeCompare(b.group)).map((m) => m.command), ids, 'the groups keep that order');
  for (const m of entries) assert.equal(m.when, "(webviewId == 'claudeSessions.vaultTab' || webviewId == 'claudeSessions.vault') && webviewSection == 'vaultItem'");
  for (const id of ids) assert.equal(contributes.menus.commandPalette.find((m) => m.command === id)?.when, 'false');
});

// ---------- from a row of the Agent Vault view (SA-513) ----------

/** The view, showing the vault, and what an edit does to the keyboard in `steps()`. */
async function setupView() {
  const root = await makeVault();
  let folder = root;
  const host = newHost(() => folder);
  resetUi();
  const pickers = new RowPickers();
  const view = new VaultView({ fsPath: EXT }, host, { editor: new VaultItemEditor({ host, log: () => undefined }), pickers }, () => undefined);
  const on = {};
  const posts = [];
  const page = {
    visible: true,
    webview: { html: '', cspSource: 'vscode-resource:', asWebviewUri: (u) => u.fsPath, onDidReceiveMessage: (fn) => void (on.message = fn), postMessage: async (m) => void posts.push(m) },
    onDidChangeVisibility: (fn) => void (on.visibility = fn),
    onDidDispose: () => undefined,
  };
  view.resolveWebviewView(page);
  const s = {
    root,
    host,
    view,
    page,
    posts,
    pickers,
    shown: () => posts.findLast((m) => m.type === 'state')?.state,
    rows: (group) => s.shown().model.groups.find((g) => g.status === group).rows.map((r) => r.key),
    menu: (what, key, from = root) => view.menuCommand(what, { webview: 'claudeSessions.vault', webviewSection: 'vaultItem', vaultItemKey: key, vaultRoot: from }),
    hide() {
      page.visible = false;
      on.visibility();
    },
    /** What the page says when it gets or loses the keyboard; `menu` when it lost it to a right-click menu of its own. */
    keyboard: (has, menu = false) => on.message({ type: 'keyboard', on: has, menu }),
    /** What happened since the last call: 'on' and 'off' for the Escape binding's context, 'keyboard' when the view asks for it. */
    steps() {
      const names = { setContext: (key, value) => (assert.equal(key, ROW_PICKER_CONTEXT), value ? 'on' : 'off'), 'claudeSessions.vault.focus': () => 'keyboard' };
      return ui.ran.splice(0).map(([id, ...args]) => names[id]?.(...args) ?? id);
    },
    async switchTo(next) {
      folder = next;
      host.folderChanged();
      assert.deepEqual(await host.whenSettled(), { kind: 'open', root: next });
    },
  };
  on.message({ type: 'ready' });
  await waitFor(() => s.shown()?.kind === 'open', 'the rows');
  return s;
}

/** A step of the user's own in `ui.ran`, then the answer. */
const did = (name, answer) => (...args) => {
  ui.ran.push([name]);
  return typeof answer === 'function' ? answer(...args) : answer;
};

test('from the sidebar, the keyboard is asked for once the user has chosen and after a question, and never after a picker given up', async () => {
  const s = await setupView();
  try {
    assert.deepEqual(s.steps(), ['off'], 'a context left by an extension host that is gone is cleared');
    const { fresh, updateItem, transition } = s.host;
    s.host.fresh = (...args) => (ui.ran.push(['read']), fresh.apply(s.host, args));
    s.host.updateItem = (...args) => (ui.ran.push(['write']), updateItem.apply(s.host, args));
    s.host.transition = (...args) => (ui.ran.push(['write']), transition.apply(s.host, args));
    const picker = ['on', 'picker', 'off'];
    const box = ['on', 'box', 'off'];
    const pick = (match) => did('picker', (rows) => (typeof match === 'function' ? rows.find(match) : match));
    const other = pick((r) => r.value === 'other');
    const newLabel = did('picker', (rows) => rows.filter((r) => r.label.includes('New label')));
    const yes = did('question', (action) => action);
    for (const [name, what, key, answers, steps] of [
      ['a picker given up', 'priority', 'SA-1', { pick: pick() }, picker],
      ['a choice', 'priority', 'SA-1', { pick: pick((r) => r.priority === 'high') }, [...picker, 'keyboard', 'read', 'write']],
      ['the box given up', 'assignee', 'SA-1', { pick: other, input: did('box') }, [...picker, ...box]],
      ['a name typed, then a question', 'assignee', 'SA-3', { pick: other, input: did('box', 'second-agent'), confirm: yes }, [...picker, ...box, 'keyboard', 'question', 'keyboard', 'read', 'write']],
      ['the question given up', 'assignee', 'SA-3', { pick: pick((r) => r.value === null), confirm: did('question') }, [...picker, 'keyboard', 'question', 'keyboard']],
      ['the labels given up', 'labels', 'SA-1', { pick: did('picker') }, picker],
      ['labels ticked', 'labels', 'SA-1', { pick: did('picker', () => []) }, [...picker, 'keyboard', 'read', 'write']],
      ['a new label', 'labels', 'SA-1', { pick: newLabel, input: did('box', 'fresh') }, [...picker, ...box, 'keyboard', 'read', 'write']],
      ['a new label given up', 'labels', 'SA-1', { pick: newLabel, input: did('box') }, [...picker, ...box]],
      ['a status', 'status', 'SA-1', { pick: pick((r) => r.status === 'in_progress') }, [...picker, 'keyboard', 'read', 'write']],
    ]) {
      Object.assign(ui, { pick: undefined, input: undefined, confirm: undefined }, answers);
      await s.menu(what, key);
      assert.deepEqual(s.steps(), steps, name);
    }
    assert.deepEqual(ui.warnings, []);

    // Another writer moves the item while the status picker is open: the picker that asks again is one more.
    // It waits until the page has the keyboard VS Code is still handing on, which would close it (SA-526).
    let asked = 0;
    let gaveBack;
    ui.run = (id) => void (id === 'claudeSessions.vault.focus' && (gaveBack = performance.now()));
    ui.pick = did('picker', async (rows) => {
      if (asked++) {
        const waited = performance.now() - gaveBack;
        assert.ok(waited >= KEYBOARD_SETTLES_MS - 20, `the picker opened again after ${waited} ms`);
        return undefined;
      }
      await byAnotherWriter(s.root, (svc) => svc.transition('SA-1', 'blocked'));
      return rows.find((r) => r.status === 'done');
    });
    await s.menu('status', 'SA-1');
    assert.equal(asked, 2);
    assert.deepEqual(ui.warnings, []);
    ui.run = undefined;
    assert.deepEqual(s.steps(), [...picker, 'keyboard', 'read', ...picker]);

    // Hidden while the picker was open: asking for the keyboard would show the view again.
    ui.pick = did('picker', (rows) => (s.hide(), rows.find((r) => r.priority === 'low')));
    await s.menu('priority', 'SA-1');
    assert.deepEqual(s.steps(), [...picker, 'read', 'write']);
  } finally {
    await s.host.dispose();
  }
});

test('from the sidebar, a late question leaves the keyboard where the user went while the item was read again', async () => {
  const s = await setupView();
  try {
    const { fresh } = s.host;
    let meanwhile;
    s.host.fresh = async (...args) => {
      const read = await fresh.apply(s.host, args);
      await meanwhile();
      return read;
    };
    ui.run = (id) => void (id === 'claudeSessions.vault.focus' && s.keyboard(true));
    // The question takes the keyboard from the page too, which is not the user leaving.
    let closed = async () => undefined;
    ui.confirm = did('question', async () => (s.keyboard(false), await closed()));
    const next = { medium: ['high', 'low'], high: ['low', 'medium'], low: ['medium', 'high'] };
    let priority = 'medium';
    const late = async (left) => {
      const [byOther, mine] = next[priority];
      meanwhile = left;
      ui.pick = did('picker', async (rows) => {
        await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { priority: byOther }));
        return rows.find((r) => r.priority === mine);
      });
      // The menu had the keyboard, then the picker.
      s.keyboard(false);
      s.steps();
      await s.menu('priority', 'SA-1');
      priority = byOther;
      await waitFor(() => s.host.item('SA-1').priority === byOther, 'the other writer\'s priority');
      return s.steps();
    };
    const asked = ['on', 'picker', 'off', 'keyboard', 'question'];
    assert.deepEqual(await late(() => undefined), [...asked, 'keyboard'], 'the user stayed');
    assert.deepEqual(await late(() => s.keyboard(false)), asked, 'the user went to the editor');
    assert.deepEqual(await late(() => (s.keyboard(false), s.keyboard(true))), [...asked, 'keyboard'], 'the user went and came back');
    assert.deepEqual(await late(() => ((ui.elsewhere = true), s.keyboard(false))), [...asked, 'keyboard'], 'the user went to another program');
    ui.elsewhere = undefined;

    // Still in the view, with another row's menu or picker open, which the question closes: VS Code gives the keyboard to nobody.
    const menuOnly = () => s.keyboard(false, true);
    assert.deepEqual(await late(menuOnly), [...asked, 'keyboard'], "another row's menu is open");
    const otherPicker = async () => {
      menuOnly();
      let close;
      ui.pick = did('other picker', () => new Promise((resolve) => (close = resolve)));
      const other = s.menu('priority', 'SA-3');
      await waitFor(() => close, "the other row's picker");
      return () => (close(), other);
    };
    const before = ['on', 'picker', 'off', 'keyboard', 'on', 'other picker'];
    assert.deepEqual(await late(async () => void (closed = await otherPicker())), [...before, 'question', 'off', 'keyboard'], "another row's picker is open");
    closed = async () => undefined;
    // A click in the editor closes that picker, and the page, which had lost the keyboard already, says nothing more.
    assert.deepEqual(await late(async () => (await otherPicker())()), [...before, 'off', 'question'], "the user left from another row's picker");
    const opened = await late(() => (menuOnly(), s.menu('open', 'SA-3')));
    assert.deepEqual(opened, ['on', 'picker', 'off', 'keyboard', OPEN_VAULT_ITEM_COMMAND, 'question'], 'the user opened another item from its menu');
  } finally {
    await s.host.dispose();
  }
});

test("Escape's key binding is off again however a picker from the sidebar ends", async () => {
  const s = await setupView();
  try {
    s.steps();
    ui.pick = did('picker', () => Promise.reject(new Error('the picker failed')));
    await s.menu('priority', 'SA-1');
    assert.deepEqual(s.steps(), ['on', 'picker', 'off']);
    assert.deepEqual(ui.warnings.splice(0), ['Could not change the priority of SA-1: the picker failed']);
    ui.pick = did('picker', (rows) => rows.find((r) => r.value === 'other'));
    ui.input = did('box', () => Promise.reject(new Error('the box failed')));
    await s.menu('assignee', 'SA-1');
    assert.deepEqual(s.steps(), ['on', 'picker', 'off', 'on', 'box', 'off']);
    ui.warnings.length = 0;

    // VS Code refuses the context itself: the edit works all the same.
    ui.run = async (id) => {
      if (id === 'setContext') throw new Error('refused');
    };
    ui.pick = did('picker', (rows) => rows.find((r) => r.priority === 'high'));
    await s.menu('priority', 'SA-1');
    assert.deepEqual(s.steps(), ['on', 'picker', 'off', 'keyboard']);
    assert.match(file(s.root, 'SA-1'), /^priority: high$/m);
    ui.run = undefined;

    // The vault folder changes while the picker is open, and the user chooses, or gives up.
    const before = file(s.root, 'SA-1');
    const next = await makeVault();
    ui.pick = did('picker', async (rows) => (await s.switchTo(next), rows.find((r) => r.priority === 'low')));
    await s.menu('priority', 'SA-1');
    assert.deepEqual(s.steps(), ['on', 'picker', 'off', 'keyboard']);
    assert.match(ui.warnings.splice(0).join(), /^Could not change the priority of SA-1: The agent vault folder changed/);
    ui.pick = did('picker', async () => void (await s.switchTo(s.root)));
    await s.menu('priority', 'SA-1', next);
    assert.deepEqual(s.steps(), ['on', 'picker', 'off']);
    assert.deepEqual(ui.warnings, []);
    assert.equal(file(s.root, 'SA-1'), before);

    // The extension stops with a picker open: off at once, and nothing puts it on again.
    let close;
    ui.pick = did('picker', () => new Promise((resolve) => (close = resolve)));
    const open = s.menu('priority', 'SA-1');
    await waitFor(() => close, 'the picker');
    await s.pickers.dispose();
    assert.deepEqual(s.steps(), ['on', 'picker', 'off']);
    close();
    await open;
    ui.pick = did('picker');
    await s.menu('priority', 'SA-1');
    assert.ok(!s.steps().includes('on'));
  } finally {
    await s.host.dispose();
  }
});

test('a picker that opens as another closes keeps its Escape key binding', async () => {
  resetUi();
  const pickers = new RowPickers();
  const ends = [];
  const open = () => pickers.while(() => new Promise((resolve) => ends.push(resolve)));
  const context = () => ui.ran.findLast(([id]) => id === 'setContext')[2];
  const first = open();
  await waitFor(() => ends.length === 1, 'the first picker');
  const second = open();
  await waitFor(() => ends.length === 2, 'the second picker');
  ends[0]('one');
  assert.equal(await first, 'one');
  assert.equal(context(), true, 'the second one still shows');
  ends[1]('two');
  assert.equal(await second, 'two');
  assert.equal(context(), false);
});

test("the vault tab's and the item panel's pickers never touch the sidebar's Escape key binding", async () => {
  const s = await setup();
  try {
    ui.pick = (rows) => rows.find((r) => r.priority === 'high');
    await s.menu('priority', 'SA-1');
    s.panels.open('SA-3');
    const panel = ui.panels.at(-1);
    panel.send({ type: 'ready' });
    await waitFor(() => panel.posts.some((m) => m.state?.kind === 'open'), 'the item in its panel');
    ui.root = s.root;
    panel.send({ type: 'pickPriority' });
    await waitFor(() => /^priority: high$/m.test(file(s.root, 'SA-3')), 'the priority from the panel');
    const contexts = ui.ran.filter(([id]) => id === 'setContext').map(([, key]) => key);
    assert.deepEqual([...new Set(contexts)], [ITEM_PICKER_CONTEXT], "the panel's picker has its own");
  } finally {
    ui.root = undefined;
    await s.host.dispose();
  }
});

test('an edit from the sidebar shows once it is written, in Ready and in its status group, and one that failed does not', async () => {
  const s = await setupView();
  try {
    const ready = () => s.shown().model.ready.map((r) => r.key);
    assert.equal(s.shown().root, s.root, 'the menu gives back which vault its row is from');
    assert.deepEqual(ready(), ['SA-1']);
    const said = () => s.posts.filter((m) => m.edited).map((m) => m.edited);

    const { updateItem } = s.host;
    let write;
    s.host.updateItem = () => new Promise((_resolve, reject) => (write = reject));
    ui.pick = (rows) => rows.find((r) => r.priority === 'high');
    const n = s.posts.length;
    const failing = s.menu('priority', 'SA-1');
    await waitFor(() => write, 'the write to start');
    write(new Error('the write lock is held'));
    await failing;
    assert.equal(s.posts.length, n, 'nothing is posted');
    assert.deepEqual(ui.warnings.splice(0), ['Could not change the priority of SA-1: the write lock is held']);
    s.host.updateItem = updateItem;

    await s.menu('priority', 'SA-1');
    assert.deepEqual(said(), [{ key: 'SA-1', say: 'SA-1 now has high priority' }]);
    const { model } = s.posts.findLast((m) => m.edited).state;
    assert.equal(model.ready[0].priority, 'high');
    assert.equal(model.groups.find((g) => g.status === 'todo').rows.find((r) => r.key === 'SA-1').priority, 'high');

    // Finishing it makes the one that waits on it ready, and the project has one open item less.
    ui.pick = (rows) => rows.find((r) => r.status === 'done');
    await s.menu('status', 'SA-1');
    assert.deepEqual(said().at(-1), { key: 'SA-1', say: 'SA-1 is now Done' });
    const done = s.posts.findLast((m) => m.edited).state.model;
    assert.deepEqual(done.ready.map((r) => r.key), ['SA-2']);
    assert.deepEqual(done.groups.find((g) => g.status === 'done').rows.map((r) => r.key), ['SA-1']);
    assert.equal(done.projects[0].open, 2);
    assert.equal(s.page.description, '1 ready');
    assert.deepEqual(ui.warnings, []);
  } finally {
    await s.host.dispose();
  }
});

test('an edit from the sidebar is refused for a row of another vault, and still finishes or warns when the view is hidden', async () => {
  const s = await setupView();
  try {
    const other = await makeVault();
    ui.pick = () => assert.fail('a picker opened');
    await s.menu('priority', 'SA-1', other);
    assert.match(ui.warnings.splice(0).join(), /^Could not change the priority of SA-1: The agent vault folder changed since this item was shown/);

    ui.pick = (rows) => rows.find((r) => r.priority === 'high');
    const { updateItem } = s.host;
    s.host.updateItem = (...args) => {
      const write = updateItem.apply(s.host, args);
      s.hide();
      return write;
    };
    const n = s.posts.length;
    await s.menu('priority', 'SA-1');
    assert.match(file(s.root, 'SA-1'), /^priority: high$/m);
    assert.equal(s.posts.length, n, 'a hidden page is told nothing');
    assert.deepEqual(ui.warnings, []);
    assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' }, 'the vault is let go of after the write');

    // From a menu opened just before: the edit opens the vault again for itself.
    s.host.updateItem = () => Promise.reject(new Error('the write lock is held'));
    ui.pick = (rows) => rows.find((r) => r.priority === 'low');
    await s.menu('priority', 'SA-1');
    assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: the write lock is held']);
  } finally {
    await s.host.dispose();
  }
});

test("Escape's key bindings hold only in a picker of a side bar view's rows, while that view shows, and in one of an item's panel", () => {
  const { contributes } = require('../package.json');
  const escape = contributes.keybindings.filter((k) => k.key === 'escape');
  assert.deepEqual(escape, [
    {
      command: 'runCommands',
      key: 'escape',
      when: `inQuickInput && ${ROW_PICKER_CONTEXT} && view.claudeSessions.vault.visible`,
      args: { commands: ['workbench.action.closeQuickOpen', 'claudeSessions.vault.focus'] },
    },
    {
      command: 'runCommands',
      key: 'escape',
      when: `inQuickInput && ${SESSION_PICKER_CONTEXT} && view.claudeSessions.list.visible`,
      args: { commands: ['workbench.action.closeQuickOpen', 'claudeSessions.list.focus'] },
    },
    {
      command: 'runCommands',
      key: 'escape',
      when: `inQuickInput && ${ITEM_PICKER_CONTEXT}`,
      args: { commands: ['workbench.action.closeQuickOpen', FOCUS_ITEM_PANEL_COMMAND] },
    },
  ]);
  assert.equal(VaultView.viewId, 'claudeSessions.vault');
  // One set of commands for both lists: which one a menu was opened in is in the argument.
  assert.equal(menuWebview({ webview: 'claudeSessions.vault' }), VaultView.viewId);
  for (const arg of [undefined, null, {}, 'SA-1']) assert.equal(menuWebview(arg), undefined);
});
