/**
 * The shape Claude Code wants of each settings key a repo's file can set (SA-614). One value of a type it doesn't accept makes
 * Claude Code drop everything it is given with `--settings`: the rules and hooks of both files. In the repo itself it
 * drops only the file with that value. So `workerSettings.ts` puts each file through `fitted` first, and passes of a file
 * Claude Code would refuse only what restricts.
 *
 * The shapes are from Claude Code's own answers (`get_settings` names every value it refuses), the narrowest form that
 * 2.1.347, 2.1.354 and 2.1.357 all accept. After adding a key, or for a new Claude Code, run
 * `node scripts/check-settings-shapes.mjs`: it compares this table with the real program. No vscode import.
 */

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** `soft`: Claude Code leaves out only a value of the wrong type here, and keeps the rest of the file. */
export type Shape = (
  /** Claude Code takes whatever is there. */
  | { is: 'any' }
  | { is: 'flag'; orNull?: true }
  | { is: 'text'; like?: RegExp }
  | { is: 'number'; min?: number; above?: number; max?: number; whole?: true }
  /** One of `words`. `open`: another text is let through, since `workerSettings.ts` or Claude Code decides on it. */
  | { is: 'word'; words: readonly string[]; orNull?: true; open?: true }
  | { is: 'list'; of?: Shape }
  /** `fields` it may have, with the ones it `needs`; any other name isn't looked at. `each`: the shape of every value. */
  | { is: 'object'; fields?: Readonly<Record<string, Shape>>; needs?: readonly string[]; each?: Shape }
  | { is: 'either'; of: readonly Shape[] }
  | { is: 'rules' }
  | { is: 'hooks' }
  | { is: 'marketplaces' }
) & { soft?: true };

const any: Shape = { is: 'any' };
const flag: Shape = { is: 'flag' };
const flagOrNull: Shape = { is: 'flag', orNull: true };
const text: Shape = { is: 'text' };
const texts: Shape = { is: 'list', of: text };
const word = (...words: string[]): Shape => ({ is: 'word', words });
const object = (fields?: Record<string, Shape>, needs?: string[]): Shape => ({ is: 'object', fields, needs });
const record = (each: Shape): Shape => ({ is: 'object', each });
const either = (...of: Shape[]): Shape => ({ is: 'either', of });
const soft = (shape: Shape): Shape => ({ ...shape, soft: true });
const command = (more: Record<string, Shape> = {}): Shape => object({ type: word('command'), command: text, ...more }, ['type', 'command']);
const count: Shape = { is: 'number', above: 0, max: Number.MAX_SAFE_INTEGER, whole: true };
/** A list, or one text for a list of one. */
const names = either({ is: 'text', like: /./s }, texts);
/** Files or variables the sandbox hides. `injectHosts` is looked at only for a masked one. */
const secrets = (field: string, shape: Shape): Shape => ({
  is: 'list',
  of: either(object({ [field]: shape, mode: word('deny', 'mask'), injectHosts: texts }, [field, 'mode']), object({ [field]: shape, mode: word('deny') }, [field, 'mode'])),
});

const all = (shape: Shape, keys: string): Array<[string, Shape]> => keys.trim().split(/\s+/).map((k) => [k, shape]);

/**
 * By key. What is inside `permissions`, `sandbox`, `worktree` and the like is in the `fields` of their shape, so that a
 * key inside one is found the way it lies in a file (`shapeOf`).
 */
