// SA-875: Add a Project to the Agent Vault…. out/vaultProjectCommand.js with the real AgentVaultHost on throwaway vaults
// made with the bundled core, and on into the real Add Agents. And SA-833: the folder decides whose agents Add Agents adds,
// or a new project is made for it. The questions go to a fake vscode module.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
require('./helpers/gitAnswers');
const { BriefVaultService } = require('./helpers/briefVault');
const { sessionFolders, sessionsOn } = require('../out/vaultFolderUse');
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
/** A vault with the project AAA, "First work", and ARC, "Old work", which is archived, and `more` ({ KEY: name }). */
const makeVault = (more = {}) =>
  others(folder({ 'PROTOCOL.md': '# Synthetic protocol\n' }, 'agent-vault'), async (svc, root) => {
    await svc.init(root);
    await svc.createProject({ key: 'AAA', name: 'First work' });
    await svc.createProject({ key: 'ARC', name: 'Old work' });
    await svc.hideProject('ARC');
    for (const [key, name] of Object.entries(more)) await svc.createProject({ key, name });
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
        ui.asked.push({ pick: o.title, rows, placeHolder: o.placeHolder });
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
    ui.agents = new AgentAdder({ extensionRoot: EXT, host, probe, userAgents, workspaceFolders: () => open, sessionFolders: (projects) => (ui.sessions ?? []).filter((x) => projects.includes(x.project)), newProject: (root, place) => ui.projects.forFolder(root, place), gh: async () => 'gh version', tailor: (repo) => !!ui.tailored.push(repo), log });
    return ui.projects = new ProjectAdder({ host, probe, userAgents, workspaceFolders: () => open, addAgents: (start) => ui.agents.run(start), log });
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
  assert.equal(last(typed).text, `The project DR is in the agent vault, and its folder is saved. No agents were added: worker.md in ${agentsOf(repo)} works on NEW. Rename it so that it no longer ends in .md, then run Add Agents to a Repo… and pick that folder.`);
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

// ------------------------------------------------------------------ whose agents Add Agents adds (SA-833)

const NAMED = (s) => s.replace('Add Agents to a Repo: ', '');
const FOLDER = 'folder';
const WHOSE = 'project';
/** The first question after the folder's project is known. */
const WAY = 'how work is done';
const NEW_ROW = 'New project for this folder…';
/** The rows of a picker, without the last one of the folder picker. */
const rowsOf = ({ rows }) => rows.map((r) => [r.label.replace(/^\$\(\S+ /, ''), r.description, r.detail]);
const nothing = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => !String(f).startsWith('.git')).sort();

test('Add Agents, whose the folder is: every case of what the setting and the files say', async () => {
  const vault = await makeVault({ BBB: 'Second work' });
  const other = repoWith({}, 'other');
  const [A, B, NEW] = [await agentsFor('AAA'), await agentsFor('BBB'), await agentsFor('NEW')];
  const file = (texts, ...roles) => Object.fromEntries(roles.map((r) => [`.claude/agents/${r}.md`, texts[`.claude/agents/${r}.md`]]));
  const mine = { '.claude/agents/worker.md': own('worker') };
  const ARCHIVED = file(await agentsFor('ARC'), 'worker');
  /** Runs the command in a repo with `files`, saved for the projects `saved`. `elsewhere` are the folders of others. */
  const run = async (saved, files, answers = [], elsewhere = {}) => {
    const repo = repoWith(files);
    const setting = Object.fromEntries([...saved.map((k) => [k, { folder: repo }]), ...Object.entries(elsewhere).map(([k, folder]) => [k, { folder }])]);
    const ui = { answers: ['demo-repo', ...answers] };
    const before = nothing(repo);
    command(ui, { vault, open: [repo], settings: { [PROJECTS]: setting } });
    await ui.agents.run();
    await settle();
    assert.deepEqual([nothing(repo), ui.updates, projectFiles(vault)], [before, [], ['AAA.md', 'ARC.md', 'BBB.md']], 'something was written');
    assert.ok(!ui.asked.some((a) => a.kind === 'error'), JSON.stringify(ui.asked));
    return { ui, repo, steps: steps(ui).map(NAMED) };
  };
  const decided = [FOLDER, WAY];
  const confirmed = ['Local branches', 'Leave it', KEEP, KEEP];
  const detailFor = (ui, key) => step(ui, new RegExp(`^Add agents for ${key} to `)).detail;

  // Saved for one project, and the files say the same or nothing.
  for (const files of [{}, mine, file(A, 'worker'), { ...file(A, 'reviewer'), ...mine }]) assert.deepEqual((await run(['AAA'], files)).steps, decided);
  assert.doesNotMatch(detailFor((await run(['AAA'], {}, confirmed)).ui, 'AAA'), /folder is|saved folder/);

  // Not saved, and the files name one that has no other folder, or whose folder is gone.
  assert.deepEqual((await run([], file(A, 'worker'))).steps, decided);
  assert.deepEqual((await run([], file(A, 'worker'), [], { AAA: path.join(TEMP, 'gone'), BBB: other })).steps, decided);

  // The files name one that works in another folder: said first.
  const box = (repo) => `${repo} has the agents of AAA, whose folder is ${other}.`;
  const left = await run([], file(A, 'worker', 'reviewer'), [], { AAA: other });
  assert.deepEqual(left.steps, [FOLDER, box(left.repo)]);
  assert.deepEqual(last(left.ui).buttons, ['Go On for AAA', 'Pick Another Folder']);
  assert.match(last(left.ui).detail, /^If this folder is for another project, don't go on\. Rename worker\.md and reviewer\.md there so that they no longer end in \.md, or delete them, then run Add Agents to a Repo… again\. Nothing was changed\.$/);
  assert.deepEqual((await run([], file(A, 'worker'), ['Pick Another Folder'], { AAA: other })).steps.slice(2), [FOLDER]);
  const on = await run([], file(A, 'worker'), ['Go On for AAA', ...confirmed], { AAA: other });
  assert.ok(detailFor(on.ui, 'AAA').includes(`\nAAA's folder is ${other}. Its workers go on starting there.\n`));

  // Two projects in one folder, by the setting and the files or by the files alone: it stops.
  for (const [saved, files, text, ...parts] of [
    [['AAA'], file(B, 'worker', 'reviewer'), 'is the folder of AAA, but has the agents of BBB.', '• worker.md works on BBB\n• reviewer.md works on BBB\n', 'setting has the folder for AAA.', 'or correct the setting'],
    [['AAA'], file(NEW, 'worker'), 'is the folder of AAA, but has the agents of NEW.', "• worker.md works on NEW, which this vault doesn't have\n"],
    [['ARC'], file(A, 'worker'), 'is the folder of the archived project ARC, but has the agents of AAA.', '• worker.md works on AAA\n'],
    [['AAA'], { ...file(A, 'worker'), ...file(B, 'orchestrator') }, 'has the agents of more than one project.', '• worker.md works on AAA\n• orchestrator.md works on BBB\n', 'setting has the folder for AAA.'],
    [[], { ...file(A, 'worker'), ...file(NEW, 'reviewer') }, 'has the agents of more than one project.', "• worker.md works on AAA\n• reviewer.md works on NEW, which this vault doesn't have\n"],
    [['AAA', 'BBB'], file(NEW, 'worker'), 'is the folder of AAA and BBB, but has the agents of NEW.'],
  ]) {
    const stop = await run(saved, files);
    assert.deepEqual(stop.steps, [FOLDER, `${stop.repo} ${text}`]);
    const { detail, buttons } = last(stop.ui);
    assert.deepEqual(buttons, ['Pick Another Folder']);
    for (const part of [...parts, 'One folder can hold the agents of one project.', 'Nothing was changed.']) assert.ok(detail.includes(part), `no "${part}": ${detail}`);
    if (!saved.length) assert.doesNotMatch(detail, /setting/);
  }
  assert.deepEqual((await run(['AAA'], file(B, 'worker'), ['Pick Another Folder'])).steps.slice(2), [FOLDER]);

  // An archived project's folder, or its agents.
  for (const [saved, files, text, first] of [
    [['ARC'], {}, 'is the folder of the archived project ARC.', 'take the entry for ARC out of the claudeSessions.agentVault.projects setting, then'],
    [['ARC'], ARCHIVED, 'is the folder of the archived project ARC.', 'rename worker.md there so that it no longer ends in .md and take the entry for ARC out of the claudeSessions.agentVault.projects setting, then'],
    // Saved for one in use too: only the archived one's entry is to go.
    [['AAA', 'ARC'], ARCHIVED, 'is the folder of AAA and the archived project ARC.', 'rename worker.md there so that it no longer ends in .md and take the entry for ARC out of the claudeSessions.agentVault.projects setting, then'],
    [[], ARCHIVED, 'has the agents of the archived project ARC.', 'rename worker.md there so that it no longer ends in .md, then'],
  ]) {
    const stop = await run(saved, files);
    assert.deepEqual(stop.steps, [FOLDER, `${stop.repo} ${text}`]);
    assert.ok(last(stop.ui).detail.startsWith(`No agents are added for an archived project. If the folder is for another project now, ${first}`), last(stop.ui).detail);
  }
  assert.deepEqual((await run(['ARC', 'AAA'], {})).steps, decided, 'an archived project stopped the one in use');

  // Saved for two: the files decide, or it asks which of the two.
  const two = await run(['AAA', 'BBB'], file(A, 'worker'), confirmed);
  assert.deepEqual(two.steps.slice(0, 2), decided);
  assert.ok(detailFor(two.ui, 'AAA').includes("\nThis is the saved folder of BBB too, so BBB's workers start here as well.\n"));
  const which = await run(['AAA', 'BBB'], mine, ['BBB', ...confirmed]);
  assert.deepEqual(which.steps.slice(0, 3), [FOLDER, WHOSE, WAY]);
  assert.deepEqual(rowsOf(which.ui.asked[1]), [['AAA', 'First work', undefined], ['BBB', 'Second work', undefined]]);
  assert.equal(which.ui.asked[1].placeHolder, 'Whose agents go in demo-repo? It is the folder of AAA and BBB.');
  assert.doesNotMatch(detailFor(which.ui, 'BBB'), /BBB's folder is/);

  // The files name a project the vault doesn't have: only a new one, whose key starts as that.
  const fresh = await run([], file(NEW, 'worker'), ['New project', KEEP], { AAA: other });
  assert.deepEqual(rowsOf(fresh.ui.asked[1]), [[NEW_ROW, undefined, 'a name and key of its own, then its agents']]);
  assert.equal(fresh.ui.asked[1].placeHolder, 'Whose agents go in demo-repo? The agents there work on NEW, and this vault has no such project.');
  assert.deepEqual([last(fresh.ui).box, last(fresh.ui).value], ['Add a Project: key', 'NEW']);

  // Nobody's: every project, one with no folder first, and one that works elsewhere after the new one.
  for (const files of [{}, mine]) {
    const free = await run([], files, [LEAVE], { AAA: other });
    assert.deepEqual(free.steps, [FOLDER, WHOSE]);
    assert.equal(last(free.ui).placeHolder, 'Whose agents go in demo-repo? No project uses this folder yet.');
    assert.deepEqual(rowsOf(last(free.ui)), [['BBB', 'Second work', 'no folder is saved for it'], [NEW_ROW, undefined, 'a name and key of its own, then its agents'], ['AAA', 'First work', `its folder is ${other}`]]);
  }
  const gone = await run([], {}, ['AAA', ...confirmed], { AAA: path.join(TEMP, 'gone') });
  assert.equal(gone.ui.asked[1].rows[0].label, 'AAA', 'a project whose folder is gone is not first');
  assert.doesNotMatch(detailFor(gone.ui, 'AAA'), /AAA's folder is/);
  const second = await run([], {}, ['AAA', ...confirmed], { AAA: other });
  assert.ok(detailFor(second.ui, 'AAA').includes(`AAA's folder is ${other}. Its workers go on starting there.`));
});

test("Add Agents' folder picker: the window's folders, free ones first, then the saved ones, then those sessions ran in, each with whose it is and once", async () => {
  const vault = await makeVault({ BBB: 'Second work', CCC: 'Third work' });
  const [first, free, named, saved, ran] = [repoWith({ 'packages/app/x': '' }, 'first'), repoWith({}, 'free'), repoWith(await agentsFor('BBB', ['worker']), 'named'), repoWith({}, 'saved'), repoWith({}, 'ran')];
  const archived = folder({}, 'archived');
  const ui = {
    sessions: [{ folder: ran, project: 'AAA' }, { folder: free, project: 'AAA' }, { folder: path.join(ran, '.claude', 'worktrees', 'w'), project: 'BBB' }, { folder: folder({}, 'old'), project: 'ARC' }],
  };
  command(ui, {
    vault,
    open: [vault, first, named, free],
    settings: { [PROJECTS]: { AAA: { folder: path.join(first, 'packages', 'app') }, BBB: { folder: saved }, CCC: { folder: path.join(TEMP, 'gone') }, ARC: { folder: archived } } },
  });
  await ui.agents.run();
  assert.deepEqual(ui.asked[0].rows.map((r) => [r.description, r.detail]), [
    [free, 'open in this window, no project uses it'],
    [first, 'the folder of AAA'],
    [named, 'has the agents of BBB'],
    [vault, undefined],
    [saved, 'the folder of BBB'],
    [ran, "sessions on AAA and BBB's items ran here"],
    ['the repo or folder the agents work in', undefined],
  ]);
});

test('the folders where sessions ran: a project with many sessions does not hide the folder of another one', () => {
  const at = (...parts) => path.join(TEMP, ...parts);
  const [busy, quiet] = [at('busy'), at('quiet')];
  const on = (time, folder, ...items) => ({ time, folder, items });
  // Not in order, some in worktrees of the repo, and the newest one on an item of both.
  const many = Array.from({ length: 30 }, (_, i) => on(100 + i, i % 2 ? at('busy', '.claude', 'worktrees', `w${i}`) : busy, `AAA-${i}`));
  const sessions = [on(1, quiet, 'BBB-1'), ...many, on(500, busy, 'AAA-1', 'BBB-2'), on(600, undefined, 'AAA-1'), on(700, at('other'), 'ARC-1', 'AAAB-1'), on(800, at('none'))];
  assert.deepEqual(sessionFolders(sessions, ['AAA', 'BBB']), [{ folder: busy, project: 'AAA' }, { folder: busy, project: 'BBB' }, { folder: quiet, project: 'BBB' }]);

  // 20 folders at most, the newest, and each with every project that worked there.
  const folders = Array.from({ length: 25 }, (_, i) => on(i, at(`r${i}`), `AAA-${i}`));
  const found = sessionFolders([...folders, on(0, at('r24'), 'BBB-1')], ['AAA', 'BBB']);
  assert.deepEqual(found.map((f) => path.basename(f.folder)), ['r24', 'r24', ...Array.from({ length: 19 }, (_, i) => `r${23 - i}`)]);
  assert.deepEqual(found.slice(0, 2).map((f) => f.project), ['AAA', 'BBB']);

  // Start a Worker counts the sessions of its one project.
  assert.deepEqual(sessionsOn(sessions, ['AAA']).map((f) => f.folder), [busy, ...many.map((s) => s.folder).reverse()]);
});

test('New project for this folder…: with one project in another repo it is the first row, and goes on to agents with the new key; the first project stays as it was', async () => {
  const vault = await makeVault();
  const [theirs, repo] = [repoWith(await agentsFor('AAA'), 'first'), repoWith()];
  const AAA = { folder: theirs, agent: 'worker' };
  const before = nothing(theirs).map((f) => [f, fs.statSync(path.join(theirs, f)).mtimeMs]);
  const ui = { answers: ['demo-repo', (() => (assert.equal(last(ui).rows[0].label, NEW_ROW), 'New project')), KEEP, KEEP, 'Add Project', ...AGENTS] };
  command(ui, { vault, open: [theirs, repo], settings: { [PROJECTS]: { AAA } } });
  await ui.agents.run();
  await waitFor(ui, () => /^Added /.test(last(ui).text ?? ''), 'the last message');
  assert.deepEqual(steps(ui).slice(0, 6).map(NAMED), [FOLDER, WHOSE, 'Add a Project: name', 'Add a Project: key', 'Add the project DR to the agent vault?', WAY]);
  assert.deepEqual(steps(ui).filter((s) => /: (folder|project)$/.test(s)).map(NAMED), [FOLDER, WHOSE], 'the folder or the project was asked for again');
  for (const role of ROLES) assert.equal(keyIn(repo, role), 'DR');
  assert.deepEqual(ui.updates.at(-1)[1], { AAA, DR: { folder: repo, agent: 'worker' } });
  assert.deepEqual(nothing(theirs).map((f) => [f, fs.statSync(path.join(theirs, f)).mtimeMs]), before);
  assert.deepEqual(last(ui).buttons, ['Tailor with Claude…']);

  // The folder is that project's now: nothing is asked, and it says whose the agents are.
  const again = { answers: ['demo-repo'] };
  command(again, { vault, open: [theirs, repo], settings: { [PROJECTS]: ui.settings[PROJECTS] } });
  await again.agents.run();
  await waitFor(again, () => /so nothing was added\. They work on the vault's project DR\. /.test(last(again).text ?? ''), 'the message');
  assert.equal(again.asked.length, 3, 'more was asked than the folder and the rules');
});

test('New project for this folder… left at any step changes nothing; with the setting not written, Add tries again', async () => {
  const other = repoWith({}, 'first');
  const settings = { [PROJECTS]: { AAA: { folder: other } } };
  for (const answers of [[], [KEEP], [KEEP, KEEP]]) {
    const [vault, repo] = [await makeVault(), repoWith()];
    const ui = { answers: ['demo-repo', 'New project', ...answers] };
    command(ui, { vault, open: [repo], settings });
    assert.equal(await ui.agents.run(), 'left');
    await settle();
    assert.deepEqual([projectFiles(vault), ui.updates, fs.existsSync(agentsOf(repo)), steps(ui).length], [START, [], false, 3 + answers.length]);
  }
  const repo = repoWith();
  let fails = 1;
  const ui = { answers: ['demo-repo', 'New project', KEEP, KEEP, 'Add Project', ...AGENTS], updateFails: () => fails-- > 0 };
  command(ui, { vault: await makeVault(), open: [repo], settings });
  await ui.agents.run();
  assert.match(step(ui, /could not be saved/).text, /^The project DR is in the agent vault, but its folder/);
  assert.deepEqual([keyIn(repo, 'worker'), ui.updates.map((u) => u[1].DR)], ['DR', [{ folder: repo, agent: 'worker' }]]);
});

test("New project for this folder…: a folder that is another project's by then gets no agents; with Add a Project still open it says so", async () => {
  const [vault, repo] = [await makeVault(), repoWith()];
  const files = await agentsFor('AAA', ['worker']);
  const put = () => {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), text);
    }
  };
  const ui = { answers: ['demo-repo', () => (put(), 'New project'), 'Second', KEEP, 'Add Project'] };
  command(ui, { vault, open: [repo] });
  await ui.agents.run();
  assert.equal(last(ui).text, 'The project SECO is in the agent vault. It has no agents yet. Once it has a folder of its own, run Add Agents to a Repo… and pick SECO.');
  assert.deepEqual([ui.updates, fs.readdirSync(agentsOf(repo)), projectFiles(vault)], [[], ['worker.md'], [...START, 'SECO.md']]);

  let release;
  const busy = { answers: [() => new Promise((r) => (release = r))] };
  const adder = command(busy, { vault: await makeVault(), open: [repoWith()] });
  const earlier = adder.run();
  await waitFor(busy, () => release, "Add a Project's folder picker");
  busy.answers.push('demo-repo', 'New project');
  await busy.agents.run();
  assert.equal(last(busy).text, 'No project was added: Add a Project to the Agent Vault is still open from an earlier start. Finish or close that first, then run Add Agents to a Repo… again.');
  release(undefined);
  await earlier;
});

test('right after Create Agent Vault its project is taken without a question, but only where nothing else says whose the folder is', async () => {
  const vault = await makeVault();
  const other = repoWith({}, 'first');
  const run = async (files, settings, made = { root: vault, project: 'AAA' }, root = vault) => {
    const ui = { answers: ['demo-repo'] };
    command(ui, { vault: root, open: [repoWith(files)], settings: { [PROJECTS]: settings } });
    await ui.agents.run(undefined, made);
    return NAMED(steps(ui)[1]);
  };
  assert.equal(await run({}, {}), WAY);
  // Without that, the only project is asked for too (user, in chat, 2026-12-31).
  assert.equal(await run({}, {}, null), WHOSE);
  assert.equal(await run({}, { AAA: { folder: other } }), WHOSE);
  assert.equal(await run(await agentsFor('NEW', ['worker']), {}), WHOSE);
  assert.equal(await run({}, {}, { root: other, project: 'AAA' }), WHOSE);
  const two = await makeVault({ BBB: 'Second work' });
  assert.equal(await run({}, {}, { root: two, project: 'AAA' }, two), WHOSE);
});

test('the confirmation names each file that stays and says something else than what was chosen, and nothing of one that says the same', async () => {
  const vault = await makeVault();
  const text = async (how, role, key = 'AAA') => ({ [`.claude/agents/${role}.md`]: (await roleTexts(EXT, { key, base: 'main', tests: '' }, how))[role] });
  const [PR, ASK, AUTO, IN] = [{ way: 'pull-requests' }, { way: 'local-branches', live: 'ask' }, { way: 'local-branches', live: 'auto' }, { way: 'in-the-folder', live: 'auto' }];
  /** The lines of the confirmation about files that stay. */
  const said = async (files, way, live, commands = '') => {
    const repo = repoWith(files);
    const ui = { answers: ['demo-repo', way, ...(live ? [live] : []), ...(live === 'Ask' ? [commands] : []), ...(way === 'In the folder' ? [KEEP] : [KEEP, KEEP])] };
    command(ui, { vault, open: [repo], settings: { [PROJECTS]: { AAA: { folder: repo } } } });
    await ui.agents.run();
    return step(ui, /^Add agents for AAA/).detail.split('\n').filter((l) => /^\S+\.md.* (stays? as|holds)/.test(l));
  };
  const LEAVES = "leaves changes outside the folder to Claude Code's permission mode.";
  const RULES = ' The rules offered next for the commands you named would make Claude Code ask for them too.';
  const mixed = { ...(await text(PR, 'worker')), ...(await text(AUTO, 'reviewer')) };
  assert.deepEqual(await said(mixed, 'Local branches', 'Ask', 'psql'), ['worker.md stays as it is and says Pull requests, not Local branches.', `reviewer.md stays as it is and ${LEAVES}${RULES}`]);
  assert.deepEqual(await said(mixed, 'Local branches', 'Ask'), ['worker.md stays as it is and says Pull requests, not Local branches.', `reviewer.md stays as it is and ${LEAVES}`], 'rules that are not offered are spoken of');
  assert.deepEqual(await said(mixed, 'Pull requests'), ['reviewer.md stays as it is and says Local branches, not Pull requests.']);
  assert.deepEqual(await said({ ...(await text(ASK, 'worker')), ...(await text(ASK, 'reviewer')) }, 'Local branches', 'Leave it'), ['worker.md and reviewer.md stay as they are and ask you before each change outside the folder.']);
  assert.deepEqual(await said({ ...(await text(IN, 'worker')), ...(await text(IN, 'reviewer')) }, 'Local branches', 'Ask', 'psql'), [
    'worker.md and reviewer.md stay as they are and say In the folder, not Local branches.',
    `worker.md and reviewer.md stay as they are and ${LEAVES.replace('leaves', 'leave')}${RULES}`,
  ]);
  assert.deepEqual(await said({ ...(await text(ASK, 'worker')), '.claude/agents/orchestrator.md': own('orchestrator') }, 'Local branches', 'Ask'), ["orchestrator.md stays as it is. SessionsAI can't read from it how work is done, so check that it fits."]);
  const [worker] = Object.values(await text(ASK, 'worker'));
  assert.deepEqual(await said({ '.claude/agents/worker.md': worker.replace("**A change waits for the user's yes.**", 'Ask me.') }, 'Local branches', 'Ask'), ["worker.md stays as it is. SessionsAI can't read from it what agents may do outside the folder, so check that it fits."]);
  assert.deepEqual(await said(await text(ASK, 'worker'), 'Local branches', 'Ask'), []);
  assert.deepEqual(await said({}, 'Local branches', 'Ask'), []);
});

test('Add Agents reads whose the files are again after Add, and a vault switched at any step stops it', async () => {
  const vault = await makeVault();
  const files = await agentsFor('NEW', ['reviewer']);
  const repo = repoWith();
  const late = {
    answers: ['demo-repo', 'AAA', ...AGENTS.slice(0, 4), () => {
      fs.mkdirSync(agentsOf(repo), { recursive: true });
      fs.writeFileSync(path.join(agentsOf(repo), 'reviewer.md'), files['.claude/agents/reviewer.md']);
      return 'Add';
    }],
  };
  command(late, { vault, open: [repo] });
  assert.equal(await late.agents.run(), 'failed');
  assert.equal(last(late).text, 'The agents could not be added. The folder has agents of another project by now. Nothing was added.');
  assert.deepEqual(fs.readdirSync(agentsOf(repo)), ['reviewer.md']);

  const [other, theirs] = [repoWith({}, 'first'), await agentsFor('AAA', ['worker'])];
  for (const [answers, inRepo] of [[['demo-repo'], {}], [['demo-repo', 'AAA'], {}], [['demo-repo', 'New project'], {}], [['demo-repo', 'Go On for AAA'], theirs]]) {
    const ui = { answers };
    const at = repoWith(inRepo);
    const second = await makeVault();
    const given = answers.at(-1);
    answers[answers.length - 1] = () => (ui.switchTo(second), given);
    command(ui, { vault, open: [at], settings: { [PROJECTS]: { AAA: { folder: other } } } });
    assert.equal(await ui.agents.run(), 'failed', given);
    assert.equal(last(ui).text, 'The agents could not be added. The agent vault folder setting changed in the meantime. Nothing was added.');
    assert.deepEqual([ui.updates, projectFiles(second), fs.existsSync(path.join(agentsOf(at), 'reviewer.md'))], [[], START, false]);
  }
});

// ------------------------------------------------------------------ moving a project's workers (SA-878)

const MOVE = "Move AAA's Workers Here…";
const USE = "Use for AAA's Workers";
const TAILOR_BUTTON = 'Tailor with Claude…';
/** The command's last message as it first came. */
const ended = (ui) => step(ui, /^Added |so nothing was added/);
/** Add Agents on `repo`, with `answers` after the folder, and `setting` as the projects' entries. Waits for `count` messages from its last one on. */
async function agentsIn(repo, vault, setting, answers, count = 1) {
  const ui = { answers: [path.basename(repo), ...answers] };
  command(ui, { vault, open: [repo], settings: { [PROJECTS]: setting } });
  await ui.agents.run();
  ui.after = () => ui.asked.slice(ui.asked.indexOf(ended(ui)));
  await waitFor(ui, () => ui.asked.some((a) => /^Added |so nothing was added/.test(a.text ?? '')) && ui.after().length >= count, `${count} messages at the end`);
  await settle(); // Nothing more is said or saved.
  return ui;
}

test("Move …'s Workers Here…: asked first, with both folders and what the setting gets; Cancel changes nothing, Move Here saves, and the old repo offers the way back", async () => {
  const vault = await makeVault();
  const [first, second] = [repoWith(await agentsFor('AAA'), 'first'), repoWith({}, 'second')];
  const before = { AAA: { folder: first, agent: 'builder' }, ZZZ: { folder: 'elsewhere', note: 'kept' } };
  const add = ['AAA', ...AGENTS, LEAVE];

  const cancelled = await agentsIn(second, vault, before, [...add, MOVE, LEAVE, LEAVE], 3);
  assert.ok(ended(cancelled).text.includes(` Start AAA's workers in this repo as worker from now on in place of builder in ${first}? `), ended(cancelled).text);
  assert.deepEqual(ended(cancelled).buttons, [MOVE, TAILOR_BUTTON]);
  const [, box, after] = cancelled.after();
  assert.deepEqual([box.text, box.buttons], [`Move AAA's workers from ${first} to ${second}?`, ['Move Here']]);
  assert.equal(
    box.detail,
    `The AAA entry in the claudeSessions.agentVault.projects setting gets the folder ${second} and the agent worker, in place of builder. Start a Worker goes by it from then on.\n\nAgents in ${first} stay there as they are. To move the workers back, run Add Agents to a Repo… for that folder, which then offers it.`,
  );
  assert.deepEqual([after.text, after.buttons], [`Nothing was changed: AAA's workers go on starting in ${first}. Claude can fit the agents there to how you work.`, [TAILOR_BUTTON]]);
  assert.deepEqual([cancelled.updates, cancelled.settings[PROJECTS]], [[], before]);

  // Run again there, with all three files: the offer is still there.
  const moved = await agentsIn(second, vault, before, ['Go On for AAA', LEAVE, MOVE, 'Move Here', LEAVE], 3);
  assert.match(ended(moved).text, /so nothing was added\./);
  assert.match(moved.after()[2].text, /^AAA's workers start in this repo as worker from now on\./);
  const now = { ...before, AAA: { folder: second, agent: 'worker' } };
  assert.deepEqual(moved.updates, [[PROJECTS, now, 1]]);

  const back = await agentsIn(first, vault, now, ['Go On for AAA', LEAVE, MOVE, 'Move Here', LEAVE], 3);
  assert.equal(back.after()[1].text, `Move AAA's workers from ${second} to ${first}?`);
  assert.deepEqual(back.updates, [[PROJECTS, { ...before, AAA: { folder: first, agent: 'worker' } }, 1]]);

  // Saved for this one already: nothing to offer.
  const same = await agentsIn(first, vault, back.settings[PROJECTS], [LEAVE, LEAVE]);
  assert.deepEqual(ended(same).buttons, [TAILOR_BUTTON]);
});

test('the question promises the way back only where a run in the old folder offers it; else it points to the setting', async () => {
  const vault = await makeVault({ BBB: 'Second work' });
  const files = await agentsFor('AAA');
  const { '.claude/agents/worker.md': _, ...noWorker } = files;
  const OFFERED = 'run Add Agents to a Repo… for that folder, which then offers it.';
  const BY_HAND = 'change the AAA entry in claudeSessions.agentVault.projects back yourself.';
  for (const [what, inOld, says, more] of [
    ['its own agents', files, OFFERED],
    ['a worker.md with an agent of another name', { ...files, '.claude/agents/worker.md': own('builder') }, BY_HAND],
    ['no worker.md', noWorker, BY_HAND],
    ['no agents', {}, BY_HAND],
    ["another project's agents", await agentsFor('BBB'), BY_HAND],
    ["another project's folder too", files, BY_HAND, (old) => ({ BBB: { folder: old } })],
  ]) {
    const [old, repo] = [repoWith(inOld, 'old'), repoWith(files)];
    const setting = { AAA: { folder: old, agent: 'builder' }, ...more?.(old) };
    const ui = await agentsIn(repo, vault, setting, ['Go On for AAA', LEAVE, MOVE, 'Move Here', LEAVE], 3);
    assert.equal(ui.after()[1].detail.split('\n\n')[1], `Agents in ${old} stay there as they are. To move the workers back, ${says}`, what);
    if (what === 'its own agents' || what.startsWith('a worker.md')) {
      const back = await agentsIn(old, vault, ui.settings[PROJECTS], ['Go On for AAA', LEAVE, LEAVE]);
      assert.equal(ended(back).buttons.includes(MOVE), says === OFFERED, what);
    }
  }
});

test("Use for … Workers stays, with no question, for a project with no folder, one that is gone, this one, or a folder in this repo; not with a worker.md of another name", async () => {
  const vault = await makeVault();
  const files = await agentsFor('AAA');
  for (const entry of [() => undefined, () => ({ folder: path.join(TEMP, 'gone'), agent: 'worker' }), (repo) => ({ folder: repo }), (repo) => ({ folder: path.join(repo, 'packages'), agent: 'worker' })]) {
    const repo = repoWith({ ...files, 'packages/x': '' });
    const setting = entry(repo) ? { AAA: entry(repo) } : {};
    const ui = await agentsIn(repo, vault, setting, [LEAVE, USE, LEAVE], 2);
    assert.deepEqual(ended(ui).buttons, [USE, TAILOR_BUTTON], JSON.stringify(setting));
    assert.ok(!ui.asked.some((a) => /^Move /.test(a.text ?? '')), 'it asked');
    assert.deepEqual(ui.updates.map((u) => u[1]), [{ AAA: { folder: repo, agent: 'worker' } }]);
  }
  const other = repoWith({ ...files, '.claude/agents/worker.md': own('someone') });
  const ui = await agentsIn(other, vault, { AAA: { folder: other } }, [LEAVE, LEAVE]);
  assert.ok(!ended(ui).buttons.includes(USE), 'an agent that is not there was offered');
});

test('a folder saved while the last message or the question is open is asked about too; another vault by then saves nothing', async () => {
  const vault = await makeVault();
  const [one, two] = [repoWith({}, 'one'), repoWith({}, 'two')];
  const save = (ui, folder) => void (ui.settings[PROJECTS] = { AAA: { folder, agent: 'worker' } });
  const run = async (answers, count, setting = {}) => {
    const repo = repoWith(await agentsFor('AAA'));
    const ui = { repo, answers: ['demo-repo', LEAVE, ...answers.map((a) => (typeof a === 'function' ? () => a(ui) : a))] };
    command(ui, { vault, open: [repo], settings: { [PROJECTS]: setting } });
    await ui.agents.run();
    const after = () => ui.asked.slice(ui.asked.indexOf(ended(ui)));
    await waitFor(ui, () => after().length >= count, 'the end');
    await settle();
    return { ui, repo, after: after() };
  };
  // Use for … was offered, since nothing was saved then.
  const meanwhile = await run([(ui) => (save(ui, one), USE), LEAVE, LEAVE], 3);
  assert.equal(meanwhile.after[1].text, `Move AAA's workers from ${one} to ${meanwhile.repo}?`);
  assert.deepEqual([meanwhile.ui.updates, meanwhile.ui.settings[PROJECTS]], [[], { AAA: { folder: one, agent: 'worker' } }]);

  // And again, when it is another one by the time of Move Here.
  const twice = await run([(ui) => (save(ui, one), USE), (ui) => (save(ui, two), 'Move Here'), 'Move Here', LEAVE], 4);
  assert.deepEqual(twice.after.slice(1, 3).map((a) => a.text), [one, two].map((from) => `Move AAA's workers from ${from} to ${twice.repo}?`));
  assert.deepEqual(twice.ui.updates.map((u) => u[1]), [{ AAA: { folder: twice.repo, agent: 'worker' } }]);

  const stale = await run([(ui) => (save(ui, one), USE), (ui) => ((ui.settings['agentVault.folder'] = 'another'), 'Move Here'), LEAVE], 4);
  assert.deepEqual([stale.after[2].text, stale.ui.updates], ['Nothing was saved: the agent vault folder setting has changed since.', []]);
});

test('"worktree": false goes by the three files; where they do not agree it is kept for the same folder and not taken to another', async () => {
  const vault = await makeVault();
  const first = repoWith({}, 'first');
  const way = async (how) => {
    const texts = await roleTexts(EXT, { key: 'AAA', base: 'main', tests: '' }, how);
    return Object.fromEntries(ROLES.map((r) => [`.claude/agents/${r}.md`, texts[r]]));
  };
  const branches = await agentsFor('AAA');
  const inFolder = await way({ way: 'in-the-folder', live: 'auto' });
  const mixed = { ...branches, '.claude/agents/reviewer.md': inFolder['.claude/agents/reviewer.md'] };
  const run = async (files, entry, button, moves) => {
    const repo = repoWith(files);
    const ui = { answers: ['demo-repo', ...(moves ? ['Go On for AAA'] : []), LEAVE, button, ...(moves ? ['Move Here'] : []), LEAVE] };
    command(ui, { vault, open: [repo], settings: { [PROJECTS]: { AAA: entry(repo) } } });
    await ui.agents.run();
    await waitFor(ui, () => (button ? ui.updates.length : ended(ui)), 'the end');
    await settle();
    const { folder, ...saved } = ui.updates[0]?.[1].AAA ?? {};
    assert.equal(folder, button && repo);
    return { saved, ui, detail: moves && step(ui, /^Move AAA's/).detail };
  };
  const worktree = false;
  const elsewhere = () => ({ folder: first, agent: 'worker', worktree });
  const here = (agent) => (repo) => ({ folder: repo, agent, worktree });

  const notTaken = await run(mixed, elsewhere, MOVE, true);
  assert.deepEqual(notTaken.saved, { agent: 'worker' });
  assert.ok(notTaken.detail.includes('"worktree": false, which has them start in the folder itself now, is taken out.'), notTaken.detail);
  assert.deepEqual((await run(mixed, here('builder'), USE)).saved, { agent: 'worker', worktree });
  assert.deepEqual(ended((await run(mixed, here('worker'), undefined)).ui).buttons, [TAILOR_BUTTON], 'it was offered with nothing to change');

  const taken = await run(inFolder, () => ({ folder: first, agent: 'worker' }), MOVE, true);
  assert.deepEqual(taken.saved, { agent: 'worker', worktree });
  assert.ok(taken.detail.includes('It also gets "worktree": false, so they start in the folder itself.'), taken.detail);
  assert.doesNotMatch((await run(inFolder, elsewhere, MOVE, true)).detail, /worktree/);
  assert.deepEqual((await run(branches, here('worker'), USE)).saved, { agent: 'worker' });

  // By the entry at the click, not the one there was when the message came.
  for (const [atFirst, atClick] of [[{ worktree }, {}], [{}, { worktree }]]) {
    const repo = repoWith(mixed);
    const entry = { folder: repo, agent: 'builder' };
    const ui = { answers: ['demo-repo', LEAVE, () => ((ui.settings[PROJECTS] = { AAA: { ...entry, ...atClick } }), USE), LEAVE] };
    command(ui, { vault, open: [repo], settings: { [PROJECTS]: { AAA: { ...entry, ...atFirst } } } });
    await ui.agents.run();
    await waitFor(ui, () => ui.updates.length, 'the save');
    assert.deepEqual(ui.updates[0][1].AAA, { folder: repo, agent: 'worker', ...atClick });
  }
});
