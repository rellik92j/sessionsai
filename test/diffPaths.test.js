// Which files a unified diff names (SA-390): a Copilot CLI write is judged by them when it sends no fileEdits.
const test = require('node:test');
const assert = require('node:assert/strict');
const { diffPaths } = require('../out/diffPaths');

const all = (paths) => ({ paths, complete: true, unread: false });
const hunk = '@@ -1 +1 @@\n-a\n+b\n';

test("Copilot CLI 1.0.123's own form: an edit and a new file", () => {
  assert.deepEqual(diffPaths(`\ndiff --git a/C:/my work/a.txt b/C:/my work/a.txt\nindex 0000000..0000000 100644\n--- a/C:/my work/a.txt\n+++ b/C:/my work/a.txt\n@@ -1,4 +1,4 @@\n one\n-two\n+three\n four\n \n`), all(['C:/my work/a.txt']));
  assert.deepEqual(diffPaths(`\ndiff --git a/C:/w/n.txt b/C:/w/n.txt\ncreate file mode 100644\nindex 0000000..0000000\n--- a/dev/null\n+++ b/C:/w/n.txt\n@@ -1,0 +1,1 @@\n+hi\n`), all(['C:/w/n.txt']));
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

test('paths from the root keep their first slash, which Copilot CLI may write behind a/ or drop', () => {
  assert.deepEqual(diffPaths(`diff --git a/home/me/x b/home/me/x\n--- a/home/me/x\n+++ b//home/me/x\n${hunk}`, true), all(['/home/me/x']));
  assert.deepEqual(diffPaths(`--- a/dev/null\n+++ b/home/me/x\n${hunk}`, true), all(['/home/me/x']));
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
