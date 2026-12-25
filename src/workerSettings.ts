import { readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { parseSettings } from './claudeSettings';
import { launchFolder } from './launchFolder';
import { mergeSettings } from './vaultWorker';

/**
 * What a worker is given of its repo's `.claude/settings.json` and `settings.local.json` (SA-608). Claude Code does not
 * load them in a worktree, so SessionsAI passes them with `--settings`, and Claude Code takes more from there than from
 * a repo's own files: there it treats them as the user's. So what it would not take from the repo's files is left out
 * first, by `carriedSettings`, the only way from the two files to `--settings`. It filters each file, puts them together,
 * and then checks the very JSON it passes against the same rules, whatever the filter and the merge did (`overreach`).
 *
 * The rules are Claude Code's own, from https://code.claude.com/docs/en/settings-reference (the Scope of each key) and
 * /permissions ("Project allow rules and workspace trust"), read 2026-12-25, and for `env` also from the warnings
 * Claude Code 2.1.357 logs (docs/dev/vault-integration.md). A top-level key, or one anywhere in `permissions` or
 * `sandbox`, is passed on only when it is in the lists here: Claude Code has keys the reference leaves out, some of them
 * not a repo's to set. No vscode import, so the tests run it as it is.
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
  /** It is passed on as a plain block instead. */
  asBlock?: boolean;
  /** It is in none of the lists below, so whether a repo's file may set it is not known. */
  unknown?: boolean;
}

export interface Carried {
  /** What to pass with `--settings`; undefined for nothing. */
  settings: Json | undefined;
  leftOut: LeftOut[];
  /** The keys the last check stopped, when it did: then `settings` has only `ask` and `deny` rules and hooks. */
  stopped?: string[];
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
  /** Claude Code's config folder when it is not `~/.claude`, for the same: CLAUDE_CONFIG_DIR. */
  configDir?: string;
}

/** Whether a repo's file may set this value; without one, it may set none. */
type Keep = (value: unknown) => boolean;
const isFalse: Keep = (v) => v === false;

/**
 * Keys a repo's file can set as it likes: the reference gives them the Scope `Any file`. The ones it can set only in part
 * are in the lists further down. `$schema` is for editors. Add a key only from the reference: Claude Code's `get_settings`
 * shows any made-up key of a repo's file too, so it can tell that a key is ignored, not that a repo may set it.
 */
