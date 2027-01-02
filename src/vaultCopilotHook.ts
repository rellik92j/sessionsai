import { createHash } from 'crypto';
import { lstatSync } from 'fs';
import * as path from 'path';
import type { Place } from './vaultAgents';
import { commandsProblem, InGit, inGit, readOwn, Refusal, Unsaved, writeWhole } from './vaultAgentRules';

/**
 * The hook that has GitHub Copilot CLI ask before a merge, release or publish, and before the commands the user names
 * (SA-888). Copilot CLI doesn't follow the `ask` rules of vaultAgentRules.ts and has none of its own that a repo can set, so
 * a `preToolUse` hook is what is left. What it catches and what not is in docs/dev/copilot-chat.md, "The hook that asks".
 * The offer is vaultAgentsCommand.ts's. No vscode import, so the tests run it as it is.
 *
 * It is a file of its own, so nothing of the user's is edited, and Claude Code doesn't read it there.
 */

export const HOOK_FILE = '.github/hooks/sessionsai-ask-first.json';

/** The commands the hook asks before: SessionsAI's own, and those the user named, as `RuleOffer` has them. */
export interface AskCommands {
  own: readonly string[];
  named: readonly string[];
}

// ------------------------------------------------------------------ what it looks for

/** How the two shells' tools write what the pattern needs. Neither knows the other's. */
interface Dialect {
  /** Blank space, for use in brackets. */
  blank: string;
  quote: string;
  /** How many characters may be between two words of a named command. */
  gap: string;
  /** How many options may be between two words of SessionsAI's own. */
  options: string;
}
// PowerShell's search goes back over what it has read, so with no limit a long command could take it past the hook's time.
// `grep` doesn't, and on macOS it takes no limit over 255.
const POWERSHELL: Dialect = { blank: '\\s', quote: '\\x22', gap: '{0,400}', options: '{0,50}' };
const BASH: Dialect = { blank: '[:space:]', quote: '"', gap: '*', options: '*' };

/** A word as the pattern has it. One backslash is two in the call's JSON, and any other letter than ASCII's may arrive garbled. */
const literal = (word: string) => word.replace(/[.+]|\\+|[^ -~]+/g, (c) => (/[.+]/.test(c) ? `\\${c}` : c[0] === '\\' ? '\\\\+' : '[^ -~]+'));

/**
 * What may be between two words of a command: blanks, the quotes round a word, a line that goes on on the next one, and options,
 * each with a value or not. A package's version is right after its name (`npm@latest`), and cargo's `+nightly` counts as an option.
 */
function between({ blank, quote, options }: Dialect): string {
  // Each place in the text can be read in one way only, so that a long command with many options doesn't take long.
  const gap = `[${blank}][${blank}\`\\\\]*`;
  const rest = `([^${blank}${quote}']|${quote}[^${quote}]*${quote}|'[^']*')*`; // Of a word: blanks only in quotes.
  const option = `([-+]${rest}|${quote}-[^${quote}]*${quote}${rest}|'-[^']*'${rest})`;
  const value = `([^-+${blank}\\\\\`${quote}']${rest}|${quote}([^-${quote}][^${quote}]*)?${quote}${rest}|'([^-'][^']*)?'${rest})`;
  return `(\\.exe|\\.cmd|\\.ps1|@[^:@${blank}${quote}'\`\\\\]*)?[${quote}'\`\\\\]*(${gap}${option}(${gap}${value})?)${options}${gap}[${quote}']?`;
}

