import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AgentInfo, frontmatterLines } from './agents';
import { isInside } from './format';
import { TerminalEnvSettings, terminalVariable } from './terminalEnv';

// The custom agents GitHub Copilot CLI can start a session as (`copilot --agent <id>`), found where it finds them itself.
// Checked with 1.0.123 (docs/dev/copilot-chat.md, "Agents"). Not listed: agents a plugin or an organization adds.
// No VS Code imports here, so it can be unit-tested with plain Node.

/** Where an agent was found, as a list names it. Both project folders count in the start folder and in its parents. */
export type CopilotAgentFolder = '.github/agents' | '.claude/agents' | 'personal';

/** `name` is the id `--agent` takes: the file's name, with `--` for each folder it is in under the agents folder. */
export interface CopilotAgentInfo extends AgentInfo {
  folder: CopilotAgentFolder;
  /** The frontmatter's `name:`, which Copilot CLI shows and `--agent` takes too, when it is not the id. */
  displayName?: string;
  /** `user-invocable: false`: Copilot CLI leaves it out of its own list, but `--agent` still starts it. */
  hidden?: true;
  /** Its `tools:` has a name only Copilot CLI knows (`namesCopilotTools`). */
  forCopilot?: true;
}

/**
 * The user's own agents folder for a Copilot CLI that this extension starts itself, with its environment: `agents` under
 * COPILOT_HOME, or ~/.copilot/agents. One in a terminal may have another (copilotTerminalAgentsDir).
 */
export function copilotUserAgentsDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(env.COPILOT_HOME || path.join(home, '.copilot'), 'agents');
}

/** The same for one started in a VS Code terminal; undefined when the settings don't tell which folder that is. */
export function copilotTerminalAgentsDir(
  settings: TerminalEnvSettings,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: string = process.platform,
): string | undefined {
  const found = terminalVariable('COPILOT_HOME', settings, env, platform);
  if (!found || (found.value && !path.isAbsolute(found.value))) {
    return undefined;
  }
  if (found.value) {
    return copilotUserAgentsDir({ COPILOT_HOME: found.value });
  }
  const terminalHome = copilotTerminalHome(settings, env, home, platform);
  return terminalHome === null ? undefined : copilotUserAgentsDir({}, terminalHome);
}

/**
 * The home folder of a Copilot CLI in a VS Code terminal: `home`, the extension's own, unless the terminal's settings change
 * the variable it comes from. On Windows that is USERPROFILE; HOME is not looked at. Null when it can't be told, which
 * includes a variable taken away: the system then says where home is.
 */
export function copilotTerminalHome(
  settings: TerminalEnvSettings,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: string = process.platform,
): string | null {
  const name = platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const found = terminalVariable(name, settings, env, platform);
  if (found && found.value === terminalVariable(name, {}, env, platform)?.value) {
    return home;
  }
  return found?.value && path.isAbsolute(found.value) ? path.resolve(found.value) : null;
}

/**
 * The agents a Copilot CLI session started in `folder` can use, in the order that decides which file an id means: the
 * user's in `userDir` (undefined when it isn't known: only the project's are listed), then every `.github/agents`, the
 * nearest first, then every `.claude/agents`. An id met again is left out. A file Copilot CLI does not load is left out
 * too, and does not hide a later one: with such a file it would start without the role. Hidden agents are listed, marked.
 * With `home` null, not known, a folder outside a repository is looked in without its parents: where they end can't be told.
 * Never throws; a folder that cannot be read has none. Past MAX_NAMES or MAX_TOTAL_BYTES the list ends with what was found
 * so far.
 */
export async function listCopilotAgents(folder: string | undefined, userDir: string | undefined, home: string | null = os.homedir()): Promise<CopilotAgentInfo[]> {
  const folders = folder ? await projectFolders(path.resolve(folder), home) : [];
  const roots: [string, CopilotAgentFolder][] = [
    ...(userDir === undefined ? [] : [[userDir, 'personal'] as [string, CopilotAgentFolder]]),
    ...folders.map((dir): [string, CopilotAgentFolder] => [path.join(dir, '.github', 'agents'), '.github/agents']),
    // Never the home folder's own: those are Claude Code's personal agents.
    ...folders.filter((dir) => path.relative(dir, home ?? os.homedir()) !== '').map((dir): [string, CopilotAgentFolder] => [path.join(dir, '.claude', 'agents'), '.claude/agents']),
  ];
  const agents = new Map<string, CopilotAgentInfo>();
  const left = { names: MAX_NAMES, bytes: MAX_TOTAL_BYTES };
  for (const [root, from] of roots) {
    for (const { id, filePath, size } of await agentFiles(root, left)) {
      if (agents.has(id)) {
        continue;
      }
      left.bytes -= size;
      if (left.bytes < 0) {
        // Nothing after it either: a later file with the same id would be listed in place of this one.
        return [...agents.values()];
      }
      const meta = await readAgent(filePath);
      if (meta) {
        agents.set(id, {
          name: id,
          description: meta.description,
          scope: from === 'personal' ? 'user' : 'project',
          filePath,
          folder: from,
          ...(meta.name && meta.name !== id ? { displayName: meta.name } : {}),
          ...(meta.hidden ? { hidden: true as const } : {}),
          ...(namesCopilotTools(meta) ? { forCopilot: true as const } : {}),
        });
      }
    }
  }
  return [...agents.values()];
}

