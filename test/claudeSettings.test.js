// What Claude Code's own settings give a Chat here chat started with no mode, model or effort flag (SA-86).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claudeDefaults, settingsFiles, managedSettingsDir, parseSettings, effortForModel, managedEffort, effortCap, effortAbove, canonicalModel, aliasResolvesTo, ALIAS_MODELS, ownDefaults, ownDefaultsWanted, listJson } = require('../out/claudeSettings');
const { settingsSourceText, chatStateMessage } = require('../out/chatView');
const { honourE2eEnv } = require('../out/e2eEnv');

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
  assert.deepEqual(claudeDefaults(FILES, {}, files({ [FILES.project]: { model: '--evil', effortLevel: 7 }, [FILES.user]: { model: 'claude-opus-5-6[1m]', effortLevel: 'xhigh' } })), {
    model: { value: 'claude-opus-5-6[1m]', source: 'user' },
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
      orgCapFile: path.join(root, 'config', '.claude.json'),
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// SA-234: Claude Code's effort for a model comes from `modelSettings.<model>.effortLevel` before the top-level one.
const perModel = (map) => ({ modelSettings: Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { effortLevel: v }])) });

test('a per-model effort under modelSettings is the default for that model, the top-level one for the rest', () => {
  // Per-model only: it gives that model's effort, and no top-level one for the rest.
  let d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ 'claude-opus-5-6': 'high' }) }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-6', {}), { value: 'high', source: 'user', key: 'claude-opus-5-6' });
  assert.equal(effortForModel(d, 'claude-sonnet-5-6', {}), undefined);
  assert.equal(d.effort, undefined);
  // Top-level only, in a project file: every model.
  d = claudeDefaults(FILES, {}, files({ [FILES.project]: { effortLevel: 'medium' } }));
  assert.equal(d.effortLayers, undefined);
  assert.deepEqual(effortForModel(d, 'claude-opus-5-6', {}), { value: 'medium', source: 'project' });
  assert.deepEqual(effortForModel(d, undefined, {}), { value: 'medium', source: 'project' });
  // Both, in the one file (the case from the bug): the per-model value for its model, the top-level one for another.
  d = claudeDefaults(FILES, {}, files({ [FILES.project]: { effortLevel: 'medium', ...perModel({ 'claude-opus-5-6': 'high' }) } }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-6', {}), { value: 'high', source: 'project', key: 'claude-opus-5-6' });
  assert.deepEqual(effortForModel(d, 'claude-sonnet-5-6', {}), { value: 'medium', source: 'project' });
  assert.deepEqual(effortForModel(d, 'opus', {}).value, 'high', 'the alias is the model it stands for');
  assert.deepEqual(effortForModel(d, 'sonnet', {}).value, 'medium');
  assert.deepEqual(effortForModel(d, undefined, {}).value, 'medium', 'no model known: the top-level value');
  // The same in the user's file: its top-level value counts for an older model only (SA-235).
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'medium', ...perModel({ 'claude-opus-5-6': 'high' }) } }));
  assert.deepEqual(effortForModel(d, 'opus', {}), { value: 'high', source: 'user', key: 'claude-opus-5-6' });
  assert.deepEqual(effortForModel(d, 'claude-sonnet-4-6', {}), { value: 'medium', source: 'user' });
  assert.equal(effortForModel(d, 'claude-sonnet-5-6', {}), undefined);
  // A per-model value for another model only.
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'low', ...perModel({ 'claude-haiku-5-5': 'max' }) } }));
  assert.deepEqual(effortForModel(d, 'claude-opus-4-6', {}), { value: 'low', source: 'user' });
  assert.equal(effortForModel(d, 'haiku', {}).value, 'max');
});

