// Counts an API request once when more than one session's log holds it (SA-714). A fork (Claude Code's
// `--fork-session`) starts as a copy of the original's records, message ids included, so its own log says it spent what
// the original did. A log copied by hand says so too. The Overview and API spend add sessions together, so they take
// each session's cost from here. A session's own figures (its card, its transcript) still include what it inherited.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { forkedFromId } from './forks';
import { SessionInfo } from './sessionParser';
import { sessionKey } from './sources';
import { CostByTime, RequestCost, addCost } from './usage';

/** How many sessions it was forked through, as far as the logs say: 0 for one that is no fork. */
function forkDepth(s: SessionInfo, byId: ReadonlyMap<string, SessionInfo>): number {
  const seen = new Set<string>([s.id]);
  const original = (of: SessionInfo | undefined) => of && forkedFromId(of, (id) => byId.get(id));
  let depth = 0;
  // An original whose log is gone still counts as a step: what was forked from it is a fork.
  for (let from = original(s); from !== undefined && !seen.has(from); from = original(byId.get(from))) {
    seen.add(from);
    depth++;
  }
  return depth;
}

/**
 * The order in which sessions claim a request they share: the original first. A fork's log says it is one, but
 * older Claude Code versions (2.1.296) wrote no such record. It copies its first messages with their times, so the
 * start seldom tells, and the file made first comes next. The key and the path settle what is left, so the answer never depends on the order the logs were read in.
 */
function originalFirst(sessions: readonly SessionInfo[], among: readonly SessionInfo[]): SessionInfo[] {
  const byId = new Map<string, SessionInfo>();
  for (const s of sessions) {
    const known = byId.get(s.id);
    if (known?.forkedFrom === undefined && !known?.clearedFrom) {
      byId.set(s.id, s);
    }
  }
  const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const time = (t: number | undefined) => t || Number.MAX_VALUE;
  return among
    .map((s) => ({ s, depth: forkDepth(s, byId) }))
    .sort(
      (a, b) =>
        a.depth - b.depth ||
        time(a.s.startTime) - time(b.s.startTime) ||
        time(a.s.fileCreated) - time(b.s.fileCreated) ||
        text(sessionKey(a.s), sessionKey(b.s)) ||
        text(a.s.filePath, b.s.filePath),
    )
    .map(({ s }) => s);
}

/** Kept per list: API spend is worked out again far more often than the sessions are loaded, always from one list. */
const counted = new WeakMap<readonly SessionInfo[], Map<SessionInfo, CostByTime>>();

/**
 * What each session that shares a request with another counts for when `sessions` are added together: its cost without
 * the requests that belong to a session before it. Sessions that share none are left out: theirs is their own `usage`.
 *
 * A shared request is counted at the highest cost any of the logs gives it. A log cut short mid-reply holds the usage
 * of the reply so far, which is never more than the finished one's.
 */
export function countedOnce(sessions: readonly SessionInfo[]): ReadonlyMap<SessionInfo, CostByTime> {
  const known = counted.get(sessions);
  if (known) {
    return known;
  }
  const holder = new Map<string, SessionInfo>();
  /** The highest cost of each request found in more than one log. */
  const shared = new Map<string, number>();
  const sharing = new Set<SessionInfo>();
  for (const s of sessions) {
    for (const { id } of s.requestCosts ?? []) {
      if (id === undefined) {
        continue;
      }
      const other = holder.get(id);
      if (!other) {
        holder.set(id, s);
      } else if (other !== s) {
        shared.set(id, 0);
        sharing.add(other).add(s);
      }
    }
  }
  const result = new Map<SessionInfo, CostByTime>();
  if (sharing.size) {
    const each = (fn: (r: RequestCost, id: string) => void) => {
      for (const s of sharing) {
        for (const r of s.requestCosts!) {
          if (r.id !== undefined && shared.has(r.id)) {
            fn(r, r.id);
          }
        }
      }
    };
    each((r, id) => shared.set(id, Math.max(shared.get(id)!, r.cost)));
    const claimed = new Set<string>();
    for (const s of originalFirst(sessions, [...sharing])) {
      const own: CostByTime = { daily: {}, monthly: {} };
      for (const r of s.requestCosts!) {
        const cost = r.id === undefined ? undefined : shared.get(r.id);
        if (cost === undefined) {
          addCost(own, r);
        } else if (!claimed.has(r.id!)) {
          claimed.add(r.id!);
          addCost(own, { ...r, cost });
        }
      }
      result.set(s, own);
    }
  }
  counted.set(sessions, result);
  return result;
}
