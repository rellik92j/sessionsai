const test = require('node:test');
const assert = require('node:assert/strict');
const { startsCmdShim, terminalCommandParts } = require('../out/terminalCommand');

// A fake file system: only the paths listed are files.
const env = (platform, pathEnv, files) => ({ platform, pathEnv, isFile: (p) => files.includes(p) });

test('a bare name is found on the Windows PATH as .exe, or as the npm .cmd shim (SA-335)', () => {
  const PATH = 'C:\\Windows;"C:\\Users\\me\\AppData\\Roaming\\npm";C:\\tools';
  assert.deepEqual(terminalCommandParts('copilot', 'copilot', env('win32', PATH, ['C:\\Users\\me\\AppData\\Roaming\\npm\\copilot.cmd']), true), [
    'C:\\Users\\me\\AppData\\Roaming\\npm\\copilot.cmd',
  ]);
  // PATH order decides between folders; within one folder .exe comes before .cmd.
  assert.deepEqual(
    terminalCommandParts('copilot', 'copilot', env('win32', PATH, ['C:\\tools\\copilot.exe', 'C:\\Users\\me\\AppData\\Roaming\\npm\\copilot.cmd']), true),
    ['C:\\Users\\me\\AppData\\Roaming\\npm\\copilot.cmd'],
  );
  assert.deepEqual(
    terminalCommandParts('copilot', 'copilot', env('win32', PATH, ['C:\\tools\\copilot.cmd', 'C:\\tools\\copilot.exe']), true),
    ['C:\\tools\\copilot.exe'],
  );
  // Unset or blank: the default name, looked up the same way.
  assert.deepEqual(terminalCommandParts('', 'copilot', env('win32', PATH, ['C:\\tools\\copilot.exe']), true), ['C:\\tools\\copilot.exe']);
  assert.deepEqual(terminalCommandParts('   ', 'copilot', env('win32', PATH, ['C:\\tools\\copilot.exe']), true), ['C:\\tools\\copilot.exe']);
  // Found nowhere: left as it is, for the terminal to fail on and the tab to report.
  assert.deepEqual(terminalCommandParts('copilot', 'copilot', env('win32', PATH, []), true), ['copilot']);
});

test('a .cmd path, and a path with spaces, are kept whole when they exist', () => {
  const shim = 'C:\\Users\\me\\AppData\\Roaming\\npm\\copilot.cmd';
  assert.deepEqual(terminalCommandParts(shim, 'copilot', env('win32', '', [shim]), true), [shim]);
  const spaced = 'C:\\Program Files\\GitHub Copilot\\copilot.exe';
  assert.deepEqual(terminalCommandParts(`  ${spaced} `, 'copilot', env('win32', '', [spaced]), true), [spaced]);
  // A spaced path that is not there is split like any command, and its first word is not looked up (it has a folder).
  assert.deepEqual(terminalCommandParts(spaced, 'copilot', env('win32', 'C:\\tools', []), true), ['C:\\Program', 'Files\\GitHub', 'Copilot\\copilot.exe']);
});

test('a command with arguments is split on whitespace, and only its first word is looked up', () => {
  const PATH = 'C:\\nodejs';
  assert.deepEqual(terminalCommandParts('npx copilot', 'copilot', env('win32', PATH, ['C:\\nodejs\\npx.cmd']), true), ['C:\\nodejs\\npx.cmd', 'copilot']);
  // A name with an extension is the terminal's to find.
  assert.deepEqual(terminalCommandParts('copilot.exe', 'copilot', env('win32', PATH, ['C:\\nodejs\\copilot.exe.exe']), true), ['copilot.exe']);
});

test('a command starts a cmd shim when it is a .cmd or .bat, by path or found on the PATH (SA-530)', () => {
  const shim = 'C:\\my npm\\claude.cmd';
  const starts = (setting, platform, files) => startsCmdShim(setting, 'claude', env(platform, 'C:\\my npm;C:\\tools', files));
  assert.equal(starts('claude', 'win32', [shim]), true, 'a bare name that is only a shim');
  assert.equal(starts(undefined, 'win32', [shim]), true, 'the default name');
  assert.equal(starts(shim, 'win32', [shim]), true, 'a path with a space');
  assert.equal(starts('claude.CMD', 'win32', []), true);
  assert.equal(starts('C:\\tools\\claude.bat --verbose', 'win32', []), true);
  assert.equal(starts('npx claude', 'win32', ['C:\\tools\\npx.cmd']), true);
  assert.equal(starts('claude', 'win32', [shim, 'C:\\my npm\\claude.exe']), false, '.exe comes first in a folder');
  assert.equal(starts('C:\\tools\\claude.exe', 'win32', ['C:\\tools\\claude.exe', shim]), false);
  assert.equal(starts('claude', 'win32', []), false, 'found nowhere');
  assert.equal(starts('/opt/claude.cmd', 'linux', ['/opt/claude.cmd']), false, 'no cmd.exe off Windows');
});

test('nothing is looked up off Windows, or without resolve (Claude Code keeps its old rule)', () => {
  assert.deepEqual(terminalCommandParts('copilot', 'copilot', env('linux', '/usr/bin', ['/usr/bin/copilot']), true), ['copilot']);
  assert.deepEqual(terminalCommandParts('npx copilot', 'copilot', env('darwin', '/usr/bin', []), true), ['npx', 'copilot']);
  assert.deepEqual(terminalCommandParts('claude', 'claude', env('win32', 'C:\\npm', ['C:\\npm\\claude.cmd'])), ['claude']);
});
