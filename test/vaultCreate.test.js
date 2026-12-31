// SA-499: creating an agent vault. out/vaultCreate.js and out/vaultCreateCommand.js with the bundled core, in throwaway
// folders, with a Git config of the test's own. The questions go to a fake vscode module.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
require('./helpers/gitAnswers');
const { connect } = require('./helpers/mcpClient');
const { checkFolder, createVault, CreateError, emailProblem, gitSetup, keyProblem, nameProblem, PROTOCOL_TEMPLATE_PATH, startHistory, suggestKey } = require('../out/vaultCreate');
const { requireOnOwnRepo } = require('../out/vaultGitEnv');
const { agentVaultEntry, gitRepoOf, SERVER_MAIN_PATH } = require('../out/vaultServer');

const EXT = path.join(__dirname, '..');
const { VaultService } = require('../vendor/vault/host.cjs');
const { isHandoff, PROJECT_KEY_RE, STATUSES, ITEM_TYPES, LINK_TYPES } = require('../vendor/vault/rules.cjs');
const TEMPLATE = fs.readFileSync(path.join(EXT, PROTOCOL_TEMPLATE_PATH), 'utf8').replace(/\r\n/g, '\n');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-create-'));
const GIT_CONFIG = path.join(TEMP, 'gitconfig');
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = GIT_CONFIG;
const gitConfig = (text) => fs.writeFileSync(GIT_CONFIG, text);
const ME = '[user]\n name = Synthetic Person\n email = person@example.com\n';
test.beforeEach(() => gitConfig(ME));
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let made = 0;
/** A new folder holding `files` ({ 'relative/path': text }). */
function folder(files = {}) {
  const dir = path.join(TEMP, `f${++made}`);
  fs.mkdirSync(dir);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
/** Every file and folder under `dir` with its text, so two of these are equal only when nothing was added, changed or removed. */
const everything = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => path.join(e.parentPath, e.name))
    .sort()
    .map((p) => [path.relative(dir, p), fs.statSync(p).isFile() ? fs.readFileSync(p, 'latin1') : null]);
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const repoWithWork = () => {
  const dir = folder({ 'app.js': 'v1' });
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'first');
  fs.writeFileSync(path.join(dir, 'app.js'), 'half done');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'x');
  return dir;
};
const probe = {
  isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(),
  isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
};
/** Runs `fn` with `vars` in the environment. */
async function withEnv(vars, fn) {
  const before = Object.keys(vars).map((k) => [k, process.env[k]]);
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of before) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}
/** Runs `fn` with no Git to be found. */
const withoutGit = (fn) => withEnv({ PATH: folder() }, fn);
const log = () => undefined;
const create = async (picked, more = {}) =>
  createVault({ picked, check: await checkFolder(picked, probe), protocol: TEMPLATE, key: 'DEMO', name: 'Demo', ...more }, probe, VaultService, log);

// ------------------------------------------------------------------ the module

test('where a vault may go: an empty folder, or a new one beside other files', async () => {
  const empty = folder();
  assert.deepEqual(await checkFolder(empty, probe), { kind: 'empty', root: empty });
  const hidden = folder({ '.env': 'SECRET=1' });
  assert.deepEqual(await checkFolder(hidden, probe), { kind: 'other-files', root: path.join(hidden, 'agent-vault') });
  const taken = folder({ 'Agent-Vault/notes.txt': 'x', 'agent-vault-2': 'a file' });
  assert.deepEqual(await checkFolder(taken, probe), { kind: 'other-files', root: path.join(taken, 'agent-vault-3') });
  assert.equal((await checkFolder(path.join(empty, 'gone'), probe)).kind, 'unreadable');
});

test('where it may not: another vault, a folder in one, and anywhere in a Git repository', async () => {
  assert.equal((await checkFolder(folder({ 'items/A-1.md': '', 'PROTOCOL.md': '' }), probe)).kind, 'agent-vault');
  assert.equal((await checkFolder(folder({ 'items/A-1.md': '' }), probe)).kind, 'maybe-personal');
  const vault = folder({ 'items/A-1.md': '', '.counters.json': '{}' });
  assert.deepEqual(await checkFolder(path.join(vault, 'items'), probe), { kind: 'in-vault', at: vault });

  const repo = repoWithWork();
  fs.mkdirSync(path.join(repo, 'deep', 'er'), { recursive: true });
  for (const dir of [repo, path.join(repo, 'deep', 'er'), path.join(repo, '.git')]) {
    assert.deepEqual(await checkFolder(dir, probe), { kind: 'in-repo', at: repo });
  }
  // A worktree or a submodule has a `.git` file, and is one with no Git to ask too.
  const worktree = folder({ '.git': 'gitdir: elsewhere' });
  await withoutGit(async () => assert.deepEqual(await checkFolder(worktree, probe), { kind: 'in-repo', at: worktree }));
  // A repository only Git knows of.
  await withEnv({ GIT_DIR: path.join(repo, '.git') }, async () => assert.equal((await checkFolder(folder(), probe)).kind, 'in-repo'));
});

