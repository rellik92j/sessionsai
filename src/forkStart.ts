// How a fork of a Claude Code session starts (SA-737): its id and name, which part of the original it takes, whether it
// is on disk already, and what its tab says. The behaviour of Claude Code this rests on is in docs/dev/claude-fork.md.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readLogTail } from './logTail';
import { chainParent, isUserInterrupt, records, rewoundRecords, startsTurn } from './sessionParser';

/** Where a fork leaves the original: it holds all that comes before the record `before`. */
export interface ForkPoint {
  /** The uuid of the first record it does not hold. */
  before: string;
  /** The uuid of the last one it holds, for `--resume-session-at`. */
  at: string;
}

/** A fork that a tab is to start, or has started. */
export interface ForkDraft {
  /** The original session's id. */
  original: string;
  /**
   * The fork's own id, made here before anything runs and kept from then on, so each start can tell from the disk
   * whether there is a fork yet. Never the original's: Claude Code would then add the turn to the original's log.
   */
  id: string;
  /** The point the user picked. With none the fork takes the whole session but a turn that is still running. */
  point?: ForkPoint;
}

export const newFork = (original: string, point?: ForkPoint): ForkDraft => ({ original, id: randomUUID(), ...(point ? { point } : {}) });

/** What the next process of a fork's chat is to do: fork, go on in the fork there is, or not start at all. */
export type ForkStart = { kind: 'fork'; original: string; id: string; at?: string } | { kind: 'resume'; id: string } | { kind: 'refused'; error: string };

/** What a chat asks of the fork it is to start (ChatOptions). */
export interface ForkSource {
  /** Asked at each start until the fork is known to be there. */
  start: () => ForkStart;
  /** The fork's id if its log is on disk with a message in it. */
  made: () => string | undefined;
}

const FORK_PREFIX = 'Fork: ';

/** The fork's title, which goes to Claude Code as `--name`. A fork of a fork has one prefix. */
export const forkName = (title: string): string => FORK_PREFIX + title.replace(/\s+/g, ' ').trim().replace(/^(?:Fork: )+/, '');

// ---------- the original's log ----------

/** What a fork needs to know of the original, from its log. */
export interface OriginalState {
  /** It has a prompt or a reply. */
  messages: boolean;
  /**
   * The last turn has no ending in the log: the record that started it, and the one before that. No `at` when it is the
   * first turn, so there is nothing before it. Left out when the log doesn't clearly say so: a fork that takes an
   * unfinished turn has a made-up "interrupted" note, and one that leaves out a finished turn lacks it.
   */
  open?: { before: string; at?: string };
  /** A repeating schedule (`/loop` with an interval) was made and not deleted. */
  loop: boolean;
  /** A `/goal` was set, and neither met nor cleared. */
  goal: boolean;
}

/** One main-thread record, as far as openTurn looks at it. */
interface Link {
  parent?: string;
  /** Its own `parentUuid`; `parent` also crosses a compaction. */
  parentUuid?: string;
  starts: boolean;
  /** What it says of its turn when it is the last to say anything: nothing, still running, or over (or not clear). */
  turn: 'silent' | 'open' | 'over';
}

const blocks = (r: any): any[] => (Array.isArray(r.message?.content) ? r.message.content : []);

function turnState(r: any): Link['turn'] {
  if (r.type === 'attachment') {
    return 'silent';
  }
  if (r.type === 'assistant') {
    const tool = r.message?.stop_reason === 'tool_use' || blocks(r).some((b) => b?.type === 'tool_use');
    // A turn does not end on a thinking block. Older versions logged a turn's last text with no stop reason.
    const thinking = r.message?.stop_reason == null && blocks(r).length > 0 && blocks(r).every((b) => b?.type === 'thinking' || b?.type === 'redacted_thinking');
    return tool || thinking ? 'open' : 'over';
  }
  if (r.type !== 'user' || r.isCompactSummary || isUserInterrupt(r)) {
    return 'over';
  }
  if (blocks(r).some((b) => b?.type === 'tool_result')) {
    return 'open';
  }
  if (startsTurn(r)) {
    // A command that Claude Code answers itself (`/context`) is logged with its name first, a skill with its message.
    const text = typeof r.message?.content === 'string' ? r.message.content : '';
    return /^\s*<command-name>/.test(text) ? 'over' : 'open';
  }
  // A skill's text or a hook's words go with the turn they are in. What else has no turn of its own is a command's output.
  return r.isMeta ? 'silent' : 'over';
}

