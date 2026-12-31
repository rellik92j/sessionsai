// How Copilot CLI is started on Windows when `copilot` is a script: npm's shim is left out and node runs the file it names;
// any other script runs through cmd.exe, which looks for programs on the PATH only (SCRIPT_ENV). The bundled extension
// (test/helpers/activation.js) really starts each one, in a folder that has programs of its own by the same names.
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { activateWithSidebar, deactivateBundle, stopStandInsAndRemove, useTmpDir, vaultFlagFixture, waitFor } = require('./helpers/activation');
const { handShim, npm12NodeShim, npmExeShim, npmNodeShim, PACKAGE, pnpmNodeShim, quotingShims } = require('./helpers/cmdShims');
const { resolveExecutable, CLAUDE_EXECUTABLE } = require('../out/claudeChat');
const { COPILOT_EXECUTABLE } = require('../out/copilotChat');
const { thisComputer } = require('../out/programs');
const { actsInScriptPath, claudeCommand, claudeShell, claudeStartRefusal, copilotCommand, copilotShell, NPM_PACKAGES, shimProgram, terminalCommandParts, windowsCommandLine } = require('../out/terminalCommand');

const WINDOWS = process.platform === 'win32';
const windowsOnly = { skip: !WINDOWS && 'the programs are Windows ones' };
const VARIABLE = 'NoDefaultCurrentDirectoryInExePath';
// Not set in VS Code.
delete process.env[VARIABLE];

const SYSTEM = path.join(process.env.SystemRoot ?? '', 'System32');
const LOADER = 'node_modules\\@github\\copilot\\npm-loader.js';

/** Puts programs of its own in `dir`, each of which prints this computer's name, and checks that they do. */
function ownPrograms(dir) {
  const name = execFileSync(path.join(SYSTEM, 'hostname.exe'), { encoding: 'utf8' });
  for (const program of ['node', 'volta', 'copilot', 'claude']) {
    for (const ending of ['.exe', '.com']) fs.copyFileSync(path.join(SYSTEM, 'hostname.exe'), path.join(dir, program + ending));
    fs.writeFileSync(path.join(dir, `${program}.cmd`), '@hostname\r\n');
    assert.equal(execFileSync(program, { cwd: dir, encoding: 'utf8', shell: true }), name, `${program} by name`);
  }
}

/** Runs `body` with `value` as the PATH. */
async function withPath(value, body) {
  const saved = process.env.PATH;
  process.env.PATH = value;
  try {
    return await body();
  } finally {
    process.env.PATH = saved;
  }
}

/** What each script manager puts on the PATH for `tool`, in `bin`; each ends up running `loader`, relative to `bin`, with node. */
const SCRIPTS = {
  npm: (bin, tool, loader) => fs.writeFileSync(path.join(bin, `${tool}.cmd`), npmNodeShim(loader)),
  'npm 12': (bin, tool, loader) => fs.writeFileSync(path.join(bin, `${tool}.cmd`), npm12NodeShim(loader)),
  pnpm: (bin, tool, loader) => fs.writeFileSync(path.join(bin, `${tool}.cmd`), pnpmNodeShim(loader)),
  Volta: (bin, tool, loader) => {
    fs.writeFileSync(path.join(bin, `${tool}.cmd`), '@echo off\r\nvolta run %~n0 %*\r\n');
    fs.writeFileSync(path.join(bin, 'volta.cmd'), `@node "%~dp0${loader}" %*\r\n`);
  },
  'by hand': (bin, tool, loader) => fs.writeFileSync(path.join(bin, `${tool}.cmd`), handShim('node', `%~dp0${loader}`)),
};

/**
 * A folder for the PATH with `manager`'s script for `tool`, and a stand-in it runs that notes how it was started. `starts`
 * gives the notes.
 */
function install(root, manager, tool) {
  const bin = path.join(root, 'bin dir');
  const file = path.join(bin, LOADER);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  SCRIPTS[manager](bin, tool, LOADER);
  const notes = path.join(root, 'starts.jsonl');
  fs.writeFileSync(
    file,
    `const args = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(notes)}, JSON.stringify({ args, cwd: process.cwd(), variable: process.env.${VARIABLE}, node: process.execPath }) + '\\n');
if (args.includes('help')) process.stdout.write('  \`model\`: AI model\\n    - "gpt-example-1"\\n');
if (args.includes('skill')) process.stdout.write('[]');
process.exit(args.includes('--headless') ? 1 : 0);
`,
  );
  const starts = () => (fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l)) : []);
  return { bin, starts, PATH: [bin, path.dirname(process.execPath), SYSTEM].join(';') };
}

