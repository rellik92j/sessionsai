// Pure parsing of Claude Code session logs (~/.claude/projects/<project>/<sessionId>.jsonl).
// No VS Code imports here so it can be unit-tested with plain Node.

import { changedFilesOf, Commit, commitsOf, FileCalls, isCommitCommand, isHistoryCommand, isShellTool, SkillCalls } from './tools';
import { LoggedRequest, RequestCost, UsageCollector, UsageSummary } from './usage';
import { answerLoggedAsk, ASK_TOOL_NAME, LoggedAsk, loggedAsk } from './loggedQuestions';
import { LoggedPlan, loggedPlan, PLAN_TOOL_NAME, settleLoggedPlan } from './loggedPlans';
import { denialNote, isUserDenial } from './denyMessages';
import { HookRun, loggedStartHook } from './loggedHooks';
import { IdeContext, ideContextPlaceholder, splitIdeContext } from './editorContext';
import { VaultCall, vaultCall, VaultCallDone, VaultCalls, vaultToolName, VaultWork } from './vaultWork';

export type TitleSource = 'custom' | 'ai' | 'prompt' | 'command' | 'none';

/** Which tool wrote the session log. */
export type SessionSource = 'claude' | 'copilot-cli' | 'vscode-chat';

/**
 * GitHub Copilot CLI only (SA-371): two facts about the models a session's account refused, kept apart so that a chat
 * made again between a refusal and the first Auto turn after it still knows of the refusal.
 */
export interface AutoOnlyState {
  /** A model other than Auto was refused, and no turn has gone through on a model other than Auto since. */
  explicitRefused: boolean;
  /** A turn has gone through on Auto since that refusal. */
  autoWorked: boolean;
}

/**
 * Whether the account may allow only Auto (SA-371): a model other than Auto was refused, an Auto turn has gone through
 * since, no other model has, and Auto is not among the models known refused (`refused`, any case).
 */
export function autoOnlyHolds(state: AutoOnlyState | undefined, refused: Iterable<string> | undefined): boolean {
  if (!state?.explicitRefused || !state.autoWorked) {
    return false;
  }
  for (const m of refused ?? []) {
    if (m.trim().toLowerCase() === 'auto') {
      return false;
    }
  }
  return true;
}

export interface SessionInfo {
  /** Raw session id, as the source's own resume command takes it. */
  id: string;
  source: SessionSource;
  /** Unique across sources: "<source>:<id>". */
  key: string;
  filePath: string;
  /** Encoded folder name under the projects dir, e.g. "C--Users-me-repo"; '' for non-Claude sources. */
  projectDir: string;
  /** Working directory the session was started in. */
  cwd?: string;
  title: string;
  titleSource: TitleSource;
  firstPrompt?: string;
  lastPrompt?: string;
  gitBranch?: string;
  startTime?: number;
  lastTime?: number;
  /** Number of real prompts typed by the user (tool results and meta messages excluded). */
  promptCount: number;
  /** Number of distinct assistant API messages. */
  assistantCount: number;
  /** Messages received from other Claude sessions (agent teams). */
  peerMessageCount: number;
  firstPeerMessage?: { from: string; text: string };
  /** Its pull request: Claude Code's `pr-link` record, or a Copilot CLI `gh pr create` that printed one. */
  prUrl?: string;
  prNumber?: number;
  prRepository?: string;
  /** The session's name as other sessions address it; Claude Code writes it alongside every rename, so it is not an agent. */
  agentName?: string;
  /** The agent definition the session ran under (`claude --agent <name>`), from its `agent-setting` record. */
  agent?: string;
  version?: string;
  model?: string;
  /**
   * Claude Code only: the last reply a model wrote in the main conversation, by its API message id (the record's uuid
   * without one), and when it was logged. A chat here tells by the id whether that reply was its own (SA-478).
   */
  lastReply?: { id: string; at: number };
  /**
   * GitHub Copilot CLI only: the model the session was last set to run on, as picked (`auto` included), from its last
   * `session.model_change` (`newModel`), else `session.start` (`selectedModel`). Not `model`, which is the model that
   * answered (with `auto`, the one Copilot picked). Chat here's model picker starts on it (SA-334).
   */
  selectedModel?: string;
  /**
   * GitHub Copilot CLI only: the models its `session.error` records say Copilot CLI refused on this account, less any a
   * turn ran under after the refusal; unset when there are none. A chat here never goes back to one of them after a
   * refusal (SA-368).
   */
  refusedModels?: string[];
  /**
   * GitHub Copilot CLI only (SA-371): a model other than Auto was refused and no turn ran under one after it, and
   * whether a turn has run under Auto since. Unset when no such refusal stands. `autoOnlyHolds` reads from it whether
   * the account may allow only Auto, which Chat here's model picker says.
   */
  autoOnlyState?: AutoOnlyState;
  /**
   * Claude Code only: the permission mode the session last ran in, as the CLI names it (`default`, `acceptEdits`,
   * `plan`, `auto`, `dontAsk`, `bypassPermissions`, or a name this build does not know), from the `permissionMode` its
   * prompt records carry and its `permission-mode` records (a mode changed mid-session), whichever came last. Unset for
   * a log with neither (Claude Code before 2.1.219 was not checked). Chat here's pickers start on it (SA-312).
   */
  permissionMode?: string;
  /** Claude Code only: how many records of the log named a mode. It only grows, so a higher one is a newer reading. */
  modeNotes?: number;
  /** The log's size in bytes when it was read. */
  logSize?: number;
  /** Claude Code only: with `permissionMode` `plan`, the last other mode logged before it, if any. */
  modeBeforePlan?: string;
  /** Prompts, peer messages and Claude's replies (no tool I/O or thinking), for full-text search. */
  searchText: string;
  /** Tokens, cost, context and cache state; undefined when the log records no API usage. */
  usage?: UsageSummary;
  /** The requests in `usage`'s daily figures, so one that another session's log repeats is counted once (repeatedRequests.ts). */
  requestCosts?: RequestCost[];
  /**
   * Claude Code only: the id of the session this one was forked from, when its own log settles that. Not set when it
   * has `clearedFrom`, which needs other logs as well: `forkedFromId` (forks.ts) gives the answer for both.
   */
  forkedFrom?: string;
  /**
   * Claude Code only: its `derived-from` record opens with a `/clear` of the session `id`, before any fork. `forks` are
   * those the record names after it, in its order. Either that `/clear` started this session, and `forks` are what `id`
   * itself came from; or this is a fork of a session started so, and the last of `forks` is its original.
   */
  clearedFrom?: { id: string; forks: string[] };
  /** When its log file was made, ms since epoch, where the file system keeps that. */
  fileCreated?: number;
  /** Files its tools and its subagents' wrote or edited, for the `file:` search filter (Claude Code and Copilot CLI). */
  changedFiles?: string[];
  /** Skills it invoked, for the `skill:` search filter (Claude Code and Copilot CLI). */
  skills?: string[];
  /** Successful `git commit` runs, its subagents' too, for `has:commits` (Claude Code and Copilot CLI). */
  commitCount?: number;
  /**
   * Claude Code only (SA-437): the agent vault items it and its subagent runs wrote to, and under which name, from the
   * vault tool calls whose result was not an error. Unset when there were none.
   */
  vaultWork?: VaultWork[];
  /** Claude Code only: the calls `vaultWork` adds up, to tell a fork's own from those it copied (`ownVaultWork`). */
  vaultCalls?: VaultCallDone[];
}

export type TranscriptPart =
  | { kind: 'text'; text: string; from?: string }
  | { kind: 'thinking'; text: string }
  | {
      kind: 'tool_use';
      id?: string;
      name: string;
      /** Most telling input field (description, command, path…) for a one-line summary. */
      hint?: string;
      input: string;
      /** The input's short string fields (paths, commands, skill names…), for the insights sidebar. */
      args?: Record<string, string>;
      /**
       * The files a Copilot CLI call changes when its arguments have no path of their own: those an `apply_patch` patch
       * names and, once it succeeded, those its result lists. Absolute where the log says the session's folder. Read it
       * through changedFilesOf (tools.ts).
       */
      files?: string[];
      /**
       * The files a VS Code Chat call's message links to ("Read [](file:///c%3A/repo/a.ts)"), which is often all its log
       * says of them. Read them through changedFilesOf and readFileOf (tools.ts).
       */
      linkedFiles?: string[];
      /** A long shell command without its heredocs' text, since `input` is cut (Copilot CLI and VS Code Chat). */
      command?: string;
      /**
       * A `skill` call whose log names the skill differently from `args.skill`: the name the `skill:` search filter
       * counts it under (a Copilot CLI plugin skill as `<plugin>:<skill>`, from its `skill.invoked` record). The
       * details panel lists the skill under this name; `args`, `hint` and `input` stay as logged.
       */
      skillName?: string;
      /**
       * A Copilot CLI call of an MCP server's tool: the server's name and the tool's own, as logged beside the joined
       * `<server>-<tool>` in `name`, which can't be split safely. Read the server through mcpServerOf (tools.ts).
       */
      mcp?: { server: string; tool?: string };
      /** For edit-style tools: the replaced and replacement text. */
      diff?: { before: string; after: string };
      /**
       * A Claude Code Edit, MultiEdit or Write: the change as its result logged it (`toolUseResult.structuredPatch`),
       * hunks with line numbers and three lines of context. Undefined when the log has none (older Claude Code, a
       * failed call, a Write that created the file), and for other sources.
       */
      patch?: PatchHunk[];
      /**
       * Lines of `patch` left out to keep the transcript small (MAX_PATCH_LINES, MAX_PATCH_TEXT): the hunks after the
       * cut are dropped, and the hunk it falls in keeps its counts as logged but not all its `lines`.
       */
      patchOmitted?: number;
      /**
       * A Claude Code Edit, MultiEdit or Write: where the file as it was just before this call can be read, on demand
       * (readFileBefore in loggedEdits.ts). The text is never kept here: it can be the whole file on every edit.
       * Undefined when the log does not have it (a file of 10,000 characters or more, older Claude Code).
       */
      fileBefore?: FileBeforeRef;
      /**
       * A Claude Code Edit, MultiEdit or Write whose result logged a structuredPatch or the file before: where that
       * result record is, for the edit's whole old and new text (`toolUseResult`), which `input` and `diff` keep only
       * the first 4,000 characters of. Read on demand (readEditSides in loggedEdits.ts) when its diff is opened.
       */
      resultRef?: LogRecordRef;
      /**
       * The user changed Claude's proposed Edit or Write before allowing it, and `input` and `diff` are what ran (from
       * the result's `toolUseResult`), not what the log's tool call asked for (Claude Code only).
       */
      userModified?: true;
      /**
       * `declined`: the call never ran because it was not allowed (`isError` is still true, as the log has it). Drawn
       * as declined rather than failed. `declinedBy` says who: a PreToolUse hook, or the user (a denied Chat here card,
       * a rejection at the terminal prompt, or the chat answering for them when it was stopped or closed). `note` is
       * what the user said when they denied it, when they said something. `changed`: the files a failed Copilot CLI call
       * changed before it failed, as its result lists them.
       */
      result?: { text: string; isError: boolean; changed?: string[]; declined?: true; declinedBy?: 'hook' | 'user'; note?: string };
      /**
       * A Claude Code AskUserQuestion or Copilot CLI ask_user call with at least one question: its questions, and once its result is in, the
       * answers and how it ended. The transcript draws it as the chat's answered question card (SA-227).
       */
      ask?: LoggedAsk;
      /**
       * A Claude Code ExitPlanMode call: its plan, and once its result is in, whether it was approved. The transcript
       * draws it as the chat's plan card (SA-228).
       */
      plan?: LoggedPlan;
    }
  | { kind: 'tool_result'; text: string; isError: boolean }
  /**
   * One start's SessionStart hooks that said something, in the order they finished, at the head of the reply to the
   * prompt after that start (Claude Code only, SA-417). Drawn as one collapsed row, as Chat here draws them live.
   */
  | { kind: 'hooks'; hooks: HookRun[] };

/** What answering one prompt took: every request until the next prompt (subagents not included). */
export interface TurnStats {
  cost: number;
  requests: number;
  outputTokens: number;
  /** From the prompt to the last reply before the next prompt. */
  durationMs?: number;
  /** 'copilot': `cost` is estimated from the AI credits Copilot CLI logged, not Claude API prices. */
  pricing?: 'copilot';
}

export interface TranscriptEntry {
  role: 'user' | 'assistant' | 'tool' | 'system' | 'peer' | 'subagent';
  timestamp?: string;
  /** On a subagent entry: the reply, as text parts. */
  parts: TranscriptPart[];
  /** On a user prompt: what the reply to it cost (Claude Code, and Copilot CLI where its log itemizes requests). */
  turn?: TurnStats;
  /**
   * On a user prompt: typed while Claude was mid-turn and folded into that turn, so it has no cost of its own
   * unless a user record repeating it later started a turn.
   */
  queued?: true;
  /**
   * On a user prompt in the main log (Claude Code only): the id Chat here's Rewind names (SA-324). A prompt with a
   * record of its own has that record's `uuid`. A prompt folded in mid-turn has the `source_uuid` its `queued_command`
   * attachment names, which is not a log record's uuid but which Claude Code rewinds to (SA-408), and it is marked
   * `midTurn`. A prompt queued mid-turn that a user record repeating it later started a turn for gets that record's.
   * Not on a command, a hand-back or a subagent's prompt.
   */
  uuid?: string;
  /**
   * On a prompt folded into a running turn (Claude Code only, main log): its `uuid` is a mid-turn rewind target with
   * no file checkpoint of its own (SA-408). Rewind offers the conversation, and the files as `turnPrompt` says.
   */
  midTurn?: true;
  /**
   * With `midTurn`: the uuid of the prompt or command that started the running turn, whose file checkpoint Code Only
   * restores (SA-418). Unset when something else started it (a task notification, a hand-back, another session's
   * message, a wakeup), which has no checkpoint, or when the log does not say.
   */
  turnPrompt?: string;
  /**
   * On a user prompt in the main log (Claude Code only) with something said before it: where a fork that leaves the
   * session just before it does so (Fork from here, SA-739). `before` is the uuid of its own record, which for a prompt
   * folded in mid-turn is not `uuid`, and `at` that of the record before it. `compacted`: a compaction right after the
   * prompt kept that record, and a fork at it would get the summary (ForkChain.kept).
   */
  forkAt?: { before: string; at: string; compacted?: true };
  /**
   * On a user entry in the main log (Claude Code only): the id Claude Code knows it by as the latest prompt the client
   * has seen (`last_seen_user_message_uuid`, SA-332). A typed prompt's is its `uuid`; a command's is its
   * `<command-name>` record's uuid; a prompt folded in mid-turn has the `source_uuid` its `queued_command` attachment
   * names. Claude Code 2.1.340 refuses a rewind whose `last_seen` is not the latest of these. Not on a hand-back, a peer
   * message, a task notification or a subagent's prompt.
   */
  seen?: string;
  /**
   * On a user prompt in a subagent's own log: a message the main session passed on to it while it ran (its SendMessage
   * call), which the subagent took in at its next tool round. Logged as a `queued_command` attachment whose origin is
   * the coordinator (Claude Code only).
   */
  relayed?: true;
  /**
   * On a user prompt: the file and lines its IDE context blocks named (Chat here's editor context, or the official
   * Claude Code extension's), shown as chips under the bubble rather than as text (Claude Code only).
   */
  context?: IdeContext[];
  /**
   * On an assistant entry: a reply from another branch of the conversation. Two Claude Code processes wrote to the
   * same session at once, and this reply, logged after the other process's later prompts, is shown under the prompt it
   * answers (Claude Code only).
   */
  branch?: true;
  /** On a subagent entry: who ran and what it was asked (Claude Code, and Copilot CLI since SA-343). */
  subagent?: {
    name?: string;
    description?: string;
    prompt?: string;
    toolUseId?: string;
    /** The run's agent id, set only when its log was read, so the transcript can offer to open the full run. */
    agentId?: string;
    /** Launched in the background: its reply comes back later, as its own hand-back entry. */
    background?: true;
    /** A reply that reached the main session where this entry sits (an `<agent-message>`), not a launch. */
    handback?: true;
    /** The run was stopped before it handed back: its own log or meta file, or its Agent call's result, says so. */
    stopped?: true;
    /**
     * On a background launch: the run hasn't replied, by its own log and meta file (SA-899). Whether it still works or
     * was cut off is not in the logs.
     */
    unfinished?: true;
  };
  /**
   * On a user prompt: where each of its images sits in the log, in the order sent (Claude Code; Copilot CLI since
   * SA-341, see LoggedImage's `copilot`). The bytes stay in the log; the transcript reads one when its thumbnail comes
   * into view (readLoggedImages).
   */
  images?: LoggedImage[];
  /**
   * On a slash command the user typed: the skill it loaded, by name ("ship-change" for `/ship-change …`), when the
   * next record is the skill's load (see isTypedSkillLoad). Built-ins such as /clear load none. Copilot CLI sets it
   * from a `user-invoked` `skill.invoked` record (see parseCopilotTranscript).
   */
  typedSkill?: string;
  /** On a system entry: the background agents a later start of Claude Code said hadn't finished (SA-896). */
  unfinished?: UnfinishedAgents;
}