// SA-235: Claude Code 2.1.336 gives the user's own top-level effortLevel only to older models (its legacyUserEffort).
test("the user's top-level effortLevel is the default for an older model only, not a newer one", () => {
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'low' } }));
  assert.deepEqual(d.effort, { value: 'low', source: 'user' }, 'still read');
  for (const model of ['claude-opus-4-6', 'claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-5', 'claude-fable-5-1', 'claude-3-7-sonnet']) {
    assert.deepEqual(effortForModel(d, model, {}), { value: 'low', source: 'user' }, model);
  }
  // As Claude Code reads a name: a date, a version, a provider prefix, a dotted version, [1m], any case.
  for (const model of ['claude-sonnet-4-5-20250929', 'us.anthropic.claude-opus-4-6-v1:0', 'claude-opus-4-1@20250805', 'claude-opus-4.6', 'Claude-Opus-4-6[1m]']) {
    assert.equal(effortForModel(d, model, {})?.value, 'low', model);
  }
  // Sonnet 4 and Opus 4 have no minor version in their ids; Claude Code reads them as claude-sonnet-4-0 / claude-opus-4-0.
  for (const family of ['sonnet', 'opus']) {
    const forms = [
      `claude-${family}-4-20250514`, // dated
      `us.anthropic.claude-${family}-4-20250514-v1:0`, // Bedrock
      `claude-${family}-4@20250514`, // Vertex
      `claude-${family}-4`, // bare
      `claude-${family}-4-0`, // catalog name
    ];
    for (const model of forms) {
      assert.deepEqual(effortForModel(d, model, {}), { value: 'low', source: 'user' }, model);
    }
  }
  // Newer models start at their own default, which is not known here: no level is claimed.
  for (const model of ['claude-opus-5-6', 'opus', 'opus[1m]', 'sonnet', 'claude-sonnet-5-6', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-5-7', 'best', 'opusplan']) {
    assert.equal(effortForModel(d, model, {}), undefined, model);
  }
  // A name that looks like a Claude model but does not read as one, and no model known: not claimed either.
  assert.equal(effortForModel(d, 'claude-opus-4-6-custom', {}), undefined);
  assert.equal(effortForModel(d, undefined, {}), undefined);
  // A name that is no Claude model at all (a gateway's own): Claude Code gives it the user's value.
  assert.deepEqual(effortForModel(d, 'my-gateway-model', {}), { value: 'low', source: 'user' });
  // An alias pointed at an older model by its variable gets it.
  assert.equal(effortForModel(d, 'opus', { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6' })?.value, 'low');
  // A top-level value in any other file counts for every model, newer ones included.
  for (const file of [FILES.managed[0], FILES.local, FILES.project]) {
    const e = claudeDefaults(FILES, {}, files({ [file]: { effortLevel: 'high' }, [FILES.user]: { effortLevel: 'low' } }));
    assert.equal(effortForModel(e, 'claude-opus-5-6', {}).value, 'high', file);
    assert.equal(effortForModel(e, 'claude-opus-4-6', {}).value, 'high', file);
  }
});

test("on an install Claude Code pins, the pinned models keep their own effort over the user's top-level one", () => {
  const withConfig = { ...FILES, globalConfig: '/home/.claude.json' };
  const user = { [FILES.user]: { effortLevel: 'low' } };
  // No firstStartVersion: claude-opus-4-7, claude-opus-4-8 and claude-fable-5 are pinned, each until its unpin flag.
  let d = claudeDefaults(withConfig, {}, files({ ...user, [withConfig.globalConfig]: { firstStartTime: '2025-01-01T00:00:00Z', unpinOpus48LaunchEffort: true } }));
  assert.deepEqual(d.launchPinned, ['claude-opus-4-7', 'claude-fable-5']);
  assert.equal(effortForModel(d, 'claude-opus-4-7', {}), undefined);
  assert.equal(effortForModel(d, 'claude-fable-5', {}), undefined);
  assert.equal(effortForModel(d, 'claude-opus-4-8', {}).value, 'low');
  assert.equal(effortForModel(d, 'claude-opus-4-6', {}).value, 'low');
  // A firstStartVersion: nothing is pinned. No state file, or a malformed one: nothing either.
  for (const config of [{ firstStartVersion: { VERSION: '2.1.300' } }, undefined, '{ not json']) {
    d = claudeDefaults(withConfig, {}, files({ ...user, [withConfig.globalConfig]: config }));
    assert.equal(d.launchPinned, undefined, JSON.stringify(config));
    assert.equal(effortForModel(d, 'claude-opus-4-7', {}).value, 'low');
  }
  // claudeDefaults reads the state file only when the user's top-level value is the one that counts (SA-235). Since
  // SA-255 effortCap reads it too, for the organization's caps, on Anthropic's API, once a model is known; claudeDefaults
  // only names it there (orgCapFile), so this rule still holds for claudeDefaults itself.
  const read = [];
  const spy = (file) => (read.push(file), files({ [FILES.project]: { effortLevel: 'high' }, [FILES.user]: { effortLevel: 'low' } })(file));
  d = claudeDefaults(withConfig, {}, spy);
  assert.equal(read.includes(withConfig.globalConfig), false);
  assert.equal(d.orgCapFile, withConfig.globalConfig);
  // A per-model entry for a pinned model still counts.
  d = claudeDefaults(withConfig, {}, files({ [FILES.user]: { effortLevel: 'low', ...perModel({ 'claude-opus-4-7': 'max' }) }, [withConfig.globalConfig]: {} }));
  assert.equal(effortForModel(d, 'claude-opus-4-7', {}).value, 'max');
});

test('CLAUDE_CODE_EFFORT_LEVEL wins over a per-model effort', () => {
  const env = { CLAUDE_CODE_EFFORT_LEVEL: 'low' };
  const d = claudeDefaults(FILES, env, files({ [FILES.user]: { effortLevel: 'medium', ...perModel({ 'claude-opus-5-6': 'high' }) } }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-6', env), { value: 'low', source: 'env' });
});

test('modelSettings keys match by the full name, an alias, and a [1m] suffix, in any case', () => {
  for (const key of ['claude-opus-5-6', 'opus', 'opus[1m]', 'claude-opus-5-6[1m]', 'Claude-Opus-5-6']) {
    const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'medium', ...perModel({ [key]: 'xhigh' }) } }));
    for (const model of ['claude-opus-5-6', 'opus', 'claude-opus-5-6[1m]', 'opus[1m]']) {
      assert.deepEqual(effortForModel(d, model, {}), { value: 'xhigh', source: 'user', key }, `${key} / ${model}`);
    }
    assert.equal(effortForModel(d, 'claude-opus-4-8', {}).value, 'medium', `${key}: another Opus is not it`);
  }
  // In one file, the key that is the model's own name wins over one that resolves to it, whichever comes first.
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ opus: 'low', 'claude-opus-5-6': 'high', 'claude-opus-5-6[1m]': 'max' }) }));
  assert.deepEqual(effortForModel(d, 'opus', {}), { value: 'high', source: 'user', key: 'claude-opus-5-6' });
  // ANTHROPIC_DEFAULT_OPUS_MODEL changes what the alias stands for.
  const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-8' };
  const e = claudeDefaults(FILES, env, files({ [FILES.user]: perModel({ 'claude-opus-4-8': 'low', 'claude-opus-5-6': 'high' }) }));
  assert.equal(effortForModel(e, 'opus', env).value, 'low');
  assert.equal(canonicalModel('opus', env), 'claude-opus-4-8');
  assert.equal(canonicalModel('Sonnet[1m]', {}), ALIAS_MODELS.sonnet);
  // What a running chat reports an alias resolved to.
  assert.equal(aliasResolvesTo('opus', 'claude-opus-5-7'), true);
  assert.equal(aliasResolvesTo('opus[1m]', 'claude-opus-5-7[1m]'), true);
  assert.equal(aliasResolvesTo('opus', 'claude-sonnet-5-6'), false);
  assert.equal(aliasResolvesTo('claude-opus-5-6', 'claude-opus-5-7'), false, 'not an alias');
  assert.equal(aliasResolvesTo('opus', 'sonnet'), false);
});

// SA-483: as Claude Code 2.1.354 answered for each of these (docs/dev/claude-stream-json.md section 16a).
test('opus and sonnet stand for the 5.6 models, so a 5.5 entry is not theirs', () => {
  assert.deepEqual({ ...ALIAS_MODELS }, { opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5', fable: 'claude-fable-5-2' });
  for (const family of ['opus', 'sonnet']) {
    const [now, before] = [`claude-${family}-5-6`, `claude-${family}-5-5`];
    // An entry for the 5.5 model: that model only.
    let d = claudeDefaults(FILES, {}, files({ [FILES.managed[0]]: { modelSettings: { [before]: { effortLevel: 'low', maxEffortLevel: 'medium' } } } }));
    for (const model of [family, `${family}[1m]`, now]) {
      assert.equal(effortForModel(d, model, {}), undefined, model);
      assert.equal(managedEffort(d, model, {}), undefined, model);
      assert.equal(effortCap(d, model, {}), undefined, model);
    }
    assert.equal(managedEffort(d, before, {}).value, 'low');
    assert.equal(effortCap(d, before, {}).value, 'medium');
    // An entry for the alias: the 5.6 model, not the 5.5 one picked by its full name, reported or not.
    d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ [family]: 'low' }) }));
    assert.equal(effortForModel(d, now, {}).value, 'low');
    assert.equal(effortForModel(d, before, {}), undefined);
    assert.equal(effortForModel(d, before, {}, {}), undefined);
    // An older Claude Code, where a chat started on the alias reports the 5.5 model: the alias's entry counts for it.
    assert.equal(aliasResolvesTo(family, before), true);
    assert.equal(effortForModel(d, before, {}, { alias: family }).value, 'low');
  }
});

