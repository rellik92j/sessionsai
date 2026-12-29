// Copilot CLI's folder trust in Chat here (docs/dev/copilot-chat.md, "Folder trust"): what a session is set up with, the
// question about a folder, and the answers a window keeps. How a chat uses them is in copilotRuntime.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { inRepository, REAL_PATH_WAIT_MS, sessionSetup, trustedByEnvironment, trustQuestion, TrustAnswers, TRUSTED_OPTIONS } = require('../out/copilotTrust');

const HOME = path.resolve('/home/me');
const FOLDER = path.resolve('/w/proj');
/** A disk that has every path, with no links and no repository. */
const PLAIN = { realpath: async (p) => p, lstat: () => Promise.reject(Object.assign(new Error('none'), { code: 'ENOENT' })) };
const setup = (env, settings = {}, folder = FOLDER, disk = PLAIN) => sessionSetup(async () => ({ settings }), folder, () => undefined, env, HOME, disk);

test("the user's own folders: under COPILOT_HOME, else ~/.copilot and ~/.agents/skills; none for a COPILOT_HOME that is no full path", async () => {
  const at = path.resolve('/elsewhere/copilot');
  for (const [env, skills, agents] of [
    [{ COPILOT_HOME: at }, [path.join(at, 'skills')], [path.join(at, 'agents')]],
    ...[{}, { COPILOT_HOME: '' }].map((env) => [env, [path.join(HOME, '.copilot', 'skills'), path.join(HOME, '.agents', 'skills')], [path.join(HOME, '.copilot', 'agents')]]),
    // Copilot CLI would look for it in the session's folder.
    [{ COPILOT_HOME: 'copilot' }, [], []],
  ]) {
    const { opening, trusted } = await setup(env);
    assert.deepEqual(opening, {
      enableConfigDiscovery: false,
      skills: { directories: skills },
      agents: { directories: agents },
      hooks: { enableRepositoryHooks: false },
      tools: { excludedTools: ['lsp'] },
    });
    assert.equal(trusted, TRUSTED_OPTIONS);
  }
});

test("a COPILOT_HOME with no drive: the user's own skill folder is on the drive of the session's folder", { skip: process.platform !== 'win32' }, async () => {
  for (const [folder, skills] of [
    ['Q:\\w\\proj', 'Q:\\copilot-home\\skills'],
    ['\\\\server\\share\\proj', '\\\\server\\share\\copilot-home\\skills'],
  ]) {
    for (const home of ['\\copilot-home', '/copilot-home/']) {
      const { opening } = await setup({ COPILOT_HOME: home }, {}, folder);
      assert.deepEqual(opening.skills.directories, [skills], `${home} in ${folder}`);
    }
    // By the drive's current folder, which the session's folder decides: not the user's own, as any relative path.
    assert.deepEqual((await setup({ COPILOT_HOME: 'Q:copilot-home' }, {}, folder)).opening.skills.directories, []);
  }
});

test('skill folders the user added: from the setting and COPILOT_SKILLS_DIRS; relative ones and one inside the session folder wait for trust', async () => {
  const [one, two] = [path.resolve('/added/one'), path.resolve('/added/two')];
  const own = [path.join(HOME, '.copilot', 'skills'), path.join(HOME, '.agents', 'skills')];
  const inside = path.join(FOLDER, 'tools', 'skills');
  const { opening, trusted } = await setup(
    { COPILOT_SKILLS_DIRS: `${two}, ,rel,../beside` },
    { skillDirectories: { value: [one, '~/more', inside, 7, ''] }, disabledSkills: { value: ['off'] }, ignoredSkillsLocations: { value: ['~/ignored'] } },
  );
  const rest = { disabledSkills: ['off'], ignoredLocations: ['~/ignored'] };
  assert.deepEqual(opening.skills, { directories: [...own, one, path.join(HOME, 'more'), two], ...rest });
  assert.deepEqual(trusted, { ...TRUSTED_OPTIONS, skills: { directories: [...own, one, path.join(HOME, 'more'), inside, two, path.join(FOLDER, 'rel'), path.resolve('/w/beside')], ...rest } });
});

/** Real folders: a repository with `team` and `packages/a`, `outside` beside it, and links to both. */
function world(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sa-copilot-trust-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const at = (...names) => path.join(base, ...names);
  for (const dir of ['repo/.git', 'repo/team/x', 'repo/packages/a', 'outside', 'plain/a', 'plain/team', 'copy/team', 'copy/packages/a/.git']) fs.mkdirSync(at(dir), { recursive: true });
  const link = (target, name) => (fs.symlinkSync(target, at(name), 'junction'), at(name));
  return { at, link };
}