test('where it may not, through a link or a drive letter of its own: a folder in another vault or in a repository', async (t) => {
  const vault = folder({ 'items/A-1.md': '', '.counters.json': '{}', 'deep/er/keep': '' });
  fs.rmSync(path.join(vault, 'deep', 'er', 'keep'));
  const real = fs.realpathSync(vault);
  // A junction on Windows, which needs no rights.
  const link = path.join(folder(), 'link');
  fs.symlinkSync(path.join(vault, 'deep', 'er'), link, 'junction');
  assert.deepEqual(await checkFolder(link, probe), { kind: 'in-vault', at: real });

  // Only `realpathSync.native` sees through a `subst` drive, and a test can't make one safely (it is the whole login's, and
  // outlives a killed run), so its answer is given here.
  const drive = folder();
  const native = t.mock.method(fs.realpathSync, 'native', () => path.join(vault, 'deep', 'er'));
  assert.deepEqual(await checkFolder(drive, probe), { kind: 'in-vault', at: vault });
  const repo = repoWithWork();
  native.mock.mockImplementation(() => repo);
  assert.equal(gitRepoOf(drive), repo);
  assert.deepEqual(await checkFolder(drive, probe), { kind: 'in-repo', at: repo });
  // A drive whose real path can't be had is taken as it is.
  native.mock.mockImplementation(() => {
    throw new Error('a synthetic failure');
  });
  assert.deepEqual(await checkFolder(drive, probe), { kind: 'empty', root: drive });
});

test("a project's key and name", () => {
  for (const key of ['APP', 'a1', ' app ', 'ABCDEFGHIJ']) {
    assert.equal(keyProblem(key), undefined, key);
    assert.match(key.trim().toUpperCase(), PROJECT_KEY_RE);
  }
  for (const key of ['', 'A', '1AB', 'ABCDEFGHIJK', 'A-B', 'ÄPP', 'A B']) {
    assert.ok(keyProblem(key), key);
    assert.doesNotMatch(key.trim().toUpperCase(), PROJECT_KEY_RE);
  }
  assert.match(keyProblem('con'), /Windows/);
  assert.ok(nameProblem('  '));
  assert.equal(nameProblem('Demo'), undefined);
  const suggested = { 'My Web App': 'MWA', sessions: 'SESS', 'Élan vital': 'EV', X: '', '': '', '3D viewer': 'V', 'Company Open News': '', 日本: '' };
  for (const [name, key] of Object.entries(suggested)) assert.equal(suggestKey(name), key.length === 1 ? '' : key, name);
  assert.equal(emailProblem('a@b'), undefined);
  assert.ok(emailProblem('a b@c'));
});

