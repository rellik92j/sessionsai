// The skills a Copilot CLI Chat here tab's `/` menu offers (SA-339). Copilot CLI runs no slash command sent on stdin,
// but a skill named in the message (`/name` at the start, or later on) is one its model loads through its `skill` tool
// (docs/dev/copilot-chat.md, "Skills from Chat here"). The list comes from `copilot skill list --json`, run in the
// session's folder (no model call), and each turn's `session.skills_loaded` event refreshes it. Left out: Copilot CLI's
// built-in skills, disabled ones, and those whose SKILL.md says `disable-model-invocation: true` (the model does not
// load them, so the name went to the model as text) or `user-invocable: false`.
// In a folder whose chats run untrusted (copilotTrust.ts) only the user's own skills are offered, as only those load.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { closeSync, openSync, readSync } from 'fs';
import * as path from 'path';
import { inRepository, ownSkillFolders } from './copilotTrust';
import { isInside } from './format';

/** One skill the menu offers. */
export interface CopilotSkill {
  /** What follows the `/`. */
  name: string;
  description?: string;
  /** Loads only in a trusted folder: not one of the user's own (ownSkill). */
  needsTrust?: true;
  /** One of the user's own whose name an earlier row with `needsTrust` has: offered only where that one is not. */
  shadowed?: true;
}

/** How long `copilot skill list --json` may take before the list is given up on. */
export const COPILOT_SKILLS_TIMEOUT_MS = 10_000;
/** More output than `skill list --json` prints for any sane number of skills: anything past it is not read. */
export const COPILOT_SKILLS_MAX_BYTES = 2 * 1024 * 1024;
/** How long a failed read is kept before the next request for the list reads it again. */
export const COPILOT_SKILLS_RETRY_MS = 60_000;
/** A list read this long ago is read again, in the background, the next time a tab asks for it. */
export const COPILOT_SKILLS_STALE_MS = 10 * 60_000;
/** At most this many skills are kept, so an odd list cannot flood the page. */
const MAX_SKILLS = 500;
/** A description is cut to this many characters, as the Claude Code menu's are (slashCommands.ts MAX_DESCRIPTION). */
const MAX_DESCRIPTION = 300;
/** How much of a SKILL.md is read for its frontmatter. */
const FRONTMATTER_BYTES = 16 * 1024;
/** A name as the `/` menu takes them (slashCommands.ts NAME): `review`, `my-skill`, `plugin:skill`. */
const NAME = /^[A-Za-z0-9][\w.:-]{0,79}$/;

/** What a SKILL.md's frontmatter says about who may run the skill. */
export interface SkillFlags {
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
}

/** Reads a skill's SKILL.md frontmatter; undefined when it cannot be read. Injectable for tests. */
export type FlagReader = (skillPath: string) => SkillFlags | undefined;

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** `v` on one line, trimmed and cut to `max` characters (the last one an ellipsis); undefined when it is no text. */
function oneLine(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') {
    return undefined;
  }
  const t = v.replace(/\s+/g, ' ').trim();
  if (!t) {
    return undefined;
  }
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** A YAML scalar's boolean: `true`/`false`, quoted or not, any case, with a trailing comment; undefined otherwise. */
function yamlBool(raw: string): boolean | undefined {
  const v = raw
    .replace(/\s+#.*$/, '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim()
    .toLowerCase();
  return v === 'true' ? true : v === 'false' ? false : undefined;
}

/**
 * The flags a SKILL.md's frontmatter sets: the `---` block at its very top (after a byte-order mark), CRLF or LF. A
 * text with no frontmatter, or with neither key, gives `{}`.
 */
export function parseSkillFlags(text: string): SkillFlags {
  if (typeof text !== 'string') {
    return {};
  }
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') {
    return {};
  }
  const flags: SkillFlags = {};
  for (const line of lines.slice(1)) {
    if (line.trim() === '---') {
      break;
    }
    const m = /^(disable-model-invocation|user-invocable)\s*:(.*)$/.exec(line);
    const value = m ? yamlBool(m[2]) : undefined;
    if (m && value !== undefined) {
      if (m[1] === 'disable-model-invocation') {
        flags.disableModelInvocation = value;
      } else {
        flags.userInvocable = value;
      }
    }
  }
  return flags;
}

