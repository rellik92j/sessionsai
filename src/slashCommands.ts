// The `/` menu in Chat here's message box (SA-120): Claude Code's slash commands and skills, as its `system`/`init`
// reports them, with the descriptions, argument hints and aliases its `initialize` reply adds (SA-142;
// docs/dev/claude-stream-json.md section 18), and the commands Chat here handles itself.
// No VS Code imports here, so it can be unit-tested with plain Node.

/** What the `initialize` reply says about one command, beyond its name. Every field may be missing. */
export interface CommandDetail {
  /** `description`, cut to MAX_DESCRIPTION. */
  description?: string;
  /** `argumentHint`, such as `<name>` or `[low|medium|high]`. */
  argumentHint?: string;
  /** `aliases`: other names Claude Code takes for it, without the slash. */
  aliases?: string[];
  /**
   * Whether it is one of Claude Code's own (SA-194): `true` when the reply marks it `builtin`, `false` when the reply
   * lists it without the mark (a folder's, the user's or a plugin's own). Missing when nothing says, as in lists stored
   * before SA-194, which therefore offer no command mid-message.
   */
  builtin?: boolean;
}

/** What one `init` says Claude Code takes after a `/`: names only, without the slash. */
export interface ReportedCommands {
  /** `slash_commands`: every command and skill the process takes in `-p` mode, in Claude Code's order. */
  commands: string[];
  /** `skills`: the names among them that are skills. */
  skills: string[];
  /** `terminal_slash_commands`: commands Claude Code marks as the terminal's; some still work here, some do not. */
  terminal: string[];
  /**
   * From the process's `initialize` reply, by name, for names in `commands` only. Missing on an older CLI, a refused
   * request, before the reply came, and in lists stored by builds before SA-142.
   */
  details?: Record<string, CommandDetail>;
}

/** One row of the menu. */
export interface SlashCommand {
  /** Without the slash. */
  name: string;
  /** `chat`: Chat here handles it and does not send it; `skill` or `command`: Claude Code runs it. */
  kind: 'chat' | 'skill' | 'command';
  /** Why to pick it, or what to know first; the row shows it when there is no description. */
  note?: string;
  /** Claude Code lists it as a terminal command, so it may not work over a chat from here. */
  terminal?: boolean;
  /** Claude Code's description of it; the row shows it. */
  description?: string;
  /** What it takes after the name, as Claude Code writes it. */
  argumentHint?: string;
  /** Other names Claude Code takes for it: typing one finds this row. */
  aliases?: string[];
  /**
   * Claude loads it when it is named later in a message, not only at the start (SA-188, SA-194; doc section 18): every
   * skill, and a command Claude Code's `initialize` reply lists without `builtin` (a folder's, the user's or a plugin's
   * own). Missing for built-in commands, MCP prompts and commands nothing says of.
   */
  midMessage?: true;
}

/**
 * A command name as Claude Code writes them (`compact`, `code-review`, `plugin:skill`); anything else is skipped,
 * internal ones (`__remote-workflow`) included.
 */
const NAME = /^[A-Za-z0-9][\w.:-]{0,79}$/;
/**
 * An MCP prompt's name (SA-403; doc section 18): `mcp__<server>__<prompt>`, where Claude Code keeps the prompt name as
 * it is, `/` included (`mcp__probe_dots__slash/name`). The same characters as NAME otherwise, and the same length.
 */
const MCP_NAME = /^mcp__[\w.:/-]{1,75}$/;

/** Whether `n` is a name Claude Code lists after a `/`, by NAME or, for an MCP prompt, MCP_NAME. */
function validName(n: string): boolean {
  return NAME.test(n) || MCP_NAME.test(n);
}
/** At most this many names are kept from one list, so an odd `init` cannot flood the page. */
const MAX_NAMES = 500;

/** A description is cut to this many characters: the row shows one line of it, its tooltip the rest. */
export const MAX_DESCRIPTION = 300;
/** An argument hint longer than this is cut too (Claude Code's own run to about 90). */
const MAX_HINT = 120;
/** At most this many aliases are kept for one command. */
const MAX_ALIASES = 10;

/** The valid names in `v` when it is an array, deduplicated, in order, at most `max`; undefined when it is not an array. */
function names(v: unknown, max = MAX_NAMES): string[] | undefined {
  if (!Array.isArray(v)) {
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of v) {
    if (typeof n === 'string' && validName(n) && !seen.has(n.toLowerCase())) {
      seen.add(n.toLowerCase());
      out.push(n);
      if (out.length >= max) {
        break;
      }
    }
  }
  return out;
}

