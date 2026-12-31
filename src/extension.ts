import { randomBytes, randomUUID } from 'crypto';
import { appendFileSync, existsSync, lstatSync, statSync } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AgentInfo, claudeNewSessionArgs, claudeResumeArgs, claudeStartArgs, listAgents, Overrides, userAgentsDir } from './agents';
import { EFFORTS, unsafeClaudeSessionId, userSetValue } from './claudeChat';
import { claudeDefaults, settingsFiles } from './claudeSettings';
import { CopilotAgentInfo, copilotTerminalAgentsDir, copilotTerminalHome, listCopilotAgents } from './copilotAgents';
import { e2eEnv, e2eRecord, honourE2eEnv } from './e2eEnv';
import {
  COPILOT_EFFORTS,
  copilotAgentRule,
  copilotEffortArgs,
  copilotMessageNeedsFile,
  copilotModelInputError,
  copilotSessionName,
  copilotTerminalArgs,
  isAutoModel,
  isCopilotAgent,
  isCopilotModel,
  shownCharacter,
  unsafeCopilotAgent,
  unsafeCopilotModel,
  unsafeCopilotSessionId,
  unsafeHandoffFolder,
  unsafeShellPath,
} from './copilotChat';
import { endsBackgroundText } from './copilotBackground';
import { chatBackgroundRenameMessage, chatReplyingRenameMessage, chatStepBeforeRename, copilotSessionDir, CopilotSessionOpenError, renameCopilotSession } from './copilotRename';
import { readCopilotTodos } from './copilotTodos';
import { formatRelative, isInside } from './format';
import { buildHandoff, collectHandoffFacts, collectTranscriptFacts } from './handoff';
import { copiedFolder, launchFolder, unsafeInCopiedFolder } from './launchFolder';
import { liveLabel, LiveSessions, liveWarning, readRunningTasks, registryDirFor, tasksOf } from './liveSessions';
import { GroupBy, projectName, projectPath, SessionModel, workspaceFolderPaths } from './model';
import { NewChatModeItem, newChatModeItems, settingValueFor } from './newChatMode';
import { runGit, thisComputer } from './programs';
import { isEmptyQuery, parseQuery, VaultRoleOf } from './query';
import { askFrom, ITEM_PICKER_CONTEXT, menuWebview, MenuView, RowPickers, SESSION_PICKER_CONTEXT, showFrom } from './rowPickers';
import { SessionInfo, SessionSource } from './sessionParser';
import { defaultCopilotDir, defaultProjectsDir, defaultVsCodeUserDirs, SessionStore, SourceRoots, sortTime, writeCustomTitle } from './sessionStore';
import { canRename, canResumeIn, continueFolderWarning, CONTINUE_TARGETS, ContinueTarget, folderOpenHere, isClaude, oneClickContinueTarget, sessionKey, SOURCE_IDS, SOURCES, sourceOf, toSources, vscodeChatHandoff } from './sources';
import { parseTranscriptFor } from './transcripts';
import { OverviewPanel } from './overviewPanel';
import { SESSION_VAULT_ITEM_COMMAND, SidebarView } from './sidebarView';
import { debounceWithMaxWait } from './subagentProgress';
import { itemSessionViews, SessionVaultLinks, vaultMark, VAULT_STATUS_ICONS, vaultRoleOf, vaultStatusWord } from './vaultSessionLinks';
import { parseItemKey } from './vaultItemModel';
import { COMMENT_AUTHOR_SETTING } from './vaultItemEdits';
import { VaultItemEditor } from './vaultItemEditor';
import { FOCUS_ITEM_PANEL_COMMAND, focusEditor, VaultItemPanels } from './vaultItemPanel';
import {
  START_WORKER_COMMAND,
  START_WORKER_IN_SETTING,
  WORKER_PROJECTS_SETTING,
  WORKER_USAGE_WARN_FIVE_HOUR_SETTING,
  WORKER_USAGE_WARN_WEEKLY_SETTING,
  WORKER_WORKTREE_SETTING,
} from './vaultWorker';
import { threshold, WORKER_USAGE_MAX_AGE_MS, WORKER_USAGE_WARN_DEFAULTS } from './workerUsageGate';
import { WorkerSettingsFiles } from './vaultWorkerFiles';
import { WorkerStarter } from './vaultWorkerStart';
import { WorkerRepoSettings } from './workerRepoSettings';
import { discardUnusedWorktree } from './workerWorktrees';
import { readIfThere, repoTrusted } from './workerSettings';
import { gh, registerWorkerWorktrees, workerGit, worktreeRecords } from './workerWorktreesWiring';
import { OPEN_VAULT_ITEM_COMMAND, VAULT_ROW_MENU } from './vaultRowMenu';
import { ADD_AGENTS_COMMAND, ADD_PROJECT_COMMAND, AgentAdder } from './vaultAgentsCommand';
import { ProjectAdder } from './vaultProjectCommand';
import { AgentTailor, TAILOR_AGENTS_COMMAND } from './vaultTailorCommand';
import { CREATE_VAULT_COMMAND, VaultCreator } from './vaultCreateCommand';
import { OPEN_VAULT_TAB_COMMAND, VaultTab } from './vaultTab';
import { revealVaultViewOnFirstFolder, VaultView } from './vaultView';
import {
  ClaudeCommand,
  claudeCommand,
  ClaudeCommandEnv,
  ClaudeShell,
  claudeShell,
  ClaudeStart,
  claudeStartRefusal,
  copilotCommand,
  copilotShell,
  pathRefusal,
  scriptMessageNeedsFile,
  scriptSafeName,
  typedThroughOtherScript,
  unsafeInScript,
} from './terminalCommand';
import { setsVariable, TerminalEnvSettings } from './terminalEnv';
import { keptWarmStatus, keptWarmSummary } from './keepWarmView';
import { ComposerTarget, logChat, registerEditContentProvider, registerGitContentProvider, timeOfDay, TranscriptPanels } from './transcriptPanel';
import { requireOnOwnRepo, terminalGitEnv } from './vaultGitEnv';
import { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH, VaultModules } from './vaultHost';
import { personalVaultConfirmed, VaultConfigFile, VaultInjection } from './vaultInjection';
import {
  COPILOT_INSTRUCTIONS_DIRS,
  copilotMcpConfigArgs,
  copilotMcpConfigTyped,
  copilotResumeLineWithConfig,
  FolderProbe,
  GIVE_TO_SESSIONS_SETTING,
  mcpConfigArgs,
  realFolder,
  resumeLineWithConfig,
  terminalInstructionsDirs,
  VAULT_FOLDER_SETTING,
} from './vaultServer';

const CONFIG = 'claudeSessions';
const CLAUDE_CODE_EXTENSION = 'anthropic.claude-code';
/** This extension's id (publisher.name in package.json), as the Settings editor's `@ext:` filter takes it. */
const EXTENSION_ID = 'rellik92j.sessionsai';
/** A session written to this recently counts as active (matches the sidebar's live dot). */
const LIVE_MS = 3 * 60 * 1000;
/** How often Claude Code's registry of running sessions is re-read, to notice a process that has gone without a trace. */
const LIVE_POLL_MS = 10_000;
/** How long every watched log must be quiet before the changed ones are read again; a session at work writes in bursts. */
const LOG_RELOAD_DELAY_MS = 1500;
/**
 * The longest a changed log waits for that quiet. One timer serves every session, so without a limit a single busy one
 * would keep all the others from being brought up to date. A pass checks every log and parses the changed ones again, a
 * session's main log and its subagents' each by itself (subagentLogs.ts). A main log takes up to about 0.8 s, so at most
 * one pass every 5 s.
 */
const LOG_RELOAD_MAX_WAIT_MS = 5000;
/** Where the plan usage limits a chat last read are kept (globalState), so every window and the next start show them. */
const USAGE_LIMITS_KEY = 'usageLimits';
/** Where the login's billing last learned (a subscription's plan, or API) is kept (globalState), for the same reason. */
const USAGE_BILLING_KEY = 'usageBilling';
/** Where the slash commands Claude Code last listed are kept, by folder (globalState), for the `/` menu in Chat here. */
const SLASH_COMMANDS_KEY = 'slashCommands';

function config() {
  return vscode.workspace.getConfiguration(CONFIG);
}

function isUri(x: unknown): x is vscode.Uri {
  return !!x && typeof (x as vscode.Uri).fsPath === 'string';
}

function projectsDir(): string {
  return config().get<string>('projectsDir')?.trim() || defaultProjectsDir();
}

/** Folders of GitHub Copilot CLI and VS Code Chat sessions, from the settings or the defaults. */
function sourceRoots(): SourceRoots {
  const vscodeUserDir = config().get<string>('vscodeUserDir')?.trim();
  return {
    copilotDir: config().get<string>('copilotDir')?.trim() || defaultCopilotDir(),
    vscodeUserDirs: vscodeUserDir ? [vscodeUserDir] : defaultVsCodeUserDirs(),
  };
}

const hasClaudeCode = () => !!vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION);

/**
 * Matches the Claude Code extension's "Open in Terminal": a terminal tab in the editor area with the Claude logo. Every
 * terminal that starts Claude Code or Copilot CLI is made with these, so its folder goes through launchFolder here.
 * VS Code also upper-cases a terminal's drive letter before the shell starts, but that is VS Code's choice to change.
 */
function claudeTerminalOptions(name: string, cwd: string | undefined, iconPath?: vscode.TerminalOptions['iconPath']): vscode.TerminalOptions {
  const inEditor = config().get<string>('terminalLocation', 'editor') === 'editor';
  const claudeCode = vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION);
  return {
    name,
    cwd: cwd && launchFolder(cwd),
    iconPath:
      iconPath ??
      (claudeCode
        ? vscode.Uri.joinPath(claudeCode.extensionUri, 'resources', 'claude-logo.svg')
        : new vscode.ThemeIcon('comment-discussion')),
    location: inEditor ? { viewColumn: vscode.ViewColumn.Beside } : vscode.TerminalLocation.Panel,
  };
}

/** The command that resumes a CLI session (Claude Code or GitHub Copilot CLI). */
function resumeCommand(session: SessionInfo): string {
  const command = isClaude(session)
    ? config().get<string>('claudeCommand', 'claude') || 'claude'
    : config().get<string>('copilotCommand', 'copilot') || 'copilot';
  return `${command} --resume ${session.id}`;
}

/**
 * What Copy Resume Command puts on the clipboard, and what the transcript's ⌄ menu shows beside it: the resume command
 * after a `cd` to the session's folder. The folder's drive letter is upper-cased on Windows: cmd.exe keeps
 * `cd "c:\..."` as typed, so `claude` would start in `c:\...` (see launchFolder), and a `\` at its
 * end is dropped (see copiedFolder). A folder a shell could act on (unsafeInCopiedFolder) is left out with its `cd`,
 * and Copy Resume Command says so.
 */
function copyableResumeCommand(session: SessionInfo): string {
  const cwd = copiedFolder(projectPath(session));
  return cwd && unsafeInCopiedFolder(cwd) === undefined ? `cd "${cwd}" && ${resumeCommand(session)}` : resumeCommand(session);
}

/**
 * True, after saying why, when the session is a CLI one (Claude Code or Copilot CLI) whose id must not go on a
 * command line (see unsafeClaudeSessionId and unsafeCopilotSessionId). Resume, Continue in terminal, Send to it in a
 * terminal and Copy Resume Command all put the id on one; Chat here makes the same check where it starts a process. VS
 * Code chats have no command line, so they are never refused.
 */
function refusesUnsafeId(session: SessionInfo): boolean {
  const source = sourceOf(session);
  const unsafe =
    source === 'copilot-cli' ? unsafeCopilotSessionId(session.id) : source === 'claude' ? unsafeClaudeSessionId(session.id) : undefined;
  if (unsafe) {
    vscode.window.showErrorMessage(unsafe);
  }
  return !!unsafe;
}

/**
 * True, after saying why, when `model` is a Copilot CLI model id isCopilotModel refuses. Resume with a message and
 * Continue in Copilot CLI type the model into a shell, so such an id is never sent and nothing starts. No model
 * (Default) is never refused.
 */
function refusesUnsafeCopilotModel(model: string | undefined): boolean {
  if (!model || isCopilotModel(model)) {
    return false;
  }
  vscode.window.showErrorMessage(unsafeCopilotModel(model));
  return true;
}

/** The same for an agent's name, which is typed into the same shells (isCopilotAgent). `other` is what copilotTyped said. */
function refusesUnsafeCopilotAgent(agent: string | undefined, other: boolean): boolean {
  if (!agent || isCopilotAgent(agent, undefined, other)) {
    return false;
  }
  vscode.window.showErrorMessage(unsafeCopilotAgent(agent, other));
  return true;
}

/** The folder in the temporary folder that handoffs and messages for a command line go in. */
const handoffDir = () => path.join(os.tmpdir(), 'claude-sessions-handoffs');

/**
 * The folder Continue in Copilot CLI and Resume with a message put a file in, for the line typed into a shell to name;
 * or undefined, after saying why, when its path has a character a shell could act on (unsafeShellPath), or with `other`
 * (typedThroughOther) one that a script could. Nothing is written, read or started then: there is no fallback folder, since
 * any other one sits under the same profile.
 */
function copilotHandoffDir(other: boolean): string | undefined {
  const dir = handoffDir();
  const inShell = unsafeShellPath(dir);
  const unsafe = inShell ?? unsafeShellPath(dir, undefined, other);
  if (unsafe !== undefined) {
    vscode.window.showErrorMessage(unsafeHandoffFolder(dir, unsafe, inShell === undefined));
    return undefined;
  }
  return dir;
}

/** True when the session's log is still on disk; otherwise false, after saying so. Copy Log Path and Reveal Log use it. */
function logExists(session: SessionInfo): boolean {
  if (session.filePath && existsSync(session.filePath)) {
    return true;
  }
  vscode.window.showWarningMessage(`This session's log is no longer there${session.filePath ? ` (${session.filePath})` : ''}.`);
  return false;
}

/**
 * End-to-end tests only (docs/dev/e2e.md): a file Reveal Log appends a `reveal-log` line to instead of opening the
 * system's file manager, which the test window cannot see or close. Unset for every user, and ignored in production
 * mode (e2eEnv, SA-256).
 */
const REVEAL_STAND_IN_ENV = 'SESSIONSAI_E2E_REVEAL';

/** Shows the file selected in the system's file manager (Explorer, Finder, or the desktop's own). */
async function revealInOS(file: string): Promise<void> {
  const record = e2eEnv(REVEAL_STAND_IN_ENV);
  if (record) {
    appendFileSync(record, JSON.stringify({ t: Date.now(), event: 'reveal-log', file }) + '\n');
    return;
  }
  await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
}

/**
 * What the user has said yes to in one click that starts a session in a terminal. It goes with the start when that starts
 * over because something else took the session meanwhile (takenMeanwhile), so nothing is asked twice (SA-619).
 */
interface Answered {
  /** End the chat, by waiting for its reply, stopping it, or ending an idle one. */
  endChat?: boolean;
  /** Go ahead with the session open in another Claude Code process. */
  anyway?: boolean;
}

/**
 * The transcript's ⌄ menu entries after the tools (SA-122): copy the resume command (a CLI session only), copy the
 * log's path and show the log in the file manager (while the log is on disk). Each value is the command it runs.
 */
type SessionCopyCommand = 'copyResumeCommand' | 'copyLogPath' | 'revealLog';

function sessionCopyPicks(session: SessionInfo): { label: string; description?: string; value: SessionCopyCommand }[] {
  const hasLog = !!session.filePath && existsSync(session.filePath);
  return [
    ...(sourceOf(session) === 'vscode-chat'
      ? []
      : [{ label: '$(terminal) Copy resume command', description: copyableResumeCommand(session), value: 'copyResumeCommand' as const }]),
    ...(hasLog
      ? [
          { label: '$(copy) Copy log path', description: path.basename(session.filePath), value: 'copyLogPath' as const },
          { label: '$(folder-opened) Reveal log in file explorer', value: 'revealLog' as const },
        ]
      : []),
  ];
}

/**
 * VS Code's own address for a chat stored in a workspace: vscode-chat-session://local/<base64url session id>. Opening it
 * shows the chat in an editor, but only in the window whose workspace the chat belongs to.
 */
function chatSessionUri(id: string): vscode.Uri {
  const encoded = Buffer.from(id, 'utf8').toString('base64url');
  return vscode.Uri.from({ scheme: 'vscode-chat-session', authority: 'local', path: `/${encoded}` });
}

/**
 * The folder for a Claude Code terminal whose session's folder is gone, when finding `claude` depends on it (SA-532):
 * the first workspace folder, else the home folder. The `terminal.integrated.cwd` setting is not read, since VS Code
 * ignores it for a terminal an extension makes.
 */
function defaultTerminalFolder(): string {
  const first = vscode.workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file')?.uri.fsPath;
  return launchFolder(first && existsSync(first) ? first : os.homedir());
}

/** VS Code's settings for a terminal's environment, as they are for this platform. */
function terminalEnvSettings(): TerminalEnvSettings {
  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
  const get = (what: string) => vscode.workspace.getConfiguration(`terminal.integrated.${what}`).get(platform);
  return { env: get('env'), defaultProfile: get('defaultProfile'), profiles: get('profiles') };
}

/** What a command setting is looked up against, for a terminal in `cwd`. */
function claudeCommandEnv(cwd: string | undefined): ClaudeCommandEnv {
  return {
    ...thisComputer(),
    cwd,
    chooseCwd: defaultTerminalFolder,
    env: process.env,
    folders: (vscode.workspace.workspaceFolders ?? []).map((f) => ({ name: f.name, path: f.uri.scheme === 'file' ? f.uri.fsPath : undefined })),
  };
}

/** How the copilotCommand setting starts Copilot CLI as the process of a terminal in `cwd`. */
function copilotForTerminal(cwd: string | undefined): ClaudeCommand {
  return copilotCommand(config().get<string>('copilotCommand', 'copilot'), { ...claudeCommandEnv(cwd), otherPath: setsVariable('PATH', terminalEnvSettings()) });
}

