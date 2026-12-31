// SA-604: which folders are a worker's worktree, and what each Claude Code process started in one is given of its repo's
// settings (src/workerRepoSettings.ts). With real git in throwaway folders; every setting is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const { WorkerRepoSettings } = require('../out/workerRepoSettings.js');
const { WorkerSettingsFiles } = require('../out/vaultWorkerFiles.js');
const { leftOutNotice, readIfThere, ruleFolder } = require('../out/workerSettings.js');
const { realFolder } = require('../out/vaultServer.js');

/** Claude Code's replies to `get_settings`, by case. */
const replies = Object.fromEntries(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'worker-settings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((l) => [l.case, l.response.response]),
);

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });

function temp(t, running = new Set()) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-repo-settings-')));
  // A start with no answer yet asks git behind it, which has the repo as its folder for as long as it runs.
  t.after(async () => {
    while (running.size) await Promise.allSettled(running).then(() => new Promise((r) => setTimeout(r, 5)));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return root;
}

function made(root, name) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'Synthetic');
  return dir;
}

const write = (repo, name, value) => {
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', name), typeof value === 'string' ? value : JSON.stringify(value));
};

/** A worktree of `repo` as Start a Worker makes it, and its record. */
function worktree(repo, hex = 'abc123') {
  const dir = path.join(repo, '.claude', 'worktrees', `worker-demo-1-${hex}`);
  git(repo, 'worktree', 'add', '--quiet', '--detach', dir, 'HEAD');
  return { path: dir, repo, key: 'DEMO-1', vault: '/v', createdAt: 1 };
}

function setup(t, opts = {}) {
  const running = new Set();
  const root = temp(t, running);
  const repo = made(root, 'repo');
  write(repo, 'settings.json', { permissions: { ask: ['SHARED'] } });
  write(repo, 'settings.local.json', { permissions: { deny: ['LOCAL'] } });
  const rec = worktree(repo);
  // `passed`: the log's lines on what a start is given, which every start has.
  const calls = { git: [], log: [], passed: [], warn: [], asked: 0 };
  // `managed`: what Claude Code last answered; `answer`: whether it answers when it is asked.
  const state = { records: [rec], trusted: true, managed: null, answer: async () => true };
  const userFile = path.join(root, 'user-settings.json');
  const storage = opts.storage ?? path.join(root, 'storage', 'worker-settings');
  const files = new WorkerSettingsFiles(storage, (l) => calls.log.push(l));
  const settings = new WorkerRepoSettings({
    records: () => state.records,
    files,
    readFile: readIfThere,
    isThere: (p) => !!fs.lstatSync(p, { throwIfNoEntry: false }),
    realFolder,
    trusted: () => state.trusted,
    git: (args, cwd) => {
      calls.git.push(args);
      const done = new Promise((resolve, reject) => execFile('git', args, { cwd }, (err, out) => (err ? reject(err) : resolve(out))));
      running.add(done);
      done.catch(() => undefined).then(() => running.delete(done));
      return done;
    },
    userFile: () => userFile,
    askManaged: () => (calls.asked++, state.answer()),
    managed: () => state.managed,
    managedWaitMs: opts.managedWaitMs,
    log: (l) => (/ (is|are) passed to | files to pass to /.test(l) ? calls.passed : calls.log).push(l),
    warn: (m) => calls.warn.push(m),
  });
  /** What one process started in `folder` gets: the settings in its file, or undefined. */
  const given = (folder, start = {}) => {
    const h = settings.handle(() => folder, { terminal: false, ...start });
    const args = h.args();
    h.dispose();
    if (!args.length) return undefined;
    assert.equal(args.length, 2);
    assert.equal(args[0], '--settings');
    return JSON.parse(fs.readFileSync(args[1], 'utf8'));
  };
  return { root, repo, rec, calls, state, files, settings, given, userFile };
}

const BOTH = { permissions: { ask: ['SHARED'], deny: ['LOCAL'] } };

test("a start in a worker's worktree, or a folder in it, gets both settings files", async (t) => {
  const { rec, calls, settings, given } = setup(t);
  const sub = path.join(rec.path, 'src', 'deep');
  fs.mkdirSync(sub, { recursive: true });
  const folders = [rec.path, sub, rec.path + path.sep];
  if (process.platform === 'win32') {
    folders.push(rec.path[0].toLowerCase() + rec.path.slice(1), rec.path.toUpperCase(), rec.path.replace(/\\/g, '/'));
  }
  for (const folder of folders) {
    await settings.prepare(folder);
    assert.deepEqual(given(folder), BOTH, folder);
  }
  assert.deepEqual(calls.warn, []);
});

