const test = require('node:test');
const assert = require('node:assert/strict');
const { launchFolder, unsafeInCopiedFolder } = require('../out/launchFolder');

test('the copied cd keeps every folder whose name is literal in double quotes', () => {
  const names = ['demo', 'with space', '[ab] (c) {d}', 'R&D', 'a;b', 'a,b', 'a=b', 'a^b', "it's", '\u2018a\u2019', '#a', '@a', '~a', '100% done'];
  // Accents as one character and as a letter with a combining mark (which unsafeShellPath refuses on Windows).
  names.push('caf\u00e9', 'cafe\u0301', '\u00fcber', 'u\u0308ber', '\u65e5\u672c');
  for (const name of names) {
    assert.equal(unsafeInCopiedFolder(`C:\\work\\${name}\\src`, 'win32'), undefined, name);
    assert.equal(unsafeInCopiedFolder(`/work/${name}/src`, 'linux'), undefined, name);
  }
  assert.equal(unsafeInCopiedFolder('C:\\', 'win32'), undefined);
  assert.equal(unsafeInCopiedFolder('\\\\server\\share', 'win32'), undefined);
  assert.equal(unsafeInCopiedFolder('/work/%x%', 'darwin'), undefined, 'there is no cmd off Windows');
});

test('the copied cd leaves out a folder a shell could act on in double quotes', () => {
  const bad = { '$(echo HIT)': '$', $x: '$', '`echo HIT`': '`', 'a"b': '"', '\u201ca': '\u201c', 'a\u201d': '\u201d', '\u201ea': '\u201e', 'a!b': '!', 'a\nb': '\n', 'a\rb': '\r', 'a\u001bb': '\u001b' };
  for (const [name, ch] of Object.entries(bad)) {
    assert.equal(unsafeInCopiedFolder(`C:\\work\\${name}`, 'win32'), ch, JSON.stringify(name));
    assert.equal(unsafeInCopiedFolder(`/work/${name}/src`, 'linux'), ch, JSON.stringify(name));
  }
  assert.equal(unsafeInCopiedFolder('C:\\work\\%x%', 'win32'), '%');
  assert.equal(unsafeInCopiedFolder('/work/a\\', 'linux'), '\\');
  assert.equal(unsafeInCopiedFolder('/work/a\\\\b', 'darwin'), '\\');
});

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
