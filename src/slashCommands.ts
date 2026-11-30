// The `/` menu in Chat here's message box (SA-120): Claude Code's slash commands and skills, as its `system`/`init`
// reports them (docs/dev/claude-stream-json.md section 18), and the commands Chat here handles itself.
// No VS Code imports here, so it can be unit-tested with plain Node.

/** What one `init` says Claude Code takes after a `/`: names only, without the slash. */
export interface ReportedCommands {
  /** `slash_commands`: every command and skill the process takes in `-p` mode, in Claude Code's order. */
  commands: string[];
  /** `skills`: the names among them that are skills. */
  skills: string[];
  /** `terminal_slash_commands`: commands Claude Code marks as the terminal's; some still work here, some do not. */
  terminal: string[];
}

/** One row of the menu. */
export interface SlashCommand {
  /** Without the slash. */
  name: string;
  /** `chat`: Chat here handles it and does not send it; `skill` or `command`: Claude Code runs it. */
  kind: 'chat' | 'skill' | 'command';
  /** Why to pick it, or what to know first; the row shows it. */
  note?: string;
  /** Claude Code lists it as a terminal command, so it may not work over a chat from here. */
  terminal?: boolean;
}

/**
 * A command name as Claude Code writes them (`compact`, `code-review`, `plugin:skill`); anything else is skipped,
 * internal ones (`__remote-workflow`) included.
 */
const NAME = /^[A-Za-z0-9][\w.:-]{0,79}$/;
/** At most this many names are kept from one list, so an odd `init` cannot flood the page. */
const MAX_NAMES = 500;

/** The valid names in `v` when it is an array, deduplicated, in order; undefined when it is not an array. */
function names(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) {
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of v) {
    if (typeof n === 'string' && NAME.test(n) && !seen.has(n.toLowerCase())) {
      seen.add(n.toLowerCase());
      out.push(n);
      if (out.length >= MAX_NAMES) {
        break;
      }
    }
  }
  return out;
}

/**
 * The commands a `system`/`init` event lists, or undefined when it has no `slash_commands` array (an older CLI, or
 * another shape). A missing or odd `skills` or `terminal_slash_commands` counts as empty.
 */
export function commandsFromInit(ev: Record<string, unknown>): ReportedCommands | undefined {
  const commands = names(ev.slash_commands);
  if (!commands) {
    return undefined;
  }
  return { commands, skills: names(ev.skills) ?? [], terminal: names(ev.terminal_slash_commands) ?? [] };
}

/** The same lists, read back from storage: undefined unless it has the shape commandsFromInit makes. */
export function normalizeReported(v: unknown): ReportedCommands | undefined {
  if (!v || typeof v !== 'object') {
    return undefined;
  }
  const o = v as Record<string, unknown>;
  const commands = names(o.commands);
  return commands ? { commands, skills: names(o.skills) ?? [], terminal: names(o.terminal) ?? [] } : undefined;
}

/** Whether two lists are the same, so an `init` that repeats the last one (every turn has one) changes nothing. */
export function sameReported(a: ReportedCommands | undefined, b: ReportedCommands | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * What Chat here does itself with a Claude Code session, ahead of what Claude Code reports. `/rc` and `/remote-control`
 * become the Remote Control request (doc section 10), and `/clear`, `/reset` and `/new` are not sent (section 13).
 */
const CLAUDE_LOCAL: SlashCommand[] = [
  { name: 'rc', kind: 'chat', note: 'Turn Remote Control on; /rc off turns it off' },
  { name: 'remote-control', kind: 'chat', note: 'The same as /rc' },
  { name: 'clear', kind: 'chat', note: 'Not sent from here: offers Continue in new session' },
  { name: 'reset', kind: 'chat', note: 'The same as /clear' },
  { name: 'new', kind: 'chat', note: 'The same as /clear' },
];

/**
 * The menu for a session: for Claude Code, Chat here's own commands, then what Claude Code last reported in this
 * folder, in its order. Names Chat here handles itself are not repeated. Copilot CLI reports no list and Chat here handles nothing itself there, so its menu is empty.
 */
export function slashMenu(source: string, reported?: ReportedCommands): SlashCommand[] {
  if (source !== 'claude') {
    return [];
  }
  const local = new Set(CLAUDE_LOCAL.map((c) => c.name));
  const skills = new Set((reported?.skills ?? []).map((n) => n.toLowerCase()));
  const terminal = new Set((reported?.terminal ?? []).map((n) => n.toLowerCase()));
  const rest: SlashCommand[] = [];
  for (const name of reported?.commands ?? []) {
    const key = name.toLowerCase();
    if (local.has(key)) {
      continue;
    }
    rest.push({
      name,
      kind: skills.has(key) ? 'skill' : 'command',
      ...(terminal.has(key) ? { terminal: true, note: 'Claude Code lists this as a terminal command: it may not work here' } : {}),
    });
  }
  return [...CLAUDE_LOCAL, ...rest];
}

/** How many folders' lists are kept in storage; the least recently reported go first. */
export const MAX_FOLDERS = 30;

/** The stored lists by folder, newest first, with `folder`'s set to `reported` and the oldest beyond MAX_FOLDERS dropped. */
export function storeReported(stored: unknown, folder: string, reported: ReportedCommands): Record<string, ReportedCommands> {
  const out: Record<string, ReportedCommands> = { [folder]: reported };
  if (stored && typeof stored === 'object') {
    for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
      if (Object.keys(out).length >= MAX_FOLDERS) {
        break;
      }
      const r = k !== folder ? normalizeReported(v) : undefined;
      if (r) {
        out[k] = r;
      }
    }
  }
  return out;
}

/** True when `folder` is already the newest stored entry and holds `reported`: storing it again would change nothing. */
export function storedNewest(stored: unknown, folder: string, reported: ReportedCommands): boolean {
  return !!stored && typeof stored === 'object' && Object.keys(stored)[0] === folder && sameReported(loadReported(stored, folder), reported);
}

/** The folder's stored list, if any. */
export function loadReported(stored: unknown, folder: string): ReportedCommands | undefined {
  return stored && typeof stored === 'object' && Object.prototype.hasOwnProperty.call(stored, folder)
    ? normalizeReported((stored as Record<string, unknown>)[folder])
    : undefined;
}
