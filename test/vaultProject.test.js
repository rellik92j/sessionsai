// SA-875: Add a Project to the Agent Vault…. out/vaultProjectCommand.js with the real AgentVaultHost on throwaway vaults
// made with the bundled core, and on into the real Add Agents. The questions go to a fake vscode module.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
require('./helpers/gitAnswers');
const { BriefVaultService } = require('./helpers/briefVault');
const { AGENT_TEMPLATES_PATH, checkRepo, ROLES, roleTexts } = require('../out/vaultAgents');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');

const EXT = path.join(__dirname, '..');
const TEMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-project-')));
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_CONFIG_GLOBAL = path.join(TEMP, 'gitconfig');
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n name = Synthetic Person\n email = person@example.com\n[init]\n defaultBranch = main\n');
const NO_USER = path.join(TEMP, 'no-user', '.claude', 'agents');
const hosts = [];
test.after(async () => {
  await Promise.all(hosts.map((h) => h.dispose()));
  fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const probe = {
  isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(),
  isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
};
let made = 0;
/** A new folder named `name`, holding `files` ({ 'relative/path': text }). */
function folder(files = {}, name = 'demo-repo') {
  const dir = path.join(TEMP, `f${++made}`, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const git = (dir, ...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function repoWith(files = {}, name) {
  const dir = folder({ 'app.js': 'v1' }, name);
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'first');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const others = async (root, fn) => {
  const svc = new BriefVaultService({ log: () => undefined });
  try {
    await fn(svc, root);
  } finally {
    await svc.close();
  }
  return root;
};
/** A vault with the project AAA, "First work", and ARC, "Old work", which is archived. */
const makeVault = () =>
  others(folder({ 'PROTOCOL.md': '# Synthetic protocol\n' }, 'agent-vault'), async (svc, root) => {
    await svc.init(root);
    await svc.createProject({ key: 'AAA', name: 'First work' });
    await svc.createProject({ key: 'ARC', name: 'Old work' });
    await svc.hideProject('ARC');
  });
const projectFiles = (vault) => fs.readdirSync(path.join(vault, 'projects')).sort();
const START = ['AAA.md', 'ARC.md'];
const agentsOf = (dir) => path.join(dir, '.claude', 'agents');
const keyIn = (dir, role) => /`(\w+)` project of the agent vault/.exec(fs.readFileSync(path.join(agentsOf(dir), `${role}.md`), 'utf8'))?.[1];
/** Agent files as Add Agents writes them for `key`, for `roles`. */
async function agentsFor(key, roles = ROLES) {
  const texts = await roleTexts(EXT, { key, base: 'main', tests: '' }, { way: 'pull-requests' });
  return Object.fromEntries(roles.map((r) => [`.claude/agents/${r}.md`, texts[r]]));
}
const own = (name) => `---\nname: ${name}\ndescription: Synthetic.\n---\n\nSynthetic.\n`;

const KEEP = Symbol('keep');
/** A box left with Escape. */
const LEAVE = undefined;
/**
 * The command with a fake VS Code. `ui.answers` has an answer for each step in turn: a row's label or part of it for a
 * picker, a text or KEEP for a box, a button for a message with buttons, LEAVE to leave one, or a function that gives one
 * of these. A step with no answer left is left. `ui.asked` is every step.
 */
function command(ui, { vault, settings = {}, open = [] } = {}) {
  Object.assign(ui, { asked: [], logs: [], updates: [], tailored: [], settings: { 'agentVault.folder': vault, 'agentVault.giveToSessions': true, ...settings } });
  ui.answers ??= [];
  const next = async () => {
    const v = ui.answers.shift();
    return typeof v === 'function' ? v() : v;
  };
  const say = (kind) => async (text, options, ...rest) => {
    const modal = typeof options === 'object';
    const given = (modal ? rest : [options, ...rest]).filter(Boolean);
    const all = given.map((b) => b.title ?? b);
    ui.asked.push({ kind, text, detail: modal ? options.detail : undefined, buttons: all });
    if (!all.length) return undefined;
    const answer = await next();
    assert.ok(answer === undefined || all.includes(answer), `"${text}" has no ${String(answer)}: ${all}`);
    return answer === undefined ? given.find((b) => b.isCloseAffordance) : given[all.indexOf(answer)];
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    ProgressLocation: { Notification: 15 },
    commands: { executeCommand: async (id) => void ui.asked.push({ ran: id }) },
    workspace: {
      textDocuments: [],
      getConfiguration: () => ({
        get: (k, d) => ui.settings[k] ?? d,
        update: async (k, v, target) => {
          if (ui.updateFails?.()) throw new Error('a synthetic failure');
          ui.updates.push([k, v, target]);
          ui.settings[k] = v;
        },
      }),
    },
    window: {
      withProgress: (o, work) => (ui.asked.push({ progress: o.title }), work()),
      showQuickPick: async (rows, o) => {
        ui.asked.push({ pick: o.title, rows });
        const answer = await next();
        return answer === undefined ? undefined : rows.find((r) => r.label.includes(answer) || r.description?.includes(answer)) ?? assert.fail(`${o.title} has no ${answer}: ${JSON.stringify(rows)}`);
      },
      showOpenDialog: async () => {
        const f = await next();
        return f && [{ fsPath: f }];
      },
      showInputBox: async (o) => {
        ui.asked.push({ box: o.title, value: o.value, prompt: o.prompt, problem: (v) => o.validateInput?.(v) });
        const v = await next();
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
    folder: () => ui.settings['agentVault.folder'],
    probe,
    personalOk: () => true,
    log: () => undefined,
  });
  hosts.push(host);
  ui.host = host;
  /** Another vault, as when the user changes the setting. */
  ui.switchTo = (dir) => {
    ui.settings['agentVault.folder'] = dir;
    host.folderChanged();
  };
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    for (const f of ['vaultAgentsCommand', 'vaultCreateCommand', 'vaultProjectCommand']) delete require.cache[require.resolve(`../out/${f}`)];
    const { ProjectAdder } = require('../out/vaultProjectCommand');
    const { AgentAdder } = require('../out/vaultAgentsCommand');
    const log = (l) => void ui.logs.push(l);
    const userAgents = () => NO_USER;
    ui.agents = new AgentAdder({ extensionRoot: EXT, host, probe, userAgents, folderCandidates: () => open, gh: async () => 'gh version', tailor: (repo) => !!ui.tailored.push(repo), log });
    return new ProjectAdder({ host, probe, userAgents, workspaceFolders: () => open, addAgents: (start) => ui.agents.run(start), log });
  } finally {
    Module._load = originalLoad;
  }
}
async function waitFor(ui, check, what) {
  const end = Date.now() + 60_000;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}. Steps so far: ${JSON.stringify(ui.asked)}. Log: ${JSON.stringify(ui.logs)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
/** A fixed pause, only for a check that nothing happens. */
const settle = () => new Promise((r) => setTimeout(r, 100));
const last = (ui) => ui.asked.at(-1);
const steps = (ui) => ui.asked.map((a) => a.pick ?? a.box ?? a.text ?? a.progress ?? a.ran);
const step = (ui, text) => ui.asked.find((a) => text.test(a.pick ?? a.box ?? a.text ?? '')) ?? assert.fail(`no ${text}: ${JSON.stringify(steps(ui))}`);
const CONFIRM = /^Add the project /;
const PROJECTS = 'agentVault.projects';
/** The answers up to Add Project, and those of Add Agents up to Add, in the window's first folder. */
const PROJECT = ['demo-repo', KEEP, KEEP, 'Add Project'];
const AGENTS = ['Local branches', 'Leave it', KEEP, KEEP, 'Add'];

test('from the folder to the project and its agents: nothing before Add Project, the new key in the files, and Add saves the worker', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const theirs = repoWith({}, 'first');
  const first = { AAA: { folder: theirs, agent: 'builder' }, ZZZ: { folder: 'elsewhere', note: 'kept' } };
  const ui = {
    answers: [
      'demo-repo', KEEP, KEEP,
      () => (assert.deepEqual([projectFiles(vault), ui.updates], [START, []], 'something was written before Add Project'), 'Add Project'),
      () => (assert.deepEqual([projectFiles(vault), ui.updates.at(-1)[1]], [[...START, 'DR.md'], { ...first, DR: { folder: repo } }]), 'Local branches'),
      'Leave it', KEEP, 'npm test',
      () => (assert.ok(!fs.existsSync(agentsOf(repo))), 'Add'),
      LEAVE,
    ],
  };
  await command(ui, { vault, open: [theirs, repo], settings: { [PROJECTS]: first } }).run();
  await waitFor(ui, () => /^Added /.test(last(ui).text ?? ''), 'the last message');
  assert.deepEqual(steps(ui).slice(0, 5), ['Add a Project: folder', 'Add a Project: name', 'Add a Project: key', 'Add the project DR to the agent vault?', 'Add Agents to a Repo: how work is done'], 'the project or the folder was asked for again');
  assert.deepEqual(ui.asked[0].rows.map((r) => [r.label.replace(/^\S+ /, ''), r.description, r.detail]), [
    ['demo-repo', repo, 'open in this window, no project uses it'],
    ['first', theirs, 'the folder of AAA'],
    ['Choose a folder…', "the repo or folder of the project's work", undefined],
    ['No folder yet', 'makes the project only', undefined],
  ]);
  assert.deepEqual([ui.asked[1].value, ui.asked[2].value], ['demo-repo', 'DR']);
  const { detail } = step(ui, CONFIRM);
  assert.equal(detail, `• The project DR, "demo-repo", in ${vault}\n• Its folder, ${repo}, saved in the claudeSessions.agentVault.projects setting\n\nNext come the questions for its agents. You can leave those: the project stays, and Add Agents to a Repo… goes on from there.`);
  const add = step(ui, /^Add agents for DR to /);
  assert.ok(add.detail.includes('Add also saves this for DR: Start a Worker starts its workers in this repo as worker.\n'), add.detail);
  for (const role of ROLES) assert.equal(keyIn(repo, role), 'DR');
  assert.deepEqual(ui.updates, [[PROJECTS, { ...first, DR: { folder: repo } }, 1], [PROJECTS, { ...first, DR: { folder: repo, agent: 'worker' } }, 1]]);
  assert.match(last(ui).text, /^Added worker\.md, reviewer\.md and orchestrator\.md to \S+ DR's workers start in this repo as worker from now on\..* To plan DR's work, start a session in that folder as orchestrator\. Claude can fit/);
  assert.deepEqual(last(ui).buttons, ['Tailor with Claude…'], 'Use for DR is offered though Add saved it');
  await others(vault, async (svc) => {
    const { projects } = await svc.open(vault);
    assert.equal(projects.find((p) => p.key === 'DR').name, 'demo-repo');
  });
});

test('in a folder without Git, Add saves the worker with no worktree, and says so', async () => {
  const vault = await makeVault();
  const dir = folder({ 'notes.md': 'v1' });
  const ui = { answers: [...PROJECT, 'In the folder', 'Leave it', KEEP, 'Add'] };
  await command(ui, { vault, open: [dir] }).run();
  assert.ok(step(ui, /^Add agents for DR/).detail.includes('Start a Worker starts its workers in this folder as worker, and makes no worktree.'));
  assert.deepEqual(ui.updates.at(-1)[1], { DR: { folder: dir, agent: 'worker', worktree: false } });
});

test('leaving any step up to Add Project changes nothing', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const theirs = repoWith(await agentsFor('AAA'), 'first');
  for (const [end, answers] of [
    ['Add a Project: folder', []],
    ['Add a Project: folder', ['Choose a folder', LEAVE]],
    [`${theirs} has the agents of AAA.`, ['first']],
    [`${vault} can't be used.`, ['Choose a folder', vault]],
    ['Add a Project: name', ['demo-repo']],
    ['Add a Project: key', ['demo-repo', KEEP]],
    ['Add the project DR to the agent vault?', ['demo-repo', KEEP, KEEP]],
    ['Add the project WS to the agent vault?', ['No folder yet', 'Web shop', KEEP]],
  ]) {
    const ui = { answers: [...answers] };
    await command(ui, { vault, open: [repo, theirs] }).run();
    await settle();
    assert.equal(steps(ui).at(-1), end);
    assert.deepEqual([projectFiles(vault), ui.updates, fs.existsSync(agentsOf(repo))], [START, [], false], `leaving at ${end}`);
    assert.ok(!ui.asked.some((a) => a.kind === 'error'));
  }
});

test('a key that is taken, by an archived project too, is said while typing; one taken in the meantime, or whose file can not be read, is refused with nothing changed', async () => {
  const vault = await makeVault();
  const repo = repoWith({}, 'a-a-a');
  let typed;
  const typing = { answers: ['a-a-a', KEEP, () => void (typed = ['AAA', ' aaa ', 'arc', 'A', 'CON', 'NEW'].map((k) => last(typing).problem(k)?.replace(/ is 2 to.*/, '')))] };
  await command(typing, { vault, open: [repo] }).run();
  assert.equal(last(typing).value, 'AAA');
  assert.deepEqual(typed, [
    'AAA is taken by the project "First work".',
    'AAA is taken by the project "First work".',
    'ARC is taken by the archived project "Old work".',
    'A key',
    'Windows keeps the name CON for itself. Choose another key.',
    undefined,
  ]);

  const meanwhile = { answers: ['a-a-a', KEEP, 'NEW', async () => (await others(vault, async (svc) => (await svc.open(vault), svc.createProject({ key: 'NEW', name: 'Theirs' }))), 'Add Project')] };
  await command(meanwhile, { vault, open: [repo] }).run();
  assert.equal(last(meanwhile).kind, 'error');
  assert.match(last(meanwhile).text, /^The project NEW was not added\. .*NEW.*already exists.*\. Nothing was changed\.$/);
  assert.deepEqual([projectFiles(vault), meanwhile.updates], [['AAA.md', 'ARC.md', 'NEW.md'], []]);
  assert.match(fs.readFileSync(path.join(vault, 'projects', 'NEW.md'), 'utf8'), /Theirs/);

  const broken = path.join(vault, 'projects', 'BAD.md');
  fs.writeFileSync(broken, 'no project');
  const unread = { answers: ['a-a-a', KEEP, 'BAD', 'Add Project'] };
  await command(unread, { vault, open: [repo] }).run();
  assert.match(last(unread).text, /^The project BAD was not added\. .*BAD\.md.* Nothing was changed\.$/);
  assert.deepEqual([fs.readFileSync(broken, 'utf8'), unread.updates], ['no project', []]);
});

test('the vault switched while a box is open: nothing is written in either vault', async () => {
  const repo = repoWith();
  for (const at of [0, 1, 2, 3]) {
    const [vault, second] = [await makeVault(), await makeVault()];
    const answers = [...PROJECT];
    const ui = { answers };
    const given = answers[at];
    answers[at] = () => (ui.switchTo(second), given);
    await command(ui, { vault, open: [repo] }).run();
    await settle();
    assert.match(last(ui).text, /^The project( DR)? was not added\. The agent vault folder setting changed in the meantime\. Nothing was changed\.$/, `at step ${at}`);
    assert.deepEqual([projectFiles(vault), projectFiles(second), ui.updates], [START, START, []], `at step ${at}`);
  }
});

test('the host adds a project only to the vault that was meant', async () => {
  const [vault, second] = [await makeVault(), await makeVault()];
  const ui = {};
  command(ui, { vault });
  await assert.rejects(ui.host.createProject(vault, { key: 'NEW', name: 'New' }), /not open/);
  const hold = ui.host.acquire();
  await ui.host.whenSettled();
  await assert.rejects(ui.host.createProject(second, { key: 'NEW', name: 'New' }), /Another agent vault is open/);
  await ui.host.createProject(vault, { key: 'NEW', name: 'New' });
  hold.dispose();
  assert.deepEqual([projectFiles(vault), projectFiles(second)], [['AAA.md', 'ARC.md', 'NEW.md'], START]);
});

test('an entry that is there for the key already is named, and replaced only by a folder', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const left = { DR: { folder: 'C:/old/place', agent: 'builder', worktree: false }, AAA: { folder: 'x' } };
  const taken = { answers: [...PROJECT] };
  await command(taken, { vault, open: [repo], settings: { [PROJECTS]: left } }).run();
  assert.ok(step(taken, CONFIRM).detail.includes('claudeSessions.agentVault.projects setting, in place of C:/old/place\n'));
  assert.deepEqual(taken.updates, [[PROJECTS, { DR: { folder: repo }, AAA: { folder: 'x' } }, 1]], "another folder's agent was kept");

  // The same folder keeps what is saved with it.
  const same = { answers: [...PROJECT] };
  const second = await makeVault();
  await command(same, { vault: second, open: [repo], settings: { [PROJECTS]: { DR: { folder: repo, agent: 'builder' } } } }).run();
  assert.ok(!step(same, CONFIRM).detail.includes('in place of'));
  assert.deepEqual(same.updates[0][1], { DR: { folder: repo, agent: 'builder' } });

  const none = { answers: ['No folder yet', 'Demo repo', KEEP, 'Add Project'] };
  const third = await makeVault();
  await command(none, { vault: third, settings: { [PROJECTS]: left } }).run();
  assert.ok(step(none, CONFIRM).detail.includes('has an entry for DR already, with the folder C:/old/place. It stays as it is, and Start a Worker goes by it.'));
  assert.deepEqual([none.updates, projectFiles(third)], [[], ['AAA.md', 'ARC.md', 'DR.md']]);
});

test('the confirmation of the agents says what Add replaces of an entry that is there: the agent, and no worktree', async () => {
  const repo = repoWith();
  const SAVES = 'Add also saves this for DR: Start a Worker starts its workers in this repo as worker';
  const OUT = ' Add takes out "worktree": false, which is saved for DR now and has them start in the folder itself.';
  // Left at Add, so that the folder stays as it is for the next one.
  const said = async (entry, answers, o = {}) => {
    const ui = { answers: [...PROJECT, ...answers.slice(0, -1)], ...o };
    await command(ui, { vault: await makeVault(), open: [repo], settings: { [PROJECTS]: { DR: entry } } }).run();
    return step(ui, /^Add agents for DR/).detail.split('\n').find((l) => l.startsWith('Add also saves'));
  };
  assert.equal(await said({ folder: repo, agent: 'builder' }, AGENTS), `${SAVES} in place of builder.`);
  assert.equal(await said({ folder: repo, agent: 'builder', worktree: false }, AGENTS), `${SAVES} in place of builder.${OUT}`);
  assert.equal(await said({ folder: repo, agent: 'worker', worktree: false }, AGENTS), `${SAVES}.${OUT}`);
  assert.equal(await said({ folder: repo, agent: 'worker' }, AGENTS), `${SAVES}.`);
  // Saved again as it is, for work in the folder.
  const inFolder = ['In the folder', 'Leave it', KEEP, 'Add'];
  assert.equal(await said({ folder: repo, agent: 'builder', worktree: false }, inFolder), `${SAVES} in place of builder, and makes no worktree.`);
  // Add Project replaces the entry of another folder, agent and all. Where it couldn't, Add does.
  const other = { folder: 'C:/old/place', agent: 'builder' };
  assert.equal(await said(other, AGENTS), `${SAVES}.`);
  assert.equal(await said(other, AGENTS, { updateFails: () => true }), `${SAVES} in place of builder in C:/old/place.`);

  const ui = { answers: [...PROJECT, ...AGENTS] };
  await command(ui, { vault: await makeVault(), open: [repo], settings: { [PROJECTS]: { DR: { folder: repo, agent: 'builder', worktree: false } } } }).run();
  assert.deepEqual(ui.updates.at(-1)[1], { DR: { folder: repo, agent: 'worker' } });
});

test('a setting that can not be written: the project stays, it is said, and Add tries again', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  let fails = 2;
  const ui = { answers: [...PROJECT, ...AGENTS, LEAVE, "Use for DR's Workers"], updateFails: () => fails-- > 0 };
  await command(ui, { vault, open: [repo] }).run();
  await waitFor(ui, () => ui.updates.length, 'the setting to be saved by the button');
  assert.equal(step(ui, /could not be saved/).text, 'The project DR is in the agent vault, but its folder could not be saved in the claudeSessions.agentVault.projects setting: a synthetic failure');
  const done = step(ui, /^Added /);
  assert.match(done.text, /The worker was not saved for DR: The claudeSessions\.agentVault\.projects setting could not be changed: a synthetic failure\./);
  assert.deepEqual(done.buttons, ["Use for DR's Workers", 'Tailor with Claude…']);
  assert.deepEqual(ui.updates[0][1], { DR: { folder: repo, agent: 'worker' } });
  assert.ok(projectFiles(vault).includes('DR.md'));
});

test('no folder yet: only the project, and how to go on', async () => {
  const vault = await makeVault();
  const ui = { answers: ['No folder yet', 'Web shop', 'shop', 'Add Project'] };
  await command(ui, { vault, open: [repoWith()] }).run();
  assert.equal(ui.asked[1].value, undefined);
  assert.equal(step(ui, CONFIRM).detail, `• The project SHOP, "Web shop", in ${vault}\n\nNo folder is saved for SHOP, so Start a Worker asks for one until you have it remember your answer.`);
  assert.equal(last(ui).text, 'The project SHOP is in the agent vault. It has no agents yet. Once it has a folder of its own, run Add Agents to a Repo… and pick SHOP.');
  assert.deepEqual([ui.updates, projectFiles(vault)], [[], ['AAA.md', 'ARC.md', 'SHOP.md']]);
});

test("another project's folder, by the setting or by its files: it is said, never saved, and gets no agents; a folder in the repo counts as the repo", async () => {
  const vault = await makeVault();
  const saved = repoWith({ 'packages/app/x': '' }, 'saved');
  const files = repoWith(await agentsFor('AAA', ['worker', 'reviewer']), 'files');
  const archived = repoWith(await agentsFor('ARC'), 'archived');
  const free = repoWith();
  const settings = { [PROJECTS]: { AAA: { folder: path.join(saved, 'packages', 'app') } } };
  const run = async (answers) => {
    const ui = { answers };
    await command(ui, { vault, open: [saved, files, archived, free], settings }).run();
    return ui;
  };
  const again = await run(['saved', 'Pick Another Folder', 'files', 'Pick Another Folder', 'archived', 'Pick Another Folder']);
  const said = again.asked.filter((a) => a.kind === 'warning');
  assert.deepEqual(said.map((a) => a.text), [`${saved} is the folder of AAA.`, `${files} has the agents of AAA.`, `${archived} has the agents of the archived project ARC.`]);
  assert.match(said[0].detail, /setting has the folder for AAA\. If that is a mistake, correct it there first, .+Nothing was changed\.$/s);
  assert.match(said[1].detail, /worker\.md and reviewer\.md there work on AAA\. If they are there by mistake, rename or delete them first, .+Nothing was changed\.$/s);
  assert.match(last(again).rows[0].detail, /no project uses it$/, 'the free folder is not first');
  assert.deepEqual(projectFiles(vault), START);

  const without = await run(['files', 'Go On Without a Folder', 'Second', KEEP, 'Add Project']);
  assert.equal(step(without, /: name$/).value, undefined, "the other project's folder gave the name");
  assert.ok(step(without, CONFIRM).detail.includes(`${files} has the agents of AAA, so it isn't saved for SECO. No folder is saved for SECO, so Start a Worker asks for one`));
  assert.match(last(without).text, /^The project SECO is in the agent vault\. It has no agents yet\./);
  assert.deepEqual([without.updates, fs.readdirSync(agentsOf(files)).length], [[], 2]);
});

test('files that name a project the vault does not have give the key; with another key typed, no agents are added', async () => {
  const vault = await makeVault();
  const repo = repoWith(await agentsFor('NEW', ['worker']));
  const kept = fs.readFileSync(path.join(agentsOf(repo), 'worker.md'), 'utf8');
  const typed = { answers: ['demo-repo', KEEP, 'DR', 'Add Project'] };
  await command(typed, { vault, open: [repo] }).run();
  const key = step(typed, /: key$/);
  assert.equal(key.value, 'NEW');
  assert.match(key.prompt, /The agents in the folder work on NEW already\.$/);
  assert.ok(step(typed, CONFIRM).detail.includes('worker.md there works on NEW, not on DR. No agents are added while that is so'));
  assert.equal(last(typed).text, `The project DR is in the agent vault, and its folder is saved. No agents were added: worker.md in ${agentsOf(repo)} works on NEW. Rename it so that it no longer ends in .md, then run Add Agents to a Repo… and pick DR.`);
  assert.deepEqual(fs.readdirSync(agentsOf(repo)), ['worker.md']);

  const second = await makeVault();
  const same = { answers: ['demo-repo', KEEP, KEEP, 'Add Project', ...AGENTS] };
  await command(same, { vault: second, open: [repo] }).run();
  assert.ok(step(same, CONFIRM).detail.includes('The folder has worker.md already, which stays as it is.'));
  assert.equal(fs.readFileSync(path.join(agentsOf(repo), 'worker.md'), 'utf8'), kept);
  for (const role of ROLES) assert.equal(keyIn(repo, role), 'NEW');
  assert.deepEqual(same.updates.at(-1)[1], { NEW: { folder: repo, agent: 'worker' } });
});

test("the user's own files stay, and a worker.md with no agent named worker is not saved or promised", async () => {
  const vault = await makeVault();
  const repo = repoWith({ '.claude/agents/worker.md': own('someone') });
  const ui = { answers: [...PROJECT, ...AGENTS] };
  await command(ui, { vault, open: [repo] }).run();
  await waitFor(ui, () => ui.asked.some((a) => /^Added /.test(a.text ?? '')), 'the last message');
  assert.match(step(ui, CONFIRM).detail, /The folder has worker\.md already, which stays as it is\..+Next come the questions/s);
  assert.doesNotMatch(step(ui, /^Add agents for DR/).detail, /Add also saves/);
  assert.equal(fs.readFileSync(path.join(agentsOf(repo), 'worker.md'), 'utf8'), own('someone'));
  assert.deepEqual(ui.updates.map((u) => u[1]), [{ DR: { folder: repo } }]);
});

test("leaving Add Agents' questions keeps the project, and Add Agents… goes on with the same project and folder", async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const LEFT = 'The project DR is in the agent vault, and its folder is saved. It has no agents yet.';
  for (const answers of [[LEAVE], AGENTS.slice(0, 2), AGENTS.slice(0, 4)]) {
    const at = await makeVault();
    const ui = { answers: [...PROJECT, ...answers] };
    await command(ui, { vault: at, open: [repo] }).run();
    await waitFor(ui, () => last(ui).text === LEFT, 'the message after leaving');
    assert.deepEqual([projectFiles(at).includes('DR.md'), ui.updates.length, fs.existsSync(agentsOf(repo))], [true, 1, false]);
  }
  const ui = { answers: [...PROJECT, LEAVE, 'Add Agents…', ...AGENTS] };
  await command(ui, { vault, open: [repo] }).run();
  await waitFor(ui, () => /^Added /.test(last(ui).text ?? ''), 'the agents to be added');
  assert.deepEqual([keyIn(repo, 'worker'), ui.updates.at(-1)[1]], ['DR', { DR: { folder: repo, agent: 'worker' } }]);
  assert.equal(steps(ui).filter((s) => /: (folder|project)$/.test(s)).length, 1);

  // Another vault by the time of the click, or before Add.
  const moved = { answers: [...PROJECT, LEAVE, () => (moved.switchTo('another'), 'Add Agents…')] };
  await command(moved, { vault: await makeVault(), open: [repoWith()] }).run();
  await waitFor(moved, () => /changed since/.test(last(moved).text ?? ''), 'the refusal');
  const gone = repoWith();
  const late = { answers: [...PROJECT, ...AGENTS.slice(0, 4), () => (late.switchTo('another'), 'Add')] };
  await command(late, { vault: await makeVault(), open: [gone] }).run();
  await waitFor(late, () => /It has no agents yet/.test(last(late).text ?? ''), 'the message after the error');
  assert.equal(late.asked.at(-2).kind, 'error');
  assert.ok(!fs.existsSync(agentsOf(gone)));
});

test('Add Agents still open from an earlier start is said, and the click is not lost', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  let release;
  const ui = { answers: [() => new Promise((r) => (release = r))] };
  const adder = command(ui, { vault, open: [repo] });
  // The vault has one project in use, so its first question is the folder.
  const earlier = ui.agents.run();
  await waitFor(ui, () => release, "Add Agents' first question");
  ui.answers.push(...PROJECT, () => (release(undefined), earlier.then(() => 'Add Agents…')), ...AGENTS);
  await adder.run();
  await waitFor(ui, () => ui.asked.some((a) => /^Added /.test(a.text ?? '')), 'the agents to be added');
  assert.match(step(ui, /still open/).text, /^The project DR is in the agent vault.+ It has no agents yet\. Add Agents to a Repo is still open from an earlier start\. Finish or close that first, then click again\.$/);
  assert.equal(keyIn(repo, 'worker'), 'DR');
});

