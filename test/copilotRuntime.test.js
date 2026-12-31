// Copilot CLI Chat here on one long-lived SDK-runtime process per tab (SA-395): the framing, the handshake and its
// fallback, permission answers by mode, a turn, Stop, and closing. A fake runtime child speaks the protocol; the event
// shapes are those of test/fixtures/copilot-runtime/turn.json (synthetic text and ids).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { emitCut, halves } = require('./helpers/splitOutput');
const { FrameReader, frame, outsidePath, permissionAnswer, RUNTIME_ARGS, sessionApproval, wireAnswer, writeTargets } = require('../out/copilotRuntime');
const { CopilotChat, ABORT_WAIT_MS, DETACHED_LOOK_MS, KILL_WAIT_MS, MODE_WAIT_MS, RUNTIME_CLOSE_MS, SANDBOX_WAIT_MS, STDIO_DRAIN_MS, TAKEN_WAIT_MS, TASKS_STOP_CLOSING_MS, TASKS_STOP_MS, TASKS_WAIT_MS, TREES_KILL_MS, TREES_STOP_MS, WITHDRAW_WAIT_MS } = require('../out/copilotChat');
const { TRUST_WAIT_MS } = require('../out/copilotTrust');

const { copilotFiles } = require('../out/proposedEdit');
const { COPILOT_DENY_FEEDBACK, ENDED_DENY_MESSAGE } = require('../out/denyMessages');

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-runtime', 'turn.json'), 'utf8'));
const rejected = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-runtime', 'edit-rejected.json'), 'utf8'));

// ---------- framing ----------

test('frames split anywhere, joined, or with extra headers all read back as the same messages', () => {
  const a = { jsonrpc: '2.0', id: 1, result: { ok: true, protocolVersion: 4 } };
  const b = { jsonrpc: '2.0', method: 'session.event', params: { sessionId: 's', event: { type: 'x', data: { text: 'é ✓' } } } };
  const bytes = Buffer.from(frame(a) + `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n` + frame(b), 'utf8');
  for (let cut = 1; cut < bytes.length; cut += 7) {
    const r = new FrameReader();
    const got = [...r.push(bytes.subarray(0, cut)), ...r.push(bytes.subarray(cut))];
    assert.deepEqual(got, [a, b], `cut at ${cut}`);
  }
});

test('a frame that is not JSON, or a header with no length, is skipped and reading goes on', () => {
  const bad = [];
  const r = new FrameReader((why) => bad.push(why));
  const good = { jsonrpc: '2.0', id: 2, result: null };
  assert.deepEqual(r.push(`Content-Length: 5\r\n\r\n{nope` + frame(good)), [good]);
  assert.equal(bad.length, 1);
  assert.deepEqual(r.push(`X-Other: 1\r\n\r\n` + frame(good)), [good]);
  assert.equal(bad.length, 2);
});

test('text before a header, a body one byte short or one byte long: each is dropped and every later frame still reads', () => {
  const a = { jsonrpc: '2.0', id: 1, result: 'a' };
  const b = { jsonrpc: '2.0', id: 2, result: 'b' };
  const c = { jsonrpc: '2.0', id: 3, result: 'c' };
  const d = { jsonrpc: '2.0', id: 4, result: 'd' };
  const wrongLength = (m, by) => {
    const body = JSON.stringify(m);
    return `Content-Length: ${Buffer.byteLength(body) + by}\r\n\r\n${body}`;
  };
  // A stray line on stdout before the first frame.
  {
    const bad = [];
    const r = new FrameReader((why) => bad.push(why));
    assert.deepEqual(r.push('Warning: x\n' + frame(a) + frame(b) + frame(c)), [a, b, c]);
    assert.equal(bad.length, 1, bad.join(' | '));
    assert.deepEqual(r.push(frame(d)), [d], 'later pushes read too');
  }
  // A stray line between frames, split across pushes.
  {
    const r = new FrameReader();
    const bytes = frame(a) + 'npm warn something\r\n' + frame(b) + frame(c);
    assert.deepEqual([...r.push(bytes.slice(0, 40)), ...r.push(bytes.slice(40))], [a, b, c]);
  }
  // One byte short: the bad frame is lost, every frame after it reads.
  for (const by of [-1, 1]) {
    const bad = [];
    const r = new FrameReader((why) => bad.push(why));
    const got = r.push(frame(a) + wrongLength(b, by) + frame(c) + frame(d));
    assert.deepEqual(got.slice(0, 1), [a], `by ${by}`);
    assert.deepEqual(got.slice(-2), [c, d], `by ${by}: ${JSON.stringify(got)}`);
    assert.ok(bad.length >= 1, `by ${by}: reported`);
    assert.deepEqual(r.push(frame(a)), [a], `by ${by}: later pushes read too`);
  }
  // One byte long, with the next frame only arriving later.
  {
    const r = new FrameReader();
    const got = [...r.push(frame(a) + wrongLength(b, 1)), ...r.push(frame(c)), ...r.push(frame(d))];
    assert.deepEqual(got, [a, c, d]);
  }
});

test('a large frame in many small chunks reads back whole', () => {
  const big = { jsonrpc: '2.0', id: 9, result: 'x'.repeat(4 * 1024 * 1024) };
  const bytes = Buffer.from(frame(big) + frame({ jsonrpc: '2.0', id: 10, result: null }), 'utf8');
  const r = new FrameReader();
  const got = [];
  for (let at = 0; at < bytes.length; at += 64 * 1024) {
    got.push(...r.push(bytes.subarray(at, at + 64 * 1024)));
  }
  assert.equal(got.length, 2);
  assert.equal(got[0].result.length, big.result.length);
  assert.equal(got[1].id, 10);
});

// ---------- permission answers ----------

