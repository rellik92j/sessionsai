// A file whose every edit was denied or failed is no changed file, in the `file:` and `has:edits` filters and in a
// handoff, by the rule Session details has (SA-715).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseCopilotSession, parseCopilotTranscript } = require('../out/copilotCliParser');
const { collectHandoffFacts, collectTranscriptFacts } = require('../out/handoff');
const { collectInsights } = require('../out/insights');
const { evaluate, fieldsMatch, parseQuery } = require('../out/query');
const { parseSession, parseTranscript } = require('../out/sessionParser');

const fixture = (...p) => fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8');
const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const changedIn = (entries) => collectInsights(entries).changed.map((f) => f.path);

// ---------- Claude Code ----------

const DENIED = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file).";
const FAILED = '<tool_use_error>String to replace not found in file.</tool_use_error>';
let n = 0;
/** Records in a chain, each the child of the one before it. */
const chain = (...recs) => recs.map((r, i) => ({ uuid: `u${i}`, parentUuid: i ? `u${i - 1}` : null, isSidechain: false, timestamp: '2026-11-22T10:00:00.000Z', ...r }));
const user = (content) => ({ type: 'user', message: { role: 'user', content } });
const call = (id, name, input) => ({ type: 'assistant', message: { id: `m${++n}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const edit = (id, file) => call(id, 'Edit', { file_path: file, old_string: 'a', new_string: 'b' });
const result = (id, content = 'Updated.') => user([{ type: 'tool_result', tool_use_id: id, content, ...(content === 'Updated.' ? {} : { is_error: true }) }]);
const claude = (log) => parseSession(log, 'f', 'p', 'id');
/** The changed files as search, the handoff and Session details have them. */
const everywhere = (log) => ({ search: claude(log).changedFiles, handoff: collectHandoffFacts(log).modified, details: changedIn(parseTranscript(log)) });
const all = (...files) => ({ search: files, handoff: files, details: files });

test('Claude Code: denied and failed edits change no file; good and unanswered ones do', () => {
  const log = jsonl(
    ...chain(
      user('Tidy up'),
      edit('t1', '/w/denied.ts'),
      result('t1', DENIED),
      edit('t2', '/w/failed.ts'),
      result('t2', FAILED),
      call('t3', 'Write', { file_path: '/w/denied-twice.ts', content: 'x' }),
      result('t3', DENIED),
      edit('t4', '/w/denied-twice.ts'),
      result('t4', DENIED),
      call('t5', 'NotebookEdit', { notebook_path: '/w/failed.ipynb', new_source: 'x' }),
      result('t5', FAILED),
      edit('t6', '/w/good.ts'),
      result('t6'),
      edit('t7', '/w/running.ts'),
    ),
  );
  assert.deepEqual(everywhere(log), all('/w/good.ts', '/w/running.ts'));
});

test('Claude Code: a file with one edit that failed and one that worked counts, whichever came first', () => {
  const log = jsonl(
    ...chain(user('Go'), edit('t1', '/w/a.ts'), result('t1', FAILED), edit('t2', '/w/a.ts'), result('t2'), edit('t3', '/w/b.ts'), result('t3'), edit('t4', '/w/b.ts'), result('t4', DENIED)),
  );
  assert.deepEqual(everywhere(log), all('/w/a.ts', '/w/b.ts'));
});

test('Claude Code: an edit counts until its result comes, and results are matched by id, not by order', () => {
  const recs = chain(user('Go'), edit('t1', '/w/a.ts'), edit('t2', '/w/b.ts'), result('t2'), result('t1', DENIED));
  assert.deepEqual(everywhere(jsonl(...recs.slice(0, 3))), all('/w/a.ts', '/w/b.ts'));
  assert.deepEqual(everywhere(jsonl(...recs.slice(0, 4))), all('/w/a.ts', '/w/b.ts'));
  assert.deepEqual(everywhere(jsonl(...recs)), all('/w/b.ts'));
});

test('Claude Code: a call whose result is logged again without an error counts', () => {
  const log = jsonl(...chain(user('Go'), edit('t1', '/w/a.ts'), result('t1', 'Interrupted'), result('t1')));
  assert.deepEqual(claude(log).changedFiles, ['/w/a.ts']);
  assert.deepEqual(collectHandoffFacts(log).modified, ['/w/a.ts']);
});

test('Claude Code: a session with only denied edits is no match for has:edits and file:', () => {
  const s = claude(fixture('claude-code', 'user-denied.jsonl'));
  assert.deepEqual(s.changedFiles, []);
  const matches = (q) => fieldsMatch(parseQuery(q), s);
  assert.equal(matches('has:edits'), false);
  assert.equal(matches('-has:edits'), true);
  assert.equal(matches('file:index.md'), false);
  assert.equal(evaluate(parseQuery('index.md'), [s.searchText]), true, 'a search for the words still finds it');
});

test('Claude Code handoff: a file read whose edit was denied is a file read; a failed read is none', () => {
  const log = jsonl(
    ...chain(
      user('Go'),
      call('r1', 'Read', { file_path: '/w/a.ts' }),
      user([{ type: 'tool_result', tool_use_id: 'r1', content: '1\ta' }]),
      edit('t1', '/w/a.ts'),
      result('t1', DENIED),
      call('r2', 'Read', { file_path: '/w/missing.ts' }),
      result('r2', '<tool_use_error>File does not exist.</tool_use_error>'),
    ),
  );
  const facts = collectHandoffFacts(log);
  assert.deepEqual([facts.modified, facts.read], [[], ['/w/a.ts']]);
});

test('Claude Code handoff: the same rule for the turns a rewind took out', () => {
  const recs = chain(user('one'), user('two'), edit('t1', '/w/denied.ts'), result('t1', DENIED), edit('t2', '/w/good.ts'), result('t2'), edit('t3', '/w/running.ts'));
  const log = jsonl(...recs, { type: 'last-prompt', lastPrompt: 'two', rewound: true, cutUuid: 'u1', leafUuid: 'u0' }, { ...user('three'), uuid: 'v1', parentUuid: 'u0' });
  const facts = collectHandoffFacts(log);
  assert.equal(facts.previousPrompt, 'one', 'the turn is cut');
  assert.deepEqual(facts.modified, ['/w/good.ts', '/w/running.ts']);
  assert.deepEqual(claude(log).changedFiles, ['/w/good.ts', '/w/running.ts']);
});

// ---------- Copilot CLI ----------

const ev = (type, data) => ({ type, data, timestamp: '2026-11-21T10:00:00.000Z' });
const ask = (id, name, args) => ev('assistant.message', { content: '', toolRequests: [{ toolCallId: id, name, arguments: args }] });
const done = (id, more = {}) => ev('tool.execution_complete', { toolCallId: id, success: true, result: { content: 'Done.' }, ...more });
const denied = { success: false, error: { message: 'The user rejected this tool call.', code: 'denied' }, result: undefined };
const failed = { success: false, error: { message: 'No match found.', code: 'failure' }, result: undefined };
const copilot = (log) => parseCopilotSession(log, 'f', 'id').changedFiles;

test('Copilot CLI: search leaves out the files of failed and declined patches', () => {
  const files = copilot(fixture('copilot-cli-patches', 'events.jsonl'));
  assert.ok(files.includes('notes/no-edits-listed.md') && files.includes('notes/gone.md'));
  assert.deepEqual(files.filter((f) => /failed|declined/.test(f)), []);
});

test('Copilot CLI: denied, failed, mixed and unanswered edits', () => {
  const start = (id, name, args) => ev('tool.execution_start', { toolCallId: id, toolName: name, arguments: args });
  const recs = [
    ask('a', 'edit', { path: '/w/denied.ts' }),
    start('a', 'edit', { path: '/w/denied.ts' }),
    done('a', denied),
    ask('b', 'create', { path: '/w/mixed.ts' }),
    done('b', failed),
    ask('c', 'create', { path: '/w/mixed.ts' }),
    done('c'),
    start('d', 'edit', { path: '/w/late.ts' }),
    ask('e', 'edit', { path: '/w/running.ts' }),
  ];
  assert.deepEqual(copilot(jsonl(...recs)), ['/w/mixed.ts', '/w/late.ts', '/w/running.ts']);
  assert.deepEqual(copilot(jsonl(...recs, done('d', failed))), ['/w/mixed.ts', '/w/running.ts']);
  assert.deepEqual(copilot(jsonl(...recs, done('d'))), ['/w/mixed.ts', '/w/late.ts', '/w/running.ts']);
});

test('Copilot CLI: a patch that failed partway changed the files its result lists, and no other', () => {
  const patch = '*** Begin Patch\n*** Update File: one.ts\n@@\n-a\n+b\n*** Update File: two.ts\n@@\n-a\n+b\n*** End Patch\n';
  const log = jsonl(ev('session.start', { context: { cwd: '/w' } }), ask('p', 'apply_patch', patch), done('p', { ...failed, fileEdits: [{ path: '/w/one.ts', kind: 'edit' }] }));
  const entries = parseCopilotTranscript(log);
  assert.deepEqual(copilot(log), ['/w/one.ts']);
  assert.deepEqual(changedIn(entries), ['/w/one.ts']);
  assert.deepEqual(collectTranscriptFacts(entries, '/w').modified, ['/w/one.ts']);
});