const A_REPOS = [
  '$schema', 'advisorModel', 'agent', 'agentPushNotifEnabled', 'allowedHttpHookUrls', 'allowedMcpServers', 'alwaysThinkingEnabled',
  'attribution', 'autoCompactEnabled', 'autoCompactWindow', 'autoMemoryEnabled', 'autoScrollEnabled', 'autoUpdatesChannel',
  'availableModels', 'awaySummaryEnabled', 'bashOutputMaxChars', 'claudeMdExcludes', 'cleanupPeriodDays', 'companyAnnouncements',
  'defaultShell', 'deniedMcpServers', 'disableAgentView', 'disableAllHooks', 'disableArtifact', 'disableAutoMode', 'disableBundledSkills',
  'disableClaudeAiConnectors', 'disableDeepLinkRegistration', 'disabledMcpjsonServers', 'disableRemoteControl',
  'disableSkillShellExecution', 'disableWorkflows', 'editorMode', 'effortLevel', 'emojiCompletionEnabled', 'enableArtifact',
  'enabledPlugins', 'enableWorkflows', 'enforceAvailableModels', 'fallbackModel', 'fastModePerSessionOptIn',
  'feedbackSurveyRate', 'fileCheckpointingEnabled', 'fileSuggestion', 'forceLoginOrgUUID', 'hooks', 'httpHookAllowedEnvVars',
  'idleCompaction', 'includeCoAuthoredBy', 'includeGitInstructions', 'inputNeededNotifEnabled', 'isolatePeerMachines',
  'keybindingFlavor', 'language', 'maxEffortLevel', 'maxProseWidth', 'minimumVersion', 'model', 'modelOverrides', 'modelSettings',
  'outputStyle', 'permissions', 'permissions.ask', 'permissions.blockReadsOutsideWorkingDirectories',
  'permissions.blockWritesOutsideWorkingDirectories', 'permissions.deny', 'permissions.disableAutoMode',
  'permissions.disableBypassPermissionsMode', 'plansDirectory', 'precomputeCompactionEnabled', 'preferredNotifChannel',
  'prefersReducedMotion', 'promptCacheTtl', 'promptSuggestionEnabled', 'prUrlTemplate', 'remote', 'respectGitignore',
  'respondToBashCommands', 'sandbox', 'sandbox.autoAllowBashIfSandboxed', 'sandbox.credentials', 'sandbox.credentials.envVars',
  'sandbox.credentials.envVars.mode', 'sandbox.credentials.envVars.name', 'sandbox.credentials.files', 'sandbox.credentials.files.mode',
  'sandbox.credentials.files.path', 'sandbox.enabled', 'sandbox.enableWeakerNestedSandbox', 'sandbox.enableWeakerNetworkIsolation',
  'sandbox.excludedCommands', 'sandbox.failIfUnavailable', 'sandbox.filesystem', 'sandbox.filesystem.allowRead',
  'sandbox.filesystem.allowWrite', 'sandbox.filesystem.ask', 'sandbox.filesystem.denyRead', 'sandbox.filesystem.denyWrite',
  'sandbox.ignoreViolations', 'sandbox.network', 'sandbox.network.allowAllUnixSockets', 'sandbox.network.allowedDomains',
  'sandbox.network.allowLocalBinding', 'sandbox.network.allowMachLookup', 'sandbox.network.allowUnixSockets',
  'sandbox.network.deniedDomains', 'sandbox.network.httpProxyPort', 'sandbox.network.socksProxyPort', 'showClearContextOnPlanAccept',
  'showThinkingSummaries', 'showTurnDuration', 'skillListingBudgetFraction', 'skillListingMaxDescChars', 'skillOverrides',
  'skipWebFetchPreflight', 'spinnerTipsEnabled', 'spinnerTipsOverride', 'spinnerVerbs', 'statusLine', 'subagentPromptCacheTtl',
  'switchModelsOnFlag', 'syntaxHighlightingDisabled', 'taskOutputMaxChars', 'teammateMode', 'terminalProgressBarEnabled',
  'terminalTitleFromRename', 'theme', 'timeFormat', 'timeZone', 'tui', 'ultracode', 'verbose', 'viewMode', 'voice', 'voiceEnabled',
  'wheelScrollAccelerationEnabled', 'workflowKeywordTriggerEnabled', 'workflowSizeGuideline', 'worktree',
];

/**
 * Keys whose Scope is `Managed`, `User or managed`, `User` or `Global config`: a repo's file cannot set them. A key in no
 * list is left out as well; the ones here are logged as not a repo's rather than as not known.
 */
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
  // Not in the reference. Ignored in a repo's file and taken from `--settings` (run).
  'sandbox.windows.backend',
  // Global config.
  'autoConnectIde', 'autoInstallIdeExtension', 'claudeInChromeDefaultEnabled', 'copyFullResponse', 'copyOnSelect', 'defaultToAgentsView',
  'diffTool', 'externalEditorContext', 'leftArrowOpensAgents', 'permissionExplainerEnabled', 'prStatusFooterEnabled',
  'showNotificationPreviews', 'teammateDefaultModel',
];

/**
 * `sandbox.filesystem.deny`, which the reference doesn't have. Claude Code reads each entry as a `denyRead` and a `denyWrite`
 * one, from a repo's file as from `--settings` (run), and it can only take away. `access: 'write'` makes it `denyWrite` alone.
 */
const DENY = 'sandbox.filesystem.deny';
const BLOCKS = [DENY, `${DENY}.path`, `${DENY}.access`];
/**
 * An entry of it that is passed on. One Claude Code refuses, or no list at all, makes it drop everything in `--settings` (run).
 * It takes the strings of a list inside the list; that is left out here.
 */
