// SA-554: an existing agent vault's Git commands stay in the vault's own repository, whatever repository a variable in
// VS Code's environment names. The bundled core and server, on throwaway vaults and repositories.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { connect } = require('./helpers/mcpClient');
const { REPO_VARS, requireOnOwnRepo, withoutRepoVars } = require('../out/vaultGitEnv');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { agentVaultEntry, SERVER_MAIN_PATH } = require('../out/vaultServer');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-git-env-'));
// A Git config of the test's own, and none of the variables a Git hook running the tests would have.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n');
for (const name of REPO_VARS) delete process.env[name];
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: withoutRepoVars(process.env), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const everything = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => path.join(e.parentPath, e.name))
    .sort()
    .map((p) => [path.relative(dir, p), fs.statSync(p).isFile() ? fs.readFileSync(p, 'latin1') : null]);

/** The user's repository, with a staged file, and what each variable holds to name it or a part of it. */
function userRepo(name) {
  const dir = path.join(TEMP, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'a.js'), 'v1');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'first');
  fs.writeFileSync(path.join(dir, 'b.js'), 'staged');
  git(dir, 'add', 'b.js');
  const dot = path.join(dir, '.git');
  const vars = {
    GIT_DIR: dot,
    GIT_WORK_TREE: dir,
    GIT_INDEX_FILE: path.join(dot, 'index'),
    GIT_OBJECT_DIRECTORY: path.join(dot, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(dot, 'objects'),
    GIT_COMMON_DIR: dot,
    GIT_CONFIG: path.join(dot, 'config'),
    GIT_REFERENCE_BACKEND: `files://${dot}`,
  };
  assert.deepEqual(Object.keys(vars).sort(), [...REPO_VARS].sort(), 'every variable is tried');
  return { dir, vars };
}

/** A vault with a history of its own and one item, DEMO-1. */
async function newVault(name) {
  const root = path.join(TEMP, name);
  const svc = new (requireOnOwnRepo(HOST).VaultService)({ log: () => undefined });
  try {
    await svc.init(root);
    fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic' });
    assert.equal((await svc.turnOnHistory()).outcome, 'done');
  } finally {
    await svc.close();
  }
  return root;
}

const commits = (root) => Number(git(root, 'rev-list', '--count', 'HEAD'));

/** Runs `edit` with each variable set: the vault gets one commit more each time, and the user's repository stays as it is. */
async function withEach(root, repo, edit) {
  const before = everything(repo.dir);
  for (const [name, value] of Object.entries(repo.vars)) {
    const had = commits(root);
    process.env[name] = value;
    try {
      await edit(name);
      assert.equal(process.env[name], value, `${name} is still set for everything else in this process`);
    } finally {
      delete process.env[name];
    }
    assert.deepEqual(everything(repo.dir), before, `${name}: the user's repository`);
    assert.equal(commits(root), had + 1, `${name}: the vault's own history has the edit`);
    assert.equal(git(root, 'status', '--porcelain'), '', `${name}: nothing is left uncommitted in the vault`);
  }
  assert.equal(git(repo.dir, 'status', '--porcelain'), 'A  b.js');
}

test("an edit from the views, and an item's history, use the vault's own repository with each of Git's repository variables set", async () => {
  const repo = userRepo('views-repo');
  const root = await newVault('views-vault');
  const host = new AgentVaultHost({
    load: () => ({ host: requireOnOwnRepo(HOST), rules: require(path.join(EXT, BUNDLED_RULES_PATH)) }),
    folder: () => root,
    probe: { isDirectory: (p) => fs.statSync(p).isDirectory(), isFile: (p) => fs.statSync(p).isFile() },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  host.acquire();
  try {
    assert.equal((await host.whenSettled()).kind, 'open');
    await withEach(root, repo, async (name) => {
      await host.updateItem('DEMO-1', { summary: `With ${name}` });
      const history = await host.history('DEMO-1', 25);
      assert.equal(history.kind, 'entries', name);
      assert.ok(JSON.stringify(history.rows[0]).includes(`With ${name}`), `${name}: ${JSON.stringify(history.rows[0])}`);
    });
  } finally {
    await host.dispose();
  }
});

test("the server a session gets writes to the vault's own repository with each of Git's repository variables in its environment", async () => {
  const repo = userRepo('server-repo');
  const root = await newVault('server-vault');
  const entry = agentVaultEntry({ execPath: process.execPath, serverPath: path.join(EXT, SERVER_MAIN_PATH), vaultDir: root, history: true });
  await withEach(root, repo, async (name) => {
    // `connect` gives the server this process's environment, as a client that passes all of its own would.
    const server = await connect(entry);
    try {
      const reply = await server.call('vault_update_item', { key: 'DEMO-1', summary: `With ${name}` });
      assert.ok(!reply.isError, JSON.stringify(reply));
    } finally {
      await server.close();
    }
  });
});

test('the variables are left out whatever case Windows has them in, and nothing else is', () => {
  const env = { Path: 'x', GIT_AUTHOR_NAME: 'me', GIT_DIR: 'a', Git_Index_File: 'b' };
  assert.deepEqual(withoutRepoVars(env), process.platform === 'win32' ? { Path: 'x', GIT_AUTHOR_NAME: 'me' } : { Path: 'x', GIT_AUTHOR_NAME: 'me', Git_Index_File: 'b' });
  assert.equal(env.GIT_DIR, 'a');
});

test('the bundled host starts processes only through execFile, the one call that is given the clean environment', () => {
  const text = fs.readFileSync(HOST, 'utf8');
  assert.equal(text.match(/require\("(node:)?child_process"\)/g)?.length, 1);
  const [, name] = /var (\w+) = require\("(?:node:)?child_process"\)/.exec(text);
  assert.deepEqual([...new Set([...text.matchAll(new RegExp(`${name}\\b(\\.\\w+)?`, 'g'))].map((m) => m[1]).filter(Boolean))], ['.execFile']);
});

test('a file loaded this way gets an execFile that answers as the real one does, with or without a callback', async () => {
  const file = path.join(TEMP, 'uses-exec-file.cjs');
  fs.writeFileSync(file, 'const { execFile } = require("child_process");\nmodule.exports = { execFile, run: require("util").promisify(execFile), dir: __dirname };\n');
  const { execFile: own, run, dir } = requireOnOwnRepo(file);
  assert.equal(dir, TEMP);
  assert.equal(requireOnOwnRepo(file).run, run, 'loaded once');
  const script = ['-p', '[process.env.GIT_DIR, process.env.KEPT].join()'];
  process.env.GIT_DIR = 'elsewhere';
  process.env.KEPT = 'kept';
  try {
    assert.deepEqual(await run(process.execPath, script), { stdout: ',kept\n', stderr: '' });
    assert.equal((await run(process.execPath, script, { env: { ...process.env, KEPT: 'given' } })).stdout, ',given\n');
    assert.equal(await new Promise((resolve, reject) => own(process.execPath, script, (err, out) => (err ? reject(err) : resolve(out)))), ',kept\n');
    assert.equal((await promisify(execFile)(process.execPath, script)).stdout, 'elsewhere,kept\n', 'the real one is as it was');
    await assert.rejects(run(path.join(TEMP, 'no-such-program')), { code: 'ENOENT' });
    await assert.rejects(run(process.execPath, ['-e', 'console.error("why"); process.exit(3)']), (err) => err.code === 3 && err.stderr.trim() === 'why');
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.KEPT;
  }
});
