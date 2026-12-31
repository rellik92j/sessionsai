// Rewind in Chat here (SA-324): what the confirm says and offers, and the reasons Rewind is greyed out. The requests
// themselves are ClaudeChat's (rewindFiles, rewindConversation); docs/dev/rewind-and-checkpoints.md has what Claude Code
// does with them.

import * as path from 'path';
import { CHAT_IMAGE_TYPES, ChatImage, MAX_IMAGE_BYTES, MAX_IMAGES, MAX_MESSAGE_IMAGE_BYTES, type RewindFilesReply } from './claudeChat';
import { readLoggedImages } from './loggedImages';
import type { LoggedImage } from './sessionParser';

/** The Rewind button's name and tooltip, when it can be pressed. */
export const REWIND_TITLE = 'Rewind to before this prompt';

/** Why Rewind is greyed out while the session is open in a terminal: /rewind there does it. */
export const REWIND_TERMINAL_REASON = 'This session is open in a terminal: use /rewind there';
/** Why Rewind is greyed out while another Claude Code process has the session open. */
export const REWIND_ELSEWHERE_REASON = 'This session is open in another Claude Code process';

/** The confirm's first button: a stray Space or Enter presses it, and it changes nothing, as Cancel (SA-647). */
export const REWIND_KEEP = "Don't Rewind";
/** The confirm's buttons that rewind. The first one offered is what Stop Them and Rewind does. */
export const REWIND_BOTH = 'Conversation and Code';
export const REWIND_CONVERSATION = 'Conversation Only';
/** Only the files go back (SA-330): the conversation, the transcript and the message box stay as they are. */
export const REWIND_CODE = 'Code Only';
/**
 * Stops the background tasks started in the turns the rewind cuts that Claude Code leaves running, then rewinds as the
 * first of the others offered does (SA-421). Offered only when there are some.
 */
export const REWIND_STOP_FIRST = 'Stop Them and Rewind';

/**
 * The session's background tasks still running when Rewind is pressed, by what a conversation rewind does to them
 * (SA-421, docs/dev/rewind-and-checkpoints.md): those started in the turns it cuts are agents, which Claude Code stops
 * itself, or shells, which it leaves running; those started before the prompt keep running.
 */
export interface RewindBackground {
  cutAgents: number;
  cutShells: number;
  kept: number;
}

/** In a fork, when files would go back. */
export const REWIND_FORK_FILES = "This session is a fork, and its files are shared with the original. The original's later changes to these files are undone too.";
/** What the message box says when `/rewind` is typed in it (SA-330): Claude Code does not run it here. */
export const REWIND_COMMAND_NOTICE = 'Use the Rewind button on a prompt to rewind here.';

/** Why a message taken into a turn that no prompt started offers no code rewind (SA-418). */
export const MID_TURN_NO_START =
  "Code can't be restored to that point: Claude Code keeps file checkpoints only for the prompt that starts a turn, and this turn wasn't started by one. A background task's notification, an agent's report or a message from another session can start a turn too.";

/** How the confirm names the prompt that started a mid-turn message's turn when it has no text to quote. */
const TURN_START = 'the prompt that started this turn';

/**
 * A message taken into a running turn (SA-408). Claude Code keeps no file checkpoint for it, only for the prompt that
 * started the turn, so Code Only goes back to that one (SA-418). `start`: that prompt's text, empty when the page does
 * not show it; undefined when no prompt started the turn.
 */
export interface MidTurnRewind {
  start: string | undefined;
}

/** The most files the confirm lists by name. */
const MAX_LISTED_FILES = 10;
/** How much of the prompt's first line the confirm quotes. */
const MAX_QUOTE = 120;

/**
 * Why the code half cannot go, in the user's words, from a `rewind_files` dry run's refusal: Claude Code's two known
 * texts are explained, any other is passed on as written. `what`: the prompt the dry run was for.
 */
export function noCodeReason(error: string | undefined, what = 'this prompt'): string {
  const e = (error ?? '').trim();
  if (/no file checkpoint found/i.test(e)) {
    return `Code can't be restored for ${what}: it was made before SessionsAI turned file checkpoints on, or in a terminal session that had them off.`;
  }
  if (/file rewinding is not enabled/i.test(e)) {
    return "Code can't be restored: file checkpoints are off for this Claude Code (CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING, or a managed policy).";
  }
  return `Code can't be restored: ${e.replace(/\.?\s*$/, '.') || 'Claude Code gave no reason.'}`;
}

