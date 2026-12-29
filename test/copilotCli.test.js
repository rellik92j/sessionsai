const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { copilotSkillName, copilotSkillSpellings, parseCopilotSession, parseCopilotTranscript, readYamlScalars } = require('../out/copilotCliParser');
const { parseSession } = require('../out/sessionParser');
const { evaluate, parseQuery, fieldsMatch, snippet } = require('../out/query');
const { patchFiles } = require('../out/tools');

const ID = '3f2a9c1e-0b7d-4e55-9a41-6c2d8e1f7a10';
const dir = path.join(__dirname, 'fixtures', 'copilot-cli', ID);
const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8');
const yaml = fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8');

const jsonl = (...recs) => recs.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
const ev = (type, data, timestamp = '2026-10-01T10:00:00.000Z') => ({ type, data, timestamp });

test('session metadata from events and workspace.yaml', () => {
  const s = parseCopilotSession(events, 'f', ID, yaml);
  assert.equal(s.source, 'copilot-cli');
  assert.equal(s.key, `copilot-cli:${ID}`);
  assert.equal(s.id, ID);
  assert.equal(s.projectDir, '');
  assert.equal(s.title, 'Fix the login redirect');
  assert.equal(s.titleSource, 'ai');
  assert.equal(s.cwd, 'C:\\Users\\me\\repo');
  assert.equal(s.gitBranch, 'feature/login');
  assert.equal(s.promptCount, 2);
  assert.equal(s.assistantCount, 4);
  assert.equal(s.firstPrompt, 'Why does login redirect to /home?');
  assert.equal(s.lastPrompt, 'Change it to /dashboard');
  assert.equal(s.model, 'claude-sonnet-4.5');
  assert.equal(s.version, '0.0.330');
  assert.equal(s.startTime, Date.parse('2026-10-01T10:00:00.000Z'));
  assert.equal(s.lastTime, Date.parse('2026-10-01T10:02:00.000Z'));
  assert.equal(s.usage, undefined);
  assert.match(s.searchText, /hard-coded in src\/router.ts/);
  assert.doesNotMatch(s.searchText, /injected|secret reasoning|Let me\n/);
});

test('real capture: generated name, auto model, internal model.* events ignored', () => {
  const realId = 'b380c8e3-1729-4e04-a560-1517aa38fb97';
  const realDir = path.join(__dirname, 'fixtures', 'copilot-cli', realId);
  const text = fs.readFileSync(path.join(realDir, 'events.jsonl'), 'utf8');
  const s = parseCopilotSession(text, 'f', realId, fs.readFileSync(path.join(realDir, 'workspace.yaml'), 'utf8'));
  assert.equal(s.title, 'Create Chat Session');
  assert.equal(s.titleSource, 'ai');
  assert.equal(s.cwd, 'C:\\Users\\bisch');
  assert.equal(s.promptCount, 1);
  assert.equal(s.assistantCount, 1);
  assert.equal(s.model, 'mai-code-1.1-flash');
  assert.equal(s.version, '1.0.92');
  assert.doesNotMatch(s.searchText, /session-title|current_datetime|GitHub Copilot CLI, a terminal/);
  const t = parseCopilotTranscript(text);
  assert.deepEqual(t.map((e) => e.role), ['user', 'assistant']);
  assert.equal(t[0].parts[0].text, 'This is a chat session');
  assert.match(t[1].parts[0].text, /^Hello! I’m ready to help/);
});

test('a session folder without events.jsonl parses as empty', () => {
  const s = parseCopilotSession('', 'f', 'd5b4ce53', 'id: d5b4ce53\ncwd: C:\\Users\\me\nuser_named: false\n');
  assert.equal(s.titleSource, 'none');
  assert.equal(s.cwd, 'C:\\Users\\me');
  assert.equal(s.promptCount + s.assistantCount, 0);
  assert.deepEqual(parseCopilotTranscript(''), []);
});

test('title order: user-named name > generated name or summary > first prompt; cwd falls back to session.start', () => {
  assert.equal(parseCopilotSession(events, 'f', ID, 'name: My session\nuser_named: true\nsummary: ignored\n').titleSource, 'custom');
  const generated = parseCopilotSession(events, 'f', ID, 'name: Generated\nuser_named: false\nsummary: ignored\n');
  assert.equal(generated.title, 'Generated');
  assert.equal(generated.titleSource, 'ai');
  const noYaml = parseCopilotSession(events, 'f', ID);
  assert.equal(noYaml.title, 'Why does login redirect to /home?');
  assert.equal(noYaml.titleSource, 'prompt');
  assert.equal(noYaml.cwd, 'C:\\Users\\me\\repo');
  const empty = parseCopilotSession(jsonl(ev('session.start', {})), 'f', 'x');
  assert.equal(empty.titleSource, 'none');
  assert.equal(empty.promptCount + empty.assistantCount, 0);
});

test('yaml reader handles quotes, comments and nested blocks', () => {
  const y = readYamlScalars('a: plain # note\nb: "q\\"uoted"\nc: \'it\'\'s\'\nnested:\n  inner: x\nlist:\n  - 1\nempty:\r\nd: C:\\path\\x\n');
  assert.deepEqual(y, { a: 'plain', b: 'q"uoted', c: "it's", d: 'C:\\path\\x' });
});

const namesDir = path.join(__dirname, 'fixtures', 'copilot-cli-names');
const namedYaml = (file) => fs.readFileSync(path.join(namesDir, file), 'utf8').replace(/\r\n/g, '\n');

test('a user-set name in workspace.yaml reads in all three styles Copilot CLI writes: plain, single-quoted, | block', () => {
  for (const [file, name] of [
    ['plain.yaml', 'Tidy the release notes'],
    ['single-quoted.yaml', "/review: the login page's #2 redirect"],
    ['block.yaml', 'Plan the cache layer\nthen wire it into the store'],
  ]) {
    const text = namedYaml(file);
    const y = readYamlScalars(text);
    assert.equal(y.name, name, file);
    // The keys after the block still read.
    assert.equal(y.user_named, 'true', file);
    assert.equal(y.summary_count, '0', file);
    assert.equal(y.updated_at, '2026-12-01T09:05:00.000Z', file);
    for (const eol of ['\n', '\r\n']) {
      const s = parseCopilotSession(events, 'f', ID, text.replace(/\n/g, eol));
      assert.equal(s.title, name.replace(/\n/g, ' '), file);
      assert.equal(s.titleSource, 'custom', file);
      assert.equal(s.cwd, 'C:\\Users\\me\\repo', file);
      assert.equal(s.gitBranch, 'main', file);
    }
  }
});

