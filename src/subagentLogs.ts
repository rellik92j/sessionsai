// What the extension keeps of the sessions' subagent logs (`<sessionId>/subagents/agent-<id>.jsonl`), so that a log is
// read again only when it changed. The sidebar's store owns the one copy and the transcripts take from it. It is all in
// memory, about 16 KB a log. No VS Code imports here so it can be unit-tested with plain Node.

import * as fs from 'fs/promises';
import * as path from 'path';
import { WaitingFacts, waitingFacts } from './liveSessions';
import { parseSubagentMeta, readSubagentLog, SubagentLog, SubagentMeta } from './sessionParser';

/** A subagent log found on disk. */
export interface SubagentLogFile {
  file: string;
  /** Its modified time and size: any difference means it changed. */
  stamp: string;
}

/** A session can have hundreds of logs, up to 200 MB together: no more than this many are held as bytes at once. */
const READ_CONCURRENCY = 8;

const stampOf = async (file: string) => {
  const { mtimeMs, size } = await fs.stat(file);
  return `${mtimeMs}:${size}`;
};
const metaFile = (logFile: string) => logFile.replace(/\.jsonl$/, '.meta.json');

/**
 * What was read of files, each kept until the file is seen with another stamp. The stamp is from before the read, so
 * a file written to while it is read has another one the next time. A read that failed is not kept.
 */
class Kept<T> {
  private readonly entries = new Map<string, { stamp: string; value: Promise<T | undefined> }>();

  constructor(
    private readonly read: (file: string) => Promise<T>,
    private readonly onError?: (err: unknown) => void,
  ) {}

  /** Undefined when the file cannot be read. A read under way is shared by those who saw the file with the same stamp. */
  get({ file, stamp }: SubagentLogFile): Promise<T | undefined> {
    const kept = this.entries.get(file);
    if (kept?.stamp === stamp) {
      return kept.value;
    }
    const value: Promise<T | undefined> = this.read(file).catch((err: unknown) => {
      this.onError?.(err);
      if (this.entries.get(file)?.value === value) {
        this.entries.delete(file);
      }
      return undefined;
    });
    this.entries.set(file, { stamp, value });
    return value;
  }

  keepOnly(files: ReadonlySet<string>): void {
    for (const file of this.entries.keys()) {
      if (!files.has(file)) {
        this.entries.delete(file);
      }
    }
  }
}

/** What is kept of one session's `subagents/` folder. */
interface Folder {
  logs: Kept<SubagentLog>;
  metas: Kept<SubagentMeta>;
  waiting: Kept<WaitingFacts>;
}

export class SubagentLogs {
  private readonly folders = new Map<string, Folder>();
  private reading = 0;
  private readonly queue: (() => void)[] = [];

  /**
   * `readFile` stands in for the disk in tests. `onError` is told what a read or a parse threw, which is otherwise only
   * seen as undefined.
   */
  constructor(
    private readonly readFile: (file: string) => Promise<Buffer> = (file) => fs.readFile(file),
    private readonly onError?: (err: unknown) => void,
  ) {}

  /** The logs in a `subagents/` folder, by name; what was kept of ones no longer there is dropped. */
  async list(dir: string): Promise<SubagentLogFile[]> {
    let names: string[];
    try {
      names = (await fs.readdir(dir)).filter((n) => n.endsWith('.jsonl')).sort();
    } catch {
      this.folders.delete(dir);
      return [];
    }
    // One deleted between readdir and stat is left out.
    const found = (await Promise.all(names.map((n) => this.find(path.join(dir, n))))).filter((l): l is SubagentLogFile => !!l);
    const folder = this.folders.get(dir);
    if (folder) {
      const logs = new Set(found.map((l) => l.file));
      folder.logs.keepOnly(logs);
      folder.waiting.keepOnly(logs);
      folder.metas.keepOnly(new Set([...logs].map(metaFile)));
    }
    return found;
  }

  /** One log by its path; undefined when it is not there. */
  async find(file: string): Promise<SubagentLogFile | undefined> {
    return stampOf(file).then((stamp) => ({ file, stamp }), () => undefined);
  }

  /** What a log says; undefined when it cannot be read. */
  log(found: SubagentLogFile): Promise<SubagentLog | undefined> {
    return this.folder(found.file).logs.get(found);
  }

  /** What the meta file beside a log says; undefined when there is none. */
  async meta(logFile: string): Promise<SubagentMeta | undefined> {
    const found = await this.find(metaFile(logFile));
    return found && this.folder(logFile).metas.get(found);
  }

  /** What a log says for a subagent that waits on its own background work; undefined when it cannot be read. */
  async waiting(logFile: string): Promise<WaitingFacts | undefined> {
    const found = await this.find(logFile);
    return found && this.folder(logFile).waiting.get(found);
  }

  /** Drops what is kept of every folder but these. */
  keepOnly(dirs: ReadonlySet<string>): void {
    for (const dir of this.folders.keys()) {
      if (!dirs.has(dir)) {
        this.folders.delete(dir);
      }
    }
  }

  clear(): void {
    this.folders.clear();
  }

  private folder(logFile: string): Folder {
    const dir = path.dirname(logFile);
    let folder = this.folders.get(dir);
    if (!folder) {
      folder = {
        logs: new Kept((file) => this.inTurn(async () => readSubagentLog(await this.readFile(file))), this.onError),
        metas: new Kept(async (file) => parseSubagentMeta((await this.readFile(file)).toString('utf8')), this.onError),
        // Every record of it counts here, so it is parsed in full. Few subagents wait at a time.
        waiting: new Kept((file) => this.inTurn(async () => waitingFacts((await this.readFile(file)).toString('utf8'))), this.onError),
      };
      this.folders.set(dir, folder);
    }
    return folder;
  }

  private async inTurn<T>(read: () => Promise<T>): Promise<T> {
    if (this.reading >= READ_CONCURRENCY) {
      await new Promise<void>((go) => this.queue.push(go));
    } else {
      this.reading++;
    }
    try {
      return await read();
    } finally {
      // The next in line takes this one's place.
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.reading--;
      }
    }
  }
}
