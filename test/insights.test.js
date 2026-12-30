const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSession, parseTranscript } = require('../out/sessionParser');
const { collectInsights, subagentWork } = require('../out/insights');
const { parseTranscriptAndTasks } = require('../out/transcripts');
const { parseCopilotSession, parseCopilotTranscript } = require('../out/copilotCliParser');
const { writeCustomTitle } = require('../out/sessionStore');

const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const user = (content) => ({ type: 'user', message: { role: 'user', content }, timestamp: '2026-10-01T10:00:00.000Z' });
const call = (id, name, input) => ({ type: 'assistant', message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, text, isError = false) => user([{ type: 'tool_result', tool_use_id: id, content: text, is_error: isError }]);

test('insights: files, commits, PRs, skills, commands, subagents, web, MCP, prompts', () => {
  const log = jsonl(
    user('<command-name>/start-change</command-name><command-args>add x</command-args>'),
    user('Add the thing'),
    call('t1', 'Read', { file_path: 'C:\\repo\\a.ts' }),
    result('t1', 'contents'),
    call('t2', 'Edit', { file_path: 'C:\\repo\\a.ts', old_string: 'a', new_string: 'b' }),
    result('t2', 'ok'),
    call('t3', 'Write', { file_path: 'C:\\repo\\new.ts', content: 'x'.repeat(10_000) }),
    result('t3', 'ok'),
    call('t4', 'Read', { file_path: 'C:\\repo\\b.ts' }),
    result('t4', 'contents'),
    call('t5', 'Bash', { command: 'git commit -m "Add the thing"' }),
    result('t5', '[add-x 1a2b3c4] Add the thing\n 2 files changed'),
    call('t6', 'Bash', { command: 'gh pr create --fill' }),
    result('t6', 'https://github.com/me/repo/pull/42\n'),
    call('t7', 'Skill', { skill: 'ship-change' }),
    result('t7', 'loaded'),
    call('t8', 'Agent', { description: 'Find callers', subagent_type: 'Explore', prompt: '…' }),
    result('t8', 'done'),
    call('t9', 'WebFetch', { url: 'https://example.com/doc', prompt: 'x' }),
    result('t9', 'page'),
    call('t10', 'mcp__claude_ai_Gmail__search_threads', { query: 'x' }),
    result('t10', 'boom', true),
    call('t11', 'Edit', { file_path: 'C:\\repo\\c.ts', old_string: 'a', new_string: 'b' }),
    result('t11', 'String not found', true),
    user('Now ship it'),
  );
  const ins = collectInsights(parseTranscript(log));
  assert.deepEqual(ins.changed.map((f) => [f.path, f.count, !!f.written]), [
    ['C:\\repo\\a.ts', 1, false],
    ['C:\\repo\\new.ts', 1, true],
  ]);
  // A read-then-edited file is only under changed; a failed edit doesn't count.
  assert.deepEqual(ins.read.map((f) => f.path), ['C:\\repo\\b.ts']);
  assert.deepEqual(ins.commits, [{ branch: 'add-x', hash: '1a2b3c4', subject: 'Add the thing' }]);
  assert.deepEqual(ins.pullRequests, ['https://github.com/me/repo/pull/42']);
  assert.deepEqual(ins.skills, [{ name: 'ship-change', count: 1 }]);
  assert.deepEqual(ins.commands, [{ name: '/start-change', count: 1 }]);
  assert.deepEqual(ins.subagents, [{ type: 'Explore', description: 'Find callers', callId: 't8' }]);
  assert.deepEqual(ins.web, [{ kind: 'fetch', text: 'https://example.com/doc' }]);
  assert.deepEqual(ins.mcpServers, [{ name: 'Gmail', count: 1 }]);
  assert.equal(ins.failedTools, 2);
  assert.deepEqual(ins.prompts.map((p) => p.text), ['/start-change add x', 'Add the thing', 'Now ship it']);
});

test('insights: every pr-link pull request, once each, with those only the transcript has', () => {
  const link = (n) => ({ type: 'pr-link', sessionId: 's', prNumber: n, prUrl: `https://github.com/me/repo/pull/${n}`, prRepository: 'me/repo', timestamp: '2026-10-01T10:00:00.000Z' });
  const log = jsonl(
    user('Ship them'),
    link(41),
    call('t1', 'Bash', { command: 'gh pr create --fill' }),
    result('t1', 'https://github.com/me/repo/pull/42\n'),
    link(42),
    link(41),
    { type: 'pr-link', prNumber: 9 },
    call('t2', 'Bash', { command: 'gh pr create --fill' }),
    result('t2', 'https://github.com/me/repo/pull/44\n'),
    link(43),
  );
  const { entries, pullRequests } = parseTranscriptAndTasks({ id: 's', filePath: 'x.jsonl', source: 'claude' }, log);
  assert.deepEqual(
    collectInsights(entries, pullRequests).pullRequests.map((u) => u.split('/').pop()),
    ['41', '42', '43', '44'],
  );
});

test('insights: a fork that leaves a turn out leaves its pull requests out too (SA-737)', () => {
  const link = (n) => ({ type: 'pr-link', sessionId: 's', prNumber: n, prUrl: `https://github.com/me/repo/pull/${n}` });
  const log = jsonl(user('Ship the first'), link(41), { ...user('Ship the next'), uuid: 'cut-here' }, link(42), link(41), { ...user('And more'), uuid: 'later' }, link(43));
  const listed = (until) => [...parseTranscriptAndTasks({ id: 's', filePath: 'x.jsonl', source: 'claude' }, log, [], until).pullRequests].map((u) => u.split('/').pop());
  assert.deepEqual(listed('cut-here'), ['41']);
  assert.deepEqual(listed('later'), ['41', '42']);
  assert.deepEqual(listed(undefined), ['41', '42', '43']);
});

test('insights: a Copilot CLI session lists every pull request the search counts', () => {
  const log = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-pull-requests', 'events.jsonl'), 'utf8');
  const { entries, pullRequests } = parseTranscriptAndTasks({ id: 's', filePath: 'x.jsonl', source: 'copilot-cli' }, log);
  // One whose address is only in the result's detailed text, and a subagent's; not a repeat or a failed call.
  assert.deepEqual(collectInsights(entries, pullRequests).pullRequests, ['https://github.com/example/demo/pull/11', 'https://github.com/example/demo/pull/12']);
  assert.equal(parseCopilotSession(log, 'f', 'x').prUrl, 'https://github.com/example/demo/pull/11');
  // A subagent's own view has only its own.
  const own = new Set();
  parseCopilotTranscript(log, { agentId: 'c0000774-0000-4000-8000-000000000001', pullRequests: own });
  assert.deepEqual([...own], ['https://github.com/example/demo/pull/12']);
});

test('insights: commits are only read from git commit output', () => {
  const log = jsonl(call('t1', 'Bash', { command: 'git log -1' }), result('t1', '[main 1a2b3c4] Not mine'));
  assert.deepEqual(collectInsights(parseTranscript(log)).commits, []);
});

test('writeCustomTitle appends a custom-title record that the parser picks up', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rename-'));
  const file = path.join(dir, 's.jsonl');
  // No trailing newline: the record must still land on its own line.
  fs.writeFileSync(file, JSON.stringify(user('Fix the login bug')) + '\n' + JSON.stringify({ type: 'ai-title', aiTitle: 'Login fix' }));
  await writeCustomTitle(file, 'sid', '  My   name ');
  const s = parseSession(fs.readFileSync(file, 'utf8'), file, 'p', 'sid');
  assert.equal(s.title, 'My name');
  assert.equal(s.titleSource, 'custom');
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 3);
  await assert.rejects(writeCustomTitle(file, 'sid', '   '));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('commitSubject reads -m and heredoc messages', () => {
  const { commitSubject } = require('../out/insights');
  assert.equal(commitSubject('git commit -m "Fix \\"quoted\\" bug"'), 'Fix "quoted" bug');
  assert.equal(commitSubject("git add . && git commit -q -m 'Single quoted'"), 'Single quoted');
  assert.equal(commitSubject("git commit -q -F - <<'EOF'\nBump to 0.2.7\n\nBody\nEOF"), 'Bump to 0.2.7');
  assert.equal(commitSubject('git commit'), undefined);
});

test('a quiet commit is left for the repository lookup', () => {
  const log = jsonl(call('t1', 'Bash', { command: "git commit -q -F - <<'EOF'\nQuiet one\nEOF" }), result('t1', ''));
  const ins = collectInsights(parseTranscript(log));
  assert.deepEqual(ins.commits, []);
  assert.deepEqual(ins.unresolvedCommits, ['Quiet one']);
});

const withUsage = (id, content, time, usage = { input_tokens: 1000, output_tokens: 500 }) => ({
  type: 'assistant',
  timestamp: time,
  message: { id, role: 'assistant', model: 'claude-opus-5-5', content, usage },
});

test('each prompt gets the cost and duration of its reply', () => {
  const log = jsonl(
    { ...user('first'), timestamp: '2026-10-01T10:00:00.000Z' },
    withUsage('a1', [{ type: 'text', text: 'one' }], '2026-10-01T10:00:05.000Z'),
    withUsage('a2', [{ type: 'text', text: 'two' }], '2026-10-01T10:02:00.000Z'),
    { ...user('second'), timestamp: '2026-10-01T10:05:00.000Z' },
    withUsage('a3', [{ type: 'text', text: 'three' }], '2026-10-01T10:05:30.000Z'),
    { ...user('third, unanswered'), timestamp: '2026-10-01T10:06:00.000Z' },
  );
  const [p1, p2, p3] = collectInsights(parseTranscript(log)).prompts;
  assert.equal(p1.turn.requests, 2);
  assert.equal(p1.turn.durationMs, 120_000);
  assert.equal(p1.turn.outputTokens, 1000);
  assert.ok(p1.turn.cost > 0 && Math.abs(p1.turn.cost - 2 * p2.turn.cost) < 1e-9);
  assert.equal(p2.turn.durationMs, 30_000);
  assert.equal(p3.turn, undefined);
});

test('todo list: TodoWrite replaces it, TaskCreate/TaskUpdate change one item', () => {
  const todos = (...recs) => collectInsights(parseTranscript(jsonl(...recs))).todos;
  const list = [
    { content: 'Write parser', status: 'completed', activeForm: 'Writing parser' },
    { content: 'Add tests', status: 'in_progress', activeForm: 'Adding tests' },
    { content: 'Ship', status: 'pending', activeForm: 'Shipping' },
  ];
  assert.deepEqual(todos(call('t1', 'TodoWrite', { todos: list }), result('t1', 'ok')), [
    { text: 'Write parser', status: 'done' },
    { text: 'Add tests', status: 'active' },
    { text: 'Ship', status: 'pending' },
  ]);
  assert.deepEqual(
    todos(
      call('c1', 'TaskCreate', { subject: 'Plan', description: 'x' }),
      result('c1', 'Task #1 created successfully: Plan'),
      call('c2', 'TaskCreate', { subject: 'Build', description: 'y' }),
      result('c2', 'Task #2 created successfully: Build'),
      call('u1', 'TaskUpdate', { taskId: '1', status: 'completed' }),
      result('u1', 'Updated task #1 status'),
      call('u2', 'TaskUpdate', { taskId: '2', status: 'in_progress' }),
      result('u2', 'Updated task #2 status'),
    ),
    [
      { text: 'Plan', status: 'done', createId: 'c1' },
      { text: 'Build', status: 'active', createId: 'c2' },
    ],
  );
  assert.deepEqual(todos(call('m1', 'update_todo', { todos: '- [x] One\n- [ ] Two' }), result('m1', 'ok')), [
    { text: 'One', status: 'done' },
    { text: 'Two', status: 'pending' },
  ]);
});

test('edits are kept per file and shown as a diff', () => {
  const { editsAsDiff } = require('../out/insights');
  const log = jsonl(call('t1', 'Edit', { file_path: 'C:\\repo\\a.ts', old_string: 'old line', new_string: 'new line' }), result('t1', 'ok'));
  const [file] = collectInsights(parseTranscript(log)).changed;
  assert.deepEqual(file.edits, [{ before: 'old line', after: 'new line' }]);
  assert.match(editsAsDiff(file), /@@ edit 1 of 1 @@\n-old line\n\+new line\n/);
});

test('parseSession records changed files, skills and successful commits for search filters', () => {
  const log = jsonl(
    user('go'),
    call('t1', 'Edit', { file_path: 'C:\\repo\\src\\auth.ts', old_string: 'a', new_string: 'b' }),
    call('t2', 'Read', { file_path: 'C:\\repo\\README.md' }),
    call('t3', 'Skill', { skill: 'ship-change' }),
    result('t3', 'Launching skill: ship-change'),
    call('t4', 'Bash', { command: 'git commit -q -m "x"' }),
    result('t4', ''),
    call('t5', 'Bash', { command: 'git commit -m "y"' }),
    result('t5', 'nothing to commit', true),
  );
  const s = parseSession(log, 'f', 'p', 'id');
  assert.deepEqual(s.changedFiles, ['C:\\repo\\src\\auth.ts']);
  assert.deepEqual(s.skills, ['ship-change']);
  assert.equal(s.commitCount, 1);
});

const typedSkillsLog = () => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'typed-skills.jsonl'), 'utf8');