test('yaml block scalars: chomping and indentation indicators, folded, blank lines, comments, empty blocks', () => {
  const block = namedYaml('block.yaml');
  const header = (h) => readYamlScalars(block.replace('name: |\n', `name: ${h}\n`)).name;
  // Trimmed like the other styles, whatever the chomping.
  for (const h of ['|', '|-', '|+', '|2', '|2-', '|-2', '|+2', '| # a comment']) {
    assert.equal(header(h), 'Plan the cache layer\nthen wire it into the store', h);
  }
  assert.equal(header('>'), 'Plan the cache layer then wire it into the store');
  assert.equal(header('>-'), 'Plan the cache layer then wire it into the store');
  const y = readYamlScalars(
    'name: |+\n\n    Indented   name  \n\n      deeper line\n\nuser_named: true\nfolded: >\n  one\n  two\n\n  three\nempty: |\nnext: x\nlast: |-\n',
  );
  assert.deepEqual(y, { name: 'Indented   name  \n\n  deeper line', user_named: 'true', folded: 'one two\nthree', next: 'x' });
  // An explicit indentation indicator sets the indent, so a deeper line keeps its extra spaces.
  assert.equal(readYamlScalars('name: |2-\n  first\n    deeper\nb: 1\n').name, 'first\n  deeper');
  // Not a block header: a plain value that starts with | or > is read as before.
  assert.deepEqual(readYamlScalars('a: |x\nb: > y\n'), { a: '|x', b: '> y' });
});

