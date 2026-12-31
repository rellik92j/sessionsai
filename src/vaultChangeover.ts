import * as fs from 'fs/promises';
import * as path from 'path';
import { normalizePath } from './format';
import { AGENT_TEMPLATES_PATH, list, NO_TESTS, Role, ROLES, taken, wayParts, writeRoles } from './vaultAgents';
import type { OlderAgent } from './vaultTailor';
import { codeSpan, projectEntry } from './vaultWorker';

/**
 * Changing agents of template 1 over to today's kind (SA-872): what is read from the old files, what goes in
 * `.claude/agents-new/` for the Tailor session to compare, and what that session is told. Nothing here writes in
 * `.claude/agents/`: putting the new files in place is Claude's, after the user's yes. The questions are
 * vaultTailorCommand.ts's. No vscode import, so the tests run it as it is.
 */

const NEW = 'agents-new';
/** The packaged texts of template 1, as 0.6.103 to 0.6.106 shipped them, and the folder their filled-in copies go in. */
const OLD = 'template-1';

const lf = (text: string): string => text.replace(/\r\n/g, '\n');
const names = (roles: readonly Role[]): string => list(roles.map((r) => `${r}.md`));

/** Where the new agents go: beside the agents folder `dir`, which Claude Code doesn't read. */
export const newAgentsDir = (dir: string): string => path.join(path.dirname(dir), NEW);

// ------------------------------------------------------------------ what the old files say

/** What the old files have in the template's blanks. One that no file has as SessionsAI wrote it is undefined. */
export interface OldValues {
  /** Every project key they name. */
  keys: string[];
  base?: string;
  /** '' where they say that none is set. */
  tests?: string;
}

