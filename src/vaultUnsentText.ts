import { createHash, randomBytes } from 'crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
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

export class UnsentTexts {
  /** File -> what is not written yet. */
  private readonly waiting = new Map<string, { root: string; key: string; texts: Unsent }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private said = false;

  constructor(
    private readonly dir: string,
    private readonly log: (line: string) => void,
  ) {}

  /** What is kept for `key` in the vault at `root`. */
  read(root: string, key: string): Unsent {
    this.flush();
    return this.load(this.file(root, key));
  }

  /** Keeps `text`, a moment later: each key press asks for it. */
  write(root: string, key: string, field: UnsentField, text: UnsentText): void {
    const file = this.file(root, key);
    const w = this.waiting.get(file) ?? { root, key, texts: {} };
    w.texts[field] = text;
    this.waiting.set(file, w);
    this.timer ??= setTimeout(() => this.flush(), WRITE_MS);
  }

  /** Removes the text of `field` if it is still `text`. */
  remove(root: string, key: string, field: UnsentField, text: string): void {
    this.flush();
    const file = this.file(root, key);
    const texts = this.load(file);
    if (texts[field]?.text === text) {
      delete texts[field];
      this.store(file, root, key, texts);
    }
  }

  /**
   * The vault has taken `text`, by the page's save `n`: a comment is done with. So is a summary or description, unless
   * more was typed since, which then starts from the saved text. A draft begun after that save was given up does not.
   */
  taken(root: string, key: string, field: UnsentField, text: string, n: unknown): void {
    const now = this.read(root, key)[field];
    if (field === 'comment' || (now?.text === text && !now.ahead)) {
      this.remove(root, key, field, text);
    } else if (now?.saving !== undefined && now.saving === n) {
      const { saving: _done, ...rest } = now;
      this.write(root, key, field, { ...rest, base: text });
      this.flush();
    }
  }

  /** Writes what is waiting. What can't be written waits for the next try. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const [file, { root, key, texts }] of this.waiting) {
      if (this.store(file, root, key, { ...this.load(file), ...texts })) {
        this.waiting.delete(file);
      }
    }
  }

  private file(root: string, key: string): string {
    return path.join(this.dir, `${createHash('sha256').update(vaultItemId(root, key)).digest('hex').slice(0, 32)}.json`);
  }

  private load(file: string): Unsent {
    const out: Unsent = {};
    try {
      const { texts } = JSON.parse(readFileSync(file, 'utf8'));
      for (const field of UNSENT_FIELDS) {
        const text = parseUnsent(field, texts?.[field]);
        if (text) {
          out[field] = text;
        }
      }
    } catch {
      // None kept, or a file that can't be read: as none.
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
      rmSync(tmp, { force: true });
      if (!this.said) {
        this.said = true;
        // The code only: nothing of what was typed.
        this.log(`Agent vault: unsent text could not be kept on disk (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
      }
      return false;
    }
  }
}