test("a rule with a leading slash is passed for the worktree's root, also for a start in a folder in it or through a link (SA-609)", async (t) => {
  const { root, repo, rec, calls, state, settings, given } = setup(t);
  write(repo, 'settings.json', { permissions: { allow: ['Edit(/src/**)'], deny: ['Read(/secrets/**)'] } });
  write(repo, 'settings.local.json', { permissions: { ask: ['Edit(/migrations/**)'], deny: ['Read(.env)'] } });
  const sub = path.join(rec.path, 'src');
  fs.mkdirSync(sub);
  const at = ruleFolder(rec.path);
  assert.match(at, process.platform === 'win32' ? /^\/\/[a-z]\/.*worker-demo-1-abc123$/ : /^\/\/.*worker-demo-1-abc123$/);
  const want = { permissions: { allow: [`Edit(${at}/src/**)`], ask: [`Edit(${at}/migrations/**)`], deny: [`Read(${at}/secrets/**)`, 'Read(.env)'] } };
  for (const folder of [rec.path, sub, rec.path + path.sep]) {
    await settings.prepare(folder);
    assert.deepEqual(given(folder), want, folder);
  }
  // Two worktrees of the repo each get their own.
  const other = worktree(repo, 'def456');
  state.records = [rec, other];
  assert.deepEqual(given(other.path).permissions.allow, [`Edit(${ruleFolder(other.path)}/src/**)`]);
  // The repo opened through a link: the record has the link's path, and a session is in either.
  const link = path.join(root, 'link');
  fs.symlinkSync(repo, link, 'junction');
  const through = { ...rec, repo: link, path: path.join(link, path.relative(repo, rec.path)) };
  state.records = [through];
  const [l, r] = [ruleFolder(through.path), at];
  for (const [folder, [first, second]] of [[through.path, [l, r]], [path.join(through.path, 'src'), [l, r]], [rec.path, [r, l]], [sub, [r, l]]]) {
    await settings.prepare(folder);
    assert.deepEqual(given(folder), {
      permissions: {
        allow: [`Edit(${first}/src/**)`],
        ask: [first, second].map((d) => `Edit(${d}/migrations/**)`),
        deny: [...[first, second].map((d) => `Read(${d}/secrets/**)`), 'Read(.env)'],
      },
    }, folder);
  }
  assert.deepEqual([calls.warn, calls.log], [[], []]);
});

test("a worktree whose path a rule can't name is logged, once and by its path only (SA-609)", { skip: process.platform !== 'win32' && 'Windows paths' }, async (t) => {
  const { repo, rec, calls, state, settings, given } = setup(t);
  fs.rmSync(path.join(repo, '.claude', 'settings.local.json'));
  write(repo, 'settings.json', { permissions: { allow: ['Edit(/SECRET/**)'] } });
  const long = (p) => `\\\\?\\${p}`;
  state.records = [{ ...rec, repo: long(repo), path: long(rec.path) }];
  await settings.prepare(long(rec.path));
  assert.deepEqual(given(long(rec.path)), { permissions: { allow: ['Edit(/SECRET/**)'] } });
  given(long(rec.path));
  const lines = calls.log.filter((l) => l.includes('may not apply'));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(long(rec.path)) && !lines[0].includes('SECRET'), lines[0]);
  assert.deepEqual(calls.warn, []);
});

test('a folder in no worktree Start a Worker made is given nothing, asks git nothing and warns of nothing', async (t) => {
  const { root, repo, rec, calls, state, settings, given } = setup(t);
  const byHand = path.join(repo, '.claude', 'worktrees', 'mine');
  git(repo, 'worktree', 'add', '--quiet', '--detach', byHand);
  // Repos and worktrees of their own inside the worker's, and a link that leads out of it.
  const clone = made(rec.path, 'clone');
  fs.mkdirSync(path.join(clone, 'src'));
  const nested = path.join(rec.path, 'nested');
  git(repo, 'worktree', 'add', '--quiet', '--detach', nested);
  const link = path.join(rec.path, 'link');
  fs.symlinkSync(byHand, link, 'junction');
  const none = [repo, path.join(repo, '.claude'), byHand, clone, path.join(clone, 'src'), nested, link, root, path.join(root, 'gone'), undefined];
  for (const folder of none) {
    assert.equal(settings.prepare(folder), undefined, folder);
    assert.equal(given(folder), undefined, folder);
    assert.equal(await settings.first(folder ?? root, false), undefined, folder);
  }
  // A record that names another folder than the one a worker gets is not taken for one.
  state.records = [{ ...rec, path: byHand }];
  assert.equal(given(byHand), undefined);
  assert.deepEqual([calls.git, calls.warn, calls.log], [[], [], []]);
});

