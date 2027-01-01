import { constants } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { git, ignoredPaths, Place, taken, Way } from './vaultAgents';

/**
 * The permission rules that have Claude Code ask before a merge, release or publish (SA-600), and before the commands the
 * user names (SA-866): which ones a repo gets, and adding them to its `.claude/settings.json`. The offer is vaultAgentsCommand.ts's.
 * No vscode import, so the tests run it as it is.
 *
 * The file is the user's: rules are only ever put in, and no other byte of it changes.
 */

const SETTINGS = '.claude/settings.json';
const LOCAL_SETTINGS = '.claude/settings.local.json';

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
/** A settings file's or a manifest's text as what it holds; undefined for none, or for text that isn't JSON. */
const parsed = (text: string | undefined): unknown => {
  try {
    return JSON.parse((text ?? '').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
};
const textOf = (file: string) => fs.readFile(file, 'utf8').catch(() => undefined);

// ------------------------------------------------------------------ which rules

/** A command's rules, one for each tool that can run it. A trailing ` *` also matches the command with nothing after it. */
export const rulesFor = (command: string): string[] => [`Bash(${command} *)`, `PowerShell(${command} *)`];

/**
 * The commands that merge or release on GitHub, whatever the repo holds. With no remote there is no pull request to merge,
 * and without Git nothing to release either.
 */
export const githubCommands = ({ git: has, remote }: Pick<Place, 'git' | 'remote'>): string[] => [
  ...(remote ? ['gh pr merge'] : []),
  ...(has === 'none' ? [] : ['gh release create']),
];

/**
 * The commands that publish what is at the repo's root: each puts a package on a public registry, which can't be fully
 * undone, and an agent has no other use for it. Claude Code doesn't look past `npx`, so those forms are rules of their own.
 */
export async function publishCommands(repo: string): Promise<string[]> {
  const has = (name: string) => taken(path.join(repo, name));
  const out: string[] = [];
  if (has('package.json')) {
    out.push('npm publish');
    if (has('pnpm-lock.yaml')) {
      out.push('pnpm publish');
    }
    if (has('yarn.lock')) {
      out.push('yarn publish', 'yarn npm publish'); // Yarn 1, and Yarn 2 and later.
    }
    const manifest = parsed(await textOf(path.join(repo, 'package.json')));
    if (isObject(manifest) && isObject(manifest.engines) && manifest.engines.vscode) {
      out.push('vsce publish', 'npx vsce publish', 'npx @vscode/vsce publish', 'ovsx publish');
    }
  }
  if (has('Cargo.toml')) {
    out.push('cargo publish');
  }
  if (has('pyproject.toml') || has('setup.py')) {
    out.push('twine upload', 'uv publish', 'poetry publish');
  }
  return out;
}

/**
 * The commands in what the user typed, each once. They are separated by commas. A program's `.exe` or `.cmd` goes: agents
 * leave it out, and the rule for the bare name matches both. Capitals stay as typed: a rule for Bash tells them apart, so
 * in lower case it would miss a name that has some, such as `powershell -Command "Remove-ADUser …"`.
 */
export const typedCommands = (typed: string): string[] => [
  ...new Set(typed.split(',').map((c) => c.trim().replace(/\s+/g, ' ').replace(/^([^ ]+)\.(?:exe|cmd)(?= |$)/i, '$1')).filter(Boolean)),
];

/** Programs that run a file given to them: the shells and the interpreters. */
const RUNS_A_FILE = new Set('bash cmd dash fish ksh powershell pwsh sh zsh bun deno dotnet java node perl php py python ruby'.split(' '));

/** A file that one of those runs, going by its ending. */
const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx|pyw?|sh|bash|zsh|fish|ksh|ps1|bat|cmd|rb|pl|php|jar|dll)$/i;

/** Those, and everyday programs: a rule on such a name alone asks about most of what an agent does. */
const TOO_BROAD = new Set([
  ...RUNS_A_FILE,
  ...(
    'bunx cargo make npm npx pip pnpm poetry uv uvx yarn ' +
    'cat cd cp dir echo env exec find git grep head ls mkdir mv rm sed sudo tail'
  ).split(' '),
]);

/** Why what the user typed can't be made into rules, or undefined. Nothing typed is fine: no command, no rule. */
export function commandsProblem(typed: string): string | undefined {
  for (const command of typedCommands(typed)) {
    // Brackets and `*` mean something in a rule, and Claude Code takes a command apart at `|`, `&`, `;` and quotes. A `=`
    // or `@` is more likely a password or a server than a part of the command's name.
    const odd = /[^\p{L}\p{N}_.:/\\+ -]/u.exec(command)?.[0];
    if (odd) {
      return `Leave out the ${odd} in ${command}. Give only the command's own words, such as kubectl apply.`;
    }
    const [name, ...rest] = command.split(' ');
    // Agents write a path in full, in quotes or in a variable, and a rule with a folder in it, or with `node` before the
    // script, misses all of those. After the name, only a script is a path to refuse: `/delete` and `deployment/web` are
    // a Windows option and an argument, and without the slash their rule would miss the command.
    const folder = /[:/\\]/.test(name) ? name : rest.find((word) => /[/\\]/.test(word) && SCRIPT.test(word));
    if (folder) {
      return `Give ${folder} without its folder, and a script without what runs it, such as desk.mjs delete. The rule finds the name behind any path.`;
    }
    if (!/^[\p{L}\p{N}_]/u.test(name)) {
      return `${command} doesn't start with a command's name.`;
    }
    // A rule that ends in `\` misses the command with nothing after it (docs/dev/vault-ask-rules.md, "Slashes and backslashes").
    if (command.endsWith('\\')) {
      return `Leave out ${rest.at(-1)} in ${command}. A rule that ends in \\ misses the command when nothing follows it.`;
    }
    // `python3.12` is `python` here.
    const program = name.toLowerCase().replace(/-?\d[\d.]*$/, '');
    if (RUNS_A_FILE.has(program) && SCRIPT.test(rest[0] ?? '')) {
      return `Leave out ${name} in ${command}, and name the script alone: ${rest.join(' ')}. The rule finds it behind any path.`;
    }
    if (!rest.length && TOO_BROAD.has(program)) {
      return `${name} alone would ask about almost everything. Name the part that changes things too.`;
    }
    if (!rest.length && name.length < 3) {
      return `${name} alone is inside many other words, and would ask about those too. Name the part that changes things too.`;
    }
  }
  return undefined;
}

/**
 * The rules for a command that the user named. The `*` in front has them match the name anywhere in a call: agents also
 * write a path, a variable or `sh -c` before it, which a rule on the start misses (docs/dev/vault-ask-rules.md, C and H).
 * With a subcommand there are two for each tool: with another `*` in the rule, a ` *` at the end needs something after it.
 * Git Bash makes a folder's path of a Windows option such as `/delete`, so there `//delete` is what works, and has rules too.
 */
export function namedRules(command: string): string[] {
  const [name, ...rest] = command.split(' ');
  const shapes = (words: string[]) => (words.length ? [' *', ''] : ['']).map((end) => [`*${name}*`, ...words].join(' ') + end);
  const doubled = rest.map((word) => word.replace(/^\/(?=[^/\\]+$)/, '//'));
  return [
    ...shapes(rest).flatMap((w) => [`Bash(${w})`, `PowerShell(${w})`]),
    ...(doubled.join() === rest.join() ? [] : shapes(doubled).map((w) => `Bash(${w})`)),
  ];
}

/** The `ask` rules in `settings`. `Bash(x:*)` is another way to write `Bash(x *)`, and is given as that. */
function asksIn(settings: unknown): string[] {
  const permissions = isObject(settings) ? settings.permissions : undefined;
  const ask: unknown[] = isObject(permissions) && Array.isArray(permissions.ask) ? permissions.ask : [];
  return ask.filter((r) => typeof r === 'string').map((r) => r.replace(/:\*\)$/, ' *)'));
}