const isDenyEntry: Keep = (e) => typeof e === 'string' || (isObject(e) && typeof e.path === 'string');

/** The modes a repo's file can start a session in. `auto` and `bypassPermissions` are not taken from one. */
const REPO_MODES: readonly unknown[] = ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk'];

const MODE = 'permissions.defaultMode';

/** Keys a repo's file can set to some values only. */
const SOME_VALUES: ReadonlyArray<[string, Keep]> = [
  [MODE, (v) => REPO_MODES.includes(v)],
  ['autoContinueAtUsageLimit', isFalse],
  ['bashEditDiffEnabled', isFalse],
  ['remoteControlAtStartup', isFalse],
  // Chat here turns it on from `--settings` only, whatever the reference says of its Scope, and it costs more (run).
  ['fastMode', isFalse],
  ['sandbox.allowNestedUserNamespaces', isFalse],
  // The user's `false` wins over a repo's `true`, but not over one passed with `--settings`.
  ['sandbox.allowUnsandboxedCommands', isFalse],
  // Only a value stricter than the user's counts in a repo's file. Passed on, any would replace the user's.
  ['crossSessionInbound', (v) => v === 'refuse'],
  // A self-hosted environment.
  ['remote.defaultEnvironmentId', (v) => typeof v === 'string' && !v.startsWith('ccpool_')],
  // `gateway` counts as unset in a repo's file.
  ['forceLoginMethod', (v) => v === 'claudeai' || v === 'console'],
];

/** `User, local, or managed`: not for a file the repo supplies. The last is not in the reference (run). */
const OWN_FILE_ONLY = ['skipDangerousModePermissionPrompt', 'syncClaudeAiPlugins', 'syncClaudeAiSkills', 'useAutoModeDuringPlan', 'skipWorkflowUsageWarning'];

/** Taken from a file the repo supplies once the repo is trusted. */
const AFTER_TRUST: ReadonlyArray<[string, Keep?]> = [
  ['permissions.allow'],
  ['permissions.additionalDirectories'],
  ['enableAllProjectMcpServers', isFalse],
  ['enabledMcpjsonServers'],
];

/** Taken from either file, the user's own too, once the repo is trusted. */
const MARKETPLACES = 'extraKnownMarketplaces';
const AFTER_TRUST_ANY = [MARKETPLACES, 'attributionProject'];
/** Claude Code's other name for `MARKETPLACES`, ignored in a file that has both. */
const MARKETPLACES_ALIAS = 'additionalMarketplaces';

/**
 * In a terminal, Claude Code uses these from a repo's file only after its trust question, but those of `--settings` at
 * once, before the question is answered. In Chat here it never asks, and uses them. (Hooks wait for the answer
 * wherever they come from, so they are always passed on.)
 */