/**
 * Whether the line typed into a terminal in `cwd` for `tool` may reach a script that puts quotes of its own round its
 * arguments (typedThroughOtherScript, SA-565), so that less may go on it. Asked once per start, before the start asks,
 * makes or ends anything, and handed on from there.
 */
function typedThroughOther(tool: 'claude' | 'copilot', cwd: string | undefined): boolean {
  return typedThroughOtherScript(config().get<string>(`${tool}Command`, tool), tool, claudeCommandEnv(cwd));
}

/**
 * The copilotCommand setting as it is typed, and what typedThroughOther says of it. Read together, once per start, so that a
 * setting changed while the start asks something can't put a line made for one command after another.
 */
function copilotTyped(cwd: string | undefined): { command: string; other: boolean } {
  const command = config().get<string>('copilotCommand', 'copilot') || 'copilot';
  return { command, other: typedThroughOtherScript(command, 'copilot', claudeCommandEnv(cwd)) };
}

/** A session's folder, or undefined when it is gone. */
function existingFolder(session: SessionInfo): string | undefined {
  const cwd = projectPath(session);
  return cwd && existsSync(cwd) ? cwd : undefined;
}

/**
 * The folder a CLI session resumes in, or undefined when it is gone, after warning that resuming may then fail: each
 * CLI looks its sessions up by folder.
 */
function resumeFolder(session: SessionInfo): string | undefined {
  const cwd = existingFolder(session);
  if (cwd) {
    return cwd;
  }
  vscode.window.showWarningMessage(
    `The session's folder no longer exists (${projectPath(session) || 'unknown'}). ${SOURCES[sourceOf(session)].label} looks sessions up by folder, so resuming may fail.`,
  );
  return undefined;
}

/**
 * A terminal whose own process is the session's CLI (Claude Code, or Copilot CLI for Continue in terminal, SA-335),
 * started as `shell` says, in `cwd` unless `shell` has a folder of its own, named for the session. `editorLocation`, when
 * given, is which editor group it opens in while `claudeSessions.terminalLocation` is `editor`; with `panel` the terminal
 * opens in the panel all the same.
 */
function resumeTerminal(
  session: SessionInfo,
  cwd: string | undefined,
  shell: Pick<vscode.TerminalOptions, 'shellPath' | 'shellArgs' | 'cwd' | 'env'>,
  editorLocation?: vscode.TerminalEditorLocationOptions,
): vscode.Terminal {
  const options = claudeTerminalOptions(
    `${SOURCES[sourceOf(session)].label} · ${session.title.slice(0, 40)}`,
    cwd,
    isClaude(session) ? undefined : new vscode.ThemeIcon(SOURCES[sourceOf(session)].icon),
  );
  const inPanel = options.location === vscode.TerminalLocation.Panel;
  return vscode.window.createTerminal({
    ...options,
    location: editorLocation && !inPanel ? editorLocation : options.location,
    ...shell,
  });
}

/**
 * Where Continue in terminal opens its terminal (SA-219) while `claudeSessions.terminalLocation` is `editor`: an editor
 * tab in the group beside the transcript, so going between the two is a tab click. ViewColumn.Beside is beside the
 * active group, which is the transcript's when its ⌃ menu was used; if another editor has been made active since (while
 * a reply finished, say), the column after the transcript's is used instead, or the transcript's own group when it is
 * already in the last column there is. With no transcript to go by, beside the active group.
 */
function besideTranscript(
  transcript: { active: boolean; viewColumn?: vscode.ViewColumn } | undefined,
): vscode.TerminalEditorLocationOptions {
  const column = transcript?.viewColumn;
  if (!transcript || transcript.active || column === undefined || column < 1) {
    return { viewColumn: vscode.ViewColumn.Beside };
  }
  return { viewColumn: column < 9 ? ((column + 1) as vscode.ViewColumn) : column };
}

/** `git status --short --branch` in the folder, or undefined when it isn't a repository or git isn't available. */
function gitStatus(cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    runGit(['status', '--short', '--branch'], { cwd, timeout: 5000, windowsHide: true }, (err, stdout) =>
      resolve(err ? undefined : stdout),
    );
  });
}

