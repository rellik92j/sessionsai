import * as path from 'path';
import { isCommandLike } from './agents';
import { ACTS_BARE, actsInOtherScript, characterNeedsFile, copilotMessageNeedsFile, oneWordName, SESSION_NAME_MAX, shownCharacter, unsafeShellPath } from './copilotChat';
import { commandPathFolders, scriptPathFolders } from './programs';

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
 * ("copilot") is looked up on the PATH as `.exe`, then as an npm `.cmd` or `.bat` shim, folder by folder (commandPathFolders),
 * and given as the full path; one found nowhere is left as it is, for the terminal to look for and report.
 */
export function terminalCommandParts(setting: string | undefined, base: string, env: CommandEnv, resolve = false): string[] {
  const command = (setting || base).trim() || base;
  if (/[\\/]/.test(command) && env.isFile(command)) {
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
  for (const dir of commandPathFolders(env.pathEnv, true)) {
    for (const ext of ['.exe', '.cmd', '.bat']) {
      const p = path.win32.join(dir, name + ext);
      if (env.isFile(p)) {
        return p;
      }
    }
  }
  return undefined;
}

// ---------- a CLI in a terminal, through npm's shim or another script (SA-532) ----------

/** What it takes to read a shim as well (shimProgram). */
export interface ShimEnv extends CommandEnv {
  /** The PATHEXT variable. */
  pathExt?: string;
  /** A file's text, or undefined when it cannot be read. */
  readText: (p: string) => string | undefined;
  /** A path with links and `..` resolved, or undefined when it does not exist. */
  realPath: (p: string) => string | undefined;
}

/** The npm packages whose shim is left out (shimProgram). */
export const NPM_PACKAGES = { claude: '@anthropic-ai/claude-code', copilot: '@github/copilot' } as const;

/**
 * What a script gets in its environment on Windows. cmd.exe then looks for the programs a script names on the PATH, as
 * PowerShell does, so they are the same ones whichever folder it works in. The script passes it on to what it starts.
 */
export const SCRIPT_ENV: Readonly<Record<string, string>> = { NoDefaultCurrentDirectoryInExePath: '1' };

/** What claudeCommand looks at. */
export interface ClaudeCommandEnv extends ShimEnv {
  /** The folder the terminal is started in, or undefined when the session's is gone: a relative PATH entry starts there. */
  cwd?: string;
  /** A folder to start the terminal in instead, asked for only when a relative PATH entry has to be read without `cwd`. */
  chooseCwd: () => string;
  /** The environment variables, for `${env:NAME}` in the setting. */
  env: NodeJS.ProcessEnv;
  /** The window's folders, in order, for `${workspaceFolder}` in the setting; `path` only for one on disk (`file:`). */
  folders: ReadonlyArray<{ name: string; path?: string }>;
  /**
   * The terminal gets another PATH than `pathEnv` (terminal.integrated.env). npm's shim then runs as a script, since it
   * looks for node there.
   */
  otherPath?: boolean;
}

/**
 * How the claudeCommand setting starts Claude Code, or copilotCommand Copilot CLI, as a terminal's own process.
 * - `direct`: a program that takes its arguments as they are, and everything off Windows.
 * - `npm`: npm's `.cmd` shim for the tool, left out: `exe` and `args` are the program it would have run.
 * - `script`: any other `.cmd` or `.bat`, or cmd.exe itself. cmd.exe reads the whole command line and acts on characters
 *   such as `&` and `%` in an argument, so only text it cannot act on may go there (unsafeInScript). `file` is the
 *   script, where it was found.
 *
 * `cwd` is set only when the lookup had to choose the terminal's folder (ClaudeCommandEnv.chooseCwd). The terminal must
 * then start there, or VS Code could find another file than the one checked.
 *
 * `other` is set for a `script` that is not certain to pass its arguments on as they are (passesArgumentsOn): it may put
 * quotes of its own round them, so less goes on its line (actsInOtherScript, SA-565).
 *
 * `filled` and `unfilled` are for a line quoted here (claudeShell), and there on Windows only, when the setting's words
 * after the first have a `${`: `filled` is `args` with VS Code's variables filled in, or `unfilled` the first variable
 * whose value is not certain here, with which no line can be quoted. `several` is set when naming the folder would make it
 * certain: a folder variable with no name, and several folders open.
 *
 * `unsure` is set for a `direct` one whose program has a variable VS Code fills in with a value that is not certain here.
 * It may be a script, so it gets SCRIPT_ENV too.
 *
 * `filledIn` is set for a `script` whose own path came from such a variable, with a value that is certain. It starts
 * wherever it can: `acts` is what is in the path when Windows would run something else (actsInScriptPath). A path the
 * setting has as it is, is held to more (unsafeInScript).
 */
export interface ClaudeCommand {
  kind: 'direct' | 'npm' | 'script';
  exe: string;
  args: string[];
  file?: string;
  other?: true;
  cwd?: string;
  filled?: string[];
  unfilled?: { variable: string; several?: true };
  unsure?: true;
  filledIn?: { acts?: string };
}

export const claudeCommand = (setting: string | undefined, env: ClaudeCommandEnv): ClaudeCommand => toolCommand('claude', setting, env);

/** The same for the copilotCommand setting. A bare name is looked up here first (terminalCommandParts). */
export const copilotCommand = (setting: string | undefined, env: ClaudeCommandEnv): ClaudeCommand => toolCommand('copilot', setting, env);

function toolCommand(tool: 'claude' | 'copilot', setting: string | undefined, env: ClaudeCommandEnv): ClaudeCommand {
  const [exe, ...args] = terminalCommandParts(setting, tool, env, tool === 'copilot');
  if (env.platform !== 'win32') {
    return { kind: 'direct', exe, args };
  }
  let chosen: string | undefined;
  const look: ClaudeCommandEnv = { ...env, chooseCwd: () => (chosen ??= env.chooseCwd()) };
  // VS Code fills in variables in the program's own word too: `${env:ComSpec} /c copilot`. It goes on with a variable
  // inside a value, which is not done here.
  const variable = exe.includes('${');
  const filled = variable ? fillWord(exe, env) : exe;
  const unsure = typeof filled !== 'string' || filled.includes('${');
  const start = unsure ? exe : filled;
  const found = asTerminalFinds(start, look);
  // A line for the program itself is quoted here (claudeShell). Words that can't be filled in, or that have quotes of their
  // own, would not go on it as VS Code puts them there, so after a variable the shim runs as the script it is.
  const asWritten = tool === 'claude' && variable && !keptWhole(args, env);
  const program = found && !env.otherPath && !asWritten && shimProgram(found, env, NPM_PACKAGES[tool]);
  const cwd = chosen === undefined ? {} : { cwd: chosen };
  if (program) {
    return { kind: 'npm', exe: program[0], args: [...program.slice(1), ...args], ...cwd, ...fillWords(args, env, program.slice(1)) };
  }
  const file = found ?? start;
  if (![start, file, ...args].some(isCmdScript)) {
    return { kind: 'direct', exe, args, ...cwd, ...fillWords(args, env), ...(unsure ? { unsure } : {}) };
  }
  const known = found !== undefined && passesArgumentsOn(found, env) && startsTheTool(start, args, tool);
  const acts = variable && !unsure ? actsInScriptPath(file, () => env.readText(file)) : undefined;
  const filledIn = variable && !unsure ? { filledIn: acts === undefined ? {} : { acts } } : {};
  return { kind: 'script', exe: start, args, file, ...(known ? {} : { other: true }), ...cwd, ...filledIn };
}

/** Whether a line quoted here has each of the setting's `words` as VS Code would give it: filled in to the end, and with no quote. */
function keptWhole(words: readonly string[], env: ClaudeCommandEnv): boolean {
  const { filled = words, unfilled } = fillWords(words, env);
  return unfilled === undefined && !filled.some((w) => /"|\$\{/.test(w));
}

/**
 * What cmd.exe acts on in a script's own path when it has no space, so no quotes: it goes on with what is before or after
 * it. Other white space than a space counts, and so do two characters that JavaScript doesn't take for it.
 */
const ACTS_IN_BARE_PATH = /[&^(,;=\u0085\u180e]|(?![ \ufeff])\s/;

/**
 * What makes Windows run something else than the script `file` when it is started by that path, or undefined. Each of
 * these was tried with npm's, pnpm's, Volta's and hand-written scripts, through VS Code's terminal library: any other
 * character that a file's name can have starts the script.
 * - What cmd.exe acts on in a path with no quotes round it (ACTS_IN_BARE_PATH).
 * - Two `%` with something between them: cmd.exe fills in a variable by that name, in quotes too.
 * - An `&` or `^` in quotes, when the script's `text` has its own path outside quotes, as npm's does
 *   (`SET dp0=%~dp0`), or can't be read.
 */
export function actsInScriptPath(file: string, text: () => string | undefined): string | undefined {
  const bare = file.includes(' ') ? undefined : ACTS_IN_BARE_PATH.exec(file)?.[0];
  if (bare !== undefined || /%[^%]+%/.test(file)) {
    return bare ?? '%';
  }
  const quoted = /[&^]/.exec(file)?.[0];
  // `%~n0` is only the name.
  const own = /[&^]/.test(path.win32.basename(file)) ? /%~[a-z]*0/i : /%~(?![nx]+0)[a-z]*0/i;
  return quoted !== undefined && own.test(text()?.replace(/"[^"\r\n]*"?/g, '') ?? '%~0') ? quoted : undefined;
}

/** claudeCommand's `filled` or `unfilled` for the setting's `words`, after `lead`, which has none of its own to fill in. */
function fillWords(words: readonly string[], env: ClaudeCommandEnv, lead: readonly string[] = []): Pick<ClaudeCommand, 'filled' | 'unfilled'> {
  if (!words.some((w) => w.includes('${'))) {
    return {};
  }
  const filled = [...lead];
  for (const word of words) {
    const got = fillWord(word, env);
    if (typeof got !== 'string') {
      return got;
    }
    filled.push(got);
  }
  return { filled };
}

/**
 * One word of the setting with its variables filled in as VS Code does it for an argument in an array on Windows (read in
 * 1.151.1), or the first one whose value is not certain here. A variable runs from `${` to the `}` that closes it, with
 * braces in pairs. When VS Code has an error for one, it leaves the whole word as it was written. A value is taken as it
 * is. VS Code goes on with a `${` in it, so for the program's own word that is not certain (toolCommand).
 */
function fillWord(word: string, env: ClaudeCommandEnv): string | Required<Pick<ClaudeCommand, 'unfilled'>> {
  let text = '';
  let unfilled: ClaudeCommand['unfilled'];
  for (let at = 0; at < word.length; ) {
    const end = variableEnd(word, at);
    if (end === undefined) {
      text += word[at++];
      continue;
    }
    const value = variableValue(word.slice(at + 2, end - 1), env);
    if (value === null) {
      return word;
    }
    if (value === undefined) {
      const variable = word.slice(at, end);
      unfilled ??= { variable, ...(env.folders.length > 1 && FOLDER_UNNAMED.test(variable) ? { several: true } : {}) };
    }
    text += value ?? '';
    at = end;
  }
  return unfilled === undefined ? text : { unfilled };
}

/** A variable for the window's folder that does not say which one. */
const FOLDER_UNNAMED = /^\$\{(?:workspaceFolder|workspaceRoot|cwd|workspaceFolderBasename|workspaceRootFolderName):?\}$/;

/** Where the variable that starts at `at` ends, or undefined when none does. */
function variableEnd(word: string, at: number): number | undefined {
  if (!word.startsWith('${', at)) {
    return undefined;
  }
  let open = 0;
  for (let i = at + 1; i < word.length; i++) {
    open += word[i] === '{' ? 1 : word[i] === '}' ? -1 : 0;
    if (open === 0) {
      return i + 1;
    }
  }
  return undefined;
}

/**
 * The value VS Code gives the variable `inner` (`name` or `name:argument`) in a terminal's arguments on Windows; null when
 * it has an error for it, and undefined when its value is not certain here.
 * - The folder is the window's only one. With several, VS Code takes the one of the file it had open last, which an
 *   extension cannot see, unless the variable names it. With none, or one not on disk, it is an error (`${cwd}` is then
 *   VS Code's own folder).
 * - `${userHome}` is always an error in a terminal.
 */
function variableValue(inner: string, env: ClaudeCommandEnv): string | null | undefined {
  if (inner.includes('${')) {
    return undefined;
  }
  const colon = inner === ':' ? -1 : inner.indexOf(':');
  const name = colon < 0 ? inner : inner.slice(0, colon);
  const arg = colon < 0 ? '' : inner.slice(colon + 1);
  switch (name) {
    case 'env': {
      const value: unknown = env.env[arg];
      return !arg ? null : typeof value === 'string' ? value : '';
    }
    case 'userHome':
      return null;
    case '/':
    case 'pathSeparator':
      return '\\';
    case ':':
    case 'pathListSeparator':
      return ';';
    case 'workspaceFolder':
    case 'workspaceRoot':
    case 'cwd':
    case 'workspaceFolderBasename':
    case 'workspaceRootFolderName': {
      if (!arg && (env.folders.length > 1 || (name === 'cwd' && env.folders[0]?.path === undefined))) {
        return undefined;
      }
      const folder = arg ? env.folders.filter((f) => f.name === arg).pop() : env.folders[0];
      if (folder?.path === undefined) {
        return arg && folder ? undefined : null;
      }
      return name.endsWith('ame') ? path.win32.basename(folder.path) : folder.path.replace(/^[a-z]:/, (d) => d.toUpperCase());
    }
    default:
      return undefined;
  }
}

/** Whether a word of a command is cmd.exe, or a script it runs. Windows drops dots and spaces at a name's end. */
function isCmdScript(word: string): boolean {
  return /(^|[\\/])cmd(\.exe)?$|\.(cmd|bat)$/i.test(word.replace(/[. ]+$/, ''));
}

/** What goes after a bare name on Windows, in order: each PATHEXT ending, then nothing. */
const endings = (env: ShimEnv) => [...(env.pathExt || '.COM;.EXE;.BAT;.CMD').split(';'), ''];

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
    for (const entry of env.pathEnv.split(';')) {
      const base = isAbsolute(entry) ? join(entry, name) : join((cwd ??= env.chooseCwd()), entry, name);
      const found = endings(env).map((e) => base + e).find((p) => env.isFile(p));
      if (found) {
        return found;
      }
    }
  }
  const here = cwd === undefined ? undefined : join(cwd, name);
  return here && env.isFile(here) ? here : undefined;
}

const SHIM_HEAD = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n';

/**
 * The whole texts npm (its cmd-shim package) writes for a program, or with `flags` for a script that node runs: for that,
 * npm 7 to 11 take .JS out of PATHEXT in the block, and npm 12 on the last line.
 */
function npmShimTexts(target: string, flags?: string): string[] {
  if (flags === undefined) {
    return [`${SHIM_HEAD}"%dp0%\\${target}"   %*\r\n`];
  }
  const pathExt = 'set PATHEXT=%PATHEXT:;.JS;=;%';
  const text = (inBlock: string, onLastLine: string) =>
    `${SHIM_HEAD}\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n${inBlock})\r\n\r\n` +
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${onLastLine}"%_prog%" ${flags} "%dp0%\\${target}" %*\r\n`;
  return [text(`  ${pathExt.replace('set', 'SET')}\r\n`, ''), text('', `${pathExt} & `)];
}

/** The last line's node flags (undefined for a program) and target, for npmShimTexts to write the whole file again. */
const SHIM_LAST = /(?:"%_prog%" ((?:--[a-z][a-z-]*(?:=\d+)?(?: (?=--))?)*) )?"%dp0%\\(node_modules\\[^"%\r\n]+)" +%\*\r\n$/;

/**
 * The program npm's `.cmd` shim for `pkg` runs, with the arguments it puts first; or undefined when `file` is not
 * certainly one. The whole file must be what npm writes for a file of that package, and that file must be inside the
 * shim's own folder once links and `..` are resolved. For Copilot CLI, and in older versions of Claude Code, it is a script
 * for node, which the shim takes from its own folder, else from the PATH (scriptPathFolders): only a node.exe counts.
 */
export function shimProgram(file: string, env: ShimEnv, pkg: string): string[] | undefined {
  const text = /\.cmd$/i.test(file) ? env.readText(file) : undefined;
  const last = text ? SHIM_LAST.exec(text) : null;
  if (!text || !last || !npmShimTexts(last[2], last[1]).includes(text) || !last[2].startsWith(`node_modules\\${pkg.replace('/', '\\')}\\`)) {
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
  const onPath = () => scriptPathFolders(env.pathEnv).flatMap((d) => endings(env).map((e) => path.win32.join(d, 'node' + e)));
  const node = env.isFile(own) ? own : onPath().find((p) => env.isFile(p));
  return /\.[cm]?js$/i.test(real) && node && /\.exe$/i.test(node) ? [node, ...flags.split(' ').filter(Boolean), real] : undefined;
}

// ---------- Which other scripts pass their arguments on as they are (SA-565) ----------

/** A quoted path in a line npm's or pnpm's script writer makes: no `%`, but for the variables they use there. */
const SHIM_PATH = String.raw`"(?:[^"%\r\n]|%dp0%|%~dp0|%NODE_PATH%|%PATH%|%%)*"`;
const SHIM_NODE = String.raw`${SHIM_PATH.slice(0, -1)}\\node\.exe"`;
/** A shell, by its file's name without `.exe`. It reads what it is given as commands, however that is quoted. */
const SHELL_NAME = String.raw`(?:cmd|wsl|powershell(?:_ise)?|[\w.-]*sh)`;
const SHIM_EXE = String.raw`(?!"(?:[^"]*(?:[\\/%:]|%~dp0))?${SHELL_NAME}\.exe")${SHIM_PATH.slice(0, -1)}\.exe"`;
const SHIM_PATHEXT = String.raw`set PATHEXT=%PATHEXT:;\.JS;=;%`;
const unquoted = (quoted: string) => quoted.slice(1, -1);

/**
 * Each line, without its indent, that npm's script writer (cmd-shim 2 to 9) or pnpm's (`@zkochan/cmd-shim` 5 to 9 and
 * `@pnpm/bins.cmd-shim`) puts in a `.cmd`. The one with `%*` has it last, after a space and outside quotes, and starts one of
 * two things:
 * - A file, with `node` or a `node.exe`. No other program counts there: Windows PowerShell 5.1 reads
 *   `powershell.exe "x.ps1" %*` as a command to run, and so also what is in the arguments. `node` is taken to be node.exe,
 *   as npm and pnpm take it.
 * - An `.exe` that is not a shell (SHELL_NAME). One that has a shell under another name is not seen.
 */
const SHIM_LINES = [
  '',
  'echo off',
  'goto start',
  ':start',
  ':find_dp0',
  'set dp0=%~dp0',
  'exit /b(?: %errorlevel%)?',
  'setlocal',
  'endlocal',
  'call :find_dp0',
  String.raw`if exist ${SHIM_PATH} \(`,
  String.raw`if not defined NODE_PATH \(`,
  String.raw`\) else \(`,
  String.raw`\)`,
  `set "_prog=(?:node|${unquoted(SHIM_NODE)})"`,
  `set "(?:NODE_PATH|PATH)=${unquoted(SHIM_PATH)}"`,
  SHIM_PATHEXT,
  String.raw`(?:endlocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & (?:${SHIM_PATHEXT} & )?)?` +
    String.raw`@?(?:(?:node|"%_prog%"|${SHIM_NODE}) +(?:--[a-z][a-z-]*(?:=\d+)? +)*${SHIM_PATH}|${SHIM_EXE}) +%\*`,
  // What pnpm's has round it for a path that is not ASCII.
  'set "_PNPM_CODEPAGE="',
  String.raw`for /f "tokens=2 delims=:" %%a in \('"%SystemRoot%\\System32\\mode\.com" con cp'\) do @set "_PNPM_CODEPAGE=%%a"`,
  String.raw`(?:if defined _PNPM_CODEPAGE @)?"%SystemRoot%\\System32\\mode\.com" con cp select=(?:65001|%_PNPM_CODEPAGE: =%) >NUL`,
  'set "ERRORLEVEL="',
  'set "_PNPM_EXIT_CODE=%ERRORLEVEL%"',
  'exit /b %_PNPM_EXIT_CODE%',
];
const SHIM_LINE = new RegExp(`^@?(?:${SHIM_LINES.join('|')})$`, 'i');

/**
 * Whether `file` is a `.cmd` or `.bat` that gives node, or a program that is not a shell, the arguments as they came. Every
 * line of it must be one npm's or pnpm's script writer makes (SHIM_LINES), so one written by hand counts only when it has
 * nothing else, and one that cannot be read does not. One that hands `%*` to PowerShell or another shell doesn't count,
 * wherever its quotes are. A line a later npm or pnpm writes has to be added here before its script counts; until then only
 * less goes on its command line.
 */
export function passesArgumentsOn(file: string, env: Pick<ClaudeCommandEnv, 'readText'>): boolean {
  const text = /\.(?:cmd|bat)$/i.test(file) ? env.readText(file) : undefined;
  return !!text && text.includes('%*') && text.split(/\r?\n/).every((line) => SHIM_LINE.test(line.replace(/^[ \t]+|[ \t]+$/g, '')));
}

/** A command's program that is a shell, by name or path. */
const SHELL_PROGRAM = new RegExp(String.raw`(?:^|[\\/])${SHELL_NAME}(?:\.exe)?$`, 'i');

/**
 * Whether `program` followed by `words`, from a command setting, starts `tool` (`claude`, `copilot`) itself, rather than a
 * program or shell that starts it (`npx claude`, `pnpm dlx claude`, `cmd /c claude`), maybe through a script not seen
 * here. A shell never counts, not even with a `.js` file: Windows PowerShell 5.1 reads that as a command to run, with all
 * that follows. Only options may follow the program, or a `.js` file it runs; they may have values when the program is
 * named after the tool or runs such a file.
 */
function startsTheTool(program: string, words: readonly string[], tool: string): boolean {
  if (SHELL_PROGRAM.test(program) || words.some(isCmdScript)) {
    return false;
  }
  const runsFile = words.length > 0 && /\.[cm]?js$/i.test(words[0]);
  const valuesToo = runsFile || path.win32.basename(program).toLowerCase().includes(tool);
  return words.slice(runsFile ? 1 : 0).every((word, i) => word.startsWith('-') || (valuesToo && i > 0));
}

/** One word of a typed command: plain characters, or text in quotes with nothing in it that a shell expands. */
const TYPED_WORD = String.raw`(?:[\p{L}\p{M}\p{N}.\-_:/\\+@~=,]|"[^"$%!${'`'}\r\n]*"|'[^'\r\n]*')+`;
/** A typed command that is one program, by name or path, and words. */
const TYPED_COMMAND = new RegExp(String.raw`^(?:&[ \t]*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'(){}]+))((?:[ \t]+${TYPED_WORD})*)$`, 'u');

/**
 * Whether a line that starts with a command setting (claudeCommand, copilotCommand) and is typed into a terminal in
 * env.cwd may reach a script that is not certain to pass its arguments on as they are (SA-565). Never off Windows.
 *
 * The shell picks the file, and each shell picks another: PowerShell a `.ps1` before a `.cmd`, Git Bash one with no
 * ending, cmd.exe the first of PATHEXT, and one in the folder first. So their order is not guessed. The setting must be
 * one program that starts the tool (startsTheTool). A program file, or a script that passes its arguments on
 * (passesArgumentsOn), must be found by that name on the PATH or in the folder, and so must every `.cmd` and `.bat` found
 * there. That also covers a program that starts a `.cmd` by itself, as the `copilot.exe` that VS Code adds to a terminal's
 * PATH does.
 *
 * Not seen, when a good file is found as well: a script that only the terminal's shell knows (an alias, a function, a
 * folder that its profile, VS Code's terminal settings or another extension adds to the PATH), and a `.ps1` or shell script
 * that starts a `.cmd`. The user has accepted that limit.
 */
export function typedThroughOtherScript(setting: string | undefined, tool: string, env: ClaudeCommandEnv): boolean {
  if (env.platform !== 'win32') {
    return false;
  }
  const { isAbsolute, join } = path.win32;
  const command = (setting || tool).trim() || tool;
  // A path that exists is kept whole, as terminalCommandParts does.
  const whole = isAbsolute(command) && env.isFile(command);
  const typed = whole ? null : TYPED_COMMAND.exec(command);
  const program = whole ? command : (typed?.[1] ?? typed?.[2] ?? typed?.[3]);
  if (program === undefined || unsafeShellPath(program, true) !== undefined) {
    return true;
  }
  const words = (typed?.[4].match(new RegExp(TYPED_WORD, 'gu')) ?? []).map((w) => w.replace(/["']/g, ''));
  if (!startsTheTool(program, words, tool)) {
    return true;
  }
  let bases = [program];
  if (!isAbsolute(program)) {
    const cwd = env.cwd ?? env.chooseCwd();
    const entries = /[\\/]/.test(program) ? [] : env.pathEnv.split(';').map((d) => d.trim().replace(/^"(.*)"$/, '$1'));
    bases = ['', ...entries].map((dir) => (isAbsolute(dir) ? join(dir, program) : join(cwd, dir, program)));
  }
  const programs = (env.pathExt || '.COM;.EXE').split(';').filter((ending) => /^\.(?:com|exe)$/i.test(ending));
  const found = bases
    .flatMap((base) => ['', ...programs, '.cmd', '.bat'].map((ending) => base + ending))
    .filter((p) => /\.(?:com|exe|cmd|bat)$/i.test(p) && env.isFile(p));
  return !found.length || found.some((p) => isCmdScript(p) && !passesArgumentsOn(p, env));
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

/**
 * Why a start whose line must be quoted here cannot have this variable in the setting (ClaudeCommand.unfilled), and what
 * to write instead. The setting is split at spaces, quotes or not, so a value that may have one goes in `${env:NAME}`.
 */
function unfilledRefusal({ variable, several }: NonNullable<ClaudeCommand['unfilled']>): string {
  return (
    `Claude Code was not started. The claudeSessions.claudeCommand setting has ${variable}. ` +
    "SessionsAI has to fill it in itself for this start, and can't tell what VS Code would put there. " +
    (several ? `Several folders are open, so name the one you mean: ${variable.replace(/:?\}$/, ':name}')}. If its name has a space, put` : 'Put') +
    ' the value in an environment variable, write ${env:NAME} in the setting instead, and restart VS Code.'
  );
}

/** The terminal options claudeShell gives. */
export interface ClaudeShell {
  shellPath: string;
  shellArgs: string[] | string;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
}

/** What goes with a terminal for `command` besides its line: the environment for a script, and the folder the lookup chose. */
const shellExtras = (command: ClaudeCommand): Pick<ClaudeShell, 'cwd' | 'env'> => ({
  ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
  ...(command.kind === 'script' || command.unsure ? { env: SCRIPT_ENV } : {}),
});

/**
 * What a terminal starts for Copilot CLI with `args` after the command's own. Each of `args` is a session id, a model or a
 * path that is safe in a script (copilotTerminalArgs, unsafeShellPath), so VS Code quotes the line here, and fills in the
 * variables of the setting's words.
 */
export function copilotShell(command: ClaudeCommand, args: readonly string[]): ClaudeShell {
  return { shellPath: command.exe, shellArgs: [...command.args, ...args], ...shellExtras(command) };
}

/**
 * What a terminal starts for `command` with `args` after its own. For npm's shim, and on Windows when VS Code would split
 * or change one of `args` (a message, or an agent's name from a repo, which could then add options), the command line is
 * quoted here and passed as a string. VS Code takes a string on Windows only, and there too it fills in variables first.
 * A value it puts in can end the quotes round it and undo those of everything after it, so none is left for it on the
 * line, not even one in the setting's own words: those are filled in before the quoting (ClaudeCommand.filled).
 * This is also the last check on every start, and one that a caller did not clear (claudeStartRefusal) throws rather than
 * runs: a line quoted here with a variable that could not be filled in, and for a script, a path of its own or an
 * argument that has text cmd.exe could act on (for one marked `other`, also outside its quotes). `cwd` is there only when
 * the lookup chose the folder, and then goes before the caller's own. `env` is there only for a script (SCRIPT_ENV).
 */
export function claudeShell(command: ClaudeCommand, args: readonly string[], platform: NodeJS.Platform = process.platform): ClaudeShell {
  // What an argument is can't be told here, and fixed text has spaces, so each is held to what a path is.
  const held = command.other && 'path';
  const unsafe = () => refusedScriptPath(command) !== undefined || args.some((a) => unsafeInScript(a, held) !== undefined);
  if (command.kind === 'script' && unsafe()) {
    throw new Error('Claude Code was not started: its command line has a character the Windows command prompt could act on.');
  }
  const quoteHere = command.kind === 'npm' || (platform === 'win32' && args.some(needsQuotingHere));
  if (quoteHere && command.unfilled !== undefined) {
    throw new Error(unfilledRefusal(command.unfilled));
  }
  return {
    shellPath: command.exe,
    shellArgs: quoteHere ? windowsCommandLine([...(command.filled ?? command.args), ...args]) : [...command.args, ...args],
    ...shellExtras(command),
  };
}

/**
 * Why `p`, the path of a file a start can do without (a worker's settings, SA-604), can't be on `command`'s line, as the
 * end of a sentence; undefined when it can. By the rules claudeShell throws by.
 */
export function pathRefusal(command: ClaudeCommand, p: string): string | undefined {
  if (command.kind !== 'script') {
    return command.unfilled !== undefined && needsQuotingHere(p) ? `the folder of its file, ${path.dirname(p)}, can't be on a command line with ${command.unfilled.variable} in the claudeCommand setting` : undefined;
  }
  const ch = unsafeInScript(p, command.other && 'path');
  return ch === undefined ? undefined : `the folder of its file, ${path.dirname(p)}, has ${shownCharacter(ch)}, which the Windows command prompt could act on`;
}

/**
 * The first path a script's command line can't start with, and what cmd.exe could act on in it: the script itself, and one
 * the setting has cmd.exe run.
 */
function refusedScriptPath(command: ClaudeCommand): [path: string, acts: string] | undefined {
  const own = command.file ?? command.exe;
  const acts = [own, ...command.args.filter(isCmdScript)].map((p, i): [string, string | undefined] => [p, i === 0 && command.filledIn ? command.filledIn.acts : unsafeInScript(p)]);
  return acts.find((found): found is [string, string] => found[1] !== undefined);
}

/** What cmd.exe acts on in any argument, in quotes or not: all but what one of the Copilot CLI allowlists has. */
const actsInQuotes = (ch: string) => unsafeShellPath(ch, true) !== undefined && characterNeedsFile(ch);

/**
 * The first character of `arg`, one whole argument, that cmd.exe could act on in a script's command line, or undefined.
 * VS Code puts quotes only around an argument with a space (one with a tab is refused here), so any other is held to more
 * (ACTS_BARE). This holds for a script that passes `%*` on as it is. One that puts its own quotes round `%*` or `%1` can
 * leave an argument with a space outside them, so for a command marked `other`, `held` says what the argument is and it is
 * held to actsInOtherScript as well (SA-565). What is given back is then a character or a word.
 */
export function unsafeInScript(arg: string, held?: 'word' | 'path'): string | undefined {
  const bare = !arg.includes(' ');
  return [...arg].find((ch) => actsInQuotes(ch) || (bare && ACTS_BARE.test(ch))) ?? (held && actsInOtherScript(arg, held));
}

/**
 * Whether `message` must go in a file for this start: only a script's command line cannot carry every message. For a
 * script marked `other`, a message with a space does, since it could act there (SA-565), and so does each one that
 * claudeResumeArgs would not put on the line as it is:
 * - One that could be a command's name gets a space after it, so that Claude Code doesn't run the command (SA-586).
 * - One that starts with `-` gets a `--` before it. That is for Claude Code, but such a script may look at the text itself
 *   and act on a `--continue`, or add options that `--` would switch off (SA-553).
 *
 * The text that names the file is several words and must not start with `-`. Some of these scripts can't take it (SA-599),
 * so any other message, such as `2` or `ok.`, stays on the line.
 */
export function scriptMessageNeedsFile(command: ClaudeCommand, message: string): boolean {
  if (command.kind !== 'script') {
    return false;
  }
  if (command.other && (message.startsWith('-') || isCommandLike(message))) {
    return true;
  }
  return copilotMessageNeedsFile(message, true, command.other) || unsafeInScript(message) !== undefined;
}

/**
 * A session name for a script's command line: a space for each character unsafeInScript finds, and not too long. With
 * `other` (ClaudeCommand.other), one word: `SA-1-Drag-a-card`.
 */
export function scriptSafeName(name: string, other = false): string {
  const spaced = (text: string, unsafe: (ch: string) => boolean) => [...text].map((ch) => (unsafe(ch) ? ' ' : ch)).join('').replace(/ +/g, ' ').trim();
  const safe = [...spaced(name.normalize('NFC'), actsInQuotes)].slice(0, SESSION_NAME_MAX).join('').trimEnd();
  if (other) {
    return oneWordName(safe);
  }
  // One left with no space gets no quotes.
  return (unsafeInScript(safe) === undefined ? safe : spaced(safe, (ch) => ACTS_BARE.test(ch))) || 'Session';
}

/** What a start puts on Claude Code's command line, as far as it is known before anything is made, ended or written. */
export interface ClaudeStart {
  agent?: string;
  model?: string;
  effort?: string;
  /** The session's name, and the first message; for a script they are made safe instead (scriptSafeName, messageFile). */
  name?: string;
  message?: string;
  /** The first message goes in a file (scriptMessageNeedsFile), so the temporary folder's path is on the line. */
  messageFile?: boolean;
  /** The folder of the `--settings` file, for a worker. */
  settingsDir?: string;
  /** The folder of the `--mcp-config` file, when the start may get the agent vault server. A script then goes without it. */
  mcpConfigDir?: string;
}

/**
 * Why Claude Code cannot start with `start`, or undefined when it can. Through a script a message has a file to go in, and
 * a name can lose a character, but an agent, a model or a path has to arrive as it is. A script marked `other` gets no
 * agent or model with a space, and fewer paths (actsInOtherScript); after a variable (ClaudeCommand.filledIn) an agent or
 * a model is held to what a path is, so it may have a space, as claudeShell has it. Otherwise only a line that must be
 * quoted here is refused, and only for a variable in the setting that cannot be filled in (ClaudeCommand.unfilled).
 */
export function claudeStartRefusal(command: ClaudeCommand, start: ClaudeStart, tempDir: string): string | undefined {
  if (command.kind !== 'script') {
    const given = [start.agent, start.model, start.effort, start.name, start.message, start.settingsDir, start.mcpConfigDir];
    const quoteHere = command.kind === 'npm' || given.some((a) => a !== undefined && needsQuotingHere(a));
    return quoteHere && command.unfilled !== undefined ? unfilledRefusal(command.unfilled) : undefined;
  }
  const file = command.file ?? command.exe;
  const word = command.filledIn ? 'path' : 'word';
  const ownPath = refusedScriptPath(command);
  const parts: Array<[string, string | undefined, 'word' | 'path']> = [
    ['the agent name', start.agent, word],
    ['the model name', start.model, word],
    ['the effort level', start.effort, word],
    ["the path of SessionsAI's storage folder", start.settingsDir, 'path'],
    ['the path of the temporary folder', start.messageFile ? tempDir : undefined, 'path'],
  ];
  const refused = (what: string, value: string, why: string) =>
    `Claude Code was not started. It runs through a script here (${file}), and ${what}, "${value}", has ${why} ` +
    'To start it, set claudeSessions.claudeCommand to the full path of claude.exe.';
  const acts = (ch: string) => `${shownCharacter(ch)}, which the Windows command prompt could act on.`;
  if (ownPath) {
    return refused("the script's path", ownPath[0], acts(ownPath[1]));
  }
  for (const [what, value, held] of parts) {
    if (value === undefined) {
      continue;
    }
    const ch = unsafeInScript(value);
    if (ch !== undefined) {
      return refused(what, value, acts(ch));
    }
    const inOther = command.other && unsafeInScript(value, held);
    if (inOther !== undefined) {
      return refused(what, value, `${shownCharacter(inOther)}. SessionsAI doesn't recognise this script, and part of that could run as a command in it.`);
    }
  }
  return undefined;
}
