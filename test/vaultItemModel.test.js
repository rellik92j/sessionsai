// SA-435: what the agent vault's item panel shows for one item. Items are synthetic; closed is the bundled rules.cjs
// `isClosed`, and descriptions and comments go through the panel's own markdown renderer.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildItemModel, panelTitle, parseItemKey, sameModel } = require('../out/vaultItemModel');
const { renderVaultMarkdown } = require('../out/markdown');

const rules = require(path.join(__dirname, '..', 'vendor', 'vault', 'rules.cjs'));

const item = (key, more = {}) => ({
  key,
  project: key.split('-')[0],
  type: 'task',
  summary: `Synthetic ${key}`,
  status: 'todo',
  priority: 'medium',
  labels: [],
  links: [],
  attachments: [],
  comments: [],
  dependsOn: [],
  cadence: 'none',
  description: '',
  ...more,
});

const noRelated = { children: [], backlinks: [], linked: {} };
const build = (it, more = {}) =>
  buildItemModel(it, { dependencies: [], dependents: [], related: noRelated, rules, render: renderVaultMarkdown, ...more });

test('ready is core\'s answer passed in, and false when left out (SA-438)', () => {
  assert.equal(build(item('SA-1'), { ready: true }).ready, true);
  assert.equal(build(item('SA-1')).ready, false);
});

test('the bundled rules.cjs isHandoff is the rule the panel uses: the trimmed first line of the trimmed body is exactly HANDOFF', () => {
  assert.equal(typeof rules.isHandoff, 'function', 'rules.cjs exports isHandoff');
  for (const body of ['HANDOFF\nState: x', '\n\n  HANDOFF\nState: x', 'HANDOFF   \nState: x', 'HANDOFF  \nState...', 'HANDOFF\r\nState: x', 'HANDOFF', '  HANDOFF  ']) {
    assert.equal(rules.isHandoff({ body }), true, JSON.stringify(body));
    assert.equal(build(item('SA-1', { comments: [{ author: 'a', at: 'x', body }] })).comments[0].handoff, true, JSON.stringify(body));
  }
  for (const body of ['HANDOFF:', 'HANDOFF: State', 'Handoff\nState', 'handoff', 'HANDOFF State: x', 'HANDOFF notes are in the PR', 'Note\nHANDOFF', '']) {
    assert.equal(rules.isHandoff({ body }), false, JSON.stringify(body));
    assert.equal(build(item('SA-1', { comments: [{ author: 'a', at: 'x', body }] })).comments[0].handoff, false, JSON.stringify(body));
  }
  // A comment with no body is read as an empty one, not a crash.
  assert.equal(build(item('SA-1', { comments: [{ author: 'a', at: 'x' }] })).comments[0].handoff, false);
});

test('the latest HANDOFF is pinned by its place in the list, older ones are marked, plain comments are not', () => {
  const comments = [
    { author: 'a', at: '2026-12-10T10:00:00.000Z', body: 'HANDOFF\nfirst' },
    { author: 'b', at: '2026-12-10T11:00:00.000Z', body: 'Just a note' },
    // Stored later, though its time is earlier: core picks by place, so this one is the latest.
    { author: 'c', at: '2026-12-09T09:00:00.000Z', body: 'HANDOFF\nsecond' },
    { author: 'd', at: '2026-12-10T12:00:00.000Z', body: 'After the handoff' },
  ];
  const m = build(item('SA-1', { comments }));
  assert.equal(m.pinned, 2);
  assert.deepEqual(m.comments.map((c) => c.handoff), [true, false, true, false]);
  assert.deepEqual(m.comments.map((c) => c.author), ['a', 'b', 'c', 'd']);
  assert.deepEqual(m.comments.map((c) => c.kind), ['handoff', undefined, 'handoff', undefined]);
  assert.equal(build(item('SA-1', { comments: [{ author: 'reviewer', at: 'x', body: 'REVIEW: approve\nAll met.' }] })).comments[0].kind, 'ready');
  // Comments keep their line breaks.
  assert.match(m.comments[2].html, /HANDOFF<br>\s*second/);
  assert.equal(build(item('SA-1', { comments: [comments[1]] })).pinned, null);
  assert.equal(build(item('SA-1')).pinned, null);
});

// SA-660: the protocol's template has no blank line between the last bullet and the line after it.
const htmlOf = (body) => build(item('SA-1', { comments: [{ author: 'a', at: 'x', body }] })).comments[0].html;
/** What is drawn inside the outermost lists, and what is left when they are taken out. */
const split = (html) => {
  const inside = [];
  let depth = 0;
  let outside = '';
  for (const part of html.split(/(<\/?(?:ul|ol)>)/)) {
    if (/^<[uo]l>/.test(part)) depth++;
    else if (/^<\/[uo]l>/.test(part)) depth--;
    else if (depth) inside.push(part);
    else outside += part;
  }
  return { inside: inside.join(''), outside };
};

