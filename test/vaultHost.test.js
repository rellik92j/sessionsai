// SA-433: the agent vault opened in the extension host through the bundled VaultService (vendor/vault/host.cjs). Each
// test makes a throwaway vault in a temp folder with that same bundled core, so every rule checked here is core's own.
// All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./helpers/gitAnswers');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH, syncedRootsFromEnv } = require('../out/vaultHost');

const { freshStatuses } = require('../out/workerWorktrees');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const RULES = path.join(EXT, BUNDLED_RULES_PATH);
const { VaultService } = require(HOST);
const { BriefVaultService } = require('./helpers/briefVault');

const temps = [];
test.after(() => {
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
const tempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-host-'));
  temps.push(d);
  return d;
};

/**
 * An agent vault (PROTOCOL.md at its root) with project SA and these items:
 * SA-1 done; SA-2 depends on SA-1 (met); SA-3 depends on SA-4 (unmet); SA-4 high priority; SA-5 labelled umbrella;
 * SA-6 assigned. So the ready set is SA-4 then SA-2.
 */
async function makeVault({ protocol = true } = {}) {
  const root = tempDir();
  const svc = new BriefVaultService({ log: () => undefined });
  try {
    await svc.init(root);
    await svc.createProject({ key: 'SA', name: 'Synthetic' });
    await svc.createItem({ project: 'SA', summary: 'Finished work', status: 'done' });
    await svc.createItem({ project: 'SA', summary: 'Waits on finished work', dependsOn: ['SA-1'] });
    await svc.createItem({ project: 'SA', summary: 'Waits on open work' });
    await svc.createItem({ project: 'SA', summary: 'Open work', priority: 'high' });
    await svc.updateItem('SA-3', { dependsOn: ['SA-4'] });
    await svc.createItem({ project: 'SA', summary: 'Gathers others', labels: ['umbrella'] });
    await svc.createItem({ project: 'SA', summary: 'Taken', assignee: 'someone@else' });
  } finally {
    await svc.close();
  }
  if (protocol) {
    fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
  }
  return root;
}

const probe = {
  isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(),
  isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
};

/** A host on `folder` (changeable through `setup.folder`), counting how often it loads the bundle. */
function makeHost(folder, { personalOk = () => false, load } = {}) {
  const setup = { folder, loads: 0, logs: [] };
  setup.host = new AgentVaultHost({
    load: () => {
      setup.loads++;
      return load ? load() : { host: require(HOST), rules: require(RULES) };
    },
    folder: () => setup.folder,
    probe,
    personalOk,
    log: (line) => setup.logs.push(line),
    env: {},
  });
  hosts.push(setup.host);
  return setup;
}
// A test that fails part-way still stops its watchers, so the process can exit.
const hosts = [];
test.afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.dispose()));
});

/**
 * The service's own watcher, read through its private field so no test waits on timing to know. The host lets go of a
 * service it closes, so a test that checks a watcher stopped keeps the service itself.
 */
const serviceWatcher = (host) => host.service?.watcher;