test("a worktree that looks like a worker's but has no record is given nothing, and the user is told once what to do (SA-853)", async (t) => {
  const { root, repo, rec, calls, state, settings, given } = setup(t);
  state.records = [];
  const sub = path.join(rec.path, 'src');
  fs.mkdirSync(sub);
  const quiet = { quiet: true };
  assert.equal(settings.prepare(rec.path), undefined);
  assert.equal(await settings.first(rec.path, false), undefined);
  assert.deepEqual([calls.warn, calls.log], [[], []], 'nothing is said before a process starts');
  assert.equal(given(rec.path, quiet), undefined);
  assert.deepEqual([calls.warn.length, calls.log.length], [0, 1], 'only logged for a ping');
  for (const folder of [rec.path, sub, rec.path]) assert.equal(given(folder), undefined);
  assert.equal(given(rec.path, { terminal: true }), undefined);
  assert.equal(calls.warn.length, 1);
  assert.equal(
    calls.warn[0],
    `The hooks and permission rules of ${repo} could not be passed to the Claude Code session in ${rec.path}: SessionsAI has no record that it made that worktree. The session runs without the ones that are not committed. To have them, start a new worker on DEMO-1, or commit the settings to the repo and bring that commit into the worktree.`,
  );
  assert.ok(calls.log.every((l) => l === `Worker on DEMO-1: ${calls.warn[0]}`), calls.log.join('\n'));
  // Another one is said for itself.
  const other = worktree(repo, 'def456').path;
  given(other);
  assert.equal(calls.warn.length, 2);
  // Recorded, but its real folder can't be told.
  state.records = [rec];
  const lost = setup(t);
  lost.settings.deps.realFolder = () => undefined;
  assert.equal(lost.given(lost.rec.path), undefined);
  assert.match(lost.calls.warn[0], /worker-demo-1-abc123: it can't be told which folder that is\. /);

  // Silent: another repo's worktree, or a repo, in a folder with such a name.
  calls.warn.length = calls.log.length = 0;
  state.records = [];
  const theirs = path.join(path.dirname(rec.path), 'worker-demo-3-abc123');
  git(made(root, 'other'), 'worktree', 'add', '--quiet', '--detach', theirs);
  const own = made(path.dirname(rec.path), 'worker-demo-4-abc123');
  for (const folder of [theirs, own]) assert.equal(given(folder), undefined);
  assert.deepEqual([calls.warn, calls.log], [[], []]);
});

test('without a record, nothing is said when the repo has nothing the worktree lacks (SA-853)', async (t) => {
  const { repo, rec, calls, state, given } = setup(t);
  state.records = [];
  fs.rmSync(path.join(repo, '.claude', 'settings.local.json'));
  write(rec.path, 'settings.json', { permissions: { ask: ['SHARED'] } });
  given(rec.path);
  assert.deepEqual([calls.warn, calls.log], [[], []], 'the worktree has the same file');
  write(repo, 'settings.json', { permissions: { ask: ['CHANGED'] } });
  given(rec.path);
  assert.equal(calls.warn.length, 1, 'the repo has a change that is not in it');
  const none = setup(t);
  none.state.records = [];
  fs.rmSync(path.join(none.repo, '.claude', 'settings.json'));
  write(none.repo, 'settings.local.json', '\n');
  none.given(none.rec.path);
  assert.deepEqual([none.calls.warn, none.calls.log], [[], []], 'the repo has no settings');
});

test('the log says once per worktree and kind of start what is passed, by file, and says so when it changes (SA-853)', async (t) => {
  const { repo, rec, calls, settings, given } = setup(t);
  await settings.prepare(rec.path);
  for (let i = 0; i < 2; i++) given(rec.path);
  assert.deepEqual(calls.passed, [`Worker on DEMO-1: the settings of ${repo} are passed to ${rec.path}, from .claude/settings.json and .claude/settings.local.json.`]);
  given(rec.path, { terminal: true });
  assert.equal(calls.passed.length, 2);
  fs.rmSync(path.join(repo, '.claude', 'settings.local.json'));
  write(repo, 'settings.json', {});
  given(rec.path);
  assert.equal(calls.passed[2], `Worker on DEMO-1: nothing in .claude/settings.json of ${repo} is passed to ${rec.path}.`);
  fs.rmSync(path.join(repo, '.claude', 'settings.json'));
  for (let i = 0; i < 2; i++) given(rec.path);
  assert.deepEqual(calls.passed.slice(3), [`Worker on DEMO-1: ${repo} has no .claude settings files to pass to ${rec.path}.`]);
  assert.deepEqual(calls.warn, []);
});

test("in a worker's worktree inside another one, the inner one's repo counts, in whichever order they are recorded", async (t) => {
  const { rec, calls, state, settings, given } = setup(t);
  // A worker started in a clone that lies in an older worker's worktree.
  const clone = made(rec.path, 'clone');
  write(clone, 'settings.json', { permissions: { deny: ['INNER'] } });
  const inner = worktree(clone, 'def456');
  const sub = path.join(inner.path, 'src');
  fs.mkdirSync(sub);
  for (const records of [[rec, inner], [inner, rec]]) {
    state.records = records;
    for (const [folder, wanted] of [[inner.path, { permissions: { deny: ['INNER'] } }], [sub, { permissions: { deny: ['INNER'] } }], [rec.path, BOTH], [clone, undefined]]) {
      await settings.prepare(folder);
      assert.deepEqual(given(folder), wanted, folder);
    }
  }
  assert.deepEqual(calls.warn, []);
  // The outer one's settings are not given in place of the inner's when those can't be told.
  fs.renameSync(path.join(clone, '.git'), path.join(clone, 'gone'));
  assert.equal(given(inner.path), undefined);
  assert.equal(calls.warn.length, 1);
});

test('another repo put at the same path never gets the settings, and that is said once', async (t) => {
  const { root, rec, calls, settings, given } = setup(t);
  fs.rmSync(rec.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  // A repo of its own, then a worktree of another repo.
  made(path.dirname(rec.path), path.basename(rec.path));
  assert.equal(settings.prepare(rec.path), undefined);
  assert.equal(given(rec.path), undefined);
  fs.rmSync(rec.path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  git(made(root, 'other'), 'worktree', 'add', '--quiet', '--detach', rec.path);
  assert.equal(given(rec.path), undefined);
  // And a `.git` file that is not one.
  // (git hides the file it wrote, and Windows won't write over a hidden one.)
  fs.rmSync(path.join(rec.path, '.git'));
  fs.writeFileSync(path.join(rec.path, '.git'), 'nonsense');
  assert.equal(given(rec.path), undefined);
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0], /could not be passed to the Claude Code session in .*worker-demo-1-abc123: that folder is no longer a worktree of .*repo\. /);
});

test('a main checkout that is no repo any more says so; a moved worktree starts as before', async (t) => {
  const { repo, rec, calls, given } = setup(t);
  const moved = path.join(path.dirname(rec.path), 'moved');
  git(repo, 'worktree', 'move', rec.path, moved);
  assert.equal(given(moved), undefined);
  assert.equal(given(rec.path), undefined);
  assert.deepEqual(calls.warn, []);
  git(repo, 'worktree', 'move', moved, rec.path);
  assert.deepEqual(given(rec.path), { permissions: { ask: ['SHARED'], deny: ['LOCAL'] } });
  fs.renameSync(path.join(repo, '.git'), path.join(repo, 'gone'));
  assert.equal(given(rec.path), undefined);
  assert.equal(calls.warn.length, 1);
});

test('a submodule, and a repo whose checkouts are all worktrees, are recognised', async (t) => {
  const { root, state, given } = setup(t);
  const outer = made(root, 'outer');
  git(outer, 'submodule', '--quiet', 'add', made(root, 'inner'), 'sub');
  const bare = path.join(root, 'bare.git');
  git(root, 'clone', '-q', '--bare', path.join(root, 'inner'), bare);
  const linked = path.join(root, 'linked');
  git(bare, 'worktree', 'add', '--quiet', '--detach', linked);
  for (const repo of [path.join(outer, 'sub'), linked]) {
    write(repo, 'settings.json', { permissions: { ask: ['THEIRS'] } });
    const rec = worktree(repo);
    state.records = [rec];
    assert.deepEqual(given(rec.path), { permissions: { ask: ['THEIRS'] } }, repo);
  }
});

test('a settings file with a byte order mark is read; one that is empty is nothing; a bad one is said, and the other still goes (SA-607)', async (t) => {
  const { repo, rec, calls, given } = setup(t);
  write(repo, 'settings.json', `\uFEFF${JSON.stringify({ permissions: { ask: ['MARKED'] } })}`);
  assert.deepEqual(given(rec.path).permissions.ask, ['MARKED']);
  write(repo, 'settings.json', '\uFEFF\n');
  assert.deepEqual(given(rec.path), { permissions: { deny: ['LOCAL'] } });
  assert.deepEqual(calls.warn, []);
  write(repo, 'settings.json', '{ "permissions": { "ask": ["SECRET"], } }');
  assert.deepEqual(given(rec.path), { permissions: { deny: ['LOCAL'] } });
  assert.deepEqual(given(rec.path), { permissions: { deny: ['LOCAL'] } });
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0], /of .*settings\.json could not be passed .*: the file is not JSON\./);
  // There, but not to be read.
  fs.rmSync(path.join(repo, '.claude', 'settings.json'));
  fs.mkdirSync(path.join(repo, '.claude', 'settings.json'));
  assert.deepEqual(given(rec.path), { permissions: { deny: ['LOCAL'] } });
  assert.match(calls.warn[1], /settings\.json could not be passed .*: the file can't be read\./);
  assert.ok(!/SECRET|MARKED|LOCAL/.test([...calls.log, ...calls.warn].join('\n')), 'never what a file says');
});