test('a vault in an empty folder: its files, the project, and one commit with all of it', async () => {
  const dir = folder();
  await create(dir);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.counters.json', 'PROTOCOL.md', 'attachments', 'items', 'projects', 'scratch']);
  assert.equal(fs.readFileSync(path.join(dir, 'PROTOCOL.md'), 'utf8'), TEMPLATE);
  assert.equal((await checkFolder(dir, probe)).kind, 'agent-vault');
  assert.deepEqual(await startHistory(dir, VaultService, log), { kind: 'done' });
  assert.equal(git(dir, 'log', '--format=%s|%an <%ae>'), 'Turn on history|Synthetic Person <person@example.com>');
  assert.deepEqual(git(dir, 'ls-files').split('\n'), ['.counters.json', '.gitattributes', 'PROTOCOL.md', 'projects/DEMO.md']);
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test("beside other files: in a folder of its own, with the user's files as they were and out of the history", async () => {
  const dir = folder({ '.env': 'SECRET=1', 'src/app.js': 'x' });
  const before = everything(dir);
  await create(dir, { protocol: TEMPLATE.replace(/\n/g, '\r\n') });
  const root = path.join(dir, 'agent-vault');
  await startHistory(root, VaultService, log);
  assert.deepEqual(everything(dir).filter(([p]) => p !== 'agent-vault' && !p.startsWith(`agent-vault${path.sep}`)), before);
  assert.equal(git(root, 'rev-parse', '--show-toplevel').toLowerCase(), fs.realpathSync.native(root).replace(/\\/g, '/').toLowerCase());
  assert.ok(!git(root, 'ls-files').includes('.env'));
  assert.equal(fs.readFileSync(path.join(root, 'PROTOCOL.md'), 'utf8'), TEMPLATE, 'the template is written with LF');
});

test('a folder that changed after it was agreed to gets nothing', async () => {
  const changes = {
    'a file': (dir) => fs.writeFileSync(path.join(dir, 'new.txt'), 'x'),
    'a repository': (dir) => git(dir, 'init', '-q'),
    'a .git file': (dir) => fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere'),
    'a vault': (dir) => fs.mkdirSync(path.join(dir, 'items')),
  };
  for (const [what, change] of Object.entries(changes)) {
    const dir = folder();
    const check = await checkFolder(dir, probe);
    change(dir);
    const before = everything(dir);
    await assert.rejects(create(dir, { check }), (err) => err instanceof CreateError && /changed in the meantime/.test(err.message) && !err.made.length, what);
    assert.deepEqual(everything(dir), before, what);
  }
  const dir = folder({ 'a.txt': 'x' });
  const check = await checkFolder(dir, probe);
  fs.mkdirSync(check.root);
  await assert.rejects(create(dir, { check }), CreateError);
  assert.deepEqual(everything(check.root), []);
});

test('a failure part-way says what is there', async () => {
  class Failing extends VaultService {
    async createProject() {
      throw new Error('a synthetic failure');
    }
  }
  const dir = folder({ 'a.txt': 'x' });
  const vault = { picked: dir, check: await checkFolder(dir, probe), protocol: TEMPLATE, key: 'DEMO', name: 'Demo' };
  await assert.rejects(createVault(vault, probe, Failing, log), (err) => {
    assert.equal(err.message, 'a synthetic failure');
    assert.deepEqual(err.made, ['the folder', 'PROTOCOL.md', 'an empty vault']);
    return true;
  });
});

test('history: no name, broken signing, no Git, and a Git that never answers', async () => {
  const dir = folder();
  await create(dir);
  gitConfig('');
  assert.deepEqual(await gitSetup(dir), { found: true });
  const before = everything(dir);
  assert.deepEqual(await startHistory(dir, VaultService, log), { kind: 'needs-identity' });
  assert.deepEqual(everything(dir), before, 'nothing is made before Git has a name');
  assert.deepEqual(await startHistory(dir, VaultService, log, { name: 'Only Here', email: 'here@example.com' }), { kind: 'done' });
  assert.equal(git(dir, 'log', '--format=%an <%ae>'), 'Only Here <here@example.com>');
  assert.equal(fs.readFileSync(GIT_CONFIG, 'utf8'), '', "the user's own Git config is left alone");

  gitConfig(`${ME}[commit]\n gpgsign = true\n[gpg]\n program = no-such-gpg\n`);
  const signed = folder();
  await create(signed);
  const failed = await startHistory(signed, VaultService, log);
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.repo, true);
  assert.match(failed.reason, /no-such-gpg/);
  gitConfig(ME);
  // The next write Git can commit starts the history, as the warning says.
  const svc = new VaultService({ log });
  await svc.open(signed);
  await svc.createItem({ project: 'DEMO', summary: 'Synthetic' });
  await svc.close();
  assert.ok(git(signed, 'ls-files').includes('PROTOCOL.md'));

  const plain = folder();
  await withoutGit(async () => {
    assert.deepEqual(await gitSetup(plain), { found: false });
    await create(plain);
    assert.deepEqual(await startHistory(plain, VaultService, log), { kind: 'failed', reason: 'Git was not found.' });
  });
  // The wait can end while the vault is still being opened, as on a busy machine (SA-562).
  let openNow;
  const mayOpen = new Promise((resolve) => (openNow = resolve));
  let asked;
  const hanging = new Promise((resolve) => (asked = resolve));
  class Hanging extends VaultService {
    async open(root) {
      await mayOpen;
      return super.open(root);
    }
    turnOnHistory() {
      asked(this);
      return new Promise(() => undefined);
    }
  }
  assert.deepEqual(await startHistory(plain, Hanging, log, undefined, 50), { kind: 'slow' });
  openNow();
  const service = await hanging;
  try {
    assert.ok('watcher' in service, 'the service keeps its watcher under another name now');
    assert.equal(service.watcher, undefined, 'the folder is still watched while Git does not answer');
  } finally {
    await service.stopWatching();
  }
});

// ------------------------------------------------------------------ the text and the server

/** The bundled server on `dir`, as SessionsAI gives it to a session. */
const serve = (dir) => connect(agentVaultEntry({ execPath: process.execPath, serverPath: path.join(EXT, SERVER_MAIN_PATH), vaultDir: dir, history: gitRepoOf(dir) !== undefined }));

test('the PROTOCOL.md text matches the bundled server: its tools, their arguments, the statuses and the HANDOFF', async () => {
  const dir = folder();
  await create(dir);
  const server = await serve(dir);
  try {
    const tools = new Map((await server.tools()).map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {})]));
    const code = [...TEMPLATE.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
    const named = code.filter((c) => /^vault_\w+$/.test(c));
    assert.ok(named.length > 8, 'the text names the tools');
    for (const t of named) assert.ok(tools.has(t), `the server has no ${t}`);

    // Every other name in code is an argument, a value or a field of a reply, each checked against where it comes from.
    const args = {
      vault_prime: ['project', 'agent'],
      vault_claim: ['key', 'agent'],
      vault_list_items: ['text', 'open'],
      vault_update_item: ['addDependsOn', 'addLabels', 'removeLabels', 'status', 'assignee'],
      vault_link_item: ['type', 'target', 'label'],
      vault_create_item: ['parent', 'assignee'],
      vault_add_comment: ['author'],
      vault_attach_file: ['copy'],
    };
    for (const [tool, names] of Object.entries(args)) {
      for (const n of names) assert.ok(tools.get(tool)?.includes(n), `${tool} takes no ${n}`);
    }
    const known = new Set([...Object.values(args).flat(), ...STATUSES, ...ITEM_TYPES, ...LINK_TYPES]);
    const reply = ['ready', 'commentsAfterHandoff', 'match'];
    const words = ['agent-vault', 'vault_', 'me', 'user', 'orchestrator', 'umbrella', 'branch', 'PR #12', 'HANDOFF', 'Done when:', '<role>@<branch>', '<role>@<item key>', 'worker@search-finds-closed-items', 'worker@ops-12', 'claude@<branch>', 'claude@<item key>', 'claude'];
    for (const c of code) {
      const name = /^(\w+): /.exec(c)?.[1] ?? c;
      assert.ok(tools.has(c) || known.has(name) || reply.includes(name) || words.includes(c), `the text has \`${c}\`, which this test doesn't know`);
    }
    for (const [, status] of TEMPLATE.matchAll(/status: "(\w+)"/g)) assert.ok(STATUSES.includes(status), status);
    const prime = (await server.call('vault_prime', { project: 'DEMO', agent: 'claude@x' })).structuredContent;
    assert.ok('ready' in prime && 'held' in prime && 'needsUser' in prime);
  } finally {
    await server.close();
  }
  const handoff = /```\n(HANDOFF\n[\s\S]+?)```/.exec(TEMPLATE)[1];
  assert.ok(isHandoff({ body: handoff, author: 'a', at: '' }) || isHandoff(handoff), "core doesn't take the shape for a handoff");
});

