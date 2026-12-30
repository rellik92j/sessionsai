// SA-430, SA-431: when the Claude Code and Copilot CLI processes SessionsAI starts get the bundled agent vault server, and what is said when
// they don't. out/vaultInjection.js against a fake vscode module: settings, warnings and globalState.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');

const EXT = path.join(__dirname, '..');

function fakeVscode(state) {
  return {
    workspace: {
      getConfiguration: () => ({ get: (k, d) => (k in state.settings ? state.settings[k] : d) }),
    },
    window: {
      showWarningMessage: async (text, ...rest) => {
        const modal = typeof rest[0] === 'object' && rest[0]?.modal;
        state.warnings.push({ text, modal: !!modal, detail: rest[0]?.detail, buttons: modal ? rest.slice(1) : rest });
        if (modal && state.modalFails) throw state.modalFails;
        return modal ? state.modalAnswer : undefined;
      },
    },
    commands: { executeCommand: async () => undefined },
  };
}

function load(state) {
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[path.join(EXT, 'out', 'vaultInjection.js')];
    return require(path.join(EXT, 'out', 'vaultInjection.js'));
  } finally {
    Module._load = originalLoad;
  }
}

function setup(settings = {}, modalAnswer, storage = 'storage') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa430-inject-'));
  const memento = {};
  const state = { settings, warnings: [], modalAnswer };
  const { VaultInjection } = load(state);
  const logs = [];
  let saveError;
  const extensionUri = { fsPath: EXT };
  const inj = new VaultInjection(
    {
      extensionUri,
      globalStorageUri: { fsPath: path.join(root, storage) },
      globalState: {
        get: (k) => memento[k],
        update: async (k, v) => {
          if (saveError) throw saveError;
          memento[k] = v;
        },
      },
    },
    (l) => logs.push(l),
  );
  const vault = (protocol) => {
    const v = path.join(root, 'vault');
    fs.mkdirSync(path.join(v, 'items'), { recursive: true });
    if (protocol) fs.writeFileSync(path.join(v, 'PROTOCOL.md'), '# Protocol\n');
    return v;
  };
  const saveFails = (err) => void (saveError = err);
  return { root, inj, state, logs, memento, extensionUri, vault, saveFails, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const flush = () => new Promise((r) => setImmediate(r));

test('off by default: nothing is given and nothing is said, whatever the folder', async () => {
  const t = setup();
  try {
    t.state.settings['agentVault.folder'] = t.vault(true);
    assert.equal(t.inj.inline(), undefined);
    assert.equal(await t.inj.file(), undefined);
    t.state.settings['agentVault.giveToSessions'] = false;
    assert.equal(t.inj.inline(), undefined);
    assert.deepEqual(t.state.warnings, []);
    assert.deepEqual(t.logs, []);
  } finally {
    t.done();
  }
});

test('on, with an agent vault: the inline entry and a content-addressed config file, both the same entry', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    const v = t.vault(true);
    t.state.settings['agentVault.folder'] = v;
    const inline = t.inj.inline();
    const entry = JSON.parse(inline.json).mcpServers['agent-vault'];
    assert.equal(entry.command, process.execPath);
    assert.deepEqual(entry.args, [path.join(EXT, 'dist', 'vaultServerMain.js')]);
    // The vault is in no Git repository, so the server isn't told that its writes are committed (SA-499).
    assert.deepEqual(entry.env, { VAULT_DIR: v, VAULT_GIT: '0', ELECTRON_RUN_AS_NODE: '1' });
    const manifest = JSON.parse(fs.readFileSync(path.join(EXT, 'vendor', 'vault', 'embed-manifest.json'), 'utf8'));
    assert.equal(inline.record.version, manifest.version);
    assert.equal(inline.record.sha, manifest.sha);
    assert.equal(inline.record.folder, v);
    const file = await t.inj.file();
    assert.match(path.basename(file.path), /^agent-vault-[0-9a-f]{12}\.json$/);
    assert.equal(path.dirname(file.path), path.join(t.root, 'storage', 'mcp'));
    assert.equal(fs.readFileSync(file.path, 'utf8'), inline.json);
    assert.equal((await t.inj.file()).path, file.path, 'the same content is the same file');
    // An old config file from another folder is pruned; a recent one is left for the claude that may still read it.
    const old = path.join(t.root, 'storage', 'mcp', 'agent-vault-000000000000.json');
    const recent = path.join(t.root, 'storage', 'mcp', 'agent-vault-111111111111.json');
    const other = path.join(t.root, 'storage', 'mcp', 'notes.json');
    for (const f of [old, recent, other]) fs.writeFileSync(f, '{}');
    const hourAgo = new Date(Date.now() - 3600_000);
    fs.utimesSync(old, hourAgo, hourAgo);
    fs.utimesSync(other, hourAgo, hourAgo);
    await t.inj.file();
    assert.ok(!fs.existsSync(old));
    assert.ok(fs.existsSync(recent));
    assert.ok(fs.existsSync(other), 'only its own files are pruned');
    assert.deepEqual(t.state.warnings, []);
  } finally {
    t.done();
  }
});