test('parseSession counts a skill the user typed as /name, but not a built-in command', () => {
  const s = parseSession(typedSkillsLog(), 'f', 'p', 'id');
  // Typed /ship-change (then loaded again with the Skill tool: once), typed /plug:tool-skill, Skill-tool review-notes.
  // Not /model or /clear (no load), /init (its meta text is no skill load), /deploy-notes (a prompt came next), nor
  // the stray load no command came before.
  assert.deepEqual(s.skills, ['ship-change', 'plug:tool-skill', 'review-notes']);
  const { parseQuery, fieldsMatch } = require('../out/query');
  const ok = (q) => fieldsMatch(parseQuery(q), s);
  assert.ok(ok('skill:ship-change'));
  assert.ok(ok('skill:tool-skill'));
  assert.ok(!ok('-skill:ship'));
  for (const q of ['skill:clear', 'skill:model', 'skill:init', 'skill:deploy', 'skill:stray']) {
    assert.ok(!ok(q), q);
  }
});

test('a typed skill counts only when its load comes right after the command', () => {
  const cmd = (name) => user(`<command-message>${name}</command-message>\n<command-name>/${name}</command-name>`);
  const load = (name, extra = {}) => ({ ...user([{ type: 'text', text: `Base directory for this skill: C:\\repo\\.claude\\skills\\${name}\n\n# ${name}` }]), isMeta: true, ...extra });
  const skillsOf = (...recs) => parseSession(jsonl(...recs), 'f', 'p', 'id').skills;
  assert.deepEqual(skillsOf(cmd('a'), load('a')), ['a']);
  // A Skill-tool load carries its call's id: it is no typed skill.
  assert.deepEqual(skillsOf(cmd('a'), load('a', { sourceToolUseID: 'toolu_x' })), []);
  // A reply between the two: the command loaded nothing.
  assert.deepEqual(skillsOf(cmd('a'), { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }, load('a')), []);
  // Not meta: a prompt that happens to start with the same words.
  assert.deepEqual(skillsOf(cmd('a'), user('Base directory for this skill: x')), []);
});

