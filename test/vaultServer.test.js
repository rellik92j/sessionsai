const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  AGENT_VAULT_SERVER,
  agentVaultEntry,
  agentVaultStatus,
  copilotAgentVaultStatus,
  copilotInstructionsDirs,
  copilotMcpConfigArgs,
  copilotMcpConfigTyped,
  copilotResumeLineWithConfig,
  embedVersionLabel,
  isMcpConfigFileName,
  mcpConfigArgs,
  mcpConfigFileName,
  mcpConfigJson,
  readEmbedVersion,
  resumeLineWithConfig,
  terminalInstructionsDirs,
  vaultFolderProblem,
  vaultFolderState,
  VAULT_RECORDS_MAX,
  withEnv,
  withVaultRecord,
} = require('../out/vaultServer');
const { claudeNewSessionArgs, claudeResumeArgs, claudeStartArgs } = require('../out/agents');
const { copilotChatArgs, copilotTerminalArgs } = require('../out/copilotChat');
const Module = require('module');

/** out/transcriptPanel.js, loaded against a stand-in for the vscode module that it only needs at load time. */
function loadPanel() {
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  try {
    return require(path.join(__dirname, '..', 'out', 'transcriptPanel.js'));
  } finally {
    Module._load = originalLoad;
  }
}
const { renderSideSections, vaultServerRow } = loadPanel();

const probe = {
  isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(),
  isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
};

const ENTRY = { execPath: '/opt/vscode/code', serverPath: '/ext/dist/vaultServerMain.js', vaultDir: '/vaults/agent', history: true };

test('the agent-vault entry: VS Code as Node, the bundled server, and every variable the server needs', () => {
  assert.equal(AGENT_VAULT_SERVER, 'agent-vault');
  const entry = agentVaultEntry(ENTRY);
  assert.deepEqual(entry, {
    type: 'stdio',
    command: '/opt/vscode/code',
    args: ['/ext/dist/vaultServerMain.js'],
    env: { VAULT_DIR: '/vaults/agent', VAULT_GIT: '1', ELECTRON_RUN_AS_NODE: '1' },
  });
  // No repository to commit to: said outright, so a VAULT_GIT in the user's own environment never decides.
  assert.equal(agentVaultEntry({ ...ENTRY, history: false }).env.VAULT_GIT, '0');
  const config = JSON.parse(mcpConfigJson(entry));
  assert.deepEqual(Object.keys(config), ['mcpServers']);
  assert.deepEqual(Object.keys(config.mcpServers), ['agent-vault'], 'one server, named so the tools stay mcp__agent-vault__*');
  assert.deepEqual(config.mcpServers['agent-vault'], entry);
});

test('--mcp-config goes first in every terminal command line, never just before a positional, and never strict', () => {
  const lead = mcpConfigArgs('/storage/mcp/agent-vault-0123456789ab.json');
  assert.deepEqual(lead, ['--mcp-config', '/storage/mcp/agent-vault-0123456789ab.json']);
  const lines = [
    claudeStartArgs({ model: 'opus' }, lead, 'id-new'),
    claudeStartArgs({}, lead),
    claudeNewSessionArgs({ agent: 'a' }, 'Continued: X', 'the handoff', lead, 'id-new'),
    claudeNewSessionArgs({}, 'N', 'p', lead),
    claudeResumeArgs('id-1', { model: 'haiku' }, 'next message', lead),
    claudeResumeArgs('id-1', {}, undefined, lead),
  ];
  for (const args of lines) {
    assert.deepEqual(args.slice(0, 2), lead, JSON.stringify(args));
    // `--mcp-config <configs...>` is variadic: what follows its value must be an option.
    assert.match(args[2] ?? '--end', /^--/, JSON.stringify(args));
    assert.ok(!args.includes('--strict-mcp-config'));
  }
  assert.deepEqual(claudeStartArgs({ model: 'opus' }, lead, 'id-new'), [...lead, '--session-id', 'id-new', '--model', 'opus']);
  assert.deepEqual(claudeNewSessionArgs({}, 'N', 'a p', lead, 'id-new'), [...lead, '--session-id', 'id-new', '--name', 'N', 'a p']);
  assert.deepEqual(claudeResumeArgs('id-1', {}, 'a m', lead), [...lead, '--resume', 'id-1', 'a m']);
  // Without a server the lines are as before.
  assert.deepEqual(claudeStartArgs({}), []);
  assert.deepEqual(claudeNewSessionArgs({}, 'N', 'a p'), ['--name', 'N', 'a p']);
  assert.deepEqual(claudeResumeArgs('id-1', {}), ['--resume', 'id-1']);
});

