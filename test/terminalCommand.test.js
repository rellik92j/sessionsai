const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  claudeCommand,
  claudeShell,
  claudeStartRefusal,
  scriptMessageNeedsFile,
  scriptSafeName,
  terminalCommandParts,
  unsafeInScript,
  windowsCommandLine,
} = require('../out/terminalCommand');
const { claudeNewSessionArgs, claudeResumeArgs, claudeStartArgs } = require('../out/agents');
const { workerName, workerPrompt } = require('../out/vaultWorker');
const { handShim, npmExeShim, npmNodeShim, PACKAGE } = require('./helpers/cmdShims');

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

// ---------- Claude Code through npm's shim or another script on Windows (SA-532) ----------

const NPM = 'C:\\Users\\me\\npm';
const EXE = `${PACKAGE}\\bin\\claude.exe`;
const CLI = `${PACKAGE}\\cli.js`;

/** A fake Windows: `files` maps a path to its text, in any case; `links` maps a path to where it really is. */
const windows = (files, { pathEnv = `C:\\Windows;${NPM};C:\\tools`, links = {}, platform = 'win32', pathExt } = {}) => {
  const all = new Map(Object.entries(files).map(([p, text]) => [p.toLowerCase(), text]));
  const real = (p) => {
    const link = Object.entries(links).find(([from]) => p.toLowerCase().startsWith(from.toLowerCase()));
    return path.win32.normalize(link ? link[1] + p.slice(link[0].length) : p);
  };
  return {
    platform,
    pathEnv,
    pathExt,
    isFile: (p) => all.has(p.toLowerCase()),
    readText: (p) => all.get(p.toLowerCase()),
    realPath: (p) => ([...all.keys()].some((f) => f.startsWith(real(p).toLowerCase())) ? real(p) : undefined),
  };
};
const npmInstall = (more = {}) => ({ [`${NPM}\\claude`]: '#!/bin/sh', [`${NPM}\\claude.cmd`]: npmExeShim(EXE), [`${NPM}\\${EXE}`]: '', ...more });

test("npm's shim for Claude Code is left out: the program it names is started (SA-532)", () => {
  const program = { kind: 'npm', exe: `${NPM}\\${EXE}`, args: [] };
  // By the default name, by name with its ending, and by path.
  assert.deepEqual(claudeCommand('claude', windows(npmInstall())), program);
  assert.deepEqual(claudeCommand(undefined, windows(npmInstall())), program);
  assert.deepEqual(claudeCommand('claude.cmd', windows(npmInstall())), program);
  assert.deepEqual(claudeCommand(`${NPM}\\claude.cmd`, windows(npmInstall())), program);
  // The setting's own arguments are kept.
  assert.deepEqual(claudeCommand('claude --verbose', windows(npmInstall())), { ...program, args: ['--verbose'] });
  // A folder that is itself a link, as a Node version manager makes: both sides are resolved.
  const v = 'C:\\nvm\\v24';
  assert.deepEqual(claudeCommand('claude', windows({ [`${NPM}\\claude.cmd`]: npmExeShim(EXE), [`${v}\\${EXE}`]: '' }, { links: { [NPM]: v } })), { ...program, exe: `${v}\\${EXE}` });
});

test("npm's shim for an older Claude Code starts node with the script, with the shim's own node first (SA-532)", () => {
  const node = 'C:\\tools\\node.exe';
  const files = (flags, more) => ({ [`${NPM}\\claude.cmd`]: npmNodeShim(CLI, flags), [`${NPM}\\${CLI}`]: '', ...more });
  const at = (exe, args) => ({ kind: 'npm', exe, args: [...args, `${NPM}\\${CLI}`] });
  const lower = (c) => ({ ...c, exe: c.exe.toLowerCase() });
  assert.deepEqual(lower(claudeCommand('claude', windows(files('', { [node]: '' })))), at(node.toLowerCase(), []));
  assert.deepEqual(
    lower(claudeCommand('claude', windows(files('--no-warnings --max-old-space-size=4096', { [node]: '' })))),
    at(node.toLowerCase(), ['--no-warnings', '--max-old-space-size=4096']),
  );
  assert.deepEqual(claudeCommand('claude', windows(files('', { [node]: '', [`${NPM}\\node.exe`]: '' }))), at(`${NPM}\\node.exe`, []));
  // No node, a node that is itself a script, and flags that are not plain ones.
  assert.equal(claudeCommand('claude', windows(files(''))).kind, 'script');
  assert.equal(claudeCommand('claude', windows(files('', { 'C:\\tools\\node.cmd': '' }))).kind, 'script');
  for (const flags of ['--require x.js', '--import=x.js', '-e 1', '--a & rem', '--a  --b']) {
    assert.equal(claudeCommand('claude', windows(files(flags, { [node]: '' }))).kind, 'script', flags);
  }
});

