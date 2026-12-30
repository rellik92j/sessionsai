import { execFile, type ChildProcess, type ExecFileException, type ExecFileOptions } from 'child_process';
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'fs';
import * as path from 'path';

/**
 * Where `git` and `gh` are, and the one way SessionsAI starts them: by the full path of the one on the PATH, so every
 * feature uses the same program whichever folder it works in. test/programs.test.js checks that no other file starts one
 * by its name. The lookups for `claude` and `copilot` take their folders and their file check from here too. No vscode
 * import, so the tests run it as it is, and the vault's server can use it.
 */

/** A folder named in full: with a drive or a share on Windows. `\tools` and `C:tools` depend on the current folder. */
const inFull = (dir: string, windows: boolean) => (windows ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(dir) : dir.startsWith('/'));

/**
 * The folders the PATH `value` names in full, in order. Any other entry (empty, `.`, `tools`) names a different folder
 * for each folder a program works in, so it is left out. One named in full counts wherever it is: a Git installed for one
 * user is in the home folder.
 */
export function pathFolders(value: string, windows = process.platform === 'win32'): string[] {
  // Windows takes quotes round an entry, which may then have a `;` in it.
  const entries = windows ? (value.match(/(?:"[^"]*"|'[^']*')?[^;]*/g) ?? []).map((e) => e.replace(/^["']|["']$/g, '')) : value.split(':');
  return entries.filter((dir) => inFull(dir, windows));
}

/** The entries of a Windows PATH as cmd.exe reads them: only `"` is a quote, wherever it is in an entry, and a space is part of the name. */
const cmdEntries = (value: string) => (value.match(/(?:"[^"]*(?:"|$)|[^;"])+/g) ?? []).map((e) => e.replace(/"/g, ''));

/** The same folders for a program that a Windows script names, as cmd.exe finds it (cmdEntries). */
export const scriptPathFolders = (value: string): string[] => cmdEntries(value).filter((dir) => inFull(dir, true));

/** The same folders for `claude` and `copilot`: spaces round an entry don't count, as PowerShell has it. */
export function commandPathFolders(value: string, windows: boolean): string[] {
  const entries = windows ? cmdEntries(value) : value.split(':').map((e) => e.trim().replace(/^"(.*)"$/, '$1'));
  return entries.map((e) => e.trim()).filter((dir) => inFull(dir, windows));
}

/** Whether `file` is there to be started; without `runnable`, one that macOS or Linux would not run counts too. */
function canStart(file: string, windows: boolean, runnable = true): boolean {
  try {
    const found = statSync(file).isFile();
    if (found && !windows && runnable) {
      accessSync(file, constants.X_OK);
    }
    return found;
  } catch (err) {
    if (!windows || /^(ENOENT|ENOTDIR)$/.test((err as NodeJS.ErrnoException).code ?? '')) {
      return false;
    }
    // Windows won't say what an app alias points to, but the alias is there, and it starts. In a network folder that
    // can't be reached there is nothing, and the next folder on the PATH is looked in.
    try {
      return !lstatSync(file).isDirectory();
    } catch {
      return false;
    }
  }
}

/** What the lookups for `claude` and `copilot` look at on this computer: the PATH as it is now, and its files. */
export function thisComputer() {
  const orUndefined = (read: () => string) => {
    try {
      return read();
    } catch {
      return undefined;
    }
  };
  const windows = process.platform === 'win32';
  return {
    platform: process.platform,
    pathEnv: process.env.PATH ?? process.env.Path ?? '',
    pathExt: process.env.PATHEXT,
    /** Off Windows a file that may not be run counts too: starting it then says so. */
    isFile: (p: string) => canStart(p, windows, false),
    readText: (p: string) => orUndefined(() => readFileSync(p, 'utf8')),
    realPath: (p: string) => orUndefined(() => realpathSync.native(p)),
  };
}

/**
 * The full path of the program `name` on the PATH, looked up at each call so one installed later is found. On Windows
 * that is a `.com` or `.exe`, as when Node looks. When there is none, a full path with nothing there: starting it fails
 * with Node's own ENOENT.
 */
export function programPath(name: string): string {
  const windows = process.platform === 'win32';
  for (const dir of pathFolders(process.env.PATH ?? '', windows)) {
    const found = (windows ? ['.com', '.exe'] : ['']).map((ending) => path.join(dir, name + ending)).find((file) => canStart(file, windows));
    if (found) {
      return found;
    }
  }
  return path.join(path.dirname(process.execPath), 'not-on-the-path', name);
}

/** `err` from starting `started` (a program and its arguments), in terms of what was `asked` for: `spawn git ENOENT`, `Command failed: git show …`. */
export function asAsked<E>(err: E, started: readonly string[], asked: readonly string[]): E {
  const e = err as unknown as Record<string, unknown>;
  for (const key of ['message', 'stack', 'cmd', 'syscall']) {
    const text = e?.[key];
    if (typeof text === 'string') {
      e[key] = text.replace(started.join(' '), () => asked.join(' ')).replace(`spawn ${started[0]}`, () => `spawn ${asked[0]}`);
    }
  }
  if (e?.path === started[0]) {
    e.path = asked[0];
    e.spawnargs = asked.slice(1);
  }
  return err;
}

type Done = (err: ExecFileException | null, stdout: string, stderr: string) => void;

/** `execFile` for `git` or `gh`, found on the PATH. `settings` go before the arguments, and an error leaves them out. */
export function runProgram(name: 'git' | 'gh', args: readonly string[], options: ExecFileOptions, done: Done, settings: readonly string[] = []): ChildProcess {
  const exe = programPath(name);
  const all = [...settings, ...args];
  return execFile(exe, all, { ...options, encoding: 'utf8' }, (err, stdout, stderr) => done(err && asAsked(err, [exe, ...all], [name, ...args]), stdout, stderr));
}

/**
 * The same few settings in every repository, whatever its own config or the user's says: no file-system monitor, no
 * signature lines in what is read, and a bare repository only when Git is told of it (a worktree of one still works).
 */
const GIT_SETTINGS: readonly string[] = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false', '-c', 'safe.bareRepository=explicit'];

export interface GitOptions extends ExecFileOptions {
  /** Reads only what the repository has, and fetches nothing a partial clone left out: for what runs without being asked for. */
  localOnly?: boolean;
}

/**
 * Git in a repository of the user's, with GIT_SETTINGS. It takes no lock it can do without, so reading leaves the index as
 * it was. The vault's own calls use `runProgram`: its folder is there for SessionsAI to commit in. `worktree add` gets none
 * of this, since Git hands it all on to the repository's checkout hooks and filters, which are to run as they always do.
 */
export function runGit(args: readonly string[], { localOnly, ...options }: GitOptions, done: Done): ChildProcess {
  if (args[0] === 'worktree' && args[1] === 'add') {
    return runProgram('git', args, options, done);
  }
  const env = { ...(options.env ?? process.env), GIT_OPTIONAL_LOCKS: '0', ...(localOnly ? { GIT_NO_LAZY_FETCH: '1' } : {}) };
  return runProgram('git', args, { ...options, env }, done, GIT_SETTINGS);
}