const root = path.resolve('/w/proj');
const inFolder = (p) => {
  const rel = path.relative(root, path.resolve(root, p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

test('each mode that does not ask answers as its per-message flags allowed, inside the session folder only; never reject', () => {
  const ask = (mode, req) => permissionAnswer(mode, req, inFolder).kind;
  const read = { kind: 'read', path: path.join(root, 'notes.txt') };
  const readOut = { kind: 'read', path: path.resolve('/elsewhere/x.txt') };
  const write = { kind: 'write', fileName: path.join(root, 'out.txt') };
  const shell = { kind: 'shell', fullCommandText: 'echo hi', possiblePaths: ['out.txt'] };
  const shellOut = { kind: 'shell', possiblePaths: [path.resolve('/etc/hosts')] };
  const yes = 'approve-once';
  const no = 'user-not-available';
  assert.deepEqual(['read', 'edits', 'all'].map((m) => ask(m, read)), [yes, yes, yes]);
  assert.deepEqual(['read', 'edits', 'all'].map((m) => ask(m, readOut)), [no, no, no]);
  assert.deepEqual(['read', 'edits', 'all'].map((m) => ask(m, write)), [no, yes, yes]);
  assert.deepEqual(['read', 'edits', 'all'].map((m) => ask(m, shell)), [no, no, yes]);
  assert.equal(ask('all', shellOut), no);
  assert.deepEqual(['read', 'edits', 'all'].map((m) => ask(m, { kind: 'mcp' })), [no, no, yes]);
  for (const kind of ['url', 'extension-launch', 'something-new', undefined]) {
    assert.equal(ask('all', { kind }), no, String(kind));
  }
  // A hook that asks wants a person: Allow all tools has a card for it (SA-888), and the two that allow less decline it.
  const hook = { kind: 'hook', toolName: 'bash' };
  assert.deepEqual(['read', 'edits'].map((m) => ask(m, hook)), [no, no]);
  for (const req of [hook, { ...hook, managedApprovalRequired: true }]) assert.equal(permissionAnswer('all', req, inFolder), 'ask');
  assert.equal(ask('all', { ...read, managedApprovalRequired: true }), no);
  // One write can change several files: one of them outside the folder is enough to decline it.
  const twoFiles = { ...write, fileEdits: [{ after: { path: 'out.txt', content: 'a' } }, { after: { path: path.resolve('/elsewhere/b.txt'), content: 'b' } }] };
  assert.deepEqual(['read', 'edits', 'all'].map((m) => ask(m, twoFiles)), [no, no, no]);
});

/** A diff of `file` as Copilot CLI 1.0.123 writes one: the whole path after `a/`, with forward slashes. */
const diffOf = (file, from = file) => {
  const spell = (p) => p.replace(/\\/g, '/').replace(/^\//, '');
  return `\ndiff --git a/${spell(from)} b/${spell(file)}\nindex 0000000..0000000 100644\n--- a/${spell(from)}\n+++ b/${spell(file)}\n@@ -1 +1 @@\n-a\n+b\n`;
};

const insideFile = path.join(root, 'a.txt');
const outsideFile = path.resolve('/elsewhere/old.txt').replace(/\\/g, '/');
const bareWrite = { kind: 'write', fileName: insideFile, canOfferSessionApproval: true };
/** `fileEdits` of a shape not known here. */
const oddEdits = [{ after: { uri: 'a.txt' } }];

for (const [what, ask] of [
  ['a rename from outside', { diff: `diff --git a/old.txt b/a.txt\nsimilarity index 90%\nrename from ${outsideFile}\nrename to a.txt\n@@ -1 +1 @@\n-a\n+b\n` }],
  ['a move from outside, spelled as Copilot CLI does', { diff: diffOf(insideFile, outsideFile) }],
  ['a second file outside', { diff: diffOf(insideFile) + diffOf(outsideFile) }],
  ['a second file outside, with fileEdits of a shape not known', { fileEdits: oddEdits, diff: diffOf(insideFile) + diffOf(outsideFile) }],
]) {
  test(`a write whose diff alone names a path outside the folder is not approved, now or for the session: ${what}`, () => {
    const req = { ...bareWrite, ...ask };
    assert.deepEqual(['read', 'edits', 'all'].map((m) => permissionAnswer(m, req, inFolder).kind), Array(3).fill('user-not-available'));
    assert.equal(permissionAnswer('ask', req, inFolder), 'ask');
    assert.equal(sessionApproval(req, inFolder), undefined);
    assert.equal(outsidePath(req, inFolder)?.replace(/\\/g, '/'), outsideFile);
  });
}

test('a write with no fileEdits is approved by a diff whose paths are all inside; one that names a file in a way not understood is not', () => {
  const plain = { ...bareWrite, diff: diffOf(insideFile) };
  for (const ask of [plain, { ...plain, fileEdits: oddEdits }]) {
    assert.deepEqual(['edits', 'all'].map((m) => permissionAnswer(m, ask, inFolder).kind), ['approve-once', 'approve-once']);
    assert.deepEqual(sessionApproval(ask, inFolder)?.keys, ['write']);
    assert.equal(outsidePath(ask, inFolder), undefined);
  }
  for (const more of [{ fileEdits: oddEdits }, { fileEdits: {} }, { diff: 'moved somewhere else' }]) {
    assert.equal(permissionAnswer('edits', { ...bareWrite, ...more }, inFolder).kind, 'user-not-available', JSON.stringify(more));
    assert.equal(sessionApproval({ ...bareWrite, ...more }, inFolder), undefined, JSON.stringify(more));
  }
});

/** A write as Copilot CLI 1.0.123 asks for it, from `from` to `to` (one of them missing for a new or a deleted file). */
function writeOf(from, to) {
  const spell = (p) => p.replace(/\\/g, '/').replace(/^\//, '');
  const [a, b] = [spell(from ?? to), spell(to ?? from)];
  const mode = !from ? 'create file mode 100644\nindex 0000000..0000000' : !to ? 'deleted file mode 100644\nindex 0000000..0000000' : 'index 0000000..0000000 100644';
  const hunk = !from ? 'copilot:whole-file-v1\n@@ -1,0 +1,1 @@\n+b\n\n' : !to ? '@@ -1,1 +1,0 @@\n-a\n' : '@@ -1,1 +1,1 @@\n-a\n+b\n';
  return {
    kind: 'write',
    fileName: to ?? from,
    canOfferSessionApproval: true,
    diff: `\ndiff --git a/${a} b/${b}\n${mode}\n--- a/${from ? a : 'dev/null'}\n+++ b/${to ? b : 'dev/null'}\n${hunk}`,
    fileEdits: [{ ...(from ? { before: { path: from, content: 'a\n' } } : {}), ...(to ? { after: { path: to, content: 'b\n' } } : {}) }],
  };
}
const without = ({ fileEdits: _, ...ask }) => ask;
const folderOf = (p, folder) => (file) => {
  const rel = p.relative(folder, p.resolve(folder, file));
  return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
};
const modes = (ask, isIn) => ['read', 'edits', 'all'].map((m) => permissionAnswer(m, ask, isIn).kind);
const APPROVED = ['user-not-available', 'approve-once', 'approve-once'];
const DECLINED = Array(3).fill('user-not-available');

for (const [system, p, folder, elsewhere] of [
  ['Windows', path.win32, 'C:\\work\\my proj', 'C:\\elsewhere'],
  ['POSIX', path.posix, '/work/my proj', '/elsewhere'],
]) {
  const isIn = folderOf(p, folder);
  const [one, two] = [p.join(folder, 'a.txt'), p.join(folder, 'src', 'b.txt')];
  for (const [what, from, to] of [['a new file', undefined, one], ['an edit', one, one], ['a deletion', one, undefined], ['a move', one, two]]) {
    test(`${what} inside the folder stays approved, with fileEdits and without (${system})`, () => {
      const ask = writeOf(from, to);
      for (const req of [ask, without(ask)]) {
        assert.deepEqual(modes(req, isIn), APPROVED);
        assert.deepEqual(sessionApproval(req, isIn)?.keys, ['write']);
        assert.equal(outsidePath(req, isIn), undefined);
      }
    });
  }

  test(`a new file outside the folder, or a move to or from there, is declined, with fileEdits and without (${system})`, () => {
    const out = p.join(elsewhere, 'a.txt');
    for (const [from, to] of [[undefined, out], [out, one], [one, out]]) {
      for (const req of [writeOf(from, to), without(writeOf(from, to))]) {
        assert.deepEqual(modes(req, isIn), DECLINED, req.diff);
        assert.equal(sessionApproval(req, isIn), undefined);
        assert.equal(outsidePath(req, isIn)?.replace(/\\/g, '/'), out.replace(/\\/g, '/'));
      }
    }
  });
}

// How Copilot CLI spells a network path in a diff has not been seen, so each likely way is tried.
const SPELLINGS = {
  'forward slashes': (p) => p.replace(/\\/g, '/'),
  'one slash lost': (p) => p.replace(/\\/g, '/').slice(1),
  'both slashes lost': (p) => p.replace(/\\/g, '/').slice(2),
  'as it is': (p) => p,
  'mixed slashes': (p) => p.replace(/\\/g, '/').replace(/\/([^/]*)$/, '\\$1'),
  'another case for the server': (p) => p.replace(/\\/g, '/').replace(/^\/\/[^/]*/, (server) => server.toUpperCase()),
};
/** writeOf with the diff's network paths spelled by `spell`. */
function sharedWrite(from, to, spell) {
  const ask = writeOf(from, to);
  for (const p of new Set([from, to].filter(Boolean))) {
    const plain = p.replace(/\\/g, '/').replace(/^\//, '');
    const spelled = p.startsWith('\\\\') ? spell(p) : plain;
    ask.diff = ask.diff.split(plain + '\n').join(spelled + '\n').split(`a/${plain} b/`).join(`a/${spelled} b/`);
  }
  return ask;
}
const onWindows = (t) => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', real));
  Object.defineProperty(process, 'platform', { ...real, value: 'win32' });
};

for (const [where, folder, outside] of [
  ['a network share', '\\\\server\\share\\my proj', ['\\\\server\\other\\my proj\\a.txt', '\\\\server\\share\\my proj2\\a.txt', '\\\\server\\share\\my proj\\..\\a.txt', '\\\\elsewhere\\share\\my proj\\a.txt', 'C:\\my proj\\a.txt']],
  ['the top of a share', '\\\\server\\share\\', ['\\\\server\\other\\a.txt', '\\\\server\\share2\\a.txt', '\\\\elsewhere\\share\\a.txt']],
  ['WSL', '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj', ['\\\\wsl.localhost\\Debian\\home\\me\\proj\\a.txt', '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj2\\a.txt', '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj\\..\\a.txt']],
]) {
  const isIn = folderOf(path.win32, folder);
  const [one, two] = [path.win32.join(folder, 'a.txt'), path.win32.join(folder, 'src', 'B.txt')];
  for (const [how, spell] of Object.entries(SPELLINGS)) {
    test(`in ${where}, an edit, a new file, a deletion and a move are approved, each file named once with View diff: ${how}`, (t) => {
      onWindows(t);
      for (const [from, to] of [[one, one], [undefined, one], [one, undefined], [one, two]]) {
        const ask = sharedWrite(from, to, spell);
        assert.ok(ask.diff.includes(`b/${spell(to ?? from)}\n`), ask.diff);
        const files = [...new Set([to ?? from, from ?? to])];
        assert.deepEqual(modes(ask, isIn), APPROVED, ask.diff);
        assert.deepEqual(writeTargets(ask).paths, files, ask.diff);
        assert.deepEqual(sessionApproval(ask, isIn)?.keys, ['write'], ask.diff);
        assert.equal(copilotFiles(ask)?.length, 1, ask.diff);
        // With no fileEdits only the diff says where a moved file comes from.
        assert.deepEqual(modes(without(ask), isIn), APPROVED, ask.diff);
        assert.equal(writeTargets(without(ask)).paths.length, files.length, ask.diff);
      }
    });

    test(`in ${where}, a file on another share or outside the folder is declined, whatever names it: ${how}`, (t) => {
      onWindows(t);
      for (const out of outside) {
        const inside = sharedWrite(one, one, spell);
        const more = sharedWrite(out, out, spell).diff;
        for (const ask of [
          sharedWrite(undefined, out, spell),
          sharedWrite(out, one, spell),
          sharedWrite(one, out, spell),
          { ...inside, diff: inside.diff + more },
          // The two files spelled in different ways.
          ...Object.values(SPELLINGS).map((other) => ({ ...inside, diff: inside.diff + sharedWrite(out, out, other).diff })),
        ]) {
          for (const req of [ask, without(ask)]) {
            assert.deepEqual(modes(req, isIn), DECLINED, req.diff);
            assert.equal(sessionApproval(req, isIn), undefined, req.diff);
          }
        }
        assert.equal(copilotFiles({ ...inside, diff: inside.diff + more }), undefined, more);
      }
    });
  }
}

test('in a folder on a drive, a path that may be on a share is declined', (t) => {
  onWindows(t);
  const isIn = folderOf(path.win32, 'C:\\work');
  const ask = writeOf('C:\\work\\a.txt', 'C:\\work\\a.txt');
  assert.deepEqual(modes(ask, isIn), APPROVED);
  for (const other of ['server/share/x.txt', '/server/share/x.txt', '//server/share/x.txt', '\\\\server\\share\\x.txt']) {
    const both = { ...ask, diff: ask.diff + headers(other, other) };
    assert.deepEqual(modes(both, isIn), DECLINED, other);
    assert.deepEqual(modes(without(both), isIn), DECLINED, other);
    assert.equal(copilotFiles(both), undefined, other);
  }
});

const posixIn = folderOf(path.posix, '/w/proj');
const headers = (from, to) => `--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-a\n+b\n`;

test("on POSIX, headers relative to the session's folder are the file they end, not one at the root", () => {
  const edit = { ...writeOf('/w/proj/src/a.txt', '/w/proj/src/a.txt'), diff: headers('src/a.txt', 'src/a.txt') };
  assert.deepEqual(modes(edit, posixIn), APPROVED);
  assert.deepEqual(modes(without(edit), posixIn), APPROVED);
  assert.deepEqual(modes({ ...writeOf('/w/proj/old.txt', '/w/proj/a.txt'), diff: headers('old.txt', 'a.txt') }, posixIn), APPROVED);
});

test('on POSIX, a header that may name a file at the root is not taken for one in the folder', () => {
  // The whole path is in the diff too, so the short one is /etc/x.
  assert.equal(outsidePath({ kind: 'write', fileName: '/w/proj/etc/x', diff: headers('etc/x', 'w/proj/etc/x') }, posixIn), '/etc/x');
  const edit = writeOf('/w/proj/a.txt', '/w/proj/a.txt');
  for (const req of [
    { ...without(edit), diff: headers('etc/x', 'a.txt') },
    // Good fileEdits do not say what it is either.
    { ...edit, diff: headers('a.txt', 'a.txt') + headers('etc/x', 'etc/x') },
  ]) {
    assert.deepEqual(modes(req, posixIn), DECLINED, req.diff);
    assert.equal(sessionApproval(req, posixIn), undefined, req.diff);
  }
});

test('beside a relative fileName, a header that may name a file at the root is declined on POSIX only', (t) => {
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  t.after(() => Object.defineProperty(process, 'platform', real));
  const ask = { kind: 'write', fileName: 'a.txt', canOfferSessionApproval: true, diff: headers('a.txt', 'a.txt') };
  const more = { ...ask, diff: ask.diff + headers('etc/x', 'etc/x') };
  for (const [platform, answer] of [['linux', DECLINED], ['win32', APPROVED]]) {
    Object.defineProperty(process, 'platform', { ...real, value: platform });
    assert.deepEqual(modes(ask, posixIn), APPROVED, platform);
    assert.deepEqual(modes(more, posixIn), answer, platform);
    assert.equal(!!sessionApproval(more, posixIn), platform === 'win32', platform);
  }
});

test('a "Binary files" line that names a file outside the folder declines the write', () => {
  const ask = { ...bareWrite, diff: `${diffOf(insideFile)}Binary files a/${outsideFile} and b/${outsideFile} differ\n` };
  assert.deepEqual(modes(ask, inFolder), DECLINED);
  assert.equal(sessionApproval(ask, inFolder), undefined);
  assert.equal(outsidePath(ask, inFolder), outsideFile);
});

test('Ask me approves reads in the session folder, declines a request with no kind, and asks about everything else', () => {
  const ask = (req) => permissionAnswer('ask', req, inFolder);
  const read = { kind: 'read', path: 'notes.txt' };
  assert.deepEqual(ask(read), { kind: 'approve-once' });
  for (const req of [
    { kind: 'read', path: path.resolve('/elsewhere/x.txt') },
    { kind: 'read' },
    { ...read, managedApprovalRequired: true },
    { ...read, requestSandboxBypass: true },
    { kind: 'write', fileName: 'out.txt' },
    { kind: 'shell', fullCommandText: 'echo hi', commands: [{ identifier: 'echo', readOnly: true }] },
    { kind: 'mcp', serverName: 's', toolName: 't', readOnly: true },
    { kind: 'url', url: 'https://example.com' },
    { kind: 'hook', toolName: 'view' },
    { kind: 'something-new' },
  ]) {
    assert.equal(ask(req), 'ask', JSON.stringify(req));
  }
  for (const kind of [undefined, '', 7]) {
    assert.deepEqual(ask({ kind }), { kind: 'user-not-available' });
  }
});

test('outsidePath names the first path outside the folder that a read, a write or a command reaches', () => {
  const out = path.resolve('/elsewhere/x.txt');
  assert.equal(outsidePath({ kind: 'read', path: 'notes.txt' }, inFolder), undefined);
  assert.equal(outsidePath({ kind: 'read', path: out }, inFolder), out);
  assert.equal(outsidePath({ kind: 'write', fileName: 'a.txt' }, inFolder), undefined);
  assert.equal(outsidePath({ kind: 'write', fileName: 'a.txt', fileEdits: [{ before: { path: 'a.txt', content: '' }, after: { path: out, content: '' } }] }, inFolder), out, 'where a move ends up');
  assert.equal(outsidePath({ kind: 'shell', possiblePaths: ['a.txt', out] }, inFolder), out);
  assert.equal(outsidePath({ kind: 'shell' }, inFolder), undefined);
  assert.equal(outsidePath({ kind: 'mcp', path: out }, inFolder), undefined);
});

test('Allow for this session is offered only for what is safe to stop asking about, and covers no more than it says', () => {
  const keys = (req) => sessionApproval(req, inFolder)?.keys;
  const out = path.resolve('/elsewhere/x.txt');
  const write = { kind: 'write', fileName: 'out.txt', canOfferSessionApproval: true, fileEdits: [{ after: { path: 'out.txt', content: '' } }] };
  const shell = { kind: 'shell', commands: [{ identifier: 'git' }, { identifier: 'npm' }, { identifier: 'git' }], possiblePaths: ['src'], possibleUrls: [], canOfferSessionApproval: true };
  assert.deepEqual(keys(write), ['write']);
  assert.deepEqual(keys(shell), ['shell:git', 'shell:npm']);
  // The words say how much that is: the subcommand where Copilot CLI names one, else whatever the program is given.
  const words = (...ids) => sessionApproval({ ...shell, commands: ids.map((identifier) => ({ identifier })) }, inFolder).text;
  assert.equal(words('git status'), "anything run with git status, unless Copilot CLI spots a path outside the session's folder in it");
  assert.match(words('git status', 'node'), /^anything run with git status or node, unless /);
  assert.deepEqual(keys({ kind: 'mcp', serverName: 's', toolName: 't' }), ['mcp:s/t']);
  assert.deepEqual(keys({ kind: 'custom-tool', toolName: 't' }), ['custom-tool:t']);
  assert.deepEqual(keys({ kind: 'memory' }), ['memory']);
  for (const req of [
    { ...write, canOfferSessionApproval: false },
    { ...write, canOfferSessionApproval: undefined },
    { ...write, fileName: out },
    { ...write, fileName: undefined },
    { ...write, fileEdits: undefined },
    { ...write, fileEdits: undefined, diff: '+hi' },
    { ...write, fileEdits: [{ before: { path: 'out.txt', content: '' }, after: { path: out, content: '' } }] },
    { ...write, managedApprovalRequired: true },
    { ...write, requestSandboxBypass: true },
    { ...shell, canOfferSessionApproval: undefined },
    { ...shell, commands: [] },
    { ...shell, commands: [{ identifier: 'git' }, {}] },
    { ...shell, possiblePaths: [out] },
    { ...shell, possiblePaths: undefined },
    { ...shell, possiblePaths: null },
    { ...shell, possibleUrls: [{ url: 'https://example.com' }] },
    { ...shell, hasWriteFileRedirection: true },
    { ...shell, warning: 'This deletes files.' },
    { kind: 'mcp', serverName: 's' },
    { kind: 'mcp', serverName: 's', toolName: 't', canOfferSessionApproval: false },
    { kind: 'read', path: out },
    { kind: 'url', url: 'https://example.com' },
    { kind: 'hook', toolName: 'view' },
    { kind: 'something-new' },
  ]) {
    assert.equal(keys(req), undefined, JSON.stringify(req));
  }
});

test("a hook's own question is answered in the words Copilot CLI's terminal uses; every other kind as it is", () => {
  assert.deepEqual(wireAnswer('hook', { kind: 'approve-once', approvedInteractively: true }), { kind: 'approved' });
  assert.deepEqual(wireAnswer('hook', { kind: 'reject', feedback: 'no' }), { kind: 'denied-interactively-by-user', feedback: 'no' });
  assert.deepEqual(wireAnswer('hook', { kind: 'user-not-available' }), { kind: 'user-not-available' });
  assert.deepEqual(wireAnswer('write', { kind: 'reject', feedback: 'no' }), { kind: 'reject', feedback: 'no' });
});

// ---------- a fake runtime ----------

/**
 * A runtime child: answers requests by `replies` (method → result, or a function of params; an Error answers with an
 * error), records every request, and lets a test push session events. Its session is in the `manual` permission mode,
 * and the user has the sandbox off.
 */
function fakeRuntime(replies = {}) {
  replies = { [GET_MODE]: { mode: 'manual' }, [SETTINGS]: settingsOf({ enabled: false }), [GET_STATE]: { config: { enabled: false } }, ...replies };
  const child = new EventEmitter();
  const reader = new FrameReader();
  child.requests = [];
  child.replies = replies;
  child.killed = 0;
  child.pid = 777;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    write(s) {
      for (const msg of reader.push(s)) {
        child.requests.push(msg);
        if (msg.id === undefined || !msg.method) {
          continue;
        }
        let reply = replies[msg.method];
        if (typeof reply === 'function') {
          reply = reply(msg.params, child, msg.id);
        }
        if (reply === 'hang') {
          continue;
        }
        const out = reply instanceof Error ? { jsonrpc: '2.0', id: msg.id, error: { code: reply.code ?? -32603, message: reply.message } } : { jsonrpc: '2.0', id: msg.id, result: reply ?? null };
        setImmediate(() => child.stdout.emit('data', Buffer.from(frame(out))));
      }
      return true;
    },
    end() {
      child.ended = true;
    },
    on() {},
  };
  child.kill = () => {
    child.killed++;
    setImmediate(() => child.emit('exit', null, 'SIGTERM'));
  };
  child.event = (event, sessionId = 'sess-1') => child.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', method: 'session.event', params: { sessionId, event } })));
  // Without the reads around each message, of the user's settings, the permission mode, the sandbox and what runs in the
  // background, which have tests of their own.
  child.methods = () => child.requests.filter((m) => m.method && ![SETTINGS, GET_MODE, GET_STATE, TASKS].includes(m.method)).map((m) => m.method);
  return child;
}

const IS_TRUSTED = 'session.permissions.folderTrust.isTrusted';
const ADD_SESSION = 'session.permissions.folderTrust.addSessionTrusted';
const ADD = 'session.permissions.folderTrust.addTrusted';
const UPDATE = 'session.options.update';
const SETTINGS = 'user.settings.get';
const GET_STATE = 'session.sandbox.getState';
const HOST = 'sandbox.getHostSupport';
/** Copilot CLI's own sandbox settings, as 1.0.123 gives them under `default`; not all of them. */
const SANDBOX_DEFAULTS = { enabled: false, addCurrentWorkingDirectory: true, allowBypass: true, auth: { git: true, gh: true }, userPolicy: { network: { allowOutbound: true, allowLocalNetwork: true } } };
/** A `user.settings.get` reply for a user who has `value` under `sandbox`. */
const settingsOf = (value, more = {}) => ({ settings: { sandbox: { value, default: SANDBOX_DEFAULTS, isDefault: false }, ...more } });
const TASKS = 'session.tasks.list';
const GET_MODE = 'session.permissions.getMode';
const CLEAR_MODE = 'session.permissions.clearResumeEscalation';
const ready = { connect: { ok: true, protocolVersion: 4, version: '1.0.123' }, [IS_TRUSTED]: { trusted: false } };

/** COPILOT_HOME of the chats under test. */
const HOME = path.resolve('/copilot-home');

function makeChat(child, extra = {}) {
  const calls = { unsent: [], log: [], spawned: [] };
  const timers = [];
  const chat = new CopilotChat({
    sessionId: 'sess-1',
    mode: 'read',
    runtime: true,
    launch: () => ({ exe: 'copilot', cwd: path.resolve('/w/proj') }),
    spawn: (exe, args, cwd, shell, env) => {
      calls.spawned.push({ exe, args, cwd, shell, env });
      return typeof child === 'function' ? child(args) : child;
    },
    onChange: () => undefined,
    onUnsent: (t) => calls.unsent.push(...t),
    // The process ids here are made up.
    isRunning: () => true,
    log: (l) => calls.log.push(l),
    env: { COPILOT_HOME: HOME },
    clock: {
      setTimeout: (f, ms) => {
        const t = { f, ms, done: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (t) => t && (t.done = true),
    },
    ...extra,
  });
  const fire = (ms) => {
    for (const t of timers.filter((x) => !x.done && x.ms === ms)) {
      t.done = true;
      t.f();
    }
  };
  return { chat, calls, fire };
}

const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 20) {
  for (let i = 0; i < n; i++) await tick();
}

/** Plays the fixture's turn on `child`, answering its permission requests through the chat. */
function playTurn(child, events = fixture.turn) {
  for (const e of events) child.event(e);
}

test('one process for every turn: spawned once with the runtime flags, resumed once, each message a session.send', async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': { sessionId: 'sess-1', modelState: { modelId: 'auto' } }, 'session.send': { messageId: 'm' } });
  const { chat, calls } = makeChat(child);
  chat.send('Read notes.txt and say what it holds.');
  assert.ok(chat.status.busy, 'starting counts as busy, so Stop is offered');
  await settle();
  assert.deepEqual(calls.spawned.map((s) => s.args), [[...RUNTIME_ARGS]]);
  assert.deepEqual(child.methods(), ['connect', 'session.resume', IS_TRUSTED, 'session.send']);
  const resume = child.requests.find((m) => m.method === 'session.resume').params;
  assert.equal(resume.sessionId, 'sess-1');
  assert.equal(resume.workingDirectory, path.resolve('/w/proj'));
  assert.deepEqual(resume.permissions, { request: true });
  assert.equal(child.requests.find((m) => m.method === 'session.send').params.prompt, 'Read notes.txt and say what it holds.');
  playTurn(child);
  await settle();
  // The read in the folder was approved; the write and the shell command were declined as prompt mode declines them.
  const answers = child.requests.filter((m) => m.method === 'session.permissions.handlePendingPermissionRequest').map((m) => [m.params.requestId, m.params.result.kind]);
  assert.deepEqual(answers, [
    ['req-read', 'approve-once'],
    ['req-write', 'user-not-available'],
    ['req-shell', 'user-not-available'],
  ]);
  assert.ok(!chat.status.busy && !chat.replying, 'session.idle ends the turn');
  assert.ok(chat.active, 'the runtime still holds the session between turns');
  const user = chat.live.pieces.find((p) => p.kind === 'user');
  assert.equal(user.uuid, 'rec-user-1', 'the bubble takes the log record id, so it hands over to the log');
  assert.ok(chat.live.pieces.some((p) => p.kind === 'text' && /plum/.test(p.text)));
  assert.ok(chat.live.pieces.some((p) => p.kind === 'notice' && /Declined/.test(p.text)), 'declined calls get the same note');
  chat.send('Thanks.');
  await settle();
  assert.equal(calls.spawned.length, 1, 'the second message went to the same process');
  assert.deepEqual(child.methods().filter((m) => m === 'session.resume' || m === 'session.send'), ['session.resume', 'session.send', 'session.send']);
});

test('a mode picked mid-turn answers the next request at once; a model pick goes through switchTo before the send', async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': { modelState: { modelId: 'auto' } }, 'session.send': {}, 'session.model.switchTo': (p) => ({ modelState: { modelId: p.modelId } }) });
  const { chat } = makeChat(child);
  chat.send('one');
  await settle();
  chat.setMode('all');
  child.event(fixture.turn.find((e) => e.type === 'permission.requested' && e.data.permissionRequest.kind === 'shell'));
  await settle();
  const last = child.requests.filter((m) => m.method === 'session.permissions.handlePendingPermissionRequest').at(-1);
  assert.equal(last.params.result.kind, 'approve-once');
  playTurn(child, [userRecord('u1', 'one'), ALL_IDLE]);
  await settle();
  chat.setModel('gpt-x');
  chat.setEffort('high');
  chat.send('two');
  await settle();
  const sw = child.requests.find((m) => m.method === 'session.model.switchTo');
  assert.deepEqual(sw.params, { sessionId: 'sess-1', modelId: 'gpt-x', reasoningEffort: 'high' });
  assert.deepEqual(child.methods().slice(-2), ['session.model.switchTo', 'session.send']);
});

test('an untested protocol version, or a runtime that fails its handshake, falls back to a process per message', async () => {
  for (const connect of [{ ok: true, protocolVersion: 5, version: '9.9.9' }, new Error('boom')]) {
    const runtime = fakeRuntime({ connect });
    const turns = [];
    const spawn = (args) => {
      if (args[0] === '--headless') {
        return runtime;
      }
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      c.stderr = new EventEmitter();
      c.stdin = { write: () => true, end: () => undefined, on: () => undefined };
      c.kill = () => undefined;
      turns.push(args);
      return c;
    };
    const { chat, calls } = makeChat(spawn);
    chat.send('hello');
    await settle();
    assert.equal(runtime.killed, 1, 'the runtime goes');
    assert.equal(turns.length, 1, 'the message ran as a process of its own');
    assert.equal(turns[0][0], '--resume=sess-1');
    assert.ok(chat.live.pieces.some((p) => p.kind === 'notice' && /process of its own/.test(p.text)));
    assert.equal(calls.unsent.length, 0);
  }
});

// SA-431: the agent vault server's --additional-mcp-config goes first on every process, the runtime and per message; its
// variables go with it (SA-523).
test('startWith arguments go first on the runtime and on each process per message, asked again at each start with whether a shell runs it', async () => {
  const lead = ['--additional-mcp-config', '@C:\\s\\agent-vault-0123456789ab.json'];
  const asked = [];
  const env = { SYNTHETIC: 'x' };
  const startWith = (shell) => {
    asked.push(shell);
    return { args: lead, env };
  };
  // The runtime.
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {} });
  const { chat, calls } = makeChat(child, { startWith, launch: () => ({ exe: 'copilot.cmd', cwd: path.resolve('/w/proj'), shell: true }) });
  chat.send('one');
  await settle();
  assert.deepEqual(calls.spawned.map((s) => s.args), [[...lead, ...RUNTIME_ARGS]]);
  assert.deepEqual(calls.spawned.map((s) => s.env), [env]);
  assert.deepEqual(asked, [true]);
  assert.ok(calls.log.some((l) => l.includes(`${lead.join(' ')} --headless`)), 'the log names them');
  // A runtime that falls back: the per-message process gets them too.
  const runtime = fakeRuntime({ connect: { ok: true, protocolVersion: 5 } });
  const turns = [];
  const spawn = (args) => {
    if (args.includes('--headless')) {
      return runtime;
    }
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stdin = { write: () => true, end: () => undefined, on: () => undefined };
    c.kill = () => undefined;
    turns.push(args);
    return c;
  };
  asked.length = 0;
  const fb = makeChat(spawn, { startWith });
  fb.chat.send('hello');
  await settle();
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].slice(0, 3), [...lead, '--resume=sess-1']);
  assert.deepEqual(fb.calls.spawned.map((s) => s.env), [env, env]);
  assert.deepEqual(asked, [false, false], 'asked for the runtime, then for the process');
  // None, or a hook that throws: the lines are as before.
  const plain = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {} });
  const p = makeChat(plain, {
    startWith: () => {
      throw new Error('no');
    },
  });
  p.chat.send('x');
  await settle();
  assert.deepEqual(p.calls.spawned.map((s) => [s.args, s.env]), [[[...RUNTIME_ARGS], undefined]]);
});

test("onMcpStatus gets each server's status record, during a turn and between turns", async () => {
  const records = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'copilot-mcp-status', 'records.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {} });
  const seen = [];
  const { chat } = makeChat(child, { onMcpStatus: (ev) => seen.push(ev.data?.status ?? ev.data) });
  chat.send('one');
  await settle();
  child.event(records[0]);
  child.event(records[1]);
  child.event(records[3]);
  playTurn(child, [userRecord('u1', 'one'), ALL_IDLE]);
  await settle();
  assert.ok(!chat.status.busy);
  child.event(records[4]);
  await settle();
  assert.deepEqual(seen, ['pending', 'connected', 'failed'], 'tools_loaded is not a status record');
  // A hook that throws costs nothing but a log line.
  const c2 = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {} });
  const t2 = makeChat(c2, {
    onMcpStatus: () => {
      throw new Error('bad hook');
    },
  });
  t2.chat.send('two');
  await settle();
  c2.event(records[1]);
  await settle();
  assert.ok(t2.calls.log.some((l) => /bad hook/.test(l)));
  assert.ok(t2.chat.status.busy, 'the turn goes on');
});

test('Stop asks the runtime to abort; a turn not ended ABORT_WAIT_MS later has its process killed', async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {}, 'session.abort': { success: true } });
  const { chat, fire, calls } = makeChat(child);
  chat.send('long one');
  await settle();
  child.event({ type: 'user.message', id: 'rec-u', data: { content: 'long one' } });
  chat.interrupt();
  await settle();
  assert.ok(child.methods().includes('session.abort'));
  assert.equal(child.killed, 0);
  fire(ABORT_WAIT_MS);
  await settle();
  assert.equal(child.killed, 1, 'no idle came: the runtime is killed');
  assert.ok(!chat.status.busy && !chat.active, 'the turn ended with the process, and nothing holds the session');
  assert.deepEqual(calls.unsent, [], 'the message was taken, so it stays sent');
});

test('Stop before the message is taken: the abort drops it, and it goes back to the box', async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {}, 'session.abort': (p, c) => (setImmediate(() => c.event({ type: 'session.idle', data: { aborted: true } })), { success: true }) });
  const { chat, calls } = makeChat(child);
  chat.send('never taken');
  await settle();
  chat.interrupt();
  await settle();
  assert.deepEqual(calls.unsent, ['never taken']);
  assert.equal(child.killed, 0, 'it ended in time');
  assert.ok(chat.active, 'the runtime stays for the next message');
});

test('a refused model: the session.error ends the turn as failed and the message goes back, as in prompt mode', async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': { modelState: { modelId: 'auto' } }, 'session.send': {}, 'session.model.switchTo': (p) => ({ modelState: { modelId: p.modelId } }) });
  const refusedTo = [];
  const { chat, calls } = makeChat(child, { model: 'gpt-gone', onModelRefused: (r, now) => refusedTo.push([r, now]) });
  chat.send('hi');
  await settle();
  child.event({ type: 'session.error', id: 'rec-e', data: { errorType: 'query', message: 'Execution failed: Model "gpt-gone" is not available.' } });
  child.event({ type: 'session.idle', data: {} });
  await settle();
  assert.deepEqual(calls.unsent, ['hi']);
  assert.deepEqual(refusedTo, [['gpt-gone', 'auto']], 'back on the model the session was on');
  assert.ok(chat.status.lastTurn.error);
});

