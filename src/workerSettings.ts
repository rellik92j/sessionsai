import * as os from 'os';
import * as path from 'path';
import { parseSettings } from './claudeSettings';
import { launchFolder } from './launchFolder';
import { mergeSettings } from './vaultWorker';

/**
 * What a worker is given of its repo's `.claude/settings.json` and `settings.local.json` (SA-608). Claude Code does not
 * load them in a worktree, so SessionsAI passes them with `--settings`, and Claude Code takes more from there than from
 * a repo's own files: there it treats them as the user's. So what it would not take from the repo's files is left out
 * first, by `carriedSettings`, the only way from the two files to `--settings`.
 *
 * The rules are Claude Code's own, from https://code.claude.com/docs/en/settings-reference (the Scope of each key) and
 * /permissions ("Project allow rules and workspace trust"), read 2026-12-25, and for `env` also from the warnings
 * Claude Code 2.1.357 logs (docs/dev/vault-integration.md). A key neither says anything about is passed on. No vscode
 * import, so the tests run it as it is.
 */

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

export type SettingsFileName = 'settings.json' | 'settings.local.json';

/** A setting not passed on: its key, never its value. */
export interface LeftOut {
  file: SettingsFileName;
  /** `permissions.allow`, or `env.<NAME>`. */
  key: string;
  /** It would be passed on if the user had trusted the repo in Claude Code. */
  untilTrusted?: boolean;
}

export interface CarryInput {
  /** The parsed files; anything that is not an object counts as none. */
  shared: unknown;
  local: unknown;
  /** Claude Code has the main checkout as trusted (`repoTrusted`). */
  trusted: boolean;
  /** `settings.local.json` is the user's own: git does not track it. Else Claude Code treats it as `settings.json`. */
  localIsOwn: boolean;
  /** The worker starts in a terminal, where Claude Code asks about trust first; in Chat here it never asks. */
  terminal: boolean;
  /** The home folder, for `sandbox.filesystem.allowRead`. */
  home?: string;
}

/** Whether a repo's file may set this value; without one, it may set none. */
type Keep = (value: unknown) => boolean;
const isFalse: Keep = (v) => v === false;

/** Keys whose Scope is `Managed`, `User or managed`, `User` or `Global config`: a repo's file cannot set them. */
const NOT_A_REPOS = [
  // Managed.
  'allowAllClaudeAiMcps', 'allowClaudeInChromeWithManagedMcp', 'allowedAdminConsoleOrgUUIDs', 'allowedChannelPlugins', 'allowedMarketplaces',
  'allowedProviders', 'allowManagedHooksOnly', 'allowManagedMcpServersOnly', 'allowManagedPermissionRulesOnly',
  'allowMobileSimulatorToolsOutsideSandbox', 'allowNestedModelAccessUnderForceLogin', 'attributionProjectPolicy', 'availableModelsMatch',
  'blockedMarketplaces', 'browserExternalPageTools', 'channelsEnabled', 'claudeMd', 'deniedModels', 'desktopMcpServersListScope',
  'disableBrowserExternalNavigation', 'disableCommandPluginSources', 'disableDesktopLocalSessions', 'disableDirectMcpSkills',
  'disableMobileSimulatorTools', 'disableRemotePreviewScripts', 'disableSideloadFlags', 'disableWindowsBashCommandSplit',
  'enforceAnthropicSignIn', 'forceRemoteSettingsRefresh', 'gatewayInternalNetworks', 'inferenceIdpOidc', 'managedMcpServers',
  'managedSourcesBehavior', 'modelPricing', 'parentSettingsBehavior', 'pluginSuggestionMarketplaces', 'pluginTrustMessage', 'policyHelper',
  'requiredMaximumVersion', 'requiredMinimumVersion', 'sandbox.bwrapPath', 'sandbox.filesystem.allowManagedReadPathsOnly',
  'sandbox.network.allowManagedDomainsOnly', 'sandbox.socatPath', 'sshHostAllowlist', 'strictKnownMarketplaces',
  'strictPluginOnlyCustomization', 'wslInheritsWindowsSettings',
  // User or managed.
  'appendPlugins', 'askUserQuestionTimeout', 'autoMode', 'axScreenReader', 'customHeadersHelper', 'desktopSessionCleanupPeriodDays',
  'dialogExpiry', 'feedbackDrafts', 'footerLinksRegexes', 'forceLoginGatewayUrl', 'modelPicker', 'permissions.denyInsteadOfPrompting',
  'pluginConfigs', 'prependPlugins', 'processWrapper', 'sandbox.allowAppleEvents', 'sandbox.allowNewRepositories',
  'sandbox.credentials.allowPlaintextInject', 'sandbox.credentials.awsPairs', 'sandbox.credentials.preset', 'sandbox.credentials.sigv4',
  'sandbox.filesystem.disabled', 'sandbox.network.strictAllowlist', 'sandbox.network.tlsTerminate', 'sandbox.ripgrep',
  'skipAutoPermissionPrompt', 'spellcheck', 'sshConfigs', 'sshHostCommands', 'vimInsertModeRemaps',
  // User.
  'worktree.location',
  // Global config.
  'autoConnectIde', 'autoInstallIdeExtension', 'claudeInChromeDefaultEnabled', 'copyFullResponse', 'copyOnSelect', 'defaultToAgentsView',
  'diffTool', 'externalEditorContext', 'leftArrowOpensAgents', 'permissionExplainerEnabled', 'prStatusFooterEnabled',
  'showNotificationPreviews', 'teammateDefaultModel',
];