/** The turn that the last record belongs to, when nothing says that it is over. */
function openTurn(links: ReadonlyMap<string, Link>, last: string | undefined): OriginalState['open'] {
  let state: Link['turn'] = 'silent';
  let started: string | undefined;
  const seen = new Set<string>();
  for (let id = last; id !== undefined && !seen.has(id); id = links.get(id)?.parent) {
    seen.add(id);
    const link = links.get(id);
    if (!link) {
      // The chain leads out of the log: what comes before this turn is not known.
      return undefined;
    }
    if (started !== undefined) {
      if (link.starts) {
        // There is an earlier turn. With no parent of its own to name, the fork takes the whole session.
        const at = links.get(started)!.parentUuid;
        return at === undefined ? undefined : { before: started, at };
      }
      continue;
    }
    if (state === 'silent') {
      state = link.turn;
    }
    if (state === 'over') {
      return undefined;
    }
    if (link.starts) {
      started = id;
    }
  }
  return started === undefined || state !== 'open' ? undefined : { before: started };
}

/** Reads the original's log for what a fork of it needs to know. */
export function readOriginal(text: string): OriginalState {
  const cut = rewoundRecords(text);
  const links = new Map<string, Link>();
  let last: string | undefined;
  let messages = false;
  let goal = false;
  /** CronCreate and CronDelete calls whose result has not come, by call id. */
  const calls = new Map<string, { create: boolean; id?: string }>();
  const jobs = new Set<string>();
  for (const r of records(text)) {
    if (!r || typeof r !== 'object' || r.isSidechain || typeof r.uuid !== 'string') {
      continue;
    }
    // A rewind leaves a schedule and a goal as they are, so its records count for those.
    if (r.type === 'attachment' && r.attachment?.type === 'goal_status') {
      goal = r.attachment.met === false;
    }
    for (const b of blocks(r)) {
      if (b?.type === 'tool_use' && typeof b.id === 'string' && (b.name === 'CronCreate' || b.name === 'CronDelete') && b.input?.recurring !== false) {
        calls.set(b.id, { create: b.name === 'CronCreate', id: b.input?.id });
      }
      const call = b?.type === 'tool_result' ? calls.get(b.tool_use_id) : undefined;
      if (call) {
        calls.delete(b.tool_use_id);
        if (!b.is_error && call.create) {
          jobs.add(typeof r.toolUseResult?.id === 'string' ? r.toolUseResult.id : b.tool_use_id);
        } else if (!b.is_error && call.id !== undefined) {
          jobs.delete(call.id);
        }
      }
    }
    if (cut?.has(r.uuid) || !['user', 'assistant', 'attachment', 'system'].includes(r.type)) {
      continue;
    }
    const starts = startsTurn(r) !== undefined;
    messages ||= starts || r.type === 'assistant';
    links.set(r.uuid, {
      parent: chainParent(r),
      ...(typeof r.parentUuid === 'string' && r.parentUuid ? { parentUuid: r.parentUuid } : {}),
      starts,
      turn: turnState(r),
    });
    last = r.uuid;
  }
  const open = openTurn(links, last);
  return { messages, ...(open ? { open } : {}), loop: jobs.size > 0, goal };
}

/** What the original is like now: its log's text (undefined once it is gone), and whether something works on it. */
export interface OriginalNow {
  text: string | undefined;
  /**
   * A chat in this window runs a turn of it, or a live process says that it is at work or does not say. It does not
   * tell by itself: a process can still say so after the turn is logged. Nor does a turn with no ending in the log: with
   * nothing at work it was cut short, and a fork takes it, as a resume does.
   */
  working: boolean;
}

/** What a fork takes of the original: all of it, all before `point`, or nothing, for the reason given. */
export type ForkExtent = { point?: ForkPoint; state: OriginalState } | { refused: string };

/** What the fork would take if it started now. `leavesOut`: a turn that is still running in the original stays out. */
export function forkExtent(fork: ForkDraft, now: OriginalNow): ForkExtent & { leavesOut?: boolean } {
  if (now.text === undefined) {
    return { refused: FORK_ORIGINAL_GONE };
  }
  const state = readOriginal(now.text);
  if (!state.messages) {
    return { refused: FORK_NO_MESSAGES };
  }
  if (fork.point) {
    return { point: fork.point, state };
  }
  if (!now.working || !state.open) {
    return { state };
  }
  const { before, at } = state.open;
  return at === undefined ? { refused: FORK_FIRST_TURN } : { point: { before, at }, state, leavesOut: true };
}

// ---------- the fork's own log ----------

/** A fork's log on disk. */
export interface ForkLog {
  file: string;
  /** It holds a message, so Claude Code can resume it. A process killed as it began the log leaves one without. */
  messages: boolean;
}

const CHUNK = 1024 * 1024;

