// Hook runs as the chat and the transcript show them (docs/dev/claude-stream-json.md section 17): one small line per
// hook that said something, blocked or failed. A start's SessionStart hooks are gathered in one collapsed row at the
// head of the reply, drawn the same way live (from stdout's `hook_response` events) and logged (from the log's hook
// attachments), so the row neither moves nor changes size when the log takes over from the live stream (SA-417).
// No VS Code imports here, and none of claudeChat (which imports the parser), so both sides can use it.

import { escapeHtml } from './format';

/** How one hook's run ended, as the chat shows it (doc section 17). */
export interface HookRun {
  /** Claude Code's name for it: the hook event, with the matcher for a tool event (`PreToolUse:Bash`). */
  name: string;
  /**
   * `blocked`: it stopped what it ran for (exit code 2, or a block or deny in the JSON it printed). `failed`: it went
   * wrong without blocking (another exit code, or exit code 2 for an event that cannot block, such as SessionStart).
   * `ran`: it ran and printed something.
   */
  outcome: 'blocked' | 'failed' | 'ran';
  /** What it said: the reason in its JSON, else stderr for a block or failure and stdout otherwise. Clipped. */
  detail?: string;
  exitCode?: number;
}

/** The most of a hook's output a notice shows. */
export const MAX_HOOK_DETAIL = 600;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return obj(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** Whether a hook's name is a SessionStart one (`SessionStart:startup`, `:resume`, `:compact`, `:clear`). */
export function isSessionStart(name: string | undefined): boolean {
  return !!name && /^SessionStart(?::|$)/.test(name);
}

/** What one hook's run reported, from whichever side read it. */
interface HookReport {
  name?: string;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  /** stdout and stderr together, as the stream sends it. */
  output?: string;
  /** `error` or `cancelled` for a run that went wrong whatever its exit code. */
  outcome?: string;
}

/** The rule both sides use: a block, a failure, something said, or undefined for a run that said nothing. */
function readRun(r: HookReport): HookRun | undefined {
  const name = r.name?.trim() || 'A';
  const exitCode = r.exitCode;
  const stdout = (r.stdout ?? '').trim();
  const stderr = (r.stderr ?? '').trim();
  const output = (r.output ?? '').trim();
  const clip = (s: string | undefined) => (!s ? undefined : s.length > MAX_HOOK_DETAIL ? `${s.slice(0, MAX_HOOK_DETAIL).trimEnd()}…` : s);
  // A hook may answer in JSON on stdout with exit code 0: a block or a deny there stops things as exit code 2 does.
  const json = stdout.startsWith('{') ? jsonObject(stdout) : undefined;
  const specific = obj(json?.hookSpecificOutput);
  const jsonBlocks = !!json && (json.decision === 'block' || json.continue === false || specific?.permissionDecision === 'deny');
  // A SessionStart hook cannot block: Claude Code logs its exit code 2 as a non-blocking error, and the session goes on.
  if ((exitCode === 2 && !isSessionStart(name)) || jsonBlocks) {
    const reason = jsonBlocks ? (str(json?.reason) ?? str(json?.stopReason) ?? str(specific?.permissionDecisionReason) ?? str(json?.systemMessage))?.trim() : undefined;
    return { name, outcome: 'blocked', detail: clip(reason || stderr || output), exitCode };
  }
  if (r.outcome === 'error' || r.outcome === 'cancelled' || (exitCode !== undefined && exitCode !== 0)) {
    return { name, outcome: 'failed', detail: clip(stderr || output || stdout), exitCode };
  }
  const said = json ? str(json.systemMessage)?.trim() : stdout;
  return said ? { name, outcome: 'ran', detail: clip(said), exitCode } : undefined;
}

/**
 * A `system`/`hook_response` event as the chat shows it, or undefined for one that ran fine and said nothing (most of
 * them: a notice for every quiet Stop or prompt hook would bury the reply). `hook_started` is never shown: only how a
 * run ended says anything.
 */
export function hookRun(ev: Record<string, unknown>): HookRun | undefined {
  if (ev.type !== 'system' || ev.subtype !== 'hook_response') {
    return undefined;
  }
  return readRun({
    name: str(ev.hook_name)?.trim() || str(ev.hook_event)?.trim(),
    exitCode: typeof ev.exit_code === 'number' ? ev.exit_code : undefined,
    stdout: str(ev.stdout),
    stderr: str(ev.stderr),
    output: str(ev.output),
    outcome: str(ev.outcome),
  });
}

/**
 * What Claude Code puts before a failed hook's stderr in the log, which the stream's `hook_response` does not have:
 * `Failed with non-blocking status code: ` (then `No stderr output` for an empty one), or `[<command>]: `.
 */
function loggedStderr(stderr: string, command: string | undefined): string {
  let s = stderr.trim();
  if (s.startsWith('Failed with non-blocking status code: ')) {
    s = s.slice('Failed with non-blocking status code: '.length);
  } else if (command && s.startsWith(`[${command}]: `)) {
    s = s.slice(command.length + 4);
  } else if (!command) {
    s = s.replace(/^\[[^\]\n]*\]: /, '');
  }
  return s.trim() === 'No stderr output' ? '' : s;
}

