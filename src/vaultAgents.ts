import { lstatSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import { listAgents, parseAgentFrontmatter } from './agents';
import { isInside, normalizePath } from './format';
import { runGit } from './programs';
import { vaultGitEnv } from './vaultGitEnv';
import { FolderProbe, realFolder, vaultFolderState } from './vaultServer';
import { codeSpan, mainCheckoutFrom } from './vaultWorker';

/**
 * Adding the generic orchestrator, worker and reviewer agents to a repo (SA-500), or to a folder without Git (SA-864):
 * where they may go, what is filled in, and the writes. The questions are vaultAgentsCommand.ts's. No vscode import, so the tests run it as it is.
 *
 * A file that is there is never written over, not even after a yes: Git may ignore it, and then nothing has its old text.
 */

/**
 * The role files' templates, relative to the extension's folder. `ways/` there has the part named "How work is done here":
 * `<way>.md`, and `<way>-live-<live>.md` for a way that has a text about live systems.
 */
export const AGENT_TEMPLATES_PATH = 'templates/agents';

/** The roles in the order they are written: the orchestrator's file names the other two, so it goes last. */
export const ROLES = ['worker', 'reviewer', 'orchestrator'] as const;
export type Role = (typeof ROLES)[number];

/** How work is done in the folder the agents go in. It is one text, the same in all three roles. */
export const WAYS = ['pull-requests', 'local-branches', 'in-the-folder'] as const;
export type Way = (typeof WAYS)[number];
/** Whether a change to something in use outside the folder waits for the user, or is left to Claude Code's permission mode. */
export const LIVE_CHOICES = ['ask', 'auto'] as const;
export type Live = (typeof LIVE_CHOICES)[number];
/** What is chosen of the two. Pull requests has no text about live systems. */
export type HowWork = { way: 'pull-requests' } | { way: Exclude<Way, 'pull-requests'>; live: Live };

const AGENTS_DIR = path.join('.claude', 'agents');

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** "a", "a and b", "a, b and c". */
export const list = (words: readonly string[]) => [words.slice(0, -1).join(', '), words.at(-1)].filter(Boolean).join(' and ');

/**
 * Git in `cwd`: only its folder decides which repository is asked, never a variable VS Code was started with. Its
 * messages are in English, since `checkRepo` reads one. `code` is Git's exit code, or a word when it didn't run.
 */
export const git = (args: string[], cwd: string): Promise<string> =>
  new Promise((resolve, reject) =>
    runGit(args, { cwd, timeout: 30_000, windowsHide: true, env: { ...vaultGitEnv(process.env), LC_ALL: 'C' } }, (err, stdout, stderr) =>
      err ? reject(Object.assign(new Error((stderr || err.message).trim()), { code: err.code })) : resolve(stdout),
    ),
  );

/** The same, with '' for a command that fails: asking for something that isn't there does. */
const gitOr = (args: string[], cwd: string): Promise<string> => git(args, cwd).then((out) => out.trim(), () => '');

const same = (a: string, b: string): boolean => normalizePath(a) === normalizePath(b);
/** The folder `p` really is, whatever link it is named through; `p` itself when it isn't there. */
const real = (p: string): string => realFolder(p) ?? path.resolve(p);
/** Whether something has the name `p`, a link to nothing too. */
export const taken = (p: string): boolean => lstatSync(p, { throwIfNoEntry: false }) !== undefined;

// ------------------------------------------------------------------ the repo

/** Where the agents can go. */
export interface Place {
  /** The repo's main checkout, or the folder itself without Git. */
  repo: string;
  /** The agents folder there. */
  dir: string;
  /** No Git, a repo with no commit yet, or one with commits. Without Git, nothing here may ask Git about the folder. */
  git: 'none' | 'empty' | 'commits';
  /** Whether the repo has a remote to push to. */
  remote: boolean;
  /** Why no item can have a branch and a worktree here, which every way but In the folder needs. */
  noBranches?: string;
}

/** A place for the agents, or why a folder is none. */
export type RepoCheck = Place | { refused: string };

export interface RepoLimits {
  probe: FolderProbe;
  /** The root of the agent vault, if there is one. */
  vault?: string;
  /** The user's own agents folder (`userAgentsDir`). */
  userAgents: string;
}

/** Whether `dir` or a folder above it has a `.git`, also one that Git can't read. */
function gitAbove(dir: string): boolean {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (taken(path.join(at, '.git'))) {
      return true;
    }
    if (at === path.dirname(at)) {
      return false;
    }
  }
}

