// SA-867: Tailor Agents with Claude…. out/vaultTailor.js and out/vaultTailorCommand.js on throwaway folders, with a fake
// vscode module. That the session starts, and how, is in activationTailor.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
const { AGENT_TEMPLATES_PATH, LIVE_CHOICES, ROLES, roleTexts, wayParts, WAYS } = require('../out/vaultAgents');
const { readAgents, tailorPrompt } = require('../out/vaultTailor');

const EXT = path.join(__dirname, '..');
const HOWS = WAYS.flatMap((way) => (way === 'pull-requests' ? [{ way }] : LIVE_CHOICES.map((live) => ({ way, live }))));
const TEMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-tailor-')));
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let made = 0;
/** A new folder with `agents` ({ 'worker.md': text }) in its agents folder. */
function folder(agents = {}) {
  const dir = path.join(TEMP, `f${++made}`);
  fs.mkdirSync(dir);
  for (const [name, text] of Object.entries(agents)) {
    fs.mkdirSync(path.join(dir, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude', 'agents', name), text);
  }
  return dir;
}
const agentsIn = (dir) => path.join(dir, '.claude', 'agents');
const everything = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => path.join(e.parentPath, e.name))
    .sort()
    .map((p) => [path.relative(dir, p), fs.lstatSync(p).isFile() ? fs.readFileSync(p, 'latin1') : null]);
/** The three files as Add Agents writes them. */
const written = async (how = { way: 'pull-requests' }) =>
  Object.fromEntries(Object.entries(await roleTexts(EXT, { key: 'APP', base: 'main', tests: 'npm test' }, how)).map(([role, text]) => [`${role}.md`, text]));
const older = (role) => `---\nname: ${role}\ndescription: Synthetic.\n---\n<!-- SessionsAI agent roles, template 1. This file is yours: change it to fit how you work. -->\n\n## The work\n\nMake a branch.\n`;
const own = '---\nname: mine\ndescription: Synthetic.\n---\n\nHow work is done here is my business.\n';
const all = (text) => Object.fromEntries(ROLES.map((role) => [`${role}.md`, typeof text === 'function' ? text(role) : text]));

test('the part Tailor may change is found by its heading in every file Add Agents can write, the same in the three roles, and is all that the way of working put there', async () => {
  assert.equal(HOWS.length, 5);
  for (const how of HOWS) {
    const files = await written(how);
    const read = (name) => fs.readFileSync(path.join(EXT, AGENT_TEMPLATES_PATH, 'ways', name), 'utf8').replace(/\r\n/g, '\n');
    const headings = [read(`${how.way}.md`), how.live ? read(`${how.way}-live-${how.live}.md`) : ''].flatMap((t) => t.match(/^#+ .*$/gm) ?? []);
    const parts = ROLES.map((role) => wayParts(files[`${role}.md`]));
    for (const [i, role] of ROLES.entries()) {
      const at = `${role} ${JSON.stringify(how)}`;
      assert.equal(parts[i].length, 1, at);
      assert.equal(parts[i][0], parts[0][0], at);
      assert.deepEqual(parts[i][0].match(/^#+ .*$/gm).sort(), [...headings].sort(), at);
      const text = files[`${role}.md`];
      assert.equal(wayParts(text.replace(/\n/g, '\r\n'))[0], parts[i][0], `${at}, with Windows line ends`);
      assert.match(text.slice(text.indexOf(parts[i][0]) + parts[i][0].length), /^## /, `${at}: the part doesn't end at a heading of its level`);
    }
  }
  assert.deepEqual(wayParts('## How work is done here'), ['## How work is done here']);
  assert.deepEqual(wayParts('## How work is done here, and there\n\n### How work is done here\n\nHow work is done here\n'), []);
});

test("which of a folder's agents can be tailored, and why the others can't", async () => {
  const files = await written();
  const twice = `${files['worker.md']}\n## How work is done here\n\nAgain.\n`;
  const { 'reviewer.md': _, ...two } = files;
  const ready = {
    'all three': [files, ['worker.md', 'reviewer.md', 'orchestrator.md'], /^$/],
    'with one missing': [two, ['worker.md', 'orchestrator.md'], /^$/],
    'with one of the user\'s own': [{ ...files, 'worker.md': own }, ['reviewer.md', 'orchestrator.md'], /^worker\.md has no part named "How work is done here"/],
    'with the heading twice in one': [{ ...files, 'worker.md': twice }, ['reviewer.md', 'orchestrator.md'], /^worker\.md has the heading "How work is done here" more than once/],
    'with others beside them': [{ ...files, 'helper.md': own }, ['worker.md', 'reviewer.md', 'orchestrator.md'], /^$/],
  };
  for (const [what, [agents, names, leftOut]] of Object.entries(ready)) {
    const found = await readAgents(agentsIn(folder(agents)));
    assert.deepEqual(found.files, names, what);
    assert.match(found.leftOut, leftOut, what);
  }

  const none = await readAgents(agentsIn(folder()));
  assert.equal(none.none, true);
  assert.match(none.refused, /^There are no agents to tailor: .+ has no worker\.md, reviewer\.md or orchestrator\.md\.$/);
  const refused = {
    'only others': [{ 'helper.md': own }, /^There are no agents to tailor/],
    'the first kind': [all(older), /^worker\.md, reviewer\.md and orchestrator\.md are of the first kind .+ Rename them so that they no longer end in \.md, such as worker\.md\.old, .+ Then run Add Agents to a Repo… for new ones, and tailor those\.$/],
    'one of the first kind': [{ 'reviewer.md': older('reviewer') }, /^reviewer\.md is of the first kind .+ such as reviewer\.md\.old, .+ for a new one, and tailor that\.$/],
    'both kinds': [{ ...files, 'worker.md': older('worker') }, /^worker\.md is of the first kind .+ reviewer\.md and orchestrator\.md have such a part, but the agents must all say the same .+ and tailor those\.$/],
    "the user's own": [all(own), /^worker\.md, reviewer\.md and orchestrator\.md have no part named "How work is done here", and that part is all Claude may change\.$/],
    'the heading twice in the only one': [{ 'worker.md': twice }, /^worker\.md has the heading "How work is done here" more than once/],
  };
  for (const [what, [agents, why]] of Object.entries(refused)) {
    const found = await readAgents(agentsIn(folder(agents)));
    assert.equal(found.files, undefined, what);
    assert.match(found.refused, why, what);
    assert.equal(found.none, what === 'only others' ? true : undefined, what);
  }
});

test('the prompt names the files, the part and its end, and leaves nothing to fill in', async () => {
  const text = await tailorPrompt(EXT, ['worker.md', 'orchestrator.md']);
  const flat = text.replace(/\s+/g, ' ');
  assert.doesNotMatch(text, /\{\{|\}\}|\r|\n$/);
  // The chat shows a line break as one, so a paragraph is one line.
  for (const line of text.split('\n')) assert.match(line, /^$|^Fit this|^\s*(\d\.|-) |^   If my answers/, `a line broken off: ${line}`);
  for (const part of [
    'They are in `.claude/agents/`: `worker.md` and `orchestrator.md`.',
    'from the line `## How work is done here` to just before the next line that starts with `## `',
    "Wait for my answers. Don't guess them.",
    "would move work from a git worktree for each item to this folder itself, or the other way round, don't write that",
    // A short answer to "What has to wait for your yes?" must not take a merge off the list.
    'What already waits for my yes, under `### What waits for the user`, stays on that list unless I say to take it off. What I name as waiting is added to the list and replaces nothing on it.',
    'Change only the part, in the files named above: no other file, in this folder or outside it, `.claude/settings.json` included, and nothing else outside this folder. Commit nothing.',
  ]) assert.ok(flat.includes(part), `the prompt doesn't say: ${part}`);
  // The list is named as every way of working has it.
  for (const how of HOWS) assert.equal((await written(how))['worker.md'].split('\n### What waits for the user\n').length, 2, JSON.stringify(how));
});

/**
 * The command with a fake VS Code. `ui.picks` answers the folder picker in turn, `ui.answers` the messages with buttons, and
 * `ui.asked` is every step in order. `ui.starts` has each session started, and `ui.start` is what the start gives.
 */
function tailor(ui, { settings = {}, workspace = [] } = {}) {
  Object.assign(ui, { asked: [], starts: [], ran: [], logs: [], ...ui });
  const say = (kind) => async (text, options, ...buttons) => {
    ui.asked.push({ kind, text, detail: options?.detail, buttons });
    return buttons.length ? ui.answers?.shift() : undefined;
  };
  const vscode = {
    commands: { executeCommand: async (...args) => void ui.ran.push(args) },
    workspace: { getConfiguration: () => ({ get: (k, d) => settings[k] ?? d }) },
    window: {
      showQuickPick: async (rows, o) => {
        ui.asked.push({ pick: o.title, placeHolder: o.placeHolder, rows });
        const pick = ui.picks?.shift();
        return typeof pick === 'function' ? pick(rows) : rows.find((r) => r.value === pick);
      },
      showOpenDialog: async () => undefined,
      showInformationMessage: say('info'),
      showWarningMessage: say('warning'),
      showErrorMessage: say('error'),
    },
  };
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    for (const name of ['vaultAgentsCommand', 'vaultTailorCommand']) delete require.cache[require.resolve(`../out/${name}`)];
    const { AgentTailor } = require('../out/vaultTailorCommand');
    const probe = { isDirectory: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isDirectory(), isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile() };
    return new AgentTailor({
      extensionRoot: EXT,
      probe,
      userAgents: () => path.join(TEMP, 'no-user', '.claude', 'agents'),
      workspaceFolders: () => workspace,
      start: async (s) => (ui.starts.push(s), typeof ui.start === 'function' ? ui.start() : (ui.start ?? true)),
      log: (l) => void ui.logs.push(l),
    });
  } finally {
    Module._load = originalLoad;
  }
}

test('the command: the folders of every project and the workspace, and a session in the one picked, with nothing written', async () => {
  const [first, second, open] = [folder(await written()), folder(), folder()];
  const before = [first, second, open].map(everything);
  const ui = { picks: [first] };
  const settings = { 'agentVault.projects': { APP: { folder: second }, NONE: {}, WEB: { folder: first } } };
  await tailor(ui, { settings, workspace: [open, first] }).run();
  assert.deepEqual(ui.asked.length, 1, JSON.stringify(ui.asked));
  assert.equal(ui.asked[0].pick, 'Tailor Agents with Claude: folder');
  assert.deepEqual(ui.asked[0].rows.slice(0, -1).map((r) => r.value), [second, first, open]);
  assert.doesNotMatch(JSON.stringify([ui.asked[0].placeHolder, ui.asked[0].rows.at(-1)]), /undefined|project/);
  assert.deepEqual(ui.starts, [{ cwd: first, name: `Tailor agents: ${path.basename(first)}`, prompt: await tailorPrompt(EXT, ['worker.md', 'reviewer.md', 'orchestrator.md']) }]);

  // Given its folder, as from Add Agents' last message, it asks nothing. A file that is left out is told of, once it started.
  const some = folder({ ...(await written()), 'worker.md': own });
  const given = {};
  await tailor(given).run(some);
  assert.equal(given.starts[0].prompt, await tailorPrompt(EXT, ['reviewer.md', 'orchestrator.md']));
  assert.deepEqual(given.asked.map((a) => a.kind), ['info']);
  assert.match(given.asked[0].text, /^Not every agent in .+ is tailored\. worker\.md has no part/);
  const refusedStart = { start: false };
  await tailor(refusedStart).run(some);
  assert.deepEqual([refusedStart.starts.length, refusedStart.asked], [1, []], 'a start that told why it failed is not followed by more');

  // Leaving the picker does nothing.
  const left = { picks: [undefined] };
  await tailor(left, { workspace: [first] }).run();
  assert.deepEqual([left.starts, left.asked.length], [[], 1]);
  assert.deepEqual([first, second, open].map(everything), before);
});

test("the command in a repo: a folder in it, or a worktree of it, stands for its main checkout, whose agents are the ones read", async () => {
  const repo = folder(await written());
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'Synthetic');
  const worktree = path.join(TEMP, 'worktree');
  git('worktree', 'add', '-q', '--detach', worktree);
  for (const from of [path.join(repo, '.claude'), worktree]) {
    const ui = {};
    await tailor(ui).run(from);
    assert.deepEqual(ui.starts.map((s) => s.cwd), [repo], `${from}: ${JSON.stringify(ui.asked)}`);
  }
});

test('a folder that can not be used starts nothing and is left as it was: the reason is said, another can be picked, and one without agents gets Add Agents…', async () => {
  const good = folder(await written());
  const cases = {
    'no agents': [folder(), /There are no agents to tailor/, ['Pick Another Folder', 'Add Agents…']],
    'agents of the first kind': [folder(all(older)), /Rename them .+ Then run Add Agents to a Repo…/, ['Pick Another Folder']],
    'agents of the user\'s own': [folder(all(own)), /no part named "How work is done here"/, ['Pick Another Folder']],
    'the vault': [good, /It is an agent vault/, ['Pick Another Folder'], { 'agentVault.folder': good }],
  };
  for (const [what, [dir, why, buttons, settings]] of Object.entries(cases)) {
    const before = everything(dir);
    const ui = { picks: [dir] };
    await tailor(ui, { workspace: [dir], settings }).run();
    const told = ui.asked.at(-1);
    assert.deepEqual([told.kind, told.text, told.buttons], ['warning', `${dir} can't be used.`, buttons], what);
    assert.match(told.detail, why, what);
    assert.match(told.detail, / Nothing was changed\.$/, what);
    assert.deepEqual([ui.starts, everything(dir)], [[], before], what);
  }

  const bare = cases['no agents'][0];
  const another = { picks: [bare, good], answers: ['Pick Another Folder'] };
  await tailor(another, { workspace: [bare, good] }).run();
  assert.deepEqual([another.starts.map((s) => s.cwd), another.ran], [[good], []]);
  const add = { answers: ['Add Agents…'] };
  await tailor(add).run(bare);
  assert.deepEqual([add.asked[0].buttons, add.starts, add.ran], [['Add Agents…'], [], [['claudeSessions.vault.addAgents']]]);
});

test('a start that fails is told and logged, and the command run again while it asks something does nothing', async () => {
  const good = folder(await written());
  const failing = { start: () => Promise.reject(new Error('a synthetic failure')) };
  await tailor(failing).run(good);
  assert.deepEqual(failing.asked.map((a) => [a.kind, a.text]), [['error', 'The agents could not be tailored. a synthetic failure']]);
  assert.deepEqual(failing.logs, ['Tailor agents: a synthetic failure']);

  let leave;
  const ui = { picks: [() => new Promise((r) => (leave = r))] };
  const command = tailor(ui, { workspace: [good] });
  const first = command.run();
  await command.run(good);
  // Add Agents' last message is told, so that it can keep its button.
  assert.equal(command.tryRun(good), false);
  leave(undefined);
  await first;
  assert.deepEqual([ui.asked.length, ui.starts], [1, []]);
  await command.run(good);
  assert.equal(ui.starts.length, 1, 'it stayed busy');
  assert.equal(command.tryRun(good), true);
  for (let i = 0; i < 500 && ui.starts.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ui.starts.map((s) => s.cwd), [good, good]);
});
