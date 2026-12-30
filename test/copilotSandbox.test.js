// Copilot CLI's sandbox in Chat here (docs/dev/copilot-chat.md, "The sandbox"): what the user's settings say of it, whether
// a command can change them, and which requests ask to leave it. How a chat uses them is in copilotRuntime.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { asksToLeave, canChangeSettings, readSandbox, sameSandbox, sandboxOnNote, userSettingsFile } = require('../out/copilotSandbox');

/** Copilot CLI 1.0.123's own sandbox settings, as `user.settings.get` gives them under `default`. */
const DEFAULTS = {
  enabled: false,
  addCurrentWorkingDirectory: true,
  sandboxMcpServers: true,
  sandboxLspServers: true,
  sandboxExtensions: true,
  allowBypass: true,
  auth: { git: true, gh: true },
  allowDevToolAccess: true,
  userPolicy: { network: { allowOutbound: true, allowLocalNetwork: true }, seatbelt: { keychainAccess: false }, capabilities: ['packageQuery'] },
};
const ON = { ...DEFAULTS, enabled: true };

function folder(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sa-copilot-sandbox-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** What is read of a settings file with `text` (none: no file), answered by Copilot CLI with `value`, else its defaults. */
async function read(t, text, value) {
  const file = path.join(folder(t), 'settings.json');
  if (text !== undefined) fs.writeFileSync(file, text);
  const setting = await readSandbox({ sandbox: { value: value ?? DEFAULTS, default: DEFAULTS, isDefault: value === undefined } }, file);
  return 'unknown' in setting ? (setting.file === file ? 'unknown, by the file' : 'unknown') : setting.config;
}

for (const [what, text, value, enabled] of [
  ['no file', undefined, undefined, false],
  ['an empty file', '', undefined, false],
  ['no sandbox in it', '{}', undefined, false],
  ['on', '{"sandbox":{"enabled":true}}', { enabled: true }, true],
  ['on, under another case', '{"Sandbox":{"enabled":true}}', { enabled: true }, true],
  ['off', '{"sandbox":{"enabled":false}}', { enabled: false }, false],
  ['nothing about it said', '{"sandbox":{}}', {}, false],
  ['rules without enabled', '{"sandbox":{"allowBypass":false}}', { allowBypass: false }, false],
  // The runtime answers with the defaults for each of these.
  ['commented out', '{\n  // "sandbox": { "enabled": true },\n  "model": "x",\n}', undefined, false],
  ['commented out in a block', '{ /* "sandbox": { "enabled": true } */ "url": "http://x/*" }', undefined, false],
  ['null', '{"sandbox":null}', undefined, false],
  ['only under another key', '{"x":{"sandbox":{"enabled":true}}}', undefined, false],
  ['another setting wrong, no sandbox', '{"model":5}', undefined, false],
  ['another setting wrong, sandbox off', '{"model":5,"sandbox":{"enabled":false}}', undefined, false],
  ['broken, with no sandbox', '{"model":', undefined, false],
]) {
  test(`the sandbox setting: ${what} is ${enabled ? 'on' : 'off'}`, async (t) => {
    const config = await read(t, text, value);
    assert.equal(config.enabled, enabled);
    assert.deepEqual(config, { ...DEFAULTS, ...value }, 'the whole of it, the defaults where the user says nothing');
  });
}

for (const [what, text] of [
  ['broken JSON', '{"sandbox":{"enabled":true}'],
  ['broken JSON, another case', '{"SandBox":{"enabled":true}'],
  ['a quote missing after its name', '{"sandbox: {"enabled": true}}'],
  ['its name without quotes', '{sandbox: {"enabled": true}}'],
  ['its name in single quotes', "{'sandbox': {'enabled': true}}"],
  ['enabled as text', '{"sandbox":{"enabled":"true"}}'],
  ['enabled as a number', '{"sandbox":{"enabled":1}}'],
  ['true in place of its settings', '{"sandbox":true}'],
  ['a wrong type in another of its settings', '{"sandbox":{"enabled":true,"allowBypass":"no"}}'],
  ['a wrong type elsewhere', '\uFEFF{\n  "model": 5, // five\n  "sandbox": { "enabled": true, },\n}'],
  ['twice, once on', '{"sandbox":{"enabled":false},"Sandbox":{"enabled":true}}'],
]) {
  test(`the sandbox setting: a file that Copilot CLI answers with its defaults, but turns the sandbox on, is not known: ${what}`, async (t) => {
    assert.equal(await read(t, text), 'unknown, by the file');
  });
}

test('the sandbox setting: no answer, or one of another shape, is not known', async (t) => {
  const file = path.join(folder(t), 'settings.json');
  for (const settings of [
    undefined,
    null,
    'x',
    {},
    { sandbox: null },
    { sandbox: { enabled: true } },
    { sandbox: { value: { enabled: true } } },
    { sandbox: { default: DEFAULTS } },
    { sandbox: { default: DEFAULTS, value: true, isDefault: false } },
    { sandbox: { default: DEFAULTS, value: { enabled: 'yes' }, isDefault: false } },
    { sandbox: { default: {}, value: {}, isDefault: false } },
  ]) {
    assert.deepEqual(await readSandbox(settings, file), { unknown: true }, JSON.stringify(settings));
  }
  // A settings file that can't be read: here a folder.
  fs.mkdirSync(file);
  assert.deepEqual(await readSandbox({ sandbox: { value: DEFAULTS, default: DEFAULTS, isDefault: true } }, file), { unknown: true });
});

test("the user's rules go over Copilot CLI's own level by level, under userPolicy; a list is replaced", async (t) => {
  const filesystem = { readwritePaths: ['/granted'], deniedPaths: ['/repo/secret'] };
  const config = await read(t, '', { enabled: true, auth: { gh: false }, userPolicy: { filesystem, network: { blockedHosts: ['example.com'] }, capabilities: [] } });
  assert.deepEqual(config, {
    ...ON,
    auth: { git: true, gh: false },
    userPolicy: { filesystem, network: { allowOutbound: true, allowLocalNetwork: true, blockedHosts: ['example.com'] }, seatbelt: { keychainAccess: false }, capabilities: [] },
  });
  assert.deepEqual(DEFAULTS.userPolicy.capabilities, ['packageQuery'], 'the defaults stay as they are');
});

test('two configurations are the same when all of it is, or when both are off', () => {
  const off = { ...DEFAULTS, allowBypass: false };
  assert.deepEqual([sameSandbox(ON, structuredClone(ON)), sameSandbox(DEFAULTS, off), sameSandbox(ON, DEFAULTS), sameSandbox(ON, { ...ON, allowBypass: false })], [true, true, false, false]);
});

test("the settings file: under COPILOT_HOME, else ~/.copilot, a relative one from the session's folder", () => {
  const [home, cwd] = [path.resolve('/home/me'), path.resolve('/w/proj')];
  assert.equal(userSettingsFile(cwd, {}, home), path.join(home, '.copilot', 'settings.json'));
  assert.equal(userSettingsFile(cwd, { COPILOT_HOME: path.resolve('/c') }, home), path.resolve('/c/settings.json'));
  assert.equal(userSettingsFile(cwd, { COPILOT_HOME: 'c' }, home), path.join(cwd, 'c', 'settings.json'));
});

test('a command can change the settings from their folder, its repository or a folder the user granted, links followed', async (t) => {
  const base = folder(t);
  const at = (...names) => path.join(base, ...names);
  for (const dir of ['home/.copilot', 'home/proj', 'dots/.git', 'dots/copilot', 'dots/sub', 'elsewhere']) fs.mkdirSync(at(dir), { recursive: true });
  for (const file of ['home/.copilot/settings.json', 'dots/copilot/settings.json']) fs.writeFileSync(at(file), '{}');
  fs.symlinkSync(at('dots/copilot'), at('linked'), 'junction');
  fs.symlinkSync(at('home'), at('to-home'), 'junction');
  const own = at('home/.copilot/settings.json');
  const granting = (...readwritePaths) => ({ ...ON, userPolicy: { filesystem: { readwritePaths } } });
  for (const [what, cwd, file, config, can] of [
    ['a project in the home folder', at('home/proj'), own, ON, false],
    ['the home folder', at('home'), own, ON, true],
    ['the settings folder', at('home/.copilot'), own, ON, true],
    ['a link to the home folder', at('to-home'), own, ON, true],
    ['another folder of the repository', at('dots/sub'), at('dots/copilot/settings.json'), ON, true],
    ['a link into the repository', at('dots/sub'), at('linked/settings.json'), ON, true],
    ['a link into a repository elsewhere', at('home/proj'), at('linked/settings.json'), ON, false],
    ['a granted folder', at('home/proj'), own, granting(at('elsewhere'), at('home')), true],
    ['a granted folder, by ~', at('home/proj'), own, granting('~/.copilot'), true],
    ['a granted link', at('home/proj'), own, granting(at('to-home')), true],
    ['the file granted', at('home/proj'), own, granting(own), true],
    ['another folder granted', at('home/proj'), own, granting(at('elsewhere'), '', 7), false],
    // A command can make it again where its folder can be written.
    ['no file, in the folder', at('elsewhere'), at('elsewhere/settings.json'), ON, true],
    ['no file, not in the folder', at('home/proj'), at('elsewhere/settings.json'), ON, false],
    ['no folder of its own', undefined, own, ON, true],
  ]) {
    assert.equal(await canChangeSettings(cwd, file, config, at('home')), can, what);
  }
});

test('a request asks to leave the sandbox by either flag, at anything but false', () => {
  for (const yes of [{ requestSandboxBypass: true }, { requestSandboxPermissive: true }, { requestSandboxBypass: 'true' }, { requestSandboxBypass: false, requestSandboxPermissive: 1 }]) {
    assert.equal(asksToLeave(yes), true, JSON.stringify(yes));
  }
  for (const no of [{}, { requestSandboxBypass: false }, { requestSandboxBypass: null, requestSandboxPermissive: undefined }]) {
    assert.equal(asksToLeave(no), false, JSON.stringify(no));
  }
});

test("a computer that can't run the sandbox: the note gives Copilot CLI's reason, and how to turn it off when the user can", () => {
  assert.equal(
    sandboxOnNote('user', 'Bubblewrap is not installed.'),
    "Copilot CLI's sandbox is on here, as in your Copilot CLI settings, but this computer can't run it, so commands fail: Bubblewrap is not installed. To run them without it, type /sandbox disable in Copilot CLI in a terminal.",
  );
  assert.equal(sandboxOnNote('policy', ''), "Copilot CLI's sandbox is on here, as your organization has set it, but this computer can't run it, so commands fail.");
});
