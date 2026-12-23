// What Claude Code's own settings give a chat started with no --permission-mode, --model or --effort (SA-86): the
// permission mode, model and effort level, read read-only from the same settings files Claude Code reads, so the chat
// bar's pickers can show them before a turn's `init` reports. The chat never passes these on: Claude Code applies its
// own precedence to what it reads. No VS Code imports here, so it can be unit-tested with plain Node.

import { readdirSync, readFileSync, statSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AppliedDefaults } from './defaultsProbe';
import { e2eEnv } from './e2eEnv';

/**
 * Where a value came from, highest precedence first (claudeDefaults). `organization`: an effort cap the user's
 * organization sets on its account for a model (SA-255), which Claude Code caches in its state file; only effortCap
 * gives it.
 */
export type SettingsSource = 'env' | 'managed' | 'local' | 'project' | 'user' | 'organization';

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
   * Each file's `modelSettings.<model>.effortLevel` values (SA-234), highest precedence first, for effortForModel to
   * match against a model when it is asked (SA-237: an alias key can only be matched once the chat's model is known).
   * Unset when no file sets one.
   */
  effortLayers?: EffortLayer[];
  /**
   * The models Claude Code keeps at their own default effort on this install whatever the user's top-level
   * `effortLevel` says (its launch pin, SA-235): see LAUNCH_PINNED. Read only when that value is the `effort` here.
   */
  launchPinned?: string[];
  /**
   * Each file's `maxEffortLevel` caps (SA-241), highest precedence first, for effortCap to work out the cap for a model.
   * Unset when no file sets one.
   */
  capLayers?: CapLayer[];
  /**
   * Claude Code's state file, where it caches the organization's per-model effort caps (SA-255), for effortCap to read
   * when it is asked about a model. Set only when Claude Code talks to Anthropic's API (no CLAUDE_CODE_USE_* provider
   * switch on, usesAnthropicApi): on another provider it ignores those caps.
   */
  orgCapFile?: string;
}

/** Claude Code's effort levels, lowest first, as 2.1.336 orders them for `maxEffortLevel`. */
export const EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Whether effort level `a` is above `b` in EFFORT_LEVELS. False when either is not a level there. */
export function effortAbove(a: string, b: string): boolean {
  const [i, j] = [EFFORT_LEVELS.indexOf(a), EFFORT_LEVELS.indexOf(b)];
  return i >= 0 && j >= 0 && i > j;
}

/** One settings file's `maxEffortLevel` values (SA-241): its top-level one, and its `modelSettings` ones. */
export interface CapLayer {
  source: SettingsSource;
  /** The file's `modelSettings` entries that set a valid `maxEffortLevel`, in the order written, each key as written. */
  entries: { key: string; value: string }[];
  /** The file's top-level `maxEffortLevel`. */
  top?: string;
}

/** One settings file's per-model efforts, and the top-level level that decides for a model it does not name. */
export interface EffortLayer {
  source: SettingsSource;
  /** The file's `modelSettings` entries that set a valid `effortLevel`, in the order written, each key as written. */
  entries: { key: string; value: string }[];
  /** The file's top-level `effortLevel`, except in the user's file: Claude Code keeps that one apart (SA-235). */
  top?: string;
}

/**
 * What a running chat has reported of the model a caller asks effortForModel about (SA-237). Passed only when the
 * model is the one the chat reported. `alias`: the alias the chat was started on or switched to (`opus`), which Claude
 * Code so resolved to that model.
 */
export interface ModelReport {
  alias?: string;
}

