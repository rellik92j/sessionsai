// SA-500: Add Agents to a Repo…. out/vaultAgents.js and out/vaultAgentsCommand.js, in throwaway repos with a Git config of
// the test's own, on a throwaway vault made and opened with the bundled core. The questions go to a fake vscode module.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
require('./helpers/gitAnswers');
const { connect } = require('./helpers/mcpClient');
const { listAgents, parseAgentFrontmatter } = require('../out/agents');
const { AGENT_TEMPLATES_PATH, baseProblem, checkRepo, fillIn, repoDefaults, repoState, ROLES, roleTexts, writeRoles } = require('../out/vaultAgents');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { agentVaultEntry, SERVER_MAIN_PATH } = require('../out/vaultServer');
const { defaultAgent } = require('../out/vaultWorker');

const EXT = path.join(__dirname, '..');
const { BriefVaultService } = require('./helpers/briefVault');
const TEMPLATES = Object.fromEntries(ROLES.map((r) => [r, fs.readFileSync(path.join(EXT, AGENT_TEMPLATES_PATH, `${r}.md`), 'utf8').replace(/\r\n/g, '\n')]));
const BLANKS = { key: 'APP', base: 'main', tests: 'npm test' };

// Its real path, so paths Git and Windows give back can be compared as they are.
const TEMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-agents-')));
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n[init]\n defaultBranch = main\n');
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let made = 0;
/** A new folder holding `files` ({ 'relative/path': text }). */
function folder(files = {}) {
  const dir = path.join(TEMP, `f${++made}`);
  fs.mkdirSync(dir);
  put(dir, files);
  return dir;
}
function put(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
/** A repo whose one commit has `files`. */
function repoWith(files = { 'app.js': 'v1' }) {
  const same = JSON.stringify(files);
  if (!repos.has(same)) {
    const dir = folder(files);
    git(dir, 'init', '-q');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'first');
    repos.set(same, dir);
  }
  const dir = folder();
  fs.cpSync(repos.get(same), dir, { recursive: true });
  return dir;
}
/** The repos made so far by their files, never handed out themselves: a copy of one starts no Git. */
const repos = new Map();
/** Every file and folder under `dir`, Git's own left out, with its text: equal only when nothing was added, changed or removed. */
const everything = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => path.join(e.parentPath, e.name))
    .filter((p) => !path.relative(dir, p).split(path.sep).includes('.git'))
    .sort()
    .map((p) => [path.relative(dir, p), fs.lstatSync(p).isFile() ? fs.readFileSync(p, 'latin1') : null]);
const agentFile = (name, description = 'Synthetic.') => `---\nname: ${name}\ndescription: ${description}\n---\n\nSynthetic.\n`;
const probe = {
  isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(),
  isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
};
/** An agent vault with `projects` ({ KEY: name }); the ones named in `archived` are out of use. */
async function makeVault(projects = { APP: 'App' }, { archived = [], protocol = true } = {}) {
  const root = folder(protocol ? { 'PROTOCOL.md': '# Synthetic protocol\n' } : {});
  const svc = new BriefVaultService({ log: () => undefined });
  try {
    await svc.init(root);
    for (const [key, name] of Object.entries(projects)) await svc.createProject({ key, name });
    for (const key of archived) await svc.hideProject(key);
  } finally {
    await svc.close();
  }
  return root;
}
const NO_USER = path.join(TEMP, 'no-user', '.claude', 'agents');
const limits = (more) => ({ probe, vault: path.join(TEMP, 'no-vault'), userAgents: NO_USER, ...more });
const filled = () => roleTexts(EXT, BLANKS);

// ------------------------------------------------------------------ the templates

