import * as path from 'path';
import { copilotMessageNeedsFile, SESSION_NAME_MAX, shownCharacter, unsafeShellPath } from './copilotChat';

/** What terminalCommandParts looks at: the platform, the PATH, and whether a path is a file. */
export interface CommandEnv {
  platform: NodeJS.Platform;
  /** The PATH variable. */
  pathEnv: string;
  isFile: (p: string) => boolean;
}

/**
 * A command setting (claudeCommand, copilotCommand) as executable + leading arguments, for starting a CLI as a
 * terminal's own process (shellPath + shellArgs). A value that is an existing path is kept whole (it may contain
 * spaces); otherwise it is split on whitespace ("npx copilot"). With `resolve` on Windows, a bare first word
 * ("copilot") is looked up on the PATH as `.exe`, then as an npm `.cmd` or `.bat` shim, folder by folder, and given as
 * the full path, so the terminal starts the shim npm installs as well as a real executable; one found nowhere is left
 * as it is, for the terminal to report.
 */
export function terminalCommandParts(setting: string | undefined, base: string, env: CommandEnv, resolve = false): string[] {
  const command = (setting || base).trim() || base;
  if (env.isFile(command)) {
    return [command];
  }
  const [first, ...rest] = command.split(/\s+/);
  return [resolve ? (onWindowsPath(first, env) ?? first) : first, ...rest];
}

/** A bare command name's full path on the Windows PATH: `.exe` first, then a `.cmd` or `.bat` shim, in PATH order. */
function onWindowsPath(name: string, env: CommandEnv): string | undefined {
  if (env.platform !== 'win32' || /[\\/]/.test(name) || path.win32.extname(name)) {
    return undefined;
  }
  const dirs = env.pathEnv
    .split(';')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  for (const dir of dirs) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const p = path.win32.join(dir, name + ext);
      if (env.isFile(p)) {
        return p;
      }
    }
  }
  return undefined;
}

// ---------- Claude Code in a terminal, through npm's shim or another script (SA-532) ----------

/** What claudeCommand looks at: also PATHEXT, and what it takes to read a shim. */
export interface ClaudeCommandEnv extends CommandEnv {
  /** The PATHEXT variable. */
  pathExt?: string;
  /** The folder the terminal is started in, or undefined when the session's is gone: a relative PATH entry starts there. */
  cwd?: string;
  /** A folder to start the terminal in instead, asked for only when a relative PATH entry has to be read without `cwd`. */
  chooseCwd: () => string;
  /** A file's text, or undefined when it cannot be read. */
  readText: (p: string) => string | undefined;
  /** A path with links and `..` resolved, or undefined when it does not exist. */
  realPath: (p: string) => string | undefined;
}

/**
 * How the claudeCommand setting starts Claude Code as a terminal's own process.
 * - `direct`: a program that takes its arguments as they are, and everything off Windows.
 * - `npm`: npm's `.cmd` shim for Claude Code, left out: `exe` and `args` are the program it would have run.
 * - `script`: any other `.cmd` or `.bat`, or cmd.exe itself. cmd.exe reads the whole command line and acts on characters
 *   such as `&` and `%` in an argument, so only text it cannot act on may go there (unsafeInScript). `file` is the
 *   script, where it was found.
 *
 * `cwd` is set only when the lookup had to choose the terminal's folder (ClaudeCommandEnv.chooseCwd). The terminal must
 * then start there, or VS Code could find another file than the one checked.
 */
export interface ClaudeCommand {
  kind: 'direct' | 'npm' | 'script';
  exe: string;
  args: string[];
  file?: string;
  cwd?: string;
}

