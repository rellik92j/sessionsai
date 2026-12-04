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

/**
 * A value from the settings, and the file (or environment variable) it came from. `key`: for an effort from
 * `modelSettings`, the model name it is set under there, as the file writes it.
 */
export interface FromSettings {
  value: string;
  source: SettingsSource;
  key?: string;
}

/** What Claude Code's settings give a chat started with none of the three flags. Unset: nothing says. */
export interface ClaudeDefaults {
  /** `permissions.defaultMode`, as a --permission-mode value. Unset: Claude Code's own default, `default`. */
  mode?: FromSettings;
  /** `model`, or the ANTHROPIC_MODEL environment variable, which wins over it. */
  model?: FromSettings;
  /** `effortLevel`, or the CLAUDE_CODE_EFFORT_LEVEL environment variable, which wins over it. */
  effort?: FromSettings;
  /**
   * The effort for each model some file sets one for under `modelSettings.<model>.effortLevel` (SA-234), by the model's
   * canonical name (canonicalModel), after Claude Code's precedence: see effortForModel. Unset when no file sets one.
   */
  effortByModel?: Record<string, FromSettings>;
}

/**
 * The full model each alias `claude --model` takes stands for, as Claude Code 2.1.336's own model catalog gives it for
 * Anthropic's API. Only a fallback: the ANTHROPIC_DEFAULT_<FAMILY>_MODEL variable wins, and a running chat's report of
 * the model it resolved wins over both (aliasResolvesTo).
 */
export const ALIAS_MODELS: Readonly<Record<string, string>> = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

/** A model name with its case, spaces and `[1m]` context suffix dropped: `Claude-Opus-5-5[1m]` → `claude-opus-5-5`. */
const bareModel = (name: string): string => name.trim().toLowerCase().replace(/\[1m\]$/, '').trim();

/**
 * The name Claude Code matches `modelSettings` keys and the running model by: lower case, no `[1m]` suffix, and an
 * alias (`opus`) as the full model it stands for (the ANTHROPIC_DEFAULT_OPUS_MODEL variable, else ALIAS_MODELS). So
 * `opus`, `opus[1m]`, `claude-opus-5-5` and `claude-opus-5-5[1m]` all name one model. Undefined for an empty name.
 */
export function canonicalModel(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const bare = bareModel(name);
  if (!bare) {
    return undefined;
  }
  if (!Object.hasOwn(ALIAS_MODELS, bare)) {
    return bare;
  }
  const fromEnv = modelOf(env[`ANTHROPIC_DEFAULT_${bare.toUpperCase()}_MODEL`]);
  const full = fromEnv ? bareModel(fromEnv) : ALIAS_MODELS[bare];
  return Object.hasOwn(ALIAS_MODELS, full) ? ALIAS_MODELS[full] : full;
}

/**
 * Whether `alias` (`opus`, `sonnet[1m]`) is an alias and `model` a full model of its family (`claude-opus-5-5`): what a
 * chat started or switched to the alias reports it resolved to, which beats ALIAS_MODELS once Claude Code moves on.
 */
export function aliasResolvesTo(alias: string, model: string): boolean {
  const a = bareModel(alias);
  const m = bareModel(model);
  return Object.hasOwn(ALIAS_MODELS, a) && !Object.hasOwn(ALIAS_MODELS, m) && new RegExp(`(^|[-./])${a}([-.@:]|$)`).test(m);
}

/**
 * The effort a Claude Code chat on `model` starts with when it is given no --effort (SA-234), as Claude Code decides it:
 * the CLAUDE_CODE_EFFORT_LEVEL variable, then the `modelSettings` effort for that model (effortByModel), then the
 * top-level `effortLevel`. Unset when none says, or `model` is unknown and no top-level value is set.
 */
export function effortForModel(d: ClaudeDefaults | undefined, model: string | undefined, env: NodeJS.ProcessEnv = process.env): FromSettings | undefined {
  if (!d || d.effort?.source === 'env') {
    return d?.effort;
  }
  const name = model ? canonicalModel(model, env) : undefined;
  return (name && d.effortByModel && Object.hasOwn(d.effortByModel, name) ? d.effortByModel[name] : undefined) ?? d.effort;
}