/** One SessionStart hook's run as the log records it: which start it was part of, and what it shows (none: quiet). */
export interface LoggedStartHook {
  /** The start's id: every hook of one start shares the attachment's `toolUseID`. Empty when the record has none. */
  start: string;
  run?: HookRun;
}

/**
 * A log attachment of a SessionStart hook's run, or undefined for any other attachment: `hook_success` (its full
 * `stdout`, not `content`, which is a 2 KB preview of a long output), `hook_non_blocking_error` (a non-zero exit code;
 * SessionStart cannot block, so exit code 2 is one too) and `hook_cancelled` (timed out). The same rule as the stream's
 * hook_response, so a hook reads the same live and logged. `hook_system_message` and `hook_additional_context` say
 * again what the `hook_success` beside them has, and are not runs: undefined.
 */
export function loggedStartHook(attachment: unknown): LoggedStartHook | undefined {
  const a = obj(attachment);
  const name = str(a?.hookName)?.trim();
  if (!a || !(isSessionStart(name) || a.hookEvent === 'SessionStart')) {
    return undefined;
  }
  const exitCode = typeof a.exitCode === 'number' ? a.exitCode : undefined;
  const start = str(a.toolUseID) ?? '';
  const hookName = name || 'SessionStart';
  switch (a.type) {
    case 'hook_success':
      return { start, run: readRun({ name: hookName, exitCode, stdout: str(a.stdout) ?? str(a.content), stderr: str(a.stderr) }) };
    case 'hook_non_blocking_error':
      return { start, run: readRun({ name: hookName, exitCode, stdout: str(a.stdout), stderr: loggedStderr(str(a.stderr) ?? '', str(a.command)), outcome: 'error' }) };
    case 'hook_cancelled':
      return { start, run: readRun({ name: hookName, outcome: 'cancelled' }) };
    default:
      return undefined;
  }
}

/** A hook notice's words, which are also what a screen reader hears. */
export function hookText(h: HookRun): string {
  const who = `${h.name} hook`;
  switch (h.outcome) {
    case 'blocked':
      return `${who} blocked this${h.detail ? `: ${h.detail}` : '.'}`;
    case 'failed':
      return `${who} failed${h.exitCode !== undefined ? ` (exit code ${h.exitCode})` : ''}${h.detail ? `: ${h.detail}` : '.'}`;
    default:
      return `${who}: ${h.detail ?? ''}`;
  }
}

/** One hook's line: small, and not an alert, so the reply goes on around it. A block names the hook, so the user knows where to look. */
export function renderHookLine(h: HookRun, role = true): string {
  const icon = h.outcome === 'blocked' ? 'circle-slash' : h.outcome === 'failed' ? 'warning' : 'zap';
  return `<div class="chat-hook ${h.outcome}"${role ? ' role="status"' : ''} title="${escapeHtml(`A ${h.name} hook from your Claude Code settings`)}"><i class="codicon codicon-${icon}"></i><span>${escapeHtml(hookText(h))}</span></div>`;
}

/** The collapsed row's words: how many hooks said something, and how many of them failed. */
export function startHooksLabel(hooks: readonly HookRun[]): string {
  const failed = hooks.filter((h) => h.outcome !== 'ran').length;
  return `SessionStart ${hooks.length === 1 ? 'hook' : 'hooks'} (${hooks.length}${failed ? `, ${failed} failed` : ''})`;
}

/**
 * A key for one start's row that is the same live and logged (the same hooks say the same words in the same order), so
 * the page keeps the row open when the log's copy replaces the live one, and when the live reply is drawn again.
 */
export function startHooksKey(hooks: readonly HookRun[]): string {
  let h = 0x811c9dc5;
  for (const c of hooks.map(hookText).join('\n')) {
    h = Math.imul(h ^ c.codePointAt(0)!, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * One start's SessionStart hooks as one row at the head of the reply, collapsed: it opens (a click, or Enter or Space
 * on it) to each hook's line, in the order they finished. A failed one is counted on the row, so it is not hidden.
 * The same markup live and logged.
 */
export function renderStartHooks(hooks: readonly HookRun[]): string {
  if (!hooks.length) {
    return '';
  }
  const failed = hooks.some((h) => h.outcome !== 'ran');
  return (
    `<details class="chat-start-hooks${failed ? ' failed' : ''}" data-hooks-key="${startHooksKey(hooks)}">` +
    `<summary title="What the SessionStart hooks in your Claude Code settings printed when this session started"><i class="codicon codicon-${failed ? 'warning' : 'zap'}"></i><span>${escapeHtml(startHooksLabel(hooks))}</span></summary>` +
    `<div class="chat-start-hooks-list">${hooks.map((h) => renderHookLine(h, false)).join('')}</div></details>`
  );
}