// SA-237: Claude Code resolves an alias key to what the alias stands for on that install, which the copied table can
// fall behind. A model the chat reports tells.
test('an alias key matches a newer reported model of its family than the alias table knows', () => {
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'medium', ...perModel({ opus: 'high' }) } }));
  const opus = { value: 'high', source: 'user', key: 'opus' };
  for (const model of ['claude-opus-5-7', 'claude-opus-6', 'claude-opus-6-1[1m]', 'Claude-Opus-5-7', 'us.anthropic.claude-opus-5-7-v1:0', 'claude-opus-5-7-20270101']) {
    // Not reported (a pick not yet sent, the settings' model before the first message): only the table counts.
    assert.equal(effortForModel(d, model, {}), undefined, model);
    // Reported by the chat: the key counts for it.
    assert.deepEqual(effortForModel(d, model, {}, {}), opus, model);
  }
  // The table's own model, reported or not.
  assert.deepEqual(effortForModel(d, ALIAS_MODELS.opus, {}, {}), opus);
  // An older Opus picked by its full name is not what `opus` stands for: the user's top-level value, an older model's.
  assert.deepEqual(effortForModel(d, 'claude-opus-4-8', {}, {}), { value: 'medium', source: 'user' });
  // ...unless the chat was started on `opus` and reports it: Claude Code resolved the alias so (another provider, say).
  assert.deepEqual(effortForModel(d, 'claude-opus-4-8', {}, { alias: 'opus' }), opus);
  assert.deepEqual(effortForModel(d, 'claude-opus-4-8', {}, { alias: 'Opus[1m]' }), opus);
  // Another family, a name with no readable version, an old-style name: not it.
  for (const model of ['claude-sonnet-5-6', 'claude-opus-next', 'claude-3-opus', 'opus-5-7']) {
    assert.notDeepEqual(effortForModel(d, model, {}, {}), opus, model);
  }
  // ANTHROPIC_DEFAULT_OPUS_MODEL says which model the alias is: no family match beyond it.
  const env = { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-6' };
  const e = claudeDefaults(FILES, env, files({ [FILES.user]: perModel({ opus: 'high' }) }));
  assert.equal(effortForModel(e, 'claude-opus-5-7', env, {}), undefined);
  assert.deepEqual(effortForModel(e, 'claude-opus-5-6', env, {}), opus);
  // Each alias has its own family.
  const s = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ sonnet: 'low', haiku: 'max', fable: 'xhigh' }) }));
  assert.equal(effortForModel(s, 'claude-sonnet-6', {}, {}).value, 'low');
  assert.equal(effortForModel(s, 'claude-haiku-6', {}, {}).value, 'max');
  assert.equal(effortForModel(s, 'claude-fable-5-3', {}, {}).value, 'xhigh');
  assert.equal(effortForModel(s, 'claude-opus-6', {}, {}), undefined);
});

test("a reported model's own full-name key wins over a family-matched alias key, as Claude Code's precedence has it", () => {
  // In one file, the model's own name wins over the alias, whichever is written first.
  let d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ opus: 'low', 'claude-opus-5-7': 'max' }) }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-7', {}, {}), { value: 'max', source: 'user', key: 'claude-opus-5-7' });
  // Across files, the more specific file decides: a project's alias key over the user's full-name key.
  d = claudeDefaults(FILES, {}, files({ [FILES.project]: perModel({ opus: 'low' }), [FILES.user]: perModel({ 'claude-opus-5-7': 'max' }) }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-7', {}, {}), { value: 'low', source: 'project', key: 'opus' });
  // A managed alias key gives the level for a newer reported model too (SA-236).
  d = claudeDefaults(FILES, {}, files({ [FILES.managed[0]]: perModel({ opus: 'medium' }), [FILES.user]: perModel({ 'claude-opus-5-7': 'max' }) }));
  assert.deepEqual(managedEffort(d, 'claude-opus-5-7', {}, {}), { value: 'medium', source: 'managed', key: 'opus' });
  assert.equal(managedEffort(d, 'claude-opus-5-7', {}), undefined, 'not reported: the table does not name it');
});

// Claude Code 2.1.336 lower-cases a modelSettings key, full name or alias, before matching it, and counts a key as the
// model's own name only when it is written exactly as that name.
test('modelSettings keys match in any case; the exact lower-case name wins in its file, else the first written', () => {
  for (const key of ['OPUS', 'Opus[1M]', 'CLAUDE-OPUS-5-6', 'claude-OPUS-5-6[1m]']) {
    const d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ [key]: 'high' }) }));
    assert.deepEqual(effortForModel(d, 'claude-opus-5-6', {}), { value: 'high', source: 'user', key }, key);
  }
  let d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ 'Claude-Opus-5-6': 'low', 'claude-opus-5-6': 'max' }) }));
  assert.equal(effortForModel(d, 'claude-opus-5-6', {}).value, 'max');
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ 'Claude-Opus-5-6': 'low', opus: 'max' }) }));
  assert.equal(effortForModel(d, 'claude-opus-5-6', {}).value, 'low');
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ opus: 'max', 'Claude-Opus-5-6': 'low' }) }));
  assert.equal(effortForModel(d, 'claude-opus-5-6', {}).value, 'max');
});

test('per-model efforts across files: the most specific file that sets one, per-model or top-level, decides', () => {
  // A project's top-level effortLevel wins over the user's per-model one.
  let d = claudeDefaults(FILES, {}, files({ [FILES.project]: { effortLevel: 'low' }, [FILES.user]: perModel({ 'claude-opus-5-6': 'high' }) }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-6', {}), { value: 'low', source: 'project' });
  // A project's per-model value wins over its own top-level one and the user's per-model one.
  d = claudeDefaults(FILES, {}, files({ [FILES.project]: { effortLevel: 'low', ...perModel({ opus: 'medium' }) }, [FILES.user]: perModel({ 'claude-opus-5-6': 'high' }) }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-6', {}), { value: 'medium', source: 'project', key: 'opus' });
  assert.deepEqual(effortForModel(d, 'claude-sonnet-5-6', {}), { value: 'low', source: 'project' });
  // A managed per-model value wins over everything below it; a model it does not name gets the local top-level value.
  d = claudeDefaults(FILES, {}, files({ [FILES.managed[0]]: perModel({ 'claude-opus-5-6': 'max' }), [FILES.local]: { effortLevel: 'low' } }));
  assert.deepEqual(effortForModel(d, 'claude-opus-5-6', {}), { value: 'max', source: 'managed', key: 'claude-opus-5-6' });
  assert.deepEqual(effortForModel(d, 'claude-haiku-5-5', {}), { value: 'low', source: 'local' });
});

test('modelSettings of the wrong shape is skipped, never thrown on', () => {
  for (const ms of ['high', 3, null, ['opus'], { opus: 'high' }, { opus: { effortLevel: 7 } }, { '--evil': { effortLevel: 'high' } }, { opus: null }]) {
    const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'medium', modelSettings: ms } }));
    assert.equal(d.effortLayers, undefined, JSON.stringify(ms));
    assert.deepEqual(effortForModel(d, 'claude-opus-4-6', {}), { value: 'medium', source: 'user' }, JSON.stringify(ms));
  }
  // A key that names an Object.prototype member is just a model name.
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: perModel({ constructor: 'high' }) }));
  assert.equal(effortForModel(d, 'toString', {}), undefined);
  assert.equal(effortForModel(d, 'constructor', {}).value, 'high');
  assert.equal(effortForModel(undefined, 'opus', {}), undefined);
});

test('the effort picker names the model a per-model default is set for', () => {
  const s = chatStateMessage(undefined, 'ask', 0, false, 'opus', undefined, { mode: false, effort: { value: 'high', source: 'user', key: 'claude-opus-5-6' } });
  assert.equal(s.defaultEffort, 'high');
  assert.equal(s.defaultEffortSource, 'from your ~/.claude/settings.json, for claude-opus-5-6 under modelSettings');
  const t = chatStateMessage(undefined, 'ask', 0, false, 'opus', undefined, { mode: false, effort: { value: 'medium', source: 'user' } });
  assert.equal(t.defaultEffortSource, 'from your ~/.claude/settings.json');
});

