// Copilot CLI's folder trust in Chat here (docs/dev/copilot-chat.md, "Folder trust"): the options every runtime session
// is opened with, those a trusted folder gets on top, asking Copilot CLI and then the user whether it is one, and what
// the user answered. No VS Code imports here, so it can be unit-tested with plain Node.

import * as os from 'os';
import * as path from 'path';
import { copilotUserAgentsDir } from './copilotAgents';
import { isInside, normalizePath } from './format';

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

/** Those settings as the runtime reads them from the user's settings.json, without a repository's. This never rejects. */
async function skillSettings(request: Request, log: Log): Promise<SkillSettings> {
  try {
    const settings = field(await request('user.settings.get', {}), 'settings');
    return Object.fromEntries(
      SKILL_SETTINGS.map((name) => {
        const value = field(field(settings, name), 'value');
        return [name, Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []];
      }),
    );
  } catch (err) {
    log(`Copilot CLI's skill settings: ${reason(err)}`);
    return {};
  }
}

/**
 * How to set up a session in `folder`. The runtime reads none of the user's folders by itself while discovery is off, so
 * they are named: `skills` and `agents` under COPILOT_HOME (else ~/.copilot, with ~/.agents/skills), and the skill
 * folders the user added (the `skillDirectories` setting and COPILOT_SKILLS_DIRS). An added one inside `folder` waits for
 * trust with the rest of what the folder holds. `env` is the process's.
 */
export async function sessionSetup(request: Request, folder: string | undefined, log: Log, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Promise<SessionSetup> {
  const settings = await skillSettings(request, log);
  const agents = copilotUserAgentsDir(env, home);
  // Copilot CLI takes a relative COPILOT_HOME from the folder it runs in, so what is there is not the user's own.
  const own = path.isAbsolute(agents);
  const skills = own ? [path.join(path.dirname(agents), 'skills'), ...(env.COPILOT_HOME ? [] : [path.join(home, '.agents', 'skills')])] : [];
  const added = [...(settings.skillDirectories ?? []), ...(env.COPILOT_SKILLS_DIRS ?? '').split(',')]
    .map((d) => d.trim().replace(/^~(?=[\\/]|$)/, () => home))
    .filter(Boolean)
    .map((d) => path.resolve(folder ?? home, d));
  const outside = added.filter((d) => folder && !isInside(d, folder));
  const skillOptions = (directories: string[]) => ({
    directories,
    ...(settings.disabledSkills?.length ? { disabledSkills: settings.disabledSkills } : {}),
    ...(settings.ignoredSkillsLocations?.length ? { ignoredLocations: settings.ignoredSkillsLocations } : {}),
  });
  return {
    opening: {
      enableConfigDiscovery: false,
      skills: skillOptions([...skills, ...outside]),
      agents: { directories: own ? [agents] : [] },
      hooks: { enableRepositoryHooks: false },
      tools: { excludedTools: ['lsp'] },
    },
    trusted: outside.length === added.length ? TRUSTED_OPTIONS : { ...TRUSTED_OPTIONS, skills: skillOptions([...skills, ...added]) },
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
 * message asks again. `show` asks the user; a failure counts as closed.
 */
export class TrustAnswers {
  private readonly asked = new Map<string, Promise<TrustAnswer | undefined>>();

  constructor(
    private readonly show: (folder: string) => Promise<TrustAnswer | undefined>,
    private readonly log: Log = () => undefined,
  ) {}

  ask(folder: string): Promise<TrustAnswer | undefined> {
    const key = normalizePath(path.resolve(folder));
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
    this.asked.set(normalizePath(path.resolve(folder)), Promise.resolve('session'));
  }
}
