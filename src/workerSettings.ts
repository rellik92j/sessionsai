import { readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isDeepStrictEqual } from 'util';
import { canonicalModel, EFFORT_LEVELS, effortAbove, parseSettings } from './claudeSettings';
import { launchFolder } from './launchFolder';
import { mergeSettings } from './vaultWorker';
import { fitted, Misfit } from './workerSettingsShapes';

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
 *
 * Claude Code drops everything it is given with `--settings` for one value of a type it doesn't accept. So each file is also
 * held against the shapes in workerSettingsShapes.ts, and one it would refuse in the repo gives only what restricts
 * (`restrictions`), while the other file is passed as if it were alone (SA-614).
 *
 * A rule such as `Read(/secrets/**)` counts from the session's folder in a repo's file, but from the settings file's own
 * folder with `--settings`. So it is passed as the absolute rule for the worktree (`rooted`, SA-609).
 *
 * Some entries Claude Code ignores in a repo's file only while the user's or the managed settings say so. They are left out
 * then, and when it can't be told whether they do (`LOCKS`, SA-610).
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
  /** It is in none of the lists below, so whether a repo's file may set it is not known; or a text not known for its key. */
  unknown?: boolean;
  /** Claude Code doesn't accept its value: `file` when it refuses the whole file for that, else `value`. */
  wrongType?: 'file' | 'value';
  /** An `ask` or `deny` rule or a hook was in what is left out. */
  rule?: boolean;
  /** There is nothing wrong with it, but Claude Code would refuse its file. */
  withFile?: boolean;
  /** The setting for which Claude Code ignores it in a repo's file (`LOCKS`); or, with `unsure`, why it can't be told whether there is one. */
  because?: string;
  unsure?: boolean;
  /** Only this part of the key's value, such as `Edit rules`. */
  part?: string;
}

export interface Carried {
  /** What to pass with `--settings`; undefined for nothing. */
  settings: Json | undefined;
  leftOut: LeftOut[];
  /** The keys the last check stopped, when it did: then `settings` has only what `restrictions` gives. */
  stopped?: string[];
  /** The ones of `stopped` with a value Claude Code doesn't accept. */
  wrongTypes?: string[];
  /** There are rules such as `Read(/x)`, but the worktree's folder can't be written in a rule, so they don't apply there. */
  unrooted?: boolean;
}

/** Settings, none, or 'unknown' when they can't be told: then whatever they could make Claude Code ignore is left out. */
export type MaybeSettings = Json | undefined | 'unknown';

export interface CarryInput {
  /** The parsed files; anything that is not an object counts as none. */
  shared: unknown;
  local: unknown;
  /** The user's own settings file, and the managed settings Claude Code says it applies: for `LOCKS`. */
  user: MaybeSettings;
  managed: MaybeSettings;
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
  /** The worktree's root as the session's folder has it, then any other path it has, such as its real one. For `rooted`. */
  worktree: readonly string[];
  /** For the form of those paths. */
  platform?: NodeJS.Platform;
}

/** Whether a repo's file may set this value; without one, it may set none. */
type Keep = (value: unknown) => boolean;
const isFalse: Keep = (v) => v === false;
const isTrue: Keep = (v) => v === true;

/**
 * Keys a repo's file can set as it likes: the reference gives them the Scope `Any file`. The ones it can set only in part
 * are in the lists further down. `$schema` is for editors. Add a key only from the reference: Claude Code's `get_settings`
 * shows any made-up key of a repo's file too, so it can tell that a key is ignored, not that a repo may set it.
 */