test('a new session tab creates its session in the runtime and binds it once the message is taken', async () => {
  const child = fakeRuntime({ ...ready, 'session.create': (p) => ({ sessionId: p.sessionId }), 'session.send': {} });
  const bound = [];
  const { chat } = makeChat(child, { sessionId: undefined, onSessionId: (id) => bound.push(id) });
  chat.send('start');
  await settle();
  const create = child.requests.find((m) => m.method === 'session.create').params;
  assert.match(create.sessionId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(bound, [], 'not bound before the message is taken');
  child.event({ type: 'user.message', id: 'rec-u', data: { content: 'start' } }, create.sessionId);
  await settle();
  assert.deepEqual(bound, [create.sessionId]);
});

test('ending the chat detaches the session and shuts the runtime down; one that does not exit is killed', async () => {
  for (const exits of [true, false]) {
    const child = fakeRuntime({
      ...ready,
      'session.resume': {},
      'session.send': {},
      'session.detach': { success: true },
      'runtime.shutdown': (p, c) => {
        if (exits) {
          setImmediate(() => c.emit('exit', 0, null));
        }
        return null;
      },
    });
    const { chat, fire } = makeChat(child);
    chat.send('hi');
    await settle();
    playTurn(child, [userRecord('u1', 'hi'), ALL_IDLE]);
    await settle();
    let ended = false;
    void chat.end().then(() => (ended = true));
    await settle();
    assert.deepEqual(child.methods().slice(-2), ['session.detach', 'runtime.shutdown']);
    if (!exits) {
      assert.ok(!ended);
      fire(RUNTIME_CLOSE_MS);
      await settle();
      assert.equal(child.killed, 1);
    }
    assert.ok(ended, `end() resolved (exits: ${exits})`);
    assert.ok(!chat.active);
  }
});

test('Stop It Now (Resume, Continue in terminal) and closing the tab mid-turn, or while starting, leave no runtime running', async () => {
  const runtime = () =>
    fakeRuntime({
      ...ready,
      'session.resume': {},
      'session.send': {},
      'session.abort': (p, c) => (setImmediate(() => c.event({ type: 'session.idle', data: { aborted: true } })), { success: true }),
      'session.detach': { success: true },
      'runtime.shutdown': (p, c) => (setImmediate(() => c.emit('exit', 0, null)), null),
    });
  for (const how of ['stopNow', 'dispose']) {
    const child = runtime();
    const { chat } = makeChat(child);
    chat.send('long one');
    await settle();
    child.event({ type: 'user.message', id: 'rec-u', data: { content: 'long one' } });
    let ended = false;
    void (how === 'stopNow' ? chat.stopNow() : chat.dispose(0)).then(() => (ended = true));
    await settle(16);
    assert.deepEqual(child.methods().slice(-3), ['session.abort', 'session.detach', 'runtime.shutdown'], how);
    assert.equal(child.killed, 0, `${how}: it shut down by itself`);
    assert.ok(ended && !chat.active && chat.pid === undefined, `${how}: nothing holds the session`);
  }
  // Still starting: the runtime is killed at once, since nothing was sent.
  const starting = fakeRuntime({ connect: 'hang' });
  const { chat } = makeChat(starting);
  chat.send('early');
  await settle();
  let ended = false;
  void chat.stopNow().then(() => (ended = true));
  await settle();
  assert.equal(starting.killed, 1);
  assert.ok(ended && !chat.active);
});

test('Stop, Stop It Now and closing the tab before the send, with session.resume never answering, kill the runtime', async () => {
  for (const how of ['interrupt', 'stopNow', 'dispose']) {
    const child = fakeRuntime({ ...ready, 'session.resume': 'hang', 'session.send': {} });
    const { chat, calls, fire } = makeChat(child);
    chat.send('never sent');
    await settle();
    assert.deepEqual(child.methods(), ['connect', 'session.resume'], how);
    let ended = false;
    if (how === 'interrupt') {
      chat.interrupt();
    } else {
      void (how === 'stopNow' ? chat.stopNow() : chat.dispose(0)).then(() => (ended = true));
    }
    await settle();
    assert.equal(child.killed, 0, `${how}: the resume gets ABORT_WAIT_MS to answer`);
    assert.ok(!child.methods().includes('session.abort'), `${how}: nothing to abort`);
    fire(ABORT_WAIT_MS);
    await settle();
    assert.equal(child.killed, 1, `${how}: killed`);
    assert.ok(!chat.status.busy && !chat.active && chat.pid === undefined, `${how}: nothing holds the session`);
    assert.deepEqual(calls.unsent, ['never sent'], `${how}: the message is back in the box`);
    assert.ok(!child.methods().includes('session.send'), `${how}: never sent`);
    if (how !== 'interrupt') {
      assert.ok(ended, `${how}: resolved`);
    }
  }
});

test('Stop before the send, with the resume answering in time: no kill, and the runtime stays', async () => {
  let answer;
  const child = fakeRuntime({
    ...ready,
    'session.resume': (p, c, id) => {
      answer = () => c.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result: {} })));
      return 'hang';
    },
    'session.send': {},
  });
  const { chat, calls, fire } = makeChat(child);
  chat.send('stopped early');
  await settle();
  chat.interrupt();
  answer();
  await settle();
  fire(ABORT_WAIT_MS);
  await settle();
  assert.equal(child.killed, 0);
  assert.deepEqual(calls.unsent, ['stopped early']);
  assert.ok(chat.active && !chat.status.busy);
  assert.ok(!child.methods().includes('session.send'));
});

// ---------- Copilot CLI's folder trust (docs/dev/copilot-chat.md, "Folder trust") ----------

const OPENING = {
  enableConfigDiscovery: false,
  skills: { directories: [path.join(HOME, 'skills')] },
  agents: { directories: [path.join(HOME, 'agents')] },
  hooks: { enableRepositoryHooks: false },
  tools: { excludedTools: ['lsp'] },
};
const TRUSTED = { enableConfigDiscovery: true, hooks: { enableRepositoryHooks: true }, tools: { excludedTools: [] } };
/** The options in OPENING, as `params` has them. */
const optionsOf = (params) => Object.fromEntries(Object.keys(OPENING).map((k) => [k, params[k]]));
const notices = (chat) => chat.live.pieces.filter((p) => p.kind === 'notice').map((p) => p.text);
const opened = { 'session.resume': (p) => ({ sessionId: p.sessionId }), 'session.create': (p) => ({ sessionId: p.sessionId }), 'session.send': {} };

for (const how of ['session.resume', 'session.create']) {
  const sessionId = how === 'session.resume' ? 'sess-1' : undefined;
  /** The methods after the handshake, and the options the session was opened with and given later. */
  const seen = (child) => {
    const open = child.requests.find((m) => m.method === how).params;
    return { methods: child.methods().slice(1), open: optionsOf(open), id: open.sessionId };
  };

  test(`${how}: a folder trusted in Copilot CLI gets its repository options before the message, asked once per session`, async () => {
    const child = fakeRuntime({ ...ready, ...opened, [IS_TRUSTED]: { trusted: true }, 'session.options.update': { success: true } });
    const { chat } = makeChat(child, { sessionId });
    chat.send('one');
    await settle(16);
    const { methods, open, id } = seen(child);
    assert.deepEqual(methods, [how, IS_TRUSTED, 'session.options.update', 'session.send']);
    assert.deepEqual(open, OPENING);
    assert.deepEqual(child.requests.find((m) => m.method === IS_TRUSTED).params, { sessionId: id, path: path.resolve('/w/proj') });
    assert.deepEqual(child.requests.find((m) => m.method === 'session.options.update').params, { sessionId: id, ...TRUSTED });
    child.event({ type: 'user.message', id: 'rec-u', data: { content: 'one' } }, id);
    child.event({ type: 'session.idle', data: {} }, id);
    await settle();
    chat.send('two');
    await settle(16);
    assert.deepEqual(child.methods().slice(5), ['session.send'], 'the open session is not asked about again');
  });

  for (const [what, answer] of [
    ['not trusted', { trusted: false }],
    ['an error', new Error('boom')],
    ['a method it does not have', Object.assign(new Error('Unhandled method'), { code: -32601 })],
    ['no answer in it', {}],
    ['an empty reply', null],
    ['a yes in another form', { trusted: 'true' }],
  ]) {
    test(`${how}: ${what} leaves the options as the session was opened, and the message goes`, async () => {
      const child = fakeRuntime({ ...ready, ...opened, [IS_TRUSTED]: answer, 'session.options.update': { success: true } });
      const { chat, calls } = makeChat(child, { sessionId });
      chat.send('one');
      await settle(16);
      const { methods, open } = seen(child);
      assert.deepEqual(methods, [how, IS_TRUSTED, 'session.send']);
      assert.deepEqual(open, OPENING);
      assert.deepEqual(calls.unsent, []);
      // The tab says so when Copilot CLI did not answer, once for the session.
      const said = what === 'not trusted' ? [] : ["Copilot CLI didn't say whether it trusts this folder, so this chat has only your own skills and custom agents."];
      assert.deepEqual(notices(chat), said);
      child.event({ type: 'user.message', id: 'rec-u', data: { content: 'one' } }, child.requests.find((m) => m.method === how).params.sessionId);
      child.event({ type: 'session.idle', data: {} }, child.requests.find((m) => m.method === how).params.sessionId);
      await settle();
      chat.send('two');
      await settle(16);
      assert.deepEqual(child.methods().slice(4), ['session.send'], 'the open session is not asked about again');
    });
  }

  test(`${how}: a trust answer that does not come holds the message TRUST_WAIT_MS, and one that comes later changes nothing`, async () => {
    let late;
    const child = fakeRuntime({
      ...ready,
      ...opened,
      [IS_TRUSTED]: (p, c, id) => {
        late = () => c.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result: { trusted: true } })));
        return 'hang';
      },
    });
    const { chat, fire } = makeChat(child, { sessionId });
    chat.send('one');
    await settle(16);
    assert.deepEqual(seen(child).methods, [how, IS_TRUSTED]);
    fire(TRUST_WAIT_MS);
    await settle();
    assert.deepEqual(seen(child).methods, [how, IS_TRUSTED, 'session.send']);
    late();
    await settle();
    assert.ok(!child.methods().includes('session.options.update'));
    assert.equal(child.killed, 0);
  });

  test(`${how}: Stop during the trust check gives the message back unsent, and a check that never answers ends with the runtime`, async () => {
    for (const answers of [true, false]) {
      let answer;
      const child = fakeRuntime({
        ...ready,
        ...opened,
        [IS_TRUSTED]: (p, c, id) => {
          if (answer) {
            return { trusted: true };
          }
          answer = () => c.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result: { trusted: true } })));
          return 'hang';
        },
        'session.options.update': { success: true },
        'session.detach': { success: true },
      });
      const { chat, calls, fire } = makeChat(child, { sessionId });
      chat.send('stopped early');
      await settle(16);
      chat.interrupt();
      if (answers) {
        answer();
      }
      await settle(16);
      fire(ABORT_WAIT_MS);
      await settle(16);
      assert.equal(child.killed, answers ? 0 : 1);
      assert.deepEqual(calls.unsent, ['stopped early']);
      assert.ok(!chat.status.busy && chat.active === answers);
      assert.ok(!child.methods().includes('session.send'));
      if (!answers) {
        continue;
      }
      // The session a tab keeps is set up for its next message; a new one that took none is made again.
      chat.send('again');
      await settle(16);
      const after = child.methods().slice(1);
      const first = [how, IS_TRUSTED, 'session.options.update'];
      assert.deepEqual(after, sessionId ? [...first, 'session.send'] : [...first, 'session.detach', ...first, 'session.send']);
    }
  });
}

test('an options update that fails, is not confirmed or does not answer does not stop the message', async () => {
  for (const reply of [new Error('boom'), { success: false }, null, 'hang']) {
    const child = fakeRuntime({ ...ready, ...opened, [IS_TRUSTED]: { trusted: true }, 'session.options.update': reply });
    const { chat, calls, fire } = makeChat(child);
    chat.send('one');
    await settle(16);
    if (reply === 'hang') {
      assert.ok(!child.methods().includes('session.send'));
      fire(TRUST_WAIT_MS);
      await settle();
    }
    assert.deepEqual(child.methods().slice(-2), ['session.options.update', 'session.send']);
    assert.ok(calls.log.some((l) => /^Folder trust: trusted in Copilot CLI; .* left off\.$/.test(l)), calls.log.join('\n'));
    assert.deepEqual(notices(chat), ["Copilot CLI didn't confirm that this folder is trusted, so this chat has only your own skills and custom agents."]);
  }
});

test('a chat with no folder of its own does not ask, and keeps the options its session was opened with', async () => {
  const child = fakeRuntime({ ...ready, ...opened, [IS_TRUSTED]: { trusted: true }, 'session.options.update': { success: true } });
  const { chat } = makeChat(child, { launch: () => ({ exe: 'copilot' }) });
  chat.send('one');
  await settle(16);
  assert.deepEqual(child.methods(), ['connect', 'session.resume', 'session.send']);
});

// ---------- the session's own permission mode (docs/dev/copilot-chat.md, "The session's permission mode") ----------

/** A runtime whose session is in `mode` until it is cleared. */
function inMode(mode, replies = {}) {
  const state = { mode };
  const child = fakeRuntime({ ...trusting, [IS_TRUSTED]: { trusted: true }, [GET_MODE]: () => ({ mode: state.mode }), [CLEAR_MODE]: () => ((state.mode = 'manual'), { success: true }), ...replies });
  child.state = state;
  /** Every request after the handshake but those about the sandbox, so with the look at the mode. */
  child.all = () => child.requests.map((m) => m.method).filter((m) => !['connect', SETTINGS, GET_STATE, TASKS].includes(m));
  return child;
}
const CLEARED = (named) => `In the terminal, this session runs with ${named} permissions. Here, the permission button decides what Copilot asks you. The terminal keeps its setting.`;
const MAYBE_ITS_OWN = 'In the terminal, this session may run with permissions of its own. Here, the permission button decides what Copilot asks you. The terminal keeps its setting.';
const NOT_SWITCHED = /^Copilot CLI didn't switch this session to the permission button's setting, so your message wasn't sent\./;

for (const [mode, named] of [['allow-all', 'Allow All'], ['assisted', 'Assisted'], ['something-new', 'its own']]) {
  test(`a session in ${mode} is set to ask before its folder's trust and the message, checked at each message, and the tab says so once`, async () => {
    const child = inMode(mode);
    const { chat, calls } = makeChat(child);
    chat.send('one');
    await settle();
    assert.deepEqual(child.all(), ['session.resume', GET_MODE, CLEAR_MODE, GET_MODE, IS_TRUSTED, UPDATE, 'session.send']);
    assert.deepEqual(child.requests.find((m) => m.method === CLEAR_MODE).params, { sessionId: 'sess-1' });
    assert.deepEqual([notices(chat), calls.unsent], [[CLEARED(named)], []]);
    await endTurn(child);
    chat.send('two');
    await settle();
    assert.deepEqual(child.all().slice(7), [GET_MODE, 'session.send']);
    await endTurn(child);
    // Back in that mode by whatever way: cleared again, with no second note.
    child.state.mode = mode;
    chat.send('three');
    await settle();
    assert.deepEqual(child.all().slice(9), [GET_MODE, CLEAR_MODE, GET_MODE, 'session.send']);
    assert.deepEqual(notices(chat), []);
  });
}

test('a session whose mode is not known until it is cleared: the message goes, and the tab says once that the terminal may have its own', async () => {
  const noAnswer = Object.assign(new Error('boom'), { code: -32603 });
  for (const first of ['hang', noAnswer, null]) {
    const child = inMode('allow-all');
    const plain = child.replies[GET_MODE];
    child.replies[GET_MODE] = () => ((child.replies[GET_MODE] = plain), first);
    const { chat, calls, fire } = makeChat(child);
    chat.send('one');
    await settle();
    if (first === 'hang') {
      assert.deepEqual([child.all(), notices(chat)], [['session.resume', GET_MODE], []]);
      fire(MODE_WAIT_MS);
      await settle();
    }
    assert.deepEqual(child.all(), ['session.resume', GET_MODE, CLEAR_MODE, GET_MODE, IS_TRUSTED, UPDATE, 'session.send']);
    assert.deepEqual([notices(chat), calls.unsent], [[MAYBE_ITS_OWN], []]);
    await endTurn(child);
    // Named by now, but the tab has said it.
    child.state.mode = 'allow-all';
    chat.send('two');
    await settle();
    assert.deepEqual(child.all().slice(7), [GET_MODE, CLEAR_MODE, GET_MODE, 'session.send']);
    assert.deepEqual(notices(chat), []);
  }
});

test('a session in manual, resumed or new, is only looked at', async () => {
  for (const sessionId of ['sess-1', undefined]) {
    const child = inMode('manual');
    const { chat } = makeChat(child, { sessionId });
    chat.send('one');
    await settle();
    assert.deepEqual(child.all(), [sessionId ? 'session.resume' : 'session.create', GET_MODE, IS_TRUSTED, UPDATE, 'session.send']);
    assert.deepEqual(notices(chat), []);
  }
});

for (const [what, replies] of [
  ['a clear that changes nothing', { [CLEAR_MODE]: { success: true } }],
  ['a clear that fails', { [CLEAR_MODE]: new Error('boom') }],
  ['a clear it does not have', { [CLEAR_MODE]: Object.assign(new Error('Unhandled method'), { code: -32601 }) }],
  ['a clear with no answer', { [CLEAR_MODE]: 'hang' }],
  ['a mode it cannot be asked for', { [GET_MODE]: Object.assign(new Error('Unhandled method'), { code: -32601 }) }],
  ['an empty answer about the mode', { [GET_MODE]: null }],
  ['a mode in another form', { [GET_MODE]: { mode: { kind: 'manual' } } }],
  ['no answer about the mode', { [GET_MODE]: 'hang' }],
]) {
  test(`${what}: the message goes back unsent, nothing of the folder is loaded, and the next one tries again`, async () => {
    const child = inMode('allow-all', replies);
    const { chat, calls, fire } = makeChat(child);
    for (const text of ['one', 'two']) {
      chat.send(text);
      await settle();
      for (let i = 0; i < 3; i++) {
        fire(MODE_WAIT_MS);
        await settle();
      }
      assert.ok(!child.all().some((m) => ['session.send', IS_TRUSTED, UPDATE].includes(m)), child.all().join(' '));
      assert.equal(calls.unsent.at(-1), text);
      assert.equal(notices(chat).length, 1);
      assert.match(notices(chat)[0], NOT_SWITCHED);
      assert.ok(!chat.status.busy && chat.active && child.killed === 0);
    }
    assert.equal(calls.unsent.length, 2);
    // Once it works, the message goes.
    Object.assign(child.replies, { [GET_MODE]: { mode: 'manual' } });
    chat.send('three');
    await settle();
    assert.equal(child.all().at(-1), 'session.send');
    assert.deepEqual(notices(chat), []);
  });
}

test('messages waiting behind one that is not sent go back with it', async () => {
  const child = inMode('allow-all', { [CLEAR_MODE]: 'hang' });
  const { chat, calls, fire } = makeChat(child);
  chat.send('one');
  await settle();
  chat.send('two');
  fire(MODE_WAIT_MS);
  await settle();
  assert.deepEqual([calls.unsent, chat.status.busy], [['one', 'two'], false]);
  assert.ok(!child.all().includes('session.send'));
});

test('Stop while the mode is looked up or cleared gives the message back with no error; the next message starts over', async () => {
  for (const [method, nth] of [[GET_MODE, 1], [CLEAR_MODE, 1], [GET_MODE, 2]]) {
    let answer;
    let seen = 0;
    const child = inMode('allow-all');
    const plain = child.replies[method];
    child.replies[method] = (p, c, id) => {
      if (++seen !== nth) {
        return plain(p);
      }
      answer = () => c.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result: plain(p) })));
      return 'hang';
    };
    const { chat, calls, fire } = makeChat(child);
    chat.send('stopped');
    await settle();
    assert.equal(child.all().at(-1), method);
    const asked = child.all().length;
    chat.interrupt();
    answer();
    await settle();
    fire(ABORT_WAIT_MS);
    await settle();
    const at = `${method} ${nth}`;
    assert.deepEqual([child.all().length, child.killed], [asked, 0], at);
    assert.deepEqual([calls.unsent, notices(chat), chat.status.busy], [['stopped'], [], false], at);
    chat.send('again');
    await settle();
    assert.deepEqual([child.state.mode, child.all().at(-1), child.all().filter((m) => m === IS_TRUSTED).length], ['manual', 'session.send', 1], at);
  }
});

test('a runtime that exits or never answers during the check sends nothing; the one started next is checked too', async () => {
  for (const how of ['exits', 'is killed after Stop']) {
    const procs = [];
    const { chat, calls, fire } = makeChat(() => (procs.push(inMode('allow-all', procs.length ? {} : { [CLEAR_MODE]: 'hang' })), procs.at(-1)));
    chat.send('one');
    await settle();
    if (how === 'exits') {
      procs[0].emit('exit', 1, null);
    } else {
      chat.interrupt();
      await settle();
      fire(ABORT_WAIT_MS);
    }
    await settle();
    assert.deepEqual([calls.unsent, notices(chat).filter((n) => NOT_SWITCHED.test(n))], [['one'], []], how);
    assert.ok(!procs[0].all().includes('session.send'), how);
    chat.send('one');
    await settle();
    assert.deepEqual(procs[1].all(), ['session.resume', GET_MODE, CLEAR_MODE, GET_MODE, IS_TRUSTED, UPDATE, 'session.send'], how);
  }
});

test('a request that comes once the turn is being stopped is rejected in every mode', async () => {
  for (const mode of ['ask', 'assisted', 'read', 'edits', 'all']) {
    const child = inMode('manual');
    const { chat } = makeChat(child, { mode });
    chat.send('one');
    await settle();
    child.event({ type: 'user.message', id: 'rec-u', data: { content: 'one' } });
    chat.interrupt();
    for (const [id, ask] of [['r', { kind: 'read', path: 'a.txt' }], ['w', { kind: 'write', fileName: 'a.txt' }], ['s', { kind: 'shell', possiblePaths: [] }]]) {
      child.event({ type: 'permission.requested', id: `ev-${id}`, data: { requestId: id, permissionRequest: ask } });
    }
    await settle();
    const answers = child.requests.filter((m) => m.method === 'session.permissions.handlePendingPermissionRequest').map((m) => m.params.result);
    assert.deepEqual(answers, Array(3).fill({ kind: 'reject' }), mode);
  }
});