test('the bundled server refuses and allows what the PROTOCOL.md text says it does', async () => {
  const dir = folder();
  await create(dir);
  const server = await serve(dir);
  try {
    const call = async (name, args) => {
      const r = await server.call(name, args);
      return { ok: !r.isError, text: r.content[0].text, data: r.structuredContent };
    };
    const done = async (name, args) => {
      const r = await call(name, args);
      assert.ok(r.ok, `${name} ${JSON.stringify(args)}: ${r.text}`);
      return r;
    };
    const agent = 'worker@x';
    const move = (key, status) => call('vault_update_item', { key, status });
    /** A new item `agent` has claimed and then moved to `status`. */
    const held = async (status) => {
      const { created } = (await done('vault_create_item', { project: 'DEMO', summary: 'Synthetic work' })).data;
      await done('vault_claim', { key: created.key, agent });
      await done('vault_update_item', { key: created.key, status });
      return created.key;
    };
    for (const status of ['blocked', 'in_review']) {
      const key = await held(status);
      assert.ok(!(await call('vault_claim', { key, agent })).ok, `its holder claimed a ${status} item`);
      assert.ok((await move(key, 'in_progress')).ok, `${status} can't be resumed`);
    }
    for (const [from, to] of [['blocked', 'done'], ['in_review', 'todo']]) {
      const key = await held(from);
      assert.ok(!(await move(key, to)).ok, `${from} went straight to ${to}`);
      assert.ok((await move(key, 'in_progress')).ok && (await move(key, to)).ok, `${from} to ${to} by in_progress`);
    }
    assert.ok((await move(await held('in_review'), 'done')).ok, "an item in review can't be closed after its merge");
    const { key } = (await done('vault_create_item', { project: 'DEMO', summary: 'Synthetic chore', cadence: 'weekly' })).data.created;
    await done('vault_tick_item', { key });
    assert.equal((await done('vault_get_item', { key })).data.item.status, 'todo', 'a tick retired the item');
  } finally {
    await server.close();
  }
});