test('the templates are agents Start a Worker finds, starting on the worker, with nothing left to fill in', async () => {
  const repo = repoWith();
  const dir = path.join(repo, '.claude', 'agents');
  const done = await writeRoles(dir, ROLES, await filled());
  assert.deepEqual(done.added.map((p) => path.basename(p)), ['worker.md', 'reviewer.md', 'orchestrator.md'], 'the orchestrator, which names the others, is not last');
  const agents = await listAgents(repo, NO_USER);
  assert.deepEqual(agents.map((a) => [a.name, a.scope]), [['orchestrator', 'project'], ['reviewer', 'project'], ['worker', 'project']]);
  assert.equal(defaultAgent(agents.map((a) => a.name)), 'worker');
  for (const a of agents) {
    const text = fs.readFileSync(a.filePath, 'utf8');
    assert.doesNotMatch(text, /\{\{|\}\}|\r/, a.name);
    assert.match(a.description, /agent vault's APP project/);
    assert.match(text, /`main`/);
  }
  assert.match(fs.readFileSync(path.join(dir, 'worker.md'), 'utf8'), /\*\*Tests:\*\* `npm test`/);
});

test("the templates' tools: every vault tool named is in the bundled server, the four that can't be taken back are withheld, and the reviewer can only read and comment", async () => {
  const server = await connect(agentVaultEntry({ execPath: process.execPath, serverPath: path.join(EXT, SERVER_MAIN_PATH), vaultDir: await makeVault(), history: false }));
  try {
    const tools = new Set((await server.tools()).map((t) => t.name));
    const field = (role, name) => (new RegExp(`^${name}: (.+)$`, 'm').exec(TEMPLATES[role])?.[1] ?? '').split(/, (?![^(]*\))/).filter(Boolean);
    for (const role of ROLES) {
      const named = [...TEMPLATES[role].replace(/mcp__agent-vault__/g, ' ').matchAll(/\bvault_[a-z_]+/g)].map((m) => m[0]);
      assert.ok(named.includes('vault_get_protocol'), `${role} is not told of the rules`);
      for (const t of named) assert.ok(tools.has(t), `the server has no ${t}, which ${role}.md names`);
    }
    const withheld = ['vault_delete_item', 'vault_delete_project', 'vault_move_item_to_project', 'vault_rename_project'].map((t) => `mcp__agent-vault__${t}`);
    for (const role of ['orchestrator', 'worker']) {
      assert.deepEqual(field(role, 'disallowedTools'), withheld);
      assert.ok(field(role, 'tools').includes('mcp__agent-vault__*'));
    }
    assert.ok(field('orchestrator', 'tools').includes('Agent(worker, reviewer)'));
    assert.ok(!field('orchestrator', 'tools').some((t) => /^(Edit|Write)$/.test(t)));
    const vault = ['get_protocol', 'get_item', 'list_items', 'add_comment'].map((t) => `mcp__agent-vault__vault_${t}`);
    assert.deepEqual(field('reviewer', 'tools'), ['Read', 'Glob', 'Grep', 'Bash', 'PowerShell', ...vault]);

    // What the roles do in the vault, in turn, on the server itself.
    const call = async (name, args) => !(await server.call(name, args)).isError;
    const move = (status) => call('vault_update_item', { key: 'APP-1', status });
    assert.ok(await call('vault_create_item', { project: 'APP', summary: 'Synthetic work' }));
    assert.ok(await call('vault_claim', { key: 'APP-1', agent: 'worker@try-the-roles' }));
    assert.ok(!(await call('vault_claim', { key: 'APP-1', agent: 'worker@another' })), 'a second worker got the item too');
    assert.ok(await move('in_review'));
    assert.ok(await call('vault_add_comment', { key: 'APP-1', author: 'reviewer', body: 'REVIEW: changes needed' }));
    assert.ok((await move('in_progress')) && (await move('in_review')) && (await move('done')), 'sent back, built again and closed');
  } finally {
    await server.close();
  }
});

test('the templates name no person, machine path or private project, and never merge, release or publish without the user', () => {
  for (const [role, text] of Object.entries(TEMPLATES)) {
    assert.match(text, /<!-- SessionsAI agent roles, template \d+\. /);
    for (const bad of [/[A-Za-z]:[\\/]/, /\/(Users|home)\//, /\bSA-|\bTV\b|\bSA\b/, /todo-vault/, new RegExp(`\\b${os.userInfo().username}\\b`, 'i')]) {
      assert.doesNotMatch(text, bad, role);
    }
  }
  const line = { worker: /\*\*Never merge, push to \{\{BASE\}\}, tag, release, publish or deploy\.\*\*/, reviewer: /\*\*Never edit, commit, push, merge, release or publish\.\*\*/, orchestrator: /\*\*Never release, tag, publish or deploy\.\*\*/ };
  for (const role of ROLES) assert.match(TEMPLATES[role], line[role]);
  // Git doesn't delete the branch that is checked out.
  assert.match(TEMPLATES.worker, /claim is refused, leave the branch with `git switch --detach` and delete it\s+with `git branch -d <branch>`/);
  assert.match(TEMPLATES.orchestrator, /\*\*Merge only after the user has said yes to that very change, in this conversation\.\*\*/);
});

test('filling in: values as they are, whatever is in them', async () => {
  const text = fillIn('{{KEY}} {{BASE}} {{TESTS}} {{OTHER}}\r\n', { key: 'APP', base: 'a`b', tests: "make $& {{KEY}} $'" });
  assert.equal(text, "APP ``a`b`` `make $& {{KEY}} $'` {{OTHER}}\n");
  const none = await roleTexts(EXT, { ...BLANKS, tests: '' });
  assert.match(none.worker, /\*\*Tests:\*\* not set here\. Find them in the repo's own instructions, and say what you ran\./);
});

// ------------------------------------------------------------------ the repo

test('a folder in a repo, or a worktree of it, stands for its main checkout', async () => {
  const repo = repoWith({ 'src/app.js': 'v1' });
  const worktree = path.join(TEMP, `f${++made}`);
  git(repo, 'worktree', 'add', '-q', '--detach', worktree);
  for (const dir of [repo, path.join(repo, 'src'), worktree]) {
    assert.deepEqual(await checkRepo(dir, limits()), { repo, dir: path.join(repo, '.claude', 'agents') });
  }
  // A Git variable VS Code was started with names another repository, and is not asked.
  process.env.GIT_DIR = path.join(repoWith(), '.git');
  try {
    assert.equal((await checkRepo(repo, limits())).repo, repo);
  } finally {
    delete process.env.GIT_DIR;
  }
});

test('where the agents may not go: no repo, a vault, the user\'s own folder, a link, and a repo with no commit; each is left as it was', async () => {
  const vault = await makeVault();
  git(vault, 'init', '-q');
  const other = await makeVault();
  const home = repoWith({ '.claude/settings.json': '{}' });
  const config = repoWith({ 'agents/mine.md': agentFile('mine') });
  const linked = repoWith();
  fs.mkdirSync(path.join(linked, '.claude'));
  // A junction on Windows, which needs no rights.
  fs.symlinkSync(path.join(config, 'agents'), path.join(linked, '.claude', 'agents'), 'junction');
  const broken = repoWith();
  const gone = folder();
  fs.symlinkSync(gone, path.join(broken, '.claude'), 'junction');
  fs.rmSync(gone, { recursive: true });
  const empty = folder({ 'app.js': 'v1' });
  git(empty, 'init', '-q');
  const cases = [
    [folder({ 'app.js': 'v1' }), {}, /in no Git repository/],
    [vault, { vault }, /is an agent vault/],
    [path.join(vault, 'items'), { vault }, /is an agent vault/],
    [other, { vault }, /is an agent vault/],
    [home, { userAgents: path.join(home, '.claude', 'agents') }, /would be your own/],
    [config, { userAgents: path.join(config, 'agents') }, /would be your own/],
    [linked, {}, /agents is a link to /],
    [broken, {}, /\.claude is a link to nothing/],
    [empty, {}, /no commit yet/],
  ];
  for (const [dir, more, why] of cases) {
    const before = everything(dir);
    assert.match((await checkRepo(dir, limits(more))).refused ?? '', why);
    assert.deepEqual(everything(dir), before);
  }
  const PATH = process.env.PATH;
  process.env.PATH = folder();
  try {
    assert.match((await checkRepo(home, limits())).refused, /Git could not be run/);
  } finally {
    process.env.PATH = PATH;
  }
});

test('a bare repo at <folder>/.git with its checkouts as worktrees is refused, and Git failing to say what it ignores is no "not ignored"', async () => {
  const project = folder();
  git(TEMP, 'clone', '-q', '--bare', repoWith(), path.join(project, '.git'));
  const checkout = path.join(project, 'main');
  git(project, 'worktree', 'add', '-q', checkout, 'main');
  const before = everything(project);
  for (const dir of [checkout, project]) {
    const { refused } = await checkRepo(dir, limits());
    assert.match(refused ?? '', dir === checkout ? /no files checked out there: the repo is bare/ : /must be run in a work tree/);
  }
  assert.ok((await checkRepo(checkout, limits())).refused.includes(`would go in ${project}, `), 'the folder is not named');
  await assert.rejects(repoState(project, path.join(project, '.claude', 'agents'), NO_USER), /could not say whether it ignores the new files: .*work tree/);
  assert.deepEqual(everything(project), before);

  // Bare under another name, a checkout is a main checkout of its own to Start a Worker, and so here.
  const bare = path.join(folder(), 'repo.git');
  git(TEMP, 'clone', '-q', '--bare', repoWith(), bare);
  const own = path.join(TEMP, `f${++made}`);
  git(bare, 'worktree', 'add', '-q', own, 'main');
  assert.equal((await checkRepo(own, limits())).repo, own);
});

test('what the boxes start with: the default branch, the test script, and whether there is a remote', async () => {
  const origin = repoWith();
  git(origin, 'branch', 'release/1.x');
  const clone = path.join(TEMP, `f${++made}`);
  git(TEMP, 'clone', '-q', origin, clone);
  git(clone, 'switch', '-qc', 'my-work');
  git(clone, 'remote', 'rename', 'origin', 'up/stream');
  let d = await repoDefaults(clone);
  assert.deepEqual([d.base, d.remote, d.tests], ['my-work', true, '']);
  assert.deepEqual([...d.branches].sort(), ['main', 'my-work', 'release/1.x']);
  git(clone, 'remote', 'rename', 'up/stream', 'origin');
  git(clone, 'remote', 'set-head', 'origin', 'main');
  assert.equal((await repoDefaults(clone)).base, 'main');

  const scripts = (test) => ({ 'package.json': `\uFEFF${JSON.stringify({ scripts: { test } })}` });
  d = await repoDefaults(repoWith(scripts('node --test')));
  assert.deepEqual([d.base, d.remote, d.tests], ['main', false, 'npm test']);
  for (const files of [scripts('echo "Error: no test specified" && exit 1'), scripts(7), { 'package.json': 'not json' }, { 'package.json': 'null' }]) {
    assert.equal((await repoDefaults(repoWith(files))).tests, '', JSON.stringify(files));
  }
  const detached = repoWith();
  git(detached, 'switch', '-q', '--detach');
  assert.equal((await repoDefaults(detached)).base, '');

  assert.equal(baseProblem(' main ', new Set(['main'])), undefined);
  assert.match(baseProblem('origin/main', new Set(['main'])), /no branch named origin\/main/);
  assert.match(baseProblem(' ', new Set(['main'])), /need a branch/);
});

test('what the confirmation is told: which files Git ignores and by which rule, agents in Git, and agents of the same name', async () => {
  const user = path.join(folder({ 'agents/a.md': agentFile('worker'), 'agents/b.md': agentFile('unrelated') }), 'agents');
  const of = (repo) => repoState(repo, path.join(repo, '.claude', 'agents'), user);
  const plain = await of(repoWith());
  assert.deepEqual([plain.ignored, plain.agentsInGit, plain.elsewhere, plain.otherName, plain.hides], [{ roles: [] }, false, [], [], ['worker']]);
  assert.ok(plain.files.every((f) => !f.exists));

  assert.deepEqual((await of(repoWith({ '.gitignore': 'x\n\n.claude/\n' }))).ignored, { roles: [...ROLES], rule: '.gitignore, line 3' });
  assert.deepEqual((await of(repoWith({ '.gitignore': '.claude/agents/*\n!.claude/agents/worker.md\n!.claude/agents/orchestrator.md\n' }))).ignored, { roles: ['reviewer'], rule: '.gitignore, line 1' });
  const everyRepo = path.join(folder({ ignore: '.claude/\n' }), 'ignore').replace(/\\/g, '/');
  const theirs = repoWith();
  git(theirs, 'config', 'core.excludesFile', everyRepo);
  assert.deepEqual((await of(theirs)).ignored, { roles: [...ROLES], rule: `${everyRepo}, line 1` });

  const own = await of(repoWith({ '.claude/agents/build.md': agentFile('worker'), '.claude/agents/reviewer.md': agentFile('checker') }));
  assert.equal(own.agentsInGit, true);
  assert.deepEqual(own.files.map((f) => f.exists), [false, true, false]);
  assert.deepEqual(own.elsewhere.map((e) => [e.role, path.basename(e.file)]), [['worker', 'build.md']]);
  assert.deepEqual([own.otherName, own.hides], [['reviewer'], []]);
});

// ------------------------------------------------------------------ writing

test('a file that is there is never written over, also when it appears after the confirmation', async () => {
  const texts = await filled();
  const mine = 'mine, with no line end';
  const dir = path.join(folder({ 'agents/worker.md': mine }), 'agents');
  const done = await writeRoles(dir, ROLES, texts);
  assert.deepEqual([done.kept, done.failed, done.left], [[path.join(dir, 'worker.md')], undefined, []]);
  assert.equal(done.added.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'worker.md'), 'utf8'), mine);
  const before = everything(dir);
  assert.equal((await writeRoles(dir, ROLES, texts)).kept.length, 3);
  assert.deepEqual(everything(dir), before);
});

test('a write that breaks off takes its own file away, keeps the finished ones, and stops', async (t) => {
  const texts = await filled();
  const dir = path.join(folder(), '.claude', 'agents');
  const open = fsp.open;
  const mocked = t.mock.method(fsp, 'open', async (file, ...rest) => {
    const handle = await open(file, ...rest);
    if (path.basename(file) === 'reviewer.md') {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (text) => {
        await write(text.slice(0, 40));
        throw new Error('a synthetic full disk');
      };
    }
    return handle;
  });
  const done = await writeRoles(dir, ROLES, texts);
  assert.deepEqual(done, { added: [path.join(dir, 'worker.md')], kept: [], left: [path.join(dir, 'orchestrator.md')], failed: { file: path.join(dir, 'reviewer.md'), reason: 'a synthetic full disk' } });
  assert.deepEqual(fs.readdirSync(dir), ['worker.md']);
  // Run again, it adds the rest.
  mocked.mock.restore();
  assert.equal((await writeRoles(dir, ROLES, texts)).added.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'reviewer.md'), 'utf8'), texts.reviewer);
});

