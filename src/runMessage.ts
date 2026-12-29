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
 * Why neither the box nor the Stop of a run works (SA-305): another Claude Code process (a terminal's, or another
 * window's) has its session open, and the session's subagents run in that process. A chat here passing a message on
 * would make Claude Code start a second copy of the subagent from its log, which redoes its work (docs/dev/
 * claude-stream-json.md section 1b), and its stop_task cannot reach a run in another process.
 */
export const RUN_ELSEWHERE_REASON =
  'The main session is open in another process (a terminal or another window), and this subagent runs there, so it can only be messaged or stopped from there. A message sent from here would start a second copy of it.';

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
 * Why the box cannot send: the main session's chat is rewinding (SA-439). The message would go as a turn of the main
 * session, which the rewind then cuts, so it waits in the box until the rewind has finished.
 */
export const RUN_REWINDING_REASON = 'A rewind is under way in the main session. Send this once it has finished.';

/**
 * Why a subagent run's message box cannot send now, or undefined when it can. `finished`: the run's own log has ended,
 * or the main session no longer lists it as running (runEnded). `rewinding`: the main session's chat in this window is
 * rewinding (SA-439). `elsewhere`: another process has the main session open (SA-305); it comes before `chat`, since
 * starting a chat here would not help. `chat`: a chat with the main session has its process up in this window.
 * `background`: the run was started in the background; undefined when nothing says. Only a running background run of
 * a session with such a chat, and open nowhere else, can be sent to.
 */
export function runMessageBlock(s: { finished: boolean; rewinding?: boolean; elsewhere: boolean; chat: boolean; background: boolean | undefined }): string | undefined {
  if (s.finished) {
    return RUN_FINISHED_REASON;
  }
  if (s.rewinding) {
    return RUN_REWINDING_REASON;
  }
  if (s.elsewhere) {
    return RUN_ELSEWHERE_REASON;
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
 * Whether a subagent run has ended, for its message box and Stop. `ownFinished`: its own log says so (it ends with a
 * reply, or with Claude Code's "[Request interrupted by user…]" row). `listedBackground`: the main session's transcript
 * lists it as a background run; `running`: the main log still has it running (undefined when that log has not been
 * read). A background run the main session lists and no longer runs has been reported on or stopped. `cutByRewind`: a
 * conversation rewind cut its launch, and Claude Code stopped it (SA-421); that needs neither the subagent list, which
 * no longer has it, nor the row in its own log (SA-439).
 */
export function runEnded(s: { ownFinished: boolean; listedBackground: boolean; running: boolean | undefined; cutByRewind: boolean }): boolean {
  return s.ownFinished || s.cutByRewind || (s.listedBackground && s.running === false);
}

/**
 * Why a GitHub Copilot CLI subagent's box cannot send (SA-343): Chat here runs Copilot CLI one prompt at a time, and
 * nothing in that can reach a subagent that is running.
 */
export const COPILOT_RUN_MESSAGE_REASON =
  "GitHub Copilot CLI subagents can't be sent a message from here. Copilot CLI takes messages for the main session only.";
/** Why a GitHub Copilot CLI subagent's Stop is off (SA-343). Stopping the main session's turn stops it along with it. */
export const COPILOT_RUN_STOP_REASON =
  "A GitHub Copilot CLI subagent can't be stopped on its own from here. Stopping the main session's turn stops it too.";

/** Why a run's Stop is off: the run has ended. */
export const STOP_FINISHED_REASON = 'This subagent has finished, so there is nothing to stop.';
/** Why a run's Stop is off: no chat with its session runs in this window, and only that chat's process can stop it. */
export const STOP_NO_CHAT_REASON =
  'The main session is not running in Chat here in this window, so this subagent cannot be stopped from here. A session open in a terminal or in another window can only stop it there.';

/**
 * Why a subagent run cannot be stopped from here now, or undefined when it can (SA-280). `finished`, `elsewhere` and
 * `chat` as for runMessageBlock, with the same reason as its box while another process has the session (SA-305).
 * Unlike a message, a stop reaches a foreground run as well as a background one: Claude Code's stop_task stops either,
 * and the main session carries on.
 */
export function stopBlock(s: { finished: boolean; elsewhere: boolean; chat: boolean }): string | undefined {
  if (s.finished) {
    return STOP_FINISHED_REASON;
  }
  if (s.elsewhere) {
    return RUN_ELSEWHERE_REASON;
  }
  if (!s.chat) {
    return STOP_NO_CHAT_REASON;
  }
  return undefined;
}

/** A subagent as the confirm names it: its agent type when it has one, and what it was asked to do. */
export function stopName(type: string | undefined, description: string | undefined): string {
  const named = type && type !== 'general-purpose' ? type : 'subagent';
  return description ? `${named} "${description}"` : named;
}

/** The first button of both stop confirms: a stray Space or Enter presses it, and it stops nothing (SA-647). */
const KEEP_RUNNING = 'Keep It Running';

/** The confirm before a subagent is stopped: what is asked, what follows, and the one button that stops it, after `keep`. */
export function stopConfirm(name: string): { message: string; detail: string; keep: string; button: string } {
  return {
    message: `Stop the ${name}?`,
    detail:
      'It stops where it is, with any subagents it started, and does not send its reply. The main session carries on without it. This cannot be undone.',
    keep: KEEP_RUNNING,
    button: 'Stop Subagent',
  };
}

/** What the notice says when a Stop found nothing to stop: the run ended first. */
export function stopNotRunningNote(name: string): string {
  return `The ${name} had already finished, so there was nothing to stop.`;
}

/** The tooltip of a Stop that can be pressed. */
export const STOP_TITLE = 'Stop this subagent and let the main session carry on. Asks first.';
/** The tooltip of a Stop already pressed, while Claude Code stops the run. */
export const STOPPING_TITLE = 'Stopping this subagent…';

/**
 * A running subagent's Stop (SA-280) on its card (`card`: an icon and "Stop"), its Session details row or its Live
 * notice row (an icon only). The page's click handler posts `stopSubagent` with the agent id; the extension asks
 * first. While a stop is on its way (`stopping`) it is disabled and says so.
 */
export function stopButtonHtml(agentId: string, name: string, where: 'card' | 'row' | 'notice', stopping = false): string {
  const cls = where === 'card' ? 'subagent-stop' : where === 'row' ? 'icon-btn side-stop' : 'icon-btn live-stop';
  const label = stopping ? `Stopping ${name}` : `Stop ${name}`;
  const text = where === 'card' ? `<span>${stopping ? 'Stopping…' : 'Stop'}</span>` : '';
  return `<button class="${cls}${stopping ? ' stopping' : ''}" data-cmd="stopSubagent" data-arg="${escapeHtml(agentId)}" title="${escapeHtml(stopping ? STOPPING_TITLE : STOP_TITLE)}" aria-label="${escapeHtml(label)}"${stopping ? ' disabled' : ''}><i class="codicon codicon-${stopping ? 'loading codicon-modifier-spin' : 'debug-stop'}"></i>${text}</button>`;
}

/** The tooltip of a background shell's Stop that can be pressed (SA-294). */
export const SHELL_STOP_TITLE = 'Stop this background shell and let the main session carry on. Asks first.';
/** The tooltip of a background shell's Stop already pressed. */
export const SHELL_STOPPING_TITLE = 'Stopping this background shell…';
/** Why a shell cannot be stopped: the main session's log says it has ended. */
export const SHELL_STOP_FINISHED_REASON = 'This background shell has finished, so there is nothing to stop.';
/** Why a shell cannot be stopped: no chat with its session runs in this window, and only that chat's process can stop it. */
export const SHELL_STOP_NO_CHAT_REASON =
  'The session is not running in Chat here in this window, so this background shell cannot be stopped from here. A session open in a terminal or in another window can only stop it there.';

/** The longest a command is quoted in the confirm; a longer one is cut with "…". */
const CONFIRM_COMMAND_MAX = 300;

/**
 * The confirm before a background shell is stopped (SA-294): it names the shell and the command it runs, says what
 * follows, and has the one button that stops it, after `keep`.
 */
export function shellStopConfirm(name: string, command: string | undefined): { message: string; detail: string; keep: string; button: string } {
  const cmd = command?.trim();
  const quoted = cmd ? (cmd.length > CONFIRM_COMMAND_MAX ? `${cmd.slice(0, CONFIRM_COMMAND_MAX - 1)}…` : cmd) : '';
  return {
    message: `Stop the background shell "${name}"?`,
    detail:
      `${quoted ? `Command: ${quoted}\n\n` : ''}` +
      'It ends where it is, and the main session carries on. Claude is told it was stopped at its next step, or with your next message when it is idle. This cannot be undone.',
    keep: KEEP_RUNNING,
    button: 'Stop Shell',
  };
}

/** What the notice says when a shell's Stop found nothing to stop: it ended first. */
export function shellNotRunningNote(name: string): string {
  return `The background shell "${name}" had already finished, so there was nothing to stop.`;
}

/**
 * A running background shell's Stop at the end of its Live notice row (SA-294): an icon only, as a subagent's is
 * there. The page's click handler posts `stopShell` with the task id; the extension asks first. While a stop is on its
 * way (`stopping`) it is disabled and says so. `label`: the row's name for it ('background shell "npm test"').
 */
export function shellStopButtonHtml(taskId: string, label: string, stopping = false): string {
  label = `${stopping ? 'Stopping' : 'Stop'} ${label}`;
  return `<button class="icon-btn live-stop${stopping ? ' stopping' : ''}" data-cmd="stopShell" data-arg="${escapeHtml(taskId)}" title="${escapeHtml(stopping ? SHELL_STOPPING_TITLE : SHELL_STOP_TITLE)}" aria-label="${escapeHtml(label)}"${stopping ? ' disabled' : ''}><i class="codicon codicon-${stopping ? 'loading codicon-modifier-spin' : 'debug-stop'}"></i></button>`;
}

/**
 * The Stop in a run's own view, beside its message box's Send. Unlike the others it shows when it cannot stop, off
 * (aria-disabled, so its tooltip with the reason still shows) and saying why.
 */
export function renderRunStop(stop: { blocked: string; stopping?: boolean; agentId: string }): string {
  const off = !!stop.blocked || !!stop.stopping;
  const title = stop.stopping ? STOPPING_TITLE : stop.blocked || STOP_TITLE;
  return `<button class="btn run-stop${stop.stopping ? ' stopping' : ''}" id="run-stop" data-agent="${escapeHtml(stop.agentId)}" data-blocked="${escapeHtml(stop.blocked)}" title="${escapeHtml(title)}" aria-disabled="${off}"><i class="codicon codicon-${stop.stopping ? 'loading codicon-modifier-spin' : 'debug-stop'}"></i><span>${stop.stopping ? 'Stopping…' : 'Stop subagent'}</span></button>`;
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
 * `unsent`: messages given back that the page has not yet said it has (data-unsent). `stop`: the run's Stop (SA-280),
 * why it is off ('' when it can stop), and whether a stop is on its way.
 */
export function renderRunMessage(
  name: string,
  blocked = '',
  unsent: readonly RunUnsent[] = [],
  stop: { blocked: string; stopping?: boolean; agentId: string } = { blocked: STOP_FINISHED_REASON, agentId: '' },
): string {
  const off = blocked ? ' disabled' : '';
  const label = `Message to ${name}, passed on by the main session`;
  const back = unsent.length ? ` data-unsent="${escapeHtml(JSON.stringify(unsent))}"` : '';
  return `<footer class="composer run-message" id="run-message" data-blocked="${escapeHtml(blocked)}"${back}>
  <div class="composer-box">
    <textarea id="run-message-input" rows="1" placeholder="Message this subagent" aria-label="${escapeHtml(label)}" aria-describedby="run-message-help run-message-reason run-message-status"${off}></textarea>
    <div class="composer-actions">
      ${renderRunStop(stop)}
      <button class="btn primary" id="run-message-send" title="Send (Enter). Shift+Enter adds a line." disabled><i class="codicon codicon-send"></i><span>Send</span></button>
    </div>
  </div>
  <div class="composer-status run-message-help" id="run-message-help"${blocked ? ' hidden' : ''}><i class="codicon codicon-info"></i><span>${escapeHtml(RUN_MESSAGE_HELP)}</span></div>
  <div class="composer-status run-message-reason" id="run-message-reason"${blocked ? '' : ' hidden'}><i class="codicon codicon-circle-slash"></i><span>${escapeHtml(blocked)}</span></div>
  <div class="composer-status" id="run-message-status" role="status" aria-live="polite"></div>
</footer>`;
}