test('the PROTOCOL.md text names no person, machine path or private project', () => {
  assert.match(TEMPLATE.split('\n')[0], /^<!-- SessionsAI agent vault protocol, template \d+\./);
  for (const bad of [/[A-Za-z]:[\\/]/, /\/(Users|home)\//, /\bSA-|\bTV\b|\bSA\b/, /todo-vault/, new RegExp(`\\b${os.userInfo().username}\\b`, 'i')]) {
    assert.doesNotMatch(TEMPLATE, bad);
  }
});

test('the server tells a session where the rules are, and gives their text, for a vault that has them', async () => {
  const dir = folder();
  await create(dir);
  const file = path.join(dir, 'PROTOCOL.md');
  for (const has of [true, false]) {
    if (!has) fs.rmSync(file);
    const server = await serve(dir);
    try {
      assert.equal(server.instructions.includes(`read ${file}`), has);
      const [reply] = (await server.call('vault_get_protocol', {})).content;
      if (has) assert.equal(reply.text, TEMPLATE);
      else assert.match(reply.text, /^This vault has no PROTOCOL\.md/);
    } finally {
      await server.close();
    }
  }
});

test('a session can create and claim an item in the new vault, and is told whether its writes are committed', async () => {
  for (const history of [true, false]) {
    const dir = folder();
    await create(dir);
    if (history) await startHistory(dir, VaultService, log);
    const server = await serve(dir);
    try {
      assert.equal(/Every write is committed to git/.test(server.instructions), history);
      assert.equal(/no write is being committed/.test(server.instructions), !history);
      const item = await server.call('vault_create_item', { project: 'DEMO', summary: 'Synthetic work' });
      assert.ok(!item.isError && item.content[0].text.includes('DEMO-1'), item.content[0].text);
      const claim = (agent) => server.call('vault_claim', { key: 'DEMO-1', agent });
      assert.ok(!(await claim('claude@one')).isError);
      assert.ok((await claim('claude@two')).isError, 'a second agent got it too');
    } finally {
      await server.close();
    }
    assert.equal(fs.existsSync(path.join(dir, '.git')), history);
    if (history) assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '3');
  }
});

// ------------------------------------------------------------------ the command

/**
 * The command with a fake VS Code. `ui.folders` are the folder dialog's answers in turn, `ui.inputs` the boxes', and
 * `ui.answers` the button clicked in each message (undefined leaves it). An input or an answer may be a function that gives it. `ui.asked` is every step, in order.
 */
function creator(ui, { settings = {}, Service = VaultService } = {}) {
  Object.assign(ui, { asked: [], errors: [], updates: [], settings, ...ui });
  const say = async (text, options, ...buttons) => {
    const modal = typeof options === 'object';
    const all = modal ? buttons : [options, ...buttons].filter(Boolean);
    ui.asked.push({ text, detail: modal ? options.detail : undefined, buttons: all });
    if (!all.length) return undefined;
    let answer = ui.answers?.shift();
    if (typeof answer === 'function') answer = answer();
    assert.ok(answer === undefined || all.includes(answer), `"${text}" has no ${answer}: ${all}`);
    return answer;
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    ProgressLocation: { Notification: 15 },
    workspace: {
      getConfiguration: () => ({
        get: (k, d) => ui.settings[k] ?? d,
        update: async (k, v, target) => {
          if (ui.failUpdate) throw new Error('a synthetic failure');
          ui.updates.push([k, v, target]);
          ui.settings[k] = v;
        },
      }),
    },
    window: {
      showOpenDialog: async () => {
        const f = ui.folders?.shift();
        return f && [{ fsPath: f }];
      },
      showInputBox: async (o) => {
        let v = ui.inputs?.shift();
        ui.asked.push({ box: o.title, value: o.value });
        if (typeof v === 'function') v = v();
        if (v !== undefined) assert.equal(o.validateInput(v), undefined);
        return v;
      },
      showInformationMessage: say,
      showWarningMessage: say,
      showErrorMessage: async (m) => void ui.errors.push(m),
      withProgress: (_o, fn) => fn(),
    },
  };
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[require.resolve('../out/vaultCreateCommand')];
    const { VaultCreator } = require('../out/vaultCreateCommand');
    ui.addAgents = 0;
    return new VaultCreator({ extensionRoot: EXT, service: () => Service, probe, addAgents: (made) => void (ui.addAgents++, (ui.made = made)), log, historyWaitMs: 20_000 });
  } finally {
    Module._load = originalLoad;
  }
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const last = (ui) => ui.asked.at(-1);

test('the command says what it will make, makes it, sets the folder, and turns nothing on without a click', async () => {
  const dir = folder();
  const ui = { folders: [dir], inputs: ['My Web App', 'mwa'], answers: ['Create'] };
  await creator(ui).run();
  await settle();
  const ask = ui.asked.find((a) => a.text === `Create an agent vault in ${dir}?`);
  assert.deepEqual(ask.buttons, ['Create', 'Create Without History']);
  for (const part of ['PROTOCOL.md', 'MWA, "My Web App"', 'signed Synthetic Person <person@example.com>', 'The agent vault folder setting will then name this folder.']) {
    assert.ok(ask.detail.includes(part), `the confirmation doesn't say ${part}: ${ask.detail}`);
  }
  assert.equal(ui.asked[1].value, 'MWA', 'the key is suggested');
  assert.ok(fs.existsSync(path.join(dir, 'projects', 'MWA.md')));
  assert.equal(git(dir, 'log', '--format=%s'), 'Turn on history');
  assert.deepEqual(ui.updates, [['agentVault.folder', dir, 1]]);
  assert.deepEqual(last(ui).buttons, ['Turn On', 'Add Agents…']);
  assert.equal(ui.addAgents, 0);
  assert.match(last(ui).text, /replaces any agent-vault server in your own config/);
  assert.deepEqual(ui.errors, []);
});