// SA-236: the level managed settings give the chat's model, which the chip names as theirs while nothing is picked.
test('a managed effort counts top-level, or per-model for the chat model', () => {
  // Managed top-level: every model, over a per-model value in a lower file.
  let d = claudeDefaults(FILES, {}, files({ [FILES.managed[0]]: { effortLevel: 'low' }, [FILES.user]: perModel({ 'claude-opus-5-6': 'high' }) }));
  assert.deepEqual(managedEffort(d, 'claude-opus-5-6', {}), { value: 'low', source: 'managed' });
  assert.deepEqual(managedEffort(d, 'sonnet', {}), { value: 'low', source: 'managed' });
  assert.deepEqual(managedEffort(d, undefined, {}), { value: 'low', source: 'managed' }, 'no model known yet');
  // Managed per-model: that model only; another gets the lower file's level.
  d = claudeDefaults(FILES, {}, files({ [FILES.managed[0]]: perModel({ opus: 'max' }), [FILES.user]: { effortLevel: 'medium' } }));
  assert.deepEqual(managedEffort(d, 'claude-opus-5-6', {}), { value: 'max', source: 'managed', key: 'opus' });
  assert.equal(managedEffort(d, 'claude-sonnet-5-6', {}), undefined);
  assert.equal(managedEffort(d, undefined, {}), undefined);
  // A managed drop-in counts as managed too.
  const dropIn = { ...FILES, managed: [FILES.managed[0], '/managed/managed-settings.d/10-effort.json'] };
  d = claudeDefaults(dropIn, {}, files({ [dropIn.managed[1]]: { effortLevel: 'high' } }));
  assert.deepEqual(managedEffort(d, 'opus', {}), { value: 'high', source: 'managed' });
  // None: no managed file sets one, whatever the others do.
  d = claudeDefaults(FILES, {}, files({ [FILES.managed[0]]: { model: 'opus' }, [FILES.project]: { effortLevel: 'high' }, [FILES.user]: perModel({ opus: 'low' }) }));
  assert.equal(managedEffort(d, 'opus', {}), undefined);
  assert.equal(managedEffort(claudeDefaults(FILES, {}, files({})), 'opus', {}), undefined);
  assert.equal(managedEffort(undefined, 'opus', {}), undefined);
  // CLAUDE_CODE_EFFORT_LEVEL wins over every file here, managed included, as effortForModel has it.
  const env = { CLAUDE_CODE_EFFORT_LEVEL: 'medium' };
  assert.equal(managedEffort(claudeDefaults(FILES, env, files({ [FILES.managed[0]]: { effortLevel: 'low' } })), 'opus', env), undefined);
});

// SA-475: a picked level overrides a managed one (SA-412), so the page gets both: the pick to show, and whose Default is.
test('the effort picker is told when managed settings give the level, and still gets the pick', () => {
  const managed = { value: 'low', source: 'managed', key: 'opus' };
  const s = chatStateMessage(undefined, 'ask', 0, false, 'opus', { picked: 'high' }, { mode: false, effort: managed, effortManaged: true });
  assert.equal(s.effortManaged, true);
  assert.equal(s.defaultEffort, 'low');
  assert.equal(s.defaultEffortSource, 'from managed settings, for opus under modelSettings');
  assert.equal(s.effort, 'high', 'the pick, which the page shows');
  assert.equal(s.effortCap, undefined, 'a managed level alone caps nothing');
  // Nothing picked: the managed level, and a managed cap beside it.
  const cap = { value: 'medium', source: 'managed' };
  const n = chatStateMessage(undefined, 'ask', 0, false, 'opus', {}, { mode: false, effort: managed, effortManaged: true, effortCap: cap });
  assert.deepEqual([n.effort, n.defaultEffort, n.effortManaged, n.effortCap, n.effortCapSource], ['', 'low', true, 'medium', 'from managed settings']);
  const t = chatStateMessage(undefined, 'ask', 0, false, 'opus', { picked: 'high' }, { mode: false, effort: { value: 'low', source: 'user' }, effortManaged: false });
  assert.equal(t.effortManaged, false);
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, 'opus', undefined, { mode: false, effortManaged: true }).effortManaged, false, 'no effort, so none from managed settings');
  assert.equal(chatStateMessage(undefined, 'ask').effortManaged, false);
});

// SA-241: Claude Code 2.1.336 clamps any effort above `maxEffortLevel` to it, a level picked on the chip included. In each
// file a matching modelSettings value replaces the top-level one; across files the lowest wins; `max` caps nothing.
const capFor = (map) => ({ modelSettings: Object.fromEntries(Object.entries(map).map(([k, v]) => [k, { maxEffortLevel: v }])) });

test('a top-level maxEffortLevel caps every model; none, or max, caps nothing', () => {
  for (const [source, file] of [
    ['managed', FILES.managed[0]],
    ['local', FILES.local],
    ['project', FILES.project],
    ['user', FILES.user],
  ]) {
    const d = claudeDefaults(FILES, {}, files({ [file]: { maxEffortLevel: 'high' } }));
    for (const model of ['claude-opus-5-6', 'opus', 'claude-opus-4-6', undefined]) {
      assert.deepEqual(effortCap(d, model, {}), { value: 'high', source }, `${source} / ${model}`);
    }
  }
  // None: no file sets one; the chip behaves as before, and claudeDefaults reports nothing new.
  const none = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'high', ...perModel({ opus: 'max' }) } }));
  assert.equal(none.capLayers, undefined);
  assert.equal(effortCap(none, 'opus', {}), undefined);
  assert.equal(effortCap(undefined, 'opus', {}), undefined);
  assert.equal(effortCap(claudeDefaults(FILES, {}, files({ [FILES.user]: { maxEffortLevel: 'max' } })), 'opus', {}), undefined);
  // A value Claude Code's settings schema does not take is dropped, as it drops it.
  for (const v of ['High', 'huge', 3, null, ['low'], ' low']) {
    assert.equal(effortCap(claudeDefaults(FILES, {}, files({ [FILES.user]: { maxEffortLevel: v } })), 'opus', {}), undefined, JSON.stringify(v));
  }
  // A cap does not change the effort a chat starts with: Claude Code clamps that, the settings still say it.
  const d = claudeDefaults(FILES, {}, files({ [FILES.project]: { effortLevel: 'max', maxEffortLevel: 'medium' } }));
  assert.deepEqual(effortForModel(d, 'opus', {}), { value: 'max', source: 'project' });
  assert.deepEqual(effortCap(d, 'opus', {}), { value: 'medium', source: 'project' });
});

