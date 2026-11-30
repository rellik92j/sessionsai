const test = require('node:test');
const assert = require('node:assert/strict');
const { launchFolder } = require('../out/launchFolder');

test('a lowercase drive letter becomes uppercase on Windows', () => {
  assert.equal(launchFolder('c:\\Users\\me\\repo', 'win32'), 'C:\\Users\\me\\repo');
  assert.equal(launchFolder('d:/work/repo', 'win32'), 'D:/work/repo');
  assert.equal(launchFolder('c:', 'win32'), 'C:');
});

test('an uppercase drive letter is left as it is', () => {
  assert.equal(launchFolder('C:\\Users\\me\\repo', 'win32'), 'C:\\Users\\me\\repo');
});

test('only the drive letter changes, not the rest of the path', () => {
  assert.equal(launchFolder('c:\\users\\me\\repo', 'win32'), 'C:\\users\\me\\repo');
});

test('paths without a drive letter are unchanged on Windows', () => {
  assert.equal(launchFolder('\\\\server\\share\\repo', 'win32'), '\\\\server\\share\\repo');
  assert.equal(launchFolder('//server/share/repo', 'win32'), '//server/share/repo');
  assert.equal(launchFolder('repo\\sub', 'win32'), 'repo\\sub');
  assert.equal(launchFolder('', 'win32'), '');
});

test('other platforms keep every path as it is', () => {
  assert.equal(launchFolder('c:\\Users\\me\\repo', 'linux'), 'c:\\Users\\me\\repo');
  assert.equal(launchFolder('/home/me/repo', 'darwin'), '/home/me/repo');
  assert.equal(launchFolder('/home/me/repo', 'linux'), '/home/me/repo');
});
