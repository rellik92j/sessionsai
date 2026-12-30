// Which files a unified diff names (SA-390): a Copilot CLI write is judged by them when it sends no fileEdits.
const test = require('node:test');
const assert = require('node:assert/strict');
const { diffPaths, pathKey, placePaths } = require('../out/diffPaths');

const all = (paths) => ({ paths, complete: true, unread: false });
const hunk = '@@ -1 +1 @@\n-a\n+b\n';

test("Copilot CLI 1.0.123's own form: an edit and a new file", () => {
  assert.deepEqual(diffPaths(`\ndiff --git a/C:/my work/a.txt b/C:/my work/a.txt\nindex 0000000..0000000 100644\n--- a/C:/my work/a.txt\n+++ b/C:/my work/a.txt\n@@ -1,4 +1,4 @@\n one\n-two\n+three\n four\n \n`), all(['C:/my work/a.txt']));
  assert.deepEqual(diffPaths(`\ndiff --git a/C:/w/n.txt b/C:/w/n.txt\ncreate file mode 100644\nindex 0000000..0000000\n--- a/dev/null\n+++ b/C:/w/n.txt\ncopilot:whole-file-v1\n@@ -1,0 +1,1 @@\n+hi\n\n`), all(['C:/w/n.txt']));
  // That exact line only.
  for (const line of ['copilot:whole-file-v2', 'copilot:whole-file-v1 b/other.txt', 'xcopilot:whole-file-v1']) {
    assert.equal(diffPaths(`--- a/dev/null\n+++ b/n.txt\n${line}\n@@ -1,0 +1,1 @@\n+hi\n`).unread, true, line);
  }
});

test('moves, copies, deletions, several files and git-quoted names are all read', () => {
  assert.deepEqual(diffPaths('diff --git a/old name.txt b/new name.txt\nsimilarity index 100%\nrename from old name.txt\nrename to new name.txt\n'), all(['old name.txt', 'new name.txt']));
  assert.deepEqual(diffPaths('diff --git a/x b/y\ncopy from x\ncopy to y\n'), all(['x', 'y']));
  assert.deepEqual(diffPaths(`diff --git a/gone b/gone\ndeleted file mode 100644\n--- a/gone\n+++ /dev/null\n${hunk}`), all(['gone']));
  assert.deepEqual(diffPaths(`diff --git a/one b/one\n--- a/one\n+++ b/one\n${hunk}diff --git a/two b/three\n--- a/two\n+++ b/three\n${hunk}`), all(['one', 'two', 'three']));
  assert.deepEqual(diffPaths('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nold mode 100644\nnew mode 100755\n'), all(['café.txt']));
  assert.deepEqual(diffPaths(`Index: s.txt\n=====\n--- s.txt\t2026-01-01 10:00:00\n+++ s.txt\t2026-01-01 10:00:01\n${hunk}`), all(['s.txt']));
  // Only the `diff --git` line names these: a file with a space, and two names without a/ and b/.
  assert.deepEqual(diffPaths('diff --git a/a b.bin b/a b.bin\nBinary files a/a b.bin and b/a b.bin differ\n'), all(['a b.bin']));
  assert.deepEqual(diffPaths('diff --git one two\n'), all(['one', 'two']));
});

test('a changed line that looks like a header names no file, and a header after a hunk that ends early does', () => {
  assert.deepEqual(diffPaths('--- a/x.sql\n+++ b/x.sql\n@@ -1,2 +1,2 @@\n--- a/not a file\n+++ b/not a file\n same\n'), all(['x.sql']));
  const short = diffPaths('--- a/x\n+++ b/x\n@@ -1,9 +1,9 @@\n same\ndiff --git a/y b/y\n');
  assert.deepEqual(short, { paths: ['x', 'y'], complete: false, unread: false });
});