test("a per-model maxEffortLevel replaces its file's top-level one for that model only; max exempts it", () => {
  let d = claudeDefaults(FILES, {}, files({ [FILES.user]: { maxEffortLevel: 'medium', ...capFor({ opus: 'xhigh' }) } }));
  assert.deepEqual(effortCap(d, 'claude-opus-5-6', {}), { value: 'xhigh', source: 'user', key: 'opus' });
  assert.deepEqual(effortCap(d, 'opus[1m]', {}), { value: 'xhigh', source: 'user', key: 'opus' });
  assert.deepEqual(effortCap(d, 'claude-sonnet-5-6', {}), { value: 'medium', source: 'user' });
  assert.deepEqual(effortCap(d, undefined, {}), { value: 'medium', source: 'user' }, 'no model known: the top-level value');
  // A per-model max exempts the model from its file's top-level cap.
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: { maxEffortLevel: 'low', ...capFor({ 'claude-opus-5-6': 'max' }) } }));
  assert.equal(effortCap(d, 'opus', {}), undefined);
  assert.deepEqual(effortCap(d, 'haiku', {}), { value: 'low', source: 'user' });
  // A per-model cap with no top-level one: that model only.
  d = claudeDefaults(FILES, {}, files({ [FILES.project]: capFor({ haiku: 'low' }) }));
  assert.deepEqual(effortCap(d, 'claude-haiku-5-5', {}), { value: 'low', source: 'project', key: 'haiku' });
  assert.equal(effortCap(d, 'opus', {}), undefined);
  // Within one file, the lowest of the keys that match the model.
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: capFor({ 'claude-opus-5-6': 'xhigh', opus: 'medium', 'Opus[1m]': 'high' }) }));
  assert.deepEqual(effortCap(d, 'claude-opus-5-6', {}), { value: 'medium', source: 'user', key: 'opus' });
  // Keys match as effortLevel's do: an alias key by family once the chat reports a newer model (SA-237).
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: capFor({ opus: 'high' }) }));
  assert.equal(effortCap(d, 'claude-opus-5-7', {}), undefined, 'not reported');
  assert.deepEqual(effortCap(d, 'claude-opus-5-7', {}, {}), { value: 'high', source: 'user', key: 'opus' });
  // A per-model cap and effortLevel side by side are both read.
  d = claudeDefaults(FILES, {}, files({ [FILES.user]: { modelSettings: { opus: { effortLevel: 'max', maxEffortLevel: 'high' } } } }));
  assert.equal(effortForModel(d, 'opus', {}).value, 'max');
  assert.equal(effortCap(d, 'opus', {}).value, 'high');
  // Of the wrong shape: skipped, never thrown on.
  for (const ms of ['high', null, ['opus'], { opus: 'low' }, { opus: { maxEffortLevel: 7 } }, { '--evil': { maxEffortLevel: 'low' } }]) {
    const e = claudeDefaults(FILES, {}, files({ [FILES.user]: { modelSettings: ms } }));
    assert.equal(e.capLayers, undefined, JSON.stringify(ms));
  }
});

test('across settings files the lowest maxEffortLevel wins, whichever file sets it', () => {
  // The user's file is lower than the managed one: it wins, unlike effortLevel's precedence.
  let d = claudeDefaults(FILES, {}, files({ [FILES.managed[0]]: { maxEffortLevel: 'xhigh' }, [FILES.user]: { maxEffortLevel: 'medium' } }));
  assert.deepEqual(effortCap(d, 'opus', {}), { value: 'medium', source: 'user' });
  // A per-model value in one file against a top-level one in another: the lower.
  d = claudeDefaults(FILES, {}, files({ [FILES.project]: capFor({ opus: 'low' }), [FILES.local]: { maxEffortLevel: 'high' } }));
  assert.deepEqual(effortCap(d, 'opus', {}), { value: 'low', source: 'project', key: 'opus' });
  assert.deepEqual(effortCap(d, 'haiku', {}), { value: 'high', source: 'local' });
  // A per-model max in one file exempts the model there only: another file's cap still counts.
  d = claudeDefaults(FILES, {}, files({ [FILES.project]: { maxEffortLevel: 'low', ...capFor({ opus: 'max' }) }, [FILES.user]: { maxEffortLevel: 'xhigh' } }));
  assert.deepEqual(effortCap(d, 'opus', {}), { value: 'xhigh', source: 'user' });
  // A managed drop-in counts as a file of its own.
  const dropIn = { ...FILES, managed: [FILES.managed[0], '/managed/managed-settings.d/10-cap.json'] };
  d = claudeDefaults(dropIn, {}, files({ [dropIn.managed[0]]: { maxEffortLevel: 'high' }, [dropIn.managed[1]]: { maxEffortLevel: 'medium' } }));
  assert.deepEqual(effortCap(d, 'opus', {}), { value: 'medium', source: 'managed' });
  // CLAUDE_CODE_EFFORT_LEVEL is clamped too: it does not lift the cap.
  const env = { CLAUDE_CODE_EFFORT_LEVEL: 'max' };
  d = claudeDefaults(FILES, env, files({ [FILES.user]: { maxEffortLevel: 'high' } }));
  assert.deepEqual(effortCap(d, 'opus', env), { value: 'high', source: 'user' });
});

test('the effort picker is told the cap and the file that sets it, and nothing without one', () => {
  const s = chatStateMessage(undefined, 'ask', 0, false, 'opus', { picked: 'max' }, { mode: false, effortCap: { value: 'high', source: 'project', key: 'opus' } });
  assert.equal(s.effortCap, 'high');
  assert.equal(s.effortCapSource, "from the project's .claude/settings.json, for opus under modelSettings");
  assert.equal(s.effort, 'max', 'the tab keeps its pick; the page says it runs at the cap');
  const t = chatStateMessage(undefined, 'ask', 0, false, 'opus', undefined, { mode: false, effortCap: { value: 'low', source: 'user' } });
  assert.equal(t.effortCapSource, 'from your ~/.claude/settings.json');
  const none = chatStateMessage(undefined, 'ask', 0, false, 'opus', { picked: 'max' }, { mode: false });
  assert.equal(none.effortCap, undefined);
  assert.equal(none.effortCapSource, undefined);
  assert.equal(effortAbove('max', 'high'), true);
  assert.equal(effortAbove('high', 'high'), false);
  assert.equal(effortAbove('low', 'xhigh'), false);
  assert.equal(effortAbove('huge', 'low'), false);
});

// SA-255: on Anthropic's API Claude Code 2.1.336 also caps a model at its organization's limit, cached in its state file
// under modelAccessCache, taking the lower of that and the settings files' cap.
const STATE = '/home/.claude.json';
const WITH_STATE = { ...FILES, globalConfig: STATE };
/** An organization-cap reader over a fixed list, which records each file it is asked for. */
const orgList = (caps, asked = []) => (file) => (asked.push(file), file === STATE ? caps : []);

