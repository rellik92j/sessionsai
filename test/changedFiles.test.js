// Which files a session changed: one rule (changedFilesOf in src/tools.ts) for Session details and the handoff (SA-692),
// and the to-dos and skills a handoff takes from the same readers as Session details (SA-411).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { parseCopilotTranscript } = require('../out/copilotCliParser');
const { readCopilotTodos } = require('../out/copilotTodos');
const { buildHandoff, collectHandoffFacts, collectTranscriptFacts } = require('../out/handoff');
const { collectInsights } = require('../out/insights');
const { changesByFile, firstChangeOf } = require('../out/loggedEdits');
const { parseTranscript } = require('../out/sessionParser');
const { changedFilesOf } = require('../out/tools');
const { parseChatTranscript } = require('../out/vscodeChatParser');

const FIX = path.join(__dirname, 'fixtures');
const fixture = (...p) => fs.readFileSync(path.join(FIX, ...p), 'utf8');
const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const ev = (type, data) => ({ type, data, timestamp: '2026-11-21T10:00:00.000Z' });
const start = (cwd) => ev('session.start', { context: { cwd } });
const ask = (id, name, args) => ev('assistant.message', { content: '', toolRequests: [{ toolCallId: id, name, arguments: args }] });
const done = (id, more = {}) => ev('tool.execution_complete', { toolCallId: id, success: true, result: { content: 'Done.' }, ...more });
const patch = (...lines) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');
/** The changed files as Session details and the handoff have them. */
const both = (entries, cwd) => [collectInsights(entries).changed.map((f) => f.path), collectTranscriptFacts(entries, cwd).modified];