/** A path on another machine (`\\server\share`, `//server/share`): never read, as reading it could reach the network. */
const NETWORK_PATH = /^(\\\\|\/\/)/;

/**
 * The flags of the skill at `skillPath`: Copilot CLI gives its folder (`skill list`) or, it may be, its SKILL.md. Reads
 * the first FRONTMATTER_BYTES only. Undefined when the path is not absolute, is a network path, or cannot be read.
 */
export function readSkillFlags(skillPath: string): SkillFlags | undefined {
  if (typeof skillPath !== 'string' || !path.isAbsolute(skillPath) || NETWORK_PATH.test(skillPath)) {
    return undefined;
  }
  const file = /\.md$/i.test(skillPath) ? skillPath : path.join(skillPath, 'SKILL.md');
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(FRONTMATTER_BYTES);
    const n = readSync(fd, buf, 0, FRONTMATTER_BYTES, 0);
    return parseSkillFlags(buf.subarray(0, n).toString('utf8'));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  }
}

/**
 * The paths of the skills in `entries` that come from a folder the user added and are in the repository of `folder`, so
 * the session has them with trust only (inRepository). One in the user's own skill folders is theirs, wherever it links to.
 */
export function skillsInRepository(entries: unknown, folder: string, own: readonly string[] = ownSkillFolders(folder)): Promise<ReadonlySet<string>> {
  const paths = (Array.isArray(entries) ? entries : []).flatMap((e) => {
    const o = obj(e);
    return o?.source === 'custom' && typeof o.path === 'string' && !own.some((d) => isInside(o.path as string, d)) ? [o.path] : [];
  });
  return inRepository(folder, paths);
}

/**
 * Whether an entry is one of the user's own skills, which load in a folder that is not trusted too: `personal-copilot`,
 * `personal-agents`, or `custom` (a folder the user added, and every one the chat names itself) when it is in one of
 * `folders` and not in `held`. A list gives a skill's path and not the entry it came from, so one that is in none of
 * the folders a session has without trust (one from a relative entry, say) is not. Nor is one that gives no full path, a
 * project's, a plugin's or one of any source not known here.
 */
