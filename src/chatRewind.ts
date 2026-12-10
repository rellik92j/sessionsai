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

/** The confirm's buttons. The first is the default. */
export const REWIND_BOTH = 'Conversation and Code';
export const REWIND_CONVERSATION = 'Conversation Only';
/** Only the files go back (SA-330): the conversation, the transcript and the message box stay as they are. */
export const REWIND_CODE = 'Code Only';

/** What the message box says when `/rewind` is typed in it (SA-330): Claude Code does not run it here. */
export const REWIND_COMMAND_NOTICE = 'Use the Rewind button on a prompt to rewind here.';

/** Why a prompt taken into a running turn offers no code rewind (SA-408). */
export const MID_TURN_NO_CODE =
  "Code can't be restored to that point: Claude Code keeps file checkpoints only for the prompt that starts a turn. Code Only on that prompt undoes the whole turn's file changes.";

/** The most files the confirm lists by name. */
const MAX_LISTED_FILES = 10;
/** How much of the prompt's first line the confirm quotes. */
const MAX_QUOTE = 120;

/**
 * Why the code half cannot go, in the user's words, from a `rewind_files` dry run's refusal: Claude Code's two known
 * texts are explained, any other is passed on as written.
 */
export function noCodeReason(error: string | undefined): string {
  const e = (error ?? '').trim();
  if (/no file checkpoint found/i.test(e)) {
    return "Code can't be restored for this prompt: it was made before SessionsAI turned file checkpoints on, or in a terminal session that had them off.";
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

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The confirm for a rewind (a VS Code modal): the question, its detail, and the buttons offered, the default first.
 * Conversation and Code is offered only when the dry run says the files can go back and some changed; otherwise only
 * Conversation Only, with the reason in the detail. `background`: subagents and shells of the session still running,
 * whose results land after the rewind.
 *
 * `dry` undefined: a prompt taken into a running turn (SA-408). It has no file checkpoint of its own, so no dry run is
 * made and only Conversation Only is offered, with why.
 */
export function rewindConfirm(
  prompt: string,
  dry: RewindFilesReply | undefined,
  folder: string | undefined,
  background = 0,
): { message: string; detail: string; buttons: string[] } {
  const first = prompt.trim().split(/\r?\n/)[0] ?? '';
  const quote = first.length > MAX_QUOTE ? `${first.slice(0, MAX_QUOTE - 1)}…` : first;
  const lines: string[] = [];
  if (quote) {
    lines.push(`“${quote}”`, '');
  }
  const code = !!dry && dry.canRewind && dry.filesChanged.length > 0;
  if (!dry) {
    lines.push(
      'This message was sent while Claude was working. The conversation goes back to just before Claude read it, partway through that turn: what Claude did earlier in the turn stays. The message goes back in the message box to edit and send again.',
      '',
      MID_TURN_NO_CODE,
    );
  } else if (code) {
    lines.push(
      'The conversation goes back to before this prompt, and the prompt goes back in the message box to edit and send again.',
      '',
      `Conversation and Code also puts back ${plural(dry.filesChanged.length, 'file')} Claude changed since (+${dry.insertions} −${dry.deletions} lines):`,
      ...dry.filesChanged.slice(0, MAX_LISTED_FILES).map((f) => `  ${shownPath(f, folder)}`),
      ...(dry.filesChanged.length > MAX_LISTED_FILES ? [`  and ${dry.filesChanged.length - MAX_LISTED_FILES} more`] : []),
      'Changes made by shell commands are not undone.',
      '',
      'Code Only puts back the files and leaves the conversation as it is.',
    );
  } else {
    lines.push(
      'The conversation goes back to before this prompt, and the prompt goes back in the message box to edit and send again.',
      '',
      dry.canRewind ? 'Claude changed no files since this prompt.' : noCodeReason(dry.error),
    );
  }
  if (background > 0) {
    lines.push('', `${plural(background, 'background task')} of this session ${background === 1 ? 'is' : 'are'} still running: ${background === 1 ? 'its result lands' : 'their results land'} after the rewind.`);
  }
  return { message: dry ? 'Rewind to before this prompt?' : 'Rewind to before this message?', detail: lines.join('\n'), buttons: code ? [REWIND_BOTH, REWIND_CONVERSATION, REWIND_CODE] : [REWIND_CONVERSATION] };
}

/**
 * What the chat says once Code Only has gone (SA-330): the files restored, as many as the dry run listed, or why not.
 * The transcript and the message box are left as they were.
 */
export function rewindCodeNotice(files: RewindFilesReply, count: number): { text: string; tone: 'info' | 'error' } {
  if (!files.canRewind) {
    return { text: `The files were not restored: ${(files.error ?? 'Claude Code gave no reason').replace(/\.?\s*$/, '.')}`, tone: 'error' };
  }
  return { text: `Files restored to before this prompt (${plural(count, 'file')}).`, tone: 'info' };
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
