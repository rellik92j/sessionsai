// The helpers that keep the vault tests from starting Git thousands of times (SA-699): what they may answer themselves,
// and what must still reach Git.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

// Every Git that is really started, by its arguments: gitAnswers takes this one for the real `execFile`.
const started = [];
const execFile = childProcess.execFile;
childProcess.execFile = Object.assign((...args) => execFile(...args), {
  [promisify.custom]: (file, args, options) => (started.push(args.join(' ')), promisify(execFile)(file, args, options)),
});
require('./helpers/gitAnswers');
const run = promisify(childProcess.execFile);
const { BriefVaultService } = require('./helpers/briefVault');
const { VaultService } = require('../vendor/vault/host.cjs');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-helpers-'));
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n');
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
test.beforeEach(() => void (started.length = 0));

let made = 0;
const folder = () => {
  const dir = path.join(TEMP, `f${++made}`);
  fs.mkdirSync(dir);
  return dir;
};
const TOP = ['rev-parse', '--show-toplevel'];
const answer = (cwd, args = TOP, options = {}) => run('git', args, { cwd, ...options }).then((r) => r.stdout.trim(), (err) => err);

test("Git's own refusal is given again for another vault in no repository, and its version anywhere", async () => {
  const first = await answer(folder());
  assert.equal(first.code, 128);
  assert.match(first.stderr, /not a git repository/);
  assert.equal(await answer(folder()), first);
  assert.match((await answer(folder(), ['add', '-A'])).stderr, /not a git repository/);
  await answer(folder(), ['add', '-A']);
  assert.match(await answer(folder(), ['--version']), /^git version /);
  await answer(folder(), ['--version']);
  assert.deepEqual(started, ['rev-parse --show-toplevel', 'add -A', '--version']);
});

test('a vault that is in a repository by now, itself or through a folder above or a link, is asked about each time', async () => {
  const outer = folder();
  const inside = path.join(outer, 'vault');
  fs.mkdirSync(inside);
  assert.equal((await answer(inside)).code, 128);
  await run('git', ['init', '-q'], { cwd: outer });
  // A junction on Windows, which needs no rights.
  const link = path.join(folder(), 'link');
  fs.symlinkSync(inside, link, 'junction');
  started.length = 0;
  for (const dir of [outer, inside, link, inside]) {
    assert.equal(path.basename(await answer(dir)), path.basename(outer));
  }
  assert.equal(started.length, 4);
  fs.writeFileSync(path.join(inside, 'a.txt'), 'x');
  assert.equal(await answer(inside, ['add', '-A']), '');
  assert.equal(await answer(inside, ['ls-files']), 'a.txt', 'the file was not really added');
});

test('a variable that names a repository, another PATH, a folder that is gone, and any other question go to Git', async () => {
  const repo = folder();
  await run('git', ['init', '-q'], { cwd: repo });
  const plain = folder();
  await answer(plain);
  started.length = 0;
  for (let i = 0; i < 2; i++) assert.equal(typeof (await answer(plain, TOP, { env: { ...process.env, GIT_DIR: path.join(repo, '.git') } })), 'string');
  for (let i = 0; i < 2; i++) assert.equal((await answer(path.join(plain, 'gone'), ['--version'])).code, 'ENOENT');
  for (let i = 0; i < 2; i++) assert.equal((await answer(plain, ['status'])).code, 128);
  assert.equal(started.length, 6);
  // A Git that is not found is no answer to keep.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'));
  for (let i = 0; i < 2; i++) assert.equal((await answer(plain, TOP, { env: { ...env, PATH: folder() } })).code, 'ENOENT');
  assert.equal(started.length, 8);
});

test('a brief service writes what the real one does, commits it in a vault with a history, and watches nothing', async () => {
  const root = folder();
  const svc = new BriefVaultService({ log: () => undefined });
  await svc.init(root);
  await svc.createProject({ key: 'SA', name: 'Synthetic' });
  assert.equal((await svc.turnOnHistory()).outcome, 'done');
  await svc.createItem({ project: 'SA', summary: 'Synthetic item' });
  assert.equal(svc.watcher, undefined);
  await svc.close();
  assert.equal(await answer(root, ['rev-list', '--count', 'HEAD']), '2');
  assert.equal(await answer(root, ['status', '--porcelain']), '');
  const real = new VaultService({ log: () => undefined });
  try {
    await real.open(root);
    assert.ok(real.watcher, 'the service keeps its watcher under another name now');
    assert.equal(real.read((v) => v.getItem('SA-1')).summary, 'Synthetic item');
  } finally {
    await real.close();
  }
});