test("a file that is not certainly npm's shim for Claude Code is another script (SA-532)", () => {
  const kind = (text, more = { [`${NPM}\\${EXE}`]: '' }, opts) => claudeCommand('claude', windows({ [`${NPM}\\claude.cmd`]: text, ...more }, opts)).kind;
  const good = npmExeShim(EXE);
  assert.equal(kind(good), 'npm');
  assert.equal(kind(good + 'rem more\r\n'), 'script', 'a line added at the end');
  assert.equal(kind('rem more\r\n' + good), 'script', 'a line added at the start');
  assert.equal(kind(good.replace('SETLOCAL', 'SETLOCAL & rem')), 'script', 'a line changed');
  assert.equal(kind(good.replace('%*', '--verbose %*')), 'script', 'an argument added');
  assert.equal(kind(good.replace(/\r\n/g, '\n')), 'script', 'other line ends');
  assert.equal(kind(good, {}), 'script', 'its program is missing');
  assert.equal(kind(undefined), 'script', 'it cannot be read');
  assert.equal(kind(handShim('C:\\node.exe', 'C:\\x.js')), 'script');
  // Another package, a program outside the shim's folder, by `..` or by a link, and one that is no program.
  const other = 'node_modules\\claude-wrapper\\claude.exe';
  assert.equal(kind(npmExeShim(other), { [`${NPM}\\${other}`]: '' }), 'script');
  const up = `${PACKAGE}\\..\\..\\..\\..\\evil.exe`;
  assert.equal(kind(npmExeShim(up), { 'C:\\Users\\me\\evil.exe': '' }), 'script');
  assert.equal(kind(good, { [`D:\\dev\\bin\\claude.exe`]: '' }, { links: { [`${NPM}\\${PACKAGE}`]: 'D:\\dev' } }), 'script');
  assert.equal(kind(npmExeShim(`${PACKAGE}\\claude.bat`), { [`${NPM}\\${PACKAGE}\\claude.bat`]: '' }), 'script');
});

test('any other .cmd or .bat, and cmd.exe, is a script; an executable is started as before (SA-532)', () => {
  const kind = (setting, files = {}, opts) => claudeCommand(setting, windows(files, opts)).kind;
  assert.equal(kind('cmd /c claude'), 'script');
  assert.equal(kind('C:\\Windows\\System32\\CMD.EXE /c claude'), 'script');
  assert.equal(kind('claude-2.1', { 'C:\\tools\\claude-2.1.cmd': '' }), 'script', 'a name with a dot');
  assert.equal(kind('npx claude', { 'C:\\tools\\npx.cmd': '' }), 'script');
  assert.equal(kind('claude', { 'C:\\tools\\claude.bat': '' }), 'script');
  assert.equal(kind('claude.CMD'), 'script', 'found nowhere');
  assert.equal(kind('tools\\claude.cmd'), 'script', "in the terminal's folder");
  assert.equal(kind('C:\\tools\\claude.cmd.', { 'C:\\tools\\claude.cmd.': '' }), 'script', 'Windows drops the dot');
  assert.equal(kind('winpty claude.cmd'), 'script');
  // PATHEXT decides which comes first in a folder, and the PATH which folder.
  const both = { 'C:\\tools\\claude.exe': '', 'C:\\tools\\claude.cmd': '' };
  assert.equal(kind('claude', both), 'direct');
  assert.equal(kind('claude', both, { pathExt: '.CMD;.EXE' }), 'script');
  assert.equal(kind('claude', { 'C:\\tools\\claude.exe': '', [`${NPM}\\claude.bat`]: '' }), 'script');
  // Executables: the setting's own words, never the path found for them.
  assert.deepEqual(claudeCommand('claude', windows(both)), { kind: 'direct', exe: 'claude', args: [] });
  assert.deepEqual(claudeCommand('claude', windows({})), { kind: 'direct', exe: 'claude', args: [] });
  assert.deepEqual(claudeCommand('node.exe C:\\x\\cli.js', windows({})), { kind: 'direct', exe: 'node.exe', args: ['C:\\x\\cli.js'] });
  const spaced = 'C:\\Program Files\\Claude\\claude.exe';
  assert.deepEqual(claudeCommand(spaced, windows({ [spaced]: '' })), { kind: 'direct', exe: spaced, args: [] });
});

