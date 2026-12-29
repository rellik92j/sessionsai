// SA-554: an existing agent vault's Git commands stay in the vault's own repository, whatever repository a variable in
// VS Code's environment names. SA-570: and keep the vault's own author, time and hooks, whatever Git set for a commit of
// its own. The bundled core and server, on throwaway vaults and repositories.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { connect } = require('./helpers/mcpClient');
const { REPO_VARS, requireOnOwnRepo, vaultGitEnv, withoutCommandVars } = require('../out/vaultGitEnv');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { agentVaultEntry, SERVER_MAIN_PATH } = require('../out/vaultServer');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const SERVER = path.join(EXT, 'vendor', 'vault', 'mcp-server.cjs');
const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-git-env-'));
// A Git config of the test's own, and none of the variables a Git hook running the tests would have.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n');
for (const name of Object.keys(process.env)) {
  if (/^GIT_/i.test(name) && !/^GIT_(CONFIG_(NOSYSTEM|GLOBAL)|EXEC_PATH)$/i.test(name)) delete process.env[name];
}
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: vaultGitEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const everything = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => path.join(e.parentPath, e.name))
    .sort()
    .map((p) => [path.relative(dir, p), fs.statSync(p).isFile() ? fs.readFileSync(p, 'latin1') : null]);

/** What a `post-commit` hook of another repository leaves when it runs. */
const HOOK_RAN = path.join(TEMP, 'hook-ran');
const slashes = (p) => p.replace(/\\/g, '/');

/** What Git itself gives the editor it starts for a `git -c … commit --author --date` in `dir`. The commit is given up. */
function editorEnv(dir, hooks) {
  const out = path.join(TEMP, `${path.basename(dir)}-editor.json`);
  const editor = path.join(TEMP, 'editor.cjs');
  fs.writeFileSync(editor, "require('node:fs').writeFileSync(process.env.EDITOR_OUT, JSON.stringify(process.env));\nprocess.exit(1);\n");
  assert.throws(() =>
    execFileSync('git', ['-c', `core.hooksPath=${slashes(hooks)}`, '-c', 'user.name=Set With C', 'commit', '--author=Someone Else <else@example.com>', '--date=2001-01-01T00:00:00Z'], {
      cwd: dir,
      env: { ...process.env, GIT_EDITOR: `"${slashes(process.execPath)}" "${slashes(editor)}"`, EDITOR_OUT: out },
      stdio: 'ignore',
    }),
  );
  return Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(out, 'utf8'))).filter(([name]) => name.startsWith('GIT_') && process.env[name] === undefined && name !== 'GIT_EDITOR'));
}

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
  const hooks = path.join(TEMP, `${name}-hooks`);
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'post-commit'), `#!/bin/sh\necho ran > "${slashes(HOOK_RAN)}"\n`, { mode: 0o755 });
  const editor = editorEnv(dir, hooks);
  const { GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_AUTHOR_DATE, GIT_CONFIG_PARAMETERS } = editor;
  assert.deepEqual([GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_AUTHOR_DATE], ['Someone Else', 'else@example.com', '@978307200 +0000'], 'Git gives its editor all three');
  assert.match(GIT_CONFIG_PARAMETERS, /core\.hooksPath.*-hooks/);
  const cases = [
    ...Object.entries(vars).map(([key, value]) => ({ what: key, env: { [key]: value } })),
    { what: 'all that Git gives its editor', env: editor },
    { what: 'the author Git gives its editor', env: { GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_AUTHOR_DATE } },
    { what: 'GIT_CONFIG_PARAMETERS', env: { GIT_CONFIG_PARAMETERS } },
    // Git gives an editor this one in `git rebase --committer-date-is-author-date`.
    { what: 'GIT_COMMITTER_DATE', env: { GIT_COMMITTER_DATE: '@978307200 +0000' } },
    { what: 'GIT_QUARANTINE_PATH', env: { GIT_QUARANTINE_PATH: path.join(dot, 'objects', 'incoming') } },
    { what: "the user's own author", env: { GIT_AUTHOR_NAME: 'Chosen', GIT_AUTHOR_EMAIL: 'chosen@example.com' }, author: 'Chosen <chosen@example.com>' },
  ];
  return { dir, cases };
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

/**
 * Runs `edit` with each case's variables set: the vault gets one commit more each time, by its own author at the time of
 * the edit, no hook of another repository runs, and the user's repository stays as it is.
 */
async function withEach(root, repo, edit) {
  const before = everything(repo.dir);
  for (const { what, env, author = 'Synthetic Person <person@example.com>' } of repo.cases) {
    const had = commits(root);
    const from = Math.floor(Date.now() / 1000);
    Object.assign(process.env, env);
    try {
      await edit(what);
      for (const [name, value] of Object.entries(env)) assert.equal(process.env[name], value, `${name} is still set for everything else in this process`);
    } finally {
      for (const name of Object.keys(env)) delete process.env[name];
    }
    assert.deepEqual(everything(repo.dir), before, `${what}: the user's repository`);
    assert.equal(commits(root), had + 1, `${what}: the vault's own history has the edit`);
    assert.equal(git(root, 'status', '--porcelain'), '', `${what}: nothing is left uncommitted in the vault`);
    const [by, committer, ...times] = git(root, 'log', '-1', '--format=%an <%ae>%n%cn <%ce>%n%at%n%ct').split('\n');
    assert.deepEqual([by, committer], [author, 'Synthetic Person <person@example.com>'], what);
    for (const time of times) assert.ok(Number(time) >= from && Number(time) <= Date.now() / 1000, `${what}: the time of the edit, not ${time}`);
    assert.ok(!fs.existsSync(HOOK_RAN), `${what}: another repository's hook ran`);
  }
  assert.equal(git(repo.dir, 'status', '--porcelain'), 'A  b.js');
}