test('a "Binary files" line gives its two paths, with no diff --git line above it too', () => {
  const after = `--- a/x\n+++ b/x\n${hunk}`;
  assert.deepEqual(diffPaths(`${after}Binary files a//elsewhere/one.bin and b//elsewhere/two.bin differ\n`), all(['x', '/elsewhere/one.bin', '/elsewhere/two.bin']));
  assert.deepEqual(diffPaths('diff --git a/salt and pepper.bin b/salt and pepper.bin\nnew file mode 100644\nBinary files /dev/null and b/salt and pepper.bin differ\n'), all(['salt and pepper.bin']));
  assert.deepEqual(diffPaths('Binary files a/gone.bin and /dev/null differ\n'), all(['gone.bin']));
  assert.deepEqual(diffPaths('Binary files "a/caf\\303\\251.bin" and "b/caf\\303\\251.bin" differ\n'), all(['café.bin']));
  for (const line of ['Binary files differ', 'Binary files one differ', 'Binary files a and b and c differ']) {
    assert.equal(diffPaths(`${after}${line}\n`).unread, true, line);
  }
});

test('a line with more places to split it than any two paths have is not understood, and costs no time', () => {
  const name = (spaces) => `x${' '.repeat(spaces)}y`;
  const line = (spaces) => `diff --git a/${name(spaces)} b/${name(spaces)}\n`;
  assert.deepEqual(diffPaths(line(100)), all([name(100)]));
  assert.deepEqual(diffPaths(line(20_000)), { paths: [], complete: false, unread: true });
  assert.equal(diffPaths(`Binary files a/x${' and '.repeat(20_000)}b/y differ\n`).unread, true);
});

test('a path from a POSIX root gets back the first slash that a/ hides, when the diff spells a known path so', () => {
  const place = (names, ...known) => placePaths(names, known);
  assert.deepEqual(place(['home/me/x', '/home/me/x'], '/home/me/x'), { paths: ['/home/me/x', '/home/me/x'], placed: true });
  assert.deepEqual(place(['etc/x', 'home/me/etc/x'], '/home/me/etc/x'), { paths: ['/etc/x', '/home/me/etc/x'], placed: true });
});

test('a path relative to the folder is the known file that ends with it, one file for one name', () => {
  const place = (names, ...known) => placePaths(names, known);
  assert.deepEqual(place(['src/x'], '/w/src/x'), { paths: ['/w/src/x'], placed: true });
  assert.deepEqual(place(['old', 'new'], '/w/new', '/w/old', '/w/new'), { paths: ['/w/old', '/w/new'], placed: true });
  assert.deepEqual(place(['Src/X'], 'C:\\w\\src\\x'), { paths: ['C:\\w\\src\\x'], placed: true });
  // Half a name is no match, and the shorter of two names is another file, from the root for all the diff says.
  assert.deepEqual(place(['x'], '/w/ax'), { paths: ['x'], placed: false });
  assert.deepEqual(place(['x', 'etc/x'], '/w/etc/x'), { paths: ['x', '/w/etc/x'], placed: false });
  assert.deepEqual(place(['etc/x', '/w/etc/x'], '/w/etc/x'), { paths: ['etc/x', '/w/etc/x'], placed: false });
});

test('beside a relative fileName, a path that may be from a POSIX root is not placed; with drive letters it is relative', () => {
  assert.deepEqual(placePaths(['a.txt'], ['a.txt'], true), { paths: ['a.txt'], placed: true });
  assert.deepEqual(placePaths(['a.txt'], ['./a.txt'], true), { paths: ['./a.txt'], placed: true });
  assert.deepEqual(placePaths(['a.txt', 'etc/x'], ['a.txt'], true), { paths: ['a.txt', 'etc/x'], placed: false });
  assert.deepEqual(placePaths(['x.txt'], ['src/x.txt'], true), { paths: ['x.txt'], placed: false });
  assert.deepEqual(placePaths(['a.txt', 'etc/x'], ['a.txt'], false), { paths: ['a.txt', 'etc/x'], placed: true });
  assert.deepEqual(placePaths(['a.txt', 'old.txt'], ['C:\\w\\a.txt'], true), { paths: ['C:\\w\\a.txt', 'old.txt'], placed: true });
});