// ---------- the question about a folder that is not trusted (SA-691) ----------

const FOLDER = path.resolve('/w/proj');
/** A chat whose question is answered by hand: `asks` has a function for each time it was asked. */
function askingChat(child, extra = {}) {
  const asks = [];
  const told = [];
  const made = makeChat(child, {
    askTrust: (folder) => new Promise((resolve) => asks.push((answer) => (assert.equal(folder, FOLDER), resolve(answer)))),
    onRemembered: (folder) => told.push(['remembered', folder]),
    onFolderTrust: (folder, trusted) => told.push([trusted, folder]),
    ...extra,
  });
  return { ...made, asks, told };
}
const trusting = { ...ready, ...opened, [ADD]: { success: true }, [ADD_SESSION]: { success: true }, [UPDATE]: { success: true }, 'session.detach': { success: true }, 'runtime.shutdown': {} };
/** Ends the running turn as the runtime does, its message taken. */
async function endTurn(child, id = 'sess-1') {
  child.event({ type: 'user.message', id: 'rec-u', data: { content: 'x' } }, id);
  child.event({ type: 'session.idle', data: {} }, id);
  await settle();
}

for (const how of ['session.resume', 'session.create']) {
  for (const [answer, after, told] of [
    ['remember', [ADD, UPDATE], [['remembered', FOLDER], [true, FOLDER]]],
    ['session', [ADD_SESSION, UPDATE], [[true, FOLDER]]],
    ['no', [], [[false, FOLDER]]],
    [undefined, [], [[false, FOLDER]]],
  ]) {
    test(`${how}: a folder not trusted is asked about before the message goes; answer ${answer}`, async () => {
      const child = fakeRuntime(trusting);
      const t = askingChat(child, how === 'session.create' ? { sessionId: undefined } : {});
      t.chat.send('one');
      await settle(16);
      assert.equal(t.asks.length, 1);
      assert.deepEqual(child.methods().slice(1), [how, IS_TRUSTED], 'the message waits for the answer');
      assert.ok(t.chat.status.busy);
      t.asks[0](answer);
      await settle(16);
      assert.deepEqual(child.methods().slice(3), [...after, 'session.send']);
      const id = child.requests.find((m) => m.method === how).params.sessionId;
      for (const m of child.requests.filter((r) => [ADD, ADD_SESSION].includes(r.method))) {
        assert.deepEqual(m.params, { sessionId: id, path: FOLDER });
      }
      if (after.length) {
        assert.deepEqual(child.requests.find((m) => m.method === UPDATE).params, { sessionId: id, ...TRUSTED });
      }
      assert.deepEqual(t.told, told);
      assert.deepEqual([t.calls.unsent, notices(t.chat)], [[], []]);
      // An answer holds for the open session. A question closed without one counts for that message: the next asks again.
      await endTurn(child, id);
      const at = child.methods().length;
      t.chat.send('two');
      await settle(16);
      if (answer) {
        assert.deepEqual([t.asks.length, child.methods().slice(at)], [1, ['session.send']]);
      } else {
        assert.deepEqual([t.asks.length, child.methods().slice(at)], [2, [IS_TRUSTED]]);
        t.asks[1]('session');
        await settle(16);
        assert.deepEqual(child.methods().slice(at), [IS_TRUSTED, ADD_SESSION, UPDATE, 'session.send']);
      }
    });
  }

  test(`${how}: Stop while the question is open gives the message back at once; the runtime stays, and a late answer sends nothing`, async () => {
    const child = fakeRuntime(trusting);
    const t = askingChat(child, how === 'session.create' ? { sessionId: undefined } : {});
    t.chat.send('stopped early');
    await settle(16);
    t.chat.send('and this one');
    t.chat.interrupt();
    await settle(16);
    t.fire(ABORT_WAIT_MS);
    assert.deepEqual([...t.calls.unsent].sort(), ['and this one', 'stopped early']);
    assert.ok(!t.chat.status.busy && t.chat.active && child.killed === 0);
    t.asks[0]('remember');
    await settle(16);
    assert.ok(!child.methods().some((m) => ['session.send', ADD, UPDATE].includes(m)));
    assert.deepEqual(t.told, []);
    // The next message asks again (TrustAnswers has the answer by then).
    t.chat.send('again');
    await settle(16);
    assert.equal(t.asks.length, 2);
    t.asks[1]('remember');
    await settle(16);
    assert.deepEqual(child.methods().slice(-3), [ADD, UPDATE, 'session.send']);
  });

  test(`${how}: the runtime dying while the question is open gives the message back; a late answer reaches no runtime`, async () => {
    const procs = [];
    const t = askingChat(() => (procs.push(fakeRuntime(trusting)), procs.at(-1)), how === 'session.create' ? { sessionId: undefined } : {});
    t.chat.send('one');
    await settle(16);
    procs[0].emit('exit', 1, null);
    await settle();
    assert.deepEqual(t.calls.unsent, ['one']);
    assert.ok(!t.chat.active);
    assert.ok(t.calls.log.includes('Folder trust: the user answered: nothing.'), 'nothing waits for the answer any more');
    const sent = procs[0].requests.length;
    t.asks[0]('session');
    await settle(16);
    assert.deepEqual([procs.length, procs[0].requests.length], [1, sent]);
    t.chat.send('one');
    await settle(16);
    assert.equal(procs.length, 2);
    t.asks[1]('session');
    await settle(16);
    assert.deepEqual(procs[1].methods(), ['connect', how, IS_TRUSTED, ADD_SESSION, UPDATE, 'session.send']);
  });
}

test('messages sent while the question is open wait behind the first; each goes once, in order, with one question', async () => {
  for (const answer of ['session', 'no']) {
    const child = fakeRuntime(trusting);
    const t = askingChat(child);
    for (const text of ['one', 'two', 'three']) t.chat.send(text);
    await settle(16);
    assert.ok(!child.methods().includes('session.send'));
    t.asks[0](answer);
    await settle(16);
    const sent = () => child.requests.filter((m) => m.method === 'session.send').map((m) => m.params.prompt);
    assert.deepEqual(sent(), ['one']);
    for (let i = 0; i < 3; i++) {
      await endTurn(child);
      await settle(16);
    }
    assert.deepEqual([sent().join('\n\n').split('\n\n'), t.asks.length, t.calls.unsent], [['one', 'two', 'three'], 1, []]);
  }
});

test('ending the chat (its tab closed) while the question is open: the message goes after the answer, then the runtime closes', async () => {
  const child = fakeRuntime(trusting);
  const t = askingChat(child);
  t.chat.send('one');
  await settle(16);
  void t.chat.end();
  await settle(16);
  assert.ok(!child.methods().includes('session.send') && child.killed === 0);
  t.asks[0]('no');
  await settle(16);
  assert.equal(child.methods().at(-1), 'session.send');
  assert.deepEqual(t.calls.unsent, []);
  await endTurn(child);
  await settle(16);
  assert.deepEqual(child.methods().slice(-2), ['session.detach', 'runtime.shutdown']);
});

test('window close while the question is open does not wait for an answer', async () => {
  const child = fakeRuntime(trusting);
  const t = askingChat(child);
  t.chat.send('one');
  await settle(16);
  void t.chat.dispose(0);
  await settle(16);
  assert.deepEqual(child.methods().slice(-2), ['session.detach', 'runtime.shutdown']);
  assert.ok(!child.methods().includes('session.send'));
  assert.deepEqual(t.calls.unsent, ['one']);
});

test('a list that takes no folder leaves it trusted for the session, and the tab says so; one that cannot be trusted at all stays closed', async () => {
  for (const [replies, after, said, told] of [
    [{ [ADD]: new Error('locked') }, [ADD, ADD_SESSION, UPDATE], /^Copilot CLI couldn't add this folder to the ones it trusts/, true],
    [{ [ADD]: { success: false }, [ADD_SESSION]: { success: false } }, [ADD, ADD_SESSION], /^Copilot CLI didn't confirm that this folder is trusted/, false],
    [{ [UPDATE]: { success: false } }, [ADD, UPDATE], /^Copilot CLI didn't confirm that this folder is trusted/, false],
  ]) {
    const child = fakeRuntime({ ...trusting, ...replies });
    const t = askingChat(child);
    t.chat.send('one');
    await settle(16);
    t.asks[0]('remember');
    await settle(20);
    assert.deepEqual(child.methods().slice(3), [...after, 'session.send']);
    assert.equal(notices(t.chat).length, 1);
    assert.match(notices(t.chat)[0], said);
    assert.deepEqual(t.told.at(-1), [told, FOLDER]);
  }
});

test('a question that fails counts as closed, and a trusted folder or no answer from Copilot CLI asks nobody', async () => {
  const failing = fakeRuntime(trusting);
  const f = makeChat(failing, { askTrust: () => Promise.reject(new Error('no window')) });
  f.chat.send('one');
  await settle(16);
  assert.deepEqual(failing.methods().slice(1), ['session.resume', IS_TRUSTED, 'session.send']);
  for (const reply of [{ trusted: true }, new Error('boom')]) {
    const child = fakeRuntime({ ...trusting, [IS_TRUSTED]: reply });
    const t = askingChat(child);
    t.chat.send('one');
    await settle(16);
    assert.deepEqual([t.asks.length, child.methods().at(-1)], [0, 'session.send']);
  }
});

test('COPILOT_ALLOW_ALL trusts the folder with no question at exactly "true", and at no other value', async () => {
  for (const [value, by] of [['true', true], ['TRUE', false], ['1', false], ['yes', false], [' true', false], ['', false]]) {
    const child = fakeRuntime(trusting);
    const t = askingChat(child, { env: { COPILOT_HOME: HOME, COPILOT_ALLOW_ALL: value } });
    t.chat.send('one');
    await settle(16);
    assert.deepEqual(child.methods().slice(2), by ? [ADD_SESSION, UPDATE, 'session.send'] : [IS_TRUSTED], JSON.stringify(value));
    assert.equal(t.asks.length, by ? 0 : 1);
  }
});

test("a session opens with the user's own skill settings, read before it", async (t) => {
  // Real folders: where an added one is, is read from the disk.
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-copilot-added-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const [added, folder] = [path.join(base, 'skills'), path.join(base, 'proj')];
  for (const dir of [added, folder]) fs.mkdirSync(dir);
  const settings = { skillDirectories: { value: [added, 'in-the-repo'] }, disabledSkills: { value: ['off'] }, ignoredSkillsLocations: { value: null } };
  const child = fakeRuntime({ ...trusting, [IS_TRUSTED]: { trusted: true }, [SETTINGS]: settingsOf({ enabled: false }, settings) });
  const told = [];
  const { chat } = makeChat(child, { launch: () => ({ exe: 'copilot', cwd: folder }), onFolderTrust: (...args) => told.push(args) });
  chat.send('one');
  for (const start = Date.now(); !child.methods().includes('session.send') && Date.now() - start < 10_000; ) await settle();
  const all = child.requests.map((m) => m.method);
  assert.deepEqual(all.slice(0, 3), ['connect', SETTINGS, 'session.resume']);
  assert.deepEqual(optionsOf(child.requests[2].params), { ...OPENING, skills: { directories: [path.join(HOME, 'skills'), added], disabledSkills: ['off'] } });
  // The one in the session's folder comes with trust.
  assert.deepEqual(child.requests.find((m) => m.method === UPDATE).params.skills, { directories: [path.join(HOME, 'skills'), added, path.join(folder, 'in-the-repo')], disabledSkills: ['off'] });
  assert.deepEqual(told, [[folder, true, [path.join(HOME, 'skills'), added]]], 'told which skill folders need no trust');
});

test('closing the runtime ends its stdin after runtime.shutdown; one that still does not exit is killed', async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {}, 'session.detach': {}, 'runtime.shutdown': 'hang' });
  const { chat, fire } = makeChat(child);
  chat.send('hi');
  await settle();
  playTurn(child, [userRecord('u1', 'hi'), ALL_IDLE]);
  await settle();
  void chat.end();
  await settle();
  assert.deepEqual(child.methods().slice(-2), ['session.detach', 'runtime.shutdown']);
  assert.ok(child.ended, 'stdin ended');
  fire(RUNTIME_CLOSE_MS);
  await settle();
  assert.equal(child.killed, 1, 'still killed when it does not exit');
});

test('a runtime with no connect answers its version to ping', async () => {
  const notFound = Object.assign(new Error('Unhandled method connect'), { code: -32601 });
  const child = fakeRuntime({ connect: notFound, ping: { message: 'pong', protocolVersion: 4 }, 'session.resume': {}, 'session.send': {} });
  const { chat } = makeChat(child);
  chat.send('hello');
  await settle(10);
  assert.deepEqual(child.methods(), ['connect', 'ping', 'session.resume', IS_TRUSTED, 'session.send']);
  assert.ok(chat.active && child.killed === 0);
  // A ping that names no version is a failed handshake: the chat falls back.
  const silent = fakeRuntime({ connect: notFound, ping: { message: 'pong' } });
  const spawn = (args) => {
    if (args[0] === '--headless') {
      return silent;
    }
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stdin = { write: () => true, end: () => undefined, on: () => undefined };
    c.kill = () => undefined;
    return c;
  };
  const fell = makeChat(spawn);
  fell.chat.send('hello');
  await settle(10);
  assert.equal(silent.killed, 1);
  assert.ok(fell.chat.live.pieces.some((p) => p.kind === 'notice' && /did not report a protocol version/.test(p.text)));
});

test('effort on a session that runs on Auto: not sent, the tab says so and goes back to Default, and the message runs', async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': { modelState: { modelId: 'auto' } }, 'session.send': {}, 'session.model.switchTo': (p) => ({ modelState: { modelId: p.modelId } }) });
  const refused = [];
  const { chat, calls } = makeChat(child, { effort: 'medium', onEffortRefused: (level) => refused.push(level) });
  chat.send('hi');
  await settle();
  assert.ok(!child.methods().includes('session.model.switchTo'), 'no switch that would drop the level silently');
  assert.ok(child.methods().includes('session.send'), 'the message runs');
  assert.deepEqual(refused, ['medium']);
  assert.ok(chat.live.pieces.some((p) => p.kind === 'notice' && /runs on Auto, which takes no reasoning effort/.test(p.text)));
  assert.deepEqual(calls.unsent, []);
  playTurn(child, [userRecord('u1', 'hi'), ALL_IDLE]);
  await settle();
  // A model picked with a level goes through switchTo with it.
  chat.setModel('gpt-x');
  chat.setEffort('high');
  chat.send('two');
  await settle();
  assert.deepEqual(child.requests.find((m) => m.method === 'session.model.switchTo').params, { sessionId: 'sess-1', modelId: 'gpt-x', reasoningEffort: 'high' });
});

test('a path a shell would expand is not taken as inside the folder', () => {
  const { isInFolder } = require('../out/copilotChat');
  const root = path.resolve('/w/proj');
  assert.ok(isInFolder(root, 'notes.txt'));
  assert.ok(isInFolder(root, path.join(root, 'a', 'b.txt')));
  assert.ok(!isInFolder(root, '~/notes.txt'));
  assert.ok(!isInFolder(root, '%USERPROFILE%\\notes.txt'));
  assert.ok(!isInFolder(root, path.resolve('/w/other/x.txt')));
});

test('in a WSL folder opened from Windows, a path that differs in case is outside it', () => {
  const { isInFolder } = require('../out/copilotChat');
  for (const host of ['wsl.localhost', 'wsl$']) {
    const root = `\\\\${host}\\Ubuntu\\home\\me\\proj`;
    const inside = (p, want) => assert.equal(isInFolder(root, p, false), want, `${p} in ${root}`);
    inside(root, true);
    inside(`${root}\\`, true);
    inside(`${root}\\src\\A.txt`, true);
    inside('src/A.txt', true);
    inside('/home/me/proj/x', true);
    // The host's and the distribution's names have no case, and slashes of either kind are one.
    inside(`//${host.toUpperCase()}/ubuntu/home/me\\proj/x`, true);
    // Below them, every folder's name does.
    inside(`\\\\${host}\\Ubuntu\\home\\me\\Proj\\x`, false);
    inside(`\\\\${host}\\Ubuntu\\home\\me\\Proj`, false);
    inside(`//${host}/Ubuntu/Home/me/proj/x`, false);
    inside('/home/me/Proj/x', false);
    // `..` is followed before the case is compared.
    inside(`${root}\\src\\..\\x`, true);
    inside(`\\\\${host}\\Ubuntu\\home\\me\\Proj\\..\\proj\\x`, true);
    inside('../proj/x', true);
    inside('../Proj/x', false);
    inside(`${root}/../Proj\\x`, false);
    inside(`${root}\\..\\..\\..\\..\\..\\x`, false);
    inside(`\\\\${host}\\Ubuntu\\home\\me\\proj2\\x`, false);
    inside(`\\\\${host}\\Debian\\home\\me\\proj\\x`, false);
    // Other ways to spell the folder are not matched to it.
    inside(`\\\\${host === 'wsl$' ? 'wsl.localhost' : 'wsl$'}\\Ubuntu\\home\\me\\proj\\x`, false);
    inside(`\\\\?\\UNC\\${host}\\Ubuntu\\home\\me\\proj\\x`, false);
    inside('C:\\home\\me\\proj\\x', false);
    // The whole distribution, whose root ends in a slash.
    assert.ok(isInFolder(`\\\\${host}\\Ubuntu`, '//' + host + '/ubuntu/Etc/x', false));
    // A Windows folder seen through WSL is held to its case too, though Windows would ignore it.
    const mounted = `\\\\${host}\\Ubuntu\\mnt\\c\\Work`;
    assert.ok(isInFolder(mounted, `${mounted}\\x`, false));
    assert.ok(!isInFolder(mounted, `\\\\${host}\\Ubuntu\\mnt\\c\\work\\x`, false));
  }
});

test('drive and network folders ignore case; a POSIX folder does not', () => {
  const { isInFolder } = require('../out/copilotChat');
  assert.ok(isInFolder('C:\\W\\Proj', 'c:/w/proj/a.txt', false));
  assert.ok(isInFolder('C:\\W\\Proj', '..\\PROJ\\a.txt', false));
  assert.ok(isInFolder('c:\\', 'C:\\a.txt', false));
  assert.ok(!isInFolder('C:\\W\\Proj', 'C:\\w\\proj2\\a.txt', false));
  assert.ok(!isInFolder('C:\\W\\Proj', 'D:\\w\\proj\\a.txt', false));
  assert.ok(isInFolder('\\\\Server\\Share\\Proj', '//server/share/proj/a.txt', false));
  assert.ok(isInFolder('\\\\Server\\Share', '//server/share/a.txt', false));
  assert.ok(!isInFolder('\\\\Server\\Share\\Proj', '\\\\server\\share\\proj\\..\\a.txt', false));
  assert.ok(isInFolder('/w/proj', '/w/proj/a.txt', true));
  assert.ok(isInFolder('/', '/a.txt', true));
  assert.ok(!isInFolder('/w/proj', '/w/Proj/a.txt', true));
});

test('Allow edits declines a write in a WSL folder of another case, also as a second file', { skip: process.platform !== 'win32' }, () => {
  const { isInFolder } = require('../out/copilotChat');
  const root = '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj';
  const other = '\\\\wsl.localhost\\Ubuntu\\home\\me\\Proj';
  const answer = (...files) => {
    const fileEdits = files.map((file) => ({ before: { path: file, content: 'a' }, after: { path: file, content: 'b' } }));
    return permissionAnswer('edits', { kind: 'write', fileName: files[0], fileEdits }, (p) => isInFolder(root, p)).kind;
  };
  assert.equal(answer(`${root}\\x`), 'approve-once');
  assert.equal(answer(`${other}\\x`), 'user-not-available');
  assert.equal(answer(`${root}\\x`, `${other}\\x`), 'user-not-available');
  // Three slashes are one here: neither file may stand for the other.
  assert.equal(answer('\\\\\\home\\me\\proj\\x', '\\\\\\home\\me\\Proj\\x'), 'user-not-available');
});

test('the runtime dying mid-turn ends the turn with an error; the next message starts a new one', async () => {
  const procs = [];
  const spawn = () => {
    const c = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {} });
    procs.push(c);
    return c;
  };
  const { chat } = makeChat(spawn);
  chat.send('one');
  await settle();
  procs[0].event({ type: 'user.message', id: 'rec-u', data: { content: 'one' } });
  procs[0].emit('exit', 1, null);
  await settle();
  assert.ok(!chat.status.busy);
  assert.ok(chat.live.pieces.some((p) => p.kind === 'notice' && /exited with code 1/.test(p.text)));
  chat.send('two');
  await settle();
  assert.equal(procs.length, 2);
  assert.deepEqual(procs[1].methods(), ['connect', 'session.resume', IS_TRUSTED, 'session.send']);
  // Window close with no turn running kills nothing it does not own, and waits for the exit.
  void KILL_WAIT_MS;
});

// ---------- approval cards (SA-390) ----------

