// Starting and stopping one Copilot CLI chat turn's process tree. Copilot runs shell commands as its own children, and
// Stop has to end those too, not just copilot. No vscode import, so the tests can run it on any platform.

import { ChildProcess, execFile, SpawnOptions } from 'child_process';

/** How long a turn's process group gets to exit on SIGTERM before it is sent SIGKILL (macOS and Linux). */
export const GROUP_KILL_GRACE_MS = 3000;

/**
 * The spawn options for one turn. On macOS and Linux the turn is detached: it leads a process group of its own, which
 * every command copilot starts joins, so Stop can signal the whole group at once. On Windows nothing changes: detached
 * would open a console window there, and `taskkill /T` walks the tree instead.
 */
export function turnSpawnOptions(options: SpawnOptions, platform: NodeJS.Platform = process.platform): SpawnOptions {
  return platform === 'win32' ? options : { ...options, detached: true };
}

/** The process a turn runs as: the parts of a ChildProcess that killing its tree reads. */
export type TurnProcess = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'>;

export interface TreeKillDeps {
  platform: NodeJS.Platform;
  /** Runs taskkill (Windows). */
  execFile: (file: string, args: string[], options: { windowsHide: boolean }, callback: (err: Error | null) => void) => unknown;
  /** Signals a whole process group: process.kill(-pgid, signal). */
  killGroup: (pgid: number, signal: NodeJS.Signals) => void;
  graceMs: number;
  setTimeout: (f: () => void, ms: number) => unknown;
}

const defaultDeps: TreeKillDeps = {
  platform: process.platform,
  execFile: (file, args, options, callback) => execFile(file, args, options, (err) => callback(err)),
  killGroup: (pgid, signal) => process.kill(-pgid, signal),
  graceMs: GROUP_KILL_GRACE_MS,
  setTimeout: (f, ms) => setTimeout(f, ms),
};

const running = (child: TurnProcess) => child.exitCode === null && child.signalCode === null;

/**
 * Stops a turn started with turnSpawnOptions, and every process it started.
 *
 * - Windows: `taskkill /pid <pid> /T /F`, falling back to killing the turn's own process if taskkill fails.
 * - macOS and Linux: SIGTERM to the turn's process group, so copilot and the commands it runs get it at once; then,
 *   if copilot itself has not exited after graceMs, SIGKILL to the group. The SIGKILL is only sent while copilot is
 *   still running: while it runs, its pid is the group's id and cannot belong to anyone else. Once it has exited and
 *   been reaped, that id could in principle be reused by a process this extension did not start.
 */
export function killTurnTree(child: TurnProcess, deps: Partial<TreeKillDeps> = {}): void {
  const d = { ...defaultDeps, ...deps };
  const pid = child.pid;
  if (!pid) {
    child.kill();
    return;
  }
  if (d.platform === 'win32') {
    d.execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, (err) => {
      if (err) {
        child.kill();
      }
    });
    return;
  }
  if (!signalGroup(child, pid, 'SIGTERM', d)) {
    return;
  }
  d.setTimeout(() => {
    if (running(child)) {
      signalGroup(child, pid, 'SIGKILL', d);
    }
  }, d.graceMs);
}

/** Whether a process has the id now. It takes no time, but does not say which process that is. */
export function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    // None, or one this user may not touch, which no command of ours is.
    return false;
  }
}

export interface CommandKillDeps {
  platform: NodeJS.Platform;
  /** Runs taskkill or ps; its output, also when it says it failed. */
  run: (file: string, args: string[]) => Promise<string>;
  kill: (pid: number, signal: NodeJS.Signals) => void;
}

const defaultCommandDeps: CommandKillDeps = {
  platform: process.platform,
  run: (file, args) => new Promise((resolve) => execFile(file, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (_err, stdout) => resolve(stdout))),
  kill: (pid, signal) => process.kill(pid, signal),
};

/**
 * Ends commands Copilot CLI runs, by the ids of their shells, with every process those started. Copilot CLI itself ends
 * only the shell: what that ran goes on unless it writes to the pipe that broke (seen with 1.0.123 on Windows). So this
 * comes first, while the shell still says which processes are its own. Only for ids Copilot CLI has just listed as running.
 */
export async function killCommandTrees(pids: readonly number[], deps: Partial<CommandKillDeps> = {}): Promise<void> {
  const d = { ...defaultCommandDeps, ...deps };
  const roots = pids.filter((p) => Number.isInteger(p) && p > 1);
  if (!roots.length) {
    return;
  }
  if (d.platform === 'win32') {
    await d.run('taskkill', [...roots.flatMap((p) => ['/pid', String(p)]), '/T', '/F']);
    return;
  }
  const children = new Map<number, number[]>();
  for (const line of (await d.run('ps', ['-A', '-o', 'pid=,ppid='])).split('\n')) {
    const [pid, parent] = line.trim().split(/\s+/).map(Number);
    if (pid > 1 && parent > 1) {
      children.set(parent, [...(children.get(parent) ?? []), pid]);
    }
  }
  const all = new Set(roots);
  for (const pid of all) {
    (children.get(pid) ?? []).forEach((c) => all.add(c));
  }
  for (const pid of all) {
    try {
      d.kill(pid, 'SIGTERM');
    } catch {
      // Gone by itself meanwhile.
    }
  }
}

/**
 * `child`, started with turnSpawnOptions, as what a chat or a check holds on to: its kill() ends everything it started
 * too (killTurnTree).
 */
export function killedWithTree(child: ChildProcess) {
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    get pid() {
      return child.pid;
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on: (event: string, f: (...a: any[]) => void) => child.on(event, f),
    kill: () => killTurnTree(child),
  };
}

/** Signals the turn's group; false when there is nothing left to wait for. */
function signalGroup(child: TurnProcess, pgid: number, signal: NodeJS.Signals, d: TreeKillDeps): boolean {
  try {
    d.killGroup(pgid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
      // No such group: everything in it has already exited.
      return false;
    }
    // Not a group of its own after all (or not ours to signal): signal copilot alone, as before.
    child.kill(signal);
    return true;
  }
}