export const SHAPES: Readonly<Record<string, Shape>> = Object.fromEntries([
  ...all(
    flag,
    `agentPushNotifEnabled alwaysThinkingEnabled autoCompactEnabled autoMemoryEnabled autoScrollEnabled awaySummaryEnabled bashEditDiffEnabled
     disableAllHooks emojiCompletionEnabled fastMode idleCompaction includeCoAuthoredBy includeGitInstructions inputNeededNotifEnabled
     precomputeCompactionEnabled prefersReducedMotion promptSuggestionEnabled respectGitignore respondToBashCommands showClearContextOnPlanAccept
     showThinkingSummaries showTurnDuration spinnerTipsEnabled switchModelsOnFlag syntaxHighlightingDisabled terminalProgressBarEnabled
     terminalTitleFromRename verbose voiceEnabled wheelScrollAccelerationEnabled workflowKeywordTriggerEnabled`,
  ),
  ...all(
    flagOrNull,
    `autoContinueAtUsageLimit disableAgentView disableArtifact disableBundledSkills disableClaudeAiConnectors disableRemoteControl
     disableSkillShellExecution disableWorkflows enableAllProjectMcpServers enableArtifact enableWorkflows enforceAvailableModels
     fastModePerSessionOptIn fileCheckpointingEnabled isolatePeerMachines remoteControlAtStartup skipDangerousModePermissionPrompt
     skipWebFetchPreflight skipWorkflowUsageWarning syncClaudeAiPlugins syncClaudeAiSkills useAutoModeDuringPlan`,
  ),
  ...all(
    text,
    `$schema advisorModel agent apiKeyHelper attributionProject autoMemoryDirectory awsAuthRefresh awsCredentialExport gcpAuthRefresh language
     minimumVersion model otelHeadersHelper outputStyle plansDirectory proxyAuthHelper prUrlTemplate timeFormat timeZone`,
  ),
  ...all(texts, 'allowedHttpHookUrls availableModels claudeMdExcludes companyAnnouncements fallbackModel httpHookAllowedEnvVars'),
  ...all(names, 'disabledMcpjsonServers enabledMcpjsonServers'),
  // Claude Code leaves out a wrong one of these by itself.
  ...all(soft({ is: 'list' }), 'allowedMcpServers deniedMcpServers'),
  ...all(soft({ is: 'number' }), 'autoCompactWindow bashOutputMaxChars maxProseWidth taskOutputMaxChars'),
  ...all(
    soft(text),
    `crossSessionInbound editorMode effortLevel forceLoginMethod keybindingFlavor maxEffortLevel preferredNotifChannel promptCacheTtl
     subagentPromptCacheTtl teammateMode theme viewMode`,
  ),
  ['ultracode', soft(flag)],
  ['modelSettings', soft(object())],
  ['spinnerTipsOverride', soft(object({ tips: soft({ is: 'list' }) }))],
  ['attribution', either(flag, object({ commit: text, pr: text, sessionUrl: flag }))],
  ['autoUpdatesChannel', word('latest', 'stable', 'rc')],
  ['cleanupPeriodDays', count],
  ['defaultShell', word('bash', 'powershell')],
  ['disableAutoMode', { is: 'word', words: ['disable'], orNull: true }],
  ['disableDeepLinkRegistration', either(flagOrNull, word('disable'))],
  ['enabledPlugins', record(either(flag, texts))],
  ['env', object()],
  ['extraKnownMarketplaces', { is: 'marketplaces' }],
  ['feedbackSurveyRate', { is: 'number', min: 0, max: 1 }],
  ['fileSuggestion', command()],
  ['forceLoginOrgUUID', either(text, texts)],
  ['hooks', { is: 'hooks' }],
  ['modelOverrides', record(text)],
  [
    'permissions',
    object({
      allow: { is: 'rules' },
      ask: { is: 'rules' },
      deny: { is: 'rules' },
      additionalDirectories: texts,
      blockReadsOutsideWorkingDirectories: flag,
      blockWritesOutsideWorkingDirectories: flag,
      defaultMode: { is: 'word', words: ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk', 'auto', 'bypassPermissions'], open: true },
      disableAutoMode: word('disable'),
      disableBypassPermissionsMode: word('disable'),
    }),
  ],
  ['remote', object({ defaultEnvironmentId: text })],
  [
    'sandbox',
    object({
      allowNestedUserNamespaces: flag,
      allowUnsandboxedCommands: flag,
      autoAllowBashIfSandboxed: flag,
      enabled: flag,
      enableWeakerNestedSandbox: flag,
      enableWeakerNetworkIsolation: flag,
      excludedCommands: texts,
      failIfUnavailable: flag,
      ignoreViolations: record(texts),
      // `ask`, and the other forms Claude Code takes beside it, are rewritten before this looks (`plainFilesystem`).
      filesystem: object({
        allowRead: texts,
        allowWrite: texts,
        ask: any,
        deny: { is: 'list', of: either(text, object({ path: text, access: any }, ['path'])) },
        denyRead: texts,
        denyWrite: texts,
      }),
      network: object({
        allowAllUnixSockets: flag,
        allowedDomains: texts,
        allowLocalBinding: flag,
        allowMachLookup: { is: 'list', of: { is: 'text', like: /^[^*]*\*?$/ } },
        allowUnixSockets: texts,
        deniedDomains: texts,
        httpProxyPort: { is: 'number' },
        socksProxyPort: { is: 'number' },
      }),
      credentials: object({
        files: secrets('path', { is: 'text', like: /./s }),
        envVars: secrets('name', { is: 'text', like: /^[A-Za-z_]\w*$/ }),
      }),
    }),
  ],
  ['skillListingBudgetFraction', { is: 'number', above: 0, max: 1 }],
  ['skillListingMaxDescChars', count],
  ['skillOverrides', record(word('on', 'name-only', 'user-invocable-only', 'off'))],
  ['spinnerVerbs', object({ mode: word('append', 'replace'), verbs: texts }, ['mode', 'verbs'])],
  ['statusLine', command({ padding: { is: 'number' }, hideVimModeIndicator: flag, refreshInterval: any })],
  ['tui', word('default', 'fullscreen')],
  ['voice', object({ enabled: flag, mode: word('hold', 'tap'), autoSubmit: flag })],
  ['workflowSizeGuideline', word('unrestricted', 'small', 'medium', 'large')],
  ['worktree', object({ baseRef: word('fresh', 'head'), sparsePaths: texts, symlinkDirectories: texts })],
]);

/** The shape of the dotted `key`, such as `sandbox.credentials.files.mode`; undefined when the table has none. */
export function shapeOf(key: string): Shape | undefined {
  const [first, ...rest] = key.split('.');
  return rest.reduce<Shape | undefined>(
    (s, k) => {
      const inner = s?.is === 'list' ? s.of : s;
      const o = inner?.is === 'either' ? inner.of.find((x) => x.is === 'object') : inner;
      return o?.is === 'object' && o.fields && Object.hasOwn(o.fields, k) ? o.fields[k] : undefined;
    },
    Object.hasOwn(SHAPES, first) ? SHAPES[first] : undefined,
  );
}

/** A value that doesn't fit, and is left out. */
export interface Misfit {
  /** Its dotted key. An entry of a list has the list's, and one under a name the file made up the object's. */
  key: string;
  /**
   * `file`: Claude Code refuses the file it is in. `value`: it leaves out this value only. `word`: a text the table
   * doesn't have, for a key with fixed words, so perhaps a new one: Claude Code may refuse the file or know it.
   */
  costs: 'file' | 'value' | 'word';
  /** An `ask` or `deny` rule or a hook was there. */
  rule?: true;
}

type Tell = (key: string, costs: Misfit['costs'], rule?: true) => void;

/** What `fit` gives for a value that has to go. */
const GONE = Symbol('gone');

/** `value` without what doesn't fit `shape`, or `GONE`; the value itself when all of it fits. */
function fit(value: unknown, shape: Shape, key: string, tell: Tell): unknown {
  const wrong = () => {
    tell(key, shape.soft ? 'value' : 'file');
    return GONE;
  };
  switch (shape.is) {
    case 'any':
      return value;
    case 'flag':
      return typeof value === 'boolean' || (shape.orNull && value === null) ? value : wrong();
    case 'text':
      return typeof value === 'string' && (!shape.like || shape.like.test(value)) ? value : wrong();
    case 'number':
      return typeof value === 'number' &&
        value >= (shape.min ?? -Infinity) &&
        value > (shape.above ?? -Infinity) &&
        value <= (shape.max ?? Infinity) &&
        (!shape.whole || Number.isInteger(value))
        ? value
        : wrong();
    case 'word':
      if ((shape.orNull && value === null) || (typeof value === 'string' && (shape.open || shape.words.includes(value)))) {
        return value;
      }
      if (typeof value !== 'string') {
        return wrong();
      }
      tell(key, 'word');
      return GONE;
    case 'either': {
      if (shape.of.some((s) => fit(value, s, key, () => undefined) === value)) {
        return value;
      }
      // The one of the same kind says what is wrong with it.
      const near = shape.of.find((s) => (Array.isArray(value) ? s.is === 'list' : isObject(value) ? s.is === 'object' : typeof value === 'string' && s.is === 'word'));
      return near ? fit(value, near, key, tell) : wrong();
    }
    case 'list': {
      if (!Array.isArray(value)) {
        return wrong();
      }
      const { of } = shape;
      return of ? kept(value, (v) => fit(v, of, key, tell)) : value;
    }
    case 'object': {
      if (!isObject(value) || shape.needs?.some((n) => !Object.hasOwn(value, n))) {
        return wrong();
      }
      const { fields = {}, each, needs } = shape;
      const out = within(value, (v, name) => (each ? fit(v, each, key, tell) : Object.hasOwn(fields, name) ? fit(v, fields[name], `${key}.${name}`, tell) : v));
      return needs?.some((n) => !Object.hasOwn(out, n)) ? GONE : out;
    }
    case 'rules':
      return rules(value, key, tell);
    case 'hooks':
      return hooks(value, key, tell);
    case 'marketplaces':
      return marketplaces(value, key, tell);
  }
}

/** `list` with each entry as `change` gives it, without the ones that are `GONE`; the same list when nothing changed. */
function kept(list: unknown[], change: (entry: unknown) => unknown): unknown[] {
  const out = list.map(change);
  return out.some((v, i) => v !== list[i]) ? out.filter((v) => v !== GONE) : list;
}

/** The same for the values of an object. */
function within(o: Json, change: (value: unknown, name: string) => unknown): Json {
  const out = Object.entries(o).map(([k, v]): [string, unknown] => [k, change(v, k)]);
  return out.some(([k, v]) => v !== o[k]) ? Object.fromEntries(out.filter(([, v]) => v !== GONE)) : o;
}

/**
 * `allow`, `ask` or `deny`. Claude Code leaves out an entry that is no text by itself, but refuses the file when it is no list. One
 * text of `ask` or `deny` still counts, as a list of one: it can only restrict.
 */
function rules(value: unknown, key: string, tell: Tell): unknown {
  const restricts = key !== 'permissions.allow';
  if (Array.isArray(value)) {
    return kept(value, (v) => {
      if (typeof v === 'string') {
        return v;
      }
      tell(key, 'value', restricts && v !== null ? true : undefined);
      return GONE;
    });
  }
  const one = restricts && typeof value === 'string';
  tell(key, 'file', restricts && !one && value !== null ? true : undefined);
  return one ? [value] : GONE;
}

/** The events whose hooks can guard the rules beside them: Claude Code refuses a file with one of these it can't read. */
const GUARDS = ['PreToolUse', 'PermissionRequest'];

const EVERY_HOOK = { if: text, timeout: { is: 'number', above: 0 }, statusMessage: text, once: flag } as const satisfies Record<string, Shape>;
const HOOKS: Readonly<Record<string, Shape>> = {
  command: object({ ...EVERY_HOOK, command: text, args: texts, async: flag, asyncRewake: flag, rewakeMessage: text, rewakeSummary: text, shell: word('bash', 'powershell') }, ['command']),
  prompt: object({ ...EVERY_HOOK, prompt: text, model: text, continueOnBlock: flag }, ['prompt']),
  agent: object({ ...EVERY_HOOK, prompt: text, model: text }, ['prompt']),
  http: object({ ...EVERY_HOOK, url: text, headers: record(text), allowedEnvVars: texts }, ['url']),
  mcp_tool: object({ ...EVERY_HOOK, server: text, tool: text, input: object() }, ['server', 'tool']),
};
const GROUP = object({ matcher: text, hooks: { is: 'list' } }, ['hooks']);

/** Whether `h` is a hook Claude Code takes. A type or shell the table doesn't have can only be told where it `guards`. */
function isHook(h: unknown, guards: boolean): boolean {
  if (!isObject(h) || typeof h.type !== 'string') {
    return false;
  }
  if (!Object.hasOwn(HOOKS, h.type)) {
    return !guards;
  }
  let ok = h.type !== 'http' || (typeof h.url === 'string' && URL.canParse(h.url));
  fit(h, HOOKS[h.type], '', (_, costs) => (ok &&= costs === 'word' && !guards));
  return ok;
}

/** The hooks, by event, without the groups and hooks that don't fit. An event Claude Code may not know stays as it is. */
function hooks(value: unknown, key: string, tell: Tell): unknown {
  if (!isObject(value)) {
    // A list with an object in it could be hooks that guard, so Claude Code refuses the file for that one.
    const some = Array.isArray(value) && value.some(isObject);
    tell(key, some ? 'file' : 'value', value !== null && !(Array.isArray(value) && !value.length) ? true : undefined);
    return GONE;
  }
  return within(value, (groups, event) => {
    if (groups === null) {
      return GONE; // As good as none, but it would take the other file's place in the merge.
    }
    const guards = GUARDS.includes(event);
    const wrong = () => {
      tell(`${key}.${event}`, guards ? 'file' : 'value', true);
      return GONE;
    };
    if (!Array.isArray(groups)) {
      return wrong();
    }
    return kept(groups, (g) => {
      if (!isObject(g) || fit(g, GROUP, '', () => undefined) !== g) {
        return wrong();
      }
      const all = g.hooks as unknown[];
      const fine = kept(all, (h) => (isHook(h, guards) ? h : wrong()));
      return fine === all ? g : fine.length ? { ...g, hooks: fine } : GONE;
    });
  });
}

/** The kinds of source Claude Code knows for a marketplace, and for a plugin listed in one. */
const SOURCES = ['url', 'github', 'git', 'npm', 'file', 'directory', 'skills-dir', 'hostPattern', 'pathPattern', 'settings'];
const PLUGIN_SOURCES = ['github', 'url', 'npm', 'git-subdir', 'archive', 'unsupported'];

/**
 * The marketplaces, by name. Claude Code leaves out a wrong one by itself, except for a kind of source it doesn't know: that
 * makes it refuse the file.
 */
function marketplaces(value: unknown, key: string, tell: Tell): unknown {
  if (!isObject(value)) {
    tell(key, 'value');
    return GONE;
  }
  const strange = (source: unknown, known: readonly string[]) => isObject(source) && typeof source.source === 'string' && !known.includes(source.source);
  return within(value, (market) => {
    const source = isObject(market) ? market.source : undefined;
    const plugins = isObject(source) && Array.isArray(source.plugins) ? (source.plugins as unknown[]) : [];
    if (!strange(source, SOURCES) && !plugins.some((p) => isObject(p) && strange(p.source, PLUGIN_SOURCES))) {
      return market;
    }
    tell(key, 'word');
    return GONE;
  });
}

/** `settings` without the values of the table's keys that don't fit; the same object when all do. */
export function fitted(settings: Json, misfit: (m: Misfit) => void): Json {
  const tell: Tell = (key, costs, rule) => misfit({ key, costs, ...(rule ? { rule } : {}) });
  return within(settings, (v, key) => (Object.hasOwn(SHAPES, key) ? fit(v, SHAPES[key], key, tell) : v));
}
