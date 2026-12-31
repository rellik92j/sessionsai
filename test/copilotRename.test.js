// Rename Session for Copilot CLI sessions: the workspace.yaml rewrite, the open-session refusal, and the round trip
// through the parser.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  chatBackgroundRenameMessage,
  chatReplyingRenameMessage,
  chatStepBeforeRename,
  CopilotSessionOpenError,
  copilotSessionDir,
  copilotSessionHolders,
  renameCopilotSession,
  setCopilotSessionName,
} = require('../out/copilotRename');
const { parseCopilotSession, readYamlScalars } = require('../out/copilotCliParser');

const FIXTURES = path.join(__dirname, 'fixtures', 'copilot-cli-rename');
// As Copilot CLI writes them, with LF line endings, whatever a checkout's autocrlf did (CRLF has its own test below).
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8').replace(/\r\n/g, '\n');

/** The lines of `after` other than `name` and `user_named`, which must be those of `before`, in order. */
const otherLines = (text) => text.split(/\r?\n/).filter((l) => !/^(name|user_named):/.test(l) && !/^[ \t]/.test(l));

/** The title the sidebar shows for a session with this workspace.yaml. */
const titleOf = (yaml) => {
  const info = parseCopilotSession('', '/x/events.jsonl', 'id', yaml);
  return { title: info.title, titleSource: info.titleSource };
};

test('a plain generated name becomes the user name, every other line unchanged', () => {
  const before = fixture('plain.yaml');
  const after = setCopilotSessionName(before, 'Login test, fixed');
  assert.match(after, /^name: "Login test, fixed"$/m);
  assert.match(after, /^user_named: true$/m);
  assert.doesNotMatch(after, /user_named: false/);
  assert.deepEqual(otherLines(after), otherLines(before));
  assert.equal(after.split('\n').length, before.split('\n').length);
  assert.ok(after.endsWith('\n'));
  assert.deepEqual(titleOf(after), { title: 'Login test, fixed', titleSource: 'custom' });
});

test('a single-quoted name is replaced', () => {
  const after = setCopilotSessionName(fixture('quoted.yaml'), 'Release notes');
  assert.equal(readYamlScalars(after).name, 'Release notes');
  assert.equal((after.match(/^name:/gm) ?? []).length, 1);
});

test('a block name loses its continuation lines, and the blank line before the next key stays', () => {
  const before = fixture('block.yaml');
  const after = setCopilotSessionName(before, 'Port the parser');
  assert.doesNotMatch(after, /to the new format/);
  assert.doesNotMatch(after, /^ /m);
  assert.match(after, /^name: "Port the parser"\n\nuser_named: true$/m);
  assert.deepEqual(otherLines(after), otherLines(before));
  assert.deepEqual(titleOf(after), { title: 'Port the parser', titleSource: 'custom' });
});

test('the reader and the writer agree on a block name: the reader sees the old block, then only the new name', () => {
  const namesBlock = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-names', 'block.yaml'), 'utf8')
    .replace(/\r\n/g, '\n');
  const cases = [
    [fixture('block.yaml'), 'Port the parser\nto the new format'],
    [namesBlock, 'Plan the cache layer\nthen wire it into the store'],
    ['id: a\nname: >+2 # folded\n  one\n  two\n\nuser_named: false\nsummary_count: 1\n', 'one two'],
  ];
  for (const [before, oldName] of cases) {
    const keysBefore = readYamlScalars(before);
    assert.equal(keysBefore.name, oldName);
    const after = setCopilotSessionName(before, 'New: "name" #1');
    const keysAfter = readYamlScalars(after);
    assert.equal(keysAfter.name, 'New: "name" #1');
    assert.equal(keysAfter.user_named, 'true');
    // Every other key reads back the same: the block's lines did not leak into, or swallow, a neighbour.
    const { name: _n1, user_named: _u1, ...restBefore } = keysBefore;
    const { name: _n2, user_named: _u2, ...restAfter } = keysAfter;
    assert.deepEqual(restAfter, restBefore);
    assert.deepEqual(titleOf(after), { title: 'New: "name" #1', titleSource: 'custom' });
  }
});

