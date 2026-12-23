import { execFile } from 'child_process';
import { existsSync } from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { VaultService } from '../vendor/vault/host.cjs';
import { FolderProbe, gitRepoOf, realPaths, vaultFolderState } from './vaultServer';

/**
 * Creating an agent vault (SA-499): which folders one may go in, the first project's key and name, and the writes. The
 * questions are vaultCreateCommand.ts's. No vscode import, so the tests run it as it is.
 *
 * Core checks nothing about the folder it is given, and both of its writes can take the user's files with them: turning
 * on history commits everything in the folder, and in a folder inside a Git repository each vault write commits that
 * whole repository. So a vault only ever goes in an empty folder that is in no repository.
 */

/** The file every new vault starts with, relative to the extension's folder. */
export const PROTOCOL_TEMPLATE_PATH = 'templates/agent-vault/PROTOCOL.md';

/** The folder made for the vault inside one that has other files. */
const NEW_FOLDER = 'agent-vault';

/** How long turning on history may take before the user is told: a signing prompt nobody sees waits for ever. */
export const HISTORY_WAIT_MS = 30_000;

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * What a picked folder is to a new vault:
 * - `empty`: the vault goes in it;
 * - `other-files`: the vault goes in `root`, a folder in it that doesn't exist yet;
 * - `agent-vault`: already one;
 * - `maybe-personal`: has an `items` folder and no PROTOCOL.md;
 * - `in-vault`, `in-repo`: inside another vault, or in or at the root of a Git repository, whose folder is `at`;
 * - `unreadable`: could not be listed.
 */
export type FolderCheck =
  | { kind: 'empty' | 'other-files'; root: string }
  | { kind: 'agent-vault' | 'maybe-personal' }
  | { kind: 'in-vault' | 'in-repo'; at: string }
  | { kind: 'unreadable'; reason: string };

const run = (args: string[], cwd: string): Promise<string | undefined> =>
  new Promise((resolve) => execFile('git', args, { cwd, timeout: 10_000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => resolve(err ? undefined : stdout.trim())));

/**
 * Git's own variables that name a repository or a part of one (from `git rev-parse --local-env-vars`). Git sets some for
 * the editor it starts, and with them the vault's commits would use that repository: with `GIT_INDEX_FILE` they replace
 * its index, and `GIT_CONFIG` is where the name and email for the vault would be written.
 */
const REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CONFIG'];

/** Why no vault can be made with the environment VS Code has, or undefined. */
export function gitEnvProblem(): string | undefined {
  const set = REPO_VARS.filter((name) => process.env[name] !== undefined);
  return set.length
    ? `VS Code was started with ${set.join(' and ')} set, so Git would not keep to the vault's own folder. That can happen when Git starts VS Code, as its editor. Close every VS Code window, open VS Code again yourself, and try again.`
    : undefined;
}

/** The repository `dir` is in. Git is asked too: it knows of one the folders don't show, as when GIT_DIR names it. */
const repoAt = async (dir: string): Promise<string | undefined> => gitRepoOf(dir) ?? (await run(['rev-parse', '--absolute-git-dir'], dir));

/** The repository `dir` is in when that isn't one of its own. */
export const repoAround = async (dir: string): Promise<string | undefined> => (existsSync(path.join(dir, '.git')) ? undefined : repoAt(dir));

/** `dir`'s parent folders, nearest first. */
function parents(dir: string): string[] {
  const up = path.dirname(dir);
  return up === dir ? [] : [up, ...parents(up)];
}

/** What `dir` is to a new vault. Reads only. */
export async function checkFolder(dir: string, probe: FolderProbe): Promise<FolderCheck> {
  const state = vaultFolderState(dir, probe);
  if (state === 'ok') {
    return { kind: 'agent-vault' };
  }
  if (state === 'no-protocol') {
    return { kind: 'maybe-personal' };
  }
  const repo = await repoAt(dir);
  if (repo) {
    return { kind: 'in-repo', at: repo };
  }
  // `.counters.json` as well as `items`, which any folder may have.
  const vault = realPaths(dir).flatMap(parents).find((p) => probe.isDirectory(path.join(p, 'items')) && probe.isFile(path.join(p, '.counters.json')));
  if (vault) {
    return { kind: 'in-vault', at: vault };
  }
  try {
    const names = await fs.readdir(dir);
    if (!names.length) {
      return { kind: 'empty', root: dir };
    }
    const taken = new Set(names.map((n) => n.toLowerCase()));
    let name = NEW_FOLDER;
    for (let n = 2; taken.has(name); n++) {
      name = `${NEW_FOLDER}-${n}`;
    }
    return { kind: 'other-files', root: path.join(dir, name) };
  } catch (err) {
    return { kind: 'unreadable', reason: message(err) };
  }
}

// ------------------------------------------------------------------ the first project

/** Core's own rule for a project key (`PROJECT_KEY_RE`), checked here first because core refuses one with raw JSON. */
const KEY = /^[A-Z][A-Z0-9]{1,9}$/;
/** Names Windows keeps for devices: `projects/CON.md` may not be a file there. */
const DEVICE = /^(CON|PRN|AUX|NUL|COM\d|LPT\d)$/;

export const projectKey = (typed: string): string => typed.trim().toUpperCase();

/** Why `typed` can't be a project's key, or undefined. */
export function keyProblem(typed: string): string | undefined {
  const key = projectKey(typed);
  if (!KEY.test(key)) {
    return 'A key is 2 to 10 letters (A to Z) and digits, and starts with a letter, such as APP.';
  }
  return DEVICE.test(key) ? `Windows keeps the name ${key} for itself. Choose another key.` : undefined;
}

/** Why `typed` can't be a project's name, or undefined. */
export const nameProblem = (typed: string): string | undefined => (typed.trim() ? undefined : 'The project needs a name.');

/** A key made from the project's name: the first letters of its words, or the start of its only word. '' when it gives none. */
export function suggestKey(name: string): string {
  const words = name.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  const key = (words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 4)).replace(/^\d+/, '').slice(0, 10);
  return keyProblem(key) ? '' : key;
}