test('off Windows nothing changes, whatever the command is called (SA-532)', () => {
  for (const platform of ['linux', 'darwin']) {
    const env = windows({ '/opt/claude.cmd': npmExeShim(EXE) }, { platform, pathEnv: '/opt' });
    for (const setting of ['claude', '/opt/claude.cmd', 'cmd /c claude', 'npx claude']) {
      const command = claudeCommand(setting, env);
      assert.deepEqual(command, { kind: 'direct', exe: setting.split(' ')[0], args: setting.split(' ').slice(1) });
      assert.deepEqual(claudeShell(command, ['a "b" & c\nd']), { shellPath: command.exe, shellArgs: [...command.args, 'a "b" & c\nd'] });
      assert.equal(claudeStartRefusal(command, { agent: 'a&rem', messageFile: true }, '/tmp/a&b'), undefined);
      assert.equal(scriptMessageNeedsFile(command, 'a\nb'), false);
    }
  }
});

test("a command line for npm's shim is quoted as a C runtime reads it (SA-532)", () => {
  assert.equal(windowsCommandLine(['--name', 'a b', '', 'x&y', 'say "hi"', 'C:\\a b\\', 'C:\\a\\', 'a\\"b', 'one\ntwo']), '--name "a b" "" x&y "say \\"hi\\"" "C:\\a b\\\\" C:\\a\\ "a\\\\\\"b" "one\ntwo"');
});

const script = { kind: 'script', exe: 'claude', args: [], file: 'C:\\tools\\claude.cmd' };
const TEMP = 'C:\\Users\\me\\AppData\\Local\\Temp\\claude-sessions-handoffs';