/** The fixture's turn up to and with its permission request of `kind`. */
const upTo = (kind) => fixture.turn.slice(0, fixture.turn.findIndex((e) => e.type === 'permission.requested' && e.data.permissionRequest.kind === kind) + 1);
const request = (requestId, permissionRequest, extra = {}) => ({ type: 'permission.requested', id: `ev-${requestId}`, data: { requestId, permissionRequest }, ...extra });
const answersOf = (child) => child.requests.filter((m) => m.method === 'session.permissions.handlePendingPermissionRequest').map((m) => [m.params.requestId, m.params.result]);
const cards = (chat) => chat.live.pieces.filter((p) => p.kind === 'permission');
const waiting = (chat) => chat.live.pendingPermissions().map((c) => c.requestId);

/** A chat in Ask me whose turn runs, its message taken, with nothing asked yet. */
async function asking(extra = {}) {
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {} });
  const made = makeChat(child, { mode: 'ask', ...extra });
  made.chat.send('one');
  await settle();
  child.event(fixture.turn.find((e) => e.type === 'user.message'));
  return { child, ...made };
}
const echo = (toolCallId, identifier = 'echo') => ({ kind: 'shell', toolCallId, fullCommandText: `${identifier} hi`, commands: [{ identifier }], possiblePaths: [], possibleUrls: [], canOfferSessionApproval: true });
const file = (toolCallId, fileName = 'out.txt') => ({ kind: 'write', toolCallId, fileName, diff: '+hi', canOfferSessionApproval: true, fileEdits: [{ after: { path: fileName, content: 'hi' } }] });

test('Ask me: a read in the folder runs, a write and a command each get a card, and Allow approves that one once', async () => {
  const { chat, child } = await asking();
  playTurn(child, upTo('write').filter((e) => e.type !== 'user.message'));
  await settle();
  assert.deepEqual(answersOf(child), [['req-read', { kind: 'approve-once' }]], 'nothing is answered for the user');
  assert.equal(chat.status.awaiting, 1);
  const [card] = cards(chat);
  assert.equal(card.toolName, 'apply_patch', "the card names the call's tool");
  assert.equal(card.copilot.kind, 'write');
  assert.equal(card.description, 'Create file');
  assert.equal(card.blockedPath, undefined);
  assert.equal(chat.answer('req-other', true), false, 'only the waiting card can be answered');
  assert.equal(chat.answer('req-write', true), true);
  assert.equal(chat.answer('req-write', true), false, 'once');
  await settle();
  assert.deepEqual(answersOf(child).at(-1), ['req-write', { kind: 'approve-once', approvedInteractively: true }]);
  assert.equal(card.state, 'allowed');
  assert.equal(chat.status.awaiting, undefined);
  child.event(request('req-write-2', file('call-2')));
  await settle();
  assert.deepEqual(waiting(chat), ['req-write-2'], 'the next write asks again');
});

test('Deny tells Copilot to carry on, and a note goes instead when there is one; the call says declined with no other note', async () => {
  for (const [note, feedback] of [
    [undefined, COPILOT_DENY_FEEDBACK],
    ['  Use notes.md instead.  ', 'Use notes.md instead.'],
    ['   ', COPILOT_DENY_FEEDBACK],
  ]) {
    const { chat, child } = await asking();
    playTurn(child, upTo('write').filter((e) => e.type !== 'user.message'));
    await settle();
    assert.ok(note === undefined ? chat.answer('req-write', false) : chat.denyWithNote('req-write', note));
    await settle();
    assert.deepEqual(answersOf(child).at(-1), ['req-write', { kind: 'reject', feedback }]);
    const [card] = cards(chat);
    assert.equal(card.state, 'denied');
    assert.equal(card.note, note?.trim() || undefined);
    child.event({ type: 'tool.execution_complete', id: 'rec-x', data: { toolCallId: 'call-write', success: false, error: { message: `The user rejected this tool call. User feedback: ${feedback}`, code: 'denied' } } });
    await settle();
    assert.equal(chat.live.pieces.find((p) => p.kind === 'tool' && p.toolUseId === 'call-write').status, 'denied');
    assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'), 'the card says it: no "Declined" note');
    assert.ok(chat.status.busy, 'the turn goes on');
  }
});

test('an edit rejected with a note, in the records Copilot CLI 1.0.123 sends: declined, with no other note, and the turn asks again', async () => {
  const { chat, child } = await asking();
  const answered = rejected.turn.findIndex((e) => e.type === 'permission.completed');
  playTurn(child, rejected.turn.slice(1, answered));
  await settle();
  const [card] = cards(chat);
  assert.deepEqual(card.copilot.files, [{ file: 'C:\\work\\proj\\notes.txt', before: 'red\nblue\ngrey\n', after: 'red\ngreen\ngrey\n' }], 'the whole text on both sides');
  assert.ok(chat.denyWithNote('req-1', 'Make it pink instead.'));
  playTurn(child, rejected.turn.slice(answered));
  await settle();
  assert.equal(card.state, 'denied', "Copilot CLI's own word that it is settled does not change the card");
  assert.equal(card.note, 'Make it pink instead.');
  assert.equal(chat.live.pieces.find((p) => p.kind === 'tool' && p.toolUseId === 'call-1').status, 'denied');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'notice'));
  assert.ok(chat.status.busy);
  assert.deepEqual(waiting(chat), ['req-2']);
});

test('several cards wait in order; Allow for this session answers those it covers, now and later, until the mode changes', async () => {
  const { chat, child } = await asking();
  child.event(request('r1', echo('c1')));
  child.event(request('r2', echo('c2', 'git')));
  child.event(request('r3', echo('c3')));
  child.event(request('r3', echo('c3')));
  await settle();
  assert.deepEqual(waiting(chat), ['r1', 'r2', 'r3'], 'a request sent twice has one card');
  assert.equal(chat.answer('r2', true), false, 'the oldest first');
  assert.ok(chat.answer('r1', true, 'session'));
  await settle();
  assert.deepEqual(answersOf(child).map(([id, a]) => [id, a.kind]), [['r1', 'approve-once'], ['r3', 'approve-once']]);
  assert.deepEqual(waiting(chat), ['r2'], 'git was not covered');
  assert.ok(cards(chat).find((c) => c.requestId === 'r3').forSession);
  child.event(request('r4', echo('c4')));
  await settle();
  assert.equal(answersOf(child).at(-1)[0], 'r4', 'a later echo runs without a card');
  assert.equal(cards(chat).length, 3);
  chat.answer('r2', false);
  chat.setMode('read');
  chat.setMode('ask');
  child.event(request('r5', echo('c5')));
  await settle();
  assert.deepEqual(waiting(chat), ['r5'], 'a mode change ends it');
});

test('Allow for this session on a card that does not offer it allows that one call only', async () => {
  const { chat, child } = await asking();
  child.event(request('u1', { kind: 'url', url: 'https://example.com' }));
  child.event(request('u2', { kind: 'url', url: 'https://example.com' }));
  await settle();
  assert.equal(cards(chat)[0].copilot.session, undefined);
  assert.ok(chat.answer('u1', true, 'session'));
  assert.deepEqual(waiting(chat), ['u2']);
});

test('a mode picked while cards wait answers them by that mode, and each says so', async () => {
  for (const [mode, write, shell] of [
    ['read', 'user-not-available', 'user-not-available'],
    ['edits', 'approve-once', 'user-not-available'],
    ['all', 'approve-once', 'approve-once'],
  ]) {
    const { chat, child } = await asking();
    child.event(request('w', file('cw')));
    child.event(request('s', echo('cs')));
    await settle();
    chat.setMode(mode);
    await settle();
    assert.deepEqual(answersOf(child), [['w', { kind: write }], ['s', { kind: shell }]], mode);
    assert.deepEqual(cards(chat).map((c) => c.copilot.byMode), [mode, mode]);
    assert.equal(chat.status.awaiting, undefined);
  }
});

test('Stop, End chat and Copilot CLI exiting each close a waiting card, answering it when someone is there to hear', async () => {
  const stop = await asking();
  stop.child.event(request('w', file('cw')));
  await settle();
  stop.chat.interrupt();
  await settle();
  assert.ok(stop.child.methods().includes('session.abort'));
  assert.deepEqual(answersOf(stop.child), [['w', { kind: 'reject' }]], 'a bare reject, which ends the turn');
  stop.child.event(request('late', echo('cl')));
  await settle();
  assert.deepEqual(answersOf(stop.child).at(-1), ['late', { kind: 'reject' }], 'one that comes while it stops gets no card');
  assert.equal(cards(stop.chat).length, 1);

  const end = await asking();
  end.child.event(request('w', file('cw')));
  await settle();
  end.chat.end();
  await settle();
  assert.deepEqual(answersOf(end.child), [['w', { kind: 'reject', feedback: ENDED_DENY_MESSAGE }]]);
  end.child.event(request('late', echo('cl')));
  await settle();
  assert.deepEqual(answersOf(end.child).at(-1), ['late', { kind: 'user-not-available' }], 'nobody is left to ask');

  const died = await asking();
  died.child.event(request('w', file('cw')));
  await settle();
  died.child.emit('exit', 1, null);
  await settle();
  assert.deepEqual(answersOf(died.child), []);
  assert.equal(cards(died.chat)[0].state, 'denied');
  assert.match(cards(died.chat)[0].why, /exited/);
  assert.equal(died.chat.status.awaiting, undefined);
  assert.equal(died.chat.answer('w', true), false);
});

test("Allow all tools: a hook's question is a card, answered in the hook's words, and declined when the chat stops, ends or gets a mode that allows less (SA-888)", async () => {
  const hook = (toolCallId) => ({ kind: 'hook', toolCallId, toolName: 'bash', toolArgs: { command: 'git merge side' }, hookMessage: 'This folder asks before a merge.' });
  const waits = async () => {
    const made = await asking({ mode: 'all' });
    made.child.event(request('sh', echo('c0')));
    made.child.event(request('h', hook('c1')));
    await settle();
    assert.deepEqual([waiting(made.chat), answersOf(made.child)], [['h'], [['sh', { kind: 'approve-once' }]]]);
    return made;
  };
  for (const [what, act, result] of [
    ['Allow', (chat) => chat.answer('h', true), { kind: 'approved' }],
    ['Deny', (chat) => chat.answer('h', false), { kind: 'denied-interactively-by-user', feedback: COPILOT_DENY_FEEDBACK }],
    ['Stop', (chat) => chat.interrupt(), { kind: 'denied-interactively-by-user' }],
    ['End chat', (chat) => void chat.end(), { kind: 'denied-interactively-by-user', feedback: ENDED_DENY_MESSAGE }],
    ['Allow edits', (chat) => chat.setMode('edits'), { kind: 'user-not-available' }],
  ]) {
    const { chat, child } = await waits();
    act(chat);
    await settle();
    assert.deepEqual([waiting(chat), answersOf(child).slice(1)], [[], [['h', result]]], what);
  }
  const { chat, child } = await waits();
  for (const mode of ['ask', 'all']) chat.setMode(mode);
  await settle();
  assert.deepEqual([waiting(chat), answersOf(child).length], [['h'], 1], 'it waits on in a mode that asks too');
  chat.end();
  child.event(request('late', hook('c2')));
  await settle();
  assert.deepEqual(answersOf(child).at(-1), ['late', { kind: 'user-not-available' }], 'nobody is left to ask');
});

test('a request settled some other way than on its card closes the card; one a hook has settled gets none', async () => {
  const { chat, child } = await asking();
  child.event(request('w', file('cw')));
  child.event({ type: 'permission.requested', id: 'h', data: { requestId: 'h', resolvedByHook: true, permissionRequest: file('ch') } });
  await settle();
  assert.deepEqual(waiting(chat), ['w']);
  child.event({ type: 'permission.completed', id: 'pc', data: { requestId: 'w', result: { kind: 'approved' } } });
  await settle();
  assert.equal(cards(chat)[0].state, 'cancelled');
  assert.deepEqual(answersOf(child), []);
});

test("a subagent's request and one outside the folder say so on their cards", async () => {
  const { chat, child } = await asking();
  const out = path.resolve('/elsewhere/x.txt');
  child.event(request('r', { kind: 'read', path: out }, { agentId: 'agent-1' }));
  await settle();
  const [card] = cards(chat);
  assert.equal(card.copilot.subagent, true);
  assert.equal(card.blockedPath, out);
  assert.equal(card.toolName, 'read', 'its call has no row here, so the kind names it');
});

test('an answered card leaves once the log has the result of its call, not when it has only its request', async () => {
  const { chat, child } = await asking();
  playTurn(child, upTo('write').filter((e) => e.type !== 'user.message'));
  await settle();
  chat.answer('req-write', true);
  const lines = (events) => events.map((e) => JSON.stringify(e)).join('\n') + '\n';
  const done = fixture.turn.find((e) => e.type === 'tool.execution_complete' && e.data.toolCallId === 'call-write');
  child.event(done);
  chat.live.forget(lines(upTo('write')));
  assert.equal(cards(chat).length, 1);
  chat.live.forget(lines([...upTo('write'), done]));
  assert.equal(cards(chat).length, 0);
});

test('a chat that falls back to a process per message goes from Ask me to Read only, and says so once', async () => {
  const runtime = fakeRuntime({ connect: { ok: true, protocolVersion: 5 } });
  const turns = [];
  const spawn = (args) => {
    if (args[0] === '--headless') return runtime;
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.stdin = { write: () => true, end: () => undefined, on: () => undefined };
    c.kill = () => undefined;
    turns.push(args);
    return c;
  };
  const { chat } = makeChat(spawn, { mode: 'ask' });
  chat.send('hello');
  await settle();
  assert.equal(chat.mode, 'read');
  assert.ok(!turns[0].some((a) => a.startsWith('--allow')), 'nothing is allowed up front');
  const notes = () => chat.live.pieces.filter((p) => p.kind === 'notice' && /Ask me is not available/.test(p.text)).length;
  assert.equal(notes(), 1);
  chat.setMode('ask');
  chat.setMode('ask');
  assert.equal(chat.mode, 'read');
  assert.equal(notes(), 2, 'picking it says why it did not take, once');
  chat.setMode('edits');
  assert.equal(chat.mode, 'edits');
});

test("the runtime's messages and stderr are whole when a character was cut between chunks (SA-750)", async () => {
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': {} });
  const { chat, calls } = makeChat(child);
  chat.send('one');
  await settle();
  child.event({ type: 'user.message', id: 'rec-u', data: { content: 'one' } });
  const said = { jsonrpc: '2.0', method: 'session.event', params: { sessionId: 'sess-1', event: { type: 'assistant.message_delta', id: 'd', data: { messageId: 'm', deltaContent: 'Un café 🎨' } } } };
  emitCut(child.stdout, frame(said), '🎨');
  assert.equal(chat.live.pieces.find((p) => p.kind === 'text').text, 'Un café 🎨');
  emitCut(child.stderr, 'fatal: it broke\n日本 is gone\n', '日');
  child.emit('exit', 1, null);
  await settle();
  assert.match(chat.live.pieces.find((p) => p.kind === 'notice').text, /exited with code 1\. fatal: it broke 日本 is gone$/);
  assert.ok(!calls.log.join('').includes('\uFFFD'), calls.log.join('\n'));
});

// ---------- the sandbox (docs/dev/copilot-chat.md, "The sandbox") ----------

const SANDBOX_ON = "Copilot CLI's sandbox is on here, as in your Copilot CLI settings. Commands run inside it.";
const SANDBOX_OFF = "Copilot CLI's sandbox is off now, as in your Copilot CLI settings. Commands run without it from this message on.";
const BY_POLICY = "Your organization has turned on Copilot CLI's sandbox. Commands run inside it.";
const NOT_APPLIED = "Copilot CLI didn't apply your sandbox setting to this session, so your message wasn't sent. End the chat and send it again.";
const NOT_KNOWN = "Copilot CLI didn't say whether its sandbox is on, so your message wasn't sent. Send it again. If this keeps happening, update Copilot CLI.";
const STAYS = (what) => `Copilot CLI's sandbox ${what} in your Copilot CLI settings. Commands in this chat can change that file, so the sandbox stays as it was here until you end the chat and start it again.`;
const passed = (value, sandboxSource = 'user_enabled') => ({ sandbox: { ...SANDBOX_DEFAULTS, ...value }, sandboxSource });

/**
 * A runtime that keeps its session in the sandbox it was given, for a user whose settings have `user.value` under
 * `sandbox`. The folder is trusted. `all()` has every request after the handshake.
 */
function sandboxed(user, replies = {}) {
  let held;
  const take = (reply) => (p) => ((held = p.permissions?.sandbox ?? (reply ? undefined : held)), reply ? { sessionId: p.sessionId } : { success: true });
  const child = fakeRuntime({
    ...trusting,
    [IS_TRUSTED]: { trusted: true },
    [SETTINGS]: () => settingsOf(user.value),
    'session.create': take(true),
    'session.resume': take(true),
    [UPDATE]: take(false),
    [GET_STATE]: () => ({ config: held ?? { enabled: false } }),
    [HOST]: { supported: true, capabilities: [] },
    ...replies,
  });
  child.all = () => child.requests.map((m) => m.method).filter((m) => !['connect', TASKS].includes(m));
  child.params = (method) => child.requests.filter((m) => m.method === method).map((m) => m.params);
  return child;
}

/** A folder for the chat, with the user's Copilot CLI folder beside it, or in it. */
function places(t, inside = false) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sa-copilot-sandboxed-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, 'proj');
  const home = path.join(inside ? cwd : base, 'copilot');
  fs.mkdirSync(cwd);
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'settings.json'), '{}');
  return { home, extra: { launch: () => ({ exe: 'copilot', cwd }), env: { COPILOT_HOME: home } } };
}

/** Sends `text` and waits until it has gone out or come back. Files are read on the way, so a few ticks are not enough. */
async function sent({ chat, calls }, child, text) {
  const count = () => child.all().filter((m) => m === 'session.send').length + calls.unsent.length;
  const before = count();
  chat.send(text);
  for (const start = Date.now(); count() === before && Date.now() - start < 10_000; ) await settle(2);
  assert.equal(count(), before + 1, `"${text}" neither went out nor came back: ${child.all().join(' ')}`);
  await settle();
}

for (const how of ['session.resume', 'session.create']) {
  const sessionId = how === 'session.resume' ? 'sess-1' : undefined;

  test(`${how}: with the sandbox off nothing is passed, before a message or later`, async () => {
    const child = sandboxed({ value: { enabled: false } });
    const { chat } = makeChat(child, { sessionId });
    chat.send('one');
    await settle();
    assert.deepEqual(child.all(), [SETTINGS, how, GET_MODE, GET_STATE, IS_TRUSTED, UPDATE, 'session.send']);
    assert.deepEqual(child.params(how)[0].permissions, { request: true });
    const id = child.params(how)[0].sessionId;
    assert.deepEqual(child.params(UPDATE), [{ sessionId: id, ...TRUSTED }]);
    await endTurn(child, id);
    chat.send('two');
    await settle();
    assert.deepEqual(child.all().slice(7), [GET_MODE, SETTINGS, GET_STATE, 'session.send']);
    assert.deepEqual(notices(chat), []);
  });

  test(`${how}: the user's sandbox is passed whole and confirmed before the folder's trust, and the tab says so once`, async () => {
    const value = { enabled: true, userPolicy: { filesystem: { deniedPaths: ['/w/proj/secret'] } } };
    const child = sandboxed({ value });
    const { chat } = makeChat(child, { sessionId });
    chat.send('one');
    await settle();
    assert.deepEqual(child.all(), [SETTINGS, how, GET_MODE, GET_STATE, HOST, IS_TRUSTED, UPDATE, 'session.send']);
    assert.deepEqual(child.params(how)[0].permissions, { request: true, ...passed({ enabled: true, userPolicy: { ...SANDBOX_DEFAULTS.userPolicy, ...value.userPolicy } }) });
    assert.deepEqual(notices(chat), [SANDBOX_ON]);
    const id = child.params(how)[0].sessionId;
    assert.deepEqual(child.params(UPDATE), [{ sessionId: id, ...TRUSTED }], "the folder's options leave it alone");
    await endTurn(child, id);
    chat.send('two');
    await settle();
    assert.deepEqual(child.all().slice(8), [GET_MODE, SETTINGS, GET_STATE, 'session.send']);
    assert.deepEqual(notices(chat), []);
  });
}

test('the sandbox turned on, its rules changed and turned off while a tab is open: each from the next message', async (t) => {
  const user = { value: { enabled: false } };
  const child = sandboxed(user);
  const made = makeChat(child, places(t).extra);
  await sent(made, child, 'one');
  await endTurn(child);
  const updates = () => child.params(UPDATE).slice(1);
  const next = async (value, said) => {
    user.value = value;
    const from = child.all().length;
    await sent(made, child, 'next');
    const host = said.includes(SANDBOX_ON) ? [HOST] : [];
    assert.deepEqual(child.all().slice(from), [GET_MODE, SETTINGS, UPDATE, GET_STATE, ...host, 'session.send']);
    assert.deepEqual(notices(made.chat), said);
    await endTurn(child);
  };
  await next({ enabled: true }, [SANDBOX_ON]);
  await next({ enabled: true, allowBypass: false }, []);
  await next({ enabled: false }, [SANDBOX_OFF]);
  await next({ enabled: true }, [SANDBOX_ON]);
  assert.deepEqual(updates(), [passed({ enabled: true }), passed({ enabled: true, allowBypass: false }), passed({}, 'user_disabled'), passed({ enabled: true })].map((permissions) => ({ sessionId: 'sess-1', permissions })));
});