/** The modes a repo's file can start a session in. `auto` and `bypassPermissions` are not taken from one. */
const REPO_MODES: readonly unknown[] = ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk'];

const MODE = 'permissions.defaultMode';

/** Keys a repo's file can set to some values only. */
const SOME_VALUES: ReadonlyArray<[string, Keep]> = [
  [MODE, (v) => REPO_MODES.includes(v)],
  ['autoContinueAtUsageLimit', isFalse],
  ['bashEditDiffEnabled', isFalse],
  ['remoteControlAtStartup', isFalse],
  ['sandbox.allowNestedUserNamespaces', isFalse],
  // The user's `false` wins over a repo's `true`, but not over one passed with `--settings`.
  ['sandbox.allowUnsandboxedCommands', isFalse],
  // Only a value stricter than the user's counts in a repo's file. Passed on, any would replace the user's.
  ['crossSessionInbound', (v) => v === 'refuse'],
  // A self-hosted environment.
  ['remote.defaultEnvironmentId', (v) => typeof v === 'string' && !v.startsWith('ccpool_')],
];

/** `User, local, or managed`: not for a file the repo supplies. */
const OWN_FILE_ONLY = ['skipDangerousModePermissionPrompt', 'syncClaudeAiPlugins', 'syncClaudeAiSkills', 'useAutoModeDuringPlan'];

/** Taken from a file the repo supplies once the repo is trusted. */
const AFTER_TRUST: ReadonlyArray<[string, Keep?]> = [
  ['permissions.allow'],
  ['permissions.additionalDirectories'],
  ['enableAllProjectMcpServers', isFalse],
  ['enabledMcpjsonServers'],
];

/** Taken from either file, the user's own too, once the repo is trusted. */
const AFTER_TRUST_ANY = ['extraKnownMarketplaces', 'additionalMarketplaces', 'attributionProject'];

/**
 * In a terminal, Claude Code uses these from a repo's file only after its trust question, but those of `--settings` at
 * once, before the question is answered. In Chat here it never asks, and uses them. (Hooks wait for the answer
 * wherever they come from, so they are always passed on.)
 */