test('Resume types --mcp-config with the quoted file before --resume', () => {
  assert.equal(
    resumeLineWithConfig('claude', { mcpConfig: 'C:\\Users\\u\\AppData\\mcp\\agent-vault-0123456789ab.json' }, 'id-1'),
    'claude --mcp-config "C:\\Users\\u\\AppData\\mcp\\agent-vault-0123456789ab.json" --resume id-1',
  );
  // With a worker's repo settings (SA-604), with and without the server.
  assert.equal(resumeLineWithConfig('claude', { mcpConfig: '/s/v.json', settings: '/s/a b.json' }, 'id-1'), 'claude --mcp-config "/s/v.json" --settings "/s/a b.json" --resume id-1');
  assert.equal(resumeLineWithConfig('claude', { settings: '/s/a b.json' }, 'id-1'), 'claude --settings "/s/a b.json" --resume id-1');
});

// SA-431: Copilot CLI takes the same file through --additional-mcp-config @<file>.
test('Copilot CLI: --additional-mcp-config @<file> first, quoted only through a shell, and always quoted when typed', () => {
  const file = 'C:\\Users\\a b\\AppData\\mcp\\agent-vault-0123456789ab.json';
  assert.deepEqual(copilotMcpConfigArgs(file), ['--additional-mcp-config', `@${file}`]);
  assert.deepEqual(copilotMcpConfigArgs(file, { quoted: false }), ['--additional-mcp-config', `@${file}`]);
  assert.deepEqual(copilotMcpConfigArgs(file, { quoted: true }), ['--additional-mcp-config', `"@${file}"`]);
  // PowerShell splats a bare @word, so a typed line quotes it.
  assert.equal(copilotMcpConfigTyped(file), `--additional-mcp-config "@${file}"`);
  assert.equal(copilotResumeLineWithConfig('copilot', file, 'id-1'), `copilot --additional-mcp-config "@${file}" --resume id-1`);
  // The flag goes first on the per-message and the runtime lines, never just before a variadic flag's values.
  const perMessage = [...copilotMcpConfigArgs(file), ...copilotChatArgs('id-1', 'edits', 'gpt-x', 'high')];
  assert.deepEqual(perMessage.slice(0, 2), copilotMcpConfigArgs(file));
  assert.match(perMessage[2], /^--/);
  assert.deepEqual([...copilotMcpConfigArgs(file), ...copilotTerminalArgs('id-1', 'gpt-x')], ['--additional-mcp-config', `@${file}`, '--resume', 'id-1', '--model', 'gpt-x']);
  // No flag that would drop the user's other servers.
  assert.ok(!perMessage.some((a) => /disable-mcp|strict/.test(a)));
});

// SA-523: Copilot CLI hears of the vault's rules from an instructions folder, named in a variable the user may set too.
test("Copilot CLI's instructions folders: the user's own value first and unchanged, ours once, and none with a comma in it", () => {
  const dir = 'C:\\Users\\a b\\storage\\copilot-instructions';
  assert.equal(copilotInstructionsDirs(undefined, dir), dir);
  assert.equal(copilotInstructionsDirs('  ', dir), dir);
  assert.equal(copilotInstructionsDirs('D:\\mine, D:\\more', dir), `D:\\mine, D:\\more,${dir}`);
  // VS Code started from one of the terminals given the variable.
  assert.equal(copilotInstructionsDirs(`D:\\mine, ${dir}`, dir), `D:\\mine, ${dir}`);
  // Only the whole folder counts as there.
  assert.equal(copilotInstructionsDirs(`${dir}-old`, dir), `${dir}-old,${dir}`);
  assert.equal(copilotInstructionsDirs('D:\\mine', 'C:\\a,b\\copilot-instructions'), undefined);
});

test("a terminal's own COPILOT_CUSTOM_INSTRUCTIONS_DIRS: the terminal setting's, else VS Code's", () => {
  const NAME = 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS';
  const env = { PATH: 'p', [NAME]: '/from-env' };
  for (const none of [undefined, null, {}, { OTHER: 'x' }, 'x']) assert.equal(terminalInstructionsDirs(none, env, 'linux'), '/from-env');
  assert.equal(terminalInstructionsDirs({ [NAME]: '${env:HOME}/mine' }, env, 'linux'), '${env:HOME}/mine', 'VS Code fills it in');
  assert.equal(terminalInstructionsDirs({ [NAME]: null }, env, 'linux'), undefined, 'null takes the variable away');
  assert.equal(terminalInstructionsDirs({}, {}, 'linux'), undefined);
  // Case only matters off Windows.
  const lower = NAME.toLowerCase();
  assert.equal(terminalInstructionsDirs({ [lower]: '/mine' }, env, 'win32'), '/mine');
  assert.equal(terminalInstructionsDirs({ [lower]: '/mine' }, env, 'linux'), '/from-env');
  assert.equal(terminalInstructionsDirs({}, { [lower]: '/low' }, 'win32'), '/low');
});