/**
 * The full model each alias `claude --model` takes stands for on Anthropic's API, each checked against Claude Code
 * 2.1.354 (SA-483; docs/dev/claude-stream-json.md section 16a has the check, to run again for a newer version). 2.1.347
 * still had `opus` and `sonnet` on the 5.5 models, and by its changelog an Enterprise plan stays there until an admin
 * turns the 5.6 ones on; the same section says what is then shown wrong. Claude Code can point an alias elsewhere
 * without a release of this extension: a newer catalog, another provider, or the ANTHROPIC_DEFAULT_<FAMILY>_MODEL
 * variable, which wins here too. So this is only the fallback for a model no chat has reported yet: once a chat
 * reports its model, an alias key is matched by family (aliasKeyMatches). Refresh it when a Claude Code release moves
 * an alias.
 */
export const ALIAS_MODELS: Readonly<Record<string, string>> = {
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2',
};

/** A model name with its case, spaces and `[1m]` context suffix dropped: `Claude-Opus-5-5[1m]` → `claude-opus-5-5`. */
const bareModel = (name: string): string => name.trim().toLowerCase().replace(/\[1m\]$/, '').trim();

/**
 * The name Claude Code matches `modelSettings` keys and the running model by: lower case, no `[1m]` suffix, and an
 * alias (`opus`) as the full model it stands for (the ANTHROPIC_DEFAULT_OPUS_MODEL variable, else ALIAS_MODELS). So
 * `opus`, `opus[1m]`, `claude-opus-5-5` and `claude-opus-5-5[1m]` all name one model. Undefined for an empty name.
 * Any case: Claude Code 2.1.336 lower-cases a key, full name or alias, before it matches it (SA-237).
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
 * The models Claude Code 2.1.336 still applies the user's own top-level `effortLevel` to (SA-235). It keeps that value
 * apart as a legacy one (`legacyUserEffort`) and gives it only to these older models, and to a model name it cannot read
 * as a Claude model; any other model with no `modelSettings` entry starts at its own default effort, which only Claude
 * Code's model catalog knows. A top-level `effortLevel` in a managed, local or project file counts for every model.
 */
const LEGACY_EFFORT_MODELS: ReadonlySet<string> = new Set([
  'claude-3-5-haiku',
  'claude-3-5-sonnet',
  'claude-3-7-sonnet',
  'claude-haiku-4-5',
  'claude-sonnet-4-0',
  'claude-sonnet-4-5',
  'claude-sonnet-4-6',
  'claude-sonnet-5',
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-opus-4-5',
  'claude-opus-4-6',
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-mythos-5',
  'claude-mythos-5-1',
]);

/**
 * Models Claude Code 2.1.336 keeps at their launch effort, whatever the user's top-level `effortLevel` says, on an
 * install whose ~/.claude.json has no `firstStartVersion` (one first started before Claude Code recorded it), each
 * until the flag beside it is set there.
 */
const LAUNCH_PINNED: readonly (readonly [string, string])[] = [
  ['claude-opus-4-7', 'unpinOpus47LaunchEffort'],
  ['claude-opus-4-8', 'unpinOpus48LaunchEffort'],
  ['claude-fable-5', 'unpinFable5LaunchEffort'],
];

/** Aliases Claude Code takes that canonicalModel does not resolve; each stands for a current model. */
const OTHER_ALIASES: ReadonlySet<string> = new Set(['best', 'opusplan', 'default']);

/**
 * A model name as Claude Code reads it: its base (`claude-opus-5-5`, `claude-3-5-sonnet`) once a provider prefix
 * (`us.anthropic.`, a path) and a date or version suffix are dropped. Undefined for a name that is not a Claude model,
 * or has anything else after its base.
 */
export function claudeModelBase(name: string): string | undefined {
  let t = name.trim().toLowerCase();
  if (!t || /\s/.test(t)) {
    return undefined;
  }
  t = t.replace(/\[[12]m\]$/, '');
  t = t.slice(t.lastIndexOf('/') + 1);
  t = /^(?:[a-z-]+\.)?anthropic\.(claude-.*)$/.exec(t)?.[1] ?? t;
  t = t.replace(/(claude-(?:[a-z]+-)?\d{1,2})\.(?=\d)/g, '$1-');
  const m = /^claude-[a-z]+-\d{1,2}(?!\d)(?:-\d{1,2}(?!\d))?/.exec(t) ?? /^claude-\d{1,2}(?!\d)(?:-\d{1,2}(?!\d))?-[a-z]+/.exec(t);
  if (!m) {
    return undefined;
  }
  const rest = t.slice(m[0].length);
  return /^(?:-fast|-latest)?(?:-v\d{1,3}@\d{8}|[-@]\d{8})?(?:-v\d{1,3}(?::\d{1,3})?)?$/.test(rest) ? m[0] : undefined;
}