test('a hook or rule with a wrong value is said once, and only logged for a ping; the rest and the other file still go (SA-614)', async (t) => {
  const { repo, rec, calls, settings, given } = setup(t);
  const good = { hooks: [{ type: 'command', command: 'GOOD' }] };
  write(repo, 'settings.json', { model: 'SECRET', cleanupPeriodDays: 'SECRET', permissions: { ask: ['SHARED'] }, hooks: { PreToolUse: [good, { hooks: [{ type: 'command', command: 'SECRET', timeout: 'x' }] }] } });
  const want = { permissions: { ask: ['SHARED'], deny: ['LOCAL'] }, hooks: { PreToolUse: [good] } };
  assert.deepEqual(given(rec.path, { quiet: true }), want);
  await settings.first(rec.path, false);
  assert.deepEqual(calls.warn, []);
  assert.deepEqual(given(rec.path), want);
  assert.deepEqual(given(rec.path, { terminal: true }), want);
  const file = path.join(repo, '.claude', 'settings.json');
  assert.deepEqual(calls.warn, [`Some hooks or permission rules in ${file} were not passed to the Claude Code session in ${rec.path}: hooks.PreToolUse has a value Claude Code doesn't accept. Fix it there.`]);
  assert.ok(calls.log.some((l) => l.includes('cleanupPeriodDays (settings.json, wrong type, for which Claude Code refuses the file)') && l.includes('model (settings.json, left out with the refused file)')), calls.log.join('\n'));
  assert.ok(!/SECRET/.test([...calls.log, ...calls.warn].join('\n')), 'never what a file says');
  // Nothing is said of a file whose rules and hooks all arrive; the message that the worker started names it.
  write(repo, 'settings.json', { model: 1, permissions: { ask: 'SHARED' }, hooks: { PreToolUse: [good] } });
  assert.deepEqual(given(rec.path), want);
  assert.equal(calls.warn.length, 1);
});

