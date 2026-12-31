// SA-872: Tailor Agents with Claude… on agents of template 1. out/vaultChangeover.js and the command, on throwaway folders
// with a fake vscode module. How the session starts is in activationTailor.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { NO_TESTS, ROLES, roleTexts } = require('../out/vaultAgents');
const { changeoverPrompt, earlierStart, oldTexts, oldValues, settingSentence } = require('../out/vaultChangeover');
const { readAgents, tailorPrompt } = require('../out/vaultTailor');
const { codeSpan } = require('../out/vaultWorker');
const { tailor } = require('./helpers/tailor');

const EXT = path.join(__dirname, '..');
const TEMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-changeover-')));
test.after(() => fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const shipped = (role) => fs.readFileSync(path.join(EXT, 'templates', 'agents', 'template-1', `${role}.md`), 'utf8').replace(/\r\n/g, '\n');
/** An old file as Add Agents of 0.6.103 to 0.6.106 wrote it. */
const filled = (role, { key = 'APP', base = 'main', tests = 'npm test' } = {}) => {
  const values = { KEY: key, BASE: codeSpan(base), TESTS: tests ? codeSpan(tests) : NO_TESTS };
  return shipped(role).replace(/\{\{([A-Z]+)\}\}/g, (all, name) => values[name] ?? all);
};
const every = (text) => Object.fromEntries(ROLES.map((role) => [`${role}.md`, text(role)]));
const own = '---\nname: mine\ndescription: Synthetic.\n---\n\nMine.\n';
const agentsIn = (dir) => path.join(dir, '.claude', 'agents');
const newIn = (dir) => path.join(dir, '.claude', 'agents-new');

let made = 0;
/** A new folder with `agents` in its agents folder and, unless `git` is false, one commit on `main`. */
function folder(agents = every((r) => filled(r)), { git = true, files = {} } = {}) {
  const dir = path.join(TEMP, `f${++made}`);
  for (const [name, text] of [...Object.entries(files), ...Object.entries(agents).map(([n, t]) => [`.claude/agents/${n}`, t])]) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  if (git) {
    run(dir, 'init', '-q', '-b', 'main');
    run(dir, 'commit', '-q', '--allow-empty', '-m', 'Synthetic');
  }
  return dir;
}
const run = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' });
/** Every file under `dir`, by its path with `/`. A link is only named. */
const tree = (dir) => {
  const out = {};
  const walk = (at) => {
    for (const e of fs.existsSync(at) ? fs.readdirSync(at, { withFileTypes: true }) : []) {
      const p = path.join(at, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p).replace(/\\/g, '/')] = e.isFile() ? fs.readFileSync(p, 'latin1') : 'a link';
    }
  };
  walk(dir);
  return out;
};
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');
const older = (texts) => Object.entries(texts).map(([name, text]) => ({ role: name.replace('.md', ''), text, bytes: Buffer.from(text) }));
/** Takes a box's value as it is. */
const KEEP = (o) => {
  assert.equal(o.validateInput?.(o.value), undefined, `${o.title} starts with ${o.value}, which it refuses`);
  return o.value;
};
const LOCAL = { picks: ['Local branches', 'Ask before each change'], inputs: [KEEP, KEEP], answers: ['Write and Start'] };
const FOLDER = { picks: ['In the folder', 'Ask before each change'], inputs: [KEEP], answers: ['Write and Start'] };
const fresh = (steps) => ({ ...steps, picks: [...steps.picks], inputs: [...steps.inputs], answers: [...steps.answers] });
/** Runs the command on `dir`, and checks that the agents in use are byte for byte what they were. */
async function on(dir, ui, options) {
  const before = tree(agentsIn(dir));
  await tailor(ui, options).run(dir);
  assert.deepEqual(tree(agentsIn(dir)), before, 'the agents in use were changed');
  return ui;
}
const last = (ui) => ui.asked.at(-1);

test('the packaged older kind is what 0.6.103 to 0.6.106 shipped', () => {
  const hash = (role) => createHash('sha256').update(shipped(role)).digest('hex');
  assert.deepEqual(ROLES.map((r) => [r, hash(r)]), [
    ['worker', '6973425a42a60f34f2de5f5aaa8b42c513f887cd6e37e97f6b1ef04ea5502f5a'],
    ['reviewer', '92579e5754a37a41e120d3164aab8b405b3e2374065e45099b9a20c15d3d9dc9'],
    ['orchestrator', 'ecb0cfdee792a0a411583e6256a9a2d915e2aa616b095a5717bc08ce17efa97f'],
  ]);
});