test('where a command can change the settings, the sandbox stays as it was for as long as the chat lasts, also in a new process', async (t) => {
  const user = { value: { enabled: false } };
  const procs = [];
  const { extra } = places(t, true);
  const made = makeChat(() => (procs.push(sandboxed(user)), procs.at(-1)), extra);
  const say = async (said) => {
    if (!made.chat.active) {
      made.chat.send('again');
      for (const start = Date.now(); !procs.at(-1).all().includes('session.send') && Date.now() - start < 10_000; ) await settle(2);
      await settle();
    } else {
      await sent(made, procs.at(-1), 'next');
    }
    assert.deepEqual(notices(made.chat), said);
    await endTurn(procs.at(-1));
  };
  await say([]);
  // On counts at once here too.
  user.value = { enabled: true };
  await say([SANDBOX_ON]);
  assert.equal(procs[0].params(UPDATE).length, 2);
  user.value = { enabled: false };
  await say([STAYS('was turned off')]);
  await say([]);
  user.value = { enabled: true, userPolicy: { filesystem: { readwritePaths: ['/'] } } };
  await say([STAYS('has other rules now')]);
  assert.equal(procs[0].params(UPDATE).length, 2, 'nothing was passed on');
  user.value = { enabled: false };
  procs[0].emit('exit', 1, null);
  await settle();
  await say([STAYS('was turned off')]);
  assert.equal(procs.length, 2);
  assert.deepEqual(procs[1].params('session.resume')[0].permissions, { request: true, ...passed({ enabled: true }) });
  // The chat started again follows the settings.
  const child = sandboxed(user);
  const again = makeChat(child, extra);
  await sent(again, child, 'one');
  assert.deepEqual([child.params('session.resume')[0].permissions, notices(again.chat)], [{ request: true }, []]);
});

test('a session opened again after the runtime exited gets the sandbox again', async () => {
  const procs = [];
  const { chat } = makeChat(() => (procs.push(sandboxed({ value: { enabled: true } })), procs.at(-1)));
  chat.send('one');
  await settle();
  await endTurn(procs[0]);
  procs[0].emit('exit', 1, null);
  await settle();
  chat.send('two');
  await settle();
  assert.deepEqual(procs.map((p) => p.params('session.resume')[0].permissions), Array(2).fill({ request: true, ...passed({ enabled: true }) }));
  assert.equal(procs[1].all().at(-1), 'session.send');
});

for (const [what, reply] of [
  ['no answer', 'hang'],
  ['an error', new Error('boom')],
  ['no settings', {}],
  ['no sandbox among them', { settings: {} }],
  ['one of another shape', settingsOf({ enabled: 'yes' })],
]) {
  test(`the sandbox setting not known (${what}): no session is opened and the message comes back; the next one tries again`, async () => {
    for (const sessionId of ['sess-1', undefined]) {
      const child = sandboxed({ value: { enabled: true } }, { [SETTINGS]: reply });
      const { chat, calls, fire } = makeChat(child, { sessionId });
      chat.send('one');
      await settle();
      fire(SANDBOX_WAIT_MS);
      await settle();
      assert.deepEqual(child.all(), [SETTINGS]);
      assert.deepEqual([calls.unsent, notices(chat), chat.status.busy], [['one'], [NOT_KNOWN], false]);
      child.replies[SETTINGS] = settingsOf({ enabled: true });
      chat.send('two');
      await settle();
      assert.equal(child.all().at(-1), 'session.send');
      assert.deepEqual(notices(chat), [SANDBOX_ON]);
      // In an open session it holds the message back as well.
      await endTurn(child, sessionId ?? child.params('session.create')[0].sessionId);
      child.replies[SETTINGS] = reply;
      const from = child.all().length;
      chat.send('three');
      await settle();
      fire(SANDBOX_WAIT_MS);
      await settle();
      assert.deepEqual(child.all().slice(from), [GET_MODE, SETTINGS]);
      assert.deepEqual([calls.unsent, notices(chat)], [['one', 'three'], [NOT_KNOWN]]);
    }
  });
}

test('a settings file that turns the sandbox on but that Copilot CLI can not read: the message comes back, and the tab names the file', async (t) => {
  const { home, extra } = places(t);
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, '{"sandbox":{"enabled":"true"}}');
  const child = sandboxed({}, { [SETTINGS]: { settings: { sandbox: { value: SANDBOX_DEFAULTS, default: SANDBOX_DEFAULTS, isDefault: true } } } });
  const made = makeChat(child, extra);
  await sent(made, child, 'one');
  assert.deepEqual(child.all(), [SETTINGS]);
  assert.deepEqual(notices(made.chat), [`Copilot CLI can't read its settings in ${file}, which name the sandbox, so your message wasn't sent. Correct the file, then send it again.`]);
  fs.writeFileSync(file, '{}');
  await sent(made, child, 'two');
  assert.deepEqual([made.calls.unsent, child.all().at(-1), notices(made.chat)], [['one'], 'session.send', []]);
});

const NO_METHOD = Object.assign(new Error('Unhandled method'), { code: -32601 });
for (const [what, reply] of [
  ['says it is off', { config: { enabled: false } }],
  ['says so in another form', { config: { enabled: 'true' } }],
  ['says nothing', null],
  ['does not have the call', NO_METHOD],
  ['does not answer', 'hang'],
]) {
  test(`the sandbox should be on and the runtime ${what}: nothing is sent or loaded, and the next message passes it on again`, async () => {
    const child = sandboxed({ value: { enabled: true } }, { [GET_STATE]: reply });
    const { chat, calls, fire } = makeChat(child);
    for (const text of ['one', 'two']) {
      chat.send(text);
      await settle();
      fire(SANDBOX_WAIT_MS);
      await settle();
      assert.deepEqual([calls.unsent.at(-1), notices(chat), chat.status.busy], [text, [NOT_APPLIED], false]);
    }
    assert.deepEqual(child.all(), [SETTINGS, 'session.resume', GET_MODE, GET_STATE, GET_MODE, SETTINGS, UPDATE, GET_STATE]);
    assert.deepEqual(child.params(UPDATE), [{ sessionId: 'sess-1', permissions: passed({ enabled: true }) }]);
    child.replies[GET_STATE] = { config: { enabled: true } };
    chat.send('three');
    await settle();
    assert.deepEqual(child.all().slice(8), [GET_MODE, SETTINGS, UPDATE, GET_STATE, HOST, IS_TRUSTED, UPDATE, 'session.send']);
  });
}

for (const reply of [new Error('boom'), { success: false }, null, 'hang']) {
  for (const [from, to] of [[false, true], [true, false]]) {
    test(`a change of the sandbox to ${to ? 'on' : 'off'} that is not confirmed (${reply instanceof Error ? 'an error' : JSON.stringify(reply)}) sends nothing, and is passed on again`, async (t) => {
      const user = { value: { enabled: from } };
      const child = sandboxed(user);
      const made = makeChat(child, places(t).extra);
      await sent(made, child, 'one');
      await endTurn(child);
      const works = child.replies[UPDATE];
      child.replies[UPDATE] = reply;
      user.value = { enabled: to };
      const until = child.params(UPDATE).length;
      made.chat.send('two');
      for (const start = Date.now(); child.params(UPDATE).length === until && Date.now() - start < 10_000; ) await settle(2);
      await settle();
      made.fire(SANDBOX_WAIT_MS);
      await settle();
      assert.equal(child.all().at(-1), UPDATE);
      assert.deepEqual([made.calls.unsent, notices(made.chat)], [['two'], [NOT_APPLIED]]);
      child.replies[UPDATE] = works;
      await sent(made, child, 'three');
      assert.deepEqual(child.params(UPDATE).at(-1).permissions, passed({ enabled: to }, to ? 'user_enabled' : 'user_disabled'));
      assert.deepEqual([child.all().at(-1), notices(made.chat)], ['session.send', [to ? SANDBOX_ON : SANDBOX_OFF]]);
    });
  }
}

test("a sandbox the user's organization turned on: the tab says whose it is, once, and the runtime is told nothing", async () => {
  const child = sandboxed({ value: { enabled: false } }, { [GET_STATE]: { config: { enabled: true } } });
  const { chat, fire } = makeChat(child);
  chat.send('one');
  await settle();
  assert.deepEqual([child.params('session.resume')[0].permissions, notices(chat)], [{ request: true }, [BY_POLICY]]);
  await endTurn(child);
  // No answer later on is not one that says it is off.
  child.replies[GET_STATE] = 'hang';
  chat.send('two');
  await settle();
  fire(SANDBOX_WAIT_MS);
  await settle();
  assert.deepEqual([child.all().at(-1), notices(chat), child.params(UPDATE).length], ['session.send', [], 1]);
});

test("the sandbox off and a runtime that can't be asked about it: the message goes", async () => {
  const child = sandboxed({ value: { enabled: false } }, { [GET_STATE]: NO_METHOD });
  const { chat, calls } = makeChat(child);
  chat.send('one');
  await settle();
  assert.deepEqual([child.all().at(-1), calls.unsent, notices(chat)], ['session.send', [], []]);
});

test("a computer that can't run the sandbox: it stays on, and the tab says why commands fail; not known, it says only that it is on", async () => {
  for (const [host, said] of [
    [{ supported: false, reason: 'No backend here.', capabilities: [] }, "Copilot CLI's sandbox is on here, as in your Copilot CLI settings, but this computer can't run it, so commands fail: No backend here. To run them without it, type /sandbox disable in Copilot CLI in a terminal."],
    [NO_METHOD, SANDBOX_ON],
    [{}, SANDBOX_ON],
  ]) {
    const child = sandboxed({ value: { enabled: true } }, { [HOST]: host });
    const { chat } = makeChat(child);
    chat.send('one');
    await settle();
    assert.deepEqual([notices(chat), child.all().at(-1)], [[said], 'session.send']);
  }
});

test('Stop during each request about the sandbox gives the message back with no error, and asks nothing more', async (t) => {
  for (const method of [SETTINGS, UPDATE, GET_STATE, HOST]) {
    const user = { value: { enabled: false } };
    const child = sandboxed(user);
    const made = makeChat(child, places(t).extra);
    await sent(made, child, 'one');
    await endTurn(child);
    user.value = { enabled: true };
    const plain = child.replies[method];
    const result = (p) => (typeof plain === 'function' ? plain(p) : plain);
    let answer;
    child.replies[method] = (p, c, id) => {
      answer = () => c.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result: result(p) })));
      return 'hang';
    };
    made.chat.send('stopped');
    for (const start = Date.now(); !answer && Date.now() - start < 10_000; ) await settle(2);
    const asked = child.all().length;
    made.chat.interrupt();
    answer();
    for (const start = Date.now(); !made.calls.unsent.length && Date.now() - start < 10_000; ) await settle(2);
    assert.deepEqual([child.all().slice(asked), made.calls.unsent, notices(made.chat), child.killed], [[], ['stopped'], [], 0], method);
    child.replies[method] = plain;
    await sent(made, child, 'again');
    assert.deepEqual([child.all().at(-1), notices(made.chat)], ['session.send', [SANDBOX_ON]], method);
  }
});

// The session stays open when its first message doesn't get as far as the sandbox.
for (const [how, method] of [
  ['stopped while the session opens (the settings)', SETTINGS],
  ['stopped while the session opens (session.resume)', 'session.resume'],
  ['stopped during the mode check', GET_MODE],
  ['refused by the mode check', undefined],
]) {
  for (const to of [true, false]) {
    test(`a first message ${how}, then the sandbox turned ${to ? 'on' : 'off'}: the next message reads the setting again`, async (t) => {
      const user = { value: { enabled: !to } };
      const child = sandboxed(user);
      const made = makeChat(child, places(t).extra);
      const replaced = method ?? GET_MODE;
      const plain = child.replies[replaced];
      let answer;
      child.replies[replaced] = method
        ? (p, c, id) => {
            const result = typeof plain === 'function' ? plain(p) : plain;
            answer = () => c.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result })));
            return 'hang';
          }
        : { mode: 'allow-all' };
      made.chat.send('one');
      if (method) {
        for (const start = Date.now(); !answer && Date.now() - start < 10_000; ) await settle(2);
        made.chat.interrupt();
        answer();
      }
      for (const start = Date.now(); !made.calls.unsent.length && Date.now() - start < 10_000; ) await settle(2);
      assert.deepEqual([made.calls.unsent, child.killed, notices(made.chat).length], [['one'], 0, method ? 0 : 1]);
      child.replies[replaced] = plain;
      user.value = { enabled: to };
      const from = child.all().length;
      await sent(made, child, 'two');
      assert.deepEqual(child.all().slice(from), [GET_MODE, SETTINGS, UPDATE, GET_STATE, ...(to ? [HOST] : []), IS_TRUSTED, UPDATE, 'session.send']);
      assert.deepEqual(child.params(UPDATE)[0].permissions, passed({ enabled: to }, to ? 'user_enabled' : 'user_disabled'));
      assert.deepEqual([child.params('session.resume').length, notices(made.chat)], [1, to ? [SANDBOX_ON] : []]);
    });
  }
}

/** Requests to leave the sandbox, each one that a mode or "Allow for this session" would approve without the flag. */
const LEAVING = Object.entries({
  'a read in the folder': { kind: 'read', path: 'secret/a.txt' },
  'a write in the folder': file('c-write', 'secret/a.txt'),
  'a command': echo('c-shell'),
  'an MCP tool': { kind: 'mcp', serverName: 's', toolName: 't' },
  'a custom tool': { kind: 'custom-tool', toolName: 't' },
  memory: { kind: 'memory' },
}).flatMap(([what, ask]) => [
  [what, { ...ask, requestSandboxBypass: true }],
  [`${what}, permissive`, { ...ask, requestSandboxBypass: true, requestSandboxPermissive: true }],
  [`${what}, by the permissive flag alone`, { ...ask, requestSandboxPermissive: true }],
]);

for (const mode of ['read', 'edits', 'all']) {
  test(`${mode}: every request to leave the sandbox is declined`, () => {
    for (const [what, ask] of LEAVING) {
      assert.deepEqual(permissionAnswer(mode, ask, inFolder), { kind: 'user-not-available' }, what);
    }
  });
}

test('Ask me: every request to leave the sandbox gets a card, which offers no Allow for this session', async () => {
  const { chat, child } = await asking();
  LEAVING.forEach(([, ask], i) => child.event(request(`r${i}`, ask)));
  await settle();
  assert.deepEqual([answersOf(child), cards(chat).length], [[], LEAVING.length]);
  assert.ok(cards(chat).every((c) => c.copilot.session === undefined));
  assert.ok(chat.answer('r0', true));
  assert.deepEqual(answersOf(child), [['r0', { kind: 'approve-once', approvedInteractively: true }]]);
});

test('Allow for this session, given before, does not cover a request to leave the sandbox', async () => {
  const { chat, child } = await asking();
  for (const [id, ask] of [['w', file('c1')], ['s', echo('c2', 'node')], ['m', { kind: 'mcp', serverName: 's', toolName: 't' }]]) {
    child.event(request(id, ask));
    await settle();
    assert.ok(chat.answer(id, true, 'session'), id);
    child.event(request(`${id}-again`, ask));
    await settle();
    assert.deepEqual(waiting(chat), [], `${id}: covered`);
    child.event(request(`${id}-leaves`, { ...ask, requestSandboxBypass: true }));
    await settle();
    assert.deepEqual(waiting(chat), [`${id}-leaves`]);
    chat.answer(`${id}-leaves`, false);
  }
});

test('a mode picked while a request to leave the sandbox waits declines it, and the card says so', async () => {
  for (const mode of ['read', 'edits', 'all']) {
    const { chat, child } = await asking();
    child.event(request('w', { ...file('cw'), requestSandboxBypass: true }));
    child.event(request('s', { ...echo('cs'), requestSandboxPermissive: true }));
    await settle();
    chat.setMode(mode);
    await settle();
    assert.deepEqual(answersOf(child), [['w', { kind: 'user-not-available' }], ['s', { kind: 'user-not-available' }]], mode);
    assert.deepEqual(cards(chat).map((c) => [c.state, c.copilot.byMode]), Array(2).fill(['denied', mode]));
  }
});

test('a request to leave the sandbox that a mode declined has a note of its own, also when the command ends as one that ran', async () => {
  const { chat, child } = await asking({ mode: 'all' });
  const LEFT = (tools, they = 'it') => `Declined ${tools}: ${they} asked to run outside the sandbox. "Ask me" shows you such requests, from the next tool call.`;
  const start = (toolCallId, toolName) => child.event({ type: 'tool.execution_start', id: `st-${toolCallId}`, data: { toolCallId, toolName, arguments: {} } });
  const end = (toolCallId, rest) => child.event({ type: 'tool.execution_complete', id: `en-${toolCallId}`, data: { toolCallId, ...rest } });
  start('cs', 'powershell');
  child.event(request('s', { ...echo('cs'), requestSandboxBypass: true }));
  await settle();
  assert.deepEqual(notices(chat), [LEFT('powershell')], 'before the call ends');
  end('cs', { success: true, result: { content: 'Access is denied.' } });
  start('cw', 'create');
  child.event(request('w', { ...file('cw'), requestSandboxBypass: true }));
  end('cw', { success: false, error: { code: 'denied', message: 'no' } });
  await settle();
  assert.deepEqual(notices(chat), [LEFT('powershell and create', 'they')], 'no note that another mode would let it run');
  // Another declined call has the usual note, beside it.
  start('cu', 'web_fetch');
  child.event(request('u', { kind: 'url', toolCallId: 'cu', url: 'https://example.com' }));
  end('cu', { success: false, error: { code: 'denied', message: 'no' } });
  // A subagent's call has no row here.
  child.event(request('sub', { ...echo('elsewhere'), requestSandboxBypass: true }, { agentId: 'a1' }));
  await settle();
  const said = notices(chat);
  assert.equal(said.length, 2);
  assert.equal(said[0], LEFT('powershell, create and shell', 'they'));
  assert.match(said[1], /^Declined web_fetch: Allow all tools keeps to the session's folder/);
});

// ---------- background work, the turn's end, and turns of Copilot CLI's own ----------

const IDLE = { type: 'assistant.idle', data: {} };
const ABORTED = { type: 'assistant.idle', data: { aborted: true } };
const ALL_IDLE = { type: 'session.idle', data: {} };
const CHANGED = { type: 'session.background_tasks_changed', data: {} };
const userRecord = (id, content, extra = {}) => ({ type: 'user.message', id, data: { content, delivery: 'idle' }, ...extra });
const said = (id, content, extra = {}) => ({ type: 'assistant.message', id, data: { messageId: `m-${id}`, content, toolRequests: [] }, ...extra });
const NOTE = { type: 'system.notification', id: 'note', data: { content: 'Shell command "Build" has completed.', kind: { type: 'shell_completed', shellId: '0', exitCode: 0 } } };
/** What Copilot CLI 1.0.123 sends after such a notification, up to where it writes its reply. */
const OWN_TURN = [
  NOTE,
  { type: 'assistant.message', id: 'own-1', data: { messageId: 'm-own-1', content: '', toolRequests: [{ toolCallId: 'call-own', name: 'read_powershell', arguments: { shellId: '0' } }] } },
  { type: 'tool.execution_start', id: 'own-2', data: { toolCallId: 'call-own', toolName: 'read_powershell', arguments: { shellId: '0' } } },
  { type: 'tool.execution_complete', id: 'own-3', data: { toolCallId: 'call-own', success: true, result: { content: 'built' } } },
  { type: 'assistant.turn_start', id: 'own-4', data: { turnId: '1' } },
];
const shellTask = (id, command, more = {}) => ({ type: 'shell', id, description: 'A command', command, status: 'running', attachmentMode: 'attached', executionMode: 'background', pid: 4000 + Number(id), ...more });
const agentTask = (id, description, more = {}) => ({ type: 'agent', id, toolCallId: `call-${id}`, displayName: 'General', description, status: 'running', ...more });
const WITHDRAW = 'session.queue.withdrawMessage';
const sends = (child) => child.requests.filter((m) => m.method === 'session.send').map((m) => m.params.prompt);

/** A chat whose first message was answered (`assistant.idle`), with `tasks` still running, so with no `session.idle`. */
async function answered(tasks = [shellTask('0', 'npm run build')], extra = {}, replies = {}) {
  const child = fakeRuntime({ ...ready, 'session.resume': {}, 'session.send': (p) => ({ messageId: `id-${p.prompt}` }), [WITHDRAW]: { removed: true, interrupted: false }, [TASKS]: () => ({ tasks: child.tasks }), ...replies });
  child.tasks = tasks;
  const made = makeChat(child, extra);
  made.chat.send('one');
  await settle();
  playTurn(child, [userRecord('u1', 'one'), said('a1', 'The build is running.'), IDLE]);
  await settle();
  return { child, ...made };
}

test("a turn ends at the main agent's idle: with a command still running, the next message goes at once and is answered", async () => {
  const { chat, child } = await answered();
  assert.ok(!chat.status.busy && !chat.replying && chat.active);
  assert.equal(chat.status.lastTurn.error, undefined);
  assert.deepEqual(chat.status.background, [{ id: '0', kind: 'command', name: 'npm run build', pid: 4000 }]);
  chat.send('two');
  await settle();
  assert.deepEqual(sends(child), ['one', 'two']);
  assert.ok(chat.status.busy);
  playTurn(child, [userRecord('u2', 'two'), said('a2', 'Two.'), IDLE]);
  assert.ok(!chat.status.busy);
  child.tasks = [];
  playTurn(child, [CHANGED, CHANGED, ALL_IDLE]);
  await settle();
  assert.equal(chat.status.background, undefined, 'the command has ended');
  assert.ok(!chat.status.busy);
});

test("a subagent's idle, and one from before the runtime took the message, end no turn", async () => {
  let accept;
  const { chat, child } = await answered([], {}, { 'session.send': (params, c, id) => (params.prompt === 'one' ? {} : ((accept = () => c.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result: {} })))), 'hang')) });
  chat.send('two');
  await settle();
  child.event(IDLE);
  assert.ok(chat.status.busy, 'an idle before the answer to session.send is of an earlier turn');
  accept();
  child.event({ ...IDLE, agentId: 'agent-1' });
  child.event(userRecord('u2', 'two'));
  child.event({ ...IDLE, agentId: 'agent-1' });
  assert.ok(chat.status.busy);
  child.event(IDLE);
  assert.ok(!chat.status.busy);
});

