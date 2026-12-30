import { createHash, randomBytes } from 'crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import * as path from 'path';
import { vaultItemId } from './vaultItemEdits';

/**
 * What the user typed in an item's panel and has not sent or saved (SA-794), so that it outlives a closed tab and a
 * reloaded window. One file per item and vault, in the extension's own storage on this computer: never in the vault, and
 * never in a log. Kept until the text is sent, saved or cleared.
 *
 * Every window reads and writes the same files. Each write takes in what is on disk, and text is removed only while it is
 * still the text the panel had, so sending a comment in one window doesn't remove another one typed in a second window.
 */

export const UNSENT_FIELDS = ['summary', 'description', 'comment'] as const;
export type UnsentField = (typeof UNSENT_FIELDS)[number];

export interface UnsentText {
  text: string;
  /** Summary and description: the text the editor started from. */
  base?: string;
  /** Description: the editor it is in. */
  mode?: 'formatted' | 'markdown';
  /** Description: the formatted editor's document and the text it was opened on, while `text` is behind it. */
  ahead?: { source: string; doc: object };
  /** Summary and description: the page's number for the save of this draft that is running. */
  saving?: number;
  /** Comment: the page's number for it, its author and the first index it can get, while it is on its way to the vault. */
  sent?: { n: number; author: string; from: number };
}
export type Unsent = Partial<Record<UnsentField, UnsentText>>;

/** `v`, from the page or a file, as unsent text of `field`; undefined when it is none. A `sent` with a part missing is left out: no answer would come for it. */
export function parseUnsent(field: UnsentField, v: any): UnsentText | undefined {
  if (typeof v?.text !== 'string') {
    return undefined;
  }
  const text: string = v.text;
  if (field === 'comment') {
    const s = v.sent;
    const sent = Number.isFinite(s?.n) && typeof s.author === 'string' && Number.isInteger(s.from) ? { n: s.n, author: s.author, from: s.from } : undefined;
    return text.trim() ? { text, ...(sent && { sent }) } : undefined;
  }
  if (typeof v.base !== 'string') {
    return undefined;
  }
  const saving = Number.isFinite(v.saving) ? { saving: v.saving } : {};
  if (field === 'summary') {
    return { text, base: v.base, ...saving };
  }
  const a = v.ahead;
  const ahead = typeof a?.source === 'string' && a.doc && typeof a.doc === 'object' ? { source: a.source, doc: a.doc } : undefined;
  return { text, base: v.base, mode: v.mode === 'formatted' ? 'formatted' : 'markdown', ...saving, ...(ahead && v.mode === 'formatted' && { ahead }) };
}

/** How long typing is gathered before it is written. */
const WRITE_MS = 250;
/** How old a file of a write that never finished is before it is deleted: another window may be writing a newer one now. */
const TMP_MS = 10 * 60_000;
const TMP_NAME = /^[0-9a-f]{32}\.json\.[0-9a-f]{8}\.tmp$/;

/** What one file is still to get. */
interface Waiting {
  root: string;
  key: string;
  /** To be written. */
  texts: Unsent;
  /** To be removed, if it is what the file has. Kept beside a text to be written, which may be cleared in its turn. */
  gone: Partial<Record<UnsentField, Set<string>>>;
}

export class UnsentTexts {
  /** File -> what is not on disk yet. */
  private readonly waiting = new Map<string, Waiting>();
  /** File -> the texts this window last wrote or was given: what a text still waiting takes the place of. */
  private readonly known = new Map<string, Partial<Record<UnsentField, string>>>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private said = false;

  constructor(
    private readonly dir: string,
    private readonly log: (line: string) => void,
  ) {}

  /** What is kept for `key` in the vault at `root`. */
  read(root: string, key: string): Unsent {
    this.flush();
    this.sweep();
    const file = this.file(root, key);
    const texts = this.current(file);
    // Not what is still waiting: the file has another text for that field.
    const still = this.waiting.get(file)?.texts ?? {};
    this.know(file, Object.fromEntries(Object.entries(texts).filter(([field]) => !still[field as UnsentField])));
    return texts;
  }

  /** Keeps `text`, a moment later: each key press asks for it. */
  write(root: string, key: string, field: UnsentField, text: UnsentText): void {
    this.wait(this.file(root, key), root, key).texts[field] = text;
    this.timer ??= setTimeout(() => this.flush(), WRITE_MS);
  }