test('an added skill folder anywhere in the repository waits for trust, by real paths, and one outside does not', async (t) => {
  const { at, link } = world(t);
  const toTeam = link(at('repo/team'), 'to-team');
  const toRepo = link(at('repo'), 'to-repo');
  const toOutside = link(at('outside'), 'to-outside');
  const inRepoOut = link(at('outside'), 'repo/out');
  const toPackage = link(at('repo/packages/a'), 'to-package');
  for (const [name, folder, added, waits] of [
    ['elsewhere in the repository', at('repo/packages/a'), at('repo/team'), true],
    ['relative', at('repo/packages/a'), '../../team', true],
    ['a link into the repository', at('repo'), toTeam, true],
    ['the session folder a link', toRepo, at('repo/team'), true],
    ['a session folder below a link', path.join(toRepo, 'packages', 'a'), at('repo/team'), true],
    ['a session folder that is a link to a subfolder', toPackage, at('repo/team'), true],
    ['written as in the repository, a link out of it', at('repo'), inRepoOut, true],
    ['the repository itself', at('repo/packages/a'), at('repo'), true],
    ['one that is not there', at('repo'), at('gone'), true],
    ['a session folder that is not there', at('gone'), at('outside'), true],
    ['outside', at('repo'), at('outside'), false],
    ['a link to a folder outside', at('repo/packages/a'), toOutside, false],
    ['no repository, beside the session folder', at('plain/a'), at('plain/team'), false],
    ['no repository, in the session folder', at('plain'), at('plain/team'), true],
    ['no repository, a drive root', path.parse(at()).root, at('outside'), true],
    ['relative, no repository', at('plain/a'), '../team', true],
    ['relative, a .git folder in the session folder', at('copy/packages/a'), '../../team', true],
    ['relative, beside the repository', at('repo'), '../outside', true],
    // The root of whichever drive the session's folder is on.
    ...(process.platform === 'win32' ? [['no drive', at('plain/a'), at('plain/team').slice(2), true]] : []),
  ]) {
    const { opening, trusted } = await sessionSetup(async () => ({ settings: { skillDirectories: { value: [added] } } }), folder, () => undefined, {}, HOME);
    const full = path.resolve(folder, added);
    assert.equal(opening.skills.directories.includes(full), !waits, name);
    assert.ok((trusted.skills ?? opening.skills).directories.includes(full), `${name}: there once trusted`);
  }
});

test('a skill folder added by its full path outside the repository loads without trust, also when a relative entry leads to it', async (t) => {
  const { at } = world(t);
  const { opening } = await sessionSetup(async () => ({ settings: { skillDirectories: { value: ['../outside', at('outside')] } } }), at('repo'), () => undefined, {}, HOME);
  assert.equal(opening.skills.directories.filter((d) => d === at('outside')).length, 1);
});

test("the repository of a submodule or a linked worktree: the one further up that holds it, else its own folder", async (t) => {
  const { at } = world(t);
  const inside = async (folder, p) => (await inRepository(folder, [p])).has(p);
  fs.mkdirSync(at('repo/sub/deep'), { recursive: true });
  fs.writeFileSync(at('repo/sub/.git'), 'gitdir: ../.git/modules/sub\n');
  assert.equal(await inside(at('repo/sub/deep'), at('repo/team')), true);
  fs.writeFileSync(at('plain/.git'), 'gitdir: ../repo/.git/worktrees/plain\n');
  assert.deepEqual([await inside(at('plain/a'), at('plain/team')), await inside(at('plain/a'), at('outside'))], [true, false]);
});

test('an added folder waits for trust when the disk does not say where it is, or not in time; the others are not held up', { timeout: 10_000 }, async (t) => {
  const server = '//server/share/skills';
  const near = path.resolve('/near');
  const hangs = { ...PLAIN, realpath: (p) => (p === server ? new Promise(() => undefined) : Promise.resolve(p)) };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked = inRepository(FOLDER, [server, near], hangs);
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(REAL_PATH_WAIT_MS);
  assert.deepEqual([...(await asked)], [server]);
  const refused = { ...PLAIN, lstat: () => Promise.reject(Object.assign(new Error('no'), { code: 'EACCES' })) };
  assert.deepEqual([...(await inRepository(FOLDER, [near], refused))], [near], 'the repository is not known');
  assert.deepEqual([...(await inRepository(undefined, [near], PLAIN))], [near], 'no folder');
});

