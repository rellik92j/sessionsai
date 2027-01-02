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
const { listCopilotAgents, parseCopilotAgent } = require('../out/copilotAgents');
const { AGENT_TEMPLATES_PATH, baseProblem, checkRepo, fillIn, howWorkIn, LIVE_CHOICES, repoDefaults, repoState, ROLES, roleTexts, WAYS, waysFor, writeRoles } = require('../out/vaultAgents');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { agentVaultEntry, SERVER_MAIN_PATH } = require('../out/vaultServer');
const { namedRules } = require('../out/vaultAgentRules');
const { readHook } = require('../out/vaultCopilotHook');
const { defaultAgent } = require('../out/vaultWorker');

const EXT = path.join(__dirname, '..');
const { BriefVaultService } = require('./helpers/briefVault');
const TEMPLATES = Object.fromEntries(ROLES.map((r) => [r, fs.readFileSync(path.join(EXT, AGENT_TEMPLATES_PATH, `${r}.md`), 'utf8').replace(/\r\n/g, '\n')]));
const BLANKS = { key: 'APP', base: 'main', tests: 'npm test' };
/** Every text that goes into a role, by its file's name. */
const WAY_TEXTS = Object.fromEntries(fs.readdirSync(path.join(EXT, AGENT_TEMPLATES_PATH, 'ways')).map((f) => [`ways/${f}`, fs.readFileSync(path.join(EXT, AGENT_TEMPLATES_PATH, 'ways', f), 'utf8').replace(/\r\n/g, '\n')]));
const PULL_REQUESTS = { way: 'pull-requests' };
const HOWS = WAYS.flatMap((way) => (way === 'pull-requests' ? [PULL_REQUESTS] : LIVE_CHOICES.map((live) => ({ way, live }))));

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
/** What `checkRepo` says of a folder the agents can go in. */
async function placeOf(dir, more) {
  const place = await checkRepo(dir, limits(more));
  assert.equal(place.refused, undefined);
  return place;
}
const filled = () => roleTexts(EXT, BLANKS, PULL_REQUESTS);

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

