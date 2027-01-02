import { spawn, type SpawnOptions } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { existsSync, readFileSync, statSync } from 'fs';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  ChatChild,
  CHAT_IMAGE_TYPES,
  ChatImage,
  chatImages,
  chatEnv,
  ChatMessage,
  CHAT_MODELS,
  ClaudeChat,
  cliModeName,
  cliPermissionMode,
  DEFAULT_PERMISSION_MODE,
  EFFORTS,
  FOLLOW_CLAUDE_CODE,
  isChatEffort,
  isChatModel,
  isClearCommand,
  isPermissionMode,
  isPlanApproveMode,
  isRewindCommand,
  LivePiece,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  MAX_MESSAGE_IMAGE_BYTES,
  NoticePiece,
  PermissionMode,
  PermissionPiece,
  pickerMode,
  RECENT_WRITE_MS,
  RelayUnsent,
  remoteCommand,
  REWIND_BUSY_REASON,
  REWIND_ENDING_REASON,
  REWIND_IN_FLIGHT_REASON,
  REWIND_QUEUED_REASON,
  resolveClaudeExecutable,
  resolveExecutable,
  SentContext,
  SessionChat,
  shownStartMode,
  startingPermissionMode,
  stricterMode,
  userSetValue,
} from './claudeChat';
import { attentionMessage, chatAttention, ChatSeen } from './chatNotify';
import { onText } from './childOutput';
import {
  REWIND_BOTH,
  REWIND_CODE,
  REWIND_KEEP,
  REWIND_COMMAND_NOTICE,
  REWIND_ELSEWHERE_REASON,
  REWIND_STOP_FIRST,
  REWIND_TERMINAL_REASON,
  REWIND_TITLE,
  rewindCodeNotice,
  rewindConfirm,
  rewindDoneNotice,
  rewindConversationAfterStops,
  rewoundImages,
  stopFirstRefusal,
} from './chatRewind';
import { hoverDelay, hoverDelayAttr } from './tooltips';
import { ReduceMotion, reduceMotionClass, reduceMotionSetting } from './motion';
import { aliasResolvesTo, canonicalModel, claudeDefaults, ClaudeDefaults, effortCap, managedEffort, ModelReport, ownDefaults, ownDefaultsWanted, settingsFiles } from './claudeSettings';
import { chatModes, chatSpeaker, chatStateMessage, contextChips, liveTodos, NoticeButton, renderLive, renderTodos } from './chatView';
import { contextBlocks, contextLabel, contextTitle, holdsContextBack, ideContextLabel, ideContextPlaceholder } from './editorContext';
import { EditorTracker } from './editorTracker';
import {
  COPILOT_EFFORTS,
  COPILOT_EXECUTABLE,
  type CopilotProgram,
  CopilotChat,
  CopilotLive,
  DEFAULT_COPILOT_MODE,
  copilotModelInputError,
  isCopilotEffort,
  isCopilotMode,
  isCopilotModel,
  unsafeCopilotModel,
  unsafeShellPath,
} from './copilotChat';
import { COPILOT_STOP_TIP, taskNames } from './copilotBackground';
import { COPILOT_MODELS_MAX_BYTES, COPILOT_MODELS_TIMEOUT_MS, CopilotModelCatalog, type CopilotModelList } from './copilotModels';
import { shortModelName } from './modelNames';
import { killCommandTrees, killedWithTree, killTurnTree, turnSpawnOptions } from './copilotProcess';
import { CommandsProber } from './commandProbe';
import { AppliedDefaults, DefaultsProber, ManagedSettings } from './defaultsProbe';
import { lastUsedEffort, lastUsedMode, lastUsedModel } from './lastUsed';
import { e2eEnv, e2eRecord } from './e2eEnv';
import { listMentionFiles } from './fileMentions';
import { forkLabel, ForkLinks, forkLinks, forkOrigin, originalsOf } from './forks';
import { findForkLog, FORK_CLEAR_NOTICE, FORK_KEPT_REASON, FORK_REWIND_NOTICE, type ForkDraft, forkExtent, forkName, forkNotice, forkPick, type ForkPoint, type ForkSource, forkSource, newFork, originalNow, readForkTail } from './forkStart';
import { escapeHtml, formatDateTime, formatTokens, formatUsd } from './format';
import {
  renderRunMessage,
  routeRelaysUnsent,
  RUN_ELSEWHERE_REASON,
  COPILOT_RUN_MESSAGE_REASON,
  COPILOT_RUN_STOP_REASON,
  RUN_FINISHED_REASON,
  RUN_NO_CHAT_REASON,
  runEnded,
  runMessageBlock,
  RunUnsent,
  SHELL_STOP_FINISHED_REASON,
  SHELL_STOP_NO_CHAT_REASON,
  shellNotRunningNote,
  shellStopConfirm,
  STOP_FINISHED_REASON,
  STOP_NO_CHAT_REASON,
  stopBlock,
  stopButtonHtml,
  stopConfirm,
  stopName,
  stopNotRunningNote,
} from './runMessage';
import { collectInsights, Commit, editsAsDiff, FileTouch, historyMark, SessionInsights, SubagentFile, SubagentWork, subagentWork, Todo, TodoStatus, TodoTracker, todoTracker, USER_MODIFIED_NOTE } from './insights';
import { readCopilotTodos } from './copilotTodos';
import { cacheExpiry, COORD_MS, DEFAULT_SPEND_CAP_USD, KeepWarm, KeptWarm, MIN_LEFT_MS, lastWarmed, SessionCacheState, sessionCacheState, SharedState } from './keepWarm';
import {
  cacheExpiresWith,
  canStartKeepWarm,
  checkKeepWarmHours,
  customKeepWarmPrompt,
  DEFAULT_KEEP_WARM_DURATION,
  KeepWarmChoice,
  keepWarmChoices,
  KeepWarmDurationId,
  KeepWarmMenuInput,
  parseKeepWarmHours,
  KeepWarmView,
  keepWarmView,
  keptWarmSummary,
  toDurationId,
  usd,
} from './keepWarmView';
import { LiveProcess, liveProc, LiveSessions, LiveTaskProgress, liveTasks, liveWarning, readRunningTasks, renderLiveNotice, RunningTask, SessionLive, settleWaitingFromDisk, tasksLaunchedFrom, tasksOf, trackTasks, unorphaned, whereLive } from './liveSessions';
import { launchFolder } from './launchFolder';
import { changeCounts, editChange, renderChange } from './lineDiff';
import { canOpenEditDiff, changesByFile, editDiffCalls, editDiffTitle, readEditSides, readWholeChange, readWholeChanges, wholeChangeTitle } from './loggedEdits';
import { fixImageRanges, readLoggedImages } from './loggedImages';
import { readLogTail } from './logTail';
import { renderLoggedAsk } from './loggedQuestions';
import { renderLoggedPlan } from './loggedPlans';
import { renderStartHooks } from './loggedHooks';
import { renderMarkdown, renderVaultMarkdown } from './markdown';
import { projectName, projectPath, SessionModel } from './model';
import { PermissionDiffs } from './permissionDiff';
import { runGit, thisComputer } from './programs';
import { NPM_PACKAGES, SCRIPT_ENV, shimProgram } from './terminalCommand';
import { diffFile } from './proposedEdit';
import { type MenuView, showFrom } from './rowPickers';
import { AutoOnlyState, autoOnlyHolds, imagesLabel, LoggedImage, LOGGED_IMAGE_TYPES, parseTranscript, SessionInfo, SubagentRun, TranscriptEntry, TranscriptPart, TurnStats, UnfinishedAgents, unfinishedHeading, unfinishedMore } from './sessionParser';
import { findSubagentRun, readNestedRuns, readShownRuns, runParent } from './sessionStore';
import { commandsFromInitialize, copilotSlashMenu, fallbackReported, loadReported, ReportedCommands, sameReported, SlashCommand, slashMenu, storedKinds, storedNewest, storeReported, withMcpPrompts } from './slashCommands';
import { trustQuestion, TrustAnswer, TrustAnswers } from './copilotTrust';
import { COPILOT_SKILLS_MAX_BYTES, COPILOT_SKILLS_TIMEOUT_MS, CopilotSkillCatalog } from './copilotSkills';
import { skillFolders } from './skillFolders';
import { debounceWithMaxWait, modelEffortHtml, modelEffortTitle, progressCounts, SubagentProgress, SubagentProgressReader, type ModelEffort } from './subagentProgress';
import { parseTranscriptAndTasks } from './transcripts';
import { findCopilotSubagentRun, parseCopilotTranscript } from './copilotCliParser';
import { copilotSessionDir, copilotSessionHolders } from './copilotRename';
import { diffBlocks, logSignature, tookLivePlace } from './transcriptUpdate';
import {
  canRename,
  canResumeIn,
  claudeChatLaunch,
  ContinueTarget,
  isClaude,
  NO_FOLDER,
  oneClickContinueTitle,
  sessionKey,
  SessionSource,
  SourceInfo,
  SOURCES,
  sourceOf,
} from './sources';
import { UsageSummary } from './usage';
import { autoCheckDue, shortReason, spawnUsageCheck, USAGE_AUTO_LOOK_MS, UsageChecker, UsageCheckResult } from './usageCheck';
import { usageFresh } from './workerUsageGate';
import { Billing, BillingInfo, learnedBilling, noKeyOverrides, normalizeBilling, sameBilling, StoredBilling } from './loginBilling';
import { LimitsView, limitsView, mergeLimits, normalizeLimits, UsageLimits } from './usageLimits';
import { spendLimit, SpendView, spendView } from './apiSpend';
import { openTextDiff } from './textDiff';
import { filePathOf, projectFileOf } from './tools';
import { AGENT_VAULT_SERVER, copilotAgentVaultStatus, copilotMcpConfigArgs, embedVersionLabel, mcpConfigArgs, VaultServerRecord, withEnv } from './vaultServer';
import type { WorkerRepoSettings, WorkerRepoSettingsHandle } from './workerRepoSettings';
import { LatestHandoff, SessionChip, VAULT_STATUS_ICONS, vaultStatusWord } from './vaultSessionLinks';
import { OPEN_VAULT_ITEM_COMMAND as OPEN_VAULT_ITEM } from './vaultRowMenu';
import { SESSION_VAULT_ITEM_COMMAND } from './sidebarView';

type ToolPart = Extract<TranscriptPart, { kind: 'tool_use' }>;

/** A transcript tab and what it currently shows; the preview tab switches sessions, so this is mutable. */
interface TranscriptTab {
  panel: vscode.WebviewPanel;
  session: SessionInfo;
  /** Search words to highlight, from the search that opened it. */
  highlight: string[];
  preview: boolean;
  /** While openNew sends its first message: the agent vault server the process it starts gets, or none (SA-556). */
  firstVault?: { server: ReturnType<VaultServerHooks['inline']> };
  /** What the session did, as last rendered; the side panel's file actions look up edits here. */
  insights?: SessionInsights;
  /**
   * The to-do list the chat's to-do panel carries on from (chatTodos): Claude's as the log last read leaves it; for
   * Copilot CLI, its to-do database's (SA-389), else the log's update_todo list.
   */
  todos?: TodoTracker;
  /** The chat's `session.todos_changed` count when the Copilot CLI to-do database was last read (chatTodos). */
  todosRead?: number;
  /**
   * Set when the tab shows one of the session's subagent runs instead of the session: no resume, and nothing sent to
   * the session itself. Its own message box passes a message on to the run through the session's chat (runMessage).
   */
  run?: SubagentRun;
  /** A run's tab opened from a fork that copied the run: the fork's key, for the way back. The tab's session is the original. */
  runBack?: string;
  /** A run's tab: reads the run's own log incrementally, to tell whether it has ended (runBlock). */
  runReader?: SubagentProgressReader;
  /** A run's tab: why its message box cannot send, as the page last got it ('' when it can). */
  runBlocked?: string;
  /** A run's tab: its Stop as the page last got it, why it is off ('' when it can stop) and whether one is on its way. */
  runStop?: { blocked: string; stopping: boolean };
  /** A run's tab: a message box state check is waiting in the queue. */
  runBoxQueued?: boolean;
  /** A run's tab: messages the main session gave back unsent that its page has not yet said it has (relayUnsent). */
  runUnsent?: RunUnsent[];
  /** What the page was last drawn from, so a live update can tell whether the log changed and send only what did. */
  shown?: { file: string; sig: string; blocks: string[]; shape: string };
  /**
   * The agent vault items as last drawn (SA-437): the header's chips without the fork and vault chips, the whole chips, and the
   * keys the page's `openVaultItem` indexes name, owned first, then touched.
   */
  vaultDrawn?: { chipsBase: string; chips: string; keys: string[] };
  /** The fork chip and the list of forks as last drawn (SA-733), so sessions that leave them alone redraw nothing. */
  forksDrawn?: string;
  /** A redraw of the vault items and forks is waiting in the queue. */
  vaultQueued?: boolean;
  /** When the page was last set (webview.html), which FOCUS_ON_LOAD_MS counts from. */
  pageSetAt?: number;
  /** TranscriptPanels.focusMoves when the tab was last opened or asked for: a change since means the keyboard went elsewhere. */
  focusMovesAtOpen: number;
  /** Draws run one at a time per tab, in order. */
  queue: Promise<void>;
  /** A live update is waiting in the queue, so another would find nothing new. */
  updateQueued?: boolean;
  /** Watches a subagent run's own log, which the extension's session watcher does not cover. */
  watcher?: { file: string; disposable: vscode.Disposable };
  disposed?: boolean;
  /** "Chat here": the Claude Code or Copilot CLI chat this tab talks to, once the first message is sent. */
  chat?: SessionChat;
  /** A chat ended during a turn, still shown here while its reply finishes and its process exits. */
  ending?: SessionChat;
  /**
   * An ended chat whose process has exited with something of it still to show (its last reply, say), until the log read
   * made then is drawn (dropEnded). That shows above whatever the tab's next chat does; for all else the chat is gone.
   */
  ended?: SessionChat;
  /**
   * Messages sent while a chat with the session was still ending: shown as waiting until its process has exited, then
   * sent to a new chat, in order.
   */
  waiting?: ChatMessage[];
  /**
   * Why the tab did not do what was just asked of it, where no chat can say so (`/rc` while messages wait, or with the
   * session open in a terminal): shown last in the pending part until the next message or Remote Control request.
   */
  notice?: string;
  /**
   * `/rc` (or the button) asked for Remote Control while no chat process was up: set while the tab waits for an ended
   * chat to exit and for the checks before a start, so the page shows it as turning on. Each request has its own
   * token, and one taken away meanwhile (turned off, the tab switched session, the session let go of elsewhere, or
   * handed to the chat a message sent meanwhile starts) is not acted on. `text`: the `/rc` typed, which goes back to
   * the box if the request is dropped (none for the button).
   */
  remoteStarting?: { text?: string };
  /** A Fork from here pressed in this tab is opening its fork (SA-739): a second press meanwhile opens no second one. */
  forking?: boolean;
  /** A rewind is under way from this tab (SA-324): from the press until its requests are answered or it is cancelled. */
  rewinding?: boolean;
  /** The permission mode the chat runs (or will run) in: a PermissionMode for Claude Code, a CopilotMode for Copilot CLI. */
  chatMode: string;
  /**
   * The user picked chatMode in this tab. A preview tab that switches to another session keeps a picked mode; one it
   * only started in comes from the setting again, so a setting changed meanwhile reaches the next session.
   */
  chatModePicked?: boolean;
  /** Claude Code only: the chat that was ending when chatMode was picked, so the pick is not one of its own. */
  chatModePickedAfter?: SessionChat;
  /**
   * The number of the page's last mode pick (a chatMode message) this tab has handled, refused ones included (SA-257).
   * The chat state carries it, and the page's picker shows its own pick until a state carries the pick's number.
   */
  chatModeSeq?: number;
  /**
   * Claude Code only: the tab's chats leave the mode to Claude Code's own settings (the setting's FOLLOW_CLAUDE_CODE,
   * SA-86), so they start with no --permission-mode, and chatMode is what those settings give, a mode the picker has
   * no entry for named as the CLI names it. Ends when a mode is picked.
   */
  chatFollows?: boolean;
  /**
   * Claude Code only: what its settings give a chat in the session's folder (mode, model, effort), read as the tab
   * opens or switches session and again as a chat starts. The pickers show it until something is picked or reported.
   */
  chatDefaults?: ClaudeDefaults;
  /**
   * Claude Code only: the mode the picker showed when Plan was last picked in this tab. A plan card's main approve
   * button goes back to it (SA-186), in this chat and in one the tab starts later. Forgotten when the tab's mode comes
   * from the setting again (applyStartMode).
   */
  chatBeforePlan?: PermissionMode;
  /**
   * Claude Code only (SA-312): chatMode is the mode the session last ran in, from its log, not the setting's or Claude
   * Code's settings'. Set while no mode is picked and no chat runs (resetMode).
   */
  chatModeLastUsed?: boolean;
  /** Claude Code only (SA-312): the mode the session last ran in when Chat here does not offer it, so it starts in another. */
  chatModeUnoffered?: string;
  /**
   * The model picked in this tab's model picker (Claude Code, and Copilot CLI since SA-334): every chat the tab starts
   * passes it as `--model`, and a running one switches to it from its next turn. '' is Default picked: no --model.
   * None: nothing picked, so the model the session last ran on (seedModel, SA-312), else the CLI's own choice. A model
   * Copilot CLI refused is put back to the chat's last good one here too.
   */
  chatModel?: string;
  /** Copilot CLI only (SA-334): the model it refused on the last pick that was sent, for the picker's tooltip. */
  chatModelRefused?: string;
  /**
   * Copilot CLI only (SA-371): what this tab's chat last said of refused models and Auto (its AutoOnlyState, and
   * whether the account may allow only Auto), with the time of the last record the tab's copy of the log had when the
   * turn it said that of started (`seen`, its lastTime). Unset until a chat here says something; the log stands in
   * until then, and again from the first reload that has records after `seen`, which has the chat's own turn in it.
   */
  chatAutoOnly?: { state: AutoOnlyState; on: boolean; seen?: number };
  /**
   * Copilot CLI only (SA-355): the model ids typed in this tab's picker (Other model…), offered in its list for as long
   * as the tab is open. One Copilot CLI refuses leaves the list.
   */
  chatModelsTyped?: string[];
  /**
   * The effort level picked in this tab's effort picker (Claude Code, and Copilot CLI since SA-338): every chat the tab
   * starts passes it as `--effort` (Copilot CLI: `--reasoning-effort`), and a running one is set to it from its next
   * turn. '' is Default picked: the CLI's own level. None: nothing picked, so for Claude Code the level the running
   * chat was given, or before one starts the level the session last ran at (seedEffort, SA-312, SA-478), else Default; a
   * Copilot CLI tab is never seeded (Auto refuses every level).
   */
  chatEffort?: string;
  /**
   * Claude Code only: the errors of a chat the session moved on from (dropLeftBehind). They show until the next message
   * is sent, as they would in the chat; a new chat takes them over (tabChat).
   */
  keptErrors?: NoticePiece[];
  /** The reading of the session, or of a fork's original, that the tab's last chat was made from (dropLeftBehind). */
  chatMadeFrom?: SessionInfo;
  /** Streamed text arrives many times a second; the page is redrawn at most this often. */
  liveTimer?: NodeJS.Timeout;
  /** The background subagents and shells the log has no end for, as last read. */
  tasks?: RunningTask[];
  /**
   * The subagents that the log says wait, but whose background work has ended by their own logs, so that `tasks` leaves
   * them out (settleWaiting). Each was woken by that and works on its reply, has just replied, or was cut off.
   */
  wokenTasks?: RunningTask[];
  /**
   * The agents a conversation rewind ended, by agent id, as the session's log was last read (SA-439): their runs'
   * message boxes are off whatever their own logs say. Undefined in a run's tab and before the log is read.
   */
  rewoundAgents?: Set<string>;
  /** The "live elsewhere" notice as the page last got it. */
  liveHtml?: string;
  /** Watches the session's subagent logs, so the details panel's subagent rows follow a running one. */
  subWatcher?: { key: string; disposable: vscode.Disposable };
  /** Reads the subagent logs incrementally, for the rows' counts and current step. */
  progress?: SubagentProgressReader;
  /** In a fork: the logs of the runs it copied from its originals, by agent id, as last drawn (readShownRuns). */
  copiedRuns?: Map<string, string>;
  /**
   * A Copilot CLI session's (or run's) subagent runs, by agent id, from the last read of its log (SA-343): their records
   * are in that log, so there are no logs of their own to follow.
   */
  copilotRuns?: Map<string, SubagentProgress>;
  /** Each running subagent's current step and tokens, by agent id, as last read, for its row in the notice. */
  runProgress?: Map<string, LiveTaskProgress>;
  /** The side panel's sections as the page last got them. */
  sideHtml?: string;
  /** What git last said of the session's quiet commits (resolveQuietCommits). */
  quietCommits?: QuietCommits;
  /** A subagent rows refresh is waiting in the queue. */
  progressQueued?: boolean;
  /**
   * What the conversation was last drawn from, kept only for a session with subagent logs: a running foreground
   * subagent's card and Agent row follow its own log (refreshSubagents), redrawn from these without reading the main
   * log again. `running`: the running calls and their steps as drawn (runningKey), to redraw only when they change.
   * `subagent`: a run's tab, drawn with the run as its speaker (SA-295).
   */
  drawn?: { entries: TranscriptEntry[]; showThinking: boolean; running: string; subagent?: HtmlOptions['subagent'] };
  /**
   * The prompts' images as last drawn, by the id their thumbnail carries, and the log they are in. The page asks for an
   * image by that id when its thumbnail comes into view, and only these are read (readLoggedImages).
   */
  images?: { file: string; byId: Map<string, LoggedImage> };
  /**
   * The edits as last drawn that offer Open diff, in order, and the log they are in. The page asks for one by its tool
   * call's id, and its text is read from the log only then (openEditDiff). `changes`: every change of each changed
   * file, by its path, for the diff of the session's whole change of one (showSessionEdits).
   */
  edits?: { file: string; calls: ToolPart[]; changes: Map<string, ToolPart[]> };
  /**
   * A new Claude Code or Copilot CLI (SA-336) session not started yet (New Session, Chat Here): `session` is a stand-in
   * (draftSession) with no log, and no process runs until the first message. `sessionId` is set once that process's
   * `init` names the session (for Copilot CLI: its `session.start`, once the session has taken the message);
   * the tab then takes the session from the model (adopt) and is that session's tab from there on.
   * `agent`, when one was picked, is the Claude Code agent the session starts as (`--agent` on its first process).
   * `oneClick`: opened by the one-click Continue in New Session, so a start error names the setting that sends it back
   * to the session's own tool. `name`: the name the session starts with (`--name` on its first process), Continue in
   * New Session's "Continued: <title>". `fork`: the session is to be a fork (openFork). `message`: what waits in the tab's
   * box for the user to send (openWaiting), held until its page has loaded, and given once.
   */
  draft?: { cwd: string; sessionId?: string; agent?: string; oneClick?: boolean; name?: string; fork?: ForkTab; message?: ChatMessage };
  /** The stand-in's key, for the first page drawn after adopt, so the page carries over what was typed in its box. */
  adoptedFrom?: string;
  /**
   * The `--settings <file>` each of the tab's Claude Code processes gets in a worker's worktree (SA-438, SA-604), made at
   * its first start: the repo's `.claude` settings (which a worktree does not load itself), written again at every
   * start. Only the file's path goes on the command line, so the settings never reach the "Starting:" log line. The file is
   * held for the tab's life.
   */
  workerSettings?: WorkerRepoSettingsHandle;
}

/** A fork that a tab shows before it has started, and starts with its first message (SA-737, src/forkStart.ts). */
interface ForkTab {
  /** The original, as the model last had it. The tab's conversation and its pickers are the original's until the fork starts. */
  from: SessionInfo;
  fork: ForkDraft;
  source: ForkSource;
  /** The message the fork starts before (SA-739), for the tab's box: held until its page has loaded, and given once. */
  message?: ChatMessage;
  /** How many of that message's images could not be put back. */
  missing?: number;
  /** What the tab says of the fork, by the original as it was last read. */
  notice?: string;
  /** The original is not read again before this, however often it changes: a long log takes half a second to judge. */
  readAfter?: number;
  timer?: NodeJS.Timeout;
}

/** The least time between two reads of an original that a tab follows, and how many times longer than a read took. */
const FORK_READ_PAUSE_MS = 2000;
const FORK_READ_PAUSE_TIMES = 10;

/** The session whose log the tab's pickers start from: a fork's original until the fork has started. */
const pickerSession = (tab: { session: SessionInfo; draft?: TranscriptTab['draft'] }): SessionInfo => tab.draft?.fork?.from ?? tab.session;

/** The most image ids one request from the page may name; the page asks for what has come into view. */
const MAX_IMAGE_REQUEST = 48;
/** An image larger than this is not sent to the page: its thumbnail keeps the placeholder. */
const MAX_SHOWN_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * The id a prompt image's thumbnail carries: its line and block in the log. For a Copilot CLI image, the prompt's line
 * and the attachment's index, since one asset's line may hold the bytes of more than one prompt's image.
 */
const imageId = (im: LoggedImage) => `${im.copilot?.prompt ?? im.line}.${im.block}`;

/**
 * An image the transcript can draw: a type it takes, with bytes in the log, or (Copilot CLI, SA-341) a file to read
 * them from, whose size is checked when it is read. Others keep the placeholder.
 */
const drawable = (im: LoggedImage) =>
  (im.bytes > 0 || !!im.copilot?.path) && im.bytes <= MAX_SHOWN_IMAGE_BYTES && LOGGED_IMAGE_TYPES.includes(im.mediaType);

/** The images the entries' prompts carry that the page may ask for, by thumbnail id. */
export function promptImages(entries: readonly TranscriptEntry[]): Map<string, LoggedImage> {
  const byId = new Map<string, LoggedImage>();
  for (const e of entries) {
    // A prompt's, or a Copilot CLI message from another agent's (SA-386).
    for (const im of e.role === 'user' || e.role === 'peer' ? e.images ?? [] : []) {
      if (drawable(im)) {
        byId.set(imageId(im), im);
      }
    }
  }
  return byId;
}

/**
 * The images the page asked for, read from the log the tab last drew: a `data:` URI for each one found, none for an
 * id that was not drawn or an image no longer there (the thumbnail then shows the placeholder).
 */
export async function loadPromptImages(file: string, byId: ReadonlyMap<string, LoggedImage>, ids: unknown): Promise<{ id: string; src?: string }[]> {
  if (!Array.isArray(ids)) {
    return [];
  }
  const wanted = [...new Set(ids.filter((id): id is string => typeof id === 'string'))].slice(0, MAX_IMAGE_REQUEST);
  const known = wanted.map((id) => byId.get(id)).filter((im): im is LoggedImage => im !== undefined);
  // Each from its own line of the log, never the whole file: a log can be tens of MB.
  const read = await readLoggedImages(file, known, MAX_SHOWN_IMAGE_BYTES);
  const srcs = new Map(known.map((im, i) => [im, read[i]]));
  return wanted.map((id) => {
    const im = byId.get(id);
    const src = im ? srcs.get(im) : undefined;
    return src ? { id, src } : { id };
  });
}

/**
 * A subagent's progress (its own log's counts and step) and whether it runs now, for its card, row and notice line. `stop`: it can be stopped from here
 * (`can`, SA-280), or a stop is on its way (`stopping`); none when it cannot be. `answered`: a foreground run whose
 * call has its result; one running all the same was resumed since (SA-581). `launch`: where a background run stands.
 */
export type RowProgress = SubagentProgress & { running: boolean; answered?: true; stop?: 'can' | 'stopping'; launch?: LaunchState };

/**
 * Where a Claude Code session's background run stands, for the card where it was started (SA-899): it works, it waits on
 * background work of its own, or the process that ran it is gone, so that it was cut off while it worked, or while it
 * waited or before it replied after that (`cut-off-waiting`: what it had said is no reply).
 * `waiting-unknown`: it waited when its session's log last spoke of it, and the processes that run now are not known yet.
 * None when it ended, or when they are not known yet and it worked.
 */
type LaunchState = 'running' | 'waiting' | 'waiting-unknown' | 'cut-off' | 'cut-off-waiting';

/** How long a subagent run's log must be quiet before its tab updates; runs write in bursts. */
const RUN_UPDATE_DELAY = 500;
/** The longest a subagent row waits for its logs to pause before it shows what they gained anyway. */
const RUN_UPDATE_MAX_WAIT = 1500;

/** How often the pending part of a chat is redrawn while a reply streams in. */
const LIVE_REDRAW_MS = 60;

/** The button on a Chat here notification (chatNotify.ts) that brings its tab back. */
const SHOW_CHAT_TAB = 'Show';

/** The first button of the questions before a chat starts: a stray Space or Enter presses it, and no chat starts (SA-647). */
const DONT_CHAT = "Don't Chat";

/**
 * A new tab takes the keyboard when its first page loads only if that happens this soon after the page was set. The
 * time the extension spends reading the log and asking git before it sets the page does not count: the reader is
 * waiting for the tab then, and anything they do elsewhere meanwhile is caught by `focusMoves` (see create).
 */
const FOCUS_ON_LOAD_MS = 1_500;

/** How long after the last zoom step the level is written to the transcriptZoom setting: one write per wheel turn. */
const ZOOM_WRITE_DELAY = 400;

/** Messages that act on the session as a whole: resuming, continuing, sending or renaming. A subagent tab ignores them. */
const SESSION_ACTIONS = new Set([
  'resume',
  'continueInNewSession',
  'continueInNewSessionWithModel',
  'openInClaudeCode',
  'keepWarmMenu',
  'keepWarmStop',
  'send',
  'rename',
  'chatSend',
  'chatStop',
  'chatQueued',
  'chatMode',
  'chatModel',
  'chatModelOther',
  'chatEffort',
  'chatEnd',
  'chatRemote',
  'chatPermission',
  'showTerminal',
  'chatToTerminal',
  'backToChat',
  'chatRewind',
  'forkFromHere',
]);

/** What a new session's tab ignores until its session has started (TranscriptTab.draft). */
const DRAFT_IGNORED = new Set([
  'resume',
  'continueInNewSession',
  'continueInNewSessionWithModel',
  'openInClaudeCode',
  'keepWarmMenu',
  'keepWarmStop',
  'send',
  'rename',
  'copyId',
  'openRawFile',
  'openPr',
  'openSubagent',
  'showTerminal',
  'chatToTerminal',
  'backToChat',
  'chatRewind',
  'forkFromHere',
]);

/** `/rc` while messages wait for an ended chat: Remote Control is per process, and the new one has not started yet. */
export const REMOTE_WAITS_NOTICE =
  'Remote Control needs a running chat here. What you sent meanwhile starts a new chat once the ended one has stopped; turn Remote Control on after that.';
/** Remote Control with the session open in a terminal: a chat here would be a second process on it. */
export const REMOTE_TERMINAL_NOTICE =
  'Remote Control needs a running chat here, and this session is open in a terminal. Close the terminal first, or turn Remote Control on in it with /remote-control.';
/** Show Terminal on that notice, pressed after the terminal has closed: nothing holds the session now. */
export const REMOTE_TERMINAL_CLOSED_NOTICE = 'That terminal has closed. Turn Remote Control on again to start it here.';
/** The button on REMOTE_TERMINAL_NOTICE: brings the terminal that has the session forward. */
const SHOW_TERMINAL_BUTTON: NoticeButton = {
  command: 'showTerminal',
  label: 'Show Terminal',
  icon: 'terminal',
  title: 'Bring the terminal that has this session forward',
};
/**
 * `/clear` typed in Chat here: Claude Code would start a new session in the chat's process (doc section 13), and the
 * tab would stay on this one, showing none of what the chat writes from then on. So it is not sent.
 */
export const CLEAR_NOTICE =
  "/clear isn't sent from here: Claude Code would start a new session, and this tab would stay on this one. To start afresh, use Continue in new session.";
/** The button on CLEAR_NOTICE: the same as the top bar's Continue in new session, and titled as it is. */
const continueNewButton = (): NoticeButton => ({
  command: 'continueInNewSession',
  label: 'Continue in new session',
  icon: 'arrow-circle-right',
  title: oneClickContinueTitle('topBar', 'claude', continueTargetSetting()),
});

/** The continueInNewSessionTarget setting: where the one-click Continue in New Session goes. */
const continueTargetSetting = (): unknown => vscode.workspace.getConfiguration('claudeSessions').get('continueInNewSessionTarget');
/** The Fork button on a prompt (SA-739). */
const FORK_HERE_TITLE = 'Fork from here: go on from before this message in a new session';
/** The title of a new session's tab until its first prompt gives it one. */
export const NEW_SESSION_TITLE = 'New session';

/** `/rc` in a new session's tab before its first message: there is no session for Remote Control to reach yet. */
export const DRAFT_REMOTE_NOTICE = 'Remote Control can be turned on once this session has started. Send your first message, then turn it on.';

/** A message sent while a rewind is under way (SA-324): it stays in the box. */
export const REWIND_SEND_NOTICE = 'Not sent: a rewind is under way. Send it once the rewind has finished.';

/** `/clear` (or `/reset`, `/new`) in a new session's tab before its first message. */
export const DRAFT_CLEAR_NOTICE = 'This is a new session already, so there is nothing for /clear to clear. Type your first message.';

/**
 * The stand-in SessionInfo of a new session's tab (TranscriptTab.draft): a session of `source` (Claude Code, or Copilot
 * CLI, SA-336) in `cwd` with no log (`filePath` is empty) and an id of its own, `new-…`, which no real session has, so
 * it never matches one.
 */
export function draftSession(cwd: string, id = `new-${randomBytes(6).toString('hex')}`, source: 'claude' | 'copilot-cli' = 'claude'): SessionInfo {
  return {
    id,
    source,
    key: `${source}:${id}`,
    filePath: '',
    projectDir: '',
    cwd,
    title: NEW_SESSION_TITLE,
    titleSource: 'none',
    promptCount: 0,
    assistantCount: 0,
    peerMessageCount: 0,
    searchText: '',
  };
}

/** The button the tab's notice carries, if any. */
const noticeButton =(notice: string | undefined): NoticeButton | undefined =>
  notice === REMOTE_TERMINAL_NOTICE ? SHOW_TERMINAL_BUTTON : notice === CLEAR_NOTICE ? continueNewButton() : undefined;

/** Continue in terminal (SA-218): the session is open in the terminal it went to, and comes back here from it. */
export const TERMINAL_OUT_NOTICE = 'This session is open in a terminal. Come back here to carry on chatting.';
/** Back to chat here was pressed: the terminal's Claude Code was asked to exit, and the tab waits for that. */
export const TERMINAL_EXITING_NOTICE = 'Waiting for Claude Code in the terminal to exit. Chat here is back once it has.';
/** The terminal's Claude Code was asked to exit and has not, a while later. */
export const TERMINAL_STUCK_NOTICE = "Claude Code in the terminal hasn't exited. Close the terminal, or type /exit there.";
/** The terminal's Claude Code exited at once (or failed): the session is back here, and says so. */
export const terminalExitedNotice = (code: number | undefined): string =>
  `Claude Code in the terminal exited at once${code ? ` (exit code ${code})` : ''}. The session is back in Chat here.`;
/**
 * The same notices for a Copilot CLI session (SA-335). Copilot CLI records no busy state, so Back to chat here types
 * /exit at once; when it has not exited, it may still be replying, and the notice says what to do there.
 */
export const COPILOT_TERMINAL_EXITING_NOTICE =
  'Waiting for GitHub Copilot CLI in the terminal to exit. Chat here is back once it has.';
export const COPILOT_TERMINAL_STUCK_NOTICE =
  "GitHub Copilot CLI in the terminal hasn't exited. If it is still replying, let the reply finish or stop it there, then type /exit there yourself, or close the terminal.";
export const copilotTerminalExitedNotice = (code: number | undefined): string =>
  `GitHub Copilot CLI in the terminal exited at once${code ? ` (exit code ${code})` : ''}. If it could not start, check the claudeSessions.copilotCommand setting. The session is back in Chat here.`;
/** The terminal notices' wording for the session's tool: Copilot CLI's, else Claude Code's. */
const terminalNotices = (session: SessionInfo) =>
  sourceOf(session) === 'copilot-cli'
    ? { exiting: COPILOT_TERMINAL_EXITING_NOTICE, stuck: COPILOT_TERMINAL_STUCK_NOTICE, exited: copilotTerminalExitedNotice, back: COPILOT_BACK_TO_CHAT_BUTTON }
    : { exiting: TERMINAL_EXITING_NOTICE, stuck: TERMINAL_STUCK_NOTICE, exited: terminalExitedNotice, back: BACK_TO_CHAT_BUTTON };
/** The second button on TERMINAL_OUT_NOTICE: ends the terminal's Claude Code and brings the session back here. */
const BACK_TO_CHAT_BUTTON: NoticeButton = {
  command: 'backToChat',
  label: 'Back to chat here',
  icon: 'comment-discussion',
  title: 'Exit Claude Code in the terminal and carry on chatting in this tab',
};
const COPILOT_BACK_TO_CHAT_BUTTON: NoticeButton = {
  ...BACK_TO_CHAT_BUTTON,
  title: 'Exit GitHub Copilot CLI in the terminal and carry on chatting in this tab',
};
/** A tab's own notices that say a terminal has (or had) the session: none holds once the session is back here. */
const TERMINAL_HELD_NOTICES = new Set([REMOTE_TERMINAL_NOTICE, REMOTE_TERMINAL_CLOSED_NOTICE]);
/** vscode.TerminalExitReason.User: the user closed the terminal (a literal, as the enum is missing from older APIs). */
const TERMINAL_EXIT_BY_USER = 3;
/** How soon after it started an exit of the terminal's Claude Code counts as at once. */
const TERMINAL_EARLY_EXIT_MS = 5000;
/** How long Back to chat here waits for the terminal's Claude Code to exit after /exit before saying it hasn't. */
const TERMINAL_EXIT_WAIT_MS = 10_000;
/** How often the terminals sessions went out to are looked at for an exit VS Code reports no event for. */
const TERMINAL_OUT_POLL_MS = 1000;
/**
 * How long after typing /exit into the terminal its Enter follows. Sent in one go, Claude Code's prompt can take the
 * two as a paste and put a new line in the box rather than submit it.
 */
const TERMINAL_EXIT_ENTER_MS = 150;
/** At most how long a session waits, once its terminal has ended, for that terminal's process to leave the live scan. */
const TERMINAL_GONE_WAIT_MS = 5000;
/** How often it looks meanwhile. */
const TERMINAL_GONE_POLL_MS = 250;

/**
 * A session sent to a terminal from a tab (Continue in terminal, SA-218): the terminal, when it started, the tab it was
 * sent from, and how the way back is going. `exiting`: /exit was sent ('exit'), or will be once the busy process is idle
 * ('whenDone'). `stuck`: /exit was sent a while ago and the process is still up.
 */
interface TerminalOut {
  key: string;
  session: SessionInfo;
  terminal: vscode.Terminal;
  since: number;
  tab: TranscriptTab;
  exiting?: 'exit' | 'whenDone';
  stuck?: boolean;
  timer?: NodeJS.Timeout;
  /** The terminal has ended, and the tab waits for its process to leave the live scan (settleTerminalEnd). */
  ended?: { early: boolean; code?: number };
}

/** Where the message box can send: a tool, or "Chat here" in the transcript tab itself (Claude Code and Copilot CLI). */
export type ComposerTarget = ContinueTarget | 'here';

/** Whether "Chat here" can run the session's own CLI: Claude Code and GitHub Copilot CLI sessions. */
export const canChatHere = (session: SessionInfo): boolean => isClaude(session) || sourceOf(session) === 'copilot-cli';

/** A tab of a GitHub Copilot CLI session itself (not a subagent run's view). */
const isCopilotTab = (tab: { session: SessionInfo; run?: unknown }): boolean => sourceOf(tab.session) === 'copilot-cli' && !tab.run;

/** A mode the session's chat takes, or undefined when `mode` is not one. */
function chatModeFor(session: SessionInfo, mode: unknown): string | undefined {
  return sourceOf(session) === 'copilot-cli' ? (isCopilotMode(mode) ? mode : undefined) : isPermissionMode(mode) ? mode : undefined;
}

/** Plan picked over `shown`, the mode the picker showed: the tab remembers it for a plan card's main button (SA-186). */
function notePlanPick(tab: { chatBeforePlan?: PermissionMode }, picked: string, shown: string): void {
  if (picked === 'plan' && shown !== 'plan' && isPermissionMode(shown)) {
    tab.chatBeforePlan = shown;
  }
}

/** What Claude Code reported it applies for a model (DefaultsProber.answer), undefined for the model with no --model. */
type Probed = (model: string | undefined) => AppliedDefaults | undefined;

/**
 * The model the session last ran on, which the model picker starts on and a chat passes as `--model` while none is
 * picked (SA-312, lastUsedModel): nothing when it is the one a chat with no --model starts on (Claude Code's settings,
 * else what `probed` says Claude Code picks itself), or that is not known yet. A new session's tab, and a subagent
 * run's, have none.
 */
function seedModel(tab: TranscriptTab, probed?: Probed): string | undefined {
  if (isCopilotTab(tab)) {
    // SA-334: the model the session was last set to, `auto` included, when it can go on a command line. There is no
    // way to know what a turn with no --model runs on, so it is seeded even when that may well be the same.
    const m = tab.session.selectedModel;
    return !tab.draft && !tab.run && isCopilotModel(m) ? m : undefined;
  }
  if (!isClaude(tab.session) || (tab.draft && !tab.draft.fork) || tab.run) {
    return undefined;
  }
  // Until it is known what a chat with no --model starts on, the session's model may well be it: nothing is seeded.
  const fallback = tab.chatDefaults?.model?.value ?? probed?.(undefined)?.model;
  // A fork's is the original's by the same rule, so it never starts with a smaller context window than going on in the
  // original would (docs/dev/claude-fork.md section 10).
  return fallback ? lastUsedModel(pickerSession(tab), fallback) : undefined;
}

/** The model a chat the tab starts passes as `--model`: the one picked ('' is Default: none), else the session's last. */
const chatModelFlag = (tab: TranscriptTab, probed?: Probed): string | undefined =>
  tab.chatModel !== undefined ? tab.chatModel || undefined : seedModel(tab, probed);

/**
 * A model picked in a Copilot CLI tab, from its list or typed (SA-334, SA-355): every turn is a process of its own, so
 * Default ('': no --model) can be picked at any time, and the next turn runs on the pick. An id that cannot go on a
 * command line is never taken: the tab says why. Whether it was taken.
 */
function pickCopilotModel(tab: TranscriptTab, model: unknown): boolean {
  if (model === '' || isCopilotModel(model)) {
    tab.chatModel = model;
    tab.chatModelRefused = undefined;
    // CopilotChat.setModel takes '' as Default.
    tab.chat?.setModel?.(model);
    return true;
  }
  if (typeof model === 'string') {
    tab.notice = unsafeCopilotModel(model);
  }
  return false;
}

/**
 * SA-371, Copilot CLI only: what a tab goes by for "the account may allow only Auto" (the state its next chat starts
 * from, and whether the picker says so). Its own chat's last word stands until the tab's copy of the log has a record
 * after the last one it had when the turn the chat spoke of started. That newer log has (some of) the chat's own turn
 * in it, and anything that also ran in the session by then (a turn in a terminal, say), so from then on the log wins:
 * the tab's word is dropped, and a chat the tab still has takes the log's state too. A reload in the middle of the
 * chat's turn can make the hint follow the log for a moment; the turn's last records put it right. The log's state
 * alone can't tell: a chat's turn and a terminal's together can leave it just as it was before both.
 */
function tabAutoOnly(tab: TranscriptTab): { state?: AutoOnlyState; on: boolean } {
  const own = tab.chatAutoOnly;
  const last = tab.session.lastTime;
  if (own && (last === undefined || (own.seen !== undefined && last <= own.seen))) {
    return own;
  }
  if (own) {
    tab.chatAutoOnly = undefined;
    if (tab.chat instanceof CopilotChat) {
      tab.chat.syncAutoOnly(tab.session.autoOnlyState);
    }
  }
  return { state: tab.session.autoOnlyState, on: autoOnlyHolds(tab.session.autoOnlyState, tab.session.refusedModels) };
}

/**
 * What the model picker shows (Claude Code only): what the tab's chat runs on or was switched to, else the model picked
 * in the tab ('' is Default), else the one the session last ran on (seedModel), else the session's own from its log
 * when Claude Code's settings name none. None when nothing says (a new session before its first reply).
 */
function shownModel(tab: TranscriptTab, probed?: Probed): string | undefined {
  if (isCopilotTab(tab)) {
    // Each Copilot CLI turn is a process of its own, so the tab's pick (or the seed) is what the next one passes.
    return chatModelFlag(tab);
  }
  if (!isClaude(tab.session)) {
    return undefined;
  }
  if (tab.chat?.status.model) {
    return tab.chat.status.model;
  }
  if (tab.chatModel !== undefined) {
    return tab.chatModel || undefined;
  }
  return seedModel(tab, probed) ?? (tab.chatDefaults?.model ? undefined : pickerSession(tab).model);
}

/**
 * The level a chat in the tab runs at while none is picked. Before a chat starts, the one the session's last request
 * ran at, which the effort picker starts on and the chat passes as `--effort` (SA-312, lastUsedEffort): nothing when it
 * is the level a chat with no --effort runs at (`defaults`, as shownDefaults gives them), or managed settings give the
 * level. Once the tab has a chat, the one that chat was given, or nothing when it was given none (SA-478): Claude Code
 * keeps its --effort when the model changes, and settings it reports after the start change nothing for it.
 */
function seedEffort(tab: TranscriptTab, defaults: ReturnType<typeof shownDefaults>): string | undefined {
  if (!isClaude(tab.session) || tab.run) {
    return undefined;
  }
  if (tab.chat instanceof ClaudeChat) {
    // What its running process has, and what the next one it starts gets. A chat the session has moved on from is taken
    // off the tab (dropLeftBehind).
    return tab.chat.chosenEffort;
  }
  if (tab.draft && !tab.draft.fork) {
    return undefined;
  }
  // Until the level a chat with no --effort runs at is known (null: Claude Code reports none for the model), the
  // session's level may well be it: nothing is seeded.
  const fallback = defaults?.effort?.value ?? defaults?.effortOwn?.level;
  return fallback !== undefined ? lastUsedEffort(pickerSession(tab), fallback, !!defaults?.effortManaged) : undefined;
}

/** The level a chat the tab starts passes as `--effort`: the one picked ('' is Default: none), else `seed`. */
const chatEffortFlag = (tab: TranscriptTab, seed: string | undefined): string | undefined =>
  tab.chatEffort !== undefined ? tab.chatEffort || undefined : seed;

/**
 * What the effort picker shows: the level picked in the tab, else `seed`, the level the tab's chat was given or the next
 * one starts at (seedEffort; none is Default), and the level the session's last request ran at, from its log, which the
 * picker marks as last used. A Copilot CLI tab (SA-338) has no seed: it starts on Default, as Auto refuses every level.
 */
const shownEffort = (tab: TranscriptTab, seed?: string): { picked?: string; used?: string } | undefined =>
  isClaude(tab.session)
    ? { picked: chatEffortFlag(tab, seed), used: pickerSession(tab).usage?.effort }
    : isCopilotTab(tab)
      ? { picked: chatEffortFlag(tab, undefined), used: tab.session.usage?.effort }
      : undefined;

/**
 * What Claude Code's settings give the tab's pickers (SA-86): whether the mode is theirs (no mode picked), and the model
 * and effort a process with no --model or --effort runs on, each with where it came from. A Claude Code process started
 * with no --model takes the settings' model on resume too, not the session's last (checked against 2.1.333), so the
 * model picker shows it in place of the log's until a process reports one. Once Claude Code reports another mode than
 * the one the settings files give (a first `init` in another mode, SA-207), the mode is its report, and no file is
 * named for it (SA-209).
 *
 * Where no settings file decides (SA-266), `probed` gives what Claude Code reported it applies (DefaultsProber): for the
 * effort, the model's own default level (`effortOwn`), and the user's top-level `effortLevel` it passes over for that
 * model (`effortUserSkipped`, SA-235); for the model, the one a chat with no --model starts on (`modelOwn`). Asked with
 * undefined for no model. Without `probed`, or before it has an answer, they name no level or model.
 */
function shownDefaults(tab: TranscriptTab, probed?: Probed) {
  if (!isClaude(tab.session)) {
    return undefined;
  }
  const status = (tab.chat ?? tab.ending)?.status;
  const d = tab.chatDefaults;
  const running = tab.chat?.status;
  const follows = running ? !!running.modeFromSettings : !!tab.chatFollows;
  const reported = !!running?.modeFromSettings && running.mode !== settingsShownMode(d);
  const { model, report } = effortModel(tab, probed);
  const { effort, effortOwn, effortUserSkipped, modelOwn } = ownDefaults(d, model, process.env, report, probed);
  return {
    mode: follows,
    modeSource: follows && !reported ? d?.mode?.source : undefined,
    modeReported: reported || undefined,
    model: d?.model,
    effort,
    // SA-236: the level is the one managed settings give; a pick on the chip overrides it (SA-475).
    effortManaged: !!managedEffort(d, model, process.env, report),
    // SA-241: a maxEffortLevel Claude Code clamps every level above to, a pick on the chip included.
    effortCap: effortCap(d, model, process.env, report),
    // SA-266: what applies where no settings file decides.
    effortOwn,
    effortUserSkipped,
    modelOwn,
  };
}

/**
 * The models a tab's chips need Claude Code's own answer for (SA-266), as DefaultsProber.probe takes them (undefined:
 * the model a chat with no --model starts on): the effort's model when no settings file sets a level for it, and none
 * when no settings file names a model. Only a Claude Code session's own tab has the chips.
 */
function defaultsWanted(tab: TranscriptTab, probed?: Probed): Set<string | undefined> {
  if (tab.run || !isClaude(tab.session)) {
    return new Set();
  }
  const { model, report } = effortModel(tab, probed);
  return ownDefaultsWanted(tab.chatDefaults, model, process.env, report);
}

/**
 * The model the effort picker's default is for (SA-234): the one the model picker shows, else the one Claude Code's
 * settings give. An alias is the full model the running chat reports it resolved to, when it reports one of its family.
 * `report` is set when the model is the one the chat reported (SA-237), so an alias key in `modelSettings` can match it
 * by family, with the alias it was started on or switched to.
 */
function effortModel(tab: TranscriptTab, probed?: Probed): { model?: string; report?: ModelReport } {
  const model = shownModel(tab, probed) ?? tab.chatDefaults?.model?.value;
  const id = (tab.chat ?? tab.ending)?.status.modelId;
  if (!model || !id) {
    return { model };
  }
  if (aliasResolvesTo(model, id)) {
    return { model: id, report: { alias: model } };
  }
  return canonicalModel(model) === canonicalModel(id) ? { model, report: {} } : { model };
}

/**
 * What Claude Code's settings give a chat in the session's folder (Claude Code only), read now. `managed`: the managed
 * settings Claude Code last reported it applies (SA-192, claudeDefaults); undefined reads the managed files instead.
 */
function readDefaults(session: SessionInfo, managed: ManagedSettings | null | undefined): ClaudeDefaults | undefined {
  if (!isClaude(session)) {
    return undefined;
  }
  const folder = projectPath(session);
  return claudeDefaults(settingsFiles(folder ? launchFolder(folder) : undefined), process.env, undefined, managed);
}

/** The mode the picker shows for what Claude Code's settings give: a picker mode, or the CLI's name for one it lacks. */
const settingsShownMode = (d: ClaudeDefaults | undefined): string => {
  const cli = d?.mode?.value ?? 'default';
  return pickerMode(cli, DEFAULT_PERMISSION_MODE) ?? cli;
};

/**
 * Sets a tab's starting mode from the `claudeSessions.chatPermissionMode` setting, and reads Claude Code's settings for
 * the session: as the tab opens, and as it switches to a session with no mode picked. A Plan picked earlier in the tab
 * no longer stands, so a chat that starts in Plan from the setting approves its plan into Ask me (SA-189). The mode the
 * session last ran in wins over the setting (resetMode, SA-312).
 */
function applyStartMode(tab: ModeFields, session: SessionInfo, managed: ManagedSettings | null | undefined, ran?: ModeRecord): void {
  tab.chatDefaults = readDefaults(session, managed);
  resetMode(tab, session, ran);
}

/**
 * The newest permission mode of a Claude Code session that a chat of this window ran in (SA-829): what its next start
 * uses, in any tab of it and in a fork of it, until the log shows that something else changed the mode since.
 */
interface ModeRecord {
  mode: PermissionMode;
  beforePlan?: PermissionMode;
  /**
   * The user picked a mode in the session and a process ran in it: from then on its mode is always passed, also when it
   * is the one the settings files give, and an "Allow for this session" grant's never takes its place.
   */
  picked?: boolean;
  /**
   * How many mode records the log had once the chat's own were in it: with more, the log is newer. Undefined while a
   * process of the chat runs, and until the log was read after it: what the log says may then be older.
   */
  notes?: number;
  /** How many mode records the log, as last read, had when the chat went to the mode. */
  since: number;
  /** The chat whose process is gone, its tab, and the log's size then, until the log was read. */
  left?: { tab: TranscriptTab; chat: ClaudeChat; size: number };
}
/** ModeRecord.notes of one the log has overtaken. */
const OVERTAKEN = -1;

type ModeFields = Pick<TranscriptTab, 'chatMode' | 'chatFollows' | 'chatDefaults' | 'chatBeforePlan' | 'chatModeLastUsed' | 'chatModeUnoffered' | 'draft' | 'run'>;

/**
 * Sets a tab's mode as no pick has it, from the Claude Code settings it last read: the mode the session last ran in,
 * from its log (SA-312), which wins over the `claudeSessions.chatPermissionMode` setting; else the setting's mode, or
 * Claude Code's settings' when the setting follows them. A mode the session ran in that Chat here does not offer is
 * never started in (lastUsedMode), and is kept for the picker's tooltip. `ran` is newer than the log (modeRecord).
 */
function resetMode(tab: ModeFields, session: SessionInfo, ran?: ModeRecord): void {
  tab.chatBeforePlan = undefined;
  tab.chatModeLastUsed = undefined;
  tab.chatModeUnoffered = undefined;
  const start = defaultChatMode(session);
  tab.chatFollows = start === FOLLOW_CLAUDE_CODE;
  tab.chatMode = tab.chatFollows ? settingsShownMode(tab.chatDefaults) : start;
  if (!isClaude(session) || (tab.draft && !tab.draft.fork && !ran) || tab.run) {
    return;
  }
  const last: ReturnType<typeof lastUsedMode> = !ran ? lastUsedMode(session, tab.chatMode) : ran.mode === tab.chatMode && !ran.picked ? {} : ran;
  tab.chatModeUnoffered = last.unoffered;
  if (last.mode) {
    tab.chatMode = last.mode;
    tab.chatFollows = false;
    tab.chatModeLastUsed = !last.unoffered;
    tab.chatBeforePlan = last.beforePlan;
  }
}

/**
 * The mode the tab's picker shows: its chat's, or what its next start uses. A Copilot CLI tab shows an ended chat's until
 * that has exited.
 */
const shownMode = (tab: TranscriptTab): string => (tab.chat ?? (isClaude(tab.session) ? undefined : tab.ending))?.status.mode ?? tab.chatMode;

/**
 * The to-do panel's contents (Chat here): the list the log leaves, carried on through the calls of the running chat
 * the log does not have yet. For Copilot CLI the list is its to-do database's (SA-389), read again when the chat has
 * had a `session.todos_changed` since the last read. Empty, which hides the panel, with no chat in the tab (nor an ended
 * one's last pieces), or no list.
 */
function chatTodos(tab: TranscriptTab): string {
  const chat = tab.chat ?? tab.ending ?? tab.ended;
  if (!chat || tab.run || !canChatHere(tab.session)) {
    return '';
  }
  if (chat.live instanceof CopilotLive && chat.live.todosChanged !== tab.todosRead) {
    tab.todosRead = chat.live.todosChanged;
    const fromDb = readCopilotTodos(tab.session.filePath);
    if (fromDb) {
      tab.todos = TodoTracker.fromList(fromDb);
    }
  }
  return renderTodos(liveTodos(tab.todos, livePieces(tab)), !!(tab.chat ?? tab.ending)?.status.busy, chatSpeaker(sourceOf(tab.session)).name);
}

/**
 * The to-do list of a Copilot CLI session's main view (SA-389): its to-do database's, or undefined where there is none
 * to read (then the log's update_todo list stands). None for other sources and for a run's view.
 */
function copilotDbTodos(session: SessionInfo, run: unknown): Todo[] | undefined {
  return !run && sourceOf(session) === 'copilot-cli' ? readCopilotTodos(session.filePath) : undefined;
}

/**
 * The mode a new chat starts in: for Claude Code, the `claudeSessions.chatPermissionMode` setting (FOLLOW_CLAUDE_CODE,
 * Claude Code's own settings, unless it names a mode), read as the tab opens or switches to the session; for Copilot
 * CLI, Ask me (SA-390). Only a value the user set counts, never the default VS Code has registered, which
 * can be an earlier version's (userSetValue).
 */
const defaultChatMode = (session: SessionInfo): string => {
  if (sourceOf(session) === 'copilot-cli') {
    return DEFAULT_COPILOT_MODE;
  }
  const config = vscode.workspace.getConfiguration('claudeSessions');
  const inspected = config.inspect?.<string>('chatPermissionMode');
  return startingPermissionMode(inspected ? userSetValue(inspected) : config.get<string>('chatPermissionMode'));
};

/** What the extension lends the transcript tabs for the chat. */
export interface ChatHooks {
  /** Remembers the target last chosen in a message box, for this kind of session. */
  rememberTarget?: (source: SessionSource, target: ComposerTarget) => void;
  /** The terminal this extension resumed the session in, if one is still open. */
  terminalFor?: (session: SessionInfo) => vscode.Terminal | undefined;
  /**
   * Continue in terminal (SA-218, Claude Code only): ends the tab's chat (asking only while a reply runs) and resumes the
   * session in a terminal whose own process is Claude Code, with the tab's picked model and effort. Resolves to that
   * terminal; to 'shown' when a terminal already had the session and was brought forward instead; or to undefined when
   * refused or cancelled. `transcript` gives the tab's panel while it is open, so the terminal opens beside it (SA-219).
   */
  continueInTerminal?: (
    session: SessionInfo,
    overrides: { model?: string; effort?: string },
    transcript?: () => vscode.WebviewPanel | undefined,
  ) => Promise<vscode.Terminal | 'shown' | undefined>;
  /** Claude Code's processes with a session open, from its registry of live sessions. */
  live?: LiveSessions;
  /** Where the plan's usage limits last read are kept, so another window and the next start show them too. */
  limits?: { load(): unknown; save(limits: UsageLimits): void };
  /** Where the login's billing last learned (plan or API) is kept, for the same reason (SA-160). */
  billing?: { load(): unknown; save(billing: StoredBilling | undefined): void };
  /** Where the slash commands Claude Code last listed are kept, by folder, so the `/` menu has them before a chat runs. */
  commands?: { load(): unknown; save(stored: Record<string, ReportedCommands>): void };
  /**
   * Where keep-warm records its pings and claims, so two windows do not both refresh one session: globalState. Kept in
   * memory, for this window alone, when not given.
   */
  shared?: SharedState;
  /** This window, to tell its keep-warm records from other windows'; new on every launch. Random when not given. */
  windowId?: string;
  /** Where Edit, then allow keeps its editable copies of Claude's proposals (SA-123). A temp folder when not given. */
  editsFolder?: string;
  /** The agent vault's MCP server for the Claude Code processes the chats and keep-warm start (SA-430). */
  vaultServer?: VaultServerHooks;
  /** The repo's settings for a Claude Code process started in a worker's worktree (SA-604); nothing in any other folder. */
  workerSettings?: Pick<WorkerRepoSettings, 'prepare' | 'handle'>;
  /** The agent vault items a session and its runs worked on (SA-437), for the header chip and Session details. */
  vaultLinks?: TranscriptVaultHooks;
}

/** What the transcript tabs need from the extension for a session's vault items (SA-437). */
export interface TranscriptVaultHooks {
  /** The session's items; with `run`, that run's own. Undefined while the vault is not open or the session has none. */
  chip(session: SessionInfo, run?: string): SessionChip | undefined;
  /** An item's latest HANDOFF. */
  handoff(key: string): LatestHandoff | undefined;
  /** Opens a link in an item's Markdown by the item panel's rule, or says why not (SA-641). */
  openHref(key: string, href: string): Promise<void>;
  /** The items, or the vault, changed. */
  onDidChange(listener: () => void): { dispose(): void };
}

/** A tab's vault items as last drawn: the chip and the rows, and the HANDOFF of the first. */
interface TabVault {
  chip: SessionChip;
  handoff?: LatestHandoff & { key: string };
}

/** What the transcript tabs need from the extension for the agent vault server (SA-430). */
export interface VaultServerHooks {
  /**
   * For a Claude Code process starting now: the inline `--mcp-config` JSON and what to remember about it, or undefined
   * when it gets none (the switch is off, or the folder is not an agent vault yet, which this says once). Asked at each
   * start, so a changed setting applies to the next process. `quiet` (keep-warm pings) never asks or warns: it gets
   * only what an earlier start already allowed, and logs otherwise.
   */
  inline(opts?: { quiet?: boolean }): { json: string; record: Omit<VaultServerRecord, 'status'> } | undefined;
  /**
   * For a Copilot CLI process starting now (SA-431): the same config written to a file, whose path goes in
   * `--additional-mcp-config @<file>`, and what to remember about it; undefined as for inline.
   */
  fileNow?(): { path: string; record: Omit<VaultServerRecord, 'status'> } | undefined;
  /** The variables for a Copilot CLI process that gets that file, which tell its sessions to read the vault's rules (SA-523). */
  copilotEnv?(file: { path: string; record: Omit<VaultServerRecord, 'status'> }): Record<string, string> | undefined;
  /** The config file's path has `ch`, which a shell could act on, so it is not put on a command line: said once. */
  unsafePath?(file: string, ch: string): void;
  /** Remembers that session `id` was started with the server, or the server's status its chat's `init` reported. */
  record(id: string, rec: Partial<VaultServerRecord>): void;
  /** What was remembered about session `id`, for Session details. */
  lookup(id: string): VaultServerRecord | undefined;
}

/** What the log may not have yet: what is left of the tab's ended chat, then its chat's pending part. */
const livePieces = (tab: TranscriptTab): LivePiece[] => [...(tab.ended?.live.pieces ?? []), ...((tab.chat ?? tab.ending)?.live.pieces ?? [])];

/** A chat's permission cards still waiting, oldest first: only the first can be answered. */
function pendingCards(chat: SessionChat | undefined): PermissionPiece[] {
  return (chat?.live.pieces ?? []).filter((p): p is PermissionPiece => p.kind === 'permission' && p.state === 'pending');
}

/** The spend cap for one run of keep-warm on one session (claudeSessions.keepWarm.spendCapUsd), in USD. */
function spendCapSetting(): number {
  const v = vscode.workspace.getConfiguration('claudeSessions').get<number>('keepWarm.spendCapUsd', DEFAULT_SPEND_CAP_USD);
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : DEFAULT_SPEND_CAP_USD;
}

/** The setting's monthly API spend limit, as set (claudeSessions.apiSpendLimitUsd); apiSpend's spendLimit reads it. */
function spendLimitSetting(): unknown {
  return vscode.workspace.getConfiguration('claudeSessions').get<number>('apiSpendLimitUsd');
}

/** The duration the keep-warm menu has selected, so Enter starts it (claudeSessions.keepWarm.defaultDuration). */
function defaultDurationSetting(): KeepWarmDurationId {
  return toDurationId(vscode.workspace.getConfiguration('claudeSessions').get<string>('keepWarm.defaultDuration', DEFAULT_KEEP_WARM_DURATION));
}

/** "14:30", in the user's locale: when a kept-warm session stops by itself. */
export const timeOfDay = (at: number): string => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** The keep-warm menu, with the default duration selected so Enter starts it. Undefined when dismissed. */
function pickKeepWarmChoice(choices: KeepWarmChoice[], title: string, placeholder: string): Promise<KeepWarmChoice | undefined> {
  type Item = vscode.QuickPickItem & { choice: KeepWarmChoice };
  const items: Item[] = choices.map((c) => ({ label: c.label, description: c.description, detail: c.detail, choice: c }));
  const qp = vscode.window.createQuickPick<Item>();
  qp.title = title;
  qp.placeholder = placeholder;
  qp.items = items;
  const preferred = items.find((i) => i.choice.isDefault);
  if (preferred) {
    qp.activeItems = [preferred];
  }
  return new Promise((resolve) => {
    let picked: KeepWarmChoice | undefined;
    qp.onDidAccept(() => {
      picked = qp.selectedItems[0]?.choice ?? qp.activeItems[0]?.choice;
      qp.hide();
    });
    qp.onDidHide(() => {
      qp.dispose();
      resolve(picked);
    });
    qp.show();
  });
}

/** What a sidebar card shows of a session's prompt cache and keep-warm (TranscriptPanels.keepWarmCard). */
export interface KeepWarmCard {
  /** When the cache expires: the log's last request or keep-warm's last refresh, whichever is later, plus the TTL. */
  cacheExpires?: number;
  /** Kept warm in this window now: "until 14:30 · $0.02 of $1.00 this run", and the view's state. */
  keptWarm?: { summary: string; state: 'warm' | 'waiting' | 'watching' };
  /** Whether the right-click menu offers keep-warm: kept warm already, or warm enough to start. */
  canKeepWarm?: boolean;
  /** When not kept warm: from this time on keep-warm can no longer start, so the card stops offering it. */
  offerUntil?: number;
}

/** Keep-warm can start only while the cache has more than this left (KeepWarm.start): the page offers it until then. */
const KEEP_WARM_LEAD_MS = MIN_LEFT_MS + COORD_MS;

/** How long window close waits for keep-warm's last globalState writes and a stopped ping's process to exit, together. */
const KEEP_WARM_CLOSE_WAIT_MS = 3_000;

let chatLog: vscode.OutputChannel | undefined;

/** The chat processes' stderr, starts and exits, in an output channel made on first use. */
export function logChat(line: string): void {
  try {
    chatLog ??= vscode.window.createOutputChannel?.('SessionsAI Chat');
    chatLog?.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);
  } catch {
    // No output channel: diagnostics are not worth failing the chat for.
  }
}

/** What a tab shows: a session, or one subagent run of it. */
function tabKey(session: SessionInfo, run?: SubagentRun): string {
  return run ? `${sessionKey(session)}#${run.agentId}` : sessionKey(session);
}

/** A run's speaker label: a named agent's type, or "Subagent" for a built-in one-off agent (as in the transcript). */
export function subagentName(run: SubagentRun): string {
  const builtIn = run.isBuiltIn ?? (!run.agentType || run.agentType === 'general-purpose');
  return builtIn || !run.agentType ? 'Subagent' : run.agentType;
}

/**
 * Like VS Code's preview editors: by default every transcript opens in one shared preview tab that is replaced by the
 * next one opened. "Keep open" (or double-clicking the card) turns it into a regular tab that stays. A session that
 * already has a regular tab is just focused.
 */
export class TranscriptPanels {
  /** Regular (kept) tabs by session key. */
  private readonly pinned = new Map<string, TranscriptTab>();
  private preview: TranscriptTab | undefined;
  /**
   * Chats let go of by End chat or a closed tab whose process has not exited yet, by session key. Until it has, the
   * session still has that writer: the guards count it, and window close waits for it.
   */
  private readonly closing = new Map<SessionChat, { key: string; done: Promise<void> }>();
  /** Numbers the messages given back to a run's tab (relayUnsent), so its page takes each one once. From the clock, so a page
   * kept from before a reload of the extension does not take a new one for one it has seen. */
  private runUnsentSeq = Date.now();
  /** Subagents a Stop was confirmed for and Claude Code has not yet said stopped, as `<session key>#<agent id>` (SA-280). */
  private readonly stopping = new Set<string>();
  /** Background shells a Stop was confirmed for and the main log still lists, as `<session key>#<task id>` (SA-294). */
  private readonly shellStopping = new Set<string>();
  /** When a session's own ended chats last heard from their process, by session key: their log writes are not another writer's. */
  private readonly ownActivity = new Map<string, number>();
  /**
   * Each chat's last turn and cards as last looked at, so each is notified of once (claudeSessions.chatNotifications),
   * whichever tabs show it: the tab that ran it, and any that took it up while it finishes (showEnding).
   */
  private readonly chatSeen = new WeakMap<SessionChat, ChatSeen>();
  /** The transcript tabs' zoom level in percent, the same in every tab (claudeSessions.transcriptZoom). */
  private zoom = zoomSetting();
  /** A write of `zoom` to the setting, waiting for the wheel to stop. */
  private zoomTimer: NodeJS.Timeout | undefined;
  private zoomWriting = false;
  /**
   * The setting's own level as last known: read at start, then whatever our last successful write put there or an edit
   * changed it to. A change event that leaves the setting at it is not an edit (see applyZoomSetting).
   */
  private zoomSaved = this.zoom;
  /** The plan's usage limits as last read by any chat in this window. */
  private usageLimits?: UsageLimits;
  /** The login's billing as last learned in this window: from a check, a chat's get_usage reply, or figures read. */
  private billing?: StoredBilling;
  /** This month's API spend as last sent to the pages (JSON), or 'null' for none: sent again only when it changes. */
  private spendSent = 'null';
  /** The slash commands a chat in this window last saw Claude Code list, by folder (commandsFolder). */
  private readonly slashCommands = new Map<string, ReportedCommands>();
  /** "Check now" on the Plan usage line: one short CLI process at a time, started by a click or by autoCheckLimits. */
  private readonly usageChecker = new UsageChecker({ launch: usageCheckLaunch, spawn: spawnCheck, log: (line) => logChat(line) });
  /** The `/` menu's probe: one short CLI process per folder at a time, asked `initialize` (SA-187, SA-193). */
  private readonly commandsProber = new CommandsProber({ launch: usageCheckLaunch, spawn: spawnCheck, log: (line) => logChat(line) });
  /**
   * What Claude Code applies where no settings file decides (SA-266): a model's own default effort, and the model a
   * chat with no --model starts on. One short CLI process per model at a time, started as a tab's chips need it.
   */
  private readonly defaultsProber = new DefaultsProber({ launch: usageCheckLaunch, spawn: spawnCheck, log: (line) => logChat(line) });
  /**
   * SA-334: the models a Copilot CLI tab's model picker offers, from `copilot help config`, read once per window for each
   * copilot executable (a failed read is tried again after 60 s). Every Copilot CLI tab is drawn again once it has an answer.
   */
  private readonly copilotModels = new CopilotModelCatalog(
    (key) => readCopilotHelpConfig(JSON.parse(key) as { exe: string; shell?: boolean }),
    () => {
      for (const t of this.tabs()) {
        if (!t.disposed && isCopilotTab(t)) {
          this.postChatState(t);
        }
      }
    },
    (line) => logChat(line),
  );
  /**
   * SA-339: the skills a Copilot CLI tab's `/` menu offers, by folder (commandsFolder), from `copilot skill list --json`
   * run in the folder and from each turn's `session.skills_loaded`. A changed list goes to the folder's Copilot CLI tabs.
   */
  private readonly copilotSkills = new CopilotSkillCatalog(
    (folder) => this.readCopilotSkills(folder),
    (folder) => {
      const msg = { type: 'chatCommands', commands: copilotSlashMenu(this.copilotSkills.peek(folder)) };
      for (const t of this.tabs()) {
        if (!t.disposed && t.shown && isCopilotTab(t) && commandsFolder(t.session) === folder) {
          panelPost(t, msg);
        }
      }
    },
    (line) => logChat(line),
    e2eSkillsClock(),
  );
  /** SA-691: what the user answered about each folder Copilot CLI doesn't trust, for every Copilot CLI chat of this window. */
  private readonly copilotTrust = new TrustAnswers(
    (folder) => this.askCopilotTrust(folder),
    (line) => logChat(line),
  );
  /** Where `copilot help config` runs (copilotModelsLaunch), worked out again at most once a minute. */
  private copilotModelsWhere?: { at: number; key?: string };
  /** What the defaults probes' answers depend on (defaultsStamp), and when it was last worked out. */
  private defaultsStampCache?: { at: number; value: string };
  /**
   * The folders a probe was started for in this window, answered or not. A folder with a list is probed again only
   * when it is not in here, so once per window at most (SA-193); one with no list yet follows the prober's own retry.
   */
  private readonly commandsChecked = new Set<string>();
  /** When a usage check was last started, by a click or by itself (or skipped for want of Claude Code). */
  private usageTriedAt?: number;
  /**
   * Looks every USAGE_AUTO_LOOK_MS whether the figures have got old enough to check by themselves, and whether this
   * month's API spend has changed (a new month starts it again at $0).
   */
  private readonly usageLookTimer = setInterval(() => {
    this.autoCheckLimits();
    this.refreshSpend();
  }, USAGE_AUTO_LOOK_MS);
  /** Keeps sessions' prompt caches warm (docs/dev/keep-alive.md section 9), started from a transcript's cache tile. */
  private readonly keepWarm: KeepWarm;
  /** Sessions keep-warm was started for in this window, by id: their logs are watched for the next turn's report. */
  private readonly keptWarm = new Set<string>();
  /** keep-warm's globalState writes not yet landed, which window close waits for. */
  private readonly keepWarmWrites = new Set<Promise<void>>();
  /** Running pings' processes, until they exit: window close waits for them once it has stopped them. */
  private readonly pingExits = new Set<Promise<void>>();
  private readonly keepWarmChanged = new vscode.EventEmitter<string>();
  /** A session's keep-warm started, stopped or refreshed: the sidebar's cards and the status bar follow it. */
  readonly onDidChangeKeepWarm = this.keepWarmChanged.event;
  /**
   * Counts the times the keyboard went somewhere else as far as the extension can see: the window lost focus, another
   * terminal became the active one, or the reader clicked or typed in the sidebar (focusMovedElsewhere). A new tab
   * takes the keyboard when its page loads only if this has not changed since the tab opened (see create).
   */
  private focusMoves = 0;
  /** The diff editors permission cards opened (View diff, Edit, then allow; SA-123), by tab. */
  private readonly diffs: PermissionDiffs<TranscriptTab>;
  /** Sessions sent to a terminal by Continue in terminal (SA-218), by session key, until that terminal's process ends. */
  private readonly terminalOut = new Map<string, TerminalOut>();
  /** Looks at those terminals for an exit while any is out: a process can exit and leave its terminal open. */
  private terminalOutPoll?: NodeJS.Timeout;
  /** Follows the last text editor for Chat here's editor context (SA-345), while claudeSessions.chatEditorContext is on. */
  private editorTracker?: EditorTracker;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly hasClaudeCode: () => boolean,
    private readonly model: SessionModel,
    /** The tool last chosen in a message box for this kind of session, if any. */
    private readonly composerTarget: (source: SessionSource) => ComposerTarget | undefined = () => undefined,
    private readonly hooks: ChatHooks = {},
  ) {
    this.keepWarm = this.makeKeepWarm();
    // An editable diff closed without answering: its card offers Edit, then allow again.
    this.diffs = new PermissionDiffs<TranscriptTab>(hooks.editsFolder, (tab) => this.postChat(tab));
    // The look holds nothing open by itself: dispose() stops it with the window.
    this.usageLookTimer.unref?.();
    // The model re-reads changed logs (debounced) and then fires; each open tab whose log changed follows along.
    model.onDidChange(() => {
      this.modes.forEach((ran, key) => this.settleMode(key, ran));
      for (const tab of this.tabs()) {
        // A new session's tab has no log to follow until the model has the session its chat started.
        if (tab.draft) {
          this.adopt(tab);
          this.followOriginal(tab);
        } else {
          this.update(tab);
          // A session was forked from this one, or its original was renamed or deleted: its own log says nothing.
          if (tab.forksDrawn !== undefined && forksHtml(this.forksFor(tab)) !== tab.forksDrawn) {
            this.refreshLinks(tab);
          }
        }
      }
      // A kept-warm session's next real turn says whether it read the context from the cache.
      for (const id of this.keptWarm) {
        this.keepWarm.observe(id);
        this.postKeepWarm(id);
      }
      // A log that changed may have spent more this month.
      this.refreshSpend();
    });
    // A process that opens, closes, goes busy or idle changes the notice without touching the log.
    hooks.live?.onDidChange(() => {
      for (const tab of this.tabs()) {
        this.postLive(tab);
        // The original went busy or idle, which decides whether its last turn is left out.
        this.followOriginal(tab);
        if (tab.run) {
          // Its own Stop and its cards': another process that has the session open now, or no longer, decides them.
          this.refreshRunBox(tab);
        } else {
          // A process that exits takes its subagents' current steps with it.
          this.refreshSubagents(tab);
        }
      }
    });
    vscode.window.onDidChangeWindowState((state) => {
      if (!state.focused) {
        this.focusMovedElsewhere();
      }
    });
    vscode.window.onDidChangeActiveTerminal(() => this.focusMovedElsewhere());
    // The agent vault opened, closed or changed: each tab's vault chip and items follow (SA-437).
    hooks.vaultLinks?.onDidChange(() => this.refreshVaultItems());
    this.applyEditorContextSetting();
  }

  /** The reader put the keyboard somewhere other than a transcript tab (the sidebar calls it on a click or key). */
  focusMovedElsewhere(): void {
    this.focusMoves++;
  }

  // ---------- keep-warm ----------

  private makeKeepWarm(): KeepWarm {
    const memory = new Map<string, unknown>();
    const raw: SharedState = this.hooks.shared ?? {
      get: <T>(k: string) => memory.get(k) as T | undefined,
      update: (k, v) => void (v === undefined ? memory.delete(k) : memory.set(k, v)),
      keys: () => [...memory.keys()],
    };
    // Each write is kept until it lands, so window close can wait for the ones it makes (a stop note other windows read).
    const shared: SharedState = {
      get: (k) => raw.get(k),
      keys: () => raw.keys?.() ?? [],
      update: (k, v) => {
        const p: Promise<void> = Promise.resolve(raw.update(k, v))
          .catch((err) => logChat(`keep-warm: could not save ${k}: ${(err as Error).message}`))
          .finally(() => this.keepWarmWrites.delete(p));
        this.keepWarmWrites.add(p);
        return p;
      },
    };
    const kw = new KeepWarm({
      windowId: this.hooks.windowId || randomBytes(8).toString('hex'),
      now: () => Date.now(),
      setTimer: (f, ms) => {
        const t = setTimeout(f, ms);
        // Keep-warm alone does not keep the extension host up.
        t.unref?.();
        return t;
      },
      clearTimer: (h) => clearTimeout(h as NodeJS.Timeout),
      state: (id) => this.keepWarmState(id),
      launch: (id) => {
        const s = this.model.find(id);
        return s ? chatLaunch(s) : { error: 'The session is no longer there.' };
      },
      prepare: (id) => this.hooks.workerSettings?.prepare(this.folderOf(id)),
      // The same agent vault server as the session's chat gets, only while it gets one (SA-430), and the same repo
      // settings in a worker's worktree (SA-604). Quiet: a ping nobody is watching never opens the personal-vault
      // question or a warning (SA-447).
      startArgs: (id) => {
        const inline = this.hooks.vaultServer?.inline({ quiet: true });
        const settings = this.hooks.workerSettings?.handle(() => this.folderOf(id), { terminal: false, quiet: true });
        try {
          return [...(inline ? mcpConfigArgs(inline.json) : []), ...(settings?.args() ?? [])];
        } finally {
          // The file was just written or touched, so no clean-up takes it while the ping runs.
          settings?.dispose();
        }
      },
      spawn: (exe, args, cwd) => {
        const child = spawnChat(exe, args, cwd);
        const exited = new Promise<void>((resolve) => {
          child.on('exit', () => resolve());
          child.on('error', () => resolve());
        });
        this.pingExits.add(exited);
        void exited.then(() => this.pingExits.delete(exited));
        return child;
      },
      shared,
      log: (line) => logChat(line),
      onChange: (id) => {
        this.postKeepWarm(id);
        this.keepWarmChanged.fire(id);
      },
    });
    // The window id is new on every launch, so stop notes from windows closed long ago are dropped here.
    kw.prune();
    return kw;
  }

  /** The folder of the session `id`, where its processes start. */
  private folderOf(id: string): string | undefined {
    const s = this.model.find(id);
    return s && projectPath(s);
  }

  /** What keep-warm reads about a session at each tick: its log's cache state, and whether something else writes it now. */
  private keepWarmState(id: string): SessionCacheState | undefined {
    const s = this.model.find(id);
    if (!s || !isClaude(s)) {
      return undefined;
    }
    return { ...sessionCacheState(s), logWrittenAt: statSync(s.filePath, { throwIfNoEntry: false })?.mtimeMs, busy: this.keepWarmBusy(s) };
  }

  /** Why the session has another writer now, whose turn refreshes the cache by itself (keep-alive doc section 7). */
  private keepWarmBusy(s: SessionInfo): string | undefined {
    if (this.chatReplying(s)) {
      return 'the chat in its transcript tab is replying';
    }
    if (this.hooks.terminalFor?.(s)) {
      return 'it is open in a terminal';
    }
    if (this.liveElsewhere(s).some((p) => p.status === 'busy')) {
      return 'another Claude Code process is working on it';
    }
    return undefined;
  }

  private keepWarmViewFor(session: SessionInfo): KeepWarmView | undefined {
    return keepWarmView(this.keepWarm.get(session.id), Date.now());
  }

  /** Sends the session's keep-warm to each of its tabs. */
  private postKeepWarm(id: string): void {
    for (const tab of this.tabs()) {
      if (!tab.run && tab.shown && isClaude(tab.session) && tab.session.id === id) {
        panelPost(tab, { type: 'keepWarm', view: this.keepWarmViewFor(tab.session) ?? null });
      }
    }
  }

  /** When the session's cache expires: from its log's last request, or a later refresh keep-warm knows of. */
  private cacheExpiresAt(s: SessionInfo): number | undefined {
    const k = this.keepWarm.get(s.id);
    if (k?.active) {
      return k.expiresAt;
    }
    const st = sessionCacheState(s);
    return st.ttlMs === undefined ? undefined : cacheExpiry(st.lastRequest, k?.lastPing, st.ttlMs);
  }

  /** Whether keep-warm can be offered for the session now: a Claude Code session, kept warm already or still warm. */
  canKeepWarm(session: SessionInfo): boolean {
    const s = this.model.find(sessionKey(session)) ?? session;
    return isClaude(s) && (!!this.keepWarm.get(s.id)?.active || canStartKeepWarm(this.cacheExpiresAt(s), Date.now()));
  }

  /**
   * The keep-warm menu: Stop while it is kept warm, each duration with its estimate, and a custom number of hours.
   * Opened from the cache tile, the top-bar timer, the ⌄ menu, the sidebar and the command palette. A cold cache gets a message instead: a refresh cannot bring it back.
   * `view` is the sidebar when its menu was used: it has the keyboard again once a time is chosen, before anything starts.
   */
  async keepWarmMenu(session: SessionInfo, view?: MenuView): Promise<void> {
    const s = this.model.find(sessionKey(session)) ?? session;
    if (!isClaude(s)) {
      vscode.window.showInformationMessage('Keeping the prompt cache warm works only for Claude Code sessions.');
      return;
    }
    const cur = this.keepWarm.get(s.id);
    const now = Date.now();
    const st = sessionCacheState(s);
    if (!cur?.active && (st.ttlMs === undefined || !canStartKeepWarm(this.cacheExpiresAt(s), now))) {
      vscode.window.showInformationMessage(
        st.ttlMs === undefined
          ? "This session's log does not say when its prompt cache was last used, so it cannot be kept warm."
          : 'The prompt cache has already expired. A refresh cannot bring it back; the next turn writes it again.',
      );
      return;
    }
    const cap = spendCapSetting();
    const last = lastWarmed(st.lastRequest, cur?.lastPing);
    const input: KeepWarmMenuInput = {
      model: st.model,
      contextTokens: st.contextTokens,
      ttlMs: st.ttlMs ?? cur?.ttlMs ?? 0,
      sinceLastMs: last === undefined ? 0 : now - last,
      spendCapUsd: cap,
      current: cur,
      defaultId: defaultDurationSetting(),
      time: timeOfDay,
    };
    const title = 'Keep Prompt Cache Warm';
    const picked = await showFrom(view, () =>
      pickKeepWarmChoice(
        keepWarmChoices(input),
        title,
        `A short refresh before the cache expires, so resuming reads the context instead of writing it again. Up to ${usd(cap)} a run.`,
      ),
    );
    if (!picked) {
      return;
    }
    const action = picked.action;
    let durationMs = 'start' in action && !('custom' in action) ? action.durationMs : undefined;
    if ('custom' in action) {
      // A number of hours, with the run's end and estimate under the box as it is typed. Escape starts nothing, and
      // leaves a run already going as it was.
      const typed = await showFrom(view, () =>
        vscode.window.showInputBox({
          title,
          prompt: customKeepWarmPrompt(input),
          placeHolder: 'Hours, such as 1.5',
          validateInput: (text) => {
            const r = checkKeepWarmHours(input, text, Date.now());
            return 'error' in r
              ? { message: r.error, severity: vscode.InputBoxValidationSeverity.Error }
              : { message: r.message, severity: vscode.InputBoxValidationSeverity.Info };
          },
        }),
      );
      if (typed === undefined) {
        return;
      }
      await view?.focus();
      const hours = parseKeepWarmHours(typed);
      if ('error' in hours) {
        return;
      }
      durationMs = hours.ms;
    } else {
      await view?.focus();
    }
    if (this.keepWarm.get(s.id)?.active) {
      // A new duration is a new run: the spend so far stays with the run it belonged to.
      this.keepWarm.stop(s.id);
    }
    if ('start' in action) {
      const r = this.keepWarm.start(s.id, { durationMs, spendCapUsd: cap });
      if (r.ok) {
        this.keptWarm.add(s.id);
      } else {
        vscode.window.showWarningMessage(r.error);
      }
    }
    this.postKeepWarm(s.id);
    this.keepWarmChanged.fire(s.id);
  }

  /** The tile's Stop, and the sidebar's and the status bar list's. */
  stopKeepWarm(session: Pick<SessionInfo, 'id'>): void {
    this.keepWarm.stop(session.id);
    this.postKeepWarm(session.id);
    this.keepWarmChanged.fire(session.id);
  }

  /** The sessions kept warm in this window now, with the session each belongs to (when the model still has it). */
  keptWarmSessions(): { kept: KeptWarm; session?: SessionInfo }[] {
    return this.keepWarm.active().map((kept) => ({ kept, session: this.model.find(kept.sessionId) }));
  }

  /**
   * What a sidebar card shows of the session's prompt cache and keep-warm: when the cache expires (from the last
   * refresh too, not only the log's last request), whether it is kept warm (and until when, for how much), and until
   * when keep-warm can still be started on it.
   */
  keepWarmCard(session: SessionInfo): KeepWarmCard {
    if (!isClaude(session)) {
      return {};
    }
    const now = Date.now();
    const expires = this.cacheExpiresAt(session);
    const k = this.keepWarm.get(session.id);
    const view = keepWarmView(k, now);
    if (k?.active && view?.state !== 'expired') {
      return { cacheExpires: expires, keptWarm: { summary: keptWarmSummary(k, timeOfDay), state: view?.state ?? 'warm' }, canKeepWarm: true };
    }
    return canStartKeepWarm(expires, now) ? { cacheExpires: expires, canKeepWarm: true, offerUntil: expires! - KEEP_WARM_LEAD_MS } : { cacheExpires: expires };
  }

  /** The pids of this extension's own chat processes, whose registry entries are not "somewhere else". */
  chatPids(): number[] {
    const chats = [...this.tabs().flatMap((t) => [t.chat, t.ending]), ...this.closing.keys()];
    // A Claude chat also counts the processes it let go of while they may still be alive (ClaudeChat.pids).
    const pids = chats.flatMap((c) => (c instanceof ClaudeChat ? c.pids : [c?.pid]));
    return [...new Set(pids.filter((p): p is number => typeof p === 'number'))];
  }

  /** Other Claude Code processes that have the session open, and what each still runs. */
  liveElsewhere(session: SessionInfo): LiveProcess[] {
    return isClaude(session) ? this.hooks.live?.forSession(session.id, this.chatPids()) ?? [] : [];
  }

  /**
   * Every live process that has the session open, this window's chats included: what a task a resuming process called
   * unfinished is checked against (unorphaned, SA-306).
   */
  private holders(session: SessionInfo): LiveProcess[] {
    return isClaude(session) ? this.hooks.live?.forSession(session.id) ?? [] : [];
  }

  /**
   * Who has the session open, as the Live notice and the Agents row both see it (SA-308): the other processes, this
   * window's chat, and every holder. Nobody for a session not Claude Code's.
   */
  private sessionLive(session: SessionInfo): SessionLive {
    return (isClaude(session) && this.hooks.live?.sessionLive(session.id, this.chatPids())) || { elsewhere: [], holders: [] };
  }

  /** The notice for the tab: where else the session is live and what it still runs, or what this tab's chat runs. */
  private liveHtml(tab: TranscriptTab): string {
    if (tab.run || !isClaude(tab.session) || !this.hooks.live) {
      return '';
    }
    // Out in a terminal from its tab (SA-218), whose own notice says so: that terminal's process needs no head of its own.
    return renderLiveNotice(this.sessionLive(tab.session), tab.tasks ?? [], this.withShellStops(tab), undefined, this.terminalOut.has(sessionKey(tab.session)));
  }

  /**
   * Why this window's chat cannot stop the tab's background shell `taskId` now, or '' when it can (SA-294). The one
   * rule for both showing the shell's Stop and allowing a press of it (SA-301): the main log as the tab last read it
   * still lists the shell, no other process has the session open, the live scan sees this window's chat with it, and
   * that chat's process is up.
   */
  private shellStopBlock(tab: TranscriptTab, taskId: string): string {
    const session = tab.session;
    if (!unorphaned(tab.tasks ?? [], this.holders(session)).some((t) => t.kind === 'shell' && t.id === taskId)) {
      return SHELL_STOP_FINISHED_REASON;
    }
    const ownChat = !this.liveElsewhere(session).length && !!this.hooks.live?.ownFor(session.id, this.chatPids());
    return ownChat && this.relayTab(session) ? '' : SHELL_STOP_NO_CHAT_REASON;
  }

  /**
   * Whether this window's chat can stop the session's subagents now (SA-280): no other process has the session open,
   * and this window's chat with it has its process up. The one chat rule for a subagent's Stop wherever it shows: its
   * card, its Agent row, its notice line, and its own run's view (SA-302). Unlike shellStopBlock it does not wait for
   * the live scan to see the chat (ownFor): the cards and rows are drawn from the logs, not from the scan, and the press
   * goes through the chat's own process, which relayTab already proves is up.
   */
  private canStopSubagents(session: SessionInfo): boolean {
    return !this.liveElsewhere(session).length && !!this.relayTab(session);
  }

  /** Why a running subagent of the session cannot be stopped from here (canStopSubagents is false): the stopBlock reason. */
  private subagentStopReason(session: SessionInfo): string {
    return this.liveElsewhere(session).length ? RUN_ELSEWHERE_REASON : STOP_NO_CHAT_REASON;
  }

  /**
   * The notice's per-task progress (tab.runProgress, the subagents') with each running background shell's Stop added
   * (SA-294): `can`, or `stopping` while a stop is on its way, when this window's chat with the session can stop it
   * (shellStopBlock). A stop on its way is forgotten once the main log no longer lists the shell.
   */
  private withShellStops(tab: TranscriptTab): ReadonlyMap<string, LiveTaskProgress> | undefined {
    const key = sessionKey(tab.session);
    const shells = unorphaned(tab.tasks ?? [], this.holders(tab.session)).filter((t) => t.kind === 'shell');
    // Only a tab that has read the main log can say a shell left it.
    for (const k of tab.tasks ? [...this.shellStopping] : []) {
      if (k.startsWith(`${key}#`) && !shells.some((t) => k === `${key}#${t.id}`)) {
        this.shellStopping.delete(k);
      }
    }
    const stoppable = shells.filter((t) => !this.shellStopBlock(tab, t.id));
    if (!stoppable.length) {
      return tab.runProgress;
    }
    const out = new Map(tab.runProgress ?? []);
    for (const t of stoppable) {
      out.set(t.id, { ...out.get(t.id), stop: this.shellStopping.has(`${key}#${t.id}`) ? 'stopping' : 'can' });
    }
    return out;
  }

  /**
   * Each of the session's subagents with a log on disk: its counts and step from its own log, and whether it runs
   * now. Running takes all three: its own log has no end for it, the main log has none either (a foreground call with
   * no result, or a background launch still listed), and a process has the session open, since a run whose process
   * died leaves an unfinished log behind. A run's tab does this for the runs it started itself (SA-295): its own log
   * stands in for the main one, and the process is the session's. A run a fork copied has its log with the original,
   * and never runs here: if it still does, it is the original's.
   */
  private async subagentProgress(tab: TranscriptTab, insights: SessionInsights): Promise<Map<string, RowProgress> | undefined> {
    const session = tab.session;
    if (sourceOf(session) === 'copilot-cli') {
      return this.copilotSubagentProgress(tab, insights);
    }
    if (!isClaude(session) || tab.draft || !insights.subagents.some((a) => a.agentId)) {
      tab.runProgress = undefined;
      return undefined;
    }
    tab.progress ??= new SubagentProgressReader();
    const held = this.sessionLive(session);
    // A run's tab has no chat: the session's tab in this window may have one.
    const chatTab = tab.run ? this.tabs().find((t) => !t.run && !t.disposed && sessionKey(t.session) === sessionKey(session) && (t.chat ?? t.ending)) : tab;
    // A chat whose process has exited runs nothing, though its tab keeps it.
    const live = !!liveProc(held) || !!(chatTab?.chat ?? chatTab?.ending)?.active;
    const procs = this.processes(tab, chatTab, held.holders);
    // The tasks the Live notice lists too (SA-308): one a resuming process called unfinished runs only while a process
    // from before its launch holds the session.
    const tasks = liveTasks(held, tab.tasks ?? []);
    const dir = path.join(path.dirname(session.filePath), session.id, 'subagents');
    // A running subagent can be stopped from here only through this window's chat with the session (SA-280).
    const stopper = this.canStopSubagents(session);
    const key = sessionKey(session);
    const out = new Map<string, RowProgress>();
    const runProgress = new Map<string, LiveTaskProgress>();
    for (const a of insights.subagents) {
      if (!a.agentId || !/^[\w-]+$/.test(a.agentId) || out.has(a.agentId)) {
        continue;
      }
      const copied = tab.copiedRuns?.get(a.agentId);
      const p = await tab.progress.read(copied ?? path.join(dir, `agent-${a.agentId}.jsonl`));
      if (!p) {
        continue;
      }
      // One that ran in the foreground is a background task once SendMessage resumes it (SA-581).
      const open = tasks.some((t) => t.kind === 'agent' && t.id === a.agentId) || (!a.background && !!a.pending);
      const running = live && open && !p.finished && !copied;
      if (!running) {
        // A stop on its way has landed: its logs say it ended.
        this.stopping.delete(`${key}#${a.agentId}`);
      }
      const stop = running && stopper ? (this.stopping.has(`${key}#${a.agentId}`) ? 'stopping' : 'can') : undefined;
      const launch = a.background ? this.launchState(tab, a.agentId, p, procs) : undefined;
      out.set(a.agentId, { ...p, running, ...(launch ? { launch } : {}), ...(!a.background && !a.pending ? { answered: true as const } : {}), ...(stop ? { stop } : {}) });
      if (running && (p.step || p.latestTokens || stop)) {
        runProgress.set(a.agentId, { step: p.step, tokens: p.latestTokens || undefined, model: p.model, effort: p.effort, earlier: p.earlier, stop, name: stopName(a.type, a.description) });
      }
    }
    // The Live notice's steps are the session tab's; a run's tab has no notice.
    tab.runProgress = runProgress.size && !tab.run ? runProgress : undefined;
    return out;
  }

  /**
   * The processes that can be running the session's background agents: `holders`, and this window's chat in `chatTab`
   * from its start on, which Claude Code's list of processes has only a moment later.
   */
  private processes(tab: TranscriptTab, chatTab: TranscriptTab | undefined, holders: readonly LiveProcess[]): readonly LiveProcess[] {
    const chat = chatTab?.chat ?? chatTab?.ending;
    const pid = chat instanceof ClaudeChat ? chat.pid : undefined;
    return pid === undefined || holders.some((p) => p.pid === pid) ? holders : [...holders, { pid, sessionId: tab.session.id, startedAt: (chat as ClaudeChat).startedAt }];
  }

  /**
   * Where a background run stands (LaunchState), with `own` what its own log says. `procs`: the processes that may run
   * it. It was cut off only if the session's log still has no end for it, or its log is an original's: the log that says
   * how it ended can be read a moment before the one it ended in.
   */
  private launchState(tab: TranscriptTab, agentId: string, own: SubagentProgress, procs: readonly LiveProcess[]): LaunchState | undefined {
    const find = (tasks: RunningTask[] | undefined) => tasks?.find((t) => t.kind === 'agent' && t.id === agentId);
    const listed = find(tab.tasks);
    const woken = listed ? undefined : find(tab.wokenTasks);
    const task = listed ?? woken;
    const waits = !!listed?.waiting;
    const copied = !!tab.copiedRuns?.has(agentId);
    // The end in the log of one that was woken can be from before, when it only waited.
    const ended = own.finished && !(woken && own.woken);
    if (task && !copied && procs.some((p) => tasksOf([task], p).length)) {
      return !ended ? 'running' : waits ? 'waiting' : undefined;
    }
    if (!this.hooks.live?.read) {
      return waits ? 'waiting-unknown' : undefined;
    }
    if (!task && !copied) {
      return undefined;
    }
    return waits || (woken && !ended) ? 'cut-off-waiting' : ended ? undefined : 'cut-off';
  }

  /**
   * A Copilot CLI session's subagent runs (SA-343), read from its own log with the transcript. Running takes both: the
   * log has no end for it (no `subagent.completed` or `.failed`, and a foreground run's `task` call has no result), and
   * a Copilot CLI process has the session open, or this window's Chat here runs it, since a process that died leaves an
   * unfinished run behind. Nothing here can stop one, and the Live notice does not list them.
   */
  private async copilotSubagentProgress(tab: TranscriptTab, insights: SessionInsights): Promise<Map<string, RowProgress> | undefined> {
    tab.runProgress = undefined;
    const runs = tab.copilotRuns;
    if (!runs?.size || !insights.subagents.some((a) => a.agentId)) {
      return undefined;
    }
    const session = tab.session;
    const chatTab = tab.run ? this.tabs().find((t) => !t.run && !t.disposed && sessionKey(t.session) === sessionKey(session) && (t.chat ?? t.ending)) : tab;
    let live = !!(chatTab?.chat ?? chatTab?.ending);
    if (!live && [...runs.values()].some((p) => !p.finished)) {
      const dir = copilotSessionDir(session.filePath);
      live = !!dir && (await copilotSessionHolders(dir)).length > 0;
    }
    const out = new Map<string, RowProgress>();
    for (const a of insights.subagents) {
      const p = a.agentId ? runs.get(a.agentId) : undefined;
      if (p && !out.has(a.agentId!)) {
        out.set(a.agentId!, { ...p, running: live && !p.finished });
      }
    }
    return out;
  }

  /**
   * The agent vault server SessionsAI last started the tab's session with (SA-430, Copilot CLI since SA-431); none for a
   * run, a new session's tab, or a VS Code chat.
   */
  private vaultServerFor(tab: TranscriptTab): VaultServerRecord | undefined {
    const cli = isClaude(tab.session) || sourceOf(tab.session) === 'copilot-cli';
    return tab.run || tab.draft || !cli ? undefined : this.hooks.vaultServer?.lookup(tab.session.id);
  }

  /**
   * The agent vault items the tab's session, or its run, worked on (SA-437), with the first one's latest HANDOFF; none
   * for a new session's tab, or while the vault is not open.
   */
  private vaultItemsFor(tab: TranscriptTab): TabVault | undefined {
    const links = this.hooks.vaultLinks;
    if (!links || tab.draft) {
      return undefined;
    }
    try {
      const chip = links.chip(tab.session, tab.run?.agentId);
      if (!chip) {
        return undefined;
      }
      const first = chip.owned[0];
      const handoff = first ? links.handoff(first.key) : undefined;
      return { chip, ...(handoff && first ? { handoff: { ...handoff, key: first.key } } : {}) };
    } catch (err) {
      logChat(`Agent vault items of ${tab.session.id}: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Where the tab's session was forked from, and its own forks (SA-733); none for a run, a new session's tab, or before
   * the sessions are loaded, when an original would seem gone.
   */
  private forksFor(tab: TranscriptTab): ForkLinks | undefined {
    const from = tab.run ? undefined : tab.draft?.fork?.from;
    if (from) {
      // Not started yet: its log says nothing of the original.
      return { from: { key: sessionKey(from), title: from.title }, forks: [] };
    }
    return tab.run || tab.draft || !this.model.isLoaded ? undefined : forkLinks(tab.session, this.model.allSessions);
  }

  /** A fork's chip, or a row under Forks in Session details: opens that session, if it is still one of the tab's own. */
  private async openForkLink(tab: TranscriptTab, key: string | undefined): Promise<void> {
    const links = this.forksFor(tab);
    const known = key !== undefined && (links?.from?.key === key || links?.forks.some((f) => f.key === key));
    const session = known ? this.model.find(key) : undefined;
    if (session) {
      await this.open(session);
    }
  }

  /** The vault changed (SA-437): each tab's vault chip and Session details follow, without reading its log again. */
  private refreshVaultItems(): void {
    for (const tab of this.tabs()) {
      this.refreshLinks(tab);
    }
  }

  /** Draws the tab's fork and vault chips, and Session details, again where they changed, without reading its log. */
  private refreshLinks(tab: TranscriptTab): void {
    if (tab.vaultQueued || tab.disposed || !tab.shown || !tab.vaultDrawn) {
      return;
    }
    tab.vaultQueued = true;
    tab.queue = tab.queue
      .then(async () => {
        tab.vaultQueued = false;
        const drawn = tab.vaultDrawn;
        if (tab.disposed || !tab.shown || !tab.insights || !drawn) {
          return;
        }
        const items = this.vaultItemsFor(tab);
        const forks = this.forksFor(tab);
        const chips = drawn.chipsBase + renderForkChip(forks) + renderVaultChip(items);
        const progress = await this.subagentProgress(tab, tab.insights);
        const side = renderSideSections(tab.insights, projectPath(tab.session), progress, this.vaultServerFor(tab), items, forks);
        tab.vaultDrawn = { chipsBase: drawn.chipsBase, chips, keys: vaultKeys(items) };
        tab.forksDrawn = forksHtml(forks);
        const update: { type: 'update'; chips?: string; side?: string } = { type: 'update' };
        if (chips !== drawn.chips) {
          update.chips = chips;
        }
        if (side !== tab.sideHtml) {
          tab.sideHtml = side;
          update.side = side;
        }
        if (update.chips !== undefined || update.side !== undefined) {
          panelPost(tab, update);
        }
      })
      .catch(() => undefined);
  }

  /** The page's vault chip or a Session details row: the item at that place in the tab's list, never a key from the page. */
  private openVaultItem(tab: TranscriptTab, arg: unknown): void {
    const i = typeof arg === 'string' && /^\d+$/.test(arg) ? Number(arg) : -1;
    const key = tab.vaultDrawn?.keys[i];
    if (key) {
      void vscode.commands.executeCommand(OPEN_VAULT_ITEM, key);
    }
  }

  /**
   * Brings the details panel's subagent rows (and the notice's steps) up to date after a subagent's log grew, without
   * reading the session's own log again: only what each subagent log gained is read.
   */
  private refreshSubagents(tab: TranscriptTab): void {
    if (tab.progressQueued || tab.disposed || !tab.insights?.subagents.some((a) => a.agentId)) {
      return;
    }
    tab.progressQueued = true;
    tab.queue = tab.queue
      .then(async () => {
        tab.progressQueued = false;
        if (tab.disposed || !tab.shown || !tab.insights) {
          return;
        }
        const progress = await this.subagentProgress(tab, tab.insights);
        const side = renderSideSections(tab.insights, projectPath(tab.session), progress, this.vaultServerFor(tab), this.vaultItemsFor(tab), this.forksFor(tab));
        if (side !== tab.sideHtml) {
          tab.sideHtml = side;
          panelPost(tab, { type: 'update', side });
        }
        // A running foreground subagent's card and Agent row: its step moved on, or it stopped running.
        const drawn = tab.drawn;
        const running = drawn && runningKey(drawn.entries, progress);
        if (drawn && tab.shown && running !== drawn.running) {
          const blocks = renderBlocks(tab.session, drawn.entries, { showThinking: drawn.showThinking, subagent: drawn.subagent, subagentProgress: progress });
          const patch = diffBlocks(tab.shown.blocks, blocks);
          drawn.running = running!;
          tab.shown.blocks = blocks;
          if (patch) {
            panelPost(tab, { type: 'update', patch });
          }
        }
        this.postLive(tab);
      })
      .catch(() => undefined);
  }

  /** The newest usage limits known: this window's, or the stored ones when another window read them later. */
  private currentLimits(): UsageLimits | undefined {
    let stored: UsageLimits | undefined;
    try {
      stored = normalizeLimits(this.hooks.limits?.load());
    } catch {
      // Unreadable storage: this window's own figures still count.
    }
    const own = this.usageLimits;
    return stored && (!own || stored.at > own.at) ? stored : own;
  }

  /**
   * The Plan usage line's figures for the page: the newest windows, and the plan's extra usage from the billing last
   * learned, when that is a plan whose get_usage reported extra usage on (SA-161).
   */
  private currentLimitsView(): LimitsView | undefined {
    const billing = this.currentBillingRecord();
    const extra = billing?.billing === 'plan' && billing.reported ? { ...billing.reported, at: billing.at } : undefined;
    return limitsView(this.currentLimits(), Date.now(), extra);
  }

  /** A chat read the usage limits: kept, stored, and sent to every Claude Code session's tab. */
  private gotLimits(limits: UsageLimits): void {
    const merged = mergeLimits(this.currentLimits(), limits);
    this.usageLimits = merged;
    try {
      this.hooks.limits?.save(merged);
    } catch {
      // Not stored: the open tabs still show them.
    }
    this.postLimits({ type: 'limits', limits: this.currentLimitsView() });
    // Plan figures from any source mean a subscription login when it was API-billed before: an API key gets no
    // rate_limit_event. A seat billed by usage is left to get_usage, which says so with every check (gotBilling).
    if (this.currentBilling() === 'api') {
      this.gotBilling({ billing: 'plan' });
    }
    // An event's overage reset is when Claude Code's spend figure starts again; sent only when that changed it.
    this.refreshSpend();
  }

  /** The login's billing last learned, and when: this window's, or the stored one when another window learned it later. */
  private currentBillingRecord(): StoredBilling | undefined {
    let stored: StoredBilling | undefined;
    try {
      stored = normalizeBilling(this.hooks.billing?.load());
    } catch {
      // Unreadable storage: this window's own still counts.
    }
    const own = this.billing;
    return stored && (!own || stored.at > own.at) ? stored : own;
  }

  private currentBilling(): Billing | undefined {
    return this.currentBillingRecord()?.billing;
  }

  /**
   * A check, a chat's get_usage or figures read told how the login is billed: kept and stored with the time it was
   * learned (which a check by itself counts from), and the spend line follows when it changed. So does a plan's extra
   * usage on the Plan usage line, when it was there before or is now. `fromChat`: a chat's get_usage said it.
   */
  private gotBilling(info: BillingInfo, fromChat = false): void {
    const before = this.currentBillingRecord();
    const changed = !sameBilling(before, info);
    this.billing = learnedBilling(before, info, Date.now(), fromChat);
    try {
      this.hooks.billing?.save(this.billing);
    } catch {
      // Not stored: this window still knows.
    }
    // Also when it is the same: a figure read again in a new month is that month's (SA-775).
    this.refreshSpend();
    if (!changed) {
      return;
    }
    const extra = (b: BillingInfo | undefined) => b?.billing === 'plan' && !!b.reported;
    if (extra(before) || extra(info)) {
      this.postLimits({ type: 'limits', limits: this.currentLimitsView() ?? null });
    }
  }

  /**
   * A check or a chat's get_usage found a login that plainly uses no API key (a setup-token subscription,
   * noApiKeyInUse): the login is a plan, here and in storage, even when nothing was known before. So the line is the
   * plan line, even with a spend limit set, until a later check finds API or usage billing. A `plan` already known is
   * left as it is, and so is an API billing only a chat has found, unless `sure` (noKeyOverrides).
   */
  private gotNoApiKey(sure = false): void {
    if (noKeyOverrides(this.currentBillingRecord(), sure)) {
      this.gotBilling({ billing: 'plan' });
    }
  }

  /**
   * Whether the Plan usage line shows spend instead of plan windows: the login is known to be billed through the API
   * or by usage, which has no windows; or nothing is known yet (no billing learned, no figures read) and a monthly
   * spend limit is set, which only such a user has a reason to set.
   */
  private showsSpend(): boolean {
    const billing = this.currentBilling();
    return billing ? billing !== 'plan' : !this.currentLimits()?.windows.length && spendLimit(spendLimitSetting()) !== undefined;
  }

  /**
   * This month's spend for the page, or undefined when the line shows plan windows. Claude Code's figure resets when a
   * rate_limit_event last said the overage does, if one did.
   */
  private currentSpend(): SpendView | undefined {
    return this.showsSpend() ? spendView(this.model.allSessions, spendLimitSetting(), this.currentBillingRecord(), Date.now(), this.currentLimits()?.overageResetsAt) : undefined;
  }

  /**
   * Sends every Claude Code tab this month's API spend when it differs from what was sent last: a log changed, the
   * limit setting changed, the billing changed, or a new month began. Null when the line goes back to plan windows.
   */
  refreshSpend(): void {
    const spend = this.currentSpend() ?? null;
    const json = JSON.stringify(spend);
    if (json === this.spendSent) {
      return;
    }
    this.spendSent = json;
    this.postLimits({ type: 'apiSpend', spend });
  }

  /** What Claude Code last listed after a `/` in the session's folder: from a chat in this window, or from storage. */
  private reportedCommands(session: SessionInfo): ReportedCommands | undefined {
    const folder = commandsFolder(session);
    if (!folder) {
      return undefined;
    }
    const own = this.slashCommands.get(folder);
    if (own) {
      return own;
    }
    try {
      return loadReported(this.hooks.commands?.load(), folder);
    } catch {
      return undefined;
    }
  }

  /** The stored lists of every folder, as globalState has them; undefined when there are none or they cannot be read. */
  private storedCommands(): unknown {
    try {
      return this.hooks.commands?.load();
    } catch {
      return undefined;
    }
  }

  /**
   * The `/` menu for a session (SA-187): what Claude Code listed in its folder; or, for a Claude Code session whose
   * folder has no list yet, the newest list of any other folder without that folder's own names, marked provisional
   * (the page says so, and asks for the folder's own list when `/` is typed).
   */
  private commandsMenu(session: SessionInfo): { commands: SlashCommand[]; provisional?: true; ask?: true } {
    if (sourceOf(session) === 'copilot-cli') {
      // SA-339: the folder's skills as known; the `/` menu asks for them (probeCommands), and they come as chatCommands.
      const folder = commandsFolder(session);
      return { commands: folder ? copilotSlashMenu(this.copilotSkills.peek(folder)) : [], ask: true };
    }
    if (!isClaude(session)) {
      return { commands: slashMenu(sourceOf(session)) };
    }
    const own = this.reportedCommands(session);
    if (own || !commandsFolder(session)) {
      return { commands: slashMenu('claude', own) };
    }
    return { commands: slashMenu('claude', fallbackReported(this.storedCommands())), provisional: true };
  }

  /**
   * `/` typed in a Claude Code tab with no chat of its own yet: one short process in the folder answers `initialize`,
   * whose reply is the folder's list. For a folder with no list, so the menu shows this folder's own (SA-187); for one
   * with a stored list, at most once per folder in this window, so a skill added since shows before the next message
   * (SA-193). The menu shows what it has meanwhile and follows a reply that differs. A probe that fails is logged, and
   * the list stays as it was. A list that a chat's `init` brought in the meantime wins. `provisional`: the page shows
   * another folder's list.
   */
  private async probeCommands(tab: TranscriptTab, provisional: boolean): Promise<void> {
    const session = tab.session;
    const folder = commandsFolder(session);
    if (isCopilotTab(tab)) {
      // SA-339: `/` typed in a Copilot CLI tab: the folder's skills are read when due (CopilotSkillCatalog.ask).
      if (folder) {
        this.copilotSkills.ask(folder);
      }
      return;
    }
    // A chat of the tab's own has sent a message, so its turn's `init` brings the list: no second process for it.
    if (tab.run || tab.chat || !isClaude(session) || !folder) {
      return;
    }
    const had = !!this.reportedCommands(session);
    if (had) {
      if (provisional) {
        // The page was drawn before the folder's list came: it has it now.
        panelPost(tab, { type: 'chatCommands', commands: this.commandsMenu(session).commands });
      }
      if (this.commandsChecked.has(folder)) {
        return;
      }
    }
    const cwd = launchFolder(projectPath(session));
    if (!cwd || !existsSync(cwd)) {
      return;
    }
    const before = this.slashCommands.get(folder);
    const probe = this.commandsProber.probe(folder, cwd);
    if (!probe) {
      return;
    }
    this.commandsChecked.add(folder);
    const r = await probe;
    // A chat's `init` that came meanwhile is newer than what the probe asked for.
    if (!r.ok || (had ? this.slashCommands.get(folder) !== before : this.reportedCommands(session))) {
      return;
    }
    const kinds = storedKinds(this.storedCommands());
    const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
    const reported = commandsFromInitialize(r.response, [...kinds.skills, ...skillFolders(cwd, configDir)], kinds.terminal);
    if (!reported) {
      logChat(`Commands probe in ${cwd}: the initialize reply has no commands list`);
      return;
    }
    // The probe starts no MCP server: the list it replaces keeps its MCP prompts until a chat's `init` says otherwise.
    this.keepCommands(folder, withMcpPrompts(reported, this.reportedCommands(session)));
  }

  /** A chat's `init` listed the slash commands: kept, stored, and sent to every shown tab of a session in that folder. */
  private gotCommands(tab: TranscriptTab, reported: ReportedCommands): void {
    const folder = commandsFolder(tab.session);
    if (folder) {
      this.keepCommands(folder, reported);
    }
  }

  /** The folder's list, from an `init` or a probe: kept, stored, and sent to every shown tab of a session there. */
  private keepCommands(folder: string, reported: ReportedCommands): void {
    const own = this.slashCommands.get(folder) ?? loadReported(this.storedCommands(), folder);
    const changed = !own || !sameReported(own, reported);
    this.slashCommands.set(folder, reported);
    try {
      // Stored on every report, not only a changed one, so a folder in daily use stays among the newest kept.
      const stored = this.hooks.commands?.load();
      if (this.hooks.commands && !storedNewest(stored, folder, reported)) {
        this.hooks.commands.save(storeReported(stored, folder, reported));
      }
    } catch {
      // Not stored: this window's tabs still have them.
    }
    if (!changed) {
      return;
    }
    const msg = { type: 'chatCommands', commands: slashMenu('claude', reported) };
    for (const t of this.tabs()) {
      if (!t.run && t.shown && isClaude(t.session) && commandsFolder(t.session) === folder) {
        panelPost(t, msg);
      }
    }
  }

  /** Sends `msg` to every tab that shows the Plan usage line: a Claude Code session's own tab. */
  private postLimits(msg: Record<string, unknown>): void {
    for (const tab of this.tabs()) {
      if (!tab.run && tab.shown && isClaude(tab.session)) {
        panelPost(tab, msg);
      }
    }
  }

  /**
   * "Check now" clicked: asks a short CLI process with no session for the usage limits (doc section 11). Every tab shows
   * that it is checking, then the new figures or why there are none; the old figures stay. A click while a check is
   * running is ignored.
   */
  private async checkLimits(auto = false): Promise<UsageCheckResult | undefined> {
    const check = this.usageChecker.check();
    if (!check) {
      return undefined;
    }
    this.usageTriedAt = Date.now();
    this.postLimits({ type: 'limitsCheck', checking: true });
    const r = await check;
    if (r.ok && r.limits) {
      this.gotLimits(r.limits);
    }
    if (r.ok) {
      // A plan; or billed through the API or by usage, and the line shows this month's spend instead of plan windows.
      this.gotBilling(r.billing);
    } else if (r.noApiKey) {
      // A subscription with no figures to give (a setup-token): a plan, whatever was learned or set before.
      this.gotNoApiKey(r.otherLogin);
    }
    // A long reason (a stderr line, a path) is cut to fit the line; the output channel has the whole of it. A check
    // that started by itself fails quietly: the reason is only in the output channel.
    this.postLimits({ type: 'limitsCheck', checking: false, error: r.ok || auto ? undefined : shortReason(r.error) });
    return r;
  }

  /**
   * The plan's usage figures for Start a Worker's warning (SA-460): the stored ones when read within `maxAgeMs` and no
   * window has reset since; otherwise the same check as Check now (no turn, no tokens), whose figures are stored and
   * shown on every tab's Plan usage line as Check now's are. A check already running is waited on, never doubled. It
   * settles within the checker's own timeout. `progress` wraps the wait, when there is one. `error` says why none.
   */
  async freshLimits(maxAgeMs: number, progress: <T>(p: Promise<T>) => Promise<T> = (p) => p): Promise<{ limits?: UsageLimits; error?: string }> {
    const stored = this.currentLimits();
    if (usageFresh(stored, Date.now(), maxAgeMs)) {
      return { limits: stored };
    }
    const r = await progress(this.usageChecker.current ?? this.checkLimits(true));
    if (!r) {
      return { error: 'the usage check could not be started' };
    }
    if (!r.ok) {
      return { error: r.error };
    }
    if (!r.limits) {
      return { error: r.billing.billing === 'usage' ? 'this login is billed by usage, so no plan limits apply' : 'this login is billed through the API, so no plan limits apply' };
    }
    // The merged figures, as stored: what the Plan usage line now shows.
    return { limits: this.currentLimits() ?? r.limits };
  }

  /**
   * The same check as Check now, started by itself: while a Claude Code session's transcript is in view and the
   * newest figures are older than USAGE_AUTO_CHECK_MS (autoCheckDue). One at a time, never sooner than that after the
   * last check, and none when no Claude Code is found (said in the output channel only).
   */
  private autoCheckLimits(): void {
    if (this.usageChecker.busy || !this.tabs().some((t) => !t.disposed && !t.run && isClaude(t.session) && t.panel.visible)) {
      return;
    }
    const now = Date.now();
    // A login billed through the API or by usage has no figures to bring up to date, but is checked as often, from when
    // it was learned: that brings Claude Code's spend figure up to date, and a switch to a subscription brings the plan
    // windows back.
    const billing = this.currentBillingRecord();
    const readAt = billing && billing.billing !== 'plan' ? billing.at : this.currentLimits()?.at;
    if (!autoCheckDue(now, readAt, this.usageTriedAt)) {
      return;
    }
    const where = usageCheckLaunch();
    if ('error' in where) {
      this.usageTriedAt = now;
      logChat(`Usage check by itself skipped: ${where.error}`);
      return;
    }
    logChat('Usage check by itself: the figures are old and a transcript is in view.');
    void this.checkLimits(true);
  }

  /** Sends the page the notice, when it has changed since the page last got it. */
  private postLive(tab: TranscriptTab): void {
    if (tab.disposed || tab.run || !tab.shown) {
      return;
    }
    const html = this.liveHtml(tab);
    if (html !== tab.liveHtml) {
      tab.liveHtml = html;
      panelPost(tab, { type: 'liveElsewhere', html });
    }
  }

  private tabs(): TranscriptTab[] {
    return [...this.pinned.values(), ...(this.preview ? [this.preview] : [])];
  }

  /** The folder of each open transcript tab's session, a new chat's included (SA-459: a worktree in use is kept). */
  openFolders(): string[] {
    return this.tabs()
      .map((t) => projectPath(t.session))
      .filter((p): p is string => !!p);
  }

  /**
   * Opens the transcript; `highlight` words are marked and the page opens at the first match.
   * `keepOpen` opens it in (or turns the preview into) a regular tab instead of the preview tab.
   */
  /** Applies a changed pinTranscriptHeader setting to the open tabs without rebuilding them. */
  applyPinHeader(): void {
    const value = pinHeaderSetting();
    for (const tab of this.tabs()) {
      tab.panel.webview.postMessage({ type: 'pinHeader', value });
    }
  }

  /** Applies a changed transcriptDetailsWidth setting to the open tabs without rebuilding them. */
  applySideWidth(): void {
    const value = sideWidthSetting();
    for (const tab of this.tabs()) {
      tab.panel.webview.postMessage({ type: 'sideWidth', value });
    }
  }

  /**
   * Starts or stops following the last text editor for Chat here's editor context (claudeSessions.chatEditorContext,
   * SA-345), and tells the open tabs: with the setting off, no chip shows and nothing is sent.
   */
  applyEditorContextSetting(): void {
    const on = vscode.workspace.getConfiguration('claudeSessions').get<boolean>('chatEditorContext', true) !== false;
    if (on && !this.editorTracker) {
      this.editorTracker = new EditorTracker(() => this.postEditorContexts());
    } else if (!on && this.editorTracker) {
      this.editorTracker.dispose();
      this.editorTracker = undefined;
    }
    this.postEditorContexts();
  }

  private postEditorContexts(): void {
    for (const tab of this.tabs()) {
      this.postEditorContext(tab);
    }
  }

  /** The chip a Chat here tab's message box shows: the last editor's file and lines, as this session's folder names them. */
  private postEditorContext(tab: TranscriptTab): void {
    if (tab.run || tab.disposed || !isClaude(tab.session) || !canChatHere(tab.session)) {
      return;
    }
    const now = this.editorTracker?.now;
    const label = contextLabel(now?.snapshot, projectPath(tab.session));
    panelPost(tab, label ? { type: 'editorContext', id: now!.id, label, title: contextTitle(now!.snapshot) } : { type: 'editorContext', id: 0 });
  }

  /**
   * The editor context a Chat here message goes with: the snapshot numbered `id`, the one its chip showed, as text
   * blocks for this session's folder. None for a slash command or a message with an `@` mention (holdsContextBack), with
   * the setting off, or for a number no longer kept.
   */
  private sentContext(tab: TranscriptTab, id: unknown, text: string): SentContext | undefined {
    if (typeof id !== 'number' || id <= 0 || !this.editorTracker || holdsContextBack(text) || !isClaude(tab.session)) {
      return undefined;
    }
    const snapshot = this.editorTracker.snapshot(id);
    const cwd = projectPath(tab.session);
    const blocks = contextBlocks(snapshot, cwd);
    const label = contextLabel(snapshot, cwd);
    if (!blocks.length || !label) {
      logChat(`${tab.session.id.slice(0, 8)} Editor context ${id} is no longer kept: the message goes without it.`);
      return undefined;
    }
    return { blocks, label };
  }

  /** Applies a changed `workbench.reduceMotion` (VS Code's Reduce Motion) to the open tabs without rebuilding them. */
  applyReduceMotion(): void {
    const value = reduceMotionSetting();
    for (const tab of this.tabs()) {
      tab.panel.webview.postMessage({ type: 'reduceMotion', value });
    }
  }

  /**
   * Applies a changed continueInNewSessionTarget setting to the open tabs without rebuilding them: the top bar's
   * Continue in new session tooltip, and the /clear note's button, say where the one-click goes now.
   */
  applyContinueTarget(): void {
    const setting = continueTargetSetting();
    for (const tab of this.tabs()) {
      if (tab.disposed) {
        continue;
      }
      tab.panel.webview.postMessage({ type: 'continueTitle', title: oneClickContinueTitle('topBar', sourceOf(tab.session), setting) });
      if (tab.notice === CLEAR_NOTICE) {
        this.postChat(tab);
      }
    }
  }

  /** Applies a changed chatQuestionLayout setting to the open tabs without rebuilding them: a waiting card keeps its answers. */
  applyQuestionLayout(): void {
    const value = questionLayoutSetting();
    for (const tab of this.tabs()) {
      tab.panel.webview.postMessage({ type: 'questionLayout', value });
    }
  }

  /** Applies a changed transcriptLineWidth setting to the open tabs without rebuilding them. */
  applyLineWidth(): void {
    const value = lineWidthSetting();
    for (const tab of this.tabs()) {
      tab.panel.webview.postMessage({ type: 'lineWidth', value });
    }
  }

  /**
   * Zooms every transcript tab one step in (1) or out (-1), or back to 100% (0): Ctrl+wheel in a tab, Ctrl+0 and the
   * zoom commands. The tabs follow at once; the setting is written a moment later, once the wheel has stopped.
   */
  zoomBy(dir: 1 | -1 | 0): number {
    this.setZoom(dir === 0 ? 100 : stepZoom(this.zoom, dir), true);
    return this.zoom;
  }

  /**
   * Paste as Plain Text, from the message box's right-click menu (SA-226): the clipboard's text goes to the box of the
   * tab that was right-clicked, which is the active one, and never an image, whatever else the clipboard holds. VS
   * Code's menu passes only the page's context, which names no tab, so the active panel is the one. Nothing to paste,
   * or no transcript tab active, does nothing.
   */
  async pastePlainText(): Promise<void> {
    const tab = this.tabs().find((t) => t.panel.active && !t.disposed);
    if (!tab) {
      return;
    }
    const text = await vscode.env.clipboard.readText();
    if (text) {
      panelPost(tab, { type: 'pastePlainText', text });
    }
  }

  /**
   * Applies a transcriptZoom setting changed by hand (settings.json, the Settings editor, another window). An edit made
   * while a wheel step's write is still waiting wins: the waiting write is dropped, so it can't put the old level back.
   */
  applyZoomSetting(): void {
    const value = zoomSetting();
    // The change our own write makes, reported while the write is under way.
    if (this.zoomWriting) {
      e2eRecord({ event: 'zoom-setting', value, zoom: this.zoom, outcome: 'own-write' });
      return;
    }
    // The setting's level is unchanged: our last write reported late, or a change that doesn't reach the level in force
    // here (a Global one under a workspace's own level, as another window's zoom makes). Not an edit, so a waiting
    // write still goes ahead. Comparing with the setting's last known level, not with our last write, keeps an edit
    // back to that write's level, after another edit replaced it, from being taken for its late report.
    if (value === this.zoomSaved) {
      e2eRecord({ event: 'zoom-setting', value, zoom: this.zoom, outcome: 'unchanged' });
      return;
    }
    // An e2e scenario whose tab never takes a level set in settings.json can tell from this whether the extension saw it.
    e2eRecord({ event: 'zoom-setting', value, zoom: this.zoom, outcome: 'applied', tabs: [...this.tabs()].length });
    this.zoomSaved = value;
    if (this.zoomTimer) {
      clearTimeout(this.zoomTimer);
      this.zoomTimer = undefined;
    }
    if (value !== this.zoom) {
      this.setZoom(value, false, false);
    }
  }

  private setZoom(value: number, show: boolean, write = true): void {
    this.zoom = clampZoom(value);
    for (const tab of this.tabs()) {
      panelPost(tab, { type: 'zoom', value: this.zoom, show });
    }
    if (write) {
      clearTimeout(this.zoomTimer);
      this.zoomTimer = setTimeout(() => void this.writeZoom(), ZOOM_WRITE_DELAY);
    }
  }

  private async writeZoom(): Promise<void> {
    this.zoomTimer = undefined;
    this.zoomWriting = true;
    try {
      const config = vscode.workspace.getConfiguration('claudeSessions');
      // Where the level is set already; a workspace's own level stays the workspace's.
      const inspect = config.inspect?.<number>('transcriptZoom');
      const workspace = inspect?.workspaceValue !== undefined;
      const value = this.zoom === 100 && !workspace ? undefined : this.zoom;
      const level = this.zoom;
      await config.update('transcriptZoom', value, workspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
      // Only once the write has gone through: a failed one leaves the setting where it was.
      this.zoomSaved = level;
    } catch (err) {
      logChat(`Could not save the transcript zoom: ${(err as Error).message}`);
    } finally {
      this.zoomWriting = false;
    }
  }

  /** Which transcript tabs have the keyboard, for the claudeSessions.transcriptFocus context (Ctrl+0). */
  private readonly focused = new Set<TranscriptTab>();

  /** The mode each Claude Code session that a chat here ran was left in, by session key. */
  private readonly modes = new Map<string, ModeRecord>();

  private setFocused(tab: TranscriptTab, on: boolean): void {
    const before = this.focused.size > 0;
    if (on && !tab.disposed) {
      this.focused.add(tab);
    } else {
      this.focused.delete(tab);
    }
    if (before !== this.focused.size > 0) {
      void vscode.commands.executeCommand('setContext', 'claudeSessions.transcriptFocus', this.focused.size > 0);
    }
  }

  async open(session: SessionInfo, highlight: string[] = [], keepOpen = false, run?: SubagentRun, back?: SessionInfo): Promise<void> {
    const usePreview = !keepOpen && vscode.workspace.getConfiguration('claudeSessions').get<boolean>('reuseTranscriptTab', true);
    const key = tabKey(session, run);
    let tab = this.pinned.get(key);
    if (!tab && this.preview && tabKey(this.preview.session, this.preview.run) === key) {
      tab = this.preview;
      if (!usePreview) {
        this.promote(tab);
      }
    }
    if (!tab && usePreview && this.preview) {
      tab = this.preview;
    }
    if (tab) {
      const switched = sessionKey(tab.session) !== sessionKey(session);
      tab.session = session;
      // Before the mode is worked out: a subagent run's tab has none, so after a run the session's own would be missed.
      tab.run = run;
      tab.runBack = back && sessionKey(back);
      // The preview tab may switch to a session of another tool, whose chat has other modes. A mode it only started in
      // is the setting's, read again for the new session; one the user picked stays. A chat's own tab never switches.
      const kept = switched && !tab.chatModePicked ? undefined : tab.chatFollows && !tab.chatModePicked ? tab.chatMode : chatModeFor(session, tab.chatMode);
      if (!kept) {
        tab.chatModePicked = false;
        applyStartMode(tab, session, this.managedTier(), this.modeRecord(tab));
      } else {
        tab.chatMode = kept;
        // What Claude Code's settings give may have changed since the tab read them.
        tab.chatDefaults = readDefaults(session, this.managedTier());
        if (!tab.chatModePicked && !tab.chat && isClaude(session)) {
          // No mode picked: the one the session last ran in may have moved on too (SA-312).
          resetMode(tab, session, this.modeRecord(tab));
        } else if (tab.chatFollows && !tab.chat) {
          tab.chatMode = settingsShownMode(tab.chatDefaults);
        }
      }
      if (switched) {
        tab.notice = undefined;
        tab.remoteStarting = undefined;
        // A model or effort picked for one session is not another's.
        tab.chatModel = undefined;
        tab.chatModelRefused = undefined;
        tab.chatAutoOnly = undefined;
        tab.chatEffort = undefined;
      }
      // A finishing reply the preview tab showed (showEnding) is not the new session's, nor shown in a subagent run. A
      // chat's own tab is never the preview, so it never switches.
      if (!tab.chat && (switched || run)) {
        tab.ending = undefined;
      }
      if (switched || run) {
        tab.ended = undefined;
      }
      tab.highlight = highlight;
      this.showEnding(tab);
      // Asked for again (the second click of a double-click, say): what came before this no longer counts as elsewhere.
      tab.focusMovesAtOpen = this.focusMoves;
      tab.panel.reveal();
      await this.render(tab);
      return;
    }
    tab = this.create(session, highlight, usePreview, run);
    tab.runBack = back && sessionKey(back);
    this.showEnding(tab);
    await this.render(tab);
  }

  /**
   * Opens a tab for a new Claude Code session in `cwd` (New Session, Chat Here): an empty transcript with Chat here as
   * the message box's only target. Nothing starts until the first message, so closing the tab before it leaves no
   * process and no session behind. That message starts `claude` with Chat here's flags and no `--resume` (chatArgs);
   * once its `init` names the session and the model has read its log, the tab becomes that session's own (adopt).
   * A tab of its own, never the preview tab, so opening a transcript meanwhile does not take it over.
   * `agent` is the Claude Code agent picked for it, if any (chatArgs passes it as `--agent`).
   *
   * With `first` (a handoff, from Continue in New Session), that message is sent at once, by the same path a typed one
   * takes, so the session starts straight away. Resolves to 'sent' then; to 'unsent' when the send was refused, and the
   * message is put back in the tab's box; and to 'closed' when the tab closed first. With no `first`, 'unsent'.
   * `name` (Continue in New Session's "Continued: <title>") is the session's name: chatArgs passes it as `--name`, which
   * Claude Code writes to the log as its custom title, and the tab is titled with it from the start.
   * `source` 'copilot-cli' (SA-336) makes it a new GitHub Copilot CLI session instead: its first turn runs with no
   * `--resume`, and once the session has taken that message, the tab takes the session that turn started.
   * `opened` gets, once there is a tab, what says whether it or the session it started is still open here (stillOpen).
   */
  async openNew(
    cwd: string,
    agent?: string,
    first?: string,
    oneClick = false,
    name?: string,
    source: 'claude' | 'copilot-cli' = 'claude',
    opened?: (isOpen: () => boolean) => void,
  ): Promise<'sent' | 'unsent' | 'closed'> {
    // Read before anything waits: a worker's message is for the vault set now, and by the time its process starts the
    // setting may name another one (SA-556).
    const given = first !== undefined && source === 'claude' ? { server: this.hooks.vaultServer?.inline() } : undefined;
    const tab = this.create({ ...draftSession(cwd, undefined, source), agent, ...(name ? { title: name } : {}) }, [], false);
    tab.draft = { cwd, agent, ...(oneClick ? { oneClick } : {}), ...(name ? { name } : {}) };
    opened?.(() => this.stillOpen(tab));
    await this.render(tab);
    if (first === undefined) {
      return 'unsent';
    }
    // Nobody picked Chat here in a message box for this one, so the boxes' remembered target is left as it was.
    const message = { text: first };
    tab.firstVault = given;
    try {
      if (!tab.disposed && (await this.chatSend(tab, message, undefined, undefined, false))) {
        return 'sent';
      }
    } finally {
      // With no process started, the next message's reads the setting again.
      tab.firstVault = undefined;
    }
    if (tab.disposed) {
      return 'closed';
    }
    panelPost(tab, { ...restoreMessages([message]), focus: true });
    return 'unsent';
  }

  /**
   * Opens a tab for a new Claude Code session in `cwd`, named `name`, with `text` in its message box (SA-867). As in
   * openNew's with no `first`, nothing starts until the user sends it, and it then starts as any first message does.
   */
  async openWaiting(cwd: string, name: string, text: string): Promise<void> {
    const tab = this.create({ ...draftSession(cwd), title: name }, [], false);
    tab.draft = { cwd, name, message: { text } };
    await this.render(tab);
  }

  /** Whether a new session's tab is open or, once closed, a chat or a terminal here has the session it started (SA-865). */
  private stillOpen(tab: TranscriptTab): boolean {
    if (!tab.disposed || this.chatHolds(tab.session)) {
      return true;
    }
    // Closed before it took its session (adopt): the session goes by the id its process gave.
    const session = tab.draft ? tab.draft.sessionId && this.model.find(`${sourceOf(tab.session)}:${tab.draft.sessionId}`) : tab.session;
    return !!session && (this.chatHolds(session) || !!this.hooks.terminalFor?.(session));
  }

  /**
   * A new session's tab takes the session its chat started, once its id is known and the model has it: re-keyed under
   * it, and drawn from its log from here on, like any session's tab. Until then (the log not read yet), nothing changes,
   * and the next change of the model tries again.
   */
  private adopt(tab: TranscriptTab): void {
    const id = tab.draft?.sessionId;
    const session = id && !tab.disposed ? this.model.find(`${sourceOf(tab.session)}:${id}`) : undefined;
    if (!session) {
      return;
    }
    const fork = tab.draft!.fork;
    if (fork && findForkLog(session.id, fork.from.filePath)?.holds !== 'message') {
      // The log was only begun: the copied conversation is still to come, or the process died before it did. Then the next
      // one makes the fork under a new id, and this may still be the old one, so it is the log of this id that is looked at.
      return;
    }
    const from = tabKey(tab.session);
    // A log read before its first prompt was written has only bookkeeping records, with no cwd; the folder is known.
    const cwd = tab.draft!.cwd;
    tab.draft = undefined;
    tab.adoptedFrom = from;
    if (this.pinned.get(from) === tab) {
      this.pinned.delete(from);
      this.pinned.set(tabKey(session), tab);
    }
    // An ended chat still exiting (End chat in the first reply) is filed under the stand-in's key: now it is this one's.
    for (const [chat, c] of this.closing) {
      if (c.key === from) {
        this.closing.set(chat, { ...c, key: sessionKey(session) });
      }
    }
    tab.session = session.cwd ? session : { ...session, cwd };
    // Its chat may have ended before the tab took it: the mode is the one that left the session in.
    this.followMode(tab);
    void this.render(tab);
  }

  /**
   * Fork Session (SA-737): opens a tab that shows the conversation of `session` as a fork that has not started. As in a
   * new session's tab (openNew), nothing runs and no log is written until the first message; that starts the fork, and
   * the tab takes it (adopt). Until then the tab follows the original, as Claude Code copies what is there at that
   * moment. A session with nothing to fork yet opens no tab, and says why.
   * `pick` (Fork from here, SA-739): the fork leaves the original at that point instead, and `message`, what was sent there,
   * goes in the tab's box, but for `missing` of its images. Such a tab shows what comes before the point, and only its
   * pickers follow the original.
   */
  async openFork(session: SessionInfo, pick?: { point: ForkPoint; message: ChatMessage; missing: number }): Promise<void> {
    await this.hooks.live?.refresh();
    const key = sessionKey(session);
    const from = this.model.find(key) ?? session;
    const fork = newFork(from.id, pick?.point);
    const extent = forkExtent(fork, originalNow(from.filePath, this.atWork(from)));
    if ('refused' in extent) {
      vscode.window.showInformationMessage(extent.refused);
      return;
    }
    const cwd = projectPath(from) ?? '';
    const name = forkName(from.title);
    const tab = this.create({ ...draftSession(cwd), title: name, agent: from.agent }, [], false);
    const forkTab: ForkTab = {
      from,
      fork,
      source: forkSource(fork, (id) => findForkLog(id, forkTab.from.filePath), () => originalNow(forkTab.from.filePath, this.atWork(forkTab.from))),
      ...(pick ? { message: pick.message, missing: pick.missing } : {}),
    };
    tab.draft = { cwd, name, fork: forkTab };
    applyStartMode(tab, from, this.managedTier(), this.modeRecord(tab));
    // What is picked in the original's own tab can be newer than its log.
    const open = this.tabs().find((t) => !t.run && !t.draft && sessionKey(t.session) === key);
    if (open?.chatModePicked) {
      tab.chatMode = open.chatMode;
      tab.chatFollows = open.chatFollows;
      tab.chatBeforePlan = open.chatBeforePlan;
      tab.chatModePicked = true;
    }
    tab.chatModel = open?.chatModel;
    tab.chatEffort = open?.chatEffort;
    await this.render(tab);
  }

  /**
   * Fork from here (SA-739) on the message the page knows as `uuid`: a fork's tab with the conversation before it, and the
   * message in its box. The log is read again for it, so the point, the text and the images are what is there now.
   */
  private async forkFromHere(tab: TranscriptTab, uuid: string): Promise<void> {
    if (tab.forking) {
      return;
    }
    tab.forking = true;
    const session = tab.session;
    try {
      const raw = await fs.readFile(session.filePath);
      const entries = parseTranscript(raw.toString('utf8'), { sessionId: session.id });
      fixImageRanges(raw, entries);
      const pick = forkPick(entries, uuid);
      if ('refused' in pick) {
        vscode.window.showInformationMessage(pick.refused);
        return;
      }
      const { images, missing } = await rewoundImages(session.filePath, new Map(pick.images.map((im) => [imageId(im), im])), pick.images.map(imageId));
      await this.openFork(session, { point: pick.point, message: { text: pick.text, ...(images.length ? { images } : {}) }, missing });
    } catch (err) {
      vscode.window.showErrorMessage(`The fork was not started: the session's log could not be read. ${(err as Error).message}`);
    } finally {
      tab.forking = false;
    }
  }

  /** Whether something works on a turn of the session now: a chat in this window, or a process that doesn't say it is idle. */
  private atWork(session: SessionInfo): boolean {
    return this.chatReplying(session) || this.liveElsewhere(session).some((p) => p.status !== 'idle');
  }

  /** The tab's fork has not started, and nothing is starting it. */
  private forkWaits(tab: TranscriptTab): boolean {
    const chat = tab.chat ?? tab.ending;
    return !tab.waiting && !chat?.active && !chat?.status.busy && this.forkUnmade(tab);
  }

  /** The tab is a fork's, and no fork was made yet, though a process may be about to. */
  private forkUnmade(tab: TranscriptTab): boolean {
    const fork = tab.run ? undefined : tab.draft?.fork;
    return !!fork && fork.fork.known === undefined && fork.source.look() === 'none';
  }

  /**
   * An open tab takes the model's newest reading of its session, or of the original for a fork not made yet, and the
   * mode with it (followMode). Every place that takes a newer reading does it here, so that none leaves the tab in an
   * older mode. Returns whether there was a newer one.
   */
  private takeNewest(tab: TranscriptTab): boolean {
    const before = pickerSession(tab);
    const newest = this.model.find(sessionKey(before)) ?? before;
    if (newest === before) {
      return false;
    }
    const fork = tab.draft?.fork;
    if (!fork) {
      tab.session = newest;
    } else if (this.forkUnmade(tab)) {
      fork.from = newest;
    } else {
      // The fork was made from the older reading: what the original does since is not the fork's.
      return false;
    }
    this.followMode(tab);
    return true;
  }

  /** The session whose mode the tab's chat has: a new session's or a fork's own once it is known, else the one it starts from. */
  private modeKey(tab: TranscriptTab): string {
    return tab.draft?.sessionId ? `${sourceOf(tab.session)}:${tab.draft.sessionId}` : sessionKey(pickerSession(tab));
  }

  /**
   * What a chat of this window left the tab's session in, unless the log is newer. With a used pick, the log's then.
   * While the chat still runs or ends (a fork may start then), the log is newer with a turn from elsewhere after the
   * chat's last. With only a mode it is not known which is newer: the stricter one counts.
   */
  private modeRecord(tab: TranscriptTab): ModeRecord | undefined {
    const key = this.modeKey(tab);
    const ran = this.modes.get(key);
    const log = this.model.find(key);
    if (!ran) {
      return undefined;
    }
    const logStricter = stricterMode(log?.permissionMode ?? '', cliPermissionMode(ran.mode));
    const notes = log?.modeNotes ?? 0;
    const turnElsewhere = tab.ending instanceof ClaudeChat && !tab.ending.status.busy && !!log && tab.ending.modeOlderThan(log);
    if (ran.notes === undefined ? !turnElsewhere && !(logStricter && notes > ran.since) : notes <= ran.notes) {
      return ran;
    }
    if (!ran.picked) {
      return undefined;
    }
    // A mode Chat here does not offer is never started in: the last one it does offer is, or Ask me if that lets more run.
    const last = log && lastUsedMode(log, ran.mode);
    return { mode: last?.unoffered && logStricter ? 'ask' : ran.mode, beforePlan: ran.beforePlan, ...last, picked: true, since: ran.since, notes: OVERTAKEN };
  }

  /**
   * With no mode picked and no chat in the tab, its mode is the one its session last ran in, wherever that was (SA-312,
   * SA-829). A subagent run's tab has none, and a Copilot CLI tab keeps its own. So does a fork that was made and never
   * ran, and a tab whose ended chat never ran until that has exited: what they start from says nothing about them.
   */
  private followMode(tab: TranscriptTab): void {
    if (tab.chatModePicked || tab.chat || tab.run || !isClaude(tab.session)) {
      return;
    }
    const ran = this.modeRecord(tab);
    const waits = tab.ending && !this.modes.has(this.modeKey(tab));
    if ((ran && ran.notes !== OVERTAKEN) || (!waits && !(tab.draft?.fork && !this.forkUnmade(tab)))) {
      resetMode(tab, pickerSession(tab), ran);
    }
  }

  /** The user picked `mode` in the tab, over the one its picker shows. */
  private pickMode(tab: TranscriptTab, mode: string): void {
    notePlanPick(tab, mode, shownMode(tab));
    tab.chatMode = mode;
    tab.chatModePicked = true;
    tab.chatModePickedAfter = tab.ending;
    tab.chatFollows = false;
  }

  /**
   * Keeps the mode the tab's chat has its session in, for whatever starts next (modes). A pick no process ran in is the
   * tab's only. An "Allow for this session" grant's mode counts once End chat was pressed (SA-312), but for a used pick.
   */
  private noteMode(tab: TranscriptTab, chat: ClaudeChat): void {
    const key = this.modeKey(tab);
    const ran = this.modes.get(key);
    const before = ran?.mode;
    const granted = tab.ending === chat && !ran?.picked ? chat.modeGranted : undefined;
    const mode = chat.pickPending ? chat.modeBeforePick(before) : (granted ?? chat.nextMode);
    let used = false;
    if (chat.inSession && mode) {
      const since = ran?.mode === mode && ran.notes === undefined ? ran.since : (this.model.find(key)?.modeNotes ?? 0);
      this.modes.set(key, { mode, since, beforePlan: chat.modeBeforePlan, picked: ran?.picked || chat.pickUsed });
      if ((tab.chat ?? tab.ending) === chat && !chat.pickPending && tab.chatModePickedAfter !== chat) {
        // A start has used the pick: from here on it is the session's mode like any other.
        used = !!tab.chatModePicked;
        tab.chatModePicked = false;
      }
    } else if (!chat.nextMode) {
      this.modes.delete(key);
    }
    const now = this.modes.get(key);
    if (used || now?.mode !== before || now?.notes !== ran?.notes || !!now?.picked !== !!ran?.picked) {
      this.followModes(key);
    }
  }

  /** The other tabs that start in the session's mode show it. */
  private followModes(key: string): void {
    for (const t of this.tabs()) {
      if (!t.run && !t.chat && this.modeKey(t) === key) {
        this.followMode(t);
        this.postChatState(t);
      }
    }
  }

  /**
   * A process of the chat that left the session in `ran` is gone. Once the log is read as it left it, what the log says
   * from then on is newer. Something else may have changed the mode before that: the log then names another one. Which
   * came last can't be told, so the stricter one stands.
   */
  private settleMode(key: string, ran: ModeRecord): void {
    const log = this.model.find(key);
    if (!ran.left || !log || this.modes.get(key) !== ran || ran.left.chat.active || (log.logSize ?? 0) < ran.left.size) {
      return;
    }
    const { tab, chat } = ran.left;
    ran.left = undefined;
    const mode = log.permissionMode;
    const other = mode !== undefined && stricterMode(mode, cliPermissionMode(ran.mode));
    ran.notes ??= other || chat.modeOlderThan(log) ? OVERTAKEN : (log.modeNotes ?? 0);
    if (!tab.draft) {
      this.takeNewest(tab);
    }
    this.dropLeftBehind(tab);
    this.followModes(key);
  }

  /** The chat's process has just exited: settleMode, as soon as the log is read as it is now. */
  private modeLeft(tab: TranscriptTab, chat: ClaudeChat): void {
    const key = this.modeKey(tab);
    const ran = this.modes.get(key);
    const file = this.model.find(key)?.filePath;
    if (ran) {
      ran.left = { tab, chat, size: (file && statSync(file, { throwIfNoEntry: false })?.size) || 0 };
      // Once the chat has dealt with the exit.
      queueMicrotask(() => this.settleMode(key, ran));
    }
  }

  /**
   * The chat has no process, and something else changed the session's mode since it had one, or since it was made if none
   * got as far as its `init`. The log dates no mode, so leftBehind can't tell.
   */
  private modeMovedOn(tab: TranscriptTab, chat: ClaudeChat): boolean {
    const since = chat.status.modelId === undefined ? (tab.chatMadeFrom?.modeNotes ?? 0) : this.modes.get(this.modeKey(tab))?.notes;
    return !chat.active && since !== undefined && (tab.session.modeNotes ?? 0) > since;
  }

  /** Draws a fork's tab again when the original has changed, not more often than ForkTab.readAfter allows. */
  private followOriginal(tab: TranscriptTab): void {
    if (this.forkWaits(tab) && this.takeNewest(tab)) {
      // The pickers don't wait for the pause: a message sent in it starts the fork with what they show.
      this.dropLeftBehind(tab);
      this.postChatState(tab);
    }
    const fork = tab.draft?.fork;
    if (!fork || fork.fork.point || fork.timer || tab.disposed) {
      return;
    }
    const wait = (fork.readAfter ?? 0) - Date.now();
    if (wait <= 0) {
      this.update(tab);
      return;
    }
    fork.timer = setTimeout(() => {
      fork.timer = undefined;
      if (tab.draft?.fork === fork) {
        this.update(tab);
      }
    }, wait);
    fork.timer.unref?.();
  }

  /**
   * Opens one of a Claude Code session's subagent runs, by agent id, as a read-only transcript of its own log. A run
   * whose log is gone gets a message instead. One that a fork copied is opened as the original's, where its log is and
   * where it can be sent to or stopped if it still runs.
   */
  async openSubagent(session: SessionInfo, agentId: string, keepOpen = false): Promise<void> {
    let owner = session;
    let run = isClaude(session)
      ? await findSubagentRun(session.filePath, session.id, agentId, this.model.subagentLogs)
      : sourceOf(session) === 'copilot-cli'
        ? // A Copilot CLI run's records are in the session's own log (SA-343).
          findCopilotSubagentRun(await fs.readFile(session.filePath, 'utf8').catch(() => ''), session.filePath, agentId)
        : undefined;
    const { originals, gone } = originalsOf(session, this.model.allSessions);
    for (const original of run?.file ? [] : originals) {
      run = await findSubagentRun(original.filePath, original.id, agentId, this.model.subagentLogs);
      if (run?.file) {
        owner = original;
        break;
      }
    }
    if (!run?.file) {
      vscode.window.showInformationMessage(
        gone
          ? `${COPIED_RUN_GONE} Only what this session recorded of it can be shown.`
          : "This subagent run's log is no longer on disk, so only what the session recorded of it can be shown.",
      );
      return;
    }
    await this.open(owner, [], keepOpen, run, owner === session ? undefined : session);
  }

  /** The fork a run's tab was opened from, when the run is its original's. */
  private backFrom(tab: TranscriptTab): SessionInfo | undefined {
    return tab.runBack === undefined ? undefined : this.model.find(tab.runBack);
  }

  private create(session: SessionInfo, highlight: string[], preview: boolean, run?: SubagentRun): TranscriptTab {
    const panel = vscode.window.createWebviewPanel('claudeSessions.transcript', session.title, vscode.ViewColumn.Active, {
      enableScripts: true,
      enableFindWidget: true,
      retainContextWhenHidden: true,
      localResourceRoots: [this.codiconsUri, this.mediaUri],
    });
    const tab: TranscriptTab = {
      panel,
      session,
      highlight,
      preview,
      run,
      queue: Promise.resolve(),
      chatMode: '',
      focusMovesAtOpen: this.focusMoves,
    };
    applyStartMode(tab, session, this.managedTier(), this.modeRecord(tab));
    if (preview) {
      this.preview = tab;
    } else {
      this.pinned.set(tabKey(session, run), tab);
    }
    panel.onDidDispose(() => {
      tab.disposed = true;
      // A worker's tab lets go of its settings file (SA-438), which a later cleanup may then remove.
      tab.workerSettings?.dispose();
      this.setFocused(tab, false);
      tab.watcher?.disposable.dispose();
      tab.watcher = undefined;
      tab.subWatcher?.disposable.dispose();
      tab.subWatcher = undefined;
      tab.progress = undefined;
      // Closing the tab ends its chat: stdin closed, killed if it will not exit.
      clearTimeout(tab.liveTimer);
      void this.retire(tab);
      // The session's open runs can no longer pass a message on through this tab's chat.
      if (!tab.run) {
        this.refreshRunBoxes(tab.session);
      }
      void this.diffs.closeAll(tab);
      forgetReviews(tab);
      if (this.preview === tab) {
        this.preview = undefined;
      } else if (this.pinned.get(tabKey(tab.session, tab.run)) === tab) {
        this.pinned.delete(tabKey(tab.session, tab.run));
      }
    });
    // The workbench focuses a new tab before its page has loaded, and that focus is lost: the keyboard ends up nowhere,
    // so keys meant for the page (F3, Escape) do nothing until the reader clicks into it. Once the first page has
    // loaded, a tab that is still the active one is focused again, provided nothing else took the keyboard since the
    // tab opened (focusMoves) and the page came within FOCUS_ON_LOAD_MS of being set. Clicking a terminal or the
    // sidebar does not change the active editor, so without those checks a late reveal could pull the keyboard out
    // from under someone typing there. A page the reader already clicked or typed in (`touched`) has the keyboard, or
    // a picker one of its buttons opened does, which a focus moving into the page would close. Later pages (a rebuilt
    // one, another session in the preview tab) leave focus where it is.
    let focusOnLoad = true;
    panel.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.command === 'pageLoaded') {
        const sinceSet = tab.pageSetAt === undefined ? undefined : Date.now() - tab.pageSetAt;
        const inTime = sinceSet !== undefined && sinceSet <= FOCUS_ON_LOAD_MS;
        const movedSince = this.focusMoves - tab.focusMovesAtOpen;
        const touched = msg.touched === true;
        const refocus = focusOnLoad && panel.active && movedSince === 0 && inTime && !touched;
        if (refocus) {
          panel.reveal(panel.viewColumn, false);
        }
        // An e2e scenario that waits for a new tab to take the keyboard names which check said no (SA-274).
        e2eRecord({ event: 'focus-on-load', session: tab.session.id, first: focusOnLoad, active: panel.active, windowFocused: vscode.window.state.focused, focusMovesSinceOpen: movedSince, sinceSetMs: sinceSet ?? null, touched, refocused: refocus });
        focusOnLoad = false;
        // A run's messages given back unsent that its page has not yet said it has (SA-279): one posted while this page
        // was still loading was lost, and a page drawn before it was given back does not have it. The page takes each
        // once, by its number.
        for (const back of tab.run ? tab.runUnsent ?? [] : []) {
          panelPost(tab, { type: 'runMessageUnsent', ...back });
        }
        // The message a fork was asked for at (SA-739), or one a new session opened with (openWaiting). The page keeps
        // what is in its box from then on.
        const waiting = tab.draft?.fork ?? tab.draft;
        if (waiting?.message) {
          panelPost(tab, { ...restoreMessages([waiting.message]), focus: true });
          waiting.message = undefined;
        }
        // The message box's editor context chip (SA-345): a page drawn anew starts without it.
        this.postEditorContext(tab);
        return;
      }
      if (msg?.command === 'zoom') {
        // Ctrl+wheel in the page: one step, for every transcript tab (subagent runs too).
        if (msg.step === 1 || msg.step === -1) {
          this.zoomBy(msg.step);
        }
        return;
      }
      if (msg?.command === 'pageFocus') {
        this.setFocused(tab, msg.focused === true);
        return;
      }
      if (msg?.command === 'mentionFiles') {
        // The `@` menu's list (SA-124, SA-318): the session's folder, listed when the page asks, never per keystroke.
        if (!tab.run && canChatHere(tab.session)) {
          const list = await listMentionFiles(projectPath(tab.session));
          if (!tab.disposed) {
            panelPost(tab, { type: 'mentionFiles', ...list });
          }
        }
        return;
      }
      if (msg?.command === 'slashCommands') {
        // `/` typed: this folder's own list from a short probe, when the menu is another folder's (SA-187) or this
        // folder's stored one has not been checked in this window (SA-193).
        await this.probeCommands(tab, msg.provisional === true);
        return;
      }
      if (msg?.command === 'loadImages') {
        // Thumbnails that came into view. Read from the log the page was drawn from, by the ids drawn, never by a path.
        const shown = tab.images;
        const images = shown ? await loadPromptImages(shown.file, shown.byId, msg.ids) : [];
        if (!tab.disposed && images.length) {
          panelPost(tab, { type: 'images', images });
        }
        return;
      }
      if (msg?.command === 'runMessage') {
        // A run's own message box: passed on to the subagent through the session's chat.
        if (tab.run) {
          await this.runMessage(tab, msg.text);
        }
        return;
      }
      if (msg?.command === 'stopSubagent') {
        // A running subagent's Stop: on its card, its Session details row, its Live notice row, or its own run's view.
        if (typeof msg.arg === 'string') {
          await this.stopSubagent(tab, msg.arg);
        }
        return;
      }
      if (msg?.command === 'stopShell') {
        // A running background shell's Stop, on its Live notice row (SA-294).
        if (typeof msg.arg === 'string') {
          await this.stopShell(tab, msg.arg);
        }
        return;
      }
      if (msg?.command === 'runUnsentTaken') {
        // The run's page has a message given back unsent: it need not be drawn into the page again.
        tab.runUnsent = tab.runUnsent?.filter((u) => u.seq !== msg.seq);
        return;
      }
      if (tab.run && SESSION_ACTIONS.has(msg?.command)) {
        // A subagent run is not a session: nothing resumes, continues, sends to or renames it.
        return;
      }
      if (tab.draft && DRAFT_IGNORED.has(msg?.command) && !(tab.draft.fork && msg.command === 'openSubagent')) {
        // A new session not started yet has no id, log or terminal to act on; its page offers none of these.
        return;
      }
      if (tab.run && (msg?.command === 'copyId' || msg?.command === 'openRawFile')) {
        if (msg.command === 'copyId') {
          await vscode.env.clipboard.writeText(tab.run.agentId ?? '');
          vscode.window.setStatusBarMessage('Copied the agent ID', 2000);
        } else if (tab.run.file) {
          vscode.commands.executeCommand('vscode.open', vscode.Uri.file(tab.run.file));
        }
        return;
      }
      switch (msg?.command) {
        case 'openSubagent':
          if (typeof msg.arg === 'string') {
            await this.openSubagent(this.backFrom(tab) ?? pickerSession(tab), msg.arg);
          }
          break;
        case 'openVaultItem':
          this.openVaultItem(tab, msg.arg);
          break;
        case 'openForkOrigin':
          await this.openForkLink(tab, this.forksFor(tab)?.from?.key);
          break;
        case 'openFork':
          await this.openForkLink(tab, typeof msg.arg === 'string' ? msg.arg : undefined);
          break;
        case 'openVaultHref': {
          // Only the first item's HANDOFF is drawn, so a link is that item's.
          const key = tab.vaultDrawn?.keys[0];
          if (key && typeof msg.arg === 'string') {
            await this.hooks.vaultLinks?.openHref(key, msg.arg);
          }
          break;
        }
        case 'pickVaultItem':
          void vscode.commands.executeCommand(SESSION_VAULT_ITEM_COMMAND, tab.session, 'pick');
          break;
        case 'openParent':
          if (tab.run) {
            await this.open(this.backFrom(tab) ?? tab.session);
          }
          break;
        case 'keepWarmMenu':
          if (isClaude(tab.session)) {
            await this.keepWarmMenu(tab.session);
          }
          break;
        case 'keepWarmStop':
          this.stopKeepWarm(tab.session);
          break;
        case 'resume':
        case 'continueInNewSession':
        case 'continueInNewSessionWithModel':
        case 'openInClaudeCode': {
          // Each resolves to true once the session has opened elsewhere, which then takes this tab's place. The ⌄ menu
          // is told it was opened here, where it also offers keep-warm.
          const from = msg.command === 'continueInNewSessionWithModel' ? ['transcript'] : [];
          const opened = await vscode.commands.executeCommand<boolean>(`claudeSessions.${msg.command}`, tab.session, ...from);
          if (opened === true && vscode.workspace.getConfiguration('claudeSessions').get<boolean>('closeTranscriptOnResume', true)) {
            panel.dispose();
          }
          break;
        }
        case 'send': {
          // The message box: the extension routes it, and this tab closes once it has gone, like Resume.
          const sent = await vscode.commands.executeCommand<boolean>(
            'claudeSessions.sendMessage',
            tab.session,
            msg.text,
            msg.target,
            msg.mode,
            msg.pickModel === true,
          );
          if (sent === true && vscode.workspace.getConfiguration('claudeSessions').get<boolean>('closeTranscriptOnResume', true)) {
            panel.dispose();
          } else {
            panel.webview.postMessage({ type: sent === true ? 'sent' : 'sendFailed' });
          }
          break;
        }
        case 'chatSend': {
          // An e2e scenario whose first message never starts the stand-in can tell from these where the send stopped
          // (SA-293): here, waiting for an ended chat (chat-send-closed), in the checks (may-start-chat), or after.
          e2eRecord({ event: 'chat-send', session: tab.session.id, chars: typeof msg.text === 'string' ? msg.text.length : null, chat: !!tab.chat, active: !!tab.chat?.active });
          // `/clear` would move the chat to a new session this tab does not show (doc section 13): it stays in the box,
          // and the tab says why and offers Continue in new session.
          if (isClaude(tab.session) && typeof msg.text === 'string' && isClearCommand(msg.text)) {
            tab.notice = tab.draft ? (tab.draft.fork ? FORK_CLEAR_NOTICE : DRAFT_CLEAR_NOTICE) : CLEAR_NOTICE;
            this.postChat(tab);
            panel.webview.postMessage({ type: 'sendFailed' });
            break;
          }
          // `/rewind` as a turn only gets "isn't available in this environment" back (SA-330): it stays in the box, and
          // the tab points at the Rewind button on a prompt.
          if (isClaude(tab.session) && typeof msg.text === 'string' && isRewindCommand(msg.text)) {
            tab.notice = tab.draft?.fork ? FORK_REWIND_NOTICE : REWIND_COMMAND_NOTICE;
            this.postChat(tab);
            panel.webview.postMessage({ type: 'sendFailed' });
            break;
          }
          // `/rc` or `/remote-control` is the Remote Control button typed: Claude Code refuses it as a turn in `-p` mode.
          const rc = isClaude(tab.session) && typeof msg.text === 'string' && !msg.images?.length ? remoteCommand(msg.text) : undefined;
          if (rc) {
            // Taken (the box empties) as soon as it is not refused outright, so an ended chat still finishing, or a
            // Chat Anyway prompt, shows it as turning on and leaves the box free. Refused at once (messages are
            // waiting, or the session is open in a terminal), the command stays in the box; refused later (Chat
            // Anyway not chosen, a terminal opened meanwhile), it comes back only to an empty box.
            let answered = false;
            const accepted = () => {
              if (!answered) {
                answered = true;
                panel.webview.postMessage({ type: 'sent' });
              }
            };
            const done = await this.chatRemote(tab, rc === 'on', accepted, msg.text.trim());
            if (done) {
              accepted();
            } else if (!answered) {
              panel.webview.postMessage({ type: 'sendFailed' });
            }
            break;
          }
          // "Chat here": the tab stays open whatever closeTranscriptOnResume says; the reply streams in below. A message
          // that has to wait for an ended chat is taken (the box empties) before the wait, and only once.
          let answered = false;
          const accepted = () => {
            if (!answered) {
              answered = true;
              panel.webview.postMessage({ type: 'sent' });
            }
          };
          const text = typeof msg.text === 'string' ? msg.text : '';
          const images = chatImages(msg.images);
          if (typeof images === 'string') {
            logChat(`${tab.session.id.slice(0, 8)} Images refused: ${images}`);
          }
          // A mode the page showed from before its last pick the tab has handled is stale, and is no pick (SA-257): the
          // turn runs in the picked mode.
          const stale = typeof msg.modeSeq === 'number' && msg.modeSeq < (tab.chatModeSeq ?? 0);
          // The editor context its chip showed (SA-345), by number; none when the chip was dismissed or not shown.
          const context = this.sentContext(tab, msg.context, text);
          const message: ChatMessage = { text, ...(typeof images !== 'string' && images.length ? { images } : {}), ...(context ? { context: context.blocks, contextLabel: context.label } : {}) };
          const ok =
            typeof images !== 'string' &&
            (!!text.trim() || images.length > 0) &&
            (await this.chatSend(tab, message, stale ? undefined : msg.permissionMode, accepted));
          e2eRecord({ event: 'chat-send-done', session: tab.session.id, ok: !!ok, answered });
          if (ok) {
            accepted();
          } else if (!answered) {
            panel.webview.postMessage({ type: 'sendFailed' });
          }
          break;
        }
        case 'chatStop':
          (tab.chat ?? tab.ending)?.interrupt();
          break;
        case 'chatQueued': {
          if (msg.action === 'send') {
            // Send now on a queued bubble (SA-136, Claude Code only): written to the running turn at once. One sent
            // meanwhile, or a chat that no longer offers it, is drawn again.
            if (!(typeof msg.id === 'number' && tab.chat?.sendNow?.(msg.id))) {
              this.postChat(tab);
            }
            break;
          }
          // Edit or Remove on a queued bubble (SA-117): that one message leaves the queue and the running turn carries
          // on. Edit puts it back in the message box, images and all. One sent meanwhile is not taken: drawn again.
          // A message for a subagent goes back to its run's view instead (onRelayUnsent), never into this box.
          const taken = typeof msg.id === 'number' ? tab.chat?.takeQueued(msg.id, msg.action === 'edit' ? 'edit' : 'remove') : undefined;
          if (taken && msg.action === 'edit' && !taken.relay) {
            panelPost(tab, { ...restoreMessages([taken]), focus: true });
          } else if (!taken) {
            this.postChat(tab);
          }
          break;
        }
        case 'chatMode': {
          const mode = chatModeFor(tab.session, msg.mode);
          // The pick's number goes back with the next state, also for a refused mode, so the page's picker lets go of it.
          const seq = typeof msg.seq === 'number' && Number.isFinite(msg.seq) ? msg.seq : undefined;
          if (seq !== undefined) tab.chatModeSeq = seq;
          if (mode) {
            this.pickMode(tab, mode);
            tab.chat?.setMode(mode);
          }
          if (mode || seq !== undefined) this.postChat(tab);
          break;
        }
        case 'chatModel':
          // The model picker: the next turn runs on it, in this chat and any the tab starts later.
          if (isCopilotTab(tab)) {
            pickCopilotModel(tab, msg.model);
          } else if (isClaude(tab.session) && isChatModel(msg.model)) {
            tab.chatModel = msg.model;
            tab.chat?.setModel?.(msg.model);
          } else if (isClaude(tab.session) && msg.model === '' && !tab.chat) {
            // Default, over the model the session last ran on (SA-312): the next chat starts with no --model. The tab's
            // chat has no way back to that, so while it has one it is not taken.
            tab.chatModel = '';
          }
          this.postChat(tab);
          break;
        case 'chatModelOther': {
          // SA-355, Copilot CLI only: Other model… in the picker. A model id typed in a box, for a model the list from
          // `copilot help config` lacks (newer than this Copilot CLI version, say). It opens on the tab's pick, selected,
          // so typing replaces it. Escape, or Enter on an empty box, changes nothing. An id taken goes the way of one
          // picked from the list, refusal by Copilot CLI included, and stays offered in this tab's list.
          if (!isCopilotTab(tab)) {
            break;
          }
          const current = chatModelFlag(tab) ?? '';
          const typed = await vscode.window.showInputBox({
            title: 'Model for this Copilot CLI tab',
            prompt: 'A model id, as for copilot --model. It applies from your next message.',
            placeHolder: 'A model id, such as gpt-6.2',
            value: current,
            valueSelection: [0, current.length],
            validateInput: (text) => copilotModelInputError(text),
          });
          const id = typed?.trim();
          if (!id || tab.disposed) {
            break;
          }
          // validateInput only guards the box: the id is checked again before it is taken.
          if (pickCopilotModel(tab, id) && !(tab.chatModelsTyped ??= []).includes(id)) {
            tab.chatModelsTyped.push(id);
          }
          this.postChat(tab);
          break;
        }
        case 'chatEffort':
          // The effort picker: '' is Default, kept as a pick so it wins over the level the session last ran at (SA-312).
          // The next turn runs at it, here and in later chats. A Copilot CLI tab takes Copilot's levels (SA-338).
          if (
            (isClaude(tab.session) && (msg.effort === '' || isChatEffort(msg.effort))) ||
            (isCopilotTab(tab) && (msg.effort === '' || isCopilotEffort(msg.effort)))
          ) {
            tab.chatEffort = msg.effort;
            tab.chat?.setEffort?.(tab.chatEffort || undefined);
          }
          this.postChat(tab);
          break;
        case 'chatEnd':
          await this.endTabChat(tab);
          break;
        case 'chatRemote':
          await this.chatRemote(tab, msg.on === true);
          break;
        case 'showTerminal': {
          // Show Terminal on the notice that a terminal has the session. Closed since: the notice says so instead.
          const terminal = this.hooks.terminalFor?.(tab.session);
          const out = this.terminalOut.get(sessionKey(tab.session));
          if (out && out.terminal.exitStatus !== undefined) {
            // The terminal Continue in terminal opened has ended, and nothing said so yet: the session is back here.
            this.terminalEnded(out.terminal);
          } else if (out) {
            out.terminal.show();
          } else if (terminal) {
            terminal.show();
          } else if (tab.notice === REMOTE_TERMINAL_NOTICE) {
            tab.notice = REMOTE_TERMINAL_CLOSED_NOTICE;
            this.postChat(tab);
          }
          break;
        }
        case 'chatToTerminal':
          // The ⌃ menu's Continue in terminal (SA-218). The box keeps what it holds: nothing is sent.
          await this.continueInTerminal(tab);
          break;
        case 'backToChat':
          // The notice's Back to chat here (SA-218).
          await this.backToChat(tab);
          break;
        case 'chatRewind':
          // Rewind on a prompt (SA-324): the prompt's uuid, the latest prompt the page shows, the prompt's text, and its
          // images' thumbnail ids (SA-330), and whether it was taken into a running turn (SA-408), with the prompt that
          // started that turn (SA-418).
          if (typeof msg.uuid === 'string' && msg.uuid) {
            const turnPrompt = typeof msg.turnPrompt === 'string' && msg.turnPrompt ? msg.turnPrompt : undefined;
            const midTurn = msg.midTurn === true ? { uuid: turnPrompt, text: typeof msg.turnPromptText === 'string' ? msg.turnPromptText : '' } : undefined;
            await this.chatRewind(tab, msg.uuid, typeof msg.seen === 'string' && msg.seen ? msg.seen : undefined, typeof msg.prompt === 'string' ? msg.prompt : '', msg.images, midTurn);
          }
          break;
        case 'forkFromHere':
          // Fork from here on a prompt (SA-739), by the id its Rewind button names.
          if (isClaude(tab.session) && typeof msg.uuid === 'string' && msg.uuid) {
            await this.forkFromHere(tab, msg.uuid);
          }
          break;
        case 'checkLimits':
          if (!tab.run && isClaude(tab.session)) {
            await this.checkLimits();
          }
          break;
        case 'openSpendLimitSetting':
          // The API spend line's "Set a monthly limit": the Settings editor, on that one setting.
          await vscode.commands.executeCommand('workbench.action.openSettings', 'claudeSessions.apiSpendLimitUsd');
          break;
        case 'chatPermission':
          // Allow, Allow for this session, Always allow, or Deny on a permission card, or a plan card's approve choice
          // (SA-186). An answer to a card that is no longer the open one changes nothing.
          if (
            typeof msg.requestId === 'string' &&
            !(tab.chat ?? tab.ending)?.answer(
              msg.requestId,
              msg.allow === true,
              msg.project === true ? 'project' : msg.session === true ? 'session' : 'once',
              isPlanApproveMode(msg.planMode) ? msg.planMode : undefined,
            )
          ) {
            this.postChat(tab);
          }
          break;
        case 'chatAnswer': {
          // Send answers on a question card (AskUserQuestion). Answers that do not fit the card, or a card that is no
          // longer the open one, change nothing; the card is drawn again so its buttons come back.
          const chat = tab.chat ?? tab.ending;
          if (typeof msg.requestId === 'string' && !chat?.answerQuestions?.(msg.requestId, msg.picks)) {
            this.postChat(tab);
          }
          break;
        }
        case 'chatDenyNote': {
          // Deny with note on a permission card (SA-118): Claude gets the note with the deny. A card that is no longer
          // the open one changes nothing; it is drawn again so its buttons come back.
          const chat = tab.chat ?? tab.ending;
          if (typeof msg.requestId === 'string' && !chat?.denyWithNote?.(msg.requestId, msg.note)) {
            this.postChat(tab);
          }
          break;
        }
        case 'chatDiff':
          await this.cardDiff(tab, msg.requestId, msg.action);
          break;
        case 'copyId':
        case 'openRawFile':
        case 'openPr':
          vscode.commands.executeCommand(`claudeSessions.${msg.command}`, tab.session);
          break;
        case 'rename':
          if (await vscode.commands.executeCommand<boolean>('claudeSessions.rename', tab.session)) {
            this.takeNewest(tab);
            this.render(tab);
          }
          break;
        case 'openFile':
          if (typeof msg.arg === 'string') {
            openSessionFile(tab.session, msg.arg);
          }
          break;
        case 'openSubagentFile': {
          const file = tab.insights?.bySubagents?.files.find((f) => f.path === msg.arg);
          if (file) {
            await openSubagentFile(tab.session, file);
          }
          break;
        }
        case 'showCommit':
        case 'showCommitMessage':
          if (typeof msg.arg === 'string' && /^[0-9a-f]{7,40}$/.test(msg.arg)) {
            await (msg.command === 'showCommit' ? openCommitChanges : showCommitMessage)(tab.session, msg.arg);
          }
          break;
        case 'openUrl':
          if (typeof msg.arg === 'string' && /^https?:\/\//.test(msg.arg)) {
            vscode.env.openExternal(vscode.Uri.parse(msg.arg));
          }
          break;
        case 'openEditDiff':
          if (typeof msg.arg === 'string') {
            await openEditDiff(tab, msg.arg);
          }
          break;
        case 'reviewChanges':
          await reviewAllChanges(tab);
          break;
        case 'compareFile':
        case 'showEdits': {
          const file = tab.insights?.changed.find((f) => f.path === msg.arg);
          if (file) {
            if (msg.command === 'showEdits' || !(await compareWithBeforeSession(tab.session, file.path))) {
              await showSessionEdits(tab, file);
            }
          }
          break;
        }
        case 'searchSidebar':
          if (typeof msg.arg === 'string') {
            vscode.commands.executeCommand('claudeSessions.searchFor', msg.arg);
          }
          break;
        case 'copyText':
          if (typeof msg.text === 'string') {
            await vscode.env.clipboard.writeText(msg.text);
            vscode.window.setStatusBarMessage('Copied to clipboard', 2000);
          }
          break;
        case 'refresh':
          // Re-read the log first so the stats are current too.
          await this.model.reload();
          this.takeNewest(tab);
          this.render(tab);
          break;
        case 'pinHeader':
          // Every tab follows the setting (applyPinHeader); this one has already changed itself.
          await vscode.workspace.getConfiguration('claudeSessions').update('pinTranscriptHeader', msg.on === true, vscode.ConfigurationTarget.Global);
          break;
        case 'sideWidth':
          // Session details dragged wider or narrower, once the drag ends. Every tab follows the setting
          // (applySideWidth); this one is at that width already.
          if (typeof msg.value === 'number') {
            await writeSideWidth(clampSideWidth(msg.value));
          }
          break;
        case 'keepOpen':
          if (tab.preview) {
            this.promote(tab);
            this.render(tab);
          }
          break;
      }
    });
    return tab;
  }

  /** Turns the preview tab into a regular tab; the next transcript opened gets a new preview tab. */
  private promote(tab: TranscriptTab): void {
    if (this.preview === tab) {
      this.preview = undefined;
    }
    tab.preview = false;
    this.pinned.set(tabKey(tab.session, tab.run), tab);
  }

  // ---------- Chat here ----------

  /**
   * Sends a message to the session's chat process, starting it on the first message. Before a start, refuses when the
   * session is open in a terminal this extension started, and asks when something else wrote its log moments ago: two
   * writers fork the log (doc section 8). False when refused, so the message stays in the box.
   *
   * While a chat with the session is still ending (End chat during a reply), the message waits for its process to exit
   * and then starts a new chat. It is `accepted` at once and shown as waiting meanwhile; if the start is then refused,
   * it goes back to the box. A tab closed meanwhile sends nothing. `remember` false leaves the message boxes'
   * remembered target alone (a message the extension sends, not one typed in the box).
   */
  private async chatSend(
    tab: TranscriptTab,
    message: ChatMessage,
    mode: unknown,
    accepted: () => void = () => undefined,
    remember = true,
  ): Promise<boolean> {
    const session = tab.session;
    // Images go only to Claude Code: the page refuses them for any other session, so this is a second check.
    if (tab.run || !canChatHere(session) || (message.images?.length && !isClaude(session))) {
      return false;
    }
    if (tab.rewinding) {
      // A message now would land on the branch the rewind is about to leave (SA-324): it stays in the box.
      tab.notice = REWIND_SEND_NOTICE;
      this.postChat(tab);
      return false;
    }
    this.clearNotice(tab);
    // The page sends the mode its picker shows. While a chat runs that can be a mode Claude Code switched to by itself
    // (an "Allow for this session" grant, a plan approved), which is not the user's pick. So only a mode other than the
    // one shown is a new pick.
    const sent = chatModeFor(session, mode);
    const picked = !!sent && sent !== shownMode(tab);
    if (picked) {
      this.pickMode(tab, sent);
    }
    if (!tab.chat?.active) {
      // Before anything waits: no other session takes the tab over, so the checks and the start are for this one (SA-619).
      this.keepTab(tab);
    }
    // In a worker's worktree git is asked first (SA-604), so nothing new waits between the checks below and the start.
    const asked = tab.chat?.active || tab.waiting ? undefined : this.askRepoFirst(tab);
    if (asked) {
      await asked;
      if (tab.disposed) {
        return false;
      }
      if (tab.rewinding) {
        tab.notice = REWIND_SEND_NOTICE;
        this.postChat(tab);
        return false;
      }
    }
    if (tab.waiting) {
      // Already waiting for an ended chat: this one goes after the others, with the new chat.
      tab.waiting.push(message);
      accepted();
      this.postChat(tab);
      return true;
    }
    // Messages sent while this one waits join it here.
    const texts = [message];
    // Remote Control asked for while the ended chat finishes, before this message: the chat this starts takes it.
    let remote = false;
    if (!tab.chat?.active) {
      // A chat with this session that is still shutting down (End chat a moment ago) exits before a new one starts.
      const key = sessionKey(session);
      const waits = [...this.closing.values()].some((c) => c.key === key);
      if (waits) {
        tab.waiting = texts;
        accepted();
        this.postChat(tab);
      }
      const closing = Date.now();
      await this.closed(key);
      e2eRecord({ event: 'chat-send-closed', session: session.id, waited: waits, ms: Date.now() - closing });
      // A waiting message can be taken back meanwhile (the session was let go of elsewhere): it is in the box again.
      let ok: boolean;
      do {
        ok = (!waits || tab.waiting === texts) && !tab.disposed && (await this.mayStartChat(tab));
      } while (ok && this.hooks.terminalFor?.(tab.session));
      if (waits && tab.waiting === texts) {
        tab.waiting = undefined;
        // What a notice said about the wait no longer holds.
        this.clearNotice(tab);
        // chatRemote left a pending start to this message (or has not looked yet, and now finds it taken).
        remote = !!tab.remoteStarting;
        tab.remoteStarting = undefined;
        if (!ok && !tab.disposed) {
          this.postChat(tab);
          panelPost(tab, restoreMessages(texts));
        }
      }
      if (!ok) {
        return false;
      }
    }
    if (tab.disposed) {
      return false;
    }
    const chat = this.tabChat(tab);
    if (picked) {
      chat.setMode(tab.chatMode);
    }
    if (remember) {
      this.hooks.rememberTarget?.(sourceOf(session), 'here');
    }
    for (const t of texts) {
      chat.send(t.text, t.images, t.context && t.contextLabel ? { blocks: t.context, label: t.contextLabel } : undefined);
    }
    if (remote) {
      chat.setRemoteControl?.(true);
      this.postChat(tab);
    }
    return true;
  }

  /** The tab's chat, made now if it has none. A chat keeps its tab, so a preview tab becomes a tab of its own. */
  private tabChat(tab: TranscriptTab): SessionChat {
    const session = tab.session;
    if (!tab.chat) {
      let made: SessionChat | undefined;
      const common = {
        sessionId: session.id,
        onChange: () => {
          // A model Claude Code refused is put back in the chat: the tab's next chat must not start on it either.
          if (tab.chat instanceof ClaudeChat && tab.chatModel) {
            tab.chatModel = tab.chat.chosenModel;
          }
          const changed = made ?? tab.chat;
          if (changed) {
            if (changed instanceof ClaudeChat) {
              this.noteMode(tab, changed);
            }
            this.notifyAttention(changed, tab);
          }
          this.scheduleLive(tab);
          // Its process starting or exiting decides whether the session's open runs can be sent a message (SA-279).
          this.refreshRunBoxes(tab.session);
          // Ended and finishing its reply, it may be shown by another tab of the session too (showEnding).
          for (const t of this.tabs()) {
            if (t !== tab && made && t.ending === made) {
              this.scheduleLive(t);
            }
          }
        },
        // After the page has heard "sent" (which empties the box) for the message that started this.
        onUnsent: (texts: string[], images?: ChatImage[]) => setTimeout(() => panelPost(tab, restoreMessage(texts, images)), 0),
        // A message for a subagent that was not sent goes back to that run's own view (SA-279), after its "sent".
        onRelayUnsent: (relays: RelayUnsent[]) => setTimeout(() => this.relayUnsent(tab.session, relays), 0),
        log: (line: string) => logChat(`${session.id.slice(0, 8)} ${line}`),
      };
      if (tab.chatFollows) {
        // Read again as the chat starts. If they give another mode now, the stricter one is shown, and then started in.
        const shown = tab.chatMode;
        tab.chatDefaults = readDefaults(session, this.managedTier());
        if (settingsShownMode(tab.chatDefaults) !== shown) {
          tab.chatFollows = false;
          tab.chatMode = shownStartMode(shown, tab.chatDefaults?.mode?.value ?? 'default');
          this.postChatState(tab);
        }
      }
      const mode = tab.chatMode;
      tab.chatMadeFrom = pickerSession(tab);
      // With nothing picked, the model and level the session last ran on (SA-312), as the pickers show them.
      const probed: Probed = (m) => this.defaultsProber.answer(m);
      const effortSeed = seedEffort(tab, shownDefaults(tab, probed));
      // SA-371: how far the tab's copy of the log went when the chat's current turn started (none before its first).
      let turn: { seen?: number } | undefined;
      // SA-430: the agent vault server the running process was started with, if any, and the status its init reported.
      // A new session has no id until its first init, which comes before onSessionId, so both wait for it there.
      let vaultStart: Omit<VaultServerRecord, 'status'> | undefined;
      let vaultStatus: string | undefined;
      const chatSessionId = () => (tab.draft ? tab.draft.sessionId : session.id);
      tab.chat =
        sourceOf(session) === 'copilot-cli'
          ? new CopilotChat({
              ...common,
              // A new session's tab starts one (no --resume), or resumes the one its earlier chat started (SA-336).
              sessionId: tab.draft ? tab.draft.sessionId : session.id,
              onSessionId: (id) => {
                if (vaultStart) {
                  this.hooks.vaultServer?.record(id, { ...vaultStart, status: vaultStatus });
                }
                if (tab.draft && !tab.draft.sessionId) {
                  tab.draft.sessionId = id;
                  // Its log is on disk by now: the model reads it, and the tab takes it (adopt).
                  void this.model.reload();
                }
              },
              // SA-431: the runtime and each process per message get the agent vault server, as Claude's do (SA-430).
              startWith: (shell) => {
                const file = this.hooks.vaultServer?.fileNow?.();
                vaultStart = undefined;
                vaultStatus = undefined;
                if (!file) {
                  return { args: [] };
                }
                // Through cmd.exe the path is one argument only in double quotes, and only if cmd.exe acts on nothing in it.
                const unsafe = shell ? unsafeShellPath(file.path) : undefined;
                if (unsafe !== undefined) {
                  this.hooks.vaultServer?.unsafePath?.(file.path, unsafe);
                  return { args: [] };
                }
                vaultStart = file.record;
                const id = chatSessionId();
                if (id) {
                  this.hooks.vaultServer?.record(id, { ...file.record, status: undefined });
                }
                return { args: copilotMcpConfigArgs(file.path, { quoted: shell }), env: this.hooks.vaultServer?.copilotEnv?.(file) };
              },
              onMcpStatus: (ev) => {
                const status = copilotAgentVaultStatus(ev);
                if (!vaultStart || !status) {
                  return;
                }
                vaultStatus = status;
                const id = chatSessionId();
                if (id) {
                  this.hooks.vaultServer?.record(id, { status });
                }
              },
              mode: isCopilotMode(mode) ? mode : DEFAULT_COPILOT_MODE,
              onNoAssisted: () => {
                // The tab's next chat must not start on it either.
                if (tab.chatMode === 'assisted') {
                  tab.chatMode = DEFAULT_COPILOT_MODE;
                }
              },
              // SA-334: the model picked in the tab, else the one the session was last set to; none is Default.
              model: chatModelFlag(tab),
              // SA-338: the level picked in the tab; never seeded from the log, so none is Default.
              effort: chatEffortFlag(tab, undefined),
              onEffortRefused: (refused) => {
                // The tab's next chat must not start on it either, unless another level was picked meanwhile.
                if (tab.chatEffort === refused) {
                  tab.chatEffort = '';
                }
              },
              // SA-368: a refusal never sends the chat back to a model the log already saw refused.
              refusedModels: session.refusedModels,
              // SA-371: refused models and Auto, as this tab's last chat left them, unless the log has changed since.
              autoOnlyState: tabAutoOnly(tab).state,
              // Tied to the log as it was when the turn started, not when the chat speaks: a turn that ran elsewhere
              // and reached a reload while this chat's process was still closing then still counts as newer.
              onTurnStart: () => {
                turn = { seen: tab.session.lastTime };
              },
              onAutoOnly: (state, on) => {
                tab.chatAutoOnly = { state, on, seen: turn ? turn.seen : tab.session.lastTime };
              },
              onModelRefused: (refused, now) => {
                // The tab's next chat must not start on it either: the pick is the chat's own again.
                tab.chatModel = now ?? '';
                tab.chatModelRefused = refused;
                // A typed id the account does not have is not offered again (SA-355).
                tab.chatModelsTyped = tab.chatModelsTyped?.filter((m) => m !== refused);
              },
              // SA-339: the skills the turn loaded are the folder's `/` menu from now on.
              onSkillsLoaded: (data) => {
                const folder = commandsFolder(tab.session);
                if (folder) {
                  void this.copilotSkills.loaded(folder, data);
                }
              },
              // SA-691: a tab closed meanwhile asks nothing, and its message runs as in a folder that is not trusted.
              askTrust: (folder) => (tab.disposed ? Promise.resolve(undefined) : this.copilotTrust.ask(folder)),
              onRemembered: (folder) => this.copilotTrust.remembered(folder),
              onFolderTrust: (_folder, trusted, skillFolders) => {
                const folder = commandsFolder(tab.session);
                if (folder) {
                  this.copilotSkills.setTrusted(folder, trusted, skillFolders);
                }
              },
              launch: () => copilotLaunch(tab.session),
              spawn: spawnCopilot,
              killTrees: (pids) => killCommandTrees(pids),
              onLeft: (text) => this.chatLeft(tab.session, text),
              // SA-395: one long-lived runtime process for the tab, or a process per message where it cannot be used.
              runtime: true,
            })
          : new ClaudeChat({
              ...common,
              // A new session's tab starts one (no --resume), or resumes the one its earlier chat started. A fork's
              // asks each time whether the fork is there.
              sessionId: tab.draft ? (tab.draft.fork ? undefined : tab.draft.sessionId) : session.id,
              fork: tab.draft?.fork?.source,
              onSessionId: (id) => {
                if (vaultStart) {
                  this.hooks.vaultServer?.record(id, { ...vaultStart, status: vaultStatus });
                }
                if (tab.draft && (tab.draft.fork || !tab.draft.sessionId)) {
                  tab.draft.sessionId = id;
                  // Its log is on disk by now (doc section 15): the model reads it, and the tab takes it (adopt).
                  void this.model.reload();
                }
              },
              // Each process gets the agent vault server again, built from the settings as they are now (SA-430), but for
              // the first of a tab opened with a message, which has them from then (openNew).
              startArgs: () => {
                const inline = tab.firstVault ? tab.firstVault.server : this.hooks.vaultServer?.inline();
                tab.firstVault = undefined;
                vaultStart = inline?.record;
                vaultStatus = undefined;
                const id = chatSessionId();
                if (inline && id) {
                  this.hooks.vaultServer?.record(id, { ...inline.record, status: undefined });
                }
                // In a worker's worktree: its repo's settings, written again for each process, as a file's path (SA-604).
                if (!tab.disposed) {
                  tab.workerSettings ??= this.hooks.workerSettings?.handle(() => projectPath(tab.session), { terminal: false });
                }
                return [...(inline ? mcpConfigArgs(inline.json) : []), ...(tab.workerSettings?.args() ?? [])];
              },
              // Whether Claude Code took them (SA-622).
              onSettings: (response, file, running) => tab.workerSettings?.refused(response, file, running),
              onInit: (init) => {
                if (!vaultStart || !init.agentVault) {
                  return;
                }
                vaultStatus = init.agentVault;
                const id = chatSessionId();
                if (id) {
                  this.hooks.vaultServer?.record(id, { status: init.agentVault });
                }
              },
              mode: isPermissionMode(mode) ? mode : 'ask',
              // Following Claude Code's settings: no --permission-mode until a mode is picked (SA-86).
              settingsMode: tab.chatFollows && isClaude(session) ? (tab.chatDefaults?.mode?.value ?? 'default') : undefined,
              settingsNow: () => readDefaults(session, this.managedTier())?.mode?.value ?? 'default',
              onShownMode: () => this.postChatState(tab),
              onRanAndExited: () => made instanceof ClaudeChat && this.modeLeft(tab, made),
              beforePlan: tab.chatBeforePlan,
              // A new session's tab included: the model picked before the first message applies from the first turn.
              model: chatModelFlag(tab, probed),
              effort: chatEffortFlag(tab, effortSeed),
              // The agent a new session starts as; a resumed one keeps the agent it started as.
              agent: tab.draft?.agent,
              // Continue in New Session's "Continued: <title>", for a new session's first process only.
              name: tab.draft?.name,
              // A one-click Continue in New Session went to Chat here by default: if claude can't be started from here,
              // its error says how to send the one-click to the session's own tool instead.
              launch: () => chatLaunch(tab.session, !!tab.draft, !!tab.draft?.oneClick),
              spawn: spawnChat,
              // A new session's tab has no log to read until it has taken its session (adopt). A fork's reads the fork's own,
              // never the original's, whose work may put a turn before the first message.
              readLog: (since) =>
                tab.draft
                  ? tab.draft.fork && readForkTail(tab.draft.fork.fork, tab.draft.fork.from.filePath, since)
                  : readLogTail(tab.session.filePath, since),
              onLimits: (limits) => this.gotLimits(limits),
              onBilling: (billing) => this.gotBilling(billing, true),
              onNoApiKey: () => this.gotNoApiKey(true),
              onCommands: (commands) => this.gotCommands(tab, commands),
            });
      made = tab.chat;
      if (tab.chat instanceof ClaudeChat) {
        tab.chat.picked = !!tab.chatModePicked || !!this.modeRecord(tab)?.picked;
        tab.chat.live.addErrors(tab.keptErrors ?? []);
        tab.keptErrors = undefined;
      }
    }
    this.keepTab(tab);
    return tab.chat;
  }

  /**
   * The Remote Control button (or `/rc` typed): turns it on or off for the tab's chat (doc section 10). On with no
   * chat process up starts one, after the same checks as a first message, since two writers fork the log.
   *
   * Until that process is up the tab shows Remote Control as turning on, and the request is `accepted` at once. If the
   * start is then refused and `text` (the `/rc` typed) is given, it goes back to the box, unless something else has
   * been typed there meanwhile. With the session open in a terminal the tab's own notice says so, and no toast does.
   * A message sent meanwhile takes the request into the chat it starts (chatSend); the session let go of elsewhere
   * drops it (endChat).
   */
  private async chatRemote(tab: TranscriptTab, on: boolean, accepted: () => void = () => undefined, text?: string): Promise<boolean> {
    if (tab.run || tab.disposed || !isClaude(tab.session)) {
      return false;
    }
    if (tab.draft && on) {
      // No session yet: a process started for Remote Control alone would have none to name (doc section 15). The button
      // shows once the tab has its session; `/rc` typed before that stays in the box, and the tab says why.
      tab.notice = DRAFT_REMOTE_NOTICE;
      this.postChat(tab);
      return false;
    }
    if (on && this.terminalOut.has(sessionKey(tab.session))) {
      // Out in a terminal Continue in terminal opened (SA-218): the tab's notice already says so and offers the way back,
      // so no notice of its own is set, which would outlast the terminal. `/rc` typed stays in the box.
      this.postChat(tab);
      return false;
    }
    this.clearNotice(tab);
    if (!on) {
      // Off while it is still turning on: the start goes ahead without it.
      tab.remoteStarting = undefined;
      tab.chat?.setRemoteControl?.(false);
      this.postChat(tab);
      return true;
    }
    if (tab.remoteStarting) {
      // Asked again while it is turning on: the first request carries on, also when a message sent since then waits
      // and is to take it into the chat it starts (chatSend).
      accepted();
      return true;
    }
    if (tab.waiting) {
      // Messages wait for an ended chat to exit; the new chat they start can take Remote Control after that. Only `/rc`
      // gets here (the button is hidden meanwhile), so the chat says why nothing happened.
      tab.notice = REMOTE_WAITS_NOTICE;
      this.postChat(tab);
      return false;
    }
    const key = sessionKey(tab.session);
    if (!tab.chat?.active && ![...this.closing.values()].some((c) => c.key === key) && this.hooks.terminalFor?.(tab.session)) {
      // Open in a terminal, with no ended chat to wait for: refused at once, so `/rc` stays in the box.
      tab.notice = REMOTE_TERMINAL_NOTICE;
      this.postChat(tab);
      return false;
    }
    if (!tab.chat?.active) {
      const token = { text };
      tab.remoteStarting = token;
      accepted();
      this.postChat(tab);
      const asked = this.askRepoFirst(tab);
      if (asked) {
        await asked;
      }
      await this.closed(key);
      const ours = () => tab.remoteStarting === token;
      if (ours() && !tab.disposed && tab.waiting) {
        // A message sent meanwhile waits too, and starts the new chat once its own checks pass: chatSend asks that
        // chat for Remote Control, so it still shows as turning on until then.
        return false;
      }
      let ok: boolean;
      do {
        ok = ours() && !tab.disposed && (await this.mayStartChat(tab, false));
      } while (ok && this.hooks.terminalFor?.(tab.session));
      if (!ours()) {
        // Turned off, the tab moved to another session, or the session was let go of elsewhere (endChat), meanwhile.
        return false;
      }
      tab.remoteStarting = undefined;
      if (!ok) {
        if (!tab.disposed) {
          if (this.hooks.terminalFor?.(tab.session) && !this.terminalOut.has(key)) {
            tab.notice = REMOTE_TERMINAL_NOTICE;
          }
          this.postChat(tab);
          if (text) {
            panelPost(tab, { type: 'chatRestore', text, ifEmpty: true });
          }
        }
        return false;
      }
    }
    if (tab.disposed) {
      return false;
    }
    this.tabChat(tab).setRemoteControl?.(true);
    this.postChat(tab);
    return true;
  }

  /**
   * Rewind on the prompt `uuid` (SA-324): back to before it, in the chat's own process, with the files Claude changed
   * since if the user asks. With no process up, one is started first, after the same checks as a first message. The
   * dry run of `rewind_files` lists the files for the confirm, a VS Code modal; then the conversation goes first and
   * the files after, as tested (docs/dev/rewind-and-checkpoints.md). The cut prompt's text and images go back in the
   * box. Code Only (SA-330) sends only the files' request and leaves the conversation and the box alone. Refused,
   * with the reason in the chat, when it cannot go (rewindState), also when that changed between the confirm and the
   * request (ClaudeChat checks again before writing). `midTurn`: a message taken into a running turn (SA-408), which has
   * no file checkpoint: the dry run and Code Only go to the prompt that started the turn (its `uuid` and `text`), and the
   * conversation to the message (SA-418). With no such prompt there is no dry run, and only Conversation Only. With
   * background shells started in the turns the rewind cuts, Stop Them and Rewind (SA-421) stops them first, then rewinds
   * as the second button does; if the rewind still can't go, the chat says so and the conversation stays as it was.
   */
  private async chatRewind(tab: TranscriptTab, uuid: string, seen: string | undefined, prompt: string, imageIds: unknown, midTurn?: { uuid: string | undefined; text: string }): Promise<void> {
    const state = this.rewindState(tab);
    if (!state.offered) {
      return;
    }
    if (state.why) {
      tab.notice = `Can't rewind now: ${state.why}.`;
      this.postChat(tab);
      return;
    }
    e2eRecord({ event: 'rewind', session: tab.session.id, phase: 'start' });
    this.clearNotice(tab);
    tab.rewinding = true;
    this.postChatState(tab);
    // The session's run views hold their messages too until it ends (SA-439): one passed on meanwhile would be a turn
    // of the main session, which the rewind then cuts.
    this.refreshRunBoxes(tab.session);
    try {
      if (!tab.chat?.active) {
        // As in chatSend: the rewind is of the session the tab shows now.
        this.keepTab(tab);
      }
      const gitAsked = tab.chat?.active ? undefined : this.askRepoFirst(tab);
      if (gitAsked) {
        await gitAsked;
      }
      do {
        if (tab.disposed || (!tab.chat?.active && !(await this.mayStartChat(tab)))) {
          return;
        }
      } while (!tab.chat?.active && this.hooks.terminalFor?.(tab.session));
      if (tab.disposed) {
        return;
      }
      const chat = this.tabChat(tab);
      if (!(chat instanceof ClaudeChat) || !(await chat.readyForRewind())) {
        return;
      }
      // The prompt whose file checkpoint Code goes back to: never an earlier turn's in place of one that has none.
      const codeTarget = midTurn ? midTurn.uuid : uuid;
      const dry = codeTarget ? await chat.rewindFiles(codeTarget, true) : undefined;
      if (tab.disposed) {
        return;
      }
      const now = chat.rewindRefusal();
      if (now) {
        // A turn started meanwhile (Remote Control, a hand-back): nothing is asked.
        chat.rewindNotice(`Can't rewind now: ${now}.`, 'error');
        return;
      }
      // The background tasks still running, by what a conversation rewind does to them (SA-421): those launched in the
      // turns it cuts are found on the log's branch from this prompt on.
      const running = unorphaned(tab.tasks ?? [], this.holders(tab.session));
      const cutIds = running.length ? tasksLaunchedFrom(await fs.readFile(tab.session.filePath, 'utf8').catch(() => ''), uuid) : new Set<string>();
      if (tab.disposed) {
        return;
      }
      const cut = running.filter((t) => cutIds.has(t.id));
      const cutShells = cut.filter((t) => t.kind === 'shell');
      const background = { cutAgents: cut.length - cutShells.length, cutShells: cutShells.length, kept: running.length - cut.length };
      const ask = rewindConfirm(prompt, dry, tab.session.cwd, background, midTurn && { start: midTurn.uuid ? midTurn.text : undefined }, forkOrigin(tab.session, this.model.allSessions) !== undefined);
      e2eRecord({ event: 'rewind', session: tab.session.id, phase: 'confirm', buttons: ask.buttons, files: dry?.filesChanged.length ?? 0, canRewind: dry?.canRewind ?? false, midTurn: !!midTurn, background });
      const asked = await vscode.window.showWarningMessage(ask.message, { modal: true, detail: ask.detail }, ...ask.buttons);
      if (!asked || asked === REWIND_KEEP || tab.disposed) {
        return;
      }
      let pick = asked;
      let stopped: number | undefined;
      if (asked === REWIND_STOP_FIRST && ask.stopThen) {
        // Stop Them and Rewind (SA-421): the shells from the cut turns are stopped as each one's own Stop does, then the
        // rewind goes as the first rewind button's, once Claude Code has finished any turn of its own the stops started.
        stopped = await this.stopForRewind(tab, chat, cutShells);
        if (tab.disposed) {
          return;
        }
        const why = await chat.waitForRewind(0, STOP_THEN_REWIND_CAP_MS);
        if (tab.disposed) {
          return;
        }
        if (why) {
          chat.rewindNotice(stopFirstRefusal(stopped, why), 'error');
          e2eRecord({ event: 'rewind', session: tab.session.id, phase: 'refused', pick: asked, why });
          return;
        }
        pick = ask.stopThen;
      }
      if (pick === REWIND_CODE && dry && codeTarget) {
        // Code Only (SA-330): the files alone; the transcript and the box stay as they are.
        const files = await chat.rewindFiles(codeTarget, false);
        const done = rewindCodeNotice(files, dry.filesChanged.length, !!midTurn);
        chat.rewindNotice(done.text, done.tone);
        e2eRecord({ event: 'rewind', session: tab.session.id, phase: 'done', pick, files: files.canRewind });
        return;
      }
      // The prompt's images, read before the rewind: the transcript is drawn again without the prompt once it has gone,
      // and the tab then no longer knows where they are in the log.
      const shown = tab.images;
      const images = shown ? await rewoundImages(shown.file, shown.byId, imageIds) : { images: [], missing: 0 };
      if (tab.disposed) {
        return;
      }
      // A turn Claude Code runs by itself after a stop (as for a stopped agent) refuses the rewind until it ends: once it
      // has, the rewind is tried again, once (rewindConversationAfterStops).
      const step = await rewindConversationAfterStops({
        stopped,
        rewind: () => chat.rewindConversation(uuid, seen),
        wait: () => chat.waitForRewind(STOP_THEN_REWIND_START_MS, STOP_THEN_REWIND_CAP_MS),
        gone: () => !!tab.disposed,
        onRetry: (reason) => e2eRecord({ event: 'rewind', session: tab.session.id, phase: 'retry', reason }),
      });
      const conversation = step.conversation;
      if (!conversation) {
        if (step.notice) {
          chat.rewindNotice(step.notice, 'error');
        }
        return;
      }
      const files = pick === REWIND_BOTH ? await chat.rewindFiles(uuid, false) : undefined;
      const done = rewindDoneNotice(files, images.images.length, images.missing);
      chat.rewindNotice(done.text, done.tone);
      e2eRecord({ event: 'rewind', session: tab.session.id, phase: 'done', pick: asked, files: files?.canRewind, images: images.images.length, ...(stopped !== undefined ? { stopped } : {}) });
      if ((conversation.prefillText || images.images.length) && !tab.disposed) {
        // The cut prompt, to edit and send again, ahead of anything already typed (as Edit on a queued message), with
        // its images (SA-330).
        panelPost(tab, { ...restoreMessage([conversation.prefillText ?? ''], images.images), focus: true, here: true });
      }
    } finally {
      tab.rewinding = false;
      if (!tab.disposed) {
        this.postChat(tab);
      }
      this.refreshRunBoxes(tab.session);
    }
  }

  /** Takes the tab's own notice away, redrawing the pending part if one was showing. */
  private clearNotice(tab: TranscriptTab): void {
    if (tab.notice) {
      tab.notice = undefined;
      this.postChat(tab);
    }
  }

  /**
   * What a chat waits for before the checks that its process may start (mayStartChat): in a worker's worktree git is asked
   * about the repo's settings, which the start itself can't wait for (SA-604). Undefined in any other folder. A chat keeps
   * its tab, so a preview tab becomes a tab of its own now: no other session takes it over meanwhile.
   */
  private askRepoFirst(tab: TranscriptTab): Promise<void> | undefined {
    const asked = isClaude(tab.session) ? this.hooks.workerSettings?.prepare(projectPath(tab.session)) : undefined;
    if (asked) {
      e2eRecord({ event: 'worker-settings', session: tab.session.id });
      this.keepTab(tab);
    }
    return asked;
  }

  /** Makes the shared preview tab a tab of its own, which the next transcript opened does not take over. */
  private keepTab(tab: TranscriptTab): void {
    if (tab.preview) {
      this.promote(tab);
      panelPost(tab, { type: 'promoted' });
    }
  }

  /**
   * The checks before a chat process starts on the session. They wait, for the list of running processes at least, and a
   * terminal's start may wait at the same time (takenMeanwhile in extension.ts), so each could pass its checks before the
   * other has started. So in any folder every caller looks for the session's terminal once more (terminalFor) in the very
   * step that starts its process (SA-604, SA-619). With one open there it does the checks again, which refuse and say so.
   *
   * `terminalToast`: false when the caller says itself that the session is open in a terminal (Remote Control's tab
   * notice), so the user is not told twice.
   */
  private async mayStartChat(tab: TranscriptTab, terminalToast = true): Promise<boolean> {
    // In an e2e run each step that can wait is recorded as it starts, so a send that never comes back shows the step it
    // stopped in, and the end gives the answer and the check that gave it (SA-293).
    const started = Date.now();
    const step = (phase: string, extra: Record<string, unknown> = {}) =>
      e2eRecord({ event: 'may-start-chat', session: tab.session.id, phase, ms: Date.now() - started, ...extra });
    step('start');
    const result = await this.startChecks(tab, terminalToast, step);
    step('end', { ok: result.ok, why: result.why });
    return result.ok;
  }

  /** mayStartChat's checks, with the one that decided (`why`). `step` records a step that can wait, as it starts. */
  private async startChecks(
    tab: TranscriptTab,
    terminalToast: boolean,
    step: (phase: string, extra?: Record<string, unknown>) => void,
  ): Promise<{ ok: boolean; why: string }> {
    if (tab.draft) {
      // A new session has no log, terminal or other process yet: nothing else can be writing it.
      return { ok: true, why: 'draft' };
    }
    const session = tab.session;
    const tool = SOURCES[sourceOf(session)].label;
    const out = this.terminalOut.get(sessionKey(session));
    if (out && out.terminal.exitStatus !== undefined) {
      // That terminal has ended since it was last looked at: the session is back here.
      this.terminalEnded(out.terminal);
    }
    const terminal = this.hooks.terminalFor?.(session);
    // Sent to a terminal from a tab (SA-218): the tab's notice says so and offers the way back, so no toast does.
    if ((terminal && !terminalToast) || this.terminalOut.has(sessionKey(session))) {
      return { ok: false, why: 'terminal-out' };
    }
    if (terminal) {
      step('terminal-toast');
      const choice = await vscode.window.showWarningMessage(
        `This session is open in a terminal. Chatting here as well would put two ${tool} processes on one session, and they fork its log. Send your message in that terminal, or close it first.`,
        'Show Terminal',
      );
      if (choice === 'Show Terminal') {
        terminal.show();
      }
      return { ok: false, why: 'terminal' };
    }
    // Another Claude Code process has the session open, even one idle at its prompt that has not written for minutes.
    if (this.hooks.live) {
      step('live-refresh');
      await this.hooks.live.refresh();
      const elsewhere = this.liveElsewhere(session);
      step('live-refreshed', { elsewhere: elsewhere.map((p) => p.pid) });
      if (elsewhere.length) {
        const log = await fs.readFile(session.filePath, 'utf8').catch(() => '');
        step('live-dialog');
        const choice = await vscode.window.showWarningMessage(
          liveWarning(session.title, elsewhere[0], tasksOf(await readRunningTasks(log, session.filePath, session.id), elsewhere[0], this.holders(session)), 'Chatting here as well'),
          { modal: true },
          DONT_CHAT,
          'Chat Anyway',
        );
        return { ok: choice === 'Chat Anyway', why: 'live-elsewhere' };
      }
    }
    const mtime = statSync(session.filePath, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const ownWrite = Math.max(tab.chat?.lastActivity ?? 0, this.ownActivity.get(sessionKey(session)) ?? 0) + 3000;
    if (Date.now() - mtime < RECENT_WRITE_MS && mtime > ownWrite) {
      step('recent-write-dialog', { writtenMsAgo: Date.now() - mtime });
      const choice = await vscode.window.showWarningMessage(
        `This session's log was written ${Math.max(1, Math.round((Date.now() - mtime) / 1000))}s ago, so it may be open somewhere else (${isClaude(session) ? 'a terminal or the Claude Code chat' : 'a terminal'}). Two ${tool} processes on one session fork its log.`,
        { modal: true },
        DONT_CHAT,
        'Chat Anyway',
      );
      return { ok: choice === 'Chat Anyway', why: 'recent-write' };
    }
    return { ok: true, why: 'clear' };
  }

  /** Redraws the pending part of the chat soon, coalescing the many changes a streamed reply makes. */
  private scheduleLive(tab: TranscriptTab): void {
    if (tab.disposed || tab.liveTimer) {
      return;
    }
    tab.liveTimer = setTimeout(() => {
      tab.liveTimer = undefined;
      // Its process may have exited after a reply from elsewhere was read, and the log need not change again.
      this.dropLeftBehind(tab);
      this.postChat(tab);
    }, LIVE_REDRAW_MS);
  }

  /** The open tabs that show `chat`: the one that ran it (`owner`) first, then any that took it up (showEnding). */
  private chatViewers(chat: SessionChat, owner: TranscriptTab): TranscriptTab[] {
    return [...new Set([owner, ...this.tabs()])].filter((t) => !t.disposed && !t.run && (t.chat ?? t.ending) === chat);
  }

  /**
   * A turn of a chat that ended, or a card now waiting for an answer: a notification says so, with Show to bring a tab
   * showing it back, unless one is in front (the active tab of a focused window), none is open, or
   * claudeSessions.chatNotifications is off. The tabs showing it are the one that ran it (`owner`) and, once it has
   * ended and finishes its reply, any other tab of the session that took it up (showEnding): one notification for them
   * all. Each turn and card is told about once (chatAttention), and one that came while a tab showing it was in front,
   * or while none was open, is not told about later.
   */
  private notifyAttention(chat: SessionChat, owner: TranscriptTab): void {
    const { seen, events } = chatAttention(this.chatSeen.get(chat), chat, chat.status, chat.live.pieces);
    this.chatSeen.set(chat, seen);
    const viewers = this.chatViewers(chat, owner);
    if (!events.length || !viewers.length || (vscode.window.state.focused && viewers.some((t) => t.panel.active))) {
      return;
    }
    if (!vscode.workspace.getConfiguration('claudeSessions').get<boolean>('chatNotifications', true)) {
      return;
    }
    const session = viewers[0].session;
    const speaker = chatSpeaker(sourceOf(session)).name;
    for (const e of events) {
      void Promise.resolve(vscode.window.showInformationMessage(attentionMessage(e, speaker, session.title), SHOW_CHAT_TAB)).then((pick) => {
        if (pick !== SHOW_CHAT_TAB) {
          return;
        }
        // A tab that still shows it, else one still open on the session (the chat may have exited meanwhile).
        const tab =
          this.chatViewers(chat, owner)[0] ??
          viewers.find((t) => !t.disposed && sessionKey(t.session) === sessionKey(session));
        if (tab) {
          tab.panel.reveal(tab.panel.viewColumn, false);
        } else {
          // The tab was closed meanwhile: the session's transcript opens again, in a tab of its own.
          void this.open(this.model.find(sessionKey(session)) ?? session, [], true);
        }
      });
    }
  }

  /** Sends the page the chat's pending messages and its state. */
  private postChat(tab: TranscriptTab): void {
    if (tab.disposed || tab.run) {
      return;
    }
    panelPost(tab, { type: 'chatLive', html: this.pendingHtml(tab), todos: chatTodos(tab) });
    // A card answered any way (or gone with its chat) takes its diff editors with it (SA-123).
    void this.diffs.settle(tab, new Set(pendingCards(tab.chat ?? tab.ending).map((c) => c.requestId)));
    this.postChatState(tab);
  }

  /**
   * What shows below the logged conversation: what is left of an ended chat, any errors the tab's last chat left, the
   * tab's chat's pending part, the messages waiting to be sent, and the tab's own notice.
   */
  private pendingHtml(tab: TranscriptTab): string {
    const chat = tab.chat ?? tab.ending;
    const speaker = chatSpeaker(sourceOf(tab.session));
    const notice = this.tabNotice(tab);
    const cardDiff = (rid: string) => this.diffs.state(tab, rid);
    const pieces = [...(tab.keptErrors ?? []), ...(chat?.live.pieces ?? [])];
    // Drawn on its own, so the next chat's working dots show while the ended one's reply is still above them.
    const ended = tab.ended ? renderLive(tab.ended.live.pieces, false, [], speaker, undefined, undefined, false, cardDiff) : '';
    return ended + renderLive(pieces, !!chat?.status.busy, tab.waiting, speaker, notice.text, notice.buttons, !!chat?.status.sendNow, cardDiff);
  }

  /** Sends the page the chat bar's state alone: the pickers, the state line and Remote Control. */
  private postChatState(tab: TranscriptTab): void {
    if (tab.disposed || tab.run) {
      return;
    }
    const status = (tab.chat ?? tab.ending)?.status;
    panelPost(tab, this.chatState(tab, status));
  }

  /** The chat bar's state message: the pickers, the state line, Remote Control, and whether the session is out (SA-218). */
  private chatState(tab: TranscriptTab, status: SessionChat['status'] | undefined) {
    const probed: Probed = (m) => this.defaultsProber.answer(m);
    const defaults = this.chatDefaults(tab);
    const effortSeed = seedEffort(tab, defaults);
    // What the pickers show from the session's log (SA-312), marked as last used while no chat runs and nothing is picked.
    const idle = !tab.chat && !tab.ending && isClaude(tab.session);
    const copilot = isCopilotTab(tab);
    const lastUsed = idle
      ? {
          mode: !!tab.chatModeLastUsed && !tab.chatModePicked,
          modeUnoffered: tab.chatModePicked ? undefined : tab.chatModeUnoffered,
          model: tab.chatModel === undefined && !!seedModel(tab, probed),
          effort: tab.chatEffort === undefined && !!effortSeed,
          modelDefaultPickable: true,
        }
      : copilot
        ? // SA-334: the model the session was last set to, marked as last used until something is picked; Default can
          // always be picked, since every turn is a process of its own.
          { model: tab.chatModel === undefined && !!seedModel(tab), modelDefaultPickable: true, modelDefaultAlways: true }
        : undefined;
    const rewind = this.rewindState(tab);
    const catalog = copilot ? this.copilotModelList() : undefined;
    return {
      ...chatStateMessage(status, tab.chatMode, tab.waiting?.length ?? 0, !!tab.remoteStarting, shownModel(tab, probed), shownEffort(tab, effortSeed), defaults, tab.chatModeSeq, lastUsed),
      mode: shownMode(tab),
      // SA-334, Copilot CLI only: the models `copilot help config` lists (with their short names), whether that list is
      // still being read or could not be read, and the model Copilot CLI refused on the last pick sent.
      copilotModels: catalog ? catalog.models.map((id) => ({ id, label: shortModelName(id) || id })) : undefined,
      copilotModelsState: catalog?.state,
      modelRefused: copilot ? tab.chatModelRefused : undefined,
      // SA-371: the account may allow only Auto, for a hint in the model list and the picker's tooltip.
      modelAutoOnly: copilot ? tabAutoOnly(tab).on || undefined : undefined,
      // SA-355: the ids typed in this tab (Other model…), which its list keeps offering.
      copilotTyped: copilot ? (tab.chatModelsTyped ?? []) : undefined,
      terminalOut: this.terminalOut.has(sessionKey(tab.session)),
      // Kept flat, as every other field of the state is.
      rewindOffered: rewind.offered,
      rewindWhy: rewind.why,
      rewinding: !!tab.rewinding,
      // Fork from here (SA-739): the original is only read, so nothing it does greys it out.
      forkOffered: !tab.run && !tab.draft && isClaude(tab.session),
    };
  }

  /**
   * Whether the tab offers Rewind on its prompts (SA-324), and why it is greyed out now, if it is: a Claude Code session
   * the tab can chat with, past its first prompt. Refused, never queued, while the chat cannot take a rewind
   * (ClaudeChat.rewindRefusal), messages wait for an ended chat, Remote Control is turning on, or the session is open in a
   * terminal or another Claude Code process. With no chat process up it is offered: the press starts one.
   */
  private rewindState(tab: TranscriptTab): { offered: boolean; why?: string } {
    const session = tab.session;
    if (tab.run || tab.draft || !isClaude(session) || !canChatHere(session)) {
      return { offered: false };
    }
    const why = (): string | undefined => {
      if (tab.rewinding) {
        return REWIND_IN_FLIGHT_REASON;
      }
      if (this.terminalOut.has(sessionKey(session)) || (!tab.chat?.active && this.hooks.terminalFor?.(session))) {
        return REWIND_TERMINAL_REASON;
      }
      if (this.liveElsewhere(session).length) {
        return REWIND_ELSEWHERE_REASON;
      }
      if (tab.waiting?.length) {
        return REWIND_QUEUED_REASON;
      }
      if (tab.ending || tab.remoteStarting || [...this.closing.values()].some((c) => c.key === sessionKey(session))) {
        return tab.remoteStarting ? REWIND_BUSY_REASON : REWIND_ENDING_REASON;
      }
      return tab.chat instanceof ClaudeChat ? tab.chat.rewindRefusal() : undefined;
    };
    return { offered: true, why: why() };
  }

  /**
   * The tab's own notice and its buttons: while the session is out in a terminal Continue in terminal opened (SA-218),
   * that, with Show Terminal and Back to chat here; otherwise tab.notice, with its button if it has one.
   */
  private tabNotice(tab: TranscriptTab): { text?: string; buttons?: NoticeButton[] } {
    const out = this.terminalOut.get(sessionKey(tab.session));
    if (out && !tab.run) {
      const notices = terminalNotices(out.session);
      if (out.ended) {
        return { text: notices.exiting };
      }
      const text = out.stuck ? notices.stuck : out.exiting === 'exit' ? notices.exiting : TERMINAL_OUT_NOTICE;
      return { text, buttons: out.exiting === 'exit' && !out.stuck ? [SHOW_TERMINAL_BUTTON] : [SHOW_TERMINAL_BUTTON, notices.back] };
    }
    const button = noticeButton(tab.notice);
    return { text: tab.notice ?? (this.forkWaits(tab) ? tab.draft?.fork?.notice : undefined), buttons: button ? [button] : undefined };
  }

  /**
   * What the tab's chips show of Claude Code's own settings (shownDefaults), with what Claude Code reported it applies
   * where no settings file decides (SA-266). A model the chips need an answer for, and have none fresh, is asked about
   * in the background: the chat never waits for it, and every tab is drawn again once it answers. A probe that fails
   * leaves the chips saying whose default it is, without the level or model.
   */
  private chatDefaults(tab: TranscriptTab): ReturnType<typeof shownDefaults> {
    const wanted = defaultsWanted(tab, (m) => this.defaultsProber.answer(m));
    if (wanted.size && !tab.disposed) {
      const stamp = this.defaultsStamp();
      for (const model of wanted) {
        void this.probeDefaults(model, stamp);
      }
    }
    return shownDefaults(tab, (model) => this.defaultsProber.answer(model));
  }

  /**
   * Asks Claude Code what it applies for `model`, when that is worth asking (DefaultsProber.probe), and draws every tab again
   * once it answers: a tab drawn meanwhile starts no question of its own. With one under way, only waits for it.
   */
  private async probeDefaults(model: string | undefined, stamp: string): Promise<void> {
    if (this.defaultsProber.busy(model)) {
      await this.defaultsProber.probe(model, stamp);
      return;
    }
    const tierText = (): string => {
      const tier = this.managedTier();
      return tier === undefined ? '(the files)' : JSON.stringify(tier);
    };
    const managedBefore = model === undefined ? tierText() : undefined;
    const r = await this.defaultsProber.probe(model, stamp);
    if (r?.ok) {
      // SA-192: Claude Code said which managed settings it applies, and that changed what the tabs read.
      const managedMoved = managedBefore !== undefined && tierText() !== managedBefore;
      for (const t of this.tabs()) {
        if (!t.disposed && !t.run && isClaude(t.session)) {
          if (managedMoved) {
            this.rereadDefaults(t, true);
          }
          this.postChatState(t);
        }
      }
    }
  }

  /**
   * The managed settings Claude Code last reported it applies (SA-192), from the probe with no model: null for none,
   * undefined before it has answered, when it cannot say, or when its answer was given before the managed files last
   * changed (claudeDefaults then reads the managed files, until it answers again). The sidebar's Permission Mode for New
   * Chats… reads it too.
   */
  managedTier(): ManagedSettings | null | undefined {
    return this.defaultsProber.managed(undefined, this.defaultsStamp());
  }

  /** Asks Claude Code for managedTier, unless a fresh answer is there (SA-610). Resolves to whether there is one. */
  async askManagedTier(): Promise<boolean> {
    const stamp = this.defaultsStamp();
    await this.probeDefaults(undefined, stamp);
    return this.defaultsProber.managed(undefined, stamp, true) !== undefined;
  }

  /**
   * Reads Claude Code's settings for a tab again, as a terminal's return does: picks made in the tab stay, and with no
   * chat and no mode picked the mode follows them again. `onlyIfChanged`: a tab whose settings read the same is left
   * as it is.
   */
  private rereadDefaults(t: TranscriptTab, onlyIfChanged = false): void {
    const fresh = readDefaults(t.session, this.managedTier());
    if (onlyIfChanged && JSON.stringify(fresh) === JSON.stringify(t.chatDefaults)) {
      return;
    }
    t.chatDefaults = fresh;
    if (!t.chatModePicked && !t.chat && isClaude(t.session)) {
      this.followMode(t);
    } else if (t.chatFollows && !t.chat) {
      t.chatMode = settingsShownMode(t.chatDefaults);
    }
  }

  /**
   * SA-334: the model list for a Copilot CLI tab's picker, as copilotModels has it for the copilot the chat would run.
   * No copilot to run (not installed, a setting that names none) gives an empty list, as a failed read does.
   */
  private copilotModelList(): CopilotModelList {
    const now = Date.now();
    if (!this.copilotModelsWhere || now - this.copilotModelsWhere.at >= 60_000) {
      const where = copilotModelsLaunch();
      this.copilotModelsWhere = { at: now, key: 'error' in where ? undefined : JSON.stringify(where) };
    }
    const key = this.copilotModelsWhere.key;
    return key ? this.copilotModels.get(key) : { state: 'failed', models: [] };
  }

  /** The dialog about a folder Copilot CLI doesn't trust (SA-691). Undefined when it is closed with Cancel or Escape. */
  private async askCopilotTrust(folder: string): Promise<TrustAnswer | undefined> {
    const ask = trustQuestion(folder);
    const pick = await vscode.window.showWarningMessage(ask.message, { modal: true, detail: ask.detail }, ...ask.buttons.map((b) => b.label));
    const answer = ask.buttons.find((b) => b.label === pick)?.answer;
    e2eRecord({ event: 'copilot-trust-answer', answer: answer ?? null });
    return answer;
  }

  /**
   * SA-339: `copilot skill list --json` in `folder` (the copilot a turn would run there), resolving to what it printed.
   * Rejects when there is no copilot to run, the folder is gone, or the command fails.
   */
  private readCopilotSkills(folder: string): Promise<string> {
    const where = copilotModelsLaunch();
    if ('error' in where) {
      return Promise.reject(new Error(where.error));
    }
    const cwd = launchFolder(folder);
    if (!cwd || !existsSync(cwd)) {
      return Promise.reject(new Error('the folder does not exist'));
    }
    return readCopilotOutput(where, ['skill', 'list', '--json'], cwd, COPILOT_SKILLS_TIMEOUT_MS, COPILOT_SKILLS_MAX_BYTES);
  }

  /**
   * What a defaults probe's answer depends on besides the model: the executable (a Claude Code update can change a
   * model's default), the user's settings file, which the probe reads, and the managed files (SA-192). The first two are
   * worked out again at most once a minute, since the chat bar is drawn often; the managed files every time, which is a
   * few stats, so a managed file edited, added or removed counts at once (managedTier). A change asks every model again.
   */
  private defaultsStamp(): string {
    const stampOf = (file: string): string => {
      const s = statSync(file, { throwIfNoEntry: false });
      return s ? `${s.size}:${s.mtimeMs}` : '-';
    };
    const files = settingsFiles(undefined);
    const managed = files.managed.map((f) => `${path.basename(f)}:${stampOf(f)}`).join(',');
    const now = Date.now();
    if (!this.defaultsStampCache || now - this.defaultsStampCache.at >= 60_000) {
      const where = usageCheckLaunch();
      const exe = 'error' in where ? '' : `${where.exe}@${stampOf(where.exe)}`;
      this.defaultsStampCache = { at: now, value: `${exe}|${stampOf(files.user)}` };
    }
    return `${this.defaultsStampCache.value}|${managed}`;
  }

  /**
   * View diff, Edit, then allow, or Allow with my edits on a permission card (SA-123). Only the waiting card (the
   * oldest open one) acts, as for Allow; for any other, or an Allow with my edits that cannot be sent, the card is drawn
   * again so its buttons come back. A Copilot CLI card (SA-390) has View diff only.
   */
  private async cardDiff(tab: TranscriptTab, requestId: unknown, action: unknown): Promise<void> {
    const chat = tab.chat ?? tab.ending;
    const card = pendingCards(chat)[0];
    if (!chat || !card || card.requestId !== requestId) {
      this.postChat(tab);
      return;
    }
    if (action === 'allow') {
      const answer = await this.diffs.editedAnswer(tab, card.requestId);
      if (!answer || !chat.allowEdited?.(card.requestId, answer)) {
        this.postChat(tab);
      }
      return;
    }
    const file = diffFile(card.toolName, card.input);
    if (card.copilot) {
      if (action === 'view') {
        await this.diffs.openCopilot(tab, card, (f) => resolveSessionPath(tab.session, f));
      }
    } else if (file && (action === 'view' || action === 'edit')) {
      await this.diffs.open(tab, card, resolveSessionPath(tab.session, file), action === 'edit');
    }
    this.postChat(tab);
  }

  /** End chat: a running reply finishes (the tab shows it), then the process exits. Resolves once it has. */
  private async endTabChat(tab: TranscriptTab, end?: (chat: SessionChat) => Promise<void>): Promise<void> {
    if (!tab.chat) {
      return;
    }
    clearTimeout(tab.liveTimer);
    tab.liveTimer = undefined;
    const done = this.retire(tab, end);
    this.postChat(tab);
    await done;
  }

  /**
   * Takes the tab's chat off it and ends its process, by default letting a running reply finish first (`end`). Until
   * the process has exited the chat stays in `closing`, so the session still counts as held and window close waits for
   * it; meanwhile the tab (if still open) keeps showing the finishing reply. Resolves once it has exited.
   */
  private retire(tab: TranscriptTab, end: (chat: SessionChat) => Promise<void> = (c) => c.end()): Promise<void> {
    const chat = tab.chat;
    if (!chat) {
      return Promise.resolve();
    }
    tab.chat = undefined;
    tab.ending = chat;
    if (chat instanceof ClaudeChat) {
      const ran = this.modes.get(this.modeKey(tab));
      const granted = chat.modeGranted;
      if (chat.inSession) {
        this.noteMode(tab, chat);
      } else if (granted && ran && !ran.picked && !stricterMode(this.model.find(this.modeKey(tab))?.permissionMode ?? '', cliPermissionMode(granted))) {
        // Its process is gone already: End chat keeps the grant's mode all the same (SA-312).
        ran.mode = granted;
      }
    }
    this.followMode(tab);
    const key = sessionKey(tab.session);
    const done = end(chat).finally(() => {
      // A new session's tab may have taken its session meanwhile (adopt), which files the chat under that key.
      const filed = this.closing.get(chat)?.key ?? key;
      this.closing.delete(chat);
      if (chat.lastActivity) {
        this.ownActivity.set(filed, Math.max(this.ownActivity.get(filed) ?? 0, chat.lastActivity));
      }
      // Every tab showing it goes back to the usual bar: the one that ran it, and any that took it up (showEnding).
      // What it still showed stays there until the log, which has the whole reply by now, is read and drawn.
      const left = !this.windowClosing && chat.live.pieces.some((p) => p.kind !== 'notice');
      const keeping: TranscriptTab[] = [];
      for (const t of new Set([tab, ...this.tabs()])) {
        if (t.ending === chat) {
          t.ending = undefined;
          if (left && !t.disposed) {
            t.ended = chat;
            keeping.push(t);
          }
          // With no mode picked, the next chat starts in the mode the ended one left the session in (SA-312).
          if (!t.disposed && !t.chat && !t.chatModePicked && !t.run && isClaude(t.session)) {
            this.takeNewest(t);
            // Also with nothing newer now: what was taken while the chat ran left the mode alone.
            this.followMode(t);
          }
          this.postChat(t);
        }
      }
      if (keeping.length) {
        void this.dropEnded(chat, keeping);
      }
    });
    this.closing.set(chat, { key, done });
    // Another open tab of the session with no chat of its own shows the finishing reply too.
    for (const t of this.tabs()) {
      if (t !== tab && !t.ending && sessionKey(t.session) === key) {
        this.showEnding(t);
        if (t.ending === chat) {
          this.postChat(t);
        }
      }
    }
    return done;
  }

  /**
   * A Copilot CLI chat that has ended may have left something running, or the session in Assisted for the terminal: the
   * session's tabs say so, and a message does too, since the tab may be closed, or go on to the terminal (Continue in
   * terminal), whose own notice replaces it.
   */
  private chatLeft(session: SessionInfo, text: string): void {
    if (this.windowClosing) {
      return;
    }
    for (const t of this.tabs()) {
      if (!t.run && !t.disposed && sessionKey(t.session) === sessionKey(session)) {
        t.notice = text;
        this.postChat(t);
      }
    }
    void vscode.window.showWarningMessage(`The chat with "${session.title}" has ended. ${text}`);
  }

  /**
   * Reads the logs now that `chat`'s process has exited, and once that read is drawn takes what is left of the chat off
   * the tabs that kept it (`ended`): the logged reply has taken its place, or the log never got it. That holds too when
   * the log had not changed, could not be read, or was not drawn.
   */
  private async dropEnded(chat: SessionChat, tabs: readonly TranscriptTab[]): Promise<void> {
    try {
      // Each tab whose log changed has its draw queued by the time this resolves.
      await this.model.reload();
    } catch {
      // The sessions could not be listed; a tab can still read its own log.
      tabs.forEach((t) => this.update(t));
    }
    for (const t of tabs) {
      t.queue = t.queue.then(() => {
        // Another chat may have ended here since, or the tab switched session.
        if (t.ended === chat) {
          t.ended = undefined;
          this.postChat(t);
        }
      });
    }
  }

  /**
   * Takes a chat whose process has exited off the tab once the session has moved on without it (SA-478), in a terminal
   * or another window: the pickers and the next chat then start on what the session last ran with, for anything not
   * picked in the tab (SA-312), and not on what the old chat held. Nothing waits in such a chat: what it could not send
   * went back to the box as its process exited. Its errors stay on the tab, since they may not have been read yet. One
   * whose session did not move on stays, and its next process goes on as the last one did. A chat that never ran goes
   * too once only the session's mode changed, and a fork's that made no fork once the original moved on (SA-821).
   */
  private dropLeftBehind(tab: TranscriptTab): void {
    if (tab.chat instanceof ClaudeChat && !tab.run && (tab.draft ? this.forkLeftBehind(tab, tab.chat) : tab.chat.leftBehind(tab.session) || this.modeMovedOn(tab, tab.chat))) {
      const errors = tab.chat.live.takeErrors();
      tab.keptErrors = errors.length ? errors : undefined;
      void this.retire(tab);
    }
  }

  /** The fork's chat has no process, none it let go of may still make the fork, and the original is not as it started from. */
  private forkLeftBehind(tab: TranscriptTab, chat: ClaudeChat): boolean {
    if (chat.active || tab.draft?.fork?.fork.left.size || !this.forkUnmade(tab)) {
      return false;
    }
    this.takeNewest(tab);
    return pickerSession(tab) !== tab.chatMadeFrom;
  }

  /**
   * A tab with no chat of its own, opened on a session whose ended chat is still finishing its reply (its tab closed,
   * or End chat, mid-reply), shows that chat as its `ending`, as the tab that ran it does: the finishing state, the
   * reply as it streams in, Stop, and Queue on Send. retire() takes it off again once the process has exited. A
   * subagent run's tab has no chat.
   */
  private showEnding(tab: TranscriptTab): void {
    if (tab.disposed || tab.run || tab.chat || tab.ending) {
      return;
    }
    const key = sessionKey(tab.session);
    let found: SessionChat | undefined;
    for (const [chat, c] of this.closing) {
      // The one still replying, if several are exiting; otherwise the last ended.
      if (c.key === key && (!found?.replying || chat.replying)) {
        found = chat;
      }
    }
    tab.ending = found;
  }

  /** Resolves once every ended chat with the session (by key) has exited. */
  private closed(key: string): Promise<void> {
    return Promise.all([...this.closing.values()].filter((c) => c.key === key).map((c) => c.done)).then(() => undefined);
  }

  /** Whether the session has a chat writer: a tab with a process up or a turn pending, or an ended chat still exiting. */
  chatHolds(session: SessionInfo): boolean {
    const key = sessionKey(session);
    return (
      this.tabs().some((t) => !t.run && sessionKey(t.session) === key && !!t.chat?.active) ||
      [...this.closing.values()].some((c) => c.key === key)
    );
  }

  /** Says in a message that the terminal finds the session in Assisted, where a chat with it, its process gone, has yet to. */
  tellStillAssisted(session: SessionInfo): void {
    const key = sessionKey(session);
    for (const t of this.tabs()) {
      const text = !t.run && sessionKey(t.session) === key && t.chat instanceof CopilotChat ? t.chat.stillAssistedInTerminal() : undefined;
      if (text) {
        void vscode.window.showWarningMessage(`About the chat with "${session.title}": ${text}`);
      }
    }
  }

  /**
   * The tab whose chat can pass a message on to one of the session's subagents (SA-279): a Claude Code chat with the
   * session whose process is up. A background subagent lives in that process, so a chat whose process has exited (or
   * one ended and finishing) cannot reach it.
   */
  private relayTab(session: SessionInfo): TranscriptTab | undefined {
    const key = sessionKey(session);
    return this.tabs().find((t) => !t.run && !t.disposed && sessionKey(t.session) === key && t.chat instanceof ClaudeChat && t.chat.pid !== undefined);
  }

  /**
   * Why a run's tab cannot send its subagent a message now, or '' when it can (runMessageBlock). Whether it has ended
   * comes from its own log; whether it runs in the background from the main session's log as its chat's tab last read
   * it, else from the run's meta file.
   */
  private async runBlock(tab: TranscriptTab): Promise<string> {
    return (await this.runState(tab)).send;
  }

  /**
   * Why a run's tab cannot send its subagent a message now (`send`, runMessageBlock) and why it cannot stop it (`stop`,
   * stopBlock), each '' when it can, and whether a stop is on its way (SA-280).
   */
  private async runState(tab: TranscriptTab): Promise<{ send: string; stop: string; stopping: boolean; own?: SubagentProgress }> {
    const run = tab.run;
    if (run?.agentId && sourceOf(tab.session) === 'copilot-cli') {
      // Neither a message nor a Stop can reach a Copilot CLI subagent (SA-343); the header's chip is from the log.
      const own = tab.copilotRuns?.get(run.agentId);
      return own?.finished
        ? { send: RUN_FINISHED_REASON, stop: STOP_FINISHED_REASON, stopping: false, own }
        : { send: COPILOT_RUN_MESSAGE_REASON, stop: COPILOT_RUN_STOP_REASON, stopping: false, ...(own ? { own } : {}) };
    }
    if (!run?.agentId || !isClaude(tab.session)) {
      return { send: RUN_FINISHED_REASON, stop: STOP_FINISHED_REASON, stopping: false };
    }
    tab.runReader ??= new SubagentProgressReader();
    const own = run.file ? await tab.runReader.read(run.file) : undefined;
    const parent = this.relayTab(tab.session);
    const known = parent?.insights?.subagents.find((a) => a.agentId === run.agentId);
    const background = known ? !!known.background : run.background;
    // A background run the main session no longer lists has been reported on or stopped, whatever its own log says.
    // One a resuming process called unfinished is still listed while a process from before its launch holds the
    // session, which may be running it (SA-306). One whose launch a rewind cut has ended too, though the re-read
    // transcript no longer lists it and its own log may lack the interrupt row (SA-439).
    const finished = runEnded({
      ownFinished: !!own?.finished,
      listedBackground: !!known?.background,
      running: parent?.tasks ? unorphaned(parent.tasks, this.holders(tab.session)).some((t) => t.kind === 'agent' && t.id === run.agentId) : undefined,
      cutByRewind: !!parent?.rewoundAgents?.has(run.agentId),
    });
    // A foreground run whose call has its result in the main log has ended too, unless SendMessage resumed it since: then
    // it is one of the tasks that run now, as its Agents row counts them (SA-581).
    const resumed = !!parent?.tasks && liveTasks(this.sessionLive(tab.session), parent.tasks).some((t) => t.kind === 'agent' && t.id === run.agentId);
    const returned = !!known && !known.background && !known.pending && !resumed;
    // While the main session's chat rewinds, a message passed on now would be a turn the rewind cuts (SA-439).
    const key = sessionKey(tab.session);
    const rewinding = this.tabs().some((t) => !t.run && !t.disposed && sessionKey(t.session) === key && !!t.rewinding);
    // The same chat rule as the cards' and rows' Stop (canStopSubagents): none while another process has the session
    // open (SA-302), whose process runs the subagent. A message from here would start a second copy of it (SA-305).
    const elsewhere = this.liveElsewhere(tab.session).length > 0;
    const stop = stopBlock({ finished: finished || returned, elsewhere, chat: !!parent }) ?? '';
    if (finished || returned) {
      this.stopping.delete(`${sessionKey(tab.session)}#${run.agentId}`);
    }
    return {
      send: runMessageBlock({ finished, rewinding, elsewhere, chat: !!parent, background }) ?? '',
      stop,
      stopping: !stop && this.stopping.has(`${sessionKey(tab.session)}#${run.agentId}`),
      // Its own log as read just now: the header's model and effort chip comes from it (SA-281).
      ...(own ? { own } : {}),
    };
  }

  /** Brings a run's message box up to date: whether it can send, and why not. */
  private refreshRunBox(tab: TranscriptTab): void {
    if (!tab.run || tab.disposed || !tab.shown) {
      return;
    }
    // The cards of the runs it started itself: their Stop follows the same chat and the same stops (SA-295).
    this.refreshSubagents(tab);
    if (tab.runBoxQueued) {
      return;
    }
    tab.runBoxQueued = true;
    tab.queue = tab.queue
      .then(async () => {
        tab.runBoxQueued = false;
        if (tab.disposed || !tab.run) {
          return;
        }
        const state = await this.runState(tab);
        if (state.send !== tab.runBlocked) {
          tab.runBlocked = state.send;
          panelPost(tab, { type: 'runMessageState', blocked: state.send });
        }
        this.postRunStop(tab, state);
      })
      .catch(() => undefined);
  }

  /** Sends a run's page its Stop's state when it changed (SA-280). */
  private postRunStop(tab: TranscriptTab, state: { stop: string; stopping: boolean }): void {
    if (tab.runStop?.blocked === state.stop && tab.runStop.stopping === state.stopping) {
      return;
    }
    tab.runStop = { blocked: state.stop, stopping: state.stopping };
    panelPost(tab, { type: 'runStopState', ...tab.runStop });
  }

  /** Every open run of the session: a chat with it started, ended, or read its log again. */
  private refreshRunBoxes(session: SessionInfo): void {
    const key = sessionKey(session);
    for (const t of this.tabs()) {
      if (t.run && sessionKey(t.session) === key) {
        this.refreshRunBox(t);
      }
    }
  }

  /**
   * The run's message box sent `text` (SA-279): the session's chat passes it on to the subagent (sendToSubagent). Checked
   * again first, since things may have changed since the box last heard; refused, the box says why and keeps the text.
   */
  private async runMessage(tab: TranscriptTab, text: unknown): Promise<void> {
    const run = tab.run;
    if (!run || typeof text !== 'string' || !text.trim()) {
      return;
    }
    const blocked = await this.runBlock(tab);
    const chat = blocked || tab.disposed ? undefined : this.relayTab(tab.session)?.chat;
    if (!(chat instanceof ClaudeChat) || !run.agentId) {
      tab.runBlocked = blocked || RUN_NO_CHAT_REASON;
      // The text goes back with the refusal: a page rebuilt since the send no longer has it in its box.
      panelPost(tab, { type: 'runMessageState', blocked: tab.runBlocked, refused: true, text });
      return;
    }
    const name = run.description ? `${subagentName(run)} "${run.description}"` : subagentName(run);
    chat.sendToSubagent(run.agentId, name, text);
    panelPost(tab, { type: 'runMessageSent' });
  }

  /**
   * A subagent's Stop was pressed (SA-280), on its card, row or notice line in the session's tab, or in its own run's
   * view. Checked first, since things may have changed since the page was drawn; then a modal asks, naming it, and only
   * its Stop button goes on. The session's chat in this window stops it (stopTask). Its Stop says "Stopping…"
   * everywhere it shows until Claude Code says it stopped and the logs have it; if it had ended first, a message says so.
   */
  private async stopSubagent(tab: TranscriptTab, agentId: string): Promise<void> {
    const session = tab.session;
    if (!/^[\w-]+$/.test(agentId) || !isClaude(session) || tab.disposed) {
      return;
    }
    const key = `${sessionKey(session)}#${agentId}`;
    if (this.stopping.has(key)) {
      return;
    }
    let name: string;
    let blocked: string;
    if (tab.run?.agentId === agentId) {
      name = stopName(subagentName(tab.run) === 'Subagent' ? undefined : tab.run.agentType, tab.run.description);
      blocked = (await this.runState(tab)).stop;
    } else {
      // One of the session's subagents, or in a run's tab one that run started itself (SA-295).
      const a = tab.insights?.subagents.find((s) => s.agentId === agentId);
      const p = tab.insights ? (await this.subagentProgress(tab, tab.insights))?.get(agentId) : undefined;
      name = stopName(a?.type, a?.description);
      blocked = p?.stop ? '' : p?.running ? this.subagentStopReason(session) : STOP_FINISHED_REASON;
    }
    if (blocked) {
      this.refreshStops(session);
      void vscode.window.showInformationMessage(blocked);
      return;
    }
    const ask = stopConfirm(name);
    const pick = await vscode.window.showWarningMessage(ask.message, { modal: true, detail: ask.detail }, ask.keep, ask.button);
    e2eRecord({ event: 'subagent-stop-confirm', session: session.id, agentId, stop: pick === ask.button });
    if (pick !== ask.button || this.stopping.has(key)) {
      return;
    }
    // The chat may have gone while the modal was open, or another process opened the session: the same rule again.
    const chat = this.canStopSubagents(session) ? this.relayTab(session)?.chat : undefined;
    if (!(chat instanceof ClaudeChat)) {
      this.refreshStops(session);
      void vscode.window.showInformationMessage(this.subagentStopReason(session));
      return;
    }
    this.stopping.add(key);
    this.refreshStops(session);
    const result = await chat.stopTask(agentId);
    if (result === 'not-running') {
      this.stopping.delete(key);
      void vscode.window.showInformationMessage(stopNotRunningNote(name));
    } else {
      // Stopped: "Stopping…" stays until the logs say so (the next read drops the Stop), or for a few seconds at most.
      setTimeout(() => {
        if (this.stopping.delete(key)) {
          this.refreshStops(session);
        }
      }, STOPPING_HOLD_MS).unref?.();
    }
    this.refreshStops(session);
  }

  /**
   * A background shell's Stop was pressed on its Live notice row (SA-294). Checked first, as a subagent's is: the main
   * log must still list it and this window's chat with the session must be up. A modal names it and its command, and
   * only its Stop Shell button goes on. The chat sends stop_task with the shell's task id (stopTask); the row says
   * "Stopping…" until the main log has the stop, and if the shell had ended first, a message says so.
   */
  private async stopShell(tab: TranscriptTab, taskId: string): Promise<void> {
    const session = tab.session;
    if (tab.run || !/^[\w-]+$/.test(taskId) || !isClaude(session) || tab.disposed) {
      return;
    }
    const key = `${sessionKey(session)}#${taskId}`;
    if (this.shellStopping.has(key)) {
      return;
    }
    const shell = tab.tasks?.find((t) => t.kind === 'shell' && t.id === taskId);
    const name = shell?.description ?? 'background shell';
    // The same rule that showed its Stop (SA-301).
    const blocked = this.shellStopBlock(tab, taskId);
    if (blocked) {
      this.refreshStops(session);
      void vscode.window.showInformationMessage(blocked);
      return;
    }
    const ask = shellStopConfirm(name, shell?.command);
    const pick = await vscode.window.showWarningMessage(ask.message, { modal: true, detail: ask.detail }, ask.keep, ask.button);
    e2eRecord({ event: 'shell-stop-confirm', session: session.id, taskId, stop: pick === ask.button });
    if (pick !== ask.button || this.shellStopping.has(key)) {
      return;
    }
    // The chat may have gone while the modal was open, or the shell ended, or another process opened the session: the
    // same rule again.
    const after = this.shellStopBlock(tab, taskId);
    const chat = after ? undefined : this.relayTab(session)?.chat;
    if (!(chat instanceof ClaudeChat)) {
      this.refreshStops(session);
      void vscode.window.showInformationMessage(after || SHELL_STOP_NO_CHAT_REASON);
      return;
    }
    this.shellStopping.add(key);
    this.refreshStops(session);
    const result = await chat.stopTask(taskId);
    if (result === 'not-running') {
      this.shellStopping.delete(key);
      void vscode.window.showInformationMessage(shellNotRunningNote(name));
    } else {
      // Stopped: "Stopping…" stays until the main log's next read drops the row, or for a few seconds at most.
      setTimeout(() => {
        if (this.shellStopping.delete(key)) {
          this.refreshStops(session);
        }
      }, STOPPING_HOLD_MS).unref?.();
    }
    this.refreshStops(session);
  }

  /**
   * Stop Them and Rewind's stops (SA-421): each of `shells` stopped by the chat as its own Stop Shell does (stopTask),
   * all at once, its row saying "Stopping…" meanwhile. Resolves how many Claude Code said it stopped.
   */
  private async stopForRewind(tab: TranscriptTab, chat: ClaudeChat, shells: RunningTask[]): Promise<number> {
    const session = tab.session;
    const keys = shells.map((t) => `${sessionKey(session)}#${t.id}`);
    keys.forEach((k) => this.shellStopping.add(k));
    this.refreshStops(session);
    e2eRecord({ event: 'rewind', session: session.id, phase: 'stop', taskIds: shells.map((t) => t.id) });
    const results = await Promise.all(shells.map((t) => chat.stopTask(t.id)));
    results.forEach((r, i) => {
      if (r === 'not-running') {
        this.shellStopping.delete(keys[i]);
      }
    });
    // Stopped: "Stopping…" stays until the main log's next read drops the row, or for a few seconds at most.
    setTimeout(() => {
      if (keys.map((k) => this.shellStopping.delete(k)).some(Boolean)) {
        this.refreshStops(session);
      }
    }, STOPPING_HOLD_MS).unref?.();
    this.refreshStops(session);
    return results.filter((r) => r === 'stopped').length;
  }

  /** Every open tab of the session draws its subagents' and shells' Stops again: one was pressed, or settled (SA-280). */
  private refreshStops(session: SessionInfo): void {
    const key = sessionKey(session);
    for (const t of this.tabs()) {
      if (sessionKey(t.session) !== key || t.disposed) {
        continue;
      }
      if (t.run) {
        this.refreshRunBox(t);
      } else {
        // A shell's Stop is in the notice alone (SA-294); refreshSubagents redraws the notice too, once it has read.
        this.postLive(t);
        this.refreshSubagents(t);
      }
    }
  }

  /**
   * Messages for subagents of `session` that the main chat took back unsent (Stop, Edit or Remove on the queued bubble,
   * the chat ended, Claude Code exited or would not start). Each goes back to its run's open view, which says it was not
   * sent and puts the text back in its box; with no such view open it is dropped, with a line in the output log.
   */
  private relayUnsent(session: SessionInfo, relays: readonly RelayUnsent[]): void {
    const key = sessionKey(session);
    const { back, dropped } = routeRelaysUnsent(
      session.id,
      relays,
      (agentId) => this.tabs().find((t) => t.run?.agentId === agentId && !t.disposed && sessionKey(t.session) === key),
      () => ++this.runUnsentSeq,
    );
    for (const { run, unsent } of back) {
      // Kept, and drawn into the page again or posted again when it loads, until the page says it has it: the page may
      // be rebuilt meanwhile.
      (run.runUnsent ??= []).push(unsent);
      panelPost(run, { type: 'runMessageUnsent', ...unsent });
    }
    dropped.forEach(logChat);
  }

  /** What the session's chat has running in the background, by name; empty when nothing does (Copilot CLI only). */
  chatBackground(session: SessionInfo): string {
    const key = sessionKey(session);
    return taskNames(this.tabs().flatMap((t) => (!t.run && sessionKey(t.session) === key && t.chat?.status.background) || []));
  }

  /** Whether a chat with the session is in the middle of a reply: a tab's, or one ended and finishing its last turn. */
  chatReplying(session: SessionInfo): boolean {
    const key = sessionKey(session);
    return (
      this.tabs().some((t) => !t.run && sessionKey(t.session) === key && !!t.chat?.replying) ||
      [...this.closing].some(([chat, c]) => c.key === key && chat.replying)
    );
  }

  /**
   * Continue in terminal (SA-218): carries on with a Claude Code session in a terminal, from its tab's ⌃ menu; a Copilot
   * CLI session too (SA-335). The extension ends the chat (asking only while a reply runs) and starts the CLI as a
   * terminal's own process; the session is then out until that process ends, and every tab of it says so and offers the
   * way back. A terminal that already had the session is only brought forward: it was not opened from here, so nothing
   * comes back from it.
   */
  private async continueInTerminal(tab: TranscriptTab): Promise<void> {
    const session = tab.session;
    const copilot = sourceOf(session) === 'copilot-cli';
    if (tab.run || tab.draft || tab.disposed || !(isClaude(session) || copilot) || !this.hooks.continueInTerminal) {
      return;
    }
    const key = sessionKey(session);
    const out = this.terminalOut.get(key);
    if (out && out.terminal.exitStatus === undefined && !out.ended) {
      out.terminal.show();
      return;
    }
    if (out) {
      // Its terminal has ended (or is ending): the session is not in it any longer.
      this.terminalEnded(out.terminal, true);
    }
    // The tab's own picks go with it; a mode does not, as the terminal may be where the user goes to change it.
    // With nothing picked, the model and level the pickers show: the tab's chat's, or those the session last ran on
    // (SA-312, SA-478).
    // A Copilot CLI tab passes its model pick, or the session's last selected model (SA-334), but not its effort pick
    // (SA-338 left that to SA-388); an id that is not safe on a command line is dropped here and again where the
    // terminal's arguments are built.
    const probed: Probed = (m) => this.defaultsProber.answer(m);
    const copilotModel = copilot ? chatModelFlag(tab) : undefined;
    const overrides = copilot
      ? isCopilotModel(copilotModel)
        ? { model: copilotModel }
        : {}
      :{ model: chatModelFlag(tab, probed), effort: chatEffortFlag(tab, seedEffort(tab, shownDefaults(tab, probed))) };
    // With terminalLocation `editor`, the terminal opens as an editor tab beside this one (SA-219), so going between the
    // two is a tab click.
    const started = await this.hooks.continueInTerminal(session, overrides, () => (tab.disposed ? undefined : tab.panel));
    if (!started || started === 'shown') {
      return;
    }
    this.terminalOut.set(key, { key, session, terminal: started, since: Date.now(), tab });
    // What a tab's own notice said (a terminal that exited at once, say) no longer holds once the session is out again.
    for (const t of this.tabs()) {
      if (!t.run && sessionKey(t.session) === key) {
        t.notice = undefined;
      }
    }
    if (!this.terminalOutPoll) {
      this.terminalOutPoll = setInterval(() => {
        for (const o of [...this.terminalOut.values()]) {
          if (o.terminal.exitStatus !== undefined) {
            this.terminalEnded(o.terminal);
          }
        }
      }, TERMINAL_OUT_POLL_MS);
      this.terminalOutPoll.unref?.();
    }
    this.postSessionChat(key);
  }

  /**
   * Back to chat here on the notice of a session out in a terminal (SA-218). An idle Claude Code there is sent /exit; a
   * busy one is asked about first: exit once its turn is done, or close the terminal now. Either way the session comes
   * back only once that process has ended (terminalEnded), so two processes never hold it. A terminal already gone just
   * brings the session back.
   */
  private async backToChat(tab: TranscriptTab): Promise<void> {
    const session = tab.session;
    const key = sessionKey(session);
    const out = this.terminalOut.get(key);
    if (!out) {
      this.postChat(tab);
      return;
    }
    if (out.terminal.exitStatus !== undefined || !this.hooks.terminalFor?.(session)) {
      this.terminalEnded(out.terminal, true);
      return;
    }
    if (out.ended || out.exiting === 'whenDone' || (out.exiting === 'exit' && !out.stuck)) {
      // Already on its way back.
      return;
    }
    if (!isClaude(session)) {
      // Copilot CLI records no busy state to ask about (SA-335): /exit goes at once, and the stuck notice says what to
      // do if it was mid-reply and has not exited.
      this.exitTerminal(out);
      return;
    }
    await this.hooks.live?.refresh();
    const busy = () => this.liveElsewhere(session).some((p) => p.status === 'busy');
    if (this.terminalOut.get(key) !== out) {
      return;
    }
    if (!busy()) {
      this.exitTerminal(out);
      return;
    }
    const WHEN_DONE = 'Exit When Done';
    const NOW = 'Close Terminal Now';
    const choice = await vscode.window.showWarningMessage(
      `Claude Code is still working in the terminal on "${session.title}". Exit it once this turn is done, or close the terminal now (the turn stops where it is).`,
      { modal: true },
      WHEN_DONE,
      NOW,
    );
    if (this.terminalOut.get(key) !== out) {
      // It ended meanwhile, and the session is back already.
      return;
    }
    if (choice === NOW) {
      out.exiting = 'exit';
      this.postSessionChat(key);
      out.terminal.dispose();
      return;
    }
    if (choice !== WHEN_DONE) {
      return;
    }
    out.exiting = 'whenDone';
    this.postSessionChat(key);
    const idle = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Waiting for Claude Code in the terminal to finish its turn on "${session.title}"…`, cancellable: true },
      (_progress, token) =>
        new Promise<boolean>((resolve) => {
          const subs: { dispose(): void }[] = [];
          let done = false;
          const timer = setInterval(() => {
            check();
            void this.hooks.live?.refresh();
          }, TERMINAL_OUT_POLL_MS);
          const finish = (value: boolean) => {
            if (done) {
              return;
            }
            done = true;
            clearInterval(timer);
            subs.forEach((s) => s.dispose());
            resolve(value);
          };
          const check = () => {
            if (this.terminalOut.get(key) !== out || out.ended || out.terminal.exitStatus !== undefined) {
              // The terminal ended while its turn ran (closed, or its process exited): nothing is left to type /exit into.
              finish(false);
            } else if (!busy()) {
              finish(true);
            }
          };
          subs.push(token.onCancellationRequested(() => finish(false)));
          if (this.hooks.live) {
            subs.push(this.hooks.live.onDidChange(check));
          }
          check();
        }),
    );
    if (this.terminalOut.get(key) !== out || out.ended) {
      return;
    }
    if (out.terminal.exitStatus !== undefined) {
      // Ended during the wait, and nothing has said so yet: the session comes back the usual way.
      this.terminalEnded(out.terminal);
      return;
    }
    if (!idle) {
      // Cancelled: the session stays in the terminal.
      out.exiting = undefined;
      this.postSessionChat(key);
      return;
    }
    this.exitTerminal(out);
  }

  /** Types /exit into the terminal the session is out in, then its Enter, and says so if it has not exited a while later. */
  private exitTerminal(out: TerminalOut): void {
    if (out.ended || out.terminal.exitStatus !== undefined || this.terminalOut.get(out.key) !== out) {
      // Ended already: typing into it could throw, and terminalEnded brings the session back.
      return;
    }
    out.exiting = 'exit';
    out.stuck = false;
    out.terminal.sendText('/exit', false);
    setTimeout(() => {
      if (this.terminalOut.get(out.key) === out && !out.ended && out.terminal.exitStatus === undefined) {
        out.terminal.sendText('\r', false);
      }
    }, TERMINAL_EXIT_ENTER_MS);
    clearTimeout(out.timer);
    out.timer = setTimeout(() => {
      if (this.terminalOut.get(out.key) === out) {
        out.stuck = true;
        this.postSessionChat(out.key);
      }
    }, TERMINAL_EXIT_WAIT_MS);
    out.timer.unref?.();
    this.postSessionChat(out.key);
  }

  /**
   * A terminal closed or its process ended (SA-218). If a session was out in it, the session comes back to Chat here:
   * every tab of it reads Claude Code's settings again, so the pickers' defaults show what the terminal changed (a
   * value picked in the tab stays picked), and the tab it went out from comes forward with Chat here picked. `quiet`:
   * Back to chat here found it gone, so its ending is not news. A process that ended at once by itself, or failed, is.
   */
  terminalEnded(terminal: vscode.Terminal, quiet = false): void {
    for (const out of [...this.terminalOut.values()]) {
      if (out.terminal !== terminal || out.ended) {
        continue;
      }
      clearTimeout(out.timer);
      const code = terminal.exitStatus?.code;
      // News unless Back to chat here asked for it or the user closed it: an end within moments of the start, with or
      // without a code (VS Code gives none when the launch itself fails), or a failing code at any time.
      const byHand = terminal.exitStatus?.reason === TERMINAL_EXIT_BY_USER;
      const early =
        !quiet &&
        !out.exiting &&
        !byHand &&
        ((code !== undefined && code !== 0) || Date.now() - out.since < TERMINAL_EARLY_EXIT_MS);
      out.ended = { early, code };
      if (!early && terminal.exitStatus !== undefined) {
        // Its process has ended, so its tab goes too (SA-219); VS Code closes it itself after a clean exit, and this
        // makes sure. One that failed stays, so what it printed can still be read beside the tab's note.
        terminal.dispose();
      }
      this.postSessionChat(out.key);
      void this.settleTerminalEnd(out);
    }
  }

  /**
   * The second half of terminalEnded: a terminal closed by hand (or by Close Terminal Now) kills its Claude Code, which
   * can take a moment to go, and a process killed leaves its registry entry behind until the scan finds its pid gone.
   * Until the scan shows no terminal process with the session, for up to TERMINAL_GONE_WAIT_MS, the tab still says it is
   * waiting, so a message sent the moment it comes back is not asked about as a second writer.
   */
  private async settleTerminalEnd(out: TerminalOut): Promise<void> {
    const until = Date.now() + TERMINAL_GONE_WAIT_MS;
    for (;;) {
      await this.hooks.live?.refresh();
      const held = this.liveElsewhere(out.session).some((p) => whereLive(p) === 'in a terminal');
      if (!held || Date.now() >= until || this.terminalOut.get(out.key) !== out) {
        break;
      }
      await new Promise((r) => setTimeout(r, TERMINAL_GONE_POLL_MS));
    }
    if (this.terminalOut.get(out.key) !== out) {
      // Gone out again meanwhile (Continue in terminal on a new terminal): that one has the session now.
      return;
    }
    const key = out.key;
    this.terminalOut.delete(key);
    const { early, code } = out.ended ?? { early: false };
    for (const t of this.tabs()) {
      if (!t.run && !t.disposed && t.draft?.fork && sessionKey(pickerSession(t)) === key) {
        // A fork of the session, not started yet: its pickers start where the session's own do.
        this.rereadDefaults(t);
        this.postChatState(t);
      }
      if (t.run || t.disposed || sessionKey(t.session) !== key) {
        continue;
      }
      // What the terminal changed in Claude Code's settings shows on the pickers' defaults; picks made here stay.
      // The mode the session last ran in may be the terminal's now (SA-312).
      this.rereadDefaults(t);
      if (early && t === out.tab) {
        t.notice = terminalNotices(t.session).exited(code);
      } else if (t.notice && TERMINAL_HELD_NOTICES.has(t.notice)) {
        // Set while the session was in the terminal and hidden behind its notice: it no longer holds (Done when: the
        // notice is gone once the session is back).
        t.notice = undefined;
      }
      this.postChat(t);
      this.postLive(t);
    }
    const tab = out.tab;
    if (!tab.disposed && sessionKey(tab.session) === key) {
      // The tab takes the keyboard, and its page puts it in the box once it has it.
      tab.panel.reveal(tab.panel.viewColumn, false);
      panelPost(tab, { type: 'backHere' });
    }
    if (!this.terminalOut.size && this.terminalOutPoll) {
      clearInterval(this.terminalOutPoll);
      this.terminalOutPoll = undefined;
    }
  }

  /** Draws the chat part and the Live notice of every tab of the session again. */
  private postSessionChat(key: string): void {
    for (const t of this.tabs()) {
      if (!t.run && !t.disposed && sessionKey(t.session) === key) {
        this.postChat(t);
        this.postLive(t);
      }
    }
  }

  /**
   * Ends every chat with the session, so it can be resumed elsewhere; resolves once every process has exited. `stop`
   * interrupts a running reply (also one already finishing); otherwise the reply finishes first.
   */
  async endChat(session: SessionInfo, stop = false): Promise<void> {
    const key = sessionKey(session);
    const end = stop ? (c: SessionChat) => c.stopNow() : undefined;
    const tabs = this.tabs().filter((t) => !t.run && sessionKey(t.session) === key);
    for (const t of tabs) {
      // A message waiting to start a new chat would take the session straight back: it returns to the box instead.
      if (t.waiting) {
        const messages = t.waiting;
        t.waiting = undefined;
        t.notice = undefined;
        this.postChat(t);
        panelPost(t, restoreMessages(messages));
      }
      // So would a pending Remote Control start: it is dropped, and a typed `/rc` goes back to an empty box.
      if (t.remoteStarting) {
        const text = t.remoteStarting.text;
        t.remoteStarting = undefined;
        this.postChat(t);
        if (text) {
          panelPost(t, { type: 'chatRestore', text, ifEmpty: true });
        }
      }
    }
    const ending = tabs.map((t) => this.endTabChat(t, end));
    if (stop) {
      for (const [chat, c] of this.closing) {
        if (c.key === key) {
          void chat.stopNow();
        }
      }
    }
    await Promise.all(ending);
    await this.closed(key);
  }

  /** The window is closing (dispose): an ended chat's exit reads no log any more. */
  private windowClosing = false;

  /**
   * Ends every chat process (the window is closing): a running reply gets `turnGraceMs` to finish and is then
   * interrupted, and a process not gone `graceMs` after its stdin closed is killed. Also covers the chats already
   * shutting down, from tabs closed or chats ended just before, and waits for all of them.
   */
  dispose(turnGraceMs = 1500, graceMs = 1500): Promise<void> {
    this.windowClosing = true;
    if (this.zoomTimer) {
      // A zoom the wheel made just before the window closed is still kept.
      clearTimeout(this.zoomTimer);
      void this.writeZoom();
    }
    clearInterval(this.usageLookTimer);
    clearInterval(this.terminalOutPoll);
    this.editorTracker?.dispose();
    this.editorTracker = undefined;
    for (const out of this.terminalOut.values()) {
      clearTimeout(out.timer);
    }
    this.usageChecker.dispose();
    this.commandsProber.dispose();
    this.defaultsProber.dispose();
    this.diffs.dispose();
    // Keep-warm stops with the window: a running ping is stopped, and the notes other windows read are written (and
    // waited for here, so they land before the host goes). The writes and the ping's exit share one limit, so a write
    // that never settles cannot hold window close either.
    this.keepWarm.dispose();
    const keepWarm = Promise.race([
      Promise.all([...this.keepWarmWrites, ...this.pingExits]),
      new Promise<void>((r) => setTimeout(r, KEEP_WARM_CLOSE_WAIT_MS).unref?.()),
    ]);
    for (const chat of [...this.closing.keys()]) {
      void chat.dispose(turnGraceMs, graceMs);
    }
    for (const t of this.tabs()) {
      void this.retire(t, (c) => c.dispose(turnGraceMs, graceMs));
    }
    return Promise.all([...[...this.closing.values()].map((c) => c.done), keepWarm]).then(() => undefined);
  }

  private get codiconsUri() {
    return vscode.Uri.joinPath(this.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
  }

  private get mediaUri() {
    return vscode.Uri.joinPath(this.extensionUri, 'media');
  }

  /** Rebuilds the whole page, after whatever draw of this tab is already under way. */
  private render(tab: TranscriptTab): Promise<void> {
    tab.queue = tab.queue.then(() => this.draw(tab, true));
    return tab.queue;
  }

  /**
   * Brings the page up to date with its log if the log changed since the page was drawn: new and changed entries go
   * to the page in place, so its scroll position, message box and expanded blocks stay as they are.
   */
  private update(tab: TranscriptTab): void {
    if (tab.updateQueued || tab.disposed) {
      return;
    }
    tab.updateQueued = true;
    tab.queue = tab.queue.then(() => {
      tab.updateQueued = false;
      return this.draw(tab, false);
    });
  }

  /** Never rejects, so one failed draw does not stop the tab's later ones. */
  private async draw(tab: TranscriptTab, full: boolean): Promise<void> {
    try {
      await this.drawUnsafe(tab, full);
    } catch (err) {
      if (full) {
        vscode.window.showErrorMessage(`Could not show the transcript: ${(err as Error).message}`);
      }
    }
  }

  private async drawUnsafe(tab: TranscriptTab, full: boolean): Promise<void> {
    if (tab.disposed && !full) {
      return;
    }
    const { panel, run } = tab;
    // A new session's tab has no log yet: it is drawn empty, and only in full (adopt draws it from its log).
    const draft = !!tab.draft && !run;
    // A fork that has not started is drawn from the original's log, and follows it until the first message.
    const fork = draft ? tab.draft?.fork : undefined;
    if (draft && !full && !(fork && this.forkWaits(tab))) {
      return;
    }
    let moved = !!fork && this.takeNewest(tab);
    const working = !!fork && this.atWork(fork.from);
    const file = run?.file ?? pickerSession(tab).filePath;
    const sig = draft && !fork ? '' : `${logSignature(await fs.stat(file).catch(() => undefined))}${working ? ' at work' : ''}`;
    if (!full) {
      // A tab whose log did not change is left alone; so is one not drawn yet, which a full draw is on its way to.
      if (!tab.shown || tab.shown.file !== file) {
        return;
      }
      if (tab.shown.sig === sig) {
        // The log is as this tab drew it, but the model may have read it later than the tab did: a new session's
        // name appended between the model's read and the tab's adopt draw (SA-405), or a turn in another mode
        // (SA-816). The tab's title and pickers follow the model.
        if (!run) {
          moved = this.takeNewest(tab) || moved;
          panel.title = tab.session.title;
          this.dropLeftBehind(tab);
          if (moved) {
            this.postChatState(tab);
          }
        }
        return;
      }
      // The session's stats come from the model, which has re-read the log by the time it fires.
      if (!run) {
        this.takeNewest(tab);
      }
    }
    this.dropLeftBehind(tab);
    const session = tab.session;
    if (full) {
      // The preview tab switches sessions, and with them sources.
      const claudeCode = vscode.extensions.getExtension('anthropic.claude-code');
      panel.iconPath = run
        ? new vscode.ThemeIcon('hubot')
        : isClaude(session) && claudeCode
          ? vscode.Uri.joinPath(claudeCode.extensionUri, 'resources', 'claude-logo.svg')
          : new vscode.ThemeIcon(isClaude(session) ? 'comment-discussion' : SOURCES[sourceOf(session)].icon);
    }
    let entries: TranscriptEntry[];
    let pullRequests: Set<string> | undefined;
    let bySubagents: SubagentWork | undefined;
    let runs: SubagentRun[] = [];
    let logText = '';
    let wokenTasks: RunningTask[] | undefined;
    tab.copiedRuns = undefined;
    try {
      if (draft && !fork) {
        entries = [];
        tab.tasks = undefined;
        tab.copilotRuns = undefined;
      } else if (run?.file && run.agentId && sourceOf(session) === 'copilot-cli') {
        // A Copilot CLI run's records are in the session's own log (SA-343): its view is the records with its agent id.
        const raw = await fs.readFile(run.file);
        const progress = new Map<string, SubagentProgress>();
        entries = parseCopilotTranscript(raw.toString('utf8'), { agentId: run.agentId, progress, pullRequests: (pullRequests = new Set()) });
        tab.copilotRuns = progress;
        tab.tasks = undefined;
      } else if (run?.file) {
        // The run's own log, with the runs it started itself as their cards (SA-295), so a running one can be stopped
        // from here as from the session's view; and what it launched in the background with no word of ending.
        // Read as bytes, so the prompts' images can be placed in them (fixImageRanges).
        const nested = isClaude(session) && run.agentId ? await readNestedRuns(session.filePath, session.id, run.agentId, this.model.subagentLogs) : [];
        const raw = await fs.readFile(run.file);
        const tracker = trackTasks({ sidechain: true });
        entries = parseTranscript(raw.toString('utf8'), { sidechain: true, sessionId: session.id, subagents: nested, onRecord: tracker.add, completed: tracker.completed });
        fixImageRanges(raw, entries);
        tab.tasks = tracker.tasks();
      } else {
        const from = pickerSession(tab);
        const shownRuns = isClaude(from) ? await readShownRuns(from, originalsOf(from, this.model.allSessions).originals, this.model.subagentLogs) : undefined;
        tab.copiedRuns = shownRuns?.copied;
        const raw = await fs.readFile(from.filePath);
        const began = Date.now();
        const text = raw.toString('utf8');
        const extent = fork && forkExtent(fork.fork, { text, working });
        // A point that was picked cuts here also when it can't be forked at any more, or the tab would show all of the original.
        const until = fork?.fork.point?.before ?? (extent && 'point' in extent ? extent.point?.before : undefined);
        const read = parseTranscriptAndTasks(from, text, shownRuns?.runs, until);
        entries = read.entries;
        pullRequests = read.pullRequests;
        tab.copilotRuns = read.copilotRuns;
        fixImageRanges(raw, entries);
        const tasks = read.tasks && (await settleWaitingFromDisk(read.tasks, from.filePath, from.id, (log) => this.model.subagentLogs.waiting(log)));
        if (fork && extent) {
          // The original's runs and shells stay with it, so none is this tab's. Nor may its text take the first message
          // out of the chat's pending part (forget).
          tab.tasks = undefined;
          fork.notice =
            'refused' in extent
              ? extent.refused
              : forkNotice({
                  leavesOut: extent.leavesOut,
                  background: liveTasks(this.sessionLive(from), tasks ?? []).length > 0,
                  loop: extent.state.loop,
                  goal: extent.state.goal,
                  picked: !!fork.fork.point,
                  half: extent.state.point?.half,
                  compacted: extent.state.point?.compacted,
                  missing: fork.missing,
                });
          fork.readAfter = Date.now() + Math.max(FORK_READ_PAUSE_MS, FORK_READ_PAUSE_TIMES * (Date.now() - began));
        } else {
          // Not of a fork that has not started, nor of the runs a fork copied: their files and commits are the original's.
          runs = shownRuns?.own ?? [];
          bySubagents = subagentWork(runs, entries, from.id);
          logText = text;
          tab.tasks = tasks;
          wokenTasks = read.tasks?.filter((t) => !tasks?.some((s) => s.id === t.id));
          tab.rewoundAgents = read.cutByRewind;
        }
      }
    } catch (err) {
      // A live update that cannot read the log (moved, mid-rewrite) keeps the page as it is.
      if (full) {
        vscode.window.showErrorMessage(`Could not read ${run ? "the subagent run's" : 'session'} log: ${(err as Error).message}`);
      }
      return;
    }
    tab.wokenTasks = wokenTasks;
    const insights = collectInsights(entries, pullRequests);
    insights.bySubagents = bySubagents;
    // A Copilot CLI session's to-dos are in its database, not its log (SA-389); an update_todo list from the log stands
    // where there is no database to read.
    const dbTodos = draft ? undefined : copilotDbTodos(session, run);
    if (dbTodos) {
      insights.todos = dbTodos;
    }
    tab.todos = run || !canChatHere(session) ? undefined : dbTodos ? TodoTracker.fromList(dbTodos) : todoTracker(entries);
    const liveNow = (tab.chat ?? tab.ending ?? tab.ended)?.live;
    tab.todosRead = liveNow instanceof CopilotLive ? liveNow.todosChanged : undefined;
    // A shell that ended in the background may have been a commit or an amend.
    const shells = (tab.tasks ?? []).filter((t) => t.kind === 'shell').map((t) => t.id);
    await resolveQuietCommits(tab, session, insights, [historyMark(entries, runs), ...shells].join(' '), full);
    if (tab.disposed && !full) {
      return;
    }
    tab.insights = insights;
    const subagentProgress = await this.subagentProgress(tab, insights);
    const showThinking = vscode.workspace.getConfiguration('claudeSessions').get<boolean>('showThinking', false);
    const webview = panel.webview;
    const name = run ? subagentName(run) : '';
    panel.title = run ? `${name}: ${run.description ?? session.title}` : session.title;
    if (!run && isClaude(session)) {
      // Opening a transcript while the figures are old checks at once (not a minute later), so the page starts as checking.
      this.autoCheckLimits();
    }
    const menu = !run && canChatHere(session) ? this.commandsMenu(session) : undefined;
    // A run's message box (SA-279): whether it can send now, and why not.
    const runState = run ? await this.runState(tab) : undefined;
    const runBlocked = runState?.send;
    const runStop = runState ? { blocked: runState.stop, stopping: runState.stopping } : undefined;
    // What the log now records leaves the chat's pending part, and an ended chat's. Nothing is awaited from here until
    // the page is brought up to date, so no redraw of the pending part in between leaves a message out of both.
    const pending = livePieces(tab);
    const shownChat = tab.chat ?? tab.ending;
    const forgot = [tab.ended, shownChat].filter((c) => c?.live.forget(logText)).length > 0;
    const fromLive = tab.shown ? tookLivePlace(entries, tab.shown.blocks.length, pending, livePieces(tab)) : [];
    const options: HtmlOptions = {
      subagent: run
        ? { name, agentId: run.agentId ?? '', agentType: run.agentType, description: run.description, blocked: runBlocked, unsent: tab.runUnsent, stop: runStop, model: runState?.own, back: this.backFrom(tab)?.title }
        : undefined,
      showThinking,
      lineWidth: lineWidthSetting(),
      pinHeader: pinHeaderSetting(),
      questionLayout: questionLayoutSetting(),
      zoom: this.zoom,
      sideWidth: sideWidthSetting(),
      composerTarget: this.composerTarget(sourceOf(session)),
      // A rebuilt page starts with the chat as it stands, since a message posted while it loads can be lost.
      chat:
        !run && canChatHere(session)
          ? {
              mode: tab.chatMode,
              live: this.pendingHtml(tab),
              state: this.chatState(tab, shownChat?.status),
              todos: chatTodos(tab),
              commands: menu?.commands,
              commandsProvisional: menu?.provisional,
              commandsAsk: menu?.ask,
            }
          : undefined,
      liveNotice: run ? undefined : this.liveHtml(tab),
      limits: !run && isClaude(session) ? { view: this.currentLimitsView(), checking: this.usageChecker.busy, spend: this.currentSpend() } : undefined,
      keepWarm: !run && !draft && isClaude(session) ? { view: this.keepWarmViewFor(session) } : undefined,
      draft: fork ? 'fork' : draft,
      adoptedFrom: tab.adoptedFrom,
      highlight: tab.highlight,
      preview: tab.preview,
      insights,
      vaultServer: this.vaultServerFor(tab),
      vaultItems: this.vaultItemsFor(tab),
      forks: this.forksFor(tab),
      subagentProgress,
      hasClaudeCode: this.hasClaudeCode(),
      cspSource: webview.cspSource,
      codiconCss: webview.asWebviewUri(vscode.Uri.joinPath(this.codiconsUri, 'codicon.css')).toString(),
      css: webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, 'transcript.css')).toString(),
      js: webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, 'transcript.js')).toString(),
      mentionsJs: webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, 'mentions.js')).toString(),
      askStateJs: webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, 'askState.js')).toString(),
      resetTextJs: webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, 'resetText.js')).toString(),
      tooltipJs: webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, 'tooltip.js')).toString(),
      tooltipCss: webview.asWebviewUri(vscode.Uri.joinPath(this.mediaUri, 'tooltip.css')).toString(),
      hoverDelay: hoverDelay(),
      reduceMotion: reduceMotionSetting(),
    };
    const parts = pageParts(session, entries, options);
    const shown = tab.shown;
    if (full || !shown || shown.shape !== parts.shape) {
      webview.html = buildPage(session, options, parts, fromLive);
      tab.pageSetAt = Date.now();
      // Drawn once with it: the page has moved what was typed in its box to the session's own key.
      tab.adoptedFrom = undefined;
    } else {
      webview.postMessage(liveUpdate(shown.blocks, parts, fromLive));
      if (options.liveNotice !== undefined && options.liveNotice !== tab.liveHtml) {
        // A subagent or shell finished (or started) in the log just read.
        webview.postMessage({ type: 'liveElsewhere', html: options.liveNotice });
      }
      if (runBlocked !== undefined && runBlocked !== tab.runBlocked) {
        // The run ended in the log just read.
        webview.postMessage({ type: 'runMessageState', blocked: runBlocked });
      }
      if (runStop && (runStop.blocked !== tab.runStop?.blocked || runStop.stopping !== tab.runStop?.stopping)) {
        webview.postMessage({ type: 'runStopState', ...runStop });
      }
    }
    tab.runBlocked = runBlocked;
    tab.runStop = runStop;
    tab.liveHtml = options.liveNotice;
    tab.sideHtml = parts.side;
    tab.vaultDrawn = { chipsBase: parts.chipsBase, chips: parts.chips, keys: vaultKeys(options.vaultItems) };
    tab.forksDrawn = forksHtml(options.forks);
    tab.shown = { file, sig, blocks: parts.blocks, shape: parts.shape };
    tab.drawn = subagentProgress?.size ? { entries, showThinking, running: runningKey(entries, subagentProgress), subagent: options.subagent } : undefined;
    tab.images = { file, byId: promptImages(entries) };
    tab.edits = { file, calls: editDiffCalls(entries), changes: changesByFile(entries) };
    this.watchRun(tab);
    this.watchSubagents(tab);
    if (!run && isClaude(session)) {
      // What the session's log now says of its background subagents decides whether their open runs can be sent to.
      this.refreshRunBoxes(session);
    }
    if ((forgot || fork) && !full && shown && shown.shape === parts.shape) {
      // Right after the update that brought the same messages in from the log, so nothing shows twice. For a fork, what
      // its notice says may have changed.
      this.postChat(tab);
    } else if (!full && !run) {
      // The log may name another model or level than before (a turn in a terminal, say), which the pickers and the next
      // chat start on (SA-478). A page set anew asks for its state itself.
      this.postChatState(tab);
    }
  }

  /**
   * A subagent run's log sits below the session's folder, where the extension's watcher does not look, so a tab
   * showing one watches the file itself.
   */
  private watchRun(tab: TranscriptTab): void {
    const file = tab.disposed ? undefined : tab.run?.file;
    if (tab.watcher?.file === file) {
      return;
    }
    tab.watcher?.disposable.dispose();
    tab.watcher = undefined;
    if (!file) {
      return;
    }
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(path.dirname(file)), path.basename(file)));
    let timer: NodeJS.Timeout | undefined;
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(() => this.update(tab), RUN_UPDATE_DELAY);
    };
    watcher.onDidChange(changed);
    watcher.onDidCreate(changed);
    tab.watcher = {
      file,
      disposable: {
        dispose: () => {
          clearTimeout(timer);
          watcher.dispose();
        },
      },
    };
  }

  /**
   * A running subagent writes only its own log, below the session's folder, where the extension's watcher does not
   * look; a session tab whose details list subagents (any Agent call) watches those logs, so their rows follow along.
   * A run's tab with Agent calls of its own does the same for the runs it started itself (SA-302): while it waits on a
   * foreground one its own log does not change, so only the nested run's log moves that card's step and tokens on.
   * The session's other runs share the folder and are left alone: their meta files name another parent.
   */
  private watchSubagents(tab: TranscriptTab): void {
    const session = tab.session;
    const run = tab.run;
    const watch = !tab.disposed && isClaude(session) && !!tab.insights?.subagents.length && (!run || (!!run.agentId && !!run.file));
    const key = watch ? (run?.file ?? session.filePath) : undefined;
    if (tab.subWatcher?.key === key) {
      return;
    }
    if (tab.subWatcher) {
      // Another session's logs (the preview tab switched): the old ones need not be followed any more.
      tab.progress = undefined;
      tab.subWatcher.disposable.dispose();
      tab.subWatcher = undefined;
    }
    if (!key) {
      return;
    }
    const base = vscode.Uri.file(path.dirname(session.filePath));
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, `${session.id}/subagents/*.jsonl`));
    /** The page is drawn again, not only its rows, so runs it has not tied to their Agent call yet are taken in. */
    const redraw = () => {
      if (tab.shown) {
        tab.shown.sig = '';
      }
      this.update(tab);
    };
    let unlinked = false;
    const refresh = debounceWithMaxWait(
      () => {
        const full = unlinked;
        unlinked = false;
        if (full) {
          redraw();
        } else {
          this.refreshSubagents(tab);
        }
      },
      RUN_UPDATE_DELAY,
      RUN_UPDATE_MAX_WAIT,
    );
    const changed = (uri?: vscode.Uri) => {
      // A log whose run the rows do not know yet (its meta file came after its first line, say): only a full draw
      // links it to its Agent call; the rows alone would never show it.
      const agentId = uri && /^agent-([\w-]+)\.jsonl$/.exec(path.basename(uri.fsPath))?.[1];
      if (agentId && !tab.insights?.subagents.some((a) => a.agentId === agentId)) {
        unlinked = true;
      }
      refresh.call();
    };
    let metaWatcher: vscode.FileSystemWatcher | undefined;
    if (run?.agentId) {
      const parent = run.agentId;
      // The session's runs whose meta files name another parent: a meta file's parent never changes once written.
      const others = new Set<string>([parent]);
      // Runs whose logs came before their meta files: only the meta file's own arrival is read for them, not each line
      // their logs grow by.
      const noMeta = new Set<string>();
      const readParent = (agentId: string, log: vscode.Uri) => {
        void runParent(log.fsPath).then((p) => {
          if (tab.disposed) {
            return;
          }
          if (p === undefined) {
            noMeta.add(agentId);
            return;
          }
          noMeta.delete(agentId);
          if (p === parent) {
            // One it started that its page has not tied to its Agent call yet.
            changed(log);
          } else {
            others.add(agentId);
          }
        });
      };
      const runChanged = (uri: vscode.Uri) => {
        const agentId = /^agent-([\w-]+)\.jsonl$/.exec(path.basename(uri.fsPath))?.[1];
        if (!agentId || others.has(agentId) || tab.disposed) {
          // Its own log is watchRun's.
          return;
        }
        if (tab.insights?.subagents.some((a) => a.agentId === agentId)) {
          refresh.call();
          return;
        }
        if (!noMeta.has(agentId)) {
          readParent(agentId, uri);
        }
      };
      watcher.onDidChange(runChanged);
      watcher.onDidCreate(runChanged);
      metaWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(base, `${session.id}/subagents/*.meta.json`));
      const metaChanged = (uri: vscode.Uri) => {
        const agentId = /^agent-([\w-]+)\.meta\.json$/.exec(path.basename(uri.fsPath))?.[1];
        if (!agentId || others.has(agentId) || tab.disposed || tab.insights?.subagents.some((a) => a.agentId === agentId)) {
          return;
        }
        readParent(agentId, vscode.Uri.file(uri.fsPath.replace(/\.meta\.json$/, '.jsonl')));
      };
      metaWatcher.onDidCreate(metaChanged);
      metaWatcher.onDidChange(metaChanged);
    } else {
      watcher.onDidChange(changed);
      watcher.onDidCreate((uri) => {
        // A run that started after the page was drawn: its log is new, so the page is drawn again to take it in (a
        // foreground run's main log does not change until it is done).
        redraw();
        changed(uri);
      });
    }
    tab.subWatcher = {
      key,
      disposable: {
        dispose: () => {
          refresh.cancel();
          watcher.dispose();
          metaWatcher?.dispose();
        },
      },
    };
  }
}

function panelPost(tab: TranscriptTab, message: unknown): void {
  if (!tab.disposed) {
    void tab.panel.webview.postMessage(message);
  }
}

/** Messages that never reached the CLI, back to the message box: their texts, and their images as attachments again. */
function restoreMessage(texts: readonly string[], images: readonly ChatImage[] = []) {
  return { type: 'chatRestore', text: texts.filter((t) => t.trim()).join('\n\n'), images: images.length ? images : undefined };
}

function restoreMessages(messages: readonly ChatMessage[]) {
  return restoreMessage(
    messages.map((m) => m.text),
    messages.flatMap((m) => m.images ?? []),
  );
}

/**
 * End-to-end tests only (docs/dev/e2e.md): the path of a Node script that stands in for claude.exe in the chat. Unset
 * for every user, and then nothing below changes how the chat starts. Ignored in production mode (e2eEnv, SA-245).
 */
const STAND_IN_ENV = 'SESSIONSAI_E2E_CLAUDE';

/**
 * Starts a claude process without a shell: the chat and its keep-warm pings (the short checks go through spawnCheck).
 * `extra` holds variables to add to the inherited environment (chatEnv): only the chat passes any (its file
 * checkpoints); without it the process inherits the environment unchanged. The e2e stand-in script runs on VS Code's
 * own Node. The folder goes through launchFolder here, whatever launch function gave it.
 */
function spawnChat(exe: string, args: string[], cwd: string | undefined, extra?: Readonly<Record<string, string>>) {
  cwd = cwd && launchFolder(cwd);
  const standIn = e2eEnv(STAND_IN_ENV);
  if (standIn && exe === standIn) {
    const env = { ...(extra ? chatEnv(process.env, extra) : process.env), ELECTRON_RUN_AS_NODE: '1' };
    const child = spawn(process.execPath, [standIn, ...args], { cwd, shell: false, windowsHide: true, stdio: 'pipe', env });
    // The stand-in notes `start` once it runs; these say whether it was started at all, and how it ended (SA-293).
    const resume = args.indexOf('--resume');
    const session = resume >= 0 ? args[resume + 1] : null;
    e2eRecord({ event: 'chat-spawned', session, pid: child.pid ?? null });
    child.on('error', (err) => e2eRecord({ event: 'chat-spawn-error', session, error: err.message }));
    child.on('exit', (code, signal) => e2eRecord({ event: 'chat-exited', session, pid: child.pid ?? null, code, signal }));
    // A process that would not exit after its stdin closed is killed (ClaudeChat.close): whether the kill landed, and
    // when, set against a late chat-exited (SA-379).
    const kill = child.kill.bind(child);
    child.kill = (signal?: NodeJS.Signals | number) => {
      const ok = kill(signal);
      e2eRecord({ event: 'chat-killed', session, pid: child.pid ?? null, ok, exitCode: child.exitCode });
      return ok;
    };
    return child;
  }
  return extra
    ? spawn(exe, args, { cwd, shell: false, windowsHide: true, stdio: 'pipe', env: chatEnv(process.env, extra) })
    : spawn(exe, args, { cwd, shell: false, windowsHide: true, stdio: 'pipe' });
}

/**
 * The folder the `/` menu's lists are kept under: where the chat runs, since a project's own commands and skills come
 * from there. Case and a trailing separator are dropped on Windows, where neither names another folder.
 */
function commandsFolder(session: SessionInfo): string | undefined {
  const folder = projectPath(session);
  if (!folder) {
    return undefined;
  }
  const n = path.normalize(folder).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

/** Where the chat process starts: claude.exe (never a shell shim) in the session's own folder, or why it cannot. */
function chatLaunch(session: SessionInfo, isNew = false, oneClick = false): { exe: string; cwd?: string } | { error: string } {
  const cwd = launchFolder(projectPath(session));
  return claudeChatLaunch(
    cwd,
    !!cwd && existsSync(cwd),
    isNew,
    () => {
      const standIn = e2eEnv(STAND_IN_ENV);
      if (standIn) {
        return { exe: standIn };
      }
      const command = vscode.workspace.getConfiguration('claudeSessions').get<string>('claudeCommand', 'claude') || 'claude';
      return resolveClaudeExecutable(command, resolveEnv());
    },
    oneClick,
  );
}

/**
 * What "Check now" starts: claude.exe, as for the chat. UsageChecker runs it in a new empty folder of its own under the
 * temp folder, so no project's settings, hooks or CLAUDE.md apply (doc section 11).
 */
function usageCheckLaunch(): { exe: string } | { error: string } {
  const standIn = e2eEnv(STAND_IN_ENV);
  if (standIn) {
    return { exe: standIn };
  }
  const command = vscode.workspace.getConfiguration('claudeSessions').get<string>('claudeCommand', 'claude') || 'claude';
  const found = resolveClaudeExecutable(command, resolveEnv());
  return 'error' in found ? found : { exe: found.exe };
}

/**
 * Starts a short check's process (Check now, the chips' defaults probe and the `/` menu's probe): as spawnChat does, but
 * killed with everything it started (spawnUsageCheck).
 */
function spawnCheck(exe: string, args: string[], cwd: string | undefined): ChatChild {
  return exe === e2eEnv(STAND_IN_ENV) ? spawnChat(exe, args, cwd) : spawnUsageCheck(exe, args, cwd && launchFolder(cwd));
}

function resolveEnv() {
  return { ...thisComputer(), home: os.homedir() };
}

/** `found` (resolveExecutable) as it is started: npm's shim for Copilot CLI is left out, and node runs the file it names. */
function copilotProgram(found: { exe: string; shell?: boolean }): CopilotProgram {
  const program = found.shell ? shimProgram(found.exe, thisComputer(), NPM_PACKAGES.copilot) : undefined;
  return program ? { exe: program[0], args: program.slice(1) } : { exe: found.exe, shell: found.shell };
}

/**
 * End-to-end tests only, as STAND_IN_ENV: the path of a Node script that stands in for copilot in the chat. Ignored
 * in production mode (e2eEnv, SA-256).
 */
const COPILOT_STAND_IN_ENV = 'SESSIONSAI_E2E_COPILOT';

/**
 * End-to-end tests only (SA-404): a file holding a number of milliseconds that the skill catalog's clock runs ahead by,
 * so a scenario can age the list past its ten minutes without waiting. Ignored in production mode (e2eEnv), and with no
 * file or no number the clock is the real one.
 */
const SKILLS_CLOCK_ENV = 'SESSIONSAI_E2E_SKILLS_CLOCK';

function e2eSkillsClock(): (() => number) | undefined {
  const file = e2eEnv(SKILLS_CLOCK_ENV);
  if (!file) {
    return undefined;
  }
  return () => {
    let ahead = 0;
    try {
      ahead = Number(readFileSync(file, 'utf8').trim()) || 0;
    } catch {
      // No file yet: the real clock.
    }
    return Date.now() + ahead;
  };
}

/**
 * Starts one Copilot CLI turn: copilot.exe, or node for npm's shim, without a shell, or another script through cmd.exe
 * with SCRIPT_ENV (its arguments are fixed flags and the session id; the message goes on stdin). Stop kills the whole
 * process tree (taskkill /T on
 * Windows, the turn's own process group on macOS and Linux), so a shim's copilot and the commands it runs go with it.
 * The folder goes through launchFolder here, as in spawnChat. `extra` holds variables to set in the environment it
 * inherits, whatever they were there (SA-523); without it the environment is inherited unchanged.
 */
function spawnCopilot(exe: string, args: string[], cwd: string | undefined, shell: boolean, extra?: Readonly<Record<string, string>>): ChatChild {
  cwd = cwd && launchFolder(cwd);
  const env = extra || shell ? withEnv(process.env, { ...extra, ...(shell ? SCRIPT_ENV : {}) }) : undefined;
  const standIn = e2eEnv(COPILOT_STAND_IN_ENV);
  const child =
    standIn && exe === standIn
      ? spawn(process.execPath, [standIn, ...args], turnSpawnOptions({ cwd, shell: false, windowsHide: true, stdio: 'pipe', env: { ...(env ?? process.env), ELECTRON_RUN_AS_NODE: '1' } }))
      : spawn(shell ? `"${exe}"` : exe, args, turnSpawnOptions({ cwd, shell, windowsHide: true, stdio: 'pipe', ...(env ? { env } : {}) }));
  return killedWithTree(child) as ChatChild;
}

/**
 * SA-334: where `copilot help config` runs, which lists the models the picker offers: the copilot a turn would run (the
 * stand-in under the e2e tests), without a folder of its own. Or why there is none.
 */
function copilotModelsLaunch(): CopilotProgram | { error: string } {
  const standIn = e2eEnv(COPILOT_STAND_IN_ENV);
  if (standIn) {
    return { exe: standIn };
  }
  const command = vscode.workspace.getConfiguration('claudeSessions').get<string>('copilotCommand', 'copilot') || 'copilot';
  const found = resolveExecutable(command, resolveEnv(), COPILOT_EXECUTABLE);
  return 'error' in found ? found : copilotProgram(found);
}

/** Runs `copilot help config` (readCopilotOutput), outside any folder. */
function readCopilotHelpConfig(where: CopilotProgram): Promise<string> {
  return readCopilotOutput(where, ['help', 'config'], os.tmpdir(), COPILOT_MODELS_TIMEOUT_MS, COPILOT_MODELS_MAX_BYTES);
}

/**
 * Runs copilot with `args` in `cwd` and resolves to what it printed, or rejects when it fails, exits other than 0 or
 * takes longer than `timeoutMs` (killed then, its whole tree as a turn's is). Output past `maxBytes` is not kept. Its
 * arguments are fixed ones of ours, so a script runs through cmd.exe as a turn does. The commands it runs
 * (`help config`, `skill list --json`) read no session and call no model.
 */
function readCopilotOutput(where: CopilotProgram, args: string[], cwd: string, timeoutMs: number, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const standIn = e2eEnv(COPILOT_STAND_IN_ENV);
    // stderr is not read, so it is not piped: a chatty one could fill the pipe and stall the read until the timeout.
    const options: SpawnOptions = { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
    let child: ReturnType<typeof spawn>;
    try {
      child =
        standIn && where.exe === standIn
          ? spawn(process.execPath, [standIn, ...args], turnSpawnOptions({ ...options, shell: false, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }))
          : spawn(
              where.shell ? `"${where.exe}"` : where.exe,
              [...(where.args ?? []), ...args],
              turnSpawnOptions({ ...options, shell: !!where.shell, ...(where.shell ? { env: withEnv(process.env, SCRIPT_ENV) } : {}) }),
            );
    } catch (err) {
      reject(err as Error);
      return;
    }
    let out = '';
    let done = false;
    const finish = (err?: Error) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
        } else {
          resolve(out);
        }
      }
    };
    const timer = setTimeout(() => {
      killTurnTree(child);
      finish(new Error(`no answer in ${timeoutMs / 1000} s`));
    }, timeoutMs);
    onText(child.stdout, (text) => {
      if (out.length < maxBytes) {
        out += text;
      }
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => finish(code === 0 ? undefined : new Error(`exited with code ${code}`)));
  });
}

/** Where a Copilot CLI turn starts: copilot in the session's own folder, or why not. */
function copilotLaunch(session: SessionInfo): (CopilotProgram & { cwd?: string }) | { error: string } {
  const cwd = launchFolder(projectPath(session));
  if (!cwd || !existsSync(cwd)) {
    return {
      error: `The session's folder no longer exists (${cwd || 'unknown'}). Copilot CLI would run in another folder, with access to other files, so Chat here does not start it.`,
    };
  }
  const standIn = e2eEnv(COPILOT_STAND_IN_ENV);
  if (standIn) {
    return { exe: standIn, cwd };
  }
  const command = vscode.workspace.getConfiguration('claudeSessions').get<string>('copilotCommand', 'copilot') || 'copilot';
  const found = resolveExecutable(command, resolveEnv(), COPILOT_EXECUTABLE);
  return 'error' in found ? found : { ...copilotProgram(found), cwd };
}

/** The message that brings an open page from `blocks` to `parts` in place (see transcript.js; `fromLive`: tookLivePlace). */
export function liveUpdate(blocks: readonly string[], parts: PageParts, fromLive: readonly number[] = []) {
  return {
    type: 'update' as const,
    patch: diffBlocks(blocks, parts.blocks),
    fromLive,
    title: parts.title,
    chips: parts.chips,
    heroStats: parts.heroStats,
    strip: parts.strip,
    toolLabel: parts.toolLabel,
    side: parts.side,
    composer: parts.composer,
  };
}

/** What git last said of a session's quiet commits (resolveQuietCommits). */
interface QuietCommits {
  session: string;
  /** Changes when a git command has run since that can have changed the answer. */
  mark: string;
  /** Each row asked for, by its list and subject: since when it has had no hash; undefined for one that has it. */
  rows: Map<string, number | undefined>;
  /** Every commit with one of the subjects, oldest first. */
  found: Map<string, Commit[]>;
}

/** How long git is asked again for a quiet commit it doesn't have: one made in the background comes after its result. */
const QUIET_RETRY_MS = 10 * 60_000;

/**
 * Looks up commits made with `git commit -q`, which print no hash, in the session's repository: the first commit with
 * the same subject made while the session ran that isn't listed yet, for its own and its subagents'. One without such a
 * commit, or without a repository or git, stays unresolved.
 *
 * git's answer is kept for the tab's live updates. It is asked again for a new subject, when `mark` changed, for some
 * minutes while a commit is missing, and when the tab is drawn in full (`full`).
 */
async function resolveQuietCommits(tab: TranscriptTab, session: SessionInfo, insights: SessionInsights, mark: string, full: boolean): Promise<void> {
  const lists = [insights, ...(insights.bySubagents ? [insights.bySubagents] : [])];
  const cwd = projectPath(session);
  const wanted = [...new Set(lists.flatMap((l) => l.unresolvedCommits))];
  if (!wanted.length || !cwd || session.startTime === undefined) {
    return;
  }
  const key = sessionKey(session);
  const known = !full && tab.quietCommits?.session === key ? tab.quietCommits : undefined;
  const now = Date.now();
  const rowKey = (list: SessionInsights | SubagentWork, subject: string) => `${list === insights ? 'main' : 'subagents'} ${subject}`;
  const settled = (row: string) => {
    const since = known?.rows.get(row);
    return !!known?.rows.has(row) && (since === undefined || now - since >= QUIET_RETRY_MS);
  };
  const keep = known?.mark === mark && lists.every((l) => l.unresolvedCommits.every((s) => settled(rowKey(l, s))));
  const answer = keep ? undefined : await findCommits(cwd, session.startTime, session.lastTime ?? now, wanted);
  const found = answer ?? known?.found ?? new Map<string, Commit[]>();
  const rows = new Map<string, number | undefined>();
  for (const list of lists) {
    list.unresolvedCommits = list.unresolvedCommits.filter((subject) => {
      // Printed hashes are short ones.
      const commit = found.get(subject)?.find((c) => !lists.some((l) => l.commits.some((listed) => c.hash.startsWith(listed.hash))));
      if (commit) {
        list.commits.push(list === insights ? { ...commit, branch: session.gitBranch ?? '' } : commit);
      }
      // A git that failed is asked again as for a missing commit: the hash it gave before may be an old one.
      const row = rowKey(list, subject);
      rows.set(row, commit && (keep || answer) ? undefined : (known?.rows.get(row) ?? now));
      return !commit;
    });
  }
  tab.quietCommits = { session: key, mark, rows, found };
}

/** The commits with each of `subjects` made between two times, give or take an hour, oldest first; undefined when git fails. */
function findCommits(cwd: string, start: number, end: number, subjects: readonly string[]): Promise<Map<string, Commit[]> | undefined> {
  const hour = 3_600_000;
  const since = new Date(start - hour).toISOString();
  const until = new Date(end + hour).toISOString();
  // --no-show-signature: log.showSignature would add "gpg: ..." lines and a signature check per commit.
  const args = ['log', '--all', '--no-show-signature', `--since=${since}`, `--until=${until}`, '--format=%H%x1f%s'];
  return new Promise((resolve) => {
    runGit(args, { cwd, localOnly: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) {
        resolve(undefined);
        return;
      }
      const found = new Map<string, Commit[]>(subjects.map((s) => [s, []]));
      // git log lists newest first.
      for (const line of stdout.split(/\r?\n/).reverse()) {
        const [hash, subject] = line.split('\x1f');
        if (hash && subject) {
          found.get(subject)?.push({ hash, subject, branch: '' });
        }
      }
      resolve(found);
    });
  });
}

const GIT_SCHEME = 'sessionsai-git';

function git(args: string[], cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    runGit(args, { cwd, timeout: 10_000, maxBuffer: 50 * 1024 * 1024 }, (err, stdout) => resolve(err ? undefined : stdout));
  });
}

/**
 * `git show --stat` output that showCommitMessage has just read, by its URI's query, so the provider serves it without
 * running git a second time. Served once, then dropped: a later read (the tab restored in a new window) runs git.
 */
const shownCommits = new Map<string, string>();

/** The arguments showCommitMessage passes git for a commit's message and stat. */
const commitMessageArgs = (hash: string) => ['show', '--stat', '--format=fuller', hash];

/**
 * Serves a file as it was at a commit, for the left side of "compare with before the session". A file that didn't
 * exist then reads as empty. The query holds the repository root, the commit and the path inside the repository.
 * A query with `show` instead holds a commit's message and stat (showCommitMessage): read-only, so its tab closes
 * without asking to save.
 */
export function registerGitContentProvider(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, {
    async provideTextDocumentContent(uri) {
      const kept = shownCommits.get(uri.query);
      if (kept !== undefined) {
        shownCommits.delete(uri.query);
        return kept;
      }
      try {
        const { root, rev, rel, show } = JSON.parse(uri.query) as { root: string; rev?: string; rel?: string; show?: string };
        if (show) {
          return (await git(commitMessageArgs(show), root)) ?? '';
        }
        return rev ? ((await git(['show', `${rev}:${rel}`], root)) ?? '') : '';
      } catch {
        return '';
      }
    },
  });
}

/** Full path of a file the session named; relative paths are taken from the session's folder. */
function resolveSessionPath(session: SessionInfo, file: string): string {
  const cwd = projectPath(session);
  return path.isAbsolute(file) || !cwd ? file : path.join(cwd, file);
}

/**
 * Opens a diff of the file as it was when the session started (the last commit before it, in the file's repository)
 * against the file now. False when the file isn't in a git repository, so the caller can fall back.
 */
async function compareWithBeforeSession(session: SessionInfo, file: string): Promise<boolean> {
  const full = resolveSessionPath(session, file);
  let dir = path.dirname(full);
  // The folder may be gone; look for the repository from the nearest folder that exists.
  while (!(await fs.stat(dir).then((s) => s.isDirectory(), () => false))) {
    const up = path.dirname(dir);
    if (up === dir) {
      return false;
    }
    dir = up;
  }
  // Ask git where the folder sits in the repository rather than taking the path relative to its top level: git prints
  // the top level in its own spelling (long names, a junction's or symlink's target, the drive behind a subst), while
  // the session's path keeps the one it was given, and the two need not compare equal. dir comes from full, so the
  // rest of the path is always relative in the same spelling.
  const [root, prefix = ''] = ((await git(['rev-parse', '--show-toplevel', '--show-prefix'], dir)) ?? '').split(/\r?\n/);
  if (!root || session.startTime === undefined) {
    return false;
  }
  const rel = path.posix.normalize(prefix + path.relative(dir, full).split(path.sep).join('/'));
  // Never open a diff whose left side is silently empty: the caller falls back to the session's own edits.
  if (rel === '..' || rel.startsWith('../') || path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) {
    return false;
  }
  const rev = (await git(['rev-list', '-1', `--before=${new Date(session.startTime).toISOString()}`, 'HEAD'], root))?.trim() ?? '';
  const name = path.basename(full);
  const left = vscode.Uri.from({ scheme: GIT_SCHEME, path: `/${rel}`, query: JSON.stringify({ root, rev, rel }) });
  const exists = await fs.access(full).then(() => true, () => false);
  // A file deleted since shows as removed: an empty right side.
  const right = exists ? vscode.Uri.file(full) : vscode.Uri.from({ scheme: GIT_SCHEME, path: `/${rel}`, query: JSON.stringify({ root, rev: '', rel }) });
  const when = rev ? `at ${rev.slice(0, 7)}, before the session` : 'before the session (no commit yet)';
  await openTextDiff(left, right, `${name} (${when}) ↔ ${exists ? 'now' : 'deleted'}`);
  return true;
}

const EDIT_SCHEME = 'sessionsai-edit';
/**
 * The sides of the edit diffs opened (openEditDiff), and the session's edits as diff-text documents (editsDocUri), by
 * their URIs' query, oldest first.
 */
const editTexts = new Map<string, string>();
/** Sides kept for the provider: the last 20 diffs. VS Code keeps an open document's text itself. */
const MAX_EDIT_TEXTS = 40;
/** What a side no longer kept reads as: a diff tab restored in a new window, say. */
const EDIT_TEXT_GONE = "This edit's text is not loaded any more. Open its diff again from the transcript.";

/**
 * The sides of the last few Review all changes (reviewAllChanges), oldest first, each by its URIs' query with the tab it
 * was opened from. Kept apart from editTexts, so a session with more changed files than that holds still has every
 * side. Several are kept, so a review opened just before another session's still has its sides when its editor reads
 * them, and a tab's are dropped when it closes (forgetReviews).
 */
const reviews: { tab: TranscriptTab; texts: Map<string, string> }[] = [];
/** How many reviews' sides are kept. */
const MAX_REVIEWS = 3;

/** A side of one of the kept reviews, the newest first. */
function reviewText(query: string): string | undefined {
  for (let i = reviews.length - 1; i >= 0; i--) {
    const text = reviews[i].texts.get(query);
    if (text !== undefined) {
      return text;
    }
  }
  return undefined;
}

/** Drops the sides of the reviews opened from a tab, once it has closed. */
function forgetReviews(tab: TranscriptTab): void {
  for (let i = reviews.length - 1; i >= 0; i--) {
    if (reviews[i].tab === tab) {
      reviews.splice(i, 1);
    }
  }
}

/** Serves the two sides of an edit's diff: read-only text, so the tab closes without asking to save. */
export function registerEditContentProvider(): vscode.Disposable {
  return vscode.workspace.registerTextDocumentContentProvider(EDIT_SCHEME, {
    provideTextDocumentContent: (uri) => editTexts.get(uri.query) ?? reviewText(uri.query) ?? EDIT_TEXT_GONE,
  });
}

/**
 * Opens one logged edit, by its tool call's id among those the tab last drew, in VS Code's text diff editor beside the
 * transcript: the file just before the call against just after it, or, when the log does not have the file before,
 * the changed text alone (readEditSides). Both sides are served from memory under the file's own path, so the diff has
 * the file's language, and nothing on disk or in git is needed: the file may be gone.
 */
async function openEditDiff(tab: TranscriptTab, id: string): Promise<void> {
  const shown = tab.edits;
  const call = shown?.calls.find((c) => c.id === id);
  const file = call && filePathOf(call.args);
  if (!shown || !call || !file) {
    return;
  }
  const sides = await readEditSides(shown.file, call);
  if (!sides) {
    vscode.window.showInformationMessage("The log has neither the file before this edit nor its changed text, so there is no diff to show.");
    return;
  }
  // The query names the log, the call and what the side holds, so a reopened diff that now has the file before is not
  // the open span-only document VS Code would otherwise reuse.
  const [left, right] = editSidesUris(tab.session, file, { log: shown.file, id, span: sides.span }, sides);
  await openTextDiff(left, right, editDiffTitle(shown.calls, call, sides.span), { preview: true, viewColumn: besideTranscript(tab) });
}

/**
 * The column a diff opened from the transcript goes to: the group beside the transcript's, where the last one opened,
 * so its preview tab is reused (SA-268). ViewColumn.Beside is taken from the group VS Code has as active, and VS Code
 * marks a clicked webview's group active only once a focus check it runs every 250 ms sees the click. A second Open
 * diff clicked straight after the first, while the first diff's group is still the active one, would then open a third
 * group beside that. So Beside only while the transcript's own group is the active one; otherwise the column after the
 * transcript's, which is the group Beside would have used when groups sit side by side.
 */
function besideTranscript(tab: TranscriptTab): vscode.ViewColumn {
  const own = tab.panel.viewColumn;
  if (own === undefined || vscode.window.tabGroups.activeTabGroup.viewColumn === own) {
    return vscode.ViewColumn.Beside;
  }
  return own + 1;
}

/**
 * The two sides of a diff served from memory (registerEditContentProvider), under the file's own path so the diff has
 * the file's language. `key` names what the diff is of; each side's query is it with the side added. `store`: where
 * the sides are kept, editTexts (the last few diffs) unless a review's own map is given.
 */
function editSidesUris(
  session: SessionInfo,
  file: string,
  key: Record<string, unknown>,
  sides: { before: string; after: string },
  store: Map<string, string> = editTexts,
): [vscode.Uri, vscode.Uri] {
  // The file's full path, with forward slashes, as a URI path: "/C:/repo/app.ts" on Windows.
  const uriPath = `/${resolveSessionPath(session, file).replace(/\\/g, '/').replace(/^\/+/, '')}`;
  const side = (which: 'before' | 'after') => {
    const query = JSON.stringify({ ...key, side: which });
    store.delete(query);
    store.set(query, sides[which]);
    return vscode.Uri.from({ scheme: EDIT_SCHEME, path: uriPath, query });
  };
  const uris: [vscode.Uri, vscode.Uri] = [side('before'), side('after')];
  while (editTexts.size > MAX_EDIT_TEXTS) {
    editTexts.delete(editTexts.keys().next().value as string);
  }
  return uris;
}

/** Said at the top of the session's edits as a diff-text document when the log lacks the file before them. */
const NO_FILE_BEFORE_NOTE = "This log does not record the file before the edits, so each edit's replaced and replacement text is shown alone.";
/** Said there when it lacks the file between two of them, and a later edit does not apply to what the earlier ones left. */
const NO_FILE_BETWEEN_NOTE = "This log does not record the file between two of the edits, so each edit's replaced and replacement text is shown alone.";

/**
 * The session's whole change of a file, in VS Code's text diff editor beside the transcript: the file before the
 * session's first change of it (empty for a file it created) against the file as its last change left it, both read
 * from the log (readWholeChange) and served from memory, so neither git nor the file on disk is needed. When the log
 * does not have what that needs (older Claude Code, a file of 10,000 characters or more, Copilot CLI), the edits as a
 * read-only diff-text document (editsDocUri), which says why. Also the fallback of Compare with before the session when
 * there is no repository.
 */
async function showSessionEdits(tab: TranscriptTab, file: FileTouch): Promise<void> {
  const shown = tab.edits;
  const calls = shown?.changes.get(file.path);
  const change = shown && calls?.length ? await readWholeChange(shown.file, calls) : { missing: 'before' as const };
  if (shown && !('missing' in change)) {
    const [left, right] = editSidesUris(tab.session, file.path, { log: shown.file, whole: file.path, changes: change.changes }, change);
    await openTextDiff(left, right, wholeChangeTitle(file.path, change), { preview: true, viewColumn: besideTranscript(tab) });
    return;
  }
  if (!file.edits?.length && !file.written) {
    vscode.window.showInformationMessage('The log has no edits recorded for this file.');
    return;
  }
  const why = 'missing' in change && change.missing === 'between' ? NO_FILE_BETWEEN_NOTE : NO_FILE_BEFORE_NOTE;
  const doc = await vscode.workspace.openTextDocument(editsDocUri(tab.session, file.path, shown?.file, editsAsDiff(file, why)));
  await vscode.window.showTextDocument(doc, { preview: true });
}

/**
 * The URI of a file's edits as a diff-text document (showSessionEdits), served from memory by the EDIT_SCHEME provider:
 * read-only, so its tab closes without asking to save, where an untitled one asked (SA-197). Its path is the file's
 * own with " (this session's edits).diff" added, which titles the tab and gives it the diff language. The query holds a
 * hash of the text, so the document reopened after the session made more edits is not the open one VS Code would
 * otherwise reuse with the old text.
 */
function editsDocUri(session: SessionInfo, file: string, log: string | undefined, text: string): vscode.Uri {
  const uriPath = `/${resolveSessionPath(session, file).replace(/\\/g, '/').replace(/^\/+/, '')} (this session's edits).diff`;
  const query = JSON.stringify({ log, edits: file, text: createHash('sha1').update(text).digest('hex').slice(0, 12) });
  editTexts.delete(query);
  editTexts.set(query, text);
  while (editTexts.size > MAX_EDIT_TEXTS) {
    editTexts.delete(editTexts.keys().next().value as string);
  }
  return vscode.Uri.from({ scheme: EDIT_SCHEME, path: uriPath, query });
}

/** How many of the files Review all changes could not show its message names before "and N more". */
const MAX_NAMED_GAPS = 5;

/**
 * Review all changes (SA-171): every file the session changed, in VS Code's multi-file changes editor titled by the
 * session, one entry per file with its whole change in the session (readWholeChanges): the sides Show this session's
 * edits opens, under the same URIs and from the same provider. A file the session created has no left side, so the
 * editor marks it added. A file whose log lacks what its whole change needs (no file before the session's first change,
 * or a later change that no longer applies) is left out and named in a message once the editor is open; it never
 * stops the others showing. The entries are embedded text diffs, so an editor association (Markdown to the preview,
 * say) does not apply to them.
 */
async function reviewAllChanges(tab: TranscriptTab): Promise<void> {
  const shown = tab.edits;
  const changed = tab.insights?.changed ?? [];
  if (!shown || !changed.length) {
    return;
  }
  const wholes = await readWholeChanges(shown.file, new Map(changed.map((f) => [f.path, shown.changes.get(f.path) ?? []])));
  // The review's sides are kept, however many there are, while it is one of the last MAX_REVIEWS reviews and its tab is
  // open: the editor reads them as it draws.
  const store = new Map<string, string>();
  const resources: [vscode.Uri, vscode.Uri | undefined, vscode.Uri][] = [];
  const gaps: string[] = [];
  const cwd = projectPath(tab.session);
  for (const f of changed) {
    const change = wholes.get(f.path);
    if (!change || 'missing' in change) {
      gaps.push(shortPath(f.path, cwd));
      continue;
    }
    const [left, right] = editSidesUris(tab.session, f.path, { log: shown.file, whole: f.path, changes: change.changes }, change, store);
    // The entry's own resource is the file on disk, which its Open File opens.
    resources.push([vscode.Uri.file(resolveSessionPath(tab.session, f.path)), change.created ? undefined : left, right]);
  }
  const one = gaps.length === 1;
  const named = gaps.slice(0, MAX_NAMED_GAPS).join(', ') + (gaps.length > MAX_NAMED_GAPS ? `, and ${gaps.length - MAX_NAMED_GAPS} more` : '');
  const why = `The log does not record the whole file before the session's edits, or between two of them; Show this session's edits on ${one ? 'it' : 'each'} lists its edits.`;
  if (!resources.length) {
    vscode.window.showInformationMessage(`No changed file could be shown: ${named}. ${why}`);
    return;
  }
  reviews.push({ tab, texts: store });
  if (reviews.length > MAX_REVIEWS) {
    reviews.shift();
  }
  await vscode.commands.executeCommand('vscode.changes', `Changes in ${tab.panel.title}`, resources);
  if (gaps.length) {
    // Not awaited: the message stays until dismissed, and the editor is already open.
    vscode.window.showInformationMessage(`${one ? '1 file' : `${gaps.length} files`} could not be shown: ${named}. ${why}`);
  }
}

/** A file the session touched; relative paths are taken from the session's folder. */
async function openSessionFile(session: SessionInfo, file: string): Promise<void> {
  if (!(await openFirst(session, [file]))) {
    vscode.window.showInformationMessage(`${fullPath(session, file)} no longer exists.`);
  }
}

/**
 * A file the session's subagents changed: where the last of them changed it, else (a worktree is often removed once its
 * work is merged) the same file in the project, else in an earlier one's worktree.
 */
async function openSubagentFile(session: SessionInfo, file: SubagentFile): Promise<void> {
  const [last, ...earlier] = file.logged;
  if (!(await openFirst(session, [last, file.path, ...earlier]))) {
    vscode.window.showInformationMessage(`${fullPath(session, file.path)} no longer exists${inWorktree(file) ? ", nor does it in the subagent's worktree" : ''}.`);
  }
}

/** Whether a subagent changed the file in a worktree of the project. */
const inWorktree = (file: SubagentFile) => file.logged.some((l) => projectFileOf(l) !== l);

const fullPath = (session: SessionInfo, file: string) => {
  const cwd = projectPath(session);
  return path.isAbsolute(file) || !cwd ? file : path.join(cwd, file);
};

/** Opens the first of `files` that exists; false when none does. */
async function openFirst(session: SessionInfo, files: readonly string[]): Promise<boolean> {
  for (const file of files) {
    const full = fullPath(session, file);
    if (await fs.access(full).then(() => true, () => false)) {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(full));
      return true;
    }
  }
  return false;
}

/**
 * Runs git for a commit the session made, in the session's folder. Undefined, after telling the user why, when the
 * session has no folder or git fails (no repository there, an unknown hash): the same messages whichever way the
 * commit is opened. `timeout` is in milliseconds; 0, the default, waits as long as git takes.
 */
async function gitForCommit(session: SessionInfo, hash: string, args: string[], timeout = 0): Promise<{ cwd: string; out: string } | undefined> {
  const cwd = projectPath(session);
  if (!cwd) {
    vscode.window.showInformationMessage('This session has no folder to look the commit up in.');
    return undefined;
  }
  return new Promise((resolve) => {
    runGit(args, { cwd, timeout, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        vscode.window.showInformationMessage(`Could not show commit ${hash} in ${cwd}: ${(stderr || err.message).trim()}`);
        resolve(undefined);
      } else {
        resolve({ cwd, out: stdout });
      }
    });
  });
}

/** One file a commit touched, from `git diff-tree --name-status -z`: its status letter, and its old path for a rename. */
interface CommitFile {
  status: string;
  path: string;
  from?: string;
}

/**
 * Reads `git diff-tree -r -M --name-status -z` output: a status (`M`, `A`, `D`, `T`, `R100`, `C75`, ...) then the
 * path, NUL-separated, and for a rename or copy the old path before the new one. An entry it can't read is skipped.
 */
function parseNameStatus(out: string): CommitFile[] {
  const parts = out.split('\0');
  const files: CommitFile[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++];
    if (!/^[A-Z]\d*$/.test(status)) {
      continue;
    }
    if (status[0] === 'R' || status[0] === 'C') {
      const from = parts[i++];
      const to = parts[i++];
      if (from && to) {
        files.push({ status: status[0], path: to, from });
      }
    } else {
      const file = parts[i++];
      if (file) {
        files.push({ status: status[0], path: file });
      }
    }
  }
  return files;
}

/**
 * Opens a commit the session made in VS Code's multi-file changes editor: one entry per file it touched, its first
 * parent's version against the commit's, both read through the GIT_SCHEME provider. An added file has no left side and
 * a deleted one no right side; a rename is listed under its new name. A root commit compares against nothing. Its
 * entries are embedded text diffs, so an editor association (Markdown to the preview, say) doesn't apply to them.
 */
async function openCommitChanges(session: SessionInfo, hash: string): Promise<void> {
  // The commit header and the repository root are quick to read, so a timeout stops a stuck git from leaving the click
  // unanswered. The file list has none: rename detection on a very large commit can take a while, and a slow commit
  // should still open. --no-show-signature keeps log.showSignature's "gpg: ..." lines out of the header.
  const quick = 10_000;
  const head = await gitForCommit(session, hash, ['show', '-s', '--no-show-signature', '--format=%H%x00%P%x00%s', hash], quick);
  if (!head) {
    return;
  }
  const [full = hash, parents = '', ...subject] = head.out.replace(/\r?\n$/, '').split('\0');
  // A merge compares against its first parent, as `git show --first-parent` does.
  const parent = parents.split(' ').filter(Boolean)[0];
  const top = await gitForCommit(session, hash, ['rev-parse', '--show-toplevel'], quick);
  const diff = top && (await gitForCommit(session, hash, ['diff-tree', '-r', '-M', '--no-commit-id', '--name-status', '-z', ...(parent ? [parent, full] : ['--root', full])]));
  const root = top?.out.trim();
  if (!root || !diff) {
    return;
  }
  const short = full.slice(0, 7);
  const files = parseNameStatus(diff.out);
  if (!files.length) {
    vscode.window.showInformationMessage(`Commit ${short} changes no files.`);
    return;
  }
  const side = (rev: string, rel: string) => vscode.Uri.from({ scheme: GIT_SCHEME, path: `/${rel}`, query: JSON.stringify({ root, rev, rel }) });
  const resources = files.map((f) => [
    // The entry's own resource: the file in the working tree, which the entry's Open File opens.
    vscode.Uri.file(path.join(root, ...f.path.split('/'))),
    f.status === 'A' || !parent ? undefined : side(parent, f.from ?? f.path),
    f.status === 'D' ? undefined : side(full, f.path),
  ]);
  await vscode.commands.executeCommand('vscode.changes', `${short} ${subject.join(' ')}`, resources);
}

/**
 * A commit's message and the files it changed with their line counts (`git show --stat`), as a read-only document
 * titled "commit <short hash>", served by the GIT_SCHEME provider: an untitled document would ask to be saved when
 * closed. No timeout: on a very large commit the stat can take a while, and it is shown as is rather than parsed.
 */
async function showCommitMessage(session: SessionInfo, hash: string): Promise<void> {
  const shown = await gitForCommit(session, hash, commitMessageArgs(hash));
  if (shown) {
    const query = JSON.stringify({ root: shown.cwd, show: hash });
    shownCommits.set(query, shown.out);
    const uri = vscode.Uri.from({ scheme: GIT_SCHEME, path: `/commit ${hash.slice(0, 7)}`, query });
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: true });
  }
}

/** The claudeSessions.pinTranscriptHeader setting: the header stays under the top bar while the page scrolls. */
export function pinHeaderSetting(): boolean {
  return vscode.workspace.getConfiguration('claudeSessions').get<boolean>('pinTranscriptHeader', false) === true;
}

/** The top bar's pin button; transcript.js swaps its icon, title and aria-pressed when it is pressed. */
export function renderPinButton(pinned: boolean): string {
  const title = pinned ? 'Unpin the session info, so it scrolls away with the page' : 'Pin the session info (title, chips, stats and plan usage) under the top bar';
  return `<button class="icon-btn" id="pin-header" title="${title}" aria-pressed="${pinned}"><i class="codicon codicon-${pinned ? 'pinned' : 'pin'}"></i></button>`;
}

/** The claudeSessions.chatQuestionLayout setting: how a waiting card with several questions shows them. */
export type QuestionLayout = 'oneAtATime' | 'stacked';

export function questionLayoutSetting(): QuestionLayout {
  return vscode.workspace.getConfiguration('claudeSessions').get<string>('chatQuestionLayout', 'oneAtATime') === 'stacked' ? 'stacked' : 'oneAtATime';
}

/** The claudeSessions.transcriptLineWidth setting. */
export type LineWidth = 'full' | 'comfortable' | 'narrow';

export function lineWidthSetting(): LineWidth {
  const v = vscode.workspace.getConfiguration('claudeSessions').get<string>('transcriptLineWidth', 'full');
  return v === 'comfortable' || v === 'narrow' ? v : 'full';
}

/**
 * The zoom levels of the transcript tabs, in percent, that Ctrl+wheel and the zoom commands step through. A level set
 * by hand in settings.json between two of them steps to the next one either way.
 */
export const ZOOM_STEPS = [70, 80, 90, 100, 110, 125, 150, 175, 200] as const;
export const ZOOM_MIN = ZOOM_STEPS[0];
export const ZOOM_MAX = ZOOM_STEPS[ZOOM_STEPS.length - 1];

/** A zoom level in percent, kept within ZOOM_MIN..ZOOM_MAX; 100 for anything that is not a number. */
export function clampZoom(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 100;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n));
}

/** The next zoom level from `level`: up for 1, down for -1. At either end it stays where it is. */
export function stepZoom(level: number, dir: 1 | -1): number {
  const next = dir > 0 ? ZOOM_STEPS.find((s) => s > level) : [...ZOOM_STEPS].reverse().find((s) => s < level);
  return next ?? clampZoom(level);
}

/** The claudeSessions.transcriptZoom setting, in percent. */
export function zoomSetting(): number {
  return clampZoom(vscode.workspace.getConfiguration('claudeSessions').get<number>('transcriptZoom', 100));
}

/**
 * Session details' width, in the page's pixels: its default and narrowest, and the most the setting holds. The page
 * draws it narrower when the tab has no room for it (transcript.js, sideWidthMax).
 */
export const SIDE_WIDTH_MIN = 300;
export const SIDE_WIDTH_MAX = 2000;

/** A Session details width kept within SIDE_WIDTH_MIN..SIDE_WIDTH_MAX; the default for anything that is not a number. */
export function clampSideWidth(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : SIDE_WIDTH_MIN;
  return Math.min(SIDE_WIDTH_MAX, Math.max(SIDE_WIDTH_MIN, n));
}

/** The claudeSessions.transcriptDetailsWidth setting, in the page's pixels. */
export function sideWidthSetting(): number {
  return clampSideWidth(vscode.workspace.getConfiguration('claudeSessions').get<number>('transcriptDetailsWidth', SIDE_WIDTH_MIN));
}

/**
 * Writes a Session details width dragged in a transcript tab to the transcriptDetailsWidth setting, which every tab
 * follows (applySideWidth). Where it is set already: a workspace's own width stays the workspace's. The default width
 * removes the user setting rather than writing 300 into settings.json.
 */
async function writeSideWidth(width: number): Promise<void> {
  try {
    const config = vscode.workspace.getConfiguration('claudeSessions');
    const workspace = config.inspect?.<number>('transcriptDetailsWidth')?.workspaceValue !== undefined;
    const value = width === SIDE_WIDTH_MIN && !workspace ? undefined : width;
    await config.update('transcriptDetailsWidth', value, workspace ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
  } catch (err) {
    logChat(`Could not save the Session details width: ${(err as Error).message}`);
  }
}

interface HtmlOptions {
  showThinking: boolean;
  /** The details panel's subagent rows' counts and steps, by agent id, from each run's own log. */
  subagentProgress?: Map<string, RowProgress>;
  /** How wide prose gets; full when omitted. */
  lineWidth?: LineWidth;
  /** The header (title, chips, stats, plan usage) stays under the top bar while the page scrolls (pinTranscriptHeader). */
  pinHeader?: boolean;
  /** How a waiting question card shows its questions (chatQuestionLayout); one at a time when omitted. */
  questionLayout?: QuestionLayout;
  /** The transcript's zoom level in percent; 100 when omitted. */
  zoom?: number;
  /** Session details' chosen width in the page's pixels (transcriptDetailsWidth); SIDE_WIDTH_MIN when omitted. */
  sideWidth?: number;
  /** The tool last chosen in a message box for this kind of session; the session's own tool when omitted. */
  composerTarget?: ComposerTarget;
  /**
   * Offer "Chat here" (a Claude Code session's own tab): the permission mode, and the chat's pending part and state
   * as they stand.
   */
  chat?: { mode: string; live: string; state: ReturnType<typeof chatStateMessage>; todos?: string; commands?: SlashCommand[]; commandsProvisional?: true; commandsAsk?: true };
  /** The notice above the message box that the session is live in another process (renderLiveNotice); empty for none. */
  liveNotice?: string;
  /**
   * Show the plan's usage limits (a Claude Code session's own tab), starting with `view`, the figures last read; a chat
   * sends newer ones as they come. With `spend`, the login is API-billed and the line shows this month's spend instead.
   */
  limits?: { view?: LimitsView; checking?: boolean; spend?: SpendView };
  /** What the session did, for the side panel; collected from `entries` when omitted. */
  insights?: SessionInsights;
  /** The agent vault server SessionsAI last started the session with, for the side panel (SA-430). */
  vaultServer?: VaultServerRecord;
  /** The agent vault items the session (or the run) worked on, for the header chip and the side panel (SA-437). */
  vaultItems?: TabVault;
  /** Where the session was forked from, for the header chip, and its own forks, for the side panel (SA-733). */
  forks?: ForkLinks;
  /** Search words for transcript.js to mark. */
  highlight?: string[];
  /** Shown in the shared preview tab: offer "Keep open". */
  preview?: boolean;
  /**
   * The page shows one of the session's subagent runs (from its own log), not the session: no session actions, with the
   * agent in the header and a way back to the session. Its message box passes a message on to the run (SA-279);
   * `blocked` says why it cannot send now ('' or none when it can).
   */
  subagent?: {
    name: string;
    agentId: string;
    agentType?: string;
    description?: string;
    blocked?: string;
    unsent?: RunUnsent[];
    /** Its Stop (SA-280): why it is off ('' when it can stop), and whether a stop is on its way. */
    stop?: { blocked: string; stopping: boolean };
    /**
     * The model and effort its own log says its latest request ran at, with any earlier pairs, as its card shows them
     * (SA-281); none before its first request.
     */
    model?: Partial<ModelEffort> & { earlier?: readonly ModelEffort[] };
    /** The title of the fork it was opened from, when the session is the original the fork copied it from. */
    back?: string;
  };
  /**
   * Offer keep-warm on the prompt cache tile and the top-bar timer (a Claude Code session's own tab), starting with
   * `view`, its keep-warm as it stands; the extension sends changes as they come.
   */
  keepWarm?: { view?: KeepWarmView };
  /**
   * A new Claude Code session not started yet (TranscriptTab.draft): no top-bar actions, Chat here as the message box's
   * only target, no Remote Control button, and a placeholder that says the first message starts the session. 'fork': it
   * is to be a fork, shown with the original's conversation (SA-737).
   */
  draft?: boolean | 'fork';
  /** The key the page had as a new session's tab, so the box keeps what was typed there (transcript.js). */
  adoptedFrom?: string;
  hasClaudeCode: boolean;
  cspSource: string;
  codiconCss: string;
  css: string;
  js: string;
  /** media/mentions.js, which transcript.js uses for the `@` menu; the page loads it first. */
  mentionsJs?: string;
  /** media/askState.js, which reads back what the tab kept of its question cards; the page loads it before transcript.js. */
  askStateJs?: string;
  /** media/resetText.js, the Plan usage line's reset wording; the page loads it before transcript.js too. */
  resetTextJs?: string;
  /** media/tooltip.js and its stylesheet, which show the page's tooltips (SA-289); the page loads it before the rest. */
  tooltipJs?: string;
  tooltipCss?: string;
  /** VS Code's `workbench.hover.delay`, for tooltip.js. */
  hoverDelay?: number;
  /** VS Code's `workbench.reduceMotion`; 'auto' (the system's setting) when omitted. */
  reduceMotion?: ReduceMotion;
}

const CLAUDE_MARK = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><g stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6L6 18"/></g></svg>`;

const TOOL_ICONS: Record<string, string> = {
  bash: 'terminal',
  powershell: 'terminal-powershell',
  read: 'file',
  write: 'new-file',
  edit: 'edit',
  multiedit: 'edit',
  notebookedit: 'notebook',
  grep: 'search',
  glob: 'file-submodule',
  webfetch: 'globe',
  websearch: 'globe',
  task: 'hubot',
  agent: 'hubot',
  todowrite: 'checklist',
  skill: 'sparkle',
  sendmessage: 'send',
  artifact: 'preview',
  // GitHub Copilot CLI and VS Code Chat.
  view: 'file',
  create: 'new-file',
  str_replace: 'edit',
  str_replace_editor: 'edit',
  apply_patch: 'edit',
  shell: 'terminal',
  run_in_terminal: 'terminal',
  report_intent: 'lightbulb',
  update_todo: 'checklist',
  fetch: 'globe',
  web_fetch: 'globe',
  think: 'lightbulb',
};

/** VS Code Chat tool ids carry a prefix ("copilot_readFile"); the rest names the action. */
const TOOL_WORDS: [RegExp, string][] = [
  [/read|view|open/i, 'file'],
  [/create|new/i, 'new-file'],
  [/edit|replace|insert|patch/i, 'edit'],
  [/terminal|run|exec|shell/i, 'terminal'],
  [/search|find|grep/i, 'search'],
  [/fetch|web/i, 'globe'],
  [/todo/i, 'checklist'],
];

function toolIcon(name: string): string {
  const key = name.toLowerCase();
  if (TOOL_ICONS[key]) {
    return TOOL_ICONS[key];
  }
  if (key.startsWith('mcp__')) {
    return 'plug';
  }
  if (key.startsWith('copilot_') || key.startsWith('vscode_')) {
    return TOOL_WORDS.find(([re]) => re.test(key))?.[1] ?? 'tools';
  }
  return 'tools';
}

function toolLabel(name: string): string {
  // mcp__server__tool -> server › tool
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[1].replace(/^claude_ai_|^plugin_/, '').replace(/_/g, ' ')} › ${m[2].replace(/_/g, ' ')}` : name;
}

/** Kept for the same reason as formatDateTime's in format.ts. */
let shortTime: Intl.DateTimeFormat | undefined;

/** A message's time of day, with the date as well in its tooltip. */
export function time(ts: string | undefined): string {
  if (!ts) {
    return '';
  }
  const t = Date.parse(ts);
  if (Number.isNaN(t)) {
    return '';
  }
  shortTime ??= new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const short = shortTime.format(t);
  return `<time title="${escapeHtml(formatDateTime(t))}">${escapeHtml(short)}</time>`;
}

function dayKey(ts: string | undefined): string | undefined {
  if (!ts) {
    return undefined;
  }
  const t = Date.parse(ts);
  return Number.isNaN(t) ? undefined : new Date(t).toDateString();
}

function dayLabel(ts: string): string {
  const d = new Date(Date.parse(ts));
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) {
    return 'Today';
  }
  if (d.toDateString() === yesterday.toDateString()) {
    return 'Yesterday';
  }
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
}

function lineCount(text: string): number {
  return text ? text.split('\n').length : 0;
}

function renderTool(p: ToolPart, running?: RunningCalls): string {
  // A call a PreToolUse hook refused, or the user denied, never ran: declined, as Chat here shows it live, not failed.
  const declined = !!p.result?.declined;
  const failed = !!p.result?.isError && !declined;
  const declinedLabel = p.result?.declinedBy === 'user' ? 'Declined' : 'Declined by a hook';
  // An Agent call whose subagent still runs has no result yet because it is not done, not because none was logged.
  const status = !p.result
    ? p.id && running?.has(p.id)
      ? '<i class="codicon codicon-loading codicon-modifier-spin status running" title="Running"></i>'
      : '<i class="codicon codicon-circle-large-outline status pending" title="No result recorded"></i>'
    : declined
      ? `<i class="codicon codicon-circle-slash status error" title="${declinedLabel}"></i>`
      : failed
        ? '<i class="codicon codicon-error status error" title="Failed"></i>'
        : '<i class="codicon codicon-check status ok" title="Succeeded"></i>';
  // An Edit or Write the user changed before allowing it: what ran is shown, with a note saying so.
  const edited = p.userModified ? `<div class="tool-edited-note"><i class="codicon codicon-edit"></i><span>${escapeHtml(USER_MODIFIED_NOTE)}</span></div>` : '';
  // An edit's change as a line diff: the logged hunks with line numbers, a new file's lines, or the edit's own text.
  const change = editChange(p);
  const counts = change && changeCounts(change);
  const tally = counts ? [counts.removed ? `−${counts.removed}` : '', counts.added ? `+${counts.added}` : ''].filter(Boolean).join(' ') : '';
  // The change in VS Code's own diff editor: the whole file before and after when the log has it.
  const openDiff =
    change && canOpenEditDiff(p)
      ? `<button class="tool-open-diff" data-cmd="openEditDiff" data-arg="${escapeHtml(p.id ?? '')}" title="Open this edit in VS Code's diff editor"><i class="codicon codicon-diff"></i>Open diff</button>`
      : '';
  const input = change
    ? `${edited}<div class="pane-label">Change${tally ? ` <span>${tally}</span>` : ''}${openDiff}</div>${renderChange(change)}`
    : `${edited}<div class="pane-label">Input</div><pre>${escapeHtml(p.input)}</pre>`;
  const output = p.result
    ? `<div class="pane-label">${declined ? declinedLabel : p.result.isError ? 'Error' : 'Output'} <span>${lineCount(p.result.text)} lines</span></div><pre class="${p.result.isError ? 'error' : ''}">${escapeHtml(p.result.text || '(empty)')}</pre>`
    : '';
  // What the user said when they denied it, under the row so it reads without opening it, as the chat's card shows it.
  const note =
    declined && p.result?.note
      ? `<div class="tool-declined-note"><i class="codicon codicon-comment"></i><span>You said: ${escapeHtml(p.result.note)}</span></div>`
      : '';
  return `
    <details class="tool${failed ? ' failed' : declined ? ' declined' : ''}">
      <summary>
        <i class="codicon codicon-${toolIcon(p.name)} tool-icon"></i>
        <span class="tool-name">${escapeHtml(toolLabel(p.name))}</span>
        ${p.hint ? `<span class="tool-hint">${escapeHtml(p.hint)}</span>` : '<span class="tool-hint"></span>'}
        ${p.userModified ? `<span class="tool-edited" title="${escapeHtml(USER_MODIFIED_NOTE)}"><i class="codicon codicon-edit"></i>edited by you</span>` : ''}
        ${status}
      </summary>
      <div class="tool-body">${input}${output}</div>
    </details>${note}`;
}

function renderParts(parts: TranscriptPart[], role: 'assistant' | 'user' | 'peer', showThinking: boolean, running?: RunningCalls): string {
  const out: string[] = [];
  let tools: ToolPart[] = [];
  const flushTools = () => {
    if (!tools.length) {
      return;
    }
    const declined = tools.filter((t) => t.result?.declined).length;
    const failed = tools.filter((t) => t.result?.isError).length - declined;
    out.push(`
      <div class="tool-group">
        <div class="tool-group-head"><i class="codicon codicon-tools"></i>${tools.length} tool call${tools.length === 1 ? '' : 's'}${failed ? ` <span class="failed-count">· ${failed} failed</span>` : ''}${declined ? ` <span class="declined-count">· ${declined} declined</span>` : ''}</div>
        ${tools.map((t) => renderTool(t, running)).join('')}
      </div>`);
    tools = [];
  };
  for (const p of parts) {
    if (p.kind === 'tool_use' && !p.ask && !p.plan) {
      tools.push(p);
      continue;
    }
    flushTools();
    if (p.kind === 'tool_use' && p.plan) {
      // Claude's plan, likewise: the plan card the chat showed, the plan readable and whether it was approved (SA-228).
      out.push(renderLoggedPlan(p.plan, p.id));
    } else if (p.kind === 'tool_use') {
      // Claude's questions read as the conversation they are, not as a tool call: the card the chat showed, with the
      // answers, where they were asked. Not a tool row, so hiding tool calls leaves it (SA-227).
      out.push(renderLoggedAsk(p.ask!, p.id));
    } else if (p.kind === 'text') {
      out.push(`<div class="md">${renderMarkdown(p.text, role === 'assistant' ? 'assistant' : 'user')}</div>`);
    } else if (p.kind === 'thinking' && showThinking) {
      out.push(`<details class="thinking"><summary><i class="codicon codicon-lightbulb"></i>Thinking</summary><div class="md">${renderMarkdown(p.text)}</div></details>`);
    } else if (p.kind === 'hooks') {
      // A start's SessionStart hooks: one collapsed row, as Chat here showed it live (SA-417).
      out.push(renderStartHooks(p.hooks));
    } else if (p.kind === 'tool_result') {
      out.push(`<details class="tool"><summary><i class="codicon codicon-output tool-icon"></i><span class="tool-name">Tool result</span><span class="tool-hint"></span></summary><div class="tool-body"><pre>${escapeHtml(p.text)}</pre></div></details>`);
    }
  }
  flushTools();
  return out.join('');
}

function initials(name: string): string {
  const words = name.split(/[\s\-_]+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2)).toUpperCase();
}

/** The assistant's avatar: Claude's mark, or the source's codicon. */
function assistantMark(source: SourceInfo): string {
  return source.id === 'claude' ? CLAUDE_MARK : `<i class="codicon codicon-${source.icon}"></i>`;
}

/** What answering a prompt cost and took, beside the prompt. */
function turnChip(t: TurnStats | undefined): string {
  if (!t) {
    return '';
  }
  const took = t.durationMs !== undefined ? formatDuration(t.durationMs) : '';
  const title = `Answering this prompt: ${t.requests} request${t.requests === 1 ? '' : 's'}, ${formatTokens(t.outputTokens)} output tokens${took ? `, ${took}` : ''}. Subagents not included.${
    t.pricing === 'copilot' ? ' Estimated from the AI credits Copilot CLI logged (1 AI credit = $0.01).' : ''
  }`;
  return `<span class="turn-chip" title="${escapeHtml(title)}"><i class="codicon codicon-credit-card"></i>${formatUsd(t.cost)}${took ? ` · ${took}` : ''}</span>`;
}

/** A reply longer than this starts collapsed, so a long report doesn't push the main conversation away. */
const SUBAGENT_OPEN_CHARS = 1200;
const SUBAGENT_OPEN_LINES = 16;
/** A prompt up to this long is shown open; longer ones (most briefs) are a click away. */
const SUBAGENT_PROMPT_OPEN_CHARS = 300;

/**
 * The foreground subagents still running, by the id of the Agent call that started each, with the step each is on
 * when its log shows one. A foreground call has no result until its subagent is done, so these are the calls whose
 * missing result means "not yet", not "never logged".
 */
type RunningCalls = Map<string, string | undefined>;

/**
 * The foreground subagent entries whose run is running by the rule the details panel's rows use (subagentProgress):
 * no result for its call, no end in its own log, and a process with the session open. A background launch and a
 * hand-back are left out: launchState has the first, and the second says what it is. So is a call with its result whose run SendMessage resumed
 * (SA-581): its card keeps the reply, and only its Agents row runs.
 */
function runningCalls(entries: readonly TranscriptEntry[], progress: ReadonlyMap<string, RowProgress> | undefined): RunningCalls {
  const out: RunningCalls = new Map();
  if (!progress?.size) {
    return out;
  }
  for (const e of entries) {
    const s = e.role === 'subagent' ? e.subagent : undefined;
    const p = s?.agentId ? progress.get(s.agentId) : undefined;
    if (s?.toolUseId && !s.background && !s.handback && p?.running && !p.answered) {
      out.set(s.toolUseId, p.step);
    }
  }
  return out;
}

/**
 * What the card of a background launch says of its run (SA-899), or undefined for one that says what it did before: its
 * reply, that it was stopped, or that it started. One whose reply reached the main session stays as it is, also while it
 * is resumed. A reply from before it went on stays when it is cut off, unless it had only said that it waits. `unknown`:
 * that isn't its reply either, and nothing else is known. `replied`: the card has a text to show. Its row in Session
 * details goes by this too, so that the two agree on one that was cut off (SA-904).
 */
function shownLaunch(
  s: Pick<NonNullable<TranscriptEntry['subagent']>, 'background' | 'handback' | 'stopped' | 'unfinished'>,
  replied: boolean,
  p: RowProgress | undefined,
): 'running' | 'waiting' | 'unknown' | 'cut-off' | undefined {
  if (!p?.launch || !s.background || s.handback || !(s.unfinished || s.stopped || replied)) {
    return undefined;
  }
  if (p.launch === 'running') {
    return 'running';
  }
  if (s.stopped || p.stopped) {
    return undefined;
  }
  if (p.launch === 'waiting' || p.launch === 'waiting-unknown') {
    return p.launch === 'waiting' ? 'waiting' : 'unknown';
  }
  return p.launch === 'cut-off-waiting' || s.unfinished ? 'cut-off' : undefined;
}

/**
 * The running calls and their steps, where each background launch stands, and each subagent card's model and effort, as
 * one string, to tell whether a redraw would change anything: a card redraws when its label first shows or changes, not
 * on every append. A background run's steps are not in it: its card doesn't show them, and it can work for hours.
 */
function runningKey(entries: readonly TranscriptEntry[], progress: ReadonlyMap<string, RowProgress> | undefined): string {
  const models = new Map<string, string>();
  // Its Stop (offered, or on its way) and whether its own log says it was stopped: each redraws its card (SA-280).
  const stops = new Map<string, string>();
  const launches = new Map<string, string>();
  for (const e of entries) {
    const id = e.role === 'subagent' ? e.subagent?.agentId : undefined;
    const p = id ? progress?.get(id) : undefined;
    const launch = id ? shownLaunch(e.subagent!, e.parts.length > 0, p) : undefined;
    if (launch) {
      launches.set(id!, launch);
    }
    if (id && p?.model) {
      models.set(id, modelEffortTitle(p));
    }
    if (id && (p?.stop || p?.stopped)) {
      stops.set(id, `${p.stop ?? ''}${p.stopped ? ' stopped' : ''}`);
    }
  }
  return JSON.stringify([[...runningCalls(entries, progress)], [...models], [...stops], [...launches]]);
}

/** How long a subagent Claude Code said it stopped keeps its "Stopping…" if its logs do not say so first (SA-280). */
const STOPPING_HOLD_MS = 10_000;

/**
 * Stop Them and Rewind (SA-421): how long to watch for a turn Claude Code starts by itself after the stops, or when it
 * refused the rewind for queued commands, and how long at most to wait for that turn to end before giving up.
 */
const STOP_THEN_REWIND_START_MS = 3_000;
const STOP_THEN_REWIND_CAP_MS = 60_000;

/** What a stopped subagent's card says in place of its reply (SA-280). */
const STOPPED_LABEL = 'Stopped before it replied.';
/** What a background launch's card says in place of a reply while its run works, waits, or once it was cut off (SA-899). */
const LAUNCH_LABELS = { running: 'Running in the background.', unknown: '', waiting: 'Waiting on its own background work.', 'cut-off': "Didn't finish, so there is no reply." };
const CUT_OFF_TITLE = 'It stopped with the Claude Code process that ran it. If that one is still open, it goes on there.';

/** The text a running subagent's card shows: that it runs, and its current step when its log has one. */
function runningLabel(step: string | undefined): string {
  return step ? `Running · ${step}` : 'Running';
}

/**
 * A subagent's run: its own speaker, with the prompt it was given and the reply it sent back. `progress` (by agent id)
 * gives the model and effort its own log says its latest request ran at, shown on the speaker line.
 */
function renderSubagent(e: TranscriptEntry, running?: RunningCalls, progress?: ReadonlyMap<string, RowProgress>): string {
  const s = e.subagent ?? {};
  const name = s.name ?? 'Subagent';
  const p = s.agentId ? progress?.get(s.agentId) : undefined;
  const launch = shownLaunch(s, e.parts.length > 0, p);
  // Still running: what its log holds so far is not its reply yet, so the card says it runs instead.
  const isRunning = launch === 'running' || (!!s.toolUseId && !!running?.has(s.toolUseId));
  const runs = launch ? LAUNCH_LABELS[launch] : isRunning ? runningLabel(running!.get(s.toolUseId!)) : '';
  // Stopped before it replied (SA-280): the main log or its own says so, and it is not running again. A foreground
  // call's card keeps what its result said while a resumed run goes on.
  const stopped = !s.handback && !isRunning && !(p?.running && !p.answered) && (!!s.stopped || !!p?.stopped);
  const reply = launch || isRunning || stopped ? '' : e.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('\n\n');
  const open = reply.length <= SUBAGENT_OPEN_CHARS && lineCount(reply) <= SUBAGENT_OPEN_LINES;
  // A card the user closed still says, in its summary, that the run goes on.
  const preview = runs || (stopped ? STOPPED_LABEL : reply.replace(/\s+/g, ' ').trim().slice(0, 160));
  const prompt = s.prompt
    ? `<details class="subagent-prompt"${s.prompt.length <= SUBAGENT_PROMPT_OPEN_CHARS ? ' open' : ''}><summary><i class="codicon codicon-arrow-right"></i>Prompt <span>${lineCount(s.prompt)} lines</span></summary><div class="md">${renderMarkdown(s.prompt)}</div></details>`
    : '';
  const body = isRunning
    ? `<div class="subagent-reply running"><i class="codicon codicon-loading codicon-modifier-spin"></i><span>${escapeHtml(runs)}</span></div>`
    : launch && runs
      ? `<div class="subagent-reply none ${launch}"${launch === 'cut-off' ? ` title="${CUT_OFF_TITLE}"` : ''}>${escapeHtml(runs)}</div>`
      : stopped
        ? `<div class="subagent-reply none stopped">${STOPPED_LABEL}</div>`
        : reply
          ? `<div class="subagent-reply"><div class="pane-label">Reply</div><div class="md">${renderMarkdown(reply)}</div></div>`
          : s.background
            ? '<div class="subagent-reply none">Started in the background. Its reply appears where it reached the main session.</div>'
            : '<div class="subagent-reply none">No reply recorded.</div>';
  // A launch says it started in the background; a hand-back says it is the reply arriving; a running one that it runs.
  const state = s.handback
    ? '<span class="pill subagent-pill"><i class="codicon codicon-reply"></i>reply</span>'
    : isRunning
      ? '<span class="pill subagent-pill running"><i class="codicon codicon-loading codicon-modifier-spin"></i>running</span>'
      : launch === 'waiting'
        ? '<span class="pill subagent-pill waiting"><i class="codicon codicon-watch"></i>waiting</span>'
        : launch === 'cut-off'
          ? `<span class="pill subagent-pill cut-off" title="${CUT_OFF_TITLE}"><i class="codicon codicon-circle-slash"></i>unfinished</span>`
          : stopped
            ? '<span class="pill subagent-pill stopped"><i class="codicon codicon-debug-stop"></i>stopped</span>'
            : s.background && !reply
              ? '<span class="pill subagent-pill"><i class="codicon codicon-run-all"></i>background</span>'
              : '';
  const desc = s.handback ? (s.description ? `Reply: ${s.description}` : 'Reply') : s.description ?? 'Prompt and reply';
  // Nothing when its log records no model (none yet, or no log of its own): never a guess.
  const model = modelEffortHtml(p, escapeHtml);
  // Its Stop, after the chip, while the chat in this window can stop it (SA-280).
  const stop = p?.stop && s.agentId && !s.handback && launch !== 'cut-off' ? stopButtonHtml(s.agentId, stopName(s.name, s.description), 'card', p.stop === 'stopping') : '';
  // Only a run whose log was read has an agent id, so a missing log gets no control that would lead nowhere.
  const openRun = s.agentId
    ? `<button class="subagent-open" data-cmd="openSubagent" data-arg="${escapeHtml(s.agentId)}" title="Open this run's full log: its tool calls and messages"><i class="codicon codicon-go-to-file"></i>Open run</button>`
    : '';
  return `
    <div class="msg subagent${s.handback ? ' handback' : ''}">
      <div class="avatar subagent-avatar" title="${escapeHtml(name)}"><i class="codicon codicon-hubot"></i></div>
      <div class="msg-main">
        <div class="msg-meta"><strong>${escapeHtml(name)}</strong>${s.name ? '<span class="pill subagent-pill">subagent</span>' : ''}${state}${model}${stop}${time(e.timestamp)}${openRun}</div>
        <details class="subagent-card"${open ? ' open' : ''}>
          <summary>
            <i class="codicon codicon-chevron-right"></i>
            <span class="subagent-desc">${escapeHtml(desc)}</span>
            <span class="subagent-preview">${escapeHtml(preview)}</span>
          </summary>
          ${prompt}${body}
        </details>
      </div>
    </div>`;
}

/** Who the speakers are: in a subagent run, its prompts come from the main session and its replies are the agent's. */
interface Speakers {
  user: string;
  assistant: string;
}

/**
 * A prompt's images as thumbnails, in the order sent. None carries its bytes: the page asks for each one by its id when
 * it comes into view. One the transcript cannot draw (another type, no data) is the "[image]" placeholder from the start.
 */
function renderPromptImages(images: readonly LoggedImage[]): string {
  if (!images.length) {
    return '';
  }
  const items = images.map((im, i) => {
    const n = images.length === 1 ? 'The image' : `Image ${i + 1}`;
    return drawable(im)
      ? `<button type="button" class="prompt-image" data-image="${escapeHtml(imageId(im))}" title="${n}: click to open it full size" aria-label="${n}, open full size"></button>`
      : `<span class="prompt-image-missing">${escapeHtml(imagesLabel(1))}</span>`;
  });
  return `<div class="prompt-images">${items.join('')}</div>`;
}

/** The line for background agents that hadn't finished when Claude Code was started again (SA-896). Each name opens its run. */
function renderUnfinished(u: UnfinishedAgents): string {
  const names = u.agents.map((a) =>
    a.agentId
      ? `<button type="button" class="unfinished-agent" data-cmd="openSubagent" data-arg="${escapeHtml(a.agentId)}" title="Open this run's full log: its tool calls and messages">${escapeHtml(a.description)}</button>`
      : escapeHtml(a.description),
  );
  const list = [...names, unfinishedMore(u)].filter(Boolean).join(' · ');
  const tip = 'They stop with the Claude Code process that ran them. If that one is still open, they go on there.';
  return `<div class="divider system unfinished"><div><span title="${tip}"><i class="codicon codicon-hubot"></i>${escapeHtml(unfinishedHeading(u.total))}</span>${list ? `<div class="unfinished-agents">${list}</div>` : ''}</div></div>`;
}

function renderEntry(
  e: TranscriptEntry,
  showThinking: boolean,
  source: SourceInfo,
  index: number,
  speakers?: Speakers,
  running?: RunningCalls,
  progress?: ReadonlyMap<string, RowProgress>,
): string {
  if (e.role === 'subagent') {
    return renderSubagent(e, running, progress);
  }
  if (e.unfinished) {
    return renderUnfinished(e.unfinished);
  }
  if (e.role === 'system') {
    const text = e.parts.map((p) => ('text' in p ? p.text : '')).join(' ');
    return `<div class="divider system"><span><i class="codicon codicon-fold"></i>${escapeHtml(text)}</span></div>`;
  }
  if (e.role === 'user') {
    const images = e.images ?? [];
    // The thumbnails stand in for the parser's "[image]" placeholder; a thumbnail that cannot be drawn shows it instead.
    let parts = images.length ? e.parts.filter((p) => !(p.kind === 'text' && p.text === imagesLabel(images.length))) : e.parts;
    // The editor context that went with it (SA-345) shows as chips; for a prompt of context alone they stand in for the
    // parser's placeholder text too.
    const context = e.context ?? [];
    if (context.length) {
      parts = parts.filter((p) => !(p.kind === 'text' && p.text === ideContextPlaceholder(context)));
    }
    const chips = contextChips(
      context.map((c) => ({
        label: ideContextLabel(c),
        title: c.lines ? `Sent with the message: ${c.lines[0] === c.lines[1] ? `line ${c.lines[0]}` : `lines ${c.lines[0]} to ${c.lines[1]}`} of ${c.path}, and their text` : `Sent with the message: the name of the open file, ${c.path}`,
      })),
    );
    const body = renderParts(parts, 'user', showThinking) + renderPromptImages(images) + chips;
    const queued = e.relayed
      ? '<span class="pill relayed" title="Passed on by the main session while this subagent was working. The subagent read it at its next step."><i class="codicon codicon-mail"></i>passed on mid-run</span>'
      : e.queued
        ? '<span class="pill" title="Sent while Claude was still working on an earlier prompt. Claude read it during that turn."><i class="codicon codicon-history"></i>sent mid-turn</span>'
        : '';
    // Rewind (SA-324): on a Claude Code prompt with a record of its own, outside a subagent's run. The page shows it only
    // in a tab that can Chat here, and greys it out with the reason while a rewind cannot go (rewindState).
    // A prompt taken into a running turn has one too (SA-408), marked, with the prompt that started the turn, whose
    // file checkpoint Code Only restores (SA-418).
    const midTurn = e.midTurn ? ` data-mid-turn="1"${e.turnPrompt ? ` data-turn-prompt="${escapeHtml(e.turnPrompt)}"` : ''}` : '';
    const rewind = e.uuid && !speakers ? `<button type="button" class="msg-rewind" data-rewind="${escapeHtml(e.uuid)}"${midTurn} title="${REWIND_TITLE}" aria-label="${REWIND_TITLE}"><i class="codicon codicon-discard"></i></button>` : '';
    // Fork from here (SA-739), where there is something before the prompt to fork. Shown only in a session's own tab.
    const kept = e.forkAt?.compacted;
    const forkTitle = escapeHtml(kept ? `Fork from here: not at this message. ${FORK_KEPT_REASON}.` : FORK_HERE_TITLE);
    const fork =
      e.uuid && e.forkAt && !speakers
        ? `<button type="button" class="msg-fork" data-fork="${escapeHtml(e.uuid)}"${kept ? ' aria-disabled="true"' : ''} title="${forkTitle}" aria-label="${forkTitle}"><i class="codicon codicon-repo-forked"></i></button>`
        : '';
    // What Claude Code knows this entry by as the latest prompt seen, which a rewind names (SA-332): a command has no
    // Rewind button but still counts.
    const seen = e.seen && !speakers ? ` data-seen="${escapeHtml(e.seen)}"` : '';
    return body
      ? `<div class="msg user" id="msg-${index}"${seen}><div class="msg-meta">${rewind}${fork}${turnChip(e.turn)}${queued}${escapeHtml(speakers?.user ?? 'You')} ${time(e.timestamp)}</div><div class="bubble">${body}</div></div>`
      : '';
  }
  if (e.role === 'peer') {
    const first = e.parts[0];
    // Copilot CLI's come from another agent (SA-386); Claude Code's from another session.
    const agent = source.id === 'copilot-cli';
    const fallback = agent ? 'Another agent' : 'Another session';
    const from = first?.kind === 'text' ? first.from ?? fallback : fallback;
    // Its images, as a prompt's: the thumbnails stand in for the placeholder text.
    const images = e.images ?? [];
    const parts = images.length ? e.parts.filter((p) => !(p.kind === 'text' && p.text === imagesLabel(images.length))) : e.parts;
    return `
      <div class="msg peer">
        <div class="avatar peer-avatar" title="${escapeHtml(from)}">${escapeHtml(initials(from))}</div>
        <div class="msg-main">
          <div class="msg-meta"><strong>${escapeHtml(from)}</strong><span class="pill">${agent ? 'agent message' : 'session message'}</span>${time(e.timestamp)}</div>
          <div class="peer-card">${renderParts(parts, 'peer', showThinking)}${renderPromptImages(images)}</div>
        </div>
      </div>`;
  }
  const body = renderParts(e.parts, 'assistant', showThinking, running);
  if (!body) {
    return '';
  }
  const role = e.role === 'tool' ? 'Tools' : escapeHtml(speakers?.assistant ?? source.assistant);
  const branch = e.branch
    ? '<span class="pill" title="Two Claude Code processes wrote to this session at the same time, so the log holds two branches of the conversation. This reply answers the prompt above; it was logged after the other branch went on."><i class="codicon codicon-git-branch"></i>other branch</span>'
    : '';
  return `
    <div class="msg assistant">
      <div class="avatar ${source.id === 'claude' ? 'claude-avatar' : 'source-avatar'}">${assistantMark(source)}</div>
      <div class="msg-main">
        <div class="msg-meta"><strong>${role}</strong>${branch}${time(e.timestamp)}</div>
        ${body}
      </div>
    </div>`;
}

const CONTEXT_WARN = 0.8;

/** Display names for where the message box can send. */
function targetInfo(target: ComposerTarget, hasClaudeCode: boolean): { label: string; icon: string } {
  if (target === 'here') {
    return { label: 'Chat here', icon: 'comment' };
  }
  if (target === 'claude-chat') {
    return { label: 'Claude Code chat', icon: 'comment-discussion' };
  }
  if (target === 'chat-here') {
    // Not "Chat here", which is this session in this tab.
    return { label: 'New Chat here session', icon: 'comment' };
  }
  const s = SOURCES[target];
  return { label: target === 'claude' && hasClaudeCode ? 'Claude Code CLI' : s.label, icon: target === 'claude' ? 'terminal' : s.icon };
}

/**
 * The message box at the bottom of the page: type the next message and it goes to this session, or to a new one with
 * a handoff. What transcript.js needs to pick and describe the route goes in as JSON; the extension does the sending.
 */
function composerData(session: SessionInfo, o: HtmlOptions) {
  const own = sourceOf(session);
  // 'chat-here' is a new Claude Code session in a tab of its own, with a handoff, after the other Claude Code targets.
  const all: ContinueTarget[] = ['claude', 'claude-chat', 'chat-here', 'copilot-cli', 'vscode-chat'];
  const tools = [own, ...all.filter((t) => t !== own)].filter((t) => t !== 'claude-chat' || o.hasClaudeCode);
  // A new session not started yet can only be chatted with here: there is nothing to resume or hand off elsewhere.
  const targets: ComposerTarget[] = o.chat && o.draft ? ['here'] : o.chat ? ['here', ...tools] : tools;
  // The context and cache that tip the message box towards a handoff are Claude Code's only: a Copilot CLI session's
  // figures are shown in the header, but do not change what the box suggests.
  const usage = own === 'claude' ? session.usage : undefined;
  const fill = usage?.context ? usage.context.tokens / usage.context.limit : 0;
  // "Chat here" is the default for a Claude Code or Copilot CLI session. A remembered "claude" or "copilot-cli" (the CLI
  // in a terminal) predates it, when it was the only way to send to the session, so it counts as no choice.
  const remembered = o.chat && o.composerTarget === own ? undefined : o.composerTarget;
  return {
    target: remembered && targets.includes(remembered) ? remembered : targets[0],
    targets: targets.map((id) => ({
      id,
      ...targetInfo(id, o.hasClaudeCode),
      same: id === 'here' || canResumeIn(own, id),
      cli: id !== 'claude-chat' && id !== 'vscode-chat' && id !== 'here' && id !== 'chat-here',
    })),
    chat: o.chat && {
      mode: o.chat.mode,
      modes: chatModes(own),
      // The model picker's choices; `state.model` says which one shows. A Copilot CLI tab's (SA-334) come with the state
      // (`copilotModels`), as `copilot help config` is read in the background; `modelsFor` tells the page whose they are.
      models: own === 'claude' ? CHAT_MODELS : own === 'copilot-cli' ? [] : null,
      modelsFor: own === 'claude' ? 'claude' : own === 'copilot-cli' ? 'copilot' : undefined,
      // The effort picker's levels after Default (Claude Code, and Copilot CLI's own since SA-338); `state.effort` says
      // which one shows. `modelsFor` tells the page whose levels they are.
      efforts: own === 'claude' ? EFFORTS : own === 'copilot-cli' ? COPILOT_EFFORTS : null,
      live: o.chat.live,
      state: o.chat.state,
      // Claude's to-do list (Claude Code only), for the panel above the chat bar; empty hides it.
      todos: o.chat.todos ?? '',
      // The `/` menu's rows (slashCommands.ts): empty offers no menu.
      commands: o.chat.commands ?? [],
      // The rows are another folder's, shown until this folder's own come (SA-187): the menu says so, and `/` asks.
      commandsProvisional: o.chat.commandsProvisional,
      // A Copilot CLI tab's skills are read only once `/` is typed (SA-339): an empty list still asks, once.
      commandsAsk: o.chat.commandsAsk,
      // The `@` menu of the folder's files, named by the tool that reads the mentions: Claude Code reads a mentioned file
      // in itself (SA-124); Copilot CLI attaches it for its model to open, and cannot take a path with a space (SA-318),
      // so media/mentions.js leaves those out and never quotes.
      mentions: own === 'claude' ? 'claude' : own === 'copilot-cli' ? 'copilot' : undefined,
      // The ⌃ menu's Continue in terminal (SA-218, SA-335): a Claude Code or Copilot CLI session that has started.
      terminal: ((own === 'claude' || own === 'copilot-cli') && !o.draft) || undefined,
      // Who works in the background, and who replies, for the message box's and the chat bar's wording.
      tool: SOURCES[own].label,
      assistant: chatSpeaker(own).name,
      // A new session's tab: the line under the box says the first message starts it.
      draft: o.draft || undefined,
      // Pasted or dropped images go with the message to Claude Code only (docs/dev/copilot-chat.md says why not Copilot).
      images: own === 'claude' ? { types: CHAT_IMAGE_TYPES, maxBytes: MAX_IMAGE_BYTES, max: MAX_IMAGES, maxTotalBytes: MAX_MESSAGE_IMAGE_BYTES } : null,
    },
    context: fill >= CONTEXT_WARN ? Math.round(fill * 100) : 0,
    // When the prompt cache lapses (ms since epoch); 0 when unknown, as for sources without usage. A keep-warm refresh
    // the log never sees moves it on; the page follows keep-warm's later changes itself.
    cacheExpires: cacheExpiresWith(usage?.cache ? usage.cache.lastRequest + usage.cache.ttlMs : undefined, o.keepWarm?.view) ?? 0,
    // Tokens in the context at the last request: re-caching a small conversation costs little, so only a large one
    // with an expired cache defaults to a handoff.
    contextTokens: usage?.context?.tokens ?? 0,
  };
}

function renderComposer(session: SessionInfo, o: HtmlOptions): string {
  const data = composerData(session, o);
  // "Chat here" only: the permission mode, what the chat is doing, Stop while a turn runs, and a way to end the chat.
  const copilot = sourceOf(session) === 'copilot-cli';
  const tool = SOURCES[sourceOf(session)].label;
  const modeTitle = copilot
    ? 'What Copilot may do in this chat, and whether it asks you first. A change applies from the next tool call.'
    : 'Permission mode for Claude Code in this chat. Changing it restarts Claude Code between turns.';
  // The to-do list sits with the message box, pinned at the bottom, so it never fights the pinned header at the top.
  const todos = o.chat ? `<section class="chat-todos" id="chat-todos" aria-label="${chatSpeaker(sourceOf(session)).name}'s to-do list" hidden></section>\n  ` : '';
  // The pickers are chips (SA-212): an icon, the current value's short name and a ▾, sized to that name. Each opens
  // its list in the one chat-pick-menu, which transcript.js fills; `data-role` names the picker for screen readers
  // ("Permission mode: Auto") and its tooltip, which `data-about` ends.
  const chip = (id: string, icon: string, role: string, about: string) =>
    `<button type="button" class="chat-pick" id="${id}" aria-haspopup="listbox" aria-expanded="false" aria-controls="chat-pick-menu" data-role="${role}" data-about="${escapeHtml(about)}"><i class="codicon codicon-${icon}" aria-hidden="true"></i><span class="chat-pick-label"></span><i class="codicon codicon-chevron-down chat-pick-caret" aria-hidden="true"></i></button>`;
  const pickers =
    chip('chat-mode', 'shield', copilot ? 'Tool permissions' : 'Permission mode', modeTitle) +
    (copilot
      ? // SA-334: the model; SA-338: the reasoning effort, as `--reasoning-effort`.
        chip(
          'chat-model',
          'hubot',
          'Model',
          'A change applies from the next message. The list is the models this Copilot CLI version knows; your account may not have them all, and Copilot CLI refuses one it does not have.',
        ) +
        chip(
          'chat-effort',
          'dashboard',
          'Effort',
          'A change applies from the next message. Which levels a model takes depends on the model, and Auto takes none; Copilot CLI refuses a level the model does not take.',
        )
      : chip('chat-model', 'hubot', 'Model', 'A change applies from the next message, with no restart, and every chat this tab starts later uses it too.') +
        chip('chat-effort', 'dashboard', 'Effort', 'A change applies from the next message, with no restart, and every chat this tab starts later uses it too.'));
  // The chat's status row above the box (SA-213): what the chat is doing, on one line, then Stop, and Remote Control and
  // End chat as icon-only buttons named by their aria-label and tooltip. The pickers sit inside the box, below.
  const chatBar = o.chat
    ? `${todos}<div class="chat-bar" id="chat-bar" hidden>
    <span class="chat-state" id="chat-state" aria-live="polite"></span>
    <button class="btn" id="chat-stop" title="${copilot ? COPILOT_STOP_TIP : 'Stop the running turn'}" hidden><i class="codicon codicon-debug-stop" aria-hidden="true"></i><span>Stop</span></button>
    ${copilot || o.draft ? '' : '<button class="btn chat-icon-btn" id="chat-remote" aria-label="Remote Control" aria-pressed="false" hidden><i class="codicon codicon-remote" aria-hidden="true"></i></button>'}
    <button class="btn chat-icon-btn" id="chat-end" aria-label="End chat" title="End chat: closes the ${tool} process behind it${copilot ? ' and stops everything it has running in the background' : ''}" hidden><i class="codicon codicon-close" aria-hidden="true"></i></button>
  </div>${copilot ? '' : '\n  <div class="chat-remote" id="chat-remote-info" role="status" hidden></div>'}`
    : '';
  // The pickers' toolbar along the bottom of the box, left of Send; hidden with the status row, when another target is picked.
  const chatPickers = o.chat ? `<div class="chat-pickers" id="chat-pickers" role="group" aria-label="Chat settings" hidden>${pickers}</div>\n    ` : '';
  const pickMenu = o.chat ? '\n    <div class="composer-menu chat-pick-menu" id="chat-pick-menu" role="listbox" hidden></div>' : '';
  const notice = o.liveNotice ?? '';
  const prompt = o.draft === 'fork' ? 'Message to start the fork' : o.draft ? `Message to start a new ${tool} session` : 'Message to continue this session';
  // The box's `data-vscode-context` puts Paste as Plain Text in its right-click menu, beside VS Code's own Cut, Copy and
  // Paste (package.json, webview/context), and nowhere else on the page.
  return `<footer class="composer" id="composer" data-composer="${escapeHtml(JSON.stringify(data))}">
  <div class="live-elsewhere" id="live-elsewhere" role="status"${notice ? '' : ' hidden'}>${notice}</div>
  ${chatBar}
  <div class="composer-images" id="composer-images" aria-label="Images to send with the message" hidden></div>
  ${o.chat && !copilot ? '<div class="composer-context" id="composer-context" hidden></div>' : ''}
  <div class="composer-note" id="composer-note" role="status" hidden></div>
  <div class="composer-box">
    <textarea id="composer-input" rows="1" placeholder="${prompt}" aria-label="${prompt}" aria-describedby="composer-status" data-vscode-context="${escapeHtml(JSON.stringify({ webviewSection: 'composer' }))}"></textarea>
    ${chatPickers}<div class="composer-actions">
      <button class="btn primary" id="composer-send" title="Send (Enter). Shift+Enter adds a line."><i class="codicon codicon-send"></i><span>Send</span></button>
      <button class="icon-btn" id="composer-more" title="Where to send" aria-haspopup="menu" aria-expanded="false" aria-controls="composer-menu"${o.draft ? ' hidden' : ''}><i class="codicon codicon-chevron-up"></i></button>
    </div>
    <div class="composer-menu" id="composer-menu" role="menu" hidden></div>${pickMenu}
    ${o.chat ? '<div class="composer-menu slash-menu" id="slash-menu" role="listbox" aria-label="Slash commands and skills" hidden></div>' : ''}
    ${o.chat ? '<div class="composer-menu slash-menu mention-menu" id="mention-menu" role="listbox" aria-label="Files and folders to mention" hidden></div>' : ''}
  </div>
  <div class="composer-status" id="composer-status" aria-live="polite"></div>
</footer>`;
}

/** A cache lifetime as the tiles name it: "30-minute", "1-hour". */
function ttlName(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  return min % 60 === 0 ? `${min / 60}-hour` : `${min}-minute`;
}

/** AI credits, to two decimals ("1.01"), with thousands separators. */
function formatCredits(credits: number): string {
  return credits.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

const formatCount = (n: number): string => n.toLocaleString('en-US');

/**
 * Context, prompt cache, cost and token tiles, with the cost broken down by token type underneath. With `keepWarm`,
 * the cache tile opens the keep-warm menu while the cache is warm (transcript.js makes it a button then).
 */
function renderStats(u: UsageSummary, keepWarm = false): string {
  const tiles: string[] = [];
  // A Copilot CLI session's figures: an estimate from the AI credits its log records (copilotUsage.ts).
  const copilot = u.pricing === 'copilot';
  if (u.context) {
    const fill = u.context.tokens / u.context.limit;
    tiles.push(`
      <div class="stat${fill >= CONTEXT_WARN ? ' warn' : ''}">
        <div class="stat-label"><i class="codicon codicon-pie-chart"></i>Context</div>
        <div class="stat-value">${formatTokens(u.context.tokens)}<span> / ${formatTokens(u.context.limit)}</span></div>
        <div class="meter"><span data-fill="${fill.toFixed(4)}"></span></div>
        <div class="stat-sub">${Math.round(fill * 100)}% full at the last request</div>
      </div>`);
  }
  if (u.cache) {
    const expires = u.cache.lastRequest + u.cache.ttlMs;
    const ttl = copilot ? ttlName(u.cache.ttlMs) : u.cache.ttlMs >= 3_600_000 ? '1-hour' : '5-minute';
    const about = copilot
      ? `Copilot caches the conversation on the service so the next request reads it at a fraction of the input price. Each request refreshes the ${ttl} timer; after it lapses, the next request sends the whole context at the full input price again.`
      : `Claude Code caches the conversation so the next request reads it at a fraction of the input price. Each request refreshes the ${ttl} timer; after it lapses, resuming writes the whole context to the cache again.`;
    tiles.push(`
      <div class="stat cache" data-expires="${expires}" data-last="${u.cache.lastRequest}"${keepWarm ? ` data-keep-warm="${KEEP_WARM_LEAD_MS}"` : ''} title="${about}">
        <div class="stat-label"><i class="codicon codicon-watch"></i>Prompt cache</div>
        <div class="stat-value" data-cache-value></div>
        <div class="stat-sub"><span data-cache-sub></span> · ${ttl} cache</div>${
          keepWarm
            ? `
        <div class="keep-warm-note" data-keep-warm-note hidden></div>
        <button class="btn keep-warm-stop" data-cmd="keepWarmStop" title="Stop keeping the prompt cache warm" hidden><i class="codicon codicon-debug-stop"></i><span>Stop</span></button>`
            : ''
        }
      </div>`);
  }
  const requests = `${u.requests} request${u.requests === 1 ? '' : 's'}`;
  const subagents = u.subagentCost >= 0.01 ? ` · ${formatUsd(u.subagentCost)} subagents` : '';
  // Copilot CLI: the AI credits and premium requests the log records go under the estimate; premium requests are a
  // count, never priced.
  const premium = u.premiumRequests ? ` · ${formatCount(u.premiumRequests)} premium request${u.premiumRequests === 1 ? '' : 's'}` : '';
  const costSub = copilot
    ? `${formatCredits(u.credits ?? 0)} AI credits${u.requests ? ` · ${requests}` : ''}${premium}${subagents}`
    : `${requests}${subagents}`;
  tiles.push(`
    <div class="stat">
      <div class="stat-label"><i class="codicon codicon-credit-card"></i>${copilot ? 'Estimated cost' : 'Cost at API prices'}</div>
      <div class="stat-value">${formatUsd(u.cost)}</div>
      <div class="stat-sub">${costSub}</div>
    </div>`);
  const t = u.tokens;
  const input = t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead;
  // A Copilot CLI log with a credit total but no token counts has no Tokens tile, rather than one of zeros.
  if (!copilot || input + t.output > 0) {
    tiles.push(`
    <div class="stat">
      <div class="stat-label"><i class="codicon codicon-symbol-numeric"></i>Tokens</div>
      <div class="stat-value">${formatTokens(input)}<span> in</span> · ${formatTokens(t.output)}<span> out</span></div>
      <div class="stat-sub">${input ? Math.round((t.cacheRead / input) * 100) : 0}% of input read from cache</div>
    </div>`);
  }

  const rows: [string, number | undefined, number][] = copilot
    ? [
        ['Input', t.input, u.costs.input],
        ['Cache writes', t.cacheWrite5m, u.costs.cacheWrite5m],
        ['Cache reads', t.cacheRead, u.costs.cacheRead],
        ['Output', t.output, u.costs.output],
        ['Not split by type', undefined, u.costs.unsplit ?? 0],
      ]
    : [
        ['Input', t.input, u.costs.input],
        ['Cache writes, 5 minutes', t.cacheWrite5m, u.costs.cacheWrite5m],
        ['Cache writes, 1 hour', t.cacheWrite1h, u.costs.cacheWrite1h],
        ['Cache reads', t.cacheRead, u.costs.cacheRead],
        ['Output', t.output, u.costs.output],
        ['Web searches', undefined, u.costs.webSearch],
      ];
  const table = rows
    .filter(([, tokens, cost]) => (tokens ?? 0) > 0 || cost > 0)
    .map(
      ([label, tokens, cost]) =>
        // A Copilot CLI token type with no cost of its own, where part of the cost is not split: its share is in that row.
        `<tr><td>${label}</td><td>${tokens === undefined ? '' : tokens.toLocaleString()}</td><td>${copilot && !cost && u.costs.unsplit ? '' : formatUsd(cost)}</td></tr>`,
    )
    .join('');
  const unpriced = !u.unpriced.length
    ? ''
    : copilot
      ? ` The log records no AI credits for some requests to ${u.unpriced.map(escapeHtml).join(', ')}, so their tokens are counted but not costed.`
      : ` No price is known for ${u.unpriced.map(escapeHtml).join(', ')}, so its tokens are counted but not costed.`;
  const note = copilot
    ? `Estimated from the AI credits Copilot CLI logs for each request (1 AI credit = $0.01), subagents included. Your plan's included credits, promotional prices and discounts are not taken off, so this is not your bill.${
        u.costs.unsplit ? ' Part of the session was logged as totals only, so that part is not split by token type.' : ''
      }${unpriced}`
    : `Estimated from the token counts in the session log at Claude API list prices, subagents included. On a Pro or Max plan you aren't billed per token, so this shows what the session would cost through the API.${unpriced}`;
  return `
    <div class="stats">${tiles.join('')}</div>
    <details class="cost-breakdown">
      <summary>Cost breakdown</summary>
      <table>
        <thead><tr><th></th><th>Tokens</th><th>Cost</th></tr></thead>
        <tbody>${table}</tbody>
        <tfoot><tr><td>Total</td><td></td><td>${formatUsd(u.cost)}</td></tr></tfoot>
      </table>
      <p class="note">${note}</p>
    </details>`;
}

/**
 * One-line version of the stats for the sticky top bar, shown once the full tiles scroll out of view.
 * Clicking it goes back to the top, where the tiles and the cost breakdown are.
 */
function renderStatsStrip(items: string, toolCount: number, limits: boolean): string {
  if (!items && !toolCount) {
    return '';
  }
  const toggle = toolCount
    ? `<label class="switch"><input type="checkbox" data-tools-toggle><span class="track"><span class="thumb"></span></span>Tool calls</label>`
    : '';
  // Filled in by transcript.js from the usage limits, which change without the log; outside the button, which a live
  // update redraws.
  const limitsItem = limits ? '<span class="strip-limits" id="strip-limits" hidden></span>' : '';
  return `<div class="topbar-stats"><button class="strip-stats" id="to-top" title="Back to the top">${items}</button>${limitsItem}${toggle}</div>`;
}

/** The top bar's permission mode tooltip, before the mode, for the mode the log last records (SA-313). */
const STRIP_MODE_LOGGED = 'Permission mode this session last ran in';

/**
 * The compact stats themselves: model, permission mode, context, cache, cost, tokens. `keepWarm`: the timer opens the keep-warm menu.
 * Each is an icon and its text in a span of its own, which the page shortens to an ellipsis when the bar is too narrow
 * (fitStrip in transcript.js), so each title holds the whole value. The cache's text and title are the page's.
 */
function stripItems(session: SessionInfo, keepWarm = false): string[] {
  const u = session.usage;
  const items: string[] = [];
  const figure = (icon: string, label: string, value: string, cls = '') =>
    `<span${cls ? ` class="${cls}"` : ''} title="${label}: ${value}"><i class="codicon codicon-${icon}"></i><span>${value}</span></span>`;
  if (session.model) {
    items.push(figure('sparkle', 'Model', `${escapeHtml(session.model)}${u?.effort ? ` · ${escapeHtml(u.effort)}` : ''}`, 'model'));
  }
  // The permission mode the session last ran in, from its log (SA-313), named as the Chat here picker names it. While a
  // chat runs, the page shows the chat's mode here instead (renderStripMode in transcript.js), and data-mode-log keeps
  // this one for when it stops.
  if (session.permissionMode) {
    const name = escapeHtml(cliModeName(session.permissionMode));
    items.push(
      `<span class="mode" data-mode-log="${name}" title="${STRIP_MODE_LOGGED}: ${name}"><i class="codicon codicon-shield"></i><span>${name}</span></span>`,
    );
  }
  if (u?.context) {
    const fill = u.context.tokens / u.context.limit;
    items.push(
      figure('pie-chart', 'Context window at the last request', `${formatTokens(u.context.tokens)} / ${formatTokens(u.context.limit)} · ${Math.round(fill * 100)}%`, fill >= CONTEXT_WARN ? 'warn' : ''),
    );
  }
  if (u?.cache) {
    items.push(`<span class="cache" data-expires="${u.cache.lastRequest + u.cache.ttlMs}"${keepWarm ? ` data-keep-warm="${KEEP_WARM_LEAD_MS}"` : ''} title="Prompt cache"><i class="codicon codicon-watch"></i><span data-cache-short></span></span>`);
  }
  if (u) {
    const t = u.tokens;
    items.push(figure('credit-card', u.pricing === 'copilot' ? 'Estimated cost, from the AI credits Copilot CLI logged' : 'Cost at Claude API prices', formatUsd(u.cost)));
    const input = t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead;
    if (u.pricing !== 'copilot' || input + t.output > 0) {
      items.push(figure('symbol-numeric', 'Tokens in and out', `${formatTokens(input)} in · ${formatTokens(t.output)} out`));
    }
  }
  return items;
}

const TODO_ICONS: Record<TodoStatus, string> = { done: 'pass-filled', active: 'circle-large-filled', pending: 'circle-large-outline', blocked: 'circle-slash' };
const TODO_LABELS: Record<TodoStatus, string> = { done: 'Done', active: 'In progress', pending: 'Not started', blocked: 'Blocked' };

/** A sidebar search for a file or skill; the filters take no spaces, so such a name is searched as a phrase instead. */
function searchValue(field: 'file' | 'skill', value: string): string {
  return /\s/.test(value) ? `"${value}"` : `${field}:${value}`;
}

/** "45s", "4m", "1h 20m". */
function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.round(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** How many rows a side panel section shows before "Show N more". */
const SIDE_ROWS = 8;

/** A path shown relative to the session's folder when it is inside it. */
function shortPath(file: string, cwd: string): string {
  if (cwd && path.isAbsolute(file)) {
    const rel = path.relative(cwd, file);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return file.replace(/\\/g, '/');
}

/**
 * Part of a side panel section's list under its own sub-heading, such as the Subagents section's Running and Done
 * (SA-286). `shown`: how many of its rows show before "Show N more".
 */
interface SideGroup {
  key: string;
  label: string;
  rows: string[];
  shown: number;
}

/** Rows past the first `shown` are hidden until "Show N more" is clicked (transcript.js). */
const sideRows = (rows: string[], shown: number) => rows.map((r, i) => (i < shown ? r : r.replace('<li', '<li hidden data-extra'))).join('');

/**
 * A collapsible side panel section; rows past SIDE_ROWS hide behind a "Show more" toggle (transcript.js). `action`: a
 * button in its heading, before the count, whose click does not fold the section (transcript.js). `groups`: the same
 * rows split under sub-headings, each a labelled group for screen readers, with Show more counting the rows each
 * group hides; the heading's count stays the total.
 */
function sideSection(id: string, icon: string, title: string, rows: string[], open = true, action = '', groups?: SideGroup[]): string {
  if (!rows.length) {
    return '';
  }
  const parts = groups?.filter((g) => g.rows.length);
  const hidden = parts
    ? parts.reduce((n, g) => n + Math.max(0, g.rows.length - g.shown), 0)
    : Math.max(0, rows.length - SIDE_ROWS);
  const more = hidden ? `<button class="side-more" data-more>Show ${hidden} more</button>` : '';
  const list = parts
    ? parts
        .map((g) => {
          const head = `side-${id}-${g.key}`;
          return `<div class="side-group" role="group" aria-labelledby="${head}"><div class="side-group-head" id="${head}">${g.label}<span>${g.rows.length}</span></div><ul class="side-list">${sideRows(g.rows, g.shown)}</ul></div>`;
        })
        .join('')
    : `<ul class="side-list">${sideRows(rows, SIDE_ROWS)}</ul>`;
  return `
    <details class="side-section" data-section="${id}"${open ? ' open' : ''}>
      <summary><i class="codicon codicon-${icon}"></i><span>${title}</span>${action}<span class="side-count">${rows.length}</span></summary>
      ${list}
      ${more}
    </details>`;
}

const countBadge = (n: number) => (n > 1 ? `<span class="side-badge">×${n}</span>` : '');

/** Why a fork has no log of a subagent run, when the original is gone: on the run's row, and when it is to be opened. */
const COPIED_RUN_GONE = "This session is a fork. If it copied this subagent's run, the run's log was with the original session, which is gone.";
/** The tooltips of a changed file's two diffs, which say how they differ. */
const COMPARE_TITLE = 'Compare with before the session: the file at the last commit before the session against the file now, from git, so changes made since show too';
const SHOW_EDITS_TITLE = "Show this session's edits: the file before the session's first edit against after its last, from the session's log, so changes made since do not show";
/** The tooltip of the Files changed heading's Review all changes. */
const REVIEW_ALL_TITLE = "Review all changes: every file's whole change in this session in one multi-file diff, from the session's log";

/** The tooltip of Session details' Agent vault row (SA-430, SA-431). */
export const VAULT_SERVER_TITLE =
  `SessionsAI started this session with the agent vault MCP server bundled in the extension, as ${AGENT_VAULT_SERVER}. ` +
  `For the Claude Code and GitHub Copilot CLI processes SessionsAI starts, it replaces any ${AGENT_VAULT_SERVER} server in your own Claude Code or Copilot CLI config. ` +
  'Turn it off with the claudeSessions.agentVault.giveToSessions setting.';

/**
 * Session details' Agent vault row (SA-430): the bundled server's version and build, so a difference from the user's
 * own clone of the vault can be seen, the vault folder, and when SessionsAI last started the session with it. A status
 * other than connected, from a Chat here process (Claude Code's `init`, Copilot CLI's server status record), is said too.
 */
export function vaultServerRow(v: VaultServerRecord): string {
  const status = v.status && v.status !== 'connected' ? `<span class="side-tag" title="What the session's CLI reported for the server in its last Chat here process">${escapeHtml(v.status)}</span>` : '';
  const sub = `${escapeHtml(v.folder)} · last started by SessionsAI ${escapeHtml(formatDateTime(v.at))}`;
  return `<li><div class="side-row static vault-server" title="${escapeHtml(VAULT_SERVER_TITLE)}"><span class="side-main">Bundled vault server ${escapeHtml(embedVersionLabel(v))}</span>${status}<span class="side-sub">${sub}</span></div></li>`;
}

/**
 * The session's side panel: what it changed and committed, what it used, and its prompts to jump between.
 * Every list comes from the transcript, so it shows what the log records, not what is on disk now.
 */
export function renderSideSections(ins: SessionInsights, cwd: string, progress?: Map<string, RowProgress>, vault?: VaultServerRecord, vaultItems?: TabVault, forks?: ForkLinks): string {
  const fileRow = (f: FileTouch, changed: boolean) => {
    const rel = shortPath(f.path, cwd);
    const name = rel.split('/').pop() ?? rel;
    const dir = rel.slice(0, rel.length - name.length).replace(/\/$/, '');
    const arg = escapeHtml(f.path);
    // Changed files can be compared with how they were before the session (from git, up to now), show just the
    // session's edits (from its log), or find the other sessions that changed them. The edits need either the
    // replaced text of each or the file before the first (SA-169).
    const actions = changed
      ? `<span class="side-actions">` +
        `<button class="icon-btn" data-cmd="compareFile" data-arg="${arg}" title="${COMPARE_TITLE}"><i class="codicon codicon-git-compare"></i></button>` +
        (f.edits?.length || f.beforeLogged
          ? `<button class="icon-btn" data-cmd="showEdits" data-arg="${arg}" title="${SHOW_EDITS_TITLE}"><i class="codicon codicon-diff"></i></button>`
          : '') +
        `<button class="icon-btn" data-cmd="searchSidebar" data-arg="${escapeHtml(searchValue('file', name))}" title="Find sessions that changed ${escapeHtml(name)}"><i class="codicon codicon-search"></i></button>` +
        `</span>`
      : '';
    return `<li class="has-actions"><button class="side-row" data-cmd="openFile" data-arg="${arg}" title="Open ${arg}"><span class="side-main">${escapeHtml(name)}${f.written ? '<span class="side-tag" title="Written whole in this session: created or overwritten">New</span>' : ''}</span><span class="side-sub">${escapeHtml(dir)}</span>${countBadge(f.count)}</button>${actions}</li>`;
  };
  // Seen from the project, which a session that ran in a worktree itself is not in.
  const project = projectFileOf(`${cwd}/`).slice(0, -1);
  const subagentFileRow = (f: SubagentFile) => {
    const rel = shortPath(f.path, project);
    const name = rel.split('/').pop() ?? rel;
    const arg = escapeHtml(f.path);
    const tip = inWorktree(f) ? `Open ${arg}, changed in a worktree: the file there, or the project's own once the worktree is gone` : `Open ${arg}`;
    return (
      `<li class="has-actions"><button class="side-row" data-cmd="openSubagentFile" data-arg="${arg}" title="${tip}"><span class="side-main">${escapeHtml(name)}</span><span class="side-sub">${escapeHtml(rel.slice(0, rel.length - name.length).replace(/\/$/, ''))}</span></button>` +
      `<span class="side-actions"><button class="icon-btn" data-cmd="searchSidebar" data-arg="${escapeHtml(searchValue('file', name))}" title="Find sessions that changed ${escapeHtml(name)}"><i class="codicon codicon-search"></i></button></span></li>`
    );
  };
  // The row opens the commit's changes; its hover action shows the message and the files' line counts.
  const commitRow = (c: Commit) =>
    `<li class="has-actions"><button class="side-row" data-cmd="showCommit" data-arg="${escapeHtml(c.hash)}" title="Open the changes of commit ${escapeHtml(c.hash)}"><span class="side-main">${escapeHtml(c.subject)}</span><span class="side-sub"><code>${escapeHtml(c.hash.slice(0, 7))}</code>${c.branch ? ` · ${escapeHtml(c.branch)}` : ''}</span></button>` +
    `<span class="side-actions"><button class="icon-btn" data-cmd="showCommitMessage" data-arg="${escapeHtml(c.hash)}" title="Show commit message and stat"><i class="codicon codicon-note"></i></button></span></li>`;
  const commitRows = (made: Pick<SessionInsights, 'commits' | 'unresolvedCommits'>) => [
    ...made.commits.map(commitRow),
    ...made.unresolvedCommits.map(
      (subject) =>
        `<li><div class="side-row static" title="Committed quietly (git commit -q) and not found in the session's repository"><span class="side-main">${escapeHtml(subject)}</span><span class="side-sub">hash not recorded</span></div></li>`,
    ),
  ];
  /** What the subagents changed and committed, closed until the reader opens it. */
  const bySubagentsSection = () => {
    if (!ins.bySubagents) {
      return '';
    }
    const files = ins.bySubagents.files.map(subagentFileRow);
    const commits = commitRows(ins.bySubagents);
    return sideSection('bySubagents', 'hubot', 'By subagents', [...files, ...commits], false, '', [
      { key: 'files', label: 'Files changed', rows: files, shown: SIDE_ROWS },
      { key: 'commits', label: 'Commits', rows: commits, shown: SIDE_ROWS },
    ]);
  };
  const named = (n: { name: string; count: number }) =>
    `<li><div class="side-row static"><span class="side-main">${escapeHtml(n.name)}</span>${countBadge(n.count)}</div></li>`;
  const maxCost = Math.max(0, ...ins.prompts.map((p) => p.turn?.cost ?? 0));
  const promptRow = (p: SessionInsights['prompts'][number], i: number) => {
    const t = p.turn;
    const took = t?.durationMs !== undefined ? formatDuration(t.durationMs) : '';
    const stats = t
      ? `<span class="side-cost" title="${t.requests} request${t.requests === 1 ? '' : 's'}, ${formatTokens(t.outputTokens)} output tokens${took ? `, took ${took}` : ''}${t.pricing === 'copilot' ? '. Estimated cost, from the AI credits Copilot CLI logged' : ''}">${formatUsd(t.cost)}${took ? `<span> · ${took}</span>` : ''}</span>`
      : '';
    const bar = t && maxCost > 0 ? `<span class="side-bar"><span data-fill="${(t.cost / maxCost).toFixed(4)}"></span></span>` : '';
    const text = escapeHtml(p.text.replace(/\s+/g, ' ').slice(0, 140));
    return `<li><a class="side-row prompt" href="#msg-${p.index}" data-jump="msg-${p.index}"><span class="side-num">${i + 1}</span><span class="side-main">${text}</span>${stats}${bar}</a></li>`;
  };
  /**
   * `data-hold` on a row of a section held still under the pointer (transcript.js holdSection): what finds the same
   * row in the next draw, whichever group either draw puts it in.
   */
  const holdKey = (key: string) => ` data-hold="${escapeHtml(key)}"`;
  const originalGone = !!forks?.from && forks.from.key === undefined;
  const subagentRow = (a: SessionInsights['subagents'][number], p: RowProgress | undefined, order: number) => {
    // The model and effort it ran at as a chip on the title line, so the second line keeps room for its type and
    // what it did.
    const model = modelEffortHtml(p, escapeHtml);
    const sub = escapeHtml(a.type) + (p ? ` · ${escapeHtml(progressCounts(p, formatTokens))}` : '');
    const tip = p
      ? ` Tokens are counted as in the Tokens tile: ${p.inputTokens.toLocaleString()} prompt tokens in, cache included, and ${p.outputTokens.toLocaleString()} out.`
      : '';
    const step =
      p?.running && p.step
        ? `<span class="side-step"><i class="codicon codicon-loading codicon-modifier-spin" title="Running"></i><span>${escapeHtml(p.step)}</span></span>`
        : '';
    // Stopped before it handed back (SA-280): said in a tag on the title line.
    const stoppedTag = p?.stopped && !p.running ? '<span class="side-tag stopped" title="Stopped before it handed back its reply">Stopped</span>' : '';
    // Cut off with the process that ran it (SA-904): in the card's word, and by the card's rule.
    const cutOffTag = !p?.running && shownLaunch(a, !!a.replied, p) === 'cut-off' ? `<span class="side-tag cut-off" title="${CUT_OFF_TITLE}">Unfinished</span>` : '';
    const gap = p?.stop ? '<span class="side-stop-gap" aria-hidden="true"></span>' : '';
    const body = `<span class="side-main">${escapeHtml(a.description || a.type)}</span>${stoppedTag}${cutOffTag}${model}${gap}<span class="side-sub">${sub}</span>${step}`;
    const cls = `side-row subagent-row${p?.running ? ' running' : ''}`;
    // Its Stop sits beside the row's button, over the end of its title line, while it can be stopped from here.
    const stop = p?.stop && a.agentId ? stopButtonHtml(a.agentId, stopName(a.type, a.description), 'row', p.stop === 'stopping') : '';
    // Held by its Agent call's id, not by its run id: a row has no run id until its run's log has been read, and one
    // that gets it while held must still be found (SA-299). Not by its place in the list either: a second process
    // writing the same session can put an earlier call ahead of it. Its place only for a call with no id.
    const hold = holdKey(a.callId ? `call:${a.callId}` : `order:${order}`);
    return a.agentId
      ? `<li${stop ? ' class="has-stop"' : ''}${hold}><button class="${cls}" data-cmd="openSubagent" data-arg="${escapeHtml(a.agentId)}" data-agent="${escapeHtml(a.agentId)}" title="Open this run's full log.${escapeHtml(tip)}">${body}</button>${stop}</li>`
      : `<li${hold}><div class="${cls} static"${originalGone ? ` title="${COPIED_RUN_GONE}"` : ''}>${body}</div></li>`;
  };
  /**
   * The subagents in the order they started. While any runs (SA-286), the running ones go first under a Running
   * sub-heading, all shown, and the rest under Done, so a running subagent is never behind Show more however long the
   * session. The two together show SIDE_ROWS rows before Show more, as the other sections do. A redraw while the
   * pointer or keyboard is in the section keeps its rows where they are (transcript.js).
   */
  const subagentsSection = () => {
    const rows = ins.subagents.map((a, i) => {
      const p = a.agentId ? progress?.get(a.agentId) : undefined;
      return { html: subagentRow(a, p, i), running: !!p?.running };
    });
    const running = rows.filter((r) => r.running).map((r) => r.html);
    const done = rows.filter((r) => !r.running).map((r) => r.html);
    const groups: SideGroup[] | undefined = running.length
      ? [
          { key: 'running', label: 'Running', rows: running, shown: running.length },
          { key: 'done', label: 'Done', rows: done, shown: Math.max(0, SIDE_ROWS - running.length) },
        ]
      : undefined;
    return sideSection('agents', 'hubot', 'Subagents', rows.map((r) => r.html), true, '', groups);
  };
  /**
   * Claude's to-dos in the order it wrote them. While one is in progress (SA-290), the ones in progress go first
   * under an In progress sub-heading, all shown, and the rest under Others, so the to-do Claude is on now is never
   * behind Show more however long the list, grouped and held as the Subagents section is (subagentsSection).
   */
  const todosSection = () => {
    // A to-do TaskCreate made is held by that call's id, which a rename keeps. Not by its task number: until the
    // call's result lands that number is a guess, and parallel creates can answer out of order, so two rows could
    // share one. One from a whole list (TodoWrite and the like) has no id: it is held by its text and, for a text
    // written twice, which one it is, counted in the order Claude wrote them, so the count is the same whichever
    // group each is drawn in (SA-299).
    const seen = new Map<string, number>();
    const rows = ins.todos.map((t) => {
      const nth = (seen.get(t.text) ?? 0) + 1;
      seen.set(t.text, nth);
      return {
        html: `<li${holdKey(t.createId ? `task:${t.createId}` : `text:${nth}:${t.text}`)}><div class="side-row static todo ${t.status}"><i class="codicon codicon-${TODO_ICONS[t.status]}" title="${TODO_LABELS[t.status]}"></i><span class="side-main">${escapeHtml(t.text)}</span></div></li>`,
        active: t.status === 'active',
      };
    });
    const active = rows.filter((r) => r.active).map((r) => r.html);
    const others = rows.filter((r) => !r.active).map((r) => r.html);
    const groups: SideGroup[] | undefined = active.length
      ? [
          { key: 'active', label: 'In progress', rows: active, shown: active.length },
          { key: 'others', label: 'Others', rows: others, shown: Math.max(0, SIDE_ROWS - active.length) },
        ]
      : undefined;
    const done = ins.todos.filter((t) => t.status === 'done').length;
    return sideSection('todos', 'checklist', `To-dos <span class="side-progress">${done} of ${ins.todos.length} done</span>`, rows.map((r) => r.html), true, '', groups);
  };

  const sections = [
    sideSection(
      'changed',
      // Not diff-multiple: that is the Review all changes button's icon, beside it in the heading.
      'diff',
      'Files changed',
      ins.changed.map((f) => fileRow(f, true)),
      true,
      // Every changed file's whole change in one multi-file diff (SA-171), offered when the log has the file before
      // the session for at least one of them.
      ins.changed.some((f) => f.beforeLogged) ? `<button class="icon-btn side-head-action" data-cmd="reviewChanges" title="${REVIEW_ALL_TITLE}" aria-label="Review all changes"><i class="codicon codicon-diff-multiple"></i></button>` : '',
    ),
    sideSection('commits', 'git-commit', 'Commits', commitRows(ins)),
    bySubagentsSection(),
    sideSection(
      'prs',
      'git-pull-request',
      'Pull requests',
      ins.pullRequests.map((url) => {
        const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
        return `<li><button class="side-row" data-cmd="openUrl" data-arg="${escapeHtml(url)}" title="${escapeHtml(url)}"><span class="side-main">${escapeHtml(m ? `${m[1]}#${m[2]}` : url)}</span></button></li>`;
      }),
    ),
    vaultItemsSection(vaultItems),
    forksSection(forks),
    todosSection(),
    sideSection(
      'skills',
      'sparkle',
      'Skills',
      ins.skills.map(
        (n) =>
          `<li><button class="side-row" data-cmd="searchSidebar" data-arg="${escapeHtml(searchValue('skill', n.name))}" title="Find sessions that used ${escapeHtml(n.name)}"><span class="side-main">${escapeHtml(n.name)}</span>${countBadge(n.count)}</button></li>`,
      ),
    ),
    sideSection('commands', 'terminal', 'Slash commands', ins.commands.map(named)),
    subagentsSection(),
    sideSection('mcp', 'plug', 'MCP servers', ins.mcpServers.map(named)),
    sideSection('vault', 'database', 'Agent vault', vault ? [vaultServerRow(vault)] : []),
    sideSection(
      'web',
      'globe',
      'Web',
      ins.web.map((w) =>
        w.kind === 'fetch'
          ? `<li><button class="side-row" data-cmd="openUrl" data-arg="${escapeHtml(w.text)}" title="${escapeHtml(w.text)}"><span class="side-main">${escapeHtml(w.text.replace(/^https?:\/\//, ''))}</span></button></li>`
          : `<li><div class="side-row static"><span class="side-main"><i class="codicon codicon-search"></i> ${escapeHtml(w.text)}</span></div></li>`,
      ),
      false,
    ),
    sideSection('read', 'file', 'Files read', ins.read.map((f) => fileRow(f, false)), false),
    sideSection(
      'tools',
      'tools',
      ins.failedTools ? `Tools <span class="side-failed">· ${ins.failedTools} failed</span>` : 'Tools',
      ins.tools.map(
        (t) =>
          `<li><div class="side-row static"><span class="side-main">${escapeHtml(toolLabel(t.name))}</span>${t.failed ? `<span class="side-failed">${t.failed} failed</span>` : ''}${countBadge(t.count)}</div></li>`,
      ),
      false,
    ),
    sideSection(
      'prompts',
      'list-ordered',
      'Prompts',
      ins.prompts.map(promptRow),
    ),
  ].filter(Boolean);

  return sections.join('') || '<p class="side-empty">Nothing recorded yet: no files, commits, skills or tools.</p>';
}

/**
 * The side panel around its sections, which a live update replaces on their own. The handle before it drags its left
 * edge, docked (transcript.js keeps its aria values and the panel's width).
 */
function renderSide(sections: string, width: number): string {
  return `
<div class="side-sash" id="side-sash" role="separator" aria-orientation="vertical" aria-controls="side" aria-label="Resize Session details" aria-valuemin="${SIDE_WIDTH_MIN}" aria-valuenow="${width}" tabindex="0"></div>
<aside class="side" id="side" aria-label="Session details">
  <div class="side-head"><span>Session details</span><button class="icon-btn" id="side-close" title="Close" aria-label="Close session details"><i class="codicon codicon-close"></i></button></div>
  <div class="side-body" id="side-body">${sections}</div>
</aside>`;
}

/** The header's chip on a fork (SA-733): the session it came from, which it opens, or that its log is gone. */
export function renderForkChip(f: ForkLinks | undefined): string {
  if (!f?.from) {
    return '';
  }
  const { text, tip, opens } = forkLabel(f.from);
  const inside = `<i class="codicon codicon-repo-forked"></i><span>${escapeHtml(text)}</span>`;
  return opens
    ? `<button class="chip fork" data-cmd="openForkOrigin" title="${escapeHtml(tip)}">${inside}</button>`
    : `<span class="chip fork" title="${escapeHtml(tip)}">${inside}</span>`;
}

/** Session details' Forks section (SA-733): the sessions forked from this one, each row opening that fork. */
function forksSection(f: ForkLinks | undefined): string {
  return sideSection(
    'forks',
    'repo-forked',
    'Forks',
    (f?.forks ?? []).map(
      (r) =>
        `<li><button class="side-row" data-cmd="openFork" data-arg="${escapeHtml(r.key)}" title="Open the fork: ${escapeHtml(r.title)}"><span class="side-main">${escapeHtml(r.title)}</span><span class="side-sub">Last active ${escapeHtml(formatDateTime(r.lastTime))}</span></button></li>`,
    ),
  );
}

/** All a tab shows of its session's forks, to tell whether a change to the sessions changes it. */
const forksHtml = (f: ForkLinks | undefined): string => renderForkChip(f) + forksSection(f);

/** The keys a tab's `openVaultItem` indexes name (SA-437): the owned items, then the touched ones. */
export function vaultKeys(v: TabVault | undefined): string[] {
  return v ? [...v.chip.owned, ...v.chip.touched].map((i) => i.key) : [];
}

/**
 * The header's agent vault chip (SA-437): the item the session (or this run) worked on, its key and status, which
 * opens it; "+N" when it or its runs worked on more. With items only its runs own, "N items", which opens a picker.
 * Nothing for a session that only touched items.
 */
export function renderVaultChip(v: TabVault | undefined): string {
  const chip = v?.chip;
  if (!chip?.owned.length) {
    return '';
  }
  if (chip.primary) {
    const p = chip.primary;
    const more = chip.owned.length - 1;
    const word = vaultStatusWord(p.status);
    const tip = `Agent vault item ${p.key}: ${p.summary} (${word})${more ? `. Session details lists ${more} more` : ''}. Open it`;
    return `<button class="chip vault s-${escapeHtml(p.status)}" data-cmd="openVaultItem" data-arg="0" title="${escapeHtml(tip)}"><i class="codicon codicon-${VAULT_STATUS_ICONS[p.status] ?? 'circle-outline'}"></i>${escapeHtml(p.key)}<span class="vault-status">${escapeHtml(word)}</span>${more ? `<span class="vault-more">+${more}</span>` : ''}</button>`;
  }
  const n = chip.owned.length;
  return `<button class="chip vault-runs" data-cmd="pickVaultItem" title="Its subagent runs worked on ${n} agent vault item${n === 1 ? '' : 's'}. Pick one to open"><i class="codicon codicon-tasklist"></i>${n} item${n === 1 ? '' : 's'}</button>`;
}

/** How many lines of a HANDOFF Session details shows before Show more. */
const HANDOFF_LINES = 8;

/**
 * Session details' Vault items section (SA-437): a row per item the session (or this run) worked on, opening it, the
 * first one's latest HANDOFF, and under Touched the items it only wrote to, behind Show more when it owns any.
 */
function vaultItemsSection(v: TabVault | undefined): string {
  if (!v) {
    return '';
  }
  const { chip, handoff } = v;
  const row = (i: SessionChip['owned'][number], n: number) =>
    `<li><button class="side-row vault-item" data-cmd="openVaultItem" data-arg="${n}" title="Open ${escapeHtml(i.key)}: ${escapeHtml(i.summary)}"><span class="side-main"><i class="codicon codicon-${VAULT_STATUS_ICONS[i.status] ?? 'circle-outline'} vault-status-icon s-${escapeHtml(i.status)}"></i>${escapeHtml(i.key)} ${escapeHtml(i.summary)}</span><span class="side-tag">${escapeHtml(vaultStatusWord(i.status))}</span></button></li>`;
  const owned = chip.owned.map((i, n) => row(i, n));
  if (handoff && owned.length) {
    // Under the first item's row, in its list item, so the heading's count stays the number of items.
    const lines = handoff.body.trim().split(/\r?\n/).length;
    const more = lines > HANDOFF_LINES ? `<button class="side-more handoff-more" data-handoff-more>Show more</button>` : '';
    const at = handoff.at && !Number.isNaN(Date.parse(handoff.at)) ? ` · ${escapeHtml(formatDateTime(Date.parse(handoff.at)))}` : '';
    // A function, so a `$` in the HANDOFF's text is never read as a replacement pattern.
    owned[0] = owned[0].replace(
      /<\/li>$/,
      () => `<div class="side-handoff${more ? ' clamped' : ''}" data-handoff="${escapeHtml(handoff.key)}"><div class="side-handoff-head"><i class="codicon codicon-pinned"></i><span>Latest HANDOFF</span><span class="side-handoff-by">${escapeHtml(handoff.author)}${at}</span></div><div class="md side-handoff-body">${renderVaultMarkdown(handoff.body, 'handoff')}</div>${more}</div></li>`,
    );
  }
  const touched = chip.touched.map((i, n) => row(i, chip.owned.length + n));
  const rows = [...owned, ...touched];
  const groups: SideGroup[] | undefined =
    owned.length && touched.length
      ? [
          { key: 'owned', label: 'Worked on', rows: owned, shown: owned.length },
          { key: 'touched', label: 'Touched', rows: touched, shown: 0 },
        ]
      : undefined;
  return sideSection('vaultItems', 'tasklist', chip.owned.length === 1 && !touched.length ? 'Vault item' : 'Vault items', rows, true, '', groups);
}

/** A new session's header chips: the folder it starts in, the agent it starts as (if any), and that it has not started yet. */
function renderDraftChips(session: SessionInfo): string {
  const proj = projectPath(session);
  return [
    `<span class="chip" title="${escapeHtml(proj || NO_FOLDER)}"><i class="codicon codicon-folder"></i>${escapeHtml(projectName(proj))}</span>`,
    session.agent ? `<span class="chip agent" title="Agent the session starts as (claude --agent)"><i class="codicon codicon-hubot"></i>${escapeHtml(session.agent)}</span>` : '',
    `<span class="chip" title="${SOURCES[sourceOf(session)].label} starts when you send the first message"><i class="codicon codicon-circle-large"></i>Not started</span>`,
  ].filter(Boolean).join('');
}

/** The header chips: folder, branch, dates, prompts, model, PR; for a subagent run, its agent and the parent session. */
function renderChips(session: SessionInfo, entries: TranscriptEntry[], sub: HtmlOptions['subagent']): string {
  const proj = projectPath(session);
  const source = SOURCES[sourceOf(session)];
  const claude = source.id === 'claude';
  const times = entries
    .map((e) => (e.timestamp ? Date.parse(e.timestamp) : NaN))
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => a - b);
  const prompts = entries.filter((e) => e.role === 'user').length;
  return sub
    ? [
        `<span class="chip agent" title="Agent type"><i class="codicon codicon-hubot"></i>${escapeHtml(sub.agentType ?? sub.name)}</span>`,
        // The chip its card has, from the same reading of its own log; nothing when no model is recorded (SA-281).
        modelEffortHtml(sub.model, escapeHtml),
        `<button class="chip parent" data-cmd="openParent" title="Back to ${sub.back === undefined ? 'the session' : 'this fork of the session'} that ran this agent"><i class="codicon codicon-arrow-left"></i>${escapeHtml(sub.back ?? session.title)}</button>`,
        `<span class="chip" title="${escapeHtml(proj || NO_FOLDER)}"><i class="codicon codicon-folder"></i>${escapeHtml(projectName(proj))}</span>`,
        session.gitBranch ? `<span class="chip"><i class="codicon codicon-git-branch"></i>${escapeHtml(session.gitBranch)}</span>` : '',
        times.length
          ? `<span class="chip" title="Started ${escapeHtml(formatDateTime(times[0]))}"><i class="codicon codicon-calendar"></i>${escapeHtml(formatDateTime(times[times.length - 1]))}</span>`
          : '',
        `<span class="chip"><i class="codicon codicon-comment"></i>${prompts} prompt${prompts === 1 ? '' : 's'}</span>`,
      ].join('')
    : [
    claude ? '' : `<span class="chip"><i class="codicon codicon-${source.icon}"></i>${escapeHtml(source.label)}</span>`,
    `<span class="chip" title="${escapeHtml(proj || NO_FOLDER)}"><i class="codicon codicon-folder"></i>${escapeHtml(projectName(proj))}</span>`,
    session.gitBranch ? `<span class="chip"><i class="codicon codicon-git-branch"></i>${escapeHtml(session.gitBranch)}</span>` : '',
    session.agent ? `<span class="chip agent" title="Agent"><i class="codicon codicon-hubot"></i>${escapeHtml(session.agent)}</span>` : '',
    `<span class="chip" title="Started ${escapeHtml(formatDateTime(session.startTime))}"><i class="codicon codicon-calendar"></i>${escapeHtml(formatDateTime(session.lastTime))}</span>`,
    `<span class="chip"><i class="codicon codicon-comment"></i>${session.promptCount} prompt${session.promptCount === 1 ? '' : 's'}</span>`,
    session.model
      ? `<span class="chip"${session.usage?.effort ? ' title="Model and effort of the last request"' : ''}><i class="codicon codicon-sparkle"></i>${escapeHtml(session.model)}${session.usage?.effort ? ` · ${escapeHtml(session.usage.effort)}` : ''}</span>`
      : '',
    session.prUrl
      ? `<button class="chip pr" data-cmd="openPr" title="${escapeHtml(session.prUrl)}"><i class="codicon codicon-git-pull-request"></i>${escapeHtml(session.prRepository ?? 'PR')}#${session.prNumber ?? ''}</button>`
      : '',
  ].join('');
}

/**
 * One block per entry: the entry, after a day divider when it starts a new day. A block can be empty (an entry with
 * nothing to show). Each is wrapped in a `.block` element on the page so a live update can replace it alone.
 */
function renderBlocks(session: SessionInfo, entries: readonly TranscriptEntry[], o: Pick<HtmlOptions, 'showThinking' | 'subagent' | 'subagentProgress'>): string[] {
  const source = SOURCES[sourceOf(session)];
  const speakers = o.subagent ? { user: 'Main session', assistant: o.subagent.name } : undefined;
  const running = runningCalls(entries, o.subagentProgress);
  const blocks: string[] = [];
  let lastDay: string | undefined;
  for (const [index, e] of entries.entries()) {
    let html = '';
    const day = dayKey(e.timestamp);
    if (day && day !== lastDay && e.timestamp) {
      html = `<div class="divider day"><span>${escapeHtml(dayLabel(e.timestamp))}</span></div>`;
      lastDay = day;
    }
    blocks.push(html + renderEntry(e, o.showThinking, source, index, speakers, running, o.subagentProgress));
  }
  return blocks;
}

const toolLabelText = (n: number) => `Show ${n} tool call${n === 1 ? '' : 's'}`;

/**
 * The parts of the page a live update replaces in place, built by the same code that builds the whole page. When
 * `shape` differs from the page's, the page has gained or lost a whole region (the usage tiles, the tool switches)
 * and is rebuilt instead.
 */
export interface PageParts {
  title: string;
  blocks: string[];
  chips: string;
  /** `chips` without the fork chip (SA-733) and the agent vault chip (SA-437), which are redrawn on their own. */
  chipsBase: string;
  /** The usage tiles and cost breakdown under the title; empty for a run or a source without usage. */
  heroStats: string;
  /** The compact stats in the sticky top bar. */
  strip: string;
  toolCount: number;
  toolLabel: string;
  /** The side panel's sections. */
  side: string;
  /** The message box's view of the session's context and cache, which change as it runs; absent for a run. */
  composer?: { context: number; cacheExpires: number; contextTokens: number };
  shape: string;
}

export function pageParts(session: SessionInfo, entries: TranscriptEntry[], o: HtmlOptions): PageParts {
  const sub = o.subagent;
  // Claude's questions and plans are drawn as cards, not tool rows (renderParts), so Show tool calls does not count them.
  const toolCount = entries.reduce((n, e) => n + e.parts.filter((p) => p.kind === 'tool_use' && !p.ask && !p.plan).length, 0);
  // The parent's usage covers the whole session; a run shows only its per-prompt cost, beside each prompt.
  const usage = sub ? undefined : session.usage;
  const keepWarm = !sub && !!o.keepWarm;
  const strip = stripItems(sub ? { ...session, usage: undefined, model: undefined, permissionMode: undefined } : session, keepWarm).join('');
  const composer = sub ? undefined : composerData(session, o);
  const chipsBase = o.draft ? renderDraftChips(session) : renderChips(session, entries, sub);
  return {
    title: sub ? `${sub.name}: ${sub.description ?? 'subagent run'}` : session.title,
    blocks: renderBlocks(session, entries, o),
    chips: chipsBase + renderForkChip(o.forks) + renderVaultChip(o.vaultItems),
    chipsBase,
    heroStats: usage ? renderStats(usage, keepWarm) : '',
    strip,
    toolCount,
    toolLabel: toolLabelText(toolCount),
    side: renderSideSections(o.insights ?? collectInsights(entries), projectPath(session), o.subagentProgress, sub ? undefined : o.vaultServer, o.vaultItems, o.forks),
    composer: composer && { context: composer.context, cacheExpires: composer.cacheExpires, contextTokens: composer.contextTokens },
    shape: JSON.stringify([!!usage, toolCount > 0, !!strip]),
  };
}

export function buildHtml(session: SessionInfo, entries: TranscriptEntry[], o: HtmlOptions): string {
  return buildPage(session, o, pageParts(session, entries, o));
}

function buildPage(session: SessionInfo, o: HtmlOptions, parts: PageParts, fromLive: readonly number[] = []): string {
  const nonce = randomBytes(16).toString('base64');
  const source = SOURCES[sourceOf(session)];
  const claude = source.id === 'claude';
  const sub = o.subagent;
  // Set by a script at the top of <body>, before anything is drawn: the page's CSP allows no style attribute, and a
  // number from clampZoom is all that can go in it.
  const zoom = clampZoom(o.zoom ?? 100) / 100;
  // Session details' chosen width, set by the same script, and a number from clampSideWidth too; transcript.js draws
  // the panel narrower when the tab has no room for it.
  const sideWidth = clampSideWidth(o.sideWidth ?? SIDE_WIDTH_MIN);
  const { title, toolCount } = parts;
  const blocks = parts.blocks.map((b, i) => `<div class="block" data-block="${i}"${fromLive.includes(i) ? ' data-from-live' : ''}>${b}</div>`).join('\n');
  const keepOpen = o.preview
    ? '<button class="btn" data-cmd="keepOpen" title="This tab is reused for the next transcript you open. Keep this one in its own tab."><i class="codicon codicon-pinned"></i><span>Keep open</span></button>'
    : '';
  // A subagent run is not a session: it can be read, but not resumed, continued, sent to or renamed. Nor is a new
  // session before its first message: there is nothing yet to act on.
  const actions = o.draft
    ? ''
    : sub
    ? `
    <button class="btn" data-cmd="openParent" title="Back to ${escapeHtml(sub.back ?? session.title)}"><i class="codicon codicon-arrow-left"></i><span>Back to session</span></button>
    ${keepOpen}
    <button class="icon-btn" data-cmd="refresh" title="Reload"><i class="codicon codicon-refresh"></i></button>
    <button class="icon-btn" data-cmd="copyId" title="Copy agent ID"><i class="codicon codicon-copy"></i></button>
    <button class="icon-btn" data-cmd="openRawFile" title="Open the subagent's raw log"><i class="codicon codicon-json"></i></button>`
    : `
    <button class="btn primary" data-cmd="resume" title="${escapeHtml(source.resumeTitle)}"><i class="codicon codicon-${source.id === 'vscode-chat' ? 'chat-sparkle' : 'play'}"></i><span>${escapeHtml(source.resumeLabel)}</span></button>
    <button class="btn" data-cmd="continueInNewSession" title="${escapeHtml(oneClickContinueTitle('topBar', source.id, continueTargetSetting()))}"><i class="codicon codicon-arrow-circle-right"></i><span>Continue in new session</span></button>
    <button class="icon-btn" data-cmd="continueInNewSessionWithModel" title="Continue in another tool, or with a different model or effort…"><i class="codicon codicon-chevron-down"></i></button>
    ${claude && o.hasClaudeCode ? '<button class="btn" data-cmd="openInClaudeCode" title="Open in the Claude Code chat"><i class="codicon codicon-comment-discussion"></i><span>Open in chat</span></button>' : ''}
    ${keepOpen}
    ${canRename(session) ? '<button class="icon-btn" data-cmd="rename" title="Rename session"><i class="codicon codicon-edit"></i></button>' : ''}
    <button class="icon-btn" data-cmd="refresh" title="Reload"><i class="codicon codicon-refresh"></i></button>
    <button class="icon-btn" data-cmd="copyId" title="Copy session ID"><i class="codicon codicon-copy"></i></button>
    <button class="icon-btn" data-cmd="openRawFile" title="Open the raw session log"><i class="codicon codicon-json"></i></button>`;
  const mark = sub ? '<span class="subagent-dot"><i class="codicon codicon-hubot"></i></span>' : `<span class="${claude ? 'claude-dot' : 'source-dot'}">${assistantMark(source)}</span>`;
  const empty = sub
    ? 'This subagent run has no messages.'
    : o.draft
      ? `A new ${SOURCES[sourceOf(session)].label} session in ${escapeHtml(projectName(projectPath(session)))}. Your first message below starts it; until then nothing runs.`
      : 'This session has no messages yet.';
  // Shown while no block has anything in it; transcript.js removes it once a live update brings one.
  const placeholder = parts.blocks.some(Boolean) ? '' : `<div class="empty"><i class="codicon codicon-comment-discussion"></i><p>${empty}</p></div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${o.cspSource}; font-src ${o.cspSource}; img-src ${o.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${o.codiconCss}">
<link rel="stylesheet" href="${o.css}">
${o.tooltipCss ? `<link rel="stylesheet" href="${o.tooltipCss}">\n` : ''}<title>${escapeHtml(title)}</title>
</head>
<body class="line-${o.lineWidth ?? 'full'} ${reduceMotionClass(o.reduceMotion ?? 'auto')}${o.pinHeader ? ' header-pinned' : ''}${o.questionLayout === 'stacked' ? ' ask-stacked' : ''}${sub ? ' subagent-run' : ''}" data-session="${escapeHtml((session.key || session.id || '') + (sub ? `#${sub.agentId}` : ''))}"${o.adoptedFrom && !sub ? ` data-adopted-from="${escapeHtml(o.adoptedFrom)}"` : ''}${o.highlight?.length ? ` data-highlight="${escapeHtml(JSON.stringify(o.highlight))}"` : ''}${o.keepWarm?.view && !sub ? ` data-keep-warm-view="${escapeHtml(JSON.stringify(o.keepWarm.view))}"` : ''}${hoverDelayAttr(o.hoverDelay)}>
<script nonce="${nonce}">document.body.style.zoom = '${zoom}'; document.body.style.setProperty('--zoom', '${zoom}'); document.body.dataset.sideWidth = '${sideWidth}';</script>
<nav class="topbar">
  <div class="topbar-title">${mark}<span>${escapeHtml(title)}</span></div>
  <div class="topbar-actions">${actions}
    ${renderPinButton(!!o.pinHeader)}
    <button class="icon-btn" id="side-toggle" title="Session details" aria-controls="side" aria-expanded="false"><i class="codicon codicon-layout-sidebar-right"></i></button>
  </div>
  ${renderStatsStrip(parts.strip, toolCount, !!o.limits)}
</nav>
<header class="hero">
  <h1>${escapeHtml(title)}</h1>
  <div class="chips">${parts.chips}</div>
  <div class="hero-stats" id="hero-stats">${parts.heroStats}</div>
  ${o.limits ? `<div class="limits" id="limits" role="group" aria-label="Plan usage limits" data-limits="${escapeHtml(JSON.stringify(o.limits.view ?? null))}" data-spend="${escapeHtml(JSON.stringify(o.limits.spend ?? null))}"${o.limits.checking ? ' data-checking="1"' : ''} hidden></div>` : ''}
  ${
    toolCount
      ? `<label class="switch"><input type="checkbox" id="show-tools" data-tools-toggle checked><span class="track"><span class="thumb"></span></span><span data-tool-label>${parts.toolLabel}</span></label>`
      : ''
  }
</header>
<main class="conversation">
${blocks}${placeholder}
</main>
${o.chat && !sub ? '<section class="chat-live" id="chat-live" aria-label="Chat in progress" aria-live="polite"></section>' : ''}
${sub ? renderRunMessage(sub.name, sub.blocked, sub.unsent, { blocked: sub.stop?.blocked ?? STOP_FINISHED_REASON, stopping: sub.stop?.stopping, agentId: sub.agentId }) : renderComposer(session, o)}
${renderSide(parts.side, sideWidth)}
<button class="fab" id="jump" title="Jump to latest"><i class="codicon codicon-arrow-down"></i></button>
${o.tooltipJs ? `<script nonce="${nonce}" src="${o.tooltipJs}"></script>\n` : ''}${o.resetTextJs ? `<script nonce="${nonce}" src="${o.resetTextJs}"></script>\n` : ''}${o.askStateJs ? `<script nonce="${nonce}" src="${o.askStateJs}"></script>\n` : ''}${o.mentionsJs ? `<script nonce="${nonce}" src="${o.mentionsJs}"></script>\n` : ''}<script nonce="${nonce}" src="${o.js}"></script>
</body>
</html>`;
}