test("the state file's modelAccessCache is read as Claude Code takes it, skipping what it skips", () => {
  const { modelAccessCaps } = require('../out/claudeSettings');
  const fixture = parseSettings(fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-state', 'model-access-cache.json'), 'utf8'));
  assert.deepEqual(modelAccessCaps(fixture), [
    { model: 'claude-opus-5-6', value: 'medium' },
    { model: 'claude-opus-5-6', value: 'low' },
    { model: 'claude-sonnet-5-6', value: 'max' },
    { model: 'claude-haiku-5-5' },
    { model: 'Claude-Fable-5-2[1m]', value: 'high' },
    { model: 'claude-opus-4-8' },
  ]);
  for (const config of [undefined, {}, { modelAccessCache: null }, { modelAccessCache: { opus: 'low' } }, { modelAccessCache: 'low' }]) {
    assert.deepEqual(modelAccessCaps(config), [], JSON.stringify(config));
  }
  // Through claudeDefaults and effortCap: the first entry for the model decides, matched as Claude Code names models.
  const caps = modelAccessCaps(fixture);
  const d = claudeDefaults(WITH_STATE, {}, files({}));
  const cap = (model) => effortCap(d, model, {}, undefined, orgList(caps));
  assert.deepEqual(cap('claude-opus-5-6'), { value: 'medium', source: 'organization', key: 'claude-opus-5-6' });
  assert.deepEqual(cap('opus'), { value: 'medium', source: 'organization', key: 'claude-opus-5-6' }, 'an alias, as the model it stands for');
  assert.deepEqual(cap('claude-fable-5-2'), { value: 'high', source: 'organization', key: 'Claude-Fable-5-2[1m]' }, 'any case, no [1m]; entitled false still caps');
  assert.equal(cap('claude-sonnet-5-6'), undefined, 'max caps nothing');
  assert.equal(cap('claude-haiku-5-5'), undefined, 'an entry with no level caps nothing');
  assert.equal(cap('claude-opus-4-8'), undefined, 'a level Claude Code does not take caps nothing');
  assert.equal(cap('claude-opus-5-7'), undefined, 'a model with no entry');
});

test("an organization's cap below the settings files' cap is the cap, and names the organization", () => {
  const caps = [{ model: 'claude-opus-5-6', value: 'medium' }];
  // Lower than the settings files' cap: the organization's.
  let d = claudeDefaults(WITH_STATE, {}, files({ [FILES.project]: { maxEffortLevel: 'high' } }));
  assert.deepEqual(effortCap(d, 'opus', {}, undefined, orgList(caps)), { value: 'medium', source: 'organization', key: 'claude-opus-5-6' });
  assert.deepEqual(effortCap(d, 'haiku', {}, undefined, orgList(caps)), { value: 'high', source: 'project' }, 'another model: the file');
  // Higher than the settings files' cap: the file's. Equal: the organization's, as Claude Code picks it.
  d = claudeDefaults(WITH_STATE, {}, files({ [FILES.user]: capFor({ opus: 'low' }) }));
  assert.deepEqual(effortCap(d, 'opus', {}, undefined, orgList(caps)), { value: 'low', source: 'user', key: 'opus' });
  d = claudeDefaults(WITH_STATE, {}, files({ [FILES.user]: { maxEffortLevel: 'medium' } }));
  assert.equal(effortCap(d, 'opus', {}, undefined, orgList(caps)).source, 'organization');
  // No settings cap at all: the organization's alone. A per-model max in the files does not lift it.
  d = claudeDefaults(WITH_STATE, {}, files({ [FILES.user]: capFor({ opus: 'max' }) }));
  assert.deepEqual(effortCap(d, 'opus', {}, undefined, orgList(caps)), { value: 'medium', source: 'organization', key: 'claude-opus-5-6' });
  // The page names the organization, not a settings file.
  const s = chatStateMessage(undefined, 'ask', 0, false, 'opus', { picked: 'max' }, { mode: false, effortCap: { value: 'medium', source: 'organization', key: 'claude-opus-5-6' } });
  assert.equal(s.effortCap, 'medium');
  assert.equal(s.effortCapOrg, true);
  assert.equal(s.effortCapSource, "from your organization's limits on your Claude account, as Claude Code last fetched them");
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, 'opus', undefined, { mode: false, effortCap: { value: 'low', source: 'user' } }).effortCapOrg, false);
});

test("on Bedrock, Vertex, Foundry or another provider switch, the organization's cap is ignored", () => {
  const caps = [{ model: 'claude-opus-5-6', value: 'low' }];
  for (const name of ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CODE_USE_MANTLE']) {
    for (const value of ['1', 'true', 'YES', ' on ']) {
      const env = { [name]: value };
      const d = claudeDefaults(WITH_STATE, env, files({ [FILES.user]: { maxEffortLevel: 'high' } }));
      assert.equal(d.orgCapFile, undefined, `${name}=${value}`);
      assert.deepEqual(effortCap(d, 'opus', env, undefined, orgList(caps)), { value: 'high', source: 'user' }, `${name}=${value}`);
    }
    // A settings file's env block switches the provider too; the highest-precedence file that names it decides.
    assert.equal(claudeDefaults(WITH_STATE, {}, files({ [FILES.user]: { env: { [name]: '1' } } })).orgCapFile, undefined, `${name} in env`);
    assert.equal(claudeDefaults(WITH_STATE, { [name]: '1' }, files({ [FILES.project]: { env: { [name]: '0' } } })).orgCapFile, STATE, `${name}=0 in a file`);
  }
  // Off: not set, empty, 0 or false. Then the first-party API, and the cap counts.
  for (const value of [undefined, '', '0', 'false', 'no']) {
    const env = value === undefined ? {} : { CLAUDE_CODE_USE_BEDROCK: value };
    const d = claudeDefaults(WITH_STATE, env, files({}));
    assert.equal(d.orgCapFile, STATE, JSON.stringify(value));
    assert.equal(effortCap(d, 'opus', env, undefined, orgList(caps)).value, 'low', JSON.stringify(value));
  }
  // An env block of the wrong shape is skipped.
  assert.equal(claudeDefaults(WITH_STATE, {}, files({ [FILES.user]: { env: ['CLAUDE_CODE_USE_BEDROCK'] } })).orgCapFile, STATE);
});

test('the state file is read for an organization cap only on demand, once per change, and never written', () => {
  const { orgEffortCaps } = require('../out/claudeSettings');
  // effortCap asks for it only once a model is known, and only on Anthropic's API.
  const asked = [];
  const d = claudeDefaults(WITH_STATE, {}, files({ [FILES.user]: { maxEffortLevel: 'high' } }));
  effortCap(d, undefined, {}, undefined, orgList([], asked));
  assert.deepEqual(asked, []);
  effortCap(d, 'opus', {}, undefined, orgList([], asked));
  assert.deepEqual(asked, [STATE]);
  const env = { CLAUDE_CODE_USE_VERTEX: '1' };
  effortCap(claudeDefaults(WITH_STATE, env, files({})), 'opus', env, undefined, orgList([], asked));
  assert.deepEqual(asked, [STATE]);
  // The real reader, on a synthetic state file: read again only when its stamp changes; missing or malformed gives none.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-state-'));
  try {
    const file = path.join(root, '.claude.json');
    fs.writeFileSync(file, JSON.stringify({ modelAccessCache: [{ apiName: 'claude-opus-5-6', entitled: true, maxEffortLevel: 'low' }] }));
    const before = fs.readFileSync(file, 'utf8');
    let stamp = 'a';
    const reads = [];
    const read = (f) => (reads.push(f), fs.readFileSync(f, 'utf8'));
    assert.deepEqual(orgEffortCaps(file, () => stamp, read), [{ model: 'claude-opus-5-6', value: 'low' }]);
    assert.deepEqual(orgEffortCaps(file, () => stamp, read), [{ model: 'claude-opus-5-6', value: 'low' }]);
    assert.equal(reads.length, 1, 'unchanged: not read again');
    stamp = 'b';
    fs.writeFileSync(file, '{ "modelAccessCache": [');
    assert.deepEqual(orgEffortCaps(file, () => stamp, read), [], 'malformed: none');
    assert.equal(reads.length, 2);
    fs.writeFileSync(file, before);
    assert.deepEqual(orgEffortCaps(file), [{ model: 'claude-opus-5-6', value: 'low' }], 'the default stamp and reader');
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'read-only');
    assert.deepEqual(orgEffortCaps(path.join(root, 'missing.json')), [], 'missing: none');
    assert.deepEqual(orgEffortCaps(root), [], 'a folder: none');
    // Through effortCap with the default reader.
    const real = claudeDefaults({ ...FILES, globalConfig: file }, {}, files({}));
    assert.deepEqual(effortCap(real, 'opus', {}), { value: 'low', source: 'organization', key: 'claude-opus-5-6' });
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
  // Claude Code's state file (SA-235): beside the user's .claude folder, or in CLAUDE_CONFIG_DIR.
  assert.equal(f.globalConfig, path.join('/home/me', '.claude.json'));
  assert.equal(settingsFiles('/repo', { CLAUDE_CONFIG_DIR: '/cfg' }, '/home/me', 'linux', () => []).globalConfig, path.join('/cfg', '.claude.json'));
  // The e2e stand-in for the managed folder (SA-236), and its drop-ins, outside production mode only (SA-245).
  const sandbox = (dir) => (dir === '/sandbox/managed/managed-settings.d' ? ['x.json'] : dir === '/etc/claude-code/managed-settings.d' ? ['sys.json'] : []);
  const e2eVars = { SESSIONSAI_E2E_MANAGED_SETTINGS: '/sandbox/managed' };
  try {
    honourE2eEnv(true);
    assert.deepEqual(settingsFiles('/repo', e2eVars, '/home/me', 'linux', sandbox).managed, ['/sandbox/managed/managed-settings.json', '/sandbox/managed/managed-settings.d/x.json']);
    honourE2eEnv(false);
    assert.deepEqual(settingsFiles('/repo', e2eVars, '/home/me', 'linux', sandbox).managed, ['/etc/claude-code/managed-settings.json', '/etc/claude-code/managed-settings.d/sys.json']);
  } finally {
    honourE2eEnv(false);
  }
  const none = settingsFiles(undefined, {}, '/home/me', 'linux', () => []);
  assert.equal(none.project, undefined);
  assert.equal(none.local, undefined);
});