/** The background agents of one unfinishedNotice: how many, and those with a name to show. */
export interface UnfinishedAgents {
  total: number;
  /** `agentId` is set only when the run's log was read, so that the transcript can offer to open it. */
  agents: { description: string; agentId?: string }[];
}

/** Where one image block of a prompt is in the session's log, without its bytes. */
export interface LoggedImage {
  /** The log line holding the user record, counted from 0. */
  line: number;
  /** The image's index in the record's `message.content`. */
  block: number;
  /**
   * Where the line starts in the log file, in bytes (UTF-8, as on disk), so the image is read from there alone
   * (readLoggedImages) rather than from the whole log. Counted from the decoded text, which is the bytes on disk unless
   * the log holds invalid UTF-8; fixImageRanges then takes it from the bytes.
   */
  offset: number;
  /** The line's length in bytes, without its `\n` (a `\r` before it, or a byte-order mark on line 0, is counted). */
  length: number;
  /** The record's uuid, so a rewritten log is noticed rather than read at the wrong place. */
  uuid?: string;
  /** As logged, e.g. `image/png`; empty when the block names none. */
  mediaType: string;
  /** The image's size in bytes, from its base64 length; 0 when the block has no base64 data. */
  bytes: number;
  /**
   * A Copilot CLI prompt's image attachment (SA-341), where the fields above mean: `line`, `offset`, `length` and
   * `uuid` are the line and `id` of the record holding the bytes (a `session.binary_asset`, or the prompt's own
   * `user.message` for an inline blob), or `length` 0 when the log holds none; `block` is the attachment's index in the
   * prompt's `attachments`; `bytes` is the logged `byteLength`, or 0 when unknown.
   */
  copilot?: CopilotImageSource;
}

/** Where a Copilot CLI prompt image's bytes are: in the log, at the file the attachment names, or both. */
export interface CopilotImageSource {
  /** The prompt's `user.message` line, counted from 0, which with `block` names the thumbnail. */
  prompt: number;
  /** The `assetId` of the `session.binary_asset` record at `line` that holds the bytes. */
  assetId?: string;
  /** The bytes are in the attachment itself (`type: "blob"` with `data`), on the prompt's own line. */
  inline?: true;
  /** The file the attachment named, read when the log does not hold the bytes (an absolute path). */
  path?: string;
}

/**
 * One hunk of an edit, as Claude Code logs it in `toolUseResult.structuredPatch`: where it starts in the file before
 * and after (from 1) and how many lines it spans in each, and its lines, each prefixed ` ` (context), `-` or `+`.
 */
export interface PatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

/**
 * Where the file as it was before an edit is: `created`, the call created it, so it was empty; otherwise the log line
 * of the call's result record (counted from 0, as LoggedImage's), whose `toolUseResult` has it as `originalFile`. The
 * record's uuid, so a rewritten log is noticed rather than read at the wrong place.
 */
export type FileBeforeRef = { created: true } | LogRecordRef;

/**
 * A record of the log: its line (counted from 0, as LoggedImage's), and its uuid, so a rewritten log is noticed. The
 * readers (loggedEdits.ts) also check that the line is still the call's result, for a record with no uuid.
 */
export type LogRecordRef = { line: number; uuid?: string };

/** The tools whose results carry a structuredPatch and the file before. */
const PATCH_TOOLS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'Write']);
/** Patch lines kept per call; a Write that replaced a large file has it all in one hunk. */
export const MAX_PATCH_LINES = 2000;
/** Patch characters kept per call, for files with very long lines. */
export const MAX_PATCH_TEXT = 200_000;

const isLineCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * A `structuredPatch` as hunks, or undefined when it is missing, empty or not that shape: a hunk this does not know
 * fails the whole patch, since a patch with a hunk missing would show a wrong change.
 */
export function patchHunks(value: unknown): PatchHunk[] | undefined {
  if (!Array.isArray(value) || !value.length) {
    return undefined;
  }
  const hunks: PatchHunk[] = [];
  for (const h of value) {
    if (
      !h ||
      typeof h !== 'object' ||
      ![h.oldStart, h.oldLines, h.newStart, h.newLines].every(isLineCount) ||
      !Array.isArray(h.lines) ||
      !h.lines.every((l: unknown) => typeof l === 'string')
    ) {
      return undefined;
    }
    hunks.push({ oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines: [...h.lines] });
  }
  return hunks;
}

/** The hunks cut to MAX_PATCH_LINES and MAX_PATCH_TEXT, with how many lines were left out. */
function clipPatch(hunks: PatchHunk[]): { patch: PatchHunk[]; omitted: number } {
  let lines = 0;
  let chars = 0;
  let omitted = 0;
  const patch: PatchHunk[] = [];
  for (const h of hunks) {
    if (omitted) {
      omitted += h.lines.length;
      continue;
    }
    let keep = 0;
    while (keep < h.lines.length && lines < MAX_PATCH_LINES && chars + h.lines[keep].length <= MAX_PATCH_TEXT) {
      chars += h.lines[keep].length;
      lines++;
      keep++;
    }
    if (keep) {
      patch.push(keep === h.lines.length ? h : { ...h, lines: h.lines.slice(0, keep) });
    }
    omitted += h.lines.length - keep;
  }
  return { patch, omitted };
}

/**
 * The file before an edit, from its result record as logged: `originalFile` (Edit, Write; MultiEdit as Claude Code
 * 1.x wrote it, `originalFileContents`). Undefined when it is not there: Claude Code leaves it out (null) for a file of
 * more than 10,000 characters, and for a Write that created the file.
 */
export function originalFileOf(useResult: unknown): string | undefined {
  if (!useResult || typeof useResult !== 'object' || Array.isArray(useResult)) {
    return undefined;
  }
  const u = useResult as Record<string, unknown>;
  return typeof u.originalFile === 'string' ? u.originalFile : typeof u.originalFileContents === 'string' ? u.originalFileContents : undefined;
}

/** The image types the transcript draws: the ones the API takes. Anything else keeps the placeholder. */
export const LOGGED_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const BASE64_DATA = /^[A-Za-z0-9+/]*={0,2}$/;

/** The bytes a base64 string decodes to. */
export function base64Size(data: string): number {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - pad);
}

/** The image blocks of a user record's content, as references. */
function loggedImages(content: unknown, line: number, at: () => { offset: number; length: number }, uuid: unknown): LoggedImage[] {
  if (!Array.isArray(content)) {
    return [];
  }
  const out: LoggedImage[] = [];
  content.forEach((p, block) => {
    if (p && p.type === 'image') {
      const source = p.source;
      const image: LoggedImage = {
        line,
        block,
        ...at(),
        mediaType: typeof source?.media_type === 'string' ? source.media_type : '',
        bytes: source?.type === 'base64' && typeof source.data === 'string' ? base64Size(source.data) : 0,
      };
      if (typeof uuid === 'string') {
        image.uuid = uuid;
      }
      out.push(image);
    }
  });
  return out;
}

/**
 * One image the parser found, as a `data:` URI, from the log line it was found on (the bytes at its `offset` and
 * `length`, decoded), or undefined when that line no longer holds it (the log was rewritten, the block moved) or it is
 * not an image the transcript draws.
 */
export function imageFromLogLine(lineText: string, image: LoggedImage, maxBytes = Infinity): string | undefined {
  let r: any;
  try {
    // trim, as numberedRecords does: a byte-order mark on line 0, a `\r` from CRLF line ends.
    r = JSON.parse(lineText.trim());
  } catch {
    return undefined;
  }
  const content = imageContent(r);
  if (content === undefined || (image.uuid !== undefined && r.uuid !== image.uuid)) {
    return undefined;
  }
  const source = Array.isArray(content) && content[image.block]?.type === 'image' ? content[image.block].source : undefined;
  const mediaType = source?.media_type;
  const data = source?.data;
  if (source?.type !== 'base64') {
    return undefined;
  }
  return base64ImageUri(mediaType, data, maxBytes);
}

/**
 * A `data:` URI for base64 image data as logged, or undefined when the type is not one the transcript draws, or the
 * data is empty, not well-formed base64, or decodes to more than `maxBytes`.
 */
export function base64ImageUri(mediaType: unknown, data: unknown, maxBytes = Infinity): string | undefined {
  if (typeof mediaType !== 'string' || !LOGGED_IMAGE_TYPES.includes(mediaType) || typeof data !== 'string') {
    return undefined;
  }
  if (!data || data.length % 4 !== 0 || base64Size(data) > maxBytes || !BASE64_DATA.test(data)) {
    return undefined;
  }
  return `data:${mediaType};base64,${data}`;
}

/** One subagent run, read from `<sessionId>/subagents/agent-<id>.jsonl` and the `.meta.json` beside it. */
export interface SubagentRun {
  agentId?: string;
  /** The session it answered, from its records' sessionId. */
  sessionId?: string;
  /** The Agent/Task tool call that started it, from the meta file. */
  toolUseId?: string;
  /** subagent_type: a named agent ("release-manager") or a built-in one ("general-purpose"). */
  agentType?: string;
  isBuiltIn?: boolean;
  description?: string;
  /**
   * Started in the background (true) or the foreground (false), from the meta file's `requestShape`; undefined when the
   * meta file does not say, as older Claude Code versions' do not.
   */
  background?: boolean;
  prompt?: string;
  /** What it sent back (see subagentRun); none while it works, or when it was stopped or cut off. */
  reply?: string;
  /** When it handed back or, before that, wrote its last text. */
  timestamp?: string;
  /** When the reply was written, if it has written something since. */
  repliedAt?: string;
  /** The reply is the API error the run ended with. */
  failed?: true;
  /** It has no reply yet and nothing says that it ended: it still works, or was cut off. */
  unfinished?: true;
  /**
   * The last thing an `unfinished` run wrote: its reply after all when the session's log says that it ended, and not
   * before it was last active.
   */
  lastText?: string;
  activeAt?: string;
  /** The log file it was read from (set by readSubagentRuns). */
  file?: string;
  /**
   * Stopped before it handed back: the meta file's `stoppedByUser`, or its own log ending with Claude Code's
   * "[Request interrupted by user…]" row (a run stopped because its parent was has only the row).
   */
  stopped?: true;
  /** The agent id of the run that started it; unset for one the main session started (set by readSubagentRuns). */
  parent?: string;
  /** What it changed and committed (set by readSubagentRuns). */
  work?: Pick<SubagentLog, 'changed' | 'made' | 'quiet' | 'historyCommands'>;
}

