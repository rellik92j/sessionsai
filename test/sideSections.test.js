// Session details' Subagents section (SA-286): running subagents go first under their own sub-heading, so none is
// behind "Show N more" however long the session, and the other sections are drawn as before.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');

/** out/transcriptPanel.js, loaded against a stand-in for the vscode module that it only needs at load time. */
function loadPanel() {
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  try {
    return require(path.join(__dirname, '..', 'out', 'transcriptPanel.js'));
  } finally {
    Module._load = originalLoad;
  }
}
const { renderSideSections } = loadPanel();

const insights = (over) => ({
  changed: [],
  read: [],
  commits: [],
  unresolvedCommits: [],
  pullRequests: [],
  todos: [],
  skills: [],
  commands: [],
  subagents: [],
  web: [],
  mcpServers: [],
  tools: [],
  prompts: [],
  failedTools: 0,
  ...over,
});
const agentId = (n) => `a${String(n).padStart(16, '0')}`;
/** The tool_use id of the Agent call that started the `n`th subagent. */
const callId = (n) => `toolu_call${String(n).padStart(4, '0')}`;
/** `n` subagents in the order they started, each with a run log read. */
const subagents = (n) => Array.from({ length: n }, (_, i) => ({ type: 'Explore', description: `Task ${i + 1}`, callId: callId(i + 1), agentId: agentId(i + 1) }));
const progress = (running) =>
  new Map(
    Array.from({ length: 12 }, (_, i) => [
      agentId(i + 1),
      { inputTokens: 1000, outputTokens: 10, latestTokens: 0, toolUses: 1, finished: !running.includes(i + 1), running: running.includes(i + 1), step: 'Read a.ts' },
    ]),
  );