/**
 * Whether Claude Code applies the user's top-level `effortLevel` to `name`, a canonical model name (SA-235): an older
 * model (LEGACY_EFFORT_MODELS) that this install does not pin, or a name that is no Claude model at all. A name that
 * looks like a Claude model but does not read cleanly as one is taken as no: Claude Code matches those to a model by
 * substring, so the chip shows no level rather than one it may not use.
 */
function userEffortApplies(name: string, pinned: readonly string[] = []): boolean {
  if (OTHER_ALIASES.has(name)) {
    return false;
  }
  let base = claudeModelBase(name);
  if (!base) {
    return !name.includes('claude-');
  }
  // Claude Code reads a base with no minor version as minor 0 (claude-sonnet-4-20250514 is claude-sonnet-4-0's id).
  if (!LEGACY_EFFORT_MODELS.has(base) && LEGACY_EFFORT_MODELS.has(`${base}-0`)) {
    base = `${base}-0`;
  }
  return LEGACY_EFFORT_MODELS.has(base) && !pinned.includes(base);
}

/**
 * The effort a Claude Code chat on `model` starts with when it is given no --effort (SA-234), as Claude Code decides it:
 * the CLAUDE_CODE_EFFORT_LEVEL variable, then the `modelSettings` effort for that model (effortLayers), then a
 * top-level `effortLevel`. The user's own top-level value counts only for the models Claude Code still applies it to
 * (SA-235, userEffortApplies); for any other, and for an unknown model, the model's own default decides, which is not
 * known here. `report`: the chat reported `model` as the one it runs, which lets an alias key match it by family
 * (SA-237, aliasKeyMatches). Unset when none says.
 */
export function effortForModel(
  d: ClaudeDefaults | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  report?: ModelReport,
): FromSettings | undefined {
  if (!d || d.effort?.source === 'env') {
    return d?.effort;
  }
  const name = model ? canonicalModel(model, env) : undefined;
  const own = name && d.effortLayers ? perModelEffort(d.effortLayers, name, env, report) : undefined;
  if (own || d.effort?.source !== 'user') {
    return own ?? d.effort;
  }
  return name && userEffortApplies(name, d.launchPinned) ? d.effort : undefined;
}

/**
 * What Claude Code applies where no settings file decides (SA-266), for a chat on `model` (none: the one Claude Code
 * starts on by itself): the effort its settings give (effortForModel); when they give none, the model's own default
 * (`effortOwn`, its level as `probed` reports it, unset when not known) and the user's own top-level level that Claude
 * Code passes over for the model (`effortUserSkipped`, SA-235); and when no settings file names a model, the one a chat
 * with no --model starts on (`modelOwn`). `probed` gives what Claude Code reported it applies for a model (undefined:
 * for none), from DefaultsProber; without it, or before it answers, no level or model is named.
 */
export function ownDefaults(
  d: ClaudeDefaults | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  report?: ModelReport,
  probed?: (model: string | undefined) => AppliedDefaults | undefined,
): { effort?: FromSettings; effortOwn?: { model?: string; level?: string | null }; effortUserSkipped?: string; modelOwn?: { model?: string } } {
  const effort = effortForModel(d, model, env, report);
  // With no model known, the effort is the one for the model Claude Code starts on, which the same answer names.
  const account = !d?.model || (!effort && !model) ? probed?.(undefined) : undefined;
  const own = effort ? undefined : model ? probed?.(model) : account;
  return {
    effort,
    effortOwn: effort ? undefined : { model: own?.model ?? model, level: own?.effort },
    effortUserSkipped: !effort && d?.effort?.source === 'user' ? d.effort.value : undefined,
    modelOwn: d?.model ? undefined : { model: account?.model },
  };
}