/** The text Claude Code puts in where a turn or a run was stopped (a user record, or an interrupted call's result). */
const INTERRUPTED = /^\[Request interrupted by user\b/;

/** Whether a text is Claude Code's "[Request interrupted by user…]". */
export function isInterruptedText(text: string): boolean {
  return INTERRUPTED.test(text.trim());
}

/**
 * Whether a log record is the user row Claude Code writes where a turn or a subagent's run was stopped: a user record
 * whose only content is "[Request interrupted by user…]" text, not a tool's result.
 */
export function isUserInterrupt(r: any): boolean {
  if (r?.type !== 'user') {
    return false;
  }
  const c = r.message?.content;
  if (typeof c === 'string') {
    return isInterruptedText(c);
  }
  if (!Array.isArray(c) || !c.length || !c.every((p) => p?.type === 'text' && typeof p.text === 'string')) {
    return false;
  }
  return isInterruptedText(c.map((p) => p.text).join('\n'));
}

const MAX_TITLE = 120;
const MAX_TOOL_TEXT = 4000;

/** Lines that look like user messages but are generated by the CLI, not typed by the user. */
const NOISE_PATTERNS = [
  /^<local-command-(caveat|stdout|stderr)>/,
  /^<bash-(input|stdout|stderr)>/,
  /^<task-notification>/,
  /^<user-memory-input>/,
  /^\[Request interrupted by user/,
  /^Caveat: The messages below were generated by the user/,
];

type Classified =
  /**
   * `images`: how many image blocks the prompt carries. `context`: the file and lines its IDE context blocks named
   * (editorContext.ts), which are not in `text`.
   */
  | { kind: 'prompt'; text: string; images?: number; context?: IdeContext[] }
  | { kind: 'command'; text: string }
  | { kind: 'noise' };

/** What the transcript shows for a prompt's images, which it does not draw. */
export function imagesLabel(n: number): string {
  return n === 1 ? '[image]' : `[${n} images]`;
}

/**
 * True when the prompt's text already marks where its images went: Claude Code's terminal writes `[Image #1]` into
 * the text of a prompt it pasted an image into.
 */
export function marksImages(text: string): boolean {
  return /\[Image #\d+\]/.test(text);
}

/**
 * Classifies a user message's content as a real prompt, a slash command, or noise. A prompt of images alone is a
 * prompt whose text is the images' placeholder. The IDE context blocks the official Claude Code extension and Chat here
 * send (`<ide_selection>`, `<ide_opened_file>`, as whole text blocks) are not the prompt's text: they come back as
 * `context`. A prompt of those blocks alone is one whose text names what they hold, as for images.
 */
export function classifyUserContent(content: unknown): Classified {
  let raw: string;
  let images = 0;
  let context: IdeContext[] = [];
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    if (content.some((p) => p && p.type === 'tool_result')) {
      return { kind: 'noise' };
    }
    const split = splitIdeContext(content);
    context = split.context;
    const blocks = split.rest as any[];
    raw = blocks
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('\n');
    images = blocks.filter((p) => p && p.type === 'image').length;
  } else {
    return { kind: 'noise' };
  }

  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  const withContext = (c: Classified): Classified => (c.kind === 'prompt' && context.length ? { ...c, context } : c);
  if (!text) {
    return images
      ? withContext({ kind: 'prompt', text: imagesLabel(images), images })
      : context.length
        ? { kind: 'prompt', text: ideContextPlaceholder(context), context }
        : { kind: 'noise' };
  }

  if (text.startsWith('<command-name>') || text.startsWith('<command-message>')) {
    const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim() ?? '';
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? '';
    const cmd = `${name} ${args}`.trim();
    return cmd ? { kind: 'command', text: cmd } : { kind: 'noise' };
  }

  if (NOISE_PATTERNS.some((re) => re.test(text))) {
    return { kind: 'noise' };
  }
  return withContext(images ? { kind: 'prompt', text, images } : { kind: 'prompt', text });
}

/** The summary when agents didn't finish: one, its name in quotes, or several. Commands that didn't finish have another. */
const UNFINISHED_AGENTS = /^(?:Background agent "[\s\S]*" didn't finish[^"]*$|\d+ background agents didn't finish\b)/;

/** A name from a notification's summary, where Claude Code writes `<`, `>` and `&` as entities. */
const unescapeNotice = (text: string) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/**
 * Claude Code's notice that background agents didn't finish, which it logs when it is started again on a session whose
 * log has no end for them (docs/dev/claude-stream-json.md, "The notices a resume writes"): each agent's id, with the
 * name the summary gives it, if any. Undefined for every other record. The notice has one `<task-id>` per agent, no
 * `<tool-use-id>`, and the status `stopped`, or `failed` when the session has no log of the agent's run, as in a fork.
 * Only the summary tells it from the notice of an agent that failed or that the user stopped, and from that of several
 * background commands. The record's origin tells it from a notice pasted into a prompt.
 */
export function unfinishedNotice(r: any): Map<string, string | undefined> | undefined {
  if (r?.type !== 'user' || r.origin?.kind !== 'task-notification') {
    return undefined;
  }
  const content = r.message?.content;
  const text: string = typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
  const tag = (name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim();
  const status = tag('status');
  const summary = tag('summary') ?? '';
  if (!/^\s*<task-notification>/.test(text) || text.includes('<tool-use-id>') || (status !== 'stopped' && status !== 'failed') || !UNFINISHED_AGENTS.test(summary)) {
    return undefined;
  }
  const ids = new Set([...text.matchAll(/<task-id>([\s\S]*?)<\/task-id>/g)].map((m) => m[1].trim()).filter(Boolean));
  if (!ids.size) {
    return undefined;
  }
  const names = new Map<string, string | undefined>();
  // One agent: `Background agent "Name" didn't finish …`. Several: `… ended: "Name" (id), "Name" (id).`, in the ids' order.
  const single = ids.size === 1 ? /^[^"]*"([\s\S]*)" didn't finish\b/.exec(summary)?.[1] : undefined;
  let from = 0;
  for (const id of ids) {
    const end = summary.indexOf(`" (${id})`, from);
    const start = summary.indexOf('"', from) + 1;
    const name = single ?? (end >= start ? summary.slice(start, end) : '');
    names.set(id, unescapeNotice(name).trim() || undefined);
    from = end < 0 ? from : end + id.length + 4;
  }
  return names;
}

const SKILL_LOAD = /^Base directory for this skill:/;

/**
 * True for the record Claude Code writes when the user types a skill as `/name`: logged right after the command's own
 * record, it is a `user` record with `isMeta` (and `turnCompanion`) and no `sourceToolUseID`, whose first text starts
 * "Base directory for this skill:". A skill Claude loads with the Skill tool writes the same text but carries the
 * call's `sourceToolUseID`, and a built-in command (/clear, /model, /init) or a bundled skill writes no such line.
 * Seen on Claude Code 2.1.290 to 2.1.330; see docs/dev/claude-stream-json.md.
 */
export function isTypedSkillLoad(r: any): boolean {
  if (r?.type !== 'user' || !r.isMeta || r.sourceToolUseID) {
    return false;
  }
  const content = r.message?.content;
  const first = Array.isArray(content) ? content.find((p) => p?.type === 'text') : undefined;
  const text = typeof content === 'string' ? content : typeof first?.text === 'string' ? first.text : '';
  return SKILL_LOAD.test(text);
}

/** The skill a typed command names: "ship-change" for "/ship-change looks good". */
export function commandSkillName(command: string): string {
  return command.split(/\s/)[0].replace(/^\//, '');
}

const PEER_MESSAGE = /<cross-session-message\b([^>]*)>([\s\S]*?)(?:<\/cross-session-message>|$)/;

/** Extracts a message sent by another Claude session (agent teams), which is logged as a meta user message. */
export function parsePeerMessage(content: unknown, fallbackName?: string): { from: string; text: string } | undefined {
  const raw = typeof content === 'string' ? content : undefined;
  const m = raw ? PEER_MESSAGE.exec(raw) : null;
  if (!m) {
    return undefined;
  }
  const from = /from-name="([^"]*)"/.exec(m[1])?.[1] || fallbackName || 'another session';
  return { from, text: m[2].trim() };
}

/** A message from another Claude session, with what identifies its delivery. */
export interface PeerMessage {
  from: string;
  text: string;
  /** The message id Claude Code gave it, so one logged twice (as a record and as a queued command) shows once. */
  msgId?: string;
  /** Whether it was logged as a `queued_command` attachment rather than as a meta user record. */
  queued: boolean;
}

/**
 * Extracts a message another Claude session sent to this one, from a meta user record holding a
 * `<cross-session-message>`, or from a `queued_command` attachment carrying one (`origin.kind: "peer"`), which is how
 * Claude Code logs a message that arrived while Claude was mid-turn. Callers check `isMeta` on user records.
 */
export function parsePeerRecord(r: any): PeerMessage | undefined {
  let raw: unknown;
  let origin: any;
  const queued = r?.type === 'attachment';
  if (r?.type === 'user') {
    raw = r.message?.content;
    origin = r.origin;
  } else if (queued && r.attachment?.type === 'queued_command') {
    origin = r.attachment.origin;
    // A typed prompt or a task notification that happens to quote one is not a message from another session. Older
    // logs write typed prompts with no origin at all, but never as meta, and peer messages always are.
    if (origin != null ? origin?.kind !== 'peer' : r.attachment.isMeta !== true) {
      return undefined;
    }
    raw = r.attachment.prompt;
  }
  origin = origin && typeof origin === 'object' ? origin : {};
  const peer = parsePeerMessage(raw, str(origin.name));
  if (!peer) {
    return undefined;
  }
  const msgId = str(origin.msg_id);
  return msgId ? { ...peer, msgId, queued } : { ...peer, queued };
}

/**
 * Tells repeat deliveries of a peer message from new ones. A message id names one message, however many times it is
 * logged. Without one, the sender and words only pair a queued command with the user record logging the same
 * delivery: two records (or two queued commands) with the same words are two messages.
 */
export class PeerDeliveries {
  private readonly ids = new Set<string>();
  /** Unpaired deliveries without an id, by sender and words, counted per kind. */
  private readonly unpaired = new Map<string, { queued: number; record: number }>();

  /** Records the delivery and returns true if it repeats one already seen. */
  isRepeat(peer: PeerMessage): boolean {
    if (peer.msgId) {
      if (this.ids.has(peer.msgId)) {
        return true;
      }
      this.ids.add(peer.msgId);
      return false;
    }
    const key = `${peer.from}\n${peer.text}`;
    const n = this.unpaired.get(key) ?? { queued: 0, record: 0 };
    this.unpaired.set(key, n);
    const other = peer.queued ? 'record' : 'queued';
    if (n[other] > 0) {
      n[other]--;
      return true;
    }
    n[peer.queued ? 'queued' : 'record']++;
    return false;
  }
}

/** A message from an agent (a background subagent's hand-back) that reached the main session. */
export interface AgentMessage {
  /** The sending agent's id. */
  from: string;
  /** Its agent type as Claude Code recorded it ("reviewer", "general-purpose"), if it did. */
  name?: string;
  text: string;
  /** The SubagentHandback call that sent it, when Claude Code recorded one. */
  toolUseId?: string;
}

/**
 * The tag that opens a hand-back, only at the very start of the message (after the line Claude Code puts before it
 * on a user record), so a record that merely mentions the tag is not taken for one.
 */
const AGENT_MESSAGE_OPEN = /^\s*(?:Another Claude session sent a message:[ \t]*\r?\n)?<agent-message\b([^>]*)>/;
/**
 * The closing tag at the start of a line. Claude Code indents every line of a framed report, so a report that quotes
 * the tag does not end there.
 */
const AGENT_MESSAGE_CLOSE = /(?:^|\n)<\/agent-message>/;
/** The frame Claude Code puts around a hand-back; the report after it is indented two spaces. */
const HANDBACK_FRAME = /^\[Subagent hand-back\][\s\S]*?The report follows:[ \t]*\r?\n/;

/** The tag and body of a hand-back's message, or undefined if the message does not open with the tag. */
function agentMessageBody(raw: string): { attrs: string; body: string } | undefined {
  const open = AGENT_MESSAGE_OPEN.exec(raw);
  if (!open) {
    return undefined;
  }
  const rest = raw.slice(open[0].length);
  const close = AGENT_MESSAGE_CLOSE.exec(rest);
  // No closing tag on a line of its own: a record cut off mid-write, or one written on a single line.
  const body = close ? rest.slice(0, close.index) : rest.replace(/<\/agent-message>\s*$/, '');
  return { attrs: open[1], body };
}

/**
 * Extracts a message an agent sent to this session, from a meta user record whose content opens with an
 * `<agent-message from="<agentId>">`, or from a `queued_command` attachment carrying one (delivered mid-turn).
 */
export function parseAgentMessage(r: any): AgentMessage | undefined {
  let raw: unknown;
  let origin: any;
  if (r?.type === 'user') {
    raw = r.message?.content;
    origin = r.origin;
  } else if (r?.type === 'attachment' && r.attachment?.type === 'queued_command') {
    raw = r.attachment.prompt;
    origin = r.attachment.origin;
  }
  const m = typeof raw === 'string' ? agentMessageBody(raw) : undefined;
  if (!m) {
    return undefined;
  }
  origin = origin && typeof origin === 'object' ? origin : {};
  const from = /from="([^"]*)"/.exec(m.attrs)?.[1] || str(origin.from) || '';
  let text = str(origin.handbackReportText)?.trim();
  if (!text) {
    const body = m.body.replace(/^\r?\n/, '');
    const frame = HANDBACK_FRAME.exec(body);
    text = (frame ? body.slice(frame[0].length).replace(/^ {2}/gm, '') : body).trim();
  }
  if (!text) {
    return undefined;
  }
  const toolUseId = str(origin.handbackToolUseId);
  const msg: AgentMessage = { from, name: str(origin.name), text };
  if (toolUseId) {
    msg.toolUseId = toolUseId;
  }
  return msg;
}

/**
 * Tells repeat deliveries of a hand-back from new ones. A tool-use id names one delivery, however many times it is
 * logged. A log of it without the id (only the framed text, say) has the same sender and words, so it pairs with
 * one delivery of those words not yet paired. Two logs without an id and with the same words are one delivery.
 * A log without an id also folds into an earlier delivery from the same sender with the same words that did have one;
 * only a session that mixes Claude Code versions (2.1.296 logs have no id, 2.1.330 and later do) can show this.
 */
export class HandbackDeliveries {
  private readonly ids = new Set<string>();
  /** Sender and words of every delivery seen. */
  private readonly seen = new Set<string>();
  /** Sender and words of a delivery without an id, not yet paired with one that has it. */
  private readonly bare = new Set<string>();

  /** Records the delivery and returns true if it repeats one already seen. */
  isRepeat(msg: AgentMessage): boolean {
    // The clean report text and the one read from the framed body can differ in line endings and trailing spaces.
    const words = `${msg.from}\n${msg.text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim()}`;
    if (msg.toolUseId) {
      if (this.ids.has(msg.toolUseId)) {
        return true;
      }
      this.ids.add(msg.toolUseId);
      if (this.bare.delete(words)) {
        return true;
      }
      this.seen.add(words);
      return false;
    }
    if (this.seen.has(words)) {
      return true;
    }
    this.seen.add(words);
    this.bare.add(words);
    return false;
  }
}

/**
 * A prompt the user typed while Claude was mid-turn. Claude Code logs it as a `queued_command` attachment
 * (`commandMode: "prompt"`, `origin.kind: "human"`) and folds it into the running turn, so it usually never
 * gets a user record of its own. Task notifications, peer messages and hand-backs share the shape and are not prompts.
 */
export function parseQueuedPrompt(r: any): string | undefined {
  return queuedPrompt(r)?.text;
}

/**
 * parseQueuedPrompt's prompt, with how many images it carries. A line written to stream-json with image blocks is
 * logged with `prompt` as that block list, text and images, not as a string (Claude Code 2.1.332, SA-143).
 */
function queuedPrompt(r: any): { text: string; images?: number; context?: IdeContext[] } | undefined {
  const a = r?.type === 'attachment' && !r.isMeta ? r.attachment : undefined;
  if (!a || a.type !== 'queued_command' || a.commandMode !== 'prompt' || a.isMeta || (typeof a.prompt !== 'string' && !Array.isArray(a.prompt))) {
    return undefined;
  }
  if (a.origin != null && a.origin?.kind !== 'human') {
    return undefined;
  }
  const c = classifyUserContent(a.prompt);
  return c.kind === 'prompt' ? c : undefined;
}

/**
 * The text of a message the main session passed on to a running subagent (SendMessage), as the subagent's own log has
 * it: a `queued_command` attachment, meta, whose origin is the coordinator (Claude Code 2.1.337,
 * docs/dev/claude-stream-json.md section 1b). Undefined for any other record, or one with no text.
 */
function relayedMessage(r: any): string | undefined {
  const a = r?.type === 'attachment' ? r.attachment : undefined;
  if (!a || a.type !== 'queued_command' || a.origin?.kind !== 'coordinator') {
    return undefined;
  }
  const text =
    typeof a.prompt === 'string'
      ? a.prompt
      : Array.isArray(a.prompt)
        ? a.prompt.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n')
        : '';
  return text.trim() ? text : undefined;
}

/** The content a record's images are in: a user record's message, or a prompt queued mid-turn as a block list. */
function imageContent(r: any): unknown {
  if (r?.type === 'user') {
    return r.message?.content;
  }
  return r?.type === 'attachment' && r.attachment?.type === 'queued_command' ? r.attachment.prompt : undefined;
}

export function oneLine(text: string, max = MAX_TITLE): string {
  const flat = text
    .replace(/<\/?pasted_content\b[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + '…' : flat;
}

export function parseTime(value: unknown): number | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
}

/** Parsed JSONL records, skipping blank and unparseable lines. */
export function* records(text: string): Generator<any> {
  for (const { record } of numberedRecords(text)) {
    yield record;
  }
}

/**
 * Parsed JSONL records with the line each came from (counted from 0), skipping blank and unparseable lines. `start` and
 * `end` are where the line is in `text`, in characters, without its `\n`.
 */
export function* numberedRecords(text: string): Generator<{ record: any; line: number; start: number; end: number }> {
  let start = 0;
  let n = -1;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) {
      end = text.length;
    }
    n++;
    const lineStart = start;
    const line = text.slice(start, end).trim();
    start = end + 1;
    if (!line) {
      continue;
    }
    try {
      yield { record: JSON.parse(line), line: n, start: lineStart, end };
    } catch {
      // A partially written last line (session still running) or corrupt line; skip it.
    }
  }
}

/**
 * Extracts summary metadata for one session log. `subagentLogs` are the logs of its subagents
 * (`<sessionId>/subagents/*.jsonl`), as text or already read (`readSubagentLog`). They add to its usage, vault work,
 * changed files, commits and search text; one whose records name another session is skipped.
 */