/** What `codeSpan` was given to make `span`; undefined when it made something else, such as a line with two commands. */
function fromCodeSpan(span: string): string | undefined {
  const text = /^(`+)(.+)\1$/.exec(span)?.[2];
  return text !== undefined && codeSpan(text) === span ? text : undefined;
}

export function oldValues(older: readonly OlderAgent[]): OldValues {
  const texts = older.map((o) => lf(o.text));
  /** The first value that one of `lines` gives, over the files. */
  const first = (lines: RegExp[], read: (written: string) => string | undefined): string | undefined => {
    for (const text of texts) {
      for (const line of lines) {
        const written = line.exec(text)?.[1];
        const value = written === undefined ? undefined : read(written);
        if (value !== undefined) {
          return value;
        }
      }
    }
    return undefined;
  };
  return {
    keys: [...new Set(texts.flatMap((t) => [...t.matchAll(/`([A-Z][A-Z0-9]{1,9})` project of the agent vault/g)].map((m) => m[1])))],
    base: first([/^- \*\*Base branch:\*\* (.+)$/m, /^This repo's base branch is (.+)\.$/m], fromCodeSpan),
    tests: first([/^- \*\*Tests:\*\* (.+)$/m], (written) => (written === NO_TESTS ? '' : fromCodeSpan(written))),
  };
}

const oldTemplate = async (extensionRoot: string, role: Role): Promise<string> => lf(await fs.readFile(path.join(extensionRoot, AGENT_TEMPLATES_PATH, OLD, `${role}.md`), 'utf8'));

/**
 * The older kind as Add Agents wrote it for this folder, for each of `older`: with the same values in all, so that a
 * comparison shows what the user changed and nothing else. A blank whose value isn't known stays one.
 */
export async function oldTexts(extensionRoot: string, older: readonly OlderAgent[], values: { key?: string; base?: string; tests?: string }): Promise<Partial<Record<Role, string>>> {
  const { key, base, tests } = values;
  const filled: Record<string, string | undefined> = { KEY: key, BASE: base && codeSpan(base), TESTS: tests === '' ? NO_TESTS : tests && codeSpan(tests) };
  const texts = await Promise.all(
    older.map(async ({ role, text }) => {
      const out = (await oldTemplate(extensionRoot, role)).replace(/\{\{([A-Z]+)\}\}/g, (all, name: string) => filled[name] ?? all);
      // Checked out with Windows line ends, say: else every line would differ.
      return [role, text.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out] as const;
    }),
  );
  return Object.fromEntries(texts);
}

// ------------------------------------------------------------------ an earlier start

/** What the new agents of an earlier start say, as far as it can still be told: that session may have changed them. */
export interface EarlierStart {
  key?: string;
  /** The way's name, such as "Local branches". */
  way?: string;
  /** Whether work is done in the folder itself. */
  inFolder?: boolean;
}

/** The text of `file`, or undefined when that is no ordinary file. */
async function plainFile(file: string): Promise<string | undefined> {
  const stat = await fs.lstat(file).catch(() => undefined);
  return stat?.isFile() ? fs.readFile(file, 'utf8') : undefined;
}

/**
 * What is in the new agents' folder beside `dir`: undefined when nothing has its name, else what it says if it has all
 * that a session needs to go on for `roles`, else what is wrong with it, in words. Reads only.
 */
export async function earlierStart(extensionRoot: string, dir: string, roles: readonly Role[]): Promise<EarlierStart | { wrong: string } | undefined> {
  const home = newAgentsDir(dir);
  if (!taken(home)) {
    return undefined;
  }
  for (const folder of [home, path.join(home, OLD)]) {
    const stat = await fs.lstat(folder).catch(() => undefined);
    if (!stat?.isDirectory()) {
      return { wrong: !stat ? `it has no folder ${OLD}` : `${folder} is ${stat.isSymbolicLink() ? 'a link' : 'a file'}, not a folder` };
    }
  }
  const texts: string[] = [];
  for (const role of roles) {
    const [now, old] = [await plainFile(path.join(home, `${role}.md`)), await plainFile(path.join(home, OLD, `${role}.md`))];
    if (now === undefined || old === undefined) {
      return { wrong: `it has no ${now === undefined ? '' : `${OLD}/`}${role}.md` };
    }
    if (wayParts(now).length !== 1) {
      return { wrong: `its ${role}.md doesn't have the part "How work is done here" once` };
    }
    // Any value may be in a blank: what the old files say may have changed since.
    const shape = (await oldTemplate(extensionRoot, role)).split(/\{\{[A-Z]+\}\}/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!new RegExp(`^${shape.join('[^\\n]+')}$`).test(lf(old))) {
      return { wrong: `its ${OLD}/${role}.md isn't the older text as SessionsAI writes it` };
    }
    texts.push(lf(now));
  }
  const key = texts.map((t) => /`([A-Z][A-Z0-9]{1,9})` project of the agent vault/.exec(t)?.[1]).find(Boolean);
  const way = texts.map((t) => /^\*\*(Pull requests|Local branches|In the folder)\.\*\*/m.exec(wayParts(t)[0])?.[1]).find(Boolean);
  // The session is told to leave that line as it is. The orchestrator never has one.
  const isolated = roles.flatMap((role, i) => (role === 'orchestrator' ? [] : [/^isolation: worktree$/m.test(/^---\n([\s\S]*?)\n---$/m.exec(texts[i])?.[1] ?? '')]));
  const inFolder = isolated.length ? !isolated.includes(true) : way ? way === 'In the folder' : undefined;
  return { ...(key ? { key } : {}), ...(way ? { way } : {}), ...(inFolder === undefined ? {} : { inFolder }) };
}

// ------------------------------------------------------------------ the writes

/**
 * Writes the new agents, and the older kind beside them, for `older`'s roles only. Nothing is written over. What went
 * wrong, in words, or undefined.
 */
export async function writeChangeover(dir: string, older: readonly OlderAgent[], texts: Record<Role, string>, old: Partial<Record<Role, string>>): Promise<string | undefined> {
  const home = newAgentsDir(dir);
  const roles = older.map((o) => o.role);
  for (const [to, what] of [[path.join(home, OLD), { ...texts, ...old }], [home, texts]] as const) {
    const { kept, failed } = await writeRoles(to, roles, what);
    if (failed) {
      return `${failed.file} could not be written: ${failed.reason}.`;
    }
    if (kept.length) {
      return `${list(kept)} ${kept.length > 1 ? 'were' : 'was'} there by then.`;
    }
  }
  return undefined;
}

// ------------------------------------------------------------------ what the user and the session are told