test('an idle just after the message went out waits for it to be taken; one never taken goes back to the box', async () => {
  const { chat, child, calls, fire } = await answered([]);
  chat.send('two');
  await settle();
  child.event(IDLE);
  assert.ok(chat.status.busy, 'it can be the end of a turn of Copilot CLI’s own');
  playTurn(child, [userRecord('u2', 'two'), said('a2', 'Two.')]);
  fire(TAKEN_WAIT_MS);
  assert.ok(chat.status.busy, 'taken after all, so the turn goes on');
  child.event(IDLE);
  assert.ok(!chat.status.busy);

  chat.send('three');
  await settle();
  child.event(IDLE);
  fire(TAKEN_WAIT_MS);
  await settle();
  assert.ok(!chat.status.busy);
  assert.deepEqual(calls.unsent, ['three']);
  assert.match(notices(chat).at(-1), /did not take the message/);
});

/** A reply to the request for the message back, held until the test gives one. */
function heldWithdrawal() {
  const held = {};
  held.reply = { [WITHDRAW]: (_p, child, id) => ((held.answer = (result) => child.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, result })))), 'hang') };
  return held;
}

test('a message not taken is asked back from the runtime, and is in the box only once that gave it back', async () => {
  const held = heldWithdrawal();
  const { chat, child, calls, fire } = await answered(undefined, {}, held.reply);
  chat.send('two');
  await settle();
  child.event(IDLE);
  assert.ok(!child.methods().includes(WITHDRAW), 'it may still be taken');
  fire(TAKEN_WAIT_MS);
  await settle();
  assert.deepEqual(child.requests.filter((m) => m.method === WITHDRAW).map((m) => m.params), [{ sessionId: 'sess-1', messageId: 'id-two', expectedPrompt: 'two' }]);
  assert.ok(chat.status.busy);
  assert.deepEqual(calls.unsent, [], 'the runtime may have taken it just now');
  held.answer({ removed: true, interrupted: false });
  await settle();
  assert.deepEqual(calls.unsent, ['two']);
  assert.ok(!chat.status.busy);
  assert.match(notices(chat).at(-1), /did not take the message/);
  assert.ok(!child.methods().includes('session.abort'), 'which would stop a subagent in the background');
});

test('a message taken just before the runtime was asked for it back stays sent, and its reply is shown', async () => {
  for (const first of ['answer', 'record']) {
    const held = heldWithdrawal();
    const { chat, child, calls, fire } = await answered(undefined, {}, held.reply);
    chat.send('two');
    await settle();
    child.event(IDLE);
    fire(TAKEN_WAIT_MS);
    const both = [() => held.answer({ removed: false, interrupted: false }), () => child.event(userRecord('u2', 'two'))];
    for (const step of first === 'answer' ? both : both.reverse()) {
      step();
      await settle();
      assert.ok(chat.status.busy, first);
    }
    fire(WITHDRAW_WAIT_MS);
    playTurn(child, [said('a2', 'Two.'), IDLE]);
    await settle();
    assert.ok(!chat.status.busy, first);
    assert.equal(chat.status.lastTurn.error, undefined);
    assert.deepEqual([calls.unsent, notices(chat)], [[], []], first);
  }
});

test('Stop gives back a message whose record has come when the runtime takes it out of the session again', async () => {
  const held = heldWithdrawal();
  const { chat, child, calls } = await answered([], {}, held.reply);
  chat.send('two');
  await settle();
  chat.interrupt();
  // As Copilot CLI 1.0.123 and 1.0.129 send it.
  playTurn(child, [userRecord('u2', 'two'), ABORTED]);
  await settle();
  assert.ok(chat.status.busy, 'only the answer says where the message is');
  held.answer({ removed: true, interrupted: true });
  await settle();
  assert.deepEqual(calls.unsent, ['two']);
  assert.ok(!chat.status.busy);
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user' && p.text === 'two'), 'its bubble is gone');
});

test('a message the runtime gave back is in the box also when Copilot CLI goes before the turn has ended', async () => {
  for (const [what, tasks, go] of [
    ['it exits', [], (child) => child.emit('exit', 1, null)],
    ['it is killed, with no answer to the abort', [], (_child, fire) => fire(ABORT_WAIT_MS)],
    ['it exits while an attached command is being ended', undefined, (child) => child.emit('exit', 1, null)],
  ]) {
    const { chat, child, calls, fire } = await answered(tasks, { killTrees: () => new Promise(() => undefined) }, { 'session.abort': 'hang' });
    chat.send('two');
    await settle();
    chat.interrupt();
    child.event(userRecord('u2', 'two'));
    await settle();
    assert.ok(chat.status.busy, what);
    go(child, fire);
    await settle();
    assert.deepEqual(calls.unsent, ['two'], what);
    assert.ok(!chat.status.busy, what);
    assert.ok(!chat.live.pieces.some((p) => p.kind === 'user' && p.text === 'two'), `${what}: its bubble is gone`);
  }
});

test('Stop on a turn whose message never got to run ends with the abort’s answer, since no idle follows with nothing to abort', async () => {
  const { chat, child, calls, fire } = await answered([]);
  chat.send('two');
  await settle();
  chat.interrupt();
  await settle();
  assert.deepEqual(calls.unsent, ['two']);
  assert.ok(!chat.status.busy);
  fire(ABORT_WAIT_MS);
  assert.equal(child.killed, 0);
});

test('no word on where the message is: the tab says that it may have been sent, and it comes back only once it surely was not', async () => {
  for (const [what, then, back] of [
    ['given back late', (_child, held) => held.answer({ removed: true, interrupted: false }), ['two']],
    ['taken after all', (child) => playTurn(child, [userRecord('u2', 'two'), said('a2', 'Two.'), IDLE]), []],
    ['taken after all, then Copilot CLI exits', (child) => (child.event(userRecord('u2', 'two')), child.emit('exit', 1, null)), []],
    ['Copilot CLI exits', (child) => child.emit('exit', 1, null), ['two']],
    ['taken with the next message out', async (child, _held, chat) => {
      chat.send('three');
      await settle();
      child.event(userRecord('u2', 'two'));
      child.event(IDLE);
      assert.ok(chat.status.busy, "that record was not the next message's");
      playTurn(child, [userRecord('u3', 'three'), IDLE]);
      assert.ok(!chat.status.busy);
    }, []],
  ]) {
    const held = heldWithdrawal();
    const { chat, child, calls, fire } = await answered(undefined, {}, held.reply);
    chat.send('two');
    await settle();
    child.event(IDLE);
    fire(TAKEN_WAIT_MS);
    await settle();
    fire(WITHDRAW_WAIT_MS);
    assert.ok(!chat.status.busy, what);
    assert.match(notices(chat).at(-1), /may have been sent/);
    assert.deepEqual(calls.unsent, [], what);
    await then(child, held, chat);
    await settle();
    assert.deepEqual(calls.unsent, back, what);
  }
});

/**
 * Copilot CLI as seen with 1.0.123 and 1.0.129, one step at a time: a turn of its own still runs as 'two' goes out. It
 * handles what the chat asks in the order it was asked. A message leaves its queue some time before its record, and can be
 * taken back until the model answers. `withdrawal`: taking one back is `refused`, or `never` answered. `fails`: the earlier
 * turn ends with an error. `lateIdle`: the idle of a turn that taking its message back ended comes after the answer.
 */
async function steppedRuntime({ attached, withdrawal, fails, lateIdle }) {
  const asked = [];
  let killed;
  const later = (method) => (_p, _c, id) => (asked.push({ method, id }), 'hang');
  const made = await answered(attached ? [shellTask('0', 'npm run build')] : [], { killTrees: () => new Promise((r) => (killed = r)) }, {
    'session.send': (p, c, id) => (p.prompt === 'two' ? later('send')(p, c, id) : { messageId: 'id-one' }),
    [WITHDRAW]: later('withdraw'),
    'session.abort': later('abort'),
  });
  const { chat, child, fire } = made;
  chat.send('two');
  await settle();
  const st = { earlier: true, message: 'none', log: 0 };
  const idle = (aborted) => child.event(aborted ? ABORTED : IDLE);
  const handle = {
    send: () => ((st.message = 'queued'), { messageId: 'id-two' }),
    withdraw: () => {
      const removed = ['queued', 'started', 'recorded'].includes(st.message);
      const interrupted = removed && st.message !== 'queued';
      if (removed) {
        st.log = 0;
        st.message = 'gone';
      }
      if (interrupted && lateIdle) st.idleDue = true;
      else if (interrupted) idle(true);
      return { removed, interrupted };
    },
    abort: () => {
      const ran = st.earlier || ['started', 'recorded', 'answered'].includes(st.message);
      st.earlier = false;
      st.message = 'gone';
      if (ran) idle(true);
      return { success: true };
    },
  };
  // Each step: whether it can come now, and what it does.
  const steps = {
    stop: [() => !st.stopped && chat.status.busy, () => ((st.stopped = true), chat.interrupt())],
    answer: [
      () => asked.length > 0,
      () => {
        const { method, id } = asked.shift();
        if (method === 'withdraw' && withdrawal === 'never') return;
        const out = method === 'withdraw' && withdrawal === 'refused' ? { error: { code: -32601, message: 'Unhandled method' } } : { result: handle[method]() };
        child.stdout.emit('data', Buffer.from(frame({ jsonrpc: '2.0', id, ...out })));
      },
    ],
    'earlier turn ends': [() => st.earlier, () => ((st.earlier = false), fails && child.event({ type: 'session.error', data: { message: 'No network.' } }), idle(false))],
    start: [() => !st.earlier && st.message === 'queued', () => void (st.message = 'started')],
    record: [() => st.message === 'started', () => ((st.message = 'recorded'), st.log++, child.event(userRecord('u2', 'two')))],
    reply: [() => st.message === 'recorded', () => ((st.message = 'answered'), child.event(said('a2', 'Two.')))],
    end: [() => st.message === 'answered', () => ((st.message = 'gone'), idle(false))],
    'late idle': [() => st.idleDue, () => ((st.idleDue = false), idle(true))],
    'command ended': [() => !!killed, () => (killed(), (killed = undefined))],
    'not taken in time': [() => !st.waited && chat.status.busy, () => ((st.waited = true), fire(TAKEN_WAIT_MS))],
    'no answer in time': [() => !st.limited && chat.status.busy && child.methods().includes(WITHDRAW), () => ((st.limited = true), fire(WITHDRAW_WAIT_MS))],
  };
  const exit = () => ((st.exited = true), child.emit('exit', 1, null));
  return { ...made, st, enabled: () => (st.exited ? [] : Object.keys(steps).filter((k) => steps[k][0]())), step: async (name) => ((name === 'exit' ? exit : steps[name][1])(), await settle(6)) };
}

test('every order of accepted, taken, Stop, the end of a turn and Copilot CLI exiting: the message is sent once or back in the box, never both or neither', async () => {
  for (const options of [{}, { attached: true }, { fails: true }, { lateIdle: true }, { lateIdle: true, attached: true }, { withdrawal: 'refused' }, { withdrawal: 'never' }]) {
    // An order is the steps chosen so far; from there on the first that can come is taken, and each other one is an order too.
    // So is an exit, which ends it, up to two steps later: Stop at the last chosen step has its message given back by then.
    const depth = Number(process.env.DEPTH ?? 5);
    const orders = [[]];
    let ran = 0;
    while (orders.length) {
      const order = orders.pop();
      const r = await steppedRuntime(options);
      const done = [];
      for (let names = r.enabled(); names.length; names = r.enabled()) {
        const at = done.length;
        if (at >= order.length && at < depth) {
          orders.push(...names.slice(1).map((n) => [...done, n]));
        }
        if (at >= order.length && at < depth + 2) {
          orders.push([...done, 'exit']);
        }
        done.push(order[at] ?? names[0]);
        await r.step(done[at]);
      }
      // Whatever the chat still waits for.
      for (const ms of [TAKEN_WAIT_MS, WITHDRAW_WAIT_MS]) {
        r.fire(ms);
        await settle(6);
        for (let names = r.enabled(); names.length; names = r.enabled()) await r.step(names[0]);
      }
      const what = `${JSON.stringify(options)} ${done.join(', ')}`;
      assert.equal(r.st.log + r.calls.unsent.length, 1, `sent ${r.st.log}, back ${r.calls.unsent.length}: ${what}`);
      assert.ok(!r.chat.status.busy, `still busy: ${what}`);
      assert.equal(r.child.killed, 0, what);
      ran++;
    }
    assert.ok(ran > 100, `${ran} orders`);
    if (process.env.DEPTH) console.log(JSON.stringify(options), ran);
  }
});

test('session.idle ends no later turn, and what it says of an earlier stop is not said of the turn before it', async () => {
  const { chat, child } = await answered();
  chat.send('two');
  await settle();
  child.event({ type: 'session.idle', data: { aborted: true } });
  assert.ok(chat.status.busy, 'not taken yet');
  child.event(userRecord('u2', 'two'));
  child.event({ type: 'session.idle', data: { aborted: true } });
  assert.ok(chat.status.busy, 'taken and running');
  playTurn(child, [said('a2', 'Two.'), IDLE, { type: 'session.idle', data: { aborted: true } }]);
  assert.ok(!chat.status.busy);
  assert.equal(chat.status.lastTurn.interrupted, undefined);
});

test('a turn that fails before the message is taken ends at once, with the message back', async () => {
  const { chat, child, calls } = await answered([]);
  chat.send('two');
  await settle();
  child.event({ type: 'session.error', data: { errorType: 'authentication', message: 'Not signed in.' } });
  child.event(IDLE);
  await settle();
  assert.ok(!chat.status.busy);
  assert.equal(chat.status.lastTurn.error, true);
  assert.deepEqual(calls.unsent, ['two']);
  assert.deepEqual(notices(chat).filter((n) => /did not take/.test(n)), [], 'the error says why');
});

test("only the user's own message counts as taken: with an internal one before it, Stop still gives the message back", async () => {
  for (const [what, record] of [
    ["a subagent's brief", userRecord('x', 'Look at the docs.', { agentId: 'agent-1' })],
    ['a rollover', { type: 'user.message', id: 'x', data: { content: '', source: 'session-memory-rollover' } }],
    ['a hidden skill', { type: 'user.message', id: 'x', data: { content: 'Skill text', source: 'skill-pdf' } }],
    ["another agent's message", { type: 'user.message', id: 'x', data: { content: 'Done.', source: 'agent-1' } }],
  ]) {
    const { chat, child, calls } = await answered([]);
    chat.send('two');
    await settle();
    child.event(record);
    chat.interrupt();
    child.event(ABORTED);
    await settle();
    assert.ok(!chat.status.busy, what);
    assert.deepEqual(calls.unsent, ['two'], what);
  }
});

test('a process per message: an internal message is not taken for the user’s either', async () => {
  const child = fakeRuntime();
  child.stdin.write = () => true;
  const { chat, calls, fire } = makeChat(child, { runtime: false });
  chat.send('one');
  child.stdout.emit('data', JSON.stringify(userRecord('x', 'Look at the docs.', { agentId: 'agent-1' })) + '\n');
  chat.interrupt();
  await settle();
  fire(STDIO_DRAIN_MS);
  assert.deepEqual(calls.unsent, ['one']);
});

test('what Copilot CLI does by itself when a command ends is a turn: messages wait for it, and it says nothing of the picks', async () => {
  const auto = [];
  const { chat, child, calls } = await answered([shellTask('0', 'npm run build')], { onAutoOnly: (s) => auto.push(s), model: 'gpt-x' }, { 'session.model.switchTo': {} });
  const first = chat.status.lastTurn;
  child.tasks = [];
  child.event(NOTE);
  assert.ok(!chat.status.busy, 'the notification alone starts nothing');
  playTurn(child, OWN_TURN.slice(1));
  assert.ok(chat.status.busy && chat.replying && chat.status.ownTurn);
  chat.setModel('gpt-y');
  chat.send('two');
  await settle();
  assert.deepEqual(sends(child), ['one']);
  assert.equal(chat.status.queued, 1);
  playTurn(child, [said('own-5', 'The build is done.'), IDLE]);
  assert.ok(chat.live.pieces.some((p) => p.kind === 'text' && p.text === 'The build is done.'));
  assert.notEqual(chat.status.lastTurn, first, 'its end is told like any other');
  assert.equal(chat.status.lastTurn.error, undefined);
  child.event(ALL_IDLE);
  await settle();
  assert.deepEqual(sends(child), ['one', 'two'], 'then the message goes');
  assert.equal(chat.status.ownTurn, undefined);
  assert.deepEqual(calls.unsent, []);
  // The model refused after it is gone back from to the one the first message ran on, not to one the own turn "ran" on.
  child.event({ type: 'session.error', data: { errorType: 'model', message: 'Model "gpt-y" from --model flag is not available.' } });
  child.event(IDLE);
  await settle();
  assert.equal(chat.model, 'gpt-x');
});

test('a message on its way when Copilot CLI goes on by itself: one turn, the user’s, with one end', async () => {
  const { chat, child, calls } = await answered();
  chat.send('two');
  await settle();
  playTurn(child, [...OWN_TURN, said('own-5', 'The build is done.')]);
  assert.equal(chat.status.ownTurn, undefined);
  child.event({ type: 'user.message', id: 'u2', data: { content: 'two', delivery: 'queued' } });
  playTurn(child, [said('a2', 'Two.'), IDLE]);
  assert.ok(!chat.status.busy);
  assert.deepEqual(calls.unsent, []);
});

test('a turn of its own that never ends: Stop frees the tab and gives the waiting message back, also when Copilot CLI does not answer', async () => {
  for (const answers of [true, false]) {
    const { chat, child, calls, fire } = await answered();
    playTurn(child, OWN_TURN);
    chat.send('two');
    await settle();
    fire(TAKEN_WAIT_MS);
    assert.ok(chat.status.busy && chat.status.ownTurn && chat.status.queued === 1);
    chat.interrupt();
    await settle();
    assert.deepEqual(calls.unsent, ['two']);
    assert.equal(child.methods().at(-1), 'session.abort');
    if (answers) {
      child.event(ABORTED);
    } else {
      fire(ABORT_WAIT_MS);
      await settle();
      assert.equal(child.killed, 1);
    }
    assert.ok(!chat.status.busy);
    assert.equal(chat.status.lastTurn.interrupted, true);
    assert.equal(child.killed, answers ? 0 : 1);
  }
});

test("Stop having to end Copilot CLI's whole tree: the tab names the server that went with it, or that may go on", async () => {
  const start = {
    'a reply': async (chat, child) => {
      chat.send('two');
      await settle();
      child.event(userRecord('u2', 'two'));
    },
    'a turn of its own': async (_chat, child) => playTurn(child, OWN_TURN),
  };
  for (const [what, begin] of Object.entries(start)) {
    for (const tasks of [[server, shellTask('0', 'npm run build')], [shellTask('0', 'npm run build')]]) {
      const { chat, child, fire } = await answered(tasks);
      await begin(chat, child);
      assert.ok(chat.status.busy, what);
      chat.interrupt();
      await settle();
      fire(ABORT_WAIT_MS);
      await settle();
      assert.equal(child.killed, 1);
      assert.ok(!chat.status.busy);
      const ended = 'Copilot CLI did not answer Stop, so SessionsAI ended it, and with it what it had started detached: "npm run dev".';
      const left = 'This may still be running, and SessionsAI can no longer stop it: "npm run dev" (process 4007).';
      assert.deepEqual(notices(chat), tasks[0] === server ? [process.platform === 'win32' ? ended : left] : [], what);
    }
  }
});

test('the to-dos are read again for a change between turns, and a subagent at work starts no turn', async () => {
  const { chat, child } = await answered([agentTask('agent-1', 'Review the docs')]);
  const before = chat.live.todosChanged;
  child.event({ type: 'session.todos_changed', data: {} });
  assert.equal(chat.live.todosChanged, before + 1);
  playTurn(child, [said('s1', 'Reading.', { agentId: 'agent-1' }), { type: 'assistant.turn_start', id: 's2', data: {}, agentId: 'agent-1' }]);
  assert.ok(!chat.status.busy);
  assert.deepEqual(chat.status.background, [{ id: 'agent-1', kind: 'agent', name: 'Review the docs' }]);
});