/** `v` on one line, trimmed and cut to `max` characters (the last one an ellipsis); undefined when it is no text. */
function text(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') {
    return undefined;
  }
  const t = v.replace(/\s+/g, ' ').trim();
  if (!t) {
    return undefined;
  }
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/**
 * One command's details, from the reply (`fromReply`) or from storage: only the fields that are there and of the right
 * type. From the reply, `builtin` is always set, `false` when the entry has no `builtin: true` (doc section 18); from
 * storage, it is kept only when it is a boolean.
 */
function detail(v: unknown, name: string, fromReply = false): CommandDetail | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    return undefined;
  }
  const o = v as Record<string, unknown>;
  const description = text(o.description, MAX_DESCRIPTION);
  const argumentHint = text(o.argumentHint, MAX_HINT);
  const aliases = names(o.aliases, MAX_ALIASES)?.filter((a) => a.toLowerCase() !== name.toLowerCase());
  const builtin = fromReply ? o.builtin === true : typeof o.builtin === 'boolean' ? o.builtin : undefined;
  const out: CommandDetail = {
    ...(description ? { description } : {}),
    ...(argumentHint ? { argumentHint } : {}),
    ...(aliases?.length ? { aliases } : {}),
    ...(builtin !== undefined ? { builtin } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

/** `details[name]` when it is the object's own (a command may be called `constructor`). */
function own<T>(details: Record<string, T> | undefined, name: string): T | undefined {
  return details && Object.prototype.hasOwnProperty.call(details, name) ? details[name] : undefined;
}

/**
 * The `initialize` control request, with nothing in it but its subtype (doc section 18). Sent as a process starts, it
 * changes nothing about how the process runs; its reply lists each command's description, argument hint and aliases.
 */
export function initializeLine(requestId: string): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'initialize' } }) + '\n';
}

/**
 * Each command's details from an `initialize` control reply's `response` (`{commands: [{name, description,
 * argumentHint, aliases?, builtin?}, …], …}`), by name; undefined when it has no `commands` array (another shape, or
 * an older CLI). Entries without a valid name, and fields of another type, are skipped. Every entry kept says whether
 * it is built in (SA-194).
 */
export function detailsFromInitialize(response: unknown): Record<string, CommandDetail> | undefined {
  const list = response && typeof response === 'object' ? (response as Record<string, unknown>).commands : undefined;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const out: Record<string, CommandDetail> = {};
  let count = 0;
  for (const c of list) {
    const name = c && typeof c === 'object' ? (c as Record<string, unknown>).name : undefined;
    if (typeof name !== 'string' || !validName(name) || own(out, name)) {
      continue;
    }
    const d = detail(c, name, true);
    if (d) {
      out[name] = d;
      if (++count >= MAX_NAMES) {
        break;
      }
    }
  }
  return out;
}

/** How a `commands_changed` entry names an MCP prompt for the eye: `<server>:<prompt> (MCP)` (doc section 18, SA-399). */
const MCP_DISPLAY = /^(.+) \(MCP\)$/;
/** A name an MCP prompt's details are kept under: `mcp__` and no whitespace; whether init lists it decides the rest. */
const MCP_KEY = /^mcp__\S{1,200}$/;