test('Copilot CLI: every file a successful patch adds, changes, moves or deletes, and none of a failed or declined one', () => {
  const entries = parseCopilotTranscript(fixture('copilot-cli-patches', 'events.jsonl'));
  const all = ['keep', 'added', 'before', 'after', 'gone', 'no-edits-listed'].map((n) => `/work/demo/notes/${n}.md`);
  const ins = collectInsights(entries);
  assert.deepEqual(ins.changed.map((f) => f.path), all);
  assert.deepEqual(ins.changed.map((f) => f.count), [2, 1, 1, 1, 1, 1], 'an edit and a patch of one file are one row');
  assert.deepEqual(ins.read.map((f) => f.path), ['/work/demo/notes/only-read.md']);

  const facts = collectTranscriptFacts(entries, '/work/demo');
  assert.deepEqual([...facts.modified].sort(), [...all].sort());
  assert.deepEqual(facts.read, ['/work/demo/notes/only-read.md']);
  const text = buildHandoff({ id: 's', source: 'copilot-cli', filePath: '/l/events.jsonl', title: 'Tidy' }, facts, '/work/demo', undefined, 'claude');
  assert.match(text, /## Files changed with edit tools\n(?:- .*\n)*- notes[\\/]gone\.md\n/);
  assert.doesNotMatch(text, /failed\.md|declined\.md/);

  // What opens from a row finds the call by the same rule.
  assert.deepEqual([...changesByFile(entries).keys()], all);
  assert.equal(firstChangeOf(entries, '/work/demo/notes/gone.md').id, 'patch_1');
});

test('Copilot CLI: the older fixture lists its patched files once each, in full', () => {
  const files = ['src/greet.ts', 'src/index.ts', 'test/greet.test.ts', 'README.md', 'src/format.ts'].map((f) => `/work/demo/${f}`);
  assert.deepEqual(both(parseCopilotTranscript(fixture('copilot-cli-facts', 'events.jsonl')), '/work/demo'), [files, files]);
});

test('a patch on Windows: relative or full, either slash, matched with fileEdits and with a file read', () => {
  const log = (...recs) => parseCopilotTranscript(jsonl(start('C:\\work\\demo'), ...recs));
  const view = [ask('v', 'view', { path: 'C:/work/demo/src/a.ts' }), done('v')];
  const update = ask('p', 'apply_patch', patch('*** Update File: src/a.ts', '@@', '-a', '+b'));
  for (const more of [{}, { fileEdits: [{ path: 'C:\\work\\demo\\src\\a.ts', kind: 'edit' }] }]) {
    const entries = log(...view, update, done('p', more));
    assert.deepEqual(both(entries, 'C:\\work\\demo'), [['C:\\work\\demo\\src\\a.ts'], ['C:\\work\\demo\\src\\a.ts']]);
    assert.deepEqual(collectInsights(entries).read, []);
    assert.deepEqual(collectTranscriptFacts(entries, 'C:\\work\\demo').read, []);
  }
  const full = log(ask('p', 'apply_patch', patch('*** Update File: C:/work/demo/b.ts')), done('p', { fileEdits: [{ path: 'C:\\work\\demo\\b.ts', kind: 'edit' }] }));
  assert.deepEqual(collectInsights(full).changed.map((f) => f.path), ['C:\\work\\demo\\b.ts']);
});

test('a patch in a log that never says the folder: fileEdits gives the full path, by the end of it', () => {
  const entries = parseCopilotTranscript(
    jsonl(
      ask('p', 'apply_patch', patch('*** Update File: README.md', '*** Update File: docs/README.md', '*** Delete File: old.md')),
      done('p', { fileEdits: [{ path: '/w/docs/README.md', kind: 'edit' }, { path: '/w/README.md', kind: 'edit' }] }),
    ),
  );
  assert.deepEqual(collectInsights(entries).changed.map((f) => f.path), ['/w/README.md', '/w/docs/README.md', 'old.md']);
});

test('a patch with no result yet counts; unreadable fileEdits do no harm', () => {
  const cwd = '/work/demo';
  const update = ask('p', 'apply_patch', patch('*** Update File: a.ts'));
  assert.deepEqual(both(parseCopilotTranscript(jsonl(start(cwd), update)), cwd), [['/work/demo/a.ts'], ['/work/demo/a.ts']]);
  for (const fileEdits of ['x', [null, 3, {}, { path: 7 }, { path: ' ' }], {}]) {
    assert.deepEqual(both(parseCopilotTranscript(jsonl(start(cwd), update, done('p', { fileEdits }))), cwd), [['/work/demo/a.ts'], ['/work/demo/a.ts']]);
  }
  const none = parseCopilotTranscript(jsonl(start(cwd), ask('p', 'apply_patch', 'not a patch'), done('p')));
  assert.deepEqual(both(none, cwd), [[], []]);
  assert.deepEqual(changedFilesOf({ name: 'view', args: { path: '/a' } }), []);
});

test('a long create or edit, whose input is cut before it parses, is still in the handoff', () => {
  const long = 'x\n'.repeat(3000);
  const cli = parseCopilotTranscript(
    jsonl(
      start('/work/demo'),
      ask('c', 'create', { path: '/work/demo/long.ts', file_text: long }),
      done('c'),
      ask('e', 'edit', { path: '/work/demo/edited.ts', old_str: long, new_str: long }),
      done('e'),
    ),
  );
  assert.throws(() => JSON.parse(cli[0].parts[0].input), 'the shown input is cut');
  assert.deepEqual(both(cli, '/work/demo'), [['/work/demo/long.ts', '/work/demo/edited.ts'], ['/work/demo/long.ts', '/work/demo/edited.ts']]);

  // VS Code Chat goes through the same function.
  const call = { kind: 'toolInvocationSerialized', toolId: 'copilot_createFile', isComplete: true, toolSpecificData: { content: long, filePath: '/work/demo/chat.ts' } };
  const chat = parseChatTranscript(JSON.stringify({ kind: 0, v: { requests: [{ message: { text: 'make it' }, response: [call] }] } }));
  assert.deepEqual(both(chat, '/work/demo'), [['/work/demo/chat.ts'], ['/work/demo/chat.ts']]);
});

test("a Copilot CLI handoff's to-dos: the database's, even when it is empty, else the log's", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa411-'));
  try {
    const events = path.join(dir, 'events.jsonl');
    const log = jsonl(ev('user.message', { content: 'Go' }), ask('t', 'update_todo', { todos: '- [x] Old done\n- [ ] Old open' }), done('t'));
    const todos = () => collectTranscriptFacts(parseCopilotTranscript(log), '/w', readCopilotTodos(events)).todos;
    const fromLog = [{ content: 'Old open', status: 'pending' }];
    assert.deepEqual(todos(), fromLog, 'no database');
    fs.writeFileSync(path.join(dir, 'session.db'), 'not a database');
    assert.deepEqual(todos(), fromLog, 'an unreadable one');
    fs.rmSync(path.join(dir, 'session.db'));

    const db = new DatabaseSync(path.join(dir, 'session.db'));
    db.exec(fixture('copilot-cli-todos', 'schema.sql'));
    db.close();
    assert.deepEqual(todos(), [], 'an empty one does not bring the old list back');
    const more = new DatabaseSync(path.join(dir, 'session.db'));
    more.exec(fixture('copilot-cli-todos', 'rows.sql'));
    more.close();
    assert.deepEqual(todos(), [
      { content: 'Draft the lines', status: 'in_progress' },
      { content: 'Polish the wording', status: 'blocked' },
      { content: 'Read it aloud', status: 'pending' },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a VS Code Chat handoff has its to-dos', () => {
  const todoList = [{ id: 1, title: 'Read it', status: 'completed' }, { id: 2, title: 'Fix it', status: 'in-progress' }, { id: 3, title: 'Test it', status: 'not-started' }];
  const call = { kind: 'toolInvocationSerialized', toolId: 'manage_todo_list', isComplete: true, resultDetails: { input: JSON.stringify({ todoList }), output: [] } };
  const entries = parseChatTranscript(JSON.stringify({ kind: 0, v: { requests: [{ message: { text: 'Go' }, response: [call] }] } }));
  assert.deepEqual(collectTranscriptFacts(entries).todos, [{ content: 'Fix it', status: 'in_progress' }, { content: 'Test it', status: 'pending' }]);
});

test('a Claude Code handoff lists TaskCreate to-dos as Session details does, and a TodoWrite list however long', () => {
  const user = (content) => ({ type: 'user', message: { role: 'user', content } });
  const call = (id, name, input) => ({ type: 'assistant', message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const back = (id, content, is_error) => user([{ type: 'tool_result', tool_use_id: id, content, is_error }]);
  const log = jsonl(
    user('Go'),
    call('a', 'TaskCreate', { subject: 'First', description: 'x' }),
    call('b', 'TaskCreate', { subject: 'Second', description: 'x' }),
    call('c', 'TaskCreate', { subject: 'Refused', description: 'x' }),
    // Answered out of order: the number is the result's, not the call's place.
    back('b', [{ type: 'text', text: 'Task #1 created successfully: Second' }]),
    back('a', 'Task #2 created successfully: First'),
    back('c', 'No.', true),
    call('d', 'TaskUpdate', { taskId: '1', status: 'completed' }),
    back('d', 'Updated task #1 status'),
    call('e', 'TaskUpdate', { taskId: '2', status: 'in_progress' }),
    back('e', 'Updated task #2 status'),
  );
  assert.deepEqual(collectHandoffFacts(log).todos, [{ content: 'First', status: 'in_progress' }]);
  assert.deepEqual(collectInsights(parseTranscript(log)).todos.filter((t) => t.status !== 'done').map((t) => t.text), ['First']);

  const todos = Array.from({ length: 200 }, (_, i) => ({ content: `Step ${i} ${'y'.repeat(60)}`, status: 'pending', activeForm: 'z' }));
  assert.equal(collectHandoffFacts(jsonl(user('Go'), call('t', 'TodoWrite', { todos }))).todos.length, 200);
});

test('a Copilot CLI handoff has the skills Session details lists, and a handoff skill that loaded makes its notes the handoff', () => {
  for (const dir of ['copilot-cli-facts', 'copilot-cli-plugin-skills', 'copilot-cli-typed-skills']) {
    const entries = parseCopilotTranscript(fixture(dir, 'events.jsonl'));
    const skills = collectTranscriptFacts(entries).skills;
    assert.ok(skills.length, dir);
    assert.deepEqual([...skills].sort(), collectInsights(entries).skills.map((s) => s.name).sort(), dir);
  }
  const notes = (success) =>
    collectTranscriptFacts(
      parseCopilotTranscript(
        jsonl(
          start('/work/demo'),
          ev('user.message', { content: 'Wrap up' }),
          ask('s', 'skill', { skill: 'handoff' }),
          done('s', success ? {} : { success: false, error: { message: 'not found' } }),
          ask('p', 'apply_patch', patch('*** Add File: notes/today.md', '+x')),
          done('p'),
        ),
      ),
      '/work/demo',
    ).handoffNotes;
  assert.deepEqual(notes(true), ['/work/demo/notes/today.md']);
  assert.deepEqual(notes(false), []);
});

// SA-768: the handoff names the files Session details does, and only those that were changed.
test('VS Code Chat: files come from the links in its messages, whole, and only those of edits that ran', () => {
  const entries = parseChatTranscript(fixture('vscode-chat-files', 'session.jsonl'));
  const cwd = 'c:/My Project';
  const deep = cwd + '/' + 'a folder with a long name/'.repeat(6) + 'deep file.ts';
  const all = ['src/new file.ts', 'src/a.ts', 'src/b (1).ts', 'src/c.ts'].map((f) => cwd + '/' + f).concat(deep, cwd + '/plot 1.ipynb');
  assert.ok(deep.length > 140, 'longer than the row shows');
  assert.deepEqual(collectInsights(entries).changed.map((f) => f.path), all);
  const facts = collectTranscriptFacts(entries, cwd);
  assert.deepEqual([...facts.modified].sort(), [...all].sort());
  const read = [cwd + '/only read.md', cwd + '/skills/notes/SKILL.md'];
  assert.deepEqual(facts.read, read);
  assert.deepEqual(collectInsights(entries).read.map((f) => f.path), read);
  assert.deepEqual([...changesByFile(entries).keys()], all);

  const results = entries[1].parts.filter((p) => p.kind === 'tool_use' && p.result.isError).map((p) => [p.result.declined, p.result.text]);
  const declined = [true, 'This tool call, or the use of its result, was not allowed.'];
  assert.deepEqual(results, [declined, declined, [undefined, 'The text to replace was not found.']]);
  if (process.platform === 'win32') {
    const text = buildHandoff({ id: 's', source: 'vscode-chat', filePath: '/l/s.jsonl', title: 'Tidy' }, facts, cwd, undefined, 'claude');
    assert.match(text, /\n- src\\new file\.ts\n/);
    assert.doesNotMatch(text, /outside the project|denied|skipped|failed\.ts|remote/);
  }
});

test('VS Code Chat: a network path, an older denied call, and links that cannot be read', () => {
  const parts = (...response) =>
    parseChatTranscript(JSON.stringify({ kind: 0, v: { requests: [{ message: { text: 'Go' }, response: response.map((r) => ({ kind: 'toolInvocationSerialized', isComplete: true, ...r })) }] } }));
  const edit = (value, more) => ({ toolId: 'copilot_replaceString', pastTenseMessage: { value }, ...more });
  assert.deepEqual(both(parts(edit('Edited [](file://server/share/My%20Files/a.ts#1-20)'))), [['//server/share/My Files/a.ts'], ['//server/share/My Files/a.ts']]);
  assert.deepEqual(both(parts(edit('Edited [](file:///w/a.ts)', { isConfirmed: false }), edit('Edited [](file:///w/%E0%A4%A)'), edit('Edited [](https://example.com/a.ts)'), edit('Edited'))), [[], []]);
  assert.deepEqual(both(parts({ toolId: 'copilot_createFile', toolSpecificData: { filePath: '/c:/repo/a.ts' } })), [['c:/repo/a.ts'], ['c:/repo/a.ts']]);
});

test("Copilot CLI: a view, a file changed only on GitHub and a failed call are no changed files", () => {
  const entries = parseCopilotTranscript(
    jsonl(
      start('/work/demo'),
      ask('a', 'str_replace_editor', { command: 'view', path: '/work/demo/viewed.ts' }),
      done('a'),
      ask('b', 'str_replace_editor', { command: 'str_replace', path: '/work/demo/my notes.ts' }),
      done('b'),
      ask('c', 'github-mcp-server-create_or_update_file', { owner: 'octo', repo: 'demo', path: 'docs/remote.md' }),
      done('c'),
      ask('d', 'create', { path: '/work/demo/refused.ts' }),
      done('d', { success: false, error: { message: 'Denied' } }),
      ask('e', 'view', { path: '/work/demo/missing.ts' }),
      done('e', { success: false, error: { message: 'Not found' } }),
    ),
  );
  assert.deepEqual(both(entries, '/work/demo'), [['/work/demo/my notes.ts'], ['/work/demo/my notes.ts']]);
  assert.deepEqual(collectTranscriptFacts(entries, '/work/demo').read, ['/work/demo/viewed.ts']);
  assert.deepEqual(collectInsights(entries).read.map((f) => f.path), ['/work/demo/viewed.ts']);
});

test('Claude Code: a path with a space, a read and a connector that changes a file on GitHub, in both lists', () => {
  const call = (id, name, input) => ({ type: 'assistant', message: { id, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const back = (id) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
  const log = jsonl(
    { type: 'user', message: { role: 'user', content: 'Go' } },
    call('a', 'Edit', { file_path: 'C:\\My Project\\a b.ts', old_string: 'x', new_string: 'y' }),
    back('a'),
    call('b', 'Read', { file_path: 'C:\\My Project\\c d.ts' }),
    back('b'),
    call('c', 'mcp__github__create_or_update_file', { path: 'docs/remote.md' }),
    back('c'),
  );
  const facts = collectHandoffFacts(log);
  const ins = collectInsights(parseTranscript(log));
  assert.deepEqual([facts.modified, facts.read], [['C:\\My Project\\a b.ts'], ['C:\\My Project\\c d.ts']]);
  assert.deepEqual([ins.changed.map((f) => f.path), ins.read.map((f) => f.path)], [facts.modified, facts.read]);
});
