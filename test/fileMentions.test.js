// The `@` menu in Chat here's message box (SA-124): listing the session folder's files and folders
// (src/fileMentions.ts), and the text handling the page does with them (media/mentions.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { listMentionFiles, MAX_MENTION_ENTRIES } = require('../out/fileMentions');
const { insertMention, mentionAt, mentionText, rankMentions, typedInFull, MAX_ROWS } = require('../media/mentions.js');

/** A new temp folder holding `files` (relative path => text), removed after the test. */
function folder(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-mentions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// ---------- listing ----------

test('a folder outside git: walked, shallowest first, folders marked, .git and node_modules skipped', async (t) => {
  const root = folder(t, {
    'notes.md': 'a',
    'my folder/secret file.txt': 'b',
    'src/deep/inner.ts': 'c',
    'src/app.ts': 'd',
    'node_modules/pkg/index.js': 'e',
    '.git/HEAD': 'f',
    '.env': 'g',
  });
  // No git here: whatever runs git says it failed, as outside a repository.
  const list = await listMentionFiles(root, { git: async () => null });
  assert.deepEqual(list, {
    entries: ['.env', 'my folder/', 'notes.md', 'src/', 'my folder/secret file.txt', 'src/app.ts', 'src/deep/', 'src/deep/inner.ts'],
    truncated: false,
  });
});

test('a git repository: .gitignore is honoured, tracked and untracked files are listed with their folders', { skip: !hasGit && 'git is not installed' }, async (t) => {
  const root = folder(t, {
    '.gitignore': 'build/\n*.log\n',
    'README.md': 'a',
    'src/app.ts': 'b',
    'src/new file.ts': 'c',
    'build/out.js': 'd',
    'debug.log': 'e',
    'node_modules/pkg/index.js': 'f',
  });
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
  git('init', '-q');
  git('add', 'README.md', 'src/app.ts', '.gitignore');
  const list = await listMentionFiles(root);
  // node_modules is not ignored here, so git lists it, as Claude Code's own `@` would.
  assert.deepEqual(list.entries, ['.gitignore', 'node_modules/', 'README.md', 'src/', 'node_modules/pkg/', 'src/app.ts', 'src/new file.ts', 'node_modules/pkg/index.js']);
  assert.equal(list.truncated, false);
  // A subfolder of the repository lists what is under it, relative to it.
  const sub = await listMentionFiles(path.join(root, 'src'));
  assert.deepEqual(sub.entries, ['app.ts', 'new file.ts']);
});

test('git output is read as NUL-separated paths, and its folders are added once', async (t) => {
  const root = folder(t, {});
  const calls = [];
  const git = async (cwd, args) => (calls.push({ cwd, args }), 'a/b/c.txt\0a/b/d.txt\0e.txt\0');
  const list = await listMentionFiles(root, { git });
  assert.deepEqual(list.entries, ['a/', 'e.txt', 'a/b/', 'a/b/c.txt', 'a/b/d.txt']);
  assert.deepEqual(calls[0].args, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  assert.equal(calls[0].cwd, root);
});

test('the list is capped, keeping the shallowest entries, and says so', async (t) => {
  const files = {};
  for (let i = 0; i < 30; i++) files[`deep/f${String(i).padStart(2, '0')}.txt`] = 'x';
  files['top.txt'] = 'x';
  const root = folder(t, files);
  const walked = await listMentionFiles(root, { git: async () => null, max: 10 });
  assert.equal(walked.entries.length, 10);
  assert.equal(walked.truncated, true);
  assert.deepEqual(walked.entries.slice(0, 2), ['deep/', 'top.txt']);
  const many = Array.from({ length: 20 }, (_, i) => `x/${i}.txt`).join('\0');
  const fromGit = await listMentionFiles(root, { git: async () => many, max: 5 });
  assert.deepEqual(fromGit, { entries: ['x/', 'x/0.txt', 'x/1.txt', 'x/10.txt', 'x/11.txt'], truncated: true });
  assert.ok(MAX_MENTION_ENTRIES >= 1000 && MAX_MENTION_ENTRIES <= 10000, 'a few thousand entries');
});

test('the walk stops at its deadline with what it has', async (t) => {
  const root = folder(t, { 'a.txt': 'x', 'b/c.txt': 'x' });
  const list = await listMentionFiles(root, { git: async () => null, walkMs: -1 });
  assert.deepEqual(list, { entries: [], truncated: true });
});

test('git listing nothing (a gitignored folder in a repository): the folder is walked', async (t) => {
  const root = folder(t, { 'out/a.js': 'x', 'out/sub/b.js': 'x', 'node_modules/p/i.js': 'x' });
  const list = await listMentionFiles(path.join(root, 'out'), { git: async () => '' });
  assert.deepEqual(list, { entries: ['a.js', 'sub/', 'sub/b.js'], truncated: false });
  // End to end with real git: a folder its parent repository ignores.
  fs.writeFileSync(path.join(root, '.gitignore'), 'out/\n');
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  const real = await listMentionFiles(path.join(root, 'out'));
  assert.deepEqual(real.entries, ['a.js', 'sub/', 'sub/b.js']);
});

test('a slow git does not use up the walk: the walk has its own budget', async (t) => {
  const root = folder(t, { 'a.txt': 'x', 'b/c.txt': 'x' });
  const git = async (_cwd, _args, ms) => (await new Promise((r) => setTimeout(r, 30)), ms === 20 ? null : 'wrong budget\0');
  const list = await listMentionFiles(root, { git, gitMs: 20, walkMs: 5000 });
  assert.deepEqual(list, { entries: ['a.txt', 'b/', 'b/c.txt'], truncated: false });
});

test('a missing folder, an empty path or a file gives an empty list, not an error', async (t) => {
  const root = folder(t, { 'file.txt': 'x' });
  const none = { entries: [], truncated: false };
  let ran = false;
  const git = async () => ((ran = true), '');
  assert.deepEqual(await listMentionFiles(path.join(root, 'gone'), { git }), none);
  assert.deepEqual(await listMentionFiles('', { git }), none);
  assert.deepEqual(await listMentionFiles(path.join(root, 'file.txt'), { git }), none);
  assert.equal(ran, false, 'git ran for a folder that is not there');
});

// ---------- the page's text handling ----------

test('an @ opens a mention at the start of the box or after whitespace, never inside a word', () => {
  assert.deepEqual(mentionAt('@', 1), { start: 0, query: '' });
  assert.deepEqual(mentionAt('look at @src/ap', 15), { start: 8, query: 'src/ap' });
  assert.deepEqual(mentionAt('line one\n@no', 12), { start: 9, query: 'no' });
  assert.deepEqual(mentionAt('see @"my fo', 11), { start: 4, query: 'my fo' });
  // An email address, a finished mention, a closed quote, a cursor before the @: none.
  assert.equal(mentionAt('mail me@example.com', 19), null);
  assert.equal(mentionAt('@src/app.ts ', 12), null);
  assert.equal(mentionAt('@"my folder" ', 13), null);
  assert.equal(mentionAt('@"my folder"', 12), null);
  assert.equal(mentionAt('ab @cd', 2), null);
  // Only what is before the cursor counts.
  assert.deepEqual(mentionAt('@src/app.ts and more', 4), { start: 0, query: 'src' });
});

test('a mention is quoted when its path has a space, as Claude Code reads it', () => {
  assert.equal(mentionText('src/app.ts'), '@src/app.ts');
  assert.equal(mentionText('my folder/secret file.txt'), '@"my folder/secret file.txt"');
});

test('picking puts the mention and a space at the cursor, replacing what was typed after the @', () => {
  assert.deepEqual(insertMention('@ap', 0, 3, 'src/app.ts'), { text: '@src/app.ts ', cursor: 12 });
  assert.deepEqual(insertMention('read @sec please', 5, 9, 'my folder/secret file.txt'), {
    text: 'read @"my folder/secret file.txt" please',
    cursor: 34,
  });
  // The rest of the word after the cursor goes too, and so does an open quote's text up to its closing quote.
  assert.deepEqual(insertMention('@sr/x.ts', 0, 3, 'src/app.ts'), { text: '@src/app.ts ', cursor: 12 });
  assert.deepEqual(insertMention('@"my fo old" end', 0, 6, 'my folder'), { text: '@"my folder" end', cursor: 13 });
  // A folder goes by its name, without the trailing slash.
  assert.deepEqual(insertMention('@sr', 0, 3, 'src/'), { text: '@src ', cursor: 5 });
  // Text before the @ is kept as it is.
  assert.deepEqual(insertMention('first line\n@', 11, 12, 'a.txt'), { text: 'first line\n@a.txt ', cursor: 18 });
});

test('the menu ranks names that start with the text, then paths, then anywhere, then letters in order', () => {
  const entries = ['src/', 'notes.md', 'src/app.ts', 'src/apply.ts', 'docs/api/README.md', 'test/snapshot.txt', 'lib/a/p/x.ts'];
  assert.deepEqual(rankMentions(entries, '').rows, entries);
  assert.deepEqual(rankMentions(entries, 'ap').rows, ['src/app.ts', 'src/apply.ts', 'docs/api/README.md', 'test/snapshot.txt', 'lib/a/p/x.ts']);
  assert.deepEqual(rankMentions(entries, 'src/app').rows, ['src/app.ts', 'src/apply.ts']);
  assert.deepEqual(rankMentions(entries, 'rdme').rows, ['docs/api/README.md']);
  assert.deepEqual(rankMentions(entries, 'SRC\\AP').rows, ['src/app.ts', 'src/apply.ts']);
  assert.deepEqual(rankMentions(entries, './notes').rows, ['notes.md']);
  assert.deepEqual(rankMentions(entries, 'zzz').rows, []);
  // A name that starts with the text leads paths that only have it somewhere, whatever the list's order.
  assert.deepEqual(rankMentions(['abc.txt', 'xbx.txt', 'x/y/z/b.md'], 'b').rows, ['x/y/z/b.md', 'abc.txt', 'xbx.txt']);
});

test('a path typed out in full is told apart, so Enter sends it rather than picking it again', () => {
  assert.equal(typedInFull('src/app.ts', 'src/app.ts'), true);
  assert.equal(typedInFull('src/app.ts', 'SRC\\App.ts'), true);
  assert.equal(typedInFull('src/', 'src'), true);
  assert.equal(typedInFull('src/app.ts', 'src/app'), false);
  assert.equal(typedInFull(undefined, ''), false);
});

test('the menu shows at most MAX_ROWS rows and counts the rest', () => {
  const entries = Array.from({ length: MAX_ROWS + 7 }, (_, i) => `f${i}.txt`);
  const { rows, more } = rankMentions(entries, 'f');
  assert.equal(rows.length, MAX_ROWS);
  assert.equal(more, 7);
});
