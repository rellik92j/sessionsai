// The `@` menu in Chat here's message box (SA-124): listing the session folder's files and folders
// (src/fileMentions.ts), and the text handling the page does with them (media/mentions.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { listMentionFiles, MAX_MENTION_ENTRIES } = require('../out/fileMentions');
const { insertMention, insertSlash, mentionAt, mentionable, mentionText, rankMentions, slashAt, typedInFull, MAX_ROWS } = require('../media/mentions.js');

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
  // Before a line break the space is added, so the cursor stays on the mention's line, ahead of the break.
  assert.deepEqual(insertMention('see @ap\nnext line', 4, 7, 'src/app.ts'), { text: 'see @src/app.ts \nnext line', cursor: 16 });
  assert.deepEqual(insertMention('see @ap\r\nnext line', 4, 7, 'src/app.ts'), { text: 'see @src/app.ts \r\nnext line', cursor: 16 });
  // A space or tab after it already is not doubled.
  assert.deepEqual(insertMention('see @ap\tnext', 4, 7, 'src/app.ts'), { text: 'see @src/app.ts\tnext', cursor: 16 });
});

test('each tool gets the paths it can take: Claude Code every one, Copilot CLI none with a space or a second @ (SA-318)', () => {
  const entries = ['docs/', 'notes.md', 'my folder/', 'my folder/secret file.txt', 'tab\there.txt', 'icon@2x.png', 'docs/a.md'];
  // Claude Code, named or not (the default): the list as it came, spaced paths included.
  assert.deepEqual(mentionable(entries, 'claude'), entries);
  assert.deepEqual(mentionable(entries), entries);
  // Copilot CLI ends a mention at whitespace or an @, with no quoting, so those paths are left out.
  assert.deepEqual(mentionable(entries, 'copilot'), ['docs/', 'notes.md', 'docs/a.md']);
});

test('the inserted mention: quoted for Claude Code when spaced, always bare for Copilot CLI (SA-318)', () => {
  assert.equal(mentionText('my folder/secret file.txt', 'claude'), '@"my folder/secret file.txt"');
  assert.equal(mentionText('src/app.ts', 'copilot'), '@src/app.ts');
  // Claude Code tabs are unchanged.
  assert.deepEqual(insertMention('read @sec please', 5, 9, 'my folder/secret file.txt', 'claude'), {
    text: 'read @"my folder/secret file.txt" please',
    cursor: 34,
  });
  // Copilot CLI: `@path` and a space, unquoted; a folder by its name.
  assert.deepEqual(insertMention('read @no', 5, 8, 'notes.md', 'copilot'), { text: 'read @notes.md ', cursor: 15 });
  assert.deepEqual(insertMention('@do', 0, 3, 'docs/', 'copilot'), { text: '@docs ', cursor: 6 });
  // An opening quote typed by habit is replaced by the bare mention, since Copilot CLI would not read it.
  assert.deepEqual(insertMention('@"no', 0, 4, 'notes.md', 'copilot'), { text: '@notes.md ', cursor: 10 });
});

// ---------- the / menu's word (SA-188) ----------

test('a / opens the / menu at the start of the box or of a later word, never inside a word, path or link', () => {
  assert.deepEqual(slashAt('/', 1), { start: 0, query: '' });
  assert.deepEqual(slashAt('/Co', 3), { start: 0, query: 'Co' });
  assert.deepEqual(slashAt('please use /e2e', 15), { start: 11, query: 'e2e' });
  assert.deepEqual(slashAt('line one\n/sk', 12), { start: 9, query: 'sk' });
  assert.deepEqual(slashAt('tab\t/', 5), { start: 4, query: '' });
  // The cursor at the end of the word, with more of the message after it.
  assert.deepEqual(slashAt('use /sk on this', 7), { start: 4, query: 'sk' });
  assert.deepEqual(slashAt('/co and more', 3), { start: 0, query: 'co' });
  // A path, a link, a second slash, a finished word, a cursor inside the word: none.
  assert.equal(slashAt('see src/a', 9), null);
  assert.equal(slashAt('http://', 7), null);
  assert.equal(slashAt('open http://x', 13), null);
  assert.equal(slashAt('/src/a', 6), null);
  assert.equal(slashAt('a //', 4), null);
  assert.equal(slashAt('/compact ', 9), null);
  assert.equal(slashAt('use /skill now', 7), null);
  assert.equal(slashAt('ab /cd', 2), null);
});

test('an MCP prompt name may hold a /, so a word starting mcp__ keeps the menu open past one (SA-403)', () => {
  assert.deepEqual(slashAt('/mcp__probe_dots__slash/', 24), { start: 0, query: 'mcp__probe_dots__slash/' });
  assert.deepEqual(slashAt('/mcp__probe_dots__slash/na', 26), { start: 0, query: 'mcp__probe_dots__slash/na' });
  assert.deepEqual(slashAt('/MCP__p/x', 9), { start: 0, query: 'MCP__p/x' });
  // Only there: a path, a second slash, and a word that does not start mcp__ still open nothing.
  assert.equal(slashAt('/src/a', 6), null);
  assert.equal(slashAt('/xmcp__a/b', 10), null);
  assert.equal(slashAt('see a/mcp__x', 12), null);
  // Picking puts the whole name in, slash and all, in place of the word typed so far.
  assert.deepEqual(insertSlash('/mcp__probe_dots__sl', 0, 20, 'mcp__probe_dots__slash/name'), { text: '/mcp__probe_dots__slash/name ', cursor: 29 });
  assert.deepEqual(insertSlash('/mcp__probe_dots__slash/n more', 0, 25, 'mcp__probe_dots__slash/name'), { text: '/mcp__probe_dots__slash/name more', cursor: 29 });
});

test('picking puts /name and a space in place of the word, keeping the rest of the message', () => {
  assert.deepEqual(insertSlash('/co', 0, 3, 'compact'), { text: '/compact ', cursor: 9 });
  assert.deepEqual(insertSlash('please use /e2', 11, 14, 'e2e-skill'), { text: 'please use /e2e-skill ', cursor: 22 });
  // Text after the word stays, with one space between; the cursor lands after the name and its space.
  assert.deepEqual(insertSlash('use /sk on this', 4, 7, 'skill-a'), { text: 'use /skill-a on this', cursor: 13 });
  assert.deepEqual(insertSlash('use /sk\ton this', 4, 7, 'skill-a'), { text: 'use /skill-a\ton this', cursor: 13 });
  // Before a line break the space is added, so the cursor stays on the name's line, ahead of the break.
  assert.deepEqual(insertSlash('use /sk\nnext line', 4, 7, 'skill-a'), { text: 'use /skill-a \nnext line', cursor: 13 });
  assert.deepEqual(insertSlash('use /sk\r\nnext line', 4, 7, 'skill-a'), { text: 'use /skill-a \r\nnext line', cursor: 13 });
  // A space already before the line break: none added, and the cursor is after it.
  assert.deepEqual(insertSlash('use /sk \nnext', 4, 7, 'skill-a'), { text: 'use /skill-a \nnext', cursor: 13 });
  assert.deepEqual(insertSlash('first line\n/', 11, 12, 'skill-a'), { text: 'first line\n/skill-a ', cursor: 20 });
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