test("a background subagent's card outlives the reply; a message goes beside it, and it can be answered later", async () => {
  const { chat, child } = await asking();
  child.event(request('main', file('cm')));
  child.event(request('sub', file('cs'), { agentId: 'agent-1' }));
  child.event(IDLE);
  await settle();
  assert.ok(!chat.status.busy);
  assert.deepEqual(answersOf(child), [['main', { kind: 'user-not-available' }]], "only the main agent's is closed");
  assert.deepEqual(waiting(chat), ['sub']);
  assert.equal(chat.status.awaiting, 1);
  chat.live.forget('');
  assert.deepEqual(waiting(chat), ['sub'], 'a log read leaves it');
  chat.interrupt();
  assert.deepEqual(waiting(chat), ['sub'], 'with no turn running there is nothing to stop');
  chat.send('two');
  await settle();
  playTurn(child, [userRecord('u2', 'two'), said('a2', 'Two.'), IDLE]);
  assert.ok(!chat.status.busy);
  assert.equal(chat.answer('sub', true), true);
  await settle();
  assert.deepEqual(answersOf(child).at(-1), ['sub', { kind: 'approve-once', approvedInteractively: true }]);
});

test("one asked between turns gets a card; Stop, a mode change and Copilot CLI exiting settle it; one whose subagent was stopped says so", async () => {
  const late = async () => {
    const made = await asking();
    made.child.event(IDLE);
    made.child.event(request('sub', file('cs'), { agentId: 'agent-1' }));
    await settle();
    assert.deepEqual(waiting(made.chat), ['sub']);
    return made;
  };
  const stop = await late();
  stop.chat.send('two');
  await settle();
  stop.child.event(userRecord('u2', 'two'));
  stop.chat.interrupt();
  stop.child.event(request('sub-2', file('ct'), { agentId: 'agent-1' }));
  stop.child.event({ type: 'permission.completed', id: 'pc', agentId: 'agent-1', data: { requestId: 'sub', result: { kind: 'cancelled', reason: 'Session aborted' } } });
  stop.child.event(ABORTED);
  await settle();
  assert.deepEqual(answersOf(stop.child), [['sub', { kind: 'reject' }], ['sub-2', { kind: 'reject' }]], 'one that comes while it stops is rejected too');
  assert.equal(cards(stop.chat)[0].why, 'You stopped the turn');

  const mode = await late();
  mode.chat.setMode('edits');
  await settle();
  assert.deepEqual(answersOf(mode.child), [['sub', { kind: 'approve-once' }]]);

  const died = await late();
  died.child.emit('exit', 1, null);
  await settle();
  assert.match(cards(died.chat)[0].why, /exited/);

  const cancelled = await late();
  cancelled.child.event({ type: 'permission.completed', id: 'pc', agentId: 'agent-1', data: { requestId: 'sub', result: { kind: 'cancelled', reason: 'subagent_cancelled' } } });
  assert.equal(cards(cancelled.chat)[0].state, 'cancelled');
  assert.doesNotMatch(cards(cancelled.chat)[0].why, /outside this chat/);
});

test('what runs in the background: only what still does, by name; a list that fails or never comes changes nothing', async () => {
  const { chat, child, fire } = await answered([
    shellTask('0', '\n  npm   run dev\nsecond line', { attachmentMode: 'detached' }),
    shellTask('1', 'npm test', { status: 'completed' }),
    agentTask('agent-1', 'Review the docs', { status: 'idle' }),
    agentTask('agent-2', undefined),
    { type: 'something-new', id: '9', status: 'running' },
    null,
  ]);
  const seen = [
    { id: '0', kind: 'command', name: 'npm run dev', detached: true, pid: 4000 },
    { id: 'agent-2', kind: 'agent', name: 'General' },
  ];
  assert.deepEqual(chat.status.background, seen);
  child.replies[TASKS] = new Error('Unhandled method session.tasks.list');
  child.event(CHANGED);
  await settle();
  assert.deepEqual(chat.status.background, seen);
  child.replies[TASKS] = 'hang';
  child.event(CHANGED);
  child.event(CHANGED);
  await settle();
  const asked = () => child.requests.filter((m) => m.method === TASKS).length;
  const before = asked();
  child.replies[TASKS] = { tasks: [] };
  fire(TASKS_WAIT_MS);
  await settle();
  assert.equal(asked(), before + 1, 'read once more for what changed while it waited');
  assert.equal(chat.status.background, undefined);
});

test('at most five tasks are named, and the rest counted', () => {
  const { stillRunningText, taskNames } = require('../out/copilotBackground');
  const some = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i), kind: i ? 'command' : 'agent', name: `t${i}` }));
  assert.equal(taskNames(some(1)), 'the subagent "t0"');
  assert.equal(taskNames(some(5)), 'the subagent "t0", "t1", "t2", "t3" and "t4"');
  assert.equal(taskNames(some(6)), 'the subagent "t0", "t1", "t2", "t3", "t4" and 1 more');
  assert.equal(stillRunningText(some(40)), 'Still running: the subagent "t0", "t1", "t2", "t3", "t4" and 35 more. End chat stops them.');
});

// ---------- stopping background work ----------

/** The background tasks the chat asked to stop, in order. */
const stopped = (child) => child.requests.filter((m) => m.method === CANCEL).map((m) => m.params.id);
const CANCEL = 'session.tasks.cancel';
/** Cancels like Copilot CLI: the task leaves the list. */
const cancels = { [CANCEL]: (p, child) => ({ cancelled: (child.tasks = child.tasks.filter((t) => t.id !== p.id)) && true }) };
const server = shellTask('7', 'npm run dev', { attachmentMode: 'detached' });

test('Stop ends attached commands and subagents too, and leaves a detached server running, named in the state', async () => {
  // Stopped just as the message went out: it comes back, and the abort leaves the subagent.
  const killed = [];
  const killTrees = async (pids) => void killed.push(pids);
  const { chat, child, calls } = await answered([shellTask('0', 'npm run build'), server, agentTask('agent-1', 'Review the docs')], { killTrees }, cancels);
  chat.send('two');
  await settle();
  chat.interrupt();
  assert.ok(!child.methods().includes('session.abort'), 'the abort would end only the shell of the build');
  assert.equal(child.methods().at(-1), WITHDRAW, 'the message is asked for at once');
  await settle();
  assert.deepEqual(killed[0], [4000]);
  assert.deepEqual(child.methods().slice(-4), [WITHDRAW, 'session.abort', CANCEL, CANCEL]);
  child.event(ABORTED);
  await settle();
  assert.deepEqual(stopped(child), ['0', 'agent-1']);
  assert.deepEqual(calls.unsent, ['two']);
  assert.deepEqual(chat.status.background.map((t) => t.id), ['7']);
  assert.equal(child.killed, 0, 'Copilot CLI itself goes on');
  assert.ok(chat.active && !chat.status.busy);
});

test('a message not taken yet is aborted at once when no attached command runs, or it would be taken meanwhile', async () => {
  for (const tasks of [[], [server, agentTask('agent-1', 'Review the docs')]]) {
    const { chat, child, calls } = await answered(tasks, { killTrees: async () => undefined }, cancels);
    chat.send('two');
    await settle();
    chat.interrupt();
    assert.equal(child.methods().at(-1), 'session.abort');
    child.event(ABORTED);
    await settle();
    assert.equal(child.methods().filter((m) => m === 'session.abort').length, 1, 'once');
    assert.deepEqual(calls.unsent, ['two']);
    assert.deepEqual(stopped(child), tasks.length ? ['agent-1'] : []);
  }
});

test("Stop ends the commands' processes first, the one the reply waits for too, then aborts the reply", async () => {
  const order = [];
  let ended;
  const killTrees = (pids) => (order.push(pids), new Promise((r) => (ended = r)));
  const { chat, child, fire } = await answered([shellTask('0', 'npm run build'), server], { killTrees }, cancels);
  chat.send('two');
  await settle();
  child.event(userRecord('u2', 'two'));
  child.tasks = [...child.tasks, shellTask('1', 'npm test', { executionMode: 'sync' }), agentTask('agent-1', 'Review the docs')];
  const aborts = () => child.methods().filter((m) => m === 'session.abort').length;
  chat.interrupt();
  await settle();
  assert.deepEqual(order, [[4000, 4001]], 'not the detached one, and a subagent has no process');
  assert.equal(aborts(), 0, 'the abort waits for them');
  ended();
  await settle();
  assert.equal(aborts(), 1);
  fire(TREES_STOP_MS);
  assert.equal(aborts(), 1, 'once');
  child.event(ABORTED);
  await settle();
  assert.ok(!chat.status.busy);
});

test('Stop aborts the reply all the same when the list or the end of its commands takes too long, or fails', async () => {
  for (const [what, replies, killTrees, late] of [
    ['no list', { [TASKS]: 'hang' }, async () => undefined, true],
    ['a kill that hangs', {}, () => new Promise(() => undefined), true],
    ['a kill that fails', {}, () => Promise.reject(new Error('no taskkill')), false],
    ['a list that fails', { [TASKS]: new Error('Unhandled method') }, async () => undefined, false],
  ]) {
    const { chat, child, fire } = await answered([shellTask('0', 'npm run build')], { killTrees }, cancels);
    chat.send('two');
    await settle();
    child.event(userRecord('u2', 'two'));
    Object.assign(child.replies, replies);
    chat.interrupt();
    await settle();
    assert.equal(child.methods().includes('session.abort'), !late, what);
    if (late) {
      fire(TREES_STOP_MS);
      // Processes being ended get longer: an abort before their tree is read would leave what the shells ran.
      assert.equal(child.methods().includes('session.abort'), what === 'no list', what);
      fire(TREES_KILL_MS);
    }
    assert.equal(child.methods().filter((m) => m === 'session.abort').length, 1, what);
    fire(ABORT_WAIT_MS);
    assert.equal(child.killed, 1, `${what}: and the runtime is killed when the abort does nothing either`);
  }
});

test('a reply that ends while Stop ends its commands is not aborted: the next one would be', async () => {
  let ended;
  const { chat, child } = await answered([shellTask('0', 'npm run build')], { killTrees: () => new Promise((r) => (ended = r)) }, cancels);
  chat.send('two');
  await settle();
  child.event(userRecord('u2', 'two'));
  chat.interrupt();
  await settle();
  const end = ended;
  playTurn(child, [said('a2', 'Two.'), IDLE]);
  await settle();
  assert.ok(!chat.status.busy);
  chat.send('three');
  await settle();
  end();
  await settle();
  assert.ok(!child.methods().includes('session.abort'));
  assert.ok(chat.status.busy);
});

test('a command the reply waits for is not named as running in the background', async () => {
  const { chat } = await answered([shellTask('0', 'npm test', { executionMode: 'sync' }), server]);
  assert.deepEqual(chat.status.background.map((t) => t.id), ['7']);
});

test('a reply that ends by itself stops nothing in the background', async () => {
  const { child } = await answered([shellTask('0', 'npm run build'), server], {}, cancels);
  assert.deepEqual(stopped(child), []);
});

test('ending the chat stops all of it, detached or not, before the shutdown, without waiting for any of it', async () => {
  const killed = [];
  const killTrees = async (pids) => void killed.push([pids, stopped(child).length]);
  const { chat, child, fire } = await answered([shellTask('0', 'npm run build'), server, shellTask('1', 'npm test', { status: 'completed' })], { killTrees }, cancels);
  const done = chat.end();
  await settle();
  assert.deepEqual(killed, [[[4000, 4007], 0]], 'their processes first, and not one that has ended');
  assert.deepEqual(stopped(child), ['0', '7']);
  assert.deepEqual(child.methods().slice(-4), [CANCEL, CANCEL, 'session.detach', 'runtime.shutdown']);
  fire(TASKS_STOP_MS);
  assert.equal(child.methods().filter((m) => m === 'session.detach').length, 1, 'once');
  child.emit('exit', 0, null);
  await done;
  assert.deepEqual(notices(chat), []);
});

test('ending the chat during a reply lets it finish, then stops what runs in the background', async () => {
  const { chat, child } = await answered([server], {}, cancels);
  chat.send('two');
  await settle();
  child.event(userRecord('u2', 'two'));
  void chat.end();
  await settle();
  assert.deepEqual(stopped(child), []);
  playTurn(child, [said('a2', 'Two.'), IDLE]);
  await settle();
  assert.deepEqual(stopped(child), ['7']);
  assert.equal(child.methods().at(-1), 'runtime.shutdown');
  // What Copilot CLI would do with that is nobody's turn any more.
  playTurn(child, OWN_TURN);
  assert.ok(!chat.status.busy);
});

test('a stop of background work that gets no answer holds up neither the shutdown nor the closing window', async () => {
  for (const [what, replies] of [
    ['the list', { [TASKS]: 'hang' }],
    ['the stop', { [CANCEL]: 'hang' }],
  ]) {
    for (const closing of [false, true]) {
      const { chat, child, fire } = await answered([server], {}, cancels);
      Object.assign(child.replies, replies);
      const done = closing ? chat.dispose() : chat.end();
      await settle();
      assert.ok(!child.methods().includes('session.detach'), what);
      if (closing) {
        fire(TASKS_STOP_MS);
        assert.ok(!child.methods().includes('session.detach'), 'the window has the shorter limit');
      }
      fire(closing ? TASKS_STOP_CLOSING_MS : TASKS_STOP_MS);
      await settle();
      assert.deepEqual(child.methods().slice(-2), ['session.detach', 'runtime.shutdown'], `${what}: the normal shutdown`);
      assert.ok(child.ended, 'and the end of its input');
      assert.equal(child.killed, 0, 'with its own time to exit');
      fire(RUNTIME_CLOSE_MS);
      await settle();
      assert.equal(child.killed, 1);
      await done;
    }
  }
});

/** A clock of its own: `run` lets the timers fire in their order, and `now` is the time that has passed. */
function virtualClock() {
  const timers = [];
  const clock = {
    now: 0,
    setTimeout: (f, ms) => {
      const t = { f, at: clock.now + ms };
      timers.push(t);
      return t;
    },
    clearTimeout: (t) => timers.includes(t) && timers.splice(timers.indexOf(t), 1),
    /** Until `test` holds, or `ms` have passed. */
    run: async (test, ms = 20_000) => {
      const end = clock.now + ms;
      for (await settle(); !test(); await settle()) {
        const next = timers.sort((a, b) => a.at - b.at)[0];
        if (!next || next.at > end) return;
        timers.shift();
        clock.now = next.at;
        next.f();
      }
    },
  };
  return clock;
}

test('the window closes with a runtime that stops answering, at whatever step: it is killed in time, not later than before', async () => {
  // VS Code ends the extension host 5 s after it asks it to stop. Before background work was stopped here it took 4.5 s.
  const reply = async (chat, child) => {
    chat.send('two');
    await settle();
    child.event(userRecord('u2', 'two'));
  };
  const all = { [TASKS]: 'hang', [CANCEL]: 'hang', 'session.abort': 'hang', 'session.detach': 'hang', 'runtime.shutdown': 'hang' };
  for (const [what, begin, replies, killTrees] of [
    ['no reply', async () => undefined, all],
    ['a reply', reply, all],
    ['a turn of its own', async (_chat, child) => playTurn(child, OWN_TURN), all],
    ['a reply, and its commands do not end', reply, { ...all, [TASKS]: undefined }, () => new Promise(() => undefined)],
    ['a reply that ends as it is aborted, then nothing', reply, { ...all, 'session.abort': (_p, child) => (setImmediate(() => child.event(ABORTED)), {}) }],
    ['a reply, a stop that works, and no exit', reply, { ...all, [TASKS]: undefined, [CANCEL]: { cancelled: true }, 'session.abort': (_p, child) => (setImmediate(() => child.event(ABORTED)), {}), 'session.detach': {} }],
  ]) {
    const clock = virtualClock();
    const { chat, child } = await answered([shellTask('0', 'npm run build'), server], { clock, killTrees: killTrees ?? (async () => undefined) });
    await begin(chat, child);
    const list = child.replies[TASKS];
    Object.assign(child.replies, replies, replies[TASKS] ? {} : { [TASKS]: list });
    const start = clock.now;
    const done = chat.dispose();
    if (what.startsWith('a reply')) {
      await clock.run(() => child.methods().includes('session.abort'));
      assert.ok(clock.now - start <= 2500, `${what}: asked to stop after ${clock.now - start} ms, which leaves it time to`);
    }
    await clock.run(() => child.killed);
    assert.equal(child.killed, 1, what);
    assert.ok(clock.now - start <= 4500, `${what}: killed after ${clock.now - start} ms`);
    await done;
    await clock.run(() => false);
    assert.equal(child.killed, 1, `${what}: once`);
  }
});

test('ending the chat ends no command whose process id was free meanwhile: it may be another program’s, and the tab names it', async () => {
  const other = shellTask('8', 'npm run docs', { attachmentMode: 'detached' });
  for (const end of ['end', 'dispose']) {
    const killed = [];
    const told = [];
    const gone = new Set();
    const options = { killTrees: async (pids) => void killed.push(...pids), isRunning: (pid) => !gone.has(pid), onLeftRunning: (t) => told.push(t) };
    const { chat, child, fire } = await answered([server, other, shellTask('0', 'npm run build')], options, cancels);
    fire(DETACHED_LOOK_MS);
    // Its process ends, and another program has the id by the next look but one; Copilot CLI still lists it as running.
    gone.add(4008);
    fire(DETACHED_LOOK_MS);
    gone.delete(4008);
    fire(DETACHED_LOOK_MS);
    void chat[end]();
    await settle();
    assert.deepEqual(killed, [4007, 4000]);
    assert.deepEqual(stopped(child), ['7', '0'], 'and Copilot CLI is not asked to end it either');
    child.emit('exit', 0, null);
    await settle();
    assert.deepEqual(told, ['This may still be running, and SessionsAI can no longer stop it: "npm run docs".']);
  }
});

test('a detached command never looked at is not ended by its id; one started during the last reply is looked at', async () => {
  const run = async (hears) => {
    const killed = [];
    const told = [];
    const made = await answered([], { killTrees: async (pids) => void killed.push(...pids), onLeftRunning: (t) => told.push(t) }, cancels);
    made.chat.send('two');
    await settle();
    made.child.event(userRecord('u2', 'two'));
    const done = made.chat.end();
    made.child.tasks = [server];
    if (hears) {
      made.child.event(CHANGED);
      await settle();
      made.child.event(IDLE);
    } else {
      made.child.replies[TASKS] = (_p, child) => (child.asked = (child.asked ?? 0) + 1) && (child.asked === 1 ? new Error('busy') : { tasks: child.tasks });
      made.child.event(IDLE);
    }
    await settle();
    made.child.emit('exit', 0, null);
    await done;
    return { killed, told };
  };
  assert.deepEqual(await run(true), { killed: [4007], told: [] });
  assert.deepEqual(await run(false), { killed: [], told: ['This may still be running, and SessionsAI can no longer stop it: "npm run dev".'] });
});

test('commands that could not be ended in time as the chat ended are named too', async () => {
  const told = [];
  const { chat, child, fire } = await answered([server, shellTask('0', 'npm run build')], { killTrees: () => new Promise(() => undefined), onLeftRunning: (t) => told.push(t) });
  void chat.end();
  await settle();
  fire(TASKS_STOP_MS);
  await settle();
  assert.ok(!child.methods().includes('session.detach'), 'a slow end of the processes gets longer');
  fire(TREES_KILL_MS);
  await settle();
  assert.equal(child.methods().at(-1), 'runtime.shutdown');
  child.emit('exit', 0, null);
  await settle();
  assert.deepEqual(told, ['This may still be running, and SessionsAI can no longer stop it: "npm run dev" (process 4007) and "npm run build".']);
});

test('the looks at a detached command stop when it, or Copilot CLI, is gone', async () => {
  let looks = 0;
  const { child, fire } = await answered([server], { isRunning: () => !!++looks });
  const more = () => {
    const before = looks;
    fire(DETACHED_LOOK_MS);
    return looks - before;
  };
  assert.deepEqual([more(), more()], [1, 1]);
  child.tasks = [];
  child.event(CHANGED);
  await settle();
  assert.equal(more(), 0);
  child.tasks = [server];
  child.event(CHANGED);
  await settle();
  assert.equal(more(), 1);
  child.emit('exit', 1, null);
  await settle();
  assert.equal(more(), 0);
});

test('Copilot CLI refusing or failing to stop a task still shuts down', async () => {
  for (const reply of [{ cancelled: false }, new Error('Unknown task')]) {
    const { chat, child } = await answered([server], {}, { [CANCEL]: reply });
    void chat.end();
    await settle();
    assert.equal(child.methods().at(-1), 'runtime.shutdown');
  }
});

test('Copilot CLI crashing: the tab names what ended with it, and what may still run with its process id', async () => {
  const { chat, child } = await answered([shellTask('0', 'npm run build'), server, agentTask('agent-1', 'Review the docs')]);
  child.emit('exit', 1, null);
  await settle();
  assert.deepEqual(notices(chat), [
    'GitHub Copilot CLI exited with code 1.',
    'This ended with it: the subagent "Review the docs". This may still be running, and SessionsAI can no longer stop it: "npm run build" and "npm run dev" (process 4007).',
  ]);
  assert.equal(chat.status.background, undefined);
  assert.equal(child.killed, 0, 'nothing is killed by its number');

  const none = await answered([]);
  none.child.emit('exit', 1, null);
  await settle();
  assert.deepEqual(notices(none.chat), [], 'with nothing running, nothing is lost: the next message starts it again');
});
