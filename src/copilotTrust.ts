// Copilot CLI's folder trust in Chat here (docs/dev/copilot-chat.md, "Folder trust"): the options every runtime session
// is opened with, those a trusted folder gets on top, asking Copilot CLI and then the user whether it is one, and what
// the user answered. No VS Code imports here, so it can be unit-tested with plain Node.

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { copilotUserAgentsDir } from './copilotAgents';
import { isInside } from './format';

/** The user's own skills and agents, as the options `session.create`, `session.resume` and `session.options.update` take. */
export interface OwnOptions {
  skills: { directories: string[]; disabledSkills?: string[]; ignoredLocations?: string[] };
  agents: { directories: string[] };
}

/** Options for `session.options.update`. */
interface TrustedOptions extends Partial<OwnOptions> {
  enableConfigDiscovery: true;
  hooks: { enableRepositoryHooks: true };
  tools: { excludedTools: string[] };
}

/** On `session.options.update`, once the folder is known to be trusted. */
export const TRUSTED_OPTIONS: TrustedOptions = { enableConfigDiscovery: true, hooks: { enableRepositoryHooks: true }, tools: { excludedTools: [] } };

/** What a session in a folder is set up with. */
export interface SessionSetup {
  /** On `session.create` and `session.resume`, always: only the user's own skills and agents, until TRUSTED_OPTIONS. */
  opening: OwnOptions & { enableConfigDiscovery: false; hooks: { enableRepositoryHooks: false }; tools: { excludedTools: string[] } };
  /** TRUSTED_OPTIONS, with every skill folder of the user's when `opening` left some out. */
  trusted: TrustedOptions;
}

/** How long a request about trust may take before the message goes on without its answer. */
export const TRUST_WAIT_MS = 5000;

/** What Copilot CLI says of a folder; `unknown` when it did not say, which is treated as not trusted. */
export type FolderTrust = 'trusted' | 'untrusted' | 'unknown';

/** What the user answered: `remember` adds the folder to Copilot CLI's own list, `session` lasts as long as the window. */
export type TrustAnswer = 'remember' | 'session' | 'no';

/** One request to the runtime. It should reject when no answer comes in time (TRUST_WAIT_MS). */
type Request = (method: string, params: unknown) => Promise<unknown>;
type Log = (line: string) => void;

const field = (reply: unknown, name: string): unknown => (reply as Record<string, unknown> | null | undefined)?.[name];
const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The user's Copilot CLI settings read here, each a list of strings (`copilot help config`). */
const SKILL_SETTINGS = ['skillDirectories', 'disabledSkills', 'ignoredSkillsLocations'] as const;
type SkillSettings = Partial<Record<(typeof SKILL_SETTINGS)[number], string[]>>;

/**
 * The user's Copilot CLI settings as the runtime reads them from settings.json, without a repository's: `{ value, default,
 * isDefault }` under each name. It reads the file again each time. Undefined with no answer; this never rejects.
 */
export async function userSettings(request: Request, log: Log): Promise<unknown> {
  try {
    return field(await request('user.settings.get', {}), 'settings');
  } catch (err) {
    log(`Copilot CLI's settings: ${reason(err)}`);
    return undefined;
  }
}

function skillSettings(settings: unknown): SkillSettings {
  return Object.fromEntries(
    SKILL_SETTINGS.map((name) => {
      const value = field(field(settings, name), 'value');
      return [name, Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []];
    }),
  );
}

/** How long finding out where folders really are may take, before they count as unknown. */
export const REAL_PATH_WAIT_MS = 2000;

/** What is asked of the disk. Injectable for tests. */
export interface Disk {
  /** The path with its links followed, each name spelled as the disk has it. Rejects when it can't be read. */
  realpath(p: string): Promise<string>;
  lstat(p: string): Promise<{ isDirectory(): boolean }>;
}

const reading = new Map<string, Promise<string>>();
const DISK: Disk = {
  // One read of a path at a time: each one of a server that can't be reached keeps a thread that all file reads share.
  realpath: (p) => {
    const read = reading.get(p) ?? fs.realpath(p).finally(() => reading.delete(p));
    reading.set(p, read);
    return read;
  },
  lstat: (p) => fs.lstat(p),
};

/** What `work` resolves to; undefined when it fails or takes longer than REAL_PATH_WAIT_MS. */
function inTime<T>(work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), REAL_PATH_WAIT_MS);
    void work.then(resolve, () => resolve(undefined)).then(() => clearTimeout(timer));
  });
}

/**
 * The root of the repository `folder` is in: the nearest folder up from it with a `.git` folder. A `.git` file is a
 * submodule's or a linked worktree's, whose repository may be further up, so the search goes on. With none, the last
 * folder that had the file, else `folder`. Rejects when a folder on the way can't be read.
 */
async function repositoryRoot(folder: string, disk: Disk): Promise<string> {
  let root = folder;
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const git = await disk.lstat(path.join(dir, '.git')).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
        return undefined;
      }
      throw err;
    });
    if (git?.isDirectory()) {
      return dir;
    }
    root = git ? dir : root;
    if (path.dirname(dir) === dir) {
      return root;
    }
  }
}