test('the details panel lists typed skills with Skill-tool ones, and still lists every command', () => {
  const entries = parseTranscript(typedSkillsLog());
  assert.deepEqual(
    entries.filter((e) => e.typedSkill).map((e) => e.typedSkill),
    ['ship-change', 'plug:tool-skill'],
  );
  const ins = collectInsights(entries);
  const counts = Object.fromEntries(ins.skills.map((s) => [s.name, s.count]));
  assert.deepEqual(counts, { 'ship-change': 2, 'plug:tool-skill': 1, 'review-notes': 1 });
  // Claude Code logs the name a user types: no call is renamed (that is Copilot CLI's plugin skills).
  assert.ok(entries.flatMap((e) => e.parts).every((p) => p.skillName === undefined));
  assert.deepEqual(ins.commands.map((c) => c.name).sort(), ['/clear', '/deploy-notes', '/init', '/model', '/plug:tool-skill', '/ship-change']);
});

const failedSkillLog = () => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'failed-skill.jsonl'), 'utf8');

test('only a Skill call that loaded counts, in the details panel and for skill:', () => {
  // ship-change loads; no-such-skill is unknown; guarded-skill is refused by a hook; review-notes fails, then loads;
  // rejected-skill is turned down by the user; pending-skill has no result yet.
  const entries = parseTranscript(failedSkillLog());
  const declined = entries.flatMap((e) => e.parts).filter((p) => p.kind === 'tool_use' && p.result?.declined);
  assert.deepEqual(declined.map((p) => [p.args.skill, p.result.declinedBy]), [['guarded-skill', 'hook'], ['rejected-skill', 'user']]);
  const ins = collectInsights(entries);
  assert.deepEqual(ins.skills, [
    { name: 'ship-change', count: 1 },
    { name: 'review-notes', count: 1 },
  ]);
  const s = parseSession(failedSkillLog(), 'f', 'p', 'id');
  assert.deepEqual(s.skills, ['ship-change', 'review-notes']);
  const { parseQuery, fieldsMatch } = require('../out/query');
  const ok = (q) => fieldsMatch(parseQuery(q), s);
  assert.ok(ok('skill:ship-change'));
  assert.ok(ok('skill:review-notes'));
  for (const q of ['skill:no-such', 'skill:guarded', 'skill:rejected', 'skill:pending']) {
    assert.ok(!ok(q), q);
    assert.ok(ok(`-${q}`), `-${q}`);
  }
});