const AFTER_TRUST_IN_TERMINAL = ['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'proxyAuthHelper', 'autoMemoryDirectory'];

/** Every key a repo's file can set, at least in part. */
const KNOWN: ReadonlySet<string> = new Set([
  ...A_REPOS,
  ...BLOCKS,
  ...SOME_VALUES.map(([key]) => key),
  ...OWN_FILE_ONLY,
  ...AFTER_TRUST.map(([key]) => key),
  ...AFTER_TRUST_ANY,
  ...AFTER_TRUST_IN_TERMINAL,
]);
/** Where the names inside are no keys, or what is inside always stays or is rewritten (`askAsDeny`). */
const AS_IT_IS = ['permissions.ask', 'permissions.deny', 'sandbox.ignoreViolations', 'sandbox.filesystem.ask'];

/**
 * `value`, at the dotted `at`, without the keys that are not in `KNOWN`: top-level ones, and those at any depth in
 * `permissions` and `sandbox`, in the entries of a list too. `gone` is told of each.
 */
function onlyKnown(value: unknown, at: string, gone: (key: string) => void): unknown {
  if ((at && !/^(permissions|sandbox)(\.|$)/.test(at)) || AS_IT_IS.includes(at)) {
    return value;
  }
  if (Array.isArray(value)) {
    // An entry with nothing left says nothing, and would be of the wrong type.
    return value.map((v: unknown) => [v, onlyKnown(v, at, gone)]).filter(([was, is]) => is === was || !isObject(is) || Object.keys(is).length).map(([, is]) => is);
  }
  if (!isObject(value)) {
    return value;
  }
  const kept = Object.entries(value).flatMap(([k, v]): Array<[string, unknown]> => {
    const key = at ? `${at}.${k}` : k;
    if (!KNOWN.has(key) && isObject(v) && !Object.keys(v).length && NOT_A_REPOS.some((n) => n.startsWith(`${key}.`))) {
      return []; // What was in it is left out and told already.
    }
    // A name with a dot in it is no path.
    if (k.includes('.') || !KNOWN.has(key)) {
      gone(key);
      return [];
    }
    return [[k, onlyKnown(v, key, gone)]];
  });
  return Object.fromEntries(kept);
}

/** A key as it can be logged: its name comes from the file, so it could hold anything. */
const loggable = (key: string) => (/^[\w$.@:/-]{1,80}$/.test(key) ? key : '(a key with an unusual name)');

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
    'CLAUDE_CODE_DISABLE_EARLY_KEY_GUARD CLAUDE_CODE_DISABLE_FILE_MENTIONS CLAUDE_CODE_DISABLE_POLICY_SKILLS CLAUDE_CODE_DISABLE_PROXY_SCHEME_REPAIR CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION ' +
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
  '.claude/.credentials.json', '.claude/remote',
];
/** The same in Claude Code's config folder, when CLAUDE_CONFIG_DIR puts it elsewhere. */
const HIDDEN_IN_CONFIG = ['.credentials.json', 'remote'];

/** Whether a repo's file can have `entry` in `sandbox.filesystem.allowRead`: not at, in or (by a wildcard) over a hidden place. */
function readable(entry: unknown, home: string, configDir: string | undefined): boolean {
  if (typeof entry !== 'string') {
    return true;
  }
  const slashes = (p: string) => p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const folder = (p: string) => path.posix.normalize(slashes(p)).replace(/\/$/, '');
  const h = folder(home);
  const full = path.posix.normalize(slashes(entry.trim()).replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, () => h)).toLowerCase();
  // Out of the repo by `..`: it could lead anywhere.
  if (/^\.\.(\/|$)/.test(full)) {
    return false;
  }
  // `<dir>/**` and `<dir>/` are `<dir>`. Any other wildcard could match whatever starts with the text before it.
  const dir = full.replace(/\/(\*\*)?$/, '');
  const star = dir.search(/[*?[{]/);
  const all = [...HIDDEN.map((p) => `${h}/${p}`), ...(configDir ? HIDDEN_IN_CONFIG.map((p) => `${folder(configDir)}/${p}`) : [])];
  return !all.some((p) => {
    const hidden = p.toLowerCase();
    return star < 0 ? `${dir}/`.startsWith(`${hidden}/`) : hidden.startsWith(dir.slice(0, star)) || dir.startsWith(`${hidden}/`);
  });
}

/**
 * The headers of an inline plugin entry that sign in. Claude Code drops those that route a request or name the client from
 * a repo's file, by a list its docs give only examples of, so only these are passed on.
 */
const SIGN_IN_HEADERS = /^(authorization|x-api-key|private-token|job-token|deploy-token|x-jfrog-art-api)$/i;

/**
 * A marketplace of a repo's file with what Claude Code takes from there only: no `headersHelper` anywhere, since it runs
 * one from a repo's file without the environment variables that look like credentials but one from `--settings` with
 * them, and in inline plugin entries only headers that sign in.
 */
function plainMarketplace(value: unknown, gone: (what: string) => void, inPlugins = false): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => plainMarketplace(v, gone, inPlugins));
  }
  if (!isObject(value)) {
    return value;
  }
  const kept = Object.entries(value).flatMap(([k, v]): Array<[string, unknown]> => {
    if (k === 'headersHelper') {
      gone(k);
      return [];
    }
    if (k === 'headers' && inPlugins) {
      const headers = Object.entries(isObject(v) ? v : {}).filter(([n]) => SIGN_IN_HEADERS.test(n));
      if (!isObject(v) || headers.length < Object.keys(v).length) {
        gone(k);
      }
      return headers.length ? [[k, Object.fromEntries(headers)]] : [];
    }
    return [[k, plainMarketplace(v, gone, inPlugins || k === 'plugins')]];
  });
  return Object.fromEntries(kept);
}

