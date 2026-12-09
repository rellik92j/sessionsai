// The models a Copilot CLI Chat here tab's model picker offers (SA-334). Copilot CLI has no command that lists the
// models an account can use. `copilot help config` lists the values its `model` setting takes, which is the catalog
// that Copilot CLI build knows, not what the account has (docs/dev/copilot-chat.md, "Picking the model"). The picker
// offers that list and says so; a model the account does not have is refused at the turn, and the chat goes back.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { isCopilotModel } from './copilotChat';

/** How long `copilot help config` may take before the list is given up on. */
export const COPILOT_MODELS_TIMEOUT_MS = 10_000;
/** More output than `help config` ever prints: anything past it is not read. */
export const COPILOT_MODELS_MAX_BYTES = 1024 * 1024;
/** How long a failed read is kept before the next request for the list reads it again. */
export const COPILOT_MODELS_RETRY_MS = 60_000;

/**
 * The model ids under the `model` setting in `copilot help config`'s text: the quoted `- "<id>"` lines right after the
 * line that starts with `` `model`: `` (CLI 1.0.117 and 1.0.122 print it so). Ids isCopilotModel refuses are left out,
 * as are repeats. A text without that heading, or with no such lines under it, gives an empty list, never an error.
 */
export function parseCopilotModels(text: string): string[] {
  if (typeof text !== 'string') {
    return [];
  }
  const lines = text.split(/\r?\n/);
  const at = lines.findIndex((l) => /^\s*`model`\s*:/.test(l));
  if (at < 0) {
    return [];
  }
  const found: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const m = /^\s*-\s*"([^"]*)"\s*$/.exec(line);
    if (!m) {
      break;
    }
    const id = m[1].trim();
    if (isCopilotModel(id) && !found.includes(id)) {
      found.push(id);
    }
  }
  return found;
}

/** The list as the picker has it: being read, read (maybe empty), or failed to read (empty). */
export type CopilotModelList = { state: 'loading' | 'ready' | 'failed'; models: string[] };

type Entry = { list: CopilotModelList; pending?: Promise<void>; failedAt?: number };

/**
 * `copilot help config`, read for each copilot executable (the setting can change) and kept. A list that was read stays
 * for the window. A failed read (a timeout on a slow first start, say) is kept for COPILOT_MODELS_RETRY_MS, and the
 * first request for the list after that reads it again, once, while the picker keeps showing the fallback. `read` runs
 * the command and resolves to its stdout, or rejects. While the first read runs, `get` says 'loading'; `onDone` is
 * called each time a read has an answer, so the tabs can be drawn again. `now` is the clock, for tests.
 */
export class CopilotModelCatalog {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly read: (key: string) => Promise<string>,
    private readonly onDone: (key: string) => void,
    private readonly log: (line: string) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** The list for `key` (the resolved executable), starting to read it the first time it is asked for. */
  get(key: string): CopilotModelList {
    const known = this.entries.get(key);
    if (!known) {
      const entry: Entry = { list: { state: 'loading', models: [] } };
      this.entries.set(key, entry);
      this.start(key, entry);
      return entry.list;
    }
    if (known.list.state === 'failed' && !known.pending && known.failedAt !== undefined && this.now() - known.failedAt >= COPILOT_MODELS_RETRY_MS) {
      this.log('copilot help config: reading the model list again after the last read failed.');
      this.start(key, known);
    }
    return known.list;
  }

  private start(key: string, entry: Entry): void {
    entry.failedAt = undefined;
    let run: Promise<string>;
    try {
      run = this.read(key);
    } catch (err) {
      run = Promise.reject(err);
    }
    const pending = run.then(
      (text) => {
        const models = parseCopilotModels(text);
        if (models.length) {
          entry.list = { state: 'ready', models };
        } else {
          entry.list = { state: 'failed', models: [] };
          entry.failedAt = this.now();
        }
        this.log(models.length ? `copilot help config: ${models.length} models.` : 'copilot help config: no model list found in its output.');
      },
      (err: unknown) => {
        entry.list = { state: 'failed', models: [] };
        entry.failedAt = this.now();
        this.log(`copilot help config failed: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
    entry.pending = pending;
    void pending.then(() => {
      if (entry.pending === pending) {
        entry.pending = undefined;
      }
      this.onDone(key);
    });
  }

  /** Resolves once the read for `key`, if one runs, has an answer. For tests. */
  settled(key: string): Promise<void> {
    return this.entries.get(key)?.pending ?? Promise.resolve();
  }
}