export function parseSession(
  text: string,
  filePath: string,
  projectDir: string,
  id: string,
  subagentLogs: readonly (string | SubagentLog)[] = [],
): SessionInfo {
  const info: SessionInfo = {
    id,
    source: 'claude',
    key: `claude:${id}`,
    filePath,
    projectDir,
    title: '',
    titleSource: 'none',
    promptCount: 0,
    assistantCount: 0,
    peerMessageCount: 0,
    searchText: '',
  };
  const searchParts: string[] = [];
  /** The main-thread record each search part came from, so a part from a rewound-away turn can be left out. */
  const searchOwners: (string | undefined)[] = [];
  /** The record being read, while it is read. */
  let owner: string | undefined;
  const search = (text: string) => {
    searchParts.push(text);
    searchOwners.push(owner);
  };
  /** Prompts typed, with the record each came from; those a rewind took out are dropped once the whole log is read. */
  const prompts: { text: string; uuid?: string }[] = [];
  /** Finds the turns a rewind took out of the conversation, as the transcript does. */
  const rewinds = new RewindIndex();
  /** The main-thread record that returned each subagent's result, by agentId. */
  const subagentOwners = new Map<string, string | undefined>();
  let customTitle: string | undefined;
  let aiTitle: string | undefined;
  let firstCommand: string | undefined;
  /** The `last-prompt` records' prompts, with the entry each was written at, for a log whose prompts aren't read. */
  const lastPromptRecords: { text: string; leaf?: string }[] = [];
  const assistantIds = new Set<string>();
  const work: SessionWork = { usage: new UsageCollector(), vaultCalls: new VaultCalls(), changedFiles: new Set(), commitCount: 0 };
  const { usage, vaultCalls, changedFiles } = work;
  /** The main thread's edits, counted unless their result says they failed or were denied. */
  const edits = new FileCalls();
  const skills = new Set<string>();
  /** A slash command the user typed, until the next user or assistant record says whether it loaded a skill. */
  let pendingCommand: string | undefined;
  /** Ids of `git commit` tool calls, counted once their result comes back without an error. */
  const commitCalls = new Set<string>();
  /** Skill tool calls, counted once their result comes back without an error. */
  const skillCalls = new SkillCalls();
  /** Hand-backs already added to the search text, by delivery. */
  const handbacks = new HandbackDeliveries();
  /** Prompts queued mid-turn since the last typed prompt, so a user record repeating one is not counted twice. */
  const queuedPrompts = new Set<string>();
  const countPrompt = (text: string) => {
    prompts.push({ text, uuid: owner });
    search(text);
  };
  /** Messages from other sessions already counted, by delivery. */
  const peerMessages = new PeerDeliveries();
  const countPeer = (peer: PeerMessage) => {
    if (peerMessages.isRepeat(peer)) {
      return;
    }
    info.peerMessageCount++;
    info.firstPeerMessage ??= { from: peer.from, text: peer.text };
    search(peer.text);
  };

  /** The last mode other than `plan` logged so far, for modeBeforePlan. */
  let lastNonPlan: string | undefined;
  const noteMode = (mode: unknown) => {
    if (typeof mode === 'string' && mode) {
      info.permissionMode = mode;
      info.modeNotes = (info.modeNotes ?? 0) + 1;
      if (mode !== 'plan') {
        lastNonPlan = mode;
      }
    }
  };

  for (const r of records(text)) {
    rewinds.add(r);
    if (!r || typeof r !== 'object') {
      continue;
    }
    owner = !r.isSidechain && typeof r.uuid === 'string' && r.uuid ? r.uuid : undefined;
    if (r.type !== 'assistant' && !r.isSidechain) {
      // What the main thread logs before a reply (the `api-request`, the prompt or tool result, its attachments, a
      // local command) is written before or as the request goes out; the reply's request is timed from the last of it.
      usage.sent(r);
    }
    switch (r.type) {
      case 'permission-mode':
        // The mode changed mid-session (shift-tab, a plan approved): the session runs on in it.
        if (!r.isSidechain) {
          noteMode(r.permissionMode);
        }
        continue;
      case 'custom-title':
        if (typeof r.customTitle === 'string' && r.customTitle.trim()) {
          customTitle = r.customTitle.trim();
        }
        continue;
      case 'ai-title':
        if (typeof r.aiTitle === 'string' && r.aiTitle.trim()) {
          aiTitle = r.aiTitle.trim();
        }
        continue;
      case 'summary':
        // Older Claude Code versions stored the title as a "summary" record.
        if (typeof r.summary === 'string' && r.summary.trim() && !aiTitle) {
          aiTitle = r.summary.trim();
        }
        continue;
      case 'last-prompt':
        // A rewind writes one naming the prompt it cut (the text it hands back to edit), not one still in the conversation.
        if (typeof r.lastPrompt === 'string' && r.rewound !== true) {
          lastPromptRecords.push({ text: r.lastPrompt, leaf: typeof r.leafUuid === 'string' ? r.leafUuid : undefined });
        }
        continue;
      case 'agent-name':
        if (typeof r.agentName === 'string') {
          info.agentName = r.agentName;
        }
        continue;
      case 'derived-from':
        // A session's own record. Those a fork copied from the original still carry the original's id.
        // What the original was derived from comes first in the list, so of several forks the last is this one's. A
        // later record says it all again, so the last to name a fork counts (docs/dev/rewind-and-checkpoints.md).
        // A `/clear` puts its own entry first instead, before what the cleared session came from (claude-fork.md there).
        if (r.sessionId === id && Array.isArray(r.sessions)) {
          const forks: string[] = [];
          let cleared: string | undefined;
          for (const s of r.sessions) {
            const from = str(s?.id);
            if (!from || from === id) {
              continue;
            }
            if (s.via === 'fork') {
              forks.push(from);
            } else if (s.via === 'clear' && !forks.length) {
              cleared ??= from;
            }
          }
          if (forks.length || (cleared && info.forkedFrom === undefined && !info.clearedFrom?.forks.length)) {
            info.forkedFrom = cleared ? undefined : forks.at(-1);
            info.clearedFrom = cleared ? { id: cleared, forks } : undefined;
          }
        }
        continue;
      case 'agent-setting':
        if (typeof r.agentSetting === 'string' && r.agentSetting.trim()) {
          info.agent = r.agentSetting.trim();
        }
        continue;
      case 'pr-link':
        if (typeof r.prUrl === 'string') {
          info.prUrl = r.prUrl;
          info.prNumber = typeof r.prNumber === 'number' ? r.prNumber : undefined;
          info.prRepository = typeof r.prRepository === 'string' ? r.prRepository : undefined;
        }
        continue;
      case 'attachment': {
        // A subagent's hand-back delivered while Claude was mid-turn; the transcript shows it, so search finds it.
        const handback = !r.isSidechain ? parseAgentMessage(r) : undefined;
        if (handback && !handbacks.isRepeat(handback)) {
          search(handback.text);
        }
        // A message from another session that arrived mid-turn counts like one that arrived between turns.
        const peer = !r.isSidechain && !handback ? parsePeerRecord(r) : undefined;
        if (peer) {
          countPeer(peer);
        }
        // A prompt typed mid-turn counts like any other; a user record repeating it next is not counted again.
        const queued = !r.isSidechain && !handback && !peer ? parseQueuedPrompt(r) : undefined;
        if (queued) {
          queuedPrompts.add(queued);
          countPrompt(queued);
        }
        continue;
      }
      case 'user':
      case 'assistant':
        break;
      default:
        continue;
    }

    if (r.isSidechain) {
      if (r.type === 'assistant') {
        usage.add(r, true);
      }
      continue;
    }
    // A typed skill is a command whose very next user or assistant record is the skill's load.
    const command = pendingCommand;
    pendingCommand = undefined;
    if (!info.cwd && typeof r.cwd === 'string') {
      info.cwd = r.cwd;
    }
    if (typeof r.gitBranch === 'string' && r.gitBranch && r.gitBranch !== 'HEAD') {
      info.gitBranch = r.gitBranch;
    }
    if (typeof r.version === 'string') {
      info.version = r.version;
    }
    if (r.type === 'user') {
      // A prompt record carries the mode it was sent in; a tool result carries none.
      noteMode(r.permissionMode);
    }
    const t = parseTime(r.timestamp);
    if (t !== undefined) {
      info.startTime = info.startTime === undefined ? t : Math.min(info.startTime, t);
      info.lastTime = info.lastTime === undefined ? t : Math.max(info.lastTime, t);
    }

    if (r.type === 'assistant') {
      usage.add(r, false);
      const msgId = r.message?.id ?? r.uuid;
      if (typeof msgId === 'string') {
        assistantIds.add(msgId);
      }
      const model = r.message?.model;
      if (typeof model === 'string' && !model.startsWith('<')) {
        info.model = model;
        if (typeof msgId === 'string' && t !== undefined) {
          info.lastReply = { id: msgId, at: t };
        }
      }
      const content = r.message?.content;
      if (Array.isArray(content)) {
        for (const p of content) {
          if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
            search(p.text);
          } else if (p?.type === 'tool_use' && p.input && typeof p.input === 'object') {
            // Files a tool read or changed, so searching for a file finds sessions that touched it without naming it.
            for (const key of ['file_path', 'notebook_path', 'path']) {
              if (typeof p.input[key] === 'string' && p.input[key].trim()) {
                search(p.input[key]);
              }
            }
            const name = String(p.name ?? '');
            edits.call(p.id, changedFilesOf({ name, args: p.input }));
            skillCalls.call(p);
            vaultCalls.call(p, t);
            if (isShellTool(name) && typeof p.input.command === 'string' && isCommitCommand(p.input.command) && typeof p.id === 'string') {
              commitCalls.add(p.id);
            }
          }
        }
      }
      continue;
    }

    // The record that brought a subagent's result back, so its reply leaves the search text if a rewind cuts that turn.
    const spawned = owner ? str(r.toolUseResult?.agentId) : undefined;
    if (spawned) {
      subagentOwners.set(spawned, owner);
    }
    if ((edits.size || commitCalls.size || skillCalls.size || vaultCalls.size) && Array.isArray(r.message?.content)) {
      for (const p of r.message.content) {
        if (p?.type !== 'tool_result') {
          continue;
        }
        vaultCalls.result(p);
        edits.result(p.tool_use_id, !!p.is_error);
        if (commitCalls.delete(p.tool_use_id) && !p.is_error) {
          work.commitCount++;
        }
        // A skill counts once it loaded: not an unknown one, a call a hook or the user refused, or one still running.
        const skill = skillCalls.result(p);
        if (skill !== undefined) {
          skills.add(skill);
        }
      }
    }
    if (r.isMeta) {
      if (command && isTypedSkillLoad(r)) {
        skills.add(commandSkillName(command));
        continue;
      }
      const handback = parseAgentMessage(r);
      if (handback) {
        if (!handbacks.isRepeat(handback)) {
          search(handback.text);
        }
        continue;
      }
      const peer = parsePeerRecord(r);
      if (peer) {
        countPeer(peer);
      }
      continue;
    }
    if (r.isCompactSummary) {
      continue;
    }
    const c = classifyUserContent(r.message?.content);
    if (c.kind === 'prompt') {
      if (!queuedPrompts.has(c.text)) {
        countPrompt(c.text);
      }
    } else if (c.kind === 'command') {
      firstCommand ??= c.text;
      pendingCommand = c.text;
    }
    if (c.kind !== 'noise') {
      queuedPrompts.clear();
    }
  }
  owner = undefined;
  edits.files().forEach((file) => changedFiles.add(file));

  for (const l of subagentLogs) {
    const log = typeof l === 'string' ? readSubagentLog(Buffer.from(l)) : l;
    if (!addSubagentLog(log, id, work)) {
      continue;
    }
    owner = log.agentId ? subagentOwners.get(log.agentId) : undefined;
    // The transcript shows each subagent's reply, so a search for it should find the session. So does one for the last
    // words of a run that hasn't replied.
    const said = log.handback ?? (log.stoppedRow ? undefined : log.lastText);
    if (said?.trim()) {
      search(said);
    }
    // And so should one for a file it changed, as for the session's own.
    log.changed.forEach(search);
  }
  owner = undefined;
  const requestCosts: RequestCost[] = [];
  info.usage = usage.summary(requestCosts);
  if (requestCosts.length) {
    info.requestCosts = requestCosts;
  }
  if (info.permissionMode === 'plan' && lastNonPlan) {
    info.modeBeforePlan = lastNonPlan;
  }
  info.assistantCount = assistantIds.size;
  // Prompts and text a rewind took out of the conversation are left out, as in the transcript: Claude no longer sees
  // them. Usage, files changed, commits and skills still count them; that work happened and was paid for.
  const cut = rewinds.cut();
  const live = (uuid: string | undefined) => !cut || uuid === undefined || !cut.has(uuid);
  const kept = prompts.filter((p) => live(p.uuid));
  info.promptCount = kept.length;
  if (kept.length) {
    info.firstPrompt = kept[0].text;
    info.lastPrompt = kept[kept.length - 1].text;
  }
  info.searchText = (cut ? searchParts.filter((_, i) => live(searchOwners[i])) : searchParts).join('\n');
  info.changedFiles = [...changedFiles];
  info.skills = [...skills];
  info.commitCount = work.commitCount;
  const vaultWork = vaultCalls.done();
  if (vaultWork) {
    info.vaultWork = vaultWork;
    info.vaultCalls = vaultCalls.went;
  }
  const recorded = info.lastPrompt ? undefined : lastPromptRecords.filter((p) => p.text && live(p.leaf)).pop();
  if (recorded) {
    info.lastPrompt = recorded.text;
  }

  if (customTitle) {
    info.title = oneLine(customTitle);
    info.titleSource = 'custom';
    // A rename is shown as typed. Claude Code writes an equal agent-name next to every rename, so that alone says
    // nothing. Agent-team sessions are the exception: several share the agent's name ("Project Lead") and are told
    // apart only by what they were about, and they are the ones that receive messages from other sessions.
    if (info.peerMessageCount > 0 && info.agentName && customTitle === info.agentName) {
      const about = aiTitle ?? info.firstPrompt ?? info.firstPeerMessage?.text;
      if (about) {
        info.title = oneLine(`${customTitle} — ${about}`);
      }
    }
  } else if (aiTitle) {
    info.title = oneLine(aiTitle);
    info.titleSource = 'ai';
  } else if (info.firstPrompt) {
    info.title = oneLine(info.firstPrompt);
    info.titleSource = 'prompt';
  } else if (prompts.length) {
    // Rewound to the very first prompt and not prompted again: the session is still the one that prompt started (and
    // paid for), so it keeps that title rather than reading as empty.
    info.title = oneLine(prompts[0].text);
    info.titleSource = 'prompt';
  } else if (info.firstPeerMessage) {
    info.title = oneLine(`${info.firstPeerMessage.from}: ${info.firstPeerMessage.text}`);
    info.titleSource = 'prompt';
  } else if (firstCommand) {
    info.title = oneLine(firstCommand);
    info.titleSource = 'command';
  } else {
    info.title = '(empty session)';
  }
  return info;
}

/**
 * The error text Claude Code gives a tool call a PreToolUse hook refused: the hook's name (the event, then the
 * matcher after a colon), "hook error:", and the hook's reason: its stderr when it exits with code 2, or the reason
 * in its JSON when it answers `permissionDecision: "deny"` or `decision: "block"` (docs/dev/claude-stream-json.md
 * section 17). A `<tool_use_error>` wrapper or an `Error:` prefix is allowed for, in case a build adds one.
 */
const HOOK_REFUSAL = /^\s*(?:<tool_use_error>)?\s*(?:Error:\s*)?PreToolUse(?::[^\n]*?)? hook error:/;

/** Whether an error tool result's text says a PreToolUse hook refused the call. */
export function isHookRefusal(text: string): boolean {
  return HOOK_REFUSAL.test(text);
}

/**
 * Whether a tool-result record says a hook refused its call: newer builds log `permissionDecision` beside the result
 * (`decision: "reject"`, `source: "hook"`), whatever the hook's text says. Older logs have no such field, and an
 * unknown shape is not a refusal.
 */
const hookRejected = (r: any): boolean =>
  r?.permissionDecision?.decision === 'reject' && r.permissionDecision.source === 'hook';

/**
 * Whether a tool-result record says the user rejected its call: `permissionDecision` with `source: "user_reject"`
 * (2.1.293 on, for a terminal rejection and for a deny from Chat here alike), or the older `toolDenialKind:
 * "user-rejected"` a terminal rejection carries without it.
 */
const userRejected = (r: any): boolean =>
  (r?.permissionDecision?.decision === 'reject' && r.permissionDecision.source === 'user_reject') || r?.toolDenialKind === 'user-rejected';

/**
 * An error result's text and record, read as declined or not: by a hook, by the user, or neither (a real failure).
 * `lone` says the record holds this result only, since a record's fields speak for a lone result only. `byUser` false
 * leaves the user's denials as they are.
 */
function declinedResult(
  result: { text: string; isError: boolean },
  full: string,
  r: any,
  lone: boolean,
  byUser: boolean,
): { text: string; isError: boolean; declined?: true; declinedBy?: 'hook' | 'user'; note?: string } {
  if (!result.isError) {
    return result;
  }
  if ((lone && hookRejected(r)) || isHookRefusal(full)) {
    return { ...result, declined: true, declinedBy: 'hook' };
  }
  if (byUser && ((lone && userRejected(r)) || isUserDenial(full))) {
    const note = denialNote(full) ?? (lone && typeof r.userFeedback === 'string' ? r.userFeedback.trim() || undefined : undefined);
    return { ...result, declined: true, declinedBy: 'user', ...(note ? { note } : {}) };
  }
  return result;
}

function stringifyToolContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (p?.type === 'text' && typeof p.text === 'string') {
          return p.text;
        }
        if (p?.type === 'image') {
          return '[image]';
        }
        return JSON.stringify(p);
      })
      .join('\n');
  }
  return content === undefined ? '' : JSON.stringify(content, null, 2);
}

export function toolHint(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  const o = input as Record<string, unknown>;
  for (const key of ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query', 'prompt', 'skill']) {
    const v = o[key];
    if (typeof v === 'string' && v.trim()) {
      return oneLine(v, 140);
    }
  }
  return undefined;
}

const MAX_ARG = 2000;

/** The short top-level string fields of a tool's input; long ones (file contents, patches) are left out. */
export function shortArgs(input: unknown): Record<string, string> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (typeof v === 'string' && v.length <= MAX_ARG) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      // Lists such as a todo list's items, as JSON.
      const json = JSON.stringify(v);
      if (json.length <= MAX_ARG * 4) {
        out[k] = json;
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** An edit-style tool input's replaced and replacement text, for the transcript's Change pane. */
function editDiff(input: any): { before: string; after: string } | undefined {
  return typeof input?.old_string === 'string' && typeof input?.new_string === 'string'
    ? { before: truncate(input.old_string), after: truncate(input.new_string) }
    : undefined;
}

/**
 * The input an Edit or Write actually ran with, when the user changed Claude's proposal before allowing it (Allow with
 * my edits, or Claude Code's own editable diff). The log's tool call keeps the proposal; only its result's
 * `toolUseResult` has, with `userModified: true`, what was applied: `oldString`/`newString` for an Edit, `content` for
 * a Write (docs/dev/claude-stream-json.md section 6b). Undefined for anything else, a shape this does not know
 * included, so the call shows as proposed.
 */
export function appliedInput(input: unknown, useResult: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input) || !useResult || typeof useResult !== 'object') {
    return undefined;
  }
  const i = input as Record<string, unknown>;
  const u = useResult as Record<string, unknown>;
  if (u.userModified !== true) {
    return undefined;
  }
  if (typeof i.old_string === 'string' && typeof i.new_string === 'string') {
    return typeof u.oldString === 'string' && typeof u.newString === 'string' ? { ...i, old_string: u.oldString, new_string: u.newString } : undefined;
  }
  if (typeof i.content === 'string' && typeof u.content === 'string') {
    return { ...i, content: u.content };
  }
  return undefined;
}

