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
/** `n` subagents in the order they started, each with a run log read. */
const subagents = (n) => Array.from({ length: n }, (_, i) => ({ type: 'Explore', description: `Task ${i + 1}`, agentId: agentId(i + 1) }));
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