/**
 * Those of `paths` (absolute) that are in the repository a session in `folder` works in, and so load with trust only.
 * Both are looked at as written and by their real paths, so a link hides neither. One that can't be told, in
 * REAL_PATH_WAIT_MS for all together, counts as in it. This never rejects.
 */
export async function inRepository(folder: string | undefined, paths: readonly string[], disk: Disk = DISK): Promise<Set<string>> {
  const held = new Set(paths);
  if (!folder || !held.size) {
    return held;
  }
  const look = async (): Promise<void> => {
    const written = path.resolve(folder);
    const root = await repositoryRoot(written, disk);
    const roots = [root, await disk.realpath(root), await repositoryRoot(await disk.realpath(written), disk)];
    const inside = (p: string) => roots.some((r) => isInside(p, r));
    // Those on a server last: one that can't be reached then holds up no other.
    for (const p of [...held].sort((a, b) => Number(/^[\\/]{2}/.test(a)) - Number(/^[\\/]{2}/.test(b)))) {
      const real = inside(p) ? undefined : await disk.realpath(p).catch(() => undefined);
      if (real !== undefined && !inside(real)) {
        held.delete(p);
      }
    }
  };
  await inTime(look());
  // A copy: a late answer changes nothing.
  return new Set(held);
}

/**
 * The user's own skill folders for a chat in `folder`: under COPILOT_HOME, else ~/.copilot with ~/.agents/skills. None
 * when they can't be told. Full paths, as Copilot CLI gives a skill's: a COPILOT_HOME with no drive (`\copilot`) is on
 * the drive of the folder it runs in.
 */
export function ownSkillFolders(folder: string | undefined, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const agents = copilotUserAgentsDir(env, home);
  // Copilot CLI takes a relative COPILOT_HOME from the folder it runs in, so what is there is not the user's own.
  const own = path.isAbsolute(agents) ? [path.join(path.dirname(agents), 'skills'), ...(env.COPILOT_HOME ? [] : [path.join(home, '.agents', 'skills')])] : [];
  return own.map((d) => path.resolve(folder ?? home, d));
}

/** Whether an entry names a folder by itself. Any other leads somewhere by the session's folder: `../team`, `C:team`, `\team`. */
const isFullPath = (p: string): boolean => path.isAbsolute(p) && (path.sep === '/' || path.parse(p).root.length > 1);

/**
 * How to set up a session in `folder`. The runtime reads none of the user's folders by itself while discovery is off, so
 * they are named: `skills` and `agents` under COPILOT_HOME (else ~/.copilot, with ~/.agents/skills), and the skill
 * folders the user added (the `skillDirectories` setting and COPILOT_SKILLS_DIRS). An added one in the repository that
 * holds `folder` waits for trust with the rest of it (inRepository), and so does every one given as a relative path,
 * wherever it leads. `userSettings` is that function's result, `env` the process's.
 */
export async function sessionSetup(
  userSettings: unknown,
  folder: string | undefined,
  log: Log,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  disk?: Disk,
): Promise<SessionSetup> {
  const settings = skillSettings(userSettings);
  const agents = copilotUserAgentsDir(env, home);
  const skills = ownSkillFolders(folder, env, home);
  const added = [...(settings.skillDirectories ?? []), ...(env.COPILOT_SKILLS_DIRS ?? '').split(',')]
    .map((d) => d.trim().replace(/^~(?=[\\/]|$)/, () => home))
    .filter(Boolean)
    .map((d) => ({ dir: path.resolve(folder ?? home, d), full: isFullPath(d) }));
  const held = await inRepository(folder, added.flatMap((a) => (a.full ? [a.dir] : [])), disk);
  const waits = (a: { dir: string; full: boolean }) => !a.full || held.has(a.dir);
  const outside = added.filter((a) => !waits(a)).map((a) => a.dir);
  if (outside.length < added.length) {
    log(`skill folders that wait until the folder is trusted: ${added.filter(waits).map((a) => a.dir).join(', ')}`);
  }
  const skillOptions = (directories: string[]) => ({
    directories,
    ...(settings.disabledSkills?.length ? { disabledSkills: settings.disabledSkills } : {}),
    ...(settings.ignoredSkillsLocations?.length ? { ignoredLocations: settings.ignoredSkillsLocations } : {}),
  });
  return {
    opening: {
      enableConfigDiscovery: false,
      skills: skillOptions([...skills, ...outside]),
      agents: { directories: path.isAbsolute(agents) ? [agents] : [] },
      hooks: { enableRepositoryHooks: false },
      tools: { excludedTools: ['lsp'] },
    },
    trusted: outside.length === added.length ? TRUSTED_OPTIONS : { ...TRUSTED_OPTIONS, skills: skillOptions([...skills, ...added.map((a) => a.dir)]) },
  };
}