export function truncate(text: string, max = MAX_TOOL_TEXT): string {
  return text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more characters)` : text;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/**
 * What one subagent's log says, without its meta file: enough to work out its run and what it adds to its session's
 * figures, so the log need not be read again until it changes (subagentLogs.ts). Its requests and vault calls are kept
 * one by one, not added up, since the main log or another subagent's log can hold the same ones.
 */
export interface SubagentLog {
  /** From the first record that says so, as is `sessionId`. */
  agentId?: string;
  sessionId?: string;
  prompt?: string;
  /** Its SubagentHandback message. */
  handback?: string;
  /** The text of its last message, when it did not hand back. */
  lastText?: string;
  /** Its last message that ended a turn with text (see TurnEnds), when it did not hand back. */
  ended?: EndedTurn;
  /** When it handed back or, before that, wrote its last text. */
  timestamp?: string;
  /** When it last did anything, or was last woken by background work of its own. */
  activeAt?: string;
  /** The log's last word is Claude Code's stop row: nothing the run wrote came after it. */
  stoppedRow: boolean;
  requests: LoggedRequest[];
  /** Its agent vault calls and their results, in order. */
  vault: ({ call: VaultCall } | { result: string; ok: boolean })[];
  /** The files its edit tools changed, each once, as logged: not one whose edits all failed or were refused. */
  changed: string[];
  /** Its `git commit` calls that came back without an error. */
  commits: number;
  /** The commits those calls printed, in order. */
  made: Commit[];
  /** The subjects of those that printed none (`git commit -q`). */
  quiet: string[];
  /** Its calls with a result, failed ones too, that can have changed which commits there are (`isHistoryCommand`). */
  historyCommands: number;
}

/** A message of a subagent's that ended its turn. */
export interface EndedTurn {
  text: string;
  /** When it was written. */
  at?: string;
  /** It is the API error the turn ended with. */
  failed?: true;
}

/**
 * The stop reasons after which a subagent's turn is over. After `max_tokens`, `model_context_window_exceeded` and
 * `refusal` Claude Code asks the model to go on, and logs an API error when it gives up
 * (docs/dev/claude-stream-json.md, "How a subagent's own log ends"). Null is a message that is still being written.
 */
const ENDS_TURN = new Set<unknown>(['end_turn', 'stop_sequence']);

/** Whether an assistant record's stop reason ends the turn, for a message of text. An API error does, whatever its reason. */
export const endsTurn = (r: any): boolean => r?.isApiErrorMessage === true || ENDS_TURN.has(r?.message?.stop_reason);

/** Finds the last message in a subagent's log that ended a turn with text: what it replied, if it didn't hand back. */
class TurnEnds {
  private id: unknown;
  private messages = 0;
  private texts: string[] = [];
  private calledTool = false;
  /** What had ended a turn before the message now read. */
  private before: EndedTurn | undefined;
  last: EndedTurn | undefined;

  /** `nullEnds`: no record of the log has a stop reason, as older Claude Code versions write them. */
  constructor(private readonly nullEnds: boolean) {}

  /** An assistant record: one content block of a message, or several. `texts`: its texts. */
  add(r: any, texts: string[]): void {
    const id = r.message.id ?? r.uuid;
    if (id === undefined || id !== this.id) {
      this.id = id;
      this.messages++;
      this.texts = [];
      this.calledTool = false;
      // A run that goes on after a failure has not replied.
      this.before = this.last?.failed ? undefined : this.last;
    }
    this.texts.push(...texts);
    this.calledTool ||= r.message.content.some((p: any) => p?.type === 'tool_use');
    const reason = r.message.stop_reason;
    // A log's only message may be one that is still being written.
    const ends = endsTurn(r) || reason === undefined || (reason === null && this.nullEnds && this.messages > 1);
    this.last =
      ends && this.texts.length && !this.calledTool
        ? { text: this.texts.join('\n\n'), ...(str(r.timestamp) ? { at: r.timestamp } : {}), ...(r.isApiErrorMessage === true ? { failed: true as const } : {}) }
        : this.before;
  }

  /** Background work of its own ended and it goes on: it had only stopped to wait. */
  resumed(): void {
    this.id = undefined;
    this.before = undefined;
    this.last = undefined;
  }
}

const REPLY_TYPE = Buffer.from('"assistant"');
/** The origin of a notification in a log; text a record holds cannot match, since a quote inside it is escaped. */
const NOTIFICATION = Buffer.from('"task-notification"');
const STOP_REASON = Buffer.from('"stop_reason":"');
const TYPE_KEY = Buffer.from('"type"');
const RESULT_KEY = Buffer.from('"tool_use_id"');
const NEWLINE = 0x0a;
const COLON = 0x3a;
const QUOTE = 0x22;

/**
 * Where the next `"type":"assistant"` is, from `from` on, or -1. Any spacing counts. Text a record holds cannot match,
 * since a quote inside it is escaped.
 */
function nextReply(bytes: Buffer, from: number): number {
  const skipSpace = (i: number) => {
    while (bytes[i] === 0x20 || bytes[i] === 0x09) {
      i--;
    }
    return i;
  };
  for (let at = bytes.indexOf(REPLY_TYPE, from); at >= 0; at = bytes.indexOf(REPLY_TYPE, at + REPLY_TYPE.length)) {
    const colon = skipSpace(at - 1);
    if (bytes[colon] === COLON) {
      const key = skipSpace(colon - 1) + 1;
      if (key >= TYPE_KEY.length && TYPE_KEY.equals(bytes.subarray(key - TYPE_KEY.length, key))) {
        return at;
      }
    }
  }
  return -1;
}

/**
 * Whether a line holds the result of one of the calls in `waiting`, whose keys are the ids as JSON. Each id in the line
 * is looked up, so the time does not grow with the number of calls that wait. Text a record holds cannot match, since a
 * quote inside it is escaped. Ids are letters, digits, _ and -, so the next quote ends one.
 */
function holdsResult(line: Buffer, waiting: ReadonlyMap<string, unknown>): boolean {
  for (let at = line.indexOf(RESULT_KEY); at >= 0; at = line.indexOf(RESULT_KEY, at)) {
    at += RESULT_KEY.length;
    while (line[at] === 0x20 || line[at] === 0x09 || line[at] === COLON) {
      at++;
    }
    const close = line[at] === QUOTE ? line.indexOf(QUOTE, at + 1) : -1;
    if (close >= 0 && waiting.has(line.toString('utf8', at, close + 1))) {
      return true;
    }
  }
  return false;
}

/** The record in one line of a log's bytes; undefined for a blank or unparseable one. */
function recordAt(bytes: Buffer, start: number, end: number): any {
  const line = bytes.toString('utf8', start, end).trim();
  if (!line) {
    return undefined;
  }
  try {
    return JSON.parse(line);
  } catch {
    // A partially written last line (the run still going) or a corrupt one; skip it.
    return undefined;
  }
}

/** The text of a user record that is a prompt, not a tool's result; '' for none. */
function promptText(content: unknown): string {
  const raw =
    typeof content === 'string'
      ? content
      : Array.isArray(content) && !content.some((p) => p?.type === 'tool_result')
        ? content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n')
        : '';
  return raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

/**
 * Reads one subagent log. Most of its bytes are tool results and copies of requests, which nothing here needs, so only
 * these lines are decoded and parsed: every line until the ids and the prompt are known, the replies, the results of
 * the calls it asks for (`awaitResult`: its agent vault calls, edits and git commands), the notifications it got, and
 * what follows the last reply (for the stop row).
 */
export function readSubagentLog(bytes: Buffer): SubagentLog {
  const log: SubagentLog = { stoppedRow: false, requests: [], vault: [], changed: [], commits: 0, made: [], quiet: [], historyCommands: 0 };
  const usage = new UsageCollector();
  /** What takes the result of each call that is asked for and has not come, by the call's id as JSON. */
  const waiting = new Map<string, (result: any) => void>();
  /** Has the line with the call's `tool_result` read too, and gives `take` that part of it. */
  const awaitResult = (callId: string, take: (result: any) => void) => {
    waiting.set(JSON.stringify(callId), take);
  };
  const changed = new Set<string>();
  /** The files of each edit without a result yet, by its call's id, or by the call itself when it has none. */
  const edits = new Map<unknown, string[]>();
  let lastId: unknown;
  let lastText: string[] = [];
  const ends = new TurnEnds(bytes.indexOf(STOP_REASON) < 0);

  /** Notes the files a tool call changes, and the commit it makes. */
  const noteWork = (p: any) => {
    if (!p.input || typeof p.input !== 'object') {
      return;
    }
    const name = String(p.name ?? '');
    const id = str(p.id);
    const files = changedFilesOf({ name, args: p.input });
    if (files.length) {
      edits.set(id ?? p, files);
      if (id) {
        awaitResult(id, (result) => {
          edits.delete(id);
          if (!result.is_error) {
            files.forEach((file) => changed.add(file));
          }
        });
      }
    } else if (id && isShellTool(name) && typeof p.input.command === 'string' && isHistoryCommand(p.input.command)) {
      const command: string = p.input.command;
      awaitResult(id, (result) => {
        log.historyCommands++;
        if (!result.is_error && isCommitCommand(command)) {
          log.commits++;
          const { commits, quiet } = commitsOf(command, stringifyToolContent(result.content));
          log.made.push(...commits);
          if (quiet) {
            log.quiet.push(quiet);
          }
        }
      });
    }
  };
  const reply = (r: any) => {
    usage.add(r, true);
    log.activeAt = str(r.timestamp) ?? log.activeAt;
    if (!Array.isArray(r.message?.content)) {
      return;
    }
    const texts: string[] = [];
    for (const p of r.message.content) {
      if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
        texts.push(p.text);
      } else if (p?.type === 'tool_use') {
        if (p.name === 'SubagentHandback' && typeof p.input?.message === 'string') {
          log.handback = p.input.message;
          log.timestamp = str(r.timestamp) ?? log.timestamp;
        }
        const call = vaultCall(p.id, vaultToolName(p.name), p.input, parseTime(r.timestamp));
        if (call) {
          log.vault.push({ call });
          awaitResult(call.id, (result) => log.vault.push({ result: call.id, ok: !result.is_error }));
        }
        noteWork(p);
      }
    }
    ends.add(r, texts);
    if (texts.length) {
      // One message is logged as one line per content block; keep the blocks of the last message together.
      const id = r.message.id ?? r.uuid;
      lastText = id !== undefined && id === lastId ? [...lastText, ...texts] : texts;
      lastId = id;
      if (log.handback === undefined) {
        log.timestamp = str(r.timestamp) ?? log.timestamp;
      }
    }
  };
  const user = (r: any) => {
    const content = r.message?.content;
    if (r.origin?.kind === 'task-notification') {
      log.activeAt = str(r.timestamp) ?? log.activeAt;
      ends.resumed();
    }
    if (waiting.size && Array.isArray(content)) {
      for (const p of content) {
        const id = p?.type === 'tool_result' ? JSON.stringify(p.tool_use_id) : '';
        const take = waiting.get(id);
        if (take) {
          waiting.delete(id);
          take(p);
        }
      }
    }
    if (log.prompt === undefined && !r.isMeta && !isUserInterrupt(r)) {
      log.prompt = promptText(content) || undefined;
    }
  };

  const lineEnd = (start: number) => {
    const end = bytes.indexOf(NEWLINE, start);
    return end < 0 ? bytes.length : end;
  };
  /** Where the lines after the last reply start. */
  let tail = 0;
  let next = nextReply(bytes, 0);
  let notice = bytes.indexOf(NOTIFICATION);
  for (let start = 0, end: number; start < bytes.length; start = end + 1) {
    end = lineEnd(start);
    const isReply = next >= 0 && next < end;
    if (isReply) {
      next = nextReply(bytes, end);
    }
    const isNotice = notice >= 0 && notice < end;
    if (isNotice) {
      notice = bytes.indexOf(NOTIFICATION, end);
    }
    const known = log.agentId !== undefined && log.sessionId !== undefined && log.prompt !== undefined;
    if (known && !isReply && !isNotice && !(waiting.size && holdsResult(bytes.subarray(start, end), waiting))) {
      continue;
    }
    const r = recordAt(bytes, start, end);
    if (!r || typeof r !== 'object') {
      continue;
    }
    log.agentId ??= str(r.agentId);
    log.sessionId ??= str(r.sessionId);
    if (r.type === 'assistant') {
      tail = end + 1;
      reply(r);
    } else if (r.type === 'user') {
      user(r);
    }
  }
  for (let start = tail, end: number; start < bytes.length && !log.stoppedRow; start = end + 1) {
    end = lineEnd(start);
    log.stoppedRow = isUserInterrupt(recordAt(bytes, start, end));
  }
  if (log.handback === undefined && lastText.length) {
    log.lastText = lastText.join('\n\n');
  }
  if (log.handback === undefined && ends.last) {
    log.ended = ends.last;
  }
  log.requests = usage.added();
  // An edit without a result counts, as in the main log.
  log.changed = [...new Set([...changed, ...[...edits.values()].flat()])];
  return log;
}

/** What a subagent's meta file (`agent-<id>.meta.json`) says of its run. */
export interface SubagentMeta {
  /** The agent id of the run that started it: '' for one the main session started, or when the file is not JSON. */
  parent: string;
  /** What it gives the run; none when the file is not JSON. */
  run?: Pick<SubagentRun, 'toolUseId' | 'agentType' | 'isBuiltIn' | 'description' | 'background'>;
  /** Stopped by the user, and not said to have finished since. */
  stopped: boolean;
  /** Claude Code says that the run ended by itself. It takes this out again when the run goes on. */
  finished?: true;
}

export function parseSubagentMeta(text: string): SubagentMeta {
  let meta: any;
  try {
    meta = JSON.parse(text);
  } catch {
    // A meta file being written: the log alone still gives prompt and reply.
  }
  if (!meta || typeof meta !== 'object') {
    return { parent: '', stopped: false };
  }
  return {
    parent: typeof meta.parentAgentId === 'string' ? meta.parentAgentId : '',
    run: {
      toolUseId: str(meta.toolUseId),
      agentType: str(meta.agentType),
      isBuiltIn: typeof meta.isBuiltIn === 'boolean' ? meta.isBuiltIn : undefined,
      description: str(meta.description),
      ...(meta.requestShape === 'background' || meta.requestShape === 'foreground' ? { background: meta.requestShape === 'background' } : {}),
    },
    // A meta file that says it finished, written after a resumed run ended, outweighs a stop from before.
    stopped: meta.stoppedByUser === true && meta.finished !== true,
    ...(meta.finished === true ? { finished: true as const } : {}),
  };
}

/**
 * One subagent's run, from its log and its meta file, if it has one: the prompt it was given and the reply it sent back.
 * The reply is its SubagentHandback message, or else the text of its last message that ended a turn, or its last words
 * when its meta file says it finished without one (it reached its turn limit). A run that was stopped has none, nor has
 * one that is still at work or was cut off: that one is `unfinished`. Older Claude Code versions (seen up to
 * 2.1.296) don't write that a run finished, so one that reached its turn limit is `unfinished` here too, until
 * parseTranscript asks the session's log. A new object each time.
 */
export function subagentRun(log: SubagentLog, meta?: SubagentMeta): SubagentRun {
  const run: SubagentRun = { ...meta?.run };
  for (const key of ['agentId', 'sessionId', 'prompt', 'timestamp'] as const) {
    if (log[key] !== undefined) {
      run[key] = log[key];
    }
  }
  // Stopped before it handed back: what it last wrote was not a reply.
  if (log.handback === undefined && (meta?.stopped || log.stoppedRow)) {
    run.stopped = true;
  }
  const ended = run.stopped ? undefined : log.ended;
  const reply = log.handback ?? ended?.text ?? (meta?.finished && !run.stopped ? log.lastText : undefined);
  if (reply?.trim()) {
    run.reply = reply;
    if (ended?.failed) {
      run.failed = true;
    }
    if (ended?.at && ended.at !== log.timestamp) {
      run.repliedAt = ended.at;
    }
  } else if (!run.stopped && !meta?.finished && (log.prompt || log.lastText)) {
    run.unfinished = true;
    if (log.lastText) {
      run.lastText = log.lastText;
      run.activeAt = log.activeAt;
    }
  }
  return run;
}

/** `subagentRun` from the text of a subagent's log and of its meta file, if any. */
export function parseSubagentRun(log: string, metaText?: string): SubagentRun {
  return subagentRun(readSubagentLog(Buffer.from(log)), metaText === undefined ? undefined : parseSubagentMeta(metaText));
}

/** What a session's main log and its subagents' logs both add to. */
interface SessionWork {
  usage: UsageCollector;
  /** Agent vault writes, counted once their result comes back without an error. */
  vaultCalls: VaultCalls;
  changedFiles: Set<string>;
  commitCount: number;
}

/**
 * Adds one of a session's subagent logs to its usage and other work, as reading the log's lines after the main log's
 * would. False, with nothing added, for a log whose records name another session: as in the transcript, it is not this
 * session's. One whose records name no session is still counted.
 */
function addSubagentLog(log: SubagentLog, sessionId: string, work: SessionWork): boolean {
  if (log.sessionId && log.sessionId !== sessionId) {
    return false;
  }
  for (const req of log.requests) {
    work.usage.addRequest(req, true);
  }
  log.changed.forEach((file) => work.changedFiles.add(file));
  work.commitCount += log.commits;
  // The run's own agent vault writes, under its agent id: a worker's claim is usually here, not in the main thread.
  if (log.agentId) {
    for (const v of log.vault) {
      if ('call' in v) {
        work.vaultCalls.wait(v.call, log.agentId);
      } else {
        work.vaultCalls.settle(v.result, v.ok);
      }
    }
  }
  return true;
}

const AGENT_ID = /\bagentId: ([\w-]+)/;
const isAgentTool = (name: string) => name === 'Agent' || name === 'Task';
type ToolUsePart = Extract<TranscriptPart, { kind: 'tool_use' }>;
/** An Agent call's result that only says the agent started in the background. */
const isAsyncLaunch = (r: any, text: string) =>
  r?.toolUseResult?.isAsync === true || r?.toolUseResult?.status === 'async_launched' || /^Async agent launched\b/.test(text);

/** Options for parseTranscript. */
export interface TranscriptOptions {
  /** The session's own id; subagent runs that answered a different session are left out. */
  sessionId?: string;
  /** The session's subagent runs, shown after the tool call that started each one. */
  subagents?: SubagentRun[];
  /**
   * The log is a subagent's own (`subagents/agent-<id>.jsonl`), whose records are all sidechain records: keep them,
   * show the main session's follow-up messages as prompts, and its SubagentHandback call as its reply.
   */
  sidechain?: boolean;
  /**
   * Called with every parsed record of the log, sidechain ones included, so a caller that needs something else from
   * the log (what still runs in the background) gets it from the same parse rather than a second one.
   */
  onRecord?: (record: any) => void;
  /**
   * When the log last said of an agent that it ended by itself (TaskTracker.completed), asked once `onRecord` has had
   * every record. Such a run's last words are its reply when its own log and meta file don't say that it ended.
   */
  completed?: () => ReadonlyMap<string, number | undefined>;
  /**
   * The uuid of a record: only what comes before it is shown, as in a fork that starts there. Rewinds are still judged
   * from the whole log, and `onRecord` gets all of it.
   */
  until?: string;
}

/** A message the main session sent a running subagent; logged in the subagent's log as a meta user record. */
const isCoordinatorMessage = (r: any) => r?.isMeta === true && r.origin?.kind === 'coordinator';

/**
 * What a main-thread record shows, as far as a rewind is concerned. 'queued': a prompt typed mid-turn and folded into
 * the running turn (a `queued_command` attachment), which a rewind can cut at (SA-408). It counts as a prompt on the
 * Rewound line, but it never starts a cut by the shape rule, since it opens no turn of its own.
 */
type ChainKind = 'prompt' | 'command' | 'queued' | 'reply' | 'other';
const chainKind = (r: any): ChainKind => {
  if (r.type === 'user' && !r.isMeta && !r.isCompactSummary) {
    const c = classifyUserContent(r.message?.content);
    return c.kind === 'noise' ? 'other' : c.kind;
  }
  if (queuedPrompt(r)) {
    return 'queued';
  }
  if (r.type === 'assistant' && Array.isArray(r.message?.content)) {
    const shows = r.message.content.some(
      (p: any) => (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) || (p?.type === 'thinking' && typeof p.thinking === 'string' && p.thinking.trim()) || p?.type === 'tool_use',
    );
    return shows ? 'reply' : 'other';
  }
  return 'other';
};

/**
 * The record a main-thread record follows on from. A compact boundary starts a new chain: its `parentUuid` is null and
 * its `logicalParentUuid` names the record it continues from, so a rewind to a prompt before it takes it out too.
 */
export const chainParent = (r: any): string | undefined => {
  if (typeof r.parentUuid === 'string' && r.parentUuid) {
    return r.parentUuid;
  }
  return r.parentUuid == null && typeof r.logicalParentUuid === 'string' && r.logicalParentUuid ? r.logicalParentUuid : undefined;
};

/** The records Claude Code has a conversation of once it has read a log; it reads over the others (seen on 2.1.357). */
export const LINKED_TYPES: ReadonlySet<unknown> = new Set(['user', 'assistant', 'attachment', 'system']);

/**
 * Where a fork can leave a session, for the parser and for the check before a start (readOriginal), which have to agree.
 * Give it each main-thread record that has a uuid, in the log's order (docs/dev/claude-fork.md section 3).
 */
export class ForkChain {
  private readonly seen = new Map<string, { type: unknown; parent?: string }>();

  add(r: any): void {
    this.seen.set(r.uuid, { type: r.type, ...(typeof r.parentUuid === 'string' && r.parentUuid ? { parent: r.parentUuid } : {}) });
  }

  /** `id`, or what it follows on from when it is a `progress` record: Claude Code ties what comes after one to that. */
  past(id: string | undefined): string | undefined {
    const been = new Set<string>();
    while (id !== undefined && this.seen.get(id)?.type === 'progress') {
      if (been.has(id)) {
        return undefined;
      }
      been.add(id);
      id = this.seen.get(id)!.parent;
    }
    return id;
  }

  /** The record to name for a fork that leaves the session just before `r`; none when Claude Code would not find one. */
  at(r: any): string | undefined {
    const id = this.past(typeof r.parentUuid === 'string' && r.parentUuid ? r.parentUuid : undefined);
    return id !== undefined && LINKED_TYPES.has(this.seen.get(id)?.type) ? id : undefined;
  }

  /**
   * Whether a compaction kept a record from before its boundary beside its summary. Claude Code then has it after the
   * summary, so a fork at it gets the summary and not the conversation before. Older boundaries name only the first and
   * the last record kept. When the way between those two is not in the log, any record may be one of them.
   */
  kept(boundary: any): (id: string) => boolean {
    const { preservedMessages: messages, preservedSegment: segment } = boundary?.compactMetadata ?? {};
    const lists = [messages?.uuids, messages?.allUuids].filter(Array.isArray);
    const ids = new Set<unknown>(lists.flat());
    if (lists.length || !segment || typeof segment !== 'object') {
      return (id) => ids.has(id);
    }
    for (let id = segment.tailUuid; !ids.has(id) && this.seen.has(id); id = this.seen.get(id)!.parent) {
      ids.add(id);
      if (id === segment.headUuid) {
        return (one) => ids.has(one);
      }
    }
    return () => true;
  }
}

/**
 * How a main-thread record starts a turn, for the file checkpoint a mid-turn message can go back to (SA-418): 'prompt'
 * for a typed prompt or a command, which Claude Code makes a checkpoint for; 'other' for what starts one with none (a
 * task notification, a hand-back, another session's message or idle notice, a wakeup); undefined for a record that goes
 * on with the turn it is in (a reply, a tool result, a compact summary, a skill's load, a hook's feedback). Claude Code
 * marks a record that starts a turn with `turnOrigin` and `turnPosition`, and one that only goes with it with
 * `turnCompanion`. Before those fields, `promptSource: "system"` or a `wakeupSource` says that Claude Code, not the
 * user, sent the record as a prompt (docs/dev/rewind-and-checkpoints.md section 7).
 */
export const startsTurn = (r: any): 'prompt' | 'other' | undefined => {
  if (r.type !== 'user' || r.isCompactSummary) {
    return undefined;
  }
  const content = r.message?.content;
  if (Array.isArray(content) && content.some((p) => p?.type === 'tool_result')) {
    return undefined;
  }
  if (!r.isMeta && classifyUserContent(content).kind !== 'noise') {
    return 'prompt';
  }
  if (r.turnCompanion === true || r.sourceToolUseID) {
    return undefined;
  }
  const origin = r.origin?.kind;
  if (r.turnOrigin || r.turnPosition || r.promptSource === 'system' || r.wakeupSource || (typeof origin === 'string' && origin !== 'human')) {
    return 'other';
  }
  // A record with none of those fields: the text says what it is.
  if (r.isMeta) {
    return parsePeerRecord(r) || parseAgentMessage(r) ? 'other' : undefined;
  }
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('') : '';
  return /^\s*<(task-notification|bash-input)>/.test(text) ? 'other' : undefined;
};

/**
 * The turn each main-thread record belongs to, found through its `parentUuid`. Two Claude Code processes resuming the
 * same session both append to its log, so one writer's reply can land after the other's next prompt, parented on the
 * record it answers. Following the parent keeps that reply with its own prompt. The transcript and the handoff share
 * this, so that both call the same prompt and reply the latest. A log is read in order: `goesOn` for each record, and
 * `start` for one that opens a turn.
 */
export class TurnOwners<T> {
  private readonly owners = new Map<string, T | undefined>();
  /** The turn opened last: where records whose parent is unknown go. */
  latest: T | undefined;

  /** The turn of the record with this uuid; the latest one when it is unknown or has none. */
  of(uuid: unknown): T | undefined {
    return (typeof uuid === 'string' ? this.owners.get(uuid) : undefined) ?? this.latest;
  }

  /** Notes that a record belongs to a turn, for the records parented on it. */
  set(r: any, turn: T | undefined): void {
    if (typeof r.uuid === 'string') {
      this.owners.set(r.uuid, turn);
    }
  }

  /** The turn a record goes on with: its parent's. */
  goesOn(r: any): T | undefined {
    const owner = this.of(r.parentUuid);
    this.set(r, owner);
    return owner;
  }

  /** Opens a turn with a record. */
  start(r: any, turn: T): void {
    this.latest = turn;
    this.set(r, turn);
  }
}

/**
 * Prompts queued mid-turn since the last typed prompt or command, so that a user record repeating one is not taken for
 * another prompt. That record still starts a turn of its own. Shared by the transcript and the handoff.
 */
export class QueuedRepeats<T> {
  private queued: { text: string; item: T }[] = [];

  add(text: string, item: T): void {
    this.queued.push({ text, item });
  }

  /** At a typed prompt (its text) or a command (undefined): the queued prompt it repeats, if any. None waits after it. */
  next(text: string | undefined): T | undefined {
    const repeated = this.queued.find((q) => q.text === text)?.item;
    this.queued = [];
    return repeated;
  }
}

/** One stretch of the conversation a rewind took away: how many prompts it held, and whether anything in it shows. */
interface RewoundGroup {
  prompts: number;
  visible: boolean;
  shown: boolean;
}

/**
 * Finds the records a rewind took out of the conversation. A rewind never deletes from the log: the cut records stay,
 * and the next prompt is parented (`parentUuid`) on the entry kept before them, so Claude Code follows the new branch
 * and no longer sees the cut one. Two signs mark a cut:
 * - a `last-prompt` record with `rewound: true`, whose `cutUuid` names the first cut record (a `rewind_conversation`
 *   request; trusted as written);
 * - a typed prompt parented on a record that already had a child earlier in the log, whose branch never goes on after
 *   that prompt (`--resume-session-at`, the terminal's `/rewind`, a prompt taken back before its reply). A branch still
 *   being written after it is a second writer on the same session, not a rewind, and is kept.
 */
class RewindIndex {
  private readonly records = new Map<string, { parent?: string; at: number; kind: ChainKind; repeatedBy?: string }>();
  private readonly children = new Map<string, string[]>();
  private readonly marked: string[] = [];
  /**
   * Prompts queued mid-turn since the last prompt or command, paired with a user record repeating one as
   * buildTranscript pairs them: such a record starts its own turn, so a cut holding both counts the prompt once.
   */
  private queued: { uuid: string; text: string }[] = [];
  private count = 0;

  add(r: any): void {
    const at = this.count++;
    if (!r || typeof r !== 'object' || r.isSidechain) {
      return;
    }
    if (r.type === 'last-prompt') {
      if (r.rewound === true && typeof r.cutUuid === 'string' && r.cutUuid) {
        this.marked.push(r.cutUuid);
      }
      return;
    }
    if (typeof r.uuid !== 'string' || !r.uuid || this.records.has(r.uuid)) {
      return;
    }
    const parent = chainParent(r);
    const kind = chainKind(r);
    this.records.set(r.uuid, { parent, at, kind });
    if (kind === 'queued') {
      this.queued.push({ uuid: r.uuid, text: queuedPrompt(r)!.text });
    } else if (kind === 'prompt' || kind === 'command') {
      const c = kind === 'prompt' ? classifyUserContent(r.message?.content) : undefined;
      const repeats = c?.kind === 'prompt' ? this.queued.find((q) => q.text === c.text) : undefined;
      if (repeats) {
        this.records.get(repeats.uuid)!.repeatedBy = r.uuid;
      }
      this.queued = [];
    }
    if (parent) {
      const list = this.children.get(parent);
      if (list) {
        list.push(r.uuid);
      } else {
        this.children.set(parent, [r.uuid]);
      }
    }
  }

  /** The uuids under a record, itself included. */
  private subtree(root: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const stack = [root];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      out.push(id);
      stack.push(...(this.children.get(id) ?? []));
    }
    return out;
  }

  /** Each cut record's group, by uuid, or undefined when nothing was rewound (the usual case). */
  cut(): Map<string, RewoundGroup> | undefined {
    const roots = new Set(this.marked.filter((id) => this.records.has(id)));
    for (const [id, rec] of this.records) {
      if (rec.kind !== 'prompt' || !rec.parent) {
        continue;
      }
      for (const sibling of this.children.get(rec.parent) ?? []) {
        const s = this.records.get(sibling);
        if (sibling === id || !s || s.at > rec.at || roots.has(sibling)) {
          continue;
        }
        const sub = this.subtree(sibling).map((x) => this.records.get(x)!);
        if (sub.every((x) => x.at < rec.at) && sub.some((x) => x.kind !== 'other')) {
          roots.add(sibling);
        }
      }
    }
    if (!roots.size) {
      return undefined;
    }
    const groups = new Map<string, RewoundGroup>();
    for (const root of roots) {
      // A root inside another root's cut is part of that one's group.
      let up = this.records.get(root)?.parent;
      const seen = new Set<string>([root]);
      let nested = false;
      while (up && !seen.has(up)) {
        if (roots.has(up)) {
          nested = true;
          break;
        }
        seen.add(up);
        up = this.records.get(up)?.parent;
      }
      if (nested) {
        continue;
      }
      const group: RewoundGroup = { prompts: 0, visible: false, shown: false };
      const ids = this.subtree(root);
      const inCut = new Set(ids);
      for (const id of ids) {
        const rec = this.records.get(id);
        const kind = rec?.kind;
        // A queued prompt repeated by a user record in the same cut is that record's prompt, already counted.
        const counted = kind === 'queued' ? !(rec!.repeatedBy && inCut.has(rec!.repeatedBy)) : kind === 'prompt' || kind === 'command';
        if (counted) {
          group.prompts++;
        }
        group.visible ||= kind !== undefined && kind !== 'other';
        groups.set(id, group);
      }
    }
    return groups;
  }
}

/** The line shown where a rewind took turns out of the conversation. */
const rewoundText = (prompts: number) =>
  prompts
    ? `Rewound: ${prompts} later ${prompts === 1 ? 'prompt' : 'prompts'} left out of the conversation`
    : 'Rewound: the rest of a reply left out of the conversation';

/**
 * The line shown where Claude Code was started again while background agents hadn't finished. Claude Code's own words say
 * that the previous session ended, which is wrong while that one is still open, so this doesn't repeat them.
 */
export const unfinishedHeading = (total: number) =>
  `${total} background ${total === 1 ? 'agent' : 'agents'} hadn't finished when Claude Code was started again`;