/** What finds one of the commands in a call's JSON, whatever its case. `BETWEEN` stands for `between`, which is long and in it often. */
function pattern({ own, named }: AskCommands, { blank, quote, gap }: Dialect): string {
  const words = (command: string) => command.split(' ').map(literal);
  const [start, end] = ['(^|[^a-zA-Z0-9_-])', '($|[^a-zA-Z0-9_-])'];
  // As `namedRules`: the name anywhere, and each further word later in the same command, `/delete` as Git Bash's `//delete` too.
  const namedOne = (command: string) => {
    const [name, ...rest] = words(command);
    return `${name}${rest.map((w) => `([^${quote}\\\\]|\\\\.)${gap}[${blank}][${quote}']?/?${w}`).join('')}${rest.length ? end : ''}`;
  };
  // Yarn 1 publishes one package of several with `yarn workspace <name> publish`.
  const ownOne = (command: string) => words(command).join(BETWEEN).replace(/^yarn\0/, `$&(workspace${BETWEEN}[^${blank}${quote}']+${BETWEEN})?`);
  return [...(own.length ? [`${start}(${own.map(ownOne).join('|')})${end}`] : []), ...named.map(namedOne)].join('|');
}
const BETWEEN = '\0';

/** Where `word` ends in `text`, from `from` on and as the hook finds it: after a blank and maybe a `'` or a slash, and with the last word whole. Or -1. */
function wordAfter(text: string, word: string, from: number, last: boolean): number {
  for (let at = text.indexOf(word, from); at !== -1; at = text.indexOf(word, at + 1)) {
    const end = at + word.length;
    if (/\s'?\/?$/.test(text.slice(Math.max(from, at - 3), at)) && !(last && /[a-z0-9_-]/.test(text.charAt(end)))) {
      return end;
    }
  }
  return -1;
}

/**
 * Those of `rules`, Claude Code's `ask` rules for the shell tools, that `commands` has nothing for, going by the words in each.
 * The rules can come with a cloned repo, and this runs in the extension, so no made-up rule may take long here. `pattern` does
 * for a named command of many words, so those are looked for word by word.
 */
function notCovered({ own, named }: AskCommands, rules: readonly string[]): string[] {
  const finds = own.length ? new RegExp(pattern({ own, named: [] }, POWERSHELL).split(BETWEEN).join(between(POWERSHELL)), 'i') : undefined;
  // As `literal`: any number of backslashes is one, and any letters but ASCII's are the same.
  const plain = (text: string) => text.toLowerCase().replace(/\\+/g, '\\').replace(/[^\s -~]+/g, '\u00e9');
  const commands = named.map((c) => plain(c).split(' '));
  const isNamed = (text: string) =>
    commands.some(([name, ...rest]) => {
      const at = text.indexOf(name);
      return at !== -1 && rest.reduce((from, word, i) => (from === -1 ? -1 : wordAfter(text, word, from, i === rest.length - 1)), at + name.length) !== -1;
    });
  // `between` reads a run of blanks, backticks and backslashes as it does one of them, but takes long over many.
  const short = (text: string) => text.replace(/[\s`\\]+/g, (run) => (/\s/.test(run) ? ' ' : run[0]));
  // A `*` between two words mostly stands for options, and one at a word's end for nothing. A very long rule isn't worth the time.
  const words = (rule: string) => rule.replace(/^\w+\(?|\)$/g, '').replace(/ \*(?= )/g, ' -x').replace(/\*/g, '');
  return rules.filter((r) => r.length > 500 || !(isNamed(plain(words(r))) || finds?.test(short(words(r)))));
}

/** What the user reads at the question, and the agent where Copilot CLI refuses instead. No quotes: it goes into both shells. */
const REASON = `This folder asks before a merge, release, publish or another command it lists. The list is in ${HOOK_FILE}.`;

/**
 * The two shells' commands. Both look only at the tool's arguments, if the call names them: the folder's path is in the call
 * too. GitHub's docs show those as a JSON string (SA-901), which is unescaped once first and then reads as the object Copilot
 * CLI 1.0.129 sends. A `\n` in the JSON becomes a blank, so that its letter is no part of the next word.
 *
 * PowerShell's has no double quote in it: with the sandbox on, Copilot CLI 1.0.129 on Windows takes those out, and what is
 * left asks nothing. Bash's asks for every way `grep` can end but "not found", so one that fails asks too.
 */
export function shellCommands(commands: AskCommands): { bash: string; powershell: string } {
  // In single quotes, with a quote in it as `quote`, and the variable for `between` taken in by `variable`.
  const quoted = (text: string, quote: string, variable = '') => `'${text.replace(/'/g, quote).split(BETWEEN).join(variable)}'`;
  return {
    bash:
      `between=${quoted(between(BASH), "'\\''")}; ` +
      `LC_ALL=C sed 's/^.*"toolArgs"//; /^[[:space:]]*:[[:space:]]*"/s/\\\\\\(["\\\\]\\)/\\1/g; s/\\\\\\\\/@@/g; s/\\\\[nrt]/ /g; s/@@/\\\\\\\\/g' | LC_ALL=C grep -Eiq ${quoted(pattern(commands, BASH), "'\\''", `'"$between"'`)}; ` +
      `[ $? -eq 1 ] || echo '${JSON.stringify({ permissionDecision: 'ask', permissionDecisionReason: REASON })}'`,
    powershell:
      `$between = ${quoted(between(POWERSHELL), "''")}; ` +
      '$call = (New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)).ReadToEnd() ' +
      "-replace '^.*\\x22toolArgs\\x22', ''; " +
      "if ($call -match '^\\s*:\\s*\\x22') { $call = $call -replace '\\\\([\\x22\\\\])', '$1' }; " +
      "$call = $call -replace '(?<!\\\\)((\\\\\\\\)*)\\\\[nrt]', '$1 '; " +
      `if ($call -match (${quoted(pattern(commands, POWERSHELL), "''", "' + $between + '")})) { @{ permissionDecision = 'ask'; permissionDecisionReason = '${REASON}' } | ConvertTo-Json -Compress }`,
  };
}

// ------------------------------------------------------------------ the file

const LIST = 'SESSIONSAI_ASKS_BEFORE';
const NAMED = 'SESSIONSAI_ASKS_BEFORE_NAMED';
const SUM = 'SESSIONSAI_CHECKSUM';

/** The pattern of `vsce publish` finds `npx vsce publish` too. */
const shortest = (own: readonly string[]) => own.filter((c) => !own.some((d) => c.endsWith(` ${d}`) || c.endsWith(`/${d}`)));

/** The checksum of a hook file's content without it: whether anyone changed the file, whatever its line ends and layout. */
const sum = (file: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(file, (key, value) => (key === SUM ? undefined : value)))
    .digest('hex')
    .slice(0, 16);

/** The hook file for `commands`. Its `env` holds them in plain words, for whoever reads it and for the next run of Add Agents. */
export function hookText({ own: all, named }: AskCommands): string {
  const own = shortest(all);
  const env: Record<string, string> = { [LIST]: own.join(', '), ...(named.length ? { [NAMED]: named.join(', ') } : {}) };
  // 60 s, not Copilot CLI's 30: when the time is over, the command runs without a question.
  const hook = { type: 'command', matcher: '(write_)?(bash|powershell)', ...shellCommands({ own, named }), env, timeoutSec: 60 };
  const file = { version: 1, hooks: { preToolUse: [hook] } };
  env[SUM] = sum(file);
  return `${JSON.stringify(file, null, 2)}\n`;
}

/** What is in a hook file: the commands it lists, and whether it is as SessionsAI wrote it, by its checksum. Undefined for one that lists none that way. */
export function readHook(text: string): (AskCommands & { sum: string; unchanged: boolean }) | undefined {
  let file: unknown;
  try {
    file = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  const env = (file as { hooks?: { preToolUse?: Array<{ env?: Record<string, unknown> }> } } | null)?.hooks?.preToolUse?.[0]?.env;
  const commands = (key: string) => (typeof env?.[key] === 'string' ? env[key].split(', ').filter(Boolean) : []);
  const [own, named] = [commands(LIST), commands(NAMED)];
  // The list goes into the next file's commands, so nothing is taken from it that Add Agents couldn't have put there.
  if (!(own.length + named.length) || own.some((c) => !/^[a-z]+( [@a-z/]+)+$/.test(c)) || named.some((c) => commandsProblem(c))) {
    return undefined;
  }
  const now = sum(file);
  return { own, named, sum: now, unchanged: env?.[SUM] === now };
}

/** What there is to offer for Copilot CLI. */
export interface HookOffer {
  file: string;
  /** Every command the file asks before once it is written: those it lists already too. */
  commands: AskCommands;
  /** Whether the file asks before all that is wanted already. Then there is nothing to add. */
  there: boolean;
  isNew: boolean;
  /** What to write. */
  text: string;
  git: InGit;
  /** The `ask` rules for the shell tools in the settings that it has no command for. */
  leftOut: readonly string[];
  /** The file can't be written, and why. */
  refused?: Refusal;
}

/** The first of the hook file's folders that is no real folder: through a link, the file would go somewhere the offer doesn't name. */
function notAFolder(repo: string): string | undefined {
  return ['.github', '.github/hooks'].map((d) => path.join(repo, d)).find((d) => lstatSync(d, { throwIfNoEntry: false })?.isDirectory() === false);
}

/** What the offer for `wanted` in `place` says, with the rules in its settings as `shellAsks`. Reads only. Undefined when nothing is wanted. */
export async function hookOffer({ repo, git: has }: Pick<Place, 'repo' | 'git'>, wanted: AskCommands & { shellAsks?: readonly string[] }, unsaved: Unsaved): Promise<HookOffer | undefined> {
  if (!(wanted.own.length + wanted.named.length)) {
    return undefined;
  }
  const file = path.join(repo, HOOK_FILE);
  const linked = notAFolder(repo);
  const found = linked ? { why: `can't be there: ${linked} is a link or no folder` } : await readOwn(file, unsaved);
  const old = 'why' in found || found.text === undefined ? undefined : readHook(found.text);
  const both = (a: readonly string[] = [], b: readonly string[]) => [...new Set([...a, ...b])];
  const commands = { own: shortest(both(old?.own, wanted.own)), named: both(old?.named, wanted.named) };
  const text = hookText(commands);
  // A file changed by hand is the user's: one that lists it all is taken at its word.
  const listed = !!old && commands.own.every((c) => old.own.includes(c)) && commands.named.every((c) => old.named.includes(c));
  const there = listed && (!old.unchanged || sum(JSON.parse(text)) === old.sum);
  const refused = 'why' in found ? found : found.text !== undefined && !old?.unchanged ? { why: old ? 'was changed since SessionsAI wrote it' : 'is there already, and is not as SessionsAI writes it' } : undefined;
  return { file, commands, there, isNew: !('why' in found) && found.text === undefined, text, git: has === 'none' ? { kind: 'none' } : await inGit(repo, HOOK_FILE), leftOut: notCovered(commands, wanted.shellAsks ?? []), ...(refused && !there ? { refused } : {}) };
}

/** Writes what `offer` says, if the file is still as it was then. */
export async function writeHook(repo: string, offer: HookOffer, unsaved: Unsaved): Promise<Refusal | undefined> {
  const now = await hookOffer({ repo, git: 'none' }, offer.commands, unsaved);
  return now?.refused ?? (now && !now.there ? writeWhole(offer.file, now.text, !now.isNew) : undefined);
}