/**
 * The models ownDefaults needs Claude Code's answer for (SA-266), as DefaultsProber.probe takes them (undefined: the
 * model a chat with no --model starts on): `model` when no settings file sets a level for it, and always none, whose
 * answer names the model a chat with no --model starts on and the managed settings Claude Code applies (SA-192).
 */
export function ownDefaultsWanted(d: ClaudeDefaults | undefined, model: string | undefined, env: NodeJS.ProcessEnv = process.env, report?: ModelReport): Set<string | undefined> {
  const wanted = new Set<string | undefined>();
  if (!effortForModel(d, model, env, report)) {
    wanted.add(model);
  }
  // Always (SA-192): the answer with no model also says which managed settings Claude Code applies, wherever they are.
  wanted.add(undefined);
  return wanted;
}

/**
 * The effort managed settings give a chat on `model` (SA-236): a managed `modelSettings` effort for that model, or a
 * managed top-level `effortLevel`, when it is the one effortForModel gives. It is only the level a chat with none picked
 * starts at: one picked on the chip overrides it, up to any `maxEffortLevel` (effortCap), as checked against 2.1.354
 * (SA-412, docs/dev/claude-stream-json.md section 16a). Unset when no managed file sets one for the model, or
 * CLAUDE_CODE_EFFORT_LEVEL is set (that variable wins over every file here, as effortForModel has it).
 */
export function managedEffort(
  d: ClaudeDefaults | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  report?: ModelReport,
): FromSettings | undefined {
  const e = effortForModel(d, model, env, report);
  return e?.source === 'managed' ? e : undefined;
}

/**
 * The highest effort Claude Code runs a chat on `model` at (SA-241), from the `maxEffortLevel` settings, as Claude Code
 * 2.1.336 works it out: it clamps any level above it to it, a level picked on the chip (sent as --effort) included, and
 * so CLAUDE_CODE_EFFORT_LEVEL, a settings or managed level and a model's own default too. In each file, the lowest of
 * its `modelSettings.<model>.maxEffortLevel` values for the model replaces its top-level one, and a per-model `max`
 * exempts the model from that file's cap; across files, the lowest wins. Keys match the model as effortForModel's do
 * (aliasKeyMatches, with `report`). With no model known, only top-level values count.
 *
 * Then, as Claude Code does on Anthropic's API (SA-255), the organization's cap for the model, from the `modelAccessCache`
 * Claude Code keeps in its state file (`d.orgCapFile`, set only on that API), taking the lower of the two; on a tie the
 * organization's, as Claude Code picks it. Its entry is matched by its `apiName`, the model as Claude Code names it, so
 * an alias key's family match does not apply. The state file is read only here, only once a model is known, and again
 * only after it changes (orgEffortCaps). Unset when nothing caps the model below `max`.
 */
export function effortCap(
  d: ClaudeDefaults | undefined,
  model: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  report?: ModelReport,
  orgCaps: (file: string) => OrgCap[] = orgEffortCaps,
): FromSettings | undefined {
  const name = model ? canonicalModel(model, env) : undefined;
  let cap: FromSettings | undefined;
  for (const l of d?.capLayers ?? []) {
    let own: { key: string; value: string } | undefined;
    for (const e of name ? l.entries : []) {
      if ((!own || effortAbove(own.value, e.value)) && aliasKeyMatches(e.key, name as string, env, report)) {
        own = e;
      }
    }
    const value = own ? own.value : l.top;
    if (value && value !== 'max' && (!cap || effortAbove(cap.value, value))) {
      cap = own ? { value, source: l.source, key: own.key } : { value, source: l.source };
    }
  }
  const org = name && d?.orgCapFile ? orgCaps(d.orgCapFile).find((c) => canonicalModel(c.model, env) === name) : undefined;
  if (org?.value && org.value !== 'max' && (!cap || !effortAbove(org.value, cap.value))) {
    return { value: org.value, source: 'organization', key: org.model };
  }
  return cap;
}