test('a HANDOFF in the protocol\'s shape: each of its lines is outside the list, and the stored text is as it was', () => {
  // The last line's name since template 3 of the protocol, and the one that older vaults keep.
  for (const [name, eol] of [['Where the work is', '\n'], ['Where the work is', '\r\n'], ['Branch/PR', '\n'], ['Branch/PR', '\r\n']]) {
    const lines = ['Next step: rest', 'Open questions: none', `${name}: a-branch, PR #1`];
    const comment = { author: 'a', at: 'x', body: ['HANDOFF', 'State: made up', 'Done this session:', '- one', '- two', ...lines].join(eol) };
    const stored = comment.body;
    const { html } = build(item('SA-1', { comments: [comment] })).comments[0];
    assert.equal(comment.body, stored);
    assert.equal(
      html,
      `<p>HANDOFF<br>\nState: made up<br>\nDone this session:</p>\n<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n<p>Next step: rest<br>\nOpen questions: none<br>\n${name}: a-branch, PR #1</p>\n`,
    );
    // No text is lost: a blank line there draws the same.
    assert.equal(htmlOf(`HANDOFF\nDone this session:\n- one\n${lines.join('\n')}`), htmlOf(`HANDOFF\nDone this session:\n- one\n\n${lines.join('\n')}`));
  }
});

test('a HANDOFF\'s lines as agents write them end a list: more names, bold, no space, a note in brackets, any kind of list', () => {
  for (const line of [
    'State: x', 'Done this session: x', 'Next step:x', 'Next steps: x', 'Open question: x', 'Open questions (for the user): x', '**Next step:** x', '**Branch/PR**: x', 'Where the work is: x', '**Where the work is:** x',
    'Not verified: x', 'Not checked: x', 'Not run: x', 'Results: x', 'Tests: x', 'Plan usage: x',
  ]) {
    for (const list of ['- one', '* one', '1. one', '- one\n  - deeper', '- one\n  second line', '- one\nsecond line']) {
      const { inside, outside } = split(htmlOf(`HANDOFF\n${list}\n${line}`));
      assert.ok(/x<\/p>\s*$/.test(outside) && !/x/.test(inside), JSON.stringify([list, line, inside, outside]));
    }
  }
});

test('everything else in a HANDOFF, and every other comment, is drawn as before (SA-660)', () => {
  for (const text of [
    '- one\n  Next step: still the bullet, by its indent',
    '- one\ngoes on here',
    '- one\nNote: goes on here',
    '- one\nnext step: goes on here',
    '- one\nThe Next step: goes on here',
    '- one\nTests pass here: all of them',
    '```\n- one\nNext step: code\n```',
    '- one\n\n  ```\n  - two\n  Next step: code\n  ```',
    '    - one\n    Next step: code',
    '> - one\n> Next step: a quote',
    '> - one\nNext step: a quote',
    '- > one\nNext step: a quote',
    '1. one\n2. two\n   - deeper\n3. three',
    'State: one\nNext step: two',
    '- one\n\nNext step: apart already',
    '- <b>one</b> [a](javascript:x) https://example.com',
  ]) {
    assert.equal(htmlOf(`HANDOFF\n\n${text}`), renderVaultMarkdown(`HANDOFF\n\n${text}`, 'user'), text);
  }
  const plain = 'A note\n- one\nNext step: still in the bullet';
  assert.equal(htmlOf(plain), renderVaultMarkdown(plain, 'user'));
  assert.match(split(htmlOf(plain)).inside, /Next step/);
  // Raw HTML after such a line is text, as everywhere.
  assert.match(htmlOf('HANDOFF\n- one\nNext step: <img src=x>'), /<p>Next step: &lt;img src=x&gt;<\/p>/);
});

test('fields: only those the item has; the parent with its summary, or marked missing', () => {
  const bare = build(item('SA-1'));
  assert.deepEqual(Object.keys(bare.fields).sort(), ['labels', 'priority', 'status', 'type']);
  const parent = item('SA-9', { type: 'epic', summary: 'The epic', status: 'in_progress' });
  const full = build(
    item('SA-1', {
      assignee: 'ext-worker@x',
      category: 'ui',
      labels: ['plan-first'],
      reporter: 'user',
      parent: 'SA-9',
      startDate: '2026-12-01',
      dueDate: '2026-12-20',
      cadence: 'weekly',
      estimate: 3,
      created: '2026-12-01T00:00:00.000Z',
      updated: '2026-12-02T00:00:00.000Z',
    }),
    { parent },
  );
  assert.equal(full.fields.assignee, 'ext-worker@x');
  assert.deepEqual(full.fields.parent, { key: 'SA-9', summary: 'The epic', status: 'in_progress', type: 'epic' });
  assert.equal(full.fields.cadence, 'weekly');
  assert.equal(full.fields.estimate, 3);
  assert.deepEqual(build(item('SA-1', { parent: 'SA-77' })).fields.parent, { key: 'SA-77', missing: true });
});