/** What `picked` is to the agents. A folder in a repo, or a worktree of one, stands for the repo's main checkout, where Start a Worker looks. Reads only. */
export async function checkRepo(picked: string, limits: RepoLimits): Promise<RepoCheck> {
  const isVault = (p: string) => vaultFolderState(p, limits.probe) === 'ok' || (!!limits.vault && isInside(real(p), real(limits.vault)));
  const VAULT = { refused: "It is an agent vault. The agents go in the repo of the code they work on, not in the vault's folder." };
  if (isVault(picked)) {
    return VAULT;
  }
  // Without this, a folder that is gone would be one without Git, and writing the agents would make it again.
  if (!limits.probe.isDirectory(picked)) {
    return { refused: 'There is no folder there.' };
  }
  let repo = path.resolve(picked);
  let checkedOut = true;
  let noGit: string | undefined;
  try {
    repo = mainCheckoutFrom(await git(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], picked), picked);
    checkedOut = (await git(['rev-parse', '--is-inside-work-tree'], repo)).trim() === 'true';
  } catch (err) {
    const notRun = typeof (err as { code?: unknown }).code === 'string';
    const why = notRun ? `Git could not be run (${message(err)}). Is it installed and on the PATH?` : `Git could not read it: ${message(err)}`;
    // Git says "not a git repository (or any of the parent directories)" of a damaged .git too, so look for one. Git goes
    // up from the folder that `picked` really is, not from a link to it.
    if (gitAbove(real(picked)) || (!notRun && !/not a git repository \(/i.test(message(err)))) {
      return { refused: why };
    }
    noGit = notRun ? why : 'It is in no Git repository. Each worker works in a Git worktree of its own, so the agents need one: run git init there, and make a first commit.';
  }
  if (isVault(repo)) {
    return VAULT;
  }
  // A bare repo at `<repo>/.git` with its checkouts as worktrees, say: files in `<repo>` would be in none of them.
  if (!checkedOut) {
    return { refused: `The agents would go in ${repo}, and Git has no files checked out there: the repo is bare, or keeps its files somewhere else. They could not be committed there. Use an ordinary clone of the repo instead.` };
  }
  const dir = path.join(repo, AGENTS_DIR);
  const own = path.dirname(limits.userAgents);
  if (isInside(real(repo), real(own)) || same(real(path.dirname(dir)), real(own))) {
    return { refused: `Agents there would be your own, for every project, and not this repo's: ${own} is Claude Code's folder for you.` };
  }
  // A link would take the files somewhere the confirmation doesn't name, such as the user's own agents folder.
  const linked = [path.dirname(dir), dir].find((p) => taken(p) && !(realFolder(p) && same(real(p), path.join(real(repo), path.relative(repo, p)))));
  if (linked) {
    return { refused: `${linked} is a link${realFolder(linked) ? ` to ${real(linked)}` : ' to nothing'}, so the files would not go into the repo.` };
  }
  if (noGit) {
    return { repo, dir, git: 'none', remote: false, noBranches: noGit };
  }
  const [commit, remotes] = await Promise.all([gitOr(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], repo), gitOr(['remote'], repo)]);
  return {
    repo,
    dir,
    git: commit ? 'commits' : 'empty',
    remote: !!remotes,
    ...(commit ? {} : { noBranches: 'It has no commit yet, and a worker starts from one. Make a first commit there.' }),
  };
}

/** The ways in the order they are offered: first the one that fits what `place` shows, which is never one that can't be used there. */
export function waysFor(place: Place): Way[] {
  const first: Way = place.noBranches ? 'in-the-folder' : place.remote ? 'pull-requests' : 'local-branches';
  return [first, ...WAYS.filter((w) => w !== first)];
}

/** What the questions start with, and what the base branch is checked against. */
export interface RepoDefaults {
  /** Every branch that can be the base, a remote's without the remote's name. */
  branches: ReadonlySet<string>;
  /** `origin`'s default branch, else the one checked out; '' when neither is in `branches`. */
  base: string;
  /** `npm test` when package.json has a test script of its own, else ''. */
  tests: string;
}