// ------------------------------------------------------------------ Git

/** What Git would do for a vault in or under `dir`: whether it is there, and whose name goes on the commits. */
export interface GitSetup {
  found: boolean;
  /** "Name <email>"; undefined when either is not set. */
  signer?: string;
}

export async function gitSetup(dir: string): Promise<GitSetup> {
  if ((await run(['--version'], dir)) === undefined) {
    return { found: false };
  }
  const [name, email] = await Promise.all(['user.name', 'user.email'].map((k) => run(['config', '--get', k], dir)));
  return { found: true, ...(name && email ? { signer: `${name} <${email}>` } : {}) };
}

export interface Identity {
  name: string;
  email: string;
}

/** Why core would refuse this address for a commit, or undefined. */
export const emailProblem = (typed: string): string | undefined => (/^[^\s@]+@[^\s@]+$/.test(typed.trim()) ? undefined : 'That is not an email address.');

// ------------------------------------------------------------------ creating

export type Service = new (options: { log: (msg: string, err?: unknown) => void }) => VaultService;

export interface NewVault {
  /** The folder the user picked, and what `checkFolder` said about it when they agreed. */
  picked: string;
  check: Extract<FolderCheck, { root: string }>;
  protocol: string;
  key: string;
  name: string;
}

/** A vault that was not finished. `made` is what is on disk all the same, in words; nothing is taken away. */
export class CreateError extends Error {
  constructor(
    reason: string,
    readonly made: string[],
  ) {
    super(reason);
  }
}

/**
 * Creates the vault with its PROTOCOL.md and first project, with no history. The folder is checked again right before
 * the first write, and nothing is written when it is no longer what the user agreed to.
 */
export async function createVault(vault: NewVault, probe: FolderProbe, VaultService: Service, log: (line: string) => void): Promise<void> {
  const { picked, check } = vault;
  const { root } = check;
  const made: string[] = [];
  let service: VaultService | undefined;
  try {
    const env = gitEnvProblem();
    if (env) {
      throw new Error(env);
    }
    const now = await checkFolder(picked, probe);
    if (now.kind !== check.kind || !('root' in now) || now.root !== root) {
      throw new Error(`${picked} changed in the meantime.`);
    }
    if (check.kind === 'other-files') {
      // Not recursive, so a folder made there since the check is an error rather than used.
      await fs.mkdir(root);
      made.push('the folder');
    }
    // `wx` never writes over a file.
    await fs.writeFile(path.join(root, 'PROTOCOL.md'), vault.protocol.replace(/\r\n/g, '\n'), { flag: 'wx' });
    made.push('PROTOCOL.md');
    service = new VaultService({ log: (msg, err) => log(`Agent vault: ${msg} ${err === undefined ? '' : message(err)}`) });
    await service.init(root);
    made.push('an empty vault');
    await service.createProject({ key: vault.key, name: vault.name });
  } catch (err) {
    throw new CreateError(message(err), made);
  } finally {
    await service?.close();
  }
}

/**
 * How turning on history went. `needs-identity`: Git has no name or email to sign with, and nothing was made. `slow`: no
 * answer in `waitMs`, and Git may still finish. `failed` with `repo`: the repository is there, so the next change Git can
 * commit starts the history. The vault works whichever it is.
 */
export type HistoryResult = { kind: 'done' | 'needs-identity' | 'slow' } | { kind: 'failed'; reason: string; repo?: boolean };

/**
 * Turns on the vault's Git history. `identity` is kept in this vault's own Git config only. Nothing is done when the
 * folder is in a repository by now: the boxes for the name and email can stay open for as long as the user likes, and
 * core would commit to that repository.
 */
export async function startHistory(root: string, VaultService: Service, log: (line: string) => void, identity?: Identity, waitMs = HISTORY_WAIT_MS): Promise<HistoryResult> {
  const service = new VaultService({ log: (msg, err) => log(`Agent vault: ${msg} ${err === undefined ? '' : message(err)}`) });
  const work = (async (): Promise<HistoryResult> => {
    try {
      await service.open(root);
      // Nothing here needs the watch that comes with it, and with a Git that never answers `close` is never reached.
      await service.stopWatching();
      const env = gitEnvProblem();
      if (env) {
        return { kind: 'failed', reason: env };
      }
      const repo = await repoAt(root);
      if (repo) {
        return { kind: 'failed', reason: `In the meantime a Git repository was made in ${repo}.`, repo: existsSync(path.join(root, '.git')) };
      }
      const result = await service.turnOnHistory(identity ? { identity } : {});
      switch (result.outcome) {
        case 'done':
        case 'needs-identity':
          return { kind: result.outcome };
        case 'no-git':
          return { kind: 'failed', reason: 'Git was not found.' };
        default:
          return { kind: 'failed', reason: 'The folder is inside another Git repository.' };
      }
    } catch (err) {
      return { kind: 'failed', reason: message(err), repo: gitRepoOf(root) !== undefined };
    }
  })();
  // Closing waits for the Git command, so it is not waited for when that one hangs.
  const closed = work.then(async (result) => {
    await service.close();
    return result;
  });
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<HistoryResult>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'slow' }), waitMs);
  });
  try {
    return await Promise.race([closed, slow]);
  } finally {
    clearTimeout(timer);
  }
}
