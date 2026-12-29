import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AgentInfo, frontmatterLines } from './agents';
import { isInside } from './format';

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
}

/** The user's own agents folder: `agents` under COPILOT_HOME, or ~/.copilot/agents. */
export function copilotUserAgentsDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.join(env.COPILOT_HOME || path.join(home, '.copilot'), 'agents');
}

/**
 * The agents a Copilot CLI session started in `folder` can use, in the order that decides which file an id means: the
 * user's in `userDir`, then every `.github/agents`, the nearest first, then every `.claude/agents`. An id met again is
 * left out. A file Copilot CLI does not load is left out too, and does not hide a later one: with such a file it would
 * start without the role. Hidden agents are listed, marked. Never throws; a folder that cannot be read has none.
 */
export async function listCopilotAgents(folder: string | undefined, userDir: string, home = os.homedir()): Promise<CopilotAgentInfo[]> {
  const folders = folder ? await projectFolders(path.resolve(folder), home) : [];
  const roots: [string, CopilotAgentFolder][] = [
    [userDir, 'personal'],
    ...folders.map((dir): [string, CopilotAgentFolder] => [path.join(dir, '.github', 'agents'), '.github/agents']),
    // Never the home folder's own: those are Claude Code's personal agents.
    ...folders.filter((dir) => path.relative(dir, home) !== '').map((dir): [string, CopilotAgentFolder] => [path.join(dir, '.claude', 'agents'), '.claude/agents']),
  ];
  const agents = new Map<string, CopilotAgentInfo>();
  for (const [root, from] of roots) {
    for (const { id, filePath } of await agentFiles(root)) {
      const meta = agents.has(id) ? undefined : await readAgent(filePath);
      if (meta) {
        agents.set(id, {
          name: id,
          description: meta.description,
          scope: from === 'personal' ? 'user' : 'project',
          filePath,
          folder: from,
          ...(meta.name && meta.name !== id ? { displayName: meta.name } : {}),
          ...(meta.hidden ? { hidden: true as const } : {}),
        });
      }
    }
  }
  return [...agents.values()];
}

/** `folder` and its parents, nearest first, up to the repository's root; outside a repository, up to the home folder. */
async function projectFolders(folder: string, home: string): Promise<string[]> {
  const folders: string[] = [];
  const underHome = isInside(folder, home);
  for (let dir = folder; ; dir = path.dirname(dir)) {
    folders.push(dir);
    // `.git` is a file in a worktree, which therefore ends at its own folder.
    if ((await fs.lstat(path.join(dir, '.git')).catch(() => undefined)) || (underHome && !isInside(path.dirname(dir), home)) || path.dirname(dir) === dir) {
      return folders;
    }
  }
}

/** Far deeper than anyone nests agents; it only bounds the walk. */
const MAX_DEPTH = 20;
const MAX_FOLDERS = 1000;
/** A role is a page or two. Copilot CLI itself refuses a file of 2 MB and takes one of 1 MB. */
const MAX_AGENT_BYTES = 1024 * 1024;

/**
 * The agent files under `root`, the one that wins first when two have the same id: `x.agent.md` before `x.md`, and a file
 * before one in a subfolder. Linked folders are followed, as Copilot CLI follows them, but a folder counts once, so a link
 * back to a folder it is in ends there. Names that start with a dot are skipped.
 */