/** A path as the confirm lists it: relative to the session's folder when it is inside it. */
function shownPath(file: string, folder: string | undefined): string {
  if (!folder) {
    return file;
  }
  const rel = path.relative(folder, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

/** The first line of a prompt, in quotes and cut to MAX_QUOTE, or empty when it has no text. */
function quoted(prompt: string): string {
  const first = prompt.trim().split(/\r?\n/)[0];
  return first && `“${first.length > MAX_QUOTE ? `${first.slice(0, MAX_QUOTE - 1)}…` : first}”`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The confirm for a rewind (a VS Code modal): the question, its detail, and the buttons offered, Don't Rewind always first,
 * as VS Code gives the first one the keyboard. Conversation and Code is offered only when the dry run says the files can go
 * back and some changed; otherwise only Conversation Only, with the reason in the detail. `background`: the session's
 * background tasks still running (SA-421): the detail says which Claude Code stops, which keep running, and where their
 * results go. With shells started in the cut turns, Stop Them and Rewind is offered last; it rewinds as the first button
 * after Don't Rewind does (`stopThen`).
 *
 * `midTurn`: a message taken into a running turn. `dry` is then the dry run for the prompt that started the turn, or
 * undefined when none did. Code Only is offered when files changed since that prompt, and says it undoes the whole
 * turn's changes and later turns' too. Conversation and Code never is: the conversation would go back to partway
 * through the turn and the files to its start, so Claude would remember edits that are gone (SA-418).
 *
 * `fork`: the session is a fork, whose checkpoints go back into the original (SA-737).
 */
export function rewindConfirm(
  prompt: string,
  dry: RewindFilesReply | undefined,
  folder: string | undefined,
  background: RewindBackground = { cutAgents: 0, cutShells: 0, kept: 0 },
  midTurn?: MidTurnRewind,
  fork = false,
): { message: string; detail: string; buttons: string[]; stopThen?: string } {
  const quote = quoted(prompt);
  const lines: string[] = [];
  if (quote) {
    lines.push(quote, '');
  }
  const code = !!dry && dry.canRewind && dry.filesChanged.length > 0;
  const files = code
    ? [
        ...dry.filesChanged.slice(0, MAX_LISTED_FILES).map((f) => `  ${shownPath(f, folder)}`),
        ...(dry.filesChanged.length > MAX_LISTED_FILES ? [`  and ${dry.filesChanged.length - MAX_LISTED_FILES} more`] : []),
      ]
    : [];
  if (midTurn) {
    const start = quoted(midTurn.start ?? '');
    lines.push(
      'This message was sent while Claude was working. The conversation goes back to just before Claude read it, partway through that turn: what Claude did earlier in the turn stays. The message goes back in the message box to edit and send again.',
      '',
    );
    if (!dry) {
      lines.push(MID_TURN_NO_START);
    } else if (code) {
      lines.push(
        "Code Only undoes the whole turn's file changes, not just those after this message: Claude Code keeps file checkpoints only for the prompt that starts a turn.",
        `It puts back ${plural(dry.filesChanged.length, 'file')} Claude changed since ${start || TURN_START}, in later turns too (+${dry.insertions} −${dry.deletions} lines):`,
        ...files,
        'Changes made by shell commands are not undone. The conversation stays as it is.',
      );
    } else {
      lines.push(dry.canRewind ? `Claude changed no files since ${start ? `${start}, ${TURN_START}` : TURN_START}.` : noCodeReason(dry.error, TURN_START));
    }
  } else if (code) {
    lines.push(
      'The conversation goes back to before this prompt, and the prompt goes back in the message box to edit and send again.',
      '',
      `Conversation and Code also puts back ${plural(dry.filesChanged.length, 'file')} Claude changed since (+${dry.insertions} −${dry.deletions} lines):`,
      ...files,
      'Changes made by shell commands are not undone.',
      '',
      'Code Only puts back the files and leaves the conversation as it is.',
    );
  } else {
    lines.push(
      'The conversation goes back to before this prompt, and the prompt goes back in the message box to edit and send again.',
      '',
      dry?.canRewind ? 'Claude changed no files since this prompt.' : noCodeReason(dry?.error),
    );
  }
  if (fork && code) {
    lines.push('', REWIND_FORK_FILES);
  }
  const buttons = !code ? [REWIND_CONVERSATION] : midTurn ? [REWIND_CONVERSATION, REWIND_CODE] : [REWIND_BOTH, REWIND_CONVERSATION, REWIND_CODE];
  const stopThen = background.cutShells > 0 ? buttons[0] : undefined;
  lines.push(...backgroundLines(background, !!midTurn, code, stopThen));
  if (stopThen) {
    buttons.push(REWIND_STOP_FIRST);
  }
  return {
    message: midTurn ? 'Rewind to before this message?' : 'Rewind to before this prompt?',
    detail: lines.join('\n'),
    buttons: [REWIND_KEEP, ...buttons],
    ...(stopThen ? { stopThen } : {}),
  };
}

/**
 * The confirm's lines about background tasks still running (SA-421), as the probe found Claude Code treats them
 * (docs/dev/rewind-and-checkpoints.md): agents started in the cut turns are stopped by the conversation rewind, shells
 * started there run on and report to a Claude that no longer knows them, and tasks started before the prompt run on and
 * report to the rewound conversation. `midTurn`: the rewind is to a message taken into a running turn: the tasks are
 * split at the message, but Code Only goes back to the turn's start, so its line covers those started earlier in the
 * turn too (SA-418); `code`: Code Only is offered; `stopThen`: the rewind Stop Them and Rewind does, when it is offered.
 */
function backgroundLines(b: RewindBackground, midTurn: boolean, code: boolean, stopThen: string | undefined): string[] {
  const what = midTurn ? 'message' : 'prompt';
  const lines: string[] = [];
  const is = (n: number, one: string, many: string) => (n === 1 ? one : many);
  if (b.cutAgents > 0) {
    const it = is(b.cutAgents, 'it', 'them');
    lines.push(
      `Claude Code stops the ${plural(b.cutAgents, 'background agent')} started since this ${what} when the conversation goes back.${code && !midTurn ? ` Code Only leaves ${it} running.` : ''}`,
    );
  }
  if (b.cutShells > 0) {
    const n = b.cutShells;
    const it = is(n, 'it', 'them');
    const kind = stopThen === REWIND_BOTH ? 'the conversation and code' : 'the conversation';
    lines.push(
      `${plural(n, 'background shell')} started since this ${what} ${is(n, 'keeps', 'keep')} running after the rewind, and ${is(n, 'reports', 'report')} to a Claude that no longer knows about ${it}. ${REWIND_STOP_FIRST} stops ${it} first, then rewinds ${kind}.`,
    );
  }
  if (b.kept > 0) {
    lines.push(
      `${plural(b.kept, 'background task')} started before this ${what} ${is(b.kept, 'keeps', 'keep')} running, and ${is(b.kept, 'its result goes', 'their results go')} to the rewound conversation.`,
    );
  }
  if (code && (b.cutShells > 0 || b.kept > 0 || b.cutAgents > 0)) {
    lines.push(
      midTurn
        ? 'Code Only stops no background tasks, including any started earlier in this turn. Files they change after it are not put back.'
        : 'Files a background task changes after the rewind are not put back.',
    );
  }
  return lines.length ? ['', ...lines] : [];
}

/**
 * What the chat says when Stop Them and Rewind stopped the tasks but the rewind could not go (SA-421): `stopped` tasks
 * were stopped, and the conversation and files are as they were.
 */
export function stopFirstRefusal(stopped: number, why: string): string {
  const reason = why.trim().replace(/\.?\s*$/, '.');
  return `${stopped ? `Stopped ${plural(stopped, 'background shell')}, but the rewind` : 'The rewind'} could not go: ${reason} The conversation and files are as they were.`;
}

/**
 * The conversation step of a rewind (SA-421, made testable in SA-439). `rewind` sends rewind_conversation. After Stop
 * Them and Rewind's stops (`stopped` defined), a refusal because of a turn Claude Code runs or has queued by itself
 * (`commands_queued`, `turn_running`) is tried again once, after `wait` (ClaudeChat.waitForRewind) says a rewind can
 * go; `onRetry` hears of it first. Resolves the reply once the conversation has gone back. Otherwise it resolves the
 * line for the chat: the wait's reason when it gave up, else the refusal's error. Once `gone` (the tab closed during
 * the wait), it resolves neither, and nothing is tried again.
 */
export async function rewindConversationAfterStops<R extends { rewound: boolean; reason?: string; error?: string }>(s: {
  stopped: number | undefined;
  rewind: () => Promise<R>;
  wait: () => Promise<string | undefined>;
  gone?: () => boolean;
  onRetry?: (reason: string) => void;
}): Promise<{ conversation?: R; notice?: string }> {
  let conversation = await s.rewind();
  if (!conversation.rewound && s.stopped !== undefined && (conversation.reason === 'commands_queued' || conversation.reason === 'turn_running')) {
    s.onRetry?.(conversation.reason);
    const why = await s.wait();
    if (s.gone?.()) {
      return {};
    }
    if (why) {
      return { notice: stopFirstRefusal(s.stopped, why) };
    }
    conversation = await s.rewind();
  }
  if (conversation.rewound) {
    return { conversation };
  }
  const error = (conversation.error ?? '').replace(/\.?\s*$/, '.');
  return { notice: s.stopped !== undefined ? stopFirstRefusal(s.stopped, error) : `Could not rewind: ${error}` };
}

/**
 * What the chat says once Code Only has gone (SA-330): the files restored, as many as the dry run listed, or why not.
 * The transcript and the message box are left as they were. `midTurn`: they went back to the start of the turn the
 * message was taken into (SA-418).
 */
export function rewindCodeNotice(files: RewindFilesReply, count: number, midTurn = false): { text: string; tone: 'info' | 'error' } {
  if (!files.canRewind) {
    return { text: `The files were not restored: ${(files.error ?? 'Claude Code gave no reason').replace(/\.?\s*$/, '.')}`, tone: 'error' };
  }
  return { text: `Files restored to before ${midTurn ? 'the turn this message was sent into' : 'this prompt'} (${plural(count, 'file')}).`, tone: 'info' };
}

/**
 * The cut prompt's images, to go back in the message box with its text after a conversation rewind (SA-330): those of
 * `ids` (its thumbnails' ids) the tab drew (`byId`), each read from its own line of the log (readLoggedImages). An image
 * the box would refuse is left out and counted in `missing`: one no longer in the log, of a type the API does not take,
 * larger than one message's image takes, or past the most images or bytes one message takes.
 */
export async function rewoundImages(
  file: string,
  byId: ReadonlyMap<string, LoggedImage>,
  ids: unknown,
): Promise<{ images: ChatImage[]; missing: number }> {
  const wanted = Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === 'string'))] : [];
  const known = wanted.map((id) => byId.get(id)).filter((im): im is LoggedImage => im !== undefined);
  const read = await readLoggedImages(file, known.slice(0, MAX_IMAGES), MAX_IMAGE_BYTES);
  const images: ChatImage[] = [];
  let total = 0;
  for (const uri of read) {
    const m = uri ? /^data:([^;,]+);base64,(.*)$/s.exec(uri) : null;
    if (!m || !CHAT_IMAGE_TYPES.includes(m[1])) {
      continue;
    }
    const bytes = Buffer.from(m[2], 'base64').length;
    if (total + bytes > MAX_MESSAGE_IMAGE_BYTES) {
      continue;
    }
    total += bytes;
    images.push({ mediaType: m[1], data: m[2] });
  }
  return { images, missing: wanted.length - images.length };
}

/**
 * What the chat says once a rewind has gone: the conversation, and the files when they were asked for. `images`: how
 * many of the prompt's images went back in the box with its text; `missing`: how many could not (rewoundImages).
 */
export function rewindDoneNotice(files: RewindFilesReply | undefined, images = 0, missing = 0): { text: string; tone: 'info' | 'error' } {
  const back = images > 0 ? 'Its text and images are back in the message box.' : 'Its text is back in the message box.';
  const lost = missing > 0 ? ` ${missing === 1 ? '1 image' : `${missing} images`} could not be put back.` : '';
  if (!files) {
    return { text: `Rewound the conversation to before that prompt. ${back}${lost}`, tone: 'info' };
  }
  if (!files.canRewind) {
    return { text: `Rewound the conversation, but the files were not restored: ${(files.error ?? 'Claude Code gave no reason').replace(/\.?\s*$/, '.')}${lost}`, tone: 'error' };
  }
  return { text: `Rewound the conversation and restored the files to before that prompt. ${back}${lost}`, tone: 'info' };
}
