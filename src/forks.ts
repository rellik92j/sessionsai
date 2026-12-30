// Which session a fork came from, and which forks a session has (SA-733), from the sessions already loaded. A fork is a
// copy of a session that goes on by itself; its own log names the original (`SessionInfo.forkedFrom`). Only a session
// whose log says so is one: older Claude Code versions (2.1.296) wrote no such record, and nothing here guesses.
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

interface ForkIndex {
  byId: Map<string, SessionInfo>;
  forksOf: Map<string, SessionInfo[]>;
}

/** Kept per list: every card asks, always from one list. */
const indexes = new WeakMap<readonly SessionInfo[], ForkIndex>();

function indexOf(sessions: readonly SessionInfo[]): ForkIndex {
  const known = indexes.get(sessions);
  if (known) {
    return known;
  }
  const index: ForkIndex = { byId: new Map(), forksOf: new Map() };
  for (const s of sessions) {
    const id = idIn(sourceOf(s), s.id);
    // Two logs of one session (a folder copied by hand, then changed) share a key, which opens the first.
    if (index.byId.has(id)) {
      continue;
    }
    index.byId.set(id, s);
    if (s.forkedFrom !== undefined) {
      const from = idIn(sourceOf(s), s.forkedFrom);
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
  if (s.forkedFrom === undefined) {
    return undefined;
  }
  const from = indexOf(sessions).byId.get(idIn(sourceOf(s), s.forkedFrom));
  return from ? { key: sessionKey(from), title: from.title } : {};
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