/** Writing reviewer.md breaks off partway, and it can't be removed again either. */
function breakOffForGood(t) {
  const { open, rm } = fsp;
  const mocks = [
    t.mock.method(fsp, 'open', async (file, ...rest) => {
      const handle = await open(file, ...rest);
      if (path.basename(file) === 'reviewer.md') {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (text) => {
          await write(text.slice(0, 40));
          throw new Error('a synthetic full disk');
        };
      }
      return handle;
    }),
    t.mock.method(fsp, 'rm', (file, ...rest) => (path.basename(file) === 'reviewer.md' ? Promise.reject(new Error('a synthetic lock')) : rm(file, ...rest))),
  ];
  return () => mocks.forEach((m) => m.mock.restore());
}

test('a broken-off file that can not be removed either is told of', async (t) => {
  const dir = path.join(folder(), '.claude', 'agents');
  const restore = breakOffForGood(t);
  const done = await writeRoles(dir, ROLES, await filled());
  restore();
  assert.deepEqual(done.failed, { file: path.join(dir, 'reviewer.md'), reason: 'a synthetic full disk', stuck: 'a synthetic lock' });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['reviewer.md', 'worker.md']);
});

// ------------------------------------------------------------------ the command

const hosts = [];
test.after(() => Promise.all(hosts.map((h) => h.dispose())));