test('transcript: prompts, replies, tool calls with results; deltas and reasoning skipped', () => {
  const t = parseCopilotTranscript(events);
  assert.deepEqual(t.map((e) => e.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(t[0].parts[0].text, 'Why does login redirect to /home?');
  const a = t[1].parts;
  assert.deepEqual(a.map((p) => p.kind), ['text', 'tool_use', 'tool_use', 'text']);
  assert.equal(a[1].name, 'view');
  assert.equal(a[1].hint, 'src/router.ts');
  assert.deepEqual(a[1].result, { text: '1. export const home = "/home";', isError: false });
  assert.equal(a[2].name, 'bash');
  assert.deepEqual(a[2].result, { text: 'exit code 1', isError: true });
  const edit = t[3].parts[0];
  assert.deepEqual(edit.diff, { before: '/home', after: '/dashboard' });
  assert.equal(edit.result.text, 'File edited.');
  assert.ok(!JSON.stringify(t).includes('secret reasoning'));
  assert.ok(!JSON.stringify(t).includes('injected'));
});

test('orphan tool results and string arguments', () => {
  const t = parseCopilotTranscript(
    jsonl(
      ev('assistant.message', { messageId: 'm', content: '', toolRequests: [{ toolCallId: 'c', name: 'grep', arguments: '{"pattern":"foo"}' }] }),
      ev('tool.execution_complete', { toolCallId: 'zzz', success: true, result: 'loose' }),
    ),
  );
  assert.equal(t[0].parts[0].hint, 'foo');
  assert.deepEqual(t[1], { role: 'tool', timestamp: '2026-10-01T10:00:00.000Z', parts: [{ kind: 'tool_result', text: 'loose', isError: false }] });
});

test('a /clear turn and its context rollover (SA-129): one prompt, the empty rollover message is not shown', () => {
  // The chat's stdout carries the log's records under the same ids, so the stream fixture stands in for the log here.
  const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-stream', 'clear.jsonl'), 'utf8');
  const t = parseCopilotTranscript(text);
  assert.deepEqual(t.map((e) => e.role), ['user', 'assistant']);
  assert.equal(t[0].parts[0].text, '/clear');
  const a = t[1].parts;
  assert.deepEqual(a.map((p) => p.kind === 'tool_use' ? p.name : p.text), ['new_context', 'session_artifacts', 'new_context', 'apple']);
  assert.equal(a[0].result.isError, true);
  assert.equal(a[2].result.isError, false);
  const s = parseCopilotSession(text, 'f', 'c0c0c0c0-0000-4000-8000-000000000129');
  assert.equal(s.promptCount, 1);
  assert.equal(s.lastPrompt, '/clear');
});

// ---------- the facts the file:, skill: and has: search filters read ----------

const factsDir = path.join(__dirname, 'fixtures', 'copilot-cli-facts');
const factsEvents = fs.readFileSync(path.join(factsDir, 'events.jsonl'), 'utf8');
const factsSession = () =>
  parseCopilotSession(factsEvents, 'f', '324d9ac3-e8d8-4aac-a782-bd470fa71e6e', fs.readFileSync(path.join(factsDir, 'workspace.yaml'), 'utf8'));

test('facts: changed files from edit, create, apply_patch and fileEdits; a view is not a change', () => {
  const s = factsSession();
  assert.deepEqual(s.changedFiles, [
    '/work/demo/src/greet.ts',
    '/work/demo/src/index.ts',
    'test/greet.test.ts',
    'README.md',
    '/work/demo/test/greet.test.ts',
    '/work/demo/README.md',
    'src/format.ts',
  ]);
  assert.ok(!s.changedFiles.includes('/work/demo/ignored.ts'), 'an unknown record type is skipped');
});

test('facts: a skill counts when the session called it, not when it was only loaded', () => {
  assert.deepEqual(factsSession().skills, ['house-style']);
  const call = ev('assistant.message', { toolRequests: [{ toolCallId: 'k', name: 'Skill', arguments: { skill: 'other' } }] });
  const named = parseCopilotSession(jsonl(call, ev('tool.execution_complete', { toolCallId: 'k', success: true })), 'f', 'x');
  assert.deepEqual(named.skills, ['other']);
  const loadedOnly = parseCopilotSession(jsonl(ev('session.skills_loaded', { skills: [{ name: 'only-available' }] })), 'f', 'x');
  assert.deepEqual(loadedOnly.skills, []);
});

test('facts: a skill call names its skill by `skill` only, the same in skill: and the details panel', () => {
  const { collectInsights } = require('../out/insights');
  const call = (id, args) => [
    ev('assistant.message', { content: '', toolRequests: [{ toolCallId: id, name: 'skill', arguments: args }] }),
    ev('tool.execution_start', { toolCallId: id, toolName: 'skill', arguments: args }),
    ev('tool.execution_complete', { toolCallId: id, success: true, result: { content: 'loaded' } }),
  ];
  const text = jsonl(
    ...call('a', { skill: 'kept', name: 'ignored' }), // both fields: `skill` names it
    ...call('b', { name: 'name-only' }), // no real log has this shape
    ...call('c', { skill: '  ', name: 'blank-skill' }), // a blank `skill` does not fall back to `name`
  );
  const filter = parseCopilotSession(text, 'f', 'x').skills;
  const panel = collectInsights(parseCopilotTranscript(text)).skills.map((s) => s.name);
  assert.deepEqual(filter, ['kept']);
  assert.deepEqual(panel, ['kept']);
});

// A session with skill records (synthetic text). Seen in the Copilot CLI 1.0.122 probe: the `skill` tool calls that
// succeed (call_skill_1, call_skill_2) with their execution_start/complete records, `skill.invoked` with trigger
// `agent-invoked`, `skill.invoked_ref`, and `skill.context_delivered_ref`. A `user-invoked` skill.invoked was seen
// later in a real interactive session (copilot-cli-typed-skills has its order). From the 1.0.121 schema only, never
// seen in a log: the `context-load` skill.invoked record, the inline `skill.context_delivered`, and
// `session.skills_loaded` (ephemeral, so not on disk). Assumed: the failed call call_skill_3 (`success: false` +
// `error`), since the probe never asked for a skill that does not exist.
const skillsDir = path.join(__dirname, 'fixtures', 'copilot-cli-skills');
const skillsEvents = fs.readFileSync(path.join(skillsDir, 'events.jsonl'), 'utf8');
const skillsSession = () =>
  parseCopilotSession(skillsEvents, 'f', '8e6b1f0a-4c2d-4f7e-9b35-2a1d0c9e5f17', fs.readFileSync(path.join(skillsDir, 'workspace.yaml'), 'utf8'));

test('skills: skill.invoked and skill.invoked_ref count; available, preloaded and failed ones do not', () => {
  const s = skillsSession();
  // house-notes: a skill tool call plus skill.invoked, then again with skill.invoked_ref, counted once.
  // typed-skill: a user-invoked skill.invoked with no tool call.
  assert.deepEqual(s.skills, ['house-notes', 'typed-skill']);
  for (const not of ['only-available', 'agent-preloaded', 'missing-skill', 'unknown-type', 'half-a-line']) {
    assert.ok(!s.skills.includes(not), not);
  }
  assert.equal(s.promptCount, 3, 'the other metadata still parses');
  assert.equal(s.version, '1.0.122');
});

test('skills: skill:<name> matches only a skill the session used', () => {
  const s = skillsSession();
  const match = (q) => fieldsMatch(parseQuery(q), s);
  for (const q of ['skill:house-notes', 'skill:typed', '-skill:only-available', '-skill:agent-preloaded', '-skill:missing-skill']) {
    assert.ok(match(q), q);
  }
  for (const q of ['-skill:house-notes', '-skill:typed-skill', 'skill:only-available', 'skill:agent-preloaded', 'skill:missing-skill']) {
    assert.ok(!match(q), q);
  }
});

test('skills: the skill tool call alone counts only once it succeeds', () => {
  const call = (id, skill) => ev('tool.execution_start', { toolCallId: id, toolName: 'skill', arguments: { skill } });
  const done = (id, data) => ev('tool.execution_complete', { toolCallId: id, ...data });
  const s = parseCopilotSession(
    jsonl(call('a', 'ok-skill'), done('a', { success: true }), call('b', 'bad-skill'), done('b', { success: false, error: { message: 'not found' } }), call('c', 'never-finished')),
    'f',
    'x',
  );
  assert.deepEqual(s.skills, ['ok-skill']);
  // A call whose telemetry says the skill was not found does not count, even with success: true.
  const notFound = parseCopilotSession(
    jsonl(
      call('a', 'seen-skill'),
      done('a', { success: true, toolTelemetry: { properties: { found: 'true' } } }),
      call('b', 'unfound-skill'),
      done('b', { success: true, toolTelemetry: { properties: { found: 'false' } } }),
      call('c', 'odd-telemetry'),
      done('c', { success: true, toolTelemetry: { properties: 'x' } }),
      call('d', 'unfound-bool-skill'),
      done('d', { success: true, toolTelemetry: { properties: { found: false } } }),
    ),
    'f',
    'x',
  );
  assert.deepEqual(notFound.skills, ['seen-skill', 'odd-telemetry']);
  // A tool call and its skill.invoked record are one use.
  const both = parseCopilotSession(jsonl(call('a', 'one'), done('a', { success: true }), ev('skill.invoked', { name: 'one', trigger: 'agent-invoked' })), 'f', 'x');
  assert.deepEqual(both.skills, ['one']);
  // A skill.invoked with no trigger (older or future shapes) counts; context-load never does.
  const noTrigger = parseCopilotSession(jsonl(ev('skill.invoked_ref', { name: ' spaced ' }), ev('skill.invoked_ref', { name: 'pre', trigger: 'context-load' })), 'f', 'x');
  assert.deepEqual(noTrigger.skills, ['spaced']);
});

test('copilotSkillName: <plugin>:<skill> for a plugin skill, <plugin> when it has the plugin name', () => {
  assert.equal(copilotSkillName('tidy-notes', 'note-kit'), 'note-kit:tidy-notes');
  assert.equal(copilotSkillName('note-kit:tidy-notes', 'note-kit'), 'note-kit:tidy-notes', 'not prefixed twice');
  assert.equal(copilotSkillName('Note-Kit:tidy-notes', 'note-kit'), 'note-kit:tidy-notes', 'any letter case');
  assert.equal(copilotSkillName('note-kit', 'note-kit'), 'note-kit');
  assert.equal(copilotSkillName('note-kit:note-kit', 'note-kit'), 'note-kit');
  assert.equal(copilotSkillName(' spaced ', ' note-kit '), 'note-kit:spaced');
  // No plugin, or one that is not a string: the trimmed name, as for any other skill.
  for (const plugin of [undefined, null, '', '  ', 7, {}]) {
    assert.equal(copilotSkillName(' house-notes ', plugin), 'house-notes', String(plugin));
  }
  assert.equal(copilotSkillName('', 'note-kit'), '');
});

const pluginDir = path.join(__dirname, 'fixtures', 'copilot-cli-plugin-skills');
const pluginSession = () =>
  parseCopilotSession(
    fs.readFileSync(path.join(pluginDir, 'events.jsonl'), 'utf8'),
    'f',
    '5d2c7a10-3b4e-4f8a-9c61-7e0b2d4f8a93',
    fs.readFileSync(path.join(pluginDir, 'workspace.yaml'), 'utf8'),
  );

test('plugin skills: one use counts once, under the name a user types', () => {
  const s = pluginSession();
  assert.deepEqual(s.skills, [
    'note-kit:tidy-notes', // short name in the call and the record (1.0.122), then a skill.invoked_ref repeat
    'lint-kit:check-style', // the call has the plugin prefix, the record does not
    'fmt-kit:wrap-lines', // the record has the plugin prefix, the call does not
    'note-kit', // a skill with its plugin's name
    'doctor', // a project skill ...
    'note-kit:doctor', // ... and a plugin skill with the same short name, both used
    'orphan-skill', // source plugin with no pluginName: by name, as before
    'odd-skill', // a pluginName that is not a string: by name, as before
  ]);
  assert.equal(s.version, '1.0.122');
  assert.equal(s.title, 'Use the plugin skills', 'the other metadata still parses');
});

test('plugin skills: skill: finds a plugin skill by its full name, its short name or its plugin', () => {
  const s = pluginSession();
  const match = (q) => fieldsMatch(parseQuery(q), s);
  for (const q of ['skill:note-kit:tidy-notes', 'skill:tidy-notes', 'skill:note-kit', 'skill:fmt-kit:wrap-lines', 'skill:check-style', 'skill:doctor']) {
    assert.ok(match(q), q);
  }
  for (const q of ['skill:missing-skill', 'skill:note-kit:missing']) {
    assert.ok(!match(q), q);
  }
});

test('plugin skills: records with no pluginName count exactly as before', () => {
  const call = (id, skill) => ev('tool.execution_start', { toolCallId: id, toolName: 'skill', arguments: { skill } });
  const done = (id) => ev('tool.execution_complete', { toolCallId: id, success: true });
  const invoked = (data) => ev('skill.invoked', { trigger: 'agent-invoked', source: 'project', ...data });
  // A call's name and a record's name that differ are two entries when there is no plugin, as before this change.
  const s = parseCopilotSession(
    jsonl(call('a', 'kit:short'), done('a'), invoked({ name: 'short' }), call('b', 'b-skill'), done('b'), invoked({ name: 'b-skill', pluginName: 7 })),
    'f',
    'x',
  );
  assert.deepEqual(s.skills, ['kit:short', 'short', 'b-skill']);
  // The same calls with a pluginName on the first record: one entry under the plugin name.
  const p = parseCopilotSession(
    jsonl(call('a', 'short'), done('a'), invoked({ name: 'short', source: 'plugin', pluginName: 'kit' }), call('b', 'b-skill'), done('b'), invoked({ name: 'b-skill' })),
    'f',
    'x',
  );
  assert.deepEqual(p.skills, ['kit:short', 'b-skill']);
  // A plugin skill used through a call alone (a CLI without the record) counts by the call's name, as before.
  assert.deepEqual(parseCopilotSession(jsonl(call('a', 'kit:short'), done('a')), 'f', 'x').skills, ['kit:short']);
});

test('plugin skills: the name filter is session-wide, so a recordless call sharing a plugin skill short name is dropped', () => {
  // A known limit, pinned so a change to it is deliberate. Records carry no toolCallId, so a call is not paired with
  // its record. A project skill `doctor` seen only as a tool call (no skill.invoked, which 1.0.122 never does for a
  // successful use) in a session that recorded the plugin skill `kit:doctor` is taken as that plugin skill's use.
  const call = (id, skill) => ev('tool.execution_start', { toolCallId: id, toolName: 'skill', arguments: { skill } });
  const done = (id) => ev('tool.execution_complete', { toolCallId: id, success: true });
  const pluginUse = ev('skill.invoked', { trigger: 'agent-invoked', source: 'plugin', name: 'doctor', pluginName: 'kit' });
  const s = parseCopilotSession(jsonl(call('a', 'doctor'), done('a'), pluginUse, call('b', 'doctor'), done('b')), 'f', 'x');
  assert.deepEqual(s.skills, ['kit:doctor']);
  // With its own record, the project skill stays its own entry.
  const projectUse = ev('skill.invoked', { trigger: 'agent-invoked', source: 'project', name: 'doctor' });
  const r = parseCopilotSession(jsonl(call('a', 'doctor'), done('a'), pluginUse, call('b', 'doctor'), done('b'), projectUse), 'f', 'x');
  assert.deepEqual(r.skills, ['doctor', 'kit:doctor']);
});

test('copilotSkillSpellings: every name a call may give for a recorded skill, lowercased', () => {
  assert.deepEqual(copilotSkillSpellings('Tidy-Notes', 'note-kit').sort(), ['note-kit:tidy-notes', 'tidy-notes']);
  assert.deepEqual(copilotSkillSpellings('fmt-kit:wrap-lines', 'fmt-kit').sort(), ['fmt-kit:wrap-lines', 'wrap-lines']);
  assert.deepEqual(copilotSkillSpellings('note-kit', 'note-kit'), ['note-kit', 'note-kit:note-kit']);
  assert.deepEqual(copilotSkillSpellings(' doctor ', undefined), ['doctor']);
  assert.deepEqual(copilotSkillSpellings('odd-skill', 7), ['odd-skill']);
  assert.deepEqual(copilotSkillSpellings('  ', 'note-kit'), []);
});

const pluginTranscript = () => parseCopilotTranscript(fs.readFileSync(path.join(pluginDir, 'events.jsonl'), 'utf8'));

test('plugin skills: the details panel names a skill as skill: does', () => {
  const { collectInsights } = require('../out/insights');
  const ins = collectInsights(pluginTranscript());
  assert.deepEqual(Object.fromEntries(ins.skills.map((s) => [s.name, s.count])), {
    'note-kit:tidy-notes': 2,
    'lint-kit:check-style': 1,
    'fmt-kit:wrap-lines': 1,
    'note-kit': 1,
    doctor: 1, // the project skill ...
    'note-kit:doctor': 1, // ... and the plugin skill with the same short name: two rows, as skill: has them
    'orphan-skill': 1,
    'odd-skill': 1,
    // note-kit:missing-skill failed, so it is not listed.
  });
  assert.deepEqual(ins.skills.map((s) => s.name).sort(), [...pluginSession().skills].sort(), 'the panel names equal what skill: finds');
});

test('plugin skills: the transcript keeps the call as logged, and only skillName differs', () => {
  const calls = pluginTranscript().flatMap((e) => e.parts).filter((p) => p.kind === 'tool_use' && p.name === 'skill');
  assert.deepEqual(
    calls.map((p) => [p.args.skill, p.skillName]),
    [
      ['tidy-notes', 'note-kit:tidy-notes'],
      ['lint-kit:check-style', undefined], // already the full name
      ['wrap-lines', 'fmt-kit:wrap-lines'],
      ['note-kit', undefined],
      ['doctor', undefined], // the project skill's record has no pluginName
      ['doctor', 'note-kit:doctor'],
      ['tidy-notes', 'note-kit:tidy-notes'], // paired with the skill.invoked_ref repeat
      ['orphan-skill', undefined],
      ['odd-skill', undefined], // a pluginName that is not a string
      ['note-kit:missing-skill', undefined], // failed: no record, nothing to pair
    ],
  );
  assert.equal(calls[0].hint, 'tidy-notes');
  assert.match(calls[0].input, /"skill": "tidy-notes"/);
});

test('plugin skills: a record that cannot be paired renames nothing and breaks nothing', () => {
  const { collectInsights } = require('../out/insights');
  const call = (id, skill) => ev('assistant.message', { toolRequests: [{ toolCallId: id, name: 'skill', arguments: { skill } }] });
  const done = (id, data = { success: true }) => ev('tool.execution_complete', { toolCallId: id, ...data });
  const invoked = (data, type = 'skill.invoked') => ev(type, { trigger: 'agent-invoked', source: 'plugin', pluginName: 'kit', ...data });
  const names = (...recs) => collectInsights(parseCopilotTranscript(jsonl(...recs))).skills.map((s) => s.name);
  // A record with no call before it (a replay, a subagent's), then a call with no record after it.
  assert.deepEqual(names(invoked({ name: 'a' }), call('x', 'a'), done('x')), ['a']);
  // A record for another skill.
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 'b' })), ['a']);
  // A failed call is not paired: the record goes to nothing (the failed call is not listed either).
  assert.deepEqual(names(call('x', 'a'), done('x', { success: false, error: 'no' }), invoked({ name: 'a' })), []);
  // A preloaded (context-load) or typed (user-invoked) record is not this call's.
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 'a', trigger: 'context-load' })), ['a']);
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 'a', trigger: 'user-invoked' })), ['a']);
  // Odd shapes: no name, a name that is not a string, a pluginName that is not a string or is blank.
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 3 }), invoked({})), ['a']);
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 'a', pluginName: { x: 1 } })), ['a']);
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 'a', pluginName: '  ' })), ['a']);
  // A call is paired once: a second record for the same skill does not rename it again.
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 'a' }), invoked({ name: 'a', pluginName: 'other' })), ['kit:a']);
  // A record pairs with the latest matching call, so each of two uses takes its own record.
  assert.deepEqual(
    names(call('x', 'a'), done('x'), call('y', 'a'), done('y'), invoked({ name: 'a', pluginName: undefined }), invoked({ name: 'a' })).sort(),
    ['a', 'kit:a'],
  );
  // A record with no pluginName still takes its call, so a later plugin record for the same name has no call left.
  assert.deepEqual(names(call('x', 'a'), done('x'), invoked({ name: 'a', pluginName: undefined }), invoked({ name: 'a' })), ['a']);
  // The latest matching call, not the oldest: the record names the later `kit:a` call, which already has the full
  // name, so the earlier `a` call stays short. Pairing the oldest would rename `a` and merge both into one row.
  const counts = (...recs) => Object.fromEntries(collectInsights(parseCopilotTranscript(jsonl(...recs))).skills.map((s) => [s.name, s.count]));
  assert.deepEqual(counts(call('x', 'a'), done('x'), call('y', 'kit:a'), done('y'), invoked({ name: 'a' })), { a: 1, 'kit:a': 1 });
  // The repeat form, and a record with a different letter case than the call.
  assert.deepEqual(names(call('x', 'A'), done('x'), invoked({ name: 'a' }, 'skill.invoked_ref')), ['kit:a']);
});