test('VAULT_GIT is 1 for a vault in a Git repository: its own, one above it, a worktree, through a link or a drive letter of its own; not one GIT_DIR names', (ctx) => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    const v = t.vault(true);
    t.state.settings['agentVault.folder'] = v;
    const git = () => JSON.parse(t.inj.inline().json).mcpServers['agent-vault'].env.VAULT_GIT;
    assert.equal(git(), '0');
    // A worktree's or a submodule's `.git` is a file.
    fs.writeFileSync(path.join(v, '.git'), 'gitdir: elsewhere');
    assert.equal(git(), '1');
    fs.rmSync(path.join(v, '.git'));
    assert.equal(git(), '0');
    const repo = path.join(t.root, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.cpSync(v, path.join(repo, 'docs', 'vault'), { recursive: true });
    t.state.settings['agentVault.folder'] = path.join(repo, 'docs', 'vault');
    assert.equal(git(), '1');
    // Git goes by the folder a link leads to. A junction on Windows, which needs no rights.
    const link = path.join(t.root, 'link');
    fs.symlinkSync(path.join(repo, 'docs', 'vault'), link, 'junction');
    t.state.settings['agentVault.folder'] = link;
    assert.equal(git(), '1');
    // A `subst` drive onto the vault: only `realpathSync.native` says where it leads, so its answer is given here.
    t.state.settings['agentVault.folder'] = v;
    assert.equal(git(), '0');
    const native = ctx.mock.method(fs.realpathSync, 'native', () => path.join(repo, 'docs', 'vault'));
    assert.equal(git(), '1');
    native.mock.restore();
    assert.equal(git(), '0');
    // The server's Git never sees GIT_DIR (SA-554), so its writes are not committed there.
    process.env.GIT_DIR = path.join(repo, '.git');
    assert.equal(git(), '0');
  } finally {
    delete process.env.GIT_DIR;
    t.done();
  }
});

test('not a vault: nothing is given, the reason is said once per window and logged at every start', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    const v = path.join(t.root, 'plain');
    fs.mkdirSync(v);
    t.state.settings['agentVault.folder'] = v;
    assert.equal(t.inj.inline(), undefined);
    assert.equal(t.inj.inline(), undefined);
    assert.equal(await t.inj.file(), undefined);
    assert.equal(t.state.warnings.length, 1);
    assert.match(t.state.warnings[0].text, /is not a vault: it has no items folder/);
    assert.equal(t.logs.length, 3);
    // Empty and missing folders are said too, each once.
    t.state.settings['agentVault.folder'] = '';
    t.inj.inline();
    t.state.settings['agentVault.folder'] = path.join(t.root, 'gone');
    t.inj.inline();
    t.inj.inline();
    assert.equal(t.state.warnings.length, 3);
    assert.match(t.state.warnings[1].text, /folder setting \(claudeSessions.agentVault.folder\) is empty/);
    assert.match(t.state.warnings[2].text, /does not exist/);
  } finally {
    t.done();
  }
});