  /** Removes the text of `field` if it is still `text`, on disk or on its way there. */
  remove(root: string, key: string, field: UnsentField, text: string): void {
    const file = this.file(root, key);
    const w = this.wait(file, root, key);
    const gone = (w.gone[field] ??= new Set());
    gone.add(text);
    if (w.texts[field]?.text === text) {
      delete w.texts[field];
      // It never got to disk, so the text it was typed on from may still be there.
      const before = this.known.get(file)?.[field];
      if (before !== undefined) {
        gone.add(before);
      }
    }
    this.flush();
  }

  /**
   * The vault has taken `text`, by the page's save `n`: a comment is done with. So is a summary or description, unless
   * more was typed since, which then starts from the saved text. A draft begun after that save was given up does not.
   */
  taken(root: string, key: string, field: UnsentField, text: string, n: unknown): void {
    this.flush();
    const now = this.current(this.file(root, key))[field];
    if (field === 'comment' || (now?.text === text && !now.ahead)) {
      this.remove(root, key, field, text);
    } else if (now?.saving !== undefined && now.saving === n) {
      const { saving: _done, ...rest } = now;
      this.write(root, key, field, { ...rest, base: text });
      this.flush();
    }
  }

  /** Writes and removes what is waiting. What is refused, as while another program has the file open, waits for the next try. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [file, w] of this.waiting) {
      const kept = this.load(file);
      if (!kept) {
        continue;
      }
      const texts = apply(kept, w);
      const same = !Object.keys(w.texts).length && UNSENT_FIELDS.every((f) => texts[f] === kept[f]);
      if (same || this.store(file, w.root, w.key, texts)) {
        this.know(file, w.texts);
        this.waiting.delete(file);
      }
    }
  }

  /** Deletes what a window that ended in the middle of a write left behind. */
  private sweep(): void {
    let names: string[];
    try {
      names = readdirSync(this.dir).filter((n) => TMP_NAME.test(n));
    } catch {
      return; // No folder yet.
    }
    for (const name of names) {
      const tmp = path.join(this.dir, name);
      try {
        if (Date.now() - statSync(tmp).mtimeMs > TMP_MS) {
          rmSync(tmp, { force: true });
        }
      } catch {
        // In use, or gone just now: the next time an item is opened.
      }
    }
  }

  private wait(file: string, root: string, key: string): Waiting {
    const w = this.waiting.get(file) ?? { root, key, texts: {}, gone: {} };
    this.waiting.set(file, w);
    return w;
  }

  private know(file: string, texts: Unsent): void {
    const known = this.known.get(file) ?? {};
    for (const field of UNSENT_FIELDS) {
      known[field] = texts[field]?.text ?? known[field];
    }
    this.known.set(file, known);
  }

  /** What the file has once what is waiting is done. */
  private current(file: string): Unsent {
    const w = this.waiting.get(file);
    const kept = this.load(file) ?? {};
    return w ? apply(kept, w) : kept;
  }

  private file(root: string, key: string): string {
    return path.join(this.dir, `${createHash('sha256').update(vaultItemId(root, key)).digest('hex').slice(0, 32)}.json`);
  }

  /** What the file has; undefined when it is there and can't be read now. */
  private load(file: string): Unsent | undefined {
    let json: string;
    try {
      json = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {};
      }
      this.refused(err);
      return undefined;
    }
    const out: Unsent = {};
    try {
      const { texts } = JSON.parse(json);
      for (const field of UNSENT_FIELDS) {
        const text = parseUnsent(field, texts?.[field]);
        if (text) {
          out[field] = text;
        }
      }
    } catch {
      // A broken file: as none.
    }
    return out;
  }

  private store(file: string, root: string, key: string, texts: Unsent): boolean {
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      if (!Object.keys(texts).length) {
        rmSync(file, { force: true });
        return true;
      }
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify({ root, key, texts }), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // In use: `sweep` deletes it later.
      }
      this.refused(err);
      return false;
    }
  }

  /** Says it once, and the code only: nothing of what was typed. */
  private refused(err: unknown): void {
    if (!this.said) {
      this.said = true;
      this.log(`Agent vault: the unsent text on disk could not be read, written or removed (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    }
  }
}

/** `kept`, with what waits removed and written. */
function apply(kept: Unsent, { texts, gone }: Waiting): Unsent {
  const out: Unsent = { ...kept };
  for (const field of UNSENT_FIELDS) {
    const text = out[field]?.text;
    if (text !== undefined && gone[field]?.has(text)) {
      delete out[field];
    }
  }
  return { ...out, ...texts };
}
