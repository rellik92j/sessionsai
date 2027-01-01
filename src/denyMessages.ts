// The words a denied tool call leaves in the session log: the messages Chat here answers a permission request with
// when it is not allowed, and Claude Code's own when the user rejects a call in the terminal. The chat marks its live
// tool rows denied from them, and the parser marks the logged calls declined (SA-229). No VS Code imports here.

/**
 * What the chat answers every `can_use_tool` request with in the decline-prompts mode. Deliberately neutral:
 * `--permission-prompts none` tells the model approvals are gone for the rest of the session, and it stops retrying
 * in later turns (doc section 5).
 */
export const DENY_MESSAGE = 'Not approved this time. The user can approve it in a later turn.';
/** Deny on a permission card: the tool result Claude sees, which it then carries on from. */
export const USER_DENY_MESSAGE = 'The user declined this tool call. Carry on without it, or ask the user if you need it.';
/** Deny on a plan card (ExitPlanMode). */
export const PLAN_DENY_MESSAGE = 'The user did not approve the plan yet. Stay in plan mode and wait for their feedback.';
/** A card still open when the user pressed Stop. */
export const STOP_DENY_MESSAGE = 'Not approved: the user stopped the turn before answering. They can approve it in a later turn.';
/** A card still open (or a request arriving) after the chat was ended: the tab closed, End chat, or the window closing. */
export const ENDED_DENY_MESSAGE = 'Not approved: the chat was closed before the user answered. They can approve it in a later turn.';
/** A subagent's card still open when the chat restarts Claude Code (a new permission mode, say): its agent ends with it. */
export const RESTART_DENY_MESSAGE = 'Not approved: Claude Code was restarted before the user answered. They can approve it in a later turn.';
/** Skip on a question card (AskUserQuestion): Claude carries on without the answers. */
export const ASK_SKIP_MESSAGE = 'The user chose not to answer these questions. Carry on without the answers, or ask again in plain text if you need them.';
/**
 * Allow with my edits on an Edit card the user edited back to the file as it is (SA-123): the call is denied, since
 * there is nothing to change, and Claude is told the user kept the file. It reads as declined, live and logged (SA-238).
 */
export const KEPT_MESSAGE = 'The user reviewed the change and kept the file as it is.';

/**
 * Deny with note on a permission card: the user's note follows this. Claude Code hands the message to Claude verbatim
 * as the call's error tool result, and Claude changes course from it (checked against the real CLI, SA-118).
 */
export const USER_DENY_NOTE_PREFIX = 'The user declined this tool call and said: ';
/** Keep planning with note on a plan card (ExitPlanMode): the user's note follows this. */
export const PLAN_DENY_NOTE_PREFIX = 'The user did not approve the plan yet. Stay in plan mode and revise it. They said: ';
/**
 * Deny on a Copilot CLI card (SA-390): the feedback that goes with `reject`. Without any, Copilot CLI ends the whole
 * turn rather than telling the model and going on.
 */
export const COPILOT_DENY_FEEDBACK = 'Carry on without it, or ask the user if you need it.';
/** The longest note a deny with note sends. */
export const MAX_DENY_NOTE_CHARS = 2000;

/** The deny message for a card denied with the user's `note` (already trimmed, not empty). */
export function denyNoteMessage(note: string, plan: boolean): string {
  return (plan ? PLAN_DENY_NOTE_PREFIX : USER_DENY_NOTE_PREFIX) + note;
}

const OWN_DENY_MESSAGES = new Set([DENY_MESSAGE, USER_DENY_MESSAGE, PLAN_DENY_MESSAGE, STOP_DENY_MESSAGE, ENDED_DENY_MESSAGE, RESTART_DENY_MESSAGE, ASK_SKIP_MESSAGE, KEPT_MESSAGE]);

/** Whether a tool result's text is one of the chat's own deny messages, with or without the user's note. */
export const ownDenyMessage = (text: string): boolean =>
  OWN_DENY_MESSAGES.has(text) || text.startsWith(USER_DENY_NOTE_PREFIX) || text.startsWith(PLAN_DENY_NOTE_PREFIX);

/**
 * Claude Code's tool result for a call the user rejected at its terminal prompt (seen in 2.1.219 to 2.1.333). Without
 * a note it goes on "STOP what you are doing and wait for the user to tell you how to proceed."; with one, "To tell you
 * how to proceed, the user said:" and the note on the next line.
 */
const TERMINAL_REJECT = /^\s*(?:Error:\s*)?The user doesn't want to proceed with this tool use\. The tool use was rejected\b/;
const TERMINAL_NOTE = /To tell you how to proceed, the user said:\n([\s\S]*)$/;

/** Whether an error tool result's text says the user (or the chat on their behalf) denied the call. */
export function isUserDenial(text: string): boolean {
  return ownDenyMessage(text) || TERMINAL_REJECT.test(text);
}

/** The note the user denied a call with, from its deny message, or undefined when there is none. */
export function denialNote(text: string): string | undefined {
  let note: string | undefined;
  if (text.startsWith(USER_DENY_NOTE_PREFIX)) {
    note = text.slice(USER_DENY_NOTE_PREFIX.length);
  } else if (text.startsWith(PLAN_DENY_NOTE_PREFIX)) {
    note = text.slice(PLAN_DENY_NOTE_PREFIX.length);
  } else if (TERMINAL_REJECT.test(text)) {
    note = TERMINAL_NOTE.exec(text)?.[1];
  }
  return note?.trim() || undefined;
}

/** Copilot CLI's error for a call the user rejected, here or in its terminal, with what they said if they said anything. */
const COPILOT_REJECT = /^The user rejected this tool call\b[^]*?(?:\bUser feedback: ([^]*))?$/;

/**
 * Whether a Copilot CLI call's error (its `code` and text) says the user rejected it, and the note they gave: none for
 * the chat's own fixed feedback. Undefined for any other error.
 */
export function copilotDenial(code: unknown, text: string): { note?: string } | undefined {
  const m = COPILOT_REJECT.exec(text);
  if (!m && code !== 'rejected') {
    return undefined;
  }
  const note = m?.[1]?.trim();
  return note && note !== COPILOT_DENY_FEEDBACK && !ownDenyMessage(note) ? { note } : {};
}