/** Those of `rules` that `settings` doesn't ask about yet. */
function missingFrom(settings: unknown, rules: readonly string[]): string[] {
  const there = new Set(asksIn(settings));
  return rules.filter((r) => !there.has(r));
}

/**
 * The commands that `rules` has all of `namedRules` for: what the user named in an earlier run, and Copilot CLI's hook has to
 * ask before too (SA-888). A rule in any other form is the user's own, and nothing is guessed from it.
 */
export function namedBefore(rules: readonly string[]): string[] {
  const there = new Set(rules);
  const commands = rules.flatMap((r) => {
    const [, name, rest = ''] = /^(?:Bash|PowerShell)\(\*([^ *]+)\*( [^*]+?)?(?: \*)?\)$/.exec(r) ?? [];
    return name ? [name + rest] : [];
  });
  return [...new Set(commands)].filter((c) => typedCommands(c).join() === c && !commandsProblem(c) && namedRules(c).every((r) => there.has(r)));
}

/** `rules` as a settings file of their own, to paste. */
export const rulesJson = (rules: readonly string[]): string => JSON.stringify({ permissions: { ask: rules } }, null, 2);

// ------------------------------------------------------------------ the edit

/** Why a settings file is left as it is, to follow its name. `broken`: Claude Code can't read it either. */
export interface Refusal {
  why: string;
  broken?: boolean;
}