test('each process gets the files as they are then, and one tab holds one file until it is closed', async (t) => {
  const { repo, rec, files, settings } = setup(t);
  const h = settings.handle(() => rec.path, { terminal: false });
  const first = h.args()[1];
  assert.ok(files.isHeld(first));
  write(repo, 'settings.json', { permissions: { ask: ['ADDED SINCE'] } });
  const second = h.args()[1];
  assert.notEqual(second, first);
  assert.deepEqual(JSON.parse(fs.readFileSync(second, 'utf8')).permissions.ask, ['ADDED SINCE']);
  assert.deepEqual([files.isHeld(first), files.isHeld(second)], [false, true]);
  // Nothing left to give, and nothing to say about it.
  fs.rmSync(path.join(repo, '.claude', 'settings.json'));
  fs.rmSync(path.join(repo, '.claude', 'settings.local.json'));
  assert.deepEqual(h.args(), []);
  write(repo, 'settings.json', { permissions: { ask: ['BACK'] } });
  const third = h.args()[1];
  h.dispose();
  assert.equal(files.isHeld(third), false);
  assert.deepEqual(h.args(), [], 'a closed tab starts nothing');
});

test("the local file's allow rules wait for git's answer about that very text (SA-608)", async (t) => {
  const { repo, rec, calls, state, settings, given } = setup(t);
  state.trusted = false;
  const local = (rule) => write(repo, 'settings.local.json', { permissions: { allow: [rule] } });
  const allowed = () => given(rec.path)?.permissions.allow;
  local('MINE');
  assert.equal(allowed(), undefined, 'git was not asked yet');
  // Starts at the same time share one question, the one that start began.
  await Promise.all([settings.prepare(rec.path), settings.prepare(rec.path)]);
  assert.equal(calls.git.filter((a) => a.includes('ls-files')).length, 2);
  assert.deepEqual(allowed(), ['MINE']);
  local('OTHER');
  assert.equal(allowed(), undefined, 'other text, so the answer does not count');
  await settings.prepare(rec.path);
  assert.deepEqual(allowed(), ['OTHER']);
  // Tracked: the repo's.
  git(repo, 'add', '-f', '.claude/settings.local.json');
  await settings.prepare(rec.path);
  assert.equal(allowed(), undefined);
  git(repo, 'rm', '-q', '--cached', '.claude/settings.local.json');
  // Under git's lock the answer is not kept, not even for the next start.
  const lock = path.join(repo, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  await settings.prepare(rec.path);
  assert.equal(allowed(), undefined);
  await settings.prepare(rec.path);
  fs.rmSync(lock);
  assert.equal(allowed(), undefined);
  await settings.prepare(rec.path);
  assert.deepEqual(allowed(), ['OTHER']);
  assert.deepEqual(calls.warn, []);
});

test('trust and the kind of start are read at each start, and what is left out is logged once', async (t) => {
  const { repo, rec, calls, state, settings, given } = setup(t);
  write(repo, 'settings.json', { permissions: { allow: ['ALLOWED'], ask: ['ASK'], defaultMode: 'bypassPermissions' }, env: { DEMO_VARIABLE: 'VALUE' } });
  fs.rmSync(path.join(repo, '.claude', 'settings.local.json'));
  await settings.prepare(rec.path);
  const all = { permissions: { allow: ['ALLOWED'], ask: ['ASK'] }, env: { DEMO_VARIABLE: 'VALUE' } };
  assert.deepEqual(given(rec.path), all);
  assert.deepEqual(given(rec.path, { terminal: true }), all);
  state.trusted = false;
  assert.deepEqual(given(rec.path), { permissions: { ask: ['ASK'] }, env: { DEMO_VARIABLE: 'VALUE' } });
  assert.deepEqual(given(rec.path, { terminal: true }), { permissions: { ask: ['ASK'] } });
  const lines = calls.log.length;
  given(rec.path);
  given(rec.path, { terminal: true });
  assert.equal(calls.log.length, lines, 'the same line is not logged again');
  assert.ok(calls.log.every((l) => l.startsWith('Worker on DEMO-1: left out of the settings of ')), calls.log.join('\n'));
  assert.ok(!/ALLOWED|bypassPermissions|VALUE/.test(calls.log.join('\n')));
});

const LOOSE = { sandbox: { failIfUnavailable: false, excludedCommands: ['VALUE'] }, permissions: { ask: ['ASK'] } };
/** What is left of both files. Only a user's `true` takes out `failIfUnavailable: false`. */
const TIGHT = { permissions: { ask: ['ASK'], deny: ['LOCAL'] }, sandbox: { failIfUnavailable: false } };
const LOOSE_BOTH = { ...LOOSE, permissions: TIGHT.permissions };

test('Claude Code is asked for the managed settings only when the repo has an entry they can take out, once for starts at the same time (SA-610)', async (t) => {
  const { root, repo, rec, calls, state, settings, given } = setup(t);
  await settings.prepare(rec.path);
  assert.deepEqual(given(rec.path), BOTH);
  assert.equal(calls.asked, 0, 'no such entry');
  write(repo, 'settings.json', LOOSE);
  await settings.prepare(root);
  assert.equal(calls.asked, 0, "not a worker's folder");
  await Promise.all([settings.prepare(rec.path), settings.prepare(rec.path)]);
  assert.equal(calls.asked, 1);
  assert.deepEqual(given(rec.path), LOOSE_BOTH);
  assert.deepEqual(calls.log, []);
  // What Claude Code says then counts at the next process, also between two of one tab.
  state.managed = { sandbox: { allowUnsandboxedCommands: false } };
  assert.deepEqual(given(rec.path), TIGHT);
  assert.match(calls.log.join('\n'), /^Worker on DEMO-1: left out of the settings of .*: sandbox\.excludedCommands \(settings\.json, ignored in a repo's file while sandbox\.allowUnsandboxedCommands is off in the managed settings\)\.$/);
  assert.equal(calls.asked, 1);
  assert.deepEqual(calls.warn, []);
});

test("the first start says why an entry goes that goes whatever the managed settings are, and doesn't ask for them (SA-610)", async (t) => {
  const { repo, rec, calls, state, settings, given, userFile } = setup(t);
  const first = async () => leftOutNotice(await settings.first(rec.path, false), repo);
  write(repo, 'settings.json', { permissions: { additionalDirectories: ['../x'], allow: ['Edit(src/**)', 'WebFetch'] } });
  state.trusted = false;
  assert.equal(await first(), `Left out until you trust the repo in Claude Code: permissions.allow, permissions.additionalDirectories. To trust it, run claude in ${repo} once and accept its question.`);
  state.trusted = true;
  write(repo, 'settings.json', { permissions: { additionalDirectories: ['../x'] } });
  fs.writeFileSync(userFile, JSON.stringify({ permissions: { blockReadsOutsideWorkingDirectories: true } }));
  assert.equal(
    await first(),
    "Left out, since Claude Code ignores it in a repo's settings files while permissions.blockReadsOutsideWorkingDirectories is on in your own settings: permissions.additionalDirectories.",
  );
  // Nor does a start that didn't wait for `prepare`.
  assert.deepEqual(given(rec.path), { permissions: { deny: ['LOCAL'] } });
  assert.equal(calls.asked, 0);
  assert.ok(!/didn't say/.test(calls.log.join('\n')));
});

test("the user's own settings are read at each start, and one that can't be read makes the entries go (SA-610)", async (t) => {
  const { repo, rec, state, settings, given, userFile } = setup(t);
  write(repo, 'settings.json', LOOSE);
  state.managed = { sandbox: { allowUnsandboxedCommands: false } };
  await settings.prepare(rec.path);
  const user = (text) => (fs.writeFileSync(userFile, text), given(rec.path).sandbox);
  assert.deepEqual(given(rec.path).sandbox, { failIfUnavailable: false }, 'no file');
  assert.equal(user('\uFEFF{"sandbox":{"failIfUnavailable":true}}'), undefined);
  assert.deepEqual(user('{}'), { failIfUnavailable: false });
  assert.deepEqual(user(''), { failIfUnavailable: false });
  assert.equal(user('{"sandbox":'), undefined);
  fs.rmSync(userFile);
  fs.mkdirSync(userFile);
  assert.equal(given(rec.path).sandbox, undefined);
});

test('with no answer about the managed settings, or a late one, the entries go and the start goes on (SA-610)', { timeout: 60_000 }, async (t) => {
  const { repo, rec, calls, state, settings, given } = setup(t, { managedWaitMs: 60 });
  write(repo, 'settings.json', LOOSE);
  // Never asked before this start: it doesn't wait, and the next one has the answer.
  assert.deepEqual(given(rec.path), TIGHT);
  assert.equal(calls.asked, 1);
  await settings.prepare(rec.path);
  assert.deepEqual(given(rec.path), LOOSE_BOTH);
  // It can't say, or fails: an answer from before doesn't count.
  for (const answer of [async () => false, async () => Promise.reject(new Error('gone'))]) {
    state.answer = answer;
    await settings.prepare(rec.path);
    assert.deepEqual(given(rec.path), TIGHT);
    assert.match(calls.log.join('\n'), /excludedCommands \(settings\.json, Claude Code didn't say which managed settings apply\)/);
    state.answer = async () => true;
    await settings.prepare(rec.path);
    assert.deepEqual(given(rec.path), LOOSE_BOTH);
  }
  // It answered, but something it depends on has changed since.
  state.managed = undefined;
  assert.deepEqual(given(rec.path), TIGHT);
  state.managed = null;
  await settings.prepare(rec.path);
  // It hangs: the start goes on without, and the answer counts once it comes.
  let answer;
  state.answer = () => new Promise((resolve) => (answer = resolve));
  const asked = calls.asked;
  await settings.prepare(rec.path);
  assert.deepEqual(given(rec.path), TIGHT);
  assert.ok(calls.log.some((l) => /did not say within 0\.06 s which managed settings apply/.test(l)));
  await settings.prepare(rec.path);
  assert.equal(calls.asked, asked + 1, 'still the same question');
  answer(true);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(given(rec.path), LOOSE_BOTH);
  assert.ok(!/VALUE/.test(calls.log.join('\n')));
  assert.deepEqual(calls.warn, []);
});

test('a path that can\'t be on the line, or a file that can\'t be written, is said once, and only logged for a ping', async (t) => {
  const { root, repo, rec, calls, given } = setup(t);
  const refuse = () => 'a synthetic reason';
  assert.equal(given(rec.path, { refuse, quiet: true }), undefined);
  assert.deepEqual(calls.warn, []);
  assert.equal(calls.log.length, 1);
  assert.equal(given(rec.path, { refuse }), undefined);
  assert.equal(given(rec.path, { refuse }), undefined);
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0], new RegExp(`^The hooks and permission rules of .*repo could not be passed .*: a synthetic reason\\. The session runs without the ones that are not committed\\.$`));
  assert.ok(given(rec.path, { refuse: () => undefined }));
  // A file where the storage folder would be.
  const blocked = path.join(root, 'blocked');
  fs.writeFileSync(blocked, '');
  const h = setup(t, { storage: path.join(blocked, 'worker-settings') });
  assert.equal(h.given(h.rec.path), undefined);
  assert.equal(h.calls.warn.length, 1);
  assert.match(h.calls.warn[0], /the file they go in couldn't be written\./);
});

test('settings Claude Code refused are told once per window, and the tab gets the text each time (SA-622)', async (t) => {
  const { root, repo, rec, calls, settings } = setup(t);
  await settings.prepare(rec.path);
  const about = (name, file) => JSON.parse(JSON.stringify(replies[name]).replaceAll('settings-0123456789abcdef.json', path.basename(file)));
  const started = (folder, start = {}) => {
    const h = settings.handle(() => folder, { terminal: false, ...start });
    t.after(() => h.dispose());
    return { h, file: h.args()[1] };
  };
  const { h, file } = started(rec.path);
  const text = h.refused(about('refused', file), file, true);
  assert.ok(text.includes(rec.path) && text.includes(`passed on from ${repo} apply there, so the turn was stopped.`) && text.includes('cleanupPeriodDays'), text);
  assert.deepEqual(calls.warn, [text]);
  // The next process, also in another tab.
  const other = started(rec.path);
  assert.equal(other.h.refused(about('refused', other.file), other.file, true), text);
  assert.equal(calls.warn.length, 1);
  assert.equal(calls.log.length, 2);

  // Taken, or refused in another file: nothing. Not known, or only in part: a log line, with the key.
  for (const name of ['good', 'others', 'empty']) {
    assert.equal(h.refused(about(name, file), file, true), undefined, name);
  }
  assert.equal(calls.log.length, 2);
  assert.equal(h.refused({}, file, true), undefined);
  assert.equal(h.refused({ ...replies.good, errors: about('refused', file).errors }, file, true), undefined);
  assert.equal(calls.log.length, 4);
  assert.match(calls.log[2], /^Worker on DEMO-1: Claude Code didn't say whether it took/);
  assert.match(calls.log[3], /^Worker on DEMO-1: Claude Code refused some of .*: cleanupPeriodDays\.$/);
  assert.equal(calls.warn.length, 1);

  // A folder that is no worker's has no file to be refused.
  const none = started(root);
  assert.equal(none.file, undefined);
  assert.equal(none.h.refused(about('refused', file), file, true), undefined);
  assert.equal(calls.warn.length, 1);
});