/** A server name as Claude Code puts it in an `mcp__` name: every character but `[A-Za-z0-9_-]` becomes `_`. */
function mcpServerPart(server: string): string {
  return server.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * The MCP prompts' details in a `system`/`commands_changed` event (SA-399; doc section 18), by the `mcp__` names `init`
 * lists them under; undefined when the event has no `commands` array. Claude Code sends one each time an MCP server
 * connects, each with the whole list so far: the `initialize` reply's commands, which are skipped here, and each
 * connected server's prompts. A prompt comes as `<server>:<prompt> (MCP)`, or under its `mcp__` name when the server
 * name has a space, sometimes with its `mcp__` name as an alias. Claude Code keeps the prompt name as it is and puts
 * `_` for each character of the server name outside `[A-Za-z0-9_-]`; a server name may hold a colon, so a display name
 * gives a name for each place it could split. An `mcp__` name or alias is sure, and wins over a split; a split two
 * entries give different details for is dropped. Only names the `init` list has are ever shown (withDetails), so a
 * wrong split costs nothing, and a row with no description is better than one with another prompt's.
 */
export function mcpDetailsFromCommandsChanged(ev: Record<string, unknown>): Record<string, CommandDetail> | undefined {
  const list = ev.commands;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const sure = new Map<string, CommandDetail>();
  const guessed = new Map<string, CommandDetail | null>();
  for (const c of list) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      continue;
    }
    const { name, aliases } = c as Record<string, unknown>;
    if (typeof name !== 'string') {
      continue;
    }
    const known = [name, ...(Array.isArray(aliases) ? aliases : [])].filter((n): n is string => typeof n === 'string' && MCP_KEY.test(n));
    for (const key of known) {
      const d = detail(c, key, true);
      if (d && !sure.has(key)) {
        sure.set(key, d);
      }
    }
    const display = MCP_DISPLAY.exec(name)?.[1];
    if (known.length || !display) {
      continue;
    }
    // Neither part may be empty.
    for (let i = display.indexOf(':', 1); i > 0 && i < display.length - 1; i = display.indexOf(':', i + 1)) {
      const key = `mcp__${mcpServerPart(display.slice(0, i))}__${display.slice(i + 1)}`;
      const d = MCP_KEY.test(key) ? detail(c, key, true) : undefined;
      if (!d) {
        continue;
      }
      const before = guessed.get(key);
      guessed.set(key, before === undefined || JSON.stringify(before) === JSON.stringify(d) ? d : null);
    }
  }
  const merged = new Map<string, CommandDetail>();
  for (const [key, d] of guessed) {
    if (d) {
      merged.set(key, d);
    }
  }
  for (const [key, d] of sure) {
    merged.set(key, d);
  }
  return Object.fromEntries([...merged].slice(0, MAX_NAMES));
}

/** Claude Code's namespace for the skills claude.ai syncs for the account (doc section 18). */
const SYNCED_SKILL = /^anthropic-skills:/i;

/**
 * The names of the `initialize` reply entries that are skills claude.ai syncs (SA-319; doc section 18): Claude Code
 * lists one under its bare name with an `anthropic-skills:<name>` alias, or, when the bare name collides with another
 * command, under the prefixed name with the bare one as its alias. Either way the name or an alias carries the prefix.
 */
function syncedSkillNames(list: unknown[]): string[] {
  const out: string[] = [];
  for (const c of list) {
    if (!c || typeof c !== 'object') {
      continue;
    }
    const { name, aliases } = c as Record<string, unknown>;
    if (typeof name !== 'string') {
      continue;
    }
    const all = [name, ...(Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === 'string') : [])];
    if (all.some((n) => SYNCED_SKILL.test(n))) {
      out.push(name);
    }
  }
  return out;
}

/**
 * The list an `initialize` reply alone gives, with no turn's `init` (SA-187; doc section 18): every name in its
 * `commands`, in its order, with their details. The reply does not say which names are skills or terminal commands,
 * so a name counts as one when `skills` or `terminal` (what earlier lists said, and the folder's skill folders) has
 * it. A skill claude.ai syncs is the exception: its `anthropic-skills:` name or alias marks it (SA-319). Undefined
 * when the reply has no `commands` array.
 */
export function commandsFromInitialize(response: unknown, skills: Iterable<string> = [], terminal: Iterable<string> = []): ReportedCommands | undefined {
  const list = response && typeof response === 'object' ? (response as Record<string, unknown>).commands : undefined;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const commands = names(list.map((c) => (c && typeof c === 'object' ? (c as Record<string, unknown>).name : undefined))) ?? [];
  const lower = (it: Iterable<string>) => new Set([...it].filter((n) => typeof n === 'string').map((n) => n.toLowerCase()));
  const isSkill = lower([...skills, ...syncedSkillNames(list)]);
  const isTerminal = lower(terminal);
  return withDetails(
    {
      commands,
      skills: commands.filter((n) => isSkill.has(n.toLowerCase())),
      terminal: commands.filter((n) => isTerminal.has(n.toLowerCase())),
    },
    detailsFromInitialize(response),
  );
}

/**
 * Claude Code names an MCP server's prompt `mcp__<server>__<prompt>` (doc section 18). Such a prompt runs only at the
 * start of a message: named later, Claude cannot load it (its Skill tool answers "Unknown skill"; SA-320).
 */