test('what the old files say is read back, and filled in again gives the same files', async () => {
  for (const base of ['main', 'release/2.x', 'a`b']) {
    for (const tests of ['npm test', '', 'pytest -k "not slow"', 'echo `date` && make']) {
      const files = every((r) => filled(r, { key: 'WEB2', base, tests }));
      for (const some of [files, ...Object.entries(files).map(([n, t]) => ({ [n]: t }))]) {
        const values = oldValues(older(some));
        const at = JSON.stringify([base, tests, Object.keys(some)]);
        // The orchestrator's file has no test command.
        const only = Object.keys(some).join() === 'orchestrator.md';
        assert.deepEqual(values, { keys: ['WEB2'], base, tests: only ? undefined : tests }, at);
        const again = await oldTexts(EXT, older(some), { ...values, key: values.keys[0] });
        for (const [name, text] of Object.entries(some)) assert.equal(again[name.replace('.md', '')], text, `${at} ${name}`);
      }
    }
  }
});

test('a line the user changed is not taken for a value and shows as a difference, and so does a file that says something else', async () => {
  const two = '- **Tests:** `npm test`, then `npm run lint`';
  const files = every((r) => filled(r).replace('- **Tests:** `npm test`', two));
  const values = oldValues(older(files));
  assert.deepEqual(values, { keys: ['APP'], base: 'main', tests: undefined });
  const text = (await oldTexts(EXT, older(files), { ...values, key: 'APP' })).worker;
  assert.equal(text, files['worker.md'].replace(two, '- **Tests:** {{TESTS}}'));

  // One set of values for all: the first file that has one.
  const differ = { 'worker.md': filled('worker'), 'reviewer.md': filled('reviewer', { key: 'WEB', base: 'dev', tests: 'make test' }) };
  assert.deepEqual(oldValues(older(differ)), { keys: ['APP', 'WEB'], base: 'main', tests: 'npm test' });
  assert.match((await oldTexts(EXT, older(differ), { key: 'APP', base: 'main', tests: 'npm test' })).reviewer, /- \*\*Base branch:\*\* `main`\n- \*\*Tests:\*\* `npm test`\n/);

  // No value at all: every blank stays.
  const none = await oldTexts(EXT, older({ 'worker.md': 'x' }), {});
  assert.equal(none.worker, shipped('worker'));
  // Windows line ends in the user's file: the same in ours, or every line would differ.
  const windows = filled('worker').replace(/\n/g, '\r\n');
  assert.equal((await oldTexts(EXT, older({ 'worker.md': windows }), { key: 'APP', base: 'main', tests: 'npm test' })).worker, windows);
});

test("which old agents are changed over: each file of template 1, with the user's own left out", async () => {
  const seen = async (agents) => {
    const found = await readAgents(agentsIn(folder(agents, { git: false })));
    return { older: found.older?.map((o) => o.role), own: found.own };
  };
  const files = every((r) => filled(r));
  assert.deepEqual(await seen(files), { older: [...ROLES], own: [] });
  assert.deepEqual(await seen(every((r) => filled(r).replace(/\n/g, '\r\n'))), { older: [...ROLES], own: [] });
  assert.deepEqual(await seen({ ...files, 'reviewer.md': own }), { older: ['worker', 'orchestrator'], own: ['reviewer'] });
  assert.deepEqual(await seen({ 'reviewer.md': files['reviewer.md'] }), { older: ['reviewer'], own: [] });
});