test('a vault with no PROTOCOL.md: asked once in a modal; Cancel gives nothing, Use It is remembered for the folder', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    const v = t.vault(false);
    t.state.settings['agentVault.folder'] = v;
    // Chat here does not wait for the answer: this process gets nothing.
    assert.equal(t.inj.inline(), undefined);
    await flush();
    assert.equal(t.state.warnings.length, 1);
    assert.equal(t.state.warnings[0].modal, true);
    assert.match(t.state.warnings[0].text, /no PROTOCOL\.md, so it may be your personal vault\. Give it to sessions anyway\?/);
    // Cancelled: not asked again in this window, and nothing is given.
    assert.equal(await t.inj.file(), undefined);
    assert.equal(t.inj.inline(), undefined);
    assert.equal(t.state.warnings.length, 1);
  } finally {
    t.done();
  }
  const u = setup({ 'agentVault.giveToSessions': true }, 'Use It');
  try {
    const v = u.vault(false);
    u.state.settings['agentVault.folder'] = v;
    // A terminal command waits for the answer.
    const file = await u.inj.file();
    assert.ok(file);
    assert.equal(u.state.warnings.length, 1);
    assert.ok(u.inj.inline(), 'remembered: given from now on');
    assert.equal(u.state.warnings.length, 1, 'and not asked again');
  } finally {
    u.done();
  }
});

test('records: a start is remembered for Session details, a status merged into it', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    t.inj.record('s1', { version: '0.10.0', sha: 'abc', folder: '/v', at: 5 });
    const written = t.inj.record('s1', { status: 'failed' });
    // Seen at once in this window, before the file is written.
    assert.deepEqual(t.inj.lookup('s1'), { version: '0.10.0', sha: 'abc', folder: '/v', at: 5, status: 'failed' });
    assert.equal(t.inj.lookup('s2'), undefined);
    // A status for a session never recorded is dropped.
    await t.inj.record('s2', { status: 'connected' });
    assert.equal(t.inj.lookup('s2'), undefined);
    await written;
    const file = path.join(t.root, 'storage', 'agent-vault-sessions', 's1.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: '0.10.0', sha: 'abc', folder: '/v', at: 5, status: 'failed' });
  } finally {
    t.done();
  }
});

// SA-645: VS Code gives the first button the keyboard, so a Space or Enter on its way presses it.
test('the personal-vault question: Not Now is first, gives nothing, and the next start asks again', async () => {
  const t = setup({ 'agentVault.giveToSessions': true }, 'Not Now');
  try {
    t.state.settings['agentVault.folder'] = t.vault(false);
    const asked = () => t.state.warnings.length;
    // Two starts while the question is open share it.
    assert.deepEqual(await Promise.all([t.inj.file(), t.inj.file()]), [undefined, undefined]);
    assert.equal(asked(), 1);
    assert.deepEqual(t.state.warnings[0].buttons, ['Not Now', 'Use It']);
    assert.match(t.state.warnings[0].detail, /Not Now asks again .* Cancel .* until this window is reloaded\./);
    assert.deepEqual(t.memento, {}, 'nothing is remembered');
    assert.ok(t.inj.fileFolder(), 'a later start may still get it');
    // Chat here asks again too.
    assert.equal(t.inj.inline(), undefined);
    await flush();
    assert.equal(asked(), 2);
    // Use It at a later start gives it, for good.
    t.state.modalAnswer = 'Use It';
    assert.ok(await t.inj.file());
    assert.equal(asked(), 3);
    assert.ok(t.inj.inline());
    assert.equal(asked(), 3);
  } finally {
    t.done();
  }
});