test('a Skill call with no id or no result is not counted', () => {
  const skillsOf = (...recs) => parseSession(jsonl(...recs), 'f', 'p', 'id').skills;
  const noId = { type: 'assistant', message: { id: 'm-x', role: 'assistant', content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'a' } }] } };
  assert.deepEqual(skillsOf(user('go'), noId), []);
  assert.deepEqual(skillsOf(user('go'), call('t1', 'Skill', { skill: 'a' })), []);
  assert.deepEqual(skillsOf(user('go'), call('t1', 'Skill', { skill: 'a' }), result('t1', 'Launching skill: a')), ['a']);
  assert.deepEqual(collectInsights(parseTranscript(jsonl(user('go'), call('t1', 'Skill', { skill: 'a' })))).skills, []);
});

test('file:, skill: and has: search filters', () => {
  const { parseQuery, fieldsMatch, isEmptyQuery } = require('../out/query');
  const s = { changedFiles: ['C:\\repo\\src\\Auth.ts'], skills: ['ship-change'], commitCount: 2 };
  const ok = (q) => fieldsMatch(parseQuery(q), s);
  assert.ok(ok('file:auth.ts'));
  assert.ok(ok('file:src/auth'));
  assert.ok(!ok('file:login.ts'));
  assert.ok(ok('skill:ship'));
  assert.ok(ok('has:commits'));
  assert.ok(!ok('has:pr'));
  assert.ok(ok('-has:pr'));
  assert.ok(ok('has:edits skill:ship file:auth'));
  assert.ok(!fieldsMatch(parseQuery('has:edits'), {}));
  // An unknown has: value is searched as text.
  assert.equal(parseQuery('has:wings').fields.length, 0);
  assert.equal(parseQuery('has:wings').clauses.length, 1);
  assert.ok(!isEmptyQuery(parseQuery('has:commits')));
});