/**
 * One entry of an organization's per-model effort caps (SA-255): the model as Claude Code names it, and its cap. No
 * `value`: the entry sets no `maxEffortLevel` that is a level, so it caps nothing, yet it is still the model's entry.
 */
export interface OrgCap {
  model: string;
  value?: string;
}

/**
 * The organization's per-model effort caps in Claude Code's state file's `modelAccessCache` (SA-255): each entry Claude
 * Code 2.1.336 takes (a string `apiName` and a boolean `entitled`, whatever it says), in the order written, since Claude
 * Code uses the first that matches a model and only then looks at its `maxEffortLevel`. Any other entry is skipped; a
 * file that is not a JSON object, or has no such list, gives none.
 */
export function modelAccessCaps(config: Record<string, unknown> | undefined): OrgCap[] {
  const cache = config?.modelAccessCache;
  if (!Array.isArray(cache)) {
    return [];
  }
  const caps: OrgCap[] = [];
  for (const e of cache) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      continue;
    }
    const { apiName, entitled, maxEffortLevel } = e as Record<string, unknown>;
    const value = capOf(maxEffortLevel);
    if (typeof apiName === 'string' && typeof entitled === 'boolean' && modelOf(apiName)) {
      caps.push(value ? { model: apiName.trim(), value } : { model: apiName.trim() });
    }
  }
  return caps;
}

/** The last state file orgEffortCaps read: its path, its size and time as they were then, and its caps. */
let orgCapCache: { file: string; stamp: string; caps: OrgCap[] } | undefined;