test("an edit from the views, and an item's history, use the vault's own repository and settings with each of Git's variables set", async () => {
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

test("the server a session gets writes to the vault's own repository with its own settings, with each of Git's variables in its environment", async () => {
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
  assert.deepEqual(vaultGitEnv(env), process.platform === 'win32' ? { Path: 'x', GIT_AUTHOR_NAME: 'me' } : { Path: 'x', GIT_AUTHOR_NAME: 'me', Git_Index_File: 'b' });
  assert.equal(env.GIT_DIR, 'a');
});

test('an author with a date is one Git set, and is left out; one with none is the user\'s own, as is what else they set for all of their Git use', () => {
  const kept = { GIT_COMMITTER_NAME: 'me', GIT_COMMITTER_EMAIL: 'me@example.com', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c', GIT_CONFIG_GLOBAL: 'd' };
  const author = { GIT_AUTHOR_NAME: 'me', GIT_AUTHOR_EMAIL: 'me@example.com' };
  assert.deepEqual(vaultGitEnv({ ...kept, ...author }), { ...kept, ...author });
  assert.deepEqual(vaultGitEnv({ ...kept, ...author, GIT_AUTHOR_DATE: '@1 +0000' }), kept);
  if (process.platform === 'win32') assert.deepEqual(vaultGitEnv({ ...kept, ...author, Git_Author_Date: '@1 +0000' }), kept);
  assert.deepEqual(withoutCommandVars({ ...author, GIT_DIR: 'a', GIT_COMMITTER_DATE: 'b', GIT_CONFIG_PARAMETERS: 'c', GIT_QUARANTINE_PATH: 'd' }), { ...author, GIT_DIR: 'a' });
});

test('the bundled host and server start processes only through execFile, the one call that is given the clean environment and the Git on the PATH', () => {
  for (const file of [HOST, SERVER]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.match(/require\("(node:)?child_process"\)/g)?.length, 1, file);
    const [, name] = /var (\w+) = require\("(?:node:)?child_process"\)/.exec(text);
    assert.deepEqual([...new Set([...text.matchAll(new RegExp(`${name}\\b(\\.\\w+)?`, 'g'))].map((m) => m[1]).filter(Boolean))], ['.execFile'], file);
  }
});

/** The ways the CommonJS file `text` could reach a module or a process that the `require` it is given doesn't see. */
const waysAround = (text) =>
  [
    /\bgetBuiltinModule\b/g,
    // Not the bare `import()` of a comment.
    /\bimport\s*\(\s*[^\s)]/g,
    /\bprocess\.(?:binding|_linkedBinding|dlopen|mainModule)\b/g,
    /\bcreateRequire\b/g,
    /\brequire\(\s*["'`](?:node:)?(?:module|worker_threads|cluster|vm|inspector(?:\/promises)?|repl)["'`]/g,
    // A module whose name isn't written out, or `require` handed on under another name.
    /\brequire\(\s*(?!["'])\S/g,
    /[=,(:]\s*require\s*[;,)]/g,
  ].flatMap((way) => text.match(way) ?? []);

test('no bundled file can start a process some other way, and rules.cjs starts none', () => {
  const rules = fs.readFileSync(path.join(EXT, BUNDLED_RULES_PATH), 'utf8');
  // The server's own `import()`, of a module it names.
  const server = fs.readFileSync(SERVER, 'utf8').replace(/\bimport\("node:fs"\)/g, '');
  assert.deepEqual([waysAround(fs.readFileSync(HOST, 'utf8')), waysAround(server), waysAround(rules)], [[], [], []]);
  assert.doesNotMatch(rules, /child_process/);
  for (const way of [
    'process.getBuiltinModule("child_process")',
    'await import("node:child_process")',
    'import( name )',
    'process.binding("spawn_sync")',
    'require("node:module")',
    "require('worker_threads')",
    'require(name)',
    'const load = require;',
  ]) {
    assert.equal(waysAround(`x; ${way}`).length, 1, way);
  }
});

test('a file loaded this way gets an execFile that answers as the real one does, with or without a callback', async () => {
  const file = path.join(TEMP, 'uses-exec-file.cjs');
  fs.writeFileSync(file, 'const { execFile } = require("child_process");\nmodule.exports = { execFile, run: require("util").promisify(execFile), dir: __dirname, load: () => import("node:fs") };\n');
  const { execFile: own, run, dir, load } = requireOnOwnRepo(file);
  assert.equal(dir, TEMP);
  assert.equal((await load()).default, fs, 'its import() works');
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
    // One given by name is found on the PATH, and an error has that name.
    assert.match((await run('git', ['--version'])).stdout, /^git version /);
    const child = run('git', ['--version']).child;
    assert.equal(typeof child.pid, 'number');
    await new Promise((resolve) => child.on('close', resolve));
    await assert.rejects(run('no-such-program', ['x']), { code: 'ENOENT', message: 'spawn no-such-program ENOENT', path: 'no-such-program' });
    await assert.rejects(run('git', ['no-such-command']), { message: /^Command failed: git no-such-command\n/ });
    assert.equal(await new Promise((resolve) => own('no-such-program', (err) => resolve(err.message))), 'spawn no-such-program ENOENT');
    await assert.rejects(run(process.execPath, ['-e', 'console.error("why"); process.exit(3)']), (err) => err.code === 3 && err.stderr.trim() === 'why');
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.KEPT;
  }
});