export function activate(context: vscode.ExtensionContext): void {
  // The e2e stand-in variables count only when the extension is loaded for development or tests (SA-245).
  honourE2eEnv(context.extensionMode === vscode.ExtensionMode.Development || context.extensionMode === vscode.ExtensionMode.Test);
  const store = new SessionStore(projectsDir(), sourceRoots());
  const model = new SessionModel(store);
  // The tool last chosen in a transcript's message box, per kind of session; it is where the next message goes.
  const composerKey = (s: SessionSource) => `composerTarget.${s}`;
  const composerTarget = (s: SessionSource) => context.globalState?.get<ComposerTarget>(composerKey(s));
  // One terminal per session, so resuming twice focuses the running CLI instead of starting a second one.
  const sessionTerminals = new Map<string, vscode.Terminal>();
  const openTerminal = (session: SessionInfo) => {
    const t = sessionTerminals.get(sessionKey(session));
    return t && t.exitStatus === undefined ? t : undefined;
  };
  // Claude Code's registry of running processes, beside the projects folder: which sessions are open where.
  const live = new LiveSessions(() => registryDirFor(store.projectsDir));
  // The agent vault's MCP server for the Claude Code (SA-430) and Copilot CLI (SA-431) processes started from here;
  // nothing while it is off.
  const vault = new VaultInjection(context, logChat);
  // The agent vault for the vault views (SA-433): one per window. Creating it loads nothing; host.cjs is required from
  // the extension's folder on the first view's acquire(), and the vault is watched only while a view holds it.
  const loadVaultHost = (): VaultModules['host'] =>
    requireOnOwnRepo(path.join(context.extensionUri.fsPath, BUNDLED_HOST_PATH)) as VaultModules['host'];
  const vaultProbe: FolderProbe = {
    isDirectory: (p) => !!statSync(p, { throwIfNoEntry: false })?.isDirectory(),
    isFile: (p) => !!statSync(p, { throwIfNoEntry: false })?.isFile(),
  };
  agentVaultHost = new AgentVaultHost({
    load: (): VaultModules => ({
      host: loadVaultHost(),
      rules: require(path.join(context.extensionUri.fsPath, BUNDLED_RULES_PATH)),
    }),
    folder: () => vscode.workspace.getConfiguration(CONFIG).get<string>(VAULT_FOLDER_SETTING, '') ?? '',
    probe: vaultProbe,
    personalOk: (folder) => personalVaultConfirmed(context.globalState, folder),
    log: logChat,
  });
  // Sessions and vault items, both ways (SA-437): the sessions sidebar holds the vault while it shows (and a folder is
  // set), once its sessions are drawn; the rows, the transcripts and the item panels read the links from here.
  const vaultLinks = new SessionVaultLinks({
    host: agentVaultHost,
    sessions: () => model.allSessions,
    folder: () => vscode.workspace.getConfiguration(CONFIG).get<string>(VAULT_FOLDER_SETTING, '') ?? '',
  });
  context.subscriptions.push({ dispose: () => vaultLinks.dispose() });
  /** Whether something is at `p`; true also when that can't be told. */
  const isThere = (p: string): boolean => {
    try {
      return !!lstatSync(p, { throwIfNoEntry: false });
    } catch {
      return true;
    }
  };
  // The workers' `--settings` files, Chat here and terminal alike: only a path goes on a command line (SA-438). Which
  // folders get them, at the first start and each later one, is decided in one place (SA-604).
  const workerSettingsDir = context.globalStorageUri && path.join(context.globalStorageUri.fsPath, 'worker-settings');
  const workerFiles = new WorkerSettingsFiles(workerSettingsDir, logChat);
  const workerRecords = worktreeRecords(context, logChat);
  const workerSettings = new WorkerRepoSettings({
    records: workerRecords.all,
    files: workerFiles,
    readFile: (p) => readIfThere(p),
    isThere,
    realFolder,
    trusted: (repo) => repoTrusted(realFolder(repo)),
    git: workerGit,
    userFile: () => settingsFiles(undefined).user,
    askManaged: () => transcripts.askManagedTier(),
    managed: () => transcripts.managedTier(),
    log: logChat,
    warn: (text) => void vscode.window.showWarningMessage(text),
  });
  const transcripts: TranscriptPanels = new TranscriptPanels(context.extensionUri, hasClaudeCode, model, composerTarget, {
    vaultLinks: {
      chip: (s, run) => vaultLinks.chip(s, run),
      handoff: (key) => vaultLinks.handoff(key),
      openHref: (key, href) => vaultItems.openHref(key, href),
      onDidChange: (listener) => vaultLinks.onDidChange(listener),
    },
    vaultServer: {
      inline: (opts) => vault.inline(opts),
      fileNow: () => vault.fileNow(),
      copilotEnv: (file) => vault.copilotEnv(file, process.env[COPILOT_INSTRUCTIONS_DIRS]),
      unsafePath: (file, ch) => vault.unsafePath(file, ch),
      record: (id, rec) => void vault.record(id, rec),
      lookup: (id) => vault.lookup(id),
    },
    workerSettings,
    rememberTarget: (s, target) => void context.globalState?.update(composerKey(s), target),
    terminalFor: openTerminal,
    continueInTerminal: (s, overrides, transcript) => continueInTerminal(s, overrides, transcript),
    live,
    limits: {
      load: () => context.globalState?.get(USAGE_LIMITS_KEY),
      save: (limits) => void context.globalState?.update(USAGE_LIMITS_KEY, limits),
    },
    billing: {
      load: () => context.globalState?.get(USAGE_BILLING_KEY),
      save: (billing) => void context.globalState?.update(USAGE_BILLING_KEY, billing),
    },
    commands: {
      load: () => context.globalState?.get(SLASH_COMMANDS_KEY),
      save: (stored) => void context.globalState?.update(SLASH_COMMANDS_KEY, stored),
    },
    // Keep-warm's pings and claims, shared with the other windows.
    shared: context.globalState,
    windowId: vscode.env.sessionId,
    // Edit, then allow's editable copies of Claude's proposals: the extension's own folder, outside every workspace.
    editsFolder: context.globalStorageUri && path.join(context.globalStorageUri.fsPath, 'proposed-edits'),
  });
  disposeChats = () => transcripts.dispose();
  const overview = new OverviewPanel(context.extensionUri, model);

  /**
   * A session a transcript tab is chatting with has a writer already; resuming it elsewhere as well would fork its log
   * (doc section 8). Asks to end the chat first; while Claude is still replying there, offers to wait for the reply or
   * to stop it now. True when the session is free to resume. `ask`: false when the tab's own action is what ends the
   * chat (Continue in terminal, SA-218), so an idle chat ends without asking; a running reply is still asked about, and so
   * is what the chat has running in the background, which ends with it.
   * `view`: the sidebar, when its menu was used. It has the keyboard again when the user gives up or chooses to wait.
   * `answered`: what the user said yes to in this click. Once that is to end the chat, one that a message has started
   * since is not asked about again: its reply is waited for.
   * Keep Chatting is first in both questions, so that a stray key does nothing (askFrom).
   */
  const freeFromChat = async (session: SessionInfo, ask = true, view?: MenuView, answered: Answered = {}): Promise<boolean> => {
    if (!transcripts.chatHolds(session)) {
      return true;
    }
    const tool = SOURCES[sourceOf(session)].label;
    const who = SOURCES[sourceOf(session)].assistant;
    const KEEP = 'Keep Chatting';
    const background = transcripts.chatBackground(session);
    if (transcripts.chatReplying(session)) {
      const WAIT = 'Wait for the Reply';
      const STOP = 'Stop It Now';
      const choice = answered.endChat
        ? WAIT
        : await askFrom(
            view,
            () =>
              vscode.window.showWarningMessage(
                `${who} is still replying in the chat with "${session.title}". Resuming it somewhere else before the reply ends would put two ${tool} processes on one session, and they fork its log. Wait for the reply to finish, or stop it now (the reply ends where it is).${endsBackgroundText(background)}`,
                { modal: true },
                KEEP,
                WAIT,
                STOP,
              ),
            (answer) => answer !== STOP,
            true,
          );
      answered.endChat = choice === STOP || choice === WAIT;
      if (choice === STOP) {
        await transcripts.endChat(session, true);
        return true;
      }
      if (choice !== WAIT) {
        return false;
      }
      const ending = transcripts.endChat(session);
      // The reply may take a while: the action goes ahead once it has finished and the chat process has exited.
      return vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Waiting for ${who} to finish replying in "${session.title}"…`, cancellable: true },
        (_progress, token) =>
          new Promise<boolean>((resolve) => {
            const sub = token.onCancellationRequested(() => {
              sub.dispose();
              resolve(false);
            });
            void ending.then(() => {
              sub.dispose();
              resolve(!token.isCancellationRequested);
            });
          }),
      );
    }
    if ((!ask && !background) || answered.endChat) {
      await transcripts.endChat(session);
      return true;
    }
    const END = ask ? 'End Chat and Resume' : 'End Chat and Continue';
    const choice = await askFrom(
      view,
      () =>
        vscode.window.showWarningMessage(
          ask
            ? `"${session.title}" is being chatted with in its transcript tab. Resuming it somewhere else at the same time would put two ${tool} processes on one session, and they fork its log.${endsBackgroundText(background)}`
            : `Continuing "${session.title}" in a terminal ends the chat in its transcript tab.${endsBackgroundText(background)}`,
          { modal: true },
          KEEP,
          END,
        ),
      (answer) => answer !== END,
      true,
    );
    if (choice !== END) {
      return false;
    }
    answered.endChat = true;
    await transcripts.endChat(session);
    return true;
  };

  /**
   * A session open in another Claude Code process (a terminal, even one idle at its prompt with subagents still
   * running) would get a second writer, and its log forks (doc section 8). Asks first, naming what runs there; `verb`
   * is the button ("Resume" gives "Resume Anyway", after a "Don't Resume" that does nothing) and `doing` what the action
   * does ("Resuming it here as well"). True when the session is not live elsewhere, or the user goes ahead anyway. `view` and `answered` as for freeFromChat.
   */
  const notLiveElsewhere = async (session: SessionInfo, verb: string, doing: string, view?: MenuView, answered: Answered = {}): Promise<boolean> => {
    if (!isClaude(session) || answered.anyway) {
      return true;
    }
    await live.refresh();
    const elsewhere = transcripts.liveElsewhere(session);
    if (!elsewhere.length) {
      return true;
    }
    const log = await fs.readFile(session.filePath, 'utf8').catch(() => '');
    const anyway = `${verb} Anyway`;
    const warning = liveWarning(session.title, elsewhere[0], tasksOf(await readRunningTasks(log, session.filePath, session.id), elsewhere[0], live.forSession(session.id)), doing);
    const choice = await askFrom(view, () => vscode.window.showWarningMessage(warning, { modal: true }, `Don't ${verb}`, anyway), (answer) => answer !== anyway);
    answered.anyway = choice === anyway;
    return answered.anyway;
  };

  /**
   * What a start of `session`'s Claude Code in a terminal waits for before it checks that nothing else has the session: in
   * a worker's worktree git is asked about the repo's settings (SA-604), so that wait doesn't come between those checks and
   * the start. Undefined in any other folder, and with the session's terminal open, which is only brought forward.
   */
  const askRepoFirst = (session: SessionInfo): Promise<void> | undefined =>
    isClaude(session) && !openTerminal(session) ? workerSettings.prepare(existingFolder(session)) : undefined;
  /**
   * Whether a terminal or a chat here has the session: the last look of every start in a terminal, in the very step that
   * opens it and puts it in sessionTerminals (SA-604, SA-619). Every start waits after its checks, for the list of running
   * processes at least, and starts that wait at the same time go on side by side, a chat's too (chatSend): two that wait
   * for one reply to end both find the session free. The one that comes second starts over and finds what has it. That
   * ends: an open terminal is only brought forward, and a chat is asked about or waited for.
   */
  const takenMeanwhile = (session: SessionInfo): boolean => !!openTerminal(session) || transcripts.chatHolds(session);

  /**
   * Commands receive a SessionInfo (from the transcript page or quick pick), a webview context
   * object with a sessionId (right-click in the sidebar), or nothing (command palette).
   */
  const toSession = (arg: unknown): SessionInfo | undefined => {
    if (arg && typeof arg === 'object') {
      if ('filePath' in arg && 'id' in arg) {
        return arg as SessionInfo;
      }
      if ('sessionKey' in arg && typeof arg.sessionKey === 'string') {
        return model.find(arg.sessionKey);
      }
      if ('sessionId' in arg && typeof arg.sessionId === 'string') {
        return model.find(arg.sessionId);
      }
    }
    return undefined;
  };

  const setConfig = (key: string, value: unknown) =>
    config().update(key, value, vscode.ConfigurationTarget.Global);

  const sessionPickers = new RowPickers(SESSION_PICKER_CONTEXT);
  const sidebar = new SidebarView(
    context.extensionUri,
    model,
    setConfig,
    hasClaudeCode,
    (s) => {
      const p = transcripts.liveElsewhere(s)[0];
      return p && { label: liveLabel(p), busy: p.status === 'busy' };
    },
    (s) => transcripts.keepWarmCard(s),
    // A transcript tab opened before this click or key leaves the keyboard in the sidebar when its page loads.
    () => transcripts.focusMovedElsewhere(),
    { chip: (s) => vaultLinks.chip(s), want: (on) => vaultLinks.want(on) },
    sessionPickers,
    logChat,
  );
  /** The sidebar, when a command's argument says it came from a session's right-click menu (SA-528) or card (SA-542) there. */
  const menuView = (arg: unknown): MenuView | undefined => (menuWebview(arg) === SidebarView.viewId ? sidebar.keyboard : undefined);
  // The vault opened, closed or changed: the rows' item tags follow.
  context.subscriptions.push(vaultLinks.onDidChange(() => sidebar.postState()));
  // Keep-warm: the cards' cache tags and right-click entries, and the status bar item while any session is kept warm.
  const keepWarmItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  keepWarmItem.name = 'SessionsAI: Prompt Caches Kept Warm';
  keepWarmItem.command = 'claudeSessions.stopKeepingSessionsWarm';
  const updateKeepWarmStatus = () => {
    const kept = transcripts.keptWarmSessions();
    const text = keptWarmStatus(kept.map((k) => k.kept));
    void vscode.commands.executeCommand('setContext', 'claudeSessions.keepingWarm', !!text);
    if (!text) {
      keepWarmItem.hide();
      return;
    }
    keepWarmItem.text = `$(flame) ${text}`;
    keepWarmItem.tooltip = `${kept.map(({ kept: k, session }) => `${session?.title ?? k.sessionId}: ${keptWarmSummary(k, timeOfDay)}`).join('\n')}\n\nClick to see them or stop keeping them warm.`;
    keepWarmItem.show();
  };
  context.subscriptions.push(
    keepWarmItem,
    transcripts.onDidChangeKeepWarm(() => {
      updateKeepWarmStatus();
      sidebar.postState();
    }),
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SidebarView.viewId, sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  // The Agent Vault view (SA-434): it holds the vault only while visible, so a collapsed view loads nothing.
  // One editor for the view, the vault's tab and the item panels, so an item has one edit running at a time (SA-498).
  const vaultEditor = new VaultItemEditor({ host: agentVaultHost, log: logChat });
  const vaultRowPickers = new RowPickers();
  const vaultItemPickers = new RowPickers(ITEM_PICKER_CONTEXT);
  viewPickers = [sessionPickers, vaultRowPickers, vaultItemPickers];
  const vaultView = new VaultView(context.extensionUri, agentVaultHost, { editor: vaultEditor, pickers: vaultRowPickers }, logChat);
  // The whole vault in an editor tab (SA-496): one per window, holding the vault while visible.
  const vaultTab = new VaultTab({
    extensionUri: context.extensionUri,
    host: agentVaultHost,
    editor: vaultEditor,
    folder: () => vscode.workspace.getConfiguration(CONFIG).get<string>(VAULT_FOLDER_SETTING, '') ?? '',
    log: logChat,
  });
  // Create Agent Vault… (SA-499), from the palette and from the page the view and the tab show while no folder is set.
  const vaultCreator = new VaultCreator({ extensionRoot: context.extensionUri.fsPath, service: () => loadVaultHost().VaultService, probe: vaultProbe, addAgents: (made) => void agentAdder.run(undefined, made), log: logChat });
  // The item panels (SA-435): one per item, from a row or from the palette, each holding the vault while visible.
  const vaultItems = new VaultItemPanels({
    extensionUri: context.extensionUri,
    host: agentVaultHost,
    editor: vaultEditor,
    pickers: vaultItemPickers,
    memento: context.globalState,
    unsentDir: context.globalStorageUri && path.join(context.globalStorageUri.fsPath, 'vault-unsent-text'),
    log: logChat,
    revealInOS,
    // Its Sessions section (SA-437): from the sessions already loaded, with no scan of its own.
    sessions: {
      rows: (key) =>
        itemSessionViews(vaultLinks.sessionsFor(key, model.allSessions), (k) => {
          const s = model.find(k);
          return s && { title: s.title, source: sourceOf(s) };
        }),
      open: (row) => {
        const s = model.find(row.sessionKey);
        if (!s) {
          void vscode.window.showWarningMessage('That session is no longer in the sessions list.');
        } else if (row.run) {
          void transcripts.openSubagent(s, row.run);
        } else {
          void vscode.commands.executeCommand('claudeSessions.openTranscript', s);
        }
      },
      onDidChange: (listener) => model.onDidChange(listener),
    },
  });
  context.subscriptions.push(
    vaultItems,
    vscode.window.registerWebviewViewProvider(VaultView.viewId, vaultView),
    vscode.commands.registerCommand(OPEN_VAULT_TAB_COMMAND, () => vaultTab.open()),
    vscode.commands.registerCommand(CREATE_VAULT_COMMAND, () => vaultCreator.run()),
    ...Object.entries(VAULT_ROW_MENU).map(([id, what]) => vscode.commands.registerCommand(id, (arg: unknown) => (menuWebview(arg) === VaultView.viewId ? vaultView : vaultTab).menuCommand(what, arg))),
    vscode.commands.registerCommand(OPEN_VAULT_ITEM_COMMAND, (key: unknown) => vaultItems.openCommand(key)),
    vscode.commands.registerCommand(FOCUS_ITEM_PANEL_COMMAND, focusEditor),
    // A session's item (SA-437): from its row's tag or its transcript's chip ('primary'), from the "N items" tag
    // ('pick'), or from the row's right-click Open Vault Item… (a picker when it has more than one).
    vscode.commands.registerCommand(SESSION_VAULT_ITEM_COMMAND, (arg: unknown, mode?: unknown) => openSessionVaultItem(toSession(arg), mode, menuView(arg))),
  );
  const openSessionVaultItem = async (session: SessionInfo | undefined, mode: unknown, view?: MenuView) => {
    if (!session) {
      return;
    }
    const chip = vaultLinks.chip(session);
    if (!chip?.owned.length && !chip?.touched.length) {
      void vscode.window.showInformationMessage(`"${session.title}" has no agent vault item${vaultLinks.holding ? '' : ' that SessionsAI can see: the agent vault is not open'}.`);
      return;
    }
    if (mode === 'primary' && chip.primary) {
      void vscode.commands.executeCommand(OPEN_VAULT_ITEM_COMMAND, chip.primary.key);
      return;
    }
    const items = vaultLinks.items(session);
    const runOf = new Map(items.owned.map((o) => [o.key, o]));
    type Row = vscode.QuickPickItem & { key?: string };
    const row = (i: { key: string; status: string; summary: string }): Row => {
      const o = runOf.get(i.key);
      return {
        label: `$(${VAULT_STATUS_ICONS[i.status] ?? 'circle-outline'}) ${i.key}`,
        description: i.summary,
        detail: `${vaultStatusWord(i.status)}${o?.name ? ` · ${o.name}` : o && !o.run ? ' · this session' : ''}`,
        key: i.key,
      };
    };
    const rows: Row[] = chip.owned.map(row);
    if (mode !== 'pick' && chip.touched.length) {
      rows.push({ label: 'Touched', kind: vscode.QuickPickItemKind.Separator }, ...chip.touched.map(row));
    }
    if (rows.length === 1 && rows[0].key) {
      void vscode.commands.executeCommand(OPEN_VAULT_ITEM_COMMAND, rows[0].key);
      return;
    }
    const picked = await showFrom(view, () => vscode.window.showQuickPick(rows, { title: `Agent vault items of "${session.title}"`, placeHolder: 'The item to open' }));
    if (picked?.key) {
      void vscode.commands.executeCommand(OPEN_VAULT_ITEM_COMMAND, picked.key);
    }
  };
  // The folder setting as this window last saw it, so a change from empty to a value can reveal the view (SA-452).
  const vaultFolderNow = () => vscode.workspace.getConfiguration(CONFIG).get<string>(VAULT_FOLDER_SETTING, '') ?? '';
  let vaultFolderBefore = vaultFolderNow();

  // The registry changes when a process starts, exits cleanly, or goes busy or idle; a crashed process leaves its file
  // behind, which only the timer's pid check notices.
  let liveWatcher: vscode.FileSystemWatcher | undefined;
  let liveDebounce: NodeJS.Timeout | undefined;
  const refreshLive = () => {
    clearTimeout(liveDebounce);
    liveDebounce = setTimeout(() => void live.refresh(), 300);
  };
  const watchLive = () => {
    liveWatcher?.dispose();
    liveWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(registryDirFor(store.projectsDir)), '*.json'));
    liveWatcher.onDidCreate(refreshLive);
    liveWatcher.onDidChange(refreshLive);
    liveWatcher.onDidDelete(refreshLive);
    void live.refresh();
  };
  watchLive();
  const liveTimer = setInterval(() => void live.refresh(), LIVE_POLL_MS);
  liveTimer.unref?.();
  context.subscriptions.push(
    { dispose: () => liveWatcher?.dispose() },
    { dispose: () => clearTimeout(liveDebounce) },
    { dispose: () => clearInterval(liveTimer) },
    live.onDidChange(() => sidebar.postState()),
  );

  const applyConfig = () => {
    model.groupBy = config().get<GroupBy>('groupBy', 'project');
    model.workspaceOnly = config().get<boolean>('currentWorkspaceOnly', false);
    model.hideEmpty = config().get<boolean>('hideEmptySessions', true);
  };
  // The sources setting is the default; the sidebar's chips change the model's copy until the setting changes again.
  const applySources = () => {
    model.sources = new Set(toSources(config().get<unknown>('sources')));
  };
  applySources();
  const updateClaudeCodeContext = () =>
    vscode.commands.executeCommand('setContext', 'claudeSessions.hasClaudeCode', hasClaudeCode());
  updateClaudeCodeContext();
  applyConfig();

  // File watching: re-parse only the logs that changed, debounced because active sessions write constantly.
  let watchers: vscode.FileSystemWatcher[] = [];
  const reload = debounceWithMaxWait(() => void model.reload(), LOG_RELOAD_DELAY_MS, LOG_RELOAD_MAX_WAIT_MS);
  const scheduleReload = () => reload.call();
  // A new or deleted chat may be in a workspace folder the store hasn't seen holding chats.
  const scheduleRescan = () => {
    store.rescan();
    scheduleReload();
  };
  const watch = () => {
    watchers.forEach((w) => w.dispose());
    const patterns: [string, string][] = [[store.projectsDir, '*/*.jsonl']];
    if (store.roots.copilotDir) {
      const stateDir = path.join(store.roots.copilotDir, 'session-state');
      patterns.push([stateDir, '*/{events.jsonl,workspace.yaml}'], [stateDir, '*.jsonl']);
    }
    for (const userDir of store.roots.vscodeUserDirs ?? []) {
      patterns.push([userDir, 'workspaceStorage/*/chatSessions/*'], [userDir, 'globalStorage/emptyWindowChatSessions/*']);
    }
    watchers = patterns.map(([base, glob]) => {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(base), glob));
      w.onDidCreate(scheduleRescan);
      w.onDidChange(scheduleReload);
      w.onDidDelete(scheduleRescan);
      return w;
    });
  };
  watch();

  context.subscriptions.push(
    { dispose: () => watchers.forEach((w) => w.dispose()) },
    { dispose: () => reload.cancel() },
    vscode.extensions.onDidChange(() => {
      updateClaudeCodeContext();
      model.refreshView();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => model.refreshView()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      // VS Code's Reduce Motion, which the pages follow rather than the system's setting alone (SA-325).
      if (e.affectsConfiguration('workbench.reduceMotion')) {
        transcripts.applyReduceMotion();
        sidebar.applyReduceMotion();
        vaultView.applyReduceMotion();
        vaultTab.applyReduceMotion();
        vaultItems.applyReduceMotion();
      }
      if (!e.affectsConfiguration(CONFIG)) {
        return;
      }
      applyConfig();
      if (e.affectsConfiguration(`${CONFIG}.transcriptLineWidth`)) {
        transcripts.applyLineWidth();
      }
      if (e.affectsConfiguration(`${CONFIG}.chatQuestionLayout`)) {
        transcripts.applyQuestionLayout();
      }
      if (e.affectsConfiguration(`${CONFIG}.pinTranscriptHeader`)) {
        transcripts.applyPinHeader();
      }
      if (e.affectsConfiguration(`${CONFIG}.transcriptDetailsWidth`)) {
        transcripts.applySideWidth();
      }
      if (e.affectsConfiguration(`${CONFIG}.apiSpendLimitUsd`)) {
        transcripts.refreshSpend();
      }
      if (e.affectsConfiguration(`${CONFIG}.transcriptZoom`)) {
        transcripts.applyZoomSetting();
      }
      // The sidebar's cards follow through refreshView below, as for any setting.
      if (e.affectsConfiguration(`${CONFIG}.continueInNewSessionTarget`)) {
        transcripts.applyContinueTarget();
      }
      if (e.affectsConfiguration(`${CONFIG}.chatEditorContext`)) {
        transcripts.applyEditorContextSetting();
      }
      if (e.affectsConfiguration(`${CONFIG}.sources`)) {
        applySources();
      }
      if (e.affectsConfiguration(`${CONFIG}.agentVault`)) {
        vault.settingsChanged();
      }
      if (e.affectsConfiguration(`${CONFIG}.${COMMENT_AUTHOR_SETTING}`)) {
        vaultItems.commentAuthorChanged();
      }
      if (e.affectsConfiguration(`${CONFIG}.${VAULT_FOLDER_SETTING}`)) {
        agentVaultHost?.folderChanged();
        vaultItems.folderChanged();
        // A folder set while the sidebar shows holds the vault for its rows; one cleared lets it go.
        vaultLinks.folderChanged();
        const folder = vaultFolderNow();
        revealVaultViewOnFirstFolder(vaultFolderBefore, folder, context.globalState, logChat);
        vaultFolderBefore = folder;
      }
      if (
        e.affectsConfiguration(`${CONFIG}.projectsDir`) ||
        e.affectsConfiguration(`${CONFIG}.copilotDir`) ||
        e.affectsConfiguration(`${CONFIG}.vscodeUserDir`)
      ) {
        store.setProjectsDir(projectsDir());
        store.setRoots(sourceRoots());
        watch();
        watchLive();
        model.reload();
      } else {
        model.refreshView();
      }
    }),
  );

  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((t) => {
      for (const [id, term] of sessionTerminals) {
        if (term === t) {
          sessionTerminals.delete(id);
        }
      }
      // A session sent there from its tab (Continue in terminal, SA-218) comes back to Chat here.
      transcripts.terminalEnded(t);
    }),
  );

  /**
   * Opens a VS Code chat in this window when it belongs here; otherwise offers its folder's window.
   * True when the chat opened in this window.
   */
  const openChat = async (session: SessionInfo): Promise<boolean> => {
    // Chats live in workspaceStorage/<hash>/chatSessions/; this extension's own storage sits in the same <hash> folder.
    const chatWorkspace = path.basename(path.dirname(path.dirname(session.filePath)));
    const thisWorkspace = context.storageUri && path.basename(path.dirname(context.storageUri.fsPath));
    if (chatWorkspace === thisWorkspace) {
      try {
        await vscode.commands.executeCommand('vscode.open', chatSessionUri(session.id));
        return true;
      } catch {
        // Fall through to the chat view.
      }
      await vscode.commands.executeCommand('workbench.action.chat.open');
      vscode.window.showInformationMessage(`Couldn't open the chat directly. Find "${session.title}" in the chat history.`);
      return false;
    }
    const folder = projectPath(session);
    const choice = await vscode.window.showInformationMessage(
      folder
        ? `This chat belongs to ${folder}. VS Code opens a chat only in the window of its own folder.`
        : 'This chat was started in a window without a folder, so VS Code can only show it there.',
      ...(folder && existsSync(folder) ? ['Open Folder in New Window'] : []),
      'Read Transcript',
    );
    if (choice === 'Open Folder in New Window') {
      await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
    } else if (choice === 'Read Transcript') {
      await transcripts.open(session);
    }
    return false;
  };

  /**
   * Resumes the session in its own tool. This and the other actions below resolve to true once the session (or its
   * continuation) has opened, so the transcript it was started from can close; false when cancelled or refused.
   */
  const resume = async (session: SessionInfo, message?: string, liveChecked = false, view?: MenuView, answered: Answered = {}): Promise<boolean> => {
    if (sourceOf(session) === 'vscode-chat') {
      return openChat(session);
    }
    if (refusesUnsafeId(session)) {
      return false;
    }
    // Only the agent vault server's file is more than fixed text on Resume's line.
    const other = vault.fileFolder() !== undefined && typedThroughOther(isClaude(session) ? 'claude' : 'copilot', existingFolder(session));
    const asked = askRepoFirst(session);
    if (asked) {
      await asked;
    }
    if (!(await freeFromChat(session, true, view, answered))) {
      return false;
    }
    const key = sessionKey(session);
    const existing = sessionTerminals.get(key);
    if (existing && existing.exitStatus === undefined) {
      existing.show();
      if (message) {
        // Typing into a running CLI would send a multi-line message a line at a time, so it is handed over instead.
        await vscode.env.clipboard.writeText(message);
        vscode.window.showInformationMessage('This session is already open in a terminal. Your message is on the clipboard: paste it there.');
      }
      return true;
    }
    if (!liveChecked && !(await notLiveElsewhere(session, 'Resume', 'Resuming it here as well', view, answered))) {
      return false;
    }
    const tool = SOURCES[sourceOf(session)].label;
    const cwd = resumeFolder(session);
    // The files whose paths are typed into the shell too: the agent vault server's config (SA-430), and the repo's settings
    // in a worker's worktree (SA-604). Copy Resume Command gets neither: a copied line runs with the user's own config.
    const given = await resumeLine(session, cwd, other);
    if (takenMeanwhile(session)) {
      given?.settings?.holdFor(undefined);
      return resume(session, message, liveChecked, view, answered);
    }
    const terminal = vscode.window.createTerminal({
      ...claudeTerminalOptions(
        `${tool} · ${session.title.slice(0, 40)}`,
        cwd,
        isClaude(session) ? undefined : new vscode.ThemeIcon(SOURCES[sourceOf(session)].icon),
      ),
      ...given?.options,
    });
    given?.settings?.holdFor(terminal);
    sessionTerminals.set(key, terminal);
    terminal.show();
    terminal.sendText(given?.line ?? resumeCommand(session));
    return true;
  };

  /**
   * The agent vault server's config file for a line typed into a shell, or for a terminal whose process may be a .cmd
   * shim that cmd.exe runs (SA-430, SA-431); undefined while the server is off, or when the file's path has a character
   * a shell could act on (`unsafeIn`), which is said once and logged.
   */
  const vaultShellFile = async (unsafeIn: (p: string) => string | undefined): Promise<VaultConfigFile | undefined> => {
    const file = await vault.file();
    if (!file) {
      return undefined;
    }
    const unsafe = unsafeIn(file.path);
    if (unsafe !== undefined) {
      vault.unsafePath(file.path, unsafe);
      return undefined;
    }
    return file;
  };

  /** vaultShellFile's check for a typed line; `other` is what typedThroughOther said of it. */
  const typedPath = (other: boolean) => (p: string) => unsafeShellPath(p, undefined, other);

  /**
   * The variables that tell a Copilot CLI given `file`'s server to read the vault's rules (SA-523), as terminal options;
   * none with no file. They win over the user's `terminal.integrated.env.*` setting, so its value is passed on.
   */
  const copilotTerminalEnv = (file: VaultConfigFile | undefined): Pick<vscode.TerminalOptions, 'env'> => {
    const env = file && vault.copilotEnv(file, terminalInstructionsDirs(terminalEnvSettings().env, process.env));
    return env ? { env } : {};
  };

  /**
   * The line Resume types in `cwd` for a Claude Code (SA-430) or Copilot CLI (SA-431) session given the agent vault server,
   * after recording it, and what its terminal needs with it; or undefined for the plain resume command (see
   * vaultShellFile). A Claude Code session in a worker's worktree gets its repo's settings too (SA-604).
   */
  const resumeLine = async (
    session: SessionInfo,
    cwd: string | undefined,
    other: boolean,
  ): Promise<{ line: string; options?: Pick<vscode.TerminalOptions, 'env'>; settings?: ReturnType<typeof terminalSettings> } | undefined> => {
    const claude = isClaude(session);
    if (!claude && sourceOf(session) !== 'copilot-cli') {
      return undefined;
    }
    const file = await vaultShellFile(typedPath(other));
    if (file) {
      void vault.record(session.id, file.record);
    }
    if (!claude) {
      const command = config().get<string>('copilotCommand', 'copilot') || 'copilot';
      return file && { line: copilotResumeLineWithConfig(command, file.path, session.id), options: copilotTerminalEnv(file) };
    }
    const settings = terminalSettings(cwd, (p) => {
      const unsafe = unsafeShellPath(p, undefined, typedThroughOther('claude', cwd));
      return unsafe === undefined ? undefined : `the folder of its file, ${path.dirname(p)}, has ${shownCharacter(unsafe)}, which a shell could act on`;
    });
    if (!file && !settings.args.length) {
      settings.holdFor(undefined);
      return undefined;
    }
    const command = config().get<string>('claudeCommand', 'claude') || 'claude';
    return { line: resumeLineWithConfig(command, { mcpConfig: file?.path, settings: settings.args[1] }, session.id), settings };
  };

  /**
   * `--mcp-config <file>` for a Claude Code terminal started as its own process (SA-430), recorded under `sessionId`
   * when given, or [] while the server is off. A new session gets the id it is started with (`--session-id`), so it can
   * be recorded before Claude Code has written anything. Through a script (SA-532) the path is checked as every argument
   * there is.
   */
  const vaultTerminalArgs = async (command: ClaudeCommand, sessionId?: string): Promise<{ lead: string[]; sessionId?: string }> => {
    const file = await (command.kind === 'script' ? vaultShellFile((p) => unsafeInScript(p, command.other && 'path')) : vault.file());
    if (!file) {
      return { lead: [] };
    }
    const id = sessionId ?? randomUUID();
    void vault.record(id, file.record);
    return { lead: mcpConfigArgs(file.path), sessionId: sessionId ? undefined : id };
  };

  /**
   * How the claudeCommand setting starts Claude Code in a terminal in `cwd` with `start` on its command line; or
   * undefined, after saying why, when it runs through a script that `start` is not safe to give (SA-532), or when its line
   * must be quoted here and the setting has a variable that can't be filled in (SA-535). Called before a start makes, ends
   * or writes anything, and what it returns is what then runs. Off Windows never refused.
   */
  const claudeForTerminal = (cwd: string | undefined, start: ClaudeStart): ClaudeCommand | undefined => {
    const { command, refusal } = checkedClaude(cwd, start);
    if (refusal) {
      vscode.window.showErrorMessage(refusal);
      return undefined;
    }
    return command;
  };

  const checkedClaude = (cwd: string | undefined, start: ClaudeStart): { command: ClaudeCommand; refusal?: string } => {
    const command = claudeCommand(config().get<string>('claudeCommand', 'claude'), claudeCommandEnv(cwd));
    const messageFile = start.messageFile || (start.message !== undefined && scriptMessageNeedsFile(command, start.message));
    return { command, refusal: claudeRefusal(command, { ...start, messageFile }) };
  };

  /** claudeStartRefusal for `start`, with the path vaultTerminalArgs may add to every start. */
  const claudeRefusal = (command: ClaudeCommand, start: ClaudeStart) =>
    claudeStartRefusal(command, { ...start, mcpConfigDir: vault.fileFolder() }, handoffDir());

  /**
   * `--additional-mcp-config @<file>` for a Copilot CLI terminal started as its own process (SA-431), recorded under
   * `sessionId`, with the terminal's variables for it (copilotTerminalEnv); no arguments while the server is off. Copilot
   * CLI may be a script that cmd.exe runs, and VS Code fills in variables, so the path is checked as for a typed line
   * (vaultShellFile); the terminal quotes an argument with a space itself.
   */
  const vaultCopilotTerminal = async (sessionId: string, other: boolean): Promise<{ args: string[]; options?: Pick<vscode.TerminalOptions, 'env'> }> => {
    const file = await vaultShellFile(typedPath(other));
    if (!file) {
      return { args: [] };
    }
    void vault.record(sessionId, file.record);
    return { args: copilotMcpConfigArgs(file.path), options: copilotTerminalEnv(file) };
  };

  /**
   * The terminal for `command` (from claudeForTerminal), which `open` makes from what it starts: every Claude Code terminal
   * but Resume's, which types its line, goes through here. `args` puts the command line together from the options that go
   * first (the agent vault server's, then in a worker's worktree its repo's settings, held until the terminal closes), the
   * new session's id, and the name and message as they can go on it. Through a script
   * (SA-532) the name keeps only safe characters, and a message with others goes in a file, in a new folder of its own
   * that `--add-dir` lets the session read without asking; the user is told once the terminal has opened. Through one that
   * may add quotes of its own (ClaudeCommand.other, SA-565) the name is one word and most messages go in a file
   * (scriptMessageNeedsFile).
   * `--add-dir` is variadic, so it stays among the first options. Undefined, after saying why, when that file cannot be
   * written, or before anything is made when the name or message cannot go with the setting (claudeStartRefusal): a
   * handoff is only known by now. The same when claudeShell, the last check, throws. The file is left in the temporary
   * folder, as Copilot CLI's are, unless no terminal opened to read it. `open` spreads what it is given after
   * claudeTerminalOptions, since it may name the folder; it gives 'taken' instead of a terminal when it opened none (takenMeanwhile). `cwd` is the folder the terminal
   * opens in otherwise.
   */
  const claudeTerminal = async <T extends vscode.Terminal | 'taken'>(
    command: ClaudeCommand,
    start: { cwd: string | undefined; resumes?: string; name?: string; message?: string },
    args: (line: { lead: string[]; sessionId?: string; name: string; message: string }) => string[],
    open: (shell: ClaudeShell) => T,
  ): Promise<T | undefined> => {
    let { name = '', message = '' } = start;
    const refusal = claudeRefusal(command, { name, message });
    if (refusal) {
      vscode.window.showErrorMessage(refusal);
      return undefined;
    }
    const added: string[] = [];
    let messageFile: string | undefined;
    // Before anything waits, so a folder set meanwhile is not the one a worker started on this one's item gets (SA-556).
    const vaultArgs = await vaultTerminalArgs(command, start.resumes);
    // For a message no terminal opened to read: its folder is this start's own (mkdtemp).
    const dropMessageFile = async () => {
      if (messageFile) {
        await fs
          .rm(path.dirname(messageFile), { recursive: true, force: true })
          .catch((err: Error) => logChat(`Could not remove an unused message file: ${err.message}`));
      }
    };
    if (command.kind === 'script') {
      name = scriptSafeName(name, command.other);
      if (scriptMessageNeedsFile(command, message)) {
        let dir: string;
        try {
          await fs.mkdir(handoffDir(), { recursive: true });
          dir = await fs.mkdtemp(path.join(handoffDir(), 'message-'));
          messageFile = path.join(dir, 'message.md');
          await fs.writeFile(messageFile, message, 'utf8');
        } catch (err) {
          await dropMessageFile();
          vscode.window.showErrorMessage(`Could not write the message: ${(err as Error).message}`);
          return undefined;
        }
        added.push('--add-dir', dir);
        message = `My ${start.resumes ? 'next' : 'first'} message is in ${messageFile}. Read it and do what it asks.`;
      }
    }
    const folder = command.cwd ?? start.cwd;
    // A session continued has waited for this before its checks (askRepoFirst). Nothing else can have a new one.
    const asked = start.resumes ? undefined : workerSettings.prepare(folder);
    if (asked) {
      await asked;
    }
    const settings = terminalSettings(folder, (p) => pathRefusal(command, p));
    // `--mcp-config` is variadic, so `--settings` (one value) follows it before any other option, never the prompt.
    const line = args({ lead: [...vaultArgs.lead, ...settings.args, ...added], sessionId: vaultArgs.sessionId, name, message });
    let shell: ClaudeShell;
    try {
      shell = claudeShell(command, line);
    } catch (err) {
      settings.holdFor(undefined);
      logChat(`Claude Code in a terminal: ${(err as Error).message}`);
      vscode.window.showErrorMessage((err as Error).message);
      await dropMessageFile();
      return undefined;
    }
    let opened: T | undefined;
    try {
      opened = open(shell);
    } finally {
      settings.holdFor(opened === 'taken' ? undefined : opened);
      if (!opened || opened === 'taken') {
        await dropMessageFile();
      }
    }
    if (messageFile && opened !== 'taken') {
      vscode.window.showInformationMessage(
        `Claude Code runs through a script here (${command.file ?? command.exe}), which can't take every message, so yours is in a file: ${messageFile}. ` +
          'The session may read that folder, which holds nothing else, without asking. Set claudeSessions.claudeCommand to the full path of claude.exe to send messages directly.',
      );
    }
    return opened;
  };

  /**
   * `--settings <file>` for a Claude Code terminal in `cwd`, a worker's worktree (SA-604), or [] in any other folder and
   * when `refuse` says the file's path can't be on its line. What git said must have been waited for by now. `holdFor`
   * keeps the file until the terminal closes, or lets go of it at once when none opened.
   */
  const terminalSettings = (
    cwd: string | undefined,
    refuse: (file: string) => string | undefined,
  ): { args: string[]; holdFor(terminal: vscode.Terminal | undefined): void } => {
    const settings = workerSettings.handle(() => cwd, { terminal: true, refuse });
    const args = settings.args();
    return {
      args,
      holdFor: (terminal) => {
        if (!terminal || !args.length) {
          settings.dispose();
          return;
        }
        const closed = vscode.window.onDidCloseTerminal((t) => {
          if (t === terminal) {
            settings.dispose();
            closed.dispose();
          }
        });
        context.subscriptions.push(closed);
      },
    };
  };

  // ---------- Start a worker on a ready vault item (SA-438) ----------

  /** What a worker, or Tailor Agents, puts on a terminal's command line. The message always has a double quote, so a script needs the file. */
  const workerStart = (agent: string | undefined, text: { name: string; prompt: string }): ClaudeStart => ({
    agent,
    name: text.name,
    message: text.prompt,
    messageFile: true,
    settingsDir: workerSettingsDir,
  });
  /**
   * Starts Claude Code in a terminal in `cwd` with `prompt` as its first message, for `what` in the log. What says whether
   * the session is still open in this window: there, or wherever it was continued (SA-865). Undefined, after saying why,
   * when nothing was started.
   */
  const vaultTerminal = async ({ cwd, agent, name, prompt }: { cwd: string; agent?: string; name: string; prompt: string }, what: string): Promise<(() => boolean) | undefined> => {
    // For a worker, checked before its worktree was made too (terminalRefusal): a relative PATH entry is read from the
    // worktree now, and the setting may have changed.
    const command = claudeForTerminal(cwd, workerStart(agent, { name, prompt }));
    if (!command) {
      return undefined;
    }
    let terminal: vscode.Terminal | undefined;
    let sessionId: string | undefined;
    try {
      terminal = await claudeTerminal(
        command,
        { cwd, name, message: prompt },
        (l) => {
          sessionId = l.sessionId;
          return claudeNewSessionArgs({ agent }, l.name, l.message, l.lead, l.sessionId);
        },
        // The session's own git works on its folder's repository too, as workerGit does.
        (shell) =>
          vscode.window.createTerminal({
            ...claudeTerminalOptions(`Claude Code · ${name.slice(0, 40)}`, cwd),
            ...shell,
            env: { ...terminalGitEnv(process.env), ...shell.env },
          }),
      );
    } catch (err) {
      // createTerminal's, say: claudeTerminal tells of claudeShell's itself. Told here, so a worker's worktree goes as for
      // any start that ran nothing.
      logChat(`${what} in a terminal: ${(err as Error).message}`);
      vscode.window.showErrorMessage((err as Error).message);
    }
    if (!terminal) {
      return undefined;
    }
    const made = terminal;
    made.show();
    return () => {
      // The id is known only with the vault server given (VaultInjection), which a new session's arguments then name.
      const session = made.exitStatus === undefined || !sessionId ? undefined : model.find(`claude:${sessionId}`);
      return made.exitStatus === undefined || (!!session && takenMeanwhile(session));
    };
  };
  const workerHost = agentVaultHost;
  // The worktrees it makes, offered for removal once their items close, and the settings files' sweep (SA-459).
  registerWorkerWorktrees(context, {
    host: workerHost,
    records: workerRecords,
    git: workerGit,
    openFolders: () => transcripts.openFolders(),
    sessions: () => model.allSessions.map((s) => ({ folder: projectPath(s), lastTime: sortTime(s) })),
    sweep: () => workerFiles.sweep(),
    config,
    log: logChat,
    record: e2eRecord,
  });
  const workspaceFolders = (): string[] => (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  /** The folders of loaded sessions that worked on items of `projects`, each with the project: newest first, 20 at most. */
  const sessionFolders = (projects: string[]): Array<{ folder: string; project: string }> =>
    model.allSessions
      .map((s) => {
        const { owned } = vaultLinks.items(s);
        return { s, keys: projects.filter((p) => owned.some((o) => o.key.startsWith(`${p}-`))) };
      })
      .filter(({ keys }) => keys.length)
      .sort((a, b) => sortTime(b.s) - sortTime(a.s))
      .flatMap(({ s, keys }) => {
        const folder = projectPath(s);
        return folder ? keys.map((project) => ({ folder, project })) : [];
      })
      .slice(0, 20);
  /** The folders a project's repo may be: the workspace's, then those of loaded sessions that worked on its items. */
  const projectFolders = (project: string): string[] => [...workspaceFolders(), ...sessionFolders([project]).map((f) => f.folder)];
  // Add Agents to a Repo… (SA-500): the role files Start a Worker then offers.
  const agentAdder: AgentAdder = new AgentAdder({
    extensionRoot: context.extensionUri.fsPath,
    host: workerHost,
    probe: vaultProbe,
    userAgents: () => userAgentsDir(),
    workspaceFolders,
    sessionFolders,
    newProject: (root, place) => projectAdder.forFolder(root, place),
    gh,
    tailor: (repo) => agentTailor.tryRun(repo),
    log: logChat,
  });
  context.subscriptions.push(vscode.commands.registerCommand(ADD_AGENTS_COMMAND, () => agentAdder.run()));
  // Add a Project to the Agent Vault… (SA-875): the project and its folder, and then those agents.
  const projectAdder: ProjectAdder = new ProjectAdder({
    host: workerHost,
    probe: vaultProbe,
    userAgents: () => userAgentsDir(),
    workspaceFolders,
    addAgents: (start) => agentAdder.run(start),
    log: logChat,
  });
  context.subscriptions.push(vscode.commands.registerCommand(ADD_PROJECT_COMMAND, () => projectAdder.run()));
  /** Where a session for the agent vault starts. */
  const startIn = () => (config().get<string>(START_WORKER_IN_SETTING) === 'terminal' ? 'terminal' : 'chatHere');
  // Tailor Agents with Claude… (SA-867): a session, with no agent, that fits those files to how the user works.
  const agentTailor = new AgentTailor({
    extensionRoot: context.extensionUri.fsPath,
    probe: vaultProbe,
    userAgents: () => userAgentsDir(),
    workspaceFolders,
    gh,
    refusal: (s) => (startIn() === 'terminal' ? checkedClaude(s.cwd, workerStart(undefined, s)).refusal : undefined),
    start: async (s) => {
      if (startIn() === 'terminal') {
        return !!(await vaultTerminal(s, 'Tailor agents'));
      }
      await transcripts.openWaiting(s.cwd, s.name, s.prompt);
      return true;
    },
    log: logChat,
  });
  context.subscriptions.push(vscode.commands.registerCommand(TAILOR_AGENTS_COMMAND, () => agentTailor.run()));
  const workers = new WorkerStarter({
    fresh: async (key) => {
      const { item } = await workerHost.fresh(key);
      if (!item) {
        return { item: undefined, ready: false, unmet: [] };
      }
      const rules = workerHost.rules();
      const unmet = workerHost
        .dependencies(key)
        .filter((d) => !d.item || !rules.isClosed(d.item.status))
        .map((d) => (d.item ? { key: d.key, status: d.item.status } : { key: d.key }));
      return { item, ready: workerHost.isReady(key), unmet };
    },
    settings: () => {
      const c = config();
      return {
        projects: c.get<unknown>(WORKER_PROJECTS_SETTING),
        startIn: startIn(),
        worktree: c.get<boolean>(WORKER_WORKTREE_SETTING, true) !== false,
        giveToSessions: c.get<boolean>(GIVE_TO_SESSIONS_SETTING, false) === true,
        usageWarn: {
          fiveHour: threshold(c.get<unknown>(WORKER_USAGE_WARN_FIVE_HOUR_SETTING), WORKER_USAGE_WARN_DEFAULTS.fiveHour),
          weekly: threshold(c.get<unknown>(WORKER_USAGE_WARN_WEEKLY_SETTING), WORKER_USAGE_WARN_DEFAULTS.weekly),
        },
      };
    },
    // The stored figures when fresh; else Check now's check, with a progress note while it runs (SA-460).
    usage: () =>
      transcripts.freshLimits(WORKER_USAGE_MAX_AGE_MS, (p) =>
        Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking plan usage…' }, () => p)),
      ),
    setProjects: (value) => Promise.resolve(config().update(WORKER_PROJECTS_SETTING, value, vscode.ConfigurationTarget.Global)),
    setGiveToSessions: (on) => Promise.resolve(config().update(GIVE_TO_SESSIONS_SETTING, on, vscode.ConfigurationTarget.Global)),
    isDirectory: (p) => !!statSync(p, { throwIfNoEntry: false })?.isDirectory(),
    isFile: (p) => !!statSync(p, { throwIfNoEntry: false })?.isFile(),
    vaultFolder: () => ('root' in workerHost.state ? workerHost.state.root : undefined),
    realFolder,
    terminalRefusal: (agent, repo, text) => checkedClaude(repo, workerStart(agent, text)).refusal,
    repoSettings: workerSettings,
    folderCandidates: projectFolders,
    agents: (folder) => agentsIn(folder),
    git: workerGit,
    start: async (how, opts, opened) => {
      if (how === 'chatHere') {
        const sent = await transcripts.openNew(opts.cwd, opts.agent, opts.prompt, false, opts.name, 'claude', opened);
        if (sent !== 'sent') {
          vscode.window.showWarningMessage(
            sent === 'unsent'
              ? "The worker's first message could not be sent. It is in the new tab's message box: send it from there."
              : 'The new tab closed before the worker started, so no session was started.',
          );
        }
        return sent === 'sent' ? true : sent === 'closed' ? 'closed' : false;
      }
      const isOpen = await vaultTerminal(opts, 'Start a worker');
      if (!isOpen) {
        return 'closed';
      }
      opened(isOpen);
      return true;
    },
    pick: (rows, opts) => Promise.resolve(vscode.window.showQuickPick(rows, { ...opts, matchOnDescription: true, matchOnDetail: true })),
    chooseFolder: async (title) =>
      (await vscode.window.showOpenDialog({ title, canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Start Workers Here' }))?.[0]?.fsPath,
    ask: (text, detail, actions) => Promise.resolve(vscode.window.showWarningMessage(text, { modal: true, ...(detail ? { detail } : {}) }, ...actions)),
    warn: (text) => void vscode.window.showWarningMessage(text),
    inform: (text, actions = []) => Promise.resolve(vscode.window.showInformationMessage(text, ...actions)),
    log: logChat,
    now: () => Date.now(),
    randomHex: () => randomBytes(3).toString('hex'),
    record: e2eRecord,
    worktreeMade: (rec) => workerRecords.add({ ...rec, createdAt: Date.now() }),
    worktreeGone: (dir) => workerRecords.drop([dir]),
    discardWorktree: (repo, dir) => discardUnusedWorktree(repo, dir, workerGit),
    discarding: (title, done) => void vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, () => done),
  });

  /**
   * Start a Worker on Vault Item…: a key from a row or a panel, or with none, one picked from the ready set. `shownFrom`
   * is the folder of the vault that row or panel was drawn from, as the picker's list is of the one open now: another
   * vault may be open by the time the item is clicked, with an item of the same key (SA-556). The vault is held for the
   * whole start, so the item can be read fresh at each step even with the view collapsed.
   */
  const startWorker = async (arg: unknown, shownFrom: unknown): Promise<void> => {
    const hold = workerHost.acquire();
    try {
      const state = await workerHost.whenSettled();
      if (state.kind !== 'open') {
        const why = state.kind === 'refused' ? state.reason : state.kind === 'failed' ? state.message : 'it is still opening.';
        void vscode.window.showWarningMessage(`Could not start a worker: the agent vault is not open. ${why}`);
        return;
      }
      let key = typeof arg === 'string' && arg ? (parseItemKey(arg) ?? arg) : undefined;
      // A key alone, from a keybinding say, is an item of the vault open now.
      let from = typeof shownFrom === 'string' ? shownFrom : undefined;
      if (!key) {
        from = state.root;
        const ready = workerHost.ready();
        if (!ready.length) {
          void vscode.window.showInformationMessage('Nothing in the agent vault is ready to pick up.');
          return;
        }
        const picked = await vscode.window.showQuickPick(
          ready.map((i) => ({ label: i.key, description: i.summary, detail: [i.type, i.priority, i.category].filter(Boolean).join(' · '), key: i.key })),
          { title: 'Start a Worker on Vault Item', placeHolder: 'A ready item, in work order', matchOnDescription: true },
        );
        key = picked?.key;
      }
      if (key) {
        await workers.start(key, from);
      }
    } finally {
      hold.dispose();
    }
  };
  context.subscriptions.push(vscode.commands.registerCommand(START_WORKER_COMMAND, (key: unknown, shownFrom: unknown) => startWorker(key, shownFrom)));

  /**
   * Resumes a CLI session with `message` as its next prompt, sent at once. Claude Code runs as the terminal's own
   * process so the message arrives as one argument, as in continueInNewSession; Copilot CLI is often a shell shim
   * (see continueInCopilot), so a message that won't survive shell quoting goes in a file its prompt points at.
   */
  const resumeWithMessage = async (session: SessionInfo, message: string, overrides: Overrides, liveChecked = false, answered: Answered = {}): Promise<boolean> => {
    if (refusesUnsafeId(session)) {
      return false;
    }
    // Copilot CLI's model, and below its agent, are typed into a shell: an unsafe one ends no chat and asks nothing.
    if (!isClaude(session) && refusesUnsafeCopilotModel(overrides.model)) {
      return false;
    }
    // A Copilot CLI message with any character a shell could act on (copilotMessageNeedsFile) goes in a file, whose
    // folder is typed into the shell too: a temp folder a shell would act on is refused here, before any chat ends. A
    // short plain message needs no folder, and neither does one for a session whose terminal is still open: resume()
    // puts that on the clipboard.
    const key = sessionKey(session);
    const isOpen = () => {
      const t = sessionTerminals.get(key);
      return !!t && t.exitStatus === undefined;
    };
    const copilot = isClaude(session) ? undefined : copilotTyped(existingFolder(session));
    if (copilot && refusesUnsafeCopilotAgent(overrides.agent, copilot.other)) {
      return false;
    }
    const needsFile = !!copilot && copilotMessageNeedsFile(message, undefined, copilot.other);
    let messageDir: string | undefined;
    if (needsFile && !isOpen()) {
      messageDir = copilotHandoffDir(copilot.other);
      if (!messageDir) {
        return false;
      }
    }
    // The same for Claude Code through a script on Windows (SA-532): what it cannot be given is refused here.
    let claude = isClaude(session) && !isOpen() ? claudeForTerminal(existingFolder(session), { ...overrides, agent: undefined, message }) : undefined;
    if (isClaude(session) && !claude && !isOpen()) {
      return false;
    }
    const asked = askRepoFirst(session);
    if (asked) {
      await asked;
    }
    if (!(await freeFromChat(session, true, undefined, answered))) {
      return false;
    }
    if (isOpen()) {
      return resume(session, message, liveChecked, undefined, answered);
    }
    if (isClaude(session) && !claude) {
      claude = claudeForTerminal(existingFolder(session), { ...overrides, agent: undefined, message });
      if (!claude) {
        return false;
      }
    }
    // The terminal that was open above closed while freeFromChat asked: the folder has not been checked yet.
    if (needsFile && !messageDir) {
      messageDir = copilotHandoffDir(copilot.other);
      if (!messageDir) {
        return false;
      }
    }
    if (!liveChecked && !(await notLiveElsewhere(session, 'Send', 'Sending your message to it from here', undefined, answered))) {
      return false;
    }
    const tool = SOURCES[sourceOf(session)].label;
    const cwd = resumeFolder(session);
    const name = `${tool} · ${session.title.slice(0, 40)}`;
    let terminal: vscode.Terminal;
    if (claude) {
      const opened = await claudeTerminal(
        claude,
        { cwd, resumes: session.id, message },
        (l) => claudeResumeArgs(session.id, overrides, l.message, l.lead),
        (shell) => {
          if (takenMeanwhile(session)) {
            return 'taken';
          }
          const made = resumeTerminal(session, cwd, shell);
          sessionTerminals.set(key, made);
          return made;
        },
      );
      if (opened === 'taken') {
        return resumeWithMessage(session, message, overrides, liveChecked, answered);
      }
      if (!opened) {
        return false;
      }
      terminal = opened;
    } else if (copilot) {
      const quote = (s: string) => `"${s}"`;
      let prompt = message;
      const extra: string[] = [];
      if (messageDir) {
        const dir = messageDir;
        const file = path.join(dir, `message-${Date.now()}.md`);
        try {
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(file, message, 'utf8');
        } catch (err) {
          vscode.window.showErrorMessage(`Could not write the message: ${(err as Error).message}`);
          return false;
        }
        extra.push('--add-dir', quote(dir));
        prompt = `My next message is in ${file}. Read it and do what it asks.`;
      }
      // The agent vault server (SA-431), first: Copilot CLI's --allow-tool and friends are variadic.
      const vaultFile = await vaultShellFile(typedPath(copilot.other));
      if (vaultFile) {
        void vault.record(session.id, vaultFile.record);
      }
      const args = [
        ...(vaultFile ? [copilotMcpConfigTyped(vaultFile.path)] : []),
        '--resume',
        session.id,
        ...extra,
        ...(overrides.model ? ['--model', quote(overrides.model)] : []),
        ...copilotEffortArgs(overrides.model, overrides.effort),
        ...(overrides.agent ? ['--agent', quote(overrides.agent)] : []),
        '-i',
        quote(prompt),
      ];
      if (takenMeanwhile(session)) {
        return resumeWithMessage(session, message, overrides, liveChecked, answered);
      }
      terminal = vscode.window.createTerminal({
        ...claudeTerminalOptions(name, cwd, new vscode.ThemeIcon(SOURCES['copilot-cli'].icon)),
        ...copilotTerminalEnv(vaultFile),
      });
      terminal.sendText(`${copilot.command} ${args.join(' ')}`);
      sessionTerminals.set(key, terminal);
    } else {
      return false;
    }
    terminal.show();
    return true;
  };

  /**
   * Continue in terminal, from a Claude Code (SA-218) or Copilot CLI (SA-335) transcript tab's ⌃ menu. Unlike Resume,
   * which types the command into a shell, the CLI runs as the terminal's own process: /exit there, or a crash, ends the
   * terminal, which is how the tab knows the session is free to come back to Chat here. The same checks as Resume,
   * except that ending an idle chat is not asked about, since ending it is what the user just chose. Resolves to the
   * terminal; to 'shown' when one already had the session (brought forward instead); or to undefined when refused or
   * cancelled.
   */
  const continueInTerminal = async (
    session: SessionInfo,
    overrides: Overrides,
    transcript?: () => vscode.WebviewPanel | undefined,
    answered: Answered = {},
  ): Promise<vscode.Terminal | 'shown' | undefined> => {
    const claude = isClaude(session);
    if ((!claude && sourceOf(session) !== 'copilot-cli') || refusesUnsafeId(session)) {
      return undefined;
    }
    const existing = openTerminal(session);
    if (existing) {
      existing.show();
      return 'shown';
    }
    // Before the chat ends: Claude Code through a script on Windows may refuse the model or effort (SA-532).
    const command = claude ? claudeForTerminal(existingFolder(session), { ...overrides, agent: undefined }) : undefined;
    if (claude && !command) {
      return undefined;
    }
    // Copilot CLI's line has only fixed text but for the agent vault server's file.
    const other = !claude && vault.fileFolder() !== undefined && typedThroughOther('copilot', existingFolder(session));
    const asked = askRepoFirst(session);
    if (asked) {
      await asked;
      if (openTerminal(session)) {
        return continueInTerminal(session, overrides, transcript, answered);
      }
    }
    if (!(await freeFromChat(session, false, undefined, answered))) {
      return undefined;
    }
    // Claude Code's registry says which other processes have the session; Copilot CLI keeps none to ask.
    if (claude && !(await notLiveElsewhere(session, 'Resume', 'Resuming it in a terminal', undefined, answered))) {
      return undefined;
    }
    const cwd = resumeFolder(session);
    // Copilot CLI gets the model only when the tab has one picked, and only an id that is safe on a command line
    // (copilotTerminalArgs); it has no effort to pass yet.
    // Where the transcript is now, after any question above: an editor terminal goes in the group beside it (SA-219);
    // with terminalLocation `panel` it goes in the panel.
    const open = (shell: Pick<vscode.TerminalOptions, 'shellPath' | 'shellArgs' | 'cwd' | 'env'>) => {
      if (takenMeanwhile(session)) {
        return 'taken' as const;
      }
      const made = resumeTerminal(session, cwd, shell, besideTranscript(transcript?.()));
      sessionTerminals.set(sessionKey(session), made);
      return made;
    };
    let terminal: vscode.Terminal | 'taken' | undefined;
    if (command) {
      terminal = await claudeTerminal(command, { cwd, resumes: session.id }, (l) => claudeResumeArgs(session.id, overrides, undefined, l.lead), open);
    } else {
      const copilot = copilotForTerminal(cwd);
      const lead = await vaultCopilotTerminal(session.id, other);
      const shell = copilotShell(copilot, [...lead.args, ...copilotTerminalArgs(session.id, overrides.model)]);
      terminal = open({ ...shell, ...(shell.env || lead.options?.env ? { env: { ...shell.env, ...lead.options?.env } } : {}) });
    }
    if (terminal === 'taken') {
      return continueInTerminal(session, overrides, transcript, answered);
    }
    if (!terminal) {
      return undefined;
    }
    const opened = terminal;
    terminal.show();
    // A show() made before the new terminal is ready leaves the keyboard in the transcript, whose menu was just used, so
    // it is shown again once its process has started (SA-219).
    void opened.processId?.then(
      () => opened.exitStatus === undefined && opened.show(),
      () => undefined,
    );
    return opened;
  };

  /**
   * Sends what was typed in a transcript's message box: as the next prompt of this same session where its tool can
   * take one, otherwise as the request at the end of a handoff to a new session in `target`. The CLIs send it at once,
   * as does a new Chat here tab, and VS Code Chat when the session's folder is open in this window (continueInChat); the
   * Claude Code chat can only place it in its input box. `pickModel`
   * asks for a model, an effort and an agent first (CLIs only; no agent when resuming in Claude Code). Resolves to true once it
   * has gone, so the transcript can close; to false when it was refused, or left unsent in VS Code Chat, so the
   * transcript stays open with the text in its box.
   */
  const sendMessage = async (
    session: SessionInfo,
    text: string,
    target: ContinueTarget,
    mode: 'same' | 'handoff',
    pickModel = false,
  ): Promise<boolean> => {
    const own = sourceOf(session);
    if (!CONTINUE_TARGETS.includes(target) || !text.trim()) {
      return false;
    }
    if (target === 'claude-chat' && !hasClaudeCode()) {
      vscode.window.showErrorMessage('The Claude Code extension (anthropic.claude-code) is not installed.');
      return false;
    }
    const resumes = mode === 'same' && canResumeIn(own, target);
    let overrides: Overrides = {};
    // Chat here's tab has its own model and effort pickers; its agent is asked in continueInNewSession.
    if (pickModel && target !== 'vscode-chat' && target !== 'claude-chat' && target !== 'chat-here') {
      const picked = await pickOverrides(session, target, 'Send', await agentStepFor(session, target, resumes));
      if (!picked) {
        return false;
      }
      overrides = picked;
    }
    await context.globalState?.update(composerKey(own), target);
    if (resumes) {
      return target === 'claude-chat' ? openInClaudeCode(session, text) : resumeWithMessage(session, text, overrides);
    }
    return continueInNewSession(session, overrides, target, text);
  };

  /**
   * Starts a new session in `target` (by default the session's own tool) whose first prompt is a handoff of where this
   * one left off. `overrides` (model, effort, agent) apply to the CLIs; the chats (VS Code Chat, the
   * Claude Code extension's chat) use their own model pickers. 'chat-here' opens a new Claude Code session in a
   * transcript tab (as New Session, Chat Here does) in the session's folder, or the fallback newChatFolder gives, and
   * sends it the handoff at once; its agent is asked as newChatAgent asks, unless `overrides` names one.
   * `oneClick`: the one-click Continue in New Session, which stays one click: no agent step (no `--agent`, as its
   * terminal never had one), and a Chat here tab that cannot start Claude Code names the setting that sends it back to
   * the session's own tool. `view`: the sidebar, when its menu was used, for the folder and agent steps.
   */
  const continueInNewSession = async (
    session: SessionInfo,
    overrides: Overrides = {},
    target: ContinueTarget = sourceOf(session),
    request?: string,
    oneClick = false,
    view?: MenuView,
  ): Promise<boolean> => {
    if (target === 'claude-chat' && !hasClaudeCode()) {
      vscode.window.showErrorMessage('The Claude Code extension (anthropic.claude-code) is not installed.');
      return false;
    }
    // Before the folder warning and the log read, so an unsafe model reads nothing and writes no handoff.
    if (target === 'copilot-cli' && refusesUnsafeCopilotModel(overrides.model)) {
      return false;
    }
    // The handoff's folder is typed into a shell as well, so a temp folder a shell would act on is refused just as early.
    let copilotDir: string | undefined;
    const copilot = target === 'copilot-cli' ? copilotTyped(existingFolder(session)) : undefined;
    if (copilot) {
      if (refusesUnsafeCopilotAgent(overrides.agent, copilot.other)) {
        return false;
      }
      copilotDir = copilotHandoffDir(copilot.other);
      if (!copilotDir) {
        return false;
      }
    }
    // And as early for Claude Code through a script on Windows (SA-532): a handoff has several lines, so it needs the file.
    const command = target === 'claude' ? claudeForTerminal(existingFolder(session), { ...overrides, messageFile: true }) : undefined;
    if (target === 'claude' && !command) {
      return false;
    }
    const cwd = projectPath(session);
    const hasCwd = !!cwd && existsSync(cwd);
    const folderWarning = continueFolderWarning(cwd, hasCwd, target);
    if (folderWarning) {
      vscode.window.showWarningMessage(folderWarning);
    }
    // Chat here: a tab needs a folder to start Claude Code in, and the agent it starts as, before anything is read.
    let chatHere: { cwd: string; agent?: string } | undefined;
    if (target === 'chat-here') {
      const title = 'Continue in New Session, Chat Here';
      const folder = hasCwd ? cwd : await newChatFolder(title, view);
      if (!folder) {
        return false;
      }
      const agent = overrides.agent || oneClick ? { name: overrides.agent } : await newChatAgent(folder, title, view);
      if (!agent) {
        return false;
      }
      chatHere = { cwd: folder, agent: agent.name };
    }
    let log: string;
    try {
      log = await fs.readFile(session.filePath, 'utf8');
    } catch (err) {
      vscode.window.showErrorMessage(`Could not read session log: ${(err as Error).message}`);
      return false;
    }
    const facts = isClaude(session) ? collectHandoffFacts(log) : collectTranscriptFacts(parseTranscriptFor(session, log), cwd || undefined, sourceOf(session) === 'copilot-cli' ? readCopilotTodos(session.filePath) : undefined);
    // A handoff saved to a scratchpad may since have been cleaned up.
    facts.handoffNotes = facts.handoffNotes?.filter((n) => /^https?:/.test(n) || statSync(n, { throwIfNoEntry: false })?.isFile());
    // The Claude Code chat, and Chat here, are the same assistant as its CLI, so they get the same handoff.
    const tool: SessionSource = target === 'claude-chat' || target === 'chat-here' ? 'claude' : target;
    const handoff = buildHandoff(session, facts, cwd || undefined, hasCwd ? await gitStatus(cwd) : undefined, tool, request);
    // Continuing a continued session keeps one "Continued: " rather than stacking them. A name that had to be one word
    // (oneWordName) starts with "Continued-" instead, which only counts in a title with no space.
    const title = session.title.replace(/^(Continued: )+/, '').replace(/^(?:Continued-)+(?=\S+$)/, '');
    if (chatHere) {
      // Sent at once, as the CLIs send theirs: the session starts, and Claude summarises and waits (or takes the request).
      // Named as the terminal path names its session (claudeNewSessionArgs): one "Continued: " prefix.
      const sent = await transcripts.openNew(chatHere.cwd, chatHere.agent, handoff, oneClick, `Continued: ${title}`);
      if (sent === 'sent') {
        return true;
      }
      vscode.window.showWarningMessage(
        sent === 'unsent'
          ? 'The handoff could not be sent to the new Chat here tab. It is in that tab\'s message box: send it from there.'
          : 'The new Chat here tab closed before the handoff could be sent, so no session was started.',
      );
      return false;
    }
    if (target === 'vscode-chat') {
      return continueInChat(session, handoff, !!request);
    }
    if (target === 'claude-chat') {
      return continueInClaudeChat(session, handoff);
    }
    if (target === 'copilot-cli') {
      // The folder was checked above. Without one, stop here: falling through would start Claude Code instead.
      if (!copilot || !copilotDir) {
        return false;
      }
      return continueInCopilot(handoff, title, hasCwd ? cwd : undefined, overrides, copilotDir, copilot);
    }
    if (!command) {
      return false;
    }
    // The CLI is the terminal's process rather than a command typed into a shell, so the multi-line handoff arrives
    // as one argument whatever the shell's quoting rules (Windows PowerShell 5.1 strips embedded double quotes).
    // The CLI sends a prompt given this way at once; the handoff ends by asking Claude to summarise and wait.
    const folder = hasCwd ? cwd : undefined;
    const terminal = await claudeTerminal(
      command,
      { cwd: folder, name: `Continued: ${title}`, message: handoff },
      (l) => claudeNewSessionArgs(overrides, l.name, l.message, l.lead, l.sessionId),
      (shell) => vscode.window.createTerminal({ ...claudeTerminalOptions(`Claude Code · Continued: ${title.slice(0, 30)}`, folder), ...shell }),
    );
    if (!terminal) {
      return false;
    }
    terminal.show();
    return true;
  };

  /**
   * Starts a blank Claude Code session: asks for the folder, then the model, effort and agent, and runs the CLI in a
   * terminal there with those as arguments (no sendText, so no shell quoting). Nothing opens if any step is cancelled.
   */
  const newClaudeSession = async (): Promise<boolean> => {
    const title = 'New Claude Code Session';
    const cwd = await pickFolder(title);
    if (!cwd) {
      return false;
    }
    const overrides = await pickOverrides(undefined, 'claude', title, claudeAgentStep(await agentsIn(cwd)));
    if (!overrides) {
      return false;
    }
    const command = claudeForTerminal(cwd, overrides);
    const terminal =
      command &&
      (await claudeTerminal(
        command,
        { cwd },
        (l) => claudeStartArgs(overrides, l.lead, l.sessionId),
        (shell) => vscode.window.createTerminal({ ...claudeTerminalOptions(`Claude Code · ${path.basename(cwd) || cwd}`, cwd), ...shell }),
      ));
    if (!terminal) {
      return false;
    }
    terminal.show();
    return true;
  };

  /**
   * New Session (Chat Here): a Claude Code session started in a transcript tab rather than a terminal. The folder is
   * the workspace's when it has one, picked when it has several, and chosen in a dialog when none is open. The tab
   * starts nothing until its first message (TranscriptPanels.openNew). A Copilot CLI one has its own command
   * (newCopilotChatSession). When the folder or the user's agents folder has Claude Code agents, the agent the
   * session starts as is picked next (Default is none); with none, there is no such step. True when a tab opened.
   */
  const newChatSession = async (): Promise<boolean> => {
    const title = 'New Claude Code Session, Chat Here';
    const cwd = await newChatFolder(title);
    if (!cwd) {
      return false;
    }
    const agent = await newChatAgent(cwd, title);
    if (!agent) {
      return false;
    }
    await transcripts.openNew(cwd, agent.name);
    return true;
  };

  /**
   * New Session, Chat Here (GitHub Copilot CLI), SA-336: the same as newChatSession for a Copilot CLI session, with the
   * same folder step and no agent step. The tab starts nothing until its first message, which runs Copilot CLI with no
   * `--resume`; a Copilot CLI that cannot be started says so then, in the tab. True when a tab opened.
   */
  const newCopilotChatSession = async (): Promise<boolean> => {
    const cwd = await newChatFolder('New GitHub Copilot CLI Session, Chat Here');
    if (!cwd) {
      return false;
    }
    await transcripts.openNew(cwd, undefined, undefined, false, undefined, 'copilot-cli');
    return true;
  };

  /**
   * Copilot CLI is often a .bat or .ps1 shim on Windows, which would split a multi-line argument, so the handoff goes
   * in a file the CLI is given access to, and the one-line prompt typed into the shell points at it. `dir` is the folder
   * copilotHandoffDir already checked: the caller checks it before any log is read, so this takes no unchecked one.
   * `copilot` is what copilotTyped read then.
   */
  const continueInCopilot = async (
    handoff: string,
    title: string,
    cwd: string | undefined,
    overrides: Overrides,
    dir: string,
    copilot: { command: string; other: boolean },
  ): Promise<boolean> => {
    // continueInNewSession checks first; this guards any other caller, since both are typed into a shell.
    if (refusesUnsafeCopilotModel(overrides.model) || refusesUnsafeCopilotAgent(overrides.agent, copilot.other)) {
      return false;
    }
    const file = path.join(dir, `handoff-${Date.now()}.md`);
    try {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(file, handoff, 'utf8');
    } catch (err) {
      vscode.window.showErrorMessage(`Could not write the handoff: ${(err as Error).message}`);
      return false;
    }
    // Double quotes are the one quoting PowerShell, cmd and POSIX shells share. No value can hold one: the folder passed
    // unsafeShellPath, a model id is letters, digits, . _ -, and copilotSessionName and isCopilotAgent take no quote.
    const quote = (s: string) => `"${s}"`;
    // The agent vault server (SA-431). The new session is given its id (`--session-id <uuid>`, which 1.0.123 documents as
    // setting a new session's UUID), so Session details can name the server it was started with.
    const vaultFile = await vaultShellFile(typedPath(copilot.other));
    const newId = vaultFile ? randomUUID() : undefined;
    if (vaultFile && newId) {
      void vault.record(newId, vaultFile.record);
    }
    const args = [
      ...(vaultFile && newId ? [copilotMcpConfigTyped(vaultFile.path), '--session-id', newId] : []),
      '--add-dir',
      quote(dir),
      ...(overrides.model ? ['--model', quote(overrides.model)] : []),
      ...copilotEffortArgs(overrides.model, overrides.effort),
      ...(overrides.agent ? ['--agent', quote(overrides.agent)] : []),
      // The title comes from session data, so it is cut down to characters no shell acts on (copilotSessionName). It
      // keeps `/`, which Git Bash rewrites in an argument that looks like a path; the name is safe only because it
      // always starts with "Continued: " (SESSION_NAME_PREFIX, pinned by a unit test), or is one word with no `/`.
      '--name',
      quote(copilotSessionName(title, undefined, copilot.other)),
      '-i',
      quote(`Read the handoff in ${file}: it describes where an earlier session left off. Then do what its last paragraph asks.`),
    ];
    const terminal = vscode.window.createTerminal({
      ...claudeTerminalOptions(`GitHub Copilot CLI · Continued: ${title.slice(0, 30)}`, cwd, new vscode.ThemeIcon(SOURCES['copilot-cli'].icon)),
      ...copilotTerminalEnv(vaultFile),
    });
    terminal.show();
    terminal.sendText(`${copilot.command} ${args.join(' ')}`);
    return true;
  };

  /**
   * A new VS Code chat in agent mode with the handoff in its input box, for you to review, pick a model and send; or,
   * with `send` (the handoff ends with a request from the message box), sent straight away. Every way into VS Code Chat
   * ends here, so this is where a request for a folder that isn't open in this window stays unsent (vscodeChatHandoff).
   * Resolves to false then, and when VS Code's chat commands fail: what was typed stays in the transcript, since VS Code
   * before 1.151 can empty the chat's box again while it loads an earlier chat.
   */
  const continueInChat = async (session: SessionInfo, handoff: string, send = false): Promise<boolean> => {
    const cwd = projectPath(session);
    const plan = vscodeChatHandoff(cwd, !!cwd && existsSync(cwd), workspaceFolderPaths(), send);
    try {
      await vscode.commands.executeCommand('workbench.action.chat.newChat');
      await vscode.commands.executeCommand('workbench.action.chat.open', { mode: 'agent', query: handoff, isPartialQuery: !plan.send });
    } catch (err) {
      vscode.window.showErrorMessage(`Could not open a VS Code chat: ${(err as Error).message}`);
      return false;
    }
    if (plan.notice) {
      vscode.window.showInformationMessage(plan.notice);
    }
    return plan.send || !send;
  };

  /**
   * A new Claude Code chat (the Claude Code extension's tab, not its CLI) with the handoff in its input box, for you to
   * review and send. The extension's open command takes a prompt as its second argument and types it in unsent.
   */
  const continueInClaudeChat = async (session: SessionInfo, handoff: string): Promise<boolean> => {
    try {
      await vscode.commands.executeCommand('claude-vscode.editor.open', undefined, handoff);
    } catch (err) {
      vscode.window.showErrorMessage(`Could not open a Claude Code chat: ${(err as Error).message}`);
      return false;
    }
    const cwd = projectPath(session);
    if (!folderOpenHere(cwd, workspaceFolderPaths())) {
      vscode.window.showInformationMessage(
        `The handoff is in a new Claude Code chat. That chat works in this window's folder, not in ${cwd}, where the session ran.`,
      );
    }
    return true;
  };

  /** Opens the session in the Claude Code chat; `message` goes in its input box (the extension doesn't send it). */
  const openInClaudeCode = async (session: SessionInfo, message?: string, view?: MenuView): Promise<boolean> => {
    if (!vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION)) {
      vscode.window.showErrorMessage('The Claude Code extension (anthropic.claude-code) is not installed.');
      return false;
    }
    if (!(await freeFromChat(session, true, view))) {
      return false;
    }
    if (!(await notLiveElsewhere(session, 'Open', 'Opening it in the Claude Code chat as well', view))) {
      return false;
    }
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    if (!folders.some((f) => isInside(projectPath(session), f))) {
      const choice = await vscode.window.showWarningMessage(
        `This session was started in ${projectPath(session)}, which isn't open in this window. The Claude Code chat may not find it.`,
        'Resume in Terminal Instead',
        'Try Anyway',
      );
      if (choice === 'Resume in Terminal Instead') {
        // Already asked above whether to go ahead while it is live elsewhere.
        return message ? resumeWithMessage(session, message, {}, true) : resume(session, undefined, true);
      }
      if (choice !== 'Try Anyway') {
        return false;
      }
    }
    await vscode.commands.executeCommand('claude-vscode.editor.open', session.id, message);
    return true;
  };

  /**
   * Asks for a new name and writes it where the session's tool keeps it: a Claude Code session's log, or a Copilot CLI
   * session's workspace.yaml (src/copilotRename.ts). Resolves to true once renamed and the list reloaded. `view`: the
   * sidebar, when its menu was used. It has the keyboard again once a name is given, before anything is written.
   */
  const rename = async (session: SessionInfo, view?: MenuView): Promise<boolean> => {
    const copilot = sourceOf(session) === 'copilot-cli';
    // An older flat Copilot CLI log has no workspace.yaml, so nowhere for a name.
    const copilotDir = copilot ? copilotSessionDir(session.filePath) : undefined;
    if (copilot && !copilotDir) {
      vscode.window.showInformationMessage('This Copilot CLI session is in an older format with no workspace.yaml, so it has no name to change.');
      return false;
    }
    // A Copilot CLI Chat here tab's runtime holds the session until the chat ends (SA-407): idle, it is ended just
    // before the write, after a question when something runs in the background; mid-reply, the rename is refused. Checked
    // again after the box, where a message may have gone.
    const chatStep = () =>
      copilotDir
        ? chatStepBeforeRename({ holds: transcripts.chatHolds(session), replying: transcripts.chatReplying(session), background: transcripts.chatBackground(session) })
        : 'none';
    if (chatStep() === 'refuse') {
      vscode.window.showWarningMessage(chatReplyingRenameMessage(session.title));
      return false;
    }
    const name = await showFrom(view, () =>
      vscode.window.showInputBox({
        title: 'Rename Session',
        prompt: `New name for this ${SOURCES[sourceOf(session)].label} session`,
        value: session.titleSource === 'custom' || session.titleSource === 'ai' ? session.title : '',
        valueSelection: [0, session.title.length],
        placeHolder: session.title,
        validateInput: (v) => (v.trim() ? undefined : 'Enter a name'),
      }),
    );
    if (name !== undefined) {
      await view?.focus();
    }
    if (!name?.trim() || name.trim() === session.title) {
      return false;
    }
    let step = chatStep();
    if (step === 'ask') {
      const END = 'End Chat and Rename';
      const text = chatBackgroundRenameMessage(session.title, transcripts.chatBackground(session));
      const choice = await askFrom(view, () => vscode.window.showWarningMessage(text, { modal: true }, 'Keep Chatting', END), (answer) => answer !== END, true);
      if (choice !== END) {
        return false;
      }
      // A message sent, or a turn Copilot CLI started itself, while the question was open is still not cut off.
      step = chatStep();
    }
    if (step === 'refuse') {
      vscode.window.showWarningMessage(chatReplyingRenameMessage(session.title));
      return false;
    }
    if (step === 'end' || step === 'ask') {
      await transcripts.endChat(session);
    }
    try {
      if (copilotDir) {
        await renameCopilotSession(copilotDir, name);
      } else {
        await writeCustomTitle(session.filePath, session.id, name);
      }
    } catch (err) {
      // An open Copilot CLI would write its own copy of the name back, so the rename is refused rather than lost.
      if (err instanceof CopilotSessionOpenError) {
        vscode.window.showWarningMessage(err.message);
      } else {
        vscode.window.showErrorMessage(`Could not rename the session: ${(err as Error).message}`);
      }
      return false;
    }
    await model.reload();
    // A running Claude Code keeps its own copy of the name and writes it back to the log now and then.
    if (!copilot && Date.now() - sortTime(session) < LIVE_MS) {
      vscode.window.showWarningMessage(
        'Renamed. This session looks active: if Claude Code still has it open, it may write its old name back. Use /rename inside that session to make it stick.',
      );
    } else {
      vscode.window.setStatusBarMessage(`Renamed session to “${name.trim()}”`, 3000);
    }
    return true;
  };

  /** `fn` also gets the sidebar when the command came from a session's right-click menu there. */
  const withSession = (fn: (s: SessionInfo, view?: MenuView) => unknown) => (arg: unknown) => {
    const s = toSession(arg);
    if (s) {
      return fn(s, menuView(arg));
    }
    return pickSession(model).then((picked) => picked && fn(picked));
  };

  /** For commands that only make sense for Claude Code sessions: the picker lists only those, and others are refused. */
  const withClaudeSession = (what: string, fn: (s: SessionInfo, view?: MenuView) => unknown) => (arg: unknown) => {
    const s = toSession(arg);
    if (s && !isClaude(s)) {
      vscode.window.showInformationMessage(`${what} works only for Claude Code sessions.`);
      return;
    }
    if (s) {
      return fn(s, menuView(arg));
    }
    return pickSession(model, isClaude).then((picked) => picked && fn(picked));
  };

  /**
   * The sessions kept warm in this window, each with its end time and spend this run: picking one stops it, and with
   * more than one, a last entry stops them all. From the status bar item and Stop Keeping Sessions Warm.
   */
  const keptWarmList = async (): Promise<void> => {
    const kept = transcripts.keptWarmSessions();
    if (!kept.length) {
      vscode.window.showInformationMessage('No session is kept warm in this window.');
      return;
    }
    type Item = vscode.QuickPickItem & { ids: string[] };
    const items: Item[] = kept.map(({ kept: k, session }) => ({
      label: `$(debug-stop) ${session?.title ?? k.sessionId}`,
      description: keptWarmSummary(k, timeOfDay),
      detail: session ? projectName(projectPath(session)) : undefined,
      ids: [k.sessionId],
    }));
    if (kept.length > 1) {
      items.push({ label: '$(debug-stop) Stop all', description: keptWarmStatus(kept.map((k) => k.kept)), ids: kept.map((k) => k.kept.sessionId) });
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Prompt Caches Kept Warm',
      placeHolder: 'Pick a session to stop keeping its prompt cache warm',
      matchOnDescription: true,
    });
    for (const id of picked?.ids ?? []) {
      transcripts.stopKeepWarm({ id });
    }
  };

  /** Keep Session's Prompt Cache Warm… from the palette: a recent Claude Code session whose cache is still warm. */
  const pickWarmSession = async (): Promise<SessionInfo | undefined> => {
    if (!model.allSessions.length) {
      await model.reload();
    }
    const warm = model.allSessions
      .filter((s) => isClaude(s) && transcripts.keepWarmCard(s).canKeepWarm)
      .sort((a, b) => sortTime(b) - sortTime(a));
    if (!warm.length) {
      vscode.window.showInformationMessage(
        'No Claude Code session has a warm prompt cache now. Keep-warm can only keep a cache warm, not bring back one that has expired.',
      );
      return undefined;
    }
    const now = Date.now();
    const picks = toPicks(warm).map((p) => {
      const card = transcripts.keepWarmCard(p.session);
      const left = card.cacheExpires === undefined ? '' : `cache ${Math.max(1, Math.round((card.cacheExpires - now) / 60_000))}m left`;
      return { ...p, description: [card.keptWarm ? `kept warm ${card.keptWarm.summary}` : left, p.description].filter(Boolean).join(' · ') };
    });
    const picked = await vscode.window.showQuickPick(picks, {
      title: "Keep Session's Prompt Cache Warm",
      placeHolder: 'Select a Claude Code session whose prompt cache is still warm',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    return picked?.session;
  };

  /**
   * Permission Mode for New Chats… (SA-208): picks `claudeSessions.chatPermissionMode`, written to the user settings.
   * The first row says what Claude Code's own settings give now, read for the one workspace folder a new chat would
   * start in (with several or none, the managed and user settings only). A chat already open keeps its mode. The row
   * marked current is the one a new chat reads (transcriptPanel's defaultChatMode): only a value the user set counts,
   * never the default VS Code has registered, which can be an earlier version's (userSetValue, SA-207).
   */
  const chooseNewChatMode = async (): Promise<void> => {
    const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
    const folder = folders.length === 1 ? launchFolder(folders[0].uri.fsPath) : undefined;
    const inspected = config().inspect?.<string>('chatPermissionMode');
    const setting = inspected ? userSetValue(inspected) : config().get<string>('chatPermissionMode');
    // SA-192: the managed settings Claude Code last reported, when a tab's probe has asked it; else the managed files.
    const rows = newChatModeItems(setting, claudeDefaults(settingsFiles(folder), process.env, undefined, transcripts.managedTier()), !!folder);
    type Item = vscode.QuickPickItem & { row: NewChatModeItem };
    const items: Item[] = rows.map((row) => ({ label: row.label, description: row.description, detail: row.detail, row }));
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = 'Permission Mode for New Chats';
    qp.placeholder = 'The mode a new Chat here chat with a Claude Code session starts in; an open chat keeps its own';
    qp.matchOnDetail = true;
    qp.items = items;
    const current = items.find((i) => i.row.current);
    if (current) {
      qp.activeItems = [current];
    }
    const picked = await new Promise<NewChatModeItem | undefined>((resolve) => {
      let choice: NewChatModeItem | undefined;
      qp.onDidAccept(() => {
        choice = (qp.selectedItems[0] ?? qp.activeItems[0])?.row;
        qp.hide();
      });
      qp.onDidHide(() => {
        qp.dispose();
        resolve(choice);
      });
      qp.show();
    });
    if (!picked) {
      return;
    }
    await setConfig('chatPermissionMode', settingValueFor(picked.value));
    // A workspace's own value still wins over the user setting in this window, so say so rather than seem to do nothing.
    const where = config().inspect?.<string>('chatPermissionMode');
    const local = where?.workspaceFolderValue ?? where?.workspaceValue;
    if (local !== undefined && local !== settingValueFor(picked.value)) {
      vscode.window.showInformationMessage(
        `Saved in your user settings, but this workspace's own claudeSessions.chatPermissionMode (${local}) still applies to new chats here.`,
      );
    }
  };

  context.subscriptions.push(
    // The Sessions view's … menu: this extension's settings, and the mode new chats start in (SA-208).
    vscode.commands.registerCommand('claudeSessions.openSettings', () =>
      vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXTENSION_ID}`),
    ),
    vscode.commands.registerCommand('claudeSessions.chooseNewChatPermissionMode', () => chooseNewChatMode()),
    // Keep-warm (docs/dev/keep-alive.md section 9). The sidebar's right-click entries get the card's session; the
    // palette's pick one, or list the kept-warm sessions.
    vscode.commands.registerCommand('claudeSessions.keepWarm', withClaudeSession('Keeping the prompt cache warm', (s, view) => transcripts.keepWarmMenu(s, view))),
    vscode.commands.registerCommand('claudeSessions.stopKeepWarm', (arg: unknown) => {
      const s = toSession(arg);
      return s ? transcripts.stopKeepWarm(s) : keptWarmList();
    }),
    vscode.commands.registerCommand('claudeSessions.keepSessionWarm', async (arg: unknown) => {
      const s = toSession(arg) ?? (await pickWarmSession());
      return s && transcripts.keepWarmMenu(s);
    }),
    vscode.commands.registerCommand('claudeSessions.stopKeepingSessionsWarm', () => keptWarmList()),
    vscode.commands.registerCommand('claudeSessions.refresh', () => {
      store.rescan();
      return model.reload();
    }),
    vscode.commands.registerCommand('claudeSessions.focusSearch', () => sidebar.focusSearch()),
    // Puts a query (such as skill:ship-change) in the sidebar's search box; used by the transcript's side panel.
    vscode.commands.registerCommand('claudeSessions.searchFor', (query: unknown) =>
      typeof query === 'string' ? sidebar.searchFor(query) : sidebar.focusSearch(),
    ),
    registerGitContentProvider(),
    registerEditContentProvider(),
    vscode.commands.registerCommand('claudeSessions.searchForFile', (uri?: unknown) => {
      // From the Explorer or a tab's context menu the file comes as an argument; from the palette, the active editor.
      const target = isUri(uri) ? uri : vscode.window.activeTextEditor?.document.uri;
      if (!target) {
        return;
      }
      // The file name alone: transcripts mention a file by absolute path in tool calls and by bare name in prose.
      const name = path.basename(target.fsPath);
      return sidebar.searchFor(/\s/.test(name) ? `"${name}"` : name);
    }),
    vscode.commands.registerCommand('claudeSessions.openOverview', () => overview.show()),
    // The transcript tabs' own zoom; VS Code's window zoom (Ctrl+= / Ctrl+-) is left alone. Ctrl+0 in a tab is bound
    // to the reset in package.json.
    vscode.commands.registerCommand('claudeSessions.zoomInTranscript', () => transcripts.zoomBy(1)),
    vscode.commands.registerCommand('claudeSessions.zoomOutTranscript', () => transcripts.zoomBy(-1)),
    vscode.commands.registerCommand('claudeSessions.resetTranscriptZoom', () => transcripts.zoomBy(0)),
    // The message box's right-click menu (package.json, webviewSection 'composer'); hidden from the palette.
    vscode.commands.registerCommand('claudeSessions.pastePlainText', () => transcripts.pastePlainText()),
    vscode.commands.registerCommand('claudeSessions.search', () => searchSessions(model, (s) => vaultRoleOf(vaultLinks.chip(s)))),
    vscode.commands.registerCommand('claudeSessions.groupByProject', () => setConfig('groupBy', 'project')),
    vscode.commands.registerCommand('claudeSessions.groupByDate', () => setConfig('groupBy', 'date')),
    vscode.commands.registerCommand('claudeSessions.showCurrentWorkspaceOnly', () => setConfig('currentWorkspaceOnly', true)),
    vscode.commands.registerCommand('claudeSessions.showAll', () => setConfig('currentWorkspaceOnly', false)),
    vscode.commands.registerCommand('claudeSessions.resume', withSession((s, view) => resume(s, undefined, false, view))),
    // From a transcript's message box: (session, text, target, mode, pickModel). Not in the command palette.
    vscode.commands.registerCommand('claudeSessions.sendMessage', (arg: unknown, text: unknown, target: unknown, mode: unknown, pickModel: unknown) => {
      const s = toSession(arg);
      return !!s && typeof text === 'string' && sendMessage(s, text, target as ContinueTarget, mode === 'same' ? 'same' : 'handoff', pickModel === true);
    }),
    // The one-click (top bar, sidebar card and right-click, the /clear note): Chat here, or the session's own tool, as
    // the continueInNewSessionTarget setting says.
    vscode.commands.registerCommand(
      'claudeSessions.continueInNewSession',
      withSession((s, view) => continueInNewSession(s, {}, oneClickContinueTarget(sourceOf(s), config().get('continueInNewSessionTarget')), undefined, true, view)),
    ),
    // From a transcript's ⌄ (`from` is 'transcript'), the picker also offers keep-warm, for a Claude Code session whose
    // cache can still be kept warm, and Copy Resume Command, Copy Log Path and Reveal Log.
    vscode.commands.registerCommand('claudeSessions.continueInNewSessionWithModel', (arg: unknown, from?: unknown) =>
      withSession(async (s, view) => {
        const choice = await pickContinuation(s, from === 'transcript' && transcripts.canKeepWarm(s), from === 'transcript', view);
        if (choice === 'keepWarm') {
          await transcripts.keepWarmMenu(s);
          return false;
        }
        if (typeof choice === 'string') {
          await vscode.commands.executeCommand(`claudeSessions.${choice}`, s);
          return false;
        }
        return !!choice && continueInNewSession(s, choice.overrides, choice.target, undefined, false, view);
      })(arg),
    ),
    // The card's right-click, and the row in a transcript's ⌄.
    vscode.commands.registerCommand('claudeSessions.forkSession', withClaudeSession('Fork Session', (s) => transcripts.openFork(s))),
    vscode.commands.registerCommand('claudeSessions.newClaudeSession', () => newClaudeSession()),
    vscode.commands.registerCommand('claudeSessions.newChatSession', () => newChatSession()),
    vscode.commands.registerCommand('claudeSessions.newCopilotChatSession', () => newCopilotChatSession()),
    vscode.commands.registerCommand('claudeSessions.openInClaudeCode', withClaudeSession('Open in Claude Code Chat', (s, view) => openInClaudeCode(s, undefined, view))),
    // Claude Code and Copilot CLI sessions; the picker lists only those, and a VS Code chat is refused.
    vscode.commands.registerCommand('claudeSessions.rename', (arg: unknown) => {
      const s = toSession(arg);
      if (s && !canRename(s)) {
        vscode.window.showInformationMessage('Rename works only for Claude Code and Copilot CLI sessions.');
        return;
      }
      return s ? rename(s, menuView(arg)) : pickSession(model, canRename, 'Select a Claude Code or Copilot CLI session to rename').then((picked) => picked && rename(picked));
    }),
    // Optional arguments: search words to highlight in the transcript, and true to open it in its own tab
    // rather than the shared preview tab.
    vscode.commands.registerCommand('claudeSessions.openTranscript', (arg: unknown, highlight?: unknown, keepOpen?: unknown) =>
      withSession((s) => transcripts.open(s, toTokens(highlight), keepOpen === true))(arg),
    ),
    vscode.commands.registerCommand(
      'claudeSessions.openTranscriptInNewTab',
      withSession((s) => transcripts.open(s, [], true)),
    ),
    vscode.commands.registerCommand(
      'claudeSessions.openRawFile',
      withSession((s) => vscode.window.showTextDocument(vscode.Uri.file(s.filePath), { preview: true })),
    ),
    vscode.commands.registerCommand(
      'claudeSessions.copyId',
      withSession(async (s) => {
        await vscode.env.clipboard.writeText(s.id);
        vscode.window.setStatusBarMessage(`Copied session ID ${s.id}`, 3000);
      }),
    ),
    vscode.commands.registerCommand(
      'claudeSessions.copyResumeCommand',
      withSession(async (s) => {
        if (sourceOf(s) === 'vscode-chat') {
          vscode.window.showInformationMessage('VS Code chats have no resume command. Use Open in Chat instead.');
          return;
        }
        if (refusesUnsafeId(s)) {
          return;
        }
        await vscode.env.clipboard.writeText(copyableResumeCommand(s));
        const unsafe = unsafeInCopiedFolder(projectPath(s));
        if (unsafe !== undefined) {
          vscode.window.showWarningMessage(
            `The path of this session's folder has ${shownCharacter(unsafe)}, which a shell could act on, so the resume command was copied ` +
              'without the cd to that folder. Go to the folder yourself before you paste it.',
          );
          return;
        }
        vscode.window.setStatusBarMessage('Copied resume command', 3000);
      }),
    ),
    vscode.commands.registerCommand(
      'claudeSessions.copyLogPath',
      withSession(async (s) => {
        if (!logExists(s)) {
          return;
        }
        await vscode.env.clipboard.writeText(s.filePath);
        vscode.window.setStatusBarMessage(`Copied log path ${s.filePath}`, 3000);
      }),
    ),
    vscode.commands.registerCommand(
      'claudeSessions.revealLog',
      withSession((s) => logExists(s) && revealInOS(s.filePath)),
    ),
    vscode.commands.registerCommand(
      'claudeSessions.openPr',
      withSession((s) => s.prUrl && vscode.env.openExternal(vscode.Uri.parse(s.prUrl))),
    ),
    vscode.commands.registerCommand('claudeSessions.revealFolder', (arg: unknown) => {
      const folder =
        arg && typeof arg === 'object' && 'projectPath' in arg && typeof arg.projectPath === 'string'
          ? arg.projectPath
          : undefined;
      if (folder) {
        vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
      }
    }),
  );

  model.reload();
}