export function claudeCommand(setting: string | undefined, env: ClaudeCommandEnv): ClaudeCommand {
  const [exe, ...args] = terminalCommandParts(setting, 'claude', env);
  if (env.platform !== 'win32') {
    return { kind: 'direct', exe, args };
  }
  let chosen: string | undefined;
  const look: ClaudeCommandEnv = { ...env, chooseCwd: () => (chosen ??= env.chooseCwd()) };
  const found = asTerminalFinds(exe, look);
  const program = found && shimProgram(found, look);
  const cwd = chosen === undefined ? {} : { cwd: chosen };
  if (program) {
    return { kind: 'npm', exe: program[0], args: [...program.slice(1), ...args], ...cwd };
  }
  const file = found ?? exe;
  return [exe, file, ...args].some(isCmdScript) ? { kind: 'script', exe, args, file, ...cwd } : { kind: 'direct', exe, args, ...cwd };
}

/** Whether a word of a command is cmd.exe, or a script it runs. Windows drops dots and spaces at a name's end. */
function isCmdScript(word: string): boolean {
  return /(^|[\\/])cmd(\.exe)?$|\.(cmd|bat)$/i.test(word.replace(/[. ]+$/, ''));
}

/**
 * The file VS Code's terminal starts for `name` on Windows (findExecutable in 1.151.1): in each PATH folder the name with
 * each PATHEXT ending, then the name as it is; last, the name in the terminal's folder. A relative PATH entry, an empty
 * one included, is read from that folder too: with no env.cwd, a folder is chosen when the first such entry is reached.
 * Undefined when there is none.
 */
function asTerminalFinds(name: string, env: ClaudeCommandEnv): string | undefined {
  const { join, isAbsolute, dirname } = path.win32;
  if (isAbsolute(name)) {
    return env.isFile(name) ? name : undefined;
  }
  let cwd = env.cwd;
  if (dirname(name) === '.') {
    const endings = [...(env.pathExt || '.COM;.EXE;.BAT;.CMD').split(';'), ''];
    for (const entry of env.pathEnv.split(';')) {
      const base = isAbsolute(entry) ? join(entry, name) : join((cwd ??= env.chooseCwd()), entry, name);
      const found = endings.map((e) => base + e).find((p) => env.isFile(p));
      if (found) {
        return found;
      }
    }
  }
  const here = cwd === undefined ? undefined : join(cwd, name);
  return here && env.isFile(here) ? here : undefined;
}

const SHIM_HEAD = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n';