test('skills: the details panel counts a skill tool call only once it succeeds', () => {
  const { collectInsights } = require('../out/insights');
  // house-notes: two successful calls. missing-skill: success false, so not listed. typed-skill: the user typed it.
  assert.deepEqual(collectInsights(parseCopilotTranscript(skillsEvents)).skills, [
    { name: 'house-notes', count: 2 },
    { name: 'typed-skill', count: 1 },
  ]);
  const call = (id, skill) => ev('assistant.message', { toolRequests: [{ toolCallId: id, name: 'skill', arguments: { skill } }] });
  const done = (id, data) => ev('tool.execution_complete', { toolCallId: id, ...data });
  const entries = parseCopilotTranscript(
    jsonl(
      call('a', 'seen-skill'),
      done('a', { success: true, toolTelemetry: { properties: { found: 'true' } } }),
      call('b', 'unfound-skill'),
      done('b', { success: true, toolTelemetry: { properties: { found: 'false' } } }),
      call('c', 'odd-telemetry'),
      done('c', { success: true, toolTelemetry: { properties: 'x' } }),
      call('d', 'unfound-bool-skill'),
      done('d', { success: true, toolTelemetry: { properties: { found: false } } }),
      call('e', 'never-finished'),
    ),
  );
  assert.deepEqual(
    collectInsights(entries).skills.map((s) => s.name),
    ['seen-skill', 'odd-telemetry'],
  );
  // A non-plugin Copilot session: no call is renamed.
  assert.ok(parseCopilotTranscript(skillsEvents).flatMap((e) => e.parts).every((p) => p.skillName === undefined));
  // The transcript marks a not-found load as failed, so the panel and the transcript agree.
  const results = Object.fromEntries(entries.flatMap((e) => e.parts).filter((p) => p.kind === 'tool_use').map((p) => [p.args.skill, p.result?.isError]));
  assert.deepEqual(results, { 'seen-skill': false, 'unfound-skill': true, 'odd-telemetry': false, 'unfound-bool-skill': true, 'never-finished': undefined });
  // found: "false" on some other tool is not read as a failure.
  const other = parseCopilotTranscript(
    jsonl(ev('assistant.message', { toolRequests: [{ toolCallId: 'v', name: 'view', arguments: { path: 'a.md' } }] }), done('v', { success: true, toolTelemetry: { properties: { found: 'false' } } })),
  );
  assert.equal(other[0].parts[0].result.isError, false);
});