test('settings that cannot be read, or have another shape, leave only the two folders', async () => {
  const { opening } = await setup({});
  const lines = [];
  const failed = await sessionSetup(() => Promise.reject(new Error('Unhandled method')), FOLDER, (l) => lines.push(l), {}, HOME);
  assert.deepEqual(failed.opening, opening);
  assert.match(lines[0], /Unhandled method/);
  for (const settings of [null, 'x', { skillDirectories: 'x' }, { skillDirectories: { value: 'x' }, disabledSkills: null }]) {
    assert.deepEqual((await setup({}, settings)).opening, opening, JSON.stringify(settings));
  }
  assert.deepEqual((await sessionSetup(async () => undefined, FOLDER, () => undefined, {}, HOME)).opening, opening);
});

test('COPILOT_ALLOW_ALL trusts the folder at exactly "true"', () => {
  assert.equal(trustedByEnvironment({ COPILOT_ALLOW_ALL: 'true' }), true);
  for (const value of [undefined, '', '1', 'yes', 'TRUE', ' true', 'false']) {
    assert.equal(trustedByEnvironment({ COPILOT_ALLOW_ALL: value }), false, String(value));
  }
});

test("the question: Don't Trust is first, where a stray key lands, and it says what trusting allows", () => {
  const ask = trustQuestion(FOLDER);
  assert.deepEqual(ask.buttons.map((b) => [b.label, b.answer]), [["Don't Trust", 'no'], ['Trust for This Session', 'session'], ['Trust and Remember', 'remember']]);
  assert.match(ask.message, /"proj"/);
  assert.ok(ask.detail.startsWith(FOLDER));
  assert.match(ask.detail, /skills, custom agents, hooks and MCP servers/);
});

test('the answers: asked once per folder, the open question shared, one closed without an answer asked again', async () => {
  const shown = [];
  const lines = [];
  const t = new TrustAnswers((folder) => new Promise((resolve, reject) => shown.push({ folder, resolve, reject })), (l) => lines.push(l), PLAIN);
  const settled = () => new Promise((r) => setImmediate(r));
  const [a, b, other] = [t.ask(FOLDER), t.ask(`${FOLDER}${path.sep}`), t.ask(path.join(FOLDER, 'sub'))];
  await settled();
  assert.deepEqual(shown.map((s) => s.folder), [FOLDER, path.join(FOLDER, 'sub')]);
  shown[0].resolve(undefined);
  assert.deepEqual([await a, await b], [undefined, undefined]);
  const again = t.ask(FOLDER);
  await settled();
  assert.equal(shown.length, 3);
  shown[2].resolve('no');
  assert.equal(await again, 'no');
  assert.equal(await t.ask(FOLDER), 'no');
  // One that fails is no answer either.
  shown[1].reject(new Error('no window'));
  assert.equal(await other, undefined);
  assert.match(lines[0], /no window/);
  void t.ask(path.join(FOLDER, 'sub'));
  await settled();
  assert.equal(shown.length, 4);
});

test("a folder added to Copilot CLI's list is trusted for the window from then on, not added again", async () => {
  let shown = 0;
  const t = new TrustAnswers(async () => (shown++, 'remember'));
  assert.equal(await t.ask(FOLDER), 'remember');
  assert.equal(await t.ask(FOLDER), 'remember', 'until it was added');
  t.remembered(FOLDER);
  assert.equal(await t.ask(FOLDER), 'session');
  assert.equal(shown, 1);
});

test('the answers go by the real path as the disk spells it: spellings of one folder share one, two that differ by case do not', async (t) => {
  const { at, link } = world(t);
  const shown = [];
  const answers = new TrustAnswers(async (folder) => (shown.push(folder), 'remember'));
  const toRepo = link(at('repo'), 'to-repo');
  assert.equal(await answers.ask(at('repo')), 'remember');
  assert.equal(await answers.ask(toRepo), 'remember');
  answers.remembered(toRepo);
  assert.equal(await answers.ask(at('repo')), 'session', 'remembered under either spelling');
  if (fs.existsSync(at('REPO'))) {
    assert.equal(await answers.ask(at('REPO')), 'session', 'a disk that ignores case has one folder');
  }
  assert.deepEqual(shown, [at('repo')]);

  // A folder that keeps case apart, or can't be read: only the same spelling is the same folder.
  const [one, two] = [path.resolve('/w/Proj'), path.resolve('/w/proj')];
  for (const disk of [PLAIN, { ...PLAIN, realpath: () => Promise.reject(new Error('unreachable')) }]) {
    const asked = [];
    const cased = new TrustAnswers(async (folder) => (asked.push(folder), folder === one ? 'session' : 'no'), () => undefined, disk);
    assert.deepEqual([await cased.ask(one), await cased.ask(two), await cased.ask(one)], ['session', 'no', 'session']);
    assert.deepEqual(asked, [one, two]);
  }
});