/** Where a session can continue: a tool whose sessions are listed, or the Claude Code extension's chat. */


interface ValuePick<T extends string = string> extends vscode.QuickPickItem {
  value?: T;
}

const OTHER_MODEL = '\0other';

const IN_INPUT_BOX = 'with the handoff in the input box, to send when you are ready';

/**
 * Asks which tool the new session runs in, then (for a CLI) its model, effort and agent. Undefined when any step is cancelled.
 * The chats have their own model pickers, so they take no overrides. The Claude Code chat is offered, next to its CLI,
 * when the Claude Code extension is installed, and Chat here (a new Claude Code session in a transcript tab) after
 * them, for a session from any tool. With `keepWarm`, a last entry opens the keep-warm menu instead, and
 * 'keepWarm' says it was picked. With `copy`, the entries of sessionCopyPicks come after the tools, and the command
 * name says which was picked. `view`, here and in the steps below, is the sidebar when its menu was used.
 */
async function pickContinuation(
  session: SessionInfo,
  keepWarm = false,
  copy = false,
  view?: MenuView,
): Promise<{ target: ContinueTarget; overrides: Overrides } | 'keepWarm' | 'forkSession' | SessionCopyCommand | undefined> {
  const title = 'Continue in New Session';
  const own = sourceOf(session);
  const claudeChat = !!vscode.extensions.getExtension(CLAUDE_CODE_EXTENSION);
  const tools = [own, ...SOURCE_IDS.filter((id) => id !== own)].flatMap((id): ValuePick<ContinueTarget>[] => {
    const pick: ValuePick<ContinueTarget> = {
      label: `$(${id === 'claude' ? 'sparkle' : SOURCES[id].icon}) ${id === 'claude' && claudeChat ? 'Claude Code CLI' : SOURCES[id].label}`,
      description: id === own ? 'same as this session' : undefined,
      detail: id === 'vscode-chat' ? `A new chat ${IN_INPUT_BOX}` : id === 'claude' && claudeChat ? 'In a terminal' : undefined,
      value: id,
    };
    if (id !== 'claude') {
      return [pick];
    }
    return [
      pick,
      ...(claudeChat
        ? [
            {
              label: '$(comment-discussion) Claude Code Chat',
              description: 'VS Code extension',
              detail: `A new Claude Code tab ${IN_INPUT_BOX}`,
              value: 'claude-chat' as const,
            },
          ]
        : []),
      // This extension's own chat, for a session from any tool: always a new Claude Code session, after the others.
      {
        label: '$(comment) Chat here',
        description: 'SessionsAI tab',
        detail: 'A new Claude Code session in a transcript tab, sent the handoff at once',
        value: 'chat-here',
      },
    ];
  });
  // How many steps follow depends on the tool (none for the chats, three for a CLI), so
  // this one has no count; the steps after it count from 1 once the tool is known.
  const keepWarmPick: ValuePick<ContinueTarget> = {
    label: '$(watch) Keep prompt cache warm…',
    description: 'keep this session warm instead, to resume it later',
  };
  // From the transcript's ⌄ only: the copy and reveal entries, set apart from the tools by a line.
  const copyPicks = copy ? sessionCopyPicks(session) : [];
  // From there too: a copy of this session, which goes on beside it (SA-737).
  const forkPick: ValuePick<ContinueTarget> = {
    label: '$(repo-forked) Fork Session',
    detail: 'In a new Chat here tab. This session does not change.',
  };
  const picks: ValuePick<ContinueTarget>[] = [
    ...tools,
    ...(copy && isClaude(session) ? [{ label: '', kind: vscode.QuickPickItemKind.Separator }, forkPick] : []),
    ...(copyPicks.length ? [{ label: '', kind: vscode.QuickPickItemKind.Separator }, ...copyPicks.map((p) => ({ ...p, value: undefined, copy: p.value }))] : []),
    ...(keepWarm ? [keepWarmPick] : []),
  ];
  const tool = await showFrom(view, () => vscode.window.showQuickPick(picks, { title: `${title}: tool`, placeHolder: 'Where the new session runs' }));
  if (tool === keepWarmPick) {
    return 'keepWarm';
  }
  if (tool === forkPick) {
    return 'forkSession';
  }
  const copied = (tool as { copy?: SessionCopyCommand } | undefined)?.copy;
  if (copied) {
    return copied;
  }
  if (!tool?.value) {
    return undefined;
  }
  const target = tool.value;
  // The chats have their own model pickers; Chat here's agent step comes in continueInNewSession, after its folder.
  if (target === 'vscode-chat' || target === 'claude-chat' || target === 'chat-here') {
    return { target, overrides: {} };
  }
  const overrides = await pickOverrides(session, target, title, await agentStepFor(session, target, false), view);
  return overrides && { target, overrides };
}

