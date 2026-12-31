'use strict';
// SA-788: the git and gh run for a worker work on the repository of the folder they are given, whatever repository a
// variable in VS Code's environment names. Real git, in throwaway repositories.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { honourE2eEnv } = require('../out/e2eEnv');
const { terminalGitEnv } = require('../out/vaultGitEnv');
const { realFolder } = require('../out/vaultServer');
const { WorkerRepoSettings } = require('../out/workerRepoSettings');
const { WorkerSettingsFiles } = require('../out/vaultWorkerFiles');
const { readIfThere } = require('../out/workerSettings');
const { discardUnusedWorktree, removeWorktree } = require('../out/workerWorktrees');

const load = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? {} : load(request, ...rest));
const { gh, workerGit } = require('../out/workerWorktreesWiring');
Module._load = load;

const TEMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-worker-git-')));
// A Git config of the test's own, and none of the variables a Git hook running the tests would have. This process only.
for (const name of Object.keys(process.env)) {
  if (/^GIT_/i.test(name) && !/^GIT_EXEC_PATH$/i.test(name)) delete process.env[name];
}
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n[core]\n autocrlf = false\n excludesFile =\n');
/** What the test's own git gets: the environment before any case adds to it. */
const PLAIN = { ...process.env };
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: PLAIN, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repository with `files` committed. */
function repoWith(name, files) {
  const dir = path.join(TEMP, name);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', `first of ${name}`);
  return dir;
}

