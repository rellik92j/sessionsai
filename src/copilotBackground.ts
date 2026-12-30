// What Copilot CLI has running in the background of a Chat here session, as `session.tasks.list` names it, and how the
// tab says so. No VS Code imports here, so it can be unit-tested with plain Node.

/** One command or subagent that goes on after the reply that started it. */
export interface BackgroundTask {
  id: string;
  kind: 'command' | 'agent';
  /** A command's first line, or what a subagent was asked to do. */
  name: string;
  /** A command that does not end with Copilot CLI's process: a server, usually. */
  detached?: boolean;
  /** The reply that started it waits for it, so it is not in the background. */
  foreground?: boolean;
  /** A command's shell. */
  pid?: number;
}

/** A longer command or description is cut here. */
const NAME_MAX = 80;
/** Of more tasks than this, the rest are counted. */
const NAMES_MAX = 5;

function short(v: unknown): string | undefined {
  const line = typeof v === 'string' ? v.split(/\r?\n/).find((l) => l.trim())?.replace(/\s+/g, ' ').trim() : undefined;
  const chars = [...(line ?? '')];
  return chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : line || undefined;
}

/**
 * The tasks a `session.tasks.list` reply has as running. One that has ended stays in the list, and so does a subagent
 * that has answered and could be asked again (`idle`): neither runs. A task with no id, or of a kind not known, is left
 * out.
 */
export function runningTasks(reply: unknown): BackgroundTask[] {
  const list = reply && typeof reply === 'object' ? (reply as { tasks?: unknown }).tasks : undefined;
  const out: BackgroundTask[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const t = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    if (t.status !== 'running' || typeof t.id !== 'string' || !t.id) {
      continue;
    }
    if (t.type === 'shell') {
      out.push({
        id: t.id,
        kind: 'command',
        name: short(t.command) ?? short(t.description) ?? 'a command',
        ...(t.attachmentMode === 'detached' ? { detached: true } : {}),
        ...(t.executionMode === 'sync' ? { foreground: true } : {}),
        ...(typeof t.pid === 'number' ? { pid: t.pid } : {}),
      });
    } else if (t.type === 'agent') {
      out.push({ id: t.id, kind: 'agent', name: short(t.description) ?? short(t.displayName) ?? 'a subagent', ...(t.executionMode === 'sync' ? { foreground: true } : {}) });
    }
  }
  return out;
}

/**
 * The tasks by name: `"npm run build" and the subagent "Review the docs"`, and after the first five `and 3 more`. `pids`
 * adds a detached one's process id.
 */
export function taskNames(tasks: readonly BackgroundTask[], pids = false): string {
  const names = tasks.slice(0, NAMES_MAX).map((t) => `${t.kind === 'agent' ? 'the subagent ' : ''}"${t.name}"${pids && t.detached && t.pid !== undefined ? ` (process ${t.pid})` : ''}`);
  if (tasks.length > names.length) {
    names.push(`${tasks.length - names.length} more`);
  }
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? '');
}

/** The chat bar's line while something runs and no reply does. */
export const stillRunningText = (tasks: readonly BackgroundTask[]): string => `Still running: ${taskNames(tasks)}. End chat stops ${tasks.length > 1 ? 'them' : 'it'}.`;

/**
 * What Copilot CLI's process took with it when it went away, and what may go on without it: a detached command, and what
 * another one's shell ran. The process id is the shell's, which has ended for the latter (seen).
 */
export function leftRunningText(tasks: readonly BackgroundTask[]): string {
  const ended = tasks.filter((t) => t.kind === 'agent');
  const left = tasks.filter((t) => t.kind === 'command');
  return [
    ended.length ? `This ended with it: ${taskNames(ended)}.` : '',
    left.length ? `This may still be running, and SessionsAI can no longer stop it: ${taskNames(left, true)}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

/** What the tab says when Stop had to end Copilot CLI's process tree, on Windows, and these detached commands went with it. */
export const endedWithStopText = (tasks: readonly BackgroundTask[]): string =>
  `Copilot CLI did not answer Stop, so SessionsAI ended it, and with it what it had started detached: ${taskNames(tasks)}.`;

/** The Stop button's tooltip in a Copilot CLI tab. */
export const COPILOT_STOP_TIP =
  'Stop the reply, and the commands and subagents it has running in the background. A command started detached, often a server, goes on until you end the chat.';

/** The sentence a question that offers to end the chat ends with; empty when nothing runs. `names` as taskNames has it. */
export const endsBackgroundText = (names: string): string => (names ? ` Ending the chat also stops what Copilot has running in the background: ${names}.` : '');