test('a file with no name or user_named gets both, after the other lines', () => {
  const before = fixture('no-name.yaml');
  const after = setCopilotSessionName(before, 'Tidy up');
  assert.ok(after.startsWith(before.trimEnd()));
  assert.ok(after.endsWith('name: "Tidy up"\nuser_named: true\n'));
  assert.deepEqual(titleOf(after), { title: 'Tidy up', titleSource: 'custom' });
});

test('user_named missing beside an existing name is added after it', () => {
  const after = setCopilotSessionName('id: a\nname: old\nsummary_count: 0\n', 'new');
  assert.equal(after, 'id: a\nname: "new"\nuser_named: true\nsummary_count: 0\n');
});

test('names YAML would misread come back as typed', () => {
  const names = [
    'Fix: the build #3',
    'He said "ship it"',
    "it's done",
    '| looks like a block',
    '> looks folded',
    '/rename me',
    '- a list?',
    '[x] {y} & *z',
    'back\\slash',
    'Ünïcødé 名前 🚀',
    'true',
    '~',
    '123',
  ];
  for (const name of names) {
    const after = setCopilotSessionName(fixture('plain.yaml'), name);
    assert.equal(readYamlScalars(after).name, name, name);
    assert.deepEqual(titleOf(after), { title: name, titleSource: 'custom' }, name);
  }
});

test('whitespace runs and line breaks in a name become one space; an empty name is refused', () => {
  const after = setCopilotSessionName('name: a\n', '  two\nlines and\ttabs  ');
  assert.equal(readYamlScalars(after).name, 'two lines and tabs');
  assert.throws(() => setCopilotSessionName('name: a\n', ' \n\t'), /empty/);
});

test('CRLF line endings are kept, and a file without a final line break gets none', () => {
  const crlf = fixture('plain.yaml').replace(/\r?\n/g, '\r\n');
  const after = setCopilotSessionName(crlf, 'x');
  assert.doesNotMatch(after.replace(/\r\n/g, ''), /\n/);
  assert.ok(after.endsWith('\r\n'));
  assert.equal(setCopilotSessionName('id: a\nname: b', 'c'), 'id: a\nname: "c"\nuser_named: true');
  assert.equal(setCopilotSessionName('', 'c'), 'name: "c"\nuser_named: true\n');
});

test('only top-level keys are touched: an indented name or a key that starts with name is left alone', () => {
  const yaml = 'meta:\n  name: inner\nnamespace: ns\nname: outer\n';
  const after = setCopilotSessionName(yaml, 'new');
  assert.equal(after, 'meta:\n  name: inner\nnamespace: ns\nname: "new"\nuser_named: true\n');
});

test('copilotSessionDir: the folder of events.jsonl; none for an older flat log', () => {
  const dir = path.join('state', 'abc');
  assert.equal(copilotSessionDir(path.join(dir, 'events.jsonl')), dir);
  assert.equal(copilotSessionDir(path.join('state', 'abc.jsonl')), undefined);
});

/** A session folder in a temp dir with `files` in it. */
function sessionDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-copilot-rename-'));
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('renameCopilotSession writes the file and leaves no temp file behind', async (t) => {
  const dir = sessionDir({ 'workspace.yaml': fixture('plain.yaml'), 'events.jsonl': '' });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await renameCopilotSession(dir, 'Renamed', () => false);
  const yaml = fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8');
  assert.deepEqual(titleOf(yaml), { title: 'Renamed', titleSource: 'custom' });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['events.jsonl', 'workspace.yaml']);
});