const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
/** The rows of `html` as [description, hidden]. */
const rows = (html) => [...html.matchAll(/<li( hidden data-extra)?[^>]*>[\s\S]*?<span class="side-main">([^<]*)<\/span>/g)].map((m) => [m[2], !!m[1]]);
/** Each row's tag, by its description. */
const tags = (html) => Object.fromEntries([...html.matchAll(/<span class="side-main">([^<]*)<\/span>(?:<span class="side-tag [^>]*>([^<]*)<)?/g)].map((m) => [m[1], m[2] ?? '']));
/** A group's rows by its key ('running' or 'done'). */
const group = (html, key) => {
  const m = new RegExp(`<div class="side-group" role="group" aria-labelledby="side-agents-${key}"><div class="side-group-head" id="side-agents-${key}">(\\w+)<span>(\\d+)</span></div><ul class="side-list">([\\s\\S]*?)</ul></div>`).exec(html);
  return m && { label: m[1], count: Number(m[2]), rows: rows(m[3]) };
};

test('Subagents: with 12 and rows 5 and 11 running, both show first under Running, and Done shows the rest of 8', () => {
  const html = agentsOf(renderSideSections(insights({ subagents: subagents(12) }), '', progress([5, 11])));
  assert.match(html, /<span class="side-count">12<\/span>/, 'the heading counts all of them');
  const running = group(html, 'running');
  assert.deepEqual(running, { label: 'Running', count: 2, rows: [['Task 5', false], ['Task 11', false]] });
  const done = group(html, 'done');
  assert.equal(done.label, 'Done');
  assert.equal(done.count, 10);
  // Log order kept; 8 rows shown in all, so 6 of Done, then the 4 others behind Show more.
  assert.deepEqual(done.rows, [
    ['Task 1', false],
    ['Task 2', false],
    ['Task 3', false],
    ['Task 4', false],
    ['Task 6', false],
    ['Task 7', false],
    ['Task 8', true],
    ['Task 9', true],
    ['Task 10', true],
    ['Task 12', true],
  ]);
  assert.match(html, /<button class="side-more" data-more>Show 4 more<\/button>/);
  assert.match(html, /class="side-row subagent-row running" data-cmd="openSubagent" data-arg="a0000000000000011"/);
});

test('Subagents: a running row is shown even when more run than the section shows rows', () => {
  const running = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const html = agentsOf(renderSideSections(insights({ subagents: subagents(12) }), '', progress(running)));
  assert.equal(group(html, 'running').rows.filter(([, hidden]) => !hidden).length, 10);
  assert.deepEqual(group(html, 'done').rows, [['Task 11', true], ['Task 12', true]]);
  assert.match(html, /Show 2 more/);
});

test('Subagents: with none running, the list is one list in log order, as before, with no sub-headings', () => {
  const html = agentsOf(renderSideSections(insights({ subagents: subagents(12) }), '', progress([])));
  assert.doesNotMatch(html, /side-group/);
  assert.deepEqual(
    rows(html),
    subagents(12).map((a, i) => [a.description, i >= 8]),
  );
  assert.match(html, /Show 4 more/);
  // Not live: no progress at all, the same.
  const plain = agentsOf(renderSideSections(insights({ subagents: subagents(12) }), ''));
  assert.doesNotMatch(plain, /side-group/);
  assert.equal(rows(plain).filter(([, hidden]) => hidden).length, 4);
});

test('Subagents: all running gives only the Running group, with no Show more', () => {
  const html = agentsOf(renderSideSections(insights({ subagents: subagents(3) }), '', progress([1, 2, 3])));
  assert.equal(group(html, 'running').count, 3);
  assert.equal(group(html, 'done'), null);
  assert.doesNotMatch(html, /data-more/);
});

test('Session details: the other sections are drawn the same whether or not a subagent runs', () => {
  const ins = insights({
    subagents: subagents(12),
    commands: Array.from({ length: 10 }, (_, i) => ({ name: `/cmd${i}`, count: 1 })),
    web: Array.from({ length: 9 }, (_, i) => ({ kind: 'search', text: `query ${i}` })),
  });
  const others = (html) => html.replace(agentsOf(html), '');
  const idle = renderSideSections(ins, '', progress([]));
  const busy = renderSideSections(ins, '', progress([11]));
  assert.equal(others(busy), others(idle));
  assert.doesNotMatch(others(busy), /side-group/);
  assert.match(others(busy), /Show 2 more/);
  assert.match(others(busy), /Show 1 more/);
});

// The To-dos section (SA-290): the to-do in progress goes first under its own sub-heading, as running subagents do.
const todosOf = (html) => /<details class="side-section" data-section="todos"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
/** `n` to-dos in the order Claude wrote them, the first `done` done and the ones at `active` (1-based) in progress. */
const todos = (n, done, active = []) =>
  Array.from({ length: n }, (_, i) => ({ text: `Step ${i + 1}`, status: active.includes(i + 1) ? 'active' : i < done ? 'done' : 'pending' }));
const todoGroup = (html, key) => {
  const m = new RegExp(`<div class="side-group" role="group" aria-labelledby="side-todos-${key}"><div class="side-group-head" id="side-todos-${key}">([\\w ]+)<span>(\\d+)</span></div><ul class="side-list">([\\s\\S]*?)</ul></div>`).exec(html);
  return m && { label: m[1], count: Number(m[2]), rows: rows(m[3]) };
};

test('To-dos: with 12 and the 10th in progress, it shows first under In progress, and Others shows the rest of 8', () => {
  const html = todosOf(renderSideSections(insights({ todos: todos(12, 9, [10]) }), ''));
  assert.match(html, /<span class="side-count">12<\/span>/, 'the heading counts all of them');
  assert.match(html, /To-dos <span class="side-progress">9 of 12 done<\/span>/);
  assert.deepEqual(todoGroup(html, 'active'), { label: 'In progress', count: 1, rows: [['Step 10', false]] });
  assert.match(html, /<div class="side-row static todo active"><i class="codicon codicon-circle-large-filled" title="In progress"><\/i><span class="side-main">Step 10<\/span>/);
  const others = todoGroup(html, 'others');
  assert.equal(others.label, 'Others');
  assert.equal(others.count, 11);
  // Written order kept; 8 rows shown in all, so 7 of Others, then the 4 others behind Show more.
  assert.deepEqual(
    others.rows,
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12].map((n, i) => [`Step ${n}`, i >= 7]),
  );
  assert.match(html, /<button class="side-more" data-more>Show 4 more<\/button>/);
});

test('To-dos: with none in progress, the section is drawn exactly as before', () => {
  const icons = { done: 'pass-filled', active: 'circle-large-filled', pending: 'circle-large-outline' };
  const labels = { done: 'Done', active: 'In progress', pending: 'Not started' };
  for (const list of [todos(12, 12), todos(12, 5), todos(3, 1)]) {
    const html = todosOf(renderSideSections(insights({ todos: list }), ''));
    const before = `<details class="side-section" data-section="todos" open>
      <summary><i class="codicon codicon-checklist"></i><span>To-dos <span class="side-progress">${list.filter((t) => t.status === 'done').length} of ${list.length} done</span></span><span class="side-count">${list.length}</span></summary>
      <ul class="side-list">${list.map((t, i) => `<li${i < 8 ? '' : ' hidden data-extra'} data-hold="text:1:${t.text}"><div class="side-row static todo ${t.status}"><i class="codicon codicon-${icons[t.status]}" title="${labels[t.status]}"></i><span class="side-main">${t.text}</span></div></li>`).join('')}</ul>
      ${list.length > 8 ? `<button class="side-more" data-more>Show ${list.length - 8} more</button>` : ''}
    </details>`;
    assert.equal(html, before);
  }
});

test('To-dos: the other sections are drawn the same whether or not a to-do is in progress', () => {
  const base = {
    subagents: subagents(12),
    commands: Array.from({ length: 10 }, (_, i) => ({ name: `/cmd${i}`, count: 1 })),
  };
  const others = (html) => html.replace(todosOf(html), '');
  const idle = renderSideSections(insights({ ...base, todos: todos(12, 9) }), '', progress([]));
  const busy = renderSideSections(insights({ ...base, todos: todos(12, 9, [10]) }), '', progress([]));
  assert.equal(others(busy), others(idle));
  assert.doesNotMatch(others(busy), /side-group/);
});

// Holding a section still under the pointer (SA-299): transcript.js finds each held row in the redraw by its
// `data-hold` key, so a row's key must be the same in both draws whatever changed about it in between.
/**
 * What the webview's hold does with two draws of a section: each row held in `before` is swapped for the row with the
 * same key in `after`, and a row of `after` no held row matched is added at the end. Returns the rows' text in the
 * held order, so a row found twice or not at all shows.
 */
const holdRows = (before, after) => {
  const keyed = (html) => [...html.matchAll(/<li[^>]*? data-hold="([^"]*)"[^>]*>[\s\S]*?<span class="side-main">([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]);
  const fresh = new Map(keyed(after));
  const out = [];
  for (const [key] of keyed(before)) {
    if (fresh.has(key)) out.push(fresh.get(key));
    fresh.delete(key);
  }
  return [...out, ...fresh.values()];
};

test('Subagents: a row keeps its hold key when its run id arrives, so a held section shows it once', () => {
  // The 11th has started, but its run log has not been read: no id, so a static row in a flat list.
  const list = subagents(11);
  const before = agentsOf(renderSideSections(insights({ subagents: [...list.slice(0, 10), { type: 'Explore', description: 'Task 11', callId: callId(11) }] }), '', progress([])));
  assert.match(before, /<li hidden data-extra data-hold="call:toolu_call0011"><div class="side-row subagent-row static">/);
  // Its log is read: it has an id, is running, and goes first under Running.
  const after = agentsOf(renderSideSections(insights({ subagents: list }), '', progress([11])));
  assert.equal(group(after, 'running').rows[0][0], 'Task 11');
  assert.match(after, /<li data-hold="call:toolu_call0011"><button class="side-row subagent-row running" data-cmd="openSubagent" data-arg="a0000000000000011"/);
  const held = holdRows(before, after);
  assert.deepEqual(held, list.map((a) => a.description), 'each subagent once, in the place it was');
});

test('To-dos: two with the same text keep their keys in the order written, whichever group each is in', () => {
  const list = (active) => [
    { text: 'Run the tests', status: 'done' },
    { text: 'Fix the parser', status: 'done' },
    { text: 'Run the tests', status: active ? 'active' : 'pending' },
  ];
  const idle = todosOf(renderSideSections(insights({ todos: list(false) }), ''));
  const busy = todosOf(renderSideSections(insights({ todos: list(true) }), ''));
  // The second "Run the tests" is drawn first, under In progress, and is still the second.
  assert.match(busy, /aria-labelledby="side-todos-active">[\s\S]*?<li data-hold="text:2:Run the tests"><div class="side-row static todo active">/);
  assert.match(busy, /aria-labelledby="side-todos-others">[\s\S]*?<li data-hold="text:1:Run the tests"><div class="side-row static todo done">/);
  // Held while it starts (or once it is back in one list): each key names the same to-do in both draws, so a held
  // row is swapped for itself, the done one stays done, and the two never trade places.
  const statuses = (html) => [...html.matchAll(/data-hold="([^"]*)"><div class="side-row static todo (\w+)"/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(statuses(idle), [['text:1:Run the tests', 'done'], ['text:1:Fix the parser', 'done'], ['text:2:Run the tests', 'pending']]);
  assert.deepEqual(statuses(busy), [['text:2:Run the tests', 'active'], ['text:1:Run the tests', 'done'], ['text:1:Fix the parser', 'done']]);
});

test('Held sections: every row of Subagents and To-dos has a hold key, unique in its section', () => {
  const ins = insights({ subagents: subagents(12), todos: [...todos(12, 9, [10]), { text: 'Step 1', status: 'pending' }] });
  const html = renderSideSections(ins, '', progress([5]));
  for (const [section, n] of [[agentsOf(html), 12], [todosOf(html), 13]]) {
    const lis = [...section.matchAll(/<li[^>]*>/g)].map((m) => m[0]);
    assert.equal(lis.length, n);
    const keys = lis.map((li) => /data-hold="([^"]*)"/.exec(li)?.[1]);
    assert.ok(keys.every((k) => k !== undefined), `a row with no key: ${lis.find((li) => !li.includes('data-hold'))}`);
    assert.equal(new Set(keys).size, n, 'keys repeat');
  }
});

// The rows' hold keys as the log gives them: parsed and collected the way the panel does.
const { parseTranscript } = require('../out/sessionParser');
const { collectInsights } = require('../out/insights');
const fromLog = (records) => collectInsights(parseTranscript(records.map((r) => JSON.stringify(r)).join('\n') + '\n'));
/** [hold key, row text] for each row of a section, in the order drawn. */
const holdKeys = (section) => [...section.matchAll(/<li[^>]*? data-hold="([^"]*)"[^>]*>[\s\S]*?<span class="side-main">([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]);

test('Subagents: in a forked log, an Agent call placed ahead of a held row leaves every row its key', () => {
  // Two Claude Code processes write one session. A asks, starts a subagent; B asks, starts one; then A's second
  // Agent call lands, parented on A's turn, so the parser puts it under A's prompt, ahead of B's.
  const prompt = (uuid, parentUuid, content) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content } });
  const agent = (uuid, parentUuid, id, description) => ({
    type: 'assistant',
    uuid,
    parentUuid,
    message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: 'Explore', description } }] },
  });
  const result = (uuid, parentUuid, id) => ({ type: 'user', uuid, parentUuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } });
  const log = [
    prompt('u-a', null, 'Question A'),
    agent('c-a1', 'u-a', 'toolu_fa1', 'A first'),
    result('r-a1', 'c-a1', 'toolu_fa1'),
    prompt('u-b', 'r-a1', 'Question B'),
    agent('c-b1', 'u-b', 'toolu_fb1', 'B agent'),
    result('r-b1', 'c-b1', 'toolu_fb1'),
  ];
  const forked = [...log, agent('c-a2', 'r-a1', 'toolu_fa2', 'A late')];
  const before = fromLog(log);
  const after = fromLog(forked);
  assert.deepEqual(before.subagents.map((a) => a.description), ['A first', 'B agent']);
  assert.deepEqual(after.subagents.map((a) => a.description), ['A first', 'A late', 'B agent'], 'the late call is placed under its own prompt');
  const keysBefore = new Map(holdKeys(agentsOf(renderSideSections(before, ''))));
  const keysAfter = new Map(holdKeys(agentsOf(renderSideSections(after, ''))));
  for (const [key, text] of keysBefore) {
    assert.equal(keysAfter.get(key), text, `the row held as ${key} is still ${text}`);
  }
  assert.equal(keysAfter.size, 3);
  const html = agentsOf(renderSideSections(after, ''));
  assert.deepEqual(holdRows(agentsOf(renderSideSections(before, '')), html), ['A first', 'B agent', 'A late'], 'held: each once, the new one at the end');
});

