// SA-481: a vault with more items than one core `listItems` call returns (500). Every item must be listed, linked to
// its sessions and open to edits, the closed low-priority ones that core lists last included. The snapshot's items are
// core's own (todo-vault 0.13.1 on, SA-487); the ready set is read page by page. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { buildVaultView } = require('../out/vaultItems');
const { SessionVaultLinks } = require('../out/vaultSessionLinks');
const { arrange, buildTabBase, TAB_COLUMNS, TAB_GROUPS } = require('../out/vaultTabModel');
const { visibleRows } = require('../media/vaultTabRows.js');
const { makeBigVault } = require('./helpers/bigVault');

const EXT = path.join(__dirname, '..');
const { VaultService } = require(path.join(EXT, BUNDLED_HOST_PATH));
const rules = require(path.join(EXT, BUNDLED_RULES_PATH));

const READY = 510;
const DONE = 460;
const DISREGARD = 40;
// Over 1,000, so that listing them takes three pages.
const TOTAL = READY + DONE + DISREGARD;
/** The last item core lists: disregarded, lowest priority, the highest key. */
const LAST = `SA-${TOTAL}`;

const ITEMS = [
  ...Array.from({ length: READY }, (_, i) => ({ summary: `Ready ${i}`, status: 'todo' })),
  ...Array.from({ length: DONE }, (_, i) => ({ summary: `Done ${i}`, status: 'done', priority: 'low' })),
  ...Array.from({ length: DISREGARD }, (_, i) => ({ summary: `Dropped ${i}`, status: 'disregard', priority: 'lowest', branch: `dropped-${i}` })),
];

let root;
const hosts = [];
test.before(async () => {
  root = await makeBigVault(ITEMS);
});
test.after(async () => {
  await Promise.all(hosts.map((h) => h.dispose()));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function openHost() {
  const host = new AgentVaultHost({
    load: () => ({ host: { VaultService }, rules }),
    folder: () => root,
    probe: {
      isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(),
      isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
    },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  hosts.push(host);
  host.acquire();
  assert.equal((await host.whenSettled()).kind, 'open');
  return host;
}

/** One host for the tests, since opening a vault this big reads a thousand files. */
let shared;
const sharedHost = () => (shared ??= openHost());

/** The vault as first read, for the tests that only look at it: each `snapshot()` reads every file again. */
let firstRead;
const firstSnapshot = () => (firstRead ??= sharedHost().then((host) => host.snapshot()));

/** Every key of the vault, once. */
function assertEveryItem(items, what) {
  const keys = items.map((i) => i.key);
  assert.equal(keys.length, TOTAL, what);
  assert.equal(new Set(keys).size, TOTAL, `${what}: no item twice`);
}

// Also opens the vault the tests here share, which took over 2 minutes in all on a busy machine: hence a limit above the 3
// minutes other tests get, and below the 6 a test file gets (helpers/fileLimit.cjs).
test('every item is in the snapshot, the fresh read, the ready set and the groups, once each', { timeout: 5 * 60_000 }, async () => {
  const host = await sharedHost();
  // Core's own list, which the host hands on as it is: a pinned release that stops at 500 again fails here.
  assertEveryItem((await host.service.snapshot()).items, "core's snapshot()");
  const snapshot = await firstSnapshot();
  assertEveryItem(snapshot.items, 'snapshot()');
  const fresh = await host.fresh(LAST);
  assert.equal(fresh.item?.key, LAST);
  assertEveryItem(fresh.items, 'fresh()');

  const view = buildVaultView(snapshot, host.ready(), (k) => host.dependencies(k), host.rules());
  const counts = Object.fromEntries(view.groups.map((g) => [g.status, g.rows.length]));
  assert.deepEqual(counts, { in_progress: 0, in_review: 0, blocked: 0, todo: READY, done: DONE, disregard: DISREGARD });
  assert.equal(view.ready.length, READY);
  assert.equal(new Set(view.ready.map((r) => r.key)).size, READY);
  assert.ok(view.groups.find((g) => g.status === 'todo').rows.every((r) => r.ready), 'every ready row can start a worker');
});

test('the vault tab has each item in every grouping once, whatever the sort', async () => {
  const host = await sharedHost();
  const b = buildTabBase(root, await firstSnapshot(), host.ready(), (k) => host.dependencies(k), host.rules());
  const all = ITEMS.map((_, i) => `SA-${i + 1}`);
  const keysOf = (sections) => sections.flatMap((s) => s.entries.map((e) => e.key));
  for (const group of TAB_GROUPS) {
    for (const column of [undefined, ...TAB_COLUMNS]) {
      const keys = keysOf(arrange(b, { group, sort: column ? { column, dir: 'desc' } : null }));
      assert.equal(keys.length, TOTAL, `${group}, ${column}`);
      assert.deepEqual(new Set(keys), new Set(all), `${group}, ${column}`);
    }
  }
  assert.equal(b.rows.filter((r) => r.ready).length, READY);
  assert.deepEqual(keysOf(arrange(b, { group: 'none', sort: { column: 'key', dir: 'asc' } })), all, 'keys sort by number');
  // Closed ones wait to be asked for.
  const found = visibleRows({ sections: arrange(b, { group: 'none', sort: null }), rows: new Map(b.rows.map((r) => [r.key, r])), passes: () => true, collapsed: {}, showClosed: false });
  assert.deepEqual([found.sections[0].rows.length, found.closedMatches], [READY, DONE + DISREGARD]);
});

test('a session links to an item past the first 500, when the vault opens and after a change', async () => {
  const host = await sharedHost();
  const links = new SessionVaultLinks({ host, folder: () => root });
  const session = { key: 'claude:synthetic', gitBranch: `dropped-${DISREGARD - 1}` };
  const linked = () => {
    assert.deepEqual(links.items(session).owned.map((o) => o.key), [LAST]);
    assert.ok(links.chip(session), 'the session has a vault chip');
    assert.equal(links.sessionsFor(LAST, [session]).length, 1, 'the item lists the session');
  };
  linked();
  const changed = new Promise((resolve) => host.onChanged(resolve));
  await host.addComment('SA-1', 'A synthetic comment', 'agent@somewhere');
  assertEveryItem((await changed).items, 'onChanged');
  linked();
});

test('nothing can change the vault between two pages of the ready set', async () => {
  const host = await sharedHost();
  const service = host.service;
  const listItems = service.listItems.bind(service);
  let pages = 0;
  let changes = 0;
  service.listItems = (filter) => {
    const page = listItems(filter);
    pages++;
    // The earliest another job could run: any await before the next page lets it in. Losing SA-1, on the first page,
    // would move every later item up by one, so the next page would skip one.
    queueMicrotask(() => {
      changes++;
      service.read((v) => v.items.delete('SA-1'));
    });
    return page;
  };
  let ready;
  try {
    ready = await host.ready();
  } finally {
    service.listItems = listItems;
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(new Set(ready.map((i) => i.key)).size, READY);
  assert.equal(pages, 2);
  assert.equal(changes, 2, 'the change was tried, and landed after the last page');
  // Read from disk again, so the item is back for the next test.
  assertEveryItem((await host.snapshot()).items, 'snapshot()');
});

test('a read whose vault is let go of fails, rather than answer for a vault no longer open', async () => {
  const host = await sharedHost();
  const read = host.snapshot();
  host.folderChanged();
  await assert.rejects(read, /still opening/);
  assert.equal((await host.whenSettled()).kind, 'open');
  assertEveryItem((await host.snapshot()).items, 'the reopened vault');
});