test('the command run again while it asks something does nothing; no vault says so and asks nothing', async () => {
  const vault = await makeVault();
  let release;
  const ui = { answers: [() => new Promise((r) => (release = r))] };
  const adder = command(ui, { vault, open: [repoWith()] });
  const first = adder.run();
  await waitFor(ui, () => release, 'the folder picker');
  await adder.run();
  assert.equal(ui.asked.length, 1);
  release(undefined);
  await first;

  const no = {};
  await command(no, { vault: folder() }).run();
  assert.deepEqual([no.asked.length, no.asked[0].kind], [1, 'warning']);
  assert.match(no.asked[0].text, /^No project was added: the agent vault is not open\./);
});

test('add() alone, for a folder that is picked already: the new key, or undefined, and nothing about agents', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const place = await checkRepo(repo, { probe, vault, userAgents: NO_USER });
  const ui = { answers: [KEEP, KEEP, 'Add Project'] };
  assert.equal(await command(ui, { vault, open: [repo] }).add(vault, place), 'DR');
  assert.deepEqual(steps(ui), ['Add a Project: name', 'Add a Project: key', 'Add the project DR to the agent vault?']);
  assert.deepEqual(ui.updates[0][1], { DR: { folder: repo } });
  const left = { answers: [KEEP] };
  assert.equal(await command(left, { vault, open: [repo] }).add(vault, place), undefined);
});

test('Add Agents in a vault with no project names this command, and its button runs it', async () => {
  const empty = await others(folder({ 'PROTOCOL.md': '# Synthetic protocol\n' }, 'empty'), (svc, root) => svc.init(root));
  const ui = { answers: ['Add a Project…'] };
  command(ui, { vault: empty });
  assert.equal(await ui.agents.run(), 'left');
  await waitFor(ui, () => ui.asked.length === 2, 'the command to be run');
  assert.deepEqual(last(ui), { ran: 'claudeSessions.vault.addProject' });
});

test('agents of the older template say whose they are too', async () => {
  const old = (role) => fs.readFileSync(path.join(EXT, AGENT_TEMPLATES_PATH, 'template-1', `${role}.md`), 'utf8').replaceAll('{{KEY}}', 'AAA');
  const vault = await makeVault();
  const repo = repoWith({ '.claude/agents/orchestrator.md': old('orchestrator') });
  const ui = { answers: ['demo-repo'] };
  await command(ui, { vault, open: [repo] }).run();
  assert.equal(last(ui).text, `${repo} has the agents of AAA.`);
});