/** An entry of an object or a list: where its text starts (an object's at the key) and ends, and where the blank before it does. */
interface Entry {
  key?: string;
  blank: number;
  start: number;
  value: number;
  end: number;
}

/** What is in the object or list at `open`, and where it closes. `text` has to be JSON: nothing is checked here. */
function entriesAt(text: string, open: number): { entries: Entry[]; close: number } {
  const skip = (i: number) => {
    while (/\s/.test(text.charAt(i))) {
      i++;
    }
    return i;
  };
  const endOf = (i: number): number => {
    const c = text[i];
    if (c === '{' || c === '[') {
      return entriesAt(text, i).close + 1;
    }
    if (c === '"') {
      for (i++; text[i] !== '"'; i++) {
        i += text[i] === '\\' ? 1 : 0;
      }
      return i + 1;
    }
    while (i < text.length && !/[\s,\]}]/.test(text[i])) {
      i++;
    }
    return i;
  };
  const entries: Entry[] = [];
  let blank = open + 1;
  let i = skip(blank);
  while (text[i] !== '}' && text[i] !== ']') {
    const start = i;
    let key: string | undefined;
    if (text[open] === '{') {
      const end = endOf(i);
      key = JSON.parse(text.slice(i, end)) as string;
      i = skip(skip(end) + 1);
    }
    const end = endOf(i);
    entries.push({ key, blank, start, value: i, end });
    i = skip(end);
    if (text[i] === ',') {
      blank = i + 1;
      i = skip(blank);
    }
  }
  return { entries, close: i };
}

/**
 * `text`, a settings file, with `rules` added at the end of `permissions.ask`. Everything else stays byte for byte, and
 * what goes in is laid out like what is around it. Or why it can't be done.
 */
