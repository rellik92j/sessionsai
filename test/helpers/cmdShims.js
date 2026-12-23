// The .cmd files a terminal's `claude` can be on Windows (SA-532), for the unit tests and the end-to-end scenarios:
// npm's two templates, as npm 11's cmd-shim package writes them, and one written by hand. All paths are synthetic.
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

/** A shim someone wrote: it runs `script` with `node`. */
const handShim = (node, script) => lines([`@"${node}" "${script}" %*`]);

const PACKAGE = 'node_modules\\@anthropic-ai\\claude-code';

module.exports = { handShim, npmExeShim, npmNodeShim, PACKAGE };
