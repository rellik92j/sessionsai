// SA-438: a worker's --settings file. Only its path goes on a command line; a file a live worker holds is never
// cleaned up. All settings are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WorkerSettingsFiles, WORKER_SETTINGS_MAX_AGE_MS } = require('../out/vaultWorkerFiles');

const temps = [];
test.after(() => {
  for (const d of temps) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-settings-'));
  temps.push(d);
  return path.join(d, 'worker-settings');
};

const SECRET = 'synthetic-token-0123456789';
const json = (extra = {}) => JSON.stringify({ env: { API_TOKEN: SECRET }, permissions: { allow: ['Bash(echo e2e)'] }, ...extra });

test('the arguments carry a content-named path, never the settings', () => {
  const dir = tempDir();
  const logs = [];
  const files = new WorkerSettingsFiles(dir, (l) => logs.push(l));
  const h = files.handle(() => json());
  const args = h.args();
  assert.equal(args.length, 2);
  assert.equal(args[0], '--settings');
  assert.match(path.basename(args[1]), /^settings-[0-9a-f]{16}\.json$/);
  assert.equal(path.dirname(args[1]), dir);
  assert.ok(!args.join(' ').includes(SECRET), 'the settings are on the command line');
  assert.equal(fs.readFileSync(args[1], 'utf8'), json());
  assert.deepEqual(h.args(), args, 'the same settings give the same file');
  assert.ok(!logs.join('\n').includes(SECRET));
});

test('changed settings move the hold to a new file; no settings give no arguments', () => {
  const files = new WorkerSettingsFiles(tempDir(), () => undefined);
  let value = json();
  const h = files.handle(() => value);
  const [, first] = h.args();
  value = json({ model: 'sonnet' });
  const [, second] = h.args();
  assert.notEqual(first, second);
  assert.equal(files.isHeld(first), false);
  assert.equal(files.isHeld(second), true);
  value = undefined;
  assert.deepEqual(h.args(), []);
  assert.equal(files.isHeld(second), false);
});

test('cleanup removes day-old files nothing holds, and spares and touches the ones a live worker holds', () => {
  const dir = tempDir();
  let now = Date.now();
  const files = new WorkerSettingsFiles(dir, () => undefined, () => now);
  const live = files.handle(() => json({ n: 1 }));
  const [, held] = live.args();
  const closed = files.handle(() => json({ n: 2 }));
  const [, free] = closed.args();
  closed.dispose();
  assert.deepEqual(closed.args(), [], 'a disposed handle passes nothing');
  const old = new Date(now - WORKER_SETTINGS_MAX_AGE_MS - 60_000);
  fs.utimesSync(held, old, old);
  fs.utimesSync(free, old, old);
  fs.writeFileSync(path.join(dir, 'not-ours.txt'), 'x');
  fs.utimesSync(path.join(dir, 'not-ours.txt'), old, old);
  now += 1000;
  // Another worker's start runs the cleanup.
  files.handle(() => json({ n: 3 })).args();
  assert.ok(fs.existsSync(held), 'a file a live tab holds was removed');
  assert.ok(fs.statSync(held).mtimeMs > old.getTime(), 'a held file is touched, so another window spares it too');
  assert.ok(!fs.existsSync(free), 'a released day-old file is kept');
  assert.ok(fs.existsSync(path.join(dir, 'not-ours.txt')), 'a file this module did not write was removed');
  live.dispose();
});

test('a sweep with no start removes day-old unheld files and touches held ones (SA-459)', () => {
  const dir = tempDir();
  let now = Date.now();
  const files = new WorkerSettingsFiles(dir, () => undefined, () => now);
  const live = files.handle(() => json({ n: 'live' }));
  const [, held] = live.args();
  const closed = files.handle(() => json({ n: 'closed' }));
  const [, free] = closed.args();
  closed.dispose();
  const fresh = files.handle(() => json({ n: 'fresh' }));
  const [, recent] = fresh.args();
  fresh.dispose();
  const old = new Date(now - WORKER_SETTINGS_MAX_AGE_MS - 60_000);
  for (const f of [held, free]) fs.utimesSync(f, old, old);
  fs.writeFileSync(path.join(dir, 'settings-notours.json'), 'x');
  fs.utimesSync(path.join(dir, 'settings-notours.json'), old, old);
  now += 1000;
  const before = fs.readdirSync(dir).length;
  files.sweep();
  assert.ok(fs.existsSync(held), 'a held file was removed');
  assert.ok(fs.statSync(held).mtimeMs > old.getTime(), 'a held file is touched');
  assert.ok(!fs.existsSync(free), 'a day-old unheld file is kept');
  assert.ok(fs.existsSync(recent), 'an unheld file under a day old was removed');
  assert.ok(fs.existsSync(path.join(dir, 'settings-notours.json')), 'a file of another name was removed');
  assert.equal(fs.readdirSync(dir).length, before - 1);
  live.dispose();
  // With no folder at all, a sweep does nothing.
  new WorkerSettingsFiles(path.join(dir, 'missing'), () => undefined).sweep();
  new WorkerSettingsFiles(undefined, () => undefined).sweep();
});

test('a file removed anyway is written again at the next start', () => {
  const files = new WorkerSettingsFiles(tempDir(), () => undefined);
  const h = files.handle(() => json());
  const [, file] = h.args();
  fs.rmSync(file);
  assert.deepEqual(h.args(), ['--settings', file]);
  assert.equal(fs.readFileSync(file, 'utf8'), json());
});

test('with no storage folder there are no arguments, and the log says why without the settings', () => {
  const logs = [];
  const h = new WorkerSettingsFiles(undefined, (l) => logs.push(l)).handle(() => json());
  assert.deepEqual(h.args(), []);
  assert.match(logs.join('\n'), /no storage folder/);
  assert.ok(!logs.join('\n').includes(SECRET));
});