function waitFor(cond, what, ms = 10000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (cond()) {
        return resolve();
      }
      if (Date.now() - start > ms) {
        return reject(new Error(`timed out waiting for ${what}`));
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

test('a folder that is not an agent vault is refused, and host.cjs is never loaded', async () => {
  const notVault = tempDir();
  const cases = [
    ['', 'empty'],
    ['relative/folder', 'not-absolute'],
    [path.join(notVault, 'nothing-here'), 'missing'],
    [notVault, 'not-a-vault'],
  ];
  for (const [folder, kind] of cases) {
    const s = makeHost(folder);
    const hold = s.host.acquire();
    const state = await s.host.whenSettled();
    assert.equal(state.kind, 'refused', folder);
    assert.equal(state.folderState, kind);
    assert.ok(state.reason.length > 0, 'the views can say why');
    assert.equal(s.loads, 0, `${kind}: host.cjs not loaded`);
    assert.equal(s.host.loaded, false);
    assert.equal(s.host.watching, false);
    assert.throws(() => s.host.ready(), /not open/);
    hold.dispose();
    await s.host.dispose();
  }
});

test("a vault with no PROTOCOL.md opens only once the user chose Use It for it (SA-430's confirmation)", async () => {
  const root = await makeVault({ protocol: false });
  const refused = makeHost(root);
  refused.host.acquire();
  const state = await refused.host.whenSettled();
  assert.equal(state.kind, 'refused');
  assert.equal(state.folderState, 'no-protocol');
  assert.match(state.reason, /PROTOCOL\.md/);
  assert.equal(refused.loads, 0);
  await refused.host.dispose();

  const asked = [];
  const confirmed = makeHost(root, { personalOk: (f) => (asked.push(f), f === root) });
  confirmed.host.acquire();
  assert.deepEqual(await confirmed.host.whenSettled(), { kind: 'open', root: path.resolve(root) });
  assert.deepEqual(asked, [root]);
  await confirmed.host.dispose();
});

test('creating the host loads nothing; the first acquire loads the bundle once and opens the vault', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  assert.equal(s.loads, 0);
  assert.deepEqual(s.host.state, { kind: 'closed' });
  const states = [];
  s.host.onDidChangeState((st) => states.push(st.kind));

  const a = s.host.acquire();
  const b = s.host.acquire();
  assert.deepEqual(await s.host.whenSettled(), { kind: 'open', root: path.resolve(root) });
  assert.deepEqual(states, ['opening', 'open']);
  assert.equal(s.loads, 1);
  assert.equal(s.host.watching, true);
  assert.ok(serviceWatcher(s.host), 'the service watches the vault');

  const snap = await s.host.snapshot();
  assert.deepEqual(
    snap.items.map((i) => i.key).sort(),
    ['SA-1', 'SA-2', 'SA-3', 'SA-4', 'SA-5', 'SA-6'],
  );
  assert.deepEqual(snap.projects.map((p) => p.key), ['SA']);
  a.dispose();
  b.dispose();
  await s.host.dispose();
});

test("the ready set, dependencies, dependents and moves are core's own", async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();

  const ready = s.host.ready('SA');
  // Work order: priority (SA-4 is high), then key.
  assert.deepEqual(ready.map((i) => i.key), ['SA-4', 'SA-2']);
  assert.deepEqual(s.host.ready().map((i) => i.key), ['SA-4', 'SA-2']);
  // The same answer the core gives directly.
  assert.deepEqual(
    s.host.service.read((v) => v.listItems({ ready: true }).items.map((i) => i.key)),
    ['SA-4', 'SA-2'],
  );
  assert.equal(s.host.isReady('SA-2'), true);
  assert.equal(s.host.isReady('SA-3'), false, 'waits on SA-4');
  assert.equal(s.host.isReady('SA-5'), false, 'an umbrella');
  assert.equal(s.host.isReady('SA-6'), false, 'assigned');
  assert.equal(s.host.isReady('SA-99'), false, 'no such item');

  assert.deepEqual(
    s.host.dependencies('SA-3').map((d) => [d.key, d.item?.status]),
    [['SA-4', 'todo']],
  );
  assert.deepEqual(s.host.dependents('SA-4').map((i) => i.key), ['SA-3']);
  assert.deepEqual(s.host.dependencies('SA-99'), []);
  assert.deepEqual(s.host.dependents('SA-99'), []);
  // A key that names nothing is unmet, not left out.
  const file = s.host.itemPath('SA-3');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/SA-4/, 'SA-98'));
  await s.host.snapshot();
  assert.deepEqual(s.host.dependencies('SA-3'), [{ key: 'SA-98', item: undefined }]);
  assert.deepEqual(s.host.dependents('SA-4'), []);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/SA-98/, 'SA-4'));
  await s.host.snapshot();
  assert.equal(s.host.item('SA-4').summary, 'Open work');
  assert.equal(s.host.item('SA-99'), undefined);
  assert.deepEqual(s.host.related('SA-4').backlinks.map((i) => i.key), ['SA-3']);

  assert.ok(s.host.allowedMoves('todo').includes('in_progress'));
  assert.ok(!s.host.allowedMoves('todo').includes('in_review'), 'todo cannot go straight to in_review');
  await s.host.dispose();
});

