// What Claude Code's own settings give a chat started with no --permission-mode, --model or --effort (SA-86): the
// permission mode, model and effort level, read read-only from the same settings files Claude Code reads, so the chat
// bar's pickers can show them before a turn's `init` reports. The chat never passes these on: Claude Code applies its
// own precedence to what it reads. No VS Code imports here, so it can be unit-tested with plain Node.

import { readdirSync, readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Where a value came from, highest precedence first (claudeDefaults). */
export type SettingsSource = 'env' | 'managed' | 'local' | 'project' | 'user';

/** The --permission-mode values Claude Code takes, and so the `permissions.defaultMode` values it acts on. */
export const CLI_PERMISSION_MODES: readonly string[] = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

/** A value from the settings, and the file (or environment variable) it came from. */
export interface FromSettings {
  value: string;
  source: SettingsSource;
}

/** What Claude Code's settings give a chat started with none of the three flags. Unset: nothing says. */
export interface ClaudeDefaults {
  /** `permissions.defaultMode`, as a --permission-mode value. Unset: Claude Code's own default, `default`. */
  mode?: FromSettings;
  /** `model`, or the ANTHROPIC_MODEL environment variable, which wins over it. */
  model?: FromSettings;
  /** `effortLevel`, or the CLAUDE_CODE_EFFORT_LEVEL environment variable, which wins over it. */
  effort?: FromSettings;
}

/** The settings files Claude Code reads for a session in a folder, highest precedence first. */
export interface SettingsFiles {
  /** The managed settings file, then its drop-in folder's files in name order (the last one wins among them). */
  managed: string[];
  /** `<folder>/.claude/settings.local.json`. */
  local?: string;
  /** `<folder>/.claude/settings.json`. */
  project?: string;
  /** `settings.json` under CLAUDE_CONFIG_DIR, or ~/.claude. */
  user: string;
}

/** The folder Claude Code reads managed settings from on this platform. */
export function managedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'C:\\Program Files\\ClaudeCode' : platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
}

/**
 * The settings files for a session in `folder` (none: only the managed and user ones). `listDir` names the files of the
 * managed drop-in folder, `managed-settings.d`; a folder that is not there lists nothing.
 */
export function settingsFiles(
  folder: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  listDir: (dir: string) => string[] = listJson,
): SettingsFiles {
  const pathOf = platform === 'win32' ? path.win32 : path.posix;
  const managedDir = managedSettingsDir(platform);
  const dropIns = pathOf.join(managedDir, 'managed-settings.d');
  return {
    managed: [pathOf.join(managedDir, 'managed-settings.json'), ...listDir(dropIns).sort().map((f) => pathOf.join(dropIns, f))],
    local: folder ? path.join(folder, '.claude', 'settings.local.json') : undefined,
    project: folder ? path.join(folder, '.claude', 'settings.json') : undefined,
    user: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'),
  };
}

function listJson(dir: string): string[] {
  try {
    return readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
}

/** A file's text, or undefined when it cannot be read (missing, a folder, no access). */
function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** The settings object in a file's text, or undefined when it is not a JSON object (malformed, empty, an array). */
export function parseSettings(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) {
    return undefined;
  }
  try {
    const v: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;
const EFFORT_RE = /^[a-z][a-z-]{0,19}$/;

const modeOf = (s: Record<string, unknown>): string | undefined => {
  const p = s.permissions;
  const m = p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>).defaultMode : undefined;
  return typeof m === 'string' && CLI_PERMISSION_MODES.includes(m) ? m : undefined;
};
const modelOf = (v: unknown): string | undefined => (typeof v === 'string' && MODEL_RE.test(v.trim()) ? v.trim() : undefined);
const effortOf = (v: unknown): string | undefined => (typeof v === 'string' && EFFORT_RE.test(v.trim().toLowerCase()) ? v.trim().toLowerCase() : undefined);

/**
 * The permission mode, model and effort a Claude Code chat in `files`' folder starts in when it is given no flag for
 * them, as Claude Code decides it: managed settings first, then the folder's settings.local.json, its settings.json, and
 * the user's settings.json. For the model and effort, the environment variable Claude Code reads (ANTHROPIC_MODEL,
 * CLAUDE_CODE_EFFORT_LEVEL) wins over every file. A file that is missing, unreadable or not a JSON object is skipped,
 * as is a value of the wrong kind (a mode Claude Code does not have, a model name that is not one): the next source
 * decides. Read-only, and for display: the chat passes none of them on.
 */
export function claudeDefaults(
  files: SettingsFiles,
  env: NodeJS.ProcessEnv = process.env,
  read: (file: string) => string | undefined = readText,
): ClaudeDefaults {
  // The managed drop-ins: the last in name order wins among them, and the managed file is the base they lay over.
  const managed = [...files.managed].reverse();
  const layers: { source: SettingsSource; file: string }[] = [
    ...managed.map((file) => ({ source: 'managed' as const, file })),
    ...(files.local ? [{ source: 'local' as const, file: files.local }] : []),
    ...(files.project ? [{ source: 'project' as const, file: files.project }] : []),
    { source: 'user', file: files.user },
  ];
  const read1 = layers.map((l) => ({ source: l.source, settings: parseSettings(read(l.file)) }));
  const first = (pick: (s: Record<string, unknown>) => string | undefined): FromSettings | undefined => {
    for (const l of read1) {
      const value = l.settings ? pick(l.settings) : undefined;
      if (value) {
        return { value, source: l.source };
      }
    }
    return undefined;
  };
  const envModel = modelOf(env.ANTHROPIC_MODEL);
  const envEffort = effortOf(env.CLAUDE_CODE_EFFORT_LEVEL);
  const out: ClaudeDefaults = {};
  const mode = first(modeOf);
  const model = envModel ? { value: envModel, source: 'env' as const } : first((s) => modelOf(s.model));
  const effort = envEffort ? { value: envEffort, source: 'env' as const } : first((s) => effortOf(s.effortLevel));
  if (mode) {
    out.mode = mode;
  }
  if (model) {
    out.model = model;
  }
  if (effort) {
    out.effort = effort;
  }
  return out;
}

/** Where each source is, as a picker's tooltip names it. */
export const SOURCE_NAMES: Record<SettingsSource, string> = {
  env: 'an environment variable',
  managed: 'managed settings',
  local: "the project's .claude/settings.local.json",
  project: "the project's .claude/settings.json",
  user: 'your ~/.claude/settings.json',
};
