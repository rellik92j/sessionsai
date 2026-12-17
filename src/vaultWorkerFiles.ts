import { createHash, randomBytes } from 'crypto';
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import * as path from 'path';

/**
 * The `--settings` files of the workers Start a Worker starts (SA-438). A worker's merged `.claude` settings may hold
 * secrets (an `env` block) and grow past what a command line can carry, so the JSON never goes on the command line,
 * where Chat here's "Starting:" log line would show it: it is written to a file under the extension's storage, named
 * by its content, and only the path is passed. No vscode import, so the tests run it as it is.
 *
 * A worker's tab (or terminal) holds its file for its whole life, through a `WorkerSettingsHandle`. Files older than a
 * day that nothing in this window holds are removed; a held one is touched instead, so another window's cleanup spares
 * it too. A file removed anyway (a window that never saw it) is written again at the tab's next process start.
 */

/** Files untouched this long, and held by nothing in this window, are removed. */
export const WORKER_SETTINGS_MAX_AGE_MS = 24 * 3600_000;

/** A file this module writes: `settings-<16 hex>.json`. */
const FILE_NAME = /^settings-[0-9a-f]{16}\.json$/;

/** One worker's settings: the arguments for each process it starts, and the hold on its file, let go by dispose. */
export interface WorkerSettingsHandle {
  /** `['--settings', <file>]` with the settings as they are now, or [] when there are none or the file can't be written. */
  args(): string[];
  dispose(): void;
}

export class WorkerSettingsFiles {
  /** File -> how many handles hold it. */
  private readonly held = new Map<string, number>();

  constructor(
    private readonly dir: string | undefined,
    private readonly log: (line: string) => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Writes `json` to its content-named file (or touches it when it is there) and returns its path; undefined on failure. */
  write(json: string): string | undefined {
    if (!this.dir) {
      this.log('Start a worker: no storage folder to write the settings file in.');
      return undefined;
    }
    const file = path.join(this.dir, `settings-${createHash('sha256').update(json).digest('hex').slice(0, 16)}.json`);
    try {
      mkdirSync(this.dir, { recursive: true });
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
        const t = new Date(this.now());
        utimesSync(file, t, t);
      } else {
        const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
        writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600 });
        try {
          renameSync(tmp, file);
        } catch (err) {
          rmSync(tmp, { force: true });
          // Another window wrote the same content first.
          if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
            throw err;
          }
        }
      }
    } catch (err) {
      this.log(`Start a worker: the settings file could not be written: ${(err as Error).message}`);
      return undefined;
    }
    this.sweep(file);
    return file;
  }

  /** Whether a handle in this window holds `file`. */
  isHeld(file: string): boolean {
    return (this.held.get(file) ?? 0) > 0;
  }

  /**
   * A handle for one worker: each `args()` reads the settings again through `settings` (JSON, or undefined for none),
   * writes them, and moves the hold to that file.
   */
  handle(settings: () => string | undefined): WorkerSettingsHandle {
    let current: string | undefined;
    let disposed = false;
    const release = () => {
      if (current) {
        const n = (this.held.get(current) ?? 1) - 1;
        if (n > 0) {
          this.held.set(current, n);
        } else {
          this.held.delete(current);
        }
        current = undefined;
      }
    };
    return {
      args: () => {
        if (disposed) {
          return [];
        }
        const json = settings();
        const file = json ? this.write(json) : undefined;
        if (file !== current) {
          release();
          if (file) {
            this.held.set(file, (this.held.get(file) ?? 0) + 1);
            current = file;
          }
        }
        return file ? ['--settings', file] : [];
      },
      dispose: () => {
        disposed = true;
        release();
      },
    };
  }

  /**
   * Removes this module's files older than a day that nothing here holds, and touches the held ones, so another
   * window's sweep spares them. Run at each write, and on a timer (SA-459), so the files go even when no worker starts.
   */
  sweep(keep?: string): void {
    if (!this.dir) {
      return;
    }
    const cutoff = this.now() - WORKER_SETTINGS_MAX_AGE_MS;
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const p = path.join(this.dir, name);
      if (p === keep || !(FILE_NAME.test(name) || name.endsWith('.tmp'))) {
        continue;
      }
      try {
        if (this.isHeld(p)) {
          const t = new Date(this.now());
          utimesSync(p, t, t);
          continue;
        }
        const at = statSync(p, { throwIfNoEntry: false })?.mtimeMs;
        if (at !== undefined && at < cutoff) {
          rmSync(p, { force: true });
        }
      } catch {
        // Held open elsewhere, or gone already: the next prune tries again.
      }
    }
  }
}
