import { createHash, randomBytes } from 'crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import * as path from 'path';
import { normalizePath } from './format';
import { namedLikeOurs, readRecords, samePath, WorkerWorktreeRecord } from './workerWorktrees';

/**
 * Where the records of the worktrees Start a Worker makes are kept (SA-853): each in a file of its own under the
 * extension's global storage, read from disk each time. A record decides whether a worker gets its repo's settings, so it
 * must be there from the moment it is written, in every window, whatever else is saved.
 *
 * Records older versions kept in globalState still count. Each is copied to a file when it is read, while its worktree is
 * there, and stays in globalState for a window that runs an older version. A record that is dropped goes from both.
 *
 * What a record proves, and what is checked beside it, is in workerWorktrees.ts and workerRepoSettings.ts: the same for
 * one from a file as for one from globalState. No vscode import, so the tests run it as it is.
 */

/** The folder of the files, under the extension's global storage. */
export const WORKER_WORKTREES_DIR = 'worker-worktrees';

/** The list older versions kept in globalState. */
export interface OldRecords {
  get(): unknown;
  update(list: WorkerWorktreeRecord[]): Promise<void>;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class WorktreeRecords {
  /** Worktrees whose record this window dropped: globalState can still give an old one for a moment. */
  private readonly dropped = new Set<string>();
  /** What the log has said, once each: the files are read at every start. */
  private readonly said = new Set<string>();

  constructor(
    private readonly dir: string | undefined,
    private readonly old: OldRecords,
    private readonly log: (line: string) => void,
  ) {}

  /** The worktrees Start a Worker made, as every window recorded them, oldest first. */
  readonly all = (): WorkerWorktreeRecord[] => {
    const out = this.files().map((f) => f.rec);
    for (const rec of readRecords(this.old.get())) {
      if (out.some((r) => samePath(r.path, rec.path)) || this.dropped.has(this.key(rec.path))) {
        continue;
      }
      out.push(rec);
      // One dropped by another window can come back here too: its worktree is gone then, so it gets no file.
      if (this.dir && namedLikeOurs(rec) && existsSync(rec.path)) {
        try {
          this.write(this.dir, rec);
        } catch (err) {
          this.sayOnce(`The record of the worker worktree ${rec.path} could not be copied to a file: ${message(err)}`);
        }
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  };

  /** Records a worktree Start a Worker just made. Throws when that fails: the caller must not start the worker then. */
  add(rec: WorkerWorktreeRecord): void {
    if (!this.dir) {
      throw new Error('there is no storage folder');
    }
    this.write(this.dir, rec);
    this.dropped.delete(this.key(rec.path));
  }

  /** Drops the records of worktrees that are gone. One that can't be dropped is found gone again later. */
  async drop(paths: readonly string[]): Promise<void> {
    const goes = (r: WorkerWorktreeRecord) => paths.some((p) => samePath(p, r.path));
    for (const p of paths) {
      this.dropped.add(this.key(p));
    }
    try {
      for (const { file } of this.files().filter((f) => goes(f.rec))) {
        rmSync(file, { force: true });
      }
      const old = readRecords(this.old.get());
      if (old.some(goes)) {
        await this.old.update(old.filter((r) => !goes(r)));
      }
    } catch (err) {
      this.log(`The record of a removed worker worktree could not be deleted: ${message(err)}`);
    }
  }

  private key(p: string): string {
    return normalizePath(path.resolve(p));
  }

  /** The records in files. One that can't be read is left out and logged, and hides no other. */
  private files(): Array<{ file: string; rec: WorkerWorktreeRecord }> {
    if (!this.dir) {
      return [];
    }
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.sayOnce(`The records of the worker worktrees could not be read: ${message(err)}`);
      }
      return [];
    }
    const out: Array<{ file: string; rec: WorkerWorktreeRecord }> = [];
    for (const name of names.filter((n) => n.endsWith('.json'))) {
      const file = path.join(this.dir, name);
      try {
        const [rec] = readRecords([JSON.parse(readFileSync(file, 'utf8'))]);
        if (!rec) {
          throw new Error('it is not a record');
        }
        out.push({ file, rec });
      } catch (err) {
        // Another window dropped it since the folder was listed.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.sayOnce(`The worker worktree record ${file} is left out: ${message(err)}`);
        }
      }
    }
    return out;
  }

  /** Renamed into place, so no window reads half of it. */
  private write(dir: string, rec: WorkerWorktreeRecord): void {
    // The name is only for people: the record says which worktree it is of.
    const name = path.basename(rec.path).replace(/[^a-z0-9-]/gi, '').slice(0, 60);
    const file = path.join(dir, `${name}-${createHash('sha256').update(this.key(rec.path)).digest('hex').slice(0, 12)}.json`);
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    mkdirSync(dir, { recursive: true });
    try {
      writeFileSync(tmp, JSON.stringify(rec), 'utf8');
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }

  private sayOnce(line: string): void {
    if (!this.said.has(line)) {
      this.said.add(line);
      this.log(line);
    }
  }
}