/** `folder` and its parents, nearest first, up to the repository's root; outside a repository, up to `home`. */
async function projectFolders(folder: string, home: string | null): Promise<string[]> {
  const folders: string[] = [];
  const end = home !== null && isInside(folder, home) ? home : undefined;
  for (let dir = folder; ; dir = path.dirname(dir)) {
    folders.push(dir);
    // `.git` is a file in a worktree, which therefore ends at its own folder.
    if ((await fs.lstat(path.join(dir, '.git')).catch(() => undefined)) || (end !== undefined && !isInside(path.dirname(dir), end))) {
      return folders;
    }
    if (path.dirname(dir) === dir) {
      return home === null ? [folder] : folders;
    }
  }
}

// A repository can hold anything, and the picker waits for this list, so there is a limit on all of it. Each is far above what
// a folder of agents has.
/** How deep the folders under an agents folder may go. */
const MAX_DEPTH = 20;
/** Files and folders looked at, over every agents folder together. Each costs up to about a millisecond. */
const MAX_NAMES = 1000;
/** A role is a page or two. Copilot CLI itself refuses a file of 2 MB and takes one of 1 MB. */
const MAX_AGENT_BYTES = 1024 * 1024;
/** What is read of all files together. */
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
/** Characters of frontmatter, which is read in one go; the text of the role below it only counts for the file's size. */
const MAX_FRONTMATTER = 64 * 1024;
/** Maps and lists in each other, the frontmatter itself included. Every level is gone over again for the one above it. */
const MAX_NESTING = 20;

/**
 * The agent files under `root`, the one that wins first when two have the same id: `x.agent.md` before `x.md`, and a file
 * before one in a subfolder. Linked folders are followed, as Copilot CLI follows them, but a folder counts once, so a link
 * back to a folder it is in ends there. Names that start with a dot are skipped. Each other name is taken off `left.names`,
 * and the walk ends when none are left.
 */
async function agentFiles(root: string, left: { names: number }): Promise<{ id: string; filePath: string; size: number }[]> {
  const files: { id: string; filePath: string; size: number }[] = [];
  const seen = new Set<string>();
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || left.names <= 0) {
      return;
    }
    let real: string;
    let names: string[];
    try {
      real = await fs.realpath(dir);
      names = (await fs.readdir(dir)).filter((n) => !n.startsWith('.')).sort();
    } catch {
      return;
    }
    if (seen.has(real)) {
      return;
    }
    seen.add(real);
    const folders: string[] = [];
    const found: { id: string; filePath: string; size: number; plain: boolean }[] = [];
    for (const name of names.slice(0, left.names)) {
      left.names--;
      const filePath = path.join(dir, name);
      const stat = await fs.stat(filePath).catch(() => undefined);
      if (stat?.isDirectory()) {
        folders.push(name);
      } else if (stat?.isFile() && stat.size <= MAX_AGENT_BYTES && name.endsWith('.md')) {
        const plain = !name.endsWith('.agent.md');
        found.push({ id: prefix + name.slice(0, plain ? -'.md'.length : -'.agent.md'.length), filePath, size: stat.size, plain });
      }
    }
    files.push(...found.filter((f) => !f.plain), ...found.filter((f) => f.plain));
    for (const name of folders) {
      await walk(path.join(dir, name), `${prefix}${name}--`, depth + 1);
    }
  };
  await walk(root, '', 0);
  return files;
}

async function readAgent(filePath: string): Promise<CopilotAgentMeta | undefined> {
  try {
    return parseCopilotAgent(new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(filePath)));
  } catch {
    // Unreadable, gone since it was listed, or not UTF-8.
    return undefined;
  }
}

export interface CopilotAgentMeta {
  name?: string;
  description?: string;
  hidden: boolean;
  /** The names in `tools:`; undefined without that field, which allows every tool. */
  tools?: string[];
}