/** What follows the agents' names when some have none: "and 2 more". Empty when all are named, or none is. */
export const unfinishedMore = ({ total, agents }: UnfinishedAgents) => (agents.length && agents.length < total ? `and ${total - agents.length} more` : '');

const unfinishedText = (u: UnfinishedAgents) =>
  [unfinishedHeading(u.total), [...u.agents.map((a) => a.description), unfinishedMore(u)].filter(Boolean).join(', ')].filter(Boolean).join(': ');

/**
 * The uuids of the main-thread records a rewind took out of the conversation (see RewindIndex), or undefined when
 * nothing was rewound (the usual case).
 */
export function rewoundRecords(text: string): ReadonlySet<string> | undefined {
  const index = new RewindIndex();
  for (const r of records(text)) {
    index.add(r);
  }
  const cut = index.cut();
  return cut && new Set(cut.keys());
}

/**
 * Builds a readable transcript of the main conversation thread, with its subagents' prompts and replies. Turns a
 * rewind took out of the conversation are left out, with one line where they were (see RewindIndex): Claude no
 * longer sees them, so the transcript does not show them as if it did. Their cost still counts in the session's usage.
 */
export function parseTranscript(text: string, options: TranscriptOptions = {}): TranscriptEntry[] {
  if (options.sidechain) {
    return buildTranscript(text, options);
  }
  const index = new RewindIndex();
  const entries = buildTranscript(text, options, index);
  const cut = index.cut();
  // Read again, leaving the cut out; the caller's hook has already seen every record once.
  return cut ? buildTranscript(text, { ...options, onRecord: undefined }, undefined, cut) : entries;
}