// SA-192: hidden drop-ins are skipped, as Claude Code's documentation says; the order is code-unit, by name.
test('the managed drop-in folder lists its .json files in name order, hidden ones and other files left out', () => {
  const list = () => ['b.json', '.hidden.json', 'A.json', 'notes.txt', 'a.JSON', '10-x.json'];
  assert.deepEqual(listJson('/d', list), ['b.json', 'A.json', 'a.JSON', '10-x.json']);
  assert.deepEqual(listJson('/d', () => { throw new Error('ENOENT'); }), [], 'a folder that is not there lists nothing');
  const f = settingsFiles(undefined, {}, '/home/me', 'linux', (dir) => (dir === '/etc/claude-code/managed-settings.d' ? listJson(dir, list) : []));
  assert.deepEqual(
    f.managed.map((p) => path.posix.basename(p)),
    ['managed-settings.json', '10-x.json', 'A.json', 'a.JSON', 'b.json'],
    'code-unit order: digits, then upper case, then lower case',
  );
});

// SA-192: the managed settings Claude Code reports (policySettings) are the managed layer, in place of the files.
test('managed settings Claude Code reports win over the managed files; null means none; undefined reads the files', () => {
  const map = {
    [FILES.managed[0]]: { ...mode('plan'), model: 'opus', effortLevel: 'low' },
    [FILES.user]: { ...mode('auto'), model: 'haiku', effortLevel: 'high' },
  };
  const reported = { ...mode('dontAsk'), model: 'sonnet', effortLevel: 'xhigh', maxEffortLevel: 'high', modelSettings: { 'claude-opus-5-6': { effortLevel: 'medium' } } };
  const d = claudeDefaults(FILES, {}, files(map), reported);
  assert.deepEqual(d.mode, { value: 'dontAsk', source: 'managed' });
  assert.deepEqual(d.model, { value: 'sonnet', source: 'managed' });
  assert.deepEqual(d.effort, { value: 'xhigh', source: 'managed' });
  assert.deepEqual(managedEffort(d, 'claude-opus-5-6', {}), { value: 'medium', source: 'managed', key: 'claude-opus-5-6' }, 'per-model, from the report');
  assert.deepEqual(managedEffort(d, 'claude-sonnet-5-6', {}), { value: 'xhigh', source: 'managed' });
  assert.deepEqual(effortCap(d, 'claude-sonnet-5-6', {}), { value: 'high', source: 'managed' });
  // The managed file is not read once Claude Code has answered.
  const read = [];
  claudeDefaults(FILES, {}, (f) => (read.push(f), files(map)(f)), reported);
  assert.ok(!read.includes(FILES.managed[0]), 'the managed file is not read');
  // null: Claude Code applies no managed settings (none, or a higher source won with nothing in it): the files are skipped.
  const none = claudeDefaults(FILES, {}, files(map), null);
  assert.deepEqual(none.mode, { value: 'auto', source: 'user' });
  assert.deepEqual(none.model, { value: 'haiku', source: 'user' });
  assert.equal(managedEffort(none, 'claude-sonnet-5-6', {}), undefined);
  // undefined: no answer yet, or an older CLI: the managed file decides as before.
  const files1 = claudeDefaults(FILES, {}, files(map), undefined);
  assert.deepEqual(files1.mode, { value: 'plan', source: 'managed' });
  assert.deepEqual(files1.model, { value: 'opus', source: 'managed' });
  // A reported tier that names none of the three leaves them to the files below it.
  const quiet = claudeDefaults(FILES, {}, files(map), { permissions: { deny: ['Bash(rm:*)'] } });
  assert.deepEqual(quiet.mode, { value: 'auto', source: 'user' });
  // ANTHROPIC_MODEL still wins over a reported model, as over a file's.
  assert.deepEqual(claudeDefaults(FILES, { ANTHROPIC_MODEL: 'claude-opus-5-6' }, files(map), reported).model, { value: 'claude-opus-5-6', source: 'env' });
});

// SA-266: where no settings file decides, the chips name what Claude Code reports it applies (src/defaultsProbe.ts).
test("ownDefaults: a current model with only the user's top-level level runs at its own default, which the probe names", () => {
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'low' } }));
  const answers = { 'claude-sonnet-5-6': { model: 'claude-sonnet-5-6', effort: 'medium' }, '': { model: 'claude-opus-5-6', effort: 'high' } };
  const probed = (m) => answers[m ?? ''];
  const o = ownDefaults(d, 'claude-sonnet-5-6', {}, undefined, probed);
  assert.equal(o.effort, undefined, 'not the user level (SA-235)');
  assert.deepEqual(o.effortOwn, { model: 'claude-sonnet-5-6', level: 'medium' });
  assert.equal(o.effortUserSkipped, 'low');
  assert.deepEqual(o.modelOwn, { model: 'claude-opus-5-6' }, 'no settings model: the one Claude Code starts on');
  assert.deepEqual([...ownDefaultsWanted(d, 'claude-sonnet-5-6', {})], ['claude-sonnet-5-6', undefined]);
  // A `modelSettings` entry with no effortLevel (only autoCompactWindow) changes nothing, as in Claude Code 2.1.337.
  const entry = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'low', modelSettings: { 'claude-sonnet-5-6': { autoCompactWindow: 100000 } } } }));
  assert.deepEqual(ownDefaults(entry, 'claude-sonnet-5-6', {}, undefined, probed).effortOwn, { model: 'claude-sonnet-5-6', level: 'medium' });
  // The page: the level, marked as the model's own, with the user's level it passed over.
  const s = chatStateMessage(undefined, 'ask', 0, false, 'claude-sonnet-5-6', undefined, { mode: true, ...o, model: d.model });
  assert.equal(s.defaultEffort, 'medium');
  assert.equal(s.defaultEffortOwn, true);
  assert.equal(s.defaultEffortModel, 'Sonnet 5.6');
  assert.equal(s.defaultEffortSkipped, 'low');
  assert.equal(s.defaultEffortSource, undefined);
  assert.equal(s.defaultModel, 'claude-opus-5-6');
  assert.equal(s.defaultModelLabel, 'Opus 5.6');
  assert.equal(s.defaultModelOwn, true);
  assert.equal(s.defaultModelSource, undefined);
});