test('a write goes through the service, is on disk, and shows in the next read and snapshot', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();

  const changed = [];
  s.host.onChanged((snap) => changed.push(snap));
  const item = await s.host.transition('SA-4', 'in_progress');
  assert.equal(item.status, 'in_progress');
  assert.deepEqual(s.host.ready().map((i) => i.key), ['SA-2']);
  assert.equal((await s.host.snapshot()).items.find((i) => i.key === 'SA-4').status, 'in_progress');
  assert.match(fs.readFileSync(s.host.service.itemPath('SA-4'), 'utf8'), /status: in_progress/);
  // The watcher sees this window's own write too.
  await waitFor(() => changed.some((snap) => snap.items.find((i) => i.key === 'SA-4')?.status === 'in_progress'), 'onChanged');

  // A move the workflow does not allow is core's refusal, unchanged.
  await assert.rejects(s.host.transition('SA-2', 'in_review'));

  const linked = await s.host.addLink('SA-2', { type: 'url', target: 'https://example.com/a', label: 'one' });
  assert.equal(linked.links.length, 1);
  const relabelled = await s.host.relabelLink('SA-2', { type: 'url', target: 'https://example.com/a', label: 'one' }, 'two');
  assert.equal(relabelled.links[0].label, 'two');
  const unlinked = await s.host.removeLink('SA-2', { type: 'url', target: 'https://example.com/a', label: 'two' });
  assert.equal(unlinked.links.length, 0);
  await s.host.dispose();
});

test('a comment is stored signed with the author given, never "me" (SA-454, TV-75)', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();
  const item = await s.host.addComment('SA-2', 'A synthetic review\n\n- one point', 'user');
  assert.deepEqual(item.comments.map((c) => [c.author, c.body]), [['user', 'A synthetic review\n\n- one point']]);
  await s.host.addComment('SA-2', 'A second synthetic note', 'e2e-reviewer');
  // Read back from disk by a service of its own, as an agent would see it.
  const other = new BriefVaultService({ log: () => undefined });
  try {
    await other.open(root);
    const onDisk = other.read((v) => v.getItem('SA-2'));
    assert.deepEqual(onDisk.comments.map((c) => c.author), ['user', 'e2e-reviewer']);
    assert.ok(!onDisk.comments.some((c) => c.author === 'me'), 'a comment was signed "me"');
  } finally {
    await other.stopWatching();
  }
  assert.match(fs.readFileSync(s.host.service.itemPath('SA-2'), 'utf8'), /e2e-reviewer/);
  // Core's own refusal of a blank author, with nothing written.
  await assert.rejects(s.host.addComment('SA-2', 'Unsigned', '  '));
  assert.equal(s.host.item('SA-2').comments.length, 2);
  await s.host.dispose();
});

test('a field SessionsAI does not know survives a write', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();
  const file = s.host.service.itemPath('SA-2');
  // As a newer build would write it: a field this core has no name for.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^---\r?\n/, '---\nfutureField: keep-me\n'));

  const updated = await s.host.updateItem('SA-2', { priority: 'low', addLabels: ['x'] });
  assert.equal(updated.priority, 'low');
  assert.deepEqual(updated.labels, ['x']);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /futureField: keep-me/);
  assert.match(text, /priority: low/);
  await s.host.dispose();
});

test('an edit from outside reaches onChanged while a view holds the vault', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();
  const seen = [];
  s.host.onChanged((snap) => seen.push(snap));

  // Another writer: an agent's MCP server, say.
  const other = new BriefVaultService({ log: () => undefined });
  await other.open(root);
  await other.stopWatching();
  await other.updateItem('SA-2', { summary: 'Renamed elsewhere' });
  await waitFor(() => seen.some((snap) => snap.items.find((i) => i.key === 'SA-2')?.summary === 'Renamed elsewhere'), 'the outside edit');
  assert.equal(s.host.item('SA-2').summary, 'Renamed elsewhere');
  await s.host.dispose();
});

test('the branch index is built when the vault opens, again on a change from outside, and dropped when it closes (SA-437)', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  let fired = 0;
  s.host.onDidChangeLinks(() => fired++);
  assert.equal(s.host.links, undefined, 'an index before the vault opened');
  const hold = s.host.acquire();
  await s.host.whenSettled();
  const first = s.host.links;
  assert.ok(first, 'no index once open');
  assert.deepEqual(first.byBranch.get('else'), ['SA-6'], "SA-6's assignee someone@else names the branch");
  assert.equal(first.items.get('SA-4').summary, 'Open work');
  assert.ok(fired >= 1);

  const other = new BriefVaultService({ log: () => undefined });
  await other.open(root);
  await other.stopWatching();
  await other.addLink('SA-4', { type: 'url', target: 'https://github.com/o/r/tree/open-work-branch', label: 'branch' });
  await waitFor(() => s.host.links !== first && s.host.links?.byBranch.get('open-work-branch'), 'the index built again');
  assert.deepEqual(s.host.links.byBranch.get('open-work-branch'), ['SA-4']);

  hold.dispose();
  await s.host.whenSettled();
  assert.equal(s.host.links, undefined, 'the index outlived the vault');
});