function buildTranscript(text: string, options: TranscriptOptions, index?: RewindIndex, rewound?: Map<string, RewoundGroup>): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  // Only runs that answered this session; a run with no session id is still tied to it by its tool call below.
  const runs = (options.subagents ?? []).filter(
    (s) => (s.prompt || s.reply || s.unfinished) && !(options.sessionId && s.sessionId && s.sessionId !== options.sessionId),
  );
  const placed = new Set<SubagentRun>();
  /** The tool call's run, by the meta file's toolUseId or the agentId its result names. */
  const runFor = (callId: string | undefined, agentId: string | undefined) =>
    runs.find((s) => !placed.has(s) && ((callId && s.toolUseId === callId) || (agentId && !s.toolUseId && s.agentId === agentId)));
  /** A named agent's type, or undefined for a built-in one-off agent (shown as "Subagent"). */
  const agentName = (run: SubagentRun | undefined, call: ToolUsePart | undefined, fallback?: string) => {
    const type = run?.agentType ?? call?.args?.subagent_type ?? fallback;
    const builtIn = run?.isBuiltIn ?? (!type || type === 'general-purpose');
    return builtIn ? undefined : type;
  };
  const replyParts = (run: SubagentRun): TranscriptPart[] =>
    run.reply ? [{ kind: 'text', text: run.failed ? `The subagent failed: ${run.reply}` : run.reply }] : [];
  const subagentEntry = (run: SubagentRun, call: ToolUsePart | undefined, ts?: string, background = false): TranscriptEntry => {
    placed.add(run);
    const entry: TranscriptEntry = {
      role: 'subagent',
      // A background run's block marks its launch; its reply is shown where it arrived.
      timestamp: background ? ts ?? run.timestamp : run.repliedAt ?? run.timestamp ?? ts,
      parts: background ? [] : replyParts(run),
      subagent: {
        name: agentName(run, call),
        description: run.description ?? call?.args?.description,
        prompt: run.prompt ?? call?.args?.prompt,
        toolUseId: call?.id,
      },
    };
    if (run.agentId) {
      entry.subagent!.agentId = run.agentId;
    }
    if (background) {
      entry.subagent!.background = true;
    }
    if (run.stopped) {
      entry.subagent!.stopped = true;
    }
    return entry;
  };
  /** Background launches by agentId, so each hand-back can be labelled with the agent that sent it. */
  const launches = new Map<string, { entry?: TranscriptEntry; run?: SubagentRun; call?: ToolUsePart }>();
  /** The runs whose call waited for them and has its result, with their entries. */
  const waitedFor: { entry: TranscriptEntry; run: SubagentRun }[] = [];
  /** Agents whose hand-back reached the main session, and the deliveries already shown. */
  const handedBack = new Set<string>();
  const shownHandbacks = new HandbackDeliveries();
  const handbackEntry = (msg: AgentMessage, ts?: string): TranscriptEntry | undefined => {
    if (shownHandbacks.isRepeat(msg)) {
      return undefined;
    }
    handedBack.add(msg.from);
    const launch = msg.from ? launches.get(msg.from) : undefined;
    const run = launch?.run ?? (msg.from ? runs.find((s) => s.agentId === msg.from) : undefined);
    const subagent: NonNullable<TranscriptEntry['subagent']> = {
      name: agentName(run, launch?.call, msg.name),
      description: run?.description ?? launch?.call?.args?.description,
      handback: true,
    };
    if (launch?.call?.id) {
      subagent.toolUseId = launch.call.id;
    }
    if (run?.agentId) {
      subagent.agentId = run.agentId;
    }
    return { role: 'subagent', timestamp: ts, parts: [{ kind: 'text', text: msg.text }], subagent };
  };
  /** The line for an unfinishedNotice, each agent named as its launch names it, where the log or the run's file says. */
  const unfinishedEntry = (notice: Map<string, string | undefined>, ts?: string): TranscriptEntry => {
    const unfinished: UnfinishedAgents = { total: notice.size, agents: [] };
    for (const [id, name] of notice) {
      const launch = launches.get(id);
      const run = launch?.run ?? runs.find((s) => s.agentId === id);
      const description = (str(launch?.call?.args?.description) ?? str(run?.description) ?? name)?.replace(/\s+/g, ' ').trim();
      if (description) {
        unfinished.agents.push(run?.agentId ? { description, agentId: run.agentId } : { description });
      }
    }
    return { role: 'system', timestamp: ts, parts: [{ kind: 'text', text: unfinishedText(unfinished) }], unfinished };
  };
  /** Messages from other sessions already shown, by delivery. */
  const shownPeers = new PeerDeliveries();
  const peerEntry = (peer: PeerMessage, ts?: string): TranscriptEntry | undefined => {
    if (shownPeers.isRepeat(peer)) {
      return undefined;
    }
    return { role: 'peer', timestamp: ts, parts: [{ kind: 'text', text: peer.text, from: peer.from }] };
  };
  // tool_use parts by id, so results (logged later as user messages) can be attached to their call.
  const toolUses = new Map<string, Extract<TranscriptPart, { kind: 'tool_use' }>>();
  // Each call's input as logged, Claude's proposal, in case its result says the user changed it (see appliedInput).
  const proposals = new Map<ToolUsePart, unknown>();
  // The entry each tool call went into, for runs whose call never got a result.
  const callEntries = new Map<string, TranscriptEntry>();
  /**
   * A prompt and what answered it, with the requests made since it, to give each prompt its cost. `tail` is the last
   * entry shown for it and `fork` the reply entry a second writer's branch is filling (see `place`). `synthetic` is
   * the reply entry shown for it when that holds only records Claude Code wrote itself (`"model":"<synthetic>"`), such
   * as the "No response requested." a second writer closes the first one's open turn with.
   */
  interface Turn {
    entry: TranscriptEntry;
    usage: UsageCollector;
    start?: number;
    last?: number;
    tail: TranscriptEntry;
    fork?: TranscriptEntry;
    synthetic?: TranscriptEntry;
  }
  const turns: Turn[] = [];
  /** The turn each record belongs to. */
  const owners = new TurnOwners<Turn>();
  /**
   * The prompt or command that started each main-log record's turn, by uuid (SA-418), found through its chainParent, so
   * a compact boundary inside the turn is crossed. Undefined when something else started it. Apart from `owners`, whose
   * turns are what is shown: those run on through a notification's turn, which has no prompt.
   */
  const turnPrompts = new Map<string, string | undefined>();
  /** The main-log records with something said on the way to them, themselves included: a prompt or a reply (SA-739). */
  const talked = new Set<string>();
  const forkChain = new ForkChain();
  /** Where a fork that leaves the session just before the record does so; none with nothing before it to fork. */
  const forkAt = (r: any): TranscriptEntry['forkAt'] => {
    const at = options.sidechain || typeof r.uuid !== 'string' ? undefined : forkChain.at(r);
    return at !== undefined && talked.has(at) ? { before: r.uuid, at } : undefined;
  };
  /** Rewound-away records at or after a cut prompt: their turn is not shown, so their cost goes to no shown prompt. */
  const cutTurns = new Set<string>();
  /** The entries of prompts queued mid-turn, so a user record repeating one shows once. */
  const queuedEntries = new QueuedRepeats<TranscriptEntry>();
  /** A slash command's entry, until the next user or assistant record says whether it loaded a skill. */
  let pendingCommand: { entry: TranscriptEntry; text: string } | undefined;
  /**
   * Shows an entry for a turn: at the end when it is the latest turn, as before; otherwise right after what is already
   * shown for that turn (before the next prompt), so an answer from the other branch sits under its own question.
   */
  const place = (entry: TranscriptEntry, owner: Turn | undefined) => {
    if (!owner || owner === owners.latest) {
      entries.push(entry);
      if (owner) {
        owner.tail = entry;
      }
      return;
    }
    const at = entries.indexOf(owner.tail) + 1;
    entries.splice(at > 0 ? at : entries.length, 0, entry);
    owner.tail = entry;
  };
  const endTurns = () => {
    for (const t of turns) {
      const u = t.usage.summary();
      if (u) {
        const start = t.start;
        t.entry.turn = {
          cost: u.cost,
          requests: u.requests,
          outputTokens: u.tokens.output,
          durationMs: start !== undefined && t.last !== undefined && t.last >= start ? t.last - start : undefined,
        };
      }
    }
  };

  /**
   * An Edit or Write the user changed before allowing it shows what ran rather than Claude's proposal. A record's
   * `toolUseResult` belongs to its one tool result; one carrying several cannot say which, so none is changed.
   */
  const showWhatRan = (content: any[], useResult: unknown) => {
    const calls = content.filter((p) => p?.type === 'tool_result').map((p) => (typeof p.tool_use_id === 'string' ? toolUses.get(p.tool_use_id) : undefined));
    const call = calls.length === 1 ? calls[0] : undefined;
    const applied = call ? appliedInput(proposals.get(call), useResult) : undefined;
    // A call's proposal is needed only until its result is in.
    calls.forEach((c) => c && proposals.delete(c));
    if (call && applied) {
      call.input = truncate(JSON.stringify(applied, null, 2));
      call.args = shortArgs(applied);
      call.diff = editDiff(applied);
      call.userModified = true;
    }
  };

  /**
   * An Edit, MultiEdit or Write's change with line numbers, and where to read the file before it, from its result's
   * `toolUseResult`. As in showWhatRan, only a record with one tool result says which call that is for. The file
   * before is only pointed at (the record's line), never kept: it is the whole file, on every edit.
   */
  const keepPatch = (content: any[], r: any, line: number) => {
    const results = content.filter((p) => p?.type === 'tool_result');
    const call = results.length === 1 && typeof results[0].tool_use_id === 'string' ? toolUses.get(results[0].tool_use_id) : undefined;
    const u = r.toolUseResult;
    if (!call || !PATCH_TOOLS.has(call.name) || results[0].is_error || !u || typeof u !== 'object' || Array.isArray(u)) {
      return;
    }
    const hunks = patchHunks(u.structuredPatch);
    if (hunks) {
      const { patch, omitted } = clipPatch(hunks);
      if (patch.length) {
        call.patch = patch;
      }
      if (omitted) {
        call.patchOmitted = omitted;
      }
    }
    const at: LogRecordRef = typeof r.uuid === 'string' ? { line, uuid: r.uuid } : { line };
    if (call.name === 'Write' && u.type === 'create') {
      call.fileBefore = { created: true };
    } else if (originalFileOf(u) !== undefined) {
      call.fileBefore = at;
    }
    // Only a result as new as this shape: one without either (older Claude Code) parses as it always did.
    if (hunks || call.fileBefore) {
      call.resultRef = at;
    }
  };

  // The SessionStart hooks logged since the last prompt, by start (SA-417): the next prompt's reply opens with them.
  let startHooks: { start: string; hooks: HookRun[] } | undefined;

  // In a subagent's own log: its SubagentHandback calls, shown as its reply, whose "delivered" results are dropped.
  const handbackCalls = new Set<string>();

  // The plan approved last, until the session's mode after it is logged or the next prompt comes: Claude Code logs no
  // mode with the approval, but its next `permission-mode` record says which mode the session went on in.
  let approvedPlan: LoggedPlan | undefined;
  /** The record `until` has come: nothing from it on is shown. */
  let ended = false;

  // Byte positions in the log, counted only up to the lines that hold images, so a log without any costs nothing more.
  let bytesTo = { char: 0, byte: 0 };
  const byteAt = (char: number) => {
    bytesTo = { char, byte: bytesTo.byte + Buffer.byteLength(text.slice(bytesTo.char, char), 'utf8') };
    return bytesTo.byte;
  };

  for (const { record: r, line, start: lineStart, end: lineEnd } of numberedRecords(text)) {
    try {
      options.onRecord?.(r);
    } catch {
      // A caller's hook that throws must not stop the transcript.
    }
    index?.add(r);
    if (ended || (options.until !== undefined && r?.uuid === options.until)) {
      ended = true;
      continue;
    }
    if (!r || typeof r !== 'object' || (r.isSidechain && !options.sidechain)) {
      continue;
    }
    // A typed skill is a command whose very next user or assistant record is the skill's load.
    const command = pendingCommand;
    if (r.type === 'user' || r.type === 'assistant') {
      pendingCommand = undefined;
    }
    if (!options.sidechain && typeof r.uuid === 'string') {
      forkChain.add(r);
      const starts = startsTurn(r);
      const parent = chainParent(r);
      turnPrompts.set(r.uuid, starts === 'prompt' ? r.uuid : starts || !parent ? undefined : turnPrompts.get(parent));
      // A command by itself (`/model`) says nothing; the reply to one does.
      if ((parent && talked.has(parent)) || r.type === 'assistant' || r.isCompactSummary || (starts && chainKind(r) !== 'command')) {
        talked.add(r.uuid);
      }
    }
    const group = rewound && typeof r.uuid === 'string' ? rewound.get(r.uuid) : undefined;
    if (group) {
      const parentUuid = chainParent(r);
      const parentOwner = owners.of(parentUuid);
      if (group.visible && !group.shown) {
        group.shown = true;
        place({ role: 'system', timestamp: r.timestamp, parts: [{ kind: 'text', text: rewoundText(group.prompts) }] }, parentOwner);
      }
      // A cut that starts inside a shown prompt's turn: its requests were made for that prompt, so they count there.
      // From a cut prompt on, they belonged to a turn no longer shown.
      const kind = chainKind(r);
      if (kind === 'prompt' || kind === 'command' || (parentUuid && cutTurns.has(parentUuid))) {
        cutTurns.add(r.uuid);
      } else {
        owners.set(r, parentOwner);
        if (r.type === 'assistant' && parentOwner) {
          parentOwner.usage.add(r, false);
          parentOwner.last = parseTime(r.timestamp) ?? parentOwner.last;
        }
      }
      continue;
    }
    const owner = owners.goesOn(r);
    if (r.type === 'assistant' && owner) {
      owner.usage.add(r, false);
      owner.last = parseTime(r.timestamp) ?? owner.last;
    }

    if (r.type === 'system' && r.subtype === 'compact_boundary') {
      const kept = forkChain.kept(r);
      for (const e of entries) {
        if (e.forkAt && kept(e.forkAt.at)) {
          e.forkAt.compacted = true;
        }
      }
      place({ role: 'system', timestamp: r.timestamp, parts: [{ kind: 'text', text: 'Conversation compacted' }] }, owner);
      continue;
    }

    if (r.type === 'permission-mode') {
      if (approvedPlan && typeof r.permissionMode === 'string' && r.permissionMode !== 'plan') {
        approvedPlan.mode = r.permissionMode;
      }
      approvedPlan = undefined;
      continue;
    }

    if (r.type === 'assistant') {
      const content = r.message?.content;
      if (!Array.isArray(content)) {
        continue;
      }
      const parts: TranscriptPart[] = [];
      for (const p of content) {
        if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
          parts.push({ kind: 'text', text: p.text });
        } else if (p?.type === 'thinking' && typeof p.thinking === 'string' && p.thinking.trim()) {
          parts.push({ kind: 'thinking', text: p.thinking });
        } else if (options.sidechain && p?.type === 'tool_use' && p.name === 'SubagentHandback' && typeof p.input?.message === 'string') {
          if (typeof p.id === 'string') {
            handbackCalls.add(p.id);
          }
          if (p.input.message.trim()) {
            parts.push({ kind: 'text', text: p.input.message });
          }
        } else if (p?.type === 'tool_use') {
          const part: Extract<TranscriptPart, { kind: 'tool_use' }> = {
            kind: 'tool_use',
            id: typeof p.id === 'string' ? p.id : undefined,
            name: String(p.name ?? 'tool'),
            hint: toolHint(p.input),
            input: truncate(JSON.stringify(p.input ?? {}, null, 2)),
            args: shortArgs(p.input),
            diff: editDiff(p.input),
          };
          const ask = part.name === ASK_TOOL_NAME ? loggedAsk(p.input) : undefined;
          if (ask) {
            part.ask = ask;
          } else if (part.name === PLAN_TOOL_NAME) {
            part.plan = loggedPlan(p.input);
          }
          if (part.id) {
            toolUses.set(part.id, part);
            proposals.set(part, p.input);
          }
          parts.push(part);
        }
      }
      if (!parts.length) {
        continue;
      }
      // Claude Code writes one line per content block and one message per tool round trip;
      // merge everything Claude does between two user prompts into a single turn.
      // A subagent's reply in between starts a new one, so the conversation reads main AI, subagent, main AI.
      let target: TranscriptEntry | undefined;
      const synthetic = r.message?.model === '<synthetic>';
      if (!owner || owner === owners.latest) {
        target = entries[entries.length - 1];
        if (target?.role === 'assistant') {
          // The SessionStart hooks row placed at the prompt (SA-417) holds nothing of Claude's yet: this record is the
          // reply's first, so the reply shows its time, and a placeholder here stays removable as one of its own would.
          const hooksOnly = target.parts.every((p) => p.kind === 'hooks');
          target.parts.push(...parts);
          if (hooksOnly) {
            target.timestamp = r.timestamp;
            if (owner && synthetic) {
              owner.synthetic = target;
            }
          } else if (owner?.synthetic === target && !synthetic) {
            owner.synthetic = undefined;
          }
        } else {
          target = { role: 'assistant', timestamp: r.timestamp, parts };
          place(target, owner);
          if (owner && synthetic) {
            owner.synthetic = target;
          }
        }
      } else if (owner.fork && owner.tail === owner.fork) {
        // The other branch's reply goes on: kept in one entry, as a reply on the main line would be.
        target = owner.fork;
        target.parts.push(...parts);
      } else {
        // A reply from the other branch, never merged into what is shown for its prompt already (which may be the
        // other writer's "No response requested." or a later prompt's reply).
        target = { role: 'assistant', timestamp: r.timestamp, parts, branch: true };
        place(target, owner);
        owner.fork = target;
        // The other writer closed this turn with a reply of its own making; now that the real answer is here, that
        // placeholder is noise. Only the shown entry goes: its record stays in the log and in the turn's usage.
        if (owner.synthetic) {
          const at = entries.indexOf(owner.synthetic);
          if (at >= 0) {
            entries.splice(at, 1);
          }
          // A SessionStart hooks row that led the placeholder leads the real answer instead (SA-417).
          const hooks = owner.synthetic.parts.filter((p) => p.kind === 'hooks');
          if (hooks.length) {
            target.parts.unshift(...hooks);
          }
          owner.synthetic = undefined;
        }
      }
      if (runs.length) {
        for (const p of parts) {
          if (p.kind === 'tool_use' && p.id) {
            callEntries.set(p.id, target);
          }
        }
      }
      continue;
    }

    if (r.type === 'attachment' && !options.sidechain) {
      // A SessionStart hook's run: kept for the reply to the next prompt, whose head shows the start's hooks (SA-417).
      // Claude Code logs them as each finishes, before that prompt: first in the file for a new session, just before
      // the next prompt for a resume or a compaction. A start with no prompt after it shows nothing; a later start
      // before any prompt takes its place, as a new process's hooks are the ones its first reply follows.
      const hook = loggedStartHook(r.attachment);
      if (hook) {
        if (!startHooks || startHooks.start !== hook.start) {
          startHooks = { start: hook.start, hooks: [] };
        }
        if (hook.run) {
          startHooks.hooks.push(hook.run);
        }
        continue;
      }
    }
    if (r.type === 'attachment' || (r.type === 'user' && r.isMeta)) {
      // A subagent's reply reaching this session: shown where it arrived, between what Claude did before and after.
      const msg = parseAgentMessage(r);
      if (msg) {
        const entry = handbackEntry(msg, r.timestamp ?? r.attachment?.timestamp);
        if (entry) {
          place(entry, owner);
        }
        continue;
      }
      // A message from another session that arrived mid-turn: shown where Claude took it in, like one that arrived
      // between turns. Neither starts a turn.
      if (r.type === 'attachment') {
        const peer = parsePeerRecord(r);
        if (peer) {
          const entry = peerEntry(peer, r.timestamp ?? r.attachment?.timestamp);
          if (entry) {
            place(entry, owner);
          }
          continue;
        }
      }
      // In a subagent's own log: a message the main session passed on with SendMessage while it ran, shown where the
      // subagent took it in. Its turn goes on, as for a prompt typed mid-turn.
      const relayed = options.sidechain ? relayedMessage(r) : undefined;
      if (relayed) {
        place({ role: 'user', timestamp: r.timestamp ?? r.attachment?.timestamp, parts: [{ kind: 'text', text: relayed }], relayed: true }, owner);
        continue;
      }
      // A prompt typed mid-turn: shown where Claude took it in. The running turn goes on, so its cost stays with
      // the prompt that started it.
      const queued = queuedPrompt(r);
      if (queued) {
        const parts: TranscriptPart[] = [{ kind: 'text', text: queued.text }];
        // Its images, as for a typed prompt's: a placeholder, and where they are so the transcript can draw them.
        if (queued.images && queued.text !== imagesLabel(queued.images) && !marksImages(queued.text)) {
          parts.push({ kind: 'text', text: imagesLabel(queued.images) });
        }
        const entry: TranscriptEntry = { role: 'user', timestamp: r.timestamp ?? r.attachment?.timestamp, parts, queued: true };
        const point = forkAt(r);
        if (point) {
          entry.forkAt = point;
        }
        const source = r.attachment?.source_uuid;
        if (!options.sidechain && !r.isSidechain && typeof source === 'string' && source) {
          entry.seen = source;
          // Claude Code rewinds to it by this id, cutting at the attachment (SA-408); it has no file checkpoint. The
          // prompt that started the turn has one (SA-418).
          entry.uuid = source;
          entry.midTurn = true;
          const start = turnPrompts.get(r.uuid);
          if (start) {
            entry.turnPrompt = start;
          }
        }
        if (queued.context) {
          entry.context = queued.context;
        }
        if (queued.images) {
          const where = () => {
            const offset = byteAt(lineStart);
            return { offset, length: byteAt(lineEnd) - offset };
          };
          let at: { offset: number; length: number } | undefined;
          const images = loggedImages(r.attachment.prompt, line, () => (at ??= where()), r.uuid);
          if (images.length) {
            entry.images = images;
          }
        }
        place(entry, owner);
        queuedEntries.add(queued.text, entry);
        continue;
      }
    }
    if (r.type !== 'user') {
      continue;
    }
    if (r.isMeta && !(options.sidechain && isCoordinatorMessage(r))) {
      if (command && isTypedSkillLoad(r)) {
        command.entry.typedSkill = commandSkillName(command.text);
        continue;
      }
      const peer = parsePeerRecord(r);
      const entry = peer ? peerEntry(peer, r.timestamp) : undefined;
      if (entry) {
        place(entry, owner);
      }
      continue;
    }
    const content = r.message?.content;
    if (Array.isArray(content) && content.some((p) => p?.type === 'tool_result')) {
      const orphans: TranscriptPart[] = [];
      const answered: TranscriptEntry[] = [];
      // The record's permissionDecision is one for the record, so it speaks for a lone result only.
      const loneResult = content.filter((p) => p?.type === 'tool_result').length === 1;
      for (const p of content) {
        if (p?.type !== 'tool_result' || handbackCalls.has(p.tool_use_id)) {
          continue;
        }
        const full = stringifyToolContent(p.content);
        const result = { text: truncate(full), isError: !!p.is_error };
        const call = typeof p.tool_use_id === 'string' ? toolUses.get(p.tool_use_id) : undefined;
        if (call) {
          // A question Claude asked has its own outcome (answered or skipped), drawn as its card, so only a hook declines it.
          call.result = declinedResult(result, full, r, loneResult, !call.ask);
          if (call.ask) {
            // As in showWhatRan, the record's toolUseResult speaks for a lone result only.
            const lone = content.filter((x) => x?.type === 'tool_result').length === 1;
            answerLoggedAsk(call.ask, full, result.isError, lone ? r.toolUseResult : undefined, proposals.get(call));
          } else if (call.plan) {
            settleLoggedPlan(call.plan, call.result, loneResult ? r.toolUseResult : undefined);
            approvedPlan = call.plan.outcome === 'approved' ? call.plan : undefined;
          }
        } else {
          orphans.push({ kind: 'tool_result', ...result });
        }
        // A subagent's run goes where its call returned: when it finished, or when it was launched in the background.
        const spawned = !call || isAgentTool(call.name) ? str(r.toolUseResult?.agentId) ?? AGENT_ID.exec(full)?.[1] : undefined;
        const background = !!spawned && isAsyncLaunch(r, full);
        const run = runs.length ? runFor(p.tool_use_id, spawned) : undefined;
        // A background launch whose log is missing still gets its block, from what the call says.
        const entry = run || (background && call) ? subagentEntry(run ?? {}, call, r.timestamp, background) : undefined;
        if (entry) {
          // A foreground run stopped mid-way (its own Stop or the turn's): its call's result is Claude Code's stop text.
          if (!background && isInterruptedText(full)) {
            entry.subagent!.stopped = true;
            entry.parts = [];
          }
          answered.push(entry);
          if (run && !background) {
            waitedFor.push({ entry, run });
          }
        }
        if (background) {
          // Kept even when the run's log is missing, so its hand-back can still be labelled from the call.
          launches.set(spawned!, { entry, run, call });
        }
      }
      if (orphans.length) {
        place({ role: 'tool', timestamp: r.timestamp, parts: orphans }, owner);
      }
      answered.forEach((e) => place(e, owner));
      showWhatRan(content, r.toolUseResult);
      keepPatch(content, r, line);
      continue;
    }

    if (r.isCompactSummary) {
      continue;
    }
    // Background agents that hadn't finished when Claude Code was started again: a line of its own, not a prompt.
    const notice = options.sidechain ? undefined : unfinishedNotice(r);
    if (notice) {
      place(unfinishedEntry(notice, r.timestamp), owner);
      continue;
    }
    const c = classifyUserContent(content);
    if (c.kind === 'noise') {
      continue;
    }
    // The mode logged after a later prompt or command may be one the user picked since, not the plan's.
    approvedPlan = undefined;
    // A prompt already shown where it was queued mid-turn is not shown again, but it still starts the turn it opens.
    const repeated = queuedEntries.next(c.kind === 'prompt' ? c.text : undefined);
    const parts: TranscriptPart[] = [{ kind: 'text', text: c.text }];
    // The images are not drawn: a placeholder says they were there, unless the text already says so.
    if (c.kind === 'prompt' && c.images && c.text !== imagesLabel(c.images) && !marksImages(c.text)) {
      parts.push({ kind: 'text', text: imagesLabel(c.images) });
    }
    const entry: TranscriptEntry = repeated ?? { role: 'user', timestamp: r.timestamp, parts };
    // The record's own id, in the main log: what Rewind names for a prompt, and what Claude Code has seen last.
    const own = typeof r.uuid === 'string' && r.uuid && !r.isSidechain && !r.isMeta && !options.sidechain ? r.uuid : undefined;
    if (own) {
      entry.seen = own;
      if (c.kind === 'prompt') {
        // A prompt queued mid-turn and repeated here starts its own turn, so it can be rewound to like a typed one.
        entry.uuid = own;
        delete entry.midTurn;
        delete entry.turnPrompt;
        // A fork leaves the session where the prompt was first taken in: that record is before this one.
        const point = entry.forkAt ?? forkAt(r);
        if (point) {
          entry.forkAt = point;
        }
      }
    }
    if (!repeated) {
      if (c.kind === 'prompt' && c.context) {
        entry.context = c.context;
      }
      entries.push(entry);
      if (c.kind === 'command') {
        pendingCommand = { entry, text: c.text };
      }
    }
    // Where the images are, so the transcript can draw them when they come into view.
    let at: { offset: number; length: number } | undefined;
    const where = () => {
      if (!at) {
        const offset = byteAt(lineStart);
        at = { offset, length: byteAt(lineEnd) - offset };
      }
      return at;
    };
    const images = c.kind === 'prompt' && c.images ? loggedImages(content, line, where, r.uuid) : [];
    if (images.length && !entry.images) {
      entry.images = images;
    }
    const turn: Turn = { entry, usage: new UsageCollector(), start: parseTime(r.timestamp), tail: entries[entries.length - 1] ?? entry };
    turns.push(turn);
    owners.start(r, turn);
    // The hooks of the start before this prompt open its reply, before Claude's first word is logged, so the row is
    // there as soon as the prompt is: the reply's records are merged into this entry as they come.
    if (startHooks?.hooks.length) {
      place({ role: 'assistant', timestamp: r.timestamp, parts: [{ kind: 'hooks', hooks: startHooks.hooks }] }, turn);
    }
    startHooks = undefined;
  }
  endTurns();
  // A call whose result was never logged (interrupted): its run goes right after the call.
  for (const [id, entry] of callEntries) {
    const run = runFor(id, undefined);
    if (run) {
      let at = entries.indexOf(entry) + 1;
      // Past the other runs started from the same turn, but not past a reply that arrived later.
      while (entries[at]?.role === 'subagent' && !entries[at].subagent?.handback) {
        at++;
      }
      entries.splice(at, 0, subagentEntry(run, toolUses.get(id)));
    }
  }
  // A run that the session's log says ended, though its own log and meta file don't (see subagentRun): its last words.
  const completed = options.completed?.();
  const settled = (run: SubagentRun): SubagentRun => {
    if (!run.unfinished || !run.lastText || !run.agentId || !completed?.has(run.agentId)) {
      return run;
    }
    const [active, at] = [parseTime(run.activeAt), completed.get(run.agentId)];
    return active === undefined || at === undefined || active <= at ? { ...run, reply: run.lastText } : run;
  };
  for (const { entry, run } of waitedFor) {
    if (!entry.subagent!.stopped) {
      entry.parts = replyParts(settled(run));
    }
  }
  // A background run whose reply never reached this session (it ended first): show the reply from its log at the launch,
  // or that it has none. Not in a fork that starts before the reply came (`until`).
  for (const [agentId, { entry, run: read }] of launches) {
    if (ended || !entry || !read || handedBack.has(agentId)) {
      continue;
    }
    const run = settled(read);
    if (run.reply) {
      entry.parts = replyParts(run);
      entry.timestamp = run.repliedAt ?? run.timestamp ?? entry.timestamp;
    } else if (run.unfinished) {
      entry.subagent!.unfinished = true;
    }
  }
  return entries;
}

/** Best-effort decode of a project folder name ("C--Users-me-repo") back to a path, for sessions without a cwd. */
export function decodeProjectDir(name: string): string {
  const win = /^([A-Za-z])--(.*)$/.exec(name);
  if (win) {
    return `${win[1]}:\\${win[2].replace(/-/g, '\\')}`;
  }
  return name.replace(/-/g, '/');
}