const flat = (text) => text.replace(/\s+/g, ' ');
/** The text under `heading` in a role's file, up to the next heading of its level or above. */
const under = (text, heading) => {
  const parts = text.split(/^(?=#{2,3} )/m).filter((p) => p.startsWith(`### ${heading}\n`));
  assert.equal(parts.length, 1, `"${heading}" is there ${parts.length} times`);
  return flat(parts[0]);
};

test('every way of working, with each choice for live systems, gives three agents with nothing left to fill in, and a worktree only where one is wanted', async () => {
  assert.equal(HOWS.length, 5);
  assert.equal(Object.keys(WAY_TEXTS).length, 7, 'a text no way uses, or one without a test');
  for (const how of HOWS) {
    for (const tests of ['npm test', '']) {
      const texts = await roleTexts(EXT, { ...BLANKS, tests }, how);
      const parts = ROLES.map((role) => /^## How work is done here\n[\s\S]*?(?=^## )/m.exec(texts[role])?.[0]);
      const name = JSON.stringify([how, tests]);
      assert.ok(parts[0] && parts.every((p) => p === parts[0]), `${name}: the part is not one text in all three`);
      for (const role of ROLES) {
        const text = texts[role];
        const at = `${role} ${name}`;
        const front = /^---\n([\s\S]*?)\n---\n/.exec(text)[1];
        const agent = parseAgentFrontmatter(text);
        assert.equal(agent.name, role, at);
        assert.match(agent.description, /agent vault's APP project/, at);
        assert.doesNotMatch(text, /\{\{|\}\}|\r|\n\n\n/, at);
        assert.ok(!front.split('\n').includes(''), `${at}: an empty line in the frontmatter`);
        assert.equal(front.split('\n').filter((l) => l === 'isolation: worktree').length, role !== 'orchestrator' && how.way !== 'in-the-folder' ? 1 : 0, at);
        // The roles send an agent to these by name.
        for (const h of ['Starting an item', 'Checking', 'Handing it over', 'Reviewing', 'After the yes', 'What waits for the user']) under(text, h);
        assert.equal(text.includes('### Changes outside the folder'), how.way !== 'pull-requests', at);
        // Copilot CLI makes no worktree for an agent, so the text has it make one (SA-881).
        for (const [h, name, from] of [['Starting an item', 'worker', '<start>'], ['Reviewing', 'reviewer', '<commit>']]) {
          const step = under(text, h);
          if (how.way === 'in-the-folder') assert.doesNotMatch(step, /Copilot|worktree add/, at);
          else {
            assert.match(step, new RegExp(`^### ${h} (?:If the handoff .+as below\\. )?1\\. \\*\\*In Copilot CLI, get a worktree first.+first message names one.+\`git rev-parse --path-format=absolute --git-dir --git-common-dir\`.+\`git rev-parse --show-toplevel\`.+\`git worktree add --detach "<top folder>/\\.claude/worktrees/${name}-<item key in lower case>" ${from}\`.+If that folder is there already, end its name in \`-2\`\\..+\`cd <full path of your worktree>\`.+ 2\\. Work only in the folder you were started in`), at);
            // A relative path would put the worktree under the subfolder a session was started in (SA-891).
            assert.doesNotMatch(step, /worktree add --detach "?\.claude/, at);
          }
        }
        if (how.way === 'in-the-folder') assert.doesNotMatch(text, /`main`|isolation: /, at);
        else assert.match(text, /\*\*Base branch:\*\* `main`/, at);
        assert.match(flat(text), tests ? /\*\*(Tests|Checks):\*\* `npm test`/ : how.way === 'in-the-folder' ? /\*\*Checks:\*\* none set here\. Check as \*\*Checking\*\* says/ : /\*\*Tests:\*\* not set here\. Find them/, at);
      }
      if (how.way === 'pull-requests') continue;
      const live = under(texts.worker, 'Changes outside the folder');
      // A first message the user or an orchestrator wrote may ask for one all the same.
      assert.match(under(texts.worker, 'Handing it over'), /as far as a worker goes\. It opens no pull request and pushes nothing, also when its first message asks for a pull request\./, name);
      assert.equal(/A change waits for the user's yes/.test(live), how.live === 'ask', name);
      assert.equal(/You make the changes the item asks for yourself/.test(live), how.live === 'auto', name);
      // A copy of live data is never committed, and what has no way back waits in both.
      assert.match(live, /A copy of live data[^.]* isn't committed/, name);
      if (how.live === 'auto') {
        assert.match(live, /If you can't make one, that change waits for the user's yes/, name);
        assert.match(live, /A way back counts only if it would bring back exactly what was there\..+One that wouldn't counts as none/, name);
        // After the yes, how things are is compared with what the handoff says.
        assert.match(live, /that change waits for the user's yes\. Write in the handoff the exact command,.+how things are now, the check, and that there is no way back/, name);
        assert.match(flat(texts.worker), /Read how things are now\. If that is no longer what the handoff says, stop/, name);
      }
      // Ask first has the copy wait as well, so the handoff can't say where it is, only where it will be.
      assert.equal(/waits for the same yes: it is the first step of what you prepare, and the change itself runs only once the copy is there\. Say in the handoff where the copy will be/.test(live), how.live === 'ask', name);
      assert.doesNotMatch(live, /without a yes/, name);
      if (how.way !== 'local-branches') continue;
      // A change outside the folder has its place beside a merge, and an item may have no merge at all.
      assert.match(live, /the exact command, the folder to run it in,.+whether it comes before or after the merge/, name);
      assert.match(live, /One in your worktree is lost with the worktree, so it is no way back: put it somewhere that outlasts the worktree, outside the repo/, name);
      assert.equal(/Making it is a change outside the folder too, so it waits/.test(live), how.live === 'ask', name);
      if (how.live === 'auto') {
        assert.match(live, /For a change already made,\*\* the yes says that the result is right/, name);
      }
      assert.match(under(texts.worker, 'Handing it over'), /has no commit and nothing to merge/, name);
      assert.match(under(texts.reviewer, 'Reviewing'), /there is no commit,.+review the change as \*\*Changes outside the folder\*\* says/, name);
      assert.match(under(texts.reviewer, 'Reviewing'), /If the item has such a change as well, check both: the change as that part says, and the commit as below/, name);
      assert.match(under(texts.orchestrator, 'After the yes'), /One with nothing to merge is `done` once its change outside the folder is made and checked/, name);
    }
  }
});

// Each rule of the files Add Agents wrote before the roles were split from the way of working (SA-863, template 1), as a
// pattern both have to meet: the fixture shows that the rule was there, the new file that it still is.
const RULES = {
  worker: {
    'the vault rules come first': /Before anything else, call `vault_get_protocol` and follow/,
    'no vault tools, no work': /don't have the `agent-vault` tools, say so and stop/,
    'the item named and no other': /names an item, work on that one and no other\. If someone else has it, change nothing/,
    'taking over an item': /told to go on with an item that a worker already has, take it over\..+Take the name in its assignee/,
    'its own folder': /Work only in the folder you were started in\. Never switch another checkout/,
    'a branch from the latest base': /Make a branch from the latest `main`: the remote's, after `git fetch`/,
    'the claim, by branch': /Claim the item as `worker@<branch>`\. If the claim is refused, leave the branch with `git switch --detach` and delete it with `git branch -d <branch>`/,
    'tests before': /Install them, then run the tests before you change anything/,
    'read first, ask rather than guess': /before you change it\. If the item turns out to be wrong, or leaves a choice that is the user's, ask as the rules say instead of guessing/,
    'every line of Done when': /Meet every line of the item's `Done when:`/,
    'new tests': /add or change tests for what now behaves differently/i,
    'tests after': /run the tests again when you are done/i,
    'no untrue claims': /Never call something (tested|checked) that you didn't run/,
    'a pull request into base': /push your branch and open a pull request into `main`/,
    'without GitHub, a commit': /If not, leave the work committed on your branch and say so in the handoff, with the branch and its last commit/,
    'without GitHub, no further': /That is as far as you go, also when your first message asks for a pull request/,
    'an open branch elsewhere': /start from its last commit with `git switch --detach`,? and push with `git push origin HEAD:<branch>`/,
    'links and test results in the handoff': /Link the branch and the pull request.+test results/,
    'then in_review': /move the item to `in_review`/,
    'a report': /End with a short report: the item,.+what you didn't check/,
    'never merge': /(Never merge, push to `main`, tag, release, publish or deploy|A worker never does\..+What waits for the user Merging, pushing to `main`, tagging, releasing, publishing and deploying\..+never take a step that waits for the user)/,
  },
  reviewer: {
    'the vault rules come first': /Before anything else, call `vault_get_protocol`/,
    'claims nothing': /You claim no item and move none/,
    'its own folder': /Work only in the folder you were started in/,
    'the commit, not the branch': /Check out the commit without its branch \(`git switch --detach <commit>`\), after `git fetch` if there is a remote/,
    'runs the tests itself': /Install the dependencies and run the tests yourself/,
    'reads all changes': /Read all the changes since `main`, not only the handoff/,
    'Done when': /each line of `Done when:` is met by something in the/,
    'tests that would fail': /pass, and would fail without the change/,
    'nothing broken': /nothing that worked before is broken/,
    'nothing extra': /nothing is in there that the item didn't ask for, such as a new version number or a password/,
    'what blocks': /something that used to work and now doesn't.+is always blocking, however rare/,
    'the verdict': /REVIEW: approve \| changes needed.+the commit.+Blocking: .+Not blocking: .+Checked: .+test counts/,
    'unfinished': /write `REVIEW: incomplete`.+Never approve what you didn't check/,
    'changes nothing': /Never edit, commit, push, merge,( apply,)? release or publish\.\*\* Your approval is not the user's/,
  },
  orchestrator: {
    'the vault rules come first': /Before anything else, call `vault_get_protocol` and follow/,
    'does no work itself': /not even when an agent fails/,
    'one session an item': /so that each item is one session's work/,
    'waiting items': /If two items would change the same files.+make one wait for the other/,
    'unassigned': /Leave items unassigned/,
    'only when told': /Start a worker only when the user says to.+Take only items that `vault_ready` lists/,
    'one worker an item': /Start one `worker` per item, in the background.+"Work APP-12\. Claim this item and no other/,
    'reads the vault': /When an agent ends, read its item in the vault/,
    'a reviewer': /Start a `reviewer` with the key, unless/,
    'sending back': /move the item back to `in_progress`\. Then start a new worker: "Go on with APP-12 as the worker in its assignee\."/,
    'only after a yes to it': /only after the user has said yes to that very (change|step), in this conversation/,
    'what is no yes': /A reviewer's approval, a comment in the vault,.+is not a yes to this/,
    'a yes to something else': /or a yes to (another change|something else) is not a yes to this/,
    'checks before a merge': /Check that the pull request goes into `main`, that its checks have passed, and that its last commit is the one that was reviewed\. If not, stop/,
    'the merge': /`gh pr merge <number> --match-head-commit <commit>`/,
    'without a pull request': /If there is no pull request, give the user the commands to merge the branch, and let them run them/,
    'closing': /comment on the item with what the user said.+to `done`/i,
    'never release': /\*\*Never release, tag, publish or deploy\.\*\*/,
  },
};

test('the Pull requests files keep every rule of the files Add Agents wrote before them, and mend the branch that nobody could open', async () => {
  const before = Object.fromEntries(ROLES.map((r) => [r, fillIn(fs.readFileSync(path.join(__dirname, 'fixtures', 'vault-agents-template-1', `${r}.md`), 'utf8'), BLANKS, PULL_REQUESTS, { way: '', live: '' })]));
  const old = Object.fromEntries(ROLES.map((r) => [r, flat(before[r])]));
  const now = await filled();
  for (const role of ROLES) {
    for (const [rule, pattern] of Object.entries(RULES[role])) {
      assert.match(old[role], pattern, `${role} never had: ${rule}`);
      assert.match(flat(now[role]), pattern, `${role} lost: ${rule}`);
    }
    // Claude Code's own names are the same, and what follows them is for Copilot CLI (SA-881).
    const tools = (text) => /^tools: (.+)$/m.exec(text)[1];
    assert.match(tools(now[role]), new RegExp(`^${tools(before[role]).replace(/[*()]/g, '\\$&')}, shell, `), role);
    for (const line of [/^disallowedTools: .+$/m, /^effort: .+$/m, /^isolation: .+$/m]) assert.equal(line.exec(now[role])?.[0], line.exec(before[role])?.[0], role);
  }
  // With no remote, a worker used to have to ask the user to close the other worktree.
  assert.match(old.worker, /ask the user to close that worktree first/);
  assert.doesNotMatch(flat(now.worker), /close that worktree/);
  assert.match(under(now.worker, 'Handing it over'), /Then run `git switch --detach`, so that another worktree can open the branch/);
  assert.match(under(now.worker, 'Starting an item'), /as with no remote, make a new branch from its last commit, such as `<branch>-2`\. Keep the name in the assignee/);
});

test("the templates' tools: every vault tool named is in the bundled server, the four that can't be taken back are withheld, and the reviewer can only read and comment", async () => {
  const server = await connect(agentVaultEntry({ execPath: process.execPath, serverPath: path.join(EXT, SERVER_MAIN_PATH), vaultDir: await makeVault(), history: false }));
  try {
    const tools = new Set((await server.tools()).map((t) => t.name));
    const field = (role, name) => (new RegExp(`^${name}: (.+)$`, 'm').exec(TEMPLATES[role])?.[1] ?? '').split(/, (?![^(]*\))/).filter(Boolean);
    for (const role of ROLES) {
      const named = [...TEMPLATES[role].replace(/mcp__agent-vault__/g, ' ').matchAll(/\bvault_[a-z_]+/g)].map((m) => m[0]);
      assert.ok(named.includes('vault_get_protocol'), `${role} is not told of the rules`);
    }
    for (const [file, text] of Object.entries({ ...TEMPLATES, ...WAY_TEXTS })) {
      for (const [t] of text.replace(/mcp__agent-vault__/g, ' ').matchAll(/\bvault_[a-z_]+/g)) assert.ok(tools.has(t), `the server has no ${t}, which ${file} names`);
    }
    const withheld = ['vault_delete_item', 'vault_delete_project', 'vault_move_item_to_project', 'vault_rename_project'].map((t) => `mcp__agent-vault__${t}`);
    for (const role of ['orchestrator', 'worker']) {
      assert.deepEqual(field(role, 'disallowedTools'), withheld);
      assert.ok(field(role, 'tools').includes('mcp__agent-vault__*'));
    }
    assert.ok(field('orchestrator', 'tools').includes('Agent(worker, reviewer)'));
    assert.ok(!field('orchestrator', 'tools').some((t) => /^(Edit|Write)$/.test(t)));
    // Copilot CLI drops a name it doesn't know, and nothing takes a tool out again there: each vault tool is named, less the four (SA-881).
    const copilot = (role) => field(role, 'tools').slice(field(role, 'tools').indexOf('shell'));
    const inCopilot = [...tools].filter((t) => !withheld.includes(`mcp__agent-vault__${t}`)).map((t) => `agent-vault/${t}`).sort();
    assert.equal(inCopilot.length, tools.size - 4);
    assert.deepEqual([copilot('worker')[0], ...copilot('worker').slice(1).sort()], ['shell', ...inCopilot]);
    assert.deepEqual([...copilot('orchestrator').slice(0, 3), ...copilot('orchestrator').slice(3).sort()], ['shell', 'task', 'ask_user', ...inCopilot]);
    const vault = ['get_protocol', 'get_item', 'list_items', 'add_comment'].map((t) => `mcp__agent-vault__vault_${t}`);
    assert.deepEqual(field('reviewer', 'tools'), ['Read', 'Glob', 'Grep', 'Bash', 'PowerShell', ...vault, 'shell', ...vault.map((t) => t.replace('mcp__agent-vault__', 'agent-vault/'))]);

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

test('every agent is one Copilot CLI loads, with the fields it has for the role, and none names a model (SA-881)', async () => {
  const repo = repoWith();
  const fields = {
    worker: ['include-custom-instructions: true'],
    reviewer: ['reasoning-effort: high', 'include-custom-instructions: true', 'strict-tools-list: true'],
    // A plain Copilot session would hand it work by itself otherwise.
    orchestrator: ['disable-model-invocation: true'],
  };
  const COPILOT_ONLY = /^(include-custom-instructions|strict-tools-list|reasoning-effort|disable-model-invocation|model): /;
  for (const how of HOWS) {
    const texts = await roleTexts(EXT, BLANKS, how);
    for (const role of ROLES) {
      assert.equal(parseCopilotAgent(texts[role])?.name, role);
      const front = /^---\n([\s\S]*?)\n---\n/.exec(texts[role])[1].split('\n');
      assert.deepEqual(front.filter((l) => COPILOT_ONLY.test(l)), fields[role], role);
    }
  }
  await writeRoles(path.join(repo, '.claude', 'agents'), ROLES, await filled());
  const agents = await listCopilotAgents(repo, undefined, path.join(TEMP, 'no-home'));
  assert.deepEqual(agents.map((a) => [a.name, a.folder, a.forCopilot]), ['orchestrator', 'reviewer', 'worker'].map((r) => [r, '.claude/agents', true]));
});

test('the templates name no person, machine path or private project, and never merge, release or publish without the user', () => {
  for (const [role, text] of Object.entries({ ...TEMPLATES, ...WAY_TEXTS })) {
    if (role in TEMPLATES) assert.match(text, /<!-- SessionsAI agent roles, template 2\. /);
    for (const bad of [/[A-Za-z]:[\\/]/, /\/(Users|home)\//, /\bSA-|\bTV\b|\bSA\b/, /todo-vault/, new RegExp(`\\b${os.userInfo().username}\\b`, 'i')]) {
      assert.doesNotMatch(text, bad, role);
    }
  }
  const line = { worker: /\*\*Never release, publish or deploy, and never take a step that waits for the user under "What waits for the user"\.\*\*/, reviewer: /\*\*Never edit, commit, push, merge, apply, release or publish\.\*\*/, orchestrator: /\*\*Never release, tag, publish or deploy\.\*\*/ };
  for (const role of ROLES) assert.match(TEMPLATES[role], line[role]);
  // Git doesn't delete the branch that is checked out.
  for (const way of ['pull-requests', 'local-branches']) assert.match(WAY_TEXTS[`ways/${way}.md`], /claim is refused, leave the branch with `git switch --detach` and delete\s+it\s+with `git branch -d <branch>`/);
  assert.match(TEMPLATES.orchestrator, /\*\*Act only after the user has said yes to that very step, in this conversation\.\*\*/);
});

test('filling in: values as they are, whatever is in them', async () => {
  const odd = { key: 'APP', base: 'a`b', tests: "make $& {{KEY}} {{WAY}} {{LIVE}} $'" };
  const texts = { way: 'way {{BASE}} $& [{{LIVE}}]\r\n', live: 'live {{KEY}}\r\n' };
  const template = 'x\r\n{{FRONTMATTER}}\r\n{{KEY}} {{WAY}} {{TESTS}} {{OTHER}}\r\n';
  const rest = "APP way ``a`b`` $& [live APP] `make $& {{KEY}} {{WAY}} {{LIVE}} $'` {{OTHER}}\n";
  assert.equal(fillIn(template, odd, { way: 'local-branches', live: 'ask' }, texts), `x\nisolation: worktree\n${rest}`);
  assert.equal(fillIn(template, odd, { way: 'in-the-folder', live: 'ask' }, texts), `x\n${rest}`);
  const none = await roleTexts(EXT, { ...BLANKS, tests: '' }, PULL_REQUESTS);
  assert.match(none.worker, /\*\*Tests:\*\* not set here\. Find them in the repo's own instructions, and say what you ran\./);
});

// ------------------------------------------------------------------ the repo

test('a folder in a repo, or a worktree of it, stands for its main checkout', async () => {
  const repo = repoWith({ 'src/app.js': 'v1' });
  const worktree = path.join(TEMP, `f${++made}`);
  git(repo, 'worktree', 'add', '-q', '--detach', worktree);
  for (const dir of [repo, path.join(repo, 'src'), worktree]) {
    assert.deepEqual(await checkRepo(dir, limits()), { repo, dir: path.join(repo, '.claude', 'agents'), git: 'commits', remote: false });
  }
  // A Git variable VS Code was started with names another repository, and is not asked.
  process.env.GIT_DIR = path.join(repoWith(), '.git');
  try {
    assert.equal((await checkRepo(repo, limits())).repo, repo);
  } finally {
    delete process.env.GIT_DIR;
  }
});

test('where the agents may not go: a vault, the user\'s own folder, a link, a folder that is gone, a .git that leads nowhere or is damaged, and a repo Git can not be run in; each is left as it was', async () => {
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
  const emptyGit = folder({ 'notes.md': 'v1', 'sub/x': '' });
  fs.mkdirSync(path.join(emptyGit, '.git'));
  const intoEmptyGit = path.join(folder(), 'notes');
  fs.symlinkSync(path.join(emptyGit, 'sub'), intoEmptyGit, 'junction');
  const noHead = repoWith();
  fs.rmSync(path.join(noHead, '.git', 'HEAD'));
  const cases = [
    // Git's message for these is the one for a folder without Git.
    [emptyGit, {}, /Git could not read it: .*not a git repository \(/],
    [path.join(emptyGit, 'sub'), {}, /Git could not read it: .*not a git repository \(/],
    // Git goes up from the folder a link leads to, not from the link.
    [intoEmptyGit, {}, /Git could not read it: .*not a git repository \(/],
    [noHead, {}, /Git could not read it: .*not a git repository \(/],
    [folder({ '.git': `gitdir: ${path.join(TEMP, 'nowhere')}\n` }), {}, /Git could not read it: /],
    // Without Git too.
    [folder({ 'agents/mine.md': agentFile('mine') }), (dir) => ({ userAgents: path.join(dir, 'agents') }), /would be your own/],
    [vault, { vault }, /is an agent vault/],
    [path.join(vault, 'items'), { vault }, /is an agent vault/],
    [other, { vault }, /is an agent vault/],
    [home, { userAgents: path.join(home, '.claude', 'agents') }, /would be your own/],
    [config, { userAgents: path.join(config, 'agents') }, /would be your own/],
    [linked, {}, /agents is a link to /],
    [broken, {}, /\.claude is a link to nothing/],
  ];
  for (const [dir, more, why] of cases) {
    const before = everything(dir);
    assert.match((await checkRepo(dir, limits(typeof more === 'function' ? more(dir) : more))).refused ?? '', why);
    assert.deepEqual(everything(dir), before);
  }
  assert.match((await checkRepo(gone, limits())).refused ?? '', /There is no folder there/);
  assert.ok(!fs.existsSync(gone));
  const PATH = process.env.PATH;
  process.env.PATH = folder();
  try {
    assert.match((await checkRepo(home, limits())).refused, /Git could not be run/);
  } finally {
    process.env.PATH = PATH;
  }
});

test('a folder without Git, and a repo with no commit, are places for the agents, and say why no item can have a branch there', async (t) => {
  const plain = folder({ 'notes.md': 'v1', 'package.json': '{"scripts":{"test":"node --test"}}' });
  const none = await placeOf(plain);
  assert.deepEqual({ ...none, noBranches: undefined }, { repo: plain, dir: path.join(plain, '.claude', 'agents'), git: 'none', remote: false, noBranches: undefined });
  assert.match(none.noBranches, /in no Git repository\..+make a first commit\.$/);
  // A link in a repo to a folder outside it: Git goes up from that folder, and finds no repo.
  const link = path.join(repoWith(), 'notes');
  fs.symlinkSync(plain, link, 'junction');
  const outside = await placeOf(link);
  assert.deepEqual([outside.repo, outside.git, outside.noBranches], [link, 'none', none.noBranches]);
  const empty = folder({ 'notes.md': 'v1' });
  git(empty, 'init', '-q');
  const unborn = await placeOf(empty);
  assert.deepEqual([unborn.git, unborn.remote], ['empty', false]);
  assert.match(unborn.noBranches, /no commit yet/);
  assert.deepEqual((await repoState(unborn, NO_USER)).ignored, { roles: [] });

  // Where Git isn't installed, a folder with no .git from it up is one without Git. From here on nothing asks Git.
  const PATH = process.env.PATH;
  process.env.PATH = folder();
  try {
    assert.match((await placeOf(plain)).noBranches, /Git could not be run/);
    const defaults = await repoDefaults(none, 'in-the-folder');
    assert.deepEqual([defaults.base, [...defaults.branches], defaults.tests], ['', [], 'npm test']);
    const state = await repoState(none, NO_USER);
    assert.deepEqual([state.ignored, state.agentsInGit, state.files.map((f) => f.exists)], [{ roles: [] }, false, [false, false, false]]);
  } finally {
    process.env.PATH = PATH;
  }

  // The order the ways are offered in: the first is what the folder shows, and never one that can't be used.
  const remote = repoWith();
  git(remote, 'remote', 'add', 'origin', 'https://example.com/none.git');
  git(empty, 'remote', 'add', 'origin', 'https://example.com/none.git');
  for (const [dir, order] of [
    [remote, ['pull-requests', 'local-branches', 'in-the-folder']],
    [repoWith(), ['local-branches', 'pull-requests', 'in-the-folder']],
    [plain, ['in-the-folder', 'pull-requests', 'local-branches']],
    [empty, ['in-the-folder', 'pull-requests', 'local-branches']],
  ]) assert.deepEqual(waysFor(await placeOf(dir)), order);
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
  await assert.rejects(repoState({ repo: project, dir: path.join(project, '.claude', 'agents'), git: 'commits', remote: false }, NO_USER), /could not say whether it ignores the new files: .*work tree/);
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
  const of = async (dir, way = 'pull-requests') => {
    const place = await placeOf(dir);
    return { ...(await repoDefaults(place, way)), remote: place.remote };
  };
  let d = await of(clone);
  assert.deepEqual([d.base, d.remote, d.tests], ['my-work', true, '']);
  assert.deepEqual([...d.branches].sort(), ['main', 'my-work', 'release/1.x']);
  git(clone, 'remote', 'rename', 'up/stream', 'origin');
  git(clone, 'remote', 'set-head', 'origin', 'main');
  git(clone, 'branch', '-qD', 'main');
  assert.equal((await of(clone)).base, 'main');
  // Local branches: only what is on this computer, since Git can't merge into a branch that only the remote has.
  d = await of(clone, 'local-branches');
  assert.deepEqual([d.base, [...d.branches]], ['my-work', ['my-work']]);
  assert.match(baseProblem('main', d.branches, 'local-branches'), /no local branch named main/);
  git(clone, 'branch', '-q', 'main', 'origin/main');
  assert.equal((await of(clone, 'local-branches')).base, 'main');

  const scripts = (test) => ({ 'package.json': `\uFEFF${JSON.stringify({ scripts: { test } })}` });
  d = await of(repoWith(scripts('node --test')));
  assert.deepEqual([d.base, d.remote, d.tests], ['main', false, 'npm test']);
  for (const files of [scripts('echo "Error: no test specified" && exit 1'), scripts(7), { 'package.json': 'not json' }, { 'package.json': 'null' }]) {
    assert.equal((await of(repoWith(files))).tests, '', JSON.stringify(files));
  }
  const detached = repoWith();
  git(detached, 'switch', '-q', '--detach');
  assert.equal((await of(detached)).base, '');

  assert.equal(baseProblem(' main ', new Set(['main']), 'pull-requests'), undefined);
  assert.match(baseProblem('origin/main', new Set(['main']), 'pull-requests'), /no branch named origin\/main/);
  assert.match(baseProblem(' ', new Set(['main']), 'pull-requests'), /need a branch/);
});

test('what the confirmation is told: which files Git ignores and by which rule, agents in Git, and agents of the same name', async () => {
  const user = path.join(folder({ 'agents/a.md': agentFile('worker'), 'agents/b.md': agentFile('unrelated') }), 'agents');
  const of = async (repo) => repoState(await placeOf(repo), user);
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
 * leaves when it is not set, and 'Add Rules' stands for 'Add for Both' where the box asks for the hook too (SA-888). `ui.hook`
 * answers a box about the hook alone. `ui.way` and `ui.live` are what the two questions about how work is done get: Pull requests
 * when not set, the first choice of the second, and null leaves one. `ui.commands` is typed in the box about the user's own
 * commands (SA-866), nothing when not set, and null leaves it. `ui.whose` answers whose agents go in the folder (SA-833),
 * by a row's label: the first project when not set, and null leaves it. `ui.sessions` are the folders sessions ran in, and
 * `ui.handedOn` the folders given to Add a Project. `ui.asked` is every step, in order.
 */
const KEEP = Symbol('keep');
const COMMANDS_BOX = 'Add Agents to a Repo: commands to ask about';
const aboutRules = /Also have Claude Code (and Copilot CLI )?ask before|(publish|command you named) can't be added\.$/;
const aboutHook = /Also have Copilot CLI ask before|hook that has Copilot CLI ask can't be added\.$/;
function adder(ui, { vault, settings = {}, candidates = [], gh = async () => 'gh version', userAgents = NO_USER } = {}) {
  Object.assign(ui, { asked: [], tailored: [], updates: [], logs: [], copied: [], unsaved: [], handedOn: [], settings: { 'agentVault.folder': vault, 'agentVault.giveToSessions': true, ...settings }, ...ui });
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
    const now = (v) => (typeof v === 'function' ? v() : v);
    const rules = () => ((v) => (v === 'Add Rules' && all.includes('Add for Both') ? 'Add for Both' : v))(now(ui.rules));
    const answer = aboutRules.test(text) ? rules() : aboutHook.test(text) ? now(ui.hook) : next(ui.answers);
    assert.ok(answer === undefined || all.includes(answer), `"${text}" has no ${answer}: ${all}`);
    // Escape gives the button that stands for closing the box, if it has one.
    return answer === undefined ? given.find((b) => b.isCloseAffordance) : given[all.indexOf(answer)];
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    env: { clipboard: { writeText: async (text) => void ui.copied.push(text) } },
    workspace: { textDocuments: [{ isDirty: false, uri: { scheme: 'file', fsPath: TEMP } }, ...ui.unsaved.map((fsPath) => ({ isDirty: true, uri: { scheme: 'file', fsPath } }))], getConfiguration: () => ({ get: (k, d) => ui.settings[k] ?? d, update: async (k, v, target) => (ui.updateFails ? Promise.reject(new Error('a synthetic failure')) : (ui.updates.push([k, v, target]), void (ui.settings[k] = v))) }) },
    window: {
      showQuickPick: async (rows, o) => {
        ui.asked.push({ pick: o.title, rows });
        if (o.title === 'Add Agents to a Repo: project') {
          ui.asked.at(-1).placeHolder = o.placeHolder;
          return ui.whose === null ? undefined : rows.find((row) => (ui.whose ? row.label === ui.whose : row.project)) ?? assert.fail(`no ${ui.whose}: ${JSON.stringify(rows)}`);
        }
        const how = { 'Add Agents to a Repo: how work is done': 'way', 'Add Agents to a Repo: changes outside the folder': 'live' }[o.title];
        if (how) {
          const chosen = Array.isArray(ui[how]) ? ui[how].shift() : ui[how];
          return chosen === null ? undefined : rows.find((r) => r.label === (chosen ?? (how === 'way' ? 'Pull requests' : rows[0].label))) ?? assert.fail(`no ${chosen}`);
        }
        const pick = ui.picks?.shift();
        return pick && rows.find(pick);
      },
      showOpenDialog: async () => {
        const f = ui.folders?.shift();
        return f && [{ fsPath: f }];
      },
      showInputBox: async (o) => {
        ui.asked.push({ box: o.title, value: o.value });
        const v = o.title === COMMANDS_BOX ? (ui.commands === null ? undefined : (ui.commands ?? '')) : await next(ui.inputs);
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
    return new AgentAdder({ extensionRoot: EXT, host, probe, userAgents: () => userAgents, workspaceFolders: () => candidates, sessionFolders: (projects) => (ui.sessions ?? []).filter((x) => projects.includes(x.project)), newProject: async (root, place) => void ui.handedOn.push([root, place.repo]), gh, tailor: (repo) => !ui.tailorBusy?.shift() && !!ui.tailored.push(repo), log: (l) => void ui.logs.push(l) });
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
const TAILOR = 'Tailor with Claude…';
const FITS = ' Claude can fit the agents there to how you work.';
/**
 * The command's last message as it first came, without what it says of Tailor (SA-867), which the test of that button checks,
 * or, when nothing was added, of using the worker (SA-878), which the tests in vaultProject.test.js check.
 */
const told = (ui) => {
  const { text } = ui.asked.findLast((a) => /^Added |so nothing was added/.test(a.text ?? '')) ?? assert.fail(JSON.stringify(ui.asked));
  assert.ok(text.endsWith(FITS), text);
  const all = text.slice(0, -FITS.length);
  return /so nothing was added/.test(all) ? all.replace(/ Start \w+'s workers in this (repo|folder) as worker from now on\?$/, '') : all;
};
const theFirst = () => true;
const choose = (r) => /Choose a folder/.test(r.label);
const confirmed = (ui) => ui.asked.find((a) => /^Add agents for /.test(a.text ?? ''));

test('the command: folder, branch and tests, a confirmation that says it all, the files, and the setting only on a click', async () => {
  const vault = await makeVault({ APP: 'App', WEB: 'Web', OLD: 'Old' }, { archived: ['OLD'] });
  const repo = repoWith({ 'package.json': '{"scripts":{"test":"node --test"}}', 'sub/x': '' });
  const second = repoWith();
  const ui = { picks: [(r) => r.value === repo], inputs: [KEEP, KEEP], answers: ['Add', "Use for WEB's Workers"] };
  await adder(ui, { vault, candidates: [second, repo], settings: { 'agentVault.projects': { APP: { folder: second, agent: 'other' }, WEB: { folder: repo, agent: 'builder' } } } }).run();
  await waitFor(ui, () => ui.updates.length, 'the setting to be saved');
  assert.deepEqual(ui.asked[0].rows.slice(0, -1).map((r) => [r.value, r.detail]), [[second, 'the folder of APP'], [repo, 'the folder of WEB']], 'a saved folder is there twice, or does not say whose it is');
  assert.deepEqual(ui.asked.slice(2, 4), [{ box: 'Add Agents to a Repo: base branch', value: 'main' }, { box: 'Add Agents to a Repo: test command', value: 'npm test' }]);
  const { detail, text } = confirmed(ui);
  assert.equal(text, `Add agents for WEB to ${repo}?`);
  for (const role of ROLES) assert.ok(detail.includes(`• ${path.join(repo, '.claude', 'agents', `${role}.md`)} (new)`), detail);
  for (const part of ['project WEB, and test with npm test', 'How work is done here: Pull requests. Each item gets a branch from main and a pull request into it. The repo has no remote, and without it a worker stops at a commit', 'Git will show the new files. Commit them to share them', 'The new files are for Claude Code and GitHub Copilot CLI.']) assert.ok(detail.includes(part), `the confirmation doesn't say ${part}: ${detail}`);
  assert.doesNotMatch(detail, /before you start a worker|PROTOCOL\.md|not given the agent vault/);
  const texts = await roleTexts(EXT, { key: 'WEB', base: 'main', tests: 'npm test' }, PULL_REQUESTS);
  for (const role of ROLES) assert.equal(fs.readFileSync(path.join(repo, '.claude', 'agents', `${role}.md`), 'utf8'), texts[role]);
  assert.match(told(ui), /^Added worker\.md, reviewer\.md and orchestrator\.md to .+ Start WEB's workers in this repo as worker from now on in place of builder\?$/);
  assert.deepEqual(ui.updates, [['agentVault.projects', { APP: { folder: second, agent: 'other' }, WEB: { folder: repo, agent: 'worker' } }, 1]]);

  // All three are there now: it says so, asks nothing more and changes nothing.
  const before = everything(repo);
  const again = { picks: [theFirst], rules: 'Not Now' };
  await adder(again, { vault, candidates: [repo] }).run();
  assert.match(told(again), /already has worker\.md, reviewer\.md and orchestrator\.md, so nothing was added\. They work on the vault's project WEB\. .+ run Add Agents to a Repo… again\.$/);
  assert.doesNotMatch(told(again), /Copilot/);
  assert.equal(again.asked.length, 3, 'more was asked than the folder and the rules');
  assert.deepEqual(everything(repo), before);

  // Two of them as an earlier version wrote them, with Claude Code's names only, and one of the user's own with every tool.
  const dir = path.join(repo, '.claude', 'agents');
  for (const role of ['worker', 'reviewer']) fs.writeFileSync(path.join(dir, `${role}.md`), texts[role].replace(/^(tools: .+?), shell, .+$/m, '$1'));
  fs.writeFileSync(path.join(dir, 'orchestrator.md'), texts.orchestrator.replace(/^tools: .+\n/m, ''));
  const older = { picks: [theFirst], rules: 'Not Now' };
  await adder(older, { vault, candidates: [repo] }).run();
  assert.match(told(older), /project WEB\. In GitHub Copilot CLI, worker\.md and reviewer\.md can't use the agent vault: .+ A fresh copy works in both\. For a fresh copy of one, rename or delete it/);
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
  assert.match(told(ui), /Commit them before you start a worker\. Start APP's workers in this repo as worker from now on\?$/);
  assert.deepEqual(ui.updates, [], 'the setting was changed without a click');
});

test('leaving any step ends there, writes nothing and sets nothing', async () => {
  const vault = await makeVault({ APP: 'App', WEB: 'Web' });
  const repo = repoWith();
  const before = everything(repo);
  const steps = {
    folder: { end: 'folder' },
    'whose agents they are': { end: 'project', picks: [theFirst], whose: null },
    'the folder dialog': { end: 'folder', picks: [choose] },
    'the way of working': { end: 'how work is done', picks: [theFirst], way: null },
    'the live systems': { end: 'changes outside the folder', picks: [theFirst], way: 'Local branches', live: null },
    'the live systems, in the folder': { end: 'changes outside the folder', picks: [theFirst], way: 'In the folder', live: null },
    'the commands to ask about': { end: 'commands to ask about', picks: [theFirst], way: 'Local branches', commands: null },
    'the checks': { end: 'checks', picks: [theFirst], way: 'In the folder' },
    'the base branch': { end: 'base branch', picks: [theFirst] },
    'the test command': { end: 'test command', picks: [theFirst], inputs: [KEEP] },
    'the confirmation': { end: `Add agents for APP to ${repo}?`, picks: [theFirst], inputs: [KEEP, KEEP] },
  };
  for (const [what, ui] of Object.entries(steps)) {
    await adder(ui, { vault, candidates: [repo] }).run();
    await settle(); // Nothing is written or saved.
    assert.deepEqual([everything(repo), ui.updates], [before, []], `leaving ${what}`);
    const { pick, box, text } = last(ui);
    assert.equal((pick ?? box ?? text).replace('Add Agents to a Repo: ', ''), ui.end, `after leaving ${what}`);
    assert.ok(!ui.asked.some((a) => a.kind === 'error'), JSON.stringify(ui.asked));
  }
});

test('a refused folder is left as it was, and another can be picked', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const before = everything(vault);
  const ui = { picks: [theFirst, choose], folders: [repo], inputs: [KEEP, KEEP], answers: ['Pick Another Folder', 'Add'] };
  await adder(ui, { vault, candidates: [vault] }).run();
  await said(ui, /^Added /);
  const refused = ui.asked.find((a) => a.kind === 'warning');
  assert.equal(refused.text, `${vault} can't be used.`);
  assert.match(refused.detail, /is an agent vault.+Nothing was changed\.$/);
  assert.deepEqual(everything(vault), before);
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
  assert.match(told(file.ui), /^Added reviewer\.md and orchestrator\.md to .+ worker\.md was there by then, and stays as it is\.$/);
  assert.deepEqual(last(file.ui).buttons, [TAILOR], 'an agent named worker that is not there was offered');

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
  assert.deepEqual([last(saved).buttons, last(saved).kind], [[TAILOR], 'info']);

  const moved = { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add', () => ((moved.settings['agentVault.folder'] = 'another'), "Use for APP's Workers")] };
  await adder(moved, { vault, candidates: [repoWith()] }).run();
  await said(moved, /^Nothing was saved/);
  await settle(); // Nothing is saved after that either.
  assert.deepEqual(moved.updates, []);
});

test('Tailor with Claude…: the last message comes back with the button that was not clicked, in either order, and has it only where the agents can be tailored (SA-867)', async () => {
  const vault = await makeVault();
  const USE = "Use for APP's Workers";
  const run = async (answers, files) => {
    const repo = repoWith(files);
    const ui = { picks: [theFirst], inputs: [KEEP, KEEP], answers };
    await adder(ui, { vault, candidates: [repo] }).run();
    return { ui, repo, dir: path.join(repo, '.claude', 'agents'), shown: () => ui.asked.slice(ui.asked.findIndex((a) => /^Added |so nothing was added/.test(a.text ?? ''))).map((a) => [a.text, a.buttons]) };
  };
  const first = await run(['Add', TAILOR, USE]);
  await waitFor(first.ui, () => first.ui.updates.length, 'the setting to be saved');
  await settle(); // Nothing more is said once both are done.
  const question = "Start APP's workers in this repo as worker from now on?";
  assert.deepEqual(first.shown(), [[`Added worker.md, reviewer.md and orchestrator.md to ${first.dir}. ${question}${FITS}`, [USE, TAILOR]], [question, [USE]]]);
  assert.deepEqual(first.ui.tailored, [first.repo]);

  const second = await run(['Add', USE, TAILOR]);
  await waitFor(second.ui, () => second.ui.tailored.length, 'Tailor to be started');
  assert.deepEqual(second.shown()[1], [`APP's workers start in this repo as worker from now on.${FITS}`, [TAILOR]]);
  assert.deepEqual([second.ui.tailored, second.shown().length], [[second.repo], 2]);

  // All three were there already: ones it can tailor, and ones it can't.
  const files = Object.fromEntries(Object.entries(await filled()).map(([role, text]) => [`.claude/agents/${role}.md`, text]));
  const there = await run([TAILOR], files);
  assert.deepEqual([there.ui.tailored, there.shown().map(([, buttons]) => buttons)], [[there.repo], [[USE, TAILOR], [USE]]]);
  const own = await run([], Object.fromEntries(ROLES.map((role) => [`.claude/agents/${role}.md`, agentFile(role)])));
  assert.deepEqual(own.shown().map(([text, buttons]) => [/fit the agents/.test(text), buttons]), [[false, [USE]]]);
  // Of template 1: Tailor changes them over first (SA-872).
  const template1 = (role) => fs.readFileSync(path.join(EXT, 'templates', 'agents', 'template-1', `${role}.md`), 'utf8');
  const old = await run([TAILOR], Object.fromEntries(ROLES.map((role) => [`.claude/agents/${role}.md`, template1(role)])));
  assert.deepEqual([old.ui.tailored, old.shown().map(([text, buttons]) => [text.endsWith(' Claude can change the agents there over to the new kind.'), buttons])], [[old.repo], [[true, [USE, TAILOR]], [false, [USE]]]]);
});

test('Tailor with Claude… is not lost when Use for … Workers is refused or fails, or when Tailor still asks something from an earlier start (SA-867)', async () => {
  const vault = await makeVault();
  const USE = "Use for APP's Workers";
  const QUESTION = "Start APP's workers in this repo as worker from now on?";
  /** Runs the command, and gives what was said after its last message first came: `count` messages, and no more. */
  const run = async (ui, count) => {
    const repo = repoWith();
    Object.assign(ui, { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add', ...ui.answers] });
    await adder(ui, { vault, candidates: [repo] }).run();
    const after = () => ui.asked.slice(ui.asked.findIndex((a) => /^Added /.test(a.text ?? '')) + 1).map((a) => [a.kind, a.text, a.buttons]);
    await waitFor(ui, () => after().length >= count, `${count} more messages`);
    await settle(); // Nothing more is said.
    return { repo, after: after(), dir: path.join(repo, '.claude', 'agents') };
  };

  const refused = { answers: [() => ((refused.settings['agentVault.folder'] = 'another'), USE), TAILOR] };
  const r = await run(refused, 2);
  assert.deepEqual(r.after, [['warning', 'Nothing was saved: the agent vault folder setting has changed since.', []], ['info', `The agents are in ${r.dir}.${FITS}`, [TAILOR]]]);
  assert.deepEqual([refused.updates, refused.tailored], [[], [r.repo]]);

  const failing = { updateFails: true, answers: [USE, TAILOR] };
  const f = await run(failing, 2);
  const failed = ['error', 'The claudeSessions.agentVault.projects setting could not be changed: a synthetic failure', []];
  assert.deepEqual(f.after, [failed, ['info', `The agents are in ${f.dir}.${FITS}`, [TAILOR]]]);
  assert.deepEqual([failing.tailored, failing.logs.at(-1)], [[f.repo], 'Add agents: a synthetic failure']);

  // With Tailor clicked before, nothing is left to offer.
  const both = { updateFails: true, answers: [TAILOR, USE] };
  assert.deepEqual((await run(both, 2)).after, [['info', QUESTION, [USE]], failed]);

  // Busy: it says why, and both buttons are still there.
  const busy = { tailorBusy: [true], answers: [TAILOR, TAILOR, USE] };
  const b = await run(busy, 2);
  const why = `Tailor Agents with Claude is still open from an earlier start. Finish or close that first, then click again for the agents in ${b.dir}.`;
  assert.deepEqual(b.after, [['info', `${why} ${QUESTION}${FITS}`, [USE, TAILOR]], ['info', QUESTION, [USE]]]);
  assert.deepEqual([busy.tailored, busy.updates.length], [[b.repo], 1]);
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
const offered = (ui) => ui.asked.find((a) => /Also have Claude Code (and Copilot CLI )?ask before/.test(a.text ?? ''));
const refusal = (ui) => ui.asked.find((a) => /^(?!.*hook).* can't be added\.$/.test(a.text ?? ''));
const ORIGIN = ['remote', 'add', 'origin', 'https://example.com/none.git'];
const NPM_RULES = ['gh pr merge', 'gh release create', 'npm publish'].flatMap((c) => [`Bash(${c} *)`, `PowerShell(${c} *)`]);
/** Adds the agents to `repo`, with a remote so that every rule fits, or finds them there, up to the last message. */
async function addTo(repo, ui, vault) {
  if (!git(repo, 'remote')) git(repo, ...ORIGIN);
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
  assert.equal(text, 'The agents are added. Also have Claude Code and Copilot CLI ask before a merge, release or publish?');
  assert.deepEqual(buttons, ['Add for Both', 'Only Claude Code', 'Not Now']);
  for (const part of [
    `${settingsFile(repo)} (new file)`,
    '• Bash(gh pr merge *) and PowerShell(gh pr merge *)\n• Bash(gh release create *) and PowerShell(gh release create *)\n• Bash(npm publish *) and PowerShell(npm publish *)\n',
    "in every permission mode and in your own sessions too. Where it can't ask, it refuses.\n",
    "GitHub Copilot CLI doesn't follow these rules. It would get a hook, a small script",
    'Git will show it as a new file. If you commit it, everyone who has the repo gets the rules.',
    'written another way gets past them: inside sh -c',
    'may not have every way this repo publishes',
  ]) assert.ok(detail.includes(part), `the offer doesn't say ${part}: ${detail}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile(repo), 'utf8')), { permissions: { ask: NPM_RULES } });
  assert.match(told(ui), /^Added worker\.md, reviewer\.md and orchestrator\.md to .+ Added 6 rules to \S+settings\.json\. Added the hook that has Copilot CLI ask: \S+sessionsai-ask-first\.json\. Start APP's workers in this repo as worker from now on\?$/);

  // With the agents and the rules there, nothing is offered, and it says both.
  const all = everything(repo);
  const again = await addTo(repo, { answers: [] }, vault);
  assert.equal(again.asked.length, 2);
  assert.match(told(again), /so nothing was added\. .+ The repo's settings have the rules that ask before a merge, release or publish, and Copilot CLI has its hook for them\.$/);
  assert.deepEqual(everything(repo), all);
});

test('no to the rules leaves the agents added and no settings file; the command run again offers what is missing', async () => {
  const vault = await makeVault();
  for (const rules of ['Not Now', undefined]) {
    const repo = repoWith();
    const ui = await addTo(repo, { rules }, vault);
    assert.ok(offered(ui).detail.includes("Nothing at the repo's root says how it publishes"), offered(ui).detail);
    assert.doesNotMatch(offered(ui).detail, /npm publish|every way this repo publishes/);
    assert.match(told(ui), /^Added worker\.md, reviewer\.md and orchestrator\.md to [^ ]+ Start APP's workers/);
    assert.deepEqual(fs.readdirSync(path.join(repo, '.claude')), ['agents']);

    put(repo, { '.claude/settings.json': '{\n  "permissions": {\n    "ask": ["Bash(gh pr merge:*)"],\n    "allow": ["Bash(gh pr merge *)"]\n  }\n}\n', '.gitignore': '.claude/\n' });
    const again = await addTo(repo, { rules: 'Add Rules', answers: [] }, vault);
    assert.equal(offered(again).text, 'Nothing was added: the agents are there already. Also have Claude Code and Copilot CLI ask before a merge, release or publish?');
    for (const part of ['settings.json (only these lines are added)', '• PowerShell(gh pr merge *)\n• Bash(gh release create *) and', 'Git ignores this file (.gitignore, line 1), so the rules stay on this computer.']) {
      assert.ok(offered(again).detail.includes(part), `the offer doesn't say ${part}: ${offered(again).detail}`);
    }
    assert.match(told(again), /so nothing was added\. .+ Added 3 rules to \S+settings\.json\. Added the hook that has Copilot CLI ask: \S+sessionsai-ask-first\.json\.$/);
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
    assert.match(told(ui), /^Added worker\.md, .+ The rules that ask before a merge, release or publish were not added\. Start APP's workers/);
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
  assert.match(told(broken.ui), /^Added worker\.md, .+ were not added\. Added the hook that has Copilot CLI ask: \S+sessionsai-ask-first\.json\. Start APP's/);
  assert.equal(fs.readFileSync(settingsFile(broken.repo), 'utf8'), '{,}');

  const there = await run((repo) => put(repo, { '.claude/settings.json': JSON.stringify({ permissions: { ask: NPM_RULES } }) }));
  assert.match(told(there.ui), /^Added worker\.md, .+ The rules that ask before a merge, release or publish were in \S+settings\.json by then\. Added the hook that has Copilot CLI ask: \S+ Start APP's/);

  const gone = await run((repo) => fs.renameSync(path.join(repo, '.git'), path.join(repo, 'git-gone')));
  assert.match(last(gone.ui).text, /^Added worker\.md, .+ were not added: The folder changed in the meantime\./);
  assert.ok(!fs.existsSync(settingsFile(gone.repo)));

  const { rename } = fsp;
  const mocked = t.mock.method(fsp, 'rename', (from, to) => (path.basename(to) === 'settings.json' ? Promise.reject(new Error('a synthetic lock')) : rename(from, to)));
  const locked = await once(() => undefined)();
  mocked.mock.restore();
  assert.match(refusal(locked.ui).detail, /settings\.json could not be written: a synthetic lock\. It was left as it is\./);
  assert.match(told(locked.ui), /^Added worker\.md, .+ were not added\. Added the hook that has Copilot CLI ask: \S+sessionsai-ask-first\.json\. Start APP's/);
  assert.deepEqual(fs.readdirSync(path.join(locked.repo, '.claude')), ['agents']);
});

// ------------------------------------------------------------------ the hook for Copilot CLI (SA-888)

const hookFile = (repo) => path.join(repo, '.github', 'hooks', 'sessionsai-ask-first.json');
const hookBox = (ui) => ui.asked.find((a) => aboutHook.test(a.text ?? ''));
const commandsIn = (repo) => (({ own, named, unchanged }) => ({ own, named, unchanged }))(readHook(fs.readFileSync(hookFile(repo), 'utf8')));
const HUB = ['gh pr merge', 'gh release create'];

test("the hook: in the same box as the rules, saying what it is and isn't; Only Claude Code leaves it out, and the next run offers it alone", async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const ui = await addTo(repo, { rules: 'Only Claude Code' }, vault);
  const { detail } = offered(ui);
  for (const part of [
    `a small script that it runs before each shell command, in\n${hookFile(repo)} (new file)\n\n• gh pr merge, gh release create\n`,
    'when all tools are allowed',
    "Where it can't ask, it refuses.",
    'about 0.4 seconds',
    "If you commit this file too, everyone gets the hook. So does Copilot's cloud agent on GitHub, which then refuses these commands.",
    "It asks nothing in a folder you haven't trusted in Copilot CLI, or in a worktree without the file.",
    'In Assisted mode in a terminal, a model may answer yes for you.',
  ]) assert.ok(detail.includes(part), `the offer doesn't say ${part}: ${detail}`);
  assert.ok(fs.existsSync(settingsFile(repo)) && !fs.existsSync(path.join(repo, '.github')), 'it wrote something else than the rules');
  assert.equal(hookBox(ui), undefined, 'the hook was offered again after a no');
  assert.match(told(ui), /Added 4 rules to \S+settings\.json\. Start APP's/);

  for (const hook of ['Not Now', undefined]) {
    const no = await addTo(repo, { hook, answers: [] }, vault);
    assert.equal(offered(no), undefined);
    assert.deepEqual([hookBox(no).text, hookBox(no).buttons], ['Nothing was added: the agents are there already. Also have Copilot CLI ask before a merge, release or publish?', ['Add Hook', 'Not Now']]);
    assert.ok(!fs.existsSync(path.join(repo, '.github')));
    assert.match(told(no), /again\.$/, 'it claims a hook that is not there');
  }
  const rules = fs.readFileSync(settingsFile(repo), 'utf8');
  const yes = await addTo(repo, { hook: 'Add Hook', answers: [] }, vault);
  assert.ok(hookBox(yes).detail.includes('If you commit it, everyone who has the repo gets the hook.') && !hookBox(yes).detail.includes('other commands'), hookBox(yes).detail);
  assert.match(told(yes), / again\. Added the hook that has Copilot CLI ask: \S+sessionsai-ask-first\.json\.$/);
  assert.deepEqual(commandsIn(repo), { own: HUB, named: [], unchanged: true });
  assert.equal(fs.readFileSync(settingsFile(repo), 'utf8'), rules);
});

test('rules first, hook later: it asks before the commands named in an earlier run too, and the box names a rule it has nothing for', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  await addIn(repo, { way: 'In the folder', commands: 'kubectl apply, schtasks /delete', rules: 'Only Claude Code' }, vault);
  assert.ok(!fs.existsSync(hookFile(repo)));
  const settings = JSON.parse(fs.readFileSync(settingsFile(repo), 'utf8'));
  settings.permissions.ask.push('Bash(npm run release *)');
  put(repo, { '.claude/settings.json': JSON.stringify(settings), '.claude/settings.local.json': JSON.stringify({ permissions: { ask: namedRules('psql') } }) });
  // Nothing is typed this time.
  const ui = { picks: [theFirst], commands: '', hook: 'Add Hook' };
  await adder(ui, { vault, candidates: [repo] }).run();
  assert.equal(offered(ui), undefined);
  assert.equal(hookBox(ui).text, 'Nothing was added: the agents are there already. Also have Copilot CLI ask before a release, publish or command you named?');
  for (const part of ['\n• gh release create, kubectl apply, schtasks /delete, psql\n', "\nYour settings also ask before other commands, such as Bash(npm run release *). The hook doesn't.\n"]) assert.ok(hookBox(ui).detail.includes(part), hookBox(ui).detail);
  assert.deepEqual(commandsIn(repo), { own: ['gh release create'], named: ['kubectl apply', 'schtasks /delete', 'psql'], unchanged: true });
});

test('the hook that is there gets the new commands and keeps the old ones, and one changed by hand or by another is left alone', async () => {
  const vault = await makeVault();
  const repo = repoWith();
  const inFolder = { way: 'In the folder', commands: 'desk set', rules: 'Add for Both' };
  await addIn(repo, inFolder, vault);
  assert.deepEqual(commandsIn(repo), { own: ['gh release create'], named: ['desk set'], unchanged: true });
  // A remote and another command since then.
  git(repo, ...ORIGIN);
  const more = { picks: [theFirst], commands: 'psql', rules: 'Add for Both' };
  await adder(more, { vault, candidates: [repo] }).run();
  assert.ok(offered(more).detail.includes(`${hookFile(repo)} (SessionsAI wrote it, and writes it again)\n\n• gh release create, gh pr merge, desk set, psql\n`), offered(more).detail);
  assert.deepEqual(commandsIn(repo), { own: [...HUB].reverse(), named: ['desk set', 'psql'], unchanged: true });

  const theirs = fs.readFileSync(hookFile(repo), 'utf8').replace('"timeoutSec": 60', '"timeoutSec": 20');
  for (const [text, why] of [[theirs, 'was changed since SessionsAI wrote it'], ['{ "version": 1, "hooks": {} }', 'is there already, and is not as SessionsAI writes it']]) {
    put(repo, { '.github/hooks/sessionsai-ask-first.json': text });
    for (const hook of ['Copy Hook', undefined]) {
      const ui = { picks: [theFirst], commands: 'desk purge', rules: 'Not Now', hook };
      await adder(ui, { vault, candidates: [repo] }).run();
      if (offered(ui)) {
        // Not Now to the rules is a no to both.
        assert.deepEqual([offered(ui).buttons, hookBox(ui)], [['Add Rules', 'Not Now'], undefined]);
        assert.match(offered(ui).detail, /GitHub Copilot CLI doesn't follow these rules\.\n/);
      }
      const yes = { picks: [theFirst], commands: 'desk purge', rules: 'Add Rules', hook };
      await adder(yes, { vault, candidates: [repo] }).run();
      const { text: said, detail, buttons } = hookBox(yes);
      assert.deepEqual([said, buttons], ["Nothing was added: the agents are there already. The hook that has Copilot CLI ask can't be added.", ['Copy Hook']]);
      assert.ok(detail.startsWith(`${hookFile(repo)} ${why}. It was left as it is.`), detail);
      assert.equal(fs.readFileSync(hookFile(repo), 'utf8'), text);
      assert.match(told(yes), / The hook for Copilot CLI was not added\.$/);
      if (hook) assert.ok(readHook(yes.copied[0]).unchanged && readHook(yes.copied[0]).named.includes('desk purge'), yes.copied[0]);
      else assert.deepEqual(yes.copied, []);
    }
  }
});

test('the hook is offered alone where the rules can not be added, and what goes wrong with it is said beside what came of the rules', async (t) => {
  const vault = await makeVault();
  const repo = repoWith();
  put(repo, { '.claude/settings.json': '{ // mine\n}', '.gitignore': '.github/\n' });
  const ui = await addTo(repo, { hook: 'Add Hook' }, vault);
  assert.equal(offered(ui), undefined);
  assert.ok(hookBox(ui).detail.includes("Git ignores this file (.gitignore, line 1), so the hook stays on this computer. A worktree you start Copilot CLI in doesn't have it.") && !/cloud agent/.test(hookBox(ui).detail), hookBox(ui).detail);
  assert.match(told(ui), / were not added\. Added the hook that has Copilot CLI ask: /);
  assert.ok(commandsIn(repo).unchanged);

  const { rename } = fsp;
  const mocked = t.mock.method(fsp, 'rename', (from, to) => (path.basename(to) === 'sessionsai-ask-first.json' ? Promise.reject(new Error('a synthetic lock')) : rename(from, to)));
  const locked = repoWith();
  const failed = await addTo(locked, { rules: 'Add for Both' }, vault);
  mocked.mock.restore();
  assert.match(hookBox(failed).detail, /sessionsai-ask-first\.json could not be written: a synthetic lock\. It was left as it is\./);
  assert.match(told(failed), /Added 4 rules to \S+settings\.json\. The hook for Copilot CLI was not added\. Start/);
  assert.deepEqual(fs.readdirSync(path.join(locked, '.github', 'hooks')), []);

  const gone = repoWith();
  const moved = await addTo(gone, { rules: () => (fs.renameSync(path.join(gone, '.git'), path.join(gone, 'git-gone')), 'Add for Both') }, vault);
  assert.match(last(moved).text, /were not added: The folder changed in the meantime\./);
  assert.ok(!fs.existsSync(path.join(gone, '.github')) && !fs.existsSync(settingsFile(gone)));
});

// ------------------------------------------------------------------ how work is done (SA-864)

/** Runs the command on `dir` to its last message, and gives the steps, and the texts written, one per role. */
async function addIn(dir, ui, vault, more) {
  Object.assign(ui, { picks: [theFirst], inputs: [KEEP, KEEP], answers: ['Add'], ...ui });
  await adder(ui, { vault, candidates: [dir], ...more }).run();
  await said(ui, /^Added /);
  return Object.fromEntries(ROLES.map((r) => [r, fs.readFileSync(path.join(dir, '.claude', 'agents', `${r}.md`), 'utf8')]));
}
const steps = (ui) => ui.asked.map((a) => (a.pick ?? a.box)?.replace('Add Agents to a Repo: ', '')).filter(Boolean);

test('each way can be chosen, with either text about live systems, asks only what it needs, and says what it means', async () => {
  const vault = await makeVault();
  const ASK = /Before each change to anything outside the folder.+they ask you\./;
  const AUTO = /permission mode decides whether you are asked first, and you may not be\. Only a change with no way back waits/;
  for (const how of HOWS) {
    const repo = repoWith({ 'package.json': '{"scripts":{"test":"node --test"}}' });
    const label = { 'pull-requests': 'Pull requests', 'local-branches': 'Local branches', 'in-the-folder': 'In the folder' }[how.way];
    const ui = { way: label, ...(how.live === 'auto' ? { live: "Leave it to Claude Code's permission mode" } : {}) };
    const inFolder = how.way === 'in-the-folder';
    const gh = [];
    const files = await addIn(repo, ui, vault, { gh: async (args) => void gh.push(args) });
    assert.deepEqual(files, await roleTexts(EXT, { ...BLANKS, base: inFolder ? '' : 'main' }, how), JSON.stringify(how));
    assert.deepEqual(steps(ui), ['folder', 'project', 'how work is done', ...(how.live ? ['changes outside the folder'] : []), ...(how.live === 'ask' ? ['commands to ask about'] : []), ...(inFolder ? ['checks'] : ['base branch', 'test command'])]);
    assert.deepEqual(gh, [], 'gh was asked for where no pull request can be made');
    const { detail } = confirmed(ui);
    const means = {
      'pull-requests': 'Pull requests. Each item gets a branch from main and a pull request into it. The repo has no remote',
      'local-branches': 'Local branches. Each item gets a branch from main on this computer, and is merged into main after your yes. Nothing is pushed.',
      'in-the-folder': `In the folder. Agents change the files in ${repo} directly, one worker at a time. They commit their own files on the branch that is checked out there.`,
    }[how.way];
    assert.ok(detail.includes(`How work is done here: ${means}`), detail);
    assert.ok(detail.includes(`project APP, and ${inFolder ? 'check' : 'test'} with npm test.`), detail);
    assert.deepEqual([ASK.test(detail), AUTO.test(detail)], [how.live === 'ask', how.live === 'auto'], detail);
    if (how.way !== 'pull-requests') assert.doesNotMatch(detail, /no remote|pull request|GitHub CLI/);
    // Without a remote there is no pull request to merge. Local branches merges with Git (SA-866).
    const local = how.way === 'local-branches';
    assert.equal(offered(ui).text, `The agents are added. Also have Claude Code and Copilot CLI ask before a ${local ? 'merge, ' : ''}release or publish?`);
    assert.doesNotMatch(offered(ui).detail, /gh pr merge|\(\*|\* in front/);
    assert.deepEqual([/Bash\(git merge \*\) and PowerShell\(git merge \*\)/.test(offered(ui).detail), /git -C <folder> merge/.test(offered(ui).detail)], [local, local]);
    assert.match(offered(ui).detail, /gh release create/);
  }
  const { asked } = await (async (ui) => (await addIn(repoWith(), ui, vault), ui))({ way: 'Local branches' });
  const [first, second] = asked.filter((a) => /how work|outside/.test(a.pick ?? '')).map((a) => a.rows);
  assert.deepEqual(first.map((r) => [r.label, r.description]), [['Local branches', 'fits this folder'], ['Pull requests', undefined], ['In the folder', undefined]]);
  assert.ok(first.every((r) => r.detail));
  assert.deepEqual(second.map((r) => r.live), ['ask', 'auto']);
  assert.match(second[1].detail, /Claude Code may ask you nothing/);

  // With a remote, Local branches leaves it alone.
  const remote = repoWith();
  git(remote, ...ORIGIN);
  const ui = { way: 'Local branches' };
  await addIn(remote, ui, vault);
  assert.ok(confirmed(ui).detail.includes("Nothing is pushed to the repo's remote."));

  // The base branch box offers the branch checked out, not the remote's default, which is not on this computer.
  const clone = path.join(TEMP, `f${++made}`);
  git(TEMP, 'clone', '-q', repoWith(), clone);
  git(clone, 'switch', '-qc', 'my-work');
  git(clone, 'branch', '-qD', 'main');
  const local = { way: 'Local branches' };
  await addIn(clone, local, vault);
  assert.equal(local.asked.find((a) => /base branch/.test(a.box ?? '')).value, 'my-work');
});

test('what the agents in a folder say of how work is done: each way and choice as written, and nothing when they differ or have other words', async () => {
  for (const how of HOWS) {
    const dir = folder();
    await writeRoles(dir, ROLES, await roleTexts(EXT, { ...BLANKS, base: how.way === 'in-the-folder' ? '' : 'main' }, how));
    assert.deepEqual(await howWorkIn(dir), { way: how.way, live: how.live }, JSON.stringify(how));
    // Tailor may wrap the lines in another way, and Git may give them CRLF.
    const file = path.join(dir, 'worker.md');
    const text = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, text.replace("for the user's yes.**", "for the\nuser's yes.**").replace(/\n/g, '\r\n'));
    assert.deepEqual(await howWorkIn(dir), { way: how.way, live: how.live }, JSON.stringify(how));
    fs.writeFileSync(file, agentFile('worker'));
    assert.deepEqual(await howWorkIn(dir), { way: undefined, live: undefined });
    fs.rmSync(file);
    assert.deepEqual(await howWorkIn(dir), { way: undefined, live: undefined });
  }
  const mixed = folder();
  const [ask, auto] = await Promise.all(['ask', 'auto'].map((live) => roleTexts(EXT, BLANKS, { way: 'local-branches', live })));
  await writeRoles(mixed, ROLES, { ...ask, orchestrator: auto.orchestrator });
  assert.deepEqual(await howWorkIn(mixed), { way: 'local-branches', live: undefined });
});

test('commands the user names (SA-866): asked for with ask first only, and their rules are in the same offer, written only by Add Rules', async () => {
  const vault = await makeVault();
  const repo = repoWith({ 'package.json': '{}' });
  const ui = { way: 'Local branches', commands: 'kubectl  apply, psql', rules: 'Add Rules' };
  await addIn(repo, ui, vault);
  assert.deepEqual(steps(ui), ['folder', 'project', 'how work is done', 'changes outside the folder', 'commands to ask about', 'base branch', 'test command']);
  const { text, detail } = offered(ui);
  assert.equal(text, 'The agents are added. Also have Claude Code and Copilot CLI ask before a merge, release, publish or command you named?');
  for (const part of [
    '• Bash(git merge *) and PowerShell(git merge *)\n• Bash(gh release create *)',
    '• Bash(*kubectl* apply *) and PowerShell(*kubectl* apply *)\n• Bash(*kubectl* apply) and PowerShell(*kubectl* apply)\n• Bash(*psql*) and PowerShell(*psql*)\n',
    "a command that one of these matches in this repo, in every permission mode and in your own sessions too. Where it can't ask, it refuses.",
    'only mentioned, as in a commit message. You named psql without the part that makes a change, so it asks before every command with that name in it: also one that only reads',
    'gets past the rules with no * in front: inside sh -c "…", as git -C <folder> merge,',
    "No rule sees what a command doesn't say: a change made by a script file, by npm run or by another program.",
  ]) assert.ok(detail.includes(part), `the offer doesn't say ${part}: ${detail}`);
  assert.doesNotMatch(detail, /guarantee/);
  const rules = [...['git merge', 'gh release create', 'npm publish'].flatMap((c) => [`Bash(${c} *)`, `PowerShell(${c} *)`]), ...namedRules('kubectl apply'), ...namedRules('psql')];
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile(repo), 'utf8')), { permissions: { ask: rules } });
  assert.match(told(ui), / Added 12 rules to \S+settings\.json\. Added the hook that has Copilot CLI ask: \S+sessionsai-ask-first\.json\. Start APP's/);

  // The agents are there, and say to ask first: another command can be named, and only its rules are new.
  const run = async (more) => {
    const again = { picks: [theFirst], ...more };
    await adder(again, { vault, candidates: [repo] }).run();
    return again;
  };
  const another = await run({ commands: 'psql, desk set', rules: 'Add Rules' });
  await said(another, /so nothing was added/);
  assert.deepEqual(steps(another), ['folder', 'commands to ask about']);
  assert.match(offered(another).text, /^Nothing was added: the agents are there already\. .+ or command you named\?$/);
  assert.ok(offered(another).detail.includes('\n• git merge, gh release create, npm publish, kubectl apply, psql, desk set\n'), offered(another).detail);
  assert.doesNotMatch(offered(another).detail, /You named|no \* in front|\(git merge|may not have every way/, 'it tells of rules that are there already');
  rules.push(...namedRules('desk set'));
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile(repo), 'utf8')), { permissions: { ask: rules } });
  const all = everything(repo);
  const there = await run({ commands: 'psql' });
  await said(there, /so nothing was added/);
  assert.equal(offered(there), undefined);
  assert.match(told(there), / The repo's settings have the rules that ask before a merge, release, publish or command you named, and Copilot CLI has its hook for them\.$/);
  const left = await run({ commands: null });
  await settle(); // Leaving the box ends it, with no message.
  assert.equal(last(left).box, COMMANDS_BOX);
  assert.deepEqual(everything(repo), all);

  // With the other choice nothing is asked for, now or when the agents are there. Nor for Pull requests.
  for (const more of [{ way: 'Local branches', live: "Leave it to Claude Code's permission mode" }, { way: 'In the folder', live: "Leave it to Claude Code's permission mode" }, {}]) {
    const other = repoWith();
    const first = { ...more, commands: 'psql', rules: 'Add Rules' };
    await addIn(other, first, vault);
    const second = { picks: [theFirst], commands: 'psql' };
    await adder(second, { vault, candidates: [other] }).run();
    await said(second, /so nothing was added/);
    for (const u of [first, second]) assert.ok(!steps(u).includes('commands to ask about'), JSON.stringify(more));
    assert.doesNotMatch(fs.readFileSync(settingsFile(other), 'utf8'), /psql/);
  }
});

test('commands the user names, in a folder where no other rule fits, and in a settings file that can not be changed', async () => {
  const vault = await makeVault();
  const dir = folder({ 'notes.md': 'v1' });
  const ui = { way: 'In the folder', commands: 'desk set', inputs: [''], rules: 'Add Rules' };
  await addIn(dir, ui, vault);
  assert.equal(offered(ui).text, 'The agents are added. Also have Claude Code and Copilot CLI ask before a command you named?');
  assert.doesNotMatch(offered(ui).detail, /publish|\bgh\b|\brepo\b|sh -c|You named/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8')).permissions.ask, namedRules('desk set'));

  const broken = folder({ '.claude/settings.json': '{ // mine\n}' });
  const refused = { way: 'In the folder', commands: 'desk set', inputs: [''], rules: 'Copy Rules' };
  await addIn(broken, refused, vault);
  assert.equal(refusal(refused).text, "The agents are added. The rules that ask before a command you named can't be added.");
  assert.deepEqual(JSON.parse(refused.copied[0]), { permissions: { ask: namedRules('desk set') } });
  assert.equal(fs.readFileSync(settingsFile(broken), 'utf8'), '{ // mine\n}');
});

test('a folder without Git gets agents for work in it: the other ways are refused with the reason, nothing asks Git, no merge rules, and its workers are saved with no worktree', async () => {
  const vault = await makeVault();
  const dir = folder({ 'notes.md': 'v1' });
  const answers = ['Choose Another Way', 'Choose Another Way', 'Add', "Use for APP's Workers"];
  const ui = { way: ['Pull requests', 'Local branches', 'In the folder'], inputs: [''], answers };
  const files = await addIn(dir, ui, vault);
  await waitFor(ui, () => ui.updates.length, 'the setting to be saved');
  const refused = ui.asked.filter((a) => a.kind === 'warning');
  assert.deepEqual(refused.map((a) => a.text), [`Pull requests can't be used in ${dir}.`, `Local branches can't be used in ${dir}.`]);
  for (const { detail } of refused) assert.match(detail, /^It is in no Git repository\..+ Or choose In the folder\. Nothing was changed\.$/);
  assert.deepEqual(files, await roleTexts(EXT, { key: 'APP', base: '', tests: '' }, { way: 'in-the-folder', live: 'ask' }));
  const { detail } = confirmed(ui);
  assert.ok(detail.includes('say in the item what they ran or compared.') && detail.includes('The folder has no Git, so no earlier version'), detail);
  assert.doesNotMatch(detail, /\brepo\b|Git will|Git ignores/);
  assert.equal(offered(ui), undefined, 'rules were offered with nothing to merge, release or publish');
  assert.ok(!ui.asked.some((a) => a.kind === 'error'));
  assert.match(told(ui), /^Added worker\.md, reviewer\.md and orchestrator\.md to \S+ Start APP's workers in this folder as worker from now on\?$/);
  assert.deepEqual(ui.updates, [['agentVault.projects', { APP: { folder: dir, agent: 'worker', worktree: false } }, 1]]);

  // Again: they are there, and it doesn't claim rules that aren't.
  const again = { picks: [theFirst] };
  await adder(again, { vault, candidates: [dir] }).run();
  assert.deepEqual(steps(again), ['folder', 'commands to ask about']);
  assert.equal(again.asked.length, 3);
  assert.match(told(again), /so nothing was added\. .+ again\.$/);

  // One that publishes is offered that rule, with nothing about Git. Leaving a refusal ends it.
  const npm = folder({ 'package.json': '{}' });
  const publishes = { way: 'In the folder', rules: 'Add Rules' };
  await addIn(npm, publishes, vault);
  assert.equal(offered(publishes).text, 'The agents are added. Also have Claude Code and Copilot CLI ask before a publish?');
  assert.match(offered(publishes).detail, /The folder has no Git, so nobody else gets the rules/);
  assert.doesNotMatch(offered(publishes).detail, /\bgh\b|\brepo\b/);
  assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile(npm), 'utf8')).permissions.ask, NPM_RULES.slice(4));
  const left = { picks: [theFirst], way: 'Pull requests', answers: [undefined] };
  const other = folder({ 'notes.md': 'v1' });
  await adder(left, { vault, candidates: [other] }).run();
  assert.equal(last(left).kind, 'warning');
  assert.deepEqual(everything(other), [['notes.md', 'v1']]);
});

test('a repo with no commit gets agents for work in the folder, and one that was used before is saved again when only the worktree differs', async () => {
  const vault = await makeVault();
  const repo = folder({ 'notes.md': 'v1' });
  git(repo, 'init', '-q');
  const inFolder = { APP: { folder: repo, agent: 'worker', worktree: false } };
  const run = async (way, projects, answers = ['Add', "Use for APP's Workers"]) => {
    fs.rmSync(path.join(repo, '.claude'), { recursive: true, force: true });
    const ui = { way, answers };
    await addIn(repo, ui, vault, { settings: { 'agentVault.projects': projects } });
    return ui;
  };
  const first = await run('In the folder', { APP: { folder: repo, agent: 'worker' } });
  await waitFor(first, () => first.updates.length, 'the setting to be saved');
  assert.match(told(first), /Start APP's workers in this repo as worker from now on\? This saves "worktree": false, so they make no worktree\.$/);
  assert.deepEqual(first.updates[0][1], inFolder);
  assert.match(confirmed(first).detail, /Git will show the new files/);

  const same = await run('In the folder', inFolder, ['Add']);
  await settle(); // Nothing is saved.
  assert.deepEqual([last(same).buttons, same.updates], [[TAILOR], []]);

  // Back to branches: its workers get a worktree by the setting again.
  git(repo, 'add', 'notes.md');
  git(repo, 'commit', '-qm', 'first');
  const back = await run('Local branches', inFolder);
  await waitFor(back, () => back.updates.length, 'the setting to be saved');
  assert.match(told(back), / from now on\? This takes out "worktree": false, which is saved for them now\.$/);
  assert.deepEqual(back.updates[0][1], { APP: { folder: repo, agent: 'worker' } });
});

test('in the folder, agents in Git need no commit first, and a file that stays is named', async () => {
  const vault = await makeVault();
  const ui = { way: 'In the folder' };
  await addIn(repoWith({ '.claude/agents/worker.md': agentFile('worker') }), ui, vault);
  assert.doesNotMatch(confirmed(ui).detail + last(ui).text, /before you start a worker/);
  assert.ok(confirmed(ui).detail.includes("\nworker.md stays as it is. SessionsAI can't read from it how work is done, so check that it fits."), confirmed(ui).detail);

  // Git that comes or goes while the box is open is another folder than the one it told of.
  const dir = folder({ 'notes.md': 'v1' });
  const changed = { picks: [theFirst], way: 'In the folder', inputs: [''], answers: [() => (git(dir, 'init', '-q'), 'Add')] };
  await adder(changed, { vault, candidates: [dir] }).run();
  assert.match(last(changed).text, /changed in the meantime\. Nothing was added/);
  assert.ok(!fs.existsSync(path.join(dir, '.claude')));

  // One that is gone by then is not made again.
  const gone = folder({ 'notes.md': 'v1' });
  const deleted = { picks: [theFirst], way: 'In the folder', inputs: [''], answers: [() => (fs.rmSync(gone, { recursive: true }), 'Add')] };
  await adder(deleted, { vault, candidates: [gone] }).run();
  assert.match(last(deleted).text, /changed in the meantime\. Nothing was added/);
  assert.ok(!fs.existsSync(gone));
});