test('the projects come with their names and which are archived, follow a change from outside, and go with the vault (SA-519)', async () => {
  const root = await makeVault();
  const other = new BriefVaultService({ log: () => undefined });
  await other.open(root);
  await other.stopWatching();
  await other.createProject({ key: 'ARC', name: 'Old work' });
  await other.hideProject('ARC');
  const s = makeHost(root);
  assert.throws(() => s.host.projects(), /not open/);
  // Known to a listener told that the vault opened.
  let atOpen;
  s.host.onDidChangeState((state) => state.kind === 'open' && (atOpen = s.host.projects()));
  const hold = s.host.acquire();
  await s.host.whenSettled();
  const brief = (projects) => projects.map((p) => [p.key, p.name, p.hidden]).sort();
  assert.deepEqual(brief(atOpen), [['ARC', 'Old work', true], ['SA', 'Synthetic', false]]);

  await other.unhideProject('ARC');
  await waitFor(() => s.host.projects().every((p) => !p.hidden), 'the project taken out of the archive');
  await other.close();
  hold.dispose();
  await s.host.whenSettled();
  assert.throws(() => s.host.projects(), /not open/);
});

test('fresh() re-reads the item from disk, so an edit checks against what another writer just wrote (SA-436)', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();
  // Another writer with no watcher in between, so only the re-read can see it.
  const other = new BriefVaultService({ log: () => undefined });
  await other.open(root);
  await other.stopWatching();
  await other.updateItem('SA-2', { description: 'Written elsewhere' });
  // Only the items are read again: git's status is no part of the check (SA-526).
  const vault = s.host.service.requireVault();
  vault.gitStatus = () => assert.fail('git status was asked for');
  const { item } = await s.host.fresh('SA-2');
  assert.equal(item.description, 'Written elsewhere');
  assert.equal(s.host.item('SA-2'), item, 'what is in memory is up to date too');
  assert.equal((await s.host.fresh('SA-99')).item, undefined);
  assert.deepEqual([...s.host.rules().PRIORITIES], ['highest', 'high', 'medium', 'low', 'lowest']);
  await s.host.dispose();
});

test('fresh() fails for an item it could not read, and never takes it for a deleted one or an old copy for the one on disk (SA-526)', async (t) => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();
  // The refreshes below are the only reads.
  await s.host.service.stopWatching();
  const items = path.join(root, 'items');

  // The folder can't be listed: core keeps what it had, which another writer has changed meanwhile.
  const other = new BriefVaultService({ log: () => undefined });
  await other.open(root);
  await other.updateItem('SA-2', { priority: 'high' });
  await other.close();
  const readdir = fs.promises.readdir;
  const locked = t.mock.method(fs.promises, 'readdir', async (dir, ...rest) => {
    if (path.normalize(String(dir)) === items) throw Object.assign(new Error('EPERM: a synthetic refusal'), { code: 'EPERM' });
    return readdir(dir, ...rest);
  });
  await assert.rejects(s.host.fresh('SA-2'), /^Error: The agent vault could not be read\. items: .*a synthetic refusal/);
  assert.equal(s.host.item('SA-2').priority, 'medium', 'the old copy');
  await assert.rejects(freshStatuses(s.host, ['SA-1']), /items: .*a synthetic refusal/, 'nor does a worktree go by an old status');
  locked.mock.restore();
  assert.equal((await s.host.fresh('SA-2')).item.priority, 'high');

  // One file can't be read: the others can, and a key with no file is still said to name nothing.
  const file = path.join(items, 'SA-2.md');
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '---\nthis: [is not: valid\n---\n');
  await assert.rejects(s.host.fresh('SA-2'), /^Error: SA-2 is in the agent vault, but its file could not be read\. items.SA-2\.md: /);
  // Also when a copy of the file, as a sync client leaves, still gives the item under that key.
  fs.writeFileSync(path.join(items, 'SA-2 (copy).md'), text);
  await assert.rejects(s.host.fresh('SA-2'), /its file could not be read/);
  assert.equal(s.host.item('SA-2')?.key, 'SA-2', 'the copy');
  assert.equal((await s.host.fresh('SA-4')).item.key, 'SA-4');
  assert.equal((await s.host.fresh('SA-99')).item, undefined);
  fs.rmSync(path.join(items, 'SA-2 (copy).md'));
  fs.rmSync(file);
  assert.equal((await s.host.fresh('SA-2')).item, undefined, 'deleted');
});