test('a changed setting asks only when the folder or giveToSessions has another value (SA-648)', async () => {
  const GIVE = 'agentVault.giveToSessions';
  const FOLDER = 'agentVault.folder';
  const t = setup({ [GIVE]: true }, 'Not Now');
  try {
    const { settings, warnings } = t.state;
    const v = t.vault(false);
    const change = async (key, value) => {
      const before = warnings.length;
      settings[key] = value;
      t.inj.settingsChanged();
      await flush();
      return warnings.length - before;
    };
    assert.equal(await change(FOLDER, v), 1, 'a folder is set');
    assert.equal(await change('agentVault.commentAuthor', 'sam'), 0, 'another setting');
    assert.equal(await change(FOLDER, v), 0, 'the same folder again');
    assert.equal(await change(FOLDER, ` ${v}${path.sep}`), 0, 'the same folder written another way');
    assert.equal(await change(GIVE, true), 0, 'the same switch again');
    assert.equal(await change(GIVE, false), 0, 'off: nothing to ask');
    assert.equal(await change(GIVE, true), 1, 'off and on');
    // Another folder, and back.
    const other = path.join(t.root, 'other');
    fs.mkdirSync(path.join(other, 'items'), { recursive: true });
    assert.equal(await change(FOLDER, other), 1);
    assert.equal(await change(FOLDER, v), 1);
    // Cancel holds for the window, whatever changes.
    t.state.modalAnswer = undefined;
    assert.equal(await change(FOLDER, other), 1);
    assert.equal(await change(GIVE, false), 0);
    assert.equal(await change(GIVE, true), 0);
  } finally {
    t.done();
  }
  // What is set when the window opens has not changed: the first start asks, not an unrelated setting.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa648-'));
  try {
    fs.mkdirSync(path.join(root, 'items'));
    const u = setup({ [GIVE]: true, [FOLDER]: root }, 'Not Now');
    try {
      u.inj.settingsChanged();
      await flush();
      assert.deepEqual([u.state.warnings, u.logs], [[], []]);
      assert.equal(await u.inj.file(), undefined);
      assert.equal(u.state.warnings.length, 1);
    } finally {
      u.done();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a personal-vault question that fails: that start gets nothing, it is logged, and the next one asks again (SA-648)', async () => {
  const t = setup({ 'agentVault.giveToSessions': true }, 'Use It');
  try {
    t.state.settings['agentVault.folder'] = t.vault(false);
    const failures = () => t.logs.filter((l) => /question whether to give .* failed, .* goes on without the server, .* asks again: no window$/.test(l)).length;
    t.state.modalFails = new Error('no window');
    // Two terminal starts share the failed question; both go on.
    assert.deepEqual(await Promise.all([t.inj.file(), t.inj.file()]), [undefined, undefined]);
    assert.deepEqual([t.state.warnings.length, failures()], [1, 1]);
    // Chat here, which waits for no answer, asks again and leaves no unhandled rejection.
    assert.equal(t.inj.inline(), undefined);
    await flush();
    assert.deepEqual([t.state.warnings.length, failures()], [2, 2]);
    assert.deepEqual(t.memento, {});
    assert.ok(t.inj.fileFolder(), 'a later start may still get it');
    t.state.modalFails = undefined;
    assert.ok(await t.inj.file());
    assert.equal(t.state.warnings.length, 3);
  } finally {
    t.done();
  }
});

test('Use It that cannot be saved still holds for the start that asked, and the next one asks again (SA-648)', async () => {
  const t = setup({ 'agentVault.giveToSessions': true }, 'Use It');
  try {
    t.state.settings['agentVault.folder'] = t.vault(false);
    t.saveFails(new Error('disk full'));
    assert.ok(await t.inj.file());
    assert.match(t.logs.join('\n'), /Use It for .* could not be saved, so it may be asked again: disk full/);
    t.saveFails(undefined);
    assert.ok(await t.inj.file());
    assert.equal(t.state.warnings.length, 2);
    assert.ok(t.inj.inline());
    assert.equal(t.state.warnings.length, 2);
  } finally {
    t.done();
  }
});

// SA-447: a keep-warm ping nobody is watching never opens the modal or a warning.
test('a quiet start (keep-warm) never asks or warns: it gets only what an earlier start allowed, and logs otherwise', async () => {
  const t = setup({ 'agentVault.giveToSessions': true }, 'Use It');
  try {
    // A vault with no PROTOCOL.md nobody has confirmed: no modal, nothing given, a line in the log.
    const v = t.vault(false);
    t.state.settings['agentVault.folder'] = v;
    assert.equal(t.inj.inline({ quiet: true }), undefined);
    await flush();
    assert.deepEqual(t.state.warnings, []);
    assert.equal(t.logs.length, 1);
    assert.match(t.logs[0], /not given to this process until .* is confirmed/);
    // Not a vault, empty, missing: logged, never a warning, and a later interactive start still says it once.
    for (const folder of [path.join(t.root, 'gone'), '']) {
      t.state.settings['agentVault.folder'] = folder;
      assert.equal(t.inj.inline({ quiet: true }), undefined);
    }
    assert.deepEqual(t.state.warnings, []);
    assert.equal(t.logs.length, 3);
    assert.equal(t.inj.inline(), undefined);
    assert.equal(t.state.warnings.length, 1, 'the quiet start did not use up the warning');
    // An interactive start confirms the folder (Use It); from then on a quiet start gets it, still without a word.
    t.state.settings['agentVault.folder'] = v;
    assert.ok(await t.inj.file());
    assert.equal(t.state.warnings.length, 2);
    const quiet = t.inj.inline({ quiet: true });
    assert.ok(quiet);
    assert.equal(JSON.parse(quiet.json).mcpServers['agent-vault'].env.VAULT_DIR, v);
    assert.equal(t.state.warnings.length, 2);
  } finally {
    t.done();
  }
  // An agent vault (PROTOCOL.md present) needs no question, so a quiet start gets it straight away.
  const u = setup({ 'agentVault.giveToSessions': true });
  try {
    u.state.settings['agentVault.folder'] = u.vault(true);
    assert.ok(u.inj.inline({ quiet: true }));
    assert.deepEqual(u.state.warnings, []);
  } finally {
    u.done();
  }
});

// SA-447: two windows share globalStorage, but each writes globalState whole, so one list lost records.
test('records: two windows recording at the same time keep both, and each sees the other', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    // A second window: the same global storage, its own VaultInjection.
    const { VaultInjection } = load(t.state);
    const shared = { get: (k) => t.memento[k], update: async (k, v) => void (t.memento[k] = v) };
    const ctx = { extensionUri: { fsPath: EXT }, globalStorageUri: { fsPath: path.join(t.root, 'storage') }, globalState: shared };
    const a = new VaultInjection(ctx, () => undefined);
    const b = new VaultInjection(ctx, () => undefined);
    // Interleaved: each window records before the other's write has landed.
    const writes = [
      a.record('aaaa-1', { version: '0.10.0', folder: '/v', at: 1 }),
      b.record('bbbb-2', { version: '0.10.0', folder: '/v', at: 2 }),
      a.record('aaaa-1', { status: 'connected' }),
      b.record('bbbb-2', { status: 'failed' }),
    ];
    await Promise.all(writes);
    // A third window, started after both, reads both records.
    const c = new VaultInjection(ctx, () => undefined);
    assert.deepEqual(c.lookup('aaaa-1'), { version: '0.10.0', folder: '/v', at: 1, status: 'connected' });
    assert.deepEqual(c.lookup('bbbb-2'), { version: '0.10.0', folder: '/v', at: 2, status: 'failed' });
    // And each window sees the other's.
    assert.equal(a.lookup('bbbb-2')?.status, 'failed');
    assert.equal(b.lookup('aaaa-1')?.status, 'connected');
    // Nothing goes to the one globalState list any more.
    assert.equal(t.memento['agentVault.sessions'], undefined);
    // A record SA-430 left in that list is still read.
    t.memento['agentVault.sessions'] = { old: { version: '0.9.0', folder: '/w', at: 0 } };
    assert.equal(c.lookup('old')?.version, '0.9.0');
    // An id that is not a plain name is kept in memory only, never used as a file name.
    await a.record('../x', { version: '0.10.0', folder: '/v', at: 3 });
    assert.equal(a.lookup('../x')?.at, 3);
    assert.deepEqual(fs.readdirSync(path.join(t.root, 'storage', 'agent-vault-sessions')).sort(), ['aaaa-1.json', 'bbbb-2.json']);
  } finally {
    t.done();
  }
});