// The details panel's Skills section for Copilot CLI. A real interactive 1.0.122 session logs a typed /name's
// `user-invoked` skill.invoked before its prompt, after the previous answer and an agent-sourced user.message (see
// docs/dev/copilot-chat.md, "Skill records"). The fixture below (real event shapes, synthetic text) has that order,
// the record after its prompt as well, and the hidden `source: "skill-<name>"` user.message the schema describes.
const { collectInsights } = require('../out/insights');
const skillCounts = (entries) => Object.fromEntries(collectInsights(entries).skills.map((s) => [s.name, s.count]));

test('details panel: a user-invoked Copilot skill is listed once per prompt, a model-loaded one per tool call', () => {
  const entries = parseCopilotTranscript(skillsEvents);
  assert.deepEqual(
    entries.filter((e) => e.typedSkill).map((e) => [e.parts[0].text, e.typedSkill]),
    [['/typed-skill go', 'typed-skill']],
  );
  const ins = collectInsights(entries);
  // house-notes: two skill tool calls (agent-invoked; its skill.invoked records add nothing). missing-skill failed,
  // so it is not listed. Not the available, preloaded or malformed ones.
  assert.deepEqual(skillCounts(entries), { 'house-notes': 2, 'typed-skill': 1 });
  assert.deepEqual(ins.commands.map((c) => c.name).sort(), ['/house-notes', '/typed-skill']);
});

