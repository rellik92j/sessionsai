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
  passesArgumentsOn,
  SCRIPT_ENV,
  scriptMessageNeedsFile,
  scriptSafeName,
  terminalCommandParts,
  typedThroughOtherScript,
  unsafeInScript,
  windowsCommandLine,
} = require('../out/terminalCommand');
const { actsInOtherScript, unsafeShellPath } = require('../out/copilotChat');
const { claudeNewSessionArgs, claudeResumeArgs, claudeStartArgs } = require('../out/agents');
const { workerName, workerPrompt } = require('../out/vaultWorker');
const { handBlockShim, handShim, npmExeShim, npmNodeShim, PACKAGE, packageShims, pnpmNodeShim, POWERSHELL, psFileShim, quotingShims } = require('./helpers/cmdShims');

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
const windows = (files, { pathEnv = `C:\\Windows;${NPM};C:\\tools`, links = {}, platform = 'win32', pathExt, cwd, chooseCwd = () => assert.fail('no folder has to be chosen'), vars = {}, folders = [] } = {}) => {
  const all = new Map(Object.entries(files).map(([p, text]) => [p.toLowerCase(), text]));
  const real = (p) => {
    const link = Object.entries(links).find(([from]) => p.toLowerCase().startsWith(from.toLowerCase()));
    return path.win32.normalize(link ? link[1] + p.slice(link[0].length) : p);
  };
  return {
    platform,
    pathEnv,
    pathExt,
    cwd,
    chooseCwd,
    isFile: (p) => all.has(p.toLowerCase()),
    readText: (p) => all.get(p.toLowerCase()),
    env: vars,
    folders,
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

test("a relative or empty PATH entry is read from the terminal's folder, as VS Code does (SA-532)", () => {
  const cwd = 'C:\\work\\demo';
  const bin = `${cwd}\\node_modules\\.bin`;
  const start = (files, pathEnv, folder = cwd, setting = 'claude') => claudeCommand(setting, windows(files, { pathEnv, cwd: folder, pathExt: '.exe;.bat;.cmd' }));
  const script = (file) => ({ kind: 'script', exe: 'claude', args: [], file, other: true });
  const direct = { kind: 'direct', exe: 'claude', args: [] };
  const exe = { 'C:\\tools\\claude.exe': '' };
  // A PATH that ends in ";" has an empty entry: the folder itself.
  assert.deepEqual(start({ [`${cwd}\\claude.cmd`]: '' }, 'C:\\Windows;'), script(`${cwd}\\claude.cmd`));
  assert.deepEqual(start({ [`${bin}\\claude.cmd`]: '' }, 'node_modules\\.bin;C:\\Windows'), script(`${bin}\\claude.cmd`));
  // The order of the PATH decides, whichever kind of entry comes first.
  assert.deepEqual(start({ [`${bin}\\claude.cmd`]: '', ...exe }, 'node_modules\\.bin;C:\\tools'), script(`${bin}\\claude.cmd`));
  assert.deepEqual(start({ [`${bin}\\claude.cmd`]: '', ...exe }, 'C:\\tools;node_modules\\.bin;'), direct);
  assert.deepEqual(start(exe, 'node_modules\\.bin;C:\\tools'), direct, 'nothing in the relative one');
  // npm's shim there is left out like any other.
  assert.deepEqual(start({ [`${cwd}\\claude.cmd`]: npmExeShim(EXE), [`${cwd}\\${EXE}`]: '' }, ';C:\\Windows'), { kind: 'npm', exe: `${cwd}\\${EXE}`, args: [] });
  // No PATH entry has it: VS Code finds nothing for a bare name, but the folder's file for a whole one.
  assert.deepEqual(start({ [`${cwd}\\claude.cmd`]: '' }, 'C:\\Windows'), direct);
  assert.deepEqual(start({ [`${cwd}\\claude.cmd`]: '' }, 'C:\\Windows', cwd, 'claude.cmd'), { ...script(`${cwd}\\claude.cmd`), exe: 'claude.cmd' });
  // The path found is the one on the command line, so it is the one checked.
  const odd = 'C:\\a&rem\\demo';
  assert.match(claudeStartRefusal(start({ [`${odd}\\bin\\claude.cmd`]: '' }, 'bin', odd), {}, TEMP), /the script's path, "C:\\a&rem\\demo\\bin\\claude\.cmd", has "&"/);
  assert.match(claudeStartRefusal(start({ [`${odd}\\bin\\claude.cmd`]: '' }, '', odd, 'bin\\claude.cmd'), {}, TEMP), /the script's path, "C:\\a&rem/);
});

test("with the session's folder gone, a relative PATH entry is read from a chosen folder, where the terminal then starts (SA-532)", () => {
  const home = 'C:\\work\\first';
  /** The command, with the folder it chose taken out and checked against the one claudeShell gives the terminal. */
  const start = (files, pathEnv, folder = home) => {
    let asked = 0;
    const { cwd, ...command } = claudeCommand('claude', windows(files, { pathEnv, chooseCwd: () => (asked++, folder) }));
    assert.equal(cwd, asked ? folder : undefined);
    assert.ok(asked <= 1, 'chosen once');
    assert.equal(claudeShell({ kind: 'direct', exe: 'claude', args: [], ...(cwd && { cwd }) }, []).cwd, cwd);
    return { command, asked: asked > 0 };
  };
  const direct = { kind: 'direct', exe: 'claude', args: [] };
  // An empty entry comes first, and the script is in a folder cmd would act on: its real path is found, and refused.
  for (const dir of ['C:\\a&echo,HIT', 'C:\\a,b']) {
    const { command, asked } = start({ [`${dir}\\claude.cmd`]: '' }, `;${dir}`);
    assert.ok(asked);
    assert.equal(command.kind, 'script');
    assert.equal(command.file.toLowerCase(), `${dir}\\claude.cmd`.toLowerCase());
    assert.match(claudeStartRefusal(command, {}, TEMP), /the script's path, "C:\\a[&,].*claude\.cmd", has "[&,]"/i);
    assert.throws(() => claudeShell(command, ['--resume', 'id']), /was not started/);
  }
  // A real claude.exe after an empty entry is started directly.
  const exe = { 'C:\\tools\\claude.exe': '' };
  assert.deepEqual(start(exe, 'C:\\Windows;;C:\\tools'), { command: direct, asked: true });
  // What the chosen folder holds comes first, as the PATH says.
  const there = start({ [`${home}\\node_modules\\.bin\\claude.cmd`]: '', ...exe }, 'node_modules\\.bin;C:\\tools').command;
  assert.deepEqual([there.kind, there.file.toLowerCase()], ['script', `${home}\\node_modules\\.bin\\claude.cmd`.toLowerCase()]);
  // npm's shim keeps the folder too. Its node is looked for only in folders the PATH names in full.
  assert.equal(start(npmInstall(), `;${NPM}`).command.kind, 'npm');
  const older = { [`${NPM}\\claude.cmd`]: npmNodeShim(CLI, ''), [`${NPM}\\${CLI}`]: '', 'C:\\tools\\node.exe': '' };
  const node = start(older, `${NPM};;C:\\tools`);
  assert.deepEqual([node.command.kind, node.command.exe.toLowerCase(), node.asked], ['npm', 'c:\\tools\\node.exe', false]);
  // No choice is made when an absolute entry has it first, or there is no relative one: VS Code picks the folder.
  assert.deepEqual(start(exe, 'C:\\tools;'), { command: direct, asked: false });
  assert.deepEqual(start({}, 'C:\\Windows'), { command: direct, asked: false });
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

test('a message that starts with a dash goes after "--" on the line, or in a file for a script that is not recognised (SA-553)', () => {
  const texts = ['- fix this', '--continue', '--dangerously-skip-permissions', '-', '--'];
  // A program, on every platform: two arguments of their own.
  for (const platform of ['win32', 'linux', 'darwin']) {
    const command = claudeCommand('claude', windows({ 'C:\\tools\\claude.exe': '' }, { platform }));
    assert.equal(command.kind, 'direct');
    for (const text of [...texts, '- one\n- two']) {
      assert.equal(scriptMessageNeedsFile(command, text), false);
      assert.deepEqual(claudeShell(command, claudeResumeArgs('id', {}, text), platform).shellArgs, ['--resume', 'id', '--', text], platform);
    }
  }
  // A line quoted here, for npm's shim or for a message the terminal would split.
  assert.equal(claudeShell(npm, claudeResumeArgs('id', {}, '- one\n- "two"'), 'win32').shellArgs, '--resume id -- "- one\n- \\"two\\""');
  assert.equal(claudeShell(npm, claudeResumeArgs('id', {}, '--continue'), 'win32').shellArgs, '--resume id -- --continue');
  assert.equal(claudeShell(exe, claudeResumeArgs('id', { model: '"a b"' }, '- x'), 'win32').shellArgs, '--resume id --model "\\"a b\\"" -- "- x"');
  // A script that only passes its arguments on takes it like any message.
  for (const text of texts) {
    assert.equal(scriptMessageNeedsFile(script, text), false, text);
    assert.deepEqual(claudeShell(script, claudeResumeArgs('id', {}, text), 'win32').shellArgs, ['--resume', 'id', '--', text]);
    // Any other may look at the text itself, so there it goes in a file (scriptMessageNeedsFile).
    assert.equal(scriptMessageNeedsFile({ ...script, other: true }, text), true, text);
  }
  assert.equal(scriptMessageNeedsFile(script, '- a & b'), true);
});

test("a command line for npm's shim is quoted as a C runtime reads it (SA-532)", () => {
  assert.equal(windowsCommandLine(['--name', 'a b', '', 'x&y', 'say "hi"', 'C:\\a b\\', 'C:\\a\\', 'a\\"b', 'one\ntwo']), '--name "a b" "" x&y "say \\"hi\\"" "C:\\a b\\\\" C:\\a\\ "a\\\\\\"b" "one\ntwo"');
});

// What VS Code's terminal splits: it puts no quotes round text that has a space or tab and already starts and ends with one.
const SPLIT = [
  ['"one two"', '"\\"one two\\""'],
  ['"one two" and "three"', '"\\"one two\\" and \\"three\\""'],
  ['"C:\\a b\\" or "x\\"', '"\\"C:\\a b\\\\\\" or \\"x\\\\\\""'],
  ['"one\ttwo"', '"\\"one\ttwo\\""'],
  ['"one two\nthree"', '"\\"one two\nthree\\""'],
  ['"x --model haiku y"', '"\\"x --model haiku y\\""'],
];
const exe = { kind: 'direct', exe: 'C:\\tools\\claude.exe', args: [] };
const npm = { kind: 'npm', exe: 'C:\\npm\\claude.exe', args: [] };

// What VS Code changes: it fills in variables before it quotes an array, and in a string too. The first two are agent
// names that would add an option: nothing is left of the unset variable, so node-pty sees a quote at both ends; and the
// backslash of ${/} makes the quote after it, which was escaped, end the quotes.
const VARIABLES = [
  ['${env:SA535_NOT_SET}"x --model haiku y"', '""$"{env:SA535_NOT_SET}\\"x --model haiku y\\""'],
  ['"x ${/}" --model haiku y"', '"\\"x "$"{/}\\" --model haiku y\\""'],
  ['${env:SA535_SET}', '""$"{env:SA535_SET}"'],
  ['Read ${HOME} and $${/}', '"Read "$"{HOME} and $"$"{/}"'],
  ['C:\\${/}\\', '"C:\\\\"$"{/}\\\\"'],
  ['not closed "${', '"not closed \\""$"{"'],
];

/** VS Code's step (ConfigurationResolverExpression, 1.151.1): each ${…} with its braces in pairs, a value's own as well. */
function vscodeFills(text, env, inside = []) {
  const ids = [];
  for (let at = text.indexOf('${'); at >= 0; ) {
    let end = at + 2;
    for (let open = 1; end < text.length && (open += { '{': 1, '}': -1 }[text[end]] ?? 0); end++);
    if (end < text.length) ids.push(text.slice(at, end + 1));
    at = text.indexOf('${', end < text.length ? end + 1 : at + 2);
  }
  for (const id of ids.filter((i) => !inside.includes(i))) {
    const name = id.slice(2, -1);
    const value = name === '/' ? '\\' : name.startsWith('env:') && name.length > 4 ? (env[name.slice(4)] ?? '') : id;
    text = text.replaceAll(id, () => vscodeFills(value, env, [...inside, id]));
  }
  return text;
}

test('on Windows an argument the terminal would split makes the whole command line a quoted string (SA-535)', () => {
  for (const [text, quoted] of SPLIT) {
    const line = (command, args) => claudeShell(command, args, 'win32').shellArgs;
    assert.equal(line(exe, claudeResumeArgs('id', {}, text)), `--resume id ${quoted}`);
    assert.equal(line(exe, claudeStartArgs({ agent: text })), `--agent ${quoted}`);
    assert.equal(line(exe, claudeStartArgs({ model: text })), `--model ${quoted}`);
    // The rest of the line is quoted too: the setting's own words, a name, and a path that ends with a backslash.
    assert.equal(
      line({ ...exe, exe: 'npx', args: ['claude'] }, ['--add-dir', 'C:\\a b\\', ...claudeNewSessionArgs({ agent: text }, 'Continued: A b', 'Say "hi"')]),
      `claude --add-dir "C:\\a b\\\\" --agent ${quoted} --name "Continued: A b" "Say \\"hi\\""`,
    );
  }
});

test('on Windows no ${…} in an argument reaches VS Code as a variable (SA-535)', () => {
  for (const command of [exe, npm]) {
    for (const [text, quoted] of VARIABLES) {
      const line = (args) => claudeShell(command, args, 'win32').shellArgs;
      assert.equal(line(claudeStartArgs({ agent: text })), `--agent ${quoted}`);
      assert.equal(line(claudeStartArgs({ model: text })), `--model ${quoted}`);
      assert.equal(line(claudeResumeArgs('id', {}, text)), `--resume id ${quoted}`);
      assert.equal(vscodeFills(line([text]), { SA535_SET: 'filled in' }), quoted);
    }
  }
});

// The setting's own words, on both paths that quote here. `folders` are paths, or as VS Code gives them.
const withSetting = (kind, words, { vars = {}, folders = ['c:\\work\\my code'] } = {}) =>
  claudeCommand(`claude ${words}`, windows(kind === 'npm' ? npmInstall() : { 'C:\\tools\\claude.exe': '' }, {
    vars,
    folders: folders.map((f) => (typeof f === 'string' ? { name: path.win32.basename(f), path: f } : f)),
  }));
const lineOf = (kind, words, args, opts) => claudeShell(withSetting(kind, words, opts), args, 'win32').shellArgs;

test("a variable in the claudeCommand setting's own words is filled in before the line is quoted (SA-535)", () => {
  const message = '"one two"';
  const quoted = '"\\"one two\\""';
  const vars = { DIR: 'C:\\a b\\', PLAIN: 'x', NESTED: '${/}" --model ${env:PLAIN}' };
  // VS Code gets an array as before, and fills it in.
  assert.deepEqual(lineOf('direct', '--add-dir ${env:DIR} ${file}', ['Go on'], { vars }), ['--add-dir', '${env:DIR}', '${file}', 'Go on']);
  for (const kind of ['direct', 'npm']) {
    for (const [words, line, opts] of [
      ['--add-dir ${env:DIR}', '--add-dir "C:\\a b\\\\"'],
      ['--x=${env:PLAIN}-${env:PLAIN} ${env:NOT_SET}', '--x=x-x ""'],
      // A value is not filled in again, and stays one word.
      ['${env:NESTED}', '""$"{/}\\" --model "$"{env:PLAIN}"'],
      ['${workspaceFolder} ${workspaceRoot} ${cwd}', '"C:\\work\\my code" "C:\\work\\my code" "C:\\work\\my code"'],
      ['${workspaceFolderBasename}${/}${pathSeparator}${:}${pathListSeparator}', '"my code\\\\;;"'],
      ['${workspaceFolder}', 'D:\\', { folders: ['d:\\'] }],
      // One of several, by its name: the last that has it.
      ['${workspaceFolder:b}', 'C:\\2\\b', { folders: ['c:\\1\\b', 'c:\\2\\b', 'c:\\a'] }],
      // VS Code has an error for these, and leaves the whole word as it was written.
      ['${userHome}${/}', '""$"{userHome}"$"{/}"'],
      ['${workspaceFolder}${/}', '""$"{workspaceFolder}"$"{/}"', { folders: [] }],
      ['${workspaceFolder}', '""$"{workspaceFolder}"', { folders: [{ name: 'virtual' }] }],
      ['${workspaceFolder:other}', '""$"{workspaceFolder:other}"'],
      // Not closed, so no variable.
      ['${env:', '""$"{env:"'],
    ]) {
      assert.equal(lineOf(kind, words, [message], { vars, ...opts }), `${line} ${quoted}`, `${kind}: ${words}`);
    }
  }
  // npm's older shim has a script's path before the setting's words: that is no text of the setting.
  const odd = 'C:\\${x}';
  const older = { [`${odd}\\claude.cmd`]: npmNodeShim(CLI, ''), [`${odd}\\${CLI}`]: '', [`${odd}\\node.exe`]: '' };
  const command = claudeCommand('claude ${/}', windows(older, { pathEnv: odd }));
  assert.equal(claudeShell(command, [], 'win32').shellArgs, `"C:\\\\"$"{x}\\${CLI}" \\`);
});

test('a variable that cannot be filled in refuses a line quoted here, and no other start (SA-535)', () => {
  const several = { folders: ['c:\\a', 'c:\\b'] };
  for (const [words, named, opts] of [
    ['--x=${fileBasename}', '${fileBasename}'],
    ['${selectedText}', '${selectedText}'],
    ['${config:editor.fontFamily}', '${config:editor.fontFamily}'],
    ['${NAME}', '${NAME}'],
    ['${env:${/}}', '${env:${/}}'],
    ['${/} ${file} ${lineNumber}', '${file}'],
    ['--add-dir ${workspaceFolder}', '${workspaceFolder}', several],
    ['${workspaceFolderBasename}', '${workspaceFolderBasename}', several],
    ['${cwd}', '${cwd}', { folders: [] }],
    // Several folders, but a name would not help.
    ['${file}', '${file}', { ...several }],
  ]) {
    const direct = withSetting('direct', words, opts);
    const npmShim = withSetting('npm', words, opts);
    // What to write instead: the folder's name when that is all that is missing, else an environment variable.
    const put = opts === several ? `Several folders are open, so name the one you mean: ${named.slice(0, -1)}:name}. If its name has a space, put` : 'Put';
    const why = `Claude Code was not started. The claudeSessions.claudeCommand setting has ${named}. SessionsAI has to fill it in itself for this start, and can't tell what VS Code would put there. ${put} the value in an environment variable, write \${env:NAME} in the setting instead, and restart VS Code.`;
    for (const start of [{ message: 'Why is ${name} empty?' }, { agent: '"a b"' }, { model: 'a${b}' }, { name: 'SA-1 worker: ${x}' }, { mcpConfigDir: 'C:\\st${x}y\\mcp' }]) {
      assert.equal(claudeStartRefusal(direct, start, TEMP), why);
      const args = Object.values(start);
      assert.throws(() => claudeShell(direct, args, 'win32'), { message: why });
    }
    // Nothing on the line needs quoting: the array, as before. npm's is always quoted here.
    const plain = { agent: 'x-worker', model: 'opus', name: 'Continued: A b', message: 'Say "hi"', settingsDir: 'C:\\a b', mcpConfigDir: 'C:\\a b\\mcp' };
    assert.equal(claudeStartRefusal(direct, plain, TEMP), undefined);
    assert.deepEqual(claudeShell(direct, ['Say "hi"'], 'win32').shellArgs, [...words.split(' '), 'Say "hi"']);
    assert.equal(claudeStartRefusal(npmShim, {}, TEMP), why);
    assert.throws(() => claudeShell(npmShim, [], 'win32'), { message: why });
  }
  // Off Windows the setting is never read for variables.
  const linux = claudeCommand('claude ${file}', windows({}, { platform: 'linux' }));
  assert.deepEqual(linux, { kind: 'direct', exe: 'claude', args: ['${file}'] });
  assert.equal(claudeStartRefusal(linux, { message: '${x}' }, '/tmp'), undefined);
});

test("a real program gets the setting's filled-in words and the text after them whole (SA-535)", { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-setting-'));
  try {
    const got = path.join(root, 'got.json');
    const stub = path.join(root, 'stub.js');
    fs.writeFileSync(stub, `require('fs').writeFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)));`);
    const spaced = 'C:\\Users\\x\\my code';
    const text = 'Why is ${name} empty?';
    const add = '--add-dir=${workspaceFolder}${/}${env:SUB}';
    // The setting's words, its folder and SUB, what a start adds, and what the setting's words have to arrive as.
    for (const [words, folder, SUB, args, own] of [
      ['--add-dir ${workspaceFolder}', spaced, undefined, ['--resume', 'id', text], ['--add-dir', spaced]],
      ['--add-dir ${workspaceFolder}', 'C:\\x --model haiku', undefined, ['--agent', 'a${b}'], ['--add-dir', 'C:\\x --model haiku']],
      ['--add-dir ${workspaceFolder}', 'D:\\', undefined, ['--resume', 'id', text], ['--add-dir', 'D:\\']],
      [add, spaced, undefined, ['--resume', 'id', 'read ${x} --model haiku y'], [`--add-dir=${spaced}\\`]],
      [add, spaced, 'a b', ['--resume', 'id', 'read ${x} --model haiku y'], [`--add-dir=${spaced}\\a b`]],
      [add, spaced, undefined, ['--agent', 'x --model haiku y'], [`--add-dir=${spaced}\\`]],
      [add, spaced, 'a b', ['--agent', 'x --model haiku y'], [`--add-dir=${spaced}\\a b`]],
      ['--add-dir=${workspaceFolder}${env:SUB}', 'D:\\', undefined, ['--agent', '"x --model haiku y"'], ['--add-dir=D:\\']],
      ['${env:SUB}', spaced, '${/}" --model haiku "', ['--resume', 'id', text], ['${/}" --model haiku "']],
      ['${env:SUB}', spaced, '\\" ${', ['--resume', 'id', '} x'], ['\\" ${']],
    ]) {
      for (const kind of ['direct', 'npm']) {
        const vars = { SUB };
        const command = withSetting(kind, words, { vars, folders: [folder] });
        const { shellArgs } = claudeShell(command, args, 'win32');
        const what = `${kind}: ${words} in ${folder}, SUB ${SUB}: ${args.at(-1)}`;
        // VS Code's own step, with the variables it could still find.
        const fill = (s) => vscodeFills(s, vars).replaceAll('${workspaceFolder}', () => folder);
        const line = typeof shellArgs === 'string' ? fill(shellArgs) : windowsCommandLine(shellArgs.map(fill));
        fs.rmSync(got, { force: true });
        spawnSync(process.execPath, [`"${stub}" ${line}`], { cwd: root, argv0: `"${process.execPath}"`, windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 });
        assert.deepEqual(JSON.parse(fs.readFileSync(got, 'utf8')), [...own, ...args], what);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('an argument that arrives whole today keeps the array, and so does everything off Windows (SA-535)', () => {
  for (const text of ['Go on, please.', '', '"', '" "x', '"one"', '"one\ntwo"', '"x y" is it', 'is it "x y"', 'Say "x" and "y" now', 'C:\\a b\\', 'a \\"b c', 'one two\nthree', '%NAME% ^ & |']) {
    assert.deepEqual(claudeShell(exe, ['--resume', 'id', text], 'win32').shellArgs, ['--resume', 'id', text], text);
  }
  for (const platform of ['linux', 'darwin']) {
    for (const [text] of [...SPLIT, ...VARIABLES]) {
      assert.deepEqual(claudeShell({ ...exe, exe: 'claude' }, ['--agent', text, text], platform), { shellPath: 'claude', shellArgs: ['--agent', text, text] }, text);
    }
  }
});

test('a real program gets a message, an agent and a model with quotes or variables whole (SA-535)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quoted-'));
  try {
    const got = path.join(root, 'got.json');
    const stub = path.join(root, 'stub.js');
    fs.writeFileSync(stub, `require('fs').writeFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)));`);
    for (const text of [...[...SPLIT, ...VARIABLES].map(([t]) => t), '"ends with \\\\"', `"${'word '.repeat(1800)}end"`]) {
      const args = claudeNewSessionArgs({ agent: text, model: text }, 'Continued: A b', text);
      for (const kind of ['direct', 'npm']) {
        const { shellPath, shellArgs } = claudeShell({ kind, exe: process.execPath, args: [stub] }, args);
        assert.equal(typeof shellArgs, 'string', text.slice(0, 40));
        fs.rmSync(got, { force: true });
        const line = vscodeFills(shellArgs, { SA535_SET: 'filled in' });
        spawnSync(shellPath, [line], { cwd: root, argv0: `"${shellPath}"`, windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 });
        assert.deepEqual(JSON.parse(fs.readFileSync(got, 'utf8')), args, `${kind}: ${text.slice(0, 40)}`);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("a message that could be a command's name goes on the line with a space after it, or in a file for a script that is not recognised (SA-586)", () => {
  for (const word of ['update', 'stop', 'mcp', 'setup-token']) {
    const args = claudeResumeArgs('id', {}, word);
    // A program, on every platform, and a script that only passes its arguments on.
    for (const platform of ['win32', 'linux', 'darwin']) {
      const command = claudeCommand('claude', windows({ 'C:\\tools\\claude.exe': '' }, { platform }));
      assert.equal(command.kind, 'direct');
      assert.equal(scriptMessageNeedsFile(command, word), false);
      assert.deepEqual(claudeShell(command, args, platform).shellArgs, ['--resume', 'id', `${word} `], platform);
    }
    assert.equal(scriptMessageNeedsFile(script, word), false, word);
    assert.deepEqual(claudeShell(script, args, 'win32').shellArgs, ['--resume', 'id', `${word} `]);
    // npm's shim, and a program whose line is quoted here for another argument: the space is inside quotes.
    assert.equal(claudeShell(npm, args, 'win32').shellArgs, `--resume id "${word} "`);
    assert.equal(claudeShell(exe, claudeResumeArgs('id', { model: '"a b"' }, word), 'win32').shellArgs, `--resume id --model "\\"a b\\"" "${word} "`);
    assert.equal(scriptMessageNeedsFile({ ...script, other: true }, word), true, word);
  }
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

test('an argument that gets no quotes is held to more: no bracket and nothing cmd splits at (SA-532)', () => {
  const why = (start, temp = TEMP, command = script) => claudeStartRefusal(command, start, temp);
  for (const ch of ['(', ')', ',', ';', '=']) {
    const bare = `a${ch}b`;
    assert.equal(unsafeInScript(bare), ch);
    assert.equal(unsafeInScript(`a ${ch}b`), undefined, 'in quotes');
    assert.match(why({ agent: bare }), /the agent name/, ch);
    assert.match(why({ model: bare }), /the model name/, ch);
    assert.match(why({ effort: bare }), /the effort level/, ch);
    assert.match(why({ settingsDir: `C:\\${bare}` }), /storage folder/, ch);
    assert.match(why({ messageFile: true }, `C:\\${bare}`), /temporary folder/, ch);
    const at = (dir) => ({ ...script, file: `C:\\${dir}\\claude.cmd` });
    assert.match(why({}, TEMP, at(bare)), /the script's path/, ch);
    assert.equal(why({}, TEMP, at(`a ${ch}b`)), undefined, 'in quotes');
    // One the setting has cmd.exe run, too.
    assert.match(why({}, TEMP, { ...script, exe: 'cmd', file: 'C:\\Windows\\cmd.exe', args: ['/c', `C:\\${bare}\\claude.cmd`] }), /the script's path, "C:\\a.b/, ch);
    // The last check has the same rule, for the script and each argument.
    assert.throws(() => claudeShell(at(bare), ['--resume', 'id']), /was not started/, ch);
    assert.throws(() => claudeShell(script, ['--agent', bare]), /was not started/, ch);
    assert.equal(scriptMessageNeedsFile(script, bare), true, ch);
    assert.equal(scriptMessageNeedsFile(script, `a ${ch}b`), false, ch);
    assert.equal(scriptSafeName(bare), 'a b');
    assert.equal(scriptSafeName(`a ${ch}b`), `a ${ch}b`);
  }
  assert.equal(scriptSafeName('(x)'), 'x');
  assert.equal(scriptSafeName('()'), 'Session');
  // The cut to length takes the only space away, and the quotes with it.
  assert.equal(unsafeInScript(scriptSafeName(`a)${'x'.repeat(130)} b`)), undefined);
});

test("what goes on a Claude Code script's line is the same whatever Copilot CLI's checks refuse (SA-541)", () => {
  // Every ASCII character, and those Windows turns into one cmd acts on, by what each check says of it.
  const BEST_FIT = '\u0300\u0302\u0306\u0308\u030C\u030E\u0327\u01C0\u01C3\u02BA\u02C6\u02CB\u20DD\u3007';
  const controls = Array.from({ length: 32 }, (_, i) => String.fromCharCode(i)).join('');
  const chars = [...Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)), ...BEST_FIT, ...'\u201C\u2019\u00e9\u{1F680}'];
  const always = `${controls}\x7f!"$%&*<>^\`{|}${BEST_FIT}\u201C\u2019\u{1F680}`;
  const same = (refused, want, what) => assert.deepEqual(chars.filter(refused).sort(), [...want].sort(), what);
  same((ch) => unsafeInScript(`a ${ch}b`) !== undefined, always, 'in quotes');
  same((ch) => unsafeInScript(`a${ch}b`) !== undefined, `${always}(),;=`, 'with no quotes');
  // A message also goes in a file for a slash.
  same((ch) => scriptMessageNeedsFile(script, `a ${ch}b`), `${always}/\\`, 'a message in quotes');
  same((ch) => scriptMessageNeedsFile(script, `a${ch}b`), `${always}(),;=/\\`, 'a message with no quotes');
  same((ch) => !scriptSafeName(`a -${ch}- b`).includes(ch), always, 'a name');
  assert.equal(scriptMessageNeedsFile(script, `a ${'x'.repeat(498)}`), false);
  assert.equal(scriptMessageNeedsFile(script, `a ${'x'.repeat(499)}`), true);
});

test('a script is given only text cmd cannot act on; anything else throws rather than runs (SA-532)', () => {
  assert.deepEqual(claudeShell({ ...script, exe: 'cmd', args: ['/c', 'claude'] }, ['--resume', 'id', 'Go on, please.']), { shellPath: 'cmd', shellArgs: ['/c', 'claude', '--resume', 'id', 'Go on, please.'], env: SCRIPT_ENV });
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
      chooseCwd: () => root,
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
    // One that starts with a dash gets there with the "--" before it (SA-553), and one word with the space after it (SA-586).
    for (const text of ['- fix this', '--continue', 'update', 'stop']) {
      const args = claudeResumeArgs('id', { model: 'opus' }, text);
      assert.deepEqual(args.slice(4), text.startsWith('-') ? ['--', text] : [`${text} `]);
      assert.equal(scriptMessageNeedsFile(commands.hand, text), false);
      assert.deepEqual(start(commands.npm, args), args);
      assert.deepEqual(start(commands.hand, args), args);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('text that could close an IF block in a script runs nothing, through a hand-written one and pnpm\'s (SA-532)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-block-shims-'));
  try {
    const got = path.join(root, 'got.json');
    fs.writeFileSync(path.join(root, 'stub.js'), `require('fs').writeFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)));`);
    const shims = { hand: handBlockShim(process.execPath, path.join(root, 'stub.js')), pnpm: pnpmNodeShim('..\\stub.js') };
    const env = { ...process.env, PATH: `${path.dirname(process.execPath)};${process.env.PATH}` };
    /** Runs the script as Windows does, with `args` whatever they hold: what it printed, and the arguments the stub got. */
    const raw = (file, args) => {
      fs.rmSync(got, { force: true });
      const run = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${file}" ${windowsCommandLine(args)}"`], { cwd: root, env, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 });
      return { out: run.stdout, args: fs.existsSync(got) ? JSON.parse(fs.readFileSync(got, 'utf8')) : undefined };
    };
    for (const [name, text] of Object.entries(shims)) {
      const file = path.join(root, name, 'claude.cmd');
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, text);
      const command = claudeCommand(file, { platform: 'win32', pathEnv: '', cwd: root, isFile: (p) => fs.existsSync(p), readText: (p) => fs.readFileSync(p, 'utf8'), realPath: (p) => p });
      assert.equal(command.kind, 'script', name);
      for (const odd of ['a)else,echo,HIT', 'a)else,echo,HIT,x-worker']) {
        // Unchecked, each of these runs echo: this is what the check is for.
        for (const args of [claudeNewSessionArgs({ agent: odd }, 'a name', 'go on now'), claudeResumeArgs('id', { model: odd }), claudeResumeArgs('id', {}, odd)]) {
          assert.match(raw(file, args).out, /^HIT/m, `${name}: ${odd}`);
          assert.throws(() => claudeShell(command, args), /was not started/);
        }
        assert.match(claudeStartRefusal(command, { agent: odd }, root), /the agent name, .* has "\)"/);
        assert.match(claudeStartRefusal(command, { model: odd }, root), /the model name, .* has "\)"/);
        assert.ok(scriptMessageNeedsFile(command, odd));
        // What goes on the line instead, and the same characters in quotes, arrive whole. The one by hand may not have them
        // in quotes, for all SessionsAI can tell, so there they go in a file too (SA-565).
        const inFile = `My first message is in ${root}\\message.md. Read it and do what it asks.`;
        const spaced = 'so ) else echo HIT, (or; not) a=b?';
        assert.equal(command.other, name === 'hand' ? true : undefined);
        assert.equal(scriptMessageNeedsFile(command, spaced), name === 'hand');
        for (const args of [claudeNewSessionArgs({ agent: 'x-worker' }, scriptSafeName(odd, command.other), inFile), claudeResumeArgs('id', {}, name === 'hand' ? inFile : spaced)]) {
          claudeShell(command, args);
          assert.deepEqual(raw(file, args), { out: '', args }, name);
        }
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

// ---------- Scripts that may put quotes of their own round their arguments (SA-565) ----------

const passes = (text, file = 'C:\\tools\\stub.cmd') => passesArgumentsOn(file, { readText: () => text });

test('only a script whose every line is one npm or pnpm writes is taken to pass its arguments on as they are (SA-565)', () => {
  const NODE = 'C:\\n v\\node.exe';
  const RUN = `"${NODE}" "C:\\s\\x.js"`;
  for (const [name, text] of Object.entries(packageShims('node_modules\\pkg\\x.js', 'node_modules\\pkg\\x.exe'))) {
    assert.ok(passes(text), name);
    assert.ok(passes(text, 'C:\\tools\\stub.BAT'), name);
    assert.ok(!passes(text, 'C:\\tools\\stub'), 'not by a name that is no script');
    // Any line of someone's own makes it another script.
    assert.ok(!passes(`${text}set "a=%*"\r\n`), `${name}, with a line added`);
    assert.ok(!passes(text.replace('%*', '"%*"')), `${name}, with quotes round it`);
  }
  // By hand, but with nothing else in it.
  assert.ok(passes(handShim(NODE, 'C:\\s\\x.js')));
  assert.ok(passes(`@echo off\n${RUN} --flag=1 "x" %*\n`) === false, 'more than flags and a path');
  assert.ok(passes(`@echo off\n${RUN} %*\n`));
  assert.ok(passes('@"C:\\Tools\\claude.exe" %*\r\n'), 'the line the guide gives');
  const others = {
    ...quotingShims(NODE, 'C:\\s\\x.js'),
    'an IF block of its own': handBlockShim(NODE, 'C:\\s\\x.js'),
    'set with no quotes': `@set args=%*\r\n@${RUN} %args%\r\n`,
    'text after it': `@${RUN} %* --x\r\n`,
    'a script behind it': '@"C:\\s\\mine.cmd" %*\r\n',
    // Only node runs a file and leaves the arguments alone. PowerShell reads them as part of a command.
    'a .ps1': psFileShim('C:\\s\\x.ps1'),
    'a .ps1 after echo off': `@echo off\r\n${psFileShim('C:\\s\\x.ps1')}`,
    'PowerShell in _prog': `@echo off\r\nset "_prog=${POWERSHELL}"\r\n"%_prog%" "C:\\s\\x.ps1" %*\r\n`,
    'a file for another program': '@"C:\\s\\python.exe" "C:\\s\\x.py" %*\r\n',
    'a file for a program with node in its name': '@"C:\\s\\notnode.exe" "C:\\s\\x.js" %*\r\n',
    ...Object.fromEntries(['powershell', 'PwSh', 'cmd', 'wsl', 'bash', 'git-bash', 'sh'].map((shell) => [shell, `@"C:\\s\\${shell}.exe" %*\r\n`])),
    'a shell by its name alone': '@"cmd.exe" %*\r\n',
    'a shell beside the script': '@"%~dp0powershell.exe" %*\r\n',
    'a shell in the folder npm finds': '@"%dp0%cmd.exe" %*\r\n',
    'something with no ending behind it': '@"C:\\s\\mine" %*\r\n',
    'a node.cmd': '@"C:\\s\\node.cmd" "x" %*\r\n',
    'an argument in the path': '@"C:\\s\\%1.exe" %*\r\n',
    'call': `@call ${RUN} %*\r\n`,
    'cmd': `@cmd /c "${RUN} %*"\r\n`,
    'two commands': `@${RUN} %* & rem %*\r\n`,
    'a space cmd does not split at': `\u00a0@${RUN} %*\r\n`,
    'no arguments': '@echo off\r\n',
    'nothing in it': '',
    'one that cannot be read': undefined,
  };
  for (const [name, text] of Object.entries(others)) {
    assert.equal(passes(text), false, name);
  }
});

test('a script Claude Code runs through is marked unless it certainly passes its arguments on (SA-565)', () => {
  const NODE = 'C:\\n v\\node.exe';
  const at = 'C:\\tools\\claude.cmd';
  const other = (setting, files, opts) => claudeCommand(setting, windows(files, opts)).other;
  const good = { [at]: npmNodeShim('x.js') };
  for (const setting of ['claude', 'claude.cmd', at, 'claude --verbose', 'claude --model opus']) {
    assert.deepEqual([claudeCommand(setting, windows(good)).kind, other(setting, good)], ['script', undefined], setting);
  }
  assert.equal(other('claude', { [at]: quotingShims(NODE, 'x.js').set }), true);
  assert.equal(other('claude', { [at]: undefined }), true, 'it cannot be read');
  assert.equal(other('claude.cmd', {}), true, 'found nowhere');
  // Something else starts Claude Code, maybe through a script of its own. pnpm's own script is one npm writes.
  const pnpm = { 'C:\\tools\\pnpm.cmd': npmNodeShim('x.js') };
  for (const setting of ['pnpm dlx claude', 'pnpm --silent dlx claude', 'npx claude', 'cmd /c claude', 'winpty claude.cmd']) {
    assert.equal(other(setting, { ...good, ...pnpm, 'C:\\tools\\npx.cmd': npmNodeShim('x.js') }), true, setting);
  }
  assert.equal(other('claude --x mine.cmd', good), true);
  // Never for what is not a script, and never off Windows.
  assert.equal('other' in claudeCommand('claude', windows(npmInstall())), false);
  assert.equal('other' in claudeCommand('claude', windows({ 'C:\\tools\\claude.exe': '' })), false);
  assert.equal('other' in claudeCommand('claude', windows({ [at]: '' }, { platform: 'linux' })), false);
});

test('a typed command may reach another script unless every file by its name is good (SA-565)', () => {
  const GOOD = npmNodeShim('x.js');
  const BAD = quotingShims('C:\\n v\\node.exe', 'x.js').set;
  const cwd = 'C:\\work\\demo';
  const other = (files, setting = 'copilot', opts = {}) => typedThroughOtherScript(setting, 'copilot', windows(files, { cwd, ...opts }));
  const exe = { 'C:\\tools\\copilot.exe': '' };
  const cmd = { [`${NPM}\\copilot.cmd`]: GOOD };
  assert.equal(other(exe), false);
  assert.equal(other(cmd), false);
  assert.equal(other({ ...cmd, [`${NPM}\\copilot`]: '#!/bin/sh', [`${NPM}\\copilot.ps1`]: '' }), false, "npm's other two files");
  assert.equal(other(exe, ''), false, 'unset');
  assert.equal(other({}), true, 'found nowhere');
  assert.equal(other({ [`${NPM}\\copilot.ps1`]: '' }), true, 'only a file that is not looked into');
  // Each shell picks another file, so one that is not good is enough, wherever it is.
  assert.equal(other({ ...exe, 'C:\\Windows\\copilot.bat': BAD }), true);
  assert.equal(other({ ...exe, 'C:\\tools\\copilot.cmd': BAD }), true);
  assert.equal(other({ ...cmd, [`${cwd}\\copilot.cmd`]: BAD }), true, 'cmd.exe looks in the folder first');
  assert.equal(other({ ...cmd, [`${cwd}\\bin\\copilot.cmd`]: BAD }, 'copilot', { pathEnv: `${NPM};bin` }), true, 'a relative PATH entry');
  assert.equal(other({ ...cmd, 'C:\\q d\\copilot.cmd': BAD }, 'copilot', { pathEnv: `${NPM};"C:\\q d"` }), true, 'one in quotes');
  assert.equal(other({ ...exe, 'C:\\tools\\copilot.cmd': undefined }), true, 'one that cannot be read');
  assert.equal(other({ ...exe, 'C:\\elsewhere\\copilot.cmd': BAD }), false, 'not on the PATH');
  // With the session's folder gone, the terminal's is chosen.
  assert.equal(other({ ...exe, 'C:\\home\\copilot.cmd': BAD }, 'copilot', { cwd: undefined, chooseCwd: () => 'C:\\home' }), true);
  // By a path, with or without its ending, in quotes or not, and with options.
  const spaced = { 'C:\\a (b)\\copilot.cmd': GOOD };
  for (const setting of ['C:\\a (b)\\copilot.cmd', '"C:\\a (b)\\copilot.cmd"', '& "C:\\a (b)\\copilot"', "& 'C:\\a (b)\\copilot.cmd' --no-color --model x"]) {
    assert.equal(other(spaced, setting), false, setting);
    assert.equal(other({ 'C:\\a (b)\\copilot.cmd': BAD }, setting), true, setting);
  }
  assert.equal(other({ [`${cwd}\\bin\\copilot.cmd`]: GOOD }, '.\\bin\\copilot'), false);
  assert.equal(other({ 'C:\\tools\\cp.exe': '' }, 'C:\\tools\\cp.exe C:\\x\\cli.mjs --flag'), false, 'a program that runs a script file');
  assert.equal(other({ [POWERSHELL]: '' }, `${POWERSHELL} C:\\x\\cli.js`), true, 'PowerShell reads that as a command');
  // Another program or a shell starts it, or the shell has more to read in it than a name.
  const all = { ...exe, 'C:\\tools\\npx.cmd': GOOD, 'C:\\tools\\pnpm.exe': '', 'C:\\tools\\cmd.exe': '', 'C:\\tools\\pwsh.exe': '' };
  for (const setting of ['npx copilot', 'pnpm dlx copilot', 'cmd /c copilot', 'pwsh -Command copilot', '$env:X\\copilot', '%X%\\copilot', '~/copilot', 'copilot; rem', 'copilot & rem', 'copilot | more', 'copilot --x $y', 'copilot --x "%y%"', '"copilot', 'copilot\ncopilot', 'copilot --x mine.cmd', 'copilot help']) {
    assert.equal(other(all, setting), true, setting);
  }
  assert.equal(other({}, 'npx copilot', { platform: 'linux' }), false, 'never off Windows');
});

const otherScript = { ...script, other: true };

test('through a script that may add quotes of its own only one word, or fixed text, goes on the line (SA-565)', () => {
  // The texts that ran a command through one, and plain ones with a space.
  for (const text of ['a NEQ b echo HIT', 'x ) else echo HIT', 'x (echo) y', 'x ; echo HIT', 'Go on, please.', 'go on', 'a\u00a0b', ' ']) {
    assert.equal(scriptMessageNeedsFile(otherScript, text), true, text);
  }
  assert.equal(scriptMessageNeedsFile(otherScript, 'a)b'), true, 'what goes in a file for any script still does');
  // One that could be a command's name would get a space after it, so it goes in a file too (SA-586).
  for (const text of ['next', 'continue', 'NEQ', 'setup-token', 'a-b']) {
    assert.equal(scriptMessageNeedsFile(otherScript, text), true, text);
  }
  // Any other with no space stays as it was typed. No message at all is no file either (New Claude Code Session).
  for (const text of ['', '2', 'ok.', 'why?', "it's", 'v1.2_b', 'caf\u00e9', '\u7d9a\u3051\u3066\u304f\u3060\u3055\u3044']) {
    assert.equal(scriptMessageNeedsFile(otherScript, text), false, text);
    assert.deepEqual(claudeShell(otherScript, claudeResumeArgs('id', {}, text), 'win32').shellArgs, ['--resume', 'id', text]);
  }
  // A name is one word with what a word keeps.
  const names = {
    'Continued: Fix the login': 'Continued-Fix-the-login',
    'SA-1 Drag a card': 'SA-1-Drag-a-card',
    'Continued: x ) else echo HIT (': 'Continued-x-else-echo-HIT',
    'Continued: caf\u00e9 & \u65e5\u672c \u{1F680} v1.2_b': 'Continued-caf\u00e9-\u65e5\u672c-v1.2_b',
    '-- (x) --': 'x',
    '&&': 'Session',
  };
  for (const [name, want] of Object.entries(names)) {
    assert.equal(scriptSafeName(name, true), want);
    assert.equal(unsafeInScript(want, 'word'), undefined);
  }
  assert.equal(scriptSafeName('x y '.repeat(100), true).length <= 120, true);
  // An agent, a model or an effort level with a space is refused, and says so.
  const why = (start, temp = TEMP) => claudeStartRefusal(otherScript, start, temp);
  assert.equal(
    why({ agent: 'my agent' }),
    'Claude Code was not started. It runs through a script here (C:\\tools\\claude.cmd), and the agent name, "my agent", has a space. SessionsAI doesn\'t recognise this script, and part of that could run as a command in it. To start it, set claudeSessions.claudeCommand to the full path of claude.exe.',
  );
  assert.match(why({ model: 'a NEQ b echo HIT' }), /the model name, .* has a space\./);
  assert.match(why({ effort: 'very high' }), /the effort level, .* has a space\./);
  assert.match(why({ agent: 'a & b' }), /has "&", which the Windows command prompt could act on/, 'what any script refuses is said as before');
  assert.equal(why({ agent: 'plugin:ext-worker', model: 'claude-opus-5[1m]', effort: 'max' }), undefined);
  // A path has to arrive as it is, so it may have a space, but then nothing that acts outside quotes.
  const paths = { 'C:\\Jane (work)\\T': '"("', 'C:\\a NEQ b\\T': 'the word "NEQ"', 'C:\\a gtr b\\T': 'the word "gtr"', 'C:\\a ; b\\T': '";"', 'C:\\a == b\\T': '"="' };
  for (const [dir, what] of Object.entries(paths)) {
    assert.ok(why({ messageFile: true }, dir).includes(`the path of the temporary folder, "${dir}", has ${what}. SessionsAI`), dir);
    assert.match(why({ settingsDir: dir }), /storage folder, .* has .*doesn't recognise/);
    assert.equal(claudeStartRefusal(script, { settingsDir: dir, messageFile: true }, dir), undefined, 'a script that passes them on');
    assert.throws(() => claudeShell(otherScript, ['--add-dir', dir]), /was not started/, dir);
    assert.doesNotThrow(() => claudeShell(script, ['--add-dir', dir]));
  }
  for (const dir of ['C:\\Jane Doe\\T', 'C:\\equipment log\\T', 'C:\\NEQ\\T']) {
    assert.equal(why({ settingsDir: dir, messageFile: true }, dir), undefined, dir);
    assert.equal(actsInOtherScript(dir, 'path'), undefined, dir);
  }
  // The script's own path is not one of its arguments.
  assert.equal(claudeStartRefusal({ ...otherScript, file: 'C:\\Jane (work)\\claude.cmd' }, {}, TEMP), undefined);
  // The last check lets the fixed text by, and stops what no caller cleared.
  const fixed = 'My next message is in C:\\Jane Doe\\T\\message.md. Read it and do what it asks.';
  assert.deepEqual(claudeShell(otherScript, ['--resume', 'id', fixed]).shellArgs, ['--resume', 'id', fixed]);
  for (const text of ['a NEQ b echo HIT', 'x ) else echo HIT', 'x ; echo HIT']) {
    assert.throws(() => claudeShell(otherScript, ['--resume', 'id', text]), /was not started/, text);
    assert.doesNotThrow(() => claudeShell(script, ['--resume', 'id', text]), text);
  }
  // The same rule for a path typed for Copilot CLI.
  assert.equal(unsafeShellPath('C:\\Jane (work)\\T', true, true), '(');
  assert.equal(unsafeShellPath('C:\\Jane (work)\\T', true), undefined);
  // With no space too: PowerShell runs what is in a bracket.
  assert.equal(unsafeShellPath('C:\\a(b)\\T', true, true), '(');
  assert.equal(unsafeShellPath('C:\\a(b)\\T', true), undefined);
});

test('a script that looks for an option itself does not get a message that is one (SA-553)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'looking-shim-'));
  try {
    const got = path.join(root, 'got.json');
    fs.writeFileSync(path.join(root, 'stub.js'), `require('fs').writeFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)));`);
    const file = path.join(root, 'stub553.cmd');
    fs.writeFileSync(file, `@echo off\r\nfor %%a in (%*) do if "%%~a"=="--continue" echo HIT\r\n"${process.execPath}" "${path.join(root, 'stub.js')}" %*\r\n`);
    const command = claudeCommand(file, { platform: 'win32', pathEnv: '', cwd: root, isFile: (p) => fs.existsSync(p), readText: (p) => fs.readFileSync(p, 'utf8'), realPath: (p) => p });
    assert.equal(command.other, true);
    const run = (args) => {
      fs.rmSync(got, { force: true });
      const { stdout } = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${file}" ${windowsCommandLine(args)}"`], { cwd: root, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 });
      return { hit: /^HIT/m.test(stdout), args: fs.existsSync(got) ? JSON.parse(fs.readFileSync(got, 'utf8')) : undefined };
    };
    // The "--" does not stop it, so the message goes in a file, and the text that names the file is left alone.
    const onLine = claudeResumeArgs('id', {}, '--continue');
    assert.deepEqual(run(onLine), { hit: true, args: onLine });
    assert.equal(scriptMessageNeedsFile(command, '--continue'), true);
    const inFile = claudeResumeArgs('id', {}, `My next message is in ${root}\\message.md. Read it and do what it asks.`);
    assert.deepEqual(run(inFile), { hit: false, args: inFile });
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test('through scripts that add quotes of their own, no message, name or agent for Claude Code runs a command (SA-565)', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quoting-shims-'));
  try {
    const got = path.join(root, 'got.json');
    fs.writeFileSync(path.join(root, 'stub.js'), `require('fs').writeFileSync(${JSON.stringify(got)}, JSON.stringify(process.argv.slice(2)));`);
    const read = { platform: 'win32', pathEnv: '', cwd: root, isFile: (p) => fs.existsSync(p), readText: (p) => fs.readFileSync(p, 'utf8'), realPath: (p) => p };
    // What each of them runs when it is not checked.
    const runs = {
      loop: [claudeResumeArgs('id', {}, 'a NEQ b echo HIT'), claudeNewSessionArgs({}, scriptSafeName('Continued: NEQ b echo HIT'), 'next')],
      set: [claudeResumeArgs('id', {}, 'x ) else echo HIT'), claudeNewSessionArgs({}, scriptSafeName('Continued: x ) else echo HIT ('), 'next'), claudeStartArgs({ agent: 'x ) else echo HIT (' })],
      eof: [claudeResumeArgs('id', {}, 'a NEQ b echo HIT')],
      ps: [claudeResumeArgs('id', {}, 'x ; echo HIT')],
      psFile: [
        ...['x ; echo HIT', 'x (Write-Host HIT) y'].map((message) => claudeResumeArgs('id', {}, message)),
        ...['x ; echo HIT', 'x (Write-Host HIT)'].map((title) => claudeNewSessionArgs({}, scriptSafeName(`Continued: ${title}`), 'next')),
      ],
    };
    const ps1 = path.join(root, 'stub.ps1');
    fs.writeFileSync(ps1, `& '${process.execPath}' '${path.join(root, 'stub.js')}' @args`);
    // For the .ps1, which a machine may be set not to run.
    const env = { ...process.env, PSExecutionPolicyPreference: 'Bypass' };
    for (const [name, text] of Object.entries({ ...quotingShims(process.execPath, path.join(root, 'stub.js')), psFile: psFileShim(ps1) })) {
      const file = path.join(root, name, 'stub565.cmd');
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, text);
      const command = claudeCommand(file, read);
      assert.equal(command.other, true, name);
      const run = (args) => {
        fs.rmSync(got, { force: true });
        const { stdout } = spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${file}" ${windowsCommandLine(args)}"`], { cwd: root, env, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 });
        return { hit: /^HIT/m.test(stdout), args: fs.existsSync(got) ? JSON.parse(fs.readFileSync(got, 'utf8')) : undefined };
      };
      for (const args of runs[name]) {
        assert.ok(run(args).hit, `${name}: ${args.join(' ')}`);
        assert.throws(() => claudeShell(command, args), /was not started/);
        assert.doesNotThrow(() => claudeShell({ ...command, other: undefined }, args), 'only the mark refuses it');
      }
      // What goes on the line instead.
      const inFile = `My first message is in ${root}\\message.md. Read it and do what it asks.`;
      const start = claudeNewSessionArgs({ agent: 'x-worker' }, scriptSafeName('Continued: x ) else echo HIT; NEQ b echo HIT (', true), inFile, ['--add-dir', root]);
      claudeShell(command, start);
      assert.equal(run(start).hit, false, name);
      const resumed = claudeResumeArgs('id', {}, inFile);
      claudeShell(command, resumed);
      const { hit, args } = run(resumed);
      assert.equal(hit, false, name);
      // The others stop at any text with a space, or split it, whatever it says (SA-599).
      if (name === 'set') {
        assert.deepEqual(args, resumed);
      }
      // So a message that can go on the line as it is does, and all of them take it (SA-586).
      for (const text of ['2', 'ok.', '\u7d9a\u3051\u3066\u304f\u3060\u3055\u3044']) {
        assert.equal(scriptMessageNeedsFile(command, text), false);
        const plain = claudeResumeArgs('id', {}, text);
        claudeShell(command, plain);
        assert.deepEqual(run(plain), { hit: false, args: plain }, `${name}: ${text}`);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