/**
 * The Claude Code agents for a session's folder and the user's agents folder (`agents` under CLAUDE_CONFIG_DIR, or
 * ~/.claude/agents). Empty when there are none or neither folder can be read.
 */
function agentsFor(session: SessionInfo): Promise<AgentInfo[]> {
  return agentsIn(projectPath(session) || undefined);
}

/** The Claude Code agents for a session started in `folder`, as for agentsFor. */
async function agentsIn(folder: string | undefined): Promise<AgentInfo[]> {
  try {
    return await listAgents(folder, userAgentsDir());
  } catch {
    return [];
  }
}

/**
 * The folder a new Chat here session starts in when no other is known: the workspace's when it has one, picked when it
 * has several, and chosen in a dialog when none is open. Undefined when cancelled.
 */
function newChatFolder(title: string, view?: MenuView): Promise<string | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
  return folders.length === 1 ? Promise.resolve(folders[0].uri.fsPath) : pickFolder(title, view);
}

/**
 * The Claude Code agent a new Chat here session in `cwd` starts as. Asked only when the folder or the user's agents
 * folder has agents (Default, the first row, is none); with none, `{}` and no step. Undefined when cancelled.
 */
async function newChatAgent(cwd: string, title: string, view?: MenuView): Promise<{ name?: string } | undefined> {
  const agents = await agentsIn(cwd);
  return agents.length ? pickAgent({ ...claudeAgentStep(agents), typed: undefined }, `${title}: agent`, view) : {};
}

