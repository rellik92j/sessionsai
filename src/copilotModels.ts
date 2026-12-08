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

/**
 * `copilot help config`, read once per window for each copilot executable (the setting can change), and kept. `read`
 * runs it and resolves to its stdout, or rejects. While it runs, `get` says 'loading'; `onDone` is called once it has
 * an answer, so the tabs can be drawn again.
 */
export class CopilotModelCatalog {
  private entries = new Map<string, { list: CopilotModelList; pending?: Promise<void> }>();

  constructor(private readonly read: (key: string) => Promise<string>, private readonly onDone: (key: string) => void, private readonly log: (line: string) => void = () => undefined) {}

  /** The list for `key` (the resolved executable), starting to read it the first time it is asked for. */
  get(key: string): CopilotModelList {
    const known = this.entries.get(key);
    if (known) {
      return known.list;
    }
    const entry: { list: CopilotModelList; pending?: Promise<void> } = { list: { state: 'loading', models: [] } };
    this.entries.set(key, entry);
    let run: Promise<string>;
    try {
      run = this.read(key);
    } catch (err) {
      run = Promise.reject(err);
    }
    entry.pending = run.then(
      (text) => {
        const models = parseCopilotModels(text);
        entry.list = models.length ? { state: 'ready', models } : { state: 'failed', models: [] };
        this.log(models.length ? `copilot help config: ${models.length} models.` : 'copilot help config: no model list found in its output.');
      },
      (err: unknown) => {
        entry.list = { state: 'failed', models: [] };
        this.log(`copilot help config failed: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
    void entry.pending.then(() => {
      entry.pending = undefined;
      this.onDone(key);
    });
    return entry.list;
  }

  /** Resolves once the read for `key`, if one runs, has an answer. For tests. */
  settled(key: string): Promise<void> {
    return this.entries.get(key)?.pending ?? Promise.resolve();
  }
}
