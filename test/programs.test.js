// How SessionsAI finds and starts git and gh (src/programs.ts): the lookup, that each caller gets the PATH's program, the
// settings Git gets, and that no file starts one some other way.
const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { execFileSync } = childProcess;
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { waitFor, writeSession, activateWithSidebar, deactivateBundle, vaultFlagFixture } = require('./helpers/activation');
const { connect } = require('./helpers/mcpClient');
const { asAsked, commandPathFolders, pathFolders, programPath, scriptPathFolders, runGit, runProgram } = require('../out/programs');
const { listMentionFiles } = require('../out/fileMentions');
const { git: agentsGit } = require('../out/vaultAgents');
const { checkFolder } = require('../out/vaultCreate');
const { requireOnOwnRepo } = require('../out/vaultGitEnv');
const { readItemHistory } = require('../out/vaultHistory');
const { BUNDLED_HOST_PATH } = require('../out/vaultHost');
const { agentVaultEntry, SERVER_MAIN_PATH } = require('../out/vaultServer');

const EXT = path.join(__dirname, '..');
const WINDOWS = process.platform === 'win32';
const TEMP = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'sessionsai-programs-'));
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

// Not set in VS Code.
delete process.env.NoDefaultCurrentDirectoryInExePath;
// A Git config of the tests' own.
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n[core]\n autocrlf = false\n[init]\n defaultBranch = main\n');