test('ownDefaults: with nothing set and no model known, one answer gives both the model and its level', () => {
  const d = claudeDefaults(FILES, {}, files({}));
  const o = ownDefaults(d, undefined, {}, undefined, (m) => (m === undefined ? { model: 'claude-opus-5-6', effort: 'high' } : undefined));
  assert.deepEqual(o.effortOwn, { model: 'claude-opus-5-6', level: 'high' });
  assert.equal(o.effortUserSkipped, undefined);
  assert.deepEqual(o.modelOwn, { model: 'claude-opus-5-6' });
  assert.deepEqual([...ownDefaultsWanted(d, undefined, {})], [undefined]);
  const s = chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, ...o });
  assert.equal(s.defaultEffort, 'high');
  assert.equal(s.defaultEffortModel, 'Opus 5.6');
  assert.equal(s.defaultEffortSkipped, undefined);
});

test('ownDefaults: a legacy model takes the user level, and a settings level or model asks only for the managed tier', () => {
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'low', model: 'claude-sonnet-4-6' } }));
  const asked = [];
  const o = ownDefaults(d, 'claude-sonnet-4-6', {}, undefined, (m) => (asked.push(m), undefined));
  assert.deepEqual(o.effort, { value: 'low', source: 'user' });
  assert.equal(o.effortOwn, undefined);
  assert.equal(o.effortUserSkipped, undefined);
  assert.equal(o.modelOwn, undefined);
  assert.deepEqual(asked, [], 'the probe is not consulted');
  // SA-192: the answer with no model is still wanted, for the managed settings Claude Code applies.
  assert.deepEqual([...ownDefaultsWanted(d, 'claude-sonnet-4-6', {})], [undefined]);
  const s = chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, ...o, model: d.model });
  assert.equal(s.defaultEffort, 'low');
  assert.equal(s.defaultEffortOwn, false);
  assert.equal(s.defaultModelOwn, false);
  assert.equal(s.defaultEffortSource, 'from your ~/.claude/settings.json');
  // CLAUDE_CODE_EFFORT_LEVEL, a project level and a managed one decide as before: nothing is asked.
  for (const [env, map] of [
    [{ CLAUDE_CODE_EFFORT_LEVEL: 'max' }, {}],
    [{}, { [FILES.project]: { effortLevel: 'xhigh' } }],
    [{}, { [FILES.managed[0]]: { effortLevel: 'high' } }],
  ]) {
    const dd = claudeDefaults(FILES, env, files(map));
    assert.ok(ownDefaults(dd, 'claude-opus-5-6', env).effort, JSON.stringify(map));
    assert.ok(!ownDefaultsWanted(dd, 'claude-opus-5-6', env).has('claude-opus-5-6'), JSON.stringify(map));
  }
});

test('ownDefaults: a model whose default is not known says whose it is, and one with no level says so', () => {
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { effortLevel: 'high' } }));
  // The probe failed, or has not answered yet.
  const unknown = ownDefaults(d, 'claude-fable-5-2', {}, undefined, () => undefined);
  assert.deepEqual(unknown.effortOwn, { model: 'claude-fable-5-2', level: undefined });
  assert.deepEqual(unknown.modelOwn, { model: undefined });
  const s = chatStateMessage(undefined, 'ask', 0, false, 'claude-fable-5-2', undefined, { mode: true, ...unknown });
  assert.equal(s.defaultEffort, undefined, 'no level is claimed');
  assert.equal(s.defaultEffortOwn, true);
  assert.equal(s.defaultEffortModel, 'Fable 5.2');
  assert.equal(s.defaultEffortSkipped, 'high');
  assert.equal(s.defaultEffortNone, false);
  assert.equal(s.defaultModel, undefined);
  assert.equal(s.defaultModelOwn, true);
  // Claude Code reports no level for the model (an alias its env block points at one that takes none).
  const none = ownDefaults(d, 'haiku', {}, undefined, () => ({ model: 'claude-haiku-4-5-20251001', effort: null }));
  const t = chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, ...none });
  assert.equal(t.defaultEffortNone, true);
  assert.equal(t.defaultEffort, undefined);
  // No probe at all: nothing is named, and still whose default it is.
  assert.deepEqual(ownDefaults(d, 'claude-opus-5-6', {}).effortOwn, { model: 'claude-opus-5-6', level: undefined });
});

test("ownDefaults: a reported level at the cap is the level under that cap, not called the model's own default", () => {
  // Claude Code's get_settings reports the level after maxEffortLevel (16b), so at the cap it may be the cap's level.
  const d = claudeDefaults(FILES, {}, files({ [FILES.user]: { maxEffortLevel: 'low' } }));
  const cap = effortCap(d, 'claude-sonnet-5-6', {});
  assert.deepEqual(cap, { value: 'low', source: 'user' });
  const o = ownDefaults(d, 'claude-sonnet-5-6', {}, undefined, () => ({ model: 'claude-sonnet-5-6', effort: 'low' }));
  const s = chatStateMessage(undefined, 'ask', 0, false, 'claude-sonnet-5-6', undefined, { mode: true, ...o, effortCap: cap });
  assert.equal(s.defaultEffort, 'low');
  assert.equal(s.defaultEffortOwn, true);
  assert.equal(s.defaultEffortCapped, true);
  assert.equal(s.effortCap, 'low');
  // An organization's cap counts the same way.
  const org = chatStateMessage(undefined, 'ask', 0, false, 'claude-sonnet-5-6', undefined, { mode: true, ...o, effortCap: { value: 'low', source: 'organization' } });
  assert.equal(org.defaultEffortCapped, true);
  assert.equal(org.effortCapOrg, true);
  // A level under the cap is the model's own; so is any level with no cap, and a level a settings file gives is no
  // model default at all.
  const under = ownDefaults(d, 'claude-sonnet-5-6', {}, undefined, () => ({ model: 'claude-sonnet-5-6', effort: 'medium' }));
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, ...under, effortCap: { value: 'high', source: 'user' } }).defaultEffortCapped, false);
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, ...o }).defaultEffortCapped, false);
  const set = claudeDefaults(FILES, {}, files({ [FILES.user]: { maxEffortLevel: 'low', modelSettings: { 'claude-sonnet-5-6': { effortLevel: 'low' } } } }));
  const fromFile = ownDefaults(set, 'claude-sonnet-5-6', {}, undefined, () => ({ model: 'claude-sonnet-5-6', effort: 'low' }));
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, ...fromFile, effortCap: cap }).defaultEffortCapped, false);
  // Unknown or no level: nothing to call capped.
  const unknown = ownDefaults(d, 'claude-sonnet-5-6', {}, undefined, () => undefined);
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, ...unknown, effortCap: cap }).defaultEffortCapped, false);
});

test("the mode's tooltip source: a file, or Claude Code's built-in mode, never empty", () => {
  const built = chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true });
  assert.equal(built.modeBuiltIn, true);
  assert.ok(built.modeSource, 'never empty');
  const file = chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, modeSource: 'project' });
  assert.equal(file.modeBuiltIn, false);
  assert.equal(file.modeSource, "from the project's .claude/settings.json");
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: true, modeReported: true }).modeBuiltIn, false);
  assert.equal(chatStateMessage(undefined, 'ask', 0, false, undefined, undefined, { mode: false }).modeBuiltIn, false);
});