const MCP_PROMPT = /^mcp__/i;

/**
 * A probe's list for a folder (`probed`), with the MCP prompts of the list it replaces (`kept`) put back (SA-193). The
 * probe starts no MCP server, so its list never has them, though the folder's chats do. Each goes back after the name
 * it followed in `kept` that the probe also lists (first, when none), with what `kept` said of it, so a folder whose
 * list has not changed gets back exactly `kept`. A prompt the probe itself lists is not added twice. A chat's next
 * `init` replaces the whole list, which drops a prompt that is gone.
 */
export function withMcpPrompts(probed: ReportedCommands, kept: ReportedCommands | undefined): ReportedCommands {
  const have = new Set(probed.commands.map((n) => n.toLowerCase()));
  const after = new Map<string, string[]>();
  let anchor = '';
  let extra = 0;
  for (const name of kept?.commands ?? []) {
    const key = name.toLowerCase();
    if (have.has(key)) {
      anchor = key;
    } else if (MCP_PROMPT.test(name)) {
      after.set(anchor, [...(after.get(anchor) ?? []), name]);
      extra++;
    }
  }
  if (!kept || !extra) {
    return probed;
  }
  let commands = [...(after.get('') ?? [])];
  for (const name of probed.commands) {
    commands.push(name, ...(after.get(name.toLowerCase()) ?? []));
  }
  commands = commands.slice(0, MAX_NAMES);
  const added = new Set(commands.filter((n) => !have.has(n.toLowerCase())).map((n) => n.toLowerCase()));
  const from = (probedNames: string[], keptNames: string[]) => {
    const is = new Set([...probedNames, ...keptNames.filter((n) => added.has(n.toLowerCase()))].map((n) => n.toLowerCase()));
    return commands.filter((n) => is.has(n.toLowerCase()));
  };
  const details: Record<string, CommandDetail> = {};
  for (const name of commands) {
    const d = added.has(name.toLowerCase()) ? own(kept.details, name) : own(probed.details, name);
    if (d) {
      details[name] = d;
    }
  }
  return withDetails({ commands, skills: from(probed.skills, kept.skills), terminal: from(probed.terminal, kept.terminal) }, details);
}

/**
 * The details of a name `details` has only as an alias (SA-321; doc section 18), when the entry it belongs to is not
 * itself in `listed`: that entry's, with the entry's name first among the aliases. A skill claude.ai syncs is in the
 * `initialize` reply as `docs` with the alias `anthropic-skills:docs` (or the other way round), and a turn's `init`
 * lists it as `anthropic-skills:docs`. Undefined when no entry has the alias, or more than one does: no description
 * is better than another command's.
 */
function aliasDetail(details: Record<string, CommandDetail> | undefined, name: string, listed: Set<string>): CommandDetail | undefined {
  if (!details) {
    return undefined;
  }
  const key = name.toLowerCase();
  let found: [string, CommandDetail] | undefined;
  for (const [entry, d] of Object.entries(details)) {
    if (!d || typeof d !== 'object' || !Array.isArray(d.aliases) || !d.aliases.some((a) => typeof a === 'string' && a.toLowerCase() === key)) {
      continue;
    }
    if (found) {
      return undefined;
    }
    found = [entry, d];
  }
  if (!found || listed.has(found[0].toLowerCase())) {
    return undefined;
  }
  const [entry, d] = found;
  return { ...d, aliases: [entry, ...d.aliases!] };
}

/**
 * `reported` with the details of the names it lists, in its order; as it is when there are none. `init` and
 * `initialize` list the same names, but for a skill claude.ai syncs, whose `init` name may be the reply's alias
 * (aliasDetail). Built the way normalizeReported reads it back, so sameReported holds after storage.
 */