/**
 * Whether the environment trusts the folder Copilot CLI starts in: `copilot help environment` gives that to
 * COPILOT_ALLOW_ALL at exactly `true`. Its other spellings (`1`, `TRUE`, `yes`) only approve tools.
 */
export function trustedByEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COPILOT_ALLOW_ALL === 'true';
}

/** Asks the runtime whether `folder` is trusted. Only a plain yes is `trusted`; this never rejects. */
export async function folderTrust(request: Request, sessionId: string, folder: string | undefined, log: Log): Promise<FolderTrust> {
  if (!folder) {
    return 'unknown';
  }
  try {
    const trusted = field(await request('session.permissions.folderTrust.isTrusted', { sessionId, path: folder }), 'trusted');
    return trusted === true ? 'trusted' : trusted === false ? 'untrusted' : 'unknown';
  } catch (err) {
    log(reason(err));
    return 'unknown';
  }
}

/**
 * Trusts `folder` in the runtime, which has to come before TRUSTED_OPTIONS: the hooks turned on in a folder that is not
 * trusted yet stay off (1.0.123). `remember` adds it to Copilot CLI's own list, and trusts it for the session when that
 * fails. Resolves to how it is trusted now, undefined when it is not; this never rejects.
 */
export async function trustFolder(request: Request, sessionId: string, folder: string, how: 'remember' | 'session', log: Log): Promise<'remember' | 'session' | undefined> {
  const add = async (method: string): Promise<boolean> => {
    try {
      if (field(await request(`session.permissions.folderTrust.${method}`, { sessionId, path: folder }), 'success') === true) {
        return true;
      }
      log(`${method} was not confirmed.`);
    } catch (err) {
      log(reason(err));
    }
    return false;
  };
  if (how === 'remember' && (await add('addTrusted'))) {
    return 'remember';
  }
  return (await add('addSessionTrusted')) ? 'session' : undefined;
}

/** Gives an open session `options` (SessionSetup.trusted). False when the runtime did not confirm it; this never rejects. */
export async function applyTrusted(request: Request, sessionId: string, log: Log, options: TrustedOptions = TRUSTED_OPTIONS): Promise<boolean> {
  try {
    if (field(await request('session.options.update', { sessionId, ...options }), 'success') === true) {
      return true;
    }
    log('session.options.update was not confirmed.');
  } catch (err) {
    log(reason(err));
  }
  return false;
}

/** The dialog that asks about a folder. `buttons` is in order: the first has the keyboard, so a stray key trusts nothing. */
export function trustQuestion(folder: string): { message: string; detail: string; buttons: { label: string; answer: TrustAnswer }[] } {
  return {
    message: `Trust the folder "${path.basename(folder) || folder}" in GitHub Copilot CLI?`,
    detail: [
      folder,
      "Trusting it loads the repository's skills, custom agents, hooks and MCP servers. Hooks and MCP servers can run commands without asking you.",
      "If you don't, Copilot uses only your own skills and agents here, without its lsp tool.",
      'Trust and Remember adds the folder to the ones Copilot CLI trusts. The other two answers last until this window closes or reloads. Cancel sends this message without trusting the folder, and the next one asks again.',
    ].join('\n\n'),
    buttons: [
      { label: "Don't Trust", answer: 'no' },
      { label: 'Trust for This Session', answer: 'session' },
      { label: 'Trust and Remember', answer: 'remember' },
    ],
  };
}

/**
 * What the user answered about each folder, kept for the window, so that every chat of it asks once per folder. Chats
 * that ask while the question is open share it, and its answer. One closed without an answer is no answer: the next
 * message asks again. `show` asks the user; a failure counts as closed. A folder is known by its real path as the disk
 * spells it, so two whose names differ only by case are two; by the path as written when that can't be read.
 */
export class TrustAnswers {
  private readonly asked = new Map<string, Promise<TrustAnswer | undefined>>();
  /** The key each folder was last asked about under. */
  private readonly keys = new Map<string, string>();

  constructor(
    private readonly show: (folder: string) => Promise<TrustAnswer | undefined>,
    private readonly log: Log = () => undefined,
    private readonly disk: Disk = DISK,
  ) {}

  async ask(folder: string): Promise<TrustAnswer | undefined> {
    const key = (await inTime(this.disk.realpath(path.resolve(folder)))) ?? path.resolve(folder);
    this.keys.set(folder, key);
    const known = this.asked.get(key);
    if (known) {
      return known;
    }
    const asking = this.show(folder)
      .catch((err: unknown) => {
        this.log(`Asking about a folder failed: ${reason(err)}`);
        return undefined;
      })
      .then((answer) => {
        if (!answer) {
          this.asked.delete(key);
        }
        return answer || undefined;
      });
    this.asked.set(key, asking);
    return asking;
  }

  /**
   * The folder is in Copilot CLI's own list now. The window keeps trusting it without adding it again, so that a folder
   * the user takes off the list later stays off it.
   */
  remembered(folder: string): void {
    this.asked.set(this.keys.get(folder) ?? path.resolve(folder), Promise.resolve('session'));
  }
}