const A_REPOS = [
  '$schema', 'advisorModel', 'agent', 'agentPushNotifEnabled', 'allowedHttpHookUrls', 'allowedMcpServers', 'alwaysThinkingEnabled',
  'attribution', 'autoCompactEnabled', 'autoCompactWindow', 'autoMemoryEnabled', 'autoScrollEnabled', 'autoUpdatesChannel',
  'availableModels', 'awaySummaryEnabled', 'bashOutputMaxChars', 'claudeMdExcludes', 'cleanupPeriodDays', 'companyAnnouncements',
  'defaultShell', 'deniedMcpServers', 'disableAgentView', 'disableAllHooks', 'disableAutoMode', 'disableBundledSkills',
  'disableDeepLinkRegistration', 'disabledMcpjsonServers',
  'disableSkillShellExecution', 'editorMode', 'effortLevel', 'emojiCompletionEnabled',
  'enabledPlugins', 'enableWorkflows', 'enforceAvailableModels', 'fallbackModel', 'fastModePerSessionOptIn',
  'feedbackSurveyRate', 'fileCheckpointingEnabled', 'fileSuggestion', 'forceLoginOrgUUID', 'hooks', 'httpHookAllowedEnvVars',
  'idleCompaction', 'includeCoAuthoredBy', 'includeGitInstructions', 'inputNeededNotifEnabled',
  'keybindingFlavor', 'language', 'maxEffortLevel', 'maxProseWidth', 'minimumVersion', 'model', 'modelOverrides', 'modelSettings',
  'outputStyle', 'permissions', 'permissions.ask',
  'permissions.deny', 'permissions.disableAutoMode',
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
export const NOT_A_REPOS: readonly string[] = [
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
  // This value holds from any file, whatever a higher one says, and the other one is the same as none (SA-617). In the one JSON
  // passed on, the other file's would replace it.
  ['enableArtifact', isFalse],
  ['disableArtifact', isTrue],
  ['disableClaudeAiConnectors', isTrue],
  ['disableRemoteControl', isTrue],
  ['disableWorkflows', isTrue],
  ['isolatePeerMachines', isTrue],
  ['permissions.blockReadsOutsideWorkingDirectories', isTrue],
  ['permissions.blockWritesOutsideWorkingDirectories', isTrue],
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

/** Whose setting turns a lock on, as the user reads it. */
const WHOSE = { managed: 'the managed settings', user: 'your own settings', repo: "the repo's settings" };
const NOT_TOLD = { managed: "Claude Code didn't say which managed settings apply", user: "your own settings.json couldn't be read" };

/** A setting that turns a lock on: whose, what is logged of it, and whether it is on in those settings. */
type Cause = [whose: keyof typeof WHOSE, what: string, on: (settings: Json) => boolean];

interface Lock {
  causes: readonly Cause[];
  /** What goes from both files: it is only about the sandbox, and there Claude Code takes the user's own local file for the repo's. */
  sandbox?: ReadonlyArray<[string, ((value: unknown, o: CarryInput) => boolean)?]>;
  /** What goes only from a file that isn't the user's own: it counts outside the sandbox too, or is the user's to set. */
  repos?: ReadonlyArray<[string, Keep?]>;
  /** The tools whose allow rules go, from such a file. */
  allow?: readonly string[];
}

/**
 * Whether `key` is on, or with `relaxed: true` off. Claude Code reads a managed value it can't use as the strict one, and a
 * quoted one as the boolean, so anything but the relaxed value counts. (In a user's or repo's file such a value costs the whole file.)
 */
const strict = (key: string, relaxed = false) => (settings: Json) => {
  const v = at(settings, key);
  return v !== undefined && v !== null && v !== relaxed && v !== String(relaxed);
};
const isOn = (key: string, ...whose: Array<keyof typeof WHOSE>) => whose.map((w): Cause => [w, `${key} is on`, w === 'managed' ? strict(key) : (s) => at(s, key) === true]);
/** A list or an object with nothing in it: it gives nothing, so there is nothing to leave out. */
const isEmpty = (v: unknown) => (Array.isArray(v) ? !v.length : isObject(v) && !Object.keys(v).length);
const holds = (v: unknown) => (Array.isArray(v) || typeof v === 'string' ? !!v.length : isObject(v));
const denies = (settings: Json, tool: RegExp) => [at(settings, 'permissions.deny')].flat().some((r) => typeof r === 'string' && tool.test(r));
/** A repo's `false` goes when the user has `true`. */
const unlessUsersTrue = (key: string) => (v: unknown, o: CarryInput) => v !== false || (o.user !== 'unknown' && at(o.user, key) !== true);

const PORTS: ReadonlyArray<[string]> = [['sandbox.network.httpProxyPort'], ['sandbox.network.socksProxyPort']];
const ALLOW = 'permissions.allow';
const FOLDERS = 'permissions.additionalDirectories';
const READ_BLOCK = 'permissions.blockReadsOutsideWorkingDirectories';
const WRITE_BLOCK = 'permissions.blockWritesOutsideWorkingDirectories';

/**
 * The settings that make Claude Code ignore entries in a repo's files that it takes from `--settings` (SA-610), and which ones.
 *
 * "Run" is with Claude Code 2.1.347, 2.1.354 and 2.1.357 on Windows (docs/dev/vault-integration.md has what was seen, and
 * scripts/check-settings-locks.mjs runs it again). "Read" is only in the docs, /sandbox-admin-config ("Limit how a repository can loosen
 * Bash sandboxing") and /settings-reference, 2026-12-28: Windows has no Bash sandbox to run it in. Where they say Claude Code ignores
 * "some" entries of a key, all of them go: a worker then asks or is refused more than a session in the repo.
 */
const LOCKS: readonly Lock[] = [
  {
    // Run: either cause, by `enabled` and `failIfUnavailable`. The docs also want a managed `sandbox.enabled`; the user's own was enough.
    causes: [
      ['managed', 'sandbox.allowUnsandboxedCommands is off', strict('sandbox.allowUnsandboxedCommands', true)],
      ...isOn('sandbox.network.allowManagedDomainsOnly', 'managed'),
    ],
    sandbox: [
      // Run.
      ['sandbox.enabled', unlessUsersTrue('sandbox.enabled')],
      ['sandbox.failIfUnavailable', unlessUsersTrue('sandbox.failIfUnavailable')],
      // Read.
      ['sandbox.excludedCommands'], ['sandbox.ignoreViolations'], ['sandbox.filesystem.allowRead'], ['sandbox.filesystem.allowWrite'],
      ['sandbox.network.allowedDomains'], ['sandbox.network.allowUnixSockets'], ['sandbox.network.allowMachLookup'], ...PORTS,
      ['sandbox.enableWeakerNestedSandbox', isFalse], ['sandbox.enableWeakerNetworkIsolation', isFalse],
      ['sandbox.network.allowAllUnixSockets', isFalse], ['sandbox.network.allowLocalBinding', isFalse],
    ],
    // Read.
    repos: [[FOLDERS]],
    allow: ['Edit', 'WebFetch'],
  },
  {
    // Run: `autoMemoryDirectory`, for each of the three causes. Read: the others, `autoAllowBashIfSandboxed` in /permission-modes.
    causes: isOn(READ_BLOCK, 'managed', 'user', 'repo'),
    sandbox: [['sandbox.filesystem.allowRead'], ['sandbox.filesystem.allowWrite']],
    repos: [['autoMemoryDirectory'], [FOLDERS], ['sandbox.autoAllowBashIfSandboxed', isFalse]],
    allow: ['Edit'],
  },
  {
    // Read. Run: with this block alone, Claude Code still reads a repo's memory folder. By the docs it refuses writes there.
    causes: isOn(WRITE_BLOCK, 'managed', 'user', 'repo'),
    repos: [['autoMemoryDirectory'], [FOLDERS]],
  },
  {
    // Read. Run (2.1.357 only): neither this nor a managed `denyRead` changes what `failIfUnavailable` does.
    causes: isOn('sandbox.network.strictAllowlist', 'managed', 'user'),
    sandbox: [['sandbox.network.allowedDomains'], ...PORTS],
    allow: ['WebFetch'],
  },
  {
    // Read.
    causes: [
      [
        'managed',
        'reading a path is denied',
        (s) =>
          ['filesystem.denyRead', 'filesystem.deny', 'filesystem.ask', 'credentials.files', 'credentials.preset'].some((k) => holds(at(s, `sandbox.${k}`))) || denies(s, /^\s*Read\b/),
      ],
    ],
    sandbox: [['sandbox.filesystem.allowRead'], ['sandbox.filesystem.allowWrite']],
    allow: ['Edit'],
  },
  {
    // Read.
    causes: [['managed', 'a domain is denied', (s) => holds(at(s, 'sandbox.network.deniedDomains')) || denies(s, /^\s*WebFetch\b/)]],
    sandbox: PORTS,
  },
  {
    // Read.
    causes: [['user', 'sandbox.filesystem.ask is set', (s) => holds(at(s, 'sandbox.filesystem.ask'))]],
    sandbox: [['sandbox.filesystem.allowRead']],
  },
];

/**
 * Why `lock` is on, or may be; undefined when it is off. A block in the user's own file counts even when Claude Code refuses that
 * file, and the block with it: the user wants it. One in a repo's file that is refused doesn't (`carriedSettings`).
 */
function lockedBy({ causes }: Lock, o: CarryInput): Pick<LeftOut, 'because' | 'unsure'> | undefined {
  const from = { managed: [o.managed], user: [o.user], repo: [o.shared, o.local] };
  const on = causes.find(([whose, , test]) => from[whose].some((s) => isObject(s) && test(s)));
  if (on) {
    return { because: `${on[1]} in ${WHOSE[on[0]]}` };
  }
  const whose = (['managed', 'user'] as const).find((w) => o[w] === 'unknown' && causes.some(([c]) => c === w));
  return whose && { because: NOT_TOLD[whose], unsure: true };
}

/** Every key a repo's file can set, at least in part. Each has a shape in workerSettingsShapes.ts. */
export const KNOWN: ReadonlySet<string> = new Set([
  ...A_REPOS,
  ...BLOCKS,
  ...SOME_VALUES.map(([key]) => key),
  ...OWN_FILE_ONLY,
  ...AFTER_TRUST.map(([key]) => key),
  ...AFTER_TRUST_ANY,
  ...AFTER_TRUST_IN_TERMINAL,
]);
/** Where the names inside are no keys, or what is inside always stays or is rewritten (`plainFilesystem`). */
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

const isTexts = (v: unknown): v is string[] => Array.isArray(v) && !!v.length && v.every((t) => typeof t === 'string');

/** The fields of an `ask` entry that hold no path, at any depth. */
const NO_PATHS = ['access', 'reason', 'yesLasts'];

/**
 * The paths of the sandbox's `filesystem.ask`, for reading and for writing, blocking the same as Claude Code does (run).
 *
 * Only an entry with `access: "write"` that is right in every field blocks writing alone. For any other one Claude Code
 * blocks both, for every text in it, at any depth and whatever its name, and for a name with a `/` or `~` too. A list in
 * the list is such an entry as well. An entry with a field that isn't known here blocks both: a block only restricts.
 *
 * `unclear`: there is an entry without any text to block.
 */
function askedPaths(ask: unknown): { denyRead: string[]; denyWrite: string[]; unclear: boolean } {
  const texts = (v: unknown): string[] =>
    typeof v === 'string'
      ? [v]
      : Array.isArray(v)
        ? v.flatMap(texts)
        : isObject(v)
          ? Object.entries(v).flatMap(([k, x]) => (NO_PATHS.includes(k) ? [] : [...(/[/~]/.test(k) ? [k] : []), ...texts(x)]))
          : [];
  const writeOnly = (e: unknown) =>
    isObject(e) &&
    e.access === 'write' &&
    (typeof e.path === 'string' || isTexts(e.path)) &&
    (e.reason === undefined || typeof e.reason === 'string') &&
    (e.yesLasts === undefined || e.yesLasts === 'session') &&
    Object.keys(e).every((k) => k === 'path' || NO_PATHS.includes(k));
  const entries: unknown[] = Array.isArray(ask) ? ask : [ask];
  return { denyRead: entries.filter((e) => !writeOnly(e)).flatMap(texts), denyWrite: entries.flatMap(texts), unclear: entries.some((e) => !texts(e).length) };
}

/**
 * The sandbox's `filesystem` in one plain form, blocking the same as Claude Code makes it block (run).
 *
 * Its `ask` entries become `denyRead` and `denyWrite` ones. Approving an entry of `--settings` also lets commands write
 * there, which one of a repo's file does not, and nothing in the entry can say so. A block gives no more, and is what an
 * entry is in Chat here anyway, where Claude Code cannot ask. Which paths those are says `askedPaths`.
 *
 * Beside an `ask`, whatever it holds, Claude Code takes a text or an object as `deny` for a list of one, and `null` for none. It takes a
 * text and `null` like that as `denyRead` too, but only when `ask` or `deny` has a path to add to it, and as `denyWrite` the same.
 * Else it refuses the file, so they are left for the check of their shape. In `deny` it always takes a list of texts for
 * one text, in the list or as a `path`.
 *
 * With an entry in `ask` that has no path, it uses neither `allowRead` nor `allowWrite`, so both go. It takes any value for them
 * there, but 2.1.347, which doesn't know `ask`, refuses the file for a wrong one, so such a one is left for the check of its shape.
 */
function plainFilesystem(fs: unknown): { fs: unknown; asked: boolean; unused: string[] } {
  if (!isObject(fs)) {
    return { fs, asked: false, unused: [] };
  }
  const { ask, ...others } = fs;
  if (Object.hasOwn(fs, 'ask')) {
    if (others.deny === null) {
      delete others.deny;
    } else if (typeof others.deny === 'string' || isObject(others.deny)) {
      others.deny = [others.deny];
    }
  }
  /** The paths in `deny`, for reading and for writing. */
  const denied = (deny: unknown) => {
    const [denyRead, denyWrite]: string[][] = [[], []];
    const collect = (e: unknown, writeOnly: boolean): void => {
      if (Array.isArray(e)) {
        e.forEach((x) => collect(x, writeOnly));
      } else if (isObject(e)) {
        collect(e.path, e.access === 'write');
      } else if (typeof e === 'string') {
        denyWrite.push(e);
        if (!writeOnly) {
          denyRead.push(e);
        }
      }
    };
    collect(deny, false);
    return { denyRead, denyWrite };
  };
  const asks = askedPaths(ask);
  const unused = Object.hasOwn(fs, 'ask') && asks.unclear ? ['allowRead', 'allowWrite'].filter((k) => Array.isArray(others[k]) && (others[k] as unknown[]).every((t) => typeof t === 'string')) : [];
  unused.forEach((k) => delete others[k]);
  const denies = denied(Array.isArray(others.deny) ? others.deny : []);
  for (const key of ['denyRead', 'denyWrite'] as const) {
    if (asks[key].length || denies[key].length) {
      if (others[key] === null) {
        delete others[key];
      } else if (typeof others[key] === 'string') {
        others[key] = [others[key]];
      }
    }
    if (asks[key].length) {
      // Anything else that is no list is left for the check of its shape, which then leaves out only what was there.
      const were = others[key] ?? [];
      others[key] = [...(Array.isArray(were) ? (were as unknown[]) : [were]), ...asks[key]];
    }
  }
  if (Array.isArray(others.deny)) {
    others.deny = (others.deny as unknown[]).flatMap((e) => (isTexts(e) ? e : isObject(e) && isTexts(e.path) ? e.path.map((p) => ({ ...e, path: p })) : [e]));
  }
  return { fs: isDeepStrictEqual(others, fs) ? fs : others, asked: !!asks.denyWrite.length, unused };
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

/**
 * One file's settings as Claude Code itself would take them from a repo, and what is left out. The first of the two is the file with
 * only the values that have a shape Claude Code accepts, before anything else is left out.
 */
function filtered(file: SettingsFileName, input: Json, own: boolean, o: CarryInput, leftOut: LeftOut[]): { fits: Json; out: Json } {
  let out = input;
  const gone = (key: string, untilTrusted = false, asBlock = false, lock: Pick<LeftOut, 'because' | 'unsure' | 'part'> = {}) => {
    if (!leftOut.some((l) => l.file === file && l.key === key && !l.unknown && !l.wrongType && l.because === lock.because && l.part === lock.part)) {
      leftOut.push({ file, key, ...(untilTrusted ? { untilTrusted } : {}), ...(asBlock ? { asBlock } : {}), ...lock });
    }
  };
  const drop = (key: string, keep?: Keep, untilTrusted = false, lock?: ReturnType<typeof lockedBy>) => {
    out = without(out, key.split('.'), keep, () => gone(key, untilTrusted, false, lock));
  };
  /** Keeps the entries of the list at `key` that `keep` allows. */
  const entries = (key: string, keep: Keep, lock?: Pick<LeftOut, 'because' | 'unsure' | 'part'>) => {
    out = changed(out, key.split('.'), (v) => {
      const kept = Array.isArray(v) ? v.filter(keep) : v;
      if (!Array.isArray(v) || (kept as unknown[]).length === v.length) {
        return v;
      }
      gone(key, false, false, lock);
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

  out = changed(out, ['sandbox', 'filesystem'], (v) => {
    const { fs, asked, unused } = plainFilesystem(v);
    if (isObject(v) && Object.hasOwn(v, 'ask')) {
      gone('sandbox.filesystem.ask', false, asked);
    }
    unused.forEach((k) => gone(`sandbox.filesystem.${k}`));
    return fs;
  });
  // Before anything is left out: a value that isn't passed on still makes Claude Code refuse the file.
  out = fitted(out, (m) => misfits(file, m, leftOut));
  const fits = out;
  NOT_A_REPOS.forEach((key) => drop(key));
  // A masked credential is the user's to set; a `deny` counts from a repo.
  const notMasked: Keep = (e) => !isObject(e) || e.mode !== 'mask';
  entries('sandbox.credentials.files', notMasked);
  entries('sandbox.credentials.envVars', notMasked);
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
  /** Leaves out what the locks take that are on, or with `unsure` the ones that may be. */
  const locked = (unsure: boolean) => {
    for (const lock of LOCKS) {
      const why = lockedBy(lock, o);
      if (why && !!why.unsure === unsure) {
        lock.sandbox?.forEach(([key, keep]) => drop(key, (v) => isEmpty(v) || !!keep?.(v, o), false, why));
        if (!own) {
          lock.repos?.forEach(([key, keep]) => drop(key, (v) => isEmpty(v) || !!keep?.(v), false, why));
          lock.allow?.forEach((tool) => {
            const its = new RegExp(`^\\s*${tool}\\b`);
            entries(ALLOW, (r) => typeof r !== 'string' || !its.test(r), { ...why, part: `${tool} rules` });
          });
        }
      }
    }
  };
  // Before the ones that wait for trust, which would not bring these back. After those, the ones that only may be on.
  locked(false);
  if (!o.trusted) {
    AFTER_TRUST_ANY.forEach((key) => drop(key, isEmpty, true));
    if (!own) {
      AFTER_TRUST.forEach(([key, keep]) => drop(key, (v) => isEmpty(v) || !!keep?.(v), true));
      if (o.terminal) {
        AFTER_TRUST_IN_TERMINAL.forEach((key) => drop(key, isEmpty, true));
      }
    }
  }
  locked(true);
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
  entries('sandbox.filesystem.allowRead', (e) => readable(e, o.home ?? os.homedir(), o.configDir ?? process.env.CLAUDE_CONFIG_DIR));
  // Plain texts only: no file to read, no label.
  names('spinnerTipsOverride', (n) => n === 'tips', false);
  entries('spinnerTipsOverride.tips', (t) => typeof t === 'string');
  // An object with nothing left in it says nothing.
  for (const key of ['permissions', 'env', 'sandbox', 'enabledPlugins', 'spinnerTipsOverride', 'worktree', 'remote', MARKETPLACES, 'skillOverrides']) {
    const v = out[key];
    if (v !== input[key] && isObject(v) && !Object.keys(v).length) {
      const { [key]: _, ...others } = out;
      out = others;
    }
  }
  return { fits, out };
}

/** Puts a value that doesn't fit its shape in `leftOut`, once per key. */
function misfits(file: SettingsFileName, { key, costs, rule }: Misfit, leftOut: LeftOut[]): void {
  const l: LeftOut = { file, key: loggable(key), ...(costs === 'word' ? { unknown: true } : { wrongType: costs }) };
  const there = leftOut.find((x) => x.file === file && x.key === l.key && x.unknown === l.unknown && x.wrongType === l.wrongType);
  if (!there) {
    leftOut.push(l);
  }
  if (rule) {
    (there ?? l).rule = true;
  }
}

/**
 * The folder `dir` as an absolute path in a `Read` or `Edit` rule: `//c/code/repo` for `C:\code\repo`. Undefined for one with
 * no such form, such as a network path. A rule is a gitignore pattern, so `[`, `]`, `*` and `?` are escaped: as they are, a rule for
 * a folder with a `[` in its name matches nothing (run).
 */
export function ruleFolder(dir: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const win = platform === 'win32';
  const [, drive, rest] = (win ? /^([a-z]):[\\/]+(.*)$/is : /^()\/(?!\/)(.*)$/s).exec(dir) ?? [];
  if (rest === undefined) {
    return undefined;
  }
  const inside = win ? rest.replace(/[\\/]+/g, '/') : rest;
  return `//${win ? `${drive.toLowerCase()}/` : ''}${inside.replace(/\/+$/, '').replace(/[[\]*?\\]/g, '\\$&')}`;
}

/**
 * A rule whose path starts with exactly one slash. By the docs, `Write`, `Glob` and `Grep` rules with a path never match, and
 * `Cd` is about the user's own `/cd`. A lone `/` isn't one:
 * what it matches in a repo's file isn't documented, and as an absolute rule it would be the whole worktree.
 */
const ROOTED = /^(Read|Edit)\(\/([^/].*)\)$/s;

/**
 * `settings`, a file's result from `filtered`, with each `ROOTED` rule as an absolute one for `worktree`, so that it matches
 * what it does in the repo's own file. Every other rule stays as it is. `failed` is told when the session's folder has no form for it.
 *
 * With more than one path for the worktree, a `deny` or `ask` rule is given for each, since only on macOS and Linux does
 * one written through a link apply to the real folder. An `allow` rule is given for the session's folder only: it gives access.
 */
function rooted(settings: Json, { worktree, platform }: CarryInput, failed: () => void): Json {
  const folders = worktree.map((dir) => ruleFolder(dir, platform));
  const change = (key: string, all: Array<string | undefined>) => (s: Json) =>
    changed(s, ['permissions', key], (list) => {
      const there = all.filter((f) => f !== undefined);
      if (!Array.isArray(list) || !list.some((r) => typeof r === 'string' && ROOTED.test(r))) {
        return list;
      }
      if (all[0] === undefined) {
        failed();
      }
      return (list as unknown[]).flatMap((r) => {
        const [, tool, rest] = (typeof r === 'string' && ROOTED.exec(r)) || [];
        return tool && there.length ? there.map((f) => `${tool}(${f}/${rest})`) : [r];
      });
    });
  return !folders.length ? settings : [change('allow', folders.slice(0, 1)), change('ask', folders), change('deny', folders)].reduce((s, f) => f(s), settings);
}

/** The value at the dotted `key`, or undefined. */
function at(settings: Json | undefined, key: string): unknown {
  return key.split('.').reduce<unknown>((v, k) => (isObject(v) && Object.hasOwn(v, k) ? v[k] : undefined), settings);
}

const CAP = 'maxEffortLevel';

/**
 * `merged`, the two `files` as one, with the effort caps they have together (SA-617). Claude Code applies the lowest of all
 * files' caps, and a model's own cap in `modelSettings` replaces the top-level one of its own file only. In one JSON the local file's
 * would replace the other's, and a model's cap from one file the top-level one from the other.
 */
function withLowestCaps(merged: Json | undefined, files: ReadonlyArray<Json | undefined>): Json | undefined {
  if (!merged) {
    return merged;
  }
  const capOf = (from: unknown) => {
    const cap = isObject(from) && Object.hasOwn(from, CAP) ? from[CAP] : undefined;
    return typeof cap === 'string' && EFFORT_LEVELS.includes(cap) ? cap : undefined;
  };
  const lowest = (caps: Array<string | undefined>) => caps.reduce((a, b) => (a === undefined || (b !== undefined && effortAbove(a, b)) ? b : a), undefined);
  const capped = (value: Json, cap: string | undefined): Json => (cap === undefined || value[CAP] === cap ? value : { ...value, [CAP]: cap });
  // One model can have two names, such as `opus` and `claude-opus-5-5`.
  const model = (name: string) => canonicalModel(name) ?? name;
  const modelCap = (file: Json | undefined, name: string) =>
    lowest(isObject(file?.modelSettings) ? Object.entries(file.modelSettings).filter(([n]) => model(n) === model(name)).map(([, v]) => capOf(v)) : []);
  const models = changed(merged, ['modelSettings'], (all) =>
    isObject(all)
      ? Object.fromEntries(
          Object.entries(all).map(([name, v]) => {
            // A model with no cap of its own has the top-level one.
            const own = files.map((f) => modelCap(f, name));
            return [name, isObject(v) && own.some((cap) => cap !== undefined) ? capped(v, lowest(own.map((cap, i) => cap ?? capOf(files[i])))) : v];
          }),
        )
      : all,
  );
  return capped(models, lowest(files.map(capOf)));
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
    const leftOut: LeftOut[] = [];
    const { out } = filtered('settings.json', passed, own, o, leftOut);
    return { keys: leftOut.map((l) => l.key), out };
  };
  // What neither file can give.
  const never = lost(true).keys;
  never.forEach((k) => keys.add(k));
  // What only the user's own file can give: it has to be that file's value, with nothing added.
  const own = o.localIsOwn ? local : undefined;
  const repos = lost(false);
  const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
  for (const key of repos.keys.filter((k) => !never.includes(k))) {
    const [value, theirs] = [at(passed, key), at(own, key)];
    const same =
      key === 'enabledPlugins' && isObject(value)
        ? Object.keys(value).every((n) => value[n] === false || (isObject(theirs) && Object.hasOwn(theirs, n) && isDeepStrictEqual(value[n], theirs[n])))
        : key === ALLOW
          ? // The repo's file may give some of them: only the others have to be the user's.
            list(value).every((r) => list(at(repos.out, key)).includes(r) || list(theirs).includes(r))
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

/** The parts of `restrictions` in the sandbox's `filesystem`. */
const BLOCK_LISTS = ['deny', 'denyRead', 'denyWrite'];

/**
 * Only the `ask` and `deny` rules, the hooks and the sandbox's blocks of `file`: they take nothing from the user, whoever
 * wrote them. Hooks that the file turns off are not brought back by leaving that out.
 */
function restrictions(file: Json | undefined): Json | undefined {
  const some = (from: unknown, keys: readonly string[]): Json | undefined => {
    const out = isObject(from) ? Object.entries(from).filter(([k, v]) => keys.includes(k) && Array.isArray(v) && v.length) : [];
    return out.length ? Object.fromEntries(out) : undefined;
  };
  const permissions = some(at(file, 'permissions'), ['ask', 'deny']);
  const filesystem = some(at(file, 'sandbox.filesystem'), BLOCK_LISTS);
  const all = file?.disableAllHooks === true ? undefined : file?.hooks;
  const hooks = some(all, isObject(all) ? Object.keys(all) : []);
  const out = { ...(permissions ? { permissions } : {}), ...(hooks ? { hooks } : {}), ...(filesystem ? { sandbox: { filesystem } } : {}) };
  return Object.keys(out).length ? out : undefined;
}

/** The dotted keys of `all` that `part`, its `restrictions`, doesn't have. Ones inside `permissions` and `sandbox` are named by themselves. */
function missing(all: Json, part: Json | undefined, prefix = ''): string[] {
  return Object.entries(all).flatMap(([k, v]) => {
    const key = prefix + k;
    if (/^(permissions|sandbox(\.filesystem)?)$/.test(key) && isObject(v)) {
      const theirs = part?.[k];
      return missing(v, isObject(theirs) ? theirs : undefined, `${key}.`);
    }
    return part && Object.hasOwn(part, k) ? [] : [loggable(key)];
  });
}

/**
 * The `--settings` for a worker, from its repo's two settings files: both as one (`mergeSettings`), without what Claude
 * Code would not take from the files themselves. `ask` and `deny` rules, hooks and the sandbox's blocks always stay, as
 * far as Claude Code accepts them, and are all that stays of a file it would refuse. What is returned has been through
 * `overreach` as the JSON it is passed as; if that finds anything, only those of both files are passed on, once they have
 * been held against the shapes as that JSON too.
 */
export function carriedSettings(o: CarryInput): Carried {
  let unrooted = false;
  const read = (file: SettingsFileName, v: unknown, own: boolean, rules: CarryInput) => {
    const leftOut: LeftOut[] = [];
    if (!isObject(v)) {
      return { leftOut };
    }
    let proto = false;
    let plain = withoutProto(v, () => (proto = true)) as Json;
    if (proto) {
      leftOut.push({ file, key: PROTO });
    }
    if (Object.hasOwn(plain, MARKETPLACES_ALIAS)) {
      // One name for the marketplaces, or both would end up in one JSON, where Claude Code ignores this one.
      const { [MARKETPLACES_ALIAS]: marketplaces, ...others } = plain;
      if (Object.hasOwn(others, MARKETPLACES)) {
        leftOut.push({ file, key: MARKETPLACES_ALIAS });
      }
      plain = { [MARKETPLACES]: marketplaces, ...others };
    }
    // Before the merge, so that every step after it, the last check too, has the rules as they are passed.
    const as = filtered(file, plain, own, rules, leftOut);
    const fits = rooted(as.fits, o, () => undefined);
    const out = rooted(as.out, o, () => (unrooted = true));
    const refused = leftOut.some((l) => l.wrongType === 'file');
    if (!refused) {
      return { leftOut, fits, out, refused };
    }
    const kept = restrictions(out);
    // Trust would not bring any of it back.
    leftOut.forEach((l) => delete l.untilTrusted);
    leftOut.push(...missing(out, kept).map((key) => ({ file, key, withFile: true })));
    return { leftOut, fits, out: kept, refused };
  };
  // A block in a file Claude Code refuses is off there too (run), so it locks nothing. What it refuses doesn't depend on the locks.
  const counts = (file: SettingsFileName, v: unknown, own: boolean) => (read(file, v, own, o).refused ? undefined : v);
  const rules = { ...o, shared: counts('settings.json', o.shared, false), local: counts('settings.local.json', o.local, o.localIsOwn) };
  const sharedFile = read('settings.json', o.shared, false, rules);
  const localFile = read('settings.local.json', o.local, o.localIsOwn, rules);
  const leftOut = [...sharedFile.leftOut, ...localFile.leftOut];
  let shared = sharedFile.out;
  const local = localFile.out;
  // Claude Code takes the local file's mode over the shared one's, then ignores it: the shared one does not come back.
  const localMode = localFile.refused ? undefined : at(isObject(o.local) ? o.local : undefined, MODE);
  if (shared && !localFile.refused && localFile.leftOut.some((l) => l.key === MODE && !l.unknown)) {
    shared = without(shared, MODE.split('.'), undefined, () => leftOut.push({ file: 'settings.json', key: MODE }));
  }
  // A marketplace in both files is the local one whole, so that neither lends the other an address or a header.
  const theirs = isObject(local?.[MARKETPLACES]) ? local[MARKETPLACES] : {};
  shared &&= changed(shared, [MARKETPLACES], (v) => (isObject(v) && Object.keys(v).some((n) => Object.hasOwn(theirs, n)) ? Object.fromEntries(Object.entries(v).filter(([n]) => !Object.hasOwn(theirs, n))) : v));
  const asPassed = (v: Json | undefined) => v && (JSON.parse(JSON.stringify(v)) as Json);
  const passed = asPassed(withLowestCaps(mergeSettings(shared, local), [shared, local]));
  const stopped = passed ? overreach(passed, asPassed(local), localMode, rules) : [];
  if (!stopped.length) {
    return { settings: passed, leftOut, ...(unrooted ? { unrooted } : {}) };
  }
  // A file Claude Code reads turns off the hooks of both.
  const files = [sharedFile, localFile];
  const off = files.some((f) => !f.refused && f.fits?.disableAllHooks === true);
  const [a, b] = files.map((f) => restrictions(off && f.fits ? { ...f.fits, disableAllHooks: true } : f.fits));
  const found = new Set(stopped);
  const wrongTypes = new Set<string>();
  const wrong = (m: Misfit) => {
    found.add(loggable(m.key));
    if (m.costs !== 'word') {
      wrongTypes.add(loggable(m.key));
    }
  };
  fitted(passed ?? {}, wrong);
  const rest = asPassed(joined(a, b));
  return { settings: rest && fitted(rest, wrong), leftOut, stopped: [...found], wrongTypes: [...wrongTypes], ...(unrooted ? { unrooted } : {}) };
}

/** Whether what is passed on depends on the managed settings, so that a start has to know them. */
export function needsManaged(o: Omit<CarryInput, 'managed'>): boolean {
  const [none, unknown] = ([undefined, 'unknown'] as const).map((managed) => carriedSettings({ ...o, managed }).settings);
  return !isDeepStrictEqual(none, unknown);
}

/** Two files' `restrictions` as one: every list of both. Not `mergeSettings`, whose result the last check just refused. */
function joined(a: Json | undefined, b: Json | undefined): Json | undefined {
  if (!a || !b) {
    return a ?? b;
  }
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
  return Object.fromEntries(
    keys.map((k) => {
      const [x, y] = [a, b].map((o) => (Object.hasOwn(o, k) ? o[k] : undefined));
      return [k, Array.isArray(x) && Array.isArray(y) ? [...(x as unknown[]), ...(y as unknown[])] : isObject(x) && isObject(y) ? joined(x, y) : (x ?? y)];
    }),
  );
}

/** The line for the log: the keys left out, by file. */
export function leftOutLine(leftOut: readonly LeftOut[]): string {
  const why = (l: LeftOut) =>
    [
      l.untilTrusted && 'repo not trusted in Claude Code',
      l.asBlock && 'passed on as a block',
      l.unknown && 'not known to SessionsAI',
      l.wrongType && `wrong type${l.wrongType === 'file' ? ', for which Claude Code refuses the file' : ''}`,
      l.withFile && 'left out with the refused file',
      l.part,
      l.because && (l.unsure ? l.because : `ignored in a repo's file while ${l.because}`),
    ].filter(Boolean);
  return leftOut.map((l) => `${l.key} (${[l.file, ...why(l)].join(', ')})`).join(', ');
}

/** At most four of the names, once each. */
function some(names: readonly string[]): string {
  const all = [...new Set(names)];
  return all.length > 4 ? `${all.slice(0, 4).join(', ')} and ${all.length - 4} more` : all.join(', ');
}

/**
 * What the user is told at any start: the `ask` and `deny` rules and hooks of `file`, at `where`, that a wrong value kept from the worker,
 * by key; undefined when there are none.
 */
export function lostRules(leftOut: readonly LeftOut[], file: SettingsFileName, where: string, worktree: string): string | undefined {
  const keys = [...new Set(leftOut.filter((l) => l.file === file && l.rule).map((l) => l.key))];
  return keys.length
    ? `Some hooks or permission rules in ${where} were not passed to the Claude Code session in ${worktree}: ${some(keys)} ${keys.length === 1 ? 'has' : 'have'} a value Claude Code doesn't accept. Fix it there.`
    : undefined;
}

/**
 * What `response`, Claude Code's reply to `get_settings`, says of `file`, the one passed with `--settings` (SA-622): the keys
 * it refused in it, and whether that cost `all` of it. Undefined when it refused none, 'unknown' when the reply can't
 * say. Errors in the user's, the repo's or managed files don't count. The file is compared by its name, which is made
 * from its content (vaultWorkerFiles.ts). A key ends before the first number in the path, and is left out when the file
 * couldn't be read as JSON.
 *
 * It must be asked before any `apply_flag_settings`, whose settings then count as `flagSettings`.
 */
export function refusedKeys(response: unknown, file: string): { keys: string[]; all: boolean } | 'unknown' | undefined {
  const { sources, errors } = isObject(response) ? response : ({} as Json);
  if (!Array.isArray(sources)) {
    return 'unknown';
  }
  const name = (p: unknown) => (typeof p === 'string' ? p.split(/[\\/]/).pop()?.toLowerCase() : undefined);
  const ours = (Array.isArray(errors) ? (errors as unknown[]) : []).filter((e): e is Json => isObject(e) && name(e.file) === name(file));
  if (!ours.length) {
    return undefined;
  }
  const keys = ours.map((e) => {
    const parts = typeof e.path === 'string' ? e.path.split('.') : [];
    const number = parts.findIndex((p) => /^\d+$/.test(p));
    return parts.slice(0, number < 0 ? undefined : number).join('.');
  });
  return { keys: [...new Set(keys.filter(Boolean).map(loggable))], all: !sources.some((s) => isObject(s) && s.source === 'flagSettings') };
}

/**
 * What the user is told when Claude Code refused all that was passed to a session in `worktree`, a worktree of `repo`,
 * for `keys`. `stopped`: the running turn is stopped for it.
 */
export function refusedNotice(keys: readonly string[], worktree: string, repo: string, stopped: boolean): string {
  const [why, fix] = keys.length
    ? [`it doesn't accept ${some(keys)}`, `take ${some(keys)} out of the repo's .claude settings files`]
    : ["it couldn't read them", "check the repo's .claude settings files"];
  const now = stopped ? 'so the turn was stopped. If you send the message again, it runs without them, unless Claude Code has restarted since then, which a change of permission mode or effort can do: the first turn after a restart is stopped again.' : 'and the session goes on without them.';
  return `Claude Code refused the settings passed to the Claude Code session in ${worktree}: ${why}. None of the hooks and permission rules passed on from ${repo} apply there, ${now} To have them apply, first ${fix} and end the chat.`;
}

/** The keys whose absence a user would notice in a worker. */
const NOTICED = /^(permissions\.(allow|additionalDirectories|defaultMode)|env(\..*)?|apiKeyHelper|aws\w+|gcpAuthRefresh|proxyAuthHelper|enabledPlugins|enableAllProjectMcpServers|enabledMcpjsonServers|extraKnownMarketplaces|additionalMarketplaces)$/;

/** What the user is told of `leftOut`, or undefined when they would not notice it. */
export function leftOutNotice({ leftOut, stopped, wrongTypes = [] }: Pick<Carried, 'leftOut' | 'stopped' | 'wrongTypes'>, repo: string): string | undefined {
  if (stopped) {
    const found = [stopped.some((k) => !wrongTypes.includes(k)) && "more than Claude Code would take from a repo's settings files", wrongTypes.length && "a value Claude Code doesn't accept"];
    return `Only the ask and deny rules, hooks and blocked paths of the settings in ${repo} were passed on: a last check of the rest found ${found.filter(Boolean).join(', and ')}. The SessionsAI output channel names the keys.`;
  }
  const parts: string[] = [];
  const refused = new Set<SettingsFileName>();
  for (const { file } of leftOut.filter((l) => l.wrongType === 'file')) {
    if (!refused.has(file)) {
      refused.add(file);
      const theirs = leftOut.filter((l) => l.file === file);
      const other = theirs.some((l) => l.rule) ? 'other ' : '';
      const wrong = some(theirs.filter((l) => l.wrongType === 'file').map((l) => l.key));
      parts.push(`Claude Code doesn't accept ${wrong} in ${path.join(repo, '.claude', file)}, so only that file's ${other}rules, hooks and blocked paths were passed on.`);
    }
  }
  const theirs = leftOut.filter((l) => !l.unknown && !l.wrongType && !refused.has(l.file));
  const seen = theirs.filter((l) => !l.because && NOTICED.test(l.key));
  const keys = (list: readonly LeftOut[]) => [...new Set(list.map((l) => l.key))];
  const untrusted = keys(seen.filter((l) => l.untilTrusted));
  const never = keys(seen.filter((l) => !l.untilTrusted));
  if (untrusted.length) {
    parts.push(`Left out until you trust the repo in Claude Code: ${some(untrusted)}. To trust it, run claude in ${repo} once and accept its question.`);
  }
  if (never.length) {
    parts.push(`Left out, since Claude Code doesn't take ${never.length === 1 ? 'it' : 'them'} from a repo's settings files: ${some(never)}.`);
  }
  // A sandbox entry gone is a command refused, or one more question: all of these are noticed.
  for (const because of new Set(theirs.flatMap((l) => l.because ?? []))) {
    const those = theirs.filter((l) => l.because === because);
    const names = [...new Set(those.map((l) => (l.part ? `${l.key} (${l.part})` : l.key)))];
    parts.push(`Left out, since ${those[0].unsure ? because : `Claude Code ignores ${names.length === 1 ? 'it' : 'them'} in a repo's settings files while ${because}`}: ${some(names)}.`);
  }
  return parts.length ? parts.join(' ') : undefined;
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
