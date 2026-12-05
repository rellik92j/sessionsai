// A subagent run's message box (SA-279): whether it can send, and its markup. Claude Code takes no message addressed
// to a subagent, so the main session's chat passes one on with SendMessage (docs/dev/claude-stream-json.md section 1b).
// No VS Code imports here so it can be unit-tested with plain Node.

import type { RelayUnsentWhy } from './claudeChat';
import { escapeHtml } from './format';

/** The help under the box: how a message goes, and what it costs the main session. */
export const RUN_MESSAGE_HELP =
  'Your message goes through the main session: it asks Claude there to pass it on, which costs the main session a short turn. The subagent reads it at its next step.';
/** Why the box cannot send: the run has ended. */
export const RUN_FINISHED_REASON = 'This subagent has finished, so there is nothing running to send a message to.';
/** Why the box cannot send: no chat with its session runs in this window to pass the message on. */
export const RUN_NO_CHAT_REASON =
  'The main session is not running in Chat here in this window, so nothing can pass a message on. A session open in a terminal or in another window cannot relay one from here.';
/** Why the box cannot send: its main session is waiting on it, and takes no turn until it ends. */
export const RUN_FOREGROUND_REASON =
  "A foreground subagent can't take messages: the main session is waiting on it and cannot pass one on until it ends. Only subagents started in the background can.";

/**
 * What the run's view says when the main session took its message back unsent (onRelayUnsent): why, and that the text
 * is back in the box to send again.
 */
export function relayUnsentNote(why: RelayUnsentWhy): string {
  const cause: Record<RelayUnsentWhy, string> = {
    stop: 'the main session was stopped before it passed your message on',
    edit: "it was taken out of the main session's queue to edit",
    remove: "it was removed from the main session's queue",
    end: 'the chat with the main session was ended before it passed your message on',
    exit: 'Claude Code exited in the main session before it passed your message on',
    start: 'Claude Code could not start in the main session',
  };
  return `Not sent: ${cause[why] ?? 'the main session did not pass it on'}. Your message is back in the box.`;
}

/**
 * Why a subagent run's message box cannot send now, or undefined when it can. `finished`: the run's own log has ended,
 * or the main session no longer lists it as running. `chat`: a chat with the main session has its process up in this
 * window. `background`: the run was started in the background; undefined when nothing says. Only a running background
 * run of a session with such a chat can be sent to.
 */
export function runMessageBlock(s: { finished: boolean; chat: boolean; background: boolean | undefined }): string | undefined {
  if (s.finished) {
    return RUN_FINISHED_REASON;
  }
  if (!s.chat) {
    return RUN_NO_CHAT_REASON;
  }
  if (s.background !== true) {
    return RUN_FOREGROUND_REASON;
  }
  return undefined;
}

/**
 * A message the main session took back unsent, on its way back to the run's box. `seq` tells the page one it has
 * already taken from one it has not: the extension keeps it, and draws it into the page again, until the page says it
 * has it (its page can be rebuilt while the message is on its way).
 */
export interface RunUnsent {
  seq: number;
  text: string;
  note: string;
}

/**
 * Where each message the main session of `sessionId` took back unsent goes (onRelayUnsent): to its run's open view,
 * found by `findRun` from the agent's id, numbered by `nextSeq`; or, with no such view open, nowhere, with the line for
 * the output log that says it was dropped.
 */
export function routeRelaysUnsent<T>(
  sessionId: string,
  relays: readonly { agentId: string; text: string; why: RelayUnsentWhy }[],
  findRun: (agentId: string) => T | undefined,
  nextSeq: () => number,
): { back: { run: T; unsent: RunUnsent }[]; dropped: string[] } {
  const back: { run: T; unsent: RunUnsent }[] = [];
  const dropped: string[] = [];
  for (const r of relays) {
    const run = findRun(r.agentId);
    if (run !== undefined) {
      back.push({ run, unsent: { seq: nextSeq(), text: r.text, note: relayUnsentNote(r.why) } });
    } else {
      dropped.push(`${sessionId.slice(0, 8)} A message for subagent ${r.agentId} was not sent (${r.why}) and its run's view is not open: dropped.`);
    }
  }
  return { back, dropped };
}

/**
 * The box, under a run's transcript. Text goes to the extension (`runMessage`), which has the session's chat pass it
 * on. The help says how it goes and what it costs; when it cannot send (`blocked`, the reason), the box is disabled and
 * the reason takes the help's place. transcript.js keeps both up to date. `name`: the subagent as the page names it.
 * `unsent`: messages given back that the page has not yet said it has (data-unsent).
 */
export function renderRunMessage(name: string, blocked = '', unsent: readonly RunUnsent[] = []): string {
  const off = blocked ? ' disabled' : '';
  const label = `Message to ${name}, passed on by the main session`;
  const back = unsent.length ? ` data-unsent="${escapeHtml(JSON.stringify(unsent))}"` : '';
  return `<footer class="composer run-message" id="run-message" data-blocked="${escapeHtml(blocked)}"${back}>
  <div class="composer-box">
    <textarea id="run-message-input" rows="1" placeholder="Message this subagent" aria-label="${escapeHtml(label)}" aria-describedby="run-message-help run-message-reason run-message-status"${off}></textarea>
    <div class="composer-actions">
      <button class="btn primary" id="run-message-send" title="Send (Enter). Shift+Enter adds a line." disabled><i class="codicon codicon-send"></i><span>Send</span></button>
    </div>
  </div>
  <div class="composer-status run-message-help" id="run-message-help"${blocked ? ' hidden' : ''}><i class="codicon codicon-info"></i><span>${escapeHtml(RUN_MESSAGE_HELP)}</span></div>
  <div class="composer-status run-message-reason" id="run-message-reason"${blocked ? '' : ' hidden'}><i class="codicon codicon-circle-slash"></i><span>${escapeHtml(blocked)}</span></div>
  <div class="composer-status" id="run-message-status" role="status" aria-live="polite"></div>
</footer>`;
}