/** The whole text npm (its cmd-shim package) writes for a program, or with `flags` for a script that node runs. */
function npmShimText(target: string, flags?: string): string {
  if (flags === undefined) {
    return `${SHIM_HEAD}"%dp0%\\${target}"   %*\r\n`;
  }
  return (
    `${SHIM_HEAD}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n` +
    `  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n` +
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ${flags} "%dp0%\\${target}" %*\r\n`
  );
}

/** The last line's node flags (undefined for a program) and target, for npmShimText to write the whole file again. */
const SHIM_LAST =
  /(?:"%_prog%" ((?:--[a-z][a-z-]*(?:=\d+)?(?: (?=--))?)*) )?"%dp0%\\(node_modules\\@anthropic-ai\\claude-code\\[^"%\r\n]+)" +%\*\r\n$/;

/**
 * The program npm's `.cmd` shim for Claude Code runs, with the arguments it puts first; or undefined when `file` is not
 * certainly one. The whole file must be what npm writes for a file of the `@anthropic-ai/claude-code` package, and that
 * file must be inside the shim's own folder once links and `..` are resolved. In older versions it is a script for node,
 * which the shim takes from its own folder, else from the PATH: only a node.exe counts.
 */
function shimProgram(file: string, env: ClaudeCommandEnv): string[] | undefined {
  const text = /\.cmd$/i.test(file) ? env.readText(file) : undefined;
  const last = text ? SHIM_LAST.exec(text) : null;
  if (!last || text !== npmShimText(last[2], last[1])) {
    return undefined;
  }
  const [, flags, target] = last;
  const dir = path.win32.dirname(file);
  const root = env.realPath(dir);
  const real = env.realPath(path.win32.join(dir, target));
  if (!root || !real || !env.isFile(real)) {
    return undefined;
  }
  const inside = path.win32.relative(root, real);
  if (inside.split('\\')[0] === '..' || path.win32.isAbsolute(inside)) {
    return undefined;
  }
  if (flags === undefined) {
    return /\.exe$/i.test(real) ? [real] : undefined;
  }
  const own = path.win32.join(dir, 'node.exe');
  const node = env.isFile(own) ? own : asTerminalFinds('node', env);
  return /\.[cm]?js$/i.test(real) && node && /\.exe$/i.test(node) ? [node, ...flags.split(' ').filter(Boolean), real] : undefined;
}

/**
 * `args` as one Windows command line, quoted by the rules a program's C runtime splits it by. VS Code fills in variables
 * such as `${env:X}` and `${/}` in a terminal's arguments after this, and a value can end the quotes it is put in. So no
 * `${` is left on the line: a quote goes on each side of the `$`, which the program drops again.
 */
export function windowsCommandLine(args: readonly string[]): string {
  return args
    .map((a) => {
      if (/^[^\s"]+$/.test(a) && !a.includes('${')) {
        return a;
      }
      const escaped = a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)\$\{/g, (_, slashes: string) => `${slashes}${slashes}"$"{`);
      return `"${escaped.replace(/(\\+)$/, '$1$1')}"`;
    })
    .join(' ');
}

/**
 * A word of the claudeCommand setting for a windowsCommandLine. Its variables are the user's own and still work.
 * `${env:NAME}` is filled in here as VS Code does it (nothing when unset), so its value is quoted with the rest. Any
 * other is left for VS Code with no quotes round it, where a value that ends with a backslash cannot undo the quotes of
 * what follows; one with a space is then split. Only a variable that is whole within the word counts.
 */
function settingWord(word: string, env: NodeJS.ProcessEnv): string {
  const parts = word.split(/(\$\{(?!env:[^{}])[^{}]*\})/);
  const own = (text: string) => windowsCommandLine([text.replace(/\$\{env:([^{}]+)\}/g, (_, name: string) => env[name] ?? '')]);
  return parts.map((part, i) => (i % 2 ? part : part || parts.length === 1 ? own(part) : '')).join('');
}

/**
 * Whether `arg` must be quoted here on Windows, since VS Code's terminal would split or change it. Two things happen to
 * an argument in an array, in this order (read in VS Code 1.151.1):
 * - VS Code fills in variables (`${…}`), so what is checked here is not yet what is quoted: any `${` counts.
 * - Its library, node-pty (argsToCommandLine), puts quotes round an argument with a space or tab, except when it already
 *   starts and ends with one.
 * The e2e scenario send-to-cli-message-in-quotes notices if either changes.
 */
function needsQuotingHere(arg: string): boolean {
  return arg.includes('${') || (arg.startsWith('"') && arg.endsWith('"') && /[ \t]/.test(arg));
}

/** The terminal options claudeShell gives. */
export interface ClaudeShell {
  shellPath: string;
  shellArgs: string[] | string;
  cwd?: string;
}

/**
 * What a terminal starts for `command` with `args` after its own. For npm's shim, and on Windows when VS Code would split
 * or change one of `args` (a message, or an agent's name from a repo, which could then add options), the command line is
 * quoted here and passed as a string. VS Code takes a string on Windows only, and there it too gets its variables filled
 * in first, so none may be left in `args` (windowsCommandLine); those in the setting's own words still work
 * (settingWord). For a script this is the last check on every start: its own path and each argument must be text cmd.exe
 * cannot act on, so one that a caller did not clear throws rather than runs. `cwd` is there only when the lookup chose
 * the folder, and then goes before the caller's own.
 */
export function claudeShell(
  command: ClaudeCommand,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): ClaudeShell {
  if (command.kind === 'script' && [...scriptPaths(command), ...args].some((a) => unsafeInScript(a) !== undefined)) {
    throw new Error('Claude Code was not started: its command line has a character the Windows command prompt could act on.');
  }
  const quoteHere = command.kind === 'npm' || (platform === 'win32' && args.some(needsQuotingHere));
  return {
    shellPath: command.exe,
    shellArgs: quoteHere ? [...command.args.map((w) => settingWord(w, env)), windowsCommandLine(args)].filter(Boolean).join(' ') : [...command.args, ...args],
    ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
  };
}

/** The paths a script's command line starts with: the script itself, and one the setting has cmd.exe run. */
function scriptPaths(command: ClaudeCommand): string[] {
  return [command.file ?? command.exe, ...command.args.filter(isCmdScript)];
}

/** What cmd.exe acts on in any argument: all but what one of the Copilot CLI allowlists has. */
const actsInQuotes = (ch: string) => unsafeShellPath(ch, true) !== undefined && copilotMessageNeedsFile(ch);
/** What it also acts on outside quotes: it splits at `, ; =`, and a `)` ends an `IF ( … )` block, so an `else` can follow. */
const ACTS_BARE = /[(),;=]/;

/**
 * The first character of `arg`, one whole argument, that cmd.exe could act on in a script's command line, or undefined.
 * VS Code puts quotes only around an argument with a space (one with a tab is refused here), so any other is held to more.
 */
export function unsafeInScript(arg: string): string | undefined {
  const bare = !arg.includes(' ');
  return [...arg].find((ch) => actsInQuotes(ch) || (bare && ACTS_BARE.test(ch)));
}

/** Whether `message` must go in a file for this start: only a script's command line cannot carry every message. */
export function scriptMessageNeedsFile(command: ClaudeCommand, message: string): boolean {
  return command.kind === 'script' && (copilotMessageNeedsFile(message) || unsafeInScript(message) !== undefined);
}

/** A session name for a script's command line: a space for each character unsafeInScript finds, and not too long. */
export function scriptSafeName(name: string): string {
  const spaced = (text: string, unsafe: (ch: string) => boolean) => [...text].map((ch) => (unsafe(ch) ? ' ' : ch)).join('').replace(/ +/g, ' ').trim();
  const safe = [...spaced(name.normalize('NFC'), actsInQuotes)].slice(0, SESSION_NAME_MAX).join('').trimEnd();
  // One left with no space gets no quotes.
  return (unsafeInScript(safe) === undefined ? safe : spaced(safe, (ch) => ACTS_BARE.test(ch))) || 'Session';
}

/** What a start puts on Claude Code's command line, as far as it is known before anything is made, ended or written. */
export interface ClaudeStart {
  agent?: string;
  model?: string;
  effort?: string;
  /** The first message goes in a file (scriptMessageNeedsFile), so the temporary folder's path is on the line. */
  messageFile?: boolean;
  /** The folder of the `--settings` file, for a worker. */
  settingsDir?: string;
}

/**
 * Why Claude Code cannot start with `start` through a script, or undefined when it can. A message has a file to go in, and
 * a name can lose a character, but an agent, a model or a path has to arrive as it is.
 */
export function claudeStartRefusal(command: ClaudeCommand, start: ClaudeStart, tempDir: string): string | undefined {
  if (command.kind !== 'script') {
    return undefined;
  }
  const file = command.file ?? command.exe;
  const parts: Array<[string, string | undefined]> = [
    ...scriptPaths(command).map((p): [string, string] => ["the script's path", p]),
    ['the agent name', start.agent],
    ['the model name', start.model],
    ['the effort level', start.effort],
    ["the path of SessionsAI's storage folder", start.settingsDir],
    ['the path of the temporary folder', start.messageFile ? tempDir : undefined],
  ];
  for (const [what, value] of parts) {
    const ch = value === undefined ? undefined : unsafeInScript(value);
    if (ch !== undefined) {
      return (
        `Claude Code was not started. It runs through a script here (${file}), and ${what}, "${value}", has ${shownCharacter(ch)}, ` +
        `which the Windows command prompt could act on. To start it, set claudeSessions.claudeCommand to the full path of claude.exe.`
      );
    }
  }
  return undefined;
}