test('the command on template 1 agents: the questions start from what the old files say, a confirmation, six files, and the changeover prompt', async () => {
  const mine = filled('worker', { base: 'dev', tests: 'make check' }).replace('## Your branch', 'Never touch `archive/`.\n\n## Your branch');
  const dir = folder({ ...every((r) => filled(r, { base: 'dev', tests: 'make check' })), 'worker.md': mine }, { files: { 'package.json': '{"scripts":{"test":"node --test"}}' } });
  run(dir, 'branch', 'dev');
  const files = tree(dir);
  const ui = fresh(LOCAL);
  ui.answers = [() => (assert.deepEqual(tree(dir), files, 'something was written before the yes'), 'Write and Start')];
  await on(dir, ui);
  assert.deepEqual(ui.asked.map((a) => a.pick ?? a.input ?? a.text), [
    'Tailor Agents with Claude: how work is done',
    'Tailor Agents with Claude: changes outside the folder',
    'Tailor Agents with Claude: base branch',
    'Tailor Agents with Claude: test command',
    `Write new agents for APP beside the old ones in ${dir}?`,
  ]);
  assert.deepEqual(ui.asked.filter((a) => a.input).map((a) => a.value), ['dev', 'make check']);
  const { detail, buttons } = last(ui);
  assert.deepEqual(buttons, ['Write and Start']);
  for (const part of [
    `• ${newIn(dir)}: worker.md, reviewer.md and orchestrator.md (new)\n• ${path.join(newIn(dir), 'template-1')}: worker.md, reviewer.md and orchestrator.md (new), the older kind`,
    `The agents in ${agentsIn(dir)} stay in use and are not changed now.`,
    'After your yes there, it copies yours to .claude/agents-before and puts the new ones in place.',
    "They work on the vault's project APP, and test with make check.",
    'How work is done here: Local branches. Each item gets a branch from dev on this computer',
    'Before each change to anything outside the folder',
    "Git will show .claude/agents-new as new files: don't commit them.",
  ]) assert.ok(detail.includes(part), `the confirmation has no "${part}": ${detail}`);
  assert.doesNotMatch(detail, /There is no |of your own/);

  const texts = await roleTexts(EXT, { key: 'APP', base: 'dev', tests: 'make check' }, { way: 'local-branches', live: 'ask' });
  assert.deepEqual(Object.keys(tree(newIn(dir))).sort(), [...ROLES.map((r) => `${r}.md`), ...ROLES.map((r) => `template-1/${r}.md`)].sort());
  for (const role of ROLES) {
    assert.equal(read(newIn(dir), `${role}.md`), texts[role]);
    assert.equal(read(newIn(dir), 'template-1', `${role}.md`), filled(role, { base: 'dev', tests: 'make check' }));
  }
  assert.deepEqual(Object.keys(tree(dir)).length, Object.keys(files).length + 6, 'something else was written');
  assert.deepEqual(ui.starts, [{ cwd: dir, name: `Tailor agents: ${path.basename(dir)}`, prompt: await changeoverPrompt(EXT, ROLES, '') }]);
  assert.deepEqual(ui.logs, [`Tailor agents: ${newIn(dir)}: wrote new agents for worker, reviewer and orchestrator, and the older kind beside them`]);
});

test('an old base branch that the chosen way has not got, and a file with no value, give the questions their own start', async () => {
  const dir = folder(every((r) => filled(r, { base: 'gone' }).replace('- **Tests:** `npm test`', '- **Tests:** ask me')), { files: { 'package.json': '{"scripts":{"test":"node --test"}}' } });
  const ui = await on(dir, fresh(LOCAL));
  assert.deepEqual(ui.asked.filter((a) => a.input).map((a) => a.value), ['main', 'npm test']);
  // What the old files say is what they are compared with, not what was chosen now.
  assert.match(read(newIn(dir), 'template-1', 'worker.md'), /- \*\*Base branch:\*\* `gone`\n- \*\*Tests:\*\* \{\{TESTS\}\}\n/);

  // None set is a value too, and stays one.
  const none = folder(every((r) => filled(r, { tests: '' })), { files: { 'package.json': '{"scripts":{"test":"node --test"}}' } });
  assert.deepEqual((await on(none, fresh(LOCAL))).asked.filter((a) => a.input).map((a) => a.value), ['main', '']);
});

