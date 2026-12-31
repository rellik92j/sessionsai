// SA-434: what the Agent Vault view shows, built from a throwaway vault made with the bundled core (vendor/vault), so
// the ready set, the grouping and the order are core's own. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./helpers/gitAnswers');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { buildVaultView, snapshotWith, STATUS_ORDER, statusOrder, statusLabel } = require('../out/vaultItems');
const { buildItemModel } = require('../out/vaultItemModel');
const { knownValues } = require('../out/vaultItemEdits');
const { buildSearchList } = require('../out/vaultItemSearch');
const { buildLinkIndex } = require('../out/vaultSessionLinks');
const { buildTabBase, buildTabModel } = require('../out/vaultTabModel');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const RULES = path.join(EXT, BUNDLED_RULES_PATH);
const { BriefVaultService } = require('./helpers/briefVault');
const rules = require(RULES);

const temps = [];
const hosts = [];
test.after(async () => {
  await Promise.all(hosts.map((h) => h.dispose()));
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/**
 * DEMO: 1 done; 2 todo waiting on 1 (met, so ready); 3 todo waiting on 4 (unmet); 4 in progress, assigned; 5 todo
 * waiting on 6 (disregarded, so met: ready, high priority); 6 disregard; 7 blocked; 8 in review; 9 todo waiting on 10,
 * which is then deleted (a key that names nothing). OTHER: 1 todo, ready. ARC (archived, which core allows only once its items are closed): 1 done.
 * Then DEMO-9 is ranked before DEMO-3 in its project. And one file core cannot parse.
 */
async function makeVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-items-'));
  temps.push(root);
  const svc = new BriefVaultService({ log: () => undefined });
  try {
    await svc.init(root);
    await svc.createProject({ key: 'DEMO', name: 'Demo work' });
    await svc.createProject({ key: 'OTHER', name: 'Other work' });
    await svc.createProject({ key: 'ARC', name: 'Archived work' });
    const make = (summary, more = {}) => svc.createItem({ project: 'DEMO', summary, ...more });
    await make('Finished thing', { status: 'done' });
    await make('Follows the finished thing', { dependsOn: ['DEMO-1'], labels: ['parsers'] });
    await make('Waits on open work');
    await make('Open work', { status: 'in_progress', assignee: 'ext-worker@some-branch' });
    await svc.updateItem('DEMO-3', { dependsOn: ['DEMO-4'] });
    await make('Follows a dropped thing', { priority: 'high', category: 'ui' });
    await make('Dropped thing', { status: 'disregard' });
    await svc.updateItem('DEMO-5', { dependsOn: ['DEMO-6'] });
    await make('Stuck thing', { status: 'blocked', type: 'bug' });
    await make('Thing to review', { status: 'in_review' });
    await make('Waits on a gone thing');
    await make('Gone thing');
    await svc.updateItem('DEMO-9', { dependsOn: ['DEMO-10'] });
    await svc.deleteItem('DEMO-10', false);
    await svc.moveItem('DEMO-9', { before: 'DEMO-3' });
    await svc.createItem({ project: 'OTHER', summary: 'Other ready thing', type: 'story' });
    await svc.createItem({ project: 'ARC', summary: 'Archived finished thing', status: 'done' });
    await svc.hideProject('ARC');
  } finally {
    await svc.stopWatching();
  }
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
  fs.writeFileSync(path.join(root, 'items', 'DEMO-99.md'), '---\nthis: [is not: valid\n---\n');
  return root;
}

async function openHost(root) {
  const host = new AgentVaultHost({
    load: () => ({ host: require(HOST), rules: require(RULES) }),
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

/** `o` and all in it made read-only: a change in place then throws, since every module here is strict. */
function freeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(freeze);
  }
  return o;
}

test('nothing the views are built with changes an item in place, since later snapshots hold the same one (SA-526)', async () => {
  const host = await openHost(await makeVault());
  await host.updateItem('DEMO-4', { labels: ['z', 'a'], description: 'Text' });
  await host.addComment('DEMO-4', 'HANDOFF\nState: synthetic', 'reviewer');
  const snapshot = freeze(await host.snapshot());
  assert.equal(snapshot.items.find((i) => i.key === 'DEMO-4'), host.item('DEMO-4'), 'the item in memory is the one in the snapshot');
  const dependencies = (k) => host.dependencies(k);
  const ready = freeze(host.ready());
  buildVaultView(snapshot, ready, dependencies, host.rules());
  buildVaultView(snapshotWith(snapshot, freeze(host.items()), host.rules()), ready, dependencies, host.rules());
  const base = buildTabBase(snapshot.root, snapshot, ready, dependencies, host.rules());
  for (const group of ['status', 'parent', 'none']) {
    for (const dir of ['asc', 'desc']) buildTabModel(base, { group, sort: { column: 'status', dir } });
  }
  buildSearchList(snapshot.items, snapshot.projects, host.rules().isClosed);
  buildLinkIndex(snapshot.items);
  assert.deepEqual(knownValues(snapshot.items).labels, ['a', 'parsers', 'z']);
  for (const item of snapshot.items) {
    buildItemModel(item, { dependencies: host.dependencies(item.key), dependents: host.dependents(item.key), related: host.related(item.key), rules: host.rules(), render: (s) => s });
  }
  assert.deepEqual(host.item('DEMO-4').labels, ['z', 'a']);
});

const viewOf = async (host) => buildVaultView(await host.snapshot(), host.ready(), (k) => host.dependencies(k), host.rules());
const keys = (rows) => rows.map((r) => r.key);

let shared;
const sharedHost = async () => (shared ??= openHost(await makeVault()));

test("the view's status order covers every status core has, open work first", () => {
  assert.deepEqual(STATUS_ORDER, ['in_progress', 'in_review', 'blocked', 'todo', 'done', 'disregard']);
  assert.deepEqual([...statusOrder(rules)].sort(), [...rules.STATUSES].sort(), 'no status of core left out');
  // A status a later core adds still shows, at the end.
  assert.deepEqual(statusOrder({ STATUSES: [...rules.STATUSES, 'parked'] }).at(-1), 'parked');
  assert.equal(statusLabel('parked'), 'Parked');
  assert.equal(statusLabel('in_review'), 'In Review');
});

test('the groups come in the view order, closed ones marked, rows in the board order', async () => {
  const host = await sharedHost();
  const view = await viewOf(host);
  assert.deepEqual(
    view.groups.map((g) => [g.status, g.label, g.closed]),
    [
      ['in_progress', 'In Progress', false],
      ['in_review', 'In Review', false],
      ['blocked', 'Blocked', false],
      ['todo', 'To Do', false],
      ['done', 'Done', true],
      ['disregard', 'Disregard', true],
    ],
  );
  const group = (s) => keys(view.groups.find((g) => g.status === s).rows);
  assert.deepEqual(group('in_progress'), ['DEMO-4']);
  assert.deepEqual(group('in_review'), ['DEMO-8']);
  assert.deepEqual(group('blocked'), ['DEMO-7']);
  assert.deepEqual(group('done'), ['DEMO-1'], 'the archived project\'s item is left out');
  assert.deepEqual(group('disregard'), ['DEMO-6']);
  // boardColumns: project order, then manual rank (DEMO-9 was moved before DEMO-3), then key. The archived project is
  // left out.
  const todo = view.groups.find((g) => g.status === 'todo').rows;
  const snapshot = await host.snapshot();
  const expected = rules
    .boardColumns(snapshot.items.filter((i) => i.project !== 'ARC'), ['DEMO', 'OTHER'], ['todo'])[0]
    .items.map((i) => i.key);
  assert.deepEqual(keys(todo), expected);
  assert.ok(keys(todo).indexOf('DEMO-9') < keys(todo).indexOf('DEMO-3'), 'the manual rank holds');
  assert.equal(keys(todo).at(-1), 'OTHER-1', 'project order before rank');
  assert.ok(!keys(todo).some((k) => k.startsWith('ARC-')));
});

test("the ready rows are the host's ready set, in its work order", async () => {
  const host = await sharedHost();
  const view = await viewOf(host);
  const fromHost = keys(host.ready()).filter((k) => !k.startsWith('ARC-'));
  assert.deepEqual(keys(view.ready), fromHost);
  // Work order: priority (DEMO-5 is high), then key.
  assert.deepEqual(keys(view.ready), ['DEMO-5', 'DEMO-2', 'OTHER-1']);
});

test('a row carries what the page shows, and its unmet dependencies only', async () => {
  const host = await sharedHost();
  const view = await viewOf(host);
  const rows = new Map([...view.ready, ...view.groups.flatMap((g) => g.rows)].map((r) => [r.key, r]));
  assert.deepEqual(rows.get('DEMO-4'), {
    key: 'DEMO-4',
    project: 'DEMO',
    type: 'task',
    priority: 'medium',
    summary: 'Open work',
    status: 'in_progress',
    assignee: 'ext-worker@some-branch',
    labels: [],
    waitingOn: [],
    ready: false,
  });
  assert.deepEqual(rows.get('DEMO-2').labels, ['parsers']);
  assert.equal(rows.get('DEMO-5').category, 'ui');
  assert.equal(rows.get('DEMO-7').type, 'bug');
  assert.deepEqual(rows.get('DEMO-2').waitingOn, [], 'a done dependency is met');
  assert.deepEqual(rows.get('DEMO-5').waitingOn, [], 'a disregarded dependency is met');
  assert.deepEqual(rows.get('DEMO-3').waitingOn, [{ key: 'DEMO-4', status: 'in_progress' }]);
  assert.deepEqual(rows.get('DEMO-9').waitingOn, [{ key: 'DEMO-10' }], 'a key that names nothing is unmet');
});

test('a row is ready wherever it shows, by the ready set (SA-438)', async () => {
  const host = await sharedHost();
  const view = await viewOf(host);
  const ready = new Set(keys(view.ready));
  assert.ok(view.ready.every((r) => r.ready === true), 'the Ready section');
  for (const g of view.groups) {
    for (const r of g.rows) {
      assert.equal(r.ready, ready.has(r.key), `${r.key} in ${g.status}`);
    }
  }
  assert.ok(view.groups.some((g) => g.rows.some((r) => r.ready)), 'a ready item in its status group is ready too');
});

test('archived projects lose their chip; parse errors are counted', async () => {
  const host = await sharedHost();
  const view = await viewOf(host);
  assert.deepEqual(view.projects, [
    { key: 'DEMO', name: 'Demo work', open: 7 },
    { key: 'OTHER', name: 'Other work', open: 1 },
  ]);
  assert.equal(view.errors, 1);
});

test('a closed item shows no waiting chip, whatever it depended on', () => {
  const item = (key, status, dependsOn) => ({ key, project: 'P', type: 'task', priority: 'medium', summary: key, status, labels: [], dependsOn });
  const items = [item('P-1', 'done', ['P-2']), item('P-2', 'todo')];
  const view = buildVaultView(
    { projects: [{ key: 'P', name: 'P', openItems: 1, hidden: false }], items, errors: [] },
    [],
    (k) => (k === 'P-1' ? [{ key: 'P-2', item: items[1] }] : []),
    rules,
  );
  assert.deepEqual(view.groups.find((g) => g.status === 'done').rows[0].waitingOn, []);
});

test('the host gives the item path and rules only while the vault is open', async () => {
  const host = await sharedHost();
  assert.equal(host.itemPath('DEMO-4'), path.join(host.state.root, 'items', 'DEMO-4.md'));
  assert.equal(host.rules().boardColumns, rules.boardColumns);
  const closed = new AgentVaultHost({ load: () => ({ host: require(HOST), rules }), folder: () => '', probe: { isDirectory: () => false, isFile: () => false }, personalOk: () => false, log: () => undefined, env: {} });
  hosts.push(closed);
  assert.throws(() => closed.itemPath('DEMO-4'), /not open/);
  assert.throws(() => closed.rules(), /not open/);
});
