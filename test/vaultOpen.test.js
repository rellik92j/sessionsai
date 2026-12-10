// SA-435: whether the item panel may open a link's target. SessionsAI's own path guard, then the bundled rules.cjs
// `classifyOpen` (vendor/vault, the pinned todo-vault release), so the URL allowlist and the executable check are
// core's. Every path is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { decideOpen, pathGuard } = require('../out/vaultOpen');

const rules = require(path.join(__dirname, '..', 'vendor', 'vault', 'rules.cjs'));

const STREAMS = ['C:\\x\\evil.exe::$DATA', 'evil.exe:$DATA', 'evil.exe:stream'];

test('the guard refuses NTFS stream names before classifyOpen is asked, whatever the core release says', () => {
  let asked = 0;
  const spy = { classifyOpen: () => (asked++, { allowed: true }) };
  for (const kind of ['file', 'folder']) {
    for (const p of STREAMS) {
      const v = decideOpen(p, kind, spy);
      assert.equal(v.ok, false, `${kind} ${p}`);
      assert.match(v.reason, /colon/);
    }
  }
  assert.equal(asked, 0);
  // And with the real rules.
  for (const p of STREAMS) assert.equal(decideOpen(p, 'file', rules).ok, false, p);
});

test('the guard: a colon other than the drive letter, relative paths and network paths are refused on every platform', () => {
  for (const p of ['/tmp/a:b', '\\\\?\\C:\\x\\a.md', 'C:\\x\\a.md:x']) assert.match(pathGuard(p), /colon/, p);
  for (const p of ['\\\\server\\share\\a.md', '//host/share/a.md', '/\\host\\a.md']) assert.match(pathGuard(p), /network path/, p);
  for (const p of ['a.md', 'x/y.md', 'C:a.md', '\\x\\a.md', '.\\a.md']) assert.match(pathGuard(p), /not an absolute path/, p);
  assert.match(pathGuard('  '), /no path/);
  for (const p of ['C:\\x\\a.md', 'c:/x/a.md', '/home/u/a.md', 'D:\\folder']) assert.equal(pathGuard(p), undefined, p);
});

test('files and folders: allowed ones pass, classifyOpen refuses executables on both readings', () => {
  for (const p of ['C:\\x\\a.md', 'c:/x/a.md', '/home/u/a.md']) assert.deepEqual(decideOpen(p, 'file', rules), { ok: true }, p);
  assert.deepEqual(decideOpen('C:\\x\\folder', 'folder', rules), { ok: true });
  for (const p of ['C:\\x\\evil.exe', '/Users/u/x\\.jar', 'C:\\x\\evil.EXE. ', 'C:\\x\\tool.js', 'C:\\x\\run.ps1']) {
    const v = decideOpen(p, 'file', rules);
    assert.equal(v.ok, false, p);
    assert.equal(v.reason, rules.classifyOpen({ kind: 'file', value: p }).reason, `${p}: core's own sentence`);
  }
});

test('URLs: core\'s allowlist only, with its sentence for a refusal', () => {
  for (const u of ['https://example.com/a', 'http://example.com', 'mailto:someone@example.com']) assert.deepEqual(decideOpen(u, 'external', rules), { ok: true }, u);
  for (const u of ['vscode://x', 'file:///C:/x/a.md', 'javascript:alert(1)', 'command:workbench.action.quit', 'not a url']) {
    const v = decideOpen(u, 'external', rules);
    assert.equal(v.ok, false, u);
    assert.equal(v.reason, rules.classifyOpen({ kind: 'external', value: u }).reason, u);
  }
  // A URL is not a path: the guard does not see it.
  assert.deepEqual(decideOpen('https://example.com/a:b', 'external', rules), { ok: true });
});

test('a classifyOpen that throws is a refusal, not a crash', () => {
  const v = decideOpen('C:\\x\\a.md', 'file', { classifyOpen: () => { throw new Error('boom'); } });
  assert.equal(v.ok, false);
  assert.match(v.reason, /boom/);
});