// SA-431: Copilot CLI's Chat here starts its process at once and reads the config from a file.
test('fileNow: the same content-addressed file as file(), written at once; nothing while off or before the question is answered', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    t.state.settings['agentVault.folder'] = t.vault(true);
    const now = t.inj.fileNow();
    assert.ok(now, 'written synchronously');
    assert.ok(fs.existsSync(now.path));
    assert.equal(fs.readFileSync(now.path, 'utf8'), t.inj.inline().json);
    assert.equal((await t.inj.file()).path, now.path, 'file() names the same file');
    assert.equal(t.inj.fileNow().path, now.path, 'and writing it again keeps it');
    assert.equal(now.record.folder, t.state.settings['agentVault.folder']);
    t.state.settings['agentVault.giveToSessions'] = false;
    assert.equal(t.inj.fileNow(), undefined);
    assert.deepEqual(t.state.warnings, []);
  } finally {
    t.done();
  }
  const u = setup({ 'agentVault.giveToSessions': true });
  try {
    u.state.settings['agentVault.folder'] = u.vault(false);
    // Like inline(): a vault with no PROTOCOL.md gets nothing this time, and the question is asked meanwhile.
    assert.equal(u.inj.fileNow(), undefined);
    await flush();
    assert.equal(u.state.warnings.length, 1);
    assert.equal(u.state.warnings[0].modal, true);
    assert.match(u.state.warnings[0].text, /Give it to sessions anyway\?/);
  } finally {
    u.done();
  }
});