export function withDetails(reported: ReportedCommands, details: Record<string, CommandDetail> | undefined): ReportedCommands {
  const picked: Record<string, CommandDetail> = {};
  const listed = new Set(reported.commands.map((n) => n.toLowerCase()));
  for (const name of reported.commands) {
    const d = detail(own(details, name) ?? aliasDetail(details, name, listed), name);
    if (d) {
      picked[name] = d;
    }
  }
  const { commands, skills, terminal } = reported;
  return Object.keys(picked).length ? { commands, skills, terminal, details: picked } : { commands, skills, terminal };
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

/**
 * The same lists, read back from storage: undefined unless it has the shape commandsFromInit makes. `details` is
 * optional (lists stored before SA-142 have none), and one of another shape is dropped without losing the names.
 */
export function normalizeReported(v: unknown): ReportedCommands | undefined {
  if (!v || typeof v !== 'object') {
    return undefined;
  }
  const o = v as Record<string, unknown>;
  const commands = names(o.commands);
  if (!commands) {
    return undefined;
  }
  const details = o.details && typeof o.details === 'object' && !Array.isArray(o.details) ? (o.details as Record<string, CommandDetail>) : undefined;
  return withDetails({ commands, skills: names(o.skills) ?? [], terminal: names(o.terminal) ?? [] }, details);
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
 * The menu for a Copilot CLI session (SA-339): its skills only, in the order given (copilotSkills.ts). Copilot CLI runs
 * no slash command sent on stdin, and Chat here handles none itself there; a skill named anywhere in a message is one
 * Copilot's model loads, so every row is offered mid-message too.
 */
export function copilotSlashMenu(skills: ReadonlyArray<{ name: string; description?: string }>): SlashCommand[] {
  return skills.map((s) => ({ name: s.name, kind: 'skill' as const, midMessage: true as const, ...(s.description ? { description: s.description } : {}) }));
}

/**
 * The menu for a session: for Claude Code, Chat here's own commands, then what Claude Code last reported in this
 * folder, in its order. Names Chat here handles itself are not repeated. Other sources get an empty menu here; a
 * Copilot CLI session's is copilotSlashMenu.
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
    const d = own(reported?.details, name);
    // An alias Chat here handles itself (`/reset` for `/clear`) is its own row already.
    const aliases = d?.aliases?.filter((a) => !local.has(a.toLowerCase()));
    const skill = skills.has(key);
    // Claude loads a skill named later in a message, and a command that is not built in (a folder's, the user's or a
    // plugin's own), through its Skill tool; it runs no built-in command there. An MCP prompt is not offered: it runs
    // only at the start of a message, and the Skill tool refuses it ("Unknown skill", 2.1.337; doc section 18, SA-320).
    const midMessage = skill || (d?.builtin === false && !MCP_PROMPT.test(name));
    rest.push({
      name,
      kind: skill ? 'skill' : 'command',
      ...(midMessage ? { midMessage: true as const } : {}),
      ...(terminal.has(key) ? { terminal: true, note: 'Claude Code lists this as a terminal command: it may not work here' } : {}),
      ...(d?.description ? { description: d.description } : {}),
      ...(d?.argumentHint ? { argumentHint: d.argumentHint } : {}),
      ...(aliases?.length ? { aliases } : {}),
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

/** Claude Code ends the description of a folder's own command or skill with ` (project)` (doc section 18). */
const PROJECT_MARK = /\(project\)$/;

/**
 * What to show in a folder with no list of its own yet (SA-187): the newest stored list of any folder, since Claude
 * Code's commands and the user's own skills are the same everywhere, without the names its descriptions mark as that
 * folder's own. A list stored without details keeps every name, as nothing says which are the folder's. Undefined
 * when nothing is stored.
 */
export function fallbackReported(stored: unknown): ReportedCommands | undefined {
  if (!stored || typeof stored !== 'object') {
    return undefined;
  }
  for (const v of Object.values(stored as Record<string, unknown>)) {
    const r = normalizeReported(v);
    if (!r) {
      continue;
    }
    const keep = (n: string) => !PROJECT_MARK.test(own(r.details, n)?.description ?? '');
    return withDetails({ commands: r.commands.filter(keep), skills: r.skills.filter(keep), terminal: r.terminal.filter(keep) }, r.details);
  }
  return undefined;
}

/** Every name any stored list says is a skill, and every one it says is a terminal command (commandsFromInitialize). */
export function storedKinds(stored: unknown): { skills: string[]; terminal: string[] } {
  const skills = new Set<string>();
  const terminal = new Set<string>();
  if (stored && typeof stored === 'object') {
    for (const v of Object.values(stored as Record<string, unknown>)) {
      const r = normalizeReported(v);
      r?.skills.forEach((n) => skills.add(n));
      r?.terminal.forEach((n) => terminal.add(n));
    }
  }
  return { skills: [...skills], terminal: [...terminal] };
}