test('withEnv sets a variable over the inherited one, whatever its case on Windows, and changes nothing it was given', () => {
  const base = { Path: 'p', Copilot_Dirs: 'old', COPILOT_dirs: 'older' };
  assert.deepEqual(withEnv(base, { COPILOT_DIRS: 'new' }, 'win32'), { Path: 'p', COPILOT_DIRS: 'new' });
  assert.deepEqual(withEnv(base, { COPILOT_DIRS: 'new' }, 'linux'), { ...base, COPILOT_DIRS: 'new' });
  assert.deepEqual(base, { Path: 'p', Copilot_Dirs: 'old', COPILOT_dirs: 'older' });
});

test("Copilot CLI's server status records: agent-vault's status, and nothing for other servers or shapes", () => {
  const records = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'copilot-mcp-status', 'records.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    records.map((r) => copilotAgentVaultStatus(r)),
    ['pending', 'connected', undefined, undefined, 'failed', undefined, undefined],
  );
  for (const odd of [undefined, null, 'x', 3, [], { type: 'session.mcp_server_status_changed' }, { type: 'other', data: { serverName: 'agent-vault', status: 'connected' } }]) {
    assert.equal(copilotAgentVaultStatus(odd), undefined, JSON.stringify(odd));
  }
});

test('the vault folder check: empty, relative, missing, a file, no items folder, no PROTOCOL.md, an agent vault', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa430-folder-'));
  try {
    assert.equal(vaultFolderState(undefined, probe), 'empty');
    assert.equal(vaultFolderState('   ', probe), 'empty');
    assert.equal(vaultFolderState('vaults/agent', probe), 'not-absolute');
    assert.equal(vaultFolderState(path.join(root, 'nope'), probe), 'missing');
    fs.writeFileSync(path.join(root, 'file.txt'), 'x');
    assert.equal(vaultFolderState(path.join(root, 'file.txt'), probe), 'missing');
    const v = path.join(root, 'vault');
    fs.mkdirSync(v);
    assert.equal(vaultFolderState(v, probe), 'not-a-vault');
    fs.writeFileSync(path.join(v, 'items'), 'not a folder');
    assert.equal(vaultFolderState(v, probe), 'not-a-vault', 'the server makes files in items/, so a file there is no vault');
    fs.rmSync(path.join(v, 'items'));
    fs.mkdirSync(path.join(v, 'items'));
    assert.equal(vaultFolderState(v, probe), 'no-protocol');
    assert.equal(vaultFolderState(` ${v} `, probe), 'no-protocol', 'trimmed');
    fs.writeFileSync(path.join(v, 'PROTOCOL.md'), '# Protocol\n');
    assert.equal(vaultFolderState(v, probe), 'ok');
    for (const s of ['empty', 'not-absolute', 'missing', 'not-a-vault', 'no-protocol']) {
      assert.ok(vaultFolderProblem(s, v), s);
    }
    assert.match(vaultFolderProblem('no-protocol', v), /may be your personal vault/);
    assert.equal(vaultFolderProblem('ok', v), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a vault the bundled host makes passes the check as Vault.open would, and is told apart until PROTOCOL.md is there', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa430-bundled-'));
  try {
    const { VaultService } = require('../vendor/vault/host.cjs');
    const svc = new VaultService();
    const v = path.join(root, 'vault');
    await svc.init(v);
    await svc.stopWatching();
    assert.equal(vaultFolderState(v, probe), 'no-protocol', 'a vault made by init has no PROTOCOL.md: the personal vault looks like this');
    fs.writeFileSync(path.join(v, 'PROTOCOL.md'), '# Protocol\n');
    assert.equal(vaultFolderState(v, probe), 'ok');
    // A folder the check refuses is one the bundled code refuses to open too.
    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    assert.equal(vaultFolderState(empty, probe), 'not-a-vault');
    const other = new VaultService();
    await assert.rejects(() => other.open(empty), /No vault found/);
    await other.stopWatching();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the server version and build come from embed-manifest.json; unknown fields are ignored', () => {
  assert.deepEqual(readEmbedVersion(JSON.stringify({ manifestVersion: 1, version: '0.10.0', sha: 'ad60785b6d2f', dirty: false, extra: { a: 1 } })), {
    version: '0.10.0',
    sha: 'ad60785b6d2f',
  });
  assert.deepEqual(readEmbedVersion(JSON.stringify({ version: '0.10.0', sha: null })), { version: '0.10.0' });
  assert.equal(readEmbedVersion('not json'), undefined);
  assert.equal(readEmbedVersion(JSON.stringify({ sha: 'abc' })), undefined);
  assert.equal(embedVersionLabel({ version: '0.10.0', sha: 'ad60785b6d2fb4abe9fe' }), '0.10.0 (ad60785)');
  assert.equal(embedVersionLabel({ version: '0.10.0' }), '0.10.0');
  // The committed manifest has both.
  const committed = readEmbedVersion(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'vault', 'embed-manifest.json'), 'utf8'));
  assert.ok(committed?.version && committed.sha);
});

