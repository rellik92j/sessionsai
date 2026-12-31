// The bundled extension against a fake VS Code API (test/helpers/activation.js): the session that Tailor Agents with
// Claude… starts (SA-867), and that every other start of a new session is as it was. What the command asks and refuses is in
// vaultTailor.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const childProcess = require('child_process');
const { waitFor, deactivateBundle, activateWithSidebar, vaultFlagFixture, useTmpDir } = require('./helpers/activation');
const { roleTexts } = require('../out/vaultAgents');
const { tailorPrompt } = require('../out/vaultTailor');

const EXT = path.join(__dirname, '..');
const TAILOR = 'claudeSessions.vault.tailorAgents';

/** A repo with the three agents, saved for the vault's project DEMO, in a window with it open. `spawned` has each chat's process. */
async function withAgents(body) {
  const f = vaultFlagFixture('claude-sessions-tailor-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const realSpawn = childProcess.spawn;
  const spawned = [];
  try {
    const { state } = f;
    const vault = state.config['agentVault.folder'];
    fs.rmSync(vault, { recursive: true });
    const { VaultService } = require(path.join(EXT, 'vendor', 'vault', 'host.cjs'));
    const svc = new VaultService({ log: () => undefined });
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic thing' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const agents = path.join(f.repo, '.claude', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    for (const [role, text] of Object.entries(await roleTexts(EXT, { key: 'DEMO', base: '', tests: '' }, { way: 'in-the-folder', live: 'ask' }))) fs.writeFileSync(path.join(agents, `${role}.md`), text);
    Object.assign(state.config, {
      claudeCommand: process.execPath,
      'agentVault.projects': { DEMO: { folder: f.repo, agent: 'worker', worktree: false } },
      'agentVault.workerUsageWarnFiveHour': 0,
      'agentVault.workerUsageWarnWeekly': 0,
    });
    state.pick = (items) => items[0];
    state.onPanel = (p) => (p.visible = true);
    childProcess.spawn = (exe, args, opts) => {
      if (exe !== process.execPath || !args.includes('--input-format')) return realSpawn(exe, args, opts);
      const child = realSpawn(process.execPath, ['-e', "process.stdin.resume().on('end', () => process.exit(0))"], opts);
      const write = child.stdin.write;
      const rec = { args, cwd: opts.cwd, child, text: '' };
      child.stdin.write = function (s, ...rest) {
        rec.text += s;
        return write.call(this, s, ...rest);
      };
      spawned.push(rec);
      return child;
    };
    const { vscode } = await activateWithSidebar(state);
    vscode.workspace.workspaceFolders = [{ name: 'repo', uri: { ...vscode.Uri.file(f.repo), scheme: 'file' } }];
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);
    const files = () => fs.readdirSync(f.repo, { recursive: true }).sort().map((p) => [p, fs.statSync(path.join(f.repo, p)).isFile() ? fs.readFileSync(path.join(f.repo, p), 'utf8') : null]);
    const before = files();
    await body({ f, state, spawned, warnings, prompt: await tailorPrompt(EXT, ['worker.md', 'reviewer.md', 'orchestrator.md']), restored: () => state.panelPosts.filter((m) => m.type === 'chatRestore').map((m) => m.text) });
    assert.deepEqual(files(), before, 'SessionsAI wrote something in the folder');
    assert.deepEqual([state.errors, warnings], [[], []]);
  } finally {
    childProcess.spawn = realSpawn;
    spawned.forEach((s) => s.child.kill());
    await deactivateBundle();
    undoTmp();
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

test('Tailor in Chat here: the prompt waits in the box of a tab where nothing runs, and what is sent from it starts a session with no agent', async () => {
  await withAgents(async ({ f, state, spawned, prompt, restored }) => {
    // The vault is not given to sessions: that is no reason to ask or to refuse.
    state.config['agentVault.giveToSessions'] = false;
    await state.commands[TAILOR]();
    assert.equal(state.panels.length, 1);
    const [panel] = state.panels;
    assert.equal(panel.title, 'Tailor agents: repo');
    // Held until there is a page to take it, however late that is, and given once: the page keeps its box from then on.
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(restored(), []);
    await panel.onMessage({ command: 'pageLoaded' });
    await panel.onMessage({ command: 'pageLoaded' });
    assert.deepEqual(restored(), [prompt]);
    assert.deepEqual([spawned.length, state.terminals.length], [0, 0], 'something ran before it was sent');

    await panel.onMessage({ command: 'chatSend', text: `${prompt}\n\nBe quick.` });
    await waitFor(() => spawned.length === 1, 'the session to start');
    const [{ args, cwd, text }] = spawned;
    assert.equal(cwd, f.repo);
    assert.deepEqual(['--agent', '--resume', '--mcp-config', '--name'].map((n) => flag(args, n)), [undefined, undefined, undefined, 'Tailor agents: repo']);
    assert.equal(JSON.parse(text.split('\n').find((l) => l.includes('"type":"user"'))).message.content, `${prompt}\n\nBe quick.`);
  });
});

test('Tailor in a terminal: Claude Code starts in the folder with the prompt and no agent, and no tab opens', async () => {
  await withAgents(async ({ f, state, prompt }) => {
    state.config['agentVault.startWorkerIn'] = 'terminal';
    await state.commands[TAILOR]();
    assert.deepEqual([state.terminals.length, state.panels.length], [1, 0]);
    const [{ cwd, shellArgs, name }] = state.terminals;
    assert.deepEqual([cwd, shellArgs.at(-1), flag(shellArgs, '--name')], [f.repo, prompt, 'Tailor agents: repo']);
    assert.match(name, /Tailor agents: repo/);
    assert.ok(!shellArgs.includes('--agent'), shellArgs.join(' '));
  });
});

test('every other new session starts as before: a worker sends its first message at once, and New Session waits with an empty box', async () => {
  await withAgents(async ({ f, state, spawned, restored }) => {
    await state.commands['claudeSessions.vault.startWorker']('DEMO-1');
    assert.equal(spawned.length, 1, 'the worker waited for its page or for a click');
    assert.match(spawned[0].text, /DEMO-1/);
    assert.deepEqual([flag(spawned[0].args, '--agent'), spawned[0].cwd], ['worker', f.repo]);
    await state.panels.at(-1).onMessage({ command: 'pageLoaded' });

    for (const command of ['claudeSessions.newChatSession', 'claudeSessions.newCopilotChatSession']) {
      const before = state.panels.length;
      await state.commands[command]();
      assert.equal(state.panels.length, before + 1, command);
      await state.panels.at(-1).onMessage({ command: 'pageLoaded' });
    }
    assert.deepEqual([restored(), spawned.length], [[], 1]);
  });
});
