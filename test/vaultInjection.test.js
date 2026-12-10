// SA-430: when the Claude Code processes SessionsAI starts get the bundled agent vault server, and what is said when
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
        state.warnings.push({ text, modal: !!modal });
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

function setup(settings = {}, modalAnswer) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa430-inject-'));
  const memento = {};
  const state = { settings, warnings: [], modalAnswer };
  const { VaultInjection } = load(state);
  const logs = [];
  const inj = new VaultInjection(
    {
      extensionUri: { fsPath: EXT },
      globalStorageUri: { fsPath: path.join(root, 'storage') },
      globalState: { get: (k) => memento[k], update: async (k, v) => void (memento[k] = v) },
    },
    (l) => logs.push(l),
  );
  const vault = (protocol) => {
    const v = path.join(root, 'vault');
    fs.mkdirSync(path.join(v, 'items'), { recursive: true });
    if (protocol) fs.writeFileSync(path.join(v, 'PROTOCOL.md'), '# Protocol\n');
    return v;
  };
  return { root, inj, state, logs, memento, vault, done: () => fs.rmSync(root, { recursive: true, force: true }) };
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
    assert.deepEqual(entry.args, [path.join(EXT, 'vendor', 'vault', 'mcp-server.cjs')]);
    assert.deepEqual(entry.env, { VAULT_DIR: v, VAULT_GIT: '1', ELECTRON_RUN_AS_NODE: '1' });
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

test('records: a start is remembered for Session details, a status merged into it', () => {
  const t = setup({ 'agentVault.giveToSessions': true });
  try {
    t.inj.record('s1', { version: '0.10.0', sha: 'abc', folder: '/v', at: 5 });
    t.inj.record('s1', { status: 'failed' });
    assert.deepEqual(t.inj.lookup('s1'), { version: '0.10.0', sha: 'abc', folder: '/v', at: 5, status: 'failed' });
    assert.equal(t.inj.lookup('s2'), undefined);
  } finally {
    t.done();
  }
});