const OTHER_FOLDER = '\0other-folder';

/**
 * The folder a new session starts in: a workspace folder (the first is the default) or, as the alternative, one chosen
 * in a folder dialog, which is the only way when no folder is open. Undefined when cancelled.
 */
async function pickFolder(title: string, view?: MenuView): Promise<string | undefined> {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file');
  const browse = async () => {
    const chosen = await vscode.window.showOpenDialog({
      title,
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Start Here',
      defaultUri: folders[0]?.uri,
    });
    if (!chosen?.length) {
      await view?.focus();
    }
    return chosen?.[0]?.fsPath;
  };
  if (!folders.length) {
    return browse();
  }
  const picks: ValuePick[] = [
    ...folders.map((f) => ({ label: `$(root-folder) ${f.name}`, description: f.uri.fsPath, value: f.uri.fsPath })),
    { label: '$(folder-opened) Choose a folder…', description: 'any folder on this machine', value: OTHER_FOLDER },
  ];
  const picked = await showFrom(view, () => vscode.window.showQuickPick(picks, { title: `${title}: folder`, placeHolder: 'Folder the session starts in' }));
  return picked?.value === OTHER_FOLDER ? browse() : picked?.value;
}

const OTHER_AGENT = '\0other-agent';

/** What the agent step offers: `first` starts with no `--agent`, then the agents found, then a name typed in, if any. */
interface AgentStep {
  first: ValuePick;
  agents: ValuePick[];
  placeHolder: string;
  typed?: { description: string; prompt: string; validateInput?: vscode.InputBoxOptions['validateInput'] };
}