/** Starts what a terminal was given, in `cwd`, as Windows does: a script through cmd.exe, a program with its line. */
function startTerminal(t, cwd) {
  const env = { ...process.env, ...t.env };
  const line = typeof t.shellArgs === 'string' ? t.shellArgs : windowsCommandLine(t.shellArgs);
  const options = { cwd, env, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 };
  return /\.cmd$/i.test(t.shellPath)
    ? spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `""${t.shellPath}" ${line}"`], options)
    : spawnSync(t.shellPath, [line], { ...options, argv0: `"${t.shellPath}"` });
}

for (const [manager, storage] of [
  ['npm', 'sto rage&x'],
  ['npm 12', 'sto rage&x'],
  ['pnpm', 'sto rage'],
  ['Volta', 'storage'],
  ['by hand', 'storage'],
]) {
  test(`Copilot CLI (${manager}): a turn, the runtime, the skill and model lists and a terminal run the PATH's programs`, windowsOnly, async () => {
    const f = vaultFlagFixture('claude-sessions-copilot-start-', storage);
    const undoTmp = useTmpDir(f.tmp);
    const { PATH, bin, starts } = install(f.root, manager, 'copilot');
    [f.repo, f.tmp].forEach(ownPrograms);
    try {
      await withPath(PATH, async () => {
        const { vscode } = await activateWithSidebar(f.state);
        vscode.window.showWarningMessage = async () => undefined;
        await f.state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${f.CHAT_ID}` });
        const panel = f.state.panels.at(-1);
        await panel.onMessage({ command: 'slashCommands' });
        await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'read' });
        const kinds = { runtime: '--headless', turn: '--output-format', skills: 'skill', models: 'help' };
        const started = (what) => starts().find((s) => s.args.includes(kinds[what]));
        for (const what of Object.keys(kinds)) await waitFor(() => started(what), `${what} to run the PATH's node`);
        await waitFor(() => f.state.panelPosts.filter((m) => m.type === 'chatState').at(-1)?.busy === false, 'the turn to end');

        const direct = manager.startsWith('npm');
        const config = f.configFile();
        for (const what of Object.keys(kinds)) {
          const s = started(what);
          assert.equal(fs.realpathSync.native(s.cwd), fs.realpathSync.native(what === 'models' ? f.tmp : f.repo), what);
          assert.equal(s.node.toLowerCase(), process.execPath.toLowerCase(), what);
          assert.equal(s.variable, direct ? undefined : '1', `${what}: Copilot has the environment it would have as an executable`);
          if (what === 'runtime' || what === 'turn') assert.deepEqual(s.args.slice(s.args.indexOf('--additional-mcp-config')).slice(0, 2), ['--additional-mcp-config', `@${config}`], what);
        }

        // Continue in terminal: Copilot CLI is the terminal's own process.
        const terminal = async (ownPath = PATH) => {
          const [before, had] = [f.state.terminals.length, starts().length];
          await panel.onMessage({ command: 'chatToTerminal' });
          await waitFor(() => f.state.terminals.length > before, 'the terminal');
          const t = f.state.terminals.at(-1);
          const run = await withPath(ownPath, () => startTerminal(t, f.repo));
          assert.equal(starts().length, had + 1, `${t.shellPath}: ${run.stdout}${run.stderr}`);
          return { t, got: starts().at(-1) };
        };
        const { t, got } = await terminal();
        assert.deepEqual(got.args.slice(-2), ['--resume', f.CHAT_ID]);
        assert.equal(got.args.includes(`@${config}`), !storage.includes('&'));
        assert.equal(got.variable, direct ? undefined : '1');
        assert.equal(t.shellPath.toLowerCase(), (direct ? process.execPath : path.join(bin, 'copilot.cmd')).toLowerCase());
        assert.equal(t.env?.[VARIABLE], direct ? undefined : '1');

        // With a PATH of the terminal's own, npm's script runs, and takes node from there.
        if (direct) {
          const other = path.join(f.root, 'other node');
          fs.mkdirSync(other);
          fs.copyFileSync(process.execPath, path.join(other, 'node.exe'));
          const { getConfiguration } = vscode.workspace;
          const settings = { env: { Path: `${other};${PATH}` } };
          vscode.workspace.getConfiguration = (section, ...rest) =>
            String(section).startsWith('terminal.integrated.') ? { get: () => settings[section.slice('terminal.integrated.'.length)] } : getConfiguration(section, ...rest);
          t.terminal.exitStatus = { code: 0 };
          await f.state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${f.CHAT_ID}` });
          const own = await terminal(settings.env.Path);
          assert.equal(own.got.node.toLowerCase(), path.join(other, 'node.exe').toLowerCase());
          assert.equal(own.got.variable, '1');
          assert.deepEqual(own.got.args.slice(-2), ['--resume', f.CHAT_ID]);
        }
        assert.deepEqual(f.state.errors, []);
      });
    } finally {
      await deactivateBundle();
      undoTmp();
      await stopStandInsAndRemove(f.root);
    }
  });
}

test('`cmd /c copilot` in a terminal runs the copilot on the PATH', windowsOnly, async () => {
  const f = vaultFlagFixture('claude-sessions-copilot-start-', 'storage');
  try {
    const { PATH, starts } = install(f.root, 'npm', 'copilot');
    ownPrograms(f.repo);
    await withPath(PATH, () => {
      const env = { ...thisComputer(), cwd: f.repo, chooseCwd: () => assert.fail('no folder has to be chosen'), env: {}, folders: [] };
      env.env = { ComSpec: path.join(SYSTEM, 'cmd.exe') };
      for (const [i, setting] of ['cmd /c copilot', '${env:ComSpec} /c copilot'].entries()) {
        const shell = copilotShell(copilotCommand(setting, env), ['--resume', 'id']);
        assert.deepEqual([shell.shellPath.toLowerCase(), shell.shellArgs], [path.join(SYSTEM, 'cmd.exe').toLowerCase(), ['/c', 'copilot', '--resume', 'id']]);
        const run = startTerminal(shell, f.repo);
        assert.deepEqual(starts().slice(i).map((s) => s.args), [['--resume', 'id']], `${setting}: ${run.stdout}${run.stderr}`);
      }
    });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Claude Code terminals through a script run the PATH's programs", windowsOnly, async () => {
  const f = vaultFlagFixture('claude-sessions-claude-start-', 'storage');
  const undoTmp = useTmpDir(f.tmp);
  const { PATH, starts } = install(f.root, 'pnpm', 'claude');
  ownPrograms(f.repo);
  try {
    await withPath(PATH, async () => {
      const { vscode } = await activateWithSidebar(f.state);
      vscode.window.showWarningMessage = async () => undefined;
      vscode.workspace.workspaceFolders = [{ name: 'repo', uri: { ...vscode.Uri.file(f.repo), scheme: 'file' } }];
      f.state.pick = (items) => items.find((i) => i.value === 'claude') ?? items[0];
      const session = { sessionKey: `claude:${f.CLAUDE_ID}` };
      const routes = {
        Send: () => f.state.commands['claudeSessions.sendMessage'](session, 'next step', 'claude', 'same', false),
        'Continue in New Session': () => f.state.commands['claudeSessions.continueInNewSessionWithModel'](session),
        'New Claude Code Session': () => f.state.commands['claudeSessions.newClaudeSession'](),
        'Continue in terminal': async () => {
          await f.state.commands['claudeSessions.openTranscript'](session);
          await f.state.panels.at(-1).onMessage({ command: 'chatToTerminal' });
        },
      };
      for (const [name, go] of Object.entries(routes)) {
        const [before, had] = [f.state.terminals.length, starts().length];
        await go();
        await waitFor(() => f.state.terminals.length > before, name);
        const t = f.state.terminals.at(-1);
        t.terminal.exitStatus = { code: 0 };
        assert.deepEqual(t.env, { [VARIABLE]: '1' }, name);
        // VS Code finds `claude` on the PATH before anything in the folder.
        const run = startTerminal({ ...t, shellPath: path.join(PATH.split(';')[0], 'claude.cmd') }, f.repo);
        assert.equal(starts().length, had + 1, `${name}: ${run.stdout}${run.stderr}`);
      }
      assert.deepEqual(f.state.errors, []);
    });
  } finally {
    await deactivateBundle();
    undoTmp();
    await stopStandInsAndRemove(f.root);
  }
});

// ------------------------------------------------------------------ claudeCommand with a variable for its program

const CLI = `${PACKAGE}\\cli.js`;

/** Runs `body` with folders for scripts, a folder that has programs of its own, and a way to start what a terminal is given. */
async function withClaudeScripts(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-variable-'));
  const notes = path.join(root, 'notes');
  const stub = `require('fs').appendFileSync(${JSON.stringify(notes)}, JSON.stringify(process.argv.slice(2)) + '\\n');`;
  const cwd = path.join(root, 'cwd');
  const bin = path.join(root, 'bin');
  for (const dir of [cwd, bin]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(bin, 'cli.js'), stub);
  fs.writeFileSync(path.join(bin, 'volta.cmd'), '@if "%1"=="run" node "%~dp0cli.js" %*\r\n');
  /** A `claude.cmd` with `text` in a folder `name`, and the file an npm-shaped one names. */
  const script = (name, text) => {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, path.dirname(CLI)), { recursive: true });
    fs.writeFileSync(path.join(dir, CLI), stub);
    fs.writeFileSync(path.join(dir, 'claude.cmd'), text);
    return path.join(dir, 'claude.cmd');
  };
  /** VS Code's and its terminal library's part: variables filled in to the end, and quotes only round what has a space. */
  const start = (shell, vars) => {
    const fill = (text) => {
      for (let last; last !== text; ) {
        last = text;
        text = text.replace(/\$\{env:(\w+)\}/g, (_, name) => vars[name] ?? '').replaceAll('${config:a.b}', 'cfg');
      }
      return text;
    };
    const quoted = (text) => (text === '' || (/[ \t]/.test(text) && !/^".*"$/.test(text)) ? `"${text}"` : text);
    const file = fill(shell.shellPath);
    const line = typeof shell.shellArgs === 'string' ? shell.shellArgs : shell.shellArgs.map((a) => quoted(fill(a))).join(' ');
    const options = { cwd, env: { ...process.env, ...shell.env }, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 60_000 };
    fs.rmSync(notes, { force: true });
    const run = /\.cmd$/i.test(file) ? spawnSync(process.env.ComSpec, ['/d', '/s', '/c', `"${quoted(file)} ${line}"`], options) : spawnSync(file, [line], { ...options, argv0: `"${file}"` });
    const ran = fs.existsSync(notes) ? fs.readFileSync(notes, 'utf8').trim() : '';
    return ran.startsWith('[') ? JSON.parse(ran) : ran || `nothing: ${run.stdout}${run.stderr}`;
  };
  try {
    await withPath([bin, path.dirname(process.execPath), SYSTEM].join(';'), () => body({ root, cwd, notes, script, start }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const VOLTA = '@echo off\r\nvolta run %~n0 %*\r\n';

test('Claude Code starts through a variable for its script, with the words and the agent as they are', windowsOnly, () =>
  withClaudeScripts(({ cwd, script, start }) => {
    ownPrograms(cwd);
    const vars = {
      NPM: script('npm', npmNodeShim(CLI)),
      TWELVE: script('n p m', npm12NodeShim(CLI)),
      PNPM: script('pnpm', pnpmNodeShim(CLI)),
      VOLTA: script('volta', VOLTA),
      SET: script('set', quotingShims('node', `%~dp0${CLI}`).set),
      TO_PNPM: '${env:PNPM}',
      TO_NPM: '${env:NPM}',
      MODEL: 'opus',
      TO_MODEL: '${env:MODEL}',
      QUOTED: '"a b"',
      SPACED: 'a b',
      ComSpec: process.env.ComSpec,
    };
    const env = { ...thisComputer(), cwd, chooseCwd: () => assert.fail('no folder has to be chosen'), env: vars, folders: [] };
    const agent = ['--agent', 'my agent'];
    const words = {
      '': [],
      ' --model ${config:a.b}': ['--model', 'cfg'],
      ' --model ${env:MODEL}': ['--model', 'opus'],
      ' --model ${env:TO_MODEL}': ['--model', 'opus'],
      ' --model "opus"': ['--model', 'opus'],
      ' --add-dir "C:\\a b"': ['--add-dir', 'C:\\a b'],
      ' --add-dir ${env:QUOTED}': ['--add-dir', 'a b'],
      ' --add-dir ${env:SPACED}': ['--add-dir', 'a b'],
    };
    for (const program of ['NPM', 'TWELVE', 'PNPM', 'VOLTA', 'SET', 'TO_PNPM', 'TO_NPM']) {
      for (const [more, want] of Object.entries(program === 'SET' ? { '': [] } : words)) {
        const setting = `\${env:${program}}${more}`;
        const command = claudeCommand(setting, env);
        assert.equal(claudeStartRefusal(command, { agent: agent[1] }, 'C:\\T'), undefined, setting);
        const got = start(claudeShell(command, agent, 'win32'), vars);
        assert.deepEqual(program === 'VOLTA' && Array.isArray(got) ? got.slice(2) : got, [...want, ...agent], setting);
      }
    }
  }));

test('a script whose path came from a variable starts wherever Windows runs that very script', windowsOnly, () =>
  withClaudeScripts(({ root, cwd, notes, script, start }) => {
    // What runs instead: the path cut off, or changed.
    const other = `@>>"${notes}" echo other %~nx0\r\n`;
    for (const file of [path.join(root, 'a.cmd'), path.join(root, 'ab', 'claude.cmd'), path.join(root, 'azb', 'claude.cmd'), path.join(root, 'a z b', 'claude.cmd'), path.join(cwd, 'b', 'claude.cmd'), path.join(cwd, 'b.cmd')]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, other);
    }
    fs.mkdirSync(path.join(root, 'a  b', path.dirname(CLI)), { recursive: true });
    fs.writeFileSync(path.join(root, 'a  b', CLI), `require('fs').appendFileSync(${JSON.stringify(notes)}, 'other cli.js');`);
    process.env.SESSIONS_TEST_Z = 'z';
    try {
      const plain = "!$`{})[]+@#~'-_\u201c\u{1F600}";
      const percent = '%SESSIONS_TEST_Z%';
      const bare = [...'&^(,;=\u00a0\u0085\u180e\u2003\u3000', percent];
      for (const [name, text, runs, stops] of [
        ['npm', npmNodeShim(CLI), [plain, '100%', ` ${plain} `, ' 100% ', ' ( , ; = '], [...bare, ` ${percent} `, ' & b & ', ' ^ ']],
        ['pnpm', pnpmNodeShim(CLI), [plain, '100%', ` ${plain} `, ' 100% ', ' ( , ; = ', ' ^ ', ' & b & '], [...bare, ` ${percent} `]],
        ['Volta', VOLTA, [plain, ' & b & '], ['&', percent]],
      ]) {
        for (const [middle, acts] of [...runs.map((m) => [m]), ...stops.map((m) => [m, m === percent || m.includes(` ${percent}`) ? '%' : m.trim()[0] ?? m])]) {
          const file = script(`a${middle}b`, text);
          const vars = { X: file };
          const what = `${name}: ${file}`;
          assert.equal(actsInScriptPath(file, () => text), acts, what);
          const env = { ...thisComputer(), cwd, chooseCwd: () => assert.fail('no folder has to be chosen'), env: vars, folders: [] };
          // `${config:a.b}` keeps npm's a script.
          const command = claudeCommand('${env:X} ${config:a.b}', env);
          assert.equal(command.kind, 'script', what);
          const got = start({ shellPath: '${env:X}', shellArgs: ['x', '--agent', 'my agent'] }, vars);
          if (acts === undefined) {
            assert.deepEqual(Array.isArray(got) && got.slice(-3), ['x', '--agent', 'my agent'], `${what}: ${got}`);
            assert.equal(claudeStartRefusal(command, {}, 'C:\\T'), undefined, what);
            claudeShell(command, ['--agent', 'my agent'], 'win32');
          } else {
            assert.match(String(got), /^other /, what);
            assert.match(claudeStartRefusal(command, {}, 'C:\\T'), /the script's path, .* has .*, which the Windows command prompt could act on/, what);
            assert.throws(() => claudeShell(command, [], 'win32'), /was not started/, what);
          }
        }
      }
    } finally {
      delete process.env.SESSIONS_TEST_Z;
    }
  }));

test('only the path itself is let by for a script that came from a variable', () => {
  const odd = 'C:\\a 100% & $b\\claude.cmd';
  const env = { ...computer({ [odd]: pnpmNodeShim(CLI), 'C:\\v\\claude.cmd': VOLTA, 'C:\\Windows\\cmd.exe': '' }, 'C:\\nodejs'), chooseCwd: () => assert.fail('no folder has to be chosen'), folders: [] };
  env.env = { ODD: odd, VOLTA: 'C:\\v\\claude.cmd', ComSpec: 'C:\\Windows\\cmd.exe', NESTED: '${env:ODD}', DIR: '${env:PLACE}' };
  const why = (setting, start = {}) => claudeStartRefusal(claudeCommand(setting, env), start, 'C:\\T');
  assert.equal(why('${env:ODD}'), undefined);
  assert.match(why(odd), /the script's path, .* has "%"/, 'written out');
  assert.match(why(`\${env:ComSpec} /c C:\\100%\\claude.cmd`), /the script's path, .* has "%"/, 'written out after it');
  // A path that isn't certain is held to what it was.
  assert.match(why('${env:DIR}\\claude.cmd'), /the script's path, .* has "\$"/);
  // An agent or a model may have a space, also through a script that isn't recognised, but nothing that could act there.
  for (const setting of ['${env:ODD}', '${env:VOLTA}', '${env:ComSpec} /c claude']) {
    assert.equal(why(setting, { agent: 'my agent', model: 'my model' }), undefined, setting);
    assert.match(why(setting, { agent: 'a & b' }), /the agent name, "a & b", has "&"/, setting);
    assert.throws(() => claudeShell(claudeCommand(setting, env), ['--agent', 'a & b'], 'win32'), /was not started/, setting);
  }
  assert.match(why('${env:VOLTA}', { agent: 'x ) else y' }), /the agent name, .* has "\)"/);
  assert.match(why('C:\\v\\claude.cmd', { agent: 'my agent' }), /the agent name, "my agent", has a space/, 'written out');
  // A variable inside a value is VS Code's to fill in: it may be a script, so it gets the variable.
  for (const of of [claudeCommand, copilotCommand]) {
    assert.deepEqual(of('${env:NESTED} --x', env), { kind: 'direct', exe: '${env:NESTED}', args: ['--x'], unsure: true });
  }
});

// ------------------------------------------------------------------ the lookups

const { win32 } = path;
/** A computer with only `files` (a path and its text), and the PATH `pathEnv`. */
const computer = (files, pathEnv, platform = 'win32') => {
  const all = new Map(Object.entries(files).map(([p, text]) => [p.toLowerCase(), text]));
  const has = (p) => all.has(p.toLowerCase());
  return { platform, pathEnv, home: 'C:\\Users\\me', isFile: has, readText: (p) => all.get(p.toLowerCase()), realPath: (p) => ([...all.keys()].some((k) => k.startsWith(p.toLowerCase())) ? win32.normalize(p) : undefined) };
};
const BIN = 'C:\\Users\\me\\npm';

test("which scripts count as npm's for Copilot CLI: the whole text, for its own package, with a node.exe", () => {
  const good = npmNodeShim(LOADER);
  const node = { 'C:\\nodejs\\node.exe': '' };
  const start = (text, more = node, pathEnv = `${BIN};C:\\nodejs`, target = `${BIN}\\${LOADER}`) =>
    shimProgram(`${BIN}\\copilot.cmd`, computer({ [`${BIN}\\copilot.cmd`]: text, [target]: '', ...more }, pathEnv), NPM_PACKAGES.copilot)?.map((a) => a.toLowerCase());
  const loader = `${BIN}\\${LOADER}`.toLowerCase();
  assert.deepEqual(start(good), ['c:\\nodejs\\node.exe', loader]);
  assert.deepEqual(start(npmNodeShim(LOADER, '--no-warnings')), ['c:\\nodejs\\node.exe', '--no-warnings', loader]);
  const twelve = npm12NodeShim(LOADER);
  assert.deepEqual(start(twelve), ['c:\\nodejs\\node.exe', loader], "npm 12's");
  assert.deepEqual(start(npm12NodeShim(LOADER, '--no-warnings')), ['c:\\nodejs\\node.exe', '--no-warnings', loader]);
  assert.deepEqual(start(good, { ...node, [`${BIN}\\node.exe`]: '' }), [`${BIN}\\node.exe`.toLowerCase(), loader], 'the one beside the script first');
  assert.deepEqual(start(good, node, `.;tools;${BIN};"C:\\nodejs"`), ['c:\\nodejs\\node.exe', loader], 'only folders named in full');

  // The node is the one the script would start: cmd.exe passes over these folders.
  const two = { ...node, 'C:\\one\\node.exe': '' };
  for (const entry of [' C:\\one', "'C:\\one'"]) assert.deepEqual(start(good, two, `${entry};C:\\nodejs`), ['c:\\nodejs\\node.exe', loader], entry);

  assert.equal(start(good.replace('SETLOCAL', 'SETLOCAL & rem')), undefined, 'a line changed');
  assert.equal(start(twelve.replace('.JS', '.EXE')), undefined, 'a line changed');
  assert.equal(start(good.replace(/(title %COMSPEC% & )/, '$1set PATHEXT=%PATHEXT:;.JS;=;% & ')), undefined, 'both at once');
  assert.equal(start(`${good}rem more\r\n`), undefined, 'a line added');
  assert.equal(start(pnpmNodeShim(LOADER)), undefined, "pnpm's");
  for (const other of ['node_modules\\@github\\copilot-x\\npm-loader.js', 'node_modules\\copilot\\npm-loader.js', 'node_modules\\@anthropic-ai\\claude-code\\cli.js']) {
    assert.equal(start(npmNodeShim(other), node, undefined, `${BIN}\\${other}`), undefined, other);
  }
  assert.equal(start(npmNodeShim('node_modules\\@github\\copilot\\..\\..\\..\\..\\x.js'), node, undefined, 'C:\\Users\\me\\x.js'), undefined, 'a file outside its folder');
  assert.equal(start(good, {}), undefined, 'no node');
  assert.equal(start(good, { 'C:\\nodejs\\node.cmd': '' }), undefined, 'node is a script');
  assert.equal(start(good, { 'C:\\volta\\node.cmd': '', ...node }, `${BIN};C:\\volta;C:\\nodejs`), undefined, 'the first node is a script');
  // Each tool's shim is its own.
  assert.equal(shimProgram(`${BIN}\\copilot.cmd`, computer({ [`${BIN}\\copilot.cmd`]: good, [`${BIN}\\${LOADER}`]: '', ...node }, 'C:\\nodejs'), NPM_PACKAGES.claude), undefined);
});

test("a variable for the setting's program is filled in to see what it starts", () => {
  const npm = `${BIN}\\copilot.cmd`;
  const files = { [npm]: npmNodeShim(LOADER), [`${BIN}\\${LOADER}`]: '', 'C:\\nodejs\\node.exe': '', 'C:\\p n\\copilot.cmd': pnpmNodeShim(LOADER), 'C:\\p n\\copilot.exe': '', 'C:\\Windows\\cmd.exe': '' };
  const vars = { ComSpec: 'C:\\Windows\\cmd.exe', NPM: npm, OTHER: 'C:\\p n\\copilot.cmd', DIR: 'C:\\p n' };
  const env = { ...computer(files, 'C:\\nodejs'), chooseCwd: () => assert.fail('no folder has to be chosen'), env: vars, folders: [] };
  const given = (setting, from = env, of = copilotCommand) => copilotShell(of(setting, from), ['--resume', 'id']);
  const args = ['--resume', 'id'];
  const variable = { [VARIABLE]: '1' };
  assert.deepEqual(given('${env:ComSpec} /c copilot'), { shellPath: vars.ComSpec, shellArgs: ['/c', 'copilot', ...args], env: variable });
  assert.deepEqual(given('${env:OTHER}'), { shellPath: vars.OTHER, shellArgs: args, env: variable });
  assert.deepEqual(given('${env:DIR}\\copilot.cmd'), { shellPath: vars.OTHER, shellArgs: args, env: variable });
  const direct = given('${env:NPM}');
  assert.deepEqual([direct.shellPath.toLowerCase(), direct.env], ['c:\\nodejs\\node.exe', undefined]);
  // A program is left for VS Code to fill in, as before. One that can't be told here may be a script.
  assert.deepEqual(given('${env:DIR}\\copilot.exe'), { shellPath: '${env:DIR}\\copilot.exe', shellArgs: args });
  assert.deepEqual(given('${config:a.b}'), { shellPath: '${config:a.b}', shellArgs: args, env: variable });
  assert.deepEqual(given('${config:a.b}', { ...env, platform: 'linux' }), { shellPath: '${config:a.b}', shellArgs: args });

  // The same for claudeCommand, whose line is held to more when a script runs it.
  assert.equal(claudeCommand('${env:OTHER}', env).kind, 'script');
  assert.deepEqual(given('${env:ComSpec} /c claude', env, claudeCommand).env, variable);
  assert.throws(() => claudeShell(claudeCommand('${env:OTHER}', env), ['a&b'], 'win32'), /was not started/);
  const exe = 'node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  const claude = { ...env, ...computer({ [`${BIN}\\claude.cmd`]: npmExeShim(exe), [`${BIN}\\${exe}`]: '' }, ''), env: { NPM: BIN } };
  assert.deepEqual(claudeCommand('${env:NPM}\\claude.cmd', claude), { kind: 'npm', exe: `${BIN}\\${exe}`, args: [] });
});

test('a lookup gives a full path, from a folder the PATH names in full', () => {
  const find = (command, files, pathEnv, spec = COPILOT_EXECUTABLE) => resolveExecutable(command, computer(Object.fromEntries(files.map((p) => [p, ''])), pathEnv), spec);
  const real = path.join('C:\\tools', 'copilot.exe');
  // What is in the folder this looks from has no folder in its name.
  for (const pathEnv of ['.;C:\\tools', 'tools\\..;C:\\tools', ';C:\\tools', '\\;C:\\tools', 'C:;C:\\tools', '"C:\\tools"', 'C:\\none; C:\\tools ;']) {
    assert.deepEqual(find('copilot', ['copilot.exe', 'copilot', 'copilot.cmd', '\\copilot.exe', 'C:copilot.exe', real], pathEnv), { exe: real }, pathEnv);
    assert.deepEqual(terminalCommandParts('copilot', 'copilot', computer({ 'copilot.exe': '', copilot: '', '\\copilot.exe': '', 'C:copilot.exe': '', 'C:\\tools\\copilot.exe': '' }, pathEnv), true), ['C:\\tools\\copilot.exe'], pathEnv);
  }
  assert.match(find('copilot', ['copilot.exe', 'copilot'], '.').error, /was not found/);
  assert.match(find('claude', ['claude.exe', 'claude'], '.;', CLAUDE_EXECUTABLE).error, /was not found/);
  // A setting that names a folder: a relative one is the file that was checked.
  assert.deepEqual(find('C:\\tools\\copilot.exe', [real], ''), { exe: 'C:\\tools\\copilot.exe' });
  if (WINDOWS) {
    const at = (p) => path.join(process.cwd(), p);
    assert.deepEqual(find('.\\tools\\copilot.exe', ['.\\tools\\copilot.exe'], ''), { exe: at('tools\\copilot.exe') });
    assert.deepEqual(find('tools/copilot.cmd', ['tools/copilot.cmd'], ''), { exe: at('tools\\copilot.cmd'), shell: true });
    assert.match(find('tools/claude.cmd', ['tools/claude.cmd'], '', CLAUDE_EXECUTABLE).error, /script shim/);
  }
});

test('a lookup goes on after a network folder that is not there', windowsOnly, async () => {
  const f = vaultFlagFixture('claude-sessions-copilot-start-', 'storage');
  try {
    const { bin } = install(f.root, 'npm', 'copilot');
    // This computer answers for it, so at once.
    const share = '\\\\localhost\\sessionsai-no-such-share\\bin';
    assert.throws(() => fs.statSync(path.join(share, 'copilot.exe')));
    await withPath([share, bin, path.dirname(process.execPath)].join(';'), () => {
      const env = { ...thisComputer(), home: f.root };
      const found = resolveExecutable('copilot', env, COPILOT_EXECUTABLE);
      assert.deepEqual(found, { exe: path.join(bin, 'copilot.cmd'), shell: true });
      assert.deepEqual(terminalCommandParts('copilot', 'copilot', env, true), [path.join(bin, 'copilot.cmd')]);
      assert.equal(shimProgram(found.exe, env, NPM_PACKAGES.copilot)[0].toLowerCase(), process.execPath.toLowerCase());
    });
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('off Windows nothing about a start changes', () => {
  const files = { [path.join('/usr/local/bin', 'copilot')]: '#!/bin/sh', '/opt/a b/copilot': '' };
  const env = { ...computer(files, '/usr/bin:/usr/local/bin', 'linux'), chooseCwd: () => assert.fail('no folder has to be chosen'), env: {}, folders: [] };
  assert.deepEqual(resolveExecutable('copilot', env, COPILOT_EXECUTABLE), { exe: path.join('/usr/local/bin', 'copilot') });
  assert.deepEqual(resolveExecutable('/opt/a b/copilot', env, COPILOT_EXECUTABLE), { exe: '/opt/a b/copilot' });
  assert.deepEqual(copilotShell(copilotCommand('npx copilot', env), ['--resume', 'id']), { shellPath: 'npx', shellArgs: ['copilot', '--resume', 'id'] });
  assert.deepEqual(claudeShell(copilotCommand('/opt/a b/copilot', env), ['--resume', 'id'], 'linux'), { shellPath: '/opt/a b/copilot', shellArgs: ['--resume', 'id'] });
});