test('Subagents: a call with no tool_use id is held by its place in the order they started', () => {
  const html = agentsOf(renderSideSections(insights({ subagents: [{ type: 'Explore', description: 'No id' }, ...subagents(1)] }), ''));
  assert.deepEqual(holdKeys(html), [['order:0', 'No id'], [`call:${callId(1)}`, 'Task 1']]);
});

test('To-dos: one TaskCreate made keeps its key when TaskUpdate renames it, so a held section shows it once', () => {
  const call = (id, name, input) => ({ type: 'assistant', uuid: `c-${id}`, message: { id: `msg_${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id, content) => ({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const log = [
    { type: 'user', uuid: 'u-1', message: { role: 'user', content: 'Plan it' } },
    call('t1', 'TaskCreate', { subject: 'Write the parser' }),
    result('t1', 'Task #1 created successfully: Write the parser'),
    call('t2', 'TaskCreate', { subject: 'Run the tests' }),
    result('t2', 'Task #2 created successfully: Run the tests'),
  ];
  const renamed = [...log, call('t3', 'TaskUpdate', { taskId: '1', subject: 'Write the new parser', status: 'in_progress' }), result('t3', 'Updated task #1')];
  const before = todosOf(renderSideSections(fromLog(log), ''));
  const after = todosOf(renderSideSections(fromLog(renamed), ''));
  assert.deepEqual(holdKeys(before), [['task:t1', 'Write the parser'], ['task:t2', 'Run the tests']]);
  assert.deepEqual(holdKeys(after), [['task:t1', 'Write the new parser'], ['task:t2', 'Run the tests']]);
  assert.deepEqual(holdRows(before, after), ['Write the new parser', 'Run the tests'], 'each once, renamed in place');
});

test('To-dos: two TaskCreates made at once keep distinct keys whichever result lands first, and through a rename', () => {
  // A and B are created in one message; B's result lands first and takes #1, so A, still without a result, would be
  // guessed #1 too if a row were keyed by its task number.
  const both = {
    type: 'assistant',
    uuid: 'c-ab',
    message: {
      id: 'msg_ab',
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'toolu_a', name: 'TaskCreate', input: { subject: 'Write the parser' } },
        { type: 'tool_use', id: 'toolu_b', name: 'TaskCreate', input: { subject: 'Run the tests' } },
      ],
    },
  };
  const result = (id, content) => ({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const rename = { type: 'assistant', uuid: 'c-up', message: { id: 'msg_up', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_up', name: 'TaskUpdate', input: { taskId: '1', subject: 'Run all the tests', status: 'in_progress' } }] } };
  const stages = [
    [both],
    [both, result('toolu_b', 'Task #1 created successfully: Run the tests')],
    [both, result('toolu_b', 'Task #1 created successfully: Run the tests'), result('toolu_a', 'Task #2 created successfully: Write the parser')],
    [both, result('toolu_b', 'Task #1 created successfully: Run the tests'), result('toolu_a', 'Task #2 created successfully: Write the parser'), rename, result('toolu_up', 'Updated task #1')],
  ].map((records) => todosOf(renderSideSections(fromLog([{ type: 'user', uuid: 'u-1', message: { role: 'user', content: 'Plan it' } }, ...records]), '')));
  // Whatever the key's shape, no two rows share one at any stage.
  stages.forEach((html, i) => assert.equal(new Set(holdKeys(html).map(([k]) => k)).size, 2, `keys repeat at stage ${i}: ${JSON.stringify(holdKeys(html))}`));
  const expected = [
    [['task:toolu_a', 'Write the parser'], ['task:toolu_b', 'Run the tests']],
    [['task:toolu_a', 'Write the parser'], ['task:toolu_b', 'Run the tests']],
    [['task:toolu_a', 'Write the parser'], ['task:toolu_b', 'Run the tests']],
    // B is now in progress, so drawn first under In progress.
    [['task:toolu_b', 'Run all the tests'], ['task:toolu_a', 'Write the parser']],
  ];
  stages.forEach((html, i) => assert.deepEqual(holdKeys(html), expected[i], `stage ${i}`));
  // Held from the first draw through each later one: both to-dos once each, in the places they were held in.
  for (let i = 1; i < stages.length; i++) {
    const held = holdRows(stages[0], stages[i]);
    assert.deepEqual(held, [expected[i].find(([k]) => k === 'task:toolu_a')[1], expected[i].find(([k]) => k === 'task:toolu_b')[1]], `held through stage ${i}`);
  }
});

// ---------- By subagents (SA-773) ----------

const bySubagentsOf = (html) => /<details class="side-section" data-section="bySubagents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
const cwd = path.resolve('/repo');
const inRepo = (...p) => path.join(cwd, ...p);

test('By subagents: closed, with a count of the files and commits, each under its own heading', () => {
  const files = Array.from({ length: 300 }, (_, i) => ({ path: inRepo('src', `f${i}.ts`), logged: [inRepo('.claude', 'worktrees', 'w', 'src', `f${i}.ts`)] }));
  const bySubagents = { files, commits: [{ hash: '1a2b3c4', branch: 'fix', subject: 'Mend <it>' }], unresolvedCommits: ['Quiet one'] };
  const html = renderSideSections(insights({ bySubagents }), cwd);
  const section = bySubagentsOf(html);
  assert.match(section, /^<details class="side-section" data-section="bySubagents">/, 'closed');
  assert.match(section, /<span>By subagents<\/span><span class="side-count">302<\/span>/);
  assert.match(section, /id="side-bySubagents-files">Files changed<span>300<\/span>/);
  assert.match(section, /id="side-bySubagents-commits">Commits<span>2<\/span>/);
  assert.match(section, />Show 292 more</);
  assert.equal((section.match(/<li hidden data-extra/g) ?? []).length, 292);
  assert.match(section, /<span class="side-main">f0\.ts<\/span><span class="side-sub">src<\/span>/);
  assert.match(section, /changed in a worktree/);
  assert.match(section, /data-cmd="showCommit" data-arg="1a2b3c4"[^>]*><span class="side-main">Mend &lt;it&gt;<\/span>/);
  assert.match(section, /Quiet one<\/span><span class="side-sub">hash not recorded/);
  // The main thread's own lists stay without them.
  assert.doesNotMatch(html, /data-section="(changed|commits)"/);
});

test('By subagents: nothing when there is nothing, and one group when there are only files', () => {
  assert.equal(bySubagentsOf(renderSideSections(insights({}), cwd)), '');
  const files = [{ path: inRepo('src', 'a.ts'), logged: [inRepo('src', 'a.ts')] }];
  // A session that ran in a worktree itself shows the file from the project too.
  for (const folder of [cwd, inRepo('.claude', 'worktrees', 'w')]) {
    const section = bySubagentsOf(renderSideSections(insights({ bySubagents: { files, commits: [], unresolvedCommits: [] } }), folder));
    assert.match(section, /<span class="side-sub">src<\/span>/, folder);
    assert.doesNotMatch(section, />Commits<|worktree|Show \d+ more/);
  }
});

test('MCP servers: a name a log gives is drawn as plain text, whatever is in it', () => {
  const name = `<img src=x onerror="go()"> & 'co'`;
  const html = renderSideSections(insights({ mcpServers: [{ name, count: 2 }] }), '');
  const section = /<details class="side-section" data-section="mcp"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
  assert.match(section, /<span class="side-main">&lt;img src=x onerror=&quot;go\(\)&quot;&gt; &amp; &#39;co&#39;<\/span><span class="side-badge">×2<\/span>/);
  assert.doesNotMatch(section, /<img/);
});

test("a background agent that was cut off is tagged Unfinished, by its card's rule", () => {
  const states = [
    ['cut off', { unfinished: true }, { launch: 'cut-off' }, 'Unfinished'],
    ['cut off while it waited', { replied: true }, { launch: 'cut-off-waiting' }, 'Unfinished'],
    ['cut off after a reply', { replied: true }, { launch: 'cut-off' }, ''],
    ['its reply reached the session', {}, { launch: 'cut-off-waiting' }, ''],
    ['stopped', { unfinished: true }, { launch: 'cut-off', stopped: true }, 'Stopped'],
    ['stopped by its call', { stopped: true }, { launch: 'cut-off' }, ''],
    ['waiting', { replied: true }, { launch: 'waiting' }, ''],
    ['not known', { unfinished: true }, {}, ''],
    ['running', { unfinished: true }, { launch: 'running', running: true }, ''],
  ];
  const list = subagents(states.length).map((a, i) => ({ ...a, description: states[i][0], background: true, ...states[i][1] }));
  const read = progress([]);
  states.forEach(([, , p], i) => read.set(agentId(i + 1), { ...read.get(agentId(i + 1)), ...p }));
  const html = agentsOf(renderSideSections(insights({ subagents: list }), '', read));
  assert.deepEqual(tags(html), Object.fromEntries(states.map(([name, , , tag]) => [name, tag])));
  assert.match(html, /<span class="side-tag cut-off" title="It stopped with the Claude Code process that ran it\. [^"]*">Unfinished<\/span>/);
});