/**
 * The agent step of a CLI session in `session`'s folder, new or (`resumes`) this one again; undefined when there is none:
 * Claude Code ignores --agent when resuming. Copilot CLI takes it then too, and keeps it for the session's later resumes.
 */
async function agentStepFor(session: SessionInfo, target: SessionSource, resumes: boolean): Promise<AgentStep | undefined> {
  if (target === 'claude') {
    return resumes ? undefined : claudeAgentStep(await agentsFor(session));
  }
  if (target !== 'copilot-cli') {
    return undefined;
  }
  // The folder the terminal starts in, which is where Copilot CLI looks: VS Code's own choice when the session's is gone.
  const folder = existingFolder(session);
  const settings = terminalEnvSettings();
  const userDir = copilotTerminalAgentsDir(settings);
  const agents = await listCopilotAgents(folder ?? defaultTerminalFolder(), userDir, copilotTerminalHome(settings));
  return copilotAgentStep(agents, copilotTyped(folder).other, resumes, userDir !== undefined);
}

const shortDetail = (text: string | undefined) => text && (text.length > 200 ? `${text.slice(0, 199)}…` : text);

/** A name that isn't an agent is left to Claude Code, which stops with "--agent 'x' not found" and lists the ones it has. */
function claudeAgentStep(agents: AgentInfo[]): AgentStep {
  return {
    first: { label: '$(settings-gear) Default (no agent)', description: 'whatever your Claude Code settings say' },
    agents: agents.map((a) => ({
      label: `$(${a.scope === 'project' ? 'folder' : 'account'}) ${a.name}`,
      description: a.scope === 'project' ? 'project agent' : 'user agent',
      detail: shortDetail(a.description),
      value: a.name,
    })),
    placeHolder: agents.length ? 'Claude Code agent for the new session (claude --agent)' : 'No agents found in this project or ~/.claude/agents',
    typed: { description: 'any agent Claude Code knows, as for claude --agent', prompt: 'Agent name, as for claude --agent' },
  };
}