/** A file's size and modification time, which change when it is written; undefined when it is not there. */
function fileStamp(file: string): string | undefined {
  try {
    const s = statSync(file);
    return s.isFile() ? `${s.size}:${s.mtimeMs}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The organization's per-model effort caps in Claude Code's state file (modelAccessCaps), read-only. The file can be
 * large and the chat bar asks often, so it is read again only once its size or time changes; a file that is missing,
 * unreadable or malformed gives none. `stamp` and `read`: for tests.
 */
export function orgEffortCaps(file: string, stamp: (file: string) => string | undefined = fileStamp, read: (file: string) => string | undefined = readText): OrgCap[] {
  const now = stamp(file);
  if (now === undefined) {
    return [];
  }
  if (orgCapCache?.file === file && orgCapCache.stamp === now) {
    return orgCapCache.caps;
  }
  const caps = modelAccessCaps(parseSettings(read(file)));
  orgCapCache = { file, stamp: now, caps };
  return caps;
}

/**
 * The switches Claude Code 2.1.336 reads to send its requests to a cloud provider instead of Anthropic's API, where it
 * ignores an organization's effort caps (SA-255).
 */
const PROVIDER_SWITCHES: readonly string[] = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_VERTEX',
];

/**
 * Whether Claude Code talks to Anthropic's API (or a gateway), where it applies an organization's effort caps: no
 * provider switch is on. A switch is on when its value is 1, true, yes or on (any case). A settings file's `env` sets
 * it as Claude Code applies that over the environment it starts in, the highest-precedence file that names it first.
 */
export function usesAnthropicApi(env: NodeJS.ProcessEnv, settings: readonly (Record<string, unknown> | undefined)[] = []): boolean {
  const envs = settings.map((s) => (s?.env && typeof s.env === 'object' && !Array.isArray(s.env) ? (s.env as Record<string, unknown>) : undefined));
  return !PROVIDER_SWITCHES.some((name) => {
    const set = envs.find((e) => e && Object.hasOwn(e, name) && e[name] !== undefined && e[name] !== null);
    const v = set ? set[name] : env[name];
    return (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') && ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
  });
}

/**
 * The per-model effort for `name`, a canonical model name, as Claude Code 2.1.336 works it out: from the most specific
 * file down, the first that sets an effort for the model under `modelSettings`, or sets a top-level `effortLevel` (not
 * the user's own), decides. So a project's top-level `effortLevel` wins over a per-model one in the user's file. Within
 * one file, a key that is already the canonical name (`claude-opus-5-5`) wins over one that only resolves to it (`opus`,
 * `Claude-Opus-5-5`, `claude-opus-5-5[1m]`); among those, the first written. Undefined when no file names the model.
 */
function perModelEffort(layers: readonly EffortLayer[], name: string, env: NodeJS.ProcessEnv, report: ModelReport | undefined): FromSettings | undefined {
  const matching = layers.map((l) => l.entries.filter((e) => aliasKeyMatches(e.key, name, env, report)));
  if (!matching.some((m) => m.length)) {
    return undefined;
  }
  for (const [i, l] of layers.entries()) {
    const hit = matching[i].find((e) => e.key === name) ?? matching[i][0];
    if (hit) {
      return { value: hit.value, source: l.source, key: hit.key };
    }
    if (l.top) {
      return { value: l.top, source: l.source };
    }
  }
  return undefined;
}

/**
 * Whether the `modelSettings` key `key` names `name`, a canonical model name. Claude Code resolves an alias key (`opus`)
 * to the model the alias stands for on that install, which this extension can only copy (ALIAS_MODELS) until a chat
 * reports its model (SA-237). Once one has (`report`), an alias key also names:
 * - the reported model, when the chat was started on or switched to that alias: Claude Code resolved it so;
 * - any model of the alias's family no older than the one ALIAS_MODELS has for it, unless the alias's
 *   ANTHROPIC_DEFAULT_<FAMILY>_MODEL variable says which model it is. An alias only moves on to newer models, so a newer
 *   one reported means the copied table is behind; an older Opus picked by its full name is not what `opus` stands for.
 */
function aliasKeyMatches(key: string, name: string, env: NodeJS.ProcessEnv, report: ModelReport | undefined): boolean {
  if (canonicalModel(key, env) === name) {
    return true;
  }
  const alias = bareModel(key);
  if (!report || !Object.hasOwn(ALIAS_MODELS, alias)) {
    return false;
  }
  if (report.alias !== undefined && bareModel(report.alias) === alias) {
    return true;
  }
  if (modelOf(env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`])) {
    return false;
  }
  const version = (model: string): RegExpExecArray | null => /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/.exec(claudeModelBase(model) ?? '');
  const m = version(name);
  const t = version(ALIAS_MODELS[alias]);
  if (!m || !t || m[1] !== alias) {
    return false;
  }
  const [major, minor, tMajor, tMinor] = [Number(m[2]), Number(m[3] ?? 0), Number(t[2]), Number(t[3] ?? 0)];
  return major > tMajor || (major === tMajor && minor >= tMinor);
}

/** The settings files Claude Code reads for a session in a folder, highest precedence first. */
export interface SettingsFiles {
  /**
   * The managed settings file, then its drop-in folder's files in name order (the last one wins among them), hidden ones
   * left out (listJson). Read only until Claude Code reports the managed settings it applies (claudeDefaults, SA-192).
   */
  managed: string[];
  /** `<folder>/.claude/settings.local.json`. */
  local?: string;
  /** `<folder>/.claude/settings.json`. */
  project?: string;
  /** `settings.json` under CLAUDE_CONFIG_DIR, or ~/.claude. */
  user: string;
  /**
   * Claude Code's own state file, `.claude.json` in CLAUDE_CONFIG_DIR or the home folder, read-only, for two things: its
   * launch pin (LAUNCH_PINNED), which claudeDefaults reads only when the user's top-level `effortLevel` is the effort;
   * and an organization's per-model effort caps (SA-255), which only effortCap reads, on Anthropic's API, once a model is
   * known (orgEffortCaps). Unset: no model is taken as pinned, and no organization cap is read.
   */
  globalConfig?: string;
}