test('Turn On turns it on; already on, the confirmation says who gets the vault; a folder changed since turns nothing on', async () => {
  const dir = folder();
  const ui = { folders: [dir], inputs: ['Demo', 'DEMO'], answers: ['Create Without History', 'Turn On'] };
  await creator(ui).run();
  await settle();
  assert.deepEqual(ui.updates, [['agentVault.folder', dir, 1], ['agentVault.giveToSessions', true, 1]]);
  assert.deepEqual(last(ui).buttons, ['Add Agents…'], 'the agents are still offered');
  assert.equal(ui.addAgents, 0);

  const on = { folders: [folder()], inputs: ['Demo', 'DEMO'], answers: ['Create Without History'] };
  await creator(on, { settings: { 'agentVault.giveToSessions': true, 'agentVault.folder': dir } }).run();
  await settle();
  const { detail } = on.asked.find((a) => a.detail);
  assert.ok(detail.includes(`in place of ${dir}`) && detail.includes('SessionsAI starts from then on get this vault'), detail);
  assert.deepEqual(last(on).buttons, ['Add Agents…']);

  const moved = { folders: [folder()], inputs: ['Demo', 'DEMO'], answers: ['Create Without History', () => ((moved.settings['agentVault.folder'] = dir), 'Turn On')] };
  await creator(moved).run();
  await settle();
  assert.equal(moved.updates.length, 1);
  assert.match(last(moved).text, /Nothing was done/);
});

test('Add Agents… runs its command, from each of the messages after a vault is created, unless the folder has changed since (SA-500)', async () => {
  const run = async (answers, more) => {
    const ui = { folders: [folder()], inputs: ['Demo', 'DEMO'], answers: ['Create Without History', ...answers] };
    if (more?.moves) ui.answers.push(() => ((ui.settings['agentVault.folder'] = 'elsewhere'), 'Add Agents…'));
    await creator(ui, { settings: more?.settings }).run();
    await settle();
    return ui;
  };
  const first = await run(['Add Agents…']);
  assert.equal(first.addAgents, 1);
  assert.deepEqual(first.made, { root: first.updates[0][1], project: 'DEMO' }, 'the project that was just made is not handed on');
  assert.equal(first.updates.length, 1, 'the vault was turned on without a click');
  assert.equal((await run(['Turn On', 'Add Agents…'])).addAgents, 1);
  assert.equal((await run(['Add Agents…'], { settings: { 'agentVault.giveToSessions': true } })).addAgents, 1);
  const moved = await run(['Turn On'], { moves: true });
  assert.equal(moved.addAgents, 0);
  assert.match(last(moved).text, /Nothing was done/);
});

test("Create Without History makes no repository, and says it in the History section's words", async () => {
  const dir = folder();
  const ui = { folders: [dir], inputs: ['Demo', 'DEMO'], answers: ['Create Without History'] };
  await creator(ui).run();
  assert.ok(!fs.existsSync(path.join(dir, '.git')) && !fs.existsSync(path.join(dir, '.gitattributes')));
  const svc = new VaultService({ log });
  try {
    await svc.open(dir);
    const item = await svc.createItem({ project: 'DEMO', summary: 'Synthetic' });
    const { message } = await require('../out/vaultHistory').readItemHistory(svc, dir, item, 25, () => true);
    const words = 'This vault keeps no history';
    assert.ok(message.startsWith(words), message);
    assert.ok(ui.asked.find((a) => a.detail).detail.includes('This vault then keeps no history'));
  } finally {
    await svc.close();
  }
  // The same with no Git, where Create is the only choice.
  await withoutGit(async () => {
    const none = { folders: [folder()], inputs: ['Demo', 'DEMO'], answers: ['Create'] };
    await creator(none).run();
    const ask = none.asked.find((a) => a.detail);
    assert.deepEqual(ask.buttons, ['Create']);
    assert.ok(ask.detail.includes('Git was not found, so this vault keeps no history'));
    assert.equal(none.updates.length, 1);
  });
});

test('leaving any step makes nothing and sets nothing', async () => {
  const steps = {
    'the folder': { folders: [undefined] },
    'the name': { inputs: [undefined] },
    'the key': { inputs: ['Demo', undefined] },
    'the confirmation': { inputs: ['Demo', 'DEMO'], answers: [undefined] },
  };
  for (const [what, ui] of Object.entries(steps)) {
    const dir = folder();
    ui.folders ??= [dir];
    await creator(ui).run();
    assert.deepEqual(everything(dir), [], what);
    assert.deepEqual([ui.updates, ui.errors], [[], []], what);
  }
  const dir = folder({ 'a.txt': 'x' });
  const ui = { folders: [dir], answers: [undefined] };
  await creator(ui).run();
  assert.equal(ui.asked.length, 1);
  assert.deepEqual(everything(dir), [['a.txt', 'x']]);
});