test('the last release stops the watcher; the next acquire opens and watches again', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  const a = s.host.acquire();
  const b = s.host.acquire();
  await s.host.whenSettled();
  assert.ok(serviceWatcher(s.host));

  a.dispose();
  a.dispose(); // a second dispose of the same hold counts once
  await s.host.whenSettled();
  assert.equal(s.host.state.kind, 'open', 'one holder is left');
  const service = s.host.service;
  assert.ok(service.watcher);

  b.dispose();
  assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });
  assert.equal(s.host.watching, false);
  assert.equal(service.watcher, undefined, "the service's watcher is closed");
  assert.throws(() => s.host.ready(), /no view holds it/);

  s.host.acquire();
  assert.equal((await s.host.whenSettled()).kind, 'open');
  assert.ok(serviceWatcher(s.host));
  assert.equal(s.loads, 1, 'the bundle is loaded once per window');
  await s.host.dispose();
});

test('a change of the folder setting stops the old vault and opens the new one for the holders', async () => {
  const first = await makeVault();
  const second = await makeVault();
  const s = makeHost(first);
  s.host.acquire();
  await s.host.whenSettled();
  const oldService = s.host.service;
  assert.ok(oldService.watcher);

  s.folder = second;
  s.host.folderChanged();
  assert.deepEqual(await s.host.whenSettled(), { kind: 'open', root: path.resolve(second) });
  assert.equal(oldService.watcher, undefined, 'the old vault is no longer watched');
  const newService = s.host.service;
  assert.ok(newService.watcher);
  assert.equal((await s.host.snapshot()).root, path.resolve(second));

  // To a folder that is not a vault: refused, and nothing is watched.
  s.folder = tempDir();
  s.host.folderChanged();
  assert.equal((await s.host.whenSettled()).folderState, 'not-a-vault');
  assert.equal(s.host.watching, false);
  assert.equal(newService.watcher, undefined);
  await s.host.dispose();

  // With nobody holding it, a folder change opens nothing.
  const idle = makeHost(first);
  idle.folder = second;
  idle.host.folderChanged();
  assert.deepEqual(await idle.host.whenSettled(), { kind: 'closed' });
  assert.equal(idle.loads, 0);
  await idle.host.dispose();
});

test('dispose stops the watcher and refuses later holders', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();
  const service = s.host.service;
  await s.host.dispose();
  assert.deepEqual(s.host.state, { kind: 'closed' });
  assert.equal(s.host.watching, false);
  assert.equal(service.watcher, undefined);
  assert.throws(() => s.host.acquire(), /disposed/);
});