/** What of the three roles gets no new file, and why; '' for none. */
export function leftAlone(older: readonly Role[], own: readonly Role[]): string {
  const missing = ROLES.filter((r) => !older.includes(r) && !own.includes(r));
  return [
    ...(own.length ? [`${names(own)} ${own.length > 1 ? 'are' : 'is'} of your own, and ${own.length > 1 ? 'are' : 'is'} left out.`] : []),
    ...(missing.length ? [`There is no ${list(missing.map((r) => `${r}.md`)).replace(' and ', ' or ')}, so no new one is made. Add Agents to a Repo… can add ${missing.length > 1 ? 'them' : 'it'} later.`] : []),
  ].join(' ');
}

/** Everything the user should know before the files are written, in words. `git` is undefined without Git. */
export function changeoverConfirmation(o: { dir: string; roles: readonly Role[]; worksOn: string; wayMeans: string; leftOut: string; git?: { ignored: boolean; rule?: string } }): string {
  const { dir, roles, git } = o;
  const home = newAgentsDir(dir);
  return [
    `• ${home}: ${names(roles)} (new)`,
    `• ${path.join(home, OLD)}: ${names(roles)} (new), the older kind as SessionsAI wrote it, for Claude to compare with yours`,
    `The agents in ${dir} stay in use and are not changed now. Claude asks in the session what to keep of yours. After your yes there, it copies yours to .claude/agents-before and puts the new ones in place.`,
    o.worksOn,
    o.wayMeans,
    ...(o.leftOut ? [o.leftOut] : []),
    `Delete .claude/${NEW} and .claude/agents-before yourself once you are happy with the new agents.${!git ? '' : git.ignored ? ` Git ignores .claude/${NEW}${git.rule ? ` (${git.rule})` : ''}.` : ` Git will show .claude/${NEW} as new files: don't commit them.`}`,
  ].join('\n\n').replace('\n\n•', '\n•');
}

/**
 * What the session's last message has to say of the setting for a project's workers, starting with a space; '' when it
 * fits already. SessionsAI doesn't save it: the old agents are in use until some time in that session.
 */
export function settingSentence(setting: unknown, o: { repo: string; key?: string; inFolder?: boolean; worker: boolean }): string {
  if (!o.key || o.inFolder === undefined) {
    return '';
  }
  const now = projectEntry(setting, o.key);
  const here = !!now.folder && normalizePath(now.folder) === normalizePath(o.repo);
  const WHERE = '`claudeSessions.agentVault.projects` in my VS Code settings';
  if (!o.inFolder) {
    return here && now.worktree === false ? ` It also tells me to take \`"worktree": false\` out of the entry \`${o.key}\` in ${WHERE}, since a new worker needs a worktree of its own. Don't change my settings yourself.` : '';
  }
  if (here && now.worktree === false) {
    return '';
  }
  // An agent saved for another folder may not be in this one.
  const agent = (here ? now.agent : undefined) ?? (o.worker ? 'worker' : undefined);
  const entry = [`"folder": ${JSON.stringify(here ? now.folder : o.repo)}`, ...(agent ? [`"agent": ${JSON.stringify(agent)}`] : []), '"worktree": false'].join(', ');
  return ` It also gives me this entry for ${WHERE}, so that new workers start in this folder itself, with no worktree: ${codeSpan(`${JSON.stringify(o.key)}: { ${entry} }`)}. Don't change my settings yourself.`;
}

/** The first message of the session: the changeover's text, then Tailor's own about the new files. `after` is `settingSentence`'s. */
export async function changeoverPrompt(extensionRoot: string, roles: readonly Role[], after: string): Promise<string> {
  const read = (name: string) => fs.readFile(path.join(extensionRoot, AGENT_TEMPLATES_PATH, 'tailor', `${name}.md`), 'utf8');
  const values: Record<string, string> = { FILES: list(roles.map((r) => `\`${r}.md\``)), DIR: `.claude/${NEW}/`, OLD: `.claude/${NEW}/${OLD}/`, AFTER: after };
  return [await read('changeover'), await read('tailor')].map((t) => lf(t).trimEnd().replace(/\{\{([A-Z]+)\}\}/g, (all, name: string) => values[name] ?? all)).join('\n\n');
}
