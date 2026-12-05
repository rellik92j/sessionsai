// A subagent run's message box (SA-279): whether it can send, and its markup. Claude Code takes no message addressed
// to a subagent, so the main session's chat passes one on with SendMessage (docs/dev/claude-stream-json.md section 1b).
// No VS Code imports here so it can be unit-tested with plain Node.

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
 * The box, under a run's transcript. Text goes to the extension (`runMessage`), which has the session's chat pass it
 * on. The help says how it goes and what it costs; when it cannot send (`blocked`, the reason), the box is disabled and
 * the reason takes the help's place. transcript.js keeps both up to date. `name`: the subagent as the page names it.
 */
export function renderRunMessage(name: string, blocked = ''): string {
  const off = blocked ? ' disabled' : '';
  const label = `Message to ${name}, passed on by the main session`;
  return `<footer class="composer run-message" id="run-message" data-blocked="${escapeHtml(blocked)}">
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
