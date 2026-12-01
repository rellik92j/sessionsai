// What Claude Code's own settings give a Chat here chat started with no mode, model or effort flag (SA-86).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claudeDefaults, settingsFiles, managedSettingsDir, parseSettings } = require('../out/claudeSettings');
const { settingsSourceText } = require('../out/chatView');

/** Settings files as an in-memory map: a string is the file's text, an object its JSON. */
const files = (map) => (file) => {
  const v = map[file];
  return v === undefined ? undefined : typeof v === 'string' ? v : JSON.stringify(v);
};
const FILES = { managed: ['/managed/managed-settings.json'], local: '/repo/.claude/settings.local.json', project: '/repo/.claude/settings.json', user: '/home/.claude/settings.json' };
const mode = (m) => ({ permissions: { defaultMode: m } });

test('each settings source gives the mode, model and effort on its own; none gives nothing', () => {
  for (const [source, file] of [
    ['managed', FILES.managed[0]],
    ['local', FILES.local],
    ['project', FILES.project],
    ['user', FILES.user],
  ]) {
    const d = claudeDefaults(FILES, {}, files({ [file]: { ...mode('acceptEdits'), model: 'haiku', effortLevel: 'low' } }));
    assert.deepEqual(d, { mode: { value: 'acceptEdits', source }, model: { value: 'haiku', source }, effort: { value: 'low', source } }, source);
  }
  assert.deepEqual(claudeDefaults(FILES, {}, files({})), {});
  // Files that set none of the three.
  assert.deepEqual(claudeDefaults(FILES, {}, files({ [FILES.user]: { theme: 'dark', permissions: { allow: ['Bash(ls)'] } } })), {});
});

test('managed settings win, then the project-local file, the project file, and the user file; each value on its own', () => {
  const all = {
    [FILES.managed[0]]: { model: 'opus' },
    [FILES.local]: mode('plan'),
    [FILES.project]: { ...mode('acceptEdits'), effortLevel: 'high', model: 'sonnet' },
    [FILES.user]: { ...mode('auto'), effortLevel: 'low', model: 'haiku' },
  };
  assert.deepEqual(claudeDefaults(FILES, {}, files(all)), {
    mode: { value: 'plan', source: 'local' },
    model: { value: 'opus', source: 'managed' },
    effort: { value: 'high', source: 'project' },
  });
  delete all[FILES.local];
  assert.deepEqual(claudeDefaults(FILES, {}, files(all)).mode, { value: 'acceptEdits', source: 'project' });
  delete all[FILES.project];
  assert.deepEqual(claudeDefaults(FILES, {}, files(all)), {
    mode: { value: 'auto', source: 'user' },
    model: { value: 'opus', source: 'managed' },
    effort: { value: 'low', source: 'user' },
  });
  // A managed drop-in file lays over the managed file; the last in name order wins.
  const withDropIns = { ...FILES, managed: ['/managed/managed-settings.json', '/managed/managed-settings.d/10-a.json', '/managed/managed-settings.d/20-b.json'] };
  const d = claudeDefaults(withDropIns, {}, files({ '/managed/managed-settings.json': mode('plan'), '/managed/managed-settings.d/10-a.json': mode('acceptEdits'), '/managed/managed-settings.d/20-b.json': mode('dontAsk') }));
  assert.deepEqual(d.mode, { value: 'dontAsk', source: 'managed' });
  // Without a folder there is no project or local file.
  assert.deepEqual(claudeDefaults({ managed: [], user: FILES.user }, {}, files({ [FILES.project]: mode('plan') })), {});
});

test('ANTHROPIC_MODEL and CLAUDE_CODE_EFFORT_LEVEL win over every file; nothing overrides the mode', () => {
  const all = { [FILES.managed[0]]: { ...mode('plan'), model: 'opus', effortLevel: 'max' } };
  const d = claudeDefaults(FILES, { ANTHROPIC_MODEL: 'sonnet', CLAUDE_CODE_EFFORT_LEVEL: 'HIGH' }, files(all));
  assert.deepEqual(d, { mode: { value: 'plan', source: 'managed' }, model: { value: 'sonnet', source: 'env' }, effort: { value: 'high', source: 'env' } });
  // An empty or unusable variable does not count.
  assert.deepEqual(claudeDefaults(FILES, { ANTHROPIC_MODEL: '', CLAUDE_CODE_EFFORT_LEVEL: '-x' }, files(all)).model, { value: 'opus', source: 'managed' });
  assert.equal(settingsSourceText('env', 'ANTHROPIC_MODEL'), 'from ANTHROPIC_MODEL, which Claude Code takes over its settings files');
  assert.equal(settingsSourceText('project'), "from the project's .claude/settings.json");
  assert.match(settingsSourceText(undefined), /built-in default/);
});