// SA-523: Copilot CLI's sessions are pointed at the vault's rules by an instructions file SessionsAI writes.
test('copilotEnv: the instructions folder after the own value, with a file that points at vault_get_protocol; only for a vault with rules', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    const NAME = 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS';
    const v = t.vault(true);
    t.state.settings['agentVault.folder'] = v;
    const dir = path.join(t.root, 'storage', 'copilot-instructions');
    const file = path.join(dir, '.github', 'instructions', 'agent-vault.instructions.md');
    const given = t.inj.fileNow();
    assert.equal(fs.existsSync(dir), false, 'nothing is written for a process that is not a Copilot CLI');
    assert.deepEqual(t.inj.copilotEnv(given, undefined), { [NAME]: dir });
    assert.deepEqual(t.inj.copilotEnv(given, '/mine,/more'), { [NAME]: `/mine,/more,${dir}` });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['agent-vault.instructions.md']);

    // It applies to every session, is conditional on the tools, and points at the rules without holding or naming them.
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /^---\napplyTo: '\*\*'\n---\nIf you have the agent-vault tools /);
    // By the start of the name: a personal vault server's tools have `vault_` in their names too.
    assert.ok(text.includes('(their names start with agent-vault-)') && text.includes("the agent-vault server's vault_get_protocol tool"), text);
    assert.ok(!text.includes(v) && text.length < 600, text);

    // Left alone while it is as it should be, and put right when it is not (another version's text, say).
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(file, old, old);
    const at = fs.statSync(file).mtimeMs;
    t.inj.copilotEnv(given, undefined);
    assert.equal(fs.statSync(file).mtimeMs, at);
    fs.writeFileSync(file, 'other');
    t.inj.copilotEnv(given, undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.deepEqual(t.logs, []);

    // A file that can't be written: said in the log, and the process still gets the server.
    fs.rmSync(dir, { recursive: true });
    fs.writeFileSync(dir, 'in the way');
    assert.equal(t.inj.copilotEnv(given, '/mine'), undefined);
    assert.equal(t.logs.length, 1);
    assert.match(t.logs[0], /not told of the vault's PROTOCOL\.md\. Its instructions file could not be written/);
    fs.rmSync(dir);

    // A vault with no PROTOCOL.md that the user chose Use It for gets the server and no word of rules.
    fs.rmSync(path.join(v, 'PROTOCOL.md'));
    t.state.modalAnswer = 'Use It';
    const personal = await t.inj.file();
    assert.ok(personal, 'given the server');
    assert.equal(t.inj.copilotEnv(personal, '/mine'), undefined);
    assert.equal(fs.existsSync(dir), false);
    assert.deepEqual(t.logs.length, 1, 'nothing to say about it');
  } finally {
    t.done();
  }
  // A storage path with a comma would be read as two folders.
  const c = setup({ 'agentVault.giveToSessions': true }, undefined, 'stor,age');
  try {
    c.state.settings['agentVault.folder'] = c.vault(true);
    const given = c.inj.fileNow();
    assert.ok(given);
    assert.equal(c.inj.copilotEnv(given, '/mine'), undefined);
    assert.match(c.logs.at(-1), /has a comma, which separates folders in COPILOT_CUSTOM_INSTRUCTIONS_DIRS/);
    assert.deepEqual(c.state.warnings, [], 'logged only');
  } finally {
    c.done();
  }
});

