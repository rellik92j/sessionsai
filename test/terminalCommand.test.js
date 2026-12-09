const test = require('node:test');
const assert = require('node:assert/strict');
const { terminalCommandParts } = require('../out/terminalCommand');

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

test('nothing is looked up off Windows, or without resolve (Claude Code keeps its old rule)', () => {
  assert.deepEqual(terminalCommandParts('copilot', 'copilot', env('linux', '/usr/bin', ['/usr/bin/copilot']), true), ['copilot']);
  assert.deepEqual(terminalCommandParts('npx copilot', 'copilot', env('darwin', '/usr/bin', []), true), ['npx', 'copilot']);
  assert.deepEqual(terminalCommandParts('claude', 'claude', env('win32', 'C:\\npm', ['C:\\npm\\claude.cmd'])), ['claude']);
});