/** For Local branches only the repo's own branches count: Git can't start one from, or merge into, a branch that only a remote has. */
export async function repoDefaults({ repo, git: has }: Place, way: Way): Promise<RepoDefaults> {
  if (has === 'none') {
    return { branches: new Set(), base: '', tests: await testCommand(repo) };
  }
  const [refs, remoteList, originHead, head] = await Promise.all([
    gitOr(['for-each-ref', '--format=%(refname)', 'refs/heads', ...(way === 'local-branches' ? [] : ['refs/remotes'])], repo),
    gitOr(['remote'], repo),
    gitOr(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], repo),
    gitOr(['symbolic-ref', '-q', '--short', 'HEAD'], repo),
  ]);
  const lines = (out: string) => out.split(/\r?\n/).filter(Boolean);
  // A remote's name can have a slash in it, so the longest one that fits is the remote.
  const remotes = lines(remoteList).sort((a, b) => b.length - a.length);
  const branches = new Set(
    lines(refs).flatMap((ref) => {
      if (ref.startsWith('refs/heads/')) {
        return [ref.slice('refs/heads/'.length)];
      }
      const remote = remotes.find((r) => ref.startsWith(`refs/remotes/${r}/`));
      const name = remote && ref.slice(`refs/remotes/${remote}/`.length);
      return name && name !== 'HEAD' ? [name] : [];
    }),
  );
  const base = [originHead.replace(/^origin\//, ''), head].find((b) => branches.has(b)) ?? '';
  return { branches, base, tests: await testCommand(repo) };
}

async function testCommand(repo: string): Promise<string> {
  try {
    const script = JSON.parse((await fs.readFile(path.join(repo, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''))?.scripts?.test;
    // What `npm init` writes for a package with no tests.
    return typeof script === 'string' && script.trim() && !/no test specified/i.test(script) ? 'npm test' : '';
  } catch {
    return '';
  }
}

/** Why `typed` can't be the base branch for `way`, or undefined. */
export function baseProblem(typed: string, branches: ReadonlySet<string>, way: Way): string | undefined {
  const base = typed.trim();
  return !base ? 'The agents need a branch to start from.' : branches.has(base) ? undefined : `The repo has no ${way === 'local-branches' ? 'local ' : ''}branch named ${base}.`;
}

// ------------------------------------------------------------------ what will be written

/** The templates' blanks. */
export interface Blanks {
  key: string;
  /** '' for work in the folder, which has no branch. */
  base: string;
  /** '' for none given. */
  tests: string;
}

/** The texts for the chosen way: "How work is done here", and what goes in it about live systems, '' for none. */
export interface WayTexts {
  way: string;
  live: string;
}

const lf = (text: string): string => text.replace(/\r\n/g, '\n');
/** What a role says where no test command is given. */
export const NO_TESTS = "not set here. Find them in the repo's own instructions, and say what you ran.";
const NO_CHECKS = 'none set here. Check as **Checking** says, and say what you ran or compared.';

/** `template` with the chosen way put in and its blanks filled in, and LF line ends. */
export function fillIn(template: string, blanks: Blanks, how: HowWork, texts: WayTexts): string {
  const inFolder = how.way === 'in-the-folder';
  const whole = lf(template)
    // Started by another agent, a role with this line gets a worktree, or fails to start where Git can't make one (SA-857).
    .replace('{{FRONTMATTER}}\n', inFolder ? '' : 'isolation: worktree\n')
    .replace('{{WAY}}', () => lf(texts.way).trimEnd())
    .replace('{{LIVE}}', () => lf(texts.live).trimEnd());
  const values: Record<string, string> = {
    KEY: blanks.key,
    BASE: codeSpan(blanks.base),
    TESTS: blanks.tests ? codeSpan(blanks.tests) : inFolder ? NO_CHECKS : NO_TESTS,
  };
  // In one pass and after the texts above, so a value with a blank's name in it stays as it is.
  return whole.replace(/\{\{([A-Z]+)\}\}/g, (all, name: string) => values[name] ?? all);
}

export interface RoleFile {
  role: Role;
  path: string;
  /** Something has its name already, and it stays as it is. */
  exists: boolean;
}

export const roleFiles = (dir: string): RoleFile[] =>
  ROLES.map((role) => {
    const file = path.join(dir, `${role}.md`);
    return { role, path: file, exists: taken(file) };
  });

/** What the confirmation says of the repo and its agents. */
export interface RepoState {
  files: RoleFile[];
  /** The new files Git ignores, and where the rule for the first of them is ("`.gitignore`, line 6"). */
  ignored: { roles: Role[]; rule?: string };
  /** Whether the checked-out commit has agents, so that a worker's worktree has an agents folder of its own. */
  agentsInGit: boolean;
  /** Roles the repo already has an agent for in a file of another name. */
  elsewhere: Array<{ role: Role; file: string }>;
  /** Roles whose own file is there and holds no agent of that name. */
  otherName: Role[];
  /** The user's own agents that the new files take the place of in this repo. */
  hides: Role[];
}

/**
 * Those of `paths` (relative, with `/`) that Git ignores, and where the rule for the first of them is ("`.gitignore`,
 * line 6"). `check-ignore` ends with 1 when that is none of them; any other failure is no answer.
 */
export async function ignoredPaths(paths: string[], repo: string): Promise<{ names: ReadonlySet<string>; rule?: string }> {
  let names: ReadonlySet<string>;
  try {
    // Without -v first: with it, a rule that takes a file out again (`!worker.md`) is listed too.
    names = new Set(paths.length ? (await git(['check-ignore', '--', ...paths], repo)).split(/\r?\n/) : []);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) {
      return { names: new Set() };
    }
    throw new Error(`Git could not say whether it ignores the new files: ${message(err)}`);
  }
  const first = paths.find((p) => names.has(p));
  // `<file>:<line>:<rule><tab><path>`; the file of a rule for every repo is a full path, with a drive on Windows.
  const [, source, line] = /^(.+?):(\d+):/.exec(first ? await gitOr(['check-ignore', '-v', '--', first], repo) : '') ?? [];
  return { names, ...(source && line ? { rule: `${source}, line ${line}` } : {}) };
}

export async function repoState({ repo, dir, git: has }: Place, userAgents: string): Promise<RepoState> {
  const files = roleFiles(dir);
  const added = files.filter((f) => !f.exists);
  const inRepo = (f: RoleFile) => `.claude/agents/${path.basename(f.path)}`;
  const { names, rule } = has === 'none' ? { names: new Set<string>() } : await ignoredPaths(added.map(inRepo), repo);
  const ignored = added.filter((f) => names.has(inRepo(f)));
  const [inGit, agents] = await Promise.all([has === 'commits' ? gitOr(['ls-tree', '-r', '--name-only', 'HEAD', '--', '.claude/agents'], repo) : '', listAgents(repo, userAgents)]);
  const at = (f: RoleFile) => agents.filter((a) => a.name === f.role);
  const inFile = (f: RoleFile) => at(f).some((a) => normalizePath(a.filePath) === normalizePath(f.path));
  return {
    files,
    ignored: { roles: ignored.map((f) => f.role), ...(rule ? { rule } : {}) },
    agentsInGit: !!inGit,
    elsewhere: files.flatMap((f) => {
      const other = at(f).find((a) => a.scope === 'project' && normalizePath(a.filePath) !== normalizePath(f.path));
      return other ? [{ role: f.role, file: other.filePath }] : [];
    }),
    otherName: files.filter((f) => f.exists && !inFile(f)).map((f) => f.role),
    hides: added.filter((f) => at(f).some((a) => a.scope === 'user')).map((f) => f.role),
  };
}

// ------------------------------------------------------------------ the part that differs

/**
 * The parts named "How work is done here" in a role's text: each from its heading to just before the next line that
 * starts with `## `, so the `###` headings are inside it. A file Add Agents wrote has exactly one.
 */
export const wayParts = (text: string): string[] =>
  lf(text)
    .split(/^(?=## )/m)
    .filter((part) => /^## How work is done here[ \t]*(?:\n|$)/.test(part));

/** The name of the way in a role's part, such as "Local branches", or undefined in one of other words. */
export const wayNamed = (part: string): string | undefined => /^\*\*(Pull requests|Local branches|In the folder)\.\*\*/m.exec(part)?.[1];

const WAY_BY_NAME: Record<string, Way> = { 'Pull requests': 'pull-requests', 'Local branches': 'local-branches', 'In the folder': 'in-the-folder' };
/** What only the text of each choice for live systems says (`ways/*-live-*.md`), with single spaces. */
const LIVE_SAYS: Record<Live, string> = { ask: "**A change waits for the user's yes.**", auto: '**You make the changes the item asks for yourself,**' };

/** How one role's file says to work: only what it says in the words Add Agents wrote. */
export interface RoleWork {
  role: Role;
  way?: Way;
  live?: Live;
}

/** How each of the agents in `dir` is told to work. A file that is missing, or has the user's own words there, says neither. */
export const workByRole = (dir: string): Promise<RoleWork[]> =>
  Promise.all(
    roleFiles(dir).map(async ({ role, path: file }) => {
      const all = wayParts(await fs.readFile(file, 'utf8').catch(() => ''));
      const part = all.length === 1 ? all[0] : '';
      const says = part.replace(/\s+/g, ' ');
      const lives = LIVE_CHOICES.filter((live) => says.includes(LIVE_SAYS[live]));
      return { role, way: WAY_BY_NAME[wayNamed(part) ?? ''], live: lives.length === 1 ? lives[0] : undefined };
    }),
  );

/** How the agents in `dir` are told to work: only what all three say. */
export async function howWorkIn(dir: string): Promise<{ way?: Way; live?: Live }> {
  const parts = await workByRole(dir);
  const agreed = <T>(values: T[]) => (values.every((v) => v === values[0]) ? values[0] : undefined);
  return { way: agreed(parts.map((p) => p.way)), live: agreed(parts.map((p) => p.live)) };
}

// ------------------------------------------------------------------ whose agents they are

/** The project keys that agents' texts name, each once: every role Add Agents wrote, of either template, has this line. */
export const keysNamed = (texts: readonly string[]): string[] => [...new Set(texts.flatMap((t) => [...t.matchAll(/`([A-Z][A-Z0-9]{1,9})` project of the agent vault/g)].map((m) => m[1])))];

/** The role files that are in `dir`, with the project keys each names: none in a file of the user's own. */
export const namedIn = (dir: string): Promise<Array<{ role: Role; keys: string[] }>> =>
  Promise.all(
    roleFiles(dir)
      .filter((f) => f.exists)
      .map(async ({ role, path: file }) => ({ role, keys: keysNamed([await fs.readFile(file, 'utf8').catch(() => '')]) })),
  );

/** The main checkout of the repo `folder` is in, or the folder itself: what `checkRepo` has as `repo`, with no check. */
export const repoOf = async (folder: string): Promise<string> => mainCheckoutFrom(await gitOr(['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], folder), folder);

/** Whether two paths name one folder, whatever link either goes through. */
export const sameFolder = (a: string, b: string): boolean => same(real(a), real(b));

// ------------------------------------------------------------------ writing

export interface Written {
  added: string[];
  /** There by now, though not when they were agreed to. */
  kept: string[];
  /** `stuck` is why the part of the file that was written could not be removed: it is still there. */
  failed?: { file: string; reason: string; stuck?: string };
  /** Not tried, after a failure. */
  left: string[];
}

/**
 * Writes the roles' files in `dir`, one after another, each only if nothing has its name: one that appeared since the
 * confirmation is kept. The first failure stops it, and a file that broke off goes again, if it can; finished ones stay.
 */
export async function writeRoles(dir: string, roles: readonly Role[], texts: Record<Role, string>): Promise<Written> {
  const out: Written = { added: [], kept: [], left: [] };
  for (const role of roles) {
    const file = path.join(dir, `${role}.md`);
    if (out.failed) {
      out.left.push(file);
      continue;
    }
    let handle: fs.FileHandle | undefined;
    try {
      await fs.mkdir(dir, { recursive: true });
      // `wx` never writes over a file.
      handle = await fs.open(file, 'wx');
      await handle.writeFile(texts[role]);
      await handle.close();
      out.added.push(file);
    } catch (err) {
      if (!handle && (err as NodeJS.ErrnoException).code === 'EEXIST' && taken(file)) {
        out.kept.push(file);
        continue;
      }
      out.failed = { file, reason: message(err) };
      if (handle) {
        await handle.close().catch(() => undefined);
        try {
          await fs.rm(file, { force: true });
        } catch (e) {
          out.failed.stuck = message(e);
        }
      }
    }
  }
  return out;
}

/** The templates for `how` work is done, filled in. Each must be an agent of its role's name, or nothing is written. */
export async function roleTexts(extensionRoot: string, blanks: Blanks, how: HowWork): Promise<Record<Role, string>> {
  const read = (name: string) => fs.readFile(path.join(extensionRoot, AGENT_TEMPLATES_PATH, `${name}.md`), 'utf8');
  const wayTexts: WayTexts = {
    way: await read(`ways/${how.way}`),
    live: how.way === 'pull-requests' ? '' : await read(`ways/${how.way}-live-${how.live}`),
  };
  const texts = await Promise.all(
    ROLES.map(async (role) => {
      const text = fillIn(await read(role), blanks, how, wayTexts);
      if (parseAgentFrontmatter(text)?.name !== role) {
        throw new Error(`The template for ${role} is not an agent file.`);
      }
      return [role, text] as const;
    }),
  );
  return Object.fromEntries(texts) as Record<Role, string>;
}