test('details panel: typed skills in either order, once each, and never from a subagent or a replay', () => {
  const typedEvents = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-typed-skills', 'events.jsonl'), 'utf8');
  const entries = parseCopilotTranscript(typedEvents);
  assert.deepEqual(
    entries.filter((e) => e.typedSkill).map((e) => [e.parts[0].text, e.typedSkill]),
    [
      // The record after its prompt.
      ['/draft-reply first', 'draft-reply'],
      // A skill.invoked_ref logged before its prompt, with the hidden skill message after it.
      ['/draft-reply again', 'draft-reply'],
      // After the hidden skill message, past a subagent's, a replayed and a model-loaded record; trimmed; the
      // second user-invoked record for the same prompt is not added.
      ['/tidy-notes now', 'tidy-notes'],
      // Held past an inter-agent message (`source: "agent-<id>"`, no agentId) to the prompt the user typed.
      ['/relay-skill go', 'relay-skill'],
      // The real interactive order: an answered prompt, a subagent's agent-sourced message and answer, a
      // session.resume, the record, the subagent's end, then its prompt.
      ['/plan-trip to the coast', 'plan-trip'],
      // A plugin's skill, under the name a user types (as skill: has it).
      ['/note-kit:tidy go', 'note-kit:tidy'],
      // Followed by a failed call of the same name, which counts nowhere, so the typed skill stays.
      ['/retry-skill go', 'retry-skill'],
    ],
  );
  // both-ways and case-skill: the same use also logged a successful skill tool call, so it counts once, from the
  // call (for case-skill the names differ in case and spaces). late-skill: no prompt came after it.
  assert.deepEqual(skillCounts(entries), {
    'draft-reply': 2,
    'tidy-notes': 1,
    'both-ways': 1,
    'relay-skill': 1,
    'case-skill': 1,
    'plan-trip': 1,
    'note-kit:tidy': 1,
    'retry-skill': 1,
  });
});

test('details panel: the real interactive order attaches a typed Copilot skill to its /name prompt', () => {
  const typedEvents = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-typed-skills', 'events.jsonl'), 'utf8');
  const entries = parseCopilotTranscript(typedEvents);
  // The subagent's message before the record is on its card, not a prompt of the transcript (SA-343).
  assert.ok(!entries.some((e) => e.role === 'user' && e.parts[0].text === 'The survey found three files.'));
  const card = entries.find((e) => e.role === 'subagent' && e.subagent.toolUseId === 'call_task_1');
  assert.equal(card.subagent.prompt, 'The survey found three files.');
  const prompt = entries.find((e) => e.role === 'user' && e.parts[0].text === '/plan-trip to the coast');
  assert.ok(prompt);
  assert.equal(prompt.typedSkill, 'plan-trip');
  // Not the answered prompt that started the subagent.
  const answered = entries.find((e) => e.role === 'user' && e.parts[0].text === 'Survey the notes folder.');
  assert.ok(answered);
  assert.equal(answered.typedSkill, undefined);
});

test('details panel: a typed Copilot skill is dropped only for a successful call of the same skill, in any spelling', () => {
  const typed = (data) => ev('skill.invoked', { trigger: 'user-invoked', source: 'project', ...data });
  const prompt = (content) => ev('user.message', { content });
  const call = (id, skill) => ev('assistant.message', { toolRequests: [{ toolCallId: id, name: 'skill', arguments: { skill } }] });
  const done = (id, data = { success: true }) => ev('tool.execution_complete', { toolCallId: id, ...data });
  const counts = (...recs) => skillCounts(parseCopilotTranscript(jsonl(...recs)));
  // A failed call (success false, or found "false") leaves the typed skill counted once.
  assert.deepEqual(counts(typed({ name: 'a' }), prompt('/a'), call('x', 'a'), done('x', { success: false, error: 'no' })), { a: 1 });
  assert.deepEqual(
    counts(typed({ name: 'a' }), prompt('/a'), call('x', 'A'), done('x', { success: true, toolTelemetry: { properties: { found: 'false' } } })),
    { a: 1 },
  );
  // A call still running has not loaded anything either.
  assert.deepEqual(counts(typed({ name: 'a' }), prompt('/a'), call('x', 'a')), { a: 1 });
  // A successful call counts the use, once.
  assert.deepEqual(counts(typed({ name: ' a ' }), prompt('/a'), call('x', 'A'), done('x')), { A: 1 });
  // A typed plugin skill and a call with its short name, renamed by its agent-invoked record: one use, under the
  // plugin name.
  const plugin = { source: 'plugin', pluginName: 'kit' };
  assert.deepEqual(
    counts(
      typed({ name: 'tidy', ...plugin }),
      prompt('/kit:tidy'),
      call('x', 'tidy'),
      done('x'),
      ev('skill.invoked', { trigger: 'agent-invoked', name: 'tidy', ...plugin }),
    ),
    { 'kit:tidy': 1 },
  );
  // ... and a call that names it in full, with no record to rename it.
  assert.deepEqual(counts(typed({ name: 'tidy', ...plugin }), prompt('/kit:tidy'), call('x', 'Kit:Tidy'), done('x')), { 'Kit:Tidy': 1 });
  // A call of another skill does not cancel the typed one.
  assert.deepEqual(counts(typed({ name: 'tidy', ...plugin }), prompt('/kit:tidy'), call('x', 'other'), done('x')), { 'kit:tidy': 1, other: 1 });
});