let made = 0;
const folder = () => {
  const dir = path.join(TEMP, `f${++made}`);
  fs.mkdirSync(dir);
  return dir;
};
/** The tests' own Git, which is the PATH's whichever folder it works in. */
const GIT = programPath('git');
const git = (dir, ...args) => execFileSync(GIT, args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
const run = (name, args, options = {}) => new Promise((resolve) => runProgram(name, args, options, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
/** Git in `dir` as the callers with a repository of the user's start it. */
const own = (dir, args, options = {}) => new Promise((resolve) => runGit(args, { cwd: dir, ...options }, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
/** Runs `body` with `vars` in the environment. */
async function withEnv(vars, body) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await body();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ------------------------------------------------------------------ the lookup

test('only the folders the PATH names in full are looked in, in order', () => {
  assert.deepEqual(pathFolders('C:\\one;;.;tools;\\tools;C:tools;..\\up;D:/two;\\\\server\\share\\bin;"C:\\a;b";\'C:\\c\';C:\\last\\', true), [
    'C:\\one',
    'D:/two',
    '\\\\server\\share\\bin',
    'C:\\a;b',
    'C:\\c',
    'C:\\last\\',
  ]);
  assert.deepEqual(pathFolders('/usr/bin::.:tools:../up:/home/me/bin', false), ['/usr/bin', '/home/me/bin']);
  assert.deepEqual([pathFolders('', true), pathFolders('', false)], [[], []]);
  // A space is part of a folder's name, but for claude and copilot. cmd.exe has only one kind of quotes.
  const odd = ' C:\\one;C:\\two ;\'C:\\three\';C:\\"fo;ur"; "C:\\five" ;tools;"C:\\six;C:\\seven';
  assert.deepEqual(pathFolders(odd, true), ['C:\\two ', 'C:\\three', 'C:\\"fo', 'C:\\six', 'C:\\seven']);
  assert.deepEqual(scriptPathFolders(odd), ['C:\\two ', 'C:\\fo;ur', 'C:\\six;C:\\seven']);
  assert.deepEqual(commandPathFolders(odd, true), ['C:\\one', 'C:\\two', 'C:\\fo;ur', 'C:\\five', 'C:\\six;C:\\seven']);
  assert.deepEqual(commandPathFolders(' /usr/bin:/opt/bin :tools: "/a b"', false), ['/usr/bin', '/opt/bin', '/a b']);
});

test('the program is the one Node and cmd.exe find, with a space or quotes in the PATH', { skip: !WINDOWS && 'Windows only' }, async () => {
  const [one, two] = [folder(), folder()];
  const system = path.join(process.env.SystemRoot, 'System32');
  fs.copyFileSync(path.join(system, 'hostname.exe'), path.join(one, 'demo-odd.exe'));
  fs.copyFileSync(path.join(system, 'whoami.exe'), path.join(two, 'demo-odd.exe'));
  const names = new Map([one, two].map((dir) => [execFileSync(path.join(dir, 'demo-odd.exe'), { encoding: 'utf8' }), dir]));
  assert.equal(names.size, 2);
  const start = (shell) => names.get(execFileSync('demo-odd', { cwd: TEMP, encoding: 'utf8', shell }));
  for (const [entry, node, cmd] of [
    [one, one, one],
    [` ${one}`, two, two],
    [`${one} `, two, two],
    [`"${one}"`, one, one],
    [`'${one}'`, one, two],
    [`${path.dirname(one)}\\"${path.basename(one)}"`, two, one],
  ]) {
    await withEnv({ PATH: `${entry};${two};${system}` }, () => {
      assert.deepEqual([start(false), start(true)], [node, cmd], `what starts: ${entry}`);
      assert.equal(programPath('demo-odd'), path.join(node, 'demo-odd.exe'), entry);
      const found = scriptPathFolders(process.env.PATH).find((dir) => fs.existsSync(path.join(dir, 'demo-odd.exe')));
      assert.equal(found, cmd, entry);
    });
  }
});

test('the first program of that name on the PATH is the one, looked up at each call', async () => {
  const [empty, odd, first, second] = [folder(), folder(), folder(), folder()];
  const file = (dir, ending) => path.join(dir, `git${ending}`);
  const write = (p, mode = 0o755) => (fs.writeFileSync(p, '', { mode }), p);
  // A folder of that name, and files that aren't a program.
  fs.mkdirSync(file(odd, WINDOWS ? '.exe' : ''));
  if (WINDOWS) ['', '.cmd', '.bat'].forEach((ending) => write(file(odd, ending)));
  const notRunnable = folder();
  if (!WINDOWS) write(file(notRunnable, ''), 0o644);
  await withEnv({ PATH: [empty, path.join(TEMP, 'gone'), odd, notRunnable, first, second].join(path.delimiter) }, () => {
    const none = programPath('git');
    assert.ok(path.isAbsolute(none) && !fs.existsSync(none), none);
    const later = write(file(second, WINDOWS ? '.exe' : ''));
    assert.equal(programPath('git'), later);
    const sooner = write(file(first, WINDOWS ? '.exe' : ''));
    assert.equal(programPath('git'), sooner);
    if (WINDOWS) {
      const com = write(file(first, '.com'));
      assert.equal(programPath('git'), com);
    }
  });
});

test('a Windows app alias is a program too', (t) => {
  const apps = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps');
  const alias = WINDOWS && fs.existsSync(apps) && fs.readdirSync(apps).find((f) => {
    try {
      return f.endsWith('.exe') && !fs.statSync(path.join(apps, f));
    } catch (err) {
      return err.code !== 'ENOENT';
    }
  });
  if (!alias) return t.skip('there is none here');
  return withEnv({ PATH: apps }, () => assert.equal(programPath(alias.slice(0, -4)), path.join(apps, alias)));
});

test('a file Windows says little about counts if it is there', { skip: !WINDOWS && 'the errors are Windows ones' }, async (t) => {
  // The errors are made up: what statSync says of an app alias, and of a file in a network folder that can't be reached.
  const real = fs.statSync;
  t.after(() => (fs.statSync = real));
  const [dir, next] = [folder(), folder()];
  fs.mkdirSync(path.join(dir, 'git.com'));
  const later = path.join(next, 'git.exe');
  fs.writeFileSync(later, '');
  await withEnv({ PATH: [dir, next].join(';') }, () => {
    for (const code of ['EACCES', 'UNKNOWN']) {
      fs.statSync = (file, ...rest) => {
        if (path.dirname(String(file)) === dir) throw Object.assign(new Error(code), { code });
        return real(file, ...rest);
      };
      assert.equal(programPath('git'), later, code);
      const alias = path.join(dir, 'git.exe');
      fs.writeFileSync(alias, '');
      assert.equal(programPath('git'), alias, code);
      fs.rmSync(alias);
    }
  });
});

test('an error names the program and arguments that were asked for, as Node does for a plain name', async () => {
  await withEnv({ PATH: folder() }, async () => {
    const { err } = await run('git', ['show', 'abc']);
    assert.deepEqual([err.message, err.code, err.path, err.syscall, err.spawnargs, err.cmd], ['spawn git ENOENT', 'ENOENT', 'git', 'spawn git', ['show', 'abc'], 'git show abc']);
    assert.equal((await run('gh', [])).err.message, 'spawn gh ENOENT');
  });
  const failed = await run('git', ['rev-parse', '--verify', '-q', 'no-such-thing'], { cwd: EXT });
  assert.deepEqual([failed.err.message, failed.err.cmd, failed.err.code], ['Command failed: git rev-parse --verify -q no-such-thing\n', 'git rev-parse --verify -q no-such-thing', 1]);
  // The settings of ours are left out too.
  const { err } = await own(EXT, ['rev-parse', '--verify', '-q', 'no-such-thing']);
  assert.deepEqual([err.message, err.cmd], [failed.err.message, failed.err.cmd]);
  assert.match((await run('git', ['--version'])).stdout, /^git version /);
  assert.equal(asAsked(null, ['a'], ['b']), null);
});

test('without Git each caller says or does what it did', async () => {
  const dir = folder();
  fs.writeFileSync(path.join(dir, 'a.txt'), '');
  await withEnv({ PATH: folder() }, async () => {
    assert.deepEqual((await listMentionFiles(dir)).entries, ['a.txt']);
    await assert.rejects(agentsGit(['--version'], dir), { message: 'spawn git ENOENT', code: 'ENOENT' });
    const history = await readItemHistory({ getHistory: async () => ({ entries: [], hasMore: false }) }, dir, { key: 'DEMO-1' }, 25, () => true);
    assert.match(history.message, /Git was not found\.$/);
    await assert.rejects(ghIn(dir), { message: 'spawn gh ENOENT' });
  });
});

// ------------------------------------------------------------------ each caller

/** `gh` as the worker worktrees use it, with no VS Code. */
function ghIn(dir) {
  const load = Module._load;
  Module._load = (request, ...rest) => (request === 'vscode' ? {} : load(request, ...rest));
  try {
    return require('../out/workerWorktreesWiring').gh([], dir);
  } finally {
    Module._load = load;
  }
}

const SYSTEM = path.join(process.env.SystemRoot ?? '', 'System32');
/**
 * Puts a git and a gh in `dir` that print this computer's name, and checks that they do.
 */
function ownPrograms(dir) {
  for (const name of ['git.exe', 'git.com', 'gh.exe', 'gh.com']) fs.copyFileSync(path.join(SYSTEM, 'hostname.exe'), path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'git.cmd'), '@hostname\r\n');
  const name = execFileSync(path.join(SYSTEM, 'hostname.exe'), { encoding: 'utf8' });
  for (const program of ['git', 'gh']) assert.equal(execFileSync(program, { cwd: dir, encoding: 'utf8' }), name, `${program} by name`);
  return dir;
}
const caller = (name, body) => test(`each caller gets the PATH's program: ${name}`, { skip: !WINDOWS && 'the programs are Windows ones' }, body);

const SETTINGS = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'safe.bareRepository=explicit'];
/** What SessionsAI starts Git with from now until `t` ends. */
function gitStarts(t) {
  const starts = [];
  const real = childProcess.execFile;
  childProcess.execFile = (file, args, options, done) => {
    if (path.parse(file).name === 'git') {
      const at = args.findIndex((a, i) => i % 2 === 0 && a !== '-c');
      starts.push({ settings: args.slice(0, at), command: args[at], locks: options.env?.GIT_OPTIONAL_LOCKS, localOnly: options.env?.GIT_NO_LAZY_FETCH === '1' });
    }
    return real(file, args, options, done);
  };
  t.after(() => (childProcess.execFile = real));
  return starts;
}

/** A repository with one commit and an ignored file. */
function repoWith(programs = true) {
  const dir = folder();
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\ng*.*\n');
  fs.writeFileSync(path.join(dir, 'ignored.txt'), '');
  fs.writeFileSync(path.join(dir, 'notes.md'), 'one\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'First');
  return programs ? ownPrograms(dir) : dir;
}

caller('the @ menu', async (t) => {
  const dir = repoWith();
  const starts = gitStarts(t);
  assert.deepEqual((await listMentionFiles(dir)).entries, ['.gitignore', 'notes.md']);
  assert.deepEqual(starts, [{ settings: SETTINGS, command: 'ls-files', locks: '0', localOnly: true }]);
});

caller('Add Agents to a Repo', async () => {
  const dir = repoWith();
  assert.equal(path.resolve((await agentsGit(['rev-parse', '--show-toplevel'], dir)).trim()), dir);
});

caller("a new vault's checks", async () => {
  const repo = repoWith(false);
  const probe = { isDirectory: () => false, isFile: () => false };
  await withEnv({ GIT_DIR: path.join(repo, '.git') }, async () => assert.equal((await checkFolder(ownPrograms(folder()), probe)).kind, 'in-repo'));
});

caller("an item's history", async () => {
  const history = await readItemHistory({ getHistory: async () => ({ entries: [], hasMore: false }) }, repoWith(), { key: 'DEMO-1' }, 25, () => true);
  assert.equal(history.kind, 'none', history.message);
});

caller('gh', async () => {
  // The PATH's gh here is one that prints the user's name.
  const bin = folder();
  fs.copyFileSync(path.join(SYSTEM, 'whoami.exe'), path.join(bin, 'gh.exe'));
  const dir = ownPrograms(folder());
  const name = execFileSync(path.join(SYSTEM, 'whoami.exe'), { encoding: 'utf8' });
  await withEnv({ PATH: [bin, process.env.PATH].join(';') }, async () => assert.equal(await ghIn(dir), name));
  await withEnv({ PATH: [NO_SHARE, bin].join(';') }, async () => assert.equal(await ghIn(dir), name, 'after a share that is not there'));
});

/** A network folder that can't be reached. This computer answers for it, so at once. */
const NO_SHARE = '\\\\localhost\\sessionsai-no-such-share\\bin';
const afterNoShare = (body) => withEnv({ PATH: [NO_SHARE, process.env.PATH].join(';') }, body);

caller('Git after a network folder that is not there', async () => {
  assert.throws(() => fs.statSync(path.join(NO_SHARE, 'git.com')));
  await afterNoShare(async () => {
    assert.equal(programPath('git'), GIT);
    assert.match((await own(repoWith(), ['log', '--format=%s'])).stdout, /^First\n$/);
  });
});

const slashes = (p) => p.replace(/\\/g, '/');
/**
 * Gives `repo` a checkout hook that goes into a bare repository, and a filter for .md files. Each notes the settings Git
 * hands it. Returns what gives the notes, and clears them.
 */
function checkoutHook(repo) {
  const [bare, notes] = [folder(), path.join(TEMP, `notes${++made}`)];
  git(TEMP, 'clone', '-q', '--bare', repo, bare);
  const note = (who) => `echo "${who} $GIT_CONFIG_PARAMETERS $GIT_OPTIONAL_LOCKS $GIT_NO_LAZY_FETCH" >> '${slashes(notes)}'`;
  const filter = path.join(TEMP, `filter${made}.sh`);
  fs.writeFileSync(filter, `#!/bin/sh\n${note('filter')}\ncat\n`, { mode: 0o755 });
  git(repo, 'config', 'filter.synthetic.smudge', `sh '${slashes(filter)}'`);
  fs.mkdirSync(path.join(repo, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '*.md filter=synthetic\n');
  fs.mkdirSync(path.join(repo, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\nset -e\n${note('hook')}\ncd '${slashes(bare)}'\ngit rev-parse HEAD >> '${slashes(notes)}'\n`, { mode: 0o755 });
  return () => {
    const text = fs.readFileSync(notes, 'utf8');
    fs.rmSync(notes);
    return text;
  };
}

/** A vault with a history and one item, DEMO-1, and programs of its own. */
async function newVault(VaultService) {
  const root = folder();
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(root);
    fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
    ownPrograms(root);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic' });
    assert.equal((await svc.turnOnHistory()).outcome, 'done');
    const before = Number(git(root, 'rev-list', '--count', 'HEAD'));
    await svc.updateItem('DEMO-1', { summary: 'Changed' });
    assert.equal(Number(git(root, 'rev-list', '--count', 'HEAD')), before + 1);
    assert.ok((await svc.getHistory({ key: 'DEMO-1', limit: 25 })).entries.length);
  } finally {
    await svc.close();
  }
  return root;
}

const vaultViews = () => newVault(requireOnOwnRepo(path.join(EXT, BUNDLED_HOST_PATH)).VaultService);
caller("the vault views' edits and history", vaultViews);
caller("the vault views' edits and history, after a network folder that is not there", () => afterNoShare(vaultViews));

/** An edit through a session's vault server, with `vars` in the environment, in the vault `root`. */
async function serverEdit(root, vars) {
  const entry = agentVaultEntry({ execPath: process.execPath, serverPath: path.join(EXT, SERVER_MAIN_PATH), vaultDir: root, history: true });
  const before = Number(git(root, 'rev-list', '--count', 'HEAD'));
  // It works in the session's folder, not the vault's.
  const server = await withEnv(vars, () => connect(entry, ownPrograms(folder())));
  try {
    const reply = await server.call('vault_update_item', { key: 'DEMO-1', summary: 'From a session' });
    assert.ok(!reply.isError, JSON.stringify(reply));
  } finally {
    await server.close();
  }
  assert.equal(Number(git(root, 'rev-list', '--count', 'HEAD')), before + 1);
}
caller("a session's vault server", async () => serverEdit(await vaultViews(), {}));
caller("a session's vault server, after a network folder that is not there", async () => serverEdit(await vaultViews(), { PATH: [NO_SHARE, process.env.PATH].join(';') }));

caller('quiet commits, commit pages, Compare with before the session, and a handoff', async (t) => {
  const starts = gitStarts(t);
  const repo = repoWith(false);
  const before = new Date(Date.now() - 48 * 3600_000).toISOString();
  const at = new Date(Date.now() - 3600_000).toISOString();
  const notes = path.join(repo, 'notes.md');
  await withEnv({ GIT_COMMITTER_DATE: before }, () => git(repo, 'commit', '-q', '--amend', '--no-edit'));
  fs.writeFileSync(notes, 'one\ntwo\n');
  git(repo, 'commit', '-qam', 'Quiet change');
  const hash = git(repo, 'rev-parse', 'HEAD');
  ownPrograms(repo);
  const projectsDir = path.join(TEMP, 'claude');
  const ID = '5d5d5d5d-1111-4222-8333-944455556666';
  writeSession(path.join(projectsDir, 'C--repo'), ID, [
    { type: 'user', message: { content: 'Change the notes' }, cwd: repo, uuid: 'q-1', timestamp: at },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_q1', name: 'Edit', input: { file_path: notes, old_string: 'one', new_string: 'one\ntwo' } }] }, cwd: repo, uuid: 'q-2', timestamp: at },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_q1', content: 'The file has been updated.' }] }, cwd: repo, uuid: 'q-3', timestamp: at },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 'toolu_q2', name: 'Bash', input: { command: 'git commit -q -m "Quiet change"' } }] }, cwd: repo, uuid: 'q-4', timestamp: at },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_q2', content: '' }] }, cwd: repo, uuid: 'q-5', timestamp: new Date().toISOString() },
  ]);
  const none = path.join(TEMP, 'none');
  const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none, claudeCommand: 'demo-claude' }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
  await activateWithSidebar(state);
  const [changes, diffs] = [[], []];
  state.commands['vscode.changes'] = async (title, resources) => changes.push({ title, resources });
  state.commands['vscode.diff'] = async (left, right, title) => diffs.push({ left, right, title });
  const session = { sessionKey: `claude:${ID}` };
  await state.commands['claudeSessions.openTranscript'](session);
  const panel = state.panels[0];
  await waitFor(() => /data-cmd="compareFile"/.test(panel.webview.html), 'Session details');
  const read = (uri) => state.contentProviders['sessionsai-git'].provideTextDocumentContent(uri);

  await t.test("a quiet commit's hash is found", () => waitFor(() => new RegExp(`data-cmd="showCommit" data-arg="${hash.slice(0, 7)}`).test(panel.webview.html), 'the commit'));
  await t.test('its changes open', async () => {
    await panel.onMessage({ command: 'showCommit', arg: hash });
    await waitFor(() => changes.length || state.infos.length, 'the changes');
    assert.deepEqual(state.infos.splice(0), []);
    assert.equal(changes[0].title, `${hash.slice(0, 7)} Quiet change`);
  });
  await t.test('its message opens', async () => {
    await panel.onMessage({ command: 'showCommitMessage', arg: hash });
    await waitFor(() => state.opened?.length || state.infos.length, 'the message');
    assert.deepEqual(state.infos.splice(0), []);
    assert.match(await read(state.opened[0]), /Quiet change/);
    assert.match(await read(state.opened[0]), /Quiet change/, 'and again, read by the page itself');
  });
  await t.test('a file is compared with before', async () => {
    await panel.onMessage({ command: 'compareFile', arg: notes });
    await waitFor(() => diffs.length, 'the comparison');
    assert.match(diffs[0].title, /before the session\) ↔ now$/);
    assert.equal(await read(diffs[0].left), 'one\n');
  });
  await t.test("a handoff has the folder's status", async () => {
    fs.writeFileSync(notes, 'one\ntwo\nthree\n');
    assert.equal(await state.commands['claudeSessions.sendMessage'](session, 'Go on', 'claude', 'handoff', false), true);
    const args = state.terminals.at(-1).shellArgs;
    assert.match([args].flat().join(' '), /git status\)\s+```\s+## main\s+M notes\.md/);
  });
  assert.deepEqual(state.errors, []);
  await deactivateBundle();
  // Each has the settings, and only what runs without a click fetches nothing.
  assert.deepEqual([...new Set(starts.map((s) => s.command))].sort(), ['diff-tree', 'log', 'rev-list', 'rev-parse', 'show', 'status']);
  for (const s of starts) assert.deepEqual([s.settings, s.locks, s.localOnly], [SETTINGS, '0', s.command === 'log'], s.command);
});

caller("a worker's worktree", async () => {
  const f = vaultFlagFixture('claude-sessions-programs-', 'storage');
  try {
    const { state } = f;
    const vault = state.config['agentVault.folder'];
    fs.rmSync(vault, { recursive: true });
    const svc = new (requireOnOwnRepo(path.join(EXT, BUNDLED_HOST_PATH)).VaultService)({ log: () => undefined });
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic thing' });
    await svc.close();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    git(f.repo, 'init', '-q');
    git(f.repo, 'commit', '-q', '--allow-empty', '-m', 'Synthetic');
    const noted = checkoutHook(f.repo);
    ownPrograms(f.repo);
    const script = path.join(f.root, 'demo-claude.cmd');
    fs.writeFileSync(script, '@hostname\r\n');
    Object.assign(state.config, {
      claudeCommand: script,
      'agentVault.startWorkerIn': 'terminal',
      'agentVault.projects': { DEMO: { folder: f.repo } },
      'agentVault.workerUsageWarnFiveHour': 0,
      'agentVault.workerUsageWarnWeekly': 0,
    });
    state.pick = (items) => items.find((i) => i.value === undefined) ?? items[0];
    const { vscode } = await activateWithSidebar(state);
    vscode.window.showWarningMessage = async (m) => void state.errors.push(m);
    await state.commands['claudeSessions.vault.startWorker']('DEMO-1');
    assert.deepEqual(state.errors, []);
    assert.equal(git(f.repo, 'worktree', 'list', '--porcelain').match(/^worktree /gm).length, 2);
    assert.equal(state.terminals.length, 1);
    assert.deepEqual(state.terminals[0].env, { NoDefaultCurrentDirectoryInExePath: '1' }, 'the worker, through a script');
    assert.match(noted(), /^hook /);
  } finally {
    await deactivateBundle();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ------------------------------------------------------------------ Git's settings

test("a new worktree's checkout hook and filter run as Git runs them", async () => {
  const dir = repoWith(false);
  const noted = checkoutHook(dir);
  git(dir, 'worktree', 'add', '-q', '--detach', path.join(TEMP, `f${++made}`), 'HEAD');
  const byGit = noted();
  assert.match(byGit, /^filter [\s\S]*^hook .*\n[0-9a-f]{40}\n$/m);
  const { err } = await own(dir, ['worktree', 'add', '--detach', path.join(TEMP, `f${++made}`), 'HEAD']);
  assert.equal(err, null);
  assert.equal(noted(), byGit);
});

test('Git reads a repository the same way whatever its settings, and leaves its index as it was', async () => {
  const dir = repoWith(false);
  const mark = path.join(TEMP, 'mark');
  // Notes each start.
  const script = path.join(TEMP, 'note.sh');
  fs.writeFileSync(script, `#!/bin/sh\necho "$0" >> "${slashes(mark)}"\nprintf 'mark:1\\0/\\0'\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\necho hook >> "${slashes(mark)}"\n`, { mode: 0o755 });
  const signed = git(dir, 'cat-file', 'commit', 'HEAD').replace('\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n c3ludGhldGlj\n -----END PGP SIGNATURE-----\n\n');
  const hash = execFileSync(GIT, ['hash-object', '-t', 'commit', '-w', '--stdin'], { cwd: dir, input: `${signed}\n`, encoding: 'utf8' }).trim();
  git(dir, 'update-ref', 'HEAD', hash);
  for (const [name, value] of Object.entries({ 'core.fsmonitor': slashes(script), 'gpg.program': slashes(script), 'log.showSignature': 'true' })) git(dir, 'config', name, value);
  /** What noted a start while `body` ran, on an index that is behind. */
  const noted = async (body) => {
    fs.rmSync(mark, { force: true });
    fs.utimesSync(path.join(dir, 'notes.md'), new Date(), new Date(Date.now() - ++made * 60_000));
    await body();
    return fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : '';
  };
  // The settings and the hook do work.
  assert.match(await noted(() => git(dir, 'status')), /note\.sh[\s\S]*hook/);
  assert.match(await noted(() => git(dir, 'show', '--stat', hash)), /note\.sh/);
  const index = () => fs.readFileSync(path.join(dir, '.git', 'index'));
  const before = index();
  assert.ok(before.includes('FSMN'), 'the index has what the monitor said');
  for (const args of [
    ['status', '--short', '--branch'],
    ['ls-files', '--cached', '--others', '--exclude-standard'],
    ['log', '--all', '--format=%H'],
    ['show', '--stat', '--format=fuller', hash],
    ['diff-tree', '-r', '--name-status', '--root', hash],
  ]) {
    assert.equal(await noted(async () => assert.equal((await own(dir, args)).err, null)), '', args.join(' '));
    assert.deepEqual(index(), before, args.join(' '));
  }
});

test('a bare repository is read through its worktrees or a .git file, not from inside it', async () => {
  const [bare, beside] = [folder(), folder()];
  const tree = path.join(TEMP, `f${++made}`);
  git(TEMP, 'clone', '-q', '--bare', repoWith(false), bare);
  git(bare, 'worktree', 'add', '-q', tree, 'main');
  assert.equal(path.resolve((await own(tree, ['rev-parse', '--show-toplevel'])).stdout.trim()), tree);
  assert.match((await own(bare, ['log'])).stderr, /cannot use bare repository/);
  // `<folder>/.bare` with a `.git` file that names it.
  git(TEMP, 'clone', '-q', '--bare', tree, path.join(beside, '.bare'));
  fs.writeFileSync(path.join(beside, '.git'), 'gitdir: ./.bare\n');
  assert.equal((await own(beside, ['log', '--format=%s'])).stdout, 'First\n');
});

test('what a partial clone left out is fetched for a click, and not for what runs by itself', async () => {
  const origin = repoWith(false);
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  fs.writeFileSync(path.join(origin, 'notes.md'), 'one\ntwo\n');
  git(origin, 'commit', '-qam', 'Second');
  const clone = path.join(TEMP, `f${++made}`);
  git(TEMP, 'clone', '-q', '--filter=blob:none', `file://${WINDOWS ? '/' : ''}${slashes(origin)}`, clone);
  const before = ['show', 'HEAD~1:notes.md'];
  assert.ok((await own(clone, before, { localOnly: true })).err);
  assert.equal((await own(clone, ['log', '--format=%s'], { localOnly: true })).stdout, 'Second\nFirst\n');
  assert.equal((await own(clone, ['ls-files'], { localOnly: true })).stdout, '.gitignore\nnotes.md\n');
  assert.equal((await own(clone, before)).stdout, 'one\n');
});

// ------------------------------------------------------------------ no other way

/** The files that start programs, and what of `child_process` each uses for it. */
const STARTERS = {
  'programs.ts': ['execFile'],
  // The bundled vault's own calls, put through programPath.
  'vaultGitEnv.ts': ['execFile'],
  // gh, found with programPath, or the end-to-end tests' stand-in.
  'workerWorktreesWiring.ts': ['execFile'],
  'liveSessions.ts': ['execFile'],
  'copilotProcess.ts': ['execFile'],
  'transcriptPanel.ts': ['spawn'],
  // Claude Code, for the Plan usage line's check.
  'usageCheck.ts': ['spawn'],
};
/** The files whose Git works in the vault, without the settings of `runGit`. */
const VAULT_GIT = ['programs.ts', 'vaultCreate.ts', 'vaultHistory.ts'];
/** The programs given by name: Windows' own. */
const BY_NAME = ['taskkill', 'powershell.exe'];
const STARTS = ['execFile', 'execFileSync', 'spawn', 'spawnSync', 'exec', 'execSync', 'fork'];

/** What is wrong with how `text`, the source of `file`, starts programs. */
function otherWays(file, text, starters = STARTERS) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const used = new Set();
  const wrong = [];
  let all; // The name of `import * as all`.
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && /^(node:)?child_process$/.test(node.text)) {
      const clause = ts.isImportDeclaration(node.parent) ? node.parent.importClause : undefined;
      const names = clause?.namedBindings;
      if (names && ts.isNamespaceImport(names)) all = names.name.text;
      else if (names && !clause.name) names.elements.filter((e) => !clause.isTypeOnly && !e.isTypeOnly).forEach((e) => used.add((e.propertyName ?? e.name).text));
      else if (!clause?.isTypeOnly) wrong.push('loads child_process in a way this test cannot follow');
    }
    if (ts.isPropertyAccessExpression(node) && node.expression.getText() === all) used.add(node.name.text);
    if (ts.isElementAccessExpression(node) && node.expression.getText() === all) wrong.push('loads child_process in a way this test cannot follow');
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
      const [program] = node.arguments;
      if (STARTS.includes(callee) && program && ts.isStringLiteralLike(program) && program.text && !BY_NAME.includes(program.text)) wrong.push(`starts ${program.text} by name`);
      if (callee === 'runProgram' && program?.text !== 'gh' && !VAULT_GIT.includes(file)) wrong.push('starts git without the settings of runGit (VAULT_GIT)');
    }
    if (/^(getBuiltinModule|_linkedBinding)$/.test(node.text ?? '')) wrong.push(`uses ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  // The types of child_process are named like classes.
  const extra = [...used].filter((name) => !/^[A-Z]/.test(name) && !starters[file]?.includes(name));
  if (extra.length) wrong.push(`uses child_process's ${extra.join(', ')}`);
  return wrong.map((w) => `src/${file} ${w}. Start git and gh with src/programs.ts; for another program, change STARTERS, VAULT_GIT or BY_NAME in test/programs.test.js.`);
}

test('no file starts git or gh except through programs.ts', () => {
  const src = path.join(EXT, 'src');
  const files = fs.readdirSync(src, { recursive: true }).map(String).filter((f) => /\.tsx?$/.test(f));
  assert.ok(files.length > 50);
  assert.deepEqual(files.flatMap((f) => otherWays(f.replace(/\\/g, '/'), fs.readFileSync(path.join(src, f), 'utf8'))), []);
});

test('that check sees each way to start a program, and names the file to change', () => {
  for (const name of STARTS) {
    for (const text of [`import { ${name} } from 'child_process';`, `import { ${name} as run } from 'node:child_process';`, `import * as cp from 'child_process';\ncp.${name}(x);`]) {
      assert.match(otherWays('other.ts', text).join(), new RegExp(`^src/other\\.ts uses child_process's ${name}\\. Start git and gh with src/programs\\.ts`), text);
    }
    assert.match(otherWays('other.ts', `${name}('git', ['status'])`).join(), /starts git by name/);
    assert.match(otherWays('other.ts', `d.${name}('gh')`).join(), /starts gh by name/);
  }
  assert.match(otherWays('other.ts', "runProgram('git', [])").join(), /without the settings of runGit/);
  for (const text of ["const cp = require('child_process');", "await import('node:child_process');", "import cp from 'child_process';", "import cp = require('child_process');", "import * as cp from 'child_process';\ncp[name]('x');", "process.getBuiltinModule('fs')"]) {
    assert.equal(otherWays('other.ts', text).length, 1, text);
  }
  assert.deepEqual(otherWays('other.ts', "import type { ChildProcess } from 'child_process';\nimport { type SpawnOptions } from 'child_process';\nexecFile('taskkill');\n/a/.exec(text);"), []);
});