/**
 * The effort managed settings fix for a chat on `model` (SA-236): a managed `modelSettings` effort for that model, or a
 * managed top-level `effortLevel`, when it is the one effortForModel gives. Claude Code's documentation says managed
 * settings apply above every other level, the flag settings a Chat here pick is sent as included, so a level picked on
 * the chip does not override it. Unset when no managed file sets one for the model, or CLAUDE_CODE_EFFORT_LEVEL is set
 * (that variable wins over every file here, as effortForModel has it).
 */
export function managedEffort(d: ClaudeDefaults | undefined, model: string | undefined, env: NodeJS.ProcessEnv = process.env): FromSettings | undefined {
  const e = effortForModel(d, model, env);
  return e?.source === 'managed' ? e : undefined;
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
 * End-to-end tests only (docs/dev/e2e.md): a folder that stands in for the managed settings folder, so a scenario can
 * give managed settings without writing to the system's. Unset for every user, and then the system's folder is read.
 */
export const MANAGED_STAND_IN_ENV = 'SESSIONSAI_E2E_MANAGED_SETTINGS';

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
  const managedDir = env[MANAGED_STAND_IN_ENV] || managedSettingsDir(platform);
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
 * decides. Read-only, and for display: the chat passes none of them on. The effort also depends on the model, through
 * `modelSettings` (effortByModel): effortForModel gives the one for a model.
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
  const byModel = effortsByModel(read1, env);
  if (byModel) {
    out.effortByModel = byModel;
  }
  return out;
}

/**
 * Each file's `modelSettings.<model>.effortLevel` values, by canonical model name. Within one file, a key that is
 * already the canonical name (`claude-opus-5-5`) wins over one that only resolves to it (`opus`, `claude-opus-5-5[1m]`);
 * among those, the first written.
 */
function modelEfforts(s: Record<string, unknown>, env: NodeJS.ProcessEnv): Map<string, { value: string; key: string }> {
  const out = new Map<string, { value: string; key: string }>();
  const ms = s.modelSettings;
  if (!ms || typeof ms !== 'object' || Array.isArray(ms)) {
    return out;
  }
  for (const [key, entry] of Object.entries(ms as Record<string, unknown>)) {
    const value = entry && typeof entry === 'object' && !Array.isArray(entry) ? effortOf((entry as Record<string, unknown>).effortLevel) : undefined;
    const name = value && modelOf(key) ? canonicalModel(key, env) : undefined;
    if (value && name && (key === name || !out.has(name))) {
      out.set(name, { value, key });
    }
  }
  return out;
}

/**
 * The effort for each model some file sets one for under `modelSettings`, as Claude Code 2.1.336 works it out: from the
 * most specific source down, the first file that sets an effort for the model under `modelSettings`, or sets a top-level
 * `effortLevel`, decides. So a project's top-level `effortLevel` wins over a per-model one in the user's file, and the
 * user's own top-level value only counts for a model none of its files names. Undefined when no file names a model.
 */
function effortsByModel(
  layers: { source: SettingsSource; settings: Record<string, unknown> | undefined }[],
  env: NodeJS.ProcessEnv,
): Record<string, FromSettings> | undefined {
  const perLayer = layers.map((l) => (l.settings ? modelEfforts(l.settings, env) : new Map<string, { value: string; key: string }>()));
  const names = new Set(perLayer.flatMap((m) => [...m.keys()]));
  if (!names.size) {
    return undefined;
  }
  const out: Record<string, FromSettings> = {};
  for (const name of names) {
    for (const [i, l] of layers.entries()) {
      const own = perLayer[i].get(name);
      if (own) {
        out[name] = { value: own.value, source: l.source, key: own.key };
        break;
      }
      // Not the user's top-level effortLevel: Claude Code keeps it apart, as the value for a model no file names.
      const top = l.settings && l.source !== 'user' ? effortOf(l.settings.effortLevel) : undefined;
      if (top) {
        out[name] = { value: top, source: l.source };
        break;
      }
    }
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
