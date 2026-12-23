import * as path from 'path';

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

/**
 * Whether a command setting starts a Windows `.cmd` or `.bat` shim, so that cmd.exe reads the whole command line and acts
 * on characters such as `&` and `%` in an argument. A bare name counts when the PATH has it only as a shim: VS Code's
 * terminal finds it there too.
 */
export function startsCmdShim(setting: string | undefined, base: string, env: CommandEnv): boolean {
  return env.platform === 'win32' && /\.(cmd|bat)$/i.test(terminalCommandParts(setting, base, env, true)[0]);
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