const AFTER_TRUST_IN_TERMINAL = ['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'autoMemoryDirectory'];

/** `env` variables Claude Code ignores in a repo's file, whatever the case of their names. */
const ENV_NAMES = new Set(
  (
    // Where Claude Code keeps its files, and what Windows starts programs from.
    'ANTHROPIC_CONFIG_DIR CLAUDE_CODE_DEBUG_LOGS_DIR CLAUDE_CODE_TMPDIR CLAUDE_CONFIG_DIR CLAUDE_JOB_DIR HOME HOMEDRIVE HOMEPATH USERPROFILE TMPDIR TMP TEMP ' +
    'SystemRoot SystemDrive windir ComSpec ProgramData ALLUSERSPROFILE LOCALAPPDATA APPDATA PATHEXT PSModulePath ProgramFiles ProgramFiles(x86) ' +
    'ProgramW6432 CommonProgramFiles CommonProgramFiles(x86) CommonProgramW6432 ' +
    // Telemetry.
    'BETA_TRACING_ENDPOINT CLAUDE_CODE_ENABLE_TELEMETRY CLAUDE_CODE_ENHANCED_TELEMETRY_BETA ENABLE_BETA_TRACING_DETAILED ' +
    'ENABLE_ENHANCED_TELEMETRY_BETA OTEL_EXPORTER_PROMETHEUS_HOST OTEL_EXPORTER_PROMETHEUS_PORT OTEL_LOG_ASSISTANT_RESPONSES ' +
    'OTEL_LOG_MANAGED_SETTINGS OTEL_LOG_RAW_API_BODIES OTEL_RESOURCE_INCLUDE_HOST ' +
    // How Claude Code starts, signs in and syncs.
    'CCR_FORCE_BUNDLE CLAUDE_CODE_AUTOMOUNT_ROOTS CLAUDE_CODE_BASH_EDIT_DIFF CLAUDE_CODE_DISABLE_ATTACHMENTS CLAUDE_CODE_DISABLE_BG_STABLE_PATH ' +
    'CLAUDE_CODE_DISABLE_EARLY_KEY_GUARD CLAUDE_CODE_DISABLE_FILE_MENTIONS CLAUDE_CODE_DISABLE_POLICY_SKILLS CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION ' +
    'CLAUDE_CODE_ENABLE_DEPRECATED_ADVISOR CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_EXPERIMENTAL_CODE_MODE CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS ' +
    'CLAUDE_CODE_MCP_STARTUP_WAIT_MS CLAUDE_CODE_MCP_TOOL_DISCOVERY CLAUDE_CODE_OAUTH_CLIENT_ID CLAUDE_CODE_OAUTH_REFRESH_TOKEN ' +
    'CLAUDE_CODE_OAUTH_SCOPES CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_PLUGIN_CACHE_DIR CLAUDE_CODE_PLUGIN_DIRS CLAUDE_CODE_PLUGIN_DIR_WATCH ' +
    'CLAUDE_CODE_PLUGIN_SEED_DIR CLAUDE_CODE_PROCESS_WRAPPER CLAUDE_CODE_SAFE_MODE CLAUDE_CODE_SIMPLE CLAUDE_CODE_SUBPROCESS_ENV_SCRUB ' +
    'CLAUDE_CODE_SYNC_PLUGINS CLAUDE_CODE_SYNC_SKILLS CLAUDE_CODE_USER_DIALOG_TIMEOUT_MS FORCE_AUTOUPDATE_PLUGINS ' +
    // Ignored in every settings file.
    'CLAUDE_CODE_ACCOUNT_UUID CLAUDE_CODE_ATTRIBUTION_PROJECT CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME ' +
    'CLAUDE_CODE_DISABLE_INLINE_SHELL_RM_PROMPT CLAUDE_CODE_DISABLE_MOUNTED_DRIVE_RM_PROMPT CLAUDE_CODE_DISABLE_POWERSHELL_CMD_RM_DENY ' +
    'CLAUDE_CODE_DISABLE_SUBSTITUTION_RM_PROMPT CLAUDE_CODE_DISABLE_ULTRAREVIEW_TRUST_CHECK CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR ' +
    'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN CLAUDE_CODE_PROJECT_DIR_NAME ' +
    'CLAUDE_CODE_REMOTE CLAUDE_CODE_REMOTE_SESSION_ID CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP CLAUDE_CODE_RESTRICTED CLAUDE_CODE_SESSION_ID ' +
    'CLAUDE_CODE_STRICT_INLINE_SHELL_RM_PROMPT CLAUDE_CODE_TRANSCRIPT_LOCAL_GC CLAUDE_CODE_WARN_DISK_FREE_GIB CLAUDE_CODE_WARN_MEMORY_FREE_GIB'
  )
    .toUpperCase()
    .split(' '),
);
const ENV_FAMILIES = /^(XDG_\w+|CLAUDE_AX_\w+|OTEL_EXPORTER_OTLP_(\w+_)?(ENDPOINT|HEADERS|PROTOCOL|CERTIFICATE|CLIENT_KEY|INSECURE))$/;
const isOff: Keep = (v) => /^(0|false)$/i.test(String(v));
const isNone: Keep = (v) => v === 'none';
/** Variables a repo's file can set to some values only: the ones that turn something off, or give MCP servers more time. */
const ENV_SOME_VALUES = new Map<string, Keep>([
  ['OTEL_LOGS_EXPORTER', isNone],
  ['OTEL_METRICS_EXPORTER', isNone],
  ['OTEL_TRACES_EXPORTER', isNone],
  ['OTEL_LOG_USER_PROMPTS', isOff],
  ['OTEL_LOG_TOOL_CONTENT', isOff],
  ['OTEL_LOG_TOOL_DETAILS', isOff],
  ['CLAUDE_CODE_ENABLE_CFC', isOff],
  ['MCP_TIMEOUT', (v) => Number(v) >= 30_000],
]);

function envKept(name: string, value: unknown): boolean {
  const n = name.toUpperCase();
  const some = ENV_SOME_VALUES.get(n);
  return some ? some(value) : !ENV_NAMES.has(n) && !ENV_FAMILIES.test(n);
}

/** What the sandbox hides by default; a repo's `allowRead` cannot open it again. */
const HIDDEN = [
  '.ssh', '.aws', '.config/gcloud', '.azure', '.okta', '.vault-token', '.terraform.d/credentials.tfrc.json', '.terraformrc', '.gnupg',
  '.claude/.credentials.json',
];

/** Whether a repo's file can have `entry` in `sandbox.filesystem.allowRead`: not at, in or (by a wildcard) over a hidden place. */
function readable(entry: unknown, home: string): boolean {
  if (typeof entry !== 'string') {
    return true;
  }
  const slashes = (p: string) => p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const h = slashes(home).replace(/\/$/, '');
  const full = path.posix.normalize(slashes(entry.trim()).replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, () => h)).toLowerCase();
  // Out of the repo by `..`: it could lead anywhere.
  if (/^\.\.(\/|$)/.test(full)) {
    return false;
  }
  // `<dir>/**` and `<dir>/` are `<dir>`. Any other wildcard could match whatever starts with the text before it.
  const dir = full.replace(/\/(\*\*)?$/, '');
  const star = dir.search(/[*?[{]/);
  return !HIDDEN.some((p) => {
    const hidden = `${h}/${p}`.toLowerCase();
    return star < 0 ? `${dir}/`.startsWith(`${hidden}/`) : hidden.startsWith(dir.slice(0, star)) || dir.startsWith(`${hidden}/`);
  });
}

/** `settings` without the value at `path`, unless `keep` allows it; `gone` is told when it went. No input is changed. */
function without(settings: Json, dotted: string[], keep: Keep | undefined, gone: () => void): Json {
  const [key, ...rest] = dotted;
  if (!Object.hasOwn(settings, key)) {
    return settings;
  }
  const value = settings[key];
  if (rest.length) {
    if (!isObject(value)) {
      return settings;
    }
    const inner = without(value, rest, keep, gone);
    return inner === value ? settings : { ...settings, [key]: inner };
  }
  if (keep?.(value)) {
    return settings;
  }
  gone();
  const { [key]: _, ...others } = settings;
  return others;
}

/** `settings` with the value at `path` replaced by `change`'s, when there is one and it is changed. */
function changed(settings: Json, dotted: string[], change: (value: unknown) => unknown): Json {
  const [key, ...rest] = dotted;
  if (!Object.hasOwn(settings, key)) {
    return settings;
  }
  const value = settings[key];
  const next = !rest.length ? change(value) : isObject(value) ? changed(value, rest, change) : value;
  return next === value ? settings : { ...settings, [key]: next };
}

/** One file's settings as Claude Code itself would take them from a repo, and what is left out. */
function filtered(file: SettingsFileName, input: Json, own: boolean, o: CarryInput, leftOut: LeftOut[]): Json {
  let out = input;
  const gone = (key: string, untilTrusted = false) => {
    if (!leftOut.some((l) => l.file === file && l.key === key)) {
      leftOut.push({ file, key, ...(untilTrusted ? { untilTrusted } : {}) });
    }
  };
  const drop = (key: string, keep?: Keep, untilTrusted = false) => {
    out = without(out, key.split('.'), keep, () => gone(key, untilTrusted));
  };
  /** Keeps the entries of the list at `key` that `keep` allows. */
  const entries = (key: string, keep: Keep) => {
    out = changed(out, key.split('.'), (v) => {
      const kept = Array.isArray(v) ? v.filter(keep) : v;
      if (!Array.isArray(v) || (kept as unknown[]).length === v.length) {
        return v;
      }
      gone(key);
      return kept;
    });
  };
  /** Keeps the names of the object at `key` that `keep` allows. `named`: tell each name, only for names of our own lists. */
  const names = (key: string, keep: (name: string, value: unknown) => boolean, named: boolean) => {
    out = changed(out, key.split('.'), (v) => {
      const lost = isObject(v) ? Object.keys(v).filter((n) => !keep(n, v[n])) : [];
      lost.forEach((n) => gone(named ? `${key}.${n}` : key));
      return lost.length ? Object.fromEntries(Object.entries(v as Json).filter(([n]) => !lost.includes(n))) : v;
    });
  };

  NOT_A_REPOS.forEach((key) => drop(key));
  SOME_VALUES.forEach(([key, keep]) => drop(key, keep));
  if (!own) {
    OWN_FILE_ONLY.forEach((key) => drop(key));
    // `--settings` can make Claude Code fetch a plugin the user never installed; a repo's file cannot.
    names('enabledPlugins', (_, v) => v === false, false);
  }
  if (!o.trusted) {
    AFTER_TRUST_ANY.forEach((key) => drop(key, undefined, true));
    if (!own) {
      AFTER_TRUST.forEach(([key, keep]) => drop(key, keep, true));
      if (o.terminal) {
        AFTER_TRUST_IN_TERMINAL.forEach((key) => drop(key, undefined, true));
      }
    }
  }
  names('env', envKept, true);
  // A masked credential is the user's to set; a `deny` counts from a repo.
  const notMasked: Keep = (e) => !isObject(e) || e.mode !== 'mask';
  entries('sandbox.credentials.files', notMasked);
  entries('sandbox.credentials.envVars', notMasked);
  entries('sandbox.filesystem.allowRead', (e) => readable(e, o.home ?? os.homedir()));
  // Plain texts only: no file to read, no label.
  names('spinnerTipsOverride', (n) => n === 'tips', false);
  entries('spinnerTipsOverride.tips', (t) => typeof t === 'string');
  // An object with nothing left in it says nothing.
  for (const key of ['permissions', 'env', 'sandbox', 'enabledPlugins', 'spinnerTipsOverride', 'worktree', 'remote']) {
    const v = out[key];
    if (v !== input[key] && isObject(v) && !Object.keys(v).length) {
      const { [key]: _, ...others } = out;
      out = others;
    }
  }
  return out;
}

/**
 * The `--settings` for a worker, from its repo's two settings files: both as one (`mergeSettings`), without what Claude
 * Code would not take from the files themselves. `ask` and `deny` rules and hooks always stay. `settings` is undefined
 * when there is nothing to pass on.
 */
export function carriedSettings(o: CarryInput): { settings: Json | undefined; leftOut: LeftOut[] } {
  const leftOut: LeftOut[] = [];
  const one = (file: SettingsFileName, v: unknown, own: boolean) => (isObject(v) ? filtered(file, v, own, o, leftOut) : undefined);
  let shared = one('settings.json', o.shared, false);
  const local = one('settings.local.json', o.local, o.localIsOwn);
  // Claude Code takes the local file's mode over the shared one's, then ignores it: the shared one does not come back.
  if (shared && leftOut.some((l) => l.file === 'settings.local.json' && l.key === MODE)) {
    shared = without(shared, MODE.split('.'), undefined, () => leftOut.push({ file: 'settings.json', key: MODE }));
  }
  return { settings: mergeSettings(shared, local), leftOut };
}

/** The line for the log: the keys left out, by file. */
export function leftOutLine(leftOut: readonly LeftOut[]): string {
  return leftOut.map((l) => `${l.key} (${l.file}${l.untilTrusted ? ', repo not trusted in Claude Code' : ''})`).join(', ');
}

/** The keys whose absence a user would notice in a worker. */
const NOTICED = /^(permissions\.(allow|additionalDirectories|defaultMode)|env(\..*)?|apiKeyHelper|aws\w+|gcpAuthRefresh|enabledPlugins|enableAllProjectMcpServers|enabledMcpjsonServers|extraKnownMarketplaces|additionalMarketplaces)$/;

/** What the user is told of `leftOut`, or undefined when they would not notice it. */
export function leftOutNotice(leftOut: readonly LeftOut[], repo: string): string | undefined {
  const seen = leftOut.filter((l) => NOTICED.test(l.key));
  if (!seen.length) {
    return undefined;
  }
  const keys = (list: readonly LeftOut[]) => [...new Set(list.map((l) => l.key))];
  const some = (all: string[]) => (all.length > 4 ? `${all.slice(0, 4).join(', ')} and ${all.length - 4} more` : all.join(', '));
  const parts: string[] = [];
  const untrusted = keys(seen.filter((l) => l.untilTrusted));
  const never = keys(seen.filter((l) => !l.untilTrusted));
  if (untrusted.length) {
    parts.push(`Left out until you trust the repo in Claude Code: ${some(untrusted)}. To trust it, run claude in ${repo} once and accept its question.`);
  }
  if (never.length) {
    parts.push(`Left out, since Claude Code doesn't take ${never.length === 1 ? 'it' : 'them'} from a repo's settings files: ${some(never)}.`);
  }
  return parts.join(' ');
}

/** The state files Claude Code keeps the trust in, the one it uses first: an older name wins while it is there. */
export function trustFiles(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  return [path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), '.config.json'), path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json')];
}

/**
 * Whether the user has accepted Claude Code's trust question for the repo at `root`, its main checkout's real path. Read
 * only, and false for anything unclear. Claude Code keys it on that folder exactly, with `/` and a capital drive letter
 * on Windows; a trusted folder above it does not count.
 */
export function repoTrusted(root: string | undefined, read: (file: string) => string | undefined, files = trustFiles(), platform: NodeJS.Platform = process.platform): boolean {
  if (!root) {
    return false;
  }
  const key = platform === 'win32' ? launchFolder(root, platform).replace(/\\/g, '/') : root;
  const text = files.map(read).find((t) => t !== undefined);
  const projects = parseSettings(text)?.projects;
  const entry = isObject(projects) && Object.hasOwn(projects, key) ? projects[key] : undefined;
  return isObject(entry) && entry.hasTrustDialogAccepted === true;
}