// ---------- what subagents changed and committed (SA-773) ----------

const run = (agentId, minute, changed, more = {}) => ({
  agentId,
  timestamp: `2026-10-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
  ...more,
  work: { changed, made: [], quiet: [], ...more.work },
});
const inTree = (name, rel) => `C:\\repo\\.claude\\worktrees\\${name}\\${rel}`;

test('subagentWork: a file changed in several worktrees and in the project is one file, its last place first', () => {
  const work = subagentWork(
    [
      run('a2', 20, [inTree('two', 'src\\a.ts'), inTree('two', '.claude\\worktrees\\inner\\src\\b.ts')]),
      run('a1', 10, [inTree('one', 'src\\a.ts'), 'c:/repo/src/A.ts', 'D:\\notes\\x.md']),
      run('a3', 30, [inTree('one', 'src\\a.ts')]),
    ],
    [],
    's1',
  );
  assert.deepEqual(work.files, [
    { path: 'C:\\repo\\src\\a.ts', logged: [inTree('one', 'src\\a.ts'), inTree('two', 'src\\a.ts'), 'c:/repo/src/A.ts'] },
    { path: 'D:\\notes\\x.md', logged: ['D:\\notes\\x.md'] },
    { path: 'C:\\repo\\src\\b.ts', logged: [inTree('two', '.claude\\worktrees\\inner\\src\\b.ts')] },
  ]);
  assert.deepEqual([work.commits, work.unresolvedCommits], [[], []]);

  // Case matters away from a Windows drive, and a file right in worktrees/ is in no worktree.
  const paths = ['/r/.claude/worktrees/w/a.ts', '/r/A.ts', '/r/.claude/worktrees/notes.md'];
  assert.deepEqual(subagentWork([run('a1', 1, paths)], [], 's1').files.map((f) => f.path), ['/r/a.ts', '/r/A.ts', '/r/.claude/worktrees/notes.md']);
});

test('subagentWork: each commit once, a quiet one not beside the same one printed, nothing for no work or another session\'s', () => {
  const commit = { hash: '1a2b3c4', branch: 'fix', subject: 'Mend it' };
  const work = subagentWork([run('a1', 1, [], { work: { made: [commit], quiet: ['Test it', 'Test it'] } }), run('a2', 2, [], { work: { made: [{ ...commit }], quiet: ['Mend it'] } })], [], 's1');
  assert.deepEqual(work, { files: [], commits: [commit], unresolvedCommits: ['Test it'] });
  assert.equal(subagentWork([], [], 's1'), undefined);
  assert.equal(subagentWork([run('a1', 1, []), { agentId: 'a2' }, run('a3', 1, ['C:\\x.ts'], { sessionId: 's2' })], [], 's1'), undefined);
});

test('subagentWork: a run started in a rewound turn is left out with the runs it started', () => {
  const entries = parseTranscript(jsonl(user('Go'), call('t1', 'Agent', { prompt: 'x' }), result('t1', 'done')));
  const files = (...runs) => subagentWork(runs, entries, 's1')?.files.map((f) => f.path) ?? [];
  assert.deepEqual(files(run('a1', 1, ['/kept'], { toolUseId: 't1' }), run('a2', 2, ['/cut'], { toolUseId: 't9' })), ['/kept']);
  const nested = (parent) => run('a3', 3, ['/nested'], { toolUseId: 'in-its-parents-log', parent });
  assert.deepEqual(files(run('a1', 1, ['/kept'], { toolUseId: 't1' }), nested('a1')), ['/kept', '/nested']);
  assert.deepEqual(files(run('a2', 2, ['/cut'], { toolUseId: 't9' }), nested('a2')), []);
  // Nothing says which call started it, or its parent's log is gone.
  assert.deepEqual(files(run('a4', 1, ['/unknown'])), ['/unknown']);
  assert.deepEqual(files(nested('gone')), ['/nested']);
  // Two that name each other don't loop.
  assert.deepEqual(files(run('a5', 1, ['/x'], { parent: 'a6' }), run('a6', 2, ['/y'], { parent: 'a5' })), ['/x', '/y']);
});