test('dependencies are met by isClosed, a missing key is unmet; backlinks leave out dependents and children', () => {
  const done = item('SA-2', { status: 'done' });
  const open = item('SA-3', { status: 'in_progress' });
  const dependent = item('SA-4', { dependsOn: ['SA-1'] });
  const child = item('SA-5', { type: 'subtask', parent: 'SA-1' });
  const linker = item('SA-6', { links: [{ type: 'item', target: 'SA-1' }] });
  const m = build(item('SA-1', { dependsOn: ['SA-2', 'SA-3', 'SA-99'] }), {
    dependencies: [
      { key: 'SA-2', item: done },
      { key: 'SA-3', item: open },
      { key: 'SA-99', item: undefined },
    ],
    dependents: [dependent],
    related: { children: [child], backlinks: [dependent, linker], linked: {} },
  });
  assert.deepEqual(m.dependsOn.map((d) => [d.key, d.met, d.status ?? null, !!d.missing]), [
    ['SA-2', true, 'done', false],
    ['SA-3', false, 'in_progress', false],
    ['SA-99', false, null, true],
  ]);
  assert.deepEqual(m.dependents.map((r) => r.key), ['SA-4']);
  assert.deepEqual(m.children.map((r) => r.key), ['SA-5']);
  assert.deepEqual(m.backlinks.map((r) => r.key), ['SA-6']);
});

test('links keep their order; an item link carries its status, or null for no such item; attachments are named', () => {
  const m = build(
    item('SA-1', {
      links: [
        { type: 'url', target: 'https://example.com/x', label: 'PR #1' },
        { type: 'item', target: 'SA-2' },
        { type: 'item', target: 'SA-99' },
        { type: 'note', target: 'a note' },
      ],
      attachments: [{ path: 'attachments/SA-1/report.txt', bytes: 12 }, { path: 'C:/x/y.pdf', title: 'The PDF' }],
    }),
    { related: { children: [], backlinks: [], linked: { 'SA-2': 'blocked', 'SA-99': null } } },
  );
  assert.deepEqual(m.links, [
    { type: 'url', target: 'https://example.com/x', label: 'PR #1' },
    { type: 'item', target: 'SA-2', status: 'blocked' },
    { type: 'item', target: 'SA-99', status: null },
    { type: 'note', target: 'a note' },
  ]);
  assert.deepEqual(m.attachments, [
    { name: 'report.txt', path: 'attachments/SA-1/report.txt', bytes: 12 },
    { name: 'The PDF', path: 'C:/x/y.pdf' },
  ]);
});

test('the description renders markdown with raw HTML off and images as links', () => {
  const m = build(item('SA-1', { description: '## Head\n\n- one\n\n```js\nconst x = 1;\n```\n\n![shot](https://example.com/a.png)\n\n<script>x</script>' }));
  assert.match(m.descriptionHtml, /<h2>Head<\/h2>/);
  assert.match(m.descriptionHtml, /<li>one<\/li>/);
  assert.match(m.descriptionHtml, /class="code-block"/);
  assert.match(m.descriptionHtml, /<a href="https:\/\/example\.com\/a\.png"[^>]*class="md-image">.*shot<\/a>/);
  assert.doesNotMatch(m.descriptionHtml, /<img|<script>/);
  assert.equal(build(item('SA-1', { description: '  \n' })).descriptionHtml, '');
  // The editor starts from the markdown as stored (SA-436).
  assert.equal(m.descriptionSource, '## Head\n\n- one\n\n```js\nconst x = 1;\n```\n\n![shot](https://example.com/a.png)\n\n<script>x</script>');
  assert.equal(build(item('SA-1', { description: undefined })).descriptionSource, '');
  assert.equal(m.closed, false);
  assert.equal(build(item('SA-1', { status: 'disregard' })).closed, true);
});

test('sameModel, the title and the typed key', () => {
  assert.equal(sameModel(build(item('SA-1')), build(item('SA-1'))), true);
  assert.equal(sameModel(build(item('SA-1')), build(item('SA-1', { status: 'done' }))), false);
  assert.equal(panelTitle('SA-1', 'Short'), 'SA-1 Short');
  const long = panelTitle('SA-1', 'A summary long enough that the tab title must be cut');
  assert.equal(long.length, 40);
  assert.ok(long.endsWith('…'));
  assert.equal(parseItemKey(' demo-8 '), 'DEMO-8');
  assert.equal(parseItemKey('SA-'), undefined);
  assert.equal(parseItemKey('A-1'), undefined);
  assert.equal(parseItemKey('SA-1 x'), undefined);
});