async function withEnv(vars, body) {
  const before = Object.fromEntries(Object.keys(vars).map((name) => [name, process.env[name]]));
  Object.assign(process.env, vars);
  try {
    return await body();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** The other repository, in a linked worktree with a staged file, and the variables that name it. */
function otherRepo(name) {
  const main = repoWith(`${name}-main`, { 'other.txt': 'other\n' });
  const dir = path.join(TEMP, name);
  git(main, 'worktree', 'add', '-q', '-b', 'side', dir);
  fs.writeFileSync(path.join(dir, 'staged.txt'), 'staged\n');
  git(dir, 'add', 'staged.txt');
  const dot = git(dir, 'rev-parse', '--absolute-git-dir');
  const one = { GIT_DIR: dot, GIT_WORK_TREE: dir, GIT_INDEX_FILE: path.join(dot, 'index') };
  const state = () => [git(dir, 'status', '--porcelain'), git(main, 'worktree', 'list', '--porcelain'), git(main, 'for-each-ref')];
  return { cases: [...Object.entries(one).map(([key, value]) => [key, { [key]: value }]), ['all three', one]], state };
}

test("a worker's worktree is made, looked at and removed in its own repo, and the other one is left as it was", async () => {
  const other = otherRepo('other-a');
  const before = other.state();
  const repo = repoWith('own-a', { 'own.txt': 'own\n', '.gitignore': '.claude/\n' });
  for (const [what, vars] of other.cases) {
    await withEnv(vars, async () => {
      const make = async (name) => {
        const dir = path.join(repo, '.claude', 'worktrees', name);
        await workerGit(['worktree', 'add', '--detach', dir, 'HEAD'], repo);
        assert.deepEqual(fs.readdirSync(dir).sort(), ['.git', '.gitignore', 'own.txt'], what);
        assert.equal(git(dir, 'log', '--format=%s'), 'first of own-a', what);
        assert.equal(git(dir, 'status', '--porcelain'), '', what);
        return dir;
      };
      if (Object.keys(vars).length > 1) {
        const unused = await make('worker-demo-1-aaaaaa');
        assert.equal(await discardUnusedWorktree(repo, unused, workerGit), true, what);
      }
      const done = await make('worker-demo-2-bbbbbb');
      const deps = {
        git: workerGit,
        gh: async () => '[]',
        exists: fs.existsSync,
        vault: () => TEMP,
        realFolder,
        itemStatus: async () => 'done',
        inUse: () => undefined,
      };
      const rec = { path: done, repo, key: 'DEMO-2', vault: TEMP, createdAt: 1 };
      fs.writeFileSync(path.join(done, 'new.txt'), 'not committed\n');
      assert.equal((await removeWorktree(rec, deps)).removed, false, `${what}: a new file is seen`);
      fs.rmSync(path.join(done, 'new.txt'));
      const removed = await removeWorktree(rec, deps);
      assert.equal(removed.removed, true, `${what}: ${removed.reason}`);
      assert.ok(!fs.existsSync(done), what);
    });
    assert.deepEqual(other.state(), before, what);
  }
});

test("whether settings.local.json is the repo's own file is asked of the worker's repo", async () => {
  const other = otherRepo('other-b');
  const local = JSON.stringify({ permissions: { allow: ['SYNTHETIC'] } });
  const committed = repoWith('own-b', { '.claude/settings.local.json': local });
  const users = repoWith('own-b2', { 'own.txt': 'own\n' });
  fs.mkdirSync(path.join(users, '.claude'));
  fs.writeFileSync(path.join(users, '.claude', 'settings.local.json'), local);
  const worktree = (repo) => path.join(repo, '.claude', 'worktrees', 'worker-demo-1-abc123');
  for (const repo of [committed, users]) git(repo, 'worktree', 'add', '-q', '--detach', worktree(repo));
  /** The allow rules a worker in `repo`'s worktree is given. */
  const allowed = async (repo, vars) =>
    withEnv(vars, async () => {
      const dir = worktree(repo);
      const settings = new WorkerRepoSettings({
        records: () => [{ path: dir, repo, key: 'DEMO-1', createdAt: 1 }],
        files: new WorkerSettingsFiles(path.join(TEMP, 'storage'), () => undefined),
        readFile: readIfThere,
        isThere: fs.existsSync,
        realFolder,
        trusted: () => false,
        git: workerGit,
        userFile: () => path.join(TEMP, 'no-user-settings.json'),
        askManaged: async () => true,
        managed: () => null,
        log: () => undefined,
        warn: () => undefined,
      });
      await settings.prepare(dir);
      const handle = settings.handle(() => dir, { terminal: false });
      const [, file] = handle.args();
      const given = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      handle.dispose();
      return given.permissions?.allow;
    });
  for (const [what, vars] of [['no variable', {}], ...other.cases]) {
    assert.equal(await allowed(committed, vars), undefined, `${what}: a committed file is the repo's`);
    assert.deepEqual(await allowed(users, vars), ['SYNTHETIC'], `${what}: one that is not is the user's`);
  }
});

test("gh runs without the variables, so it finds the worker's repo", async () => {
  const other = otherRepo('other-c');
  const repo = repoWith('own-c', { 'own.txt': 'own\n' });
  const standIn = path.join(TEMP, 'gh.cjs');
  fs.writeFileSync(
    standIn,
    `const top = require('node:child_process').execFileSync('git', ['log', '--format=%s'], { encoding: 'utf8' });
process.stdout.write(JSON.stringify([top.trim(), ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'].filter((n) => n in process.env), process.env.KEPT, process.argv.slice(2)]));
`,
  );
  honourE2eEnv(true);
  try {
    for (const [what, vars] of other.cases) {
      const said = await withEnv({ ...vars, KEPT: 'kept', SESSIONSAI_E2E_GH: standIn }, () => gh(['pr', 'list'], repo));
      assert.deepEqual(JSON.parse(said), ['first of own-c', [], 'kept', ['pr', 'list']], what);
    }
  } finally {
    honourE2eEnv(false);
  }
});

test('git that is not there is told apart from git that refuses the folder', async () => {
  await withEnv({ PATH: path.join(TEMP, 'nothing-here') }, () => assert.rejects(workerGit(['--version'], TEMP), { notRun: true, code: 'ENOENT' }));
  await assert.rejects(workerGit(['rev-parse', 'HEAD'], TEMP), (err) => /not a git repository/.test(err.message) && !('notRun' in err));
});

test('a terminal is told to leave out the same variables, and no others', () => {
  const env = { PATH: 'x', GIT_DIR: 'a', GIT_INDEX_FILE: 'b', GIT_AUTHOR_NAME: 'me', GIT_CONFIG_GLOBAL: 'c' };
  assert.deepEqual(terminalGitEnv(env), { GIT_DIR: null, GIT_INDEX_FILE: null });
  assert.deepEqual(terminalGitEnv({ ...env, GIT_AUTHOR_DATE: '@1 +0000' }), { GIT_DIR: null, GIT_INDEX_FILE: null, GIT_AUTHOR_NAME: null, GIT_AUTHOR_DATE: null });
  assert.deepEqual(terminalGitEnv({ PATH: 'x' }), {});
});