test('a refused folder is left exactly as it was, and another can be picked', async () => {
  const repo = repoWithWork();
  const vault = folder({ 'items/A-1.md': 'x' });
  const agentVault = folder({ 'items/A-1.md': 'x', 'PROTOCOL.md': 'mine', '.counters.json': '{}' });
  const refused = { [repo]: /in a Git repository/, [vault]: /can't be used/, [path.join(agentVault, 'items')]: /can't be used/ };
  const before = [repo, vault, agentVault].map(everything);
  const target = folder();
  const ui = { folders: [...Object.keys(refused), agentVault, target], inputs: ['Demo', 'DEMO'], answers: [...Array(4).fill('Pick Another Folder'), 'Create'] };
  await creator(ui).run();
  Object.values(refused).forEach((text, i) => {
    assert.match(ui.asked[i].text, text);
    assert.ok(ui.asked[i].detail.endsWith('Nothing was changed.'), ui.asked[i].detail);
  });
  assert.deepEqual([repo, vault, agentVault].map(everything), before);
  assert.deepEqual(ui.updates, [['agentVault.folder', target, 1]]);

  // An agent vault that is there can be used: only the setting changes.
  const use = { folders: [agentVault], answers: ['Use This Vault'] };
  await creator(use).run();
  assert.deepEqual(use.updates, [['agentVault.folder', agentVault, 1]]);
  assert.deepEqual(everything(agentVault), before[2]);
});

test('beside other files the new folder is named twice before it is made', async () => {
  const dir = folder({ 'a.txt': 'x' });
  const root = path.join(dir, 'agent-vault');
  const ui = { folders: [dir], inputs: ['Demo', 'DEMO'], answers: ['Use a New Folder', 'Create'] };
  await creator(ui).run();
  assert.ok(ui.asked[0].detail.includes(root));
  assert.equal(ui.asked[3].text, `Create an agent vault in ${root}?`);
  assert.match(ui.asked[3].detail, /will create this folder, and in it/);
  assert.deepEqual(ui.updates, [['agentVault.folder', root, 1]]);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'x');
});

test('no Git name: asked for after the confirmation says so, and Escape keeps the vault without history', async () => {
  gitConfig('');
  const given = { folders: [folder()], inputs: ['Demo', 'DEMO', 'Only Here', 'here@example.com'], answers: ['Create'] };
  const [dir] = given.folders;
  await creator(given).run();
  assert.match(given.asked.find((a) => a.detail).detail, /you will be asked for them, for this vault only/);
  assert.equal(git(dir, 'log', '--format=%an'), 'Only Here');
  const left = { folders: [folder()], inputs: ['Demo', 'DEMO', undefined], answers: ['Create'] };
  const [plain] = left.folders;
  await creator(left).run();
  assert.ok(!fs.existsSync(path.join(plain, '.git')));
  assert.ok(left.asked.some((a) => /was created, but it keeps no history/.test(a.text ?? '')));
  assert.deepEqual(left.updates, [['agentVault.folder', plain, 1]]);
});

test('a repository made around the vault while the name box is open: nothing is committed, and the vault is not put to use', async () => {
  gitConfig('');
  // The box answered, and left with Escape.
  for (const typed of ['Only Here', undefined]) {
    const dir = folder({ '.env': 'SECRET=1' });
    const root = path.join(dir, 'agent-vault');
    let before;
    const init = () => {
      git(dir, 'init', '-q');
      before = everything(dir);
      return typed;
    };
    const ui = { folders: [dir], inputs: ['Demo', 'DEMO', init, 'here@example.com'], answers: ['Use a New Folder', 'Create'] };
    await creator(ui).run();
    await settle();
    assert.deepEqual(everything(dir), before, 'the outer repository, its config and the vault are as they were');
    assert.throws(() => git(dir, 'rev-parse', '--verify', 'HEAD'), 'the outer repository has a commit');
    // Each later write would commit the user's files there, so the setting doesn't name the vault either.
    assert.deepEqual(ui.updates, []);
    assert.ok(last(ui).text.includes(`${root} is now in the Git repository ${dir}.`), last(ui).text);
    assert.equal(ui.asked.filter((a) => /was created/.test(a.text ?? '')).length, 1);
  }
});

test("a repository made in the vault's own folder while the name box is open: nothing is committed, and the vault is used", async () => {
  gitConfig('');
  const dir = folder();
  let before;
  const init = () => {
    git(dir, 'init', '-q');
    before = everything(dir);
    return 'Only Here';
  };
  const ui = { folders: [dir], inputs: ['Demo', 'DEMO', init, 'here@example.com'], answers: ['Create'] };
  await creator(ui).run();
  assert.deepEqual(everything(dir), before);
  assert.ok(ui.asked.some((a) => /history could not be started\. .+ a Git repository was made/i.test(a.text ?? '')), JSON.stringify(ui.asked));
  assert.deepEqual(ui.updates, [['agentVault.folder', dir, 1]]);
});

