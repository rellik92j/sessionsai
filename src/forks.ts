// Which session a fork came from, and which forks a session has (SA-733), from the sessions already loaded. A fork is a
// copy of a session that goes on by itself; its own log names the original (`SessionInfo.forkedFrom`). Only a session
// whose log says so is one: older Claude Code versions (2.1.296) wrote no such record, and nothing here guesses.
// A session started with `/clear` in a fork names that fork's original too, so for those other logs decide (SA-764).
// No VS Code imports here, so it can be unit-tested with plain Node.

import { SessionInfo } from './sessionParser';
import { sortTime } from './sessionStore';
import { sessionKey, SessionSource, sourceOf } from './sources';

/** The session a fork came from: its key and title, or neither when no log of it was found. */
export interface ForkOrigin {
  key?: string;
  title?: string;
}

/** A fork of a session, as Session details lists it. */
export interface ForkRow {
  key: string;
  title: string;
  /** When it was last active, ms since epoch. */
  lastTime: number;
}

export interface ForkLinks {
  /** Set for a fork. */
  from?: ForkOrigin;
  /** The sessions forked from this one itself, not from its forks, in the order the sessions come in. */
  forks: ForkRow[];
}

/** A session's id with its tool: an original is looked for among its fork's own kind only, as ids may collide. */
const idIn = (source: SessionSource, id: string) => `${source}:${id}`;

/**
 * The id of the session `s` was forked from; undefined when it is no fork. `find` gives the session with an id, among
 * those of the same tool, or undefined when its log is gone.
 *
 * A record that opens with `clear:P` is one of two things (docs/dev/claude-fork.md section 6): that entry and then P's
 * own list, in the session the `/clear` started; or the list of such a session with a `fork` entry after it, in a fork
 * of it. The logs of the sessions it names tell which:
 *
 * - One of `forks` opens with the same `clear:P`. It came after that `/clear`, so P's list cannot name it: `s` is a fork.
 * - The last of `forks` is there and does not open so. A fork of it would have copied its list, so `s` is none.
 * - The last of `forks` is gone. P's log says whether P itself was forked from it. If not, `s` was.
 * - P's is gone too. Nothing tells, and `s` is not called a fork.
 */
export function forkedFromId(s: SessionInfo, find: (id: string) => SessionInfo | undefined): string | undefined {
  const last = s.clearedFrom?.forks.at(-1);
  if (!s.clearedFrom || last === undefined) {
    return s.forkedFrom;
  }
  const { id: cleared, forks } = s.clearedFrom;
  if (forks.some((id) => find(id)?.clearedFrom?.id === cleared)) {
    return last;
  }
  const before = find(last) ? undefined : find(cleared);
  return before && (before.forkedFrom ?? before.clearedFrom?.forks.at(-1)) !== last ? last : undefined;
}

interface ForkIndex {
  byId: Map<string, SessionInfo>;
  forksOf: Map<string, SessionInfo[]>;
}

/** Kept per list: every card asks, always from one list. */
const indexes = new WeakMap<readonly SessionInfo[], ForkIndex>();

/** The original of `s`, as a key of `byId`, which it is not in when its log is gone. */
function originalIn(byId: ForkIndex['byId'], s: SessionInfo): string | undefined {
  const source = sourceOf(s);
  const id = forkedFromId(s, (other) => byId.get(idIn(source, other)));
  return id === undefined ? undefined : idIn(source, id);
}

function indexOf(sessions: readonly SessionInfo[]): ForkIndex {
  const known = indexes.get(sessions);
  if (known) {
    return known;
  }
  const index: ForkIndex = { byId: new Map(), forksOf: new Map() };
  for (const s of sessions) {
    const id = idIn(sourceOf(s), s.id);
    // Two logs of one session (a folder copied by hand, then changed) share a key, which opens the first.
    if (!index.byId.has(id)) {
      index.byId.set(id, s);
    }
  }
  for (const s of index.byId.values()) {
    const from = originalIn(index.byId, s);
    if (from !== undefined) {
      const forks = index.forksOf.get(from);
      if (forks) {
        forks.push(s);
      } else {
        index.forksOf.set(from, [s]);
      }
    }
  }
  indexes.set(sessions, index);
  return index;
}

/** Where `s` was forked from; undefined for a session that is no fork, as far as its log says. */
export function forkOrigin(s: SessionInfo, sessions: readonly SessionInfo[]): ForkOrigin | undefined {
  const { byId } = indexOf(sessions);
  const id = originalIn(byId, s);
  if (id === undefined) {
    return undefined;
  }
  const from = byId.get(id);
  return from ? { key: sessionKey(from), title: from.title } : {};
}

/**
 * The sessions `s` was copied from, nearest first: its original, then the one that was forked from, and on up. `gone`:
 * the last step names a session whose log was not found. A chain that loops ends before the first one it repeats.
 */
export function originalsOf(s: SessionInfo, sessions: readonly SessionInfo[]): { originals: SessionInfo[]; gone: boolean } {
  const originals: SessionInfo[] = [];
  if (s.forkedFrom === undefined && !s.clearedFrom) {
    return { originals, gone: false };
  }
  const { byId } = indexOf(sessions);
  const seen = new Set([idIn(sourceOf(s), s.id)]);
  for (let id = originalIn(byId, s); id !== undefined && !seen.has(id); ) {
    seen.add(id);
    const from = byId.get(id);
    if (!from) {
      return { originals, gone: true };
    }
    originals.push(from);
    id = originalIn(byId, from);
  }
  return { originals, gone: false };
}

/** Both ways: where `s` was forked from, and its own forks. */
export function forkLinks(s: SessionInfo, sessions: readonly SessionInfo[]): ForkLinks {
  const from = forkOrigin(s, sessions);
  const forks = indexOf(sessions).forksOf.get(idIn(sourceOf(s), s.id)) ?? [];
  return { ...(from ? { from } : {}), forks: forks.map((f) => ({ key: sessionKey(f), title: f.title, lastTime: sortTime(f) })) };
}

/**
 * The label on a fork's card and in its transcript's header, and its tooltip. Not escaped: whoever draws it does that.
 * `opens`: a click opens the original.
 */
export function forkLabel(from: ForkOrigin): { text: string; tip: string; opens: boolean } {
  return from.key !== undefined
    ? { text: `Forked from ${from.title}`, tip: `Forked from "${from.title}": this session started as a copy of that one. Open it`, opens: true }
    : { text: 'Forked, original gone', tip: 'This session started as a copy of another one, whose log is no longer here', opens: false };
}