test('a network path is one file whatever its slashes and case; in WSL only the distribution has no case', () => {
  assert.equal(pathKey('//Server/Share/W\\A.txt', false), pathKey('\\\\server\\share\\w\\a.txt', false));
  assert.equal(pathKey('//WSL.localhost/ubuntu/home/A', false), pathKey('\\\\wsl.localhost\\Ubuntu\\home\\A', false));
  assert.equal(pathKey('//wsl$/Ubuntu/home/A', false), pathKey('\\\\wsl$\\Ubuntu\\home\\A', false));
  assert.notEqual(pathKey('//wsl.localhost/Ubuntu/home/A', false), pathKey('\\\\wsl.localhost\\Ubuntu\\home\\a', false));
  // A path no server's name starts may end up in WSL, so its case counts; one on a drive is still a drive's.
  for (const start of ['\\\\?\\UNC\\wsl$\\Ubuntu\\', '\\\\.\\UNC\\wsl.localhost\\Ubuntu\\', '\\\\\\home\\']) {
    assert.notEqual(pathKey(`${start}A`, false), pathKey(`${start}a`, false), start);
  }
  assert.equal(pathKey('\\\\?\\C:\\W\\A', false), pathKey('//?/c:/w/a', false));
  assert.notEqual(pathKey('/server/share/a', false), pathKey('//server/share/a', false));
  // On macOS and Linux // is the root, where case counts.
  assert.notEqual(pathKey('//w/A', true), pathKey('//w/a', true));
});

test('a network path gets back the first slashes a/ hides, when the diff spells a known path so', () => {
  const file = '\\\\server\\share\\w\\a.txt';
  const place = (...names) => placePaths(names, [file], false);
  assert.deepEqual(place('server/share/w/a.txt', 'Server\\other/x'), { paths: ['//server/share/w/a.txt', '//Server\\other/x'], placed: true });
  assert.deepEqual(place('/server/share/w/a.txt', '/server/other/x'), { paths: ['//server/share/w/a.txt', '//server/other/x'], placed: true });
  assert.deepEqual(place('a.txt'), { paths: [file], placed: true });
  assert.deepEqual(place('W/A.txt'), { paths: [file], placed: true });
});

test('a path short of its first slashes is not placed beside a network path or whole ones, unless it is a known file', () => {
  const file = '\\\\server\\share\\w\\a.txt';
  for (const names of [
    ['server/other/x'],
    ['/server/other/x'],
    ['a.txt', 'server/other/x'],
    ['//server/share/w/a.txt', 'server/other/x'],
    ['//server/share/w/a.txt', '/server/other/x'],
    ['server/share/w/a.txt', '/server/other/x'],
    ['/server/share/w/a.txt', 'server/other/x'],
    // Too short, or with too many slashes, to be a file on a share.
    ['server/share/w/a.txt', 'x'],
    ['//server/share/w/a.txt', '//x'],
    ['//server/share/w/a.txt', '///server/share/w/b.txt'],
  ]) {
    assert.equal(placePaths(names, [file], false).placed, false, names.join(' + '));
  }
  for (const names of [['C:/w/a.txt', 'server/other/x'], ['C:/w/a.txt', '/server/other/x'], ['server/other/x']]) {
    assert.equal(placePaths(names, ['C:\\w\\a.txt'], false).placed, false, names.join(' + '));
  }
});

test('what cannot be read is said, not left out', () => {
  const unread = (diff) => assert.equal(diffPaths(diff).unread, true, diff);
  unread(`--- a/x\n+++ b/x\nmoved to: /elsewhere/y\n${hunk}`);
  unread('*** Begin Patch\n*** Update File: x\n');
  unread(`--- "a/x\\q"\n+++ b/x\n${hunk}`);
  unread(`--- a/x\todd\n+++ b/x\n${hunk}`);
  unread('diff --git a/x b/y b/z\n');
  unread(`--- \n+++ b/x\n${hunk}`);
  for (const diff of ['', '+hi', hunk]) {
    assert.deepEqual(diffPaths(diff), { paths: [], complete: false, unread: false }, diff);
  }
});