/** Whether an agent's `tools:` names an MCP tool as Copilot CLI does, `server/tool` or `server/*`: Claude Code has `mcp__server__tool`. */
export const namesCopilotTools = ({ tools }: CopilotAgentMeta): boolean => !!tools?.some((t) => /^[\w.-]+\/(\*|[\w.-]+)$/.test(t));

/** Whether Copilot CLI gives an agent with this `tools:` nothing of the MCP server `server`. */
export const lacksServer = ({ tools }: CopilotAgentMeta, server: string): boolean => !!tools && !tools.some((t) => t === '*' || t.startsWith(`${server}/`));

/**
 * What a YAML value is. `other` is a list that holds anything but strings. The `value` of a number is NaN unless it is above 0
 * and written as a whole number, the only kind a field takes: not `5.0`, `1e3` or `010`.
 */
type Value =
  | { kind: 'text'; text: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; value: number }
  | { kind: 'map'; values: Map<string, Value> }
  | { kind: 'texts'; texts: string[] }
  | { kind: 'null' | 'other' };

/** What Copilot CLI takes for the fields it reads. A field that is there with anything else keeps it from loading the file. */
const FIELD_KINDS = new Map<string, readonly Value['kind'][]>([
  ['name', ['text']],
  ['description', ['text']],
  ['user-invocable', ['boolean']],
  ['disable-model-invocation', ['boolean']],
  ['infer', ['boolean']],
  ['tools', ['text', 'texts']],
  ['model', ['text', 'texts']],
  ['skills', ['texts']],
  ['mcp-servers', ['map', 'null']],
  ['hooks', ['map']],
  ['reasoning-effort', ['text']],
]);

/**
 * What an agent file says of itself, or undefined for one Copilot CLI would not load: no frontmatter, no description, a
 * field of the wrong kind, or YAML it cannot read, such as a description with `: ` in it and no quotes. This is no YAML
 * parser. It knows the shapes agent files have (test/fixtures/copilot-agents), and takes one it doesn't know as unreadable:
 * the agent is then missing from a list, where its name can still be typed. The same goes for one past MAX_FRONTMATTER or
 * MAX_NESTING.
 */
