// Copilot CLI's sandbox in Chat here (docs/dev/copilot-chat.md, "The sandbox"): what the user's settings say of it, as
// `permissions.sandbox` takes it, which requests ask to leave it, and what the tab says. No VS Code imports here, so it
// can be unit-tested with plain Node.

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { copilotUserAgentsDir } from './copilotAgents';
import { inRepository } from './copilotTrust';
import { isInside } from './format';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : undefined);

/** A whole sandbox configuration, as `permissions.sandbox` takes it. Only `enabled` is looked at here. */
export type SandboxConfig = Obj & { enabled: boolean };

/** What the user's settings say of the sandbox. `unknown` names the settings file when that is what can't be read. */
export type SandboxSetting = { config: SandboxConfig } | { unknown: true; file?: string };

/** `top` over `base`, level by level. A list is replaced, not joined. */
function over(base: Obj, top: Obj): Obj {
  const out = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(top)) {
    const [below, above] = [obj(out.get(key)), obj(value)];
    out.set(key, below && above ? over(below, above) : value);
  }
  return Object.fromEntries(out);
}

/** The user's Copilot CLI settings file, for a process that runs in `folder`. */
export function userSettingsFile(folder: string | undefined, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return path.resolve(folder ?? home, path.dirname(copilotUserAgentsDir(env, home)), 'settings.json');
}

/** Every value `o` has under `name`, whatever the case: Copilot CLI reads `Sandbox` too. */
const valuesOf = (o: Obj, name: string): unknown[] => Object.entries(o).flatMap(([key, value]) => (key.toLowerCase() === name ? [value] : []));

/** Whether a settings file seems to turn the sandbox on, or is broken and has the word in it. Comments and trailing commas are read over. */
function seemsOn(text: string): boolean {
  const skip = (s: string, what: RegExp) => s.replace(what, (m) => (m.startsWith('"') ? m : ' '));
  let settings: unknown;
  try {
    const plain = skip(text.replace(/^\uFEFF/, ''), /"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g);
    settings = JSON.parse(skip(plain, /"(?:\\.|[^"\\\n])*"|,(?=\s*[}\]])/g));
  } catch {
    return /sandbox/i.test(text);
  }
  return valuesOf(obj(settings) ?? {}, 'sandbox').some((sandbox) => {
    const values = obj(sandbox);
    return values ? valuesOf(values, 'enabled').some((on) => on !== false && on !== null) : !!sandbox;
  });
}

/**
 * What the `settings` of a `user.settings.get` reply say of the sandbox: its `default` with the user's own `value` over
 * it. Copilot CLI answers with the defaults, and no warning, for a `file` it can't read, so one that seems to turn the
 * sandbox on makes that `unknown`. This never rejects.
 */
export async function readSandbox(settings: unknown, file: string): Promise<SandboxSetting> {
  const entry = obj(obj(settings)?.sandbox);
  const [defaults, value] = [obj(entry?.default), obj(entry?.value)];
  const config = defaults && value && over(defaults, value);
  if (typeof config?.enabled !== 'boolean') {
    return { unknown: true };
  }
  if (!config.enabled && entry?.isDefault !== false) {
    try {
      if (seemsOn(await fs.readFile(file, 'utf8'))) {
        return { unknown: true, file };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { unknown: true };
      }
    }
  }
  return { config: config as SandboxConfig };
}

/** Whether two configurations come to the same. The rules of one that is off don't matter. */
export const sameSandbox = (a: SandboxConfig, b: SandboxConfig): boolean => (!a.enabled && !b.enabled) || isDeepStrictEqual(a, b);

/**
 * Whether a command in the sandbox `config` can change the settings `file`: it is in the session's `folder`, in the
 * repository that holds it, or in a folder the user lets commands write in. Links are followed, and one that can't be
 * told counts.
 */
export async function canChangeSettings(folder: string | undefined, file: string, config: SandboxConfig, home = os.homedir()): Promise<boolean> {
  const at = await fs.lstat(file).then(
    () => file,
    () => path.dirname(file),
  );
  if ((await inRepository(folder, [at])).has(at)) {
    return true;
  }
  const real = (p: string) => fs.realpath(p).catch(() => p);
  const paths = obj(obj(config.userPolicy)?.filesystem)?.readwritePaths;
  for (const p of Array.isArray(paths) ? paths : []) {
    const granted = typeof p === 'string' && p.trim() ? path.resolve(folder ?? home, p.trim().replace(/^~(?=[\\/]|$)/, () => home)) : undefined;
    if (granted && (isInside(at, granted) || isInside(await real(at), await real(granted)))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a permission request asks to run something outside the sandbox. `requestSandboxPermissive` does too: when the
 * sandbox still blocks the command, Copilot CLI runs it outside without another question.
 */
export function asksToLeave(ask: { requestSandboxBypass?: unknown; requestSandboxPermissive?: unknown }): boolean {
  return [ask.requestSandboxBypass, ask.requestSandboxPermissive].some((v) => v !== undefined && v !== null && v !== false);
}

/** Who turned the sandbox on: the user's settings, or the user's organization while those have it off. */
export type SandboxOnBy = 'user' | 'policy';

/** What the tab says once the sandbox is on. `cannotRun` is Copilot CLI's reason when this computer can't run one. */
export function sandboxOnNote(by: SandboxOnBy, cannotRun?: string): string {
  if (cannotRun !== undefined) {
    const reason = cannotRun.trim().replace(/\.$/, '');
    return (
      `Copilot CLI's sandbox is on here, as ${by === 'user' ? 'in your Copilot CLI settings' : 'your organization has set it'}, but this computer can't run it, so commands fail` +
      `${reason ? `: ${reason}` : ''}.${by === 'user' ? ' To run them without it, type /sandbox disable in Copilot CLI in a terminal.' : ''}`
    );
  }
  return by === 'user'
    ? "Copilot CLI's sandbox is on here, as in your Copilot CLI settings. Commands run inside it."
    : "Your organization has turned on Copilot CLI's sandbox. Commands run inside it.";
}

export const SANDBOX_OFF_NOTE = "Copilot CLI's sandbox is off now, as in your Copilot CLI settings. Commands run without it from this message on.";

/** What the tab says when a change to the settings waits (canChangeSettings): turned off, or other rules. */
export const sandboxKeptNote = (off: boolean): string =>
  `Copilot CLI's sandbox ${off ? 'was turned off' : 'has other rules now'} in your Copilot CLI settings. Commands in this chat can change that file, so the sandbox stays as it was here until you end the chat and start it again.`;

/** Why a message isn't sent: the setting isn't known, or the session didn't get it. */
export const sandboxUnknownText = (file?: string): string =>
  file
    ? `Copilot CLI can't read its settings in ${file}, which name the sandbox, so your message wasn't sent. Correct the file, then send it again.`
    : "Copilot CLI didn't say whether its sandbox is on, so your message wasn't sent. Send it again. If this keeps happening, update Copilot CLI.";
export const SANDBOX_NOT_APPLIED = "Copilot CLI didn't apply your sandbox setting to this session, so your message wasn't sent. End the chat and send it again.";
