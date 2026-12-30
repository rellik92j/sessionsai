const test = require('node:test');
const assert = require('node:assert/strict');
const { setsVariable, terminalVariable } = require('../out/terminalEnv');

const NAME = 'COPILOT_HOME';
const env = { [NAME]: '/from-env', ROOT: '/root', ODD: '${x}' };
const of = (settings, platform = 'linux', from = env) => terminalVariable(NAME, settings, from, platform);

test("terminalVariable: the terminal setting's value, else VS Code's own", () => {
  for (const none of [undefined, null, {}, { OTHER: 'x' }, 'x']) {
    assert.deepEqual(of({ env: none }), { value: '/from-env' });
  }
  assert.deepEqual(of({ env: { [NAME]: '/set' } }), { value: '/set' });
  assert.deepEqual(of({ env: { [NAME]: null } }), {}, 'null takes the variable away');
  assert.deepEqual(of({}, 'linux', {}), { value: undefined });
  // Case only matters off Windows.
  assert.deepEqual(of({ env: { copilot_home: '/set' } }, 'win32'), { value: '/set' });
  assert.deepEqual(of({ env: { copilot_home: '/set' } }), { value: '/from-env' });
  assert.deepEqual(of({}, 'win32', { Copilot_Home: '/low' }), { value: '/low' });
});

test('setsVariable: whether the terminal setting has the variable, whatever it is', () => {
  for (const env of [{ Path: 'C:\\x' }, { PATH: '' }, { path: null }]) assert.equal(setsVariable('PATH', { env }, 'win32'), true);
  for (const env of [undefined, null, 'x', {}, { PATHEXT: '.EXE' }]) assert.equal(setsVariable('PATH', { env }, 'win32'), false);
  assert.equal(setsVariable('PATH', { env: { Path: '/x' } }, 'linux'), false);
  // A profile's variables are for its own shell, not for a program an extension names.
  assert.equal(setsVariable('PATH', { defaultProfile: 'Mine', profiles: { Mine: { env: { PATH: 'C:\\x' } } } }, 'win32'), false);
});

test('terminalVariable fills in ${env:NAME}, and gives nothing for a value with any other variable', () => {
  const set = (value, platform) => of({ env: { [NAME]: value } }, platform);
  assert.deepEqual(set('${env:ROOT}/a/${env:ROOT}'), { value: '/root/a//root' });
  assert.deepEqual(set('${env:COPILOT_HOME}/mine'), { value: '/from-env/mine' }, "VS Code's own value, not the setting's");
  assert.deepEqual(set('${env:MISSING}'), { value: '' }, 'as VS Code has it');
  assert.deepEqual(set('${env:root}/a', 'win32'), { value: '/root/a' });
  assert.deepEqual(set('${env:root}/a'), { value: '/a' });
  for (const other of ['${userHome}/a', '${workspaceFolder}/a', '${config:a.b}', '${command:x}', '${env:}', '${env:ROOT', '${env:${env:ROOT}}', '${env:ODD}/a', '${env:ROOT}/${userHome}']) {
    assert.equal(set(other), undefined, other);
  }
  assert.deepEqual(terminalVariable('ODD', {}, env, 'linux'), { value: '${x}' }, 'only a setting has variables');
});

test("terminalVariable: the default profile's own value wins, and one that may be the default leaves it open", () => {
  const profiles = { bash: { path: 'bash', env: { [NAME]: '/${env:ROOT}/profile' } }, zsh: { path: 'zsh' }, gone: null, cut: { path: 'x', env: { [NAME]: null } } };
  const settings = { env: { [NAME]: '/set' }, profiles };
  assert.deepEqual(of({ ...settings, defaultProfile: 'bash' }), { value: '//root/profile' });
  assert.deepEqual(of({ ...settings, defaultProfile: 'cut' }), {});
  assert.deepEqual(of({ ...settings, defaultProfile: 'zsh' }), { value: '/set' });
  // VS Code then takes the one that fits the system's shell.
  for (const defaultProfile of [null, undefined, 'gone', 'from an extension']) {
    assert.equal(of({ ...settings, defaultProfile }), undefined, String(defaultProfile));
    assert.deepEqual(of({ ...settings, defaultProfile, profiles: { zsh: profiles.zsh, gone: null } }), { value: '/set' }, String(defaultProfile));
  }
});
