'use strict';
// The records of the worktrees Start a Worker makes (src/workerWorktreeRecords.ts, SA-853): a file each, and the ones older
// versions kept in globalState.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorktreeRecords } = require('../out/workerWorktreeRecords');
const { sharedGlobalState } = require('./helpers/globalState');

const KEY = 'agentVault.workerWorktrees';

/** A storage folder, a repo folder, and windows on both. */
function setup(t, initial) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-records-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = path.join(root, 'repo');
  const dir = path.join(root, 'storage', 'worker-worktrees');
  /** A record, and its worktree's folder unless `gone`. */
  const made = (n, { gone, ...more } = {}) => {
    const rec = { path: path.join(repo, '.claude', 'worktrees', `worker-demo-${n}-abc12${n}`), repo, key: `DEMO-${n}`, vault: root, createdAt: n, ...more };
    if (!gone) fs.mkdirSync(rec.path, { recursive: true });
    return rec;
  };
  const shared = sharedGlobalState({ initial: { [KEY]: initial?.(made) } });
  const window = () => {
    const w = shared.window();
    const log = [];
    const records = new WorktreeRecords(dir, { get: () => w.get(KEY), update: (l) => w.update(KEY, l) }, (l) => log.push(l));
    return { records, log, w };
  };
  const files = () => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  return { root, repo, dir, made, shared, window, files };
}

test('a record is on disk at once, for every window, and two windows adding at once keep both', async (t) => {
  const s = setup(t);
  const [one, two] = [s.window(), s.window()];
  assert.deepEqual(one.records.all(), []);
  const [a, b] = [s.made(1), s.made(2)];
  two.records.add(b);
  one.records.add(a);
  for (const w of [one, two]) assert.deepEqual(w.records.all(), [a, b], 'oldest first');
  one.records.add({ ...a, createdAt: 3 });
  assert.deepEqual(two.records.all().map((r) => r.createdAt), [2, 3], 'the same worktree again replaces its record');
  assert.equal(s.files().length, 2);
  assert.ok(s.files().every((n) => /^worker-demo-\d-abc12\d-[0-9a-f]{12}\.json$/.test(n)), s.files().join());
  await one.records.drop([a.path]);
  assert.deepEqual(two.records.all(), [b]);
  assert.equal(s.shared.stored[KEY], undefined, 'nothing goes to globalState');
  assert.deepEqual([one.log, two.log], [[], []]);
});

test('a file that is no record is left out and logged once, and hides no other', (t) => {
  const s = setup(t);
  const { records, log } = s.window();
  const rec = s.made(1);
  records.add(rec);
  fs.writeFileSync(path.join(s.dir, 'a.json'), '{ "path": ');
  fs.writeFileSync(path.join(s.dir, 'b.json'), JSON.stringify({ path: 1 }));
  fs.mkdirSync(path.join(s.dir, 'c.json'));
  fs.writeFileSync(path.join(s.dir, 'd.json.abcd.tmp'), '');
  assert.deepEqual(records.all(), [rec]);
  assert.deepEqual(records.all(), [rec]);
  assert.equal(log.length, 3, log.join('\n'));
  for (const name of ['a.json', 'b.json', 'c.json']) assert.ok(log.some((l) => l.includes(name)), name);
});

test("records in globalState get a file while their worktree is there, so what happens there later doesn't matter", async (t) => {
  const s = setup(t, (made) => [made(1), made(2, { gone: true }), { ...made(3), path: path.join(made(3).path, 'elsewhere') }, 'nonsense']);
  const { records, log, w } = s.window();
  assert.deepEqual(records.all().map((r) => r.key), ['DEMO-1', 'DEMO-2', 'DEMO-3'], 'all are read');
  assert.equal(s.files().length, 1, 'only one whose worktree is there, and is one of ours, gets a file');
  assert.equal(w.get(KEY).length, 4, 'and it stays there for an older version');
  await w.update(KEY, undefined);
  await s.shared.settled();
  assert.deepEqual(records.all(), [s.made(1)]);
  assert.deepEqual(log, []);
});

test('a dropped record goes from both places, and one that comes back from globalState gets no file', async (t) => {
  const s = setup(t, (made) => [made(1), made(2)]);
  const [one, two] = [s.window(), s.window()];
  const [a, b] = one.records.all();
  fs.rmdirSync(a.path);
  // Another value being saved brings the old list back after the drop.
  await one.w.update('synthetic', 1);
  await one.records.drop([a.path]);
  assert.equal(s.files().length, 1);
  assert.deepEqual(two.w.get(KEY), [a, b], 'the other window still has the old list');
  assert.deepEqual(two.records.all(), [a, b], 'which it reads, and finds gone when it checks it');
  for (let i = 0; i < 40; i++) {
    assert.deepEqual(one.records.all(), [b]);
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(s.files().length, 1, 'no file for a worktree that is gone');
  // Dropped by the other window too, should it have come back for good.
  await two.records.drop([a.path]);
  await s.shared.settled();
  for (const w of [one, two, s.window()]) assert.deepEqual(w.records.all(), [b]);
});

test('a record that cannot be written is thrown, and one that cannot be copied is still read', (t) => {
  const s = setup(t, (made) => [made(1)]);
  fs.mkdirSync(path.dirname(s.dir));
  fs.writeFileSync(s.dir, 'a file where the folder should be');
  const { records, log } = s.window();
  assert.throws(() => records.add(s.made(2)));
  assert.deepEqual(records.all(), [s.made(1)]);
  records.all();
  assert.equal(log.length, 2, log.join('\n'));
  assert.match(log[0], /could not be read/);
  assert.match(log[1], /could not be copied to a file/);
  const none = new WorktreeRecords(undefined, { get: () => undefined, update: async () => undefined }, () => undefined);
  assert.throws(() => none.add(s.made(2)), /no storage folder/);
  assert.deepEqual(none.all(), []);
});