export function parseCopilotAgent(text: string): CopilotAgentMeta | undefined {
  // Without blank lines and whole-line comments, which mean nothing outside a block of text, and with one space for several
  // after the indent: a very long run of them would keep the patterns below busy for minutes.
  const front = frontmatterLines(text, /^---\s*$/);
  if (!front || front.reduce((sum, l) => sum + l.length + 1, 0) > MAX_FRONTMATTER) {
    return undefined;
  }
  const lines = front
    .filter((l) => l.trim() && !/^\s*#/.test(l))
    .map((l) => l.replace(/(\S)\s+/g, '$1 '));
  const fields = lines.length ? readMap(lines, 1)?.values : undefined;
  const description = fields?.get('description');
  if (!fields || description?.kind !== 'text') {
    return undefined;
  }
  for (const [key, value] of fields) {
    const servers = key === 'mcp-servers' && value.kind === 'map' ? [...value.values.values()] : [];
    if (FIELD_KINDS.get(key)?.includes(value.kind) === false || !servers.every(isServer)) {
      return undefined;
    }
  }
  const name = fields.get('name');
  const invocable = fields.get('user-invocable');
  const tools = fields.get('tools');
  const named = tools?.kind === 'text' ? tools.text.split(',') : tools?.kind === 'texts' ? tools.texts : undefined;
  return {
    name: (name?.kind === 'text' && oneLine(name.text)) || undefined,
    description: oneLine(description.text) || undefined,
    hidden: invocable?.kind === 'boolean' && !invocable.value,
    ...(named ? { tools: named.map((t) => t.trim()).filter(Boolean) } : {}),
  };
}

/**
 * Whether Copilot CLI takes one of `mcp-servers`. It wants `tools` for each, and `args` for one it runs, if only empty lists;
 * a `timeout` is a whole number above 0.
 */
function isServer(server: Value): boolean {
  if (server.kind !== 'map') {
    return false;
  }
  const field = (name: string) => server.values.get(name);
  const is = (name: string, kind: Value['kind']) => field(name)?.kind === kind;
  const none = (name: string) => field(name) === undefined;
  const texts = (name: string) => {
    const map = field(name);
    return !map || (map.kind === 'map' && [...map.values.values()].every((v) => v.kind === 'text'));
  };
  const type = field('type') ?? { kind: 'text', text: 'local' };
  const timeout = field('timeout') ?? { kind: 'number', value: 1 };
  if (type.kind !== 'text' || !is('tools', 'texts') || timeout.kind !== 'number' || !Number.isSafeInteger(timeout.value) || timeout.value <= 0) {
    return false;
  }
  return type.text === 'http' || type.text === 'sse'
    ? is('url', 'text') && texts('headers')
    : (type.text === 'local' || type.text === 'stdio') && is('command', 'text') && is('args', 'texts') && texts('env') && (none('cwd') || is('cwd', 'text'));
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const indentOf = (line: string) => /^ */.exec(line)![0].length;

const isItem = (line: string) => /^ *-(\s|$)/.test(line);

/** A key, plain or in quotes, then a colon and what follows it. */
const MAP_ENTRY = /^("[^"]*"|'[^']*'|[^\s"'[\]{},:#&*!|>%@`-](?:[^:#]*[^\s:#])?)\s*:(?:\s+(.*))?$/;

const keyOf = (entry: RegExpExecArray) => entry[1].replace(/^(["'])(.*)\1$/, '$2');

/**
 * The `key: value` lines that start at the first one's indent. Undefined, as below, when YAML could not read them. `depth`,
 * here and below, is how many maps and lists the value is in, this one included.
 */
function readMap(lines: readonly string[], depth: number): { kind: 'map'; values: Map<string, Value> } | undefined {
  if (depth > MAX_NESTING) {
    return undefined;
  }
  const indent = indentOf(lines[0]);
  const values = new Map<string, Value>();
  for (let i = 0; i < lines.length; ) {
    // A tab in an indent is an error in YAML.
    const m = indentOf(lines[i]) === indent && lines[i][indent] !== '\t' ? MAP_ENTRY.exec(lines[i].trim()) : null;
    if (!m) {
      return undefined;
    }
    const first = (m[2] ?? '').replace(/^#.*$/, '');
    // A list may stand at its key's own indent.
    const under = linesUnder(lines, i, (l) => indentOf(l) > indent || (!first && indentOf(l) === indent && isItem(l)));
    const key = keyOf(m);
    const value = readValue(first, under, depth + 1);
    if (!value || values.has(key)) {
      return undefined;
    }
    values.set(key, value);
    i += 1 + under.length;
  }
  return { kind: 'map', values };
}

/** The `- item` lines at the first one's indent. */
function readList(lines: readonly string[], depth: number): Value | undefined {
  if (depth > MAX_NESTING) {
    return undefined;
  }
  const indent = indentOf(lines[0]);
  const values: Value[] = [];
  for (let i = 0; i < lines.length; ) {
    const m = indentOf(lines[i]) === indent && isItem(lines[i]) ? /^-(\s*)(.*)$/.exec(lines[i].trim()) : null;
    if (!m) {
      return undefined;
    }
    const under = linesUnder(lines, i, (l) => indentOf(l) > indent);
    // `- key: value` starts a map, whose other keys line up with the first.
    const value = MAP_ENTRY.test(m[2])
      ? readMap([' '.repeat(indent + 1 + m[1].length) + m[2], ...under], depth + 1)
      : readValue(m[2], under, depth + 1);
    if (!value) {
      return undefined;
    }
    values.push(value);
    i += 1 + under.length;
  }
  return listOf(values);
}

/** A list of `values`. */
function listOf(values: readonly Value[]): Value {
  const texts = values.flatMap((v) => (v.kind === 'text' ? [v.text] : []));
  return texts.length === values.length ? { kind: 'texts', texts } : { kind: 'other' };
}

function linesUnder(lines: readonly string[], at: number, belongs: (line: string) => boolean): string[] {
  let end = at + 1;
  while (end < lines.length && belongs(lines[end])) {
    end++;
  }
  return lines.slice(at + 1, end);
}

/** The value after a key or a dash: `first`, on its line, and the lines `under` it. A map or list there is at `depth`. */
function readValue(first: string, under: readonly string[], depth: number): Value | undefined {
  const text = under.map((l) => l.trim());
  if (/^[|>]([+-]?\d?|\d[+-])(\s+#.*)?$/.test(first)) {
    return { kind: 'text', text: text.join('\n') };
  }
  if (under.some((l) => /^ *\t/.test(l))) {
    return undefined;
  }
  if (first || !under.length) {
    return first ? readScalar([first, ...text].join(' '), depth) : { kind: 'null' };
  }
  return isItem(under[0]) ? readList(under, depth) : MAP_ENTRY.test(text[0]) ? readMap(under, depth) : readScalar(text.join(' '), depth);
}

/** A value on one line, or several joined by spaces: quoted, a `[list]` or `{map}`, or plain. */
function readScalar(whole: string, depth: number): Value | undefined {
  if (whole.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(whole);
    // The escapes YAML has and JSON lacks are rare enough to leave out.
    return m ? orUndefined(() => ({ kind: 'text', text: JSON.parse(`"${m[1].replace(/\t/g, '\\t')}"`) as string })) : undefined;
  }
  if (whole.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(whole);
    return m ? { kind: 'text', text: m[1].replace(/''/g, "'") } : undefined;
  }
  if (/^[[{]/.test(whole)) {
    return readFlow(whole, depth);
  }
  const plain = whole.replace(/\s+#.*$/, '').trim();
  // `&name` and `!!str` before a value are left out of what this reads, like anything it doesn't know.
  if (/^[&*!|>%@`#,\]}]|^[-?:](\s|$)/.test(plain) || /:(\s|$)/.test(plain)) {
    return undefined;
  }
  if (/^(true|True|TRUE|false|False|FALSE)$/.test(plain)) {
    return { kind: 'boolean', value: /^t/i.test(plain) };
  }
  if (/^(~|null|Null|NULL)$/.test(plain)) {
    return { kind: 'null' };
  }
  const number = /^[-+]?(\d+|0x[\da-f]+|0o[0-7]+|(\d+\.\d*|\.\d+|\d+)(e[-+]?\d+)?|\.inf)$|^\.nan$/i;
  if (!number.test(plain)) {
    return { kind: 'text', text: plain };
  }
  return { kind: 'number', value: /^(\+?[1-9]\d*|0x[\da-f]+|0o[0-7]+)$/i.test(plain) ? Number(plain) : NaN };
}

/** Where the quoted text that starts at `at` ends, or the end of `text`. */
function quoteEnd(text: string, at: number): number {
  const quote = text[at];
  for (let i = at + 1; i < text.length; i++) {
    if ((quote === '"' && text[i] === '\\') || (quote === "'" && text.startsWith("''", i))) {
      i++;
    } else if (text[i] === quote) {
      return i;
    }
  }
  return text.length;
}

/** A `[list]` or `{map}` on one line. Each entry of a map is read as a line of readMap is, so one with no colon is refused. */
function readFlow(text: string, depth: number): Value | undefined {
  if (depth > MAX_NESTING) {
    return undefined;
  }
  const map = text.startsWith('{');
  const items: string[] = [];
  let from = 1;
  // Whether a value may start here: only there does a quote or a bracket open one. In `it's` the quote is text.
  let start = true;
  let quoted = -1;
  const open: string[] = [];
  for (let i = 1; i < text.length - 1; i++) {
    const ch = text[i];
    if (!ch.trim()) {
      continue;
    }
    if ((ch === '"' || ch === "'") && start) {
      i = quoted = quoteEnd(text, i);
      start = false;
    } else if (ch === '[' || ch === '{') {
      if (!start) {
        return undefined;
      }
      open.push(ch === '[' ? ']' : '}');
    } else if (ch === '#' && !text[i - 1].trim()) {
      // A comment, and the bracket is still open.
      return undefined;
    } else if (ch === ']' || ch === '}') {
      if (!open.length && /^\s+#/.test(text.slice(i + 1))) {
        return readFlow(text.slice(0, i + 1), depth);
      }
      if (open.pop() !== ch) {
        return undefined;
      }
      start = false;
    } else if (ch === ',') {
      if (!open.length) {
        items.push(text.slice(from, i).trim());
        from = i + 1;
      }
      start = true;
    } else {
      // After a key. The space may be missing after one in quotes, as JSON has it.
      start = ch === ':' && (!text[i + 1].trim() || i === quoted + 1);
    }
  }
  if (quoted >= text.length - 1 || open.length || !text.endsWith(map ? '}' : ']')) {
    return undefined;
  }
  // A comma may end the last item.
  const last = text.slice(from, -1).trim();
  if (last) {
    items.push(last);
  }
  if (map) {
    const values = new Map<string, Value>();
    for (const i of items) {
      const m = MAP_ENTRY.exec(i.replace(/^("[^"]*"|'[^']*'):/, '$1: '));
      const value = m && (m[2] ? readScalar(m[2], depth + 1) : { kind: 'null' as const });
      if (!value || values.has(keyOf(m))) {
        return undefined;
      }
      values.set(keyOf(m), value);
    }
    return { kind: 'map', values };
  }
  const values: Value[] = [];
  for (const i of items) {
    const value = i ? readScalar(i, depth + 1) : undefined;
    if (!value) {
      return undefined;
    }
    values.push(value);
  }
  return listOf(values);
}

function orUndefined(read: () => Value): Value | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