test('a lock held by a live process refuses the rename and leaves the file as it was', async (t) => {
  const before = fixture('plain.yaml');
  const dir = sessionDir({ 'workspace.yaml': before, 'inuse.4242.lock': '', 'inuse.4242.hold': '' });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(
    renameCopilotSession(dir, 'Renamed', (pid) => pid === 4242),
    (err) => err instanceof CopilotSessionOpenError && err.pids.includes(4242) && /\/rename/.test(err.message),
  );
  assert.equal(fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8'), before);
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')).length, 0);
});

test('a lock that appears between the read and the write still refuses, and the temp file is removed', async (t) => {
  const before = fixture('plain.yaml');
  const dir = sessionDir({ 'workspace.yaml': before });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const isAlive = () => true;
  // The first check finds no lock; a CLI starts before the second.
  const realReaddir = fs.promises.readdir;
  fs.promises.readdir = async (...args) => {
    if (++calls === 2) {
      fs.writeFileSync(path.join(dir, 'inuse.77.lock'), '');
    }
    return realReaddir(...args);
  };
  t.after(() => (fs.promises.readdir = realReaddir));
  await assert.rejects(renameCopilotSession(dir, 'Renamed', isAlive), CopilotSessionOpenError);
  assert.equal(fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['inuse.77.lock', 'workspace.yaml']);
});

test('a temp write that fails halfway leaves no temp file and the old workspace.yaml', async (t) => {
  const before = fixture('plain.yaml');
  const dir = sessionDir({ 'workspace.yaml': before });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Disk full: part of the file lands, then the write fails.
  const realWriteFile = fs.promises.writeFile;
  fs.promises.writeFile = async (file, data, ...rest) => {
    await realWriteFile(file, String(data).slice(0, 10), ...rest);
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  };
  t.after(() => (fs.promises.writeFile = realWriteFile));
  await assert.rejects(renameCopilotSession(dir, 'Renamed', () => false), /ENOSPC/);
  assert.equal(fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['workspace.yaml']);
});

test('the renamed file keeps the mode workspace.yaml had', { skip: process.platform === 'win32' && 'no POSIX modes' }, async (t) => {
  const dir = sessionDir({ 'workspace.yaml': fixture('plain.yaml') });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.chmodSync(path.join(dir, 'workspace.yaml'), 0o600);
  await renameCopilotSession(dir, 'Renamed', () => false);
  assert.equal(fs.statSync(path.join(dir, 'workspace.yaml')).mode & 0o777, 0o600);
});

test('a stale lock from a process that is gone does not stop the rename', async (t) => {
  const dir = sessionDir({ 'workspace.yaml': fixture('plain.yaml'), 'inuse.99999.lock': '' });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await renameCopilotSession(dir, 'Renamed', () => false);
  assert.equal(readYamlScalars(fs.readFileSync(path.join(dir, 'workspace.yaml'), 'utf8')).name, 'Renamed');
});

test('copilotSessionHolders: only inuse.<pid>.lock files of live processes count; this process is live by default', async (t) => {
  const dir = sessionDir({ [`inuse.${process.pid}.lock`]: '', 'inuse.12.hold': '', 'inuse.x.lock': '', 'other.lock': '' });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(await copilotSessionHolders(dir), [process.pid]);
  assert.deepEqual(await copilotSessionHolders(dir, () => false), []);
  assert.deepEqual(await copilotSessionHolders(path.join(dir, 'missing')), []);
});

test('a session folder with no workspace.yaml is refused with a reason', async (t) => {
  const dir = sessionDir({ 'events.jsonl': '' });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(renameCopilotSession(dir, 'Renamed', () => false), /no workspace\.yaml/);
  assert.deepEqual(fs.readdirSync(dir), ['events.jsonl']);
});

test('a Chat here tab: an idle chat is ended before the rename, a replying one refuses it, none goes straight on', () => {
  assert.equal(chatStepBeforeRename({ holds: false, replying: false }), 'none');
  assert.equal(chatStepBeforeRename({ holds: true, replying: false }), 'end');
  assert.equal(chatStepBeforeRename({ holds: true, replying: true }), 'refuse');
  // One with something in the background is asked about, but not while it replies.
  assert.equal(chatStepBeforeRename({ holds: true, replying: false, background: '"npm run dev"' }), 'ask');
  assert.equal(chatStepBeforeRename({ holds: true, replying: true, background: '"npm run dev"' }), 'refuse');
  assert.equal(chatStepBeforeRename({ holds: true, replying: false, background: '' }), 'end');
  // An ended chat still finishing its reply holds no tab but still replies.
  assert.equal(chatStepBeforeRename({ holds: false, replying: true }), 'refuse');
});

test('the question before a rename that stops background work names it', () => {
  const text = chatBackgroundRenameMessage('Fix the parser', '"npm run dev"');
  assert.match(text, /Renaming "Fix the parser" ends the chat/);
  assert.match(text, /also stops what Copilot has running in the background: "npm run dev"\./);
});

test("the mid-reply refusal names the Chat here tab and the session, not Copilot CLI's /rename", () => {
  const text = chatReplyingRenameMessage('Fix the parser');
  assert.match(text, /Chat here tab with "Fix the parser"/);
  assert.match(text, /once the reply has finished/);
  assert.doesNotMatch(text, /\/rename/);
});