/**
 * The command with a fake VS Code, on the vault `vault`. `ui.picks` answers the pickers in turn (a function of the rows,
 * or undefined to leave), `ui.folders` the folder dialog, `ui.inputs` the boxes (undefined leaves one, KEEP takes what is
 * in it) and `ui.answers` the messages with buttons. `ui.rules` answers the box about the rules (SA-600), which Escape
 * leaves when it is not set. `ui.asked` is every step, in order.
 */
const KEEP = Symbol('keep');
const aboutRules = /Also have Claude Code ask before|publish can't be added\.$/;
function adder(ui, { vault, settings = {}, candidates = [], gh = async () => 'gh version', userAgents = NO_USER } = {}) {
  Object.assign(ui, { asked: [], updates: [], logs: [], copied: [], unsaved: [], settings: { 'agentVault.folder': vault, 'agentVault.giveToSessions': true, ...settings }, ...ui });
  const next = (list) => {
    const v = list?.shift();
    return typeof v === 'function' ? v() : v;
  };
  const say = (kind) => async (text, options, ...buttons) => {
    const modal = typeof options === 'object';
    const given = modal ? buttons : [options, ...buttons].filter(Boolean);
    const all = given.map((b) => b.title ?? b);
    ui.asked.push({ kind, text, detail: modal ? options.detail : undefined, buttons: all });
    if (!all.length) return undefined;
    const answer = aboutRules.test(text) ? (typeof ui.rules === 'function' ? ui.rules() : ui.rules) : next(ui.answers);
    assert.ok(answer === undefined || all.includes(answer), `"${text}" has no ${answer}: ${all}`);
    // Escape gives the button that stands for closing the box, if it has one.
    return answer === undefined ? given.find((b) => b.isCloseAffordance) : given[all.indexOf(answer)];
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    env: { clipboard: { writeText: async (text) => void ui.copied.push(text) } },
    workspace: { textDocuments: [{ isDirty: false, uri: { scheme: 'file', fsPath: TEMP } }, ...ui.unsaved.map((fsPath) => ({ isDirty: true, uri: { scheme: 'file', fsPath } }))], getConfiguration: () => ({ get: (k, d) => ui.settings[k] ?? d, update: async (k, v, target) => (ui.updates.push([k, v, target]), void (ui.settings[k] = v)) }) },
    window: {
      showQuickPick: async (rows, o) => {
        ui.asked.push({ pick: o.title, rows });
        const pick = ui.picks?.shift();
        return pick && rows.find(pick);
      },
      showOpenDialog: async () => {
        const f = ui.folders?.shift();
        return f && [{ fsPath: f }];
      },
      showInputBox: async (o) => {
        ui.asked.push({ box: o.title, value: o.value });
        const v = await next(ui.inputs);
        const text = v === KEEP ? o.value : v;
        if (text !== undefined) assert.equal(o.validateInput?.(text), undefined);
        return text;
      },
      showInformationMessage: say('info'),
      showWarningMessage: say('warning'),
      showErrorMessage: say('error'),
    },
  };
  const host = new AgentVaultHost({
    load: () => ({ host: require(path.join(EXT, BUNDLED_HOST_PATH)), rules: require(path.join(EXT, BUNDLED_RULES_PATH)) }),
    folder: () => vault,
    probe,
    personalOk: () => true,
    log: () => undefined,
  });
  hosts.push(host);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[require.resolve('../out/vaultAgentsCommand')];
    const { AgentAdder } = require('../out/vaultAgentsCommand');
    return new AgentAdder({ extensionRoot: EXT, host, probe, userAgents: () => userAgents, folderCandidates: () => candidates, gh, log: (l) => void ui.logs.push(l) });
  } finally {
    Module._load = originalLoad;
  }
}
/**
 * Waits until `check` holds. The command's last message, and the setting its click saves, come after run() has resolved,
 * and a loaded machine can take longer over them than any fixed pause. The limit's error says what was missing.
 */
