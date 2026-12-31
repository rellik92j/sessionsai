// How a fork of a Claude Code session starts (SA-737): its id and name, which part of the original it takes, whether it
// is on disk already, and what its tab says. The behaviour of Claude Code this rests on is in docs/dev/claude-fork.md.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readLogTail } from './logTail';
import { ideContextPlaceholder } from './editorContext';
import { chainParent, ForkChain, imagesLabel, isUserInterrupt, LINKED_TYPES, type LoggedImage, records, rewoundRecords, startsTurn, type TranscriptEntry } from './sessionParser';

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
  /**
   * The id under which Claude Code has the fork by its own word: a turn ended in it, or it would not fork into that id a
   * second time. The next process resumes it even if its log is not found.
   */
  known?: string;
  /**
   * The pids of processes that may still be making the fork: killed, with no exit reported. Kept here, as this is, for
   * every chat of the tab: an ended one is followed by a new one.
   */
  left: Set<number>;
}

export const newFork = (original: string, point?: ForkPoint): ForkDraft => ({ original, id: randomUUID(), left: new Set(), ...(point ? { point } : {}) });

/**
 * What the next process of a fork's chat is to do: fork, go on in the fork there is, or not start at all. `found`: its
 * log says that it is there, and not only Claude Code.
 */
export type ForkStart = { kind: 'fork'; original: string; id: string; at?: string } | { kind: 'resume'; id: string; found: boolean } | { kind: 'refused'; error: string };

/**
 * What a fork's log holds: a message, so there is a fork that Claude Code can resume; none, which is also said when there
 * is no log; or it could not be read just now, and then nothing may be concluded.
 */
export type ForkHolds = 'message' | 'none' | 'unreadable';

/** What a chat asks of the fork it is to start (ChatOptions). */
export interface ForkSource {
  /** What the chat learns of the fork is kept in it. */
  draft: ForkDraft;
  /** Asked at each start until the fork's log was found. */
  start: () => ForkStart;
  /** What the fork's log holds now. */
  look: () => ForkHolds;
}

const FORK_PREFIX = 'Fork: ';

/** The fork's title, which goes to Claude Code as `--name`. A fork of a fork has one prefix. */
export const forkName = (title: string): string => FORK_PREFIX + title.replace(/\s+/g, ' ').trim().replace(/^(?:Fork: )+/, '');

/** A message picked to fork before (Fork from here): the point, and what goes in the fork's message box. */
export interface ForkPick {
  point: ForkPoint;
  text: string;
  images: readonly LoggedImage[];
}

/** The message of the session's transcript whose Rewind and Fork buttons name `id`; or why there can be no fork there. */
export function forkPick(entries: readonly TranscriptEntry[], id: string): ForkPick | { refused: string } {
  const entry = entries.find((e) => e.role === 'user' && e.uuid === id);
  if (!entry?.forkAt) {
    return { refused: FORK_POINT_GONE };
  }
  const { before, at, compacted } = entry.forkAt;
  if (compacted) {
    return { refused: FORK_POINT_COMPACTED };
  }
  const images = entry.images ?? [];
  // What the transcript shows for images, or for a prompt of nothing but its editor context, was never typed.
  const shown = [imagesLabel(images.length || 1), ...(entry.context ? [ideContextPlaceholder(entry.context)] : [])];
  const first = entry.parts[0];
  const text = first?.kind === 'text' ? first.text : '';
  return { point: { before, at }, text: shown.includes(text) && (images.length || entry.context) ? '' : text, images };
}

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
  /** What became of the point that was picked, when one was given. `loop` and `goal` are then those from before it. */
  point?: PickedPoint;
}

/** A point that was picked (Fork from here), by the original's log now. */
export interface PickedPoint {
  /** The conversation has it: Claude Code finds no point that a rewind cut. */
  stands: boolean;
  /**
   * The original was compacted after it. 'full': a fork there has all that came before. 'since': it was compacted before
   * the message as well, so the fork has that summary and all since. 'kept': the compaction kept the record `at`, and Claude
   * Code then gives a fork at it the summary and not what came before (docs/dev/claude-fork.md section 3).
   */
  compacted?: 'full' | 'since' | 'kept';
  /** The turn before the message has no ending by then, as for a message sent into a running turn. */
  half: boolean;
}

/** One main-thread record, as far as openTurn looks at it. */
interface Link {
  parent?: string;
  /** By its own `parentUuid`; `parent` also crosses a compaction. Both step over `progress` records. */
  parentUuid?: string;
  starts: boolean;
  /** What it says of its turn when it is the last to say anything: nothing, still running, or over (or not clear). */
  turn: 'silent' | 'open' | 'over';
  /** A reply that ends a turn by its own word, for the turn it is in however late the records are that follow. */
  ends: boolean;
}