test('fileFolder: the folder of the file a start may get, with nothing asked, said or written; none when it gets none (SA-535)', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    const { settings } = t.state;
    settings['agentVault.folder'] = path.join(t.root, 'gone');
    assert.equal(t.inj.fileFolder(), undefined, 'not a vault');
    settings['agentVault.folder'] = t.vault(false);
    const dir = path.join(t.root, 'storage', 'mcp');
    assert.equal(t.inj.fileFolder(), dir, 'it may, once the question is answered');
    assert.deepEqual([t.state.warnings, t.logs, fs.existsSync(dir)], [[], [], false]);
    assert.equal(await t.inj.file(), undefined);
    assert.equal(t.inj.fileFolder(), undefined, 'answered no');
    // Use It in another window, which VS Code passes on: a start here gets the server again.
    t.memento['agentVault.personalOk'] = [process.platform === 'win32' ? settings['agentVault.folder'].toLowerCase() : settings['agentVault.folder']];
    assert.equal(path.dirname((await t.inj.file()).path), dir);
    assert.equal(t.inj.fileFolder(), dir, 'answered no here, then Use It in another window');
    settings['agentVault.folder'] = t.vault(true);
    assert.equal(path.dirname((await t.inj.file()).path), t.inj.fileFolder());
    // A damaged install, with either of the two files the server needs missing.
    const files = ['vendor/vault/mcp-server.cjs', 'dist/vaultServerMain.js'];
    for (const [i, only] of files.entries()) {
      const ext = path.join(t.root, `ext${i}`);
      fs.mkdirSync(path.dirname(path.join(ext, only)), { recursive: true });
      fs.writeFileSync(path.join(ext, only), '');
      t.extensionUri.fsPath = ext;
      assert.equal(t.inj.fileFolder(), undefined, `only ${only} is there`);
      assert.equal(await t.inj.file(), undefined);
    }
    t.extensionUri.fsPath = EXT;
    settings['agentVault.giveToSessions'] = false;
    assert.equal(t.inj.fileFolder(), undefined, 'off');
  } finally {
    t.done();
  }
});

test('the warnings name no single tool, and an unsafe config path is said once', async () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    t.state.settings['agentVault.folder'] = path.join(t.root, 'gone');
    t.inj.fileNow();
    assert.match(t.state.warnings[0].text, /^SessionsAI did not give its sessions the agent vault server\. .*does not exist/);
    t.inj.unsafePath('C:\\a&b\\agent-vault-000000000000.json', '&');
    t.inj.unsafePath('C:\\a&b\\agent-vault-000000000000.json', '&');
    assert.equal(t.state.warnings.length, 2);
    assert.match(t.state.warnings[1].text, /has "&", which a shell could act on, so it is not put on a command line\./);
  } finally {
    t.done();
  }
});