test('details panel: an agent-sourced Copilot user.message shows as a message from another agent, never with a typed skill; a skill one is hidden', () => {
  const typedEvents = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-typed-skills', 'events.jsonl'), 'utf8');
  const entries = parseCopilotTranscript(typedEvents);
  const relay = entries.find((e) => e.parts[0]?.text === 'Report back to the lead.');
  assert.ok(relay, 'the agent-sourced message still shows in the transcript');
  assert.equal(relay.role, 'peer', 'on its own row, not as a prompt (SA-386)');
  assert.equal(relay.typedSkill, undefined);
  assert.ok(!entries.some((e) => e.role === 'user' && e.parts[0].text.startsWith('<skill-context')));
});

// A hidden skill injection (`user.message` with `source: "skill-<name>"`): from the 1.0.122 schema only, no log has
// one yet (SA-363).
const injectionEvents = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-skill-injection', 'events.jsonl'), 'utf8');
const INJECTION_ID = '7e4b2a10-3c5d-4f81-9b62-1d0e8a7c5f43';
const withoutInjections = (text) =>
  text
    .split('\n')
    .filter((l) => !/"source":"\s*skill-/.test(l) || !l.includes('"type":"user.message"'))
    .join('\n');

test('skill injection: a skill-sourced user.message is no prompt in the session facts or its title', () => {
  const s = parseCopilotSession(injectionEvents, 'f', INJECTION_ID);
  // The two typed prompts; the agent-sourced message counts as a message from another agent (SA-386).
  assert.equal(s.promptCount, 2);
  assert.equal(s.firstPrompt, '/plant-guide the back bed');
  assert.equal(s.lastPrompt, 'Which need water today?');
  assert.equal(s.peerMessageCount, 1);
  assert.deepEqual(s.firstPeerMessage, { from: 'Another agent', text: 'Tell the lead the beds are done.' });
  assert.equal(s.title, '/plant-guide the back bed');
  assert.equal(s.titleSource, 'prompt');
  assert.doesNotMatch(s.searchText, /skill-context|Name each plant|watering log|Write it down/);
  assert.match(s.searchText, /Which need water today\?/);
});

test('skill injection: the transcript and the details panel never show the skill text', () => {
  const { collectInsights } = require('../out/insights');
  const entries = parseCopilotTranscript(injectionEvents);
  assert.deepEqual(
    entries.filter((e) => e.role === 'user').map((e) => e.parts[0].text),
    ['/plant-guide the back bed', 'Which need water today?'],
  );
  // The agent-sourced message is its own row, not one of the prompts (SA-386).
  assert.deepEqual(
    entries.filter((e) => e.role === 'peer').map((e) => e.parts[0].text),
    ['Tell the lead the beds are done.'],
  );
  assert.deepEqual(
    collectInsights(entries).prompts.map((p) => p.text),
    ['/plant-guide the back bed', 'Which need water today?'],
  );
  assert.equal(entries[0].typedSkill, 'plant-guide', 'the skill is still listed with its prompt');
});

test('skill injection: a log gives the same transcript and facts with its skill-sourced messages left out', () => {
  const stripped = withoutInjections(injectionEvents);
  assert.equal(stripped.split('\n').length, injectionEvents.split('\n').length - 3);
  assert.deepEqual(parseCopilotTranscript(injectionEvents), parseCopilotTranscript(stripped));
  assert.deepEqual(parseCopilotSession(injectionEvents, 'f', INJECTION_ID), parseCopilotSession(stripped, 'f', INJECTION_ID));
  // A log with none (every other fixture) is untouched by the rule.
  for (const log of [events, factsEvents, skillsEvents]) {
    assert.equal(withoutInjections(log), log);
  }
});

test('details panel: a typed Copilot skill and its tool call match trimmed and in any case', () => {
  const typedEvents = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-typed-skills', 'events.jsonl'), 'utf8');
  const entries = parseCopilotTranscript(typedEvents);
  const prompt = entries.find((e) => e.role === 'user' && e.parts[0].text === '/Case-Skill go');
  assert.ok(prompt);
  // The record says " Case-Skill ", the tool call "case-skill": one use, so the prompt carries no typedSkill.
  assert.equal(prompt.typedSkill, undefined);
  assert.equal(skillCounts(entries)['Case-Skill'], undefined);
});

test('details panel: a Copilot log with no user-invoked record gives the same insights as before', () => {
  const withoutTyped = skillsEvents
    .split('\n')
    .filter((l) => !l.includes('"user-invoked"'))
    .join('\n');
  const before = collectInsights(parseCopilotTranscript(withoutTyped));
  const after = collectInsights(parseCopilotTranscript(skillsEvents));
  assert.deepEqual({ ...after, skills: after.skills.filter((s) => s.name !== 'typed-skill') }, before);
  assert.equal(after.skills.length, before.skills.length + 1);
  for (const log of [events, factsEvents]) {
    assert.ok(!parseCopilotTranscript(log).some((e) => 'typedSkill' in e));
  }
});

test('facts: a failed git commit is not counted, a successful one is', () => {
  assert.equal(factsSession().commitCount, 1);
});

test('facts: the first pull request address in a successful gh pr create output', () => {
  const s = factsSession();
  assert.equal(s.prUrl, 'https://github.com/example/demo/pull/42');
  assert.equal(s.prNumber, 42);
  assert.equal(s.prRepository, 'example/demo');
  assert.equal(s.title, 'Add a greeting module', 'the other metadata still parses');
  assert.equal(s.promptCount, 1);
});

test('facts: a failed gh pr create, or one with no address in its output, sets no pull request', () => {
  const pr = (id) => ev('assistant.message', { toolRequests: [{ toolCallId: id, name: 'powershell', arguments: { command: 'gh pr create --fill' } }] });
  const failed = parseCopilotSession(
    jsonl(pr('p'), ev('tool.execution_complete', { toolCallId: 'p', success: false, error: { message: 'https://github.com/example/demo/pull/9 already exists' } })),
    'f',
    'x',
  );
  assert.equal(failed.prUrl, undefined);
  const noUrl = parseCopilotSession(jsonl(pr('p'), ev('tool.execution_complete', { toolCallId: 'p', success: true, result: { content: 'Warning: 2 uncommitted changes' } })), 'f', 'x');
  assert.equal(noUrl.prUrl, undefined);
  assert.equal(noUrl.prNumber, undefined);
  // An address printed by some other command is not this session's pull request.
  const other = parseCopilotSession(
    jsonl(
      ev('assistant.message', { toolRequests: [{ toolCallId: 'v', name: 'bash', arguments: { command: 'gh pr view 3' } }] }),
      ev('tool.execution_complete', { toolCallId: 'v', success: true, result: { content: 'https://github.com/example/demo/pull/3' } }),
    ),
    'f',
    'x',
  );
  assert.equal(other.prUrl, undefined);
});

test('a call fails on success: false alone, and on an error alone', () => {
  const { collectInsights } = require('../out/insights');
  const req = (id, name, args) => ev('assistant.message', { toolRequests: [{ toolCallId: id, name, arguments: args }] });
  const complete = (id, data) => ev('tool.execution_complete', { toolCallId: id, ...data });
  const calls = (id, data) => [
    req(`${id}-s`, 'skill', { skill: `${id}-skill` }),
    complete(`${id}-s`, data),
    req(`${id}-c`, 'bash', { command: 'git commit -m "x"' }),
    complete(`${id}-c`, data),
    req(`${id}-p`, 'bash', { command: 'gh pr create --fill' }),
    complete(`${id}-p`, { ...data, result: { content: 'https://github.com/example/demo/pull/7' } }),
  ];
  for (const [label, data] of [
    ['success: false alone', { success: false }],
    ['an error alone', { error: { message: 'boom' } }],
  ]) {
    const log = jsonl(...calls('bad', data));
    const s = parseCopilotSession(log, 'f', 'x');
    assert.deepEqual(s.skills ?? [], [], `${label}: the skill is not in skill:`);
    assert.equal(s.commitCount ?? 0, 0, `${label}: the commit is not counted`);
    assert.equal(s.prUrl, undefined, `${label}: no pull request`);
    const entries = parseCopilotTranscript(log);
    const results = entries.flatMap((e) => e.parts).filter((p) => p.kind === 'tool_use').map((p) => p.result?.isError);
    assert.deepEqual(results, [true, true, true], `${label}: every call is marked failed in the transcript`);
    assert.deepEqual(collectInsights(entries).skills, [], `${label}: the skill is not in the details panel`);
  }
  // The same calls with success: true and no error all count, so the checks above are not passing by accident.
  const ok = jsonl(...calls('good', { success: true }));
  const s = parseCopilotSession(ok, 'f', 'x');
  assert.deepEqual(s.skills, ['good-skill']);
  assert.equal(s.commitCount, 1);
  assert.equal(s.prUrl, 'https://github.com/example/demo/pull/7');
  assert.deepEqual(collectInsights(parseCopilotTranscript(ok)).skills.map((k) => k.name), ['good-skill']);
});

test('facts: the search filters match a Copilot CLI session, and their - forms the opposite', () => {
  const s = factsSession();
  const match = (q) => fieldsMatch(parseQuery(q), s);
  for (const q of ['file:greet.ts', 'file:src/index', 'file:format.ts', 'skill:house', 'has:commits', 'has:pr', 'has:edits', '-file:router.ts', '-skill:only-available']) {
    assert.ok(match(q), q);
  }
  for (const q of ['-file:greet.ts', '-skill:house', '-has:commits', '-has:pr', '-has:edits', 'skill:only-available', 'file:ignored.ts']) {
    assert.ok(!match(q), q);
  }
  // A session that did none of it matches only the - forms.
  const quiet = parseCopilotSession(jsonl(ev('user.message', { content: 'hi' }), ev('assistant.message', { content: 'hello' })), 'f', 'x');
  for (const q of ['has:commits', 'has:pr', 'has:edits', 'file:a', 'skill:a']) {
    assert.ok(!fieldsMatch(parseQuery(q), quiet), q);
    assert.ok(fieldsMatch(parseQuery('-' + q), quiet), '-' + q);
  }
});

test('patchFiles reads every file a patch touches', () => {
  assert.deepEqual(
    patchFiles('*** Begin Patch\r\n*** Add File: a.ts\r\n+x\r\n*** Update File: b.ts\r\n*** Move to: c.ts\r\n*** Delete File: d.ts\r\n*** End Patch'),
    ['a.ts', 'b.ts', 'c.ts', 'd.ts'],
  );
  assert.deepEqual(patchFiles('no patch here'), []);
});

test('search covers all of a long session, past 200,000 characters (SA-717)', () => {
  const long = 'filler words '.repeat(20_000);
  const s = parseCopilotSession(jsonl(ev('user.message', { content: long }), ev('assistant.message', { content: 'a zebrafish at the end' })), 'f', 'x');
  assert.ok(s.searchText.indexOf('zebrafish') > 200_000);
  const found = (q) => evaluate(parseQuery(q), [s.searchText]);
  assert.ok(found('zebrafish'));
  assert.ok(!found('-zebrafish'), 'a - term sees the word too');
  assert.ok(found('-notthere'));
  assert.match(snippet(s.searchText, parseQuery('zebrafish')), /a zebrafish at the end/);
});

test('same id in two sources gets distinct keys', () => {
  const c = parseSession('', 'f', 'p', ID);
  assert.equal(c.source, 'claude');
  assert.equal(c.key, `claude:${ID}`);
  assert.notEqual(c.key, parseCopilotSession('', 'f', ID).key);
});

test('fuzz: truncated and garbage input never throws', () => {
  let seed = 7;
  const rand = (n) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  for (let i = 0; i < 300; i++) {
    const source = i % 4 === 1 ? factsEvents : i % 4 === 3 ? skillsEvents : events;
    let text = source.slice(0, rand(source.length));
    if (i % 3 === 0) {
      text +=
        '\n{"type":"user.message","data":null}\n[1,2]\nnull\n{"type":5}\n{"type":"tool.execution_complete","data":{"error":{}}}' +
        '\n{"type":"tool.execution_complete","data":{"toolCallId":"call_pr","fileEdits":[null,{"path":5}],"result":null}}' +
        '\n{"type":"assistant.message","data":{"toolRequests":[null,{"name":"skill","arguments":[1]},{"name":7,"arguments":"*** Add File: "}]}}' +
        '\n{"type":"skill.invoked","data":{"name":[1],"trigger":5}}\n{"type":"skill.invoked_ref","data":"x"}';
    }
    if (i % 5 === 0) {
      const at = rand(text.length + 1);
      text = text.slice(0, at) + '\u0000}{' + text.slice(at);
    }
    const s = parseCopilotSession(text, 'f', 'x', i % 2 ? yaml.slice(0, rand(yaml.length)) : undefined);
    assert.ok(s.promptCount >= 0 && typeof s.title === 'string');
    assert.ok(Array.isArray(parseCopilotTranscript(text)));
  }
});
