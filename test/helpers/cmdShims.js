// The .cmd files a terminal's `claude` can be on Windows (SA-532), for the unit tests and the end-to-end scenarios:
// npm's two templates, as npm 11's cmd-shim package writes them, npm 12's for a script, and one written by hand. All paths are synthetic.
const HEAD = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0'];
const lines = (list) => list.join('\r\n') + '\r\n';

/** npm's shim for a program, as Claude Code's package has now. `target` is relative to the shim's folder. */
const npmExeShim = (target) => lines([...HEAD, `"%dp0%\\${target}"   %*`]);

/** npm's shim for a script node runs, as older Claude Code packages had, with the flags of the script's first line. */
const npmNodeShim = (target, flags = '') =>
  lines([
    ...HEAD,
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ${flags} "%dp0%\\${target}" %*`,
  ]);

/** The same as npm 12 writes it (cmd-shim 9.0.2): .JS leaves PATHEXT on the last line, not in the block. */
const npm12NodeShim = (target, flags = '') =>
  npmNodeShim(target, flags)
    .replace('  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n', '')
    .replace('title %COMSPEC% & ', 'title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & ');

/** A shim someone wrote: it runs `script` with `node`. */
const handShim = (node, script) => lines([`@"${node}" "${script}" %*`]);

/** One someone wrote with `%*` inside an `IF` block, for a program that is not there; else it runs `script` with `node`. */
const handBlockShim = (node, script) => lines(['@if exist "%~dp0missing.exe" (', '  "%~dp0missing.exe" %*', `) else "${node}" "${script}" %*`]);

/** pnpm's shim for a script node runs, as @zkochan/cmd-shim 9.0.8 writes it: `%*` is inside the `IF` block's two sides. */
const pnpmNodeShim = (target) =>
  lines([
    '@SETLOCAL',
    '@IF EXIST "%~dp0\\node.exe" (',
    `  "%~dp0\\node.exe"  "%~dp0\\${target}" %*`,
    ') ELSE (',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    `  node  "%~dp0\\${target}" %*`,
    ')',
  ]);

/**
 * What the versions of npm's script writer (its cmd-shim package) and of pnpm's (@zkochan/cmd-shim, now
 * @pnpm/bins.cmd-shim) make for `js`, a script node runs, and `exe`, a program, both relative to the shim's folder (SA-565).
 */
const packageShims = (js, exe) => {
  const find = [':find_dp0', 'SET dp0=%~dp0', 'EXIT /b'];
  const prog = (dir, at = '') => [
    `${at}IF EXIST "${dir}\\node.exe" (`,
    `  ${at}SET "_prog=${dir}\\node.exe"`,
    ') ELSE (',
    `  ${at}SET "_prog=node"`,
    `  ${at}SET PATHEXT=%PATHEXT:;.JS;=;%`,
    ')',
    '',
  ];
  const nodePath = (set) => ['@IF NOT DEFINED NODE_PATH (', `  @SET "NODE_PATH=${set}"`, ') ELSE ('];
  const DIRS = 'C:\\s\\a b\\node_modules;C:\\s\\(x)\\node_modules';
  const pnpm = (before = [], flags = '') => lines(['@SETLOCAL', ...before, ...pnpmNodeShim(js).replaceAll('node.exe"  ', `node.exe" ${flags} `).replace('  node  ', `  node ${flags} `).trimEnd().split('\r\n').slice(1)]);
  const mode = '"%SystemRoot%\\System32\\mode.com" con cp';
  return {
    'npm, cmd-shim 2, a script': lines(['@SETLOCAL', '', ...prog('%~dp0', '@'), `"%_prog%"  "%~dp0\\${js}" %*`, '@ENDLOCAL']),
    'npm, cmd-shim 2, a program': lines([`@"%~dp0\\${exe}"   %*`]),
    'npm, cmd-shim 3, a script': lines(['@ECHO off', 'SETLOCAL', 'CALL :find_dp0', '', ...prog('%dp0%'), `"%_prog%"  "%dp0%\\${js}" %*`, 'ENDLOCAL', 'EXIT /b %errorlevel%', ...find]),
    'npm, cmd-shim 3, a program': lines(['@ECHO off', 'SETLOCAL', 'CALL :find_dp0', `"%dp0%\\${exe}"   %*`, 'ENDLOCAL', 'EXIT /b %errorlevel%', ...find]),
    'npm, cmd-shim 4 to 9, a script': npmNodeShim(js),
    'npm, cmd-shim 4 to 9, a script with flags': npmNodeShim(js, '--no-warnings=1 --enable-source-maps'),
    'npm, cmd-shim 4 to 9, a program': npmExeShim(exe),
    'npm, cmd-shim 9 with PATHEXT set last': npm12NodeShim(js),
    'pnpm, a script': pnpm(),
    'pnpm, a script with flags': pnpm([], '--no-warnings'),
    'pnpm, NODE_PATH after the user\'s': pnpm([...nodePath(DIRS), `  @SET "NODE_PATH=%NODE_PATH%;${DIRS}"`, ')']),
    'pnpm, NODE_PATH before the user\'s': pnpm([...nodePath(DIRS), `  @SET "NODE_PATH=${DIRS};%NODE_PATH%"`, ')']),
    'pnpm, a node of its own': lines(['@SETLOCAL', `@"C:\\n v\\node.exe"  "%~dp0\\${js}" %*`]),
    'pnpm, a program': lines(['@SETLOCAL', `@"%~dp0\\${exe}"   %*`]),
    'pnpm, a folder on the PATH': pnpm(['@SET "PATH=C:\\n;%PATH%"']),
    'pnpm, a path that is not ASCII': lines([
      '@SETLOCAL',
      '@SET "_PNPM_CODEPAGE="',
      `@FOR /F "tokens=2 delims=:" %%a IN ('${mode}') DO @SET "_PNPM_CODEPAGE=%%a"`,
      `@${mode} select=65001 >NUL`,
      '@SET "ERRORLEVEL="',
      `@"C:\\Zo\u00eb\\node.exe"  "%~dp0\\${js}" %*`,
      '@SET "_PNPM_EXIT_CODE=%ERRORLEVEL%"',
      `@IF DEFINED _PNPM_CODEPAGE @${mode} select=%_PNPM_CODEPAGE: =% >NUL`,
      '@EXIT /B %_PNPM_EXIT_CODE%',
    ]),
  };
};

/**
 * Scripts someone could write that put quotes of their own round their arguments, so text in quotes ends up outside them
 * (SA-565). Each runs `script` with `node`.
 */
const quotingShims = (node, script) => {
  const run = `"${node}" "${script}"`;
  return {
    loop: lines(['@echo off', 'set all=%*', ':next', 'if "%1"=="" goto run', 'shift', 'goto next', ':run', `${run} %all%`]),
    set: lines(['@echo off', 'if exist "%~dp0none" (', '  set "args=--x %*"', ') else (', '  set "args=%*"', ')', `${run} %args%`]),
    eof: lines(['@echo off', 'if "%*"=="" goto :eof', `${run} %*`]),
    ps: lines(['@echo off', `powershell -NoProfile -Command "& '${node}' '${script}' %*"`]),
  };
};

/** Windows PowerShell 5.1, which every Windows has. */
const POWERSHELL = `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;

/**
 * One someone could write for a `.ps1`. It looks like npm's line for a script node runs, but Windows PowerShell reads a file
 * given without `-File` as a command, together with the arguments behind it (SA-565).
 */
const psFileShim = (file) => lines([`@"${POWERSHELL}" "${file}" %*`]);

const PACKAGE = 'node_modules\\@anthropic-ai\\claude-code';

module.exports = { handBlockShim, handShim, npm12NodeShim, npmExeShim, npmNodeShim, PACKAGE, packageShims, pnpmNodeShim, POWERSHELL, psFileShim, quotingShims };
