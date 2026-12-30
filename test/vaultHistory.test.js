// SA-520: an item's history of changes. The wording on hand-made commits, then the bundled core and real git on
// throwaway vaults: what is read, and what is said when there is nothing to read. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./helpers/gitAnswers');
const { fieldLabel, historyBehind, historyLimit, historyRow, readItemHistory, shorten } = require('../out/vaultHistory');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');
const { makeBigVault } = require('./helpers/bigVault');
const { addCommits, turnOnHistory } = require('./helpers/vaultHistory');
const { withFakeVscode } = require('./helpers/vaultVscode');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const RULES = path.join(EXT, BUNDLED_RULES_PATH);
const { VaultService } = require(HOST);
const ui = { panels: [], warnings: [] };
const { VaultItemPanels } = withFakeVscode(ui, () => require('../out/vaultItemPanel'));

const temps = [];
const hosts = [];
test.afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.dispose()));
});
test.after(() => {
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------- wording ----------

const AT = '2026-01-02T03:04:05+00:00';
const file = (more) => ({ kind: 'modified', path: 'items/SA-1.md', subject: 'item', key: 'SA-1', fields: [], bodyChanged: false, ...more });
const lines = (more, comments) => historyRow({ hash: 'abc', shortHash: 'abc', author: 'Synthetic Person', at: AT, subject: 'Update SA-1', files: [file(more)] }, comments).lines;
const field = (name, before, after, items) => lines({ fields: [{ field: name, before, after, items }] });

test('a field says its old and new value, in the words the panel uses', () => {
  assert.deepEqual(field('status', 'in_progress', 'in_review'), [{ field: 'Status', before: 'In progress', after: 'In review' }]);
  assert.deepEqual(field('priority', 'low', 'highest'), [{ field: 'Priority', before: 'Low', after: 'Highest' }]);
  assert.deepEqual(field('assignee', undefined, 'agent@work'), [{ field: 'Assignee', before: 'none', after: 'agent@work' }]);
  assert.deepEqual(field('assignee', 'agent@work', undefined), [{ field: 'Assignee', before: 'agent@work', after: 'none' }]);
  assert.deepEqual(field('status', 'constructor', 'a_new_one'), [{ field: 'Status', before: 'constructor', after: 'a_new_one' }]);
  for (const [name, label] of [['dueDate', 'Due date'], ['dependsOn', 'Depends on'], ['sync.jiraKey', 'Jira key'], ['aFieldNobodyKnows', 'A field nobody knows'], ['constructor', 'Constructor']]) {
    assert.equal(fieldLabel(name), label);
  }
});

test('a long value is cut, on one line', () => {
  const [line] = field('summary', 'Short', `First\nsecond ${'x'.repeat(500)}`);
  assert.equal(line.after.length, 160);
  assert.match(line.after, /^First second x+…$/);
  assert.equal(shorten('as it is'), 'as it is');
});

test('list entries that came and went are named one by one', () => {
  assert.deepEqual(field('labels', 'a, b', 'b, c', [{ op: 'removed', before: 'a' }, { op: 'added', after: 'c' }]), [{ text: 'Label removed: a' }, { text: 'Label added: c' }]);
  assert.deepEqual(field('links', '1', '1', [{ op: 'changed', before: 'x — u', after: 'y — u' }]), [{ field: 'Link changed', before: 'x — u', after: 'y — u' }]);
  // The first entries and the last one removed: named since todo-vault v0.16.0, a count alone before.
  assert.deepEqual(field('labels', undefined, 'a, b', [{ op: 'added', after: 'a' }, { op: 'added', after: 'b' }]), [{ text: 'Label added: a' }, { text: 'Label added: b' }]);
  assert.deepEqual(field('links', '1', undefined, [{ op: 'removed', before: 'x — u' }]), [{ text: 'Link removed: x — u' }]);
  assert.deepEqual(field('links', undefined, '2'), [{ text: '2 links added' }]);
  assert.deepEqual(field('attachments', '1', undefined), [{ text: '1 attachment removed' }]);
});

test('fields that core gives after a long list are said before it, and before the edited description', () => {
  const labels = { field: 'labels', after: 'many', items: Array.from({ length: 14 }, (_, i) => ({ op: 'added', after: `l${i}` })) };
  const got = lines({
    fields: [{ field: 'status', before: 'todo', after: 'done' }, labels, { field: 'assignee', after: 'agent@work' }, { field: 'dueDate', after: '2026-02-03' }],
    bodyChanged: true,
    body: { added: 1, removed: 0, lines: [] },
  });
  assert.deepEqual(got.slice(0, 5), [
    { field: 'Status', before: 'To do', after: 'Done' },
    { field: 'Assignee', before: 'none', after: 'agent@work' },
    { field: 'Due date', before: 'none', after: '2026-02-03' },
    { text: 'Description edited: 1 line added, 0 removed' },
    { text: 'Label added: l0' },
  ]);
  assert.deepEqual([got.length, got.at(-1)], [12, { text: '7 more changes' }]);
});

test('an edited description is said before the entries of a list, however many there are', () => {
  const labels = { field: 'labels', after: 'many', items: Array.from({ length: 14 }, (_, i) => ({ op: 'added', after: `l${i}` })) };
  const edited = { bodyChanged: true, body: { added: 2, removed: 1, lines: [] } };
  const said = { text: 'Description edited: 2 lines added, 1 removed' };
  const got = lines({ fields: [{ field: 'status', before: 'todo', after: 'done' }, labels], ...edited });
  assert.deepEqual(got.slice(0, 3), [{ field: 'Status', before: 'To do', after: 'Done' }, said, { text: 'Label added: l0' }]);
  assert.deepEqual([got.length, got.at(-1)], [12, { text: '5 more changes' }]);
  assert.deepEqual(lines({ fields: [{ field: 'status', before: 'todo', after: 'done' }], ...edited }).at(-1), said, 'with no list it stays last');
});

test("a comment's author is shown only when the item's own comments name one, never git's", () => {
  const comment = (author, body, at = '2026-01-02T03:04:05.900Z') => ({ author, body, at });
  const added = (comments) => field('comments', '1', '2', [{ op: 'added', after: 'Hello' }]).length && lines({ fields: [{ field: 'comments', before: '1', after: '2', items: [{ op: 'added', after: 'Hello' }] }] }, comments);
  assert.deepEqual(added([comment('reviewer', 'Hello')]), [{ text: 'Comment added by reviewer: Hello' }]);
  assert.deepEqual(added([]), [{ text: 'Comment added: Hello' }]);
  assert.deepEqual(added([comment('reviewer', 'Hello'), comment('other', 'Hello')]), [{ text: 'Comment added: Hello' }]);
  // The first comment as a count only, as core gave it up to v0.15.0.
  const first = (comments) => lines({ fields: [{ field: 'comments', after: '1' }] }, comments);
  assert.deepEqual(first([comment('reviewer', 'Hello'), comment('other', 'Later')]), [{ text: 'Comment added by reviewer: Hello' }]);
  assert.deepEqual(first([comment('reviewer', 'Hello', '2026-02-02T00:00:00.000Z')]), [{ text: '1 comment added' }]);
  assert.deepEqual(first([]), [{ text: '1 comment added' }]);
});

test('what happened to the file, its description, and a change with nothing to show are said', () => {
  assert.deepEqual(lines({ kind: 'added' }), [{ text: 'Created' }]);
  assert.deepEqual(lines({ kind: 'trashed' }), [{ text: 'Moved to the trash' }]);
  assert.deepEqual(lines({ kind: 'restored' }), [{ text: 'Restored from the trash' }]);
  assert.deepEqual(lines({ bodyChanged: true, body: { added: 1, removed: 0, lines: [] } }), [{ text: 'Description edited: 1 line added, 0 removed' }]);
  assert.deepEqual(lines({ bodyChanged: true, body: { added: 9, removed: 9, lines: [], truncated: true } }), [{ text: 'Description edited' }]);
  assert.deepEqual(lines({ bodyChanged: true, unparsed: 'partial' }), [{ text: 'Changed, but the change is too large to describe' }]);
  assert.deepEqual(lines({ unparsed: 'unparsable' }), [{ text: 'Changed, but the file could not be read as an item' }]);
  assert.deepEqual(lines({}), [{ text: 'Saved with no visible change' }]);
  const many = lines({ fields: Array.from({ length: 20 }, (_, i) => ({ field: `f${i}`, after: 'x' })) });
  assert.equal(many.length, 12);
  assert.deepEqual(many.at(-1), { text: '9 more changes' });
});

test('the limit a page asks for is a whole number of steps, up to the most core reads at once', () => {
  assert.deepEqual([undefined, 'x', NaN, 0, 25, 26, 101, 1e9].map(historyLimit), [25, 25, 25, 25, 25, 50, 100, 100]);
});

test('an item saved after its newest change is behind, within the second git keeps', () => {
  const history = (at) => ({ kind: 'entries', rows: [{ id: 'a', at, lines: [] }], more: false, capped: false });
  assert.equal(historyBehind({ updated: '2026-01-02T03:04:05.900Z' }, history(AT)), false);
  assert.equal(historyBehind({ updated: '2026-01-02T03:04:06.100Z' }, history(AT)), true);
  const inIt = Date.parse('2026-01-02T03:04:05.900Z');
  assert.equal(historyBehind({ updated: '2026-01-02T03:04:05.900Z' }, history(AT), inIt + 1000), true, 'its commit may still be on its way');
  assert.equal(historyBehind({ updated: '2026-01-02T03:04:04.900Z' }, history(AT), inIt), false);
  assert.equal(historyBehind({ updated: AT }, { kind: 'none', message: '' }), true);
  assert.equal(historyBehind({ updated: AT }, { kind: 'off', message: '' }), false);
});

// ---------- reading ----------

/** A host on `root`, held open. */
async function openHost(root) {
  const setup = { folder: root };
  const stat = (p) => fs.statSync(p, { throwIfNoEntry: false });
  setup.host = new AgentVaultHost({
    load: () => ({ host: require(HOST), rules: require(RULES) }),
    folder: () => setup.folder,
    probe: { isDirectory: (p) => !!stat(p)?.isDirectory(), isFile: (p) => !!stat(p)?.isFile() },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  hosts.push(setup.host);
  setup.hold = setup.host.acquire();
  assert.equal((await setup.host.whenSettled()).kind, 'open');
  return setup;
}

/** A vault with SA-1 and SA-2, with git history unless `git` is false. */
async function makeVault({ git = true } = {}) {
  first[git] ??= (async () => {
    const root = await makeBigVault([{ summary: 'First', status: 'todo' }, { summary: 'Second', status: 'todo' }]);
    temps.push(root);
    if (git) {
      await turnOnHistory(root);
    }
    return root;
  })();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-big-vault-'));
  temps.push(root);
  fs.cpSync(await first[git], root, { recursive: true });
  return root;
}
/** The two kinds of vault, each made once and then copied: turning on history starts Git over ten times. */
const first = {};

/** The same vault in a folder of a larger repository, committed there. Returns the vault's folder. */
async function makeNestedVault() {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-outer-repo-'));
  temps.push(outer);
  const git = (...args) => execFileSync('git', args, { cwd: outer, encoding: 'utf8' });
  git('init', '--quiet');
  git('config', 'user.name', 'Synthetic');
  git('config', 'user.email', 's@example.com');
  const inside = path.join(outer, 'vault');
  fs.cpSync(await makeVault({ git: false }), inside, { recursive: true });
  git('add', '.');
  git('commit', '--quiet', '-m', 'x');
  return inside;
}

const texts = (history) => history.rows.map((r) => r.lines.map((l) => l.text ?? `${l.field}: ${l.before} > ${l.after}`));

test("an item's real changes come newest first, with only its own", async () => {
  const { host } = await openHost(await makeVault());
  await host.transition('SA-1', 'in_progress');
  await host.updateItem('SA-2', { summary: 'Not this one' });
  await host.addComment('SA-1', 'A synthetic comment', 'reviewer');
  await host.updateItem('SA-1', { description: 'One\nTwo' });
  const history = await host.history('SA-1', 25);
  assert.equal(history.kind, 'entries');
  const [description, comment, status, created] = texts(history);
  assert.equal(history.rows.length, 4);
  assert.match(description[0], /^Description edited: 2 lines added, \d removed$/);
  assert.deepEqual(comment, ['Comment added by reviewer: A synthetic comment']);
  assert.equal(status[0], 'Status: To do > In progress');
  assert.deepEqual(created, ['Created']);
  assert.ok(!JSON.stringify(history).includes('Synthetic Person'), "git's author is not shown");
  assert.deepEqual([history.more, history.capped], [false, false]);
});

test('the first entries of a list, and the last ones removed, are named by the bundled core', async () => {
  const { host } = await openHost(await makeVault());
  const labels = Array.from({ length: 14 }, (_, i) => `l${i}`);
  await host.updateItem('SA-1', { labels, description: 'One\nTwo' });
  await host.updateItem('SA-1', { labels: [] });
  await host.service.addLink('SA-1', { type: 'url', target: 'https://example.com/a', label: 'A page' });
  const [link, removed, added] = texts(await host.history('SA-1', 25));
  assert.equal(link.length, 1, link.join());
  assert.match(link[0], /^Link added: .*https:\/\/example\.com\/a/);
  assert.equal(removed[0], 'Label removed: l0');
  assert.match(added[0], /^Description edited: 2 lines added/);
  assert.equal(added[1], 'Label added: l0');
  assert.match(added.at(-1), /^\d+ more changes$/);
});

test('a change far down an item of over 2,000 lines says what changed', async () => {
  const { host } = await openHost(await makeVault());
  const steps = Array.from({ length: 2500 }, (_, i) => `- a synthetic step, number ${i}`);
  await host.updateItem('SA-1', { description: steps.join('\n') });
  await host.updateItem('SA-1', { description: [...steps.slice(0, -1), '- another last step'].join('\n') });
  assert.deepEqual(texts(await host.history('SA-1', 25))[0], ['Description edited: 1 line added, 1 removed']);
});

test("older changes are the item's own however many other changes lie between, up to 100", async () => {
  const root = await makeVault();
  addCommits(root, 480, (i) => (i % 4 ? 2 : 1));
  const { host } = await openHost(root);
  const first = await host.history('SA-1', 25);
  const more = await host.history('SA-1', 50);
  assert.deepEqual([first.rows.length, first.more, more.rows.length, more.more], [25, true, 50, true]);
  assert.deepEqual(more.rows.slice(0, 25), first.rows);
  assert.deepEqual(texts(more).at(-1), ['Summary: Change 280 > Change 284']);
  const most = await host.history('SA-1', 100);
  assert.deepEqual([most.rows.length, most.more, most.capped], [100, false, true]);
});

test('a vault without git history, one its repository ignores, and an item with no changes each say so', async () => {
  const bare = await openHost(await makeVault({ git: false }));
  assert.deepEqual(await bare.host.history('SA-1', 25), { kind: 'off', message: 'This vault keeps no history: its folder is not in a Git repository.' });

  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-outer-repo-'));
  temps.push(outer);
  execFileSync('git', ['init', '--quiet'], { cwd: outer });
  const inside = path.join(outer, 'vault');
  fs.cpSync(await makeVault({ git: false }), inside, { recursive: true });
  const nested = await openHost(inside);
  assert.deepEqual(await nested.host.history('SA-1', 25), { kind: 'none', message: 'No changes to this item have been recorded yet.' });
  fs.writeFileSync(path.join(outer, '.gitignore'), 'vault/\n');
  execFileSync('git', ['add', '.gitignore'], { cwd: outer });
  execFileSync('git', ['-c', 'user.name=Synthetic', '-c', 'user.email=s@example.com', 'commit', '--quiet', '-m', 'x'], { cwd: outer });
  assert.deepEqual(await nested.host.history('SA-1', 25), { kind: 'off', message: 'This vault keeps no history: the Git repository it is in ignores its folder.' });

  const root = await makeVault();
  fs.copyFileSync(path.join(root, 'items', 'SA-2.md'), path.join(root, 'items', 'SA-3.md'));
  fs.writeFileSync(path.join(root, 'items', 'SA-3.md'), fs.readFileSync(path.join(root, 'items', 'SA-3.md'), 'utf8').replace('key: SA-2', 'key: SA-3').replace(/^id: .*$/m, 'id: 00000000-0000-4000-8000-000000000003'));
  const { host } = await openHost(root);
  assert.equal((await host.history('SA-3', 25)).kind, 'none');
});

// Long enough that git takes an item with it for a copy of another one, a comment and a new status notwithstanding.
const TEXT = Array.from({ length: 20 }, (_, i) => `- a synthetic step, number ${i}`).join('\n');

test("an item made with another's text starts at its own creation, not in the other's history", async () => {
  const { host } = await openHost(await makeVault());
  const { key: one } = await host.service.createItem({ project: 'SA', type: 'task', summary: 'Copied from', description: TEXT });
  await host.addComment(one, "The other item's comment", 'reviewer');
  await host.transition(one, 'in_progress');
  const { key: two } = await host.service.createItem({ project: 'SA', type: 'task', summary: 'Copied to', description: TEXT });
  await host.transition(two, 'in_progress');
  // Core stops there itself since v0.14.0.
  const page = await host.service.getHistory({ key: two, limit: 25 });
  assert.deepEqual([page.entries.length, page.hasMore], [2, false]);
  const history = await host.history(two, 25);
  assert.deepEqual(texts(history).map((l) => l[0]), ['Status: To do > In progress', 'Created']);
  assert.deepEqual([history.more, history.capped, history.note], [false, false, undefined]);
});

test('an item whose key changed keeps its older changes, also beside items with the same text', async () => {
  const root = await makeVault();
  const { host } = await openHost(root);
  const keys = [];
  for (let i = 0; i < 3; i++) {
    keys.push((await host.service.createItem({ project: 'SA', type: 'task', summary: `Alike ${i}`, description: TEXT })).key);
    await host.updateItem(keys[i], { assignee: `agent@work-${i}` });
  }
  // The service has no call for this, so it is made on core's vault under it, as the MCP server does.
  await host.service.requireVault().renameProject('SA', 'NEW');
  for (const [i, key] of keys.entries()) {
    const renamed = key.replace('SA', 'NEW');
    await waitFor(() => host.item(renamed), `${renamed} to be read`);
    const rows = texts(await host.history(renamed, 25));
    assert.deepEqual(rows.slice(1), [[`Assignee: none > agent@work-${i}`], ['Created']], renamed);
    assert.ok(rows[0].includes(`Key: ${key} > ${renamed}`), rows[0].join());
  }
});

test('a vault in a folder of a larger repository says what changed, as any other does', async () => {
  const inside = await makeNestedVault();
  const { host } = await openHost(inside);
  await host.transition('SA-1', 'in_progress');
  await host.addComment('SA-1', 'A synthetic comment', 'reviewer');
  const history = await host.history('SA-1', 25);
  assert.deepEqual([texts(history).map((l) => l[0]), history.note], [['Comment added by reviewer: A synthetic comment', 'Status: To do > In progress', 'Created'], undefined]);

  // Another item's changes stay out here too.
  const { key: one } = await host.service.createItem({ project: 'SA', type: 'task', summary: 'Copied from', description: TEXT });
  await host.transition(one, 'in_progress');
  const { key: two } = await host.service.createItem({ project: 'SA', type: 'task', summary: 'Copied to', description: TEXT });
  await host.transition(two, 'in_progress');
  assert.deepEqual(texts(await host.history(two, 25)).map((l) => l[0]), ['Status: To do > In progress', 'Created']);
});

/** Changes an item's file as a person would, in an editor. */
const editFile = (root, from, to, change) => fs.writeFileSync(path.join(root, 'items', `${to}.md`), change(fs.readFileSync(path.join(root, 'items', `${from}.md`), 'utf8')));
const commitAll = (root, message) => {
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '--quiet', '-m', message], { cwd: root });
};
const OTHER_ID = 'id: 00000000-0000-4000-8000-000000000009';

test('an id edited by hand is one change, and the older ones stay', async () => {
  const root = await makeVault();
  const { host } = await openHost(root);
  await host.transition('SA-1', 'in_progress');
  editFile(root, 'SA-1', 'SA-1', (t) => t.replace(/^id: .*$/m, OTHER_ID));
  commitAll(root, 'By hand');
  await waitFor(() => host.item('SA-1')?.id === OTHER_ID.slice(4), 'the new id');
  await host.addComment('SA-1', 'A synthetic comment', 'reviewer');
  const history = await host.history('SA-1', 25);
  const [comment, id, status, created] = texts(history);
  assert.equal(history.rows.length, 4);
  assert.deepEqual(comment, ['Comment added by reviewer: A synthetic comment']);
  assert.match(id[0], /^Id: \S+ > 00000000-/);
  assert.equal(status[0], 'Status: To do > In progress');
  assert.deepEqual(created, ['Created']);
});

test("a file copied by hand under a new key, with the same id, leaves out the other item's changes", async () => {
  const root = await makeVault();
  const { host } = await openHost(root);
  await host.updateItem('SA-1', { description: TEXT });
  await host.addComment('SA-1', "The other item's comment", 'reviewer');
  editFile(root, 'SA-1', 'SA-9', (t) => t.replace('key: SA-1', 'key: SA-9'));
  commitAll(root, 'By hand');
  await waitFor(() => host.item('SA-9'), 'the copy');
  const history = await host.history('SA-9', 25);
  assert.deepEqual([texts(history), history.more, history.capped], [[['Created']], false, false]);
});

for (const [where, make] of [['a vault', makeVault], ['a folder of a larger repository', makeNestedVault]]) {
  test(`in ${where}, a file copied byte for byte and given its key later leaves out the other item's changes`, async () => {
    const root = await make();
    const { host } = await openHost(root);
    await host.updateItem('SA-1', { description: TEXT });
    await host.transition('SA-1', 'in_progress');
    editFile(root, 'SA-1', 'SA-9', (t) => t);
    commitAll(root, 'By hand');
    editFile(root, 'SA-9', 'SA-9', (t) => t.replace('key: SA-1', 'key: SA-9'));
    commitAll(root, 'By hand');
    await waitFor(() => host.item('SA-9'), 'the copy');
    const history = await host.history('SA-9', 25);
    assert.deepEqual([history.rows.length, texts(history)[1], history.more, history.capped], [2, ['Created'], false, false]);
  });

  test(`in ${where}, a change of file mode is not where the item starts`, async () => {
    const root = await make();
    const { host } = await openHost(root);
    await host.transition('SA-1', 'in_progress');
    fs.chmodSync(path.join(root, 'items', 'SA-1.md'), 0o755);
    execFileSync('git', ['update-index', '--chmod=+x', 'items/SA-1.md'], { cwd: root });
    execFileSync('git', ['commit', '--quiet', '-m', 'By hand'], { cwd: root });
    await host.addComment('SA-1', 'A synthetic comment', 'reviewer');
    const rows = texts(await host.history('SA-1', 25));
    assert.equal(rows.length, 4);
    assert.deepEqual([rows[1], rows[3]], [['Saved with no visible change'], ['Created']]);
  });
}

test('a byte-for-byte copy on the last row of a page is where the item starts', async () => {
  const root = await makeVault();
  editFile(root, 'SA-1', 'SA-9', (t) => t);
  commitAll(root, 'By hand');
  editFile(root, 'SA-9', 'SA-9', (t) => t.replace('key: SA-1', 'key: SA-9'));
  commitAll(root, 'By hand');
  addCommits(root, 23, () => 9);
  const { host } = await openHost(root);
  for (const limit of [25, 50]) {
    const history = await host.history('SA-9', limit);
    assert.deepEqual([history.rows.length, texts(history)[24], history.more, history.capped], [25, ['Created'], false, false]);
  }
});

test('in a folder of a larger repository, an item made in the commit that trashed one like it starts there', async () => {
  const inside = await makeNestedVault();
  const { host } = await openHost(inside);
  await host.updateItem('SA-1', { description: TEXT });
  await host.transition('SA-1', 'in_progress');
  fs.mkdirSync(path.join(inside, '.trash', 'items'), { recursive: true });
  editFile(inside, 'SA-1', 'SA-9', (t) => t.replace('key: SA-1', 'key: SA-9').replace(/^id: .*$/m, OTHER_ID));
  fs.renameSync(path.join(inside, 'items', 'SA-1.md'), path.join(inside, '.trash', 'items', 'SA-1-2026-01-02T03-04-05-678Z.md'));
  commitAll(inside, 'By hand');
  await waitFor(() => host.item('SA-9'), 'the new item');
  const history = await host.history('SA-9', 25);
  assert.deepEqual([texts(history), history.more, history.capped], [[['Created']], false, false]);
});

test('in a folder of a larger repository, an item keeps its changes from before its key changed or it was trashed', async () => {
  const inside = await makeNestedVault();
  const { host } = await openHost(inside);
  const vault = host.service.requireVault();
  await host.updateItem('SA-1', { description: TEXT });
  const { trashedTo } = (await vault.deleteItem('SA-1'))[0];
  await vault.restoreItem(path.basename(trashedTo));
  assert.deepEqual(texts(await host.history('SA-1', 25)).at(-1), ['Created']);
  const before = (await host.history('SA-1', 25)).rows.length;
  assert.ok(before > 2, 'the changes from before the trash are gone');
  await vault.renameProject('SA', 'NEW');
  await waitFor(() => host.item('NEW-1'), 'NEW-1 to be read');
  assert.equal((await host.history('NEW-1', 25)).rows.length, before + 1);
  await vault.createProject({ key: 'OPS', name: 'Synthetic' });
  await vault.moveItemsToProject('NEW-1', 'OPS');
  await waitFor(() => host.item('OPS-1'), 'OPS-1 to be read');
  assert.equal((await host.history('OPS-1', 25)).rows.length, before + 2);
});

test('a read git fails is a failure with its reason, not an item with no changes', async () => {
  const root = await makeVault();
  const { host } = await openHost(root);
  const head = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').trim().replace('ref: ', '');
  fs.writeFileSync(path.join(root, '.git', ...head.split('/')), `${'1'.repeat(40)}\n`);
  const broken = await host.history('SA-1', 25);
  assert.equal(broken.kind, 'failed');
  assert.match(broken.message, /^This item's history could not be read: (?!This vault)\S/, 'said once, then the reason');

  // A .git folder git does not take for a repository: core rejects, so it is not said to keep no history.
  const damaged = await openHost(await makeVault());
  fs.rmSync(path.join(damaged.host.state.root, '.git', 'HEAD'));
  const refused = await damaged.host.history('SA-1', 25);
  assert.equal(refused.kind, 'failed');
  assert.match(refused.message, /git does not accept the \.git/);

  const empty = { getHistory: async () => ({ entries: [], hasMore: false }) };
  const read = (service, git) => readItemHistory(service, 'x', { key: 'SA-1' }, 25, () => true, async () => ({ ok: false, stdout: '', stderr: '', ...git }));
  assert.equal((await read(empty, { missing: true })).message, "This item's history could not be read: Git was not found.");
  // Git finds a commit core did not give: its own read failed, which core up to v0.15.0 answered with an empty page.
  assert.deepEqual(await read(empty, { ok: true, stdout: 'abc\n' }), { kind: 'failed', message: "This item's history could not be read." });
  assert.equal((await read({ getHistory: () => Promise.reject(new Error('No.')) })).message, "This item's history could not be read: No.");
});

test('a read the vault closes under gives no answer, and starts no more git', async () => {
  const { host, hold } = await openHost(await makeVault());
  const read = host.history('SA-1', 25);
  hold.dispose();
  assert.equal(await read, undefined);
  let ran = 0;
  const git = async () => void ran++;
  assert.equal(await readItemHistory({ getHistory: async () => ({ entries: [], hasMore: false }) }, 'x', { key: 'SA-1' }, 25, () => false, git), undefined);
  assert.equal(ran, 0);
  // Let go of while git looks for the item's commits: whether its folder is ignored is not asked.
  let live = true;
  const log = async () => (ran++, (live = false), { ok: true, stdout: '', stderr: '' });
  assert.equal(await readItemHistory({ getHistory: async () => ({ entries: [], hasMore: false }) }, 'x', { key: 'SA-1' }, 25, () => live, log), undefined);
  assert.equal(ran, 1);
});

// ---------- the panel ----------

async function waitFor(check, what, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** SA-1's panel on a new vault with history, drawn; `reads` counts the host's reads and `answers` the page's. */
async function openPanel() {
  const root = await makeVault();
  const setup = await openHost(root);
  const { host } = setup;
  let reads = 0;
  const history = host.history.bind(host);
  host.history = (...args) => {
    reads++;
    return history(...args);
  };
  const panels = new VaultItemPanels({ extensionUri: { fsPath: EXT }, host, log: () => undefined, revealInOS: async () => undefined });
  panels.open('SA-1');
  const panel = ui.panels.at(-1);
  panel.send({ type: 'ready' });
  await waitFor(() => panel.posts.some((p) => p.type === 'state'), 'the item');
  return Object.assign(setup, { root, panel, reads: () => reads, answers: () => panel.posts.filter((p) => p.type === 'history') });
}

test('the panel reads history only while the section is open, and again only when the item changes', async () => {
  const s = await openPanel();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.reads(), 0);

  s.panel.send({ type: 'openHistory', limit: 0 });
  await waitFor(() => s.answers().length, 'the history');
  assert.deepEqual(texts(s.answers()[0].history), [['Created']]);
  await s.host.updateItem('SA-2', { summary: 'Another item' });
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(s.reads(), 1, 'another item changed');

  await s.host.updateItem('SA-1', { priority: 'high' });
  await waitFor(() => texts(s.answers().at(-1).history)[0][0] === 'Priority: Medium > High', 'the new change');

  s.panel.send({ type: 'closeHistory' });
  const before = s.reads();
  await s.host.updateItem('SA-1', { priority: 'low' });
  await waitFor(() => s.panel.posts.some((p) => p.state?.model?.fields.priority === 'low'), 'the change');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(s.reads(), before, 'the section is closed');
});

test('a change its writer commits only after the panel saw it still arrives', async () => {
  const s = await openPanel();
  s.panel.send({ type: 'openHistory', limit: 0 });
  await waitFor(() => s.answers().length, 'the history');
  // Written straight to the file, as another process's write is before it commits.
  const target = path.join(s.root, 'items', 'SA-1.md');
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace(/^status: .*$/m, 'status: blocked').replace(/^updated: .*$/m, `updated: ${new Date().toISOString()}`));
  await waitFor(() => s.reads() > 1, 'the read that misses it');
  await new Promise((r) => setTimeout(r, 1000));
  execFileSync('git', ['commit', '--quiet', '-am', 'Update SA-1'], { cwd: s.root });
  await waitFor(() => texts(s.answers().at(-1).history)[0][0] === 'Status: To do > Blocked', 'the change');
});

for (const [how, leave] of [
  ['the panel closed', (s) => s.panel.close()],
  ['the panel was hidden', (s) => s.panel.hide()],
  ['the section closed', (s) => s.panel.send({ type: 'closeHistory' })],
]) {
  test(`an answer that arrives after ${how} is dropped`, async () => {
    const s = await openPanel();
    s.panel.send({ type: 'openHistory', limit: 0 });
    leave(s);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(s.reads(), 1);
    assert.deepEqual(s.answers(), []);
  });
}

test("an answer from the old vault is dropped when the folder changes, and the new vault's is read", async () => {
  const s = await openPanel();
  const other = await makeVault({ git: false });
  s.panel.send({ type: 'openHistory', limit: 0 });
  s.folder = other;
  s.host.folderChanged();
  await waitFor(() => s.answers().length, "the new vault's history");
  assert.deepEqual(s.answers().map((a) => a.history.kind), ['off']);
});