test('a mode the picker has no entry for is kept by its CLI name; one Claude Code does not have is skipped', () => {
  for (const m of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) {
    assert.deepEqual(claudeDefaults(FILES, {}, files({ [FILES.user]: mode(m) })).mode, { value: m, source: 'user' });
  }
  // The next source decides when a higher one names no real mode.
  for (const bad of ['ask', 'deny', 'Auto', '', 3, null, ['plan']]) {
    assert.deepEqual(claudeDefaults(FILES, {}, files({ [FILES.project]: mode(bad), [FILES.user]: mode('plan') })).mode, { value: 'plan', source: 'user' }, JSON.stringify(bad));
  }
  // `permissions` of the wrong kind.
  assert.equal(claudeDefaults(FILES, {}, files({ [FILES.user]: { permissions: 'plan' } })).mode, undefined);
  // A model that could read as a flag, or effort of the wrong kind, is skipped too.
  assert.deepEqual(claudeDefaults(FILES, {}, files({ [FILES.project]: { model: '--evil', effortLevel: 7 }, [FILES.user]: { model: 'claude-opus-5-5[1m]', effortLevel: 'xhigh' } })), {
    model: { value: 'claude-opus-5-5[1m]', source: 'user' },
    effort: { value: 'xhigh', source: 'user' },
  });
});

test('unreadable or malformed settings files are skipped, never thrown on', () => {
  for (const text of ['{ not json', '', '[]', 'null', '"plan"', '42']) {
    assert.equal(parseSettings(text), undefined, JSON.stringify(text));
    assert.deepEqual(claudeDefaults(FILES, {}, files({ [FILES.local]: text, [FILES.user]: mode('auto') })).mode, { value: 'auto', source: 'user' }, JSON.stringify(text));
  }
  // A byte-order mark is not an error.
  assert.deepEqual(parseSettings('\uFEFF{"model":"haiku"}'), { model: 'haiku' });
  // The real reader, on a folder with a settings.json that is a directory and a settings.local.json that is malformed.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-settings-'));
  try {
    fs.mkdirSync(path.join(root, 'repo', '.claude', 'settings.json'), { recursive: true });
    fs.writeFileSync(path.join(root, 'repo', '.claude', 'settings.local.json'), '{ "permissions": ');
    fs.mkdirSync(path.join(root, 'config'));
    fs.writeFileSync(path.join(root, 'config', 'settings.json'), JSON.stringify({ ...mode('acceptEdits'), effortLevel: 'low' }));
    const f = settingsFiles(path.join(root, 'repo'), { CLAUDE_CONFIG_DIR: path.join(root, 'config') }, root, process.platform, () => []);
    assert.deepEqual(claudeDefaults({ ...f, managed: [path.join(root, 'no-managed.json')] }, {}), {
      mode: { value: 'acceptEdits', source: 'user' },
      effort: { value: 'low', source: 'user' },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the settings files are where Claude Code reads them", () => {
  assert.equal(managedSettingsDir('win32'), 'C:\\Program Files\\ClaudeCode');
  assert.equal(managedSettingsDir('darwin'), '/Library/Application Support/ClaudeCode');
  assert.equal(managedSettingsDir('linux'), '/etc/claude-code');
  const f = settingsFiles('/repo', {}, '/home/me', 'linux', (dir) => (dir === '/etc/claude-code/managed-settings.d' ? ['b.json', 'a.json'] : []));
  assert.deepEqual(f.managed, ['/etc/claude-code/managed-settings.json', '/etc/claude-code/managed-settings.d/a.json', '/etc/claude-code/managed-settings.d/b.json']);
  assert.equal(f.project, path.join('/repo', '.claude', 'settings.json'));
  assert.equal(f.local, path.join('/repo', '.claude', 'settings.local.json'));
  assert.equal(f.user, path.join('/home/me', '.claude', 'settings.json'));
  assert.equal(settingsFiles('/repo', { CLAUDE_CONFIG_DIR: '/cfg' }, '/home/me', 'linux', () => []).user, path.join('/cfg', 'settings.json'));
  const none = settingsFiles(undefined, {}, '/home/me', 'linux', () => []);
  assert.equal(none.project, undefined);
  assert.equal(none.local, undefined);
});