test('the terminal config file is named by its content', () => {
  const a = mcpConfigJson(agentVaultEntry(ENTRY));
  const b = mcpConfigJson(agentVaultEntry({ ...ENTRY, vaultDir: '/vaults/other' }));
  assert.match(mcpConfigFileName(a), /^agent-vault-[0-9a-f]{12}\.json$/);
  assert.equal(mcpConfigFileName(a), mcpConfigFileName(a));
  assert.notEqual(mcpConfigFileName(a), mcpConfigFileName(b));
  assert.ok(isMcpConfigFileName(mcpConfigFileName(a)));
  assert.ok(!isMcpConfigFileName('settings.json'));
  assert.ok(!isMcpConfigFileName('agent-vault-0123456789ab.json.tmp'));
});

test('session records: set, merged, and capped to the newest', () => {
  const rec = { version: '0.10.0', sha: 'ad60785', folder: '/vaults/agent', at: 1000 };
  let all = withVaultRecord(undefined, 's1', rec);
  assert.deepEqual(all, { s1: rec });
  all = withVaultRecord(all, 's1', { status: 'failed' });
  assert.deepEqual(all.s1, { ...rec, status: 'failed' });
  all = withVaultRecord(all, 's1', { ...rec, at: 2000, status: undefined });
  assert.equal(all.s1.status, undefined, 'a new start clears the old status');
  assert.deepEqual(withVaultRecord(all, 'never', { status: 'connected' }), all, 'a status alone records nothing');
  let many;
  for (let i = 0; i < 5; i++) {
    many = withVaultRecord(many, `s${i}`, { ...rec, at: i }, 3);
  }
  assert.deepEqual(Object.keys(many).sort(), ['s2', 's3', 's4']);
  assert.equal(VAULT_RECORDS_MAX, 500);
});

test("init's mcp_servers: the agent-vault status, and nothing for other shapes", () => {
  assert.equal(agentVaultStatus([{ name: 'other', status: 'failed' }, { name: 'agent-vault', status: 'connected', source: 'dynamic' }]), 'connected');
  assert.equal(agentVaultStatus([{ name: 'agent-vault', status: 'failed' }]), 'failed');
  assert.equal(agentVaultStatus([{ name: 'other', status: 'connected' }]), undefined);
  assert.equal(agentVaultStatus(undefined), undefined);
  assert.equal(agentVaultStatus('agent-vault'), undefined);
  assert.equal(agentVaultStatus([null, 3, { name: 'agent-vault' }]), undefined);
});

test("Session details' Agent vault row names the version and build, the folder, and a status other than connected", () => {
  const rec = { version: '0.10.0', sha: 'ad60785b6d2f', folder: '/vaults/<agent>', at: Date.UTC(2026, 11, 10, 12) };
  const row = vaultServerRow(rec);
  assert.match(row, /Bundled vault server 0\.10\.0 \(ad60785\)/);
  assert.match(row, /\/vaults\/&lt;agent&gt;/);
  assert.match(row, /last started by SessionsAI/);
  assert.match(row, /Claude Code and GitHub Copilot CLI processes SessionsAI starts, it replaces any agent-vault server in your own Claude Code or Copilot CLI config/);
  assert.ok(!/side-tag/.test(vaultServerRow({ ...rec, status: 'connected' })));
  assert.match(vaultServerRow({ ...rec, status: 'failed' }), /side-tag[^>]*>failed</);
  const ins = { changed: [], commits: [], unresolvedCommits: [], pullRequests: [], todos: [], skills: [], commands: [], subagents: [], mcpServers: [], web: [], read: [], tools: [], failedTools: 0, prompts: [] };
  assert.match(renderSideSections(ins, '/work', undefined, rec), /data-section="vault"/);
  assert.doesNotMatch(renderSideSections(ins, '/work', undefined, undefined), /data-section="vault"/);
});