function ownSkill(source: unknown, skillPath: unknown, held: ReadonlySet<string>, folders: readonly string[]): boolean {
  if (source === 'custom') {
    return typeof skillPath === 'string' && path.isAbsolute(skillPath) && !held.has(skillPath) && folders.some((d) => isInside(path.resolve(skillPath), d));
  }
  return typeof source === 'string' && source.startsWith('personal');
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The skills of a list of entries as Copilot CLI writes them, in its order: from `skill list --json`
 * (`{name, description, source, path, enabled}`) or a `session.skills_loaded` event (`{name, commandName,
 * description, source, userInvocable, enabled, path}`). Kept: an entry with a valid name that is not built in
 * (`source: "builtin"`), not disabled (`enabled: false`), not marked `userInvocable: false`, and whose SKILL.md (read
 * with `flags`) does not say `disable-model-invocation: true` or `user-invocable: false`. A SKILL.md that cannot be
 * read keeps the skill. The name is `commandName` when it is a valid one, else `name`; a name seen already is skipped,
 * unless only this one is the user's own (`shadowed`). For `needsTrust`: `held` is what skillsInRepository found, and
 * `folders` the skill folders a session has without trust.
 */
export function copilotSkillsFrom(entries: unknown, flags: FlagReader = readSkillFlags, held = NONE, folders: readonly string[] = []): CopilotSkill[] {
  if (!Array.isArray(entries)) {
    return [];
  }
  const out: CopilotSkill[] = [];
  const seen = new Map<string, CopilotSkill>();
  for (const e of entries) {
    const o = obj(e);
    if (!o || o.source === 'builtin' || o.enabled === false || o.userInvocable === false) {
      continue;
    }
    const name = typeof o.commandName === 'string' && NAME.test(o.commandName) ? o.commandName : typeof o.name === 'string' && NAME.test(o.name) ? o.name : undefined;
    const first = name === undefined ? undefined : seen.get(name.toLowerCase());
    const own = ownSkill(o.source, o.path, held, folders);
    if (!name || (first && !(own && first.needsTrust))) {
      continue;
    }
    const f = typeof o.path === 'string' ? flags(o.path) : undefined;
    if (f?.disableModelInvocation === true || f?.userInvocable === false) {
      continue;
    }
    const description = oneLine(o.description, MAX_DESCRIPTION);
    const row: CopilotSkill = { name, ...(description ? { description } : {}), ...(own ? {} : { needsTrust: true }), ...(first ? { shadowed: true } : {}) };
    seen.set(name.toLowerCase(), row);
    out.push(row);
    if (out.length >= MAX_SKILLS) {
      break;
    }
  }
  return out;
}

/** The JSON array in `copilot skill list --json`'s output; undefined when the text is none. */
function listEntries(text: string): unknown[] | undefined {
  if (typeof text !== 'string') {
    return undefined;
  }
  try {
    const v: unknown = JSON.parse(text.replace(/^﻿/, '').trim());
    return Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The skills in `copilot skill list --json`'s output: a JSON array (copilotSkillsFrom). Undefined when the text is not
 * a JSON array (an error, an older Copilot CLI with no `skill list`), so a failed read is told apart from no skills.
 */
export function parseCopilotSkillList(text: string, flags: FlagReader = readSkillFlags, held = NONE, folders: readonly string[] = []): CopilotSkill[] | undefined {
  const entries = listEntries(text);
  return entries && copilotSkillsFrom(entries, flags, held, folders);
}

/** The skills in a `session.skills_loaded` event's `data` (`{skills: […]}`); undefined when it has no `skills` array. */
export function skillsFromSkillsLoaded(data: unknown, flags: FlagReader = readSkillFlags, held = NONE, folders: readonly string[] = []): CopilotSkill[] | undefined {
  const skills = obj(data)?.skills;
  return Array.isArray(skills) ? copilotSkillsFrom(skills, flags, held, folders) : undefined;
}

/** Whether two lists are the same, so a turn that reports the list it had changes nothing. */
export function sameSkills(a: CopilotSkill[] | undefined, b: CopilotSkill[] | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/** The skills of the list a folder has, given the skill folders a session there has without trust; undefined for no list. */
type List = (folders: readonly string[]) => CopilotSkill[] | undefined;

type Entry = { skills: CopilotSkill[]; list?: List; folders?: readonly string[]; untrusted?: boolean; loads?: number; readAt?: number; pending?: Promise<void>; failedAt?: number };

/** What the menu offers of a folder's skills. */
const offered = (entry: Entry): CopilotSkill[] => entry.skills.filter((s) => (entry.untrusted ? !s.needsTrust : !s.shadowed));

/**
 * The skills of each folder, kept for the window. Nothing is read until the `/` menu is opened in a tab of the folder
 * (`ask`), so opening a Copilot CLI tab starts no process. `ask` reads the list when it never was, when it is
 * COPILOT_SKILLS_STALE_MS old (so a skill added since shows), and COPILOT_SKILLS_RETRY_MS after a read failed; one read
 * per folder at a time. `set` takes a turn's own list, which
 * counts as read. `peek` is the list as known, with no read. `read` runs `copilot skill list --json` in the folder and
 * resolves to its stdout, or rejects. `onChange` is called when a folder's list changes, so its tabs can be sent it.
 * `setTrusted` says how the folder's latest chat runs, and which skill folders it has without trust: while it is
 * untrusted, `peek` leaves out what needs trust, whichever way the list came and also when it came first, since
 * `skill list` names a project's skills in any folder.
 * `now` is the clock, for tests.
 */
export class CopilotSkillCatalog {
  private entries = new Map<string, Entry>();

  constructor(
    private readonly read: (folder: string) => Promise<string>,
    private readonly onChange: (folder: string) => void,
    private readonly log: (line: string) => void = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly flags: FlagReader = readSkillFlags,
  ) {}

  /** The folder's skills as known now (empty when none were read); reads nothing. */
  peek(folder: string): CopilotSkill[] {
    const entry = this.entries.get(folder);
    return entry ? offered(entry) : [];
  }

  /** A chat in `folder` was set up trusted, or not: the menu offers what it loads. `folders` are its skill folders without trust. */
  setTrusted(folder: string, trusted: boolean, folders: readonly string[]): void {
    const entry = this.entries.get(folder) ?? { skills: [] };
    this.entries.set(folder, entry);
    this.change(folder, entry, () => {
      entry.untrusted = !trusted;
      entry.folders = folders;
      entry.skills = entry.list?.(folders) ?? entry.skills;
    });
  }

  /** The `/` menu opened in a tab of `folder`: its list is read when it is due (see the class). */
  ask(folder: string): void {
    let entry = this.entries.get(folder);
    if (!entry) {
      entry = { skills: [] };
      this.entries.set(folder, entry);
    }
    if (entry.pending) {
      return;
    }
    const now = this.now();
    if (entry.failedAt !== undefined) {
      if (now - entry.failedAt < COPILOT_SKILLS_RETRY_MS) {
        return;
      }
      this.log(`copilot skill list in ${folder}: reading it again after the last read failed.`);
    } else if (entry.readAt !== undefined && now - entry.readAt < COPILOT_SKILLS_STALE_MS) {
      return;
    }
    this.start(folder, entry);
  }

  /** A turn in `folder` reported the skills it loaded: they are the folder's list from now on. */
  set(folder: string, list: List): void {
    const entry = this.entries.get(folder) ?? { skills: [] };
    this.entries.set(folder, entry);
    // As fresh as a read: the next `/` reads nothing until the list is old.
    entry.readAt = this.now();
    entry.failedAt = undefined;
    this.replace(folder, entry, list);
  }

  /** `set`, from a `session.skills_loaded` event's data, once it is known which skills need trust. The latest event wins. */
  async loaded(folder: string, data: unknown): Promise<void> {
    const entry = this.entries.get(folder) ?? { skills: [] };
    this.entries.set(folder, entry);
    const load = (entry.loads = (entry.loads ?? 0) + 1);
    const held = await skillsInRepository(obj(data)?.skills, folder);
    if (Array.isArray(obj(data)?.skills) && entry.loads === load) {
      this.set(folder, (folders) => skillsFromSkillsLoaded(data, this.flags, held, folders));
    }
  }

  /** Takes `list` as the folder's. False, with nothing changed, when it is none. */
  private replace(folder: string, entry: Entry, list: List): boolean {
    const skills = list(entry.folders ?? []);
    if (!skills) {
      return false;
    }
    this.change(folder, entry, () => {
      entry.list = list;
      entry.skills = skills;
    });
    return true;
  }

  /** Runs `apply` on the entry, and tells when what the menu offers is another list after it. */
  private change(folder: string, entry: Entry, apply: () => void): void {
    const before = offered(entry);
    apply();
    if (!sameSkills(before, offered(entry))) {
      this.onChange(folder);
    }
  }

  private start(folder: string, entry: Entry): void {
    entry.failedAt = undefined;
    let run: Promise<string>;
    try {
      run = this.read(folder);
    } catch (err) {
      run = Promise.reject(err);
    }
    const pending = run.then(
      async (text) => {
        const held = await skillsInRepository(listEntries(text), folder);
        if (!this.replace(folder, entry, (folders) => parseCopilotSkillList(text, this.flags, held, folders))) {
          entry.failedAt = this.now();
          this.log(`copilot skill list in ${folder}: its output is not a list.`);
          return;
        }
        entry.readAt = this.now();
        this.log(`copilot skill list in ${folder}: ${entry.skills.length} skill${entry.skills.length === 1 ? '' : 's'} to offer.`);
      },
      (err: unknown) => {
        entry.failedAt = this.now();
        this.log(`copilot skill list in ${folder} failed: ${err instanceof Error ? err.message : String(err)}`);
      },
    );
    entry.pending = pending;
    void pending.then(() => {
      if (entry.pending === pending) {
        entry.pending = undefined;
      }
    });
  }

  /** Resolves once the read for `folder`, if one runs, has an answer. For tests. */
  settled(folder: string): Promise<void> {
    return this.entries.get(folder)?.pending ?? Promise.resolve();
  }
}
