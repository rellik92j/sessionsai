// SA-519: the quick pick of Open Agent Vault Item…: what it does while the vault is being read, what Enter opens, when
// it lets go of the vault, and what a change on disk does to the row the user is on. out/vaultItemPicker.js against a
// fake vscode module, with the real AgentVaultHost on throwaway vaults. All items are synthetic.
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
const { VaultService } = require(path.join(EXT, BUNDLED_HOST_PATH));
const rules = require(path.join(EXT, BUNDLED_RULES_PATH));

const ui = { panels: [], warnings: [], quickPicks: [] };
const { VaultItemPicker } = withFakeVscode(ui, () => require('../out/vaultItemPicker'));

const temps = [];
const hosts = [];
test.afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.dispose()));
  ui.warnings.length = 0;
  ui.quickPicks.length = 0;
  ui.refuseSortByLabel = false;
  ui.stuck = undefined;
});
test.after(() => {
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const ITEMS = [
  { summary: 'Drag a card', status: 'done' },
  { summary: 'Search the vault', status: 'todo' },
  { summary: 'Rank a card', status: 'in_progress' },
  { summary: 'Search sessions', status: 'todo' },
];

async function vaultOf(items = ITEMS) {
  const root = await makeBigVault(items);
  temps.push(root);
  return root;
}

function setup(root) {
  const s = { folder: root, opened: [], logs: [] };
  s.host = new AgentVaultHost({
    load: () => ({ host: { VaultService }, rules }),
    folder: () => s.folder,
    probe: {
      isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(),
      isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
    },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  hosts.push(s.host);
  // What the vault is as the panel is opened: letting go of it first would close it, and read it again.
  s.picker = new VaultItemPicker({ host: s.host, openItem: (key) => void s.opened.push([key, s.host.state.kind]), log: (l) => void s.logs.push(l) });
  /** Runs the command: its box, and what settles once it has closed. */
  s.open = () => {
    const closed = s.picker.open();
    return { qp: ui.quickPicks.at(-1), closed };
  };
  /** The same, once the vault's items have been on screen for a moment. */
  s.openRead = async (ms) => {
    const box = s.open();
    await waitFor(() => !box.qp.busy, 'the vault to be read', ms);
    await settle();
    return box;
  };
  /** Checks that nothing holds the vault any more. */
  s.letGo = async () => assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });
  return s;
}

async function waitFor(check, what, ms = 60_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const labels = (qp) => qp.items.map((i) => i.label);
const active = (qp) => qp.activeItems.map((i) => i.label);
/** Keeps the thread busy for `ms`; `pressed` comes in after, as what VS Code sent meanwhile does. Resolves once it has. */
function busyFor(ms, pressed) {
  const { port1, port2 } = new MessageChannel();
  const came = new Promise((resolve, reject) => {
    port1.onmessage = () => {
      port1.close();
      try {
        resolve(pressed());
      } catch (err) {
        reject(err);
      }
    };
  });
  port2.postMessage('');
  const end = performance.now() + ms;
  while (performance.now() < end);
  return came;
}
/** The same, from when the vault's next change has been drawn. */
const whileBusy = (s, ms, pressed) =>
  new Promise((resolve, reject) => {
    const sub = s.host.onChanged(() => {
      sub.dispose();
      busyFor(ms, pressed).then(resolve, reject);
    });
  });
/** Until the window has drawn a change, and past the moment after it in which a choice may be meant for the old rows. */
const settle = () => new Promise((r) => setTimeout(r, 500));

test('the box opens at once and keeps what is typed while the vault is read; a choice opens the item and lets go', async () => {
  const s = setup(await vaultOf());
  const { qp, closed } = s.open();
  assert.ok(qp.shown);
  assert.ok(qp.busy);
  assert.deepEqual(labels(qp), ['Reading the agent vault…']);
  assert.equal(qp.sortByLabel, false);
  qp.type('search');
  await waitFor(() => !qp.busy, 'the vault to be read');
  assert.deepEqual(labels(qp), ['SA-2', 'SA-4']);
  assert.ok(qp.items.every((i) => i.alwaysShow), "VS Code's own filter hides none");
  assert.deepEqual(active(qp), ['SA-2']);
  qp.type('sa-4');
  qp.enter();
  await closed;
  assert.deepEqual(s.opened, [['SA-4', 'open']]);
  assert.ok(qp.disposed);
  await s.letGo();
  assert.deepEqual(ui.warnings, []);
});

test('with a view holding the vault the items show at once', async () => {
  const s = setup(await vaultOf());
  const view = s.host.acquire();
  await s.host.whenSettled();
  const { qp, closed } = s.open();
  assert.equal(qp.busy, false);
  assert.deepEqual(labels(qp), ['SA-2', 'SA-3', 'SA-4', 'SA-1']);
  qp.leave();
  await closed;
  assert.equal((await s.host.whenSettled()).kind, 'open', "the view's hold is its own");
  view.dispose();
});

test('Enter while the vault is read: a full key waits for it, other text opens nothing', async () => {
  const root = await vaultOf();
  const s = setup(root);
  let box = s.open();
  box.qp.type('sa-3');
  box.qp.enter();
  assert.deepEqual(labels(box.qp), ['Opening SA-3 once the agent vault has been read…']);
  await box.closed;
  assert.deepEqual(s.opened, [['SA-3', 'open']]);

  // Each on its own host, which has no list from before.
  const unknown = setup(root);
  box = unknown.open();
  box.qp.type('SA-99');
  box.qp.enter();
  await box.closed;
  assert.deepEqual(unknown.opened, []);
  assert.deepEqual(ui.warnings.splice(0), ['The agent vault has no item SA-99.']);
  await unknown.letGo();

  const words = setup(root);
  box = words.open();
  box.qp.type('search');
  box.qp.enter();
  await waitFor(() => !box.qp.busy, 'the vault to be read');
  assert.deepEqual(labels(box.qp), ['SA-2', 'SA-4'], 'the box stays, with what it found');
  // An Enter sent before these rows were on screen comes in now, as the first row: nobody has seen it.
  box.qp.enter(0);
  assert.equal(box.qp.disposed, false);
  assert.deepEqual(words.opened, []);
  await settle();
  box.qp.enter();
  await box.closed;
  assert.deepEqual(words.opened, [['SA-2', 'open']]);
});

test('an Enter waiting for the read is dropped when the text changes, and when the box is closed', async () => {
  const root = await vaultOf();
  const changed = setup(root);
  let box = changed.open();
  box.qp.type('sa-3');
  box.qp.enter();
  box.qp.type('sa-');
  await waitFor(() => !box.qp.busy, 'the vault to be read');
  assert.deepEqual(changed.opened, []);
  assert.deepEqual(labels(box.qp), ['SA-2', 'SA-3', 'SA-4', 'SA-1']);
  box.qp.leave();
  await box.closed;

  for (const key of ['sa-3', 'sa-99']) {
    const left = setup(root);
    box = left.open();
    box.qp.type(key);
    box.qp.enter();
    box.qp.leave();
    await box.closed;
    await left.letGo();
    // Long enough for the read's own callbacks to have run.
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(left.opened, [], key);
    assert.deepEqual(ui.warnings, [], key);
  }
});

test('Enter on a full key that names nothing says so; on other text that matches nothing the box stays', async () => {
  const s = setup(await vaultOf());
  const { qp, closed } = await s.openRead();
  qp.type('no such words');
  qp.enter();
  assert.equal(qp.disposed, false);
  qp.type('sa-40');
  qp.enter();
  await closed;
  assert.deepEqual(ui.warnings, ['The agent vault has no item SA-40.']);
  assert.deepEqual(s.opened, []);
  await s.letGo();
});

test('a vault that cannot be opened closes the box and says why, as the other vault commands do', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-not-a-vault-'));
  temps.push(dir);
  const s = setup(dir);
  const { qp, closed } = s.open();
  await closed;
  assert.ok(qp.disposed);
  assert.equal(ui.warnings.length, 1);
  assert.match(ui.warnings[0], /^Could not open an item: the agent vault is not open\. \S/);
  await s.letGo();
});

test('a list that cannot be read closes the box, says why, and lets go', async () => {
  const s = setup(await vaultOf());
  s.host.items = () => {
    throw new Error('a synthetic failure');
  };
  const { closed } = s.open();
  await closed;
  assert.deepEqual(ui.warnings, ['Could not open an item: a synthetic failure']);
  assert.equal(s.logs.length, 1);
  await s.letGo();
});

test('running the command again closes the first box, and only one holds the vault', async () => {
  const s = setup(await vaultOf());
  const first = s.open();
  const second = s.open();
  await first.closed;
  assert.ok(first.qp.disposed);
  assert.equal(second.qp.disposed, false);
  second.qp.leave();
  await second.closed;
  await s.letGo();
});

test('a change on disk keeps the row the user moved to; without a move the first row stays the one', async () => {
  const s = setup(await vaultOf());
  const { qp } = await s.openRead();
  assert.deepEqual(labels(qp), ['SA-2', 'SA-3', 'SA-4', 'SA-1']);
  qp.move(1);
  await s.host.updateItem('SA-4', { summary: 'Search sessions again' });
  await waitFor(() => labels(qp)[0] === 'SA-4', 'the item just changed to come first');
  assert.deepEqual(active(qp), ['SA-3']);
  // The Enter was pressed on SA-3 where it was before the change: that place is another item's now.
  assert.equal(labels(qp)[1], 'SA-2');
  qp.enter(1);
  assert.deepEqual(s.opened, [['SA-3', 'open']]);

  const again = await s.openRead();
  await s.host.updateItem('SA-2', { summary: 'Search the vault again' });
  await waitFor(() => labels(again.qp)[0] === 'SA-2', 'the item just changed to come first');
  assert.deepEqual(active(again.qp), ['SA-2']);
  again.qp.leave();
});

test('when the item the user moved to goes away, Enter opens nothing until another row is chosen', async () => {
  const s = setup(await vaultOf());
  const { qp, closed } = await s.openRead();
  qp.type('sa-');
  qp.move(1);
  await s.host.service.deleteItem('SA-3', false);
  await waitFor(() => !labels(qp).includes('SA-3'), 'the deleted item to go');
  assert.deepEqual(active(qp), []);
  // Sent before the change was on screen: SA-4 is where SA-3 was.
  assert.equal(labels(qp)[1], 'SA-4');
  qp.enter(1);
  await settle();
  qp.enter();
  // Another change does not put the user on a row either.
  await s.host.updateItem('SA-1', { summary: 'Drag two cards' });
  await waitFor(() => qp.items.some((i) => i.description === 'Drag two cards'), 'the second change');
  assert.deepEqual(active(qp), []);
  qp.enter();
  assert.equal(qp.disposed, false);
  assert.deepEqual(s.opened, []);
  await settle();
  qp.move(0);
  qp.enter();
  await closed;
  assert.deepEqual(s.opened, [['SA-2', 'open']]);
});

test('an Enter pressed while the extension host is busy past the guard, right after a change, opens no other item', async () => {
  const s = setup(await vaultOf());
  const { qp, closed } = await s.openRead();
  qp.move(1);
  // SA-4 moves to the top, and the host is busy as soon as the rows are set: VS Code still shows the ones before.
  const busy = whileBusy(s, 600, () => qp.enter(1));
  await s.host.updateItem('SA-4', { summary: 'Search sessions again' });
  await busy;
  assert.deepEqual(labels(qp).slice(0, 3), ['SA-4', 'SA-2', 'SA-3']);
  await closed;
  assert.deepEqual(s.opened, [['SA-3', 'open']]);

  // The same with the item the user is on deleted: SA-4 is where it was.
  const gone = await s.openRead();
  gone.qp.type('sa-');
  gone.qp.move(1);
  const deleted = whileBusy(s, 600, () => gone.qp.enter(1));
  await s.host.service.deleteItem('SA-3', false);
  await deleted;
  assert.equal(labels(gone.qp)[1], 'SA-4');
  assert.equal(gone.qp.disposed, false);
  assert.equal(s.opened.length, 1);
  gone.qp.leave();
});

/**
 * A box with the user on SA-3 (or in place `n`), the second of SA-2, SA-3, SA-4, SA-1. Then SA-4 goes to the top while the window is
 * stuck, for longer than the guard would last if it were timed from the change: the user still sees the old rows.
 */
async function changedWhileStuck(n = 1) {
  ui.stuck = undefined;
  const s = setup(await vaultOf());
  const { qp } = await s.openRead();
  qp.move(n);
  ui.stuck = [];
  await s.host.updateItem('SA-4', { summary: 'Search sessions again' });
  await waitFor(() => labels(qp)[0] === 'SA-4' && ui.stuck.length === 1, 'the item just changed to come first');
  assert.deepEqual(labels(qp), ['SA-4', 'SA-2', 'SA-3', 'SA-1']);
  await settle();
  return { s, qp };
}

test('an Enter on the old rows opens no other item, however late the window draws the new ones', async () => {
  let { s, qp } = await changedWhileStuck();
  qp.enter(1);
  assert.deepEqual(s.opened, [['SA-3', 'open']]);

  // Down to SA-4 first, which is the place SA-3 has in the new rows: that is not yet VS Code's word that they are drawn.
  ({ s, qp } = await changedWhileStuck());
  qp.move(2);
  await settle();
  qp.enter(2);
  assert.deepEqual(s.opened, []);
  // Once they are, and a moment has passed, Enter opens the row the user is on.
  ui.stuck.shift()();
  await settle();
  assert.deepEqual(active(qp), ['SA-3']);
  qp.enter();
  assert.deepEqual(s.opened, [['SA-3', 'open']]);
});

test('two changes the window draws late: the guard lasts until it has drawn both', async () => {
  // On the first row, so VS Code says the same of both changes: that the user is on the first row.
  const { s, qp } = await changedWhileStuck(0);
  await s.host.updateItem('SA-1', { status: 'todo', summary: 'Drag two cards' });
  await waitFor(() => labels(qp)[0] === 'SA-1' && ui.stuck.length === 2, 'the second change');
  ui.stuck.shift()();
  await settle();
  // SA-4 is first on screen, and SA-1 in the rows of the second change.
  qp.enter(0);
  assert.deepEqual(s.opened, []);
  ui.stuck.shift()();
  await settle();
  qp.enter();
  assert.deepEqual(s.opened, [['SA-1', 'open']]);
});

test('two changes the window draws late, the second with fewer rows: Enter works again while more changes come', async () => {
  // On the last row, so that the place VS Code is to name for the first change is gone with the second.
  const { s, qp } = await changedWhileStuck(3);
  await s.host.service.deleteItem('SA-3', false);
  await waitFor(() => labels(qp).length === 3 && ui.stuck.length === 2, 'the deleted item to go');
  assert.deepEqual(labels(qp), ['SA-4', 'SA-2', 'SA-1']);
  ui.stuck.shift()();
  await settle();
  // The first change is on screen, with SA-3 where SA-1 is in the rows of the second.
  qp.move(2);
  qp.enter(2);
  assert.deepEqual(s.opened, []);
  ui.stuck.shift()();
  ui.stuck = undefined;
  assert.deepEqual(active(qp), ['SA-1']);
  // Another item changes over and over, and the user's row stays where it is.
  for (const n of [1, 2, 3]) {
    await s.host.updateItem('SA-4', { summary: `Search sessions, change ${n}` });
    await waitFor(() => qp.items[0].description === `Search sessions, change ${n}`, `change ${n}`);
    await settle();
  }
  assert.deepEqual(active(qp), ['SA-1']);
  qp.enter();
  assert.deepEqual(s.opened, [['SA-1', 'open']]);
});

test('where VS Code never says it has drawn the new rows, Enter works again after a while', async () => {
  const { s, qp } = await changedWhileStuck();
  qp.move(2);
  qp.enter(2);
  assert.deepEqual(s.opened, []);
  await new Promise((r) => setTimeout(r, 5_000));
  qp.enter(2);
  assert.deepEqual(s.opened, [['SA-3', 'open']]);
});

test('Down and Enter pressed on the rows before a change open no other item', async () => {
  const s = setup(await vaultOf());
  const { qp } = await s.openRead();
  qp.move(1);
  assert.equal(labels(qp)[2], 'SA-4');
  // The user goes from SA-3 down to SA-4, but SA-1 has come first: the place of SA-4 is SA-3's now.
  const busy = whileBusy(s, 600, () => {
    qp.move(2);
    qp.enter(2);
  });
  await s.host.updateItem('SA-1', { status: 'todo', summary: 'Drag two cards' });
  await busy;
  assert.deepEqual(labels(qp), ['SA-1', 'SA-2', 'SA-3', 'SA-4']);
  assert.deepEqual(s.opened, []);
  assert.equal(qp.disposed, false);
  qp.leave();
});

test('Enter on the first row as others come first opens none of them, until the change is over', async () => {
  const s = setup(await vaultOf());
  let change;
  s.host.onChanged = (fn) => {
    change = (key, updated) => fn({ items: s.host.items().map((i) => (i.key === key ? { ...i, updated } : i)) });
    return { dispose: () => undefined };
  };
  const { qp, closed } = await s.openRead();
  assert.deepEqual(active(qp), ['SA-2']);
  // SA-2 is what the user saw first, SA-4 came between, and SA-3 is there now.
  change('SA-4', '2098-01-01T00:00:00.000Z');
  assert.deepEqual(active(qp), ['SA-4']);
  await new Promise((r) => setTimeout(r, 50));
  change('SA-3', '2099-01-01T00:00:00.000Z');
  assert.deepEqual(active(qp), ['SA-3']);
  qp.enter(0);
  assert.deepEqual(s.opened, []);
  assert.equal(qp.disposed, false);
  await settle();
  qp.enter();
  await closed;
  assert.deepEqual(s.opened, [['SA-3', 'open']]);
});

test('a box that cannot be made or shown does not keep the vault open', async () => {
  const s = setup(await vaultOf());
  for (const what of ['failCreate', 'failShow']) {
    ui[what] = true;
    try {
      assert.throws(() => s.picker.open(), /a synthetic failure/);
    } finally {
      ui[what] = false;
    }
    await s.letGo();
  }
});

test('the last list shows at once the next time, and the new one replaces it under the row the user moved to', async () => {
  const root = await vaultOf();
  const s = setup(root);
  let box = await s.openRead();
  box.qp.leave();
  await box.closed;
  await s.letGo();
  // Changed while nothing holds the vault.
  const other = setup(root);
  const hold = other.host.acquire();
  await other.host.whenSettled();
  await other.host.updateItem('SA-4', { summary: 'Search sessions again' });
  hold.dispose();
  await other.letGo();

  box = s.open();
  assert.ok(box.qp.busy);
  assert.deepEqual(labels(box.qp), ['SA-2', 'SA-3', 'SA-4', 'SA-1']);
  // A key the old list does not have may be new: the Enter waits rather than say there is none.
  box.qp.type('sa-99');
  assert.deepEqual(labels(box.qp), ['Reading the agent vault…']);
  box.qp.type('');
  box.qp.move(1);
  await waitFor(() => !box.qp.busy, 'the vault to be read again');
  assert.deepEqual(labels(box.qp), ['SA-4', 'SA-2', 'SA-3', 'SA-1']);
  assert.deepEqual(active(box.qp), ['SA-3']);
  box.qp.leave();
  await box.closed;
  await s.letGo();

  // A row of the old list can be chosen before the new one comes.
  box = s.open();
  assert.ok(box.qp.busy);
  box.qp.enter();
  await box.closed;
  assert.deepEqual(s.opened.map(([key]) => key), ['SA-4']);
});

test('the last list is dropped when the vault folder changes, and when the vault cannot be read', async () => {
  const root = await vaultOf();
  const s = setup(root);
  const show = async () => {
    const box = await s.openRead();
    box.qp.leave();
    await box.closed;
    await s.letGo();
  };
  /** What a box shows first. */
  const first = async () => {
    const box = s.open();
    const shown = labels(box.qp);
    box.qp.leave();
    await box.closed;
    await s.letGo();
    return shown;
  };
  await show();
  assert.equal((await first()).length, 4);
  s.host.folderChanged();
  s.picker.folderChanged();
  assert.deepEqual(await first(), ['Reading the agent vault…']);

  await show();
  assert.equal((await first()).length, 4);
  // Refused for another holder, while no box is open.
  fs.renameSync(path.join(root, 'PROTOCOL.md'), path.join(root, 'moved.md'));
  const view = s.host.acquire();
  assert.equal((await s.host.whenSettled()).kind, 'refused');
  view.dispose();
  await s.letGo();
  fs.renameSync(path.join(root, 'moved.md'), path.join(root, 'PROTOCOL.md'));
  assert.deepEqual(await first(), ['Reading the agent vault…']);
});

test('a box open when the vault folder changes closes', async () => {
  const s = setup(await vaultOf());
  const { qp, closed } = await s.openRead();
  s.folder = await vaultOf([{ summary: 'Another vault', status: 'todo' }]);
  s.host.folderChanged();
  s.picker.folderChanged();
  await closed;
  assert.ok(qp.disposed);
  const box = await s.openRead();
  assert.deepEqual(box.qp.items.map((i) => i.description), ['Another vault']);
  // The vault read again for another reason, such as Retry: the items shown may not be it any more.
  s.host.folderChanged();
  await box.closed;
  assert.deepEqual(ui.warnings, []);
});

test('the list works where VS Code refuses sortByLabel', async () => {
  ui.refuseSortByLabel = true;
  const s = setup(await vaultOf());
  const { qp, closed } = await s.openRead();
  qp.type('sa-1');
  qp.enter();
  await closed;
  assert.deepEqual(s.opened.map(([key]) => key), ['SA-1']);
});

test('every item is there in a vault of more than 500', async () => {
  const total = 520;
  const s = setup(await vaultOf(Array.from({ length: total }, (_, i) => ({ summary: `Synthetic ${i + 1}`, status: i < 10 ? 'todo' : 'done', priority: 'low' }))));
  // On a busy machine the read alone has taken a minute.
  const { qp, closed } = await s.openRead(150_000);
  assert.equal(new Set(labels(qp)).size, total);
  qp.type(`synthetic ${total}`);
  assert.deepEqual(labels(qp), [`SA-${total}`]);
  qp.enter();
  await closed;
  assert.deepEqual(s.opened.map(([key]) => key), [`SA-${total}`]);
});