/** Whether a log has a prompt or a reply in it. Reads no further than the first. */
function holdsMessage(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(CHUNK);
    let rest = '';
    for (let read = 0; (read = fs.readSync(fd, buf, 0, CHUNK, null)) > 0; ) {
      // A character cut in two at a chunk's end can only spoil text, not the fields looked at.
      const lines = (rest + buf.toString('utf8', 0, read)).split('\n');
      rest = lines.pop() ?? '';
      if (lines.some(isMessage)) {
        return true;
      }
    }
    return isMessage(rest);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function isMessage(line: string): boolean {
  if (!line.includes('"user"') && !line.includes('"assistant"')) {
    return false;
  }
  try {
    const r = JSON.parse(line);
    return (r?.type === 'user' || r?.type === 'assistant') && typeof r.uuid === 'string' && !r.isSidechain;
  } catch {
    return false;
  }
}

/**
 * The log of the fork `id`: in the folder of the original's log `original` first, then in the other project folders
 * beside it, since a process started in another folder writes it there.
 */
export function findForkLog(id: string, original: string): ForkLog | undefined {
  const own = path.dirname(original);
  const projects = path.dirname(own);
  const beside = path.join(own, `${id}.jsonl`);
  if (fs.existsSync(beside)) {
    return { file: beside, messages: holdsMessage(beside) };
  }
  let folders: string[] = [];
  try {
    folders = fs.readdirSync(projects);
  } catch {
    // The original's folder is all there is to look in.
  }
  const file = folders.map((f) => path.join(projects, f, `${id}.jsonl`)).find((f) => fs.existsSync(f));
  return file === undefined ? undefined : { file, messages: holdsMessage(file) };
}

/**
 * The end of the fork's log, for the chat to tell whether a message ran (LogReader). While there is none it is empty
 * rather than unreadable: nothing has been logged.
 */
export function readForkTail(fork: ForkDraft, original: string, since: number): string | undefined {
  const log = findForkLog(fork.id, original);
  return log ? readLogTail(log.file, since) : '';
}

/**
 * How the next process of the fork's chat starts: it resumes the fork if there is one, and makes it if not. So however
 * a process ended, there is one fork or none. A log with no message in it can be neither resumed nor made again under
 * its id, so the fork gets a new one (`fork.id` changes). Not to be asked while a process that may still write the log
 * is there.
 */
export function forkStart(fork: ForkDraft, find: (id: string) => ForkLog | undefined, now: () => OriginalNow): ForkStart {
  const log = find(fork.id);
  if (log?.messages) {
    return { kind: 'resume', id: fork.id };
  }
  if (log) {
    fork.id = randomUUID();
  }
  const extent = forkExtent(fork, now());
  if ('refused' in extent) {
    return { kind: 'refused', error: extent.refused };
  }
  return { kind: 'fork', original: fork.original, id: fork.id, ...(extent.point ? { at: extent.point.at } : {}) };
}

// ---------- what Claude Code says ----------

/** Whether a chat process's stderr says that the id given with `--session-id` has a log already. */
export const sessionIdInUse = (stderr: readonly string[]): boolean => stderr.some((l) => /\bsession id\b.*\bis already in use\b/i.test(l));

// ---------- wording ----------

export const FORK_FIRST_TURN = "There is nothing to fork yet: Claude is still answering this session's first message.";
export const FORK_NO_MESSAGES = 'There is nothing to fork yet: this session has no messages.';
export const FORK_ORIGINAL_GONE = "The fork was not started: the original session's log is gone.";
export const FORK_SAME_ID = "The fork was not started: it would have had the original session's id.";
export const FORK_STILL_STARTING = 'The fork was not started: the Claude Code process that was to start it has not exited yet. Try again in a moment.';
const BACK_IN_BOX = ' Your message is back in the box.';

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Claude Code made no fork, and why. `back`: the message is in the box again. */
export const forkFailed = (why: string, back: boolean): string => `The fork was not started: ${sentence(why)}${back ? BACK_IN_BOX : ''}`;

/** Claude Code can't go on in a fork that was there, and why. */
export const forkResumeFailed = (why: string, back: boolean): string => `Claude Code could not go on in this fork: ${sentence(why)}${back ? BACK_IN_BOX : ''}`;

/** Claude Code would not make the fork a second time: there is one, though its log was not found. */
export const forkExists = (back: boolean): string => `This fork has been started before.${back ? `${BACK_IN_BOX} Send it again to go on in the fork.` : ''}`;

/** What the tab says while the fork has not started. */
export function forkNotice(is: { leavesOut?: boolean; background?: boolean; loop?: boolean; goal?: boolean }): string {
  return [
    'This fork has not started. Your first message starts it as a new session with the conversation above. The original does not change. Both sessions work on the same files.',
    ...(is.leavesOut ? ['Claude is still replying in the original. That turn is not part of the fork.'] : []),
    ...(is.background ? ["The original's background work stays with the original."] : []),
    ...(is.loop ? ['The original has a /loop schedule, which the fork may run too.'] : []),
    ...(is.goal ? ['The original has a /goal, which the fork may work on too.'] : []),
  ].join(' ');
}