/** Attachments that end a turn after a tool's result: a hook said not to go on, or `--max-turns` was reached. */
const ENDINGS = new Set(['hook_stopped_continuation', 'max_turns_reached']);

/** The stop reasons with which the turn goes on. */
const GOES_ON = new Set(['tool_use', 'pause_turn']);

const blocks = (r: any): any[] => (Array.isArray(r.message?.content) ? r.message.content : []);

function turnState(r: any): Link['turn'] {
  if (r.type === 'attachment') {
    return ENDINGS.has(r.attachment?.type) ? 'over' : 'silent';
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

/**
 * The turn that the last record belongs to, when nothing says that it is over. A reply that ended it counts wherever it is
 * after the turn's start: a record that comes late can follow on from one before the reply.
 */
function openTurn(links: ReadonlyMap<string, Link>, last: string | undefined): OriginalState['open'] {
  const open = openChain(links, last);
  const order = open ? [...links.keys()] : [];
  return open && order.slice(order.indexOf(open.before)).some((id) => links.get(id)!.ends) ? undefined : open;
}

function openChain(links: ReadonlyMap<string, Link>, last: string | undefined): OriginalState['open'] {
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

/** Reads the original's log for what a fork of it needs to know. `point`: where it is to leave the original, when picked. */
export function readOriginal(text: string, point?: ForkPoint): OriginalState {
  const cut = rewoundRecords(text);
  const links = new Map<string, Link>();
  let last: string | undefined;
  let messages = false;
  let goal = false;
  /** CronCreate and CronDelete calls whose result has not come, by call id. */
  const calls = new Map<string, { create: boolean; id?: string }>();
  const jobs = new Set<string>();
  /** The record `point.before` has come. */
  let passed = false;
  let compacted: PickedPoint['compacted'];
  let compactedBefore = false;
  const chain = new ForkChain();
  for (const r of records(text)) {
    if (!r || typeof r !== 'object' || r.isSidechain || typeof r.uuid !== 'string') {
      continue;
    }
    chain.add(r);
    if (point && !passed) {
      passed = r.uuid === point.before && chain.at(r) === point.at;
    }
    if (r.subtype === 'compact_boundary' && !cut?.has(r.uuid)) {
      if (passed) {
        compacted = compacted === 'kept' || chain.kept(r)(point!.at) ? 'kept' : compactedBefore ? 'since' : 'full';
      } else {
        compactedBefore = true;
      }
    }
    // A rewind leaves a schedule and a goal as they are, so its records count for those.
    if (!passed && r.type === 'attachment' && r.attachment?.type === 'goal_status') {
      goal = r.attachment.met === false;
    }
    for (const b of passed ? [] : blocks(r)) {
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
    if (cut?.has(r.uuid) || !LINKED_TYPES.has(r.type)) {
      continue;
    }
    const starts = startsTurn(r) !== undefined;
    messages ||= starts || r.type === 'assistant';
    const parentUuid = typeof r.parentUuid === 'string' && r.parentUuid ? chain.past(r.parentUuid) : undefined;
    links.set(r.uuid, {
      parent: chain.past(chainParent(r)),
      ...(parentUuid !== undefined ? { parentUuid } : {}),
      starts,
      turn: turnState(r),
      ends: r.type === 'assistant' && typeof r.message?.stop_reason === 'string' && !GOES_ON.has(r.message.stop_reason),
    });
    last = r.uuid;
  }
  const open = openTurn(links, last);
  const picked = point && { stands: passed && links.has(point.at), ...(compacted ? { compacted } : {}), half: !!openChain(links, point.at) };
  return { messages, ...(open ? { open } : {}), loop: jobs.size > 0, goal, ...(picked ? { point: picked } : {}) };
}

/** What the original is like now: its log's text (undefined once it is gone), and whether something works on it. */
export interface OriginalNow {
  text: string | undefined;
  /** It is there, but could not be read. */
  unreadable?: boolean;
  /**
   * A chat in this window runs a turn of it, or a live process says that it is at work or does not say. It does not
   * tell by itself: a process can still say so after the turn is logged. Nor does a turn with no ending in the log: with
   * nothing at work it was cut short, and a fork takes it, as a resume does.
   */
  working: boolean;
}

/** Reads the original for forkExtent and forkStart. */
export function originalNow(file: string, working: boolean): OriginalNow {
  try {
    return { text: fs.readFileSync(file, 'utf8'), working };
  } catch {
    return { text: undefined, ...(mayExist(file) ? { unreadable: true } : {}), working };
  }
}

/** What a fork takes of the original: all of it, all before `point`, or nothing, for the reason given. */
export type ForkExtent = { point?: ForkPoint; state: OriginalState } | { refused: string };

/** What the fork would take if it started now. `leavesOut`: a turn that is still running in the original stays out. */
export function forkExtent(fork: ForkDraft, now: OriginalNow): ForkExtent & { leavesOut?: boolean } {
  if (now.text === undefined) {
    return { refused: now.unreadable ? FORK_ORIGINAL_UNREADABLE : FORK_ORIGINAL_GONE };
  }
  const state = readOriginal(now.text, fork.point);
  if (fork.point) {
    // Never the whole session instead: with a point that is no longer good there is no fork.
    if (!state.point?.stands) {
      return { refused: FORK_POINT_GONE };
    }
    return state.point.compacted === 'kept' ? { refused: FORK_POINT_COMPACTED } : { point: fork.point, state };
  }
  if (!state.messages) {
    return { refused: FORK_NO_MESSAGES };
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
  /** A process killed as it began the log leaves one with no message. */
  holds: ForkHolds;
}

const CHUNK = 1024 * 1024;

const errorCode = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** Whether a file is there. One that can't be asked about may be. */
function mayExist(file: string): boolean {
  try {
    fs.statSync(file);
    return true;
  } catch (err) {
    return errorCode(err) !== 'ENOENT' && errorCode(err) !== 'ENOTDIR';
  }
}

/** Whether a log has a prompt or a reply in it. Reads no further than the first. */
function whatItHolds(file: string): ForkHolds {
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
        return 'message';
      }
    }
    return isMessage(rest) ? 'message' : 'none';
  } catch {
    // Another program may have it open for itself alone (EBUSY). That is no log without a message.
    return 'unreadable';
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
  if (mayExist(beside)) {
    return { file: beside, holds: whatItHolds(beside) };
  }
  let folders: string[] = [];
  try {
    folders = fs.readdirSync(projects);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      // It may be in a folder that can't be listed now.
      return { file: beside, holds: 'unreadable' };
    }
  }
  const file = folders.map((f) => path.join(projects, f, `${id}.jsonl`)).find(mayExist);
  return file === undefined ? undefined : { file, holds: whatItHolds(file) };
}

/**
 * The end of the fork's log, for the chat to tell whether a message ran (LogReader). While there is none it is empty
 * rather than unreadable: nothing has been logged.
 */
export function readForkTail(fork: ForkDraft, original: string, since: number): string | undefined {
  const log = findForkLog(fork.id, original);
  return !log ? '' : log.holds === 'unreadable' ? undefined : readLogTail(log.file, since);
}

/**
 * How the next process of the fork's chat starts: it resumes the fork if there is one, and makes it if not. So however
 * a process ended, there is one fork or none. A log with no message in it can be neither resumed nor made again under
 * its id, so the fork gets a new one (`fork.id` changes), but never while the log can't be read, or when Claude Code said
 * that the fork is there (`known`). Not to be asked while a process that may still write the log is there, unless the fork
 * is known to be there.
 */
export function forkStart(fork: ForkDraft, find: (id: string) => ForkLog | undefined, now: () => OriginalNow): ForkStart {
  const log = find(fork.id);
  if (log?.holds === 'unreadable') {
    return { kind: 'refused', error: FORK_LOG_UNREADABLE };
  }
  const found = log?.holds === 'message';
  if (found || fork.known === fork.id) {
    return { kind: 'resume', id: fork.id, found };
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

/** What the chat asks of a fork whose log `find` finds (ChatOptions.fork). */
export const forkSource = (fork: ForkDraft, find: (id: string) => ForkLog | undefined, now: () => OriginalNow): ForkSource => ({
  draft: fork,
  start: () => forkStart(fork, find, now),
  look: () => find(fork.id)?.holds ?? 'none',
});

// ---------- what Claude Code says ----------

/** Whether a chat process's stderr says that the id given with `--session-id` has a log already. */
export const sessionIdInUse = (stderr: readonly string[]): boolean => stderr.some((l) => /\bsession id\b.*\bis already in use\b/i.test(l));

// ---------- wording ----------

export const FORK_FIRST_TURN = "There is nothing to fork yet: Claude is still answering this session's first message.";
export const FORK_NO_MESSAGES = 'There is nothing to fork yet: this session has no messages.';
export const FORK_ORIGINAL_GONE = "The fork was not started: the original session's log is gone.";
export const FORK_ORIGINAL_UNREADABLE = "The fork was not started: the original session's log can't be read right now. Another program may have it open. Try again in a moment.";
export const FORK_POINT_GONE = "The fork was not started: the message you picked is no longer in the original's conversation, or nothing comes before it. Pick another message there.";
export const FORK_POINT_COMPACTED =
  'The fork was not started: Claude Code compacted the original right after the message you picked, so a fork there would only get a summary of what came before. Pick an earlier or a later message there.';
/** Why the button on such a message is greyed out, for its tooltip. */
export const FORK_KEPT_REASON = 'Claude Code compacted the conversation right after this message, so a fork here would only get a summary of what came before';
export const FORK_SAME_ID = "The fork was not started: it would have had the original session's id.";
export const FORK_LOG_UNREADABLE = "Claude Code was not started: the fork's log can't be read right now. Another program may have it open. Try again in a moment.";
/** What a fork's tab adds when a message came back. */
export const BACK_IN_BOX = ' Your message is back in the box.';

/** A process that may be making the fork was told to stop and is still there: when that ends, and what to do about it. */
export const forkStillStarting = (pids: readonly number[]): string =>
  `The fork was not started again: the Claude Code process that was starting it (process ${pids.join(', ')}) was stopped but is still running. Once it is gone you can send again. If it stays, end that process yourself.`;

/** `text`, ended with a full stop unless it ends a sentence already. */
export const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Claude Code's refusal of a point that is not on the original's conversation. */
const noSuchPoint = (why: string): boolean => /\bNo message found with message\.uuid\b/i.test(why);

/** Claude Code made no fork, and why. `back`: the message is in the box again. */
export const forkFailed = (why: string, back: boolean): string =>
  `The fork was not started: ${sentence(why)}${noSuchPoint(why) ? " The original's conversation no longer has the point to fork at." : ''}${back ? BACK_IN_BOX : ''}`;

/** Claude Code can't go on in a fork that was there, and why. */
export const forkResumeFailed = (why: string, back: boolean): string => `Claude Code could not go on in this fork: ${sentence(why)}${back ? BACK_IN_BOX : ''}`;

/** Claude Code would not make the fork a second time: there is one, though its log was not found. */
export const forkExists = (back: boolean): string => `This fork has been started before.${back ? `${BACK_IN_BOX} Send it again to go on in the fork.` : ''}`;

/** The chat's process ended before anything said that the message ran, and the fork's log can't be read to tell. */
export const FORK_UNSURE = "The fork's log can't be read right now, so your message may be in the fork already. It is back in the box: look at the conversation before you send it again.";

/** `/clear` and `/rewind` typed before the fork has started. */
export const FORK_CLEAR_NOTICE = "/clear isn't sent from here: it would leave the conversation above behind. To start afresh, use New Session.";
export const FORK_REWIND_NOTICE = 'Rewind works here once the fork has started.';

/**
 * What the tab says while the fork has not started. `picked`: it is to start before a message that was picked, with
 * `half` and `compacted` as in PickedPoint, and `missing` of that message's images not back in the box.
 */
export function forkNotice(is: { leavesOut?: boolean; background?: boolean; loop?: boolean; goal?: boolean; picked?: boolean; half?: boolean; compacted?: PickedPoint['compacted']; missing?: number }): string {
  return [
    is.picked
      ? 'This fork has not started. Your first message starts it as a new session with the conversation above, up to the message you picked, which is in the box to edit and send. The original does not change. Files stay as they are now, not as they were at that message, and both sessions work on them.'
      : 'This fork has not started. Your first message starts it as a new session with the conversation above. The original does not change. Both sessions work on the same files.',
    ...(is.half ? ['The turn before that message had not finished, so the fork has it only up to there.'] : []),
    ...(is.compacted === 'full' ? ['The fork has the full conversation from before the original was compacted, not the summary.'] : []),
    ...(is.compacted === 'since' ? ['The fork has the conversation from before the original was last compacted: the summary of the compaction before the message, and all that came after it.'] : []),
    ...(is.missing ? [`${is.missing} of its images could not be put back.`] : []),
    ...(is.leavesOut ? ['Claude is still replying in the original. That turn is not part of the fork.'] : []),
    ...(is.background ? ["The original's background work stays with the original."] : []),
    ...(is.loop ? ['The original has a /loop schedule, which the fork may run too.'] : []),
    ...(is.goal ? ['The original has a /goal, which the fork may work on too.'] : []),
  ].join(' ');
}
