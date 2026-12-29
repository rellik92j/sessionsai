// Copilot CLI's folder trust in Chat here (docs/dev/copilot-chat.md, "Folder trust"): what a session is set up with, the
// question about a folder, and the answers a window keeps. How a chat uses them is in copilotRuntime.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { sessionSetup, trustedByEnvironment, trustQuestion, TrustAnswers, TRUSTED_OPTIONS } = require('../out/copilotTrust');

const HOME = path.resolve('/home/me');
const FOLDER = path.resolve('/w/proj');
const setup = (env, settings = {}, folder = FOLDER) => sessionSetup(async () => ({ settings }), folder, () => undefined, env, HOME);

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

test('skill folders the user added: from the setting and COPILOT_SKILLS_DIRS; one inside the session folder waits for trust', async () => {
  const [one, two] = [path.resolve('/added/one'), path.resolve('/added/two')];
  const own = [path.join(HOME, '.copilot', 'skills'), path.join(HOME, '.agents', 'skills')];
  const inside = path.join(FOLDER, 'tools', 'skills');
  const { opening, trusted } = await setup(
    { COPILOT_SKILLS_DIRS: `${two}, ,rel` },
    { skillDirectories: { value: [one, '~/more', inside, 7, ''] }, disabledSkills: { value: ['off'] }, ignoredSkillsLocations: { value: ['~/ignored'] } },
  );
  const rest = { disabledSkills: ['off'], ignoredLocations: ['~/ignored'] };
  assert.deepEqual(opening.skills, { directories: [...own, one, path.join(HOME, 'more'), two], ...rest });
  assert.deepEqual(trusted, { ...TRUSTED_OPTIONS, skills: { directories: [...own, one, path.join(HOME, 'more'), inside, two, path.join(FOLDER, 'rel')], ...rest } });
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
  const t = new TrustAnswers((folder) => new Promise((resolve, reject) => shown.push({ folder, resolve, reject })), (l) => lines.push(l));
  const [a, b, other] = [t.ask(FOLDER), t.ask(`${FOLDER}${path.sep}`), t.ask(path.join(FOLDER, 'sub'))];
  assert.deepEqual(shown.map((s) => s.folder), [FOLDER, path.join(FOLDER, 'sub')]);
  shown[0].resolve(undefined);
  assert.deepEqual([await a, await b], [undefined, undefined]);
  const again = t.ask(FOLDER);
  assert.equal(shown.length, 3);
  shown[2].resolve('no');
  assert.equal(await again, 'no');
  assert.equal(await t.ask(FOLDER), 'no');
  // One that fails is no answer either.
  shown[1].reject(new Error('no window'));
  assert.equal(await other, undefined);
  assert.match(lines[0], /no window/);
  void t.ask(path.join(FOLDER, 'sub'));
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