async function waitFor(ui, check, what, ms = 60_000) {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out after ${ms} ms waiting for ${what}. Steps so far: ${JSON.stringify(ui.asked)}. Log: ${JSON.stringify(ui.logs)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
/** Waits for a message whose text matches `text`. */
const said = (ui, text) => waitFor(ui, () => ui.asked.some((a) => text.test(a.text ?? '')), `a message like ${text}`);
/** A fixed pause, only for a check that nothing happens: there is nothing to wait for then. */
const settle = () => new Promise((r) => setTimeout(r, 100));
const last = (ui) => ui.asked.at(-1);
const theFirst = () => true;
const choose = (r) => /Choose a folder/.test(r.label);
const confirmed = (ui) => ui.asked.find((a) => /^Add agents for /.test(a.text ?? ''));

test('the command: project, folder, branch and tests, a confirmation that says it all, the files, and the setting only on a click', async () => {
  const vault = await makeVault({ APP: 'App', WEB: 'Web', OLD: 'Old' }, { archived: ['OLD'] });
  const repo = repoWith({ 'package.json': '{"scripts":{"test":"node --test"}}', 'sub/x': '' });
  const second = repoWith();
  const ui = { picks: [(r) => r.label === 'WEB', (r) => r.value === repo], inputs: [KEEP, KEEP], answers: ['Add', "Use for WEB's Workers"] };
  await adder(ui, { vault, candidates: [second, repo], settings: { 'agentVault.projects': { APP: { folder: second, agent: 'other' }, WEB: { folder: repo, agent: 'builder' } } } }).run();
  await waitFor(ui, () => ui.updates.length, 'the setting to be saved');
  assert.deepEqual(ui.asked[0].rows.map((r) => r.label), ['APP', 'WEB'], 'an archived project is offered');
  assert.deepEqual(ui.asked[1].rows.slice(0, 2).map((r) => r.value), [repo, second], "the project's saved folder is not first, or is there twice");
  assert.deepEqual(ui.asked.slice(2, 4), [{ box: 'Add Agents to a Repo: base branch', value: 'main' }, { box: 'Add Agents to a Repo: test command', value: 'npm test' }]);
  const { detail, text } = confirmed(ui);
  assert.equal(text, `Add agents for WEB to ${repo}?`);
  for (const role of ROLES) assert.ok(detail.includes(`• ${path.join(repo, '.claude', 'agents', `${role}.md`)} (new)`), detail);
  for (const part of ["project WEB, start from the branch main, and test with npm test", 'Git will show the new files. Commit them to share them', 'no remote']) assert.ok(detail.includes(part), `the confirmation doesn't say ${part}: ${detail}`);
  assert.doesNotMatch(detail, /before you start a worker|PROTOCOL\.md|not given the agent vault/);
  const texts = await roleTexts(EXT, { key: 'WEB', base: 'main', tests: 'npm test' });
  for (const role of ROLES) assert.equal(fs.readFileSync(path.join(repo, '.claude', 'agents', `${role}.md`), 'utf8'), texts[role]);
  assert.match(last(ui).text, /^Added worker\.md, reviewer\.md and orchestrator\.md to .+ Start WEB's workers in this repo as worker from now on in place of builder\?$/);
  assert.deepEqual(ui.updates, [['agentVault.projects', { APP: { folder: second, agent: 'other' }, WEB: { folder: repo, agent: 'worker' } }, 1]]);

  // All three are there now: it says so, asks nothing more and changes nothing.
  const before = everything(repo);
  const again = { picks: [(r) => r.label === 'WEB', theFirst], rules: 'Not Now' };
  await adder(again, { vault, candidates: [repo] }).run();
  assert.match(last(again).text, /already has worker\.md, reviewer\.md and orchestrator\.md, so nothing was added\. .+ run Add Agents to a Repo… again\.$/);
  assert.equal(again.asked.length, 4, 'more was asked than the project, the folder and the rules');
  assert.deepEqual(everything(repo), before);
});

test('the confirmation says what stands in the way: ignored files, agents in Git, an unanswering gh, no rules, no vault for sessions', async () => {
  const vault = await makeVault({ APP: 'App' }, { protocol: false });
  const repo = repoWith({ '.gitignore': '.claude/agents/w*\n', '.claude/agents/own.md': agentFile('orchestrator') });
  git(repo, 'remote', 'add', 'origin', 'https://example.com/none.git');
  const asked = [];
  const ui = { picks: [theFirst], inputs: [KEEP, ''], answers: ['Add'] };
  await adder(ui, { vault, candidates: [repo], settings: { 'agentVault.giveToSessions': false }, gh: async (args) => (asked.push(args), Promise.reject(new Error('none'))) }).run();
  await said(ui, /^Added /);
  await settle(); // Nothing is saved without a click.
  assert.equal(ui.asked[0].pick, 'Add Agents to a Repo: folder', 'the only project was asked for');
  assert.deepEqual(asked, [['--version']]);
  const { detail } = confirmed(ui);
  for (const part of [
    "look for the tests in the repo's own instructions",
    'Git ignores worker.md (.gitignore, line 1), and will show the rest as new files.',
    'Commit these before you start a worker, with git add -f for the ignored ones.',
    'already has an agent named orchestrator, in .claude/agents/own.md',
    'The GitHub CLI (gh) did not answer',
    'has no PROTOCOL.md',
    'are not given the agent vault yet',
  ]) assert.ok(detail.includes(part), `the confirmation doesn't say ${part}: ${detail}`);
  assert.match(last(ui).text, /Commit them before you start a worker\. Start APP's workers in this repo as worker from now on\?$/);
  assert.deepEqual(ui.updates, [], 'the setting was changed without a click');
});

test('leaving any step writes nothing and sets nothing', async () => {
  const vault = await makeVault({ APP: 'App', WEB: 'Web' });
  const repo = repoWith();
  const before = everything(repo);
  const steps = {
    project: {},
    folder: { picks: [theFirst] },
    'the folder dialog': { picks: [theFirst, choose] },
    'the base branch': { picks: [theFirst, theFirst] },
    'the test command': { picks: [theFirst, theFirst], inputs: [KEEP] },
    'the confirmation': { picks: [theFirst, theFirst], inputs: [KEEP, KEEP] },
  };
  for (const [what, ui] of Object.entries(steps)) {
    await adder(ui, { vault, candidates: [repo] }).run();
    await settle(); // Nothing is written or saved.
    assert.deepEqual([everything(repo), ui.updates], [before, []], `leaving ${what}`);
    assert.ok(!ui.asked.some((a) => a.kind === 'error'), JSON.stringify(ui.asked));
  }
});

test('a refused folder is left as it was, and another can be picked', async () => {
  const vault = await makeVault();
  const none = folder({ 'app.js': 'v1' });
  const repo = repoWith();
  const ui = { picks: [theFirst, choose], folders: [repo], inputs: [KEEP, KEEP], answers: ['Pick Another Folder', 'Add'] };
  await adder(ui, { vault, candidates: [none] }).run();
  await said(ui, /^Added /);
  const refused = ui.asked.find((a) => a.kind === 'warning');
  assert.equal(refused.text, `${none} can't be used.`);
  assert.match(refused.detail, /in no Git repository.+Nothing was changed\.$/);
  assert.deepEqual(everything(none), [['app.js', 'v1']]);
  assert.equal(fs.readdirSync(path.join(repo, '.claude', 'agents')).length, 3);
});

test('what changes while the boxes are open: a new file is kept, and another vault, a vanished repo or a link stops it', async () => {
  const vault = await makeVault();
  const run = async (change) => {
    const repo = repoWith();
    const ui = { picks: [theFirst], inputs: [KEEP, KEEP], answers: [() => (change(repo, ui), 'Add')] };
    await adder(ui, { vault, candidates: [repo] }).run();
    await said(ui, /^Added |Nothing was added/);
    return { ui, repo, dir: path.join(repo, '.claude', 'agents') };
  };
  const file = await run((repo) => put(repo, { '.claude/agents/worker.md': agentFile('someone') }));
  assert.equal(fs.readFileSync(path.join(file.dir, 'worker.md'), 'utf8'), agentFile('someone'));
  assert.match(last(file.ui).text, /^Added reviewer\.md and orchestrator\.md to .+ worker\.md was there by then, and stays as it is\.$/);
  assert.deepEqual(last(file.ui).buttons, [], 'an agent named worker that is not there was offered');

  const elsewhere = folder();
  for (const change of [
    (_repo, ui) => void (ui.settings['agentVault.folder'] = 'another'),
    (repo) => fs.rmSync(path.join(repo, '.git'), { recursive: true, force: true }),
    (repo) => fs.symlinkSync(elsewhere, path.join(repo, '.claude'), 'junction'),
  ]) {
    const { ui, dir } = await run(change);
    await settle(); // Nothing is added, and nothing more is said.
    assert.match(last(ui).text, /changed in the meantime\. Nothing was added/);
    assert.ok(!fs.existsSync(dir));
  }
  assert.deepEqual(everything(elsewhere), []);
});

test("Use for APP's Workers: not offered when saved already, and nothing saved once the vault is another one", async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const saved = { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add'] };
  await adder(saved, { vault, settings: { 'agentVault.projects': { APP: { folder: repo, agent: 'worker' } } } }).run();
  await said(saved, /^Added /);
  assert.deepEqual([last(saved).buttons, last(saved).kind], [[], 'info']);

  const moved = { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add', () => ((moved.settings['agentVault.folder'] = 'another'), "Use for APP's Workers")] };
  await adder(moved, { vault, candidates: [repoWith()] }).run();
  await said(moved, /^Nothing was saved/);
  await settle(); // Nothing is saved after that either.
  assert.deepEqual(moved.updates, []);
  assert.match(last(moved).text, /^Nothing was saved/);
});

test('a failed write is said with what was and was not added; no vault or no project says so and asks nothing', async (t) => {
  const vault = await makeVault();
  const repo = repoWith();
  const open = fsp.open;
  const mocked = t.mock.method(fsp, 'open', (file, ...rest) => (path.basename(file) === 'reviewer.md' ? Promise.reject(new Error('a synthetic failure')) : open(file, ...rest)));
  const ui = { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add'] };
  await adder(ui, { vault, candidates: [repo] }).run();
  mocked.mock.restore();
  assert.equal(last(ui).kind, 'error');
  assert.match(last(ui).text, /^Added worker\.md to .+ reviewer\.md could not be written: a synthetic failure\. orchestrator\.md was not tried\. Run Add Agents to a Repo… again to add the rest\.$/);
  assert.deepEqual(fs.readdirSync(path.join(repo, '.claude', 'agents')), ['worker.md']);

  // The part of a file that is stuck is named: run again, the command would keep it.
  const other = repoWith();
  const restore = breakOffForGood(t);
  const stuck = { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add'] };
  await adder(stuck, { vault, candidates: [other] }).run();
  restore();
  assert.equal(last(stuck).kind, 'error');
  const part = path.join(other, '.claude', 'agents', 'reviewer.md');
  assert.ok(last(stuck).text.endsWith(`orchestrator.md was not tried. Part of reviewer.md is still there and could not be removed: a synthetic lock. Delete ${part} yourself, then run Add Agents to a Repo… again to add the rest.`), last(stuck).text);

  for (const [where, why] of [[await makeVault({}), /has no project/], [folder(), /is not a vault/]]) {
    const no = {};
    await adder(no, { vault: where }).run();
    assert.equal(no.asked.length, 1);
    assert.match(no.asked[0].text, why);
  }
});

test('the command run again while it asks something does nothing', async () => {
  const vault = await makeVault();
  let release;
  const ui = { picks: [theFirst], inputs: [() => new Promise((r) => (release = r))] };
  const command = adder(ui, { vault, candidates: [repoWith()] });
  const first = command.run();
  await waitFor(ui, () => release, 'the base branch box');
  const asked = ui.asked.length;
  await command.run();
  assert.equal(ui.asked.length, asked);
  release(undefined);
  await first;
});

// ------------------------------------------------------------------ the rules that ask (SA-600)

const settingsFile = (repo) => path.join(repo, '.claude', 'settings.json');
const offered = (ui) => ui.asked.find((a) => /Also have Claude Code ask before/.test(a.text ?? ''));
const refusal = (ui) => ui.asked.find((a) => /publish can't be added\.$/.test(a.text ?? ''));
const NPM_RULES = ['gh pr merge', 'gh release create', 'npm publish'].flatMap((c) => [`Bash(${c} *)`, `PowerShell(${c} *)`]);
/** Adds the agents to `repo`, or finds them there, up to the last message. */
async function addTo(repo, ui, vault) {
  Object.assign(ui, { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add'], ...ui });
  await adder(ui, { vault, candidates: [repo] }).run();
  await said(ui, /^Added |nothing was added\. /);
  return ui;
}

test('the rules: offered once the agents are written, with the path, each rule, Git and what gets past them; only Add Rules writes them', async () => {
  const vault = await makeVault();
  const repo = repoWith({ 'package.json': '{}' });
  let before;
  const ui = await addTo(repo, { rules: () => ((before = everything(repo)), 'Add Rules') }, vault);
  assert.ok(before.some(([f]) => f.endsWith('orchestrator.md')), 'the agents were not there yet');
  assert.ok(!before.some(([f]) => f.endsWith('settings.json')), 'something was written before the yes');
  const { text, detail, buttons } = offered(ui);
  assert.equal(text, 'The agents are added. Also have Claude Code ask before a merge, release or publish?');
  assert.deepEqual(buttons, ['Add Rules', 'Not Now']);
  for (const part of [
    `${settingsFile(repo)} (new file)`,
    '• Bash(gh pr merge *) and PowerShell(gh pr merge *)\n• Bash(gh release create *) and PowerShell(gh release create *)\n• Bash(npm publish *) and PowerShell(npm publish *)\n',
    "in every permission mode and in your own sessions too. Where it can't ask, it refuses.",
    'Git will show it as a new file. If you commit it, everyone who has the repo gets the rules.',
    'written another way gets past them: inside sh -c',
    'may not have every way this repo publishes',
  ]) assert.ok(detail.includes(part), `the offer doesn't say ${part}: ${detail}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile(repo), 'utf8')), { permissions: { ask: NPM_RULES } });
  assert.match(last(ui).text, /^Added worker\.md, reviewer\.md and orchestrator\.md to .+ Added 6 rules to .+settings\.json\. Start APP's workers in this repo as worker from now on\?$/);

  // With the agents and the rules there, nothing is offered, and it says both.
  const all = everything(repo);
  const again = await addTo(repo, {}, vault);
  assert.equal(again.asked.length, 2);
  assert.match(last(again).text, /so nothing was added\. .+ The repo's settings have the rules that ask before a merge, release or publish\.$/);
  assert.deepEqual(everything(repo), all);
});

test('no to the rules leaves the agents added and no settings file; the command run again offers what is missing', async () => {
  const vault = await makeVault();
  for (const rules of ['Not Now', undefined]) {
    const repo = repoWith();
    const ui = await addTo(repo, { rules }, vault);
    assert.ok(offered(ui).detail.includes("Nothing at the repo's root says how it publishes"), offered(ui).detail);
    assert.doesNotMatch(offered(ui).detail, /npm publish|every way this repo publishes/);
    assert.match(last(ui).text, /^Added worker\.md, reviewer\.md and orchestrator\.md to [^ ]+ Start APP's workers/);
    assert.deepEqual(fs.readdirSync(path.join(repo, '.claude')), ['agents']);

    put(repo, { '.claude/settings.json': '{\n  "permissions": {\n    "ask": ["Bash(gh pr merge:*)"],\n    "allow": ["Bash(gh pr merge *)"]\n  }\n}\n', '.gitignore': '.claude/\n' });
    const again = await addTo(repo, { rules: 'Add Rules' }, vault);
    assert.equal(offered(again).text, 'Nothing was added: the agents are there already. Also have Claude Code ask before a merge, release or publish?');
    for (const part of ['settings.json (only these lines are added)', '• PowerShell(gh pr merge *)\n• Bash(gh release create *) and', 'Git ignores this file (.gitignore, line 1), so the rules stay on this computer.']) {
      assert.ok(offered(again).detail.includes(part), `the offer doesn't say ${part}: ${offered(again).detail}`);
    }
    assert.match(last(again).text, /so nothing was added\. .+ Added 3 rules to .+settings\.json\.$/);
    assert.equal(fs.readFileSync(settingsFile(repo), 'utf8'), '{\n  "permissions": {\n    "ask": ["Bash(gh pr merge:*)", "PowerShell(gh pr merge *)", "Bash(gh release create *)", "PowerShell(gh release create *)"],\n    "allow": ["Bash(gh pr merge *)"]\n  }\n}\n');
  }
});

test('rules kept in settings.local.json are not offered for the shared file, and a tracked file is said to be', async () => {
  const vault = await makeVault();
  const rules = NPM_RULES.slice(0, 4);
  const own = repoWith();
  put(own, { '.claude/settings.local.json': JSON.stringify({ permissions: { ask: rules } }) });
  const ui = await addTo(own, {}, vault);
  assert.equal(offered(ui), undefined);
  assert.ok(!fs.existsSync(settingsFile(own)));
  const tracked = await addTo(repoWith({ '.claude/settings.json': '{}' }), {}, vault);
  assert.ok(offered(tracked).detail.includes('Git tracks this file. Once you commit the change'), offered(tracked).detail);
});

test('a settings file that can not be changed is left alone: it says why and gives the rules, and the agents are still said to be added', async () => {
  const vault = await makeVault();
  const mine = '{\n  // mine\n  "model": "opus"\n}\n';
  for (const rules of ['Copy Rules', undefined]) {
    const repo = repoWith();
    put(repo, { '.claude/settings.json': mine });
    const ui = await addTo(repo, { rules }, vault);
    assert.equal(offered(ui), undefined, 'the rules were offered though they can not be added');
    const { text, detail, buttons } = refusal(ui);
    assert.equal(text, "The agents are added. The rules that ask before a merge, release or publish can't be added.");
    assert.deepEqual(buttons, ['Copy Rules']);
    assert.ok(detail.startsWith(`${settingsFile(repo)} is not plain JSON`) && detail.includes("Claude Code can't read it either"), detail);
    const json = JSON.stringify({ permissions: { ask: NPM_RULES.slice(0, 4) } }, null, 2);
    assert.ok(detail.includes(json), detail);
    assert.deepEqual(ui.copied, rules ? [json] : []);
    assert.equal(fs.readFileSync(settingsFile(repo), 'utf8'), mine);
    assert.match(last(ui).text, /^Added worker\.md, .+ The rules that ask before a merge, release or publish were not added\. Start APP's workers/);
  }
  const editing = repoWith();
  put(editing, { '.claude/settings.json': '{}' });
  const ui = await addTo(editing, { unsaved: [settingsFile(editing)] }, vault);
  assert.match(refusal(ui).detail, /has changes in an editor that are not saved\. It was left as it is\./);
});

test('what goes wrong after Add Rules is said, and never hides that the agents were added', async (t) => {
  const vault = await makeVault();
  const run = async (change) => {
    const repo = repoWith();
    return { repo, ui: await addTo(repo, { rules: () => (change(repo), 'Add Rules') }, vault) };
  };
  // The first box and then the refusal are both about the rules, and the second has no Add Rules.
  const once = (change) => {
    let asked = 0;
    return async () => {
      const repo = repoWith();
      return { repo, ui: await addTo(repo, { rules: () => (asked++ ? undefined : (change(repo), 'Add Rules')) }, vault) };
    };
  };
  const broken = await once((repo) => put(repo, { '.claude/settings.json': '{,}' }))();
  assert.match(refusal(broken.ui).detail, /is not plain JSON/);
  assert.match(last(broken.ui).text, /^Added worker\.md, .+ were not added\. Start APP's/);
  assert.equal(fs.readFileSync(settingsFile(broken.repo), 'utf8'), '{,}');

  const there = await run((repo) => put(repo, { '.claude/settings.json': JSON.stringify({ permissions: { ask: NPM_RULES } }) }));
  assert.match(last(there.ui).text, /^Added worker\.md, .+ The rules that ask before a merge, release or publish were in .+settings\.json by then\. Start APP's/);

  const gone = await run((repo) => fs.renameSync(path.join(repo, '.git'), path.join(repo, 'git-gone')));
  assert.match(last(gone.ui).text, /^Added worker\.md, .+ were not added: The repo changed in the meantime\./);
  assert.ok(!fs.existsSync(settingsFile(gone.repo)));

  const { rename } = fsp;
  const mocked = t.mock.method(fsp, 'rename', (from, to) => (path.basename(to) === 'settings.json' ? Promise.reject(new Error('a synthetic lock')) : rename(from, to)));
  const locked = await once(() => undefined)();
  mocked.mock.restore();
  assert.match(refusal(locked.ui).detail, /settings\.json could not be written: a synthetic lock\. It was left as it is\./);
  assert.match(last(locked.ui).text, /^Added worker\.md, .+ were not added\. Start APP's/);
  assert.deepEqual(fs.readdirSync(path.join(locked.repo, '.claude')), ['agents']);
});