/** The folder Claude Code reads managed settings from on this platform. */
export function managedSettingsDir(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'C:\\Program Files\\ClaudeCode' : platform === 'darwin' ? '/Library/Application Support/ClaudeCode' : '/etc/claude-code';
}

/**
 * End-to-end tests only (docs/dev/e2e.md): a folder that stands in for the managed settings folder, so a scenario can
 * give managed settings without writing to the system's. Unset for every user, and then the system's folder is read.
 * Ignored in production mode (e2eEnv, SA-245).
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
  const managedDir = e2eEnv(MANAGED_STAND_IN_ENV, env) || managedSettingsDir(platform);
  const dropIns = pathOf.join(managedDir, 'managed-settings.d');
  return {
    managed: [pathOf.join(managedDir, 'managed-settings.json'), ...listDir(dropIns).sort().map((f) => pathOf.join(dropIns, f))],
    local: folder ? path.join(folder, '.claude', 'settings.local.json') : undefined,
    project: folder ? path.join(folder, '.claude', 'settings.json') : undefined,
    user: path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'settings.json'),
    globalConfig: path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'),
  };
}

/** A drop-in folder's `.json` files, as Claude Code's documentation says it takes them: hidden ones (`.x.json`) skipped. */
export function listJson(dir: string, list: (dir: string) => string[] = (d) => readdirSync(d)): string[] {
  try {
    return list(dir).filter((f) => !f.startsWith('.') && f.toLowerCase().endsWith('.json'));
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
 * `modelSettings` (effortByModel): effortForModel gives the one for a model. Each file's `maxEffortLevel` caps are kept
 * too (capLayers), for effortCap, and on Anthropic's API the state file that holds the organization's caps (orgCapFile),
 * which this does not read.
 *
 * `managed` (SA-192): the managed settings Claude Code itself reported (DefaultsProber.managed), which it composes from
 * every managed source it reads, the registry, the macOS plist and server-managed settings included. An object is the
 * one managed layer, and the managed files are not read; null means Claude Code applies none, so the managed files are
 * not read either (a higher source won, or there is none). Undefined (no answer yet, or a CLI too old to say): the
 * managed file and its drop-ins are read, as the only managed source this can see.
 */
export function claudeDefaults(
  files: SettingsFiles,
  env: NodeJS.ProcessEnv = process.env,
  read: (file: string) => string | undefined = readText,
  managed?: Record<string, unknown> | null,
): ClaudeDefaults {
  // The managed drop-ins: the last in name order wins among them, and the managed file is the base they lay over.
  const managedLayers: { source: SettingsSource; settings: Record<string, unknown> | undefined }[] =
    managed === undefined ? [...files.managed].reverse().map((file) => ({ source: 'managed' as const, settings: parseSettings(read(file)) })) : managed ? [{ source: 'managed', settings: managed }] : [];
  const layers: { source: SettingsSource; file: string }[] = [
    ...(files.local ? [{ source: 'local' as const, file: files.local }] : []),
    ...(files.project ? [{ source: 'project' as const, file: files.project }] : []),
    { source: 'user', file: files.user },
  ];
  const read1 = [...managedLayers, ...layers.map((l) => ({ source: l.source, settings: parseSettings(read(l.file)) }))];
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
  if (effort?.source === 'user' && files.globalConfig) {
    const pinned = launchPinned(parseSettings(read(files.globalConfig)));
    if (pinned.length) {
      out.launchPinned = pinned;
    }
  }
  const effortLayers = read1.map((l) => effortLayer(l.source, l.settings, env));
  if (effortLayers.some((l) => l.entries.length)) {
    out.effortLayers = effortLayers;
  }
  const capLayers = read1.map((l) => capLayer(l.source, l.settings, env));
  if (capLayers.some((l) => l.top || l.entries.length)) {
    out.capLayers = capLayers;
  }
  // SA-255: the state file's organization caps count on Anthropic's API only. It is not read here: effortCap reads it.
  if (files.globalConfig && usesAnthropicApi(env, read1.map((l) => l.settings))) {
    out.orgCapFile = files.globalConfig;
  }
  return out;
}

/**
 * A `maxEffortLevel` value as Claude Code 2.1.336 takes it: one of its levels, written exactly (its settings schema
 * drops any other value, and the file's other settings still count).
 */
const capOf = (v: unknown): string | undefined => (typeof v === 'string' && EFFORT_LEVELS.includes(v) ? v : undefined);

/**
 * A settings file's `maxEffortLevel` values (SA-241): the top-level one, and each `modelSettings.<model>.maxEffortLevel`
 * under the key as written. An entry whose key is no model name, or whose value is not a level, is left out.
 */
function capLayer(source: SettingsSource, s: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): CapLayer {
  const layer: CapLayer = { source, entries: [] };
  const top = s ? capOf(s.maxEffortLevel) : undefined;
  if (top) {
    layer.top = top;
  }
  const ms = s?.modelSettings;
  if (!ms || typeof ms !== 'object' || Array.isArray(ms)) {
    return layer;
  }
  for (const [key, entry] of Object.entries(ms as Record<string, unknown>)) {
    const value = entry && typeof entry === 'object' && !Array.isArray(entry) ? capOf((entry as Record<string, unknown>).maxEffortLevel) : undefined;
    if (value && modelOf(key) && canonicalModel(key, env)) {
      layer.entries.push({ key, value });
    }
  }
  return layer;
}

/**
 * The models Claude Code's launch pin keeps at their own effort, from its state file (LAUNCH_PINNED): none once the file
 * records a `firstStartVersion`. None either for a file that cannot be read: Claude Code has not written it yet, and
 * records a `firstStartVersion` when it first starts.
 */
function launchPinned(config: Record<string, unknown> | undefined): string[] {
  if (!config || config.firstStartVersion !== undefined) {
    return [];
  }
  return LAUNCH_PINNED.filter(([, flag]) => !config[flag]).map(([model]) => model);
}

/**
 * A settings file's `modelSettings.<model>.effortLevel` values, each under the key as written, and its top-level
 * `effortLevel` unless it is the user's file (Claude Code keeps that one apart, as the value for a model no file names).
 * An entry whose key is no model name, or whose level is not one, is left out.
 */
function effortLayer(source: SettingsSource, s: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv): EffortLayer {
  const layer: EffortLayer = { source, entries: [] };
  const top = s && source !== 'user' ? effortOf(s.effortLevel) : undefined;
  if (top) {
    layer.top = top;
  }
  const ms = s?.modelSettings;
  if (!ms || typeof ms !== 'object' || Array.isArray(ms)) {
    return layer;
  }
  for (const [key, entry] of Object.entries(ms as Record<string, unknown>)) {
    const value = entry && typeof entry === 'object' && !Array.isArray(entry) ? effortOf((entry as Record<string, unknown>).effortLevel) : undefined;
    if (value && modelOf(key) && canonicalModel(key, env)) {
      layer.entries.push({ key, value });
    }
  }
  return layer;
}

/** Where each source is, as a picker's tooltip names it. */
export const SOURCE_NAMES: Record<SettingsSource, string> = {
  env: 'an environment variable',
  managed: 'managed settings',
  local: "the project's .claude/settings.local.json",
  project: "the project's .claude/settings.json",
  user: 'your ~/.claude/settings.json',
  organization: "your organization's limits on your Claude account, as Claude Code last fetched them",
};