test("VS Code started with one of Git's own repository variables: nothing is asked, made or committed", async () => {
  const repo = repoWithWork();
  git(repo, 'add', 'untracked.txt');
  const before = everything(repo);
  const other = folder({ 'a.txt': 'x' });
  const vars = {
    GIT_INDEX_FILE: path.join(repo, '.git', 'index'),
    GIT_DIR: '.git',
    GIT_WORK_TREE: other,
    GIT_OBJECT_DIRECTORY: path.join(repo, '.git', 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repo, '.git', 'objects'),
    GIT_COMMON_DIR: path.join(repo, '.git'),
    GIT_CONFIG: path.join(repo, '.git', 'config'),
    GIT_REFERENCE_BACKEND: `files://${path.join(repo, '.git')}`,
  };
  for (const [name, value] of Object.entries(vars)) {
    const dir = folder();
    const started = folder();
    await create(started);
    const vault = everything(started);
    const ui = { folders: [dir], inputs: ['Demo', 'DEMO'], answers: ['Create'] };
    await withEnv({ [name]: value }, async () => {
      await creator(ui).run();
      assert.deepEqual(everything(repo), before, `${name}: the user's repository`);
      // Another extension can set one later, so the writes look too.
      const check = { kind: 'empty', root: dir };
      await assert.rejects(create(dir, { check }), (err) => err instanceof CreateError && err.message.includes(name) && !err.made.length, name);
      const history = await startHistory(started, VaultService, log);
      assert.equal(history.kind, 'failed', name);
      assert.ok(history.reason.includes(name), history.reason);
    });
    assert.deepEqual(everything(repo), before, `${name}: the user's repository`);
    assert.deepEqual([everything(dir), everything(started)], [[], vault], name);
    assert.deepEqual([ui.asked, ui.updates], [[], []], name);
    assert.ok(ui.errors.length === 1 && ui.errors[0].includes(name), `${name}: ${ui.errors}`);
  }
  assert.deepEqual(everything(other), [['a.txt', 'x']]);
});

test('VS Code started with only what Git sets for a commit of its own: the vault is made, and its first commit is as with none of it (SA-570)', async () => {
  const hooks = folder();
  const ran = path.join(folder(), 'ran');
  fs.writeFileSync(path.join(hooks, 'post-commit'), `#!/bin/sh\necho ran > "${ran.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
  const dir = folder();
  const from = Math.floor(Date.now() / 1000);
  // As the extension loads it.
  const { VaultService: Service } = requireOnOwnRepo(path.join(EXT, 'vendor', 'vault', 'host.cjs'));
  const vars = {
    GIT_AUTHOR_NAME: 'Someone Else',
    GIT_AUTHOR_EMAIL: 'else@example.com',
    GIT_AUTHOR_DATE: '@978307200 +0000',
    GIT_COMMITTER_DATE: '@978307200 +0000',
    GIT_CONFIG_PARAMETERS: `'core.hooksPath'='${hooks.replace(/\\/g, '/')}' 'user.name'='Set With C'`,
    GIT_QUARANTINE_PATH: path.join(hooks, 'incoming'),
  };
  const ui = { folders: [dir], inputs: ['Demo', 'DEMO'], answers: ['Create'] };
  await withEnv(vars, async () => {
    assert.deepEqual(await gitSetup(dir), { found: true, signer: 'Synthetic Person <person@example.com>' }, 'the name the user is told');
    await creator(ui, { Service }).run();
  });
  assert.deepEqual([ui.errors, ui.updates], [[], [['agentVault.folder', dir, 1]]]);
  const [by, ...times] = git(dir, 'log', '--format=%an <%ae>%n%at%n%ct').split('\n');
  assert.equal(by, 'Synthetic Person <person@example.com>');
  assert.equal(times.length, 2);
  for (const time of times) assert.ok(Number(time) >= from, time);
  assert.ok(!fs.existsSync(ran), "another repository's hook ran");
});

test('a failure is said with what was made, and the setting is left alone; one that only hits the setting names the folder', async () => {
  class Failing extends VaultService {
    async createProject() {
      throw new Error('a synthetic failure');
    }
  }
  const dir = folder();
  const ui = { folders: [dir], inputs: ['Demo', 'DEMO'], answers: ['Create'] };
  await creator(ui, { Service: Failing }).run();
  assert.deepEqual(ui.updates, []);
  assert.equal(ui.errors[0], `The agent vault could not be created in ${dir}. a synthetic failure What was made is still there: PROTOCOL.md, an empty vault.`);
  const set = { folders: [folder()], inputs: ['Demo', 'DEMO'], answers: ['Create Without History'], failUpdate: true };
  await creator(set).run();
  assert.match(set.errors[0], /^The agent vault is in .+ could not be set to it: a synthetic failure$/);
});

test('the command run again while it asks something does nothing', async () => {
  let open;
  const ui = { inputs: [] };
  const c = creator(ui);
  let dialogs = 0;
  ui.folders = { shift: () => (dialogs++, undefined) };
  open = c.run();
  await c.run();
  await open;
  assert.equal(dialogs, 1);
});