async function agentFiles(root: string): Promise<{ id: string; filePath: string }[]> {
  const files: { id: string; filePath: string }[] = [];
  const seen = new Set<string>();
  const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || seen.size >= MAX_FOLDERS) {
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
    const found: { id: string; filePath: string; plain: boolean }[] = [];
    for (const name of names) {
      const filePath = path.join(dir, name);
      const stat = await fs.stat(filePath).catch(() => undefined);
      if (stat?.isDirectory()) {
        folders.push(name);
      } else if (stat?.isFile() && stat.size <= MAX_AGENT_BYTES && name.endsWith('.md')) {
        const plain = !name.endsWith('.agent.md');
        found.push({ id: prefix + name.slice(0, plain ? -'.md'.length : -'.agent.md'.length), filePath, plain });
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
}

/** What a YAML value is. `other` is a number, or a list that holds anything but strings. */
type Value =
  | { kind: 'text'; text: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'map'; values: Map<string, Value> }
  | { kind: 'texts' | 'null' | 'other' };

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
 * the agent is then missing from a list, where its name can still be typed.
 */
export function parseCopilotAgent(text: string): CopilotAgentMeta | undefined {
  // Without blank lines and whole-line comments, which mean nothing outside a block of text, and with one space for several
  // after the indent: a very long run of them would keep the patterns below busy for minutes.
  const lines = frontmatterLines(text, /^---\s*$/)
    ?.filter((l) => l.trim() && !/^\s*#/.test(l))
    .map((l) => l.replace(/(\S)\s+/g, '$1 '));
  const fields = lines?.length ? readMap(lines)?.values : undefined;
  const description = fields?.get('description');
  if (!fields || description?.kind !== 'text') {
    return undefined;
  }
  for (const [key, value] of fields) {
    const servers = key === 'mcp-servers' && value.kind === 'map' ? [...value.values.values()] : [];
    if (FIELD_KINDS.get(key)?.includes(value.kind) === false || servers.some((s) => s.kind !== 'map')) {
      return undefined;
    }
  }
  const name = fields.get('name');
  const invocable = fields.get('user-invocable');
  return {
    name: (name?.kind === 'text' && oneLine(name.text)) || undefined,
    description: oneLine(description.text) || undefined,
    hidden: invocable?.kind === 'boolean' && !invocable.value,
  };
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

const indentOf = (line: string) => /^ */.exec(line)![0].length;

const isItem = (line: string) => /^ *-(\s|$)/.test(line);

/** A key, plain or in quotes, then a colon and what follows it. */
const MAP_ENTRY = /^("[^"]*"|'[^']*'|[^\s"'[\]{},#&*!|>%@`-](?:[^:#]*[^\s:#])?)\s*:(?:\s+(.*))?$/;

/** The `key: value` lines that start at the first one's indent. Undefined, as below, when YAML could not read them. */
function readMap(lines: readonly string[]): { kind: 'map'; values: Map<string, Value> } | undefined {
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
    const key = m[1].replace(/^(["'])(.*)\1$/, '$2');
    const value = readValue(first, under);
    if (!value || values.has(key)) {
      return undefined;
    }
    values.set(key, value);
    i += 1 + under.length;
  }
  return { kind: 'map', values };
}

/** The `- item` lines at the first one's indent. */
function readList(lines: readonly string[]): Value | undefined {
  const indent = indentOf(lines[0]);
  let texts = true;
  for (let i = 0; i < lines.length; ) {
    const m = indentOf(lines[i]) === indent && isItem(lines[i]) ? /^-(\s*)(.*)$/.exec(lines[i].trim()) : null;
    if (!m) {
      return undefined;
    }
    const under = linesUnder(lines, i, (l) => indentOf(l) > indent);
    // `- key: value` starts a map, whose other keys line up with the first.
    const value = MAP_ENTRY.test(m[2]) ? readMap([' '.repeat(indent + 1 + m[1].length) + m[2], ...under]) : readValue(m[2], under);
    if (!value) {
      return undefined;
    }
    texts &&= value.kind === 'text';
    i += 1 + under.length;
  }
  return { kind: texts ? 'texts' : 'other' };
}

function linesUnder(lines: readonly string[], at: number, belongs: (line: string) => boolean): string[] {
  let end = at + 1;
  while (end < lines.length && belongs(lines[end])) {
    end++;
  }
  return lines.slice(at + 1, end);
}

/** The value after a key or a dash: `first`, on its line, and the lines `under` it. */
function readValue(first: string, under: readonly string[]): Value | undefined {
  const text = under.map((l) => l.trim());
  if (/^[|>]([+-]?\d?|\d[+-])(\s+#.*)?$/.test(first)) {
    return { kind: 'text', text: text.join('\n') };
  }
  if (under.some((l) => /^ *\t/.test(l))) {
    return undefined;
  }
  if (first || !under.length) {
    return first ? readScalar([first, ...text].join(' ')) : { kind: 'null' };
  }
  return isItem(under[0]) ? readList(under) : MAP_ENTRY.test(text[0]) ? readMap(under) : readScalar(text.join(' '));
}

/** A value on one line, or several joined by spaces: quoted, a `[list]` or `{map}`, or plain. */
function readScalar(whole: string): Value | undefined {
  if (whole.startsWith('"')) {
    const m = /^"((?:[^"\\]|\\.)*)"(?:\s+#.*)?$/.exec(whole);
    // The escapes YAML has and JSON lacks are rare enough to leave out.
    return m ? orUndefined(() => ({ kind: 'text', text: JSON.parse(`"${m[1].replace(/\t/g, '\\t')}"`) as string })) : undefined;
  }
  if (whole.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(whole);
    return m ? { kind: 'text', text: m[1].replace(/''/g, "'") } : undefined;
  }
  const plain = whole.replace(/\s+#.*$/, '').trim();
  if (/^[[{]/.test(plain)) {
    return readFlow(plain);
  }
  // `&name` and `!!str` before a value are left out of what this reads, like anything it doesn't know.
  if (/^[&*!|>%@`,\]}]|^[-?:](\s|$)/.test(plain) || /:(\s|$)/.test(plain)) {
    return undefined;
  }
  if (/^(true|True|TRUE|false|False|FALSE)$/.test(plain)) {
    return { kind: 'boolean', value: /^t/i.test(plain) };
  }
  if (/^(~|null|Null|NULL)$/.test(plain)) {
    return { kind: 'null' };
  }
  const number = /^[-+]?(\d+|0x[\da-f]+|0o[0-7]+|(\d+\.\d*|\.\d+|\d+)(e[-+]?\d+)?|\.inf)$|^\.nan$/i;
  return number.test(plain) ? { kind: 'other' } : { kind: 'text', text: plain };
}

/** A `[list]` or `{map}` on one line. Its items are only told apart as far as a list of strings needs. */
function readFlow(text: string): Value | undefined {
  const map = text.startsWith('{');
  if (!text.endsWith(map ? '}' : ']')) {
    return undefined;
  }
  const items: string[] = [];
  let item = '';
  const open: string[] = [];
  let quote = '';
  for (let i = 1; i < text.length - 1; i++) {
    const ch = text[i];
    if (quote) {
      quote = ch === quote && !(quote === '"' && text[i - 1] === '\\') ? '' : quote;
    } else if ((ch === '"' || ch === "'") && !item.trim()) {
      quote = ch;
    } else if (ch === '[' || ch === '{') {
      open.push(ch === '[' ? ']' : '}');
    } else if (ch === ']' || ch === '}') {
      if (open.pop() !== ch) {
        return undefined;
      }
    } else if (ch === ',' && !open.length) {
      items.push(item.trim());
      item = '';
      continue;
    }
    item += ch;
  }
  if (quote || open.length) {
    return undefined;
  }
  // A comma may end the last item.
  if (item.trim()) {
    items.push(item.trim());
  }
  if (map) {
    return items.every((i) => i) ? { kind: 'map', values: new Map() } : undefined;
  }
  let texts = true;
  for (const i of items) {
    const value = i ? readScalar(i) : undefined;
    if (!value) {
      return undefined;
    }
    texts &&= value.kind === 'text';
  }
  return { kind: texts ? 'texts' : 'other' };
}

function orUndefined(read: () => Value): Value | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}