test('a Tests line changed by hand: only the older kind beside the new files shows it, as a word in double braces, and the prompt says that it is a difference', async () => {
  const two = '- **Tests:** `npm test`, then `npm run lint`';
  const mine = every((r) => filled(r).replace('- **Tests:** `npm test`', two));
  const dir = folder(mine, { files: { 'package.json': '{"scripts":{"test":"node --test","lint":"node lint.js"}}' } });
  const ui = await on(dir, fresh(LOCAL));
  // Nothing the user sees in the command has the second command, so it is up to the session to name it.
  assert.deepEqual(ui.asked.filter((a) => a.input).map((a) => a.value), ['main', 'npm test']);
  assert.doesNotMatch(JSON.stringify(ui.asked), /lint/);
  for (const role of ['worker', 'reviewer']) {
    assert.doesNotMatch(read(newIn(dir), `${role}.md`), /lint/);
    const old = read(newIn(dir), 'template-1', `${role}.md`);
    assert.equal(old, mine[`${role}.md`].replace(two, '- **Tests:** {{TESTS}}'));
    assert.deepEqual(old.match(/\{\{\w+\}\}/g), ['{{TESTS}}']);
  }
  assert.doesNotMatch(read(newIn(dir), 'template-1', 'orchestrator.md'), /\{\{/);
  const { prompt } = ui.starts[0];
  assert.ok(prompt.includes('Every difference is something I added, changed or took out. A word in double braces there marks a line I changed by hand: what mine says on that line is a difference too, like the others.'), prompt);
  assert.doesNotMatch(prompt, /double braces there is none|value of this folder's/);
});

test('the project key is asked when the old files name several, or none', async () => {
  const several = folder({ 'worker.md': filled('worker'), 'reviewer.md': filled('reviewer', { key: 'WEB' }) });
  const ui = await on(several, { ...fresh(LOCAL), picks: ['WEB', ...LOCAL.picks] });
  assert.deepEqual([ui.asked[0].pick, ui.asked[0].rows.map((r) => r.label)], ['Tailor Agents with Claude: project', ['APP', 'WEB']]);
  assert.match(read(newIn(several), 'worker.md'), /on the `WEB` project/);
  assert.match(read(newIn(several), 'template-1', 'worker.md'), /on the `WEB` project/);

  const none = folder(every((r) => filled(r).replaceAll('APP', 'my')));
  const typed = await on(none, { ...fresh(LOCAL), inputs: [' OPS ', KEEP, KEEP] });
  assert.equal(typed.asked[0].input, 'Tailor Agents with Claude: project');
  assert.deepEqual(['ops', 'O', '1OPS', ''].map((v) => typeof typed.asked[0].validate(v)), ['string', 'string', 'string', 'string']);
  assert.equal(typed.asked[0].validate(' OPS '), undefined);
  assert.match(read(newIn(none), 'worker.md'), /on the `OPS` project/);
  assert.match(read(newIn(none), 'template-1', 'worker.md'), /on the `\{\{KEY\}\}` project/);
});

test('only the roles that are there get new files, and the confirmation names a missing one and one of the user\'s own', async () => {
  const dir = folder({ 'worker.md': filled('worker'), 'orchestrator.md': own });
  const ui = await on(dir, fresh(LOCAL));
  assert.match(last(ui).detail, /orchestrator\.md is of your own, and is left out\. There is no reviewer\.md, so no new one is made\. Add Agents to a Repo… can add it later\./);
  assert.deepEqual(Object.keys(tree(newIn(dir))).sort(), ['template-1/worker.md', 'worker.md']);
  assert.equal(ui.starts[0].prompt, await changeoverPrompt(EXT, ['worker'], ''));
  const one = await on(folder({ 'worker.md': filled('worker') }), fresh(LOCAL));
  assert.match(last(one).detail, /There is no reviewer\.md or orchestrator\.md, so no new one is made\. .+ can add them later\./);
});

test('leaving any step writes nothing and starts nothing', async () => {
  const no = () => undefined;
  const steps = {
    'the way': { picks: [undefined] },
    'live systems': { picks: ['Local branches', undefined] },
    'the base branch': { ...LOCAL, inputs: [no] },
    'the tests': { ...LOCAL, inputs: [KEEP, no] },
    'the confirmation': { ...LOCAL, answers: [undefined] },
  };
  const dir = folder();
  const before = tree(dir);
  for (const [what, ui] of Object.entries(steps)) {
    await on(dir, fresh({ picks: [], inputs: [], answers: [], ...ui }));
    assert.deepEqual(tree(dir), before, what);
  }
  const none = folder(every((r) => filled(r).replaceAll('APP', 'my')));
  const ui = await on(none, { inputs: [no] });
  assert.deepEqual([ui.asked.length, ui.starts, fs.existsSync(newIn(none))], [1, [], false]);
});

test('without Git, or a commit, only In the folder can be used; the session is told of the setting, and Git is not', async () => {
  const dir = folder(undefined, { git: false });
  const ui = { ...fresh(FOLDER), picks: ['Pull requests', ...FOLDER.picks], answers: ['Choose Another Way', 'Write and Start'] };
  await on(dir, ui);
  assert.match(ui.asked[1].text, /^Pull requests can't be used in /);
  const { detail } = last(ui);
  assert.match(detail, /How work is done here: In the folder\./);
  assert.match(detail, /once you are happy with the new agents\.$/);
  assert.deepEqual(ui.asked.filter((a) => a.input).map((a) => [a.input, a.value]), [['Tailor Agents with Claude: checks', 'npm test']]);
  const entry = `\`"APP": { "folder": ${JSON.stringify(dir)}, "agent": "worker", "worktree": false }\``;
  assert.ok(ui.starts[0].prompt.includes(` It also gives me this entry for \`claudeSessions.agentVault.projects\` in my VS Code settings, so that new workers start in this folder itself, with no worktree: ${entry}. Don't change my settings yourself.\n`), ui.starts[0].prompt);
  assert.doesNotMatch(read(newIn(dir), 'worker.md'), /isolation:/);

  const ignored = folder(undefined, { files: { '.gitignore': '# made up\n.claude/\n' } });
  assert.match(last(await on(ignored, fresh(LOCAL))).detail, /Git ignores \.claude\/agents-new \(\.gitignore, line 2\)\.$/);
});

test('what the session says of the setting: an entry to paste, a line to take out, or nothing when it fits', () => {
  const repo = path.join(TEMP, 'repo');
  const say = (projects, more) => settingSentence(projects, { repo, key: 'APP', inFolder: true, worker: true, ...more });
  const entry = (text) => new RegExp(`with no worktree: \`${text.replace(/[\\{}.]/g, '\\$&')}\`\\. Don't change my settings yourself\\.$`);
  const at = JSON.stringify(repo);
  assert.match(say({ APP: { folder: repo, agent: 'my-worker' } }), entry(`"APP": { "folder": ${at}, "agent": "my-worker", "worktree": false }`));
  assert.match(say(undefined), entry(`"APP": { "folder": ${at}, "agent": "worker", "worktree": false }`));
  assert.match(say(undefined, { worker: false }), entry(`"APP": { "folder": ${at}, "worktree": false }`));
  assert.match(say({ APP: { folder: path.join(TEMP, 'other'), agent: 'theirs', worktree: false } }), entry(`"APP": { "folder": ${at}, "agent": "worker", "worktree": false }`), 'saved for another folder');
  assert.equal(say({ APP: { folder: repo, worktree: false } }), '');
  assert.match(say({ APP: { folder: repo, worktree: false } }, { inFolder: false }), /^ It also tells me to take `"worktree": false` out of the entry `APP` in /);
  for (const projects of [undefined, { APP: { folder: repo } }, { APP: { folder: path.join(TEMP, 'other'), worktree: false } }]) assert.equal(say(projects, { inFolder: false }), '');
  assert.deepEqual([say(undefined, { key: undefined }), say(undefined, { inFolder: undefined })], ['', '']);
});

test('the prompt: about the new files, with the old ones, the older kind and the two exceptions named, and nothing left to fill in', async () => {
  const text = await changeoverPrompt(EXT, ['worker', 'orchestrator'], ' AND THIS.');
  assert.doesNotMatch(text, /\{\{|\}\}|\r|\n$|\n\n\n/);
  for (const part of [
    'The agents in `.claude/agents/` are of an older kind, with how work is done mixed in all through: `worker.md` and `orchestrator.md`.',
    'are in `.claude/agents-new/`. In `.claude/agents-new/template-1/` is the older kind',
    'A word in double braces there marks a line I changed by hand: what mine says on that line is a difference too, like the others.',
    // A blank can be on lines the user didn't change, but one of those can also have another change of the user's.
    'Where the same word is on several lines of a file, list them as one difference, but anything else I changed on such a line is a difference of its own.',
    'Copy `worker.md` and `orchestrator.md` from `.claude/agents-new/` over mine',
    // tailor.md's sentence that these are the exceptions to.
    'Step 5 says to change only the part, and no other file.** Here that has two exceptions',
    'Only a yes that comes after this question counts.',
    "Don't delete them. AND THIS.\n\nFit this folder's agent vault agents to how I work. They are in `.claude/agents-new/`: `worker.md` and `orchestrator.md`.",
    'Change only the part, in the files named above: no other file',
  ]) assert.ok(text.includes(part), `the prompt doesn't say: ${part}`);
  // The same text about the files as for agents of today's kind, but for their folder.
  assert.ok(text.endsWith((await tailorPrompt(EXT, ['worker.md', 'orchestrator.md'])).replace('They are in `.claude/agents/`:', 'They are in `.claude/agents-new/`:')));
});

test('run again, it offers to go on with what is there: no questions and no writes, also when Claude has changed the new files', async () => {
  const dir = folder();
  await on(dir, fresh(FOLDER));
  const worker = path.join(newIn(dir), 'worker.md');
  fs.writeFileSync(worker, read(worker).replace('**In the folder.**', 'Synthetic. ').replace('name: worker', 'name: my-worker'));
  const before = tree(dir);
  for (const answer of [undefined, 'Go On']) {
    const ui = await on(dir, { answers: [answer] });
    assert.deepEqual(ui.asked.map((a) => [a.text, a.buttons]), [[`Go on with the new agents in ${newIn(dir)}?`, ['Go On']]]);
    assert.match(ui.asked[0].detail, /project APP\. How work is done here: In the folder\.\n\n.+ nothing is written\. .+\n\nTo choose again how work is done, delete .+agents-new first\.$/s);
    assert.deepEqual(tree(dir), before);
    assert.equal(ui.starts.length, answer ? 1 : 0);
    if (answer) assert.match(ui.starts[0].prompt, /"APP": \{ .+"worktree": false \}/);
  }
  const branches = folder({ 'orchestrator.md': filled('orchestrator') });
  await on(branches, fresh(LOCAL));
  assert.deepEqual(await earlierStart(EXT, agentsIn(branches), ['orchestrator']), { key: 'APP', way: 'Local branches', inFolder: false });
});

test('an agents-new that a session could not go on with is refused, saying what is wrong and to delete it, and is left as it is', async () => {
  const elsewhere = path.join(TEMP, 'elsewhere');
  fs.mkdirSync(path.join(elsewhere, 'template-1'), { recursive: true });
  const at = (...p) => (dir) => path.join(newIn(dir), ...p);
  const cases = {
    'an empty folder': [(dir) => fs.mkdirSync(newIn(dir)), /it has no folder template-1\./, false],
    'a file': [(dir) => fs.writeFileSync(newIn(dir), 'x'), /agents-new is a file, not a folder\./, false],
    'a link': [(dir) => fs.symlinkSync(elsewhere, newIn(dir), 'junction'), /agents-new is a link, not a folder\./, false],
    'a link to nothing': [(dir) => fs.symlinkSync(path.join(TEMP, 'nothing'), newIn(dir), 'junction'), /agents-new is a link, not a folder\./, false],
    'a new file missing': [(dir) => fs.rmSync(at('reviewer.md')(dir)), /it has no reviewer\.md\./],
    'a folder in its place': [(dir) => (fs.rmSync(at('reviewer.md')(dir)), fs.mkdirSync(at('reviewer.md')(dir))), /it has no reviewer\.md\./],
    'an old one missing': [(dir) => fs.rmSync(at('template-1', 'worker.md')(dir)), /it has no template-1\/worker\.md\./],
    'the part gone': [(dir) => fs.writeFileSync(at('worker.md')(dir), own), /its worker\.md doesn't have the part "How work is done here" once\./],
    'an old one changed': [(dir) => fs.appendFileSync(at('template-1', 'worker.md')(dir), 'More.\n'), /its template-1\/worker\.md isn't the older text as SessionsAI writes it\./],
  };
  for (const [what, [change, why, complete = true]] of Object.entries(cases)) {
    const dir = folder();
    if (complete) await on(dir, fresh(LOCAL));
    change(dir);
    const before = tree(dir);
    const ui = await on(dir, {});
    assert.deepEqual([ui.asked.length, last(ui).kind, ui.starts], [1, 'warning', []], what);
    assert.match(last(ui).detail, why, what);
    assert.match(last(ui).detail, /Delete it, then run Tailor Agents with Claude… again\. Nothing was changed\.$/, what);
    assert.deepEqual(tree(dir), before, what);
  }
});

test('a folder, an old file or an agents-new that changed while a box was open: nothing is written and nothing starts', async () => {
  const changes = {
    'an old file': (dir) => fs.appendFileSync(path.join(agentsIn(dir), 'worker.md'), 'x'),
    'an old file gone': (dir) => fs.rmSync(path.join(agentsIn(dir), 'worker.md')),
    'an agents-new': (dir) => fs.mkdirSync(newIn(dir)),
    'no Git any more': (dir) => fs.rmSync(path.join(dir, '.git'), { recursive: true, force: true }),
  };
  for (const [what, change] of Object.entries(changes)) {
    const dir = folder();
    let then;
    const ui = { ...fresh(LOCAL), answers: [() => (change(dir), (then = tree(dir)), 'Write and Start')] };
    await tailor(ui).run(dir);
    assert.deepEqual([last(ui).kind, last(ui).text], ['error', 'The agents could not be tailored. The folder or its agents changed in the meantime. Nothing was written.'], what);
    assert.deepEqual([tree(dir), ui.starts], [then, []], what);
  }
  const dir = folder();
  await on(dir, fresh(LOCAL));
  const ui = { answers: [() => (fs.rmSync(newIn(dir), { recursive: true }), 'Go On')] };
  await on(dir, ui);
  assert.match(last(ui).text, /changed in the meantime\. Nothing was written\.$/);
  assert.deepEqual(ui.starts, []);
});

test('a terminal that can not start Claude Code is refused before anything is written', async () => {
  const dir = folder();
  const seen = [];
  const ui = await on(dir, fresh(LOCAL), { refusal: (s) => (seen.push(s), 'A synthetic reason.') });
  assert.deepEqual([last(ui).kind, last(ui).text, ui.starts, fs.existsSync(newIn(dir))], ['error', 'A synthetic reason. Nothing was written.', [], false]);
  assert.equal(seen[0].prompt, await changeoverPrompt(EXT, ROLES, ''));
});

test('a write that fails starts nothing, names the file and says to delete agents-new, which is then refused until it is gone', async (t) => {
  const dir = folder();
  const open = fsp.open;
  const mocked = t.mock.method(fsp, 'open', (file, ...rest) => (file === path.join(newIn(dir), 'reviewer.md') ? Promise.reject(new Error('a synthetic failure')) : open(file, ...rest)));
  const ui = await on(dir, fresh(LOCAL));
  mocked.mock.restore();
  assert.equal(last(ui).text, `The new agents are not complete, so no session was started. ${path.join(newIn(dir), 'reviewer.md')} could not be written: a synthetic failure. Delete ${newIn(dir)}, then run Tailor Agents with Claude… again. The agents in ${agentsIn(dir)} are as they were.`);
  assert.deepEqual([last(ui).kind, ui.starts], ['error', []]);
  assert.match(last(await on(dir, {})).detail, /it has no reviewer\.md\. Delete it/);
});

test('a session that does not start leaves the new files, and says that running the command again goes on from there', async () => {
  const dir = folder();
  const ui = await on(dir, { ...fresh(LOCAL), start: false });
  const again = `The new agents are in ${newIn(dir)}. Run Tailor Agents with Claude… again to go on from there.`;
  assert.deepEqual([last(ui).kind, last(ui).text], ['info', again]);
  const failing = await on(dir, { answers: ['Go On'], start: () => Promise.reject(new Error('a synthetic failure')) });
  assert.deepEqual(failing.asked.slice(1).map((a) => a.text), ['The session could not be started. a synthetic failure', again]);
});

test('a changeover that stopped halfway: both kinds are refused, and a complete agents-new is named as the way on', async () => {
  const dir = folder();
  await on(dir, fresh(LOCAL));
  fs.copyFileSync(path.join(newIn(dir), 'worker.md'), path.join(agentsIn(dir), 'worker.md'));
  const ui = await on(dir, {});
  assert.ok(last(ui).detail.endsWith(`If this is a changeover that stopped halfway, go on in that session, or copy reviewer.md and orchestrator.md from ${newIn(dir)} yourself. Keep a copy of the old ones first. Nothing was changed.`), last(ui).detail);
  fs.rmSync(newIn(dir), { recursive: true });
  assert.doesNotMatch(last(await on(dir, {})).detail, /halfway/);
});