test('a start through a script is refused for an agent, model, effort or path cmd could act on, and says which (SA-532)', () => {
  const why = (start, temp = TEMP, command = script) => claudeStartRefusal(command, start, temp);
  assert.equal(why({ agent: 'plugin:ext-worker', model: 'claude-opus-5[1m]', effort: 'max', settingsDir: 'C:\\Users\\me\\store (1)', messageFile: true }), undefined);
  assert.equal(
    why({ agent: 'a&rem' }),
    'Claude Code was not started. It runs through a script here (C:\\tools\\claude.cmd), and the agent name, "a&rem", has "&", which the Windows command prompt could act on. To start it, set claudeSessions.claudeCommand to the full path of claude.exe.',
  );
  for (const ch of ['&', '|', '<', '>', '^', '%', '"', '!', '$', '`']) {
    assert.match(why({ agent: `a${ch}b` }), /the agent name/, ch);
    assert.match(why({ model: `a${ch}b` }), /the model name/, ch);
    assert.match(why({ effort: `a${ch}b` }), /the effort level/, ch);
    assert.match(why({ settingsDir: `C:\\a${ch}b` }), /storage folder/, ch);
    assert.match(why({ messageFile: true }, `C:\\a${ch}b`), /temporary folder/, ch);
    assert.match(why({}, TEMP, { ...script, file: `C:\\a${ch}b\\claude.cmd` }), /the script's path/, ch);
  }
  assert.match(why({ agent: 'a\nb' }), /has U\+000A/);
  assert.equal(why({}, 'C:\\a&b'), undefined, 'no file, so the temporary folder does not matter');
  // With an executable, or npm's shim, nothing is refused.
  for (const kind of ['direct', 'npm']) {
    assert.equal(why({ agent: 'a&rem', messageFile: true }, 'C:\\a&b', { kind, exe: 'C:\\x&y\\claude.exe', args: [] }), undefined);
  }
});

test('a script is given only text cmd cannot act on; anything else throws rather than runs (SA-532)', () => {
  assert.deepEqual(claudeShell({ ...script, exe: 'cmd', args: ['/c', 'claude'] }, ['--resume', 'id', 'Go on, please.']), { shellPath: 'cmd', shellArgs: ['/c', 'claude', '--resume', 'id', 'Go on, please.'] });
  for (const text of ['a&rem', '"a"', '%TEMP%', '^a', 'a|b', 'a>b', 'one\ntwo', 'a!b']) {
    assert.throws(() => claudeShell(script, ['--resume', 'id', text]), /was not started/, text);
    assert.equal(scriptMessageNeedsFile(script, text), true, text);
    assert.equal(unsafeInScript(scriptSafeName(text)), undefined, text);
  }
  assert.equal(scriptSafeName('SA-1 worker: Make 6" & 7" of %x%, (fine)…'), 'SA-1 worker: Make 6 7 of x , (fine)');
  assert.equal(scriptSafeName('Continued: ü é #1'), 'Continued: ü é #1');
  // Marks that Windows turns into a quote or a caret in an old code page.
  assert.equal(unsafeInScript(scriptSafeName('a\u0327\u3007\u02c6b')), undefined);
  assert.equal(scriptSafeName('&&'), 'Session');
  assert.equal(scriptSafeName('x'.repeat(500)).length, 120);
});

test('through real shims every message, name and agent arrives whole or is not started (SA-532)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-shims-'));
  try {
    const dirs = { npm: path.join(root, 'npm install'), hand: path.join(root, 'by hand') };
    const got = path.join(root, 'got.json');
    const stub = `require('fs').writeFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)));`;
    fs.mkdirSync(path.join(dirs.npm, PACKAGE), { recursive: true });
    fs.mkdirSync(dirs.hand);
    fs.writeFileSync(path.join(dirs.npm, CLI), stub);
    fs.writeFileSync(path.join(dirs.npm, 'claude.cmd'), npmNodeShim(CLI));
    fs.writeFileSync(path.join(dirs.hand, 'stub.js'), stub);
    fs.writeFileSync(path.join(dirs.hand, 'claude.cmd'), handShim(process.execPath, path.join(dirs.hand, 'stub.js')));
    const real = (dir) => ({
      platform: 'win32',
      pathEnv: `${dir};${path.dirname(process.execPath)}`,
      pathExt: process.env.PATHEXT,
      isFile: (p) => !!fs.statSync(p, { throwIfNoEntry: false })?.isFile(),
      readText: (p) => fs.readFileSync(p, 'utf8'),
      realPath: (p) => fs.realpathSync.native(p),
    });
    const commands = { npm: claudeCommand('claude', real(dirs.npm)), hand: claudeCommand('claude', real(dirs.hand)) };
    assert.equal(commands.npm.kind, 'npm');
    assert.equal(commands.hand.kind, 'script');
    const env = { ...process.env, SHIM_MARK: 'EXPANDED' };
    /** Starts what a terminal would, as Windows does: a .cmd through cmd.exe, a program with its line as it is. */
    const start = (command, args) => {
      fs.rmSync(got, { force: true });
      const { shellPath, shellArgs } = claudeShell(command, args);
      const line = typeof shellArgs === 'string' ? shellArgs : windowsCommandLine(shellArgs);
      const options = { cwd: root, env, windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 };
      if (command.kind === 'npm') {
        spawnSync(shellPath, [line], { ...options, argv0: `"${shellPath}"` });
      } else {
        spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${command.file}" ${line}"`], options);
      }
      return fs.existsSync(got) ? JSON.parse(fs.readFileSync(got, 'utf8')) : undefined;
    };
    const texts = ['Drag & rem drop', 'Make 6" wide & rem tall', 'this&rem', 'Read %SHIM_MARK%', 'Match ^a', 'a | rem b', 'a > nul', 'one\ntwo\r\nthree', '"one two" and "three"', 'C:\\a b\\', 'word '.repeat(1800) + 'end'];
    for (const text of texts) {
      const what = JSON.stringify(text.slice(0, 40));
      const worker = (name, message) => claudeNewSessionArgs({ agent: 'demo-worker' }, name, message);
      const name = workerName('SA-1', text);
      const prompt = workerPrompt('SA-1', text, { hasAgent: true });
      // npm's shim: everything as it is, in a new session and in a resumed one, with an agent's name too.
      for (const args of [worker(name, prompt), claudeResumeArgs('id', {}, text), claudeStartArgs({ agent: text })]) {
        assert.deepEqual(start(commands.npm, args), args, `npm: ${what}`);
      }
      // Another script: the name with less in it, the message in a file, and a refusal for the agent.
      assert.ok(scriptMessageNeedsFile(commands.hand, prompt), what);
      const safe = worker(scriptSafeName(name), `My first message is in ${root}\\message.md. Read it and do what it asks.`);
      assert.deepEqual(start(commands.hand, ['--add-dir', root, ...safe]), ['--add-dir', root, ...safe], `script: ${what}`);
      assert.ok(scriptMessageNeedsFile(commands.hand, text), what);
      // The path and the long text have nothing cmd acts on.
      assert.equal(!!claudeStartRefusal(commands.hand, { agent: text }, root), !/^(C:|word )/.test(text), what);
    }
    // A short plain message goes on a script's line.
    const plain = claudeResumeArgs('id', { model: 'opus' }, "Go on, please: it's fine (1).");
    assert.equal(scriptMessageNeedsFile(commands.hand, plain.at(-1)), false);
    assert.deepEqual(start(commands.hand, plain), plain);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
