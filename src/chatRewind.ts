// Rewind in Chat here (SA-324): what the confirm says and offers, and the reasons Rewind is greyed out. The requests
// themselves are ClaudeChat's (rewindFiles, rewindConversation); docs/dev/rewind-and-checkpoints.md has what Claude Code
// does with them.

import * as path from 'path';
import type { RewindFilesReply } from './claudeChat';

/** The Rewind button's name and tooltip, when it can be pressed. */
export const REWIND_TITLE = 'Rewind to before this prompt';

/** Why Rewind is greyed out while the session is open in a terminal: /rewind there does it. */
export const REWIND_TERMINAL_REASON = 'This session is open in a terminal: use /rewind there';
/** Why Rewind is greyed out while another Claude Code process has the session open. */
export const REWIND_ELSEWHERE_REASON = 'This session is open in another Claude Code process';

/** The confirm's buttons. The first is the default. */
export const REWIND_BOTH = 'Conversation and Code';
export const REWIND_CONVERSATION = 'Conversation Only';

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
 */
export function rewindConfirm(
  prompt: string,
  dry: RewindFilesReply,
  folder: string | undefined,
  background = 0,
): { message: string; detail: string; buttons: string[] } {
  const first = prompt.trim().split(/\r?\n/)[0] ?? '';
  const quote = first.length > MAX_QUOTE ? `${first.slice(0, MAX_QUOTE - 1)}…` : first;
  const lines: string[] = [];
  if (quote) {
    lines.push(`“${quote}”`, '');
  }
  lines.push('The conversation goes back to before this prompt, and the prompt goes back in the message box to edit and send again.');
  const code = dry.canRewind && dry.filesChanged.length > 0;
  if (code) {
    lines.push(
      '',
      `Conversation and Code also puts back ${plural(dry.filesChanged.length, 'file')} Claude changed since (+${dry.insertions} −${dry.deletions} lines):`,
      ...dry.filesChanged.slice(0, MAX_LISTED_FILES).map((f) => `  ${shownPath(f, folder)}`),
      ...(dry.filesChanged.length > MAX_LISTED_FILES ? [`  and ${dry.filesChanged.length - MAX_LISTED_FILES} more`] : []),
      'Changes made by shell commands are not undone.',
    );
  } else if (dry.canRewind) {
    lines.push('', 'Claude changed no files since this prompt.');
  } else {
    lines.push('', noCodeReason(dry.error));
  }
  if (background > 0) {
    lines.push('', `${plural(background, 'background task')} of this session ${background === 1 ? 'is' : 'are'} still running: ${background === 1 ? 'its result lands' : 'their results land'} after the rewind.`);
  }
  return { message: 'Rewind to before this prompt?', detail: lines.join('\n'), buttons: code ? [REWIND_BOTH, REWIND_CONVERSATION] : [REWIND_CONVERSATION] };
}

/** What the chat says once a rewind has gone: the conversation, and the files when they were asked for. */
export function rewindDoneNotice(files: RewindFilesReply | undefined): { text: string; tone: 'info' | 'error' } {
  if (!files) {
    return { text: 'Rewound the conversation to before that prompt. Its text is back in the message box.', tone: 'info' };
  }
  if (!files.canRewind) {
    return { text: `Rewound the conversation, but the files were not restored: ${(files.error ?? 'Claude Code gave no reason').replace(/\.?\s*$/, '.')}`, tone: 'error' };
  }
  return { text: 'Rewound the conversation and restored the files to before that prompt. Its text is back in the message box.', tone: 'info' };
}