test('the last release and dispose wait for a reload the watcher started, so nothing still works in the folder (SA-464)', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  const hold = s.host.acquire();
  await s.host.whenSettled();
  // A reload the watcher has just started, held part-way: each one reads the vault and runs git in its folder.
  let service = s.host.service;
  let realRead = service.readSnapshot.bind(service);
  let reading = false;
  let finished = false;
  let release1;
  const gate = new Promise((r) => (release1 = r));
  service.readSnapshot = async () => {
    reading = true;
    await gate;
    const snap = await realRead();
    finished = true;
    return snap;
  };
  service.emitSnapshot();
  await waitFor(() => reading, 'the reload to start');

  hold.dispose();
  let settled = false;
  const closing = s.host.whenSettled().then(() => (settled = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(settled, false, 'the release finished while a reload was still reading the folder');
  assert.equal(service.watcher, undefined, 'the watcher is closed first');
  release1();
  await closing;
  assert.equal(finished, true);
  assert.deepEqual(s.host.state, { kind: 'closed' });

  // dispose (the extension's deactivate) waits the same way.
  s.host.acquire();
  await s.host.whenSettled();
  assert.notEqual(s.host.service, service, 'a closed service is final, so the next open makes a new one');
  service = s.host.service;
  realRead = service.readSnapshot.bind(service);
  finished = false;
  reading = false;
  let release2;
  const gate2 = new Promise((r) => (release2 = r));
  service.readSnapshot = async () => {
    reading = true;
    await gate2;
    const snap = await realRead();
    finished = true;
    return snap;
  };
  service.emitSnapshot();
  await waitFor(() => reading, 'the second reload to start');
  let disposed = false;
  const disposing = s.host.dispose().then(() => (disposed = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(disposed, false, 'dispose finished while a reload was still reading the folder');
  release2();
  await disposing;
  assert.equal(finished, true);
});

test('a folder change waits for a write held by the lock, and late reads meanwhile get "still opening" (SA-467)', async () => {
  const first = await makeVault();
  const second = await makeVault();
  const s = makeHost(first);
  s.host.acquire();
  await s.host.whenSettled();
  // Another process holds the first vault's write lock.
  const lock = path.join(first, '.write-lock');
  fs.mkdirSync(lock);
  let wrote = false;
  const write = s.host.transition('SA-4', 'in_progress').then(() => (wrote = true));

  s.folder = second;
  s.host.folderChanged();
  await waitFor(() => s.host.state.kind === 'opening', 'the switch to start');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.host.state.kind, 'opening', 'the switch finished while a write to the old vault was waiting');
  assert.equal(wrote, false);
  assert.equal(s.host.service, undefined, 'the new vault was started on before the old one had finished');
  // What a view or panel refresh calls: this host's own words, never the closed service's.
  for (const read of ['ready', 'rules', 'snapshot']) {
    assert.throws(() => s.host[read](), /still opening/, read);
  }
  for (const read of ['item', 'related', 'dependencies', 'dependents', 'isReady', 'itemPath', 'resolveAttachment']) {
    assert.throws(() => s.host[read]('SA-4'), /still opening/, read);
  }

  fs.rmdirSync(lock);
  assert.deepEqual(await s.host.whenSettled(), { kind: 'open', root: path.resolve(second) });
  await write;
  assert.match(fs.readFileSync(path.join(first, 'items', 'SA-4.md'), 'utf8'), /status: in_progress/, 'the accepted write landed');
  assert.equal(s.host.item('SA-4').status, 'todo', 'the new vault is the one read');
  await s.host.dispose();
});

test('listeners told of a stop find the vault not open, never a closed service (SA-467)', async () => {
  const root = await makeVault();
  const s = makeHost(root);
  s.host.acquire();
  await s.host.whenSettled();
  const seen = [];
  s.host.onDidChangeState((st) => {
    seen.push(st.kind);
    assert.throws(() => s.host.ready(), /The agent vault is not open/);
  });
  s.folder = tempDir();
  s.host.folderChanged();
  await s.host.whenSettled();
  await s.host.dispose();
  assert.deepEqual(seen, ['refused', 'closed']);
  assert.deepEqual(s.logs.filter((l) => /listener failed/.test(l)), []);
});

test('a host.cjs without close(), getDependencies() or refresh() is refused, naming what it lacks', async () => {
  const root = await makeVault();
  class Older {}
  const s = makeHost(root, { load: () => ({ host: { VaultService: Older }, rules: require(RULES) }) });
  s.host.acquire();
  const state = await s.host.whenSettled();
  assert.equal(state.kind, 'failed');
  assert.match(state.message, /close or getDependencies or refresh/);
  await s.host.dispose();
});

test('a bundle that fails to load leaves the host failed, saying why', async () => {
  const root = await makeVault();
  const s = makeHost(root, {
    load: () => {
      throw new Error('synthetic: no host.cjs');
    },
  });
  s.host.acquire();
  const state = await s.host.whenSettled();
  assert.equal(state.kind, 'failed');
  assert.match(state.message, /no host\.cjs/);
  assert.throws(() => s.host.snapshot(), /could not be opened/);
  await s.host.dispose();
});

test('the OneDrive roots come from the environment, absolute and once each', () => {
  const base = path.resolve(os.tmpdir(), 'od');
  assert.deepEqual(syncedRootsFromEnv({}), []);
  assert.deepEqual(
    syncedRootsFromEnv({
      OneDrive: base,
      OneDriveConsumer: base + path.sep,
      OneDriveCommercial: 'relative\\path',
      Other: path.resolve(os.tmpdir(), 'other'),
    }),
    [base],
  );
  assert.deepEqual(syncedRootsFromEnv({ OneDriveCommercial: path.join(base, 'Work'), OneDrive: '  ' }), [path.join(base, 'Work')]);
});