export function withRules(text: string, rules: readonly string[]): { text: string } | Refusal {
  const start = text.startsWith('\uFEFF') ? 1 : 0;
  let old: unknown;
  try {
    old = JSON.parse(text.slice(start));
  } catch {
    return { why: text.slice(start).trim() ? 'is not plain JSON (a comment or a comma too many is enough)' : 'is empty', broken: true };
  }
  if (!isObject(old)) {
    return { why: 'holds no JSON object' };
  }
  const { permissions } = old;
  if (permissions !== undefined && !isObject(permissions)) {
    return { why: 'has a permissions entry that is not an object' };
  }
  const ask = permissions?.ask;
  if (ask !== undefined && !(Array.isArray(ask) && ask.every((r) => typeof r === 'string'))) {
    return { why: 'has a permissions.ask entry that is not a list of rules' };
  }
  const root = text.indexOf('{', start);
  const top = entriesAt(text, root);
  const named = (at: { entries: Entry[] }, key: string) => at.entries.filter((e) => e.key === key);
  const own = named(top, 'permissions');
  const list = own.length === 1 ? named(entriesAt(text, own[0].value), 'ask') : [];
  if (own.length > 1 || list.length > 1) {
    return { why: `has ${own.length > 1 ? 'permissions' : 'permissions.ask'} in it twice` };
  }

  // How the file is laid out: its line ends, what one level is indented by, and whether a colon has a space after it.
  const eol = /\r?\n/.exec(text)?.[0] ?? '\n';
  const first = top.entries[0];
  const indentIn = (blank: string) => (blank.includes('\n') ? blank.slice(blank.lastIndexOf('\n') + 1) : undefined);
  const unit = (first && indentIn(text.slice(first.blank, first.start))) ?? '  ';
  const oneLine = !!first && !text.slice(root, top.close).includes('\n');
  const gap = first && /:$/.test(text.slice(first.start, first.value)) ? '' : ' ';
  /** `v` as JSON, on one line, or with its entries on lines of their own after `at`: a line end and an indentation. */
  const render = (v: unknown, at?: string): string => {
    if (!Array.isArray(v) && !isObject(v)) {
      return JSON.stringify(v);
    }
    const inner = at === undefined ? undefined : at + unit;
    const items = Array.isArray(v) ? v.map((x) => render(x, inner)) : Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${gap}${render(x, inner)}`);
    const body = inner === undefined ? items.join(`,${gap}`) : items.map((i) => inner + i).join(',') + at;
    return Array.isArray(v) ? `[${body}]` : `{${body}}`;
  };
  /** Puts what `make` gives, laid out for `at`, after the last entry of the object or list at `open`. */
  const insert = (open: number, make: (at?: string) => string[]): string => {
    const { entries, close } = entriesAt(text, open);
    const put = (pos: number, what: string) => text.slice(0, pos) + what + text.slice(pos);
    const last = entries.at(-1);
    if (last) {
      const blank = text.slice(last.blank, last.start);
      const indent = indentIn(blank);
      const at = indent === undefined ? undefined : eol + indent;
      const between = at ?? (entries.length > 1 ? blank : gap);
      return put(last.end, make(at).map((i) => `,${between}${i}`).join(''));
    }
    if (oneLine) {
      return put(open + 1, make().join(`,${gap}`));
    }
    const outer = eol + (/^[ \t]*/.exec(text.slice(Math.max(start, text.lastIndexOf('\n', open) + 1)))?.[0] ?? '');
    const at = outer + unit;
    return put(open + 1, make(at).map((i) => at + i).join(',') + (text.slice(open, close).includes('\n') ? '' : outer));
  };
  const member = (key: string, value: unknown) => (at?: string) => [`${JSON.stringify(key)}:${gap}${render(value, at)}`];
  const next = list.length
    ? insert(list[0].value, () => rules.map((r) => JSON.stringify(r)))
    : own.length
      ? insert(own[0].value, member('ask', rules))
      : insert(root, member('permissions', { ask: rules }));

  // The layout is worked out by hand, so what came of it is checked before anything is written.
  const wanted = { ...old, permissions: { ...permissions, ask: [...((ask as string[] | undefined) ?? []), ...rules] } };
  if (!isDeepStrictEqual(JSON.parse(next.slice(start)), wanted)) {
    throw new Error('The rules could not be put in without changing something else.');
  }
  return { text: next };
}

// ------------------------------------------------------------------ the file

/** Whether an editor holds changes to `file` that aren't saved. */
export type Unsaved = (file: string) => boolean;

/** The text of `file`; undefined when it isn't there. Or why it can't be changed. */
export async function readOwn(file: string, unsaved: Unsaved): Promise<{ text?: string } | Refusal> {
  const stat = await fs.lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') {
      return undefined;
    }
    throw err;
  });
  if (unsaved(file)) {
    return { why: 'has changes in an editor that are not saved' };
  }
  if (!stat) {
    return {};
  }
  if (stat.isSymbolicLink()) {
    return { why: 'is a link to another file' };
  }
  if (!stat.isFile()) {
    return { why: 'is not a file' };
  }
  // A rename puts a new file under this name only, and would cut the others off.
  if (stat.nlink > 1) {
    return { why: 'is one file with another name elsewhere (a hard link)' };
  }
  try {
    await fs.access(file, constants.W_OK);
  } catch {
    return { why: 'is read-only' };
  }
  const bytes = await fs.readFile(file);
  try {
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { why: 'is not UTF-8 text' };
  }
}

/** What Git does with a file of the offer. `rule` is where the one that ignores it is. */
export interface InGit {
  kind: 'tracked' | 'untracked' | 'ignored' | 'none';
  rule?: string;
}

/** The same for `file`, relative to `repo` and with `/`. */
export async function inGit(repo: string, file: string): Promise<InGit> {
  // First: a rule that matches a tracked file does nothing.
  if ((await git(['ls-files', '--', file], repo)).trim()) {
    return { kind: 'tracked' };
  }
  const { names, rule } = await ignoredPaths([file], repo);
  return names.has(file) ? { kind: 'ignored', ...(rule ? { rule } : {}) } : { kind: 'untracked' };
}

/** What there is to offer. `missing` are the rules in neither of the repo's two settings files; none: there is nothing to add. */
export interface RuleOffer {
  file: string;
  /** How many rules fit this place, there already or not. 0 without Git where nothing says how it publishes. */
  wanted: number;
  /** Whether the file has to be made. */
  isNew: boolean;
  missing: string[];
  /** Whether something at the repo's root says how it publishes. */
  publishes: boolean;
  /** Whether a rule for a merge is among those that fit. */
  merges: boolean;
  /** The commands that fit this place, there already or not. */
  own: readonly string[];
  /** The commands the user named, as `typedCommands` gives them: in an earlier run, going by the rules there, and now. */
  named: readonly string[];
  /** The `ask` rules for the shell tools that are in the two settings files, whoever wrote them. */
  shellAsks: readonly string[];
  git: InGit;
  /** The file can't be changed, and why. */
  refused?: Refusal;
}

/** What the offer for `place` says, with work done there as `way` says, and `typed` by the user. Reads only. */
export async function ruleOffer(place: Pick<Place, 'repo' | 'git' | 'remote'>, unsaved: Unsaved, { way, named: typed = [] }: { way?: Way; named?: readonly string[] } = {}): Promise<RuleOffer> {
  const { repo } = place;
  const file = path.join(repo, SETTINGS);
  const publish = await publishCommands(repo);
  // A rule the user keeps in the local file is theirs alone by choice, and works from there.
  const local = parsed(await textOf(path.join(repo, LOCAL_SETTINGS)));
  const shared = parsed(await textOf(file));
  // With Local branches the orchestrator merges with Git itself.
  const merge = way === 'local-branches' ? ['git merge'] : [];
  const own = [...merge, ...githubCommands(place), ...publish];
  const asks = [...new Set([...asksIn(shared), ...asksIn(local)])];
  const named = [...new Set([...namedBefore(asks), ...typed])];
  // Each once: `/delete` and `//delete`, both named, have two rules in common.
  const wanted = [...new Set([...own.flatMap(rulesFor), ...named.flatMap(namedRules)])];
  const missing = missingFrom(shared, missingFrom(local, wanted));
  const offer: RuleOffer = { file, wanted: wanted.length, isNew: !taken(file), missing, publishes: publish.length > 0, merges: merge.length > 0 || place.remote, own, named, shellAsks: asks.filter((r) => /^(?:Bash|PowerShell)(?:\(|$)/.test(r)), git: place.git === 'none' ? { kind: 'none' } : await inGit(repo, SETTINGS) };
  if (!missing.length) {
    return offer;
  }
  const found = await readOwn(file, unsaved);
  const edit = 'why' in found ? found : found.text === undefined ? undefined : withRules(found.text, missing);
  return edit && 'why' in edit ? { ...offer, refused: edit } : offer;
}

/**
 * Adds those of `rules` that `file` doesn't have by now, and says which. The edit is worked out on the file as it is now,
 * written beside it and renamed over it, so nothing ever reads half a file. What another program writes in the few
 * milliseconds between the read and the rename is lost: Claude Code takes no lock on this file that could be waited for.
 */
export async function addRules(file: string, rules: readonly string[], unsaved: Unsaved): Promise<{ added: string[] } | Refusal> {
  const found = await readOwn(file, unsaved);
  if ('why' in found) {
    return found;
  }
  const added = missingFrom(parsed(found.text), rules);
  if (!added.length) {
    return { added };
  }
  const edit = found.text === undefined ? { text: `${rulesJson(added)}\n` } : withRules(found.text, added);
  if ('why' in edit) {
    return edit;
  }
  return (await writeWhole(file, edit.text, found.text !== undefined)) ?? { added };
}

/** Writes `text` to `file`, beside it first and then renamed over it. `there`: the file is there, and its mode stays. Or why it couldn't be. */
export async function writeWhole(file: string, text: string, there: boolean): Promise<Refusal | undefined> {
  const tmp = `${file}.sessionsai-${process.pid}-${Date.now()}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' });
    if (there && process.platform !== 'win32') {
      // The new file would otherwise get the default mode, not the one the user gave the old one.
      await fs.chmod(tmp, (await fs.stat(file)).mode & 0o7777);
    }
    await fs.rename(tmp, file);
  } catch (err) {
    const stuck = await fs.rm(tmp, { force: true }).then(() => '', (e) => `, and ${tmp} is still there: ${message(e)}`);
    return { why: `could not be written: ${message(err)}${stuck}` };
  }
  return undefined;
}