/**
 * The sandbox's `filesystem` with its `ask` entries as `denyRead` and `denyWrite` ones. Approving an entry of
 * `--settings` also lets commands write there, which one of a repo's file does not, and nothing in the entry can say so.
 * A block gives no more, and is what an entry is in Chat here anyway, where Claude Code cannot ask.
 */
function askAsDeny(fs: unknown): unknown {
  if (!isObject(fs) || !Object.hasOwn(fs, 'ask')) {
    return fs;
  }
  const { ask, ...others } = fs;
  const read: string[] = [];
  const write: string[] = [];
  for (const e of Array.isArray(ask) ? (ask as unknown[]) : []) {
    const at = isObject(e) ? e.path : e;
    if (typeof at === 'string') {
      write.push(at);
      if (!isObject(e) || e.access !== 'write') {
        read.push(at);
      }
    }
  }
  const joined = (key: string, more: string[]) => (more.length ? { [key]: [...(Array.isArray(others[key]) ? (others[key] as unknown[]) : []), ...more] } : {});
  return { ...others, ...joined('denyRead', read), ...joined('denyWrite', write) };
}

/** A key JSON can hold as any other, but that sets an object's prototype when it is assigned. No setting has the name. */
const PROTO = '__proto__';

/** `value`, copied, without a `__proto__` at any depth; `gone` is told of each. */
function withoutProto(value: unknown, gone: () => void): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => withoutProto(v, gone));
  }
  if (!isObject(value)) {
    return value;
  }
  if (Object.hasOwn(value, PROTO)) {
    gone();
  }
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== PROTO).map(([k, v]) => [k, withoutProto(v, gone)]));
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
  const gone = (key: string, untilTrusted = false, asBlock = false) => {
    if (!leftOut.some((l) => l.file === file && l.key === key && !l.unknown)) {
      leftOut.push({ file, key, ...(untilTrusted ? { untilTrusted } : {}), ...(asBlock ? { asBlock } : {}) });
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
  // A masked credential is the user's to set; a `deny` counts from a repo.
  const notMasked: Keep = (e) => !isObject(e) || e.mode !== 'mask';
  entries('sandbox.credentials.files', notMasked);
  entries('sandbox.credentials.envVars', notMasked);
  // Before `onlyKnown`, which takes an entry with nothing left out without a word.
  drop(DENY, Array.isArray);
  entries(DENY, isDenyEntry);
  const unknown = new Set<string>();
  const plain = onlyKnown(out, '', (key) => unknown.add(loggable(key))) as Json;
  out = isDeepStrictEqual(plain, out) ? out : plain;
  leftOut.push(...[...unknown].map((key) => ({ file, key, unknown: true })));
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
  out = changed(out, [MARKETPLACES], (all) => {
    let lost = false;
    const told = (what: string) => {
      lost = true;
      gone(`${MARKETPLACES}.${what}`);
    };
    const kept = isObject(all) ? Object.fromEntries(Object.entries(all).map(([n, m]) => [n, plainMarketplace(m, told)])) : plainMarketplace(all, told);
    return lost ? kept : all;
  });
  out = changed(out, ['sandbox', 'filesystem'], (v) => {
    const next = askAsDeny(v);
    if (next !== v) {
      gone('sandbox.filesystem.ask', false, true);
    }
    return next;
  });
  entries('sandbox.filesystem.allowRead', (e) => readable(e, o.home ?? os.homedir(), o.configDir ?? process.env.CLAUDE_CONFIG_DIR));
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

/** The value at the dotted `key`, or undefined. */
function at(settings: Json | undefined, key: string): unknown {
  return key.split('.').reduce<unknown>((v, k) => (isObject(v) && Object.hasOwn(v, k) ? v[k] : undefined), settings);
}

/**
 * The last check: the keys of `passed`, the JSON for `--settings`, that hold more than the rules above allow. It looks
 * only at the result, not at how it came about. `local` is what is passed on of `settings.local.json`, and `localMode`
 * the mode that file asks for.
 */
export function overreach(passed: Json, local: Json | undefined, localMode: unknown, o: CarryInput): string[] {
  const keys = new Set<string>();
  withoutProto(passed, () => keys.add(PROTO));
  const lost = (own: boolean) => {
    const out: LeftOut[] = [];
    filtered('settings.json', passed, own, o, out);
    return out.map((l) => l.key);
  };
  // What neither file can give.
  const never = lost(true);
  never.forEach((k) => keys.add(k));
  // What only the user's own file can give: it has to be that file's value, with nothing added.
  const own = o.localIsOwn ? local : undefined;
  for (const key of lost(false).filter((k) => !never.includes(k))) {
    const [value, theirs] = [at(passed, key), at(own, key)];
    const same =
      key === 'enabledPlugins' && isObject(value)
        ? Object.keys(value).every((n) => value[n] === false || (isObject(theirs) && Object.hasOwn(theirs, n) && isDeepStrictEqual(value[n], theirs[n])))
        : isDeepStrictEqual(value, theirs);
    if (!same) {
      keys.add(key);
    }
  }
  // A mode the local file cannot set still counts against the shared file's.
  if (localMode !== undefined && !REPO_MODES.includes(localMode) && at(passed, MODE) !== undefined) {
    keys.add(MODE);
  }
  return [...keys];
}

/** Only the `ask` and `deny` rules and the hooks of `files`: they take nothing from the user, whoever wrote them. */
function restrictions(files: Array<Json | undefined>): Json | undefined {
  const lists = (values: unknown[]) => values.flatMap((v) => (Array.isArray(v) ? (v as unknown[]) : []));
  const some = (key: string, list: unknown[]): Array<[string, unknown]> => (list.length ? [[key, list]] : []);
  const permissions = ['ask', 'deny'].flatMap((k) => some(k, lists(files.map((f) => at(f, `permissions.${k}`)))));
  // Hooks that a file turns off are not brought back by leaving that out.
  const all = files.some((f) => f?.disableAllHooks === true) ? [] : files.map((f) => f?.hooks).filter(isObject);
  const events = [...new Set(all.flatMap((h) => Object.keys(h)))];
  const hooks = events.flatMap((e) => some(e, lists(all.map((h) => (Object.hasOwn(h, e) ? h[e] : undefined)))));
  return permissions.length || hooks.length
    ? { ...(permissions.length ? { permissions: Object.fromEntries(permissions) } : {}), ...(hooks.length ? { hooks: Object.fromEntries(hooks) } : {}) }
    : undefined;
}

/**
 * The `--settings` for a worker, from its repo's two settings files: both as one (`mergeSettings`), without what Claude
 * Code would not take from the files themselves. `ask` and `deny` rules and hooks always stay. What is returned has been
 * through `overreach` as the JSON it is passed as; if that finds anything, only the rules and hooks are passed on.
 */
export function carriedSettings(o: CarryInput): Carried {
  const leftOut: LeftOut[] = [];
  const read = (file: SettingsFileName, v: unknown): Json | undefined => {
    let proto = false;
    const plain = isObject(v) ? (withoutProto(v, () => (proto = true)) as Json) : undefined;
    if (proto) {
      leftOut.push({ file, key: PROTO });
    }
    if (!plain || !Object.hasOwn(plain, MARKETPLACES_ALIAS)) {
      return plain;
    }
    // One name for the marketplaces, or both would end up in one JSON, where Claude Code ignores this one.
    const { [MARKETPLACES_ALIAS]: marketplaces, ...others } = plain;
    if (Object.hasOwn(others, MARKETPLACES)) {
      leftOut.push({ file, key: MARKETPLACES_ALIAS });
      return others;
    }
    return { ...others, [MARKETPLACES]: marketplaces };
  };
  const files = { shared: read('settings.json', o.shared), local: read('settings.local.json', o.local) };
  let shared = files.shared && filtered('settings.json', files.shared, false, o, leftOut);
  const local = files.local && filtered('settings.local.json', files.local, o.localIsOwn, o, leftOut);
  // Claude Code takes the local file's mode over the shared one's, then ignores it: the shared one does not come back.
  if (shared && leftOut.some((l) => l.file === 'settings.local.json' && l.key === MODE && !l.unknown)) {
    shared = without(shared, MODE.split('.'), undefined, () => leftOut.push({ file: 'settings.json', key: MODE }));
  }
  // A marketplace in both files is the local one whole, so that neither lends the other an address or a header.
  const theirs = isObject(local?.[MARKETPLACES]) ? local[MARKETPLACES] : {};
  shared &&= changed(shared, [MARKETPLACES], (v) => (isObject(v) && Object.keys(v).some((n) => Object.hasOwn(theirs, n)) ? Object.fromEntries(Object.entries(v).filter(([n]) => !Object.hasOwn(theirs, n))) : v));
  const asPassed = (v: Json | undefined) => v && (JSON.parse(JSON.stringify(v)) as Json);
  const passed = asPassed(mergeSettings(shared, local));
  const stopped = passed ? overreach(passed, asPassed(local), at(files.local, MODE), o) : [];
  return stopped.length ? { settings: restrictions([files.shared, files.local]), leftOut, stopped } : { settings: passed, leftOut };
}

/** The line for the log: the keys left out, by file. */
export function leftOutLine(leftOut: readonly LeftOut[]): string {
  return leftOut.map((l) => `${l.key} (${l.file}${l.untilTrusted ? ', repo not trusted in Claude Code' : ''}${l.asBlock ? ', passed on as a block' : ''}${l.unknown ? ', not known to SessionsAI' : ''})`).join(', ');
}

/** The keys whose absence a user would notice in a worker. */
const NOTICED = /^(permissions\.(allow|additionalDirectories|defaultMode)|env(\..*)?|apiKeyHelper|aws\w+|gcpAuthRefresh|proxyAuthHelper|enabledPlugins|enableAllProjectMcpServers|enabledMcpjsonServers|extraKnownMarketplaces|additionalMarketplaces)$/;

/** What the user is told of `leftOut`, or undefined when they would not notice it. */
export function leftOutNotice({ leftOut, stopped }: Pick<Carried, 'leftOut' | 'stopped'>, repo: string): string | undefined {
  if (stopped) {
    return `Only the ask and deny rules and hooks of the settings in ${repo} were passed on: a last check of the rest found more than Claude Code would take from a repo's settings files. The SessionsAI output channel names the keys.`;
  }
  const seen = leftOut.filter((l) => !l.unknown && NOTICED.test(l.key));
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

/** The text of `file`; undefined when there is none, null when there is one that cannot be read. */
export function readIfThere(file: string): string | undefined | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return code === 'ENOENT' || code === 'ENOTDIR' ? undefined : null;
  }
}

/**
 * Whether the user has accepted Claude Code's trust question for the repo at `root`, its main checkout's real path. Read
 * only, and false for anything unclear, such as a state file that is there but cannot be read (`read` gives null). Claude Code keys it on that folder exactly, with `/` and a capital drive letter
 * on Windows; a trusted folder above it does not count.
 */
export function repoTrusted(root: string | undefined, read: (file: string) => string | undefined | null = readIfThere, files = trustFiles(), platform: NodeJS.Platform = process.platform): boolean {
  if (!root) {
    return false;
  }
  const key = platform === 'win32' ? launchFolder(root, platform).replace(/\\/g, '/') : root;
  const text = files.map(read).find((t) => t !== undefined);
  const projects = parseSettings(text ?? undefined)?.projects;
  const entry = isObject(projects) && Object.hasOwn(projects, key) ? projects[key] : undefined;
  return isObject(entry) && entry.hasTrustDialogAccepted === true;
}