/**
 * The same for Copilot CLI, whose agents may be files written for Claude Code: a row says where its file is, and what that
 * means for one in .claude/agents. Hidden agents, and names a shell could act on (isCopilotAgent), are not offered. Unlike
 * Claude Code, Copilot CLI goes on without a role when it doesn't know the name, so the box says so for one not found here;
 * a plugin's or an organization's is not, and still works. `resumes`: a session keeps the agent it has when none is passed,
 * and no argument takes it off, so the first row keeps it. Without `personal` the terminal's COPILOT_HOME, or its
 * home folder, could not be told, so `agents` has none of the user's own, and the step says so.
 */
function copilotAgentStep(agents: CopilotAgentInfo[], other: boolean, resumes: boolean, personal: boolean): AgentStep {
  const offered = agents.filter((a) => !a.hidden && isCopilotAgent(a.name, undefined, other));
  return {
    first: resumes
      ? { label: "$(settings-gear) Keep the session's agent", description: 'the one it has now, if any' }
      : { label: '$(settings-gear) Default (no agent)', description: 'Copilot CLI without a role' },
    agents: offered.map((a) => ({
      label: `$(${a.scope === 'project' ? 'folder' : 'account'}) ${a.name}`,
      description:
        a.folder === 'personal' ? 'personal agent' : a.folder === '.claude/agents' ? '.claude/agents · written for Claude Code, some tools may not work' : a.folder,
      detail: shortDetail([a.displayName, a.description].filter(Boolean).join(' · ')) || undefined,
      value: a.name,
    })),
    placeHolder: !personal
      ? "Your personal agents aren't listed: can't tell which folder the terminal has them in"
      : offered.length
        ? `GitHub Copilot CLI agent for ${resumes ? 'this' : 'the new'} session (copilot --agent)`
        : "No agents found in this project or Copilot CLI's own agents folder",
    typed: {
      description: 'any agent Copilot CLI knows, as for copilot --agent',
      prompt: 'Agent name, as for copilot --agent',
      validateInput: (value) => {
        const name = value.trim();
        if (!name) {
          return undefined;
        }
        if (!isCopilotAgent(name, undefined, other)) {
          return copilotAgentRule(name, other);
        }
        const found = agents.find((a) => a.name === name) ?? agents.find((a) => a.displayName === name);
        if (!found) {
          return {
            message: `No agent "${name}" was found here${personal ? '' : ", and your personal agents couldn't be looked up"}. If Copilot CLI doesn't know the name either, it goes ahead without an agent.`,
            severity: vscode.InputBoxValidationSeverity.Warning,
          };
        }
        return found.hidden
          ? { message: `"${name}" is set not to be offered (user-invocable: false), but Copilot CLI starts with it.`, severity: vscode.InputBoxValidationSeverity.Info }
          : undefined;
      },
    },
  };
}

/**
 * Asks for the model, then the effort, then, when `agents` is given (agentStepFor), the agent: none, one of those found, or
 * a name typed in. Undefined when any step is cancelled. `session` is the one being continued, whose
 * model and effort are offered; none for a blank session. A Copilot CLI target is offered Copilot CLI's own levels, and
 * Auto skips the effort step, since it refuses every level.
 */
async function pickOverrides(
  session: SessionInfo | undefined,
  target: SessionSource,
  title: string,
  agents?: AgentStep,
  view?: MenuView,
): Promise<Overrides | undefined> {
  const steps = agents ? 3 : 2;
  const usedHere = 'used by this session';
  const claude = target === 'claude';
  const settings = claude ? 'whatever your Claude Code settings say' : 'whatever your Copilot CLI settings say';
  // Aliases always mean the latest model of each family, so the list doesn't go stale. Copilot CLI's models change
  // with your plan, so it is offered the session's own model and a free-form name.
  const models: ValuePick[] = [
    { label: '$(settings-gear) Default', description: settings },
    ...(claude
      ? [
          { label: 'Opus', description: 'opus · latest Opus', value: 'opus' },
          { label: 'Sonnet', description: 'sonnet · latest Sonnet', value: 'sonnet' },
          { label: 'Haiku', description: 'haiku · latest Haiku', value: 'haiku' },
          { label: 'Fable', description: 'fable · latest Fable', value: 'fable' },
        ]
      : []),
    // Copilot CLI's model is typed into a shell, so a session model isCopilotModel refuses is not offered.
    ...(session?.model && sourceOf(session) === target && (claude || isCopilotModel(session.model))
      ? [{ label: session.model, description: usedHere, value: session.model }]
      : []),
    { label: '$(edit) Other model…', description: 'enter a model name', value: OTHER_MODEL },
  ];
  const model = await showFrom(view, () => vscode.window.showQuickPick(models, { title: `${title} (1/${steps}): model`, placeHolder: 'Model for the new session' }));
  if (!model) {
    return undefined;
  }
  let modelValue = model.value;
  if (modelValue === OTHER_MODEL) {
    modelValue = (
      await showFrom(view, () =>
        vscode.window.showInputBox({
          title,
          prompt: claude ? 'Model alias or full name, as for claude --model' : 'Model name, as for copilot --model',
          placeHolder: claude ? 'claude-opus-5-6' : 'gpt-5.4',
          // Claude Code gets its model as an argument, not typed into a shell, so only Copilot CLI's is checked.
          ...(claude ? {} : { validateInput: copilotModelInputError }),
        }),
      )
    )?.trim();
    if (!modelValue) {
      return undefined;
    }
  }
  // Copilot CLI's Auto refuses every reasoning effort, and would exit at once with one (SA-388), so it has no effort step.
  const noEffort = !claude && !!modelValue && isAutoModel(modelValue);
  const sessionEffort = session && sourceOf(session) === target ? session.usage?.effort : undefined;
  const efforts: ValuePick[] = [
    { label: '$(settings-gear) Default', description: settings },
    // Copilot CLI has its own levels, None and Minimal as well (SA-338).
    ...(claude ? EFFORTS : COPILOT_EFFORTS).map((e) => ({
      label: e === 'xhigh' ? 'Extra high' : e.charAt(0).toUpperCase() + e.slice(1),
      description: [e === 'xhigh' ? 'xhigh' : '', e === sessionEffort ? usedHere : ''].filter(Boolean).join(' · ') || undefined,
      value: e,
    })),
  ];
  const effort = noEffort
    ? efforts[0]
    : await showFrom(view, () => vscode.window.showQuickPick(efforts, { title: `${title} (2/${steps}): effort`, placeHolder: 'Effort level for the new session' }));
  if (!effort) {
    return undefined;
  }
  if (!agents) {
    return { model: modelValue, effort: effort.value };
  }
  const agent = await pickAgent(agents, `${title} (3/${steps}): agent`, view);
  return agent && { model: modelValue, effort: effort.value, agent: agent.name };
}

/**
 * The agent step. `{ name: undefined }` is its first row, no `--agent`; undefined is cancelled. An empty or cancelled name
 * box goes back to the list. Without `typed` (Chat here, whose print mode ignores an unknown agent rather than refusing it),
 * only the agents found are offered.
 */
async function pickAgent(step: AgentStep, title: string, view?: MenuView): Promise<{ name?: string } | undefined> {
  const { typed } = step;
  const picks: ValuePick[] = [
    step.first,
    ...step.agents,
    ...(typed ? [{ label: '$(edit) Enter an agent name…', description: typed.description, value: OTHER_AGENT }] : []),
  ];
  for (;;) {
    const picked = await showFrom(view, () =>
      vscode.window.showQuickPick(picks, { title, placeHolder: step.placeHolder, matchOnDescription: true, matchOnDetail: true }),
    );
    if (!picked) {
      return undefined;
    }
    if (picked.value !== OTHER_AGENT || !typed) {
      return { name: picked.value };
    }
    const name = (
      await showFrom(view, () =>
        vscode.window.showInputBox({ title, prompt: typed.prompt, placeHolder: 'code-reviewer', ...(typed.validateInput ? { validateInput: typed.validateInput } : {}) }),
      )
    )?.trim();
    if (name) {
      return { name };
    }
  }
}

interface SessionPick extends vscode.QuickPickItem {
  session: SessionInfo;
}

function toTokens(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string' && !!t) : [];
}


function toPicks(sessions: SessionInfo[]): SessionPick[] {
  return sessions.map((s) => ({
    label: s.title,
    description: [isClaude(s) ? '' : SOURCES[sourceOf(s)].short, projectName(projectPath(s)), formatRelative(sortTime(s))].filter(Boolean).join(' · '),
    detail: [s.firstPrompt, s.lastPrompt !== s.firstPrompt ? s.lastPrompt : undefined]
      .filter(Boolean)
      .map((p) => p!.replace(/\s+/g, ' ').slice(0, 200))
      .join('  ⋯  '),
    session: s,
  }));
}

async function pickSession(
  model: SessionModel,
  filter?: (s: SessionInfo) => boolean,
  placeHolder = filter ? 'Select a Claude Code session' : 'Select a session',
): Promise<SessionInfo | undefined> {
  if (!model.allSessions.length) {
    await model.reload();
  }
  const sessions = model.visibleSessions();
  const picked = await vscode.window.showQuickPick(toPicks(filter ? sessions.filter(filter) : sessions), {
    placeHolder,
    matchOnDescription: true,
    matchOnDetail: true,
  });
  return picked?.session;
}

const RESUME_BUTTON: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('play'), tooltip: 'Resume in terminal' };

/** `vaultRole` answers vault:KEY from the sidebar's links (SA-461), so only while the sidebar or an item panel holds the vault. */
async function searchSessions(model: SessionModel, vaultRole: (s: SessionInfo) => VaultRoleOf | undefined): Promise<void> {
  if (!model.allSessions.length) {
    await model.reload();
  }
  const qp = vscode.window.createQuickPick<SessionPick>();
  qp.placeholder = 'Search sessions and transcripts ("exact phrase", -exclude, a OR b, source:copilot, file:a.ts, skill:x, has:commits, vault:SA-12) — Enter opens the transcript';
  qp.matchOnDescription = true;
  qp.matchOnDetail = true;
  const basePicks = toPicks(model.visibleSessions()).map((p) => ({ ...p, buttons: [RESUME_BUTTON] }));
  const byKey = new Map(basePicks.map((p) => [sessionKey(p.session), p]));
  qp.items = basePicks;
  // The quick pick's own fuzzy filter knows neither the query syntax nor the transcripts, so while searching the
  // list holds only our matches, all marked alwaysShow so the built-in filter leaves them alone. Sessions found
  // via their transcript show the matching passage in place of their prompts.
  qp.onDidChangeValue((value) => {
    const q = parseQuery(value);
    if (isEmptyQuery(q)) {
      qp.items = basePicks;
      return;
    }
    qp.items = model
      .search(q, (s) => {
        const p = byKey.get(sessionKey(s));
        return p ? [p.label, p.description, p.detail].join('\0') : '';
      }, vaultRole)
      .flatMap((hit) => {
        const p = byKey.get(sessionKey(hit.session));
        const description = [vaultMark(hit.vault), p?.description].filter(Boolean).join(' · ');
        return p ? [{ ...p, alwaysShow: true, description, detail: hit.snippet ? `$(quote) ${hit.snippet}` : p.detail }] : [];
      });
  });
  qp.onDidTriggerItemButton((e) => {
    qp.hide();
    vscode.commands.executeCommand('claudeSessions.resume', e.item.session);
  });
  qp.onDidAccept(() => {
    const item = qp.selectedItems[0];
    const highlight = parseQuery(qp.value).highlight;
    qp.hide();
    if (item) {
      vscode.commands.executeCommand('claudeSessions.openTranscript', item.session, highlight);
    }
  });
  qp.onDidHide(() => qp.dispose());
  qp.show();
}

/** Ends the transcript tabs' chat processes; set by activate. */
let disposeChats: (() => Promise<void>) | undefined;
/** The window's agent vault for the vault views (SA-433, SA-434 on). */
let agentVaultHost: AgentVaultHost | undefined;
/** What the Escape key bindings of pickers go by: the side bar views' (SA-513, SA-528) and the item panels' (SA-525). Off when the extension stops. */
let viewPickers: RowPickers[] = [];

/** The window is closing: every chat process gets its stdin closed, and is killed if it does not exit in time. */
export function deactivate(): Promise<void> | undefined {
  const done = disposeChats?.();
  disposeChats = undefined;
  // The agent vault's watcher stops here too (SA-433).
  const host = agentVaultHost?.dispose();
  agentVaultHost = undefined;
  const pickers = viewPickers.map((p) => p.dispose());
  viewPickers = [];
  return done || host || pickers.length ? Promise.all([done, host, ...pickers]).then(() => undefined) : undefined;
}
