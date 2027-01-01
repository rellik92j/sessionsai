// The in-view chat with a Claude Code session: one long-lived `claude -p --resume <id>` process in stream-json mode,
// owned by the transcript tab. See docs/dev/claude-stream-json.md for the protocol this follows.
// No VS Code imports here, so it can be unit-tested with plain Node.

import * as path from 'path';
import { commandPathFolders } from './programs';
import { ASK_SKIP_MESSAGE, DENY_MESSAGE, denyNoteMessage, ENDED_DENY_MESSAGE, MAX_DENY_NOTE_CHARS, ownDenyMessage, PLAN_DENY_MESSAGE, RESTART_DENY_MESSAGE, STOP_DENY_MESSAGE, USER_DENY_MESSAGE } from './denyMessages';
import { onText } from './childOutput';
import type { BackgroundTask } from './copilotBackground';
import type { SessionApproval } from './copilotRuntime';
import { KEPT_MESSAGE, type EditedAnswer, type FileProposal } from './proposedEdit';
import { hookRun, hookText, type HookRun, isSessionStart } from './loggedHooks';
import { type SessionInfo, startsTurn, toolHint } from './sessionParser';
import { splitIdeContext } from './editorContext';
import { BACK_IN_BOX, FORK_SAME_ID, FORK_UNSURE, forkExists, forkFailed, forkResumeFailed, type ForkSource, forkStillStarting, sentence, sessionIdInUse } from './forkStart';
import { processAlive } from './copilotRename';
import { CommandDetail, commandsFromInit, detailsFromInitialize, initializeLine, mcpDetailsFromCommandsChanged, ReportedCommands, withDetails } from './slashCommands';
import { accountFromInitialize, accountFromInitKeySource, BillingInfo, billingFrom, LoginAccount, noApiKeyInUse } from './loginBilling';
import { limitsFromRateLimitEvent, limitsFromUsageReply, UsageLimits, usageRequestLine } from './usageLimits';
import { agentVaultStatus } from './vaultServer';

/**
 * The permission modes the chat's picker offers. `ask` and `deny` both run Claude Code in its `default` mode and differ
 * only in how the chat answers a permission request: `ask` shows a card to allow or deny it, `deny` declines it at once
 * with a neutral message. The others are passed through as --permission-mode (doc section 7), and whatever they still
 * leave to ask shows a card too.
 */
export const PERMISSION_MODES = ['ask', 'acceptEdits', 'plan', 'auto', 'deny'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** The modes as Claude Code names them, from the one that lets the least run unasked to the one that lets the most. */
const CLI_STRICTEST_FIRST = ['plan', 'default', 'acceptEdits', 'auto'];
/** `dontAsk`, which the picker has no entry for, counts as Ask me: it lets no more run. */
const strictnessOf = (mode: string): number => CLI_STRICTEST_FIRST.indexOf(mode === 'dontAsk' ? 'default' : mode);
/** Whether CLI mode `a` lets less run unasked than `b`. A mode not known here is not stricter than any. */
export const stricterMode = (a: string, b: string): boolean => strictnessOf(a) >= 0 && strictnessOf(a) < strictnessOf(b);

export const isPermissionMode = (v: unknown): v is PermissionMode => typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v);

/** The --permission-mode Claude Code runs in for a mode of the picker. */
export const cliPermissionMode = (mode: PermissionMode): string => (mode === 'ask' || mode === 'deny' ? 'default' : mode);

/** The picker's mode for Claude Code's own default mode (`default`), and for a mode the picker has no entry for. */
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'ask';

/**
 * The `claudeSessions.chatPermissionMode` value that leaves the mode to Claude Code's own settings (SA-86): the chat
 * starts with no --permission-mode, so `permissions.defaultMode` in the managed, project-local, project or user
 * settings decides, by Claude Code's own precedence. The setting's default.
 */
export const FOLLOW_CLAUDE_CODE = 'claudeCode';

/** What the `claudeSessions.chatPermissionMode` setting can name: one of the picker's modes, or FOLLOW_CLAUDE_CODE. */
export type StartingMode = PermissionMode | typeof FOLLOW_CLAUDE_CODE;

/**
 * The mode a new Chat here chat with a Claude Code session starts in, from the `claudeSessions.chatPermissionMode`
 * setting: one of the picker's modes, passed as --permission-mode, or FOLLOW_CLAUDE_CODE (no flag) for that value and
 * for a missing or unknown one.
 */
export const startingPermissionMode = (setting: unknown): StartingMode => (isPermissionMode(setting) ? setting : FOLLOW_CLAUDE_CODE);

/** The parts of VS Code's `inspect()` of a setting that say where the user set it. */
export interface InspectedSetting {
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
}

/**
 * The value a user set for a setting, from VS Code's `inspect()`: the folder's, else the workspace's, else the user's
 * settings. Never the default VS Code has registered for it, which `get` falls back to. After an update applied with
 * Restart Extensions rather than a window reload, VS Code keeps the replaced version's default until the window reloads
 * (checked against 1.148): `claudeSessions.chatPermissionMode` read with `get` gave 0.5.100's `ask` under 0.5.101, whose
 * default is `claudeCode`, so every chat started in Ask me (SA-207). Unset, startingPermissionMode gives the default.
 */
export const userSetValue = (inspected: InspectedSetting | undefined): unknown =>
  inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue;

/** The --permission-mode a command line asks for: the last one given, as the CLI takes the last of a repeated option. */
export function argPermissionMode(args: readonly string[]): string | undefined {
  const i = args.lastIndexOf('--permission-mode');
  return i >= 0 ? args[i + 1] : undefined;
}

/** Each mode's name in the permission picker. The notices that name a mode use these, so they say what it shows. */
export const MODE_NAMES: Record<PermissionMode, string> = {
  ask: 'Ask me',
  acceptEdits: 'Accept edits',
  plan: 'Plan',
  auto: 'Auto',
  deny: 'Decline prompts',
};

/**
 * A Claude Code --permission-mode (as a log or a process reports it) named as the picker names it, `current` telling
 * Ask me from Decline prompts (both run as `default`). One the picker has no entry for keeps its CLI name.
 */
export function cliModeName(cli: string, current: PermissionMode = DEFAULT_PERMISSION_MODE): string {
  const m = pickerMode(cli, current);
  return m ? MODE_NAMES[m] : cli;
}

/**
 * What the chat says when a process's first `init` reports another mode than the one it was started with: Claude Code
 * did not take the mode (`auto` where this version or the account does not offer it, say) and runs in `reported`.
 * Both are --permission-mode values, named as the picker names them (`current` is the picker's mode, which tells
 * Ask me from Decline prompts); one the picker has no entry for keeps its CLI name. `followed` is whether the picker
 * now shows the reported mode.
 */
export function modeFallbackNotice(asked: string, reported: string, followed: boolean, current: PermissionMode = DEFAULT_PERMISSION_MODE): string {
  const name = (cli: string) => {
    const m = pickerMode(cli, current);
    return m ? MODE_NAMES[m] : cli;
  };
  return (
    `Claude Code started in the "${name(reported)}" mode, not the "${name(asked)}" mode this chat asked for: ` +
    `${name(asked)} may not be available to this Claude Code version or account.` +
    (followed ? ' The permission picker now shows the mode it runs in.' : '')
  );
}

/**
 * What the chat says when a process started with no --permission-mode (following Claude Code's settings, SA-86) reports
 * another mode in its first `init` than the one the settings files read gave (`read`): Claude Code did not take that
 * mode, or a setting the chat does not read chose another. The picker shows `reported` from then on (SA-207). Both are
 * --permission-mode values, named as the picker names them; one the picker has no entry for keeps its CLI name.
 */
export function settingsFallbackNotice(read: string, reported: string): string {
  const name = (cli: string) => {
    const m = pickerMode(cli, DEFAULT_PERMISSION_MODE);
    return m ? MODE_NAMES[m] : cli;
  };
  const why =
    read === 'default'
      ? 'a setting this chat does not read chose it'
      : `${name(read)} may not be available to this Claude Code version or account, or a setting this chat does not read chose another mode`;
  return (
    `Claude Code started in the "${name(reported)}" mode, not the "${name(read)}" mode its settings files give: ${why}. ` +
    'The permission picker now shows the mode it runs in.'
  );
}

// The deny messages live in denyMessages.ts, which the log parser reads too (SA-229).
export {
  ASK_SKIP_MESSAGE,
  DENY_MESSAGE,
  denyNoteMessage,
  ENDED_DENY_MESSAGE,
  MAX_DENY_NOTE_CHARS,
  PLAN_DENY_MESSAGE,
  PLAN_DENY_NOTE_PREFIX,
  RESTART_DENY_MESSAGE,
  STOP_DENY_MESSAGE,
  USER_DENY_MESSAGE,
  USER_DENY_NOTE_PREFIX,
} from './denyMessages';

// ---------- Claude's questions (AskUserQuestion, doc section 14) ----------

/** The tool Claude asks the user questions with. Its request is answered with the answers, not a plain allow. */
export const ASK_TOOL = 'AskUserQuestion';

/** The longest answer typed under "Other" that the chat sends. */
export const MAX_ANSWER_CHARS = 2000;

/** The answer Claude Code itself stores for a question the user skipped; it refuses the label on an option (section 14). */
const SKIPPED_ANSWER = '[No preference]';

/** What a question card sends back in `updatedInput`, and the questions left out of it on purpose. */
export interface QuestionReply {
  /** By question text; a skipped question's is SKIPPED_ANSWER. */
  answers: Record<string, string>;
  /** Marks each skipped question, so Claude is told it was skipped rather than answered. Absent when none was. */
  annotations?: Record<string, { unanswered: 'skipped' }>;
  /** The skipped questions' texts. */
  skipped: string[];
}

/** One question of an AskUserQuestion call, or of a Copilot CLI form (copilotQuestions.ts), as its card shows it. */
export interface AskQuestion {
  /** The question's text: Claude Code keys the answer by it. */
  question: string;
  /** What its answer is kept under on the card, where the text may be another question's too (a form's). */
  id?: string;
  /** A short label Claude gives the question ("Colour"). */
  header?: string;
  options: { label: string; description?: string }[];
  /** More than one option may be picked; the answer is the labels joined with ", ". */
  multiSelect: boolean;
  /** A line of help under the question. */
  help?: string;
  /** `only`: a text box and no options. `none`: options and no Other. Unset: options and Other. */
  text?: 'only' | 'none';
  /** What is picked and typed when the card is first shown. */
  preset?: { options: number[]; other?: string };
}

/** What a question's answer is kept under in a card's `answers` and `skipped`. */
export const askId = (q: AskQuestion): string => q.id ?? q.question;

/** What the page sent for one question, checked: the options picked, in order, and the text typed. */
export interface AskPick {
  options: number[];
  other: string;
  skipped: boolean;
}

/**
 * One entry of the page's picks, `{ options: number[], other?: string, skipped?: true }`: checked, never trusted.
 * Undefined unless it answers `q` or marks it skipped: a single-choice question exactly one answer, an option index that
 * exists, text of at most MAX_ANSWER_CHARS where the question takes any, and nothing picked on a skipped one.
 */
export function askPick(q: AskQuestion, raw: unknown): AskPick | undefined {
  const pick = obj(raw);
  const indexes = Array.isArray(pick?.options) ? pick.options : [];
  if (!indexes.every((n) => Number.isInteger(n) && n >= 0 && n < q.options.length) || new Set(indexes).size !== indexes.length) {
    return undefined;
  }
  const other = typeof pick?.other === 'string' ? pick.other.trim() : '';
  if (other.length > MAX_ANSWER_CHARS || (other && q.text === 'none')) {
    return undefined;
  }
  const count = indexes.length + (other ? 1 : 0);
  const skipped = pick?.skipped === true;
  if (skipped ? count : !count || (!q.multiSelect && count !== 1)) {
    return undefined;
  }
  return { options: (indexes as number[]).slice().sort((a, b) => a - b), other, skipped };
}

/**
 * The questions of an AskUserQuestion request's input, or undefined when it has none the card can show. A question
 * without text or options is left out; an option without a label is too.
 */
export function askQuestions(input: unknown): AskQuestion[] | undefined {
  const list = obj(input)?.questions;
  const out: AskQuestion[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const q = obj(raw);
    const question = str(q?.question)?.trim();
    const options = (Array.isArray(q?.options) ? q.options : [])
      .map((o) => obj(o))
      .filter((o): o is Record<string, unknown> => !!str(o?.label)?.trim())
      .map((o) => (str(o.description)?.trim() ? { label: str(o.label) as string, description: str(o.description) as string } : { label: str(o.label) as string }));
    if (!q || !question || !options.length) {
      continue;
    }
    const header = str(q.header)?.trim();
    out.push({ question: str(q.question) as string, ...(header ? { header } : {}), options, multiSelect: q.multiSelect === true });
  }
  return out.length ? out : undefined;
}

/**
 * The answers to send for the page's picks, one per question in order, keyed by the question's text as Claude Code
 * expects (`updatedInput.answers`, doc section 14): the option's label, the labels joined with ", " for a multi-select
 * question, and the text typed under "Other" in place of (or, multi-select, after) them. Undefined unless every question
 * has an answer or is marked skipped (askPick). Undefined too when all are skipped: that is a declined call
 * (ASK_SKIP_MESSAGE), not an answered one.
 */
export function questionAnswers(questions: readonly AskQuestion[], picks: unknown): QuestionReply | undefined {
  if (!Array.isArray(picks) || picks.length !== questions.length) {
    return undefined;
  }
  const answers: Record<string, string> = {};
  const skipped: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const pick = askPick(q, picks[i]);
    if (!pick) {
      return undefined;
    }
    if (pick.skipped) {
      skipped.push(q.question);
      answers[q.question] = SKIPPED_ANSWER;
      continue;
    }
    answers[q.question] = [...pick.options.map((n) => q.options[n].label), ...(pick.other ? [pick.other] : [])].join(', ');
  }
  if (skipped.length === questions.length) {
    return undefined;
  }
  return {
    answers,
    ...(skipped.length ? { annotations: Object.fromEntries(skipped.map((q) => [q, { unanswered: 'skipped' as const }])) } : {}),
    skipped,
  };
}

// ---------- the model (doc section 16) ----------

// The picker's models live in modelNames.ts, which imports nothing; they are still reachable from here.
export { CHAT_MODELS } from './modelNames';

/**
 * Whether `v` can be passed as a model: an alias or a full name (`claude-opus-5-5`, `claude-opus-5-5[1m]`, a provider's
 * `us.anthropic.…:0`). The chat passes it as an argument with no shell, but a value from the page is checked anyway, and
 * one that starts with `-` would read as a flag.
 */
export const isChatModel = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/.test(v);

/** Switches the running process to `model` from its next turn (doc section 16); the reply names the model it resolved. */
export function setModelLine(requestId: string, model: string): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'set_model', model } }) + '\n';
}

// ---------- the effort (doc section 16a) ----------

/**
 * The effort levels Claude Code's `--effort` takes, as the chat's effort picker and the New Claude Code Session… and
 * Continue pickers offer them (Copilot CLI's `--reasoning-effort` is offered the same). No level is Default: no flag,
 * so Claude Code's own setting decides.
 */
export const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Whether `v` is one of EFFORTS, and so safe to pass as `--effort`. */
export const isChatEffort = (v: unknown): v is string => typeof v === 'string' && EFFORTS.includes(v);

/**
 * Sets the running process's effort to a level from its next turn (doc section 16a): the flag-settings layer's
 * `effortLevel`. There is no form for Default: `null` puts Claude Code on the model's own default, not on the level its
 * settings give, so Default restarts the process with no `--effort` instead (ClaudeChat.setEffort).
 */
export function setEffortLine(requestId: string, effort: string): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'apply_flag_settings', settings: { effortLevel: effort } } }) + '\n';
}

/** The flag that asks for hook events (doc section 17). Claude Code has it from 2.1.89; every other chat flag is older. */
export const HOOK_EVENTS_FLAG = '--include-hook-events';

/**
 * The executables that refused HOOK_EVENTS_FLAG, for this window's life: their chats start without it, so they run as
 * before, with no hook notices. An older CLI exits 1 at once with `error: unknown option '--include-hook-events'`
 * (its option parser takes no unknown option), before it reads stdin; the chat then starts it again without the flag
 * and sends the same message (ClaudeChat's onExit). Keyed by the resolved path, so updating Claude Code to one that
 * has it takes a window reload, and a second install on another path is asked on its own.
 */
const noHookEvents = new Set<string>();

/** Whether a chat process's stderr says it does not know HOOK_EVENTS_FLAG. */
export function hookEventsRefused(stderr: readonly string[]): boolean {
  return stderr.some((l) => /unknown option\b.*--include-hook-events/i.test(l));
}

/** Tests only: forgets which executables refused HOOK_EVENTS_FLAG. */
export function resetHookEventsSupport(): void {
  noHookEvents.clear();
}

/**
 * The command line of the chat process (doc section 9). With no `sessionId` it is a new session's (doc section 15): the
 * same flags with `--resume` left out, so the first message starts the session and its `init` names it. `model`, when
 * the user picked one, is passed as `--model` for both, so it applies from the first turn (doc section 16). `agent` is
 * passed as `--agent` for a new session only: Claude Code ignores it alongside `--resume` (see claudeResumeArgs), and
 * the session keeps the agent it started as. In print mode an agent Claude Code doesn't know is ignored, not refused.
 * `hookEvents` false leaves out `--include-hook-events`, for a CLI older than 2.1.89 that refuses it (hookEventsRefused).
 * `effort`, when the user picked one, is passed as `--effort` for both, as `model` is: a resumed process does not keep
 * the level an earlier one ran at (doc section 16a). No `mode` leaves out --permission-mode, so Claude Code's own
 * settings decide it (FOLLOW_CLAUDE_CODE).
 * `name` (a continued session's "Continued: <title>") is passed as `--name` for a new session only, as `agent` is:
 * Claude Code honours it in print mode, writing it to the log as the session's custom title, and a later `--resume`
 * without it keeps that title (docs/dev/claude-stream-json.md section 15a).
 * `fork` (with no `sessionId`) makes the session a fork: the original is resumed with `--fork-session` into the new id,
 * under `name`, up to the record `at` when there is one (docs/dev/claude-fork.md section 9). It keeps the original's agent.
 */
export function chatArgs(
  sessionId: string | undefined,
  mode: PermissionMode | undefined,
  model?: string,
  agent?: string,
  hookEvents = true,
  effort?: string,
  name?: string,
  fork?: { original: string; id: string; at?: string },
): string[] {
  const resumed = sessionId ?? fork?.original;
  return [
    '-p',
    ...(resumed === undefined ? [] : ['--resume', resumed]),
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--verbose',
    // Echoes each user line back with the uuid it got in the log, so the pending bubble can give way to the logged one.
    '--replay-user-messages',
    // Hook runs come as system/hook_started and hook_response events, so a blocking hook can say why (doc section 17).
    ...(hookEvents ? [HOOK_EVENTS_FLAG] : []),
    '--permission-prompt-tool',
    'stdio',
    ...(mode ? ['--permission-mode', cliPermissionMode(mode)] : []),
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
    ...(agent && resumed === undefined ? ['--agent', agent] : []),
    ...(fork && sessionId === undefined ? ['--fork-session', '--session-id', fork.id] : []),
    ...(name && sessionId === undefined ? ['--name', name] : []),
    ...(fork?.at && sessionId === undefined ? ['--resume-session-at', fork.at] : []),
  ];
}

/**
 * What is wrong with a session id that cannot go on a command line, for either tool, or undefined when it can: what the
 * id has, and the rule it breaks. `cli`: the tool that would read it, as the message names it. The two checks that use
 * it (unsafeClaudeSessionId, unsafeCopilotSessionId) say where the id comes from.
 */
export function unsafeSessionIdReason(sessionId: string, cli: string): { has: string; rule: string } | undefined {
  if (!/^[\w.-]+$/.test(sessionId)) {
    return { has: 'has characters a shell could run as a command', rule: 'Only letters, digits, "_", "-" and "." are allowed.' };
  }
  return sessionId.startsWith('-') ? { has: `starts with "-", which ${cli} would read as an option`, rule: 'An id cannot start with "-".' } : undefined;
}

/**
 * Why a Claude Code session id cannot go on a command line, or undefined when it can. The id is the log's file name
 * under projects/<folder>/, and Resume types `<claudeCommand> --resume <id>` into the terminal's shell (Copy Resume
 * Command puts the same line on the clipboard). A log named `x&calc.jsonl` would run calc, so anything beyond letters,
 * digits, `_`, `-` and `.` is refused before anything starts, the same rule as unsafeCopilotSessionId. So is an id that
 * starts with `-`, with or without a shell (Chat here has none): `--resume` takes an optional value, so Claude Code
 * 2.1.357 reads `--resume --version` as two options (SA-587). Claude Code names its logs with UUIDs, so a real id
 * always passes.
 */
export function unsafeClaudeSessionId(sessionId: string): string | undefined {
  const why = unsafeSessionIdReason(sessionId, 'Claude Code');
  return (
    why &&
    `This Claude Code session's id, ${JSON.stringify(sessionId)}, ${why.has}, ` +
      `so it is not put on a command line and Claude Code is not started. ${why.rule} The id is the name of the ` +
      `session's log file under Claude Code's projects folder, which Claude Code names with a UUID, so something else ` +
      `made or renamed it.`
  );
}

/** An image sent with a message (doc section 12): its media type and its bytes, base64-encoded. */
export interface ChatImage {
  mediaType: string;
  data: string;
}

/** A message for the chat: its text and the images that go with it. */
export interface ChatMessage {
  text: string;
  images?: ChatImage[];
  /**
   * Text SessionsAI composed rather than the user typed (a message relayed to a subagent): sent with `client_composed`,
   * so Claude Code delivers it as written, with no slash command or `@path` mention expanded (userLine).
   */
  composed?: true;
  /**
   * A message passed on to a running subagent (sendToSubagent): the subagent's id and the text the user typed for it.
   * Taken back unsent, it goes back to the run's own view (onRelayUnsent), never into the main message box.
   */
  relay?: { agentId: string; text: string };
  /**
   * The editor context that goes with it (SA-345): Claude Code's `<ide_selection>` / `<ide_opened_file>` text blocks,
   * written after the text (userLine), and the chip that names them on its bubble. Taken back unsent, it is dropped:
   * the message box shows the editor as it is then.
   */
  context?: string[];
  contextLabel?: string;
}

/** The editor context a message is sent with: its text blocks, and its chip's label. */
export interface SentContext {
  blocks: string[];
  label: string;
}

/**
 * Why a relayed message was taken back unsent: Stop, Edit or Remove on its queued bubble, the chat ended, its process
 * exited before taking it, or the process could not start.
 */
export type RelayUnsentWhy = 'stop' | 'edit' | 'remove' | 'end' | 'exit' | 'start';

/** A relayed message taken back unsent: for the run's view, which shows it was not sent and gives its text back. */
export interface RelayUnsent {
  agentId: string;
  text: string;
  why: RelayUnsentWhy;
}

/** The image types the API takes; the message box refuses any other. */
export const CHAT_IMAGE_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
/** The largest image the message box takes, in bytes. Claude Code scales a large one down itself (doc section 12). */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** The most images one message takes. */
export const MAX_IMAGES = 8;
/** The most image bytes one message takes, all its images together. */
export const MAX_MESSAGE_IMAGE_BYTES = 25 * 1024 * 1024;

/**
 * Base64 characters with at most two `=` of padding at the end. With a length that is a multiple of 4 (checked too),
 * that is base64 as FileReader writes it. A flat character class, since a grouped pattern overflows the regex
 * engine's stack on a 10 MB image.
 */
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The decoded size of base64 `data`, in bytes. */
export function base64Bytes(data: string): number {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((data.length * 3) / 4) - pad);
}

/**
 * The images a message from the page carries, checked again here: the page checks them as they are pasted, but the
 * extension writes what it is given to Claude Code's stdin. A string is why they are refused.
 */
export function chatImages(raw: unknown): ChatImage[] | string {
  if (raw === undefined || raw === null) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return 'The images could not be read.';
  }
  if (raw.length > MAX_IMAGES) {
    return `A message can take up to ${MAX_IMAGES} images.`;
  }
  const images: ChatImage[] = [];
  let total = 0;
  for (const r of raw) {
    const o = obj(r);
    const mediaType = str(o?.mediaType);
    const data = str(o?.data);
    // Whole groups of four only: a length that is not a multiple of 4 is not base64 the CLI can decode.
    if (!mediaType || !data || data.length % 4 !== 0 || !BASE64.test(data)) {
      return 'An image could not be read.';
    }
    if (!CHAT_IMAGE_TYPES.includes(mediaType)) {
      return `${mediaType} images cannot be sent: only PNG, JPEG, GIF and WebP.`;
    }
    const bytes = base64Bytes(data);
    if (bytes > MAX_IMAGE_BYTES) {
      return `An image is larger than ${MAX_IMAGE_BYTES / 1024 / 1024} MB.`;
    }
    total += bytes;
    if (total > MAX_MESSAGE_IMAGE_BYTES) {
      return `A message's images can add up to ${MAX_MESSAGE_IMAGE_BYTES / 1024 / 1024} MB at most.`;
    }
    images.push({ mediaType, data });
  }
  return images;
}

/**
 * One user turn, as a stdin line. With images, `content` is a list of blocks: the text, then one `image` block per
 * image (doc section 12). Without, it is the plain string, as before. `composed`: SessionsAI wrote the text, not the
 * user, so the line carries `client_composed: true` and Claude Code runs no slash command and expands no `@path` in it
 * (doc section 1b). `context`: the editor context's text blocks (SA-345, doc section 22), after the text and before
 * the images, so the content is a list of blocks with them too.
 */
export function userLine(text: string, images: readonly ChatImage[] = [], composed = false, context: readonly string[] = []): string {
  const content =
    images.length || context.length
      ? [
          ...(text ? [{ type: 'text', text }] : []),
          ...context.map((c) => ({ type: 'text', text: c })),
          ...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })),
        ]
      : text;
  return JSON.stringify({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '', ...(composed ? { client_composed: true } : {}) }) + '\n';
}

/**
 * The turn that asks the main session to pass `text` on to its running background subagent `agentId` with SendMessage
 * (doc section 1b). Claude Code has no way to write to a subagent itself, so the main session relays it; the subagent
 * takes it in at its next tool round, as a message from "the coordinator". `name` is how the subagent is shown. The
 * text goes inside a tag, word for word, so a line in it cannot read as part of the instruction.
 */
export function relayPrompt(agentId: string, name: string, text: string): string {
  return (
    `Pass the message below on to the running subagent ${name} (agent ID ${agentId}) with SendMessage, to: "${agentId}", ` +
    'word for word, and do nothing else. The user typed it in that subagent\'s own view in SessionsAI.\n\n' +
    `<message-for-subagent>\n${text}\n</message-for-subagent>`
  );
}

/** Stops the running turn; the process stays up for the next one (doc section 4). */
export function interruptLine(requestId: string): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } }) + '\n';
}

/** The `get_settings` control request: which settings Claude Code uses, and which it refused. */
export const getSettingsLine = (requestId: string): string =>
  JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'get_settings' } }) + '\n';

/**
 * Stops one running task, a subagent by its agent id (the `task_id` of its `task_started`), and leaves the turn and the
 * rest running (doc section 1b). Claude Code answers success even for an id it does not know, so only a
 * `task_notification` for the id says it stopped.
 */
export function stopTaskLine(requestId: string, taskId: string): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'stop_task', task_id: taskId } }) + '\n';
}

/** How long `stopTask` waits for the task's `task_notification` before it takes the task for one not running. */
export const STOP_TASK_WAIT_MS = 5000;

/** Whether a `task_notification`'s status says the task was stopped, not that it ended by itself. */
const stoppedStatus = (status: string): boolean => status === 'stopped' || status === 'killed';

/** Why a card closed when the subagent (or the turn) that asked was stopped, as a Copilot CLI card says it. */
const ASKER_STOPPED = 'What asked for it was stopped first.';

/** How soon after Claude Code withdraws a stopped subagent's request the notification that it stopped comes, at most. */
const STOP_NOTICE_MS = 2000;

/** How a `stopTask` went: the task's notification said it stopped, or none came (it had ended, or was never there). */
export type StopTaskResult = 'stopped' | 'not-running';

/** Declines a `can_use_tool` request: the tool result is an error whose text is `message` (doc section 6). */
export function denyLine(requestId: string, message = DENY_MESSAGE): string {
  return JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message } } }) + '\n';
}

/**
 * Allows a `can_use_tool` request: the tool runs with `input`, the input it asked for (doc section 6). `grants` go along
 * as `updatedPermissions` (doc section 6a): the "Allow for this session" or "Always allow" button.
 */
export function allowLine(requestId: string, input: Record<string, unknown>, grants?: readonly (SessionGrant | LocalRuleGrant)[]): string {
  const response: Record<string, unknown> = { behavior: 'allow', updatedInput: input };
  if (grants?.length) {
    response.updatedPermissions = grants;
  }
  return JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } }) + '\n';
}

/** One rule of an `addRules` suggestion: a tool, and what of it (`git tag *`); no `ruleContent` is every call. */
export interface PermissionRule {
  toolName: string;
  ruleContent?: string;
}

/** A permission suggestion as the chat sends it back: one Claude Code honours, scoped to the running process. */
export type SessionGrant =
  | { type: 'addRules'; rules: PermissionRule[]; behavior: 'allow'; destination: 'session' }
  | { type: 'addDirectories'; directories: string[]; destination: 'session' }
  | { type: 'setMode'; mode: string; destination: 'session' };

/**
 * An allow rule Claude Code offered to keep in the project's local settings, sent back as it came: Claude Code then
 * writes it to `<cwd>/.claude/settings.local.json` itself (doc section 6a). The extension never writes that file.
 */
export interface LocalRuleGrant {
  type: 'addRules';
  rules: PermissionRule[];
  behavior: 'allow';
  destination: 'localSettings';
}

/** Where Claude Code saves a `localSettings` rule, relative to the folder the chat runs in (doc section 6a). */
export const LOCAL_SETTINGS_FILE = '.claude/settings.local.json';

/**
 * How far an Allow on a permission card reaches: this call only, the running process ("Allow for this session"), or
 * the project's settings.local.json ("Always allow").
 */
export type AllowScope = 'once' | 'session' | 'project';

/**
 * The mode to show and pass when the picker shows `shown` and Claude Code's settings give the CLI mode `now` by then: the
 * stricter of the two. One the picker has no entry for counts as Ask me (`dontAsk` lets no more run), or not at all.
 */
export function shownStartMode(shown: string, now: string): PermissionMode {
  const mode = isPermissionMode(shown) ? shown : 'ask';
  const cli = now === 'dontAsk' ? 'default' : now;
  return stricterMode(cli, cliPermissionMode(mode)) ? (pickerMode(cli, mode) ?? mode) : mode;
}

/** The CLI modes a `setMode` grant may switch to: the ones the picker can show. */
const GRANTABLE_MODES = new Set(['acceptEdits', 'default', 'auto']);

/**
 * The modes a plan card can approve the plan into, as the terminal offers them (SA-186): Auto, Accept edits, or Ask me
 * (Claude Code's `default`, what a plain approval leaves plan mode for). Each but Ask me goes as a `setMode` grant with
 * the allow, which Claude Code applies in the same process (doc section 6a).
 */
export const PLAN_APPROVE_MODES = ['auto', 'acceptEdits', 'ask'] as const;
export type PlanApproveMode = (typeof PLAN_APPROVE_MODES)[number];

export const isPlanApproveMode = (v: unknown): v is PlanApproveMode => typeof v === 'string' && (PLAN_APPROVE_MODES as readonly string[]).includes(v);

/**
 * The approve choices a plan card offers, the first one its main button: the mode the chat was in `before` it entered
 * plan mode when that is one of them (and offered), else Ask me; then the rest in the terminal's order. Auto only when
 * `autoOffered`: this chat has not seen Claude Code refuse it.
 */
export function planApproveModes(before: PermissionMode | undefined, autoOffered: boolean): PlanApproveMode[] {
  const offered = PLAN_APPROVE_MODES.filter((m) => m !== 'auto' || autoOffered);
  const first = offered.find((m) => m === before) ?? 'ask';
  return [first, ...offered.filter((m) => m !== first)];
}

/** What approving a plan into `mode` sends with the allow: a `setMode` grant, none for Ask me (doc section 6a). */
export const planModeGrants = (mode: PlanApproveMode): SessionGrant[] =>
  mode === 'ask' ? [] : [{ type: 'setMode', mode: cliPermissionMode(mode), destination: 'session' }];

/** An `addRules` allow suggestion's well-formed rules; none for anything else. */
function allowRules(s: Record<string, unknown> | undefined): PermissionRule[] {
  if (s?.type !== 'addRules' || s.behavior !== 'allow' || !Array.isArray(s.rules)) {
    return [];
  }
  return s.rules
    .map((r) => obj(r))
    .filter((r): r is Record<string, unknown> => typeof r?.toolName === 'string' && !!r.toolName)
    .map((r) => (typeof r.ruleContent === 'string' ? { toolName: r.toolName as string, ruleContent: r.ruleContent } : { toolName: r.toolName as string }));
}

/**
 * The request's `permission_suggestions` that "Always allow" sends: only allow rules Claude Code itself offered for
 * `localSettings`, the project's own untracked settings file (doc section 6a). Directories, mode switches, and rules for
 * the shared project settings or the user's settings are left out, so the button never appears for them.
 */
export function localRuleGrants(suggestions: unknown): LocalRuleGrant[] {
  const out: LocalRuleGrant[] = [];
  for (const raw of Array.isArray(suggestions) ? suggestions : []) {
    const s = obj(raw);
    const rules = s?.destination === 'localSettings' ? allowRules(s) : [];
    if (rules.length) {
      out.push({ type: 'addRules', rules, behavior: 'allow', destination: 'localSettings' });
    }
  }
  return out;
}

/**
 * The request's `permission_suggestions` that "Allow for this session" sends: allow rules, directories and a mode
 * switch, each with `destination` rewritten to `session` so nothing is written to a settings file (doc section 6a).
 * Anything else (another type, a deny rule, a mode the picker does not know, a malformed entry) is left out.
 */
export function sessionGrants(suggestions: unknown): SessionGrant[] {
  const out: SessionGrant[] = [];
  for (const raw of Array.isArray(suggestions) ? suggestions : []) {
    const s = obj(raw);
    if (s?.type === 'addRules') {
      const rules = allowRules(s);
      if (rules.length) {
        out.push({ type: 'addRules', rules, behavior: 'allow', destination: 'session' });
      }
    } else if (s?.type === 'addDirectories' && Array.isArray(s.directories)) {
      const directories = s.directories.filter((d): d is string => typeof d === 'string' && !!d);
      if (directories.length) {
        out.push({ type: 'addDirectories', directories, destination: 'session' });
      }
    } else if (s?.type === 'setMode' && typeof s.mode === 'string' && GRANTABLE_MODES.has(s.mode)) {
      out.push({ type: 'setMode', mode: s.mode, destination: 'session' });
    }
  }
  return out;
}

/**
 * The picker's mode for the CLI mode a process reports (or was switched to), keeping `current` when it already maps to
 * it ("Ask me" and decline-prompts both run as `default`). Undefined for a mode the picker has no entry for.
 */
export function pickerMode(cliMode: string, current: PermissionMode): PermissionMode | undefined {
  if (cliPermissionMode(current) === cliMode) {
    return current;
  }
  if (cliMode === 'default') {
    return 'ask';
  }
  return isPermissionMode(cliMode) && cliMode !== 'ask' && cliMode !== 'deny' ? cliMode : undefined;
}

/**
 * Turns Remote Control on or off for the running process (doc section 10). The `/remote-control` slash command is
 * refused in `-p` mode, so this control request is the only way; the reply to `enabled: true` carries the link.
 */
export function remoteControlLine(requestId: string, enabled: boolean): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'remote_control', enabled } }) + '\n';
}

/**
 * Takes the conversation back to before the prompt `uuid` (docs/dev/rewind-and-checkpoints.md section 3): that prompt
 * and everything after it leave the conversation, and the log gets a `last-prompt` record naming the cut. It has no dry
 * run. `lastSeen` is the latest prompt the user has been shown: Claude Code 2.1.337 refuses a prompt an earlier process
 * sent ("stale target") unless the request names it, and refuses ("unseen later turn") when a later prompt exists that
 * the user has not seen.
 */
export function rewindConversationLine(requestId: string, uuid: string, lastSeen?: string): string {
  const request = { subtype: 'rewind_conversation', target_message_uuid: uuid, ...(lastSeen ? { last_seen_user_message_uuid: lastSeen } : {}) };
  return JSON.stringify({ type: 'control_request', request_id: requestId, request }) + '\n';
}

/**
 * Puts the files Claude's file tools changed back to how they were just before the prompt `uuid` (section 1). With
 * `dryRun`, only says which files and how many lines, for the confirm. Needs the process started with file checkpoints
 * on (FILE_CHECKPOINT_ENV); changes made by shell commands are never undone.
 */
export function rewindFilesLine(requestId: string, uuid: string, dryRun: boolean): string {
  return JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'rewind_files', user_message_id: uuid, ...(dryRun ? { dry_run: true } : {}) } }) + '\n';
}

/** A `rewind_files` reply: whether the files can go back, and (dry run) which files and how many lines would change. */
export interface RewindFilesReply {
  canRewind: boolean;
  filesChanged: string[];
  insertions: number;
  deletions: number;
  /** Why not: Claude Code's own text ("No file checkpoint found for this message."), or the chat's. */
  error?: string;
}

/** A `rewind_conversation` reply: whether it went, the cut prompt's text for the box, and the prompts cut. */
export interface RewindConversationReply {
  rewound: boolean;
  prefillText?: string;
  removedUserMessageUuids: string[];
  error?: string;
  /** A refusal's code, as Claude Code gives it (`turn_running`, `commands_queued`, `stale_target`, …). */
  reason?: string;
}

/** A `rewind_files` reply as the chat reads it; a refusal (`subtype: "error"`) is one that cannot rewind. */
export function rewindFilesReply(c: ControlReply): RewindFilesReply {
  const r = c.response;
  const files = Array.isArray(r?.filesChanged) ? r.filesChanged.filter((f): f is string => typeof f === 'string') : [];
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  if (!c.ok || r?.canRewind !== true) {
    return { canRewind: false, filesChanged: files, insertions: 0, deletions: 0, error: (c.ok ? str(r?.error) : c.error) || 'Claude Code could not restore the files.' };
  }
  return { canRewind: true, filesChanged: files, insertions: count(r.insertions), deletions: count(r.deletions) };
}

/** A `rewind_conversation` reply as the chat reads it. */
export function rewindConversationReply(c: ControlReply): RewindConversationReply {
  const r = c.response;
  const removed = Array.isArray(r?.removedUserMessageUuids) ? r.removedUserMessageUuids.filter((u): u is string => typeof u === 'string') : [];
  if (!c.ok || r?.rewound !== true) {
    const reason = c.ok ? str(r?.reason) : undefined;
    return { rewound: false, removedUserMessageUuids: [], error: (c.ok ? str(r?.error) : c.error) || 'Claude Code could not rewind the conversation.', ...(reason ? { reason } : {}) };
  }
  return { rewound: true, prefillText: str(r.prefillText) ?? undefined, removedUserMessageUuids: removed };
}

/**
 * What `/rc` or `/remote-control` typed in the message box asks for, or undefined for any other message. Sent as a turn
 * these are refused by Claude Code in `-p` mode (doc section 10), so the chat catches them. `off` (or `stop`,
 * `disable`) turns it off; anything else, a bare command included, turns it on.
 */
export function remoteCommand(text: string): 'on' | 'off' | undefined {
  const m = /^\/(?:rc|remote-control)(?:[ \t]+(\S.*))?$/i.exec(text.trim());
  if (!m) {
    return undefined;
  }
  return /^(off|stop|disable)$/i.test((m[1] ?? '').trim()) ? 'off' : 'on';
}

/**
 * Whether the message is `/clear` (or its aliases), which Chat here does not send. As a turn Claude Code runs it in
 * the same process: it emits `conversation_reset`, starts a new session with a new id and log, and carries on there
 * (doc section 13). The tab stays on the session it shows, so it would no longer show what the chat writes.
 */
export function isClearCommand(text: string): boolean {
  return CLEAR_COMMAND.test(text.trim());
}
// Whatever follows the command. Words after it still clear (`/clear please` did); further lines were not tried, and a
// message that starts with `/clear` is far more likely meant as the command than as a message.
const CLEAR_COMMAND = /^\/(?:clear|reset|new)(?:\s[\s\S]*)?$/i;

/**
 * Whether the message is `/rewind`, which Chat here does not send. As a `-p` turn Claude Code 2.1.340 answers it only
 * with "/rewind isn't available in this environment." (a local command, no API call; doc section 21), so the chat
 * catches it and points at the Rewind button on a prompt instead (SA-330).
 */
export function isRewindCommand(text: string): boolean {
  return /^\/rewind(?:\s[\s\S]*)?$/i.test(text.trim());
}

/** Remote Control on the chat's process: off, asked for and waiting for the reply, or on with the link it gave. */
export interface RemoteState {
  state: 'off' | 'starting' | 'on';
  /** The claude.ai page for this session (`session_url`): anyone with it can drive the chat. */
  url?: string;
  /** The last `system`/`bridge_state` the process reported (`ready`, `connected`, …): status only. */
  bridge?: string;
}

/** A link from a control response, when it is an http(s) URL; anything else is not shown. */
function webUrl(v: unknown): string | undefined {
  return typeof v === 'string' && /^https?:\/\/\S+$/i.test(v) ? v : undefined;
}

/** The answer to a control request this chat does not handle, so the CLI is never left waiting on it. */
export function unsupportedLine(requestId: string, subtype: string): string {
  return JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `Unsupported request: ${subtype}` } }) + '\n';
}

/**
 * This turn's cost: the sum over models of `model_usage_since_last_result`. `total_cost_usd` is a running total for the
 * whole session (doc section 2), so it is never used. Undefined when the result carries no per-turn usage.
 */
export function turnCost(result: unknown): number | undefined {
  const usage = obj(result)?.model_usage_since_last_result;
  if (!obj(usage)) {
    return undefined;
  }
  let sum = 0;
  let any = false;
  for (const m of Object.values(usage as Record<string, unknown>)) {
    const c = obj(m)?.costUSD;
    if (typeof c === 'number' && Number.isFinite(c)) {
      sum += c;
      any = true;
    }
  }
  return any ? sum : undefined;
}

/** One API request's token counts, from the `usage` on its `assistant` events (keep-alive doc section 2). */
export interface RequestUsage {
  /** The API message id: one request may send several `assistant` events (one per content block). */
  messageId?: string;
  model?: string;
  /** Prompt tokens sent uncached. */
  input: number;
  /** Prompt tokens read from the cache. */
  cacheRead: number;
  /** Prompt tokens written to the cache, and how many of them on each TTL. */
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  output: number;
}

/**
 * The reply a stdout line belongs to, by the id its log record has too: `message_start` as the reply starts, before
 * anything of it is logged, or `assistant` with a block of it. Undefined for any other line.
 */
function replyId(line: unknown): string | undefined {
  const ev = obj(line);
  if (ev?.type === 'assistant') {
    return str(obj(ev.message)?.id) ?? str(ev.uuid);
  }
  const e = ev?.type === 'stream_event' ? obj(ev.event) : undefined;
  return e?.type === 'message_start' ? str(obj(e.message)?.id) ?? str(ev?.api_message_id) : undefined;
}

/** The usage of an `assistant` event's message, or undefined when it carries none. Missing or odd counts read as 0. */
export function requestUsage(message: unknown): RequestUsage | undefined {
  const m = obj(message);
  const u = obj(m?.usage);
  if (!u) {
    return undefined;
  }
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const split = obj(u.cache_creation);
  return {
    messageId: str(m?.id),
    model: str(m?.model),
    input: n(u.input_tokens),
    cacheRead: n(u.cache_read_input_tokens),
    cacheWrite: n(u.cache_creation_input_tokens),
    cacheWrite5m: n(split?.ephemeral_5m_input_tokens),
    cacheWrite1h: n(split?.ephemeral_1h_input_tokens),
    output: n(u.output_tokens),
  };
}

/** What a failed turn's `result` says went wrong: its `errors`, else its `result` text. */
export function resultError(result: Record<string, unknown>): string {
  const errors = Array.isArray(result.errors) ? result.errors.filter((e): e is string => typeof e === 'string' && !!e.trim()) : [];
  if (errors.length) {
    return errors.join('\n');
  }
  if (typeof result.result === 'string' && result.result.trim()) {
    return result.result.trim();
  }
  return typeof result.subtype === 'string' ? `The turn failed (${result.subtype}).` : 'The turn failed.';
}

// ---------- finding claude.exe ----------

export interface ResolveEnv {
  platform: NodeJS.Platform;
  /** The PATH variable. */
  pathEnv: string;
  home: string;
  isFile: (p: string) => boolean;
}

/** Which CLI to find, and what to say when it is not there. */
export interface ExecutableSpec {
  /** The default command, and the executable's base name: `claude`, `copilot`. */
  base: string;
  /** The tool's name in messages. */
  tool: string;
  /** The setting that names the command. */
  setting: string;
  /** Where the tool's installer puts it, when the PATH may lack it; `~` is the home folder. */
  extraDirs: string[];
  /**
   * What to do with a Windows `.cmd` or `.bat` shim: refuse it, or run it through cmd.exe, unless the caller starts what
   * it names itself (shimProgram). Only a tool whose arguments carry nothing cmd.exe could rewrite may take `shell`
   * (Copilot CLI's chat sends the message on stdin).
   */
  shims: 'refuse' | 'shell';
}

export const CLAUDE_EXECUTABLE: ExecutableSpec = {
  base: 'claude',
  tool: 'Claude Code',
  setting: 'claudeSessions.claudeCommand',
  extraDirs: ['~/.local/bin'],
  shims: 'refuse',
};

/**
 * The CLI executable for the chat, which is spawned without a shell (doc section 8): the command setting when it is a
 * path to an executable, else the base name (`.exe` on Windows) on the PATH or in the installer's folder. A `.cmd` or
 * `.bat` shim is refused rather than run through cmd.exe, which rewrites arguments and, when killed, leaves the CLI
 * running; unless the spec takes shims (`shell: true` in the result), for a CLI whose arguments are safe there. What is
 * given back is a full path: the process starts in another folder than the one this looks from.
 */
export function resolveExecutable(command: string, env: ResolveEnv, spec: ExecutableSpec): { exe: string; shell?: boolean } | { error: string } {
  const win = env.platform === 'win32';
  const cmd = command.trim() || spec.base;
  const shim = /\.(cmd|bat|ps1)$/i;
  const exeName = `${spec.base}${win ? '.exe' : ''}`;
  const where = spec.extraDirs.length ? ` (its installer puts it in ${spec.extraDirs.join(' or ')})` : '';
  const shimResult = (p: string) =>
    spec.shims === 'shell' && /\.(cmd|bat)$/i.test(p)
      ? { exe: p, shell: true }
      : { error: `Chat here runs ${spec.tool} without a shell, and ${p} is a script shim. Set ${spec.setting} to the path of ${exeName}${where}.` };
  // A name with no folder is only looked for on the PATH.
  if ((/[\\/]/.test(cmd) || (win && /^[a-z]:/i.test(cmd))) && env.isFile(cmd)) {
    const file = (win ? path.win32 : path.posix).resolve(cmd);
    return win && shim.test(file) ? shimResult(file) : { exe: file };
  }
  if (/\s/.test(cmd) || /[\\/]/.test(cmd)) {
    return {
      error: `Chat here needs the ${spec.tool} executable itself, but ${spec.setting} is "${cmd}". Set it to the path of ${exeName}, or to "${spec.base}".`,
    };
  }
  const names = win ? (/\.exe$/i.test(cmd) ? [cmd] : [`${cmd}.exe`]) : [cmd];
  const dirs = commandPathFolders(env.pathEnv, win);
  dirs.push(...spec.extraDirs.map((d) => d.replace(/^~(?=$|[\\/])/, env.home)));
  let shimFound: string | undefined;
  for (const dir of dirs) {
    for (const name of names) {
      const p = path.join(dir, name);
      if (env.isFile(p)) {
        return { exe: p };
      }
    }
    if (win && !shimFound) {
      shimFound = ['.cmd', '.bat'].map((ext) => path.join(dir, cmd + ext)).find((p) => env.isFile(p));
    }
  }
  if (shimFound) {
    return shimResult(shimFound);
  }
  const places = ['the PATH', ...spec.extraDirs].join(spec.extraDirs.length > 1 ? ', ' : ' or in ');
  return {
    error: `${spec.tool} was not found: no ${names[0]} on ${places}. Install ${spec.tool}, or set ${spec.setting} to its path.`,
  };
}

/** The Claude Code executable for the chat (see resolveExecutable); an npm `.cmd` shim is refused. */
export function resolveClaudeExecutable(command: string, env: ResolveEnv): { exe: string } | { error: string } {
  return resolveExecutable(command, env, CLAUDE_EXECUTABLE);
}

// ---------- what the chat shows while the log catches up ----------

export type LivePiece =
  /** `images`: how many images went with it. */
  | {
      kind: 'user';
      id: number;
      text: string;
      images?: number;
      /** Sent with no text: the base64 of its images, the message's own strings, which its log record is known by (claimLogged). */
      pictures?: readonly string[];
      /** The chip label of the editor context sent with it (SA-345). */
      context?: string;
      uuid?: string;
      queued?: boolean;
      /**
       * Sent with Send now while a turn ran (SA-136): written to the process at once, out of the chat's queue. Claude Code
       * takes it into the running turn at the next tool result, or runs it as a turn of its own after the `result` (doc
       * section 1). It can no longer be edited or removed. Until it has a uuid, Claude has not taken it in yet. Also set on
       * one sent the ordinary way that the log showed a running turn took in (claimLogged).
       */
      early?: boolean;
      expire?: boolean;
      /** When it went to the process (not while queued), so a log read can find its record before the replay names it. */
      sentAt?: number;
      /** Its place among the messages written to the process, set with `sentAt`: Claude Code runs them in that order. */
      order?: number;
      /**
       * The text its replay echoed, when not the text as typed: a message that starts with a skill or command is logged
       * and replayed as `<command-message>…<command-name>/…<command-args>…`, and one that ran together with others as all
       * their texts (doc section 1), so a log read matches the record by this text as well (claimLogged).
       */
      echo?: string;
      /**
       * How many turns had ended (LiveChat.results) when its replay came, for the line reportUnlogged writes. Kept on the
       * bubble, not in a map by uuid, so it goes with the bubble whichever way that leaves (SA-200).
       */
      replayedAt?: number;
      /**
       * Its uuid is that of a replay whose text was no sent message's (LiveChat.user), so the replay may be of a message
       * from elsewhere, and its uuid says nothing certain about this one. Gone once the log gives it a record of its own
       * (claimLogged), whose uuid is certain.
       */
      guessed?: boolean;
    }
  | { kind: 'text' | 'thinking'; id: number; text: string; messageId?: string; index?: number; uuid?: string; streaming: boolean; expire?: boolean }
  | {
      kind: 'tool';
      id: number;
      name: string;
      /** The input as JSON: partial while it streams in. */
      input: string;
      hint?: string;
      toolUseId?: string;
      messageId?: string;
      index?: number;
      uuid?: string;
      status: 'running' | 'ok' | 'failed' | 'denied';
      /** The start of its result's text, once it came: what a TaskCreate's id is read from (chatView's liveTodos). */
      result?: string;
      streaming: boolean;
      expire?: boolean;
    }
  /**
   * Something the log does not record in this form: a declined request, a failed turn, a crash. `hook`: a hook's run
   * (doc section 17), drawn as a small hook notice rather than a plain one. `startHooks`: one start's SessionStart
   * hooks, drawn as one collapsed row (SA-417), which goes at the log read that drops the bubble `owner` names (by id):
   * the log has the hooks before that prompt, so the logged reply shows the same row in the same place by then.
   */
  | { kind: 'notice'; id: number; text: string; tone: 'error' | 'info'; expire?: boolean; hook?: HookRun; startHooks?: HookRun[]; owner?: number }
  /** A permission request waiting for (or answered by) the user: a card with Allow and Deny. */
  | PermissionPiece;

/** A line in the chat that is no message: an error, a note, or what a hook said. */
export type NoticePiece = Extract<LivePiece, { kind: 'notice' }>;

export interface PermissionPiece {
  kind: 'permission';
  id: number;
  /** The control request's id, which the answer names. */
  requestId: string;
  toolName: string;
  /** The tool's input as the request gave it; Allow sends it back unchanged as `updatedInput`. */
  input: Record<string, unknown>;
  toolUseId?: string;
  /**
   * The Claude Code subagent that asks, by its task id: none for the main session. It can run on in the background, so
   * its card stays when the turn ends (doc section 6).
   */
  agentId?: string;
  /**
   * The run of that agent that asks: the last one started when the request came, which doesn't name it. An agent sent a
   * message once it has ended runs again under the same id. None when Claude Code didn't say.
   */
  runId?: string;
  /** Claude Code's own one-line description of the call, when it gives one. */
  description?: string;
  /** A path outside what the session may touch, when that is why it asks. */
  blockedPath?: string;
  /** What "Allow for this session" grants: the request's suggestions, scoped to the process. None: no such button. */
  grants?: SessionGrant[];
  /** What "Always allow" has Claude Code save to the project's settings.local.json. None: no such button. */
  saveRules?: LocalRuleGrant[];
  /**
   * An AskUserQuestion request's questions: the card asks them, and is answered with the answers (doc section 14). Or a
   * Copilot CLI form's (`ask_user`, copilotQuestions.ts), with `copilot` set.
   */
  questions?: AskQuestion[];
  /** What a Copilot CLI form says above its questions. */
  message?: string;
  /** The answers sent, by askId (Claude's: the question's text). */
  answers?: Record<string, string>;
  /** The questions sent as skipped, by askId: `answers` has at most a stand-in for these. */
  skipped?: string[];
  /** A plan card's (ExitPlanMode) approve choices, its main button first (planApproveModes; SA-186). */
  planModes?: PlanApproveMode[];
  /** The mode a plan card approved the plan into. */
  approvedMode?: PlanApproveMode;
  /**
   * `cancelled`: Claude Code withdrew the request (`control_cancel_request`), answered on the Remote Control side or
   * because what asked was stopped. Or its subagent ended with the request still open.
   */
  state: 'pending' | 'allowed' | 'denied' | 'cancelled';
  /** When Claude Code withdrew it (ms). */
  withdrawnAt?: number;
  /** Allowed with its grants, for the rest of the process. */
  forSession?: boolean;
  /** Allowed with its `saveRules`, which Claude Code saves to the project's settings.local.json. */
  saved?: boolean;
  /** Allowed with the user's own version of the change (Edit, then allow; SA-123), not the input as asked. */
  edited?: boolean;
  /** Why a card was denied without the user pressing Deny: Stop, the chat closing, the process exiting. */
  why?: string;
  /** The note the user denied it with (Deny with note), which Claude got with the deny. */
  note?: string;
  expire?: boolean;
  /**
   * A Copilot CLI request (SA-390): `toolName` is then the tool that asked (apply_patch, powershell, …) when its call is
   * known, and `input` the request as the runtime sent it. Its card has no Always allow and no Edit, then allow: Copilot
   * CLI takes neither.
   */
  copilot?: CopilotCard;
}

/** What a Copilot CLI permission card (SA-390) knows beyond a Claude Code one. */
export interface CopilotCard {
  /** The request's kind: read, write, shell, mcp, custom-tool, memory, url, hook, ask_user (a question), or one not known here. */
  kind: string;
  /** What "Allow for this session" covers. None: no such button. */
  session?: SessionApproval;
  /** A write's files, each with its whole text before and after, for View diff. None when Copilot CLI sent none. */
  files?: FileProposal[];
  /** One of the session's subagents asks, not the main agent. */
  subagent?: boolean;
  /** Answered by the mode the user picked while it waited, not on the card. */
  byMode?: string;
  /** In Assisted: why Copilot CLI's judge didn't settle it (copilotCard.judgeText). */
  judge?: string;
}

// Hook runs as the chat shows them: in loggedHooks.ts, which the transcript shares (SA-417).
export { hookRun, hookText, MAX_HOOK_DETAIL, type HookRun } from './loggedHooks';

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return obj(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/** What a turn's `result` said. */
export interface TurnEnd {
  isError: boolean;
  error?: string;
  /** This turn's cost in USD, from model_usage_since_last_result. */
  cost?: number;
  durationMs?: number;
  interrupted: boolean;
  /**
   * The turn was not one the chat sent: its only replay was Claude Code's own (a hand-back or a notification), and no
   * message of the chat's was replayed in it (doc section 1a). A message sent that it did not take in runs next.
   */
  foreign?: boolean;
  /**
   * The turn was stopped, and neither a replay nor the log says that it had taken in the message the chat sent for it
   * (SA-622). Never together with `unsure`.
   */
  unread?: boolean;
  /**
   * A stop was still to reach the message the chat sent (ClaudeChat's `stopping`), and nothing says that this turn was
   * its own: no replay came. The turn can be a task notification's, with the message to run next (SA-670).
   */
  unsure?: boolean;
}

/** What applying one stdout event asks of the process: a line to write back, a turn that ended, the session's mode. */
export interface ApplyResult {
  reply?: string;
  turnEnd?: TurnEnd;
  init?: { permissionMode?: string; model?: string; sessionId?: string; commands?: ReportedCommands; apiKeySource?: string; agentVault?: string };
  /** A main-thread `assistant` event's usage: what that API request read from and wrote to the prompt cache. */
  request?: RequestUsage;
  /** The process answered one of the chat's own control requests (`control_response`). */
  control?: ControlReply;
  /** A `system`/`bridge_state` event: Remote Control's connection state. */
  bridge?: string;
  /** A `rate_limit_event`: the plan's usage limits as they are now (doc section 11). */
  limits?: UsageLimits;
  /** A `system`/`status` event's `permissionMode`: the mode the process switched to mid-turn (doc section 6a). */
  mode?: string;
  /** A `system`/`task_notification`: a task (a subagent, by its agent id, or a shell) ended, and how. */
  taskEnded?: { taskId: string; status: string };
  /** A `system`/`commands_changed` event: the MCP prompts' details in it, by `mcp__` name (doc section 18, SA-399). */
  mcpDetails?: Record<string, CommandDetail>;
  /** The live pieces changed. */
  changed: boolean;
}

/** A `control_response` from the process: success with its `response`, or an error with its text. */
export interface ControlReply {
  requestId: string;
  ok: boolean;
  response?: Record<string, unknown>;
  error?: string;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** Whether a log line is a user record whose content holds the `tool_result` block of the call `toolUseId`. */
function isToolResultRecord(line: string, toolUseId: string): boolean {
  const record = jsonObject(line);
  if (record?.type !== 'user') {
    return false;
  }
  const content = obj(record.message)?.content;
  return Array.isArray(content) && content.some((b) => obj(b)?.type === 'tool_result' && obj(b)?.tool_use_id === toolUseId);
}

/** A `control_response` line, or undefined when it names no request. */
function controlReply(ev: Record<string, unknown>): ControlReply | undefined {
  const r = obj(ev.response);
  const requestId = str(r?.request_id);
  if (!r || !requestId) {
    return undefined;
  }
  if (r.subtype === 'error') {
    const error = str(r.error)?.trim();
    return { requestId, ok: false, error: error || 'Claude Code refused the request.' };
  }
  return { requestId, ok: true, response: obj(r.response) };
}

function inputJson(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}, null, 2);
  } catch {
    return '';
  }
}

/** How a message Claude Code put in itself starts: a subagent's hand-back, or a background task's notification. */
const HARNESS_PROMPT = /^(?:[^<\n]*\n)?<(?:agent-message[\s>]|task-notification>)/;

/**
 * Whether a replayed user message is one the chat wrote (or the user typed through Remote Control), not one Claude Code
 * put in itself. A subagent's hand-back is replayed with `isSynthetic: true` and an `origin` of kind `peer`, and a task
 * notification's queued command has an `origin` of kind `task-notification` (doc section 1a); a typed one has neither,
 * or kind `human`. Only when both fields are missing (an older CLI) does the text tell, and then a text the chat sent
 * itself is still its own: a message the user typed may start with a pasted `<task-notification>` or `<agent-message>`.
 */
export function ownReplay(ev: Record<string, unknown>, sent: (text: string) => boolean = () => false): boolean {
  if (ev.isSynthetic === true) {
    return false;
  }
  const origin = obj(ev.origin);
  if (origin) {
    return origin.kind === 'human';
  }
  const text = promptText(obj(ev.message)?.content).trim();
  return !HARNESS_PROMPT.test(text) || sent(text);
}

/**
 * Whether a stdout line says that a turn has begun. `init` opens every turn (doc section 2); the other types are here for
 * one whose `init` was cut or not sent. Nothing else counts: replies to the chat's requests, hook and status events,
 * `commands_changed` and lines that are not JSON all can come before Claude Code gets to the message. Nor does a
 * subagent's line, which can come between turns from one that runs in the background.
 */
function beginsTurn(line: unknown): boolean {
  const ev = obj(line);
  if (!ev || ev.parent_tool_use_id) {
    return false;
  }
  return ev.type === 'system' ? ev.subtype === 'init' : ['assistant', 'user', 'result', 'stream_event'].includes(str(ev.type) ?? '');
}

/** Why a process can't go on, when a stdout line is an error `result`; undefined for any other line. */
function refusedStart(line: unknown): string | undefined {
  const ev = obj(line);
  return ev?.type === 'result' && ev.is_error === true && !ev.parent_tool_use_id ? resultError(ev) : undefined;
}

/**
 * As refusedStart, for a process that is not to make or resume a fork: only a `result` that says itself that no turn ran
 * (`num_turns` 0), as every refusal seen does. One of a turn that was stopped is that turn's own, and so is one that
 * names something other than the user's message as what started its turn (`origin`).
 */
function refusedSession(line: unknown): string | undefined {
  const ev = obj(line);
  const origin = obj(ev?.origin);
  if (ev?.num_turns !== 0 || (origin && origin.kind !== 'human') || str(ev.terminal_reason)?.startsWith('aborted')) {
    return undefined;
  }
  return refusedStart(ev);
}

/**
 * What the chat says when Claude Code refused to start on the session, with its reason. `resumed`: there was a session to
 * go on in, not a new one. `back`: a message is in the box again.
 */
export function sessionRefused(why: string, resumed: boolean, back: boolean): string {
  const said = `Claude Code could not ${resumed ? 'resume' : 'start'} this session: ${sentence(why)}`;
  const gone = resumed && /\bno conversation found\b/i.test(why);
  return [said, gone ? ' Its log may have been deleted or moved.' : '', back ? BACK_IN_BOX : '', gone ? ' To carry on without it, use New Session.' : ''].join('');
}

/** The text of a tool result's content: a string, or text blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  return Array.isArray(content) ? content.map((c) => str(obj(c)?.text) ?? '').join('\n') : '';
}

/** How much earlier than a bubble was sent its logged record may be dated and still be its (clock rounding). */
const CLAIM_SLACK_MS = 2_000;
/** The most log lines, from the end, a log read looks through for the records of bubbles still without a uuid. */
const CLAIM_MAX_LINES = 2_000;
/** The most texts of Send now messages taken as answered (settleEarly) kept for a late replay. */
const MAX_SETTLED = 8;

/**
 * A user message's text: a string, or its text blocks joined, leaving out its images and its editor context blocks
 * (SA-345), so a message sent with context matches its bubble's typed text.
 */
function promptText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  const rest = splitIdeContext(content).rest;
  return Array.isArray(rest) ? rest.map((b) => obj(b)).map((b) => (b?.type === 'text' ? str(b.text) ?? '' : '')).join('') : '';
}

/** The base64 of a user message's images, in order, when it has no text: that is what its record is known by. */
function picturesAlone(content: unknown): string[] | undefined {
  const images = Array.isArray(content) ? content.map(obj).filter((b) => b?.type === 'image') : [];
  return images.length && !promptText(content).trim() ? images.map((b) => str(obj(b?.source)?.data) ?? '') : undefined;
}

/** Whether a record is of a message with this text or, when it is of images alone, with the same ones in the same order. */
function sameMessage(record: { text: string; pictures?: readonly string[] }, m: { text: string; pictures?: readonly string[] }): boolean {
  const { pictures } = record;
  return pictures ? pictures.length === m.pictures?.length && pictures.every((data, i) => data === m.pictures![i]) : record.text === m.text.trim();
}

type UserPiece = Extract<LivePiece, { kind: 'user' }>;

/**
 * Reads the end of the session's log, back to at least `since` (ms). Undefined when it cannot be read, or when what was
 * read does not reach back that far.
 */
export type LogReader = (since: number) => string | undefined;

/**
 * The earliest a record of this message can be dated. An image sent with no text gets no slack: the same image from just
 * before would keep it out of the box though it never ran.
 */
function claimFrom(m: { text: string; at: number }): number {
  return m.text.trim() ? m.at - CLAIM_SLACK_MS : m.at;
}

/** A message written to the process that no replay or log record has named yet (LiveChat.sent). */
interface SentMessage {
  order: number;
  at: number;
  text: string;
  pictures?: readonly string[];
  early?: boolean;
  /** Its content is a list of blocks (images, editor context), so its text may have no line break after it when joined. */
  blocks?: boolean;
  /** Its bubble; none for one settleEarly took as answered. */
  bubble?: UserPiece;
}

/**
 * The messages, from `sent` in the order written, that ran as one turn whose prompt is `text`: the first run of one or
 * more whose texts, one after the other, make up all of it. Claude Code runs ordinary messages that wait together as one
 * turn, with one replay and one record, their texts joined by a line break (doc section 1). Empty when none do. An
 * image sent with no text counts only between two others: before or after them, the text does not tell whether it ran.
 */
function joinedAs(text: string, sent: readonly SentMessage[]): SentMessage[] {
  const whole = text.trim();
  for (let i = 0; i < sent.length; i++) {
    let rest = whole;
    if (whole && !sent[i].text) {
      continue;
    }
    for (let n = i; n < sent.length && rest.startsWith(sent[n].text); n++) {
      const after = rest.slice(sent[n].text.length);
      rest = after.trimStart();
      if (!rest) {
        return sent.slice(i, n + 1);
      }
      if (!sent[n].blocks && !/^\s*\n/.test(after)) {
        break;
      }
    }
  }
  return [];
}

/**
 * The message, from `sent`, that ran as the skill or command `text` names in its tags (doc section 1): the first typed
 * with that name and those arguments, or else with the name a plugin's skill has without its plugin (`/skill` for
 * `/plugin:skill`).
 */
function commandAs(text: string, sent: readonly SentMessage[]): SentMessage | undefined {
  const name = /^<command-(?:message|name)>/.test(text) ? /<command-name>\/([^<]+)<\/command-name>/.exec(text)?.[1].trim() : undefined;
  if (!name) {
    return undefined;
  }
  const args = /<command-args>([\s\S]*)<\/command-args>/.exec(text)?.[1].trim() ?? '';
  const typed = sent.flatMap((m) => {
    const t = /^\/(\S+)([\s\S]*)$/.exec(m.text);
    return t && t[2].trim() === args ? [{ m, name: t[1] }] : [];
  });
  return (typed.find((t) => t.name === name) ?? typed.find((t) => name.endsWith(`:${t.name}`)))?.m;
}

/** The stdin line for a message: its text, editor context and images. */
function messageLine(m: ChatMessage): string {
  return userLine(m.text, m.images, m.composed, m.context);
}

/**
 * The turn as it streams in: the user's messages straight away, the reply as it arrives, and what the log will not
 * show (a declined request, an error). A piece the log has recorded (by uuid) is dropped, since the transcript above
 * now shows it, and so is an answered card once the log has its call's result; pieces that never get a uuid are
 * dropped at the first log read after their turn ends.
 */
export class LiveChat {
  pieces: LivePiece[] = [];
  protected nextId = 1;
  /** The field under which the log records a piece's uuid: Claude Code's `uuid`; Copilot CLI's records have an `id`. */
  protected logKey = 'uuid';
  /** The API message being streamed, for stream events that do not name it. */
  private streamingMessage?: string;
  /** Stop was pressed during the running turn, so its error result is the interrupt. */
  interrupting = false;
  /**
   * When set, every permission request is declined at once with this message instead of showing a card: the
   * decline-prompts mode, or a chat that has ended (nobody is left to answer, and the turn must not hang).
   */
  decline?: string;
  /**
   * Like `decline`, but fixed for the chat's whole life, whatever the mode does: a one-shot run (a keep-warm ping) that
   * nobody watches, so no request may ever raise a card.
   */
  declineAlways?: string;
  /**
   * The approve choices a new plan card offers (planApproveModes). ClaudeChat sets it from the mode before plan mode and
   * whether Claude Code offers Auto; without it, Ask me comes first and every choice is offered.
   */
  planModes?: () => PlanApproveMode[];
  /** Whether Remote Control is on, so that a withdrawn request may have been answered there. ClaudeChat sets it. */
  remoteOn?: () => boolean;
  /** Whether Claude Code is being closed to start again, so that nobody can answer it any more. ClaudeChat sets it. */
  restarting?: () => boolean;
  /** Each task's last run, by task id, from its `task_started`; undefined when that didn't say. */
  private runs = new Map<string, string | undefined>();

  /** The cards still waiting for an answer, oldest first. Only the first can be answered: requests go in order. */
  pendingPermissions(): PermissionPiece[] {
    return this.pieces.filter((p): p is PermissionPiece => p.kind === 'permission' && p.state === 'pending');
  }

  /**
   * The user's answer to a card: the reply line for the process, or undefined when the card is not the one waiting
   * (already answered, or a later one while an earlier is still open). `scope` `session` (or `true`) allows with the
   * card's grants, `project` with its `saveRules`; a card without them is allowed once. `cliMode` is the mode the
   * process switches to with this answer, if it does: the grants' `setMode`, or the mode a plan is approved into (doc
   * section 6a). A plan card is approved into `planMode`, Ask me when none is given; a mode the card does not offer
   * answers nothing.
   */
  answerLine(
    requestId: string,
    allow: boolean,
    scope: AllowScope | boolean = 'once',
    planMode?: PlanApproveMode,
  ): { line: string; cliMode?: string } | undefined {
    const card = this.pendingPermissions()[0];
    if (!card || card.requestId !== requestId) {
      return undefined;
    }
    if (allow && card.questions) {
      // Allowed with no answers, Claude hears "The user did not answer the questions." (doc section 14): a question
      // card is answered with answerQuestionsLine, or skipped.
      return undefined;
    }
    if (allow && card.toolName === 'ExitPlanMode') {
      // Approve and use Auto / accept edits / ask me (SA-186): a `setMode` grant with the allow switches the process
      // as it leaves plan mode; with none it goes to `default` (doc section 6a).
      const mode = planMode ?? 'ask';
      if (card.planModes && !card.planModes.includes(mode)) {
        return undefined;
      }
      card.state = 'allowed';
      card.approvedMode = mode;
      return { line: allowLine(card.requestId, card.input, planModeGrants(mode)), cliMode: cliPermissionMode(mode) };
    }
    if (allow) {
      const how = scope === true ? 'session' : scope === false ? 'once' : scope;
      card.state = 'allowed';
      const grants = how === 'session' && card.grants?.length ? card.grants : undefined;
      const saved = how === 'project' && card.saveRules?.length ? card.saveRules : undefined;
      card.forSession = !!grants || undefined;
      card.saved = !!saved || undefined;
      const setMode = grants?.find((g): g is Extract<SessionGrant, { type: 'setMode' }> => g.type === 'setMode');
      return { line: allowLine(card.requestId, card.input, grants ?? saved), cliMode: setMode?.mode };
    }
    return { line: this.denyCard(card, card.toolName === 'ExitPlanMode' ? PLAN_DENY_MESSAGE : card.questions ? ASK_SKIP_MESSAGE : USER_DENY_MESSAGE) };
  }

  /**
   * The user's answers on a question card (AskUserQuestion): the reply line, which allows the call with the questions
   * and the answers as `updatedInput` (doc section 14). Undefined when the card is not the one waiting, has no
   * questions, or `picks` does not answer or skip every question (questionAnswers).
   */
  answerQuestionsLine(requestId: string, picks: unknown): string | undefined {
    const card = this.pendingPermissions()[0];
    if (!card || card.requestId !== requestId || !card.questions) {
      return undefined;
    }
    const reply = questionAnswers(card.questions, picks);
    if (!reply) {
      return undefined;
    }
    const { answers, annotations, skipped } = reply;
    card.state = 'allowed';
    card.answers = answers;
    card.skipped = skipped;
    return allowLine(card.requestId, { ...card.input, answers, ...(annotations ? { annotations } : {}) });
  }

  /**
   * Deny with note on a permission or plan card: the deny reply line, with the user's note in the message Claude gets
   * (denyNoteMessage), so it can change course. A note that is empty once trimmed denies as plain Deny does. Undefined
   * when the card is not the one waiting, or is a question card (Skip answers those).
   */
  denyWithNoteLine(requestId: string, note: unknown): string | undefined {
    const card = this.pendingPermissions()[0];
    if (!card || card.requestId !== requestId || card.questions) {
      return undefined;
    }
    const plan = card.toolName === 'ExitPlanMode';
    const text = typeof note === 'string' ? note.trim().slice(0, MAX_DENY_NOTE_CHARS) : '';
    if (!text) {
      return this.denyCard(card, plan ? PLAN_DENY_MESSAGE : USER_DENY_MESSAGE);
    }
    card.note = text;
    return this.denyCard(card, denyNoteMessage(text, plan));
  }

  /**
   * Allow with my edits (SA-123): the reply line that allows the call once with `input`, the user's version of it, as
   * `updatedInput`. Claude's tool result then says the user changed it, not how (doc section 6b). Undefined when the
   * card is not the one waiting, or is a question or plan card.
   */
  allowEditedLine(requestId: string, input: Record<string, unknown>): string | undefined {
    const card = this.pendingPermissions()[0];
    if (!card || card.requestId !== requestId || card.questions || card.toolName === 'ExitPlanMode') {
      return undefined;
    }
    card.state = 'allowed';
    card.edited = input !== card.input || undefined;
    return allowLine(card.requestId, input);
  }

  /**
   * Allow with my edits on an Edit or MultiEdit the user edited back to the file as it is (SA-123): nothing to change,
   * so the deny reply line, telling Claude the user kept the file (KEPT_MESSAGE), and the card says so. Undefined as for
   * allowEditedLine.
   */
  keptFileLine(requestId: string): string | undefined {
    const card = this.pendingPermissions()[0];
    if (!card || card.requestId !== requestId || card.questions || card.toolName === 'ExitPlanMode') {
      return undefined;
    }
    card.why = 'You kept the file as it is';
    return this.denyCard(card, KEPT_MESSAGE);
  }

  /** answerLine's reply line alone. */
  answer(requestId: string, allow: boolean, scope: AllowScope | boolean = 'once', planMode?: PlanApproveMode): string | undefined {
    return this.answerLine(requestId, allow, scope, planMode)?.line;
  }

  /** Denies every open card with `message` (Stop, the chat ending), noting `why` on each; the reply lines, in order. */
  denyPending(message: string, why: string): string[] {
    return this.pendingPermissions().map((card) => {
      card.why = why;
      return this.denyCard(card, message);
    });
  }

  /**
   * The process is gone, or the turn ended without an answer: open cards can no longer be answered. `mainOnly` leaves
   * those of subagents, which can outlive the turn.
   */
  abandonPending(why: string, mainOnly = false): boolean {
    const open = this.pendingPermissions().filter((card) => !mainOnly || !card.agentId);
    for (const card of open) {
      card.state = 'denied';
      card.why = why;
    }
    return open.length > 0;
  }

  private denyCard(card: PermissionPiece, message: string): string {
    card.state = 'denied';
    const tool = card.toolUseId ? this.pieces.find((p) => p.kind === 'tool' && p.toolUseId === card.toolUseId) : undefined;
    if (tool && tool.kind === 'tool') {
      tool.status = 'denied';
    }
    return denyLine(card.requestId, message);
  }

  addUser(text: string, queued: boolean, images: readonly ChatImage[] = [], context?: string): void {
    // A new turn clears errors and notes from earlier ones; one queued behind a running turn leaves that turn's alone.
    if (!queued) {
      // A SessionStart row stays while its bubble does (startHook).
      const users = new Set(this.pieces.filter((p) => p.kind === 'user').map((p) => p.id));
      this.pieces = this.pieces.filter(
        (p) => (p.kind !== 'notice' || (!!p.startHooks && p.owner !== undefined && users.has(p.owner))) && !(p.kind === 'permission' && p.state !== 'pending'),
      );
    }
    const id = this.nextId++;
    const pictures = images.length && !text.trim() ? images.map((i) => i.data) : undefined;
    this.pieces.push({ kind: 'user', id, text, images: images.length || undefined, pictures, context: context || undefined, queued: queued || undefined, ...(queued ? {} : this.nowSent()) });
    if (!queued) {
      this.lastSent = id;
    }
  }

  /** The bubble of the message last sent the ordinary way, which the chat waits on (ClaudeChat's inFlight). */
  private lastSent?: number;

  private lastOrder = 0;

  private nowSent(): { sentAt: number; order: number } {
    return { sentAt: Date.now(), order: ++this.lastOrder };
  }

  /**
   * The oldest queued message is now on its way to Claude. The turns before it are over, so their hook notices go: a
   * blocked or failed hook line stays until the next message (hook), and a message sent from the queue is that one too,
   * or every queued turn's blocks would pile up. Other notices stay, as addUser(queued) leaves them.
   */
  markSent(): void {
    this.pieces = this.pieces.filter((x) => !(x.kind === 'notice' && x.hook));
    const p = this.pieces.find((x) => x.kind === 'user' && x.queued);
    if (p && p.kind === 'user') {
      p.queued = undefined;
      Object.assign(p, this.nowSent());
      this.lastSent = p.id;
    }
    this.opened = false;
  }

  /** Messages still waiting are taken back (Stop): their bubbles go. */
  dropQueued(): void {
    this.pieces = this.pieces.filter((p) => !(p.kind === 'user' && p.queued));
  }

  /**
   * One message still waiting is taken back (Edit or Remove on its bubble, SA-117): its bubble goes, and the answer is
   * its place among the `waiting` messages of the chat's queue, or -1 when it is not waiting (sent since, or gone).
   * Queued bubbles and the queue go in step (addUser, markSent, dropQueued), so the nth queued bubble is the nth message
   * waiting; when the two disagree in number nothing is taken, rather than the wrong message, and `log` says so.
   */
  takeQueued(id: number, waiting: number, log?: (line: string) => void): number {
    const at = this.queuedIndex(id, waiting, 'Edit/Remove', log);
    if (at >= 0) {
      this.pieces = this.pieces.filter((p) => p.id !== id);
    }
    return at;
  }

  /**
   * Send now on a queued bubble (SA-136): as takeQueued, but the bubble stays where it is, marked `early` and no longer
   * queued, since its message is about to be written to the process. The answer is its place in the queue, or -1.
   */
  sendEarly(id: number, waiting: number, log?: (line: string) => void): number {
    const at = this.queuedIndex(id, waiting, 'Send now', log);
    const p = at >= 0 ? this.pieces.find((x) => x.id === id) : undefined;
    if (p && p.kind === 'user') {
      p.queued = undefined;
      p.early = true;
      Object.assign(p, this.nowSent());
    }
    return at;
  }

  private queuedIndex(id: number, waiting: number, what: string, log?: (line: string) => void): number {
    const queued = this.pieces.filter((p) => p.kind === 'user' && p.queued);
    if (queued.length !== waiting) {
      log?.(`${what} on a queued message took nothing: ${queued.length} queued in the tab, ${waiting} in the queue.`);
    }
    return queued.length === waiting ? queued.findIndex((p) => p.id === id) : -1;
  }

  /** The ids of messages sent with Send now that Claude has not taken in yet (no uuid): they are still to run. */
  pendingEarly(): number[] {
    return this.pieces.filter((p) => p.kind === 'user' && p.early && !p.uuid).map((p) => p.id);
  }

  /**
   * Messages sent with Send now that never reached Claude (the process died first) are taken back: their bubbles go,
   * and the answer is their ids, so the chat can hand the messages back to the box. `taken`: also those it took in, when no
   * session has them (takeBackUnheld).
   */
  dropEarly(taken = false): number[] {
    const ids = taken ? this.pieces.filter((p) => p.kind === 'user' && p.early && !p.expire).map((p) => p.id) : this.pendingEarly();
    this.pieces = this.pieces.filter((p) => !ids.includes(p.id));
    this.dropOrphanStartHooks();
    return ids;
  }

  /**
   * No turn came for messages sent with Send now: Claude Code took them in after all, without a replay naming them.
   * They count as delivered, and their bubbles go now (SA-143). Kept until the next log read, such a bubble, with no
   * uuid, was the first one the next queued message's replay could land on, and that message then showed twice until
   * its turn ended. They are remembered for a while, so a late replay of one of them names no other bubble.
   */
  settleEarly(): void {
    const ids = this.pendingEarly();
    for (const { bubble, ...message } of this.sent()) {
      if (bubble && ids.includes(bubble.id)) {
        this.settled.push(message);
      }
    }
    this.settled.splice(0, Math.max(0, this.settled.length - MAX_SETTLED));
    this.pieces = this.pieces.filter((p) => !ids.includes(p.id));
    this.dropOrphanStartHooks();
  }

  /** The messages settleEarly took as answered with no replay seen: one that comes late is not another's. */
  private settled: SentMessage[] = [];

  /** The messages written to the process that no replay or log record has named yet, in the order written. */
  private sent(): SentMessage[] {
    const bubbles = this.pieces.flatMap((p): SentMessage[] =>
      p.kind === 'user' && !p.uuid && !p.queued
        ? [{ order: p.order ?? 0, at: p.sentAt ?? 0, text: p.text.trim(), pictures: p.pictures, early: p.early, blocks: !!p.images || !!p.context, bubble: p }]
        : [],
    );
    return [...this.settled, ...bubbles].sort((a, b) => a.order - b.order);
  }

  /** The sent messages a replayed text is of: a skill or command by its tags, any other by its text (joinedAs). */
  private replayOf(text: string): SentMessage[] {
    const sent = this.sent();
    const command = commandAs(text, sent);
    return command ? [command] : joinedAs(text, sent);
  }

  /** The turn that ran these messages is `uuid` in the log. The answer is their bubbles, which now have it. */
  private nameSent(messages: readonly SentMessage[], uuid: string): UserPiece[] {
    if (messages.some((m) => !m.bubble)) {
      this.settled = this.settled.filter((m) => !messages.includes(m));
      this.logged.add(uuid);
    }
    const bubbles = messages.flatMap((m) => m.bubble ?? []);
    for (const p of bubbles) {
      p.uuid = uuid;
    }
    return bubbles;
  }

  /**
   * The running turn's replays: of a message the chat wrote (`own`), and of one Claude Code put in itself (`other`).
   * `ordinary`: one of the chat's did not name only messages sent with Send now, so the turn is the chat's own.
   */
  private turnReplays: { own?: boolean; other?: boolean; ordinary?: boolean } = {};

  /**
   * The turn that ended last was Claude Code's own, or may have been (TurnEnd `unsure`), and no other has started: the
   * message waiting has not run, or was stopped before anything told of it.
   */
  private afterOther = false;

  /** An `init` was read since the last `result`, and since the message last sent the ordinary way was written. */
  private opened = false;

  /** The running turn is known to be that of the message last sent the ordinary way: it replayed it. */
  get ownTurnRuns(): boolean {
    return this.opened && !!this.turnReplays.ordinary;
  }

  /** When the running turn's `init` came, or the last one's between turns. */
  private turnAt = 0;

  /** The prompts of the turns already over were logged by then: the last ended turn's `init`, or a process's death. */
  private judgedAt = 0;

  /**
   * The uuids of messages a log read found taken into a running turn (claimLogged). Their replay, coming later, names no
   * bubble, but it is a Send now message's: it does not make the turn the chat's own.
   */
  private readonly takenIn = new Set<string>();

  /** The bubble of the message last sent the ordinary way, while nothing has said that it ran. */
  private waiting(): UserPiece | undefined {
    return this.pieces.find((p): p is UserPiece => p.kind === 'user' && p.id === this.lastSent && !p.uuid && !p.queued && !p.early && !p.expire);
  }

  /**
   * The process is gone: takes back the message last sent the ordinary way when it never ran, and says whether it did
   * (SA-533). A record of it in the log says that it was taken in, though the process died before its replay or its
   * turn's `init` was read. Without one, a process that began no turn since it was sent (`began`, beginsTurn) never got to
   * it (SA-576). Otherwise it may have waited behind a turn Claude Code started by itself (doc section 1a): what the
   * running turn replayed tells, or the turn that just ended. With no replay yet, that the log lacks it does: a prompt is
   * logged as its turn starts. When none of these can tell, the message is taken to have run.
   *
   * A process that died before its prompt's record was written also gives the prompt back: the session does not have it.
   */
  takeBackWaiting(began: boolean, readLog?: LogReader): boolean {
    const p = this.waiting();
    if (!p || (began && this.turnReplays.ordinary)) {
      return false;
    }
    const log = this.lookUp(p, readLog);
    // A command may leave no record (or a late one), so for one the log must show Claude Code's own turn as well.
    const unlogged = !!log && (!p.text.trim().startsWith('/') || log.otherTurn);
    if (log?.record || !(!began || this.turnReplays.other || this.afterOther || unlogged)) {
      return false;
    }
    this.pieces = this.pieces.filter((x) => x !== p);
    this.dropOrphanStartHooks();
    return true;
  }

  /**
   * The process is gone and left no session (a fork that was not made): takes back the message last sent the ordinary way
   * even when it was replayed, and says whether there was one.
   */
  takeBackUnheld(): boolean {
    const before = this.pieces.length;
    this.pieces = this.pieces.filter((p) => !(p.kind === 'user' && p.id === this.lastSent && !p.queued && !p.early && !p.expire));
    this.dropOrphanStartHooks();
    return this.pieces.length < before;
  }

  /**
   * What the log has of a message written to the process: the `prompt` of a turn of its own, or a queued command, when a
   * running turn took it in (`takenIn`). `otherTurn`: it has the prompt of a turn Claude Code started by itself since
   * the last turn that ended. Undefined when the log cannot tell: it was not read, or the message is an image alone and has
   * no record there. A record of one is looked for (claimLogged), but that there is none is not taken to say anything.
   */
  private lookUp(p: UserPiece, readLog?: LogReader): { record?: 'prompt' | 'takenIn'; otherTurn: boolean } | undefined {
    const since = (p.sentAt ?? 0) - CLAIM_SLACK_MS;
    const log = readLog?.(since);
    if (log === undefined) {
      return undefined;
    }
    this.claimLogged(log, p);
    if (!p.uuid && !p.text.trim()) {
      return undefined;
    }
    return { record: p.uuid ? (p.early ? 'takenIn' : 'prompt') : undefined, otherTurn: !p.uuid && this.otherTurnLogged(log, since) };
  }

  /** Whether the log has the prompt of a turn Claude Code started by itself after `since` and the last turn that ended. */
  private otherTurnLogged(log: string, since: number): boolean {
    return log.split('\n').some((line) => {
      if (!line.includes('"user"')) {
        return false;
      }
      try {
        const rec = obj(JSON.parse(line));
        const at = Date.parse(str(rec?.timestamp) ?? '');
        return at > Math.max(since, this.judgedAt) && startsTurn(rec) === 'other';
      } catch {
        // A torn line: skipped, as everywhere.
        return false;
      }
    });
  }

  /** Nothing reached Claude (the process would not start): every message not yet in the log goes. */
  dropUnsent(): void {
    this.pieces = this.pieces.filter((p) => !(p.kind === 'user' && !p.uuid));
    this.dropOrphanStartHooks();
  }

  /** Looks up in the log the messages sent with Send now that no replay has named: one it has is no longer pending (pendingEarly). */
  lookUpEarly(readLog?: LogReader): void {
    for (const p of this.pieces) {
      if (p.kind === 'user' && p.early && !p.uuid) {
        this.lookUp(p, readLog);
      }
    }
  }

  /**
   * Looks up in the log what no replay has named yet, once a stop was to reach it (SA-622, SA-670): a message sent with
   * Send now that the log has is no longer pending (pendingEarly). Takes back the message last sent the ordinary way when
   * neither has it, or no log can tell, and says whether it did.
   */
  takeBackUnread(readLog?: LogReader): boolean {
    this.lookUpEarly(readLog);
    const p = this.waiting();
    if (!p || this.lookUp(p, readLog)?.record) {
      return false;
    }
    this.dropLastSent();
    return true;
  }

  /** The message last sent the ordinary way is given back though the process goes on (TurnEnd `unread`): its bubble goes. */
  dropLastSent(): void {
    this.pieces = this.pieces.filter((p) => !(p.kind === 'user' && p.id === this.lastSent && !p.uuid));
    this.dropOrphanStartHooks();
  }

  notice(text: string, tone: 'error' | 'info'): void {
    // Shown until the next message is sent, not dropped at the next log read.
    this.pieces.push({ kind: 'notice', id: this.nextId++, text, tone });
  }

  /**
   * Takes out the errors that show until the next message is sent, for the tab to keep when it lets go of the chat
   * before that (SA-478).
   */
  takeErrors(): NoticePiece[] {
    const errors = this.pieces.filter((p): p is NoticePiece => p.kind === 'notice' && p.tone === 'error' && !p.expire);
    this.pieces = this.pieces.filter((p) => !(errors as LivePiece[]).includes(p));
    return errors;
  }

  /** Shows errors taken from the tab's last chat (takeErrors), until the next message is sent, as this chat's own. */
  addErrors(errors: readonly NoticePiece[]): void {
    this.pieces.push(...errors.map((p) => ({ ...p, id: this.nextId++ })));
  }

  /**
   * Applies one parsed stdout line. Unknown types and shapes are skipped. `readLog` is read only at the end of a turn
   * that did not replay the message waiting (result). `stopping`: a stop is still to reach that message (TurnEnd `unsure`).
   */
  apply(line: unknown, readLog?: LogReader, stopping = false): ApplyResult {
    const ev = obj(line);
    const none: ApplyResult = { changed: false };
    if (!ev) {
      return none;
    }
    // A permission request is answered whoever asks, a subagent included, or the turn hangs (doc section 6).
    if (ev.type === 'control_request') {
      return this.controlRequest(ev);
    }
    if (ev.type === 'control_response') {
      return { changed: false, control: controlReply(ev) };
    }
    if (ev.type === 'control_cancel_request') {
      return { changed: this.cancelRequest(str(ev.request_id)) };
    }
    if (ev.type === 'system' && ev.subtype === 'task_started') {
      const taskId = str(ev.task_id);
      if (taskId) {
        this.runs.set(taskId, str(ev.run_id));
      }
      return none;
    }
    if (ev.type === 'system' && ev.subtype === 'task_notification') {
      // Whoever's task it was (a subagent's own subagent too): stopTask waits on it by its id, and so do its cards.
      const taskId = str(ev.task_id);
      const status = str(ev.status);
      return taskId && status ? { changed: this.agentEnded(taskId, str(ev.run_id), stoppedStatus(status)), taskEnded: { taskId, status } } : none;
    }
    // A subagent's own stream: its records go to its own log, not this session's.
    if (ev.parent_tool_use_id) {
      return none;
    }
    switch (ev.type) {
      case 'stream_event':
        return { changed: this.streamEvent(obj(ev.event), str(ev.api_message_id)) };
      case 'assistant':
        return { changed: this.assistant(ev), request: requestUsage(ev.message) };
      case 'user':
        if (ev.isReplay === true && !ownReplay(ev, (text) => this.replayOf(text).length > 0)) {
          // Claude Code's own message (a subagent's hand-back, a task notification) is no message of the chat's: it
          // must not take a bubble's place, above all not a queued one's, which would then look sent (SA-233).
          this.turnReplays.other = true;
          return { changed: false };
        }
        if (ev.isReplay === true) {
          this.turnReplays.own = true;
        }
        return { changed: this.user(ev) };
      case 'result':
        return this.result(ev, readLog, stopping);
      case 'rate_limit_event': {
        const limits = limitsFromRateLimitEvent(ev);
        return limits ? { changed: false, limits } : none;
      }
      case 'system': {
        if (ev.subtype === 'init') {
          this.afterOther = false;
          this.opened = true;
          this.turnAt = Date.now();
          const sessionId = str(ev.session_id);
          const commands = commandsFromInit(ev);
          return {
            changed: false,
            init: {
              permissionMode: str(ev.permissionMode),
              model: str(ev.model),
              ...(sessionId ? { sessionId } : {}),
              ...(commands ? { commands } : {}),
              ...(str(ev.apiKeySource) ? { apiKeySource: str(ev.apiKeySource) } : {}),
              // The agent-vault server's status, for Session details (SA-430).
              ...(agentVaultStatus(ev.mcp_servers) ? { agentVault: agentVaultStatus(ev.mcp_servers) } : {}),
            },
          };
        }
        if (ev.subtype === 'commands_changed') {
          // One each time an MCP server connects, each with the whole list so far (doc section 18, SA-399).
          const mcpDetails = mcpDetailsFromCommandsChanged(ev);
          return mcpDetails ? { changed: false, mcpDetails } : none;
        }
        if (ev.subtype === 'permission_denied') {
          return { changed: this.denied(str(ev.tool_use_id), str(ev.tool_name), str(ev.decision_reason) ?? str(ev.message)) };
        }
        if (ev.subtype === 'bridge_state') {
          const state = str(ev.state);
          return state ? { changed: false, bridge: state } : none;
        }
        if (ev.subtype === 'hook_response') {
          return { changed: this.hook(ev) };
        }
        if (ev.subtype === 'status' && str(ev.permissionMode)) {
          // Claude Code says so at once when a grant or an approved plan switched its mode (doc section 6a).
          return { changed: false, mode: str(ev.permissionMode) };
        }
        // hook_started, post_turn_summary, background_tasks_changed, other status events and the rest: nothing to show.
        return none;
      }
      default:
        return none;
    }
  }

  private streamEvent(e: Record<string, unknown> | undefined, apiMessageId: string | undefined): boolean {
    if (!e) {
      return false;
    }
    if (e.type === 'message_start') {
      this.streamingMessage = str(obj(e.message)?.id) ?? apiMessageId;
      return false;
    }
    const messageId = apiMessageId ?? this.streamingMessage;
    const index = typeof e.index === 'number' ? e.index : undefined;
    if (e.type === 'content_block_start') {
      const block = obj(e.content_block);
      const id = this.nextId++;
      if (block?.type === 'text') {
        this.pieces.push({ kind: 'text', id, text: str(block.text) ?? '', messageId, index, streaming: true });
      } else if (block?.type === 'thinking') {
        this.pieces.push({ kind: 'thinking', id, text: '', messageId, index, streaming: true });
      } else if (block?.type === 'tool_use') {
        this.pieces.push({
          kind: 'tool',
          id,
          name: str(block.name) ?? 'Tool',
          input: '',
          toolUseId: str(block.id),
          messageId,
          index,
          status: 'running',
          streaming: true,
        });
      } else {
        return false;
      }
      return true;
    }
    if (e.type === 'content_block_delta') {
      const delta = obj(e.delta);
      const piece = this.pieces.find((p) => 'streaming' in p && p.streaming && p.messageId === messageId && p.index === index);
      if (!piece || !delta) {
        return false;
      }
      if (delta.type === 'text_delta' && piece.kind === 'text' && typeof delta.text === 'string') {
        piece.text += delta.text;
        return true;
      }
      if (delta.type === 'input_json_delta' && piece.kind === 'tool' && typeof delta.partial_json === 'string') {
        piece.input += delta.partial_json;
        return true;
      }
      return false;
    }
    return false;
  }

  /** A finished content block (one per event, grouped by message id): it replaces its streamed piece. */
  private assistant(ev: Record<string, unknown>): boolean {
    const message = obj(ev.message);
    const uuid = str(ev.uuid);
    const messageId = str(message?.id);
    const blocks = Array.isArray(message?.content) ? message.content : [];
    let changed = false;
    for (const raw of blocks) {
      const b = obj(raw);
      const kind = b?.type === 'text' ? 'text' : b?.type === 'thinking' ? 'thinking' : b?.type === 'tool_use' ? 'tool' : undefined;
      if (!b || !kind) {
        continue;
      }
      // The streamed piece this block finishes: the first one of the same kind from the same message without a uuid.
      let piece = this.pieces.find((p) => p.kind === kind && 'streaming' in p && !p.uuid && (p.messageId === messageId || p.messageId === undefined));
      if (!piece) {
        const id = this.nextId++;
        piece =
          kind === 'tool'
            ? { kind, id, name: str(b.name) ?? 'Tool', input: '', toolUseId: str(b.id), messageId, status: 'running', streaming: false }
            : { kind, id, text: '', messageId, streaming: false };
        this.pieces.push(piece);
      }
      if (piece.kind === 'tool') {
        piece.name = str(b.name) ?? piece.name;
        piece.toolUseId = str(b.id) ?? piece.toolUseId;
        piece.input = inputJson(b.input);
        piece.hint = toolHint(b.input);
      } else if (piece.kind === 'text') {
        piece.text = str(b.text) ?? piece.text;
      }
      if (piece.kind === 'text' || piece.kind === 'thinking' || piece.kind === 'tool') {
        piece.streaming = false;
        piece.uuid = uuid;
        piece.messageId = messageId ?? piece.messageId;
      }
      changed = true;
    }
    return changed;
  }

  /**
   * A replayed user message (its log uuid), or tool results for the calls shown.
   *
   * A replay names the messages it is of, never just the first one waiting: with two sent with Send now, the one that ran
   * took the other's place, and when the process then died, the one that never ran was lost and the other came back
   * (SA-529). The order sent does not tell either, since a tool call takes in an ordinary message ahead of a command. One
   * replay can be of several messages, which then share its uuid. When its text is no sent message's, it is taken for
   * the one sent the ordinary way, but never for one sent with Send now, nor one still queued: a message that ran may
   * then come back to the box, but none that did not run is lost. So may a command that sends no replay (`/context`).
   */
  private user(ev: Record<string, unknown>): boolean {
    const uuid = str(ev.uuid);
    if (ev.isReplay === true) {
      // Found in the log already (claimLogged), and maybe dropped since: it names no other bubble.
      if (!uuid || this.logged.has(uuid) || this.pieces.some((x) => x.kind === 'user' && x.uuid === uuid)) {
        if (!uuid || !this.takenIn.has(uuid)) {
          this.turnReplays.ordinary = true;
        }
        return false;
      }
      const echo = promptText(obj(ev.message)?.content).trim();
      const of = this.replayOf(echo);
      const bubbles = this.nameSent(of.length ? of : this.sent().filter((m) => m.bubble && !m.early).slice(0, 1), uuid);
      // It may have named another bubble than its own (one with the same text left by a process that died), or only a
      // message taken as answered: the turn still ran a message sent the ordinary way (result).
      if (!bubbles.length || bubbles.some((p) => !p.early)) {
        this.turnReplays.ordinary = true;
      }
      for (const p of bubbles) {
        p.replayedAt = this.results;
        p.guessed = !of.length || undefined;
        if (echo && echo !== p.text.trim()) {
          p.echo = echo;
        }
        // As Claude Code logs them: a large image is scaled down (doc section 12).
        p.pictures &&= picturesAlone(obj(ev.message)?.content) ?? p.pictures;
      }
      return bubbles.length > 0;
    }
    const content = obj(ev.message)?.content;
    // Calls a PreToolUse hook refused: declined, as a denied card's are, not failed (doc section 17).
    const byHook = new Set(
      (Array.isArray(ev.tool_result_meta) ? ev.tool_result_meta : [])
        .map(obj)
        .filter((m) => obj(m?.permission_decision)?.source === 'hook' && obj(m?.permission_decision)?.decision === 'reject')
        .map((m) => str(m?.id)),
    );
    let changed = false;
    for (const raw of Array.isArray(content) ? content : []) {
      const b = obj(raw);
      if (b?.type !== 'tool_result') {
        continue;
      }
      const tool = this.pieces.find((p) => p.kind === 'tool' && p.toolUseId === str(b.tool_use_id));
      if (tool && tool.kind === 'tool' && tool.status !== 'denied') {
        tool.status = b.is_error === true ? (ownDenyMessage(resultText(b.content)) || byHook.has(str(b.tool_use_id)) ? 'denied' : 'failed') : 'ok';
        tool.result = resultText(b.content).slice(0, 200);
        changed = true;
      }
    }
    return changed;
  }

  private controlRequest(ev: Record<string, unknown>): ApplyResult {
    const requestId = str(ev.request_id);
    const request = obj(ev.request);
    if (!requestId || !request) {
      return { changed: false };
    }
    if (request.subtype !== 'can_use_tool') {
      return { changed: false, reply: unsupportedLine(requestId, str(request.subtype) ?? 'unknown') };
    }
    // Every request is answered, or the turn hangs (doc section 6): by the user on a card, or at once when declining.
    const name = str(request.tool_name) ?? 'a tool';
    const toolUseId = str(request.tool_use_id);
    if (this.declineAlways !== undefined) {
      const changed = this.denied(toolUseId, name, undefined, 'oneShot');
      return { changed, reply: denyLine(requestId, this.declineAlways) };
    }
    if (this.decline !== undefined) {
      const changed = this.denied(toolUseId, name, undefined, this.decline === DENY_MESSAGE ? 'mode' : 'ended');
      return { changed, reply: denyLine(requestId, this.decline) };
    }
    if (this.restarting?.()) {
      // With Remote Control on, stdin stays open for up to a second more, and a subagent just denied can ask again.
      const changed = this.denied(toolUseId, name, undefined, 'restart');
      return { changed, reply: denyLine(requestId, RESTART_DENY_MESSAGE) };
    }
    if (this.pieces.some((p) => p.kind === 'permission' && p.requestId === requestId)) {
      // The same request twice: the card is already up.
      return { changed: false };
    }
    const agentId = str(request.agent_id) || undefined;
    const grants = sessionGrants(request.permission_suggestions);
    // A plan is approved once, so its card never offers to save a rule (it has no suggestions anyway).
    const saveRules = name === 'ExitPlanMode' ? [] : localRuleGrants(request.permission_suggestions);
    // Questions with none the card can show fall back to the plain card, which shows the input as it came.
    const questions = name === ASK_TOOL ? askQuestions(request.input) : undefined;
    this.pieces.push({
      kind: 'permission',
      id: this.nextId++,
      requestId,
      toolName: name,
      input: obj(request.input) ?? {},
      toolUseId,
      agentId,
      runId: agentId && this.runs.get(agentId),
      description: str(request.description),
      blockedPath: str(request.blocked_path),
      grants: grants.length ? grants : undefined,
      saveRules: saveRules.length ? saveRules : undefined,
      questions,
      planModes: name === 'ExitPlanMode' ? (this.planModes?.() ?? planApproveModes(undefined, true)) : undefined,
      state: 'pending',
    });
    return { changed: true };
  }

  /**
   * Claude Code withdrew a permission request (`control_cancel_request`): what asked was stopped (doc section 6) or, with
   * Remote Control on, the other side answered it first (doc section 10). Its card closes and is never answered from
   * here. True when a card closed.
   */
  private cancelRequest(requestId: string | undefined): boolean {
    const card = this.pendingPermissions().find((p) => p.requestId === requestId);
    if (!card) {
      return false;
    }
    card.state = 'cancelled';
    // With Remote Control on it can be either: the notification of a stopped agent, which follows, says so (agentEnded).
    card.why = this.remoteOn?.() ? 'Answered through Remote Control.' : ASKER_STOPPED;
    card.withdrawnAt = Date.now();
    return true;
  }

  /**
   * A task ended (`task_notification`). If it was a subagent with a card still open, nothing waits for the answer any
   * more: Claude Code withdraws the request first as far as seen, and this is for when it doesn't. A card withdrawn just
   * before because its agent was stopped was not answered through Remote Control. Only the cards of the run that ended
   * change: the notice of an agent's earlier run can come when it runs again and asks (doc section 6). With a run not
   * known they stay as they are. True when a card changed.
   */
  private agentEnded(agentId: string, runId: string | undefined, stopped: boolean): boolean {
    if (!runId) {
      return false;
    }
    let changed = false;
    for (const card of this.pieces) {
      if (card.kind !== 'permission' || card.agentId !== agentId || card.runId !== runId) {
        continue;
      }
      if (card.state === 'pending') {
        card.state = 'cancelled';
        card.why = stopped ? ASKER_STOPPED : 'The subagent that asked ended first.';
        changed = true;
      } else if (stopped && card.withdrawnAt !== undefined && card.why !== ASKER_STOPPED && Date.now() - card.withdrawnAt < STOP_NOTICE_MS) {
        card.why = ASKER_STOPPED;
        changed = true;
      }
    }
    return changed;
  }

  /** Marks a tool call declined, and says so; the log records it only as a failed tool result. */
  private denied(toolUseId: string | undefined, name: string | undefined, reason: string | undefined, by: 'mode' | 'ended' | 'restart' | 'oneShot' | 'cli' = 'cli'): boolean {
    const tool = toolUseId ? this.pieces.find((p) => p.kind === 'tool' && p.toolUseId === toolUseId) : undefined;
    if (tool && tool.kind === 'tool') {
      tool.status = 'denied';
    }
    const what = name === 'ExitPlanMode' ? 'the plan' : name === ASK_TOOL ? "Claude's questions" : (name ?? 'a tool');
    const text =
      by === 'mode'
        ? `Declined ${what}: the chat is set to decline what needs approval. Pick "Ask me" in the permission mode to approve it here.`
        : by === 'ended'
          ? `Declined ${what}: the chat was ended, so nobody was there to approve it.`
          : by === 'restart'
            ? `Declined ${what}: Claude Code was being restarted, so it could not be approved.`
            : by === 'oneShot'
              ? `Declined ${what}: this run takes no tool calls.`
              : `Declined ${what}: it needs approval.${reason ? ` (${reason})` : ''}`;
    this.pieces.push({ kind: 'notice', id: this.nextId++, text, tone: 'info', expire: true });
    return true;
  }

  /**
   * A hook's run, as a small notice where it happened in the reply. One that blocked or failed stays until the next
   * message, as an error does, so the reason something stopped is still there once the turn is over; one that only said
   * something goes with its turn (result).
   */
  private hook(ev: Record<string, unknown>): boolean {
    const run = hookRun(ev);
    if (!run) {
      return false;
    }
    if (isSessionStart(run.name)) {
      return this.startHook(run);
    }
    this.pieces.push({ kind: 'notice', id: this.nextId++, text: hookText(run), tone: run.outcome === 'ran' ? 'info' : 'error', hook: run });
    return true;
  }

  /**
   * A SessionStart hook's run (SA-417). Claude Code runs them as the process starts, before it reads the message the
   * chat started it for, and sends each as it finishes. They gather in one row after that message's bubble, the
   * bubble they go with: the log records them just before it, so the log read that drops the bubble shows the row in
   * the logged reply instead, in the same place. It does not go when the turn ends, so nothing above the reader moves
   * then. A start with no bubble before it (a compaction mid-turn) goes with its turn, as other hook lines that only
   * said something do.
   */
  private startHook(run: HookRun): boolean {
    let owner: number | undefined;
    let row: Extract<LivePiece, { kind: 'notice' }> | undefined;
    for (let i = this.pieces.length - 1; i >= 0; i--) {
      const p = this.pieces[i];
      if (p.kind === 'notice' && p.startHooks && !row && i === this.pieces.length - 1) {
        // The row this start's earlier hooks made: nothing came after it yet.
        row = p;
      }
      if (p.kind === 'user' && !p.queued) {
        owner = p.id;
        break;
      }
    }
    if (row) {
      row.startHooks!.push(run);
      return true;
    }
    this.pieces.push({ kind: 'notice', id: this.nextId++, text: '', tone: 'info', startHooks: [run], owner });
    return true;
  }

  private result(ev: Record<string, unknown>, readLog: LogReader | undefined, stopping: boolean): ApplyResult {
    const isError = ev.is_error === true;
    // An interrupted turn ends with an error result (`error_during_execution`, `terminal_reason: "aborted_streaming"`,
    // and an `errors` entry that is a diagnostic, not a message for the user). Stop asked for it, so it is no error.
    const interrupted =
      isError &&
      (this.interrupting || /^aborted/.test(str(ev.terminal_reason) ?? '') || (ev.subtype === 'error_during_execution' && ev.stop_reason == null && !(Array.isArray(ev.errors) && ev.errors.length)));
    this.interrupting = false;
    this.results++;
    // Only a turn that replayed Claude Code's own message and none of the chat's is taken for another's. While the
    // message sent the ordinary way waits for its replay, so is one that also took in a message sent with Send now
    // (SA-529), and one that was stopped or failed (SA-533): that message runs next, so its bubble stays and nothing
    // queued goes ahead of it. But not when the log shows that the turn took that message in too, though its replay never
    // came. The message's own prompt there does not say so: its turn has then begun after this one, before this result was
    // read. A turn with no replay at all may be a local command's, so the chat's, or a task notification's (doc section
    // 1a): it is another's only when the log has that turn's prompt and not the message. The message's record alone cannot
    // tell, since a quick turn's may be written only after its result.
    //
    // The result itself names what started its turn when that was not the chat (`origin`), so no log is needed then. A
    // fork, or a resume, of a session with unfinished background work has such a turn before the message's, with no replay
    // (docs/dev/claude-fork.md section 7).
    const waiting = this.waiting();
    const { own, ordinary } = this.turnReplays;
    const origin = obj(ev.origin);
    const other = this.turnReplays.other || (origin !== undefined && origin.kind !== 'human');
    const log = waiting && !ordinary ? this.lookUp(waiting, readLog) : undefined;
    const foreign = !waiting ? !!other && !own && !isError : !ordinary && (other ? log?.record !== 'takenIn' : !!log && !log.record && log.otherTurn);
    // With a stop still to reach the message, the turn is not taken for its own without a replay: a task notification's
    // that was stopped looks the same, and its prompt may not be in the log yet. That the log has the message as a prompt
    // does not settle it either (above). A result with no `init` before it is of no turn that Claude Code began itself.
    // Nor is one of a command that Claude Code answered itself (`/context`): it asked no model and still has a result.
    const local = !isError && ev.num_turns === 0 && !!(str(ev.local_command) || str(ev.result)) && !!waiting?.text.trim().startsWith('/');
    const unsure = stopping && this.opened && !!waiting && !foreign && !ordinary && !local && log?.record !== 'takenIn';
    this.turnReplays = {};
    this.opened = false;
    this.afterOther = foreign || unsure;
    this.judgedAt = Math.max(this.judgedAt, this.turnAt);
    const end: TurnEnd = {
      isError: isError && !interrupted,
      error: isError && !interrupted ? resultError(ev) : undefined,
      cost: turnCost(ev),
      durationMs: typeof ev.duration_ms === 'number' ? ev.duration_ms : undefined,
      interrupted,
      ...(foreign ? { foreign } : {}),
      ...(unsure ? { unsure } : {}),
      ...(interrupted && !unsure && !foreign && waiting && !waiting.uuid && !ordinary && !log?.record ? { unread: true } : {}),
    };
    // Claude Code is no longer waiting on a card of the main session's still open: it can no longer be answered. A
    // subagent's stays, since one in the background goes on without the turn and still waits for the answer. Claude Code
    // withdraws the request when the agent is stopped, with the turn or by itself (doc section 6).
    this.abandonPending('The turn ended before it was answered.', true);
    // A late replay of a message taken as answered comes, if at all, before the next turn ends.
    this.settled = [];
    for (const p of this.pieces) {
      if ('streaming' in p) {
        p.streaming = false;
      }
      // What never got a uuid goes at the next log read: the log has the turn by then. So do its answered cards, and a
      // subagent's once it is answered (forget). A
      // SessionStart row goes with its bubble, not here (startHook), unless it has none.
      if (
        p.kind === 'permission' ||
        (p.kind !== 'notice' && !p.uuid) ||
        (p.kind === 'notice' && (p.hook?.outcome === 'ran' || (!!p.startHooks && p.owner === undefined)))
      ) {
        p.expire = true;
      }
    }
    for (const p of this.pieces) {
      if (p.kind === 'user' && (p.queued || (p.early && !p.uuid) || ((foreign || unsure) && !p.uuid))) {
        // A user message still waiting stays: it is the next turn. So does one sent with Send now that this turn did not
        // take in: Claude Code runs it next (doc section 1). And one sent while Claude Code ran, or may have run, a turn of
        // its own first.
        p.expire = undefined;
      } else if (p.kind === 'user' && p.early) {
        // One this turn took in goes at the next log read, which has it as a queued command, whatever uuid that names.
        p.expire = true;
      }
    }
    if (end.isError && end.error) {
      this.notice(end.error, 'error');
    }
    return { changed: true, turnEnd: end };
  }

  /**
   * The log was read: drops what it now records (by uuid) and what was waiting for it. `logText` is the raw log.
   * True when anything was dropped.
   */
  forget(logText: string): boolean {
    this.claimLogged(logText);
    const before = this.pieces.length;
    this.pieces = this.pieces.filter((p) => {
      if (p.kind === 'notice') {
        // Declined-tool notes go with their turn; errors stay until the next message.
        return !p.expire;
      }
      if (p.kind === 'permission') {
        // A card stays while it is open. Once answered it goes as soon as the log has its call's result, which the
        // transcript above then shows, so what Claude writes next lands below it, not below the answered card (SA-227).
        // A card whose call the log never answers (no tool use id) goes with its turn.
        return p.state === 'pending' || (!p.expire && !this.resultLogged(p.toolUseId, logText));
      }
      if (p.uuid) {
        const early = p.kind === 'user' && p.early === true;
        const gone = this.inLog(p.uuid, logText, p.kind === 'user' && p.guessed) || (early && !!p.expire);
        if (gone && p.kind === 'user') {
          this.logged.add(p.uuid);
        }
        return !gone;
      }
      return !p.expire;
    });
    this.dropOrphanStartHooks();
    this.reportUnlogged(logText);
    return this.pieces.length !== before;
  }

  /**
   * A SessionStart row whose bubble went (logged, or taken back) goes with it (startHook): by the read that drops the
   * bubble, the log has the hooks that came before it, and the logged reply shows them in the row's place.
   */
  private dropOrphanStartHooks(): void {
    const users = new Set(this.pieces.filter((p) => p.kind === 'user').map((p) => p.id));
    this.pieces = this.pieces.filter((p) => !(p.kind === 'notice' && p.startHooks && p.owner !== undefined && !users.has(p.owner)));
  }

  /**
   * Replay uuids a text match stood in for (claimLogged), with the record taken instead, until the log settles whether
   * the replay's uuid was missing from it or the read only came before its record was written.
   */
  private readonly unlogged = new Map<string, { record: string; results: number }>();

  /** How many results (turn ends) came so far; a bubble notes how many had come when its replay did (replayedAt). */
  private results = 0;

  /**
   * Says in the output when a prompt's replay named a uuid the log does not have (SA-195). A read that came before the
   * record was written also leaves the uuid out, so this waits for a read after the prompt's turn ended, when Claude
   * Code has long logged the prompt (doc section 1): a uuid found by then was a premature read, not worth a line.
   */
  private reportUnlogged(logText: string): void {
    for (const [uuid, u] of this.unlogged) {
      if (this.inLog(uuid, logText)) {
        this.unlogged.delete(uuid);
      } else if (this.results > u.results) {
        this.unlogged.delete(uuid);
        this.log?.(`A prompt's replay named ${uuid}, which the log does not have; its record there is ${u.record}.`);
      }
    }
  }

  /**
   * Whether the log records a piece by its uuid. A message that a running turn took in at a tool result is logged as a
   * queued command whose `source_uuid` is the uuid its replay named (doc section 1), with no user record of its own. That
   * is one sent with Send now, or one sent the ordinary way that a turn of Claude Code's own took in (section 1a, SA-534).
   *
   * `guessed`: the piece got the uuid from a replay whose text was not its own. That replay can be of a message from
   * elsewhere, which the turn took in while this one still waits, and the queued command is then that other message's.
   * Dropped by it, a message that never ran showed nowhere. So such a piece goes only by a record's own uuid.
   */
  private inLog(uuid: string, logText: string, guessed = false): boolean {
    return logText.includes(`"${this.logKey}":"${uuid}"`) || (!guessed && logText.includes(`"source_uuid":"${uuid}"`));
  }

  /**
   * Whether the log has the result of the tool call `toolUseId`, which Claude Code logs as a `type: "user"` record
   * whose `message.content` holds a `tool_result` block naming the call by `tool_use_id`. Other records use that key
   * too: a `data-flow-records` record names an MCP or SendMessage call before the call has run, and an
   * `api-request-blob` echoes results. So a bare text match dropped an answered MCP card while its call still ran
   * (SA-230). The key order inside a tool_result block varies, so rather than a text pattern this parses each line
   * that names the id and checks its shape. A line that does not parse (one still being written) does not count; the
   * card then waits for the next read or its turn's end. False for no id, and for Copilot CLI's log, which never has
   * the key.
   */
  protected resultLogged(toolUseId: string | undefined, logText: string): boolean {
    if (!toolUseId) {
      return false;
    }
    const needle = `"tool_use_id":"${toolUseId}"`;
    let at = logText.indexOf(needle);
    while (at !== -1) {
      const start = logText.lastIndexOf('\n', at) + 1;
      const newline = logText.indexOf('\n', at);
      const end = newline === -1 ? logText.length : newline;
      if (isToolResultRecord(logText.slice(start, end), toolUseId)) {
        return true;
      }
      at = newline === -1 ? -1 : logText.indexOf(needle, end);
    }
    return false;
  }

  /** Where the chat writes what it noticed (ClaudeChat's output channel), if anywhere. */
  log?: (line: string) => void;

  /**
   * Prompts the log shows that were dropped from the pending part, by uuid, so their replay, which may come later
   * (claimLogged), does not name another bubble.
   */
  protected readonly logged = new Set<string>();

  /**
   * Claude Code logs a prompt as its turn starts but replays it, with its uuid, only just before the first assistant
   * message (doc section 1), and the reply's own record may come only as the reply ends. A log read in between showed
   * the prompt twice, logged and pending, for the rest of the reply. So a sent bubble still without a uuid takes the
   * uuid of the first user record logged since it was sent (CLAIM_SLACK_MS before, for clock rounding) with the same
   * text, not taken by another; forget then drops it. Only the log's tail is read: records are appended, so the scan
   * stops at the first record older than the oldest such bubble (or after CLAIM_MAX_LINES lines).
   *
   * A sent bubble whose uuid the log does not have is matched the same way (SA-195). The replay's uuid is the one the
   * log gives the prompt's record (doc section 1), and forget drops a bubble by it. When the two differ, nothing else
   * ever dropped the bubble: each prompt showed again below the reply, logged and pending, one more after every turn.
   * The log's record is what the page shows, so it decides, whatever the replay named. The text matched is the one typed
   * or, once the replay came, the one it echoed: a message that starts with a skill is logged as its echo, not as typed.
   *
   * One record can be of several messages that ran as one turn (joinedAs): all of them take its uuid (SA-529). A skill or
   * command with no replay yet is matched by its tags (commandAs), as its replay is.
   *
   * An image sent with no text is matched by a record with no text either and the same image data, all of its images in
   * the same order (sameMessage), dated no earlier than it was sent (claimFrom) and not of a message Claude Code put in
   * itself. Each such record is of one message, the first sent. One that Claude Code scaled down has other data in the
   * log, so only its replay names its record (user).
   *
   * `decide`: whether this message ran hangs on this read (lookUp), so it goes through all of `logText`, a part of the
   * log that is short enough. A queued command that no message sent with Send now claims can then be this one's.
   */
  private claimLogged(logText: string, decide?: UserPiece): void {
    if (this.logKey !== 'uuid') {
      return;
    }
    const waiting = this.pieces.filter(
      // A message sent with Send now keeps its own rules (forget): its record is a queued command, logged later. One sent
      // the ordinary way can have such a record too (inLog); it must not take the record of a later one with its text.
      // One whose uuid is a guess still looks for its own record, but not when a message's fate hangs on this read: it
      // could take that message's record, which would then come back to the box though its turn had begun.
      (p): p is UserPiece => p.kind === 'user' && !p.queued && p.sentAt !== undefined && (!p.uuid || (!p.early && !this.inLog(p.uuid, logText, p.guessed && !decide))),
    );
    if (!waiting.length) {
      return;
    }
    // Back to one taken as answered too, so it finds its own record and not that of the same text sent again since.
    const since = Math.min(...waiting.map((p) => p.sentAt!), ...this.settled.map((m) => m.at)) - CLAIM_SLACK_MS;
    const taken = new Set<string>(this.logged);
    for (const p of this.pieces) {
      if (p.kind === 'user' && p.uuid) {
        taken.add(p.uuid);
      }
    }
    // `queued`: a queued command, a message that a running turn took in: one sent with Send now (SA-136), or `decide`. It
    // has no user record (doc section 1). Its uuid is the replay's, `source_uuid`, so that replay names no other bubble.
    const records: { uuid: string; text: string; pictures?: string[]; at: number; queued?: boolean }[] = [];
    let end = logText.length;
    for (let n = 0; end > 0 && (decide || n < CLAIM_MAX_LINES); n++) {
      const start = logText.lastIndexOf('\n', end - 1) + 1;
      const line = logText.slice(start, end).trim();
      end = start - 1;
      const at = Date.parse(/"timestamp":"([^"]+)"/.exec(line)?.[1] ?? '');
      if (Number.isNaN(at)) {
        continue;
      }
      if (at < since) {
        if (decide) {
          continue;
        }
        break;
      }
      if (!line.includes('"user"') && !line.includes('"queued_command"')) {
        continue;
      }
      let rec: Record<string, unknown> | undefined;
      try {
        rec = obj(JSON.parse(line));
      } catch {
        // A torn line: skipped, as everywhere.
        continue;
      }
      const a = rec?.type === 'attachment' ? obj(rec.attachment) : undefined;
      if (a && a.type === 'queued_command' && a.commandMode === 'prompt' && a.isMeta !== true && rec?.isMeta !== true && (a.origin == null || obj(a.origin)?.kind === 'human')) {
        const uuid = str(a.source_uuid) ?? str(rec?.uuid);
        const text = promptText(a.prompt).trim();
        const pictures = picturesAlone(a.prompt);
        if (uuid && !taken.has(uuid) && (text || pictures)) {
          records.unshift({ uuid, text, pictures, at, queued: true });
        }
        continue;
      }
      const uuid = str(rec?.uuid);
      if (!rec || rec.type !== 'user' || rec.isMeta === true || !uuid || taken.has(uuid)) {
        continue;
      }
      const content = obj(rec.message)?.content;
      if (Array.isArray(content) && content.some((b) => obj(b)?.type === 'tool_result')) {
        continue;
      }
      const text = promptText(content).trim();
      const pictures = picturesAlone(content);
      if (text || (pictures && ownReplay(rec))) {
        records.unshift({ uuid, text, pictures, at });
      }
    }
    // Replayed ones whose uuid the log lacks. Messages that ran as one turn have one replay, so they take one record.
    const recordOf = new Map<string, string>();
    for (const p of waiting) {
      if (!p.uuid) {
        continue;
      }
      const replayed = p.uuid;
      const record =
        recordOf.get(replayed) ??
        records.find((x) => !taken.has(x.uuid) && !x.queued && (sameMessage(x, p) || x.text === p.echo) && x.at >= claimFrom({ text: p.text, at: p.sentAt! }))?.uuid;
      if (record) {
        recordOf.set(replayed, record);
        // Its replay's uuid stays known, so a later event naming it lands on no other bubble.
        this.logged.add(replayed);
        this.unlogged.set(replayed, { record, results: p.replayedAt ?? this.results });
        p.uuid = record;
        // The record has its text, so the uuid is its own now, whatever the replay was of.
        p.guessed = undefined;
        p.replayedAt = undefined;
        taken.add(record);
      }
    }
    // The ones with no replay yet, record by record in the log's order.
    for (const r of records) {
      if (!taken.has(r.uuid)) {
        const sent = this.sent().filter((m) => (!r.queued || m.early) && r.at >= claimFrom(m));
        // The bubbles shown first: one taken as answered may have no record at all, and must not take a bubble's.
        const bubbles = sent.filter((m) => m.bubble);
        const command = commandAs(r.text, bubbles);
        const ranAs = (of: SentMessage[]) => (r.pictures ? of.filter((m) => sameMessage(r, m)).slice(0, 1) : joinedAs(r.text, of));
        const shown = command ? [command] : ranAs(bubbles);
        const named = shown.length ? shown : ranAs(sent);
        this.nameSent(named, r.uuid);
        if (r.queued && named.length) {
          this.takenIn.add(r.uuid);
        } else if (r.queued && decide && !decide.uuid && r.at >= claimFrom({ text: decide.text, at: decide.sentAt! }) && sameMessage(r, decide)) {
          // From here on it goes by the rules of one sent with Send now that a turn took in.
          decide.uuid = r.uuid;
          decide.early = true;
          this.takenIn.add(r.uuid);
        }
      }
    }
  }

  /** A turn's notes to drop at the next log read (an interrupted or crashed turn). */
  expireAll(): void {
    // The next turn runs in a new process: what this one replayed says nothing about it.
    this.turnReplays = {};
    this.opened = false;
    this.afterOther = false;
    this.judgedAt = Date.now();
    for (const p of this.pieces) {
      if (p.kind !== 'notice' && !(p.kind === 'user' && (p.queued || (p.early && !p.uuid))) && !(p.kind === 'permission' && p.state === 'pending')) {
        p.expire = true;
      }
    }
  }
}

// ---------- the process ----------

/** The parts of a child process the chat uses; a fake in tests. */
export interface ChatChild {
  stdin: { write(s: string): unknown; end(): unknown; on(event: 'error', f: (err: Error) => void): unknown } | null;
  stdout: { on(event: 'data', f: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(event: 'data', f: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'exit' | 'close', f: (code: number | null, signal: string | null) => void): unknown;
  on(event: 'error', f: (err: Error) => void): unknown;
  kill(): unknown;
  pid?: number;
}

/**
 * Starts a claude process. `env`, when given, holds variables to add to the inherited environment (see chatEnv);
 * without it the process inherits the environment unchanged.
 */
export type Spawner = (exe: string, args: string[], cwd: string | undefined, env?: Readonly<Record<string, string>>) => ChatChild;

/**
 * What turns on Claude Code's file checkpoints for a print/stream-json process (docs/dev/rewind-and-checkpoints.md):
 * no flag or setting does. Without it, edits the process makes can never be rewound later, not by `rewind_files` and
 * not by `/rewind` after Continue in terminal. The chat process gets it; one-shot runs and probes, which make no
 * edits, do not.
 */
export const FILE_CHECKPOINT_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1' };

/**
 * The environment for a spawn: `base` (the inherited one) with `extra` added. A variable the user already has set in
 * `base` keeps their value, so an explicit `CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=0` stays 0. A user's
 * `CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING` passes through untouched, and Claude Code lets it win. `base` is not changed.
 */
export function chatEnv(base: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>>, platform: string = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  // Windows variable names ignore case, and a copy of process.env keeps whatever case the user set.
  const fold = platform === 'win32';
  const have = new Set(Object.keys(env).filter((k) => env[k] !== undefined).map((k) => (fold ? k.toUpperCase() : k)));
  for (const [name, value] of Object.entries(extra)) {
    if (!have.has(fold ? name.toUpperCase() : name)) {
      env[name] = value;
    }
  }
  return env;
}

export interface ChatOptions {
  /**
   * The session to resume. Undefined for a new session (doc section 15): the first process starts without `--resume`,
   * and once its `init` names the session (onSessionId), every later process resumes that id.
   */
  sessionId: string | undefined;
  /**
   * A new session's id, from the first `init` that names one; called once. A fork's comes also when its log is found, and
   * again, maybe with another id, when the process that named it ended before there was a fork.
   */
  onSessionId?: (sessionId: string) => void;
  /**
   * The new session is a fork of another (SA-737; no `sessionId` then). Asked at each start until the fork is known to be
   * there, so that however a process ends there is one fork or none.
   */
  fork?: ForkSource;
  /** Whether a process of this chat whose exit was never reported is still there; a fake in tests. */
  isAlive?: (pid: number) => boolean;
  /** Where to start the process: the executable and the session's folder, or why it cannot start. Asked at each start. */
  launch: () => { exe: string; cwd?: string } | { error: string };
  /** The mode the chat starts in, passed as --permission-mode. Not used when settingsMode is given. */
  mode: PermissionMode;
  /**
   * The chat follows Claude Code's own settings (FOLLOW_CLAUDE_CODE, SA-86): every process starts with no
   * --permission-mode until the user picks a mode. This is the --permission-mode value those settings give (`default`
   * when they name none), which the picker shows until a process's first `init` reports the one it really runs in.
   */
  settingsMode?: string;
  /** What those settings give now, asked at each start while following them. */
  settingsNow?: () => string;
  /** The picker shows another mode, as those settings changed. Called before the process that runs in it starts. */
  onShownMode?: () => void;
  /** A process that had sent its `init` is gone. */
  onRanAndExited?: () => void;
  /**
   * When `mode` is Plan: the mode the picker showed before Plan was picked, if the tab knows it. A plan card's main
   * approve button goes back to it (SA-186); setMode keeps it up to date from then on.
   */
  beforePlan?: PermissionMode;
  /** The model the user picked (`--model` on every start); none leaves it to Claude Code, and no `--model` is passed. */
  model?: string;
  /** The effort level the user picked (`--effort` on every start); none leaves it to Claude Code, and no `--effort` is passed. */
  effort?: string;
  /** The Claude Code agent a new session starts as: `--agent` on its first process only (chatArgs). */
  agent?: string;
  /** The name a new session starts with: `--name` on its first process only (chatArgs). Continue in New Session's. */
  name?: string;
  spawn: Spawner;
  /**
   * Start each process with FILE_CHECKPOINT_ENV, so its edits can be rewound later. On unless false: the chat wants it,
   * and a one-shot run (runOneShot), which makes no edits, turns it off.
   */
  fileCheckpoints?: boolean;
  /** The live pieces or the status changed. */
  onChange: () => void;
  /** Messages that were taken back unsent (Stop, or a process that would not start), for the message box. */
  onUnsent: (texts: string[], images?: ChatImage[]) => void;
  /**
   * Messages for a subagent that were taken back unsent (sendToSubagent), for the run's own view; they never go to
   * onUnsent. Without it they are dropped, with a log line.
   */
  onRelayUnsent?: (relays: RelayUnsent[]) => void;
  /** Diagnostics: stderr, spawns and exits. */
  log: (line: string) => void;
  /**
   * Reads the end of the session's log at once, to tell whether a message ran when the process's output does not: as it
   * dies, or as a turn ends with nothing replayed (LiveChat.takeBackWaiting). Without it such a message counts as run.
   */
  readLog?: LogReader;
  /**
   * Appended to chatArgs on every start, e.g. a keep-warm ping's `--no-session-persistence --max-turns 1`. The CLI
   * takes the last of a repeated option, so a `--permission-mode` here overrides the one chatArgs gives.
   */
  extraArgs?: string[];
  /**
   * Asked at every start, for options that go first on its command line: the agent vault server's `--mcp-config`
   * (SA-430), built again each time so a changed setting applies to the next process. `--mcp-config` is variadic, so
   * these go before chatArgs' first option, never last.
   */
  startArgs?: () => readonly string[];
  /**
   * A `get_settings` reply's `response` (SA-622), and the file startArgs gave with `--settings`: each process that got one
   * is asked once, as it starts. A returned text says that Claude Code refused the file. The chat then stops the turn, when
   * one runs (`running`), and shows the text.
   */
  onSettings?: (response: unknown, file: string, running: boolean) => string | undefined;
  /**
   * Every permission request is declined at once with this message, whatever the mode: no card is ever shown. For a
   * run nobody watches (a keep-warm ping).
   */
  declineAll?: string;
  /** A process reported its `init`: the model it runs on, so a caller can stopNow() a run on the wrong one. */
  onInit?: (init: { permissionMode?: string; model?: string; agentVault?: string }) => void;
  /** A turn ended: its result, the model `init` reported, and the usage of each API request it made. */
  onTurnEnd?: (turn: TurnReport) => void;
  /** Claude Code refused to start on the session, for the reason `why` in its own words. The chat has said so already. */
  onStartRefused?: (why: string) => void;
  /**
   * The plan's usage limits, from a `rate_limit_event` or a `get_usage` reply (doc section 11). When set, the chat also
   * asks for them after a turn ends, at most once every USAGE_ASK_MS, since the event comes only when they change.
   */
  onLimits?: (limits: UsageLimits) => void;
  /**
   * What a `get_usage` reply, with what the process's `initialize` reply (or its turn's `init`) said about the account,
   * tells about how the login is billed (doc section 11, SA-160): a plan, or a login billed through the API or by
   * usage. Not called when that does not decide it. Only asked for when onLimits is set.
   */
  onBilling?: (billing: BillingInfo) => void;
  /**
   * A `get_usage` reply that decided nothing came from a login that plainly uses no API key (a setup-token
   * subscription, noApiKeyInUse): the login is a plan, whatever billing was learned earlier. Only asked for when
   * onLimits is set.
   */
  onNoApiKey?: () => void;
  /**
   * The slash commands and skills a turn's `init` listed (doc section 18), for the message box's `/` menu. When set,
   * each process is also sent `initialize` as it starts, and the lists carry the descriptions, argument hints and
   * aliases its reply gave; without a reply (an older CLI, a refusal) they are names only.
   */
  onCommands?: (commands: ReportedCommands) => void;
  /** EARLY_TURN_WAIT_MS, shorter in tests. */
  earlyTurnWaitMs?: number;
  /** EFFORT_REPLY_WAIT_MS, shorter in tests. */
  effortReplyWaitMs?: number;
  /** REWIND_REPLY_WAIT_MS, shorter in tests. */
  rewindReplyWaitMs?: number;
}

/** One finished turn, for onTurnEnd. */
export interface TurnReport extends TurnEnd {
  /** The model the process's `init` reported. */
  model?: string;
  /** Each main-thread API request of the turn, in order, with its latest usage. */
  requests: RequestUsage[];
}

export interface ChatStatus {
  /** A process is up. */
  running: boolean;
  /** A turn is in flight. */
  busy: boolean;
  /** Messages waiting for the running turn to end. */
  queued: number;
  /** Send now is offered on queued messages (Claude Code only, while a turn runs; SA-136). */
  sendNow?: boolean;
  /** Permission cards waiting for the user's answer. What asked is held until then: the turn, or a background subagent. */
  awaiting?: number;
  /** Copilot CLI only: the running turn is one it started itself, when something in the background ended. */
  ownTurn?: boolean;
  /** Copilot CLI only: what it has running in the background, which holds no message up. */
  background?: BackgroundTask[];
  /**
   * The permission mode: a PermissionMode for Claude Code, a CopilotMode (copilotChat.ts) for Copilot CLI. A Claude Code
   * chat that follows its settings can also be in a mode the picker has no entry for (`dontAsk`, `bypassPermissions`),
   * named as the CLI names it.
   */
  mode: string;
  /**
   * Claude Code only: no mode was picked, so the chat runs with no --permission-mode and `mode` is what Claude Code's own
   * settings give (SA-86).
   */
  modeFromSettings?: boolean;
  /** The chat was ended during a turn: the reply finishes, then the process exits. */
  finishing?: boolean;
  /** Claude Code only: Stop was pressed, or refused settings stopped the turn, and what it stops has not ended yet. */
  stopping?: boolean;
  /** The last finished turn. */
  lastTurn?: { cost?: number; durationMs?: number; error?: boolean; interrupted?: boolean };
  /** Remote Control on the process (Claude Code only). */
  remote?: RemoteState;
  /** What the model picker shows (Claude Code only): the model picked, else the one the process last reported. */
  model?: string;
  /** The full name of the model the process last reported, by `init` or a `set_model` reply. */
  modelId?: string;
}

/**
 * What a transcript tab needs of its chat, whichever CLI runs it: ClaudeChat (one long-lived Claude Code process) or
 * CopilotChat (one Copilot CLI process per turn).
 */
export interface SessionChat {
  readonly live: { pieces: LivePiece[]; forget(logText: string): boolean };
  readonly status: ChatStatus;
  /** A turn is running (including one finishing after the chat was ended). */
  readonly replying: boolean;
  /** The running process's pid. */
  readonly pid: number | undefined;
  /** A process is up or a turn is pending: the session has a writer. */
  readonly active: boolean;
  /** When this chat last heard from its process; its own writes to the log are not another writer's. */
  readonly lastActivity: number;
  /**
   * `images` go with the message; only a CLI that takes them (Claude Code) is given any. So does `context`, the editor
   * context's blocks (SA-345).
   */
  send(text: string, images?: ChatImage[], context?: SentContext): void;
  /**
   * The user's answer to a permission card, `scope` `session` (or `true`) for "Allow for this session" and `project` for
   * "Always allow"; false when nothing was waiting on it. A plan card is approved into `planMode` (SA-186), Ask me when
   * none is given.
   */
  answer(requestId: string, allow: boolean, scope?: AllowScope | boolean, planMode?: PlanApproveMode): boolean;
  /**
   * The user's answers on a question card (AskUserQuestion), as the page sent them; false when nothing was waiting on
   * it or they do not answer every question. Only a CLI that asks such questions implements this.
   */
  answerQuestions?(requestId: string, picks: unknown): boolean;
  /**
   * Deny with note on a permission card: denies it with the user's note in the message Claude gets; false when nothing
   * was waiting on it. Only a CLI whose cards take a deny message implements this.
   */
  denyWithNote?(requestId: string, note: unknown): boolean;
  /**
   * Allow with my edits on an Edit, MultiEdit or Write card (SA-123): allows it once with the answer's `input`, the
   * user's version of the call, or denies it when the user `kept` the file as it is; false when nothing was waiting on
   * it. Only a CLI whose cards take an `updatedInput` implements this.
   */
  allowEdited?(requestId: string, answer: EditedAnswer): boolean;
  /** Stop: ends the running turn; messages still waiting go back to the message box. */
  interrupt(): void;
  /**
   * Takes one message still waiting out of the queue, by its bubble's id (LivePiece `id`), and leaves the running turn
   * alone: the message and its images, or undefined when it is no longer waiting. Edit and Remove on a queued bubble
   * (`action`). One with `relay` set has gone back to its run's view and is not for the message box.
   */
  takeQueued(id: number, action?: 'edit' | 'remove'): ChatMessage | undefined;
  /**
   * Send now on a queued bubble (SA-136): that message leaves the queue and goes to the running process at once; false
   * when it is no longer waiting or Send now is not offered (status.sendNow). Only a CLI that keeps one process across
   * turns (Claude Code) implements this.
   */
  sendNow?(id: number): boolean;
  setMode(mode: string): void;
  /** A new model, from the next turn. Only a CLI whose model can be picked here (Claude Code) implements this. */
  setModel?(model: string): void;
  /**
   * A new effort level from the next turn, or none for Claude Code's own. Only a CLI whose effort can be picked here
   * (Claude Code) implements this.
   */
  setEffort?(effort: string | undefined): void;
  /** Turns Remote Control on (starting the process if none is up) or off. Only a CLI that has it implements this. */
  setRemoteControl?(on: boolean): void;
  /** Ends the chat and lets a running turn finish. Resolves once its process has exited. */
  end(graceMs?: number): Promise<void>;
  /** Ends the chat now, stopping a running turn. */
  stopNow(graceMs?: number): Promise<void>;
  /** The window is closing: a running turn gets `turnGraceMs` to finish. */
  dispose(turnGraceMs?: number, graceMs?: number): Promise<void>;
}

/** How long a closing process gets to exit after its stdin closes before it is killed. */
const CLOSE_GRACE_MS = 3000;
/** How long to wait for the exit after a kill before giving up on hearing it. */
const KILL_WAIT_MS = 1000;
/** Window close: how long a running turn may carry on before it is interrupted. */
const TURN_GRACE_MS = 1500;
/**
 * How long a closing process with Remote Control on gets to answer the `enabled: false` sent before its stdin closes.
 * Without it the log keeps a stale `bridge-session` record (doc section 10).
 */
const REMOTE_OFF_WAIT_MS = 1000;
/** After a turn, the chat asks for the usage limits only if it last asked longer ago than this. */
export const USAGE_ASK_MS = 30_000;
/**
 * After a `result` with a message sent with Send now still not taken in, how long the chat waits for the `init` of the
 * turn Claude Code runs for it (doc section 1: it starts straight after) before it takes the turn as over.
 */
export const EARLY_TURN_WAIT_MS = 10_000;

/**
 * How long an `apply_flag_settings` effort request may go unanswered before the chat takes it as refused and restarts
 * the process between turns (doc section 16a). A CLI that knows it answers at once; one that does not is expected to
 * answer with an error, as older ones do for `get_usage`, and this covers one that stays silent instead. Long enough
 * for a process that is still starting up.
 */
export const EFFORT_REPLY_WAIT_MS = 10_000;

/**
 * How long a rewind request may go unanswered before the chat gives up on it and says so. Claude Code answers both at
 * once when idle; this is long enough for a process the rewind itself started, which is still starting up.
 */
export const REWIND_REPLY_WAIT_MS = 20_000;

/** Why Rewind is not offered while a turn runs: the CLI is never asked mid-turn. */
export const REWIND_BUSY_REASON = 'Wait for Claude to finish, or press Stop';
/** Why Rewind is not offered while a background subagent's card waits, with no turn running and so no Stop. */
export const REWIND_CARD_REASON = 'Answer the card that waits first';
/** Why Rewind is not offered while messages wait to be sent: a rewind would put them on a branch they were not typed on. */
export const REWIND_QUEUED_REASON = 'Send or remove the queued messages first';
/** Why Rewind is not offered while another one is under way. */
export const REWIND_IN_FLIGHT_REASON = 'A rewind is already under way';
/** Why Rewind is not offered while the chat is ending or restarting. */
export const REWIND_ENDING_REASON = 'Wait for the chat to finish ending';

/**
 * One chat: a `claude` process kept between turns, the messages waiting for it, and what the tab shows meanwhile.
 * Messages go one turn at a time; one typed during a turn waits here (shown as queued) until the turn's `result`, so a
 * mode change can restart the process between turns. Send now (sendNow) writes one of them early, on the user's say. Stop sends the interrupt control request and never kills; the
 * process is killed only when it will not exit after its stdin closes.
 *
 * Ending the chat during a turn lets the turn finish: stdin stays open until its `result` (so tool requests are still
 * answered and Stop can still interrupt it), then closes, and the process exits.
 */
export class ClaudeChat implements SessionChat {
  readonly live = new LiveChat();
  private child?: ChatChild;
  private childStartedAt?: number;
  private queue: ChatMessage[] = [];
  private busy = false;
  /** A permission-mode change needs a new process after the running turn; a mode the process switched to may cancel it. */
  private restartAfterTurn = false;
  /**
   * The running process did not take the effort picked (refused, or no reply), or Default was picked after it was given
   * a level: it restarts after the running turn, with the picked `--effort` or none. Kept apart from restartAfterTurn,
   * so that no permission-mode change cancels it (SA-177).
   */
  private effortRestart = false;
  private closing?: Promise<void>;
  /** Closes stdin and arms the kill timer; waiting for the running turn's result while it is set. */
  private letGo?: () => void;
  /**
   * Processes the chat let go of when their exit was not reported KILL_WAIT_MS after the kill (close). They are done
   * with as if they had exited: their late output and exit touch nothing, so the next message starts a new process.
   */
  private abandoned = new WeakSet<ChatChild>();
  /** The abandoned processes whose exit has not been heard yet: they may still be alive, and are still this chat's (pids). */
  private lingering = new Set<ChatChild>();
  /** How long the process gets to exit after its stdin closes. */
  private graceMs = CLOSE_GRACE_MS;
  private disposed = false;
  private stdout = '';
  private stderrTail: string[] = [];
  /** The running process said on stderr that it does not know HOOK_EVENTS_FLAG (startWithoutHookEvents). */
  private hookEventsRefused = false;
  private lastTurn?: ChatStatus['lastTurn'];
  private requestSeq = 0;
  /** stop_task requests waiting for their task's notification, by task id (stopTask). */
  private readonly stops = new Map<string, { done: Promise<StopTaskResult>; settle: (r: StopTaskResult) => void }>();
  /**
   * The message of the running turn, and whether the process has begun a turn since it was sent (beginsTurn): its own, or
   * one of Claude Code's ahead of it. Until then nothing says that Claude Code took the message in.
   */
  private inFlight?: ChatMessage;
  private began = false;
  /** When this chat last heard from its process; its own writes to the log are not another writer's. */
  lastActivity = 0;
  /** When the chat was made: a chat whose process never started has no lastActivity. */
  private readonly madeAt = Date.now();
  /** Every reply this chat's processes said on stdout, by the id the log has it under (replyId). */
  private readonly ownReplies = new Set<string>();
  private repliedAt = 0;
  /** The mode the picker shows: the one picked, or one the running process switched itself to (followCliMode). */
  mode: PermissionMode;
  /**
   * The mode the next process starts in: the newest one, whether the user picked it, a plan was approved into it, or
   * Claude Code changed to it (SA-829). Only an "Allow for this session" grant's ends with its process (doc section 6a).
   */
  private next: PermissionMode;
  /** The CLI mode an "Allow for this session" grant switched the last process to. */
  private grantedMode?: string;
  /** No process has run in the mode the user picked last. */
  pickPending = true;
  /** The user picked a mode: in this chat, or before it in the session, and a process has run in it. */
  picked = false;
  /** A process of this chat has run in a mode the user picked, though a newer pick may wait (pickPending). */
  private ranPicked = false;
  private startedPicked = false;
  /** When the user last picked the mode the process was in already: no turn says so. */
  private pickedAt = 0;
  /**
   * No mode was picked: every process starts with no --permission-mode, and Claude Code's settings decide (SA-86).
   * Picking a mode ends it for the rest of the chat.
   */
  private following: boolean;
  /**
   * While following: the --permission-mode value Claude Code's settings give, as the first `init` of the last process
   * reported it (settingsMode until one has). A new process starts back in it.
   */
  private settingsMode = 'default';
  /** What the settings files gave when they were last asked (settingsNow). */
  private settingsRead?: string;
  /** The process's first `init` is still to come, and the chat is following: that report is the settings' mode. */
  private settingsInitPending = false;
  /** While following: the mode the process runs in when the picker has no entry for it (`dontAsk`, say). */
  private unlisted?: string;
  /** The --permission-mode the running process was started with, or runs in by Claude Code's settings. */
  private runningCliMode?: string;
  /**
   * The mode the running process's command line asks for (extraArgs included), until its first `init` says which mode it
   * took; cleared then, so only a process that did not take it gets a notice.
   */
  private awaitingInitMode?: string;
  /**
   * The mode the picker showed when the user last picked Plan: a plan card's main approve button goes back to it
   * (SA-186). None while the chat has been in Plan since it started.
   */
  private beforePlan?: PermissionMode;
  /**
   * Claude Code refused Auto in this chat: a process started in it reported another mode, or a plan approved into it
   * left the process in another. Plan cards then offer no Auto (planApproveModes).
   */
  private autoRefused = false;
  /** A plan was approved into this mode: the process's next mode report says whether it took it. */
  private awaitingPlanMode?: string;
  /** The model the running process's `init` reported. */
  private initModel?: string;
  /** The running turn's API requests by message id, for onTurnEnd. */
  private requests = new Map<string, RequestUsage>();
  /** Remote Control on the running process, as the chat bar shows it. */
  private remote: RemoteState = { state: 'off' };
  /**
   * The user turned Remote Control on and has not turned it off. It is per process (doc section 10), so a restart the
   * chat makes itself (a permission-mode change) turns it on again in the new process. An exit the user did not ask
   * for, and End chat, leave it off.
   */
  private remoteWanted = false;
  /** The chat's own `remote_control` requests waiting for their reply, by request id: what each asked for. */
  private remoteRequests = new Map<string, boolean>();
  /** The `enabled: false` sent as stdin is about to close: stdin closes on its reply, or after REMOTE_OFF_WAIT_MS. */
  private remoteOff?: { id: string; timer: ReturnType<typeof setTimeout>; go: () => void };
  /** The chat's own `get_usage` requests waiting for their reply. */
  private usageRequests = new Set<string>();
  /** The running process's `initialize` request, until its reply comes (SA-142). */
  private initializeRequest?: string;
  /** The running process's `get_settings` request, until its reply comes, and the `--settings` file it is about (SA-622). */
  private settingsRequest?: { id: string; file: string };
  /**
   * What a stop is still to reach. An interrupt that Claude Code reads before a turn has begun doesn't stop it (doc section
   * 4), so while this is set each turn that begins gets one of its own (onStdout), one of Claude Code's own ahead of the
   * message included. No message is sent into a turn meanwhile (canSendNow): it would be stopped with it.
   *
   * - `sent`: Stop was pressed with nothing to say that the message sent the ordinary way was running (SA-670). Until
   *   that message's turn has ended. One sent with Send now that runs after it is not stopped.
   * - `all`: everything written by then, until the chat is between turns. The process refused its `--settings` file
   *   while a turn ran (SA-622), or Stop was pressed with only messages sent with Send now still to run.
   */
  private stopping?: 'sent' | 'all';
  /** What the running process's `initialize` reply said about each command. */
  private commandDetails?: Record<string, CommandDetail>;
  /**
   * What the running process's `commands_changed` events said about its MCP prompts, by `mcp__` name (SA-399): each
   * event adds to it, and a later one wins for a name both give.
   */
  private mcpDetails?: Record<string, CommandDetail>;
  /** The list the running process's last `init` gave, for a reply that comes after it. */
  private initCommands?: ReportedCommands;
  /** What the running process said about the login: its `initialize` reply's `account`, or its `init`'s key source. */
  private account?: LoginAccount;
  /** When the chat last asked for the usage limits (0: never). */
  private usageAskedAt = 0;
  /** The model the user picked: every new process starts on it (`--model`), and a running one is switched to it. */
  private pickedModel?: string;
  /** The model the running process last reported, by `init` or a `set_model` reply. Kept after it exits, for the picker. */
  private reportedModel?: string;
  /** A model picked during a turn: `set_model` goes once the turn has ended (doc section 16). `before`: the pick then. */
  private modelAfterTurn?: { before?: string };
  /** The chat's own `set_model` requests waiting for their reply, by request id: the model asked for, and the pick before. */
  private modelRequests = new Map<string, { model: string; before?: string }>();
  /** The effort level the user picked: every new process starts at it (`--effort`), and a running one is set to it. */
  private pickedEffort?: string;
  /** An effort picked during a turn: `apply_flag_settings` goes once the turn has ended (doc section 16a). */
  private effortAfterTurn = false;
  /**
   * Whether the running process was given a level: started with `--effort`, or sent one. False for a process started
   * with no `--effort` and never sent one, which still runs at its settings' level, so Default needs no restart for it.
   */
  private processAtLevel = false;
  /**
   * The chat's own effort requests waiting for their reply, by request id: the level asked for, and the timer that takes
   * the request as refused if no reply comes (EFFORT_REPLY_WAIT_MS).
   */
  private effortRequests = new Map<string, { effort: string; timer: ReturnType<typeof setTimeout> }>();
  /** Effort requests the chat took as refused for want of a reply: a reply that still comes is only logged. */
  private effortGivenUp = new Set<string>();
  /** The chat's own rewind requests waiting for their reply, by request id (rewindRequest). */
  private rewindRequests = new Map<string, (c: ControlReply) => void>();

  /** The session the next process resumes; undefined until a new session's first `init` names it. */
  private sessionId: string | undefined;
  /**
   * There is no fork to make, or it is known to be there: its log was found with a message in it. The `init` alone does
   * not say so, since the log gets the conversation only just after it.
   */
  private forkMade: boolean;
  /** The id the running process was to give the fork; none for a process that resumes it. */
  private forkAsked?: string;
  /** The running process has sent an `init`. */
  private initSeen = false;
  /** The processes that sent an `init`, whichever runs now. */
  private readonly inited = new WeakSet<ChatChild>();
  /**
   * Messages sent with Send now (SA-136), by bubble id, until Claude has taken them in: handed back to the box if the
   * process dies first. Stop leaves them be, since Claude Code keeps a line once written (doc section 1).
   */
  private early = new Map<number, ChatMessage>();
  /**
   * Set between a turn's `result` and the `init` of the turn Claude Code then runs for a message sent with Send now that
   * the turn did not take in. If no `init` comes within EARLY_TURN_WAIT_MS, the turn is over after all (earlyTurnMissed).
   */
  private earlyWait?: ReturnType<typeof setTimeout>;

  constructor(private readonly opts: ChatOptions) {
    this.sessionId = opts.sessionId;
    this.forkMade = !opts.fork || opts.sessionId !== undefined;
    this.live.log = opts.log;
    this.following = opts.settingsMode !== undefined;
    if (opts.settingsMode !== undefined) {
      this.settingsMode = this.settingsRead = opts.settingsMode;
    }
    const start = this.following ? this.settingsPick() : { mode: opts.mode, unlisted: undefined };
    this.mode = start.mode;
    this.next = start.mode;
    this.unlisted = start.unlisted;
    this.pickedModel = isChatModel(opts.model) ? opts.model : undefined;
    this.pickedEffort = isChatEffort(opts.effort) ? opts.effort : undefined;
    this.live.decline = this.mode === 'deny' ? DENY_MESSAGE : undefined;
    this.live.declineAlways = opts.declineAll;
    this.beforePlan = opts.beforePlan;
    this.live.planModes = () => planApproveModes(this.beforePlan, !this.autoRefused);
    this.live.remoteOn = () => this.remote.state !== 'off';
    this.live.restarting = () => !!this.closing;
  }

  get status(): ChatStatus {
    return {
      running: !!this.child && !this.closing,
      busy: this.busy,
      queued: this.queue.length,
      sendNow: this.canSendNow || undefined,
      awaiting: this.live.pendingPermissions().length || undefined,
      mode: this.unlisted ?? this.mode,
      modeFromSettings: this.following || undefined,
      finishing: (this.disposed && this.busy && !!this.child) || undefined,
      stopping: (this.busy && (this.live.interrupting || !!this.stopping)) || undefined,
      lastTurn: this.lastTurn,
      remote: { ...this.remote },
      model: this.pickedModel ?? this.reportedModel,
      modelId: this.reportedModel,
    };
  }

  /**
   * A new model (doc section 16). A running process is switched with the `set_model` control request: at once between
   * turns, or once the running turn has ended, so a turn never changes model halfway. It applies from the next turn,
   * with no restart. Every later process starts with `--model` for it. A refusal (an unknown model) puts the pick
   * back and says why.
   */
  setModel(model: string): void {
    if (this.disposed || !isChatModel(model) || model === this.pickedModel) {
      return;
    }
    const before = this.pickedModel;
    this.pickedModel = model;
    this.opts.log(`Model: ${model}${before ? ` (was ${before})` : ''}.`);
    if (this.child && !this.closing) {
      if (this.busy) {
        // Picked twice in one turn: a refusal goes back to the pick before the first.
        this.modelAfterTurn ??= { before };
      } else {
        this.sendModel(before);
      }
    }
    this.opts.onChange();
  }

  /** The mode the next process starts in; undefined for one of the settings' that the picker has no entry for. */
  get nextMode(): PermissionMode | undefined {
    return this.following && this.settingsPick().unlisted ? undefined : this.next;
  }

  /**
   * The mode the running process has the session in, with a pick waiting for the next one (pickPending). `last`: the one
   * known before, which stands for one that only a grant gave, and tells Decline prompts from Ask me.
   */
  modeBeforePick(last: PermissionMode | undefined): PermissionMode | undefined {
    return this.runningCliMode === undefined || this.runningCliMode === this.grantedMode ? last : pickerMode(this.runningCliMode, last ?? 'ask');
  }

  /** The mode before Plan was picked (SA-186). */
  get modeBeforePlan(): PermissionMode | undefined {
    return this.beforePlan;
  }

  /** A process is up and has sent its `init`, so the session is in this chat's mode. */
  get inSession(): boolean {
    return !!this.child && this.initSeen;
  }

  /** The mode of the "Allow for this session" grant that the last process was left in, if it was. */
  get modeGranted(): PermissionMode | undefined {
    const granted = this.grantedMode;
    return granted !== undefined && this.runningCliMode === granted && cliPermissionMode(this.next) !== granted ? pickerMode(granted, this.next) : undefined;
  }

  /** The user picked a mode, and a process has run in it. */
  get pickUsed(): boolean {
    return this.ranPicked || (this.picked && !this.pickPending);
  }

  /** The model picked (setModel, or `model` at the start), after any refusal put it back. */
  get chosenModel(): string | undefined {
    return this.pickedModel;
  }

  private sendModel(before: string | undefined): void {
    this.modelAfterTurn = undefined;
    const model = this.pickedModel;
    if (!model) {
      return;
    }
    const id = `model-${++this.requestSeq}`;
    this.modelRequests.set(id, { model, before });
    this.write(setModelLine(id, model));
  }

  /** A reply to one of the chat's own `set_model` requests; true when the chat changed. Others are not its. */
  private modelReply(c: ControlReply): boolean {
    const asked = this.modelRequests.get(c.requestId);
    if (!asked) {
      return false;
    }
    this.modelRequests.delete(c.requestId);
    const resolved = str(c.response?.model);
    if (c.ok) {
      this.opts.log(`Claude Code switched to ${resolved ?? asked.model}.`);
      this.reportedModel = resolved ?? this.reportedModel;
      return true;
    }
    this.opts.log(`Claude Code did not switch to ${asked.model}: ${c.error}`);
    if (this.pickedModel === asked.model) {
      this.pickedModel = asked.before;
    }
    const now = this.pickedModel ?? this.reportedModel;
    const why = (c.error ?? '').replace(/\.?\s*$/, '.');
    this.live.notice(`Claude Code did not switch to ${asked.model}: ${why}${now ? ` It stays on ${now}.` : ''}`, 'error');
    return true;
  }

  /**
   * A new effort level, or none for Claude Code's own (doc section 16a). A running process is set to it with the
   * `apply_flag_settings` control request: at once between turns, or once the running turn has ended, so a turn never
   * changes effort halfway. It applies from the next turn, with no restart. Every later process starts with `--effort`
   * for it.
   *
   * Default has no such request: `null` puts Claude Code on the model's own default, not the level its settings give
   * (doc section 16a). So a process that was given a level restarts between turns (at once when idle, else after the
   * turn's `result`) with no `--effort`, and resumes the conversation at its settings' level. One never given a level
   * is already there: a level still waiting for the turn to end is just dropped.
   */
  setEffort(effort: string | undefined): void {
    if (this.disposed || (effort !== undefined && !isChatEffort(effort)) || effort === this.pickedEffort) {
      return;
    }
    const before = this.pickedEffort;
    this.pickedEffort = effort;
    const was = before ? ` (was ${before})` : '';
    const running = !!this.child && !this.closing;
    if (effort === undefined) {
      this.effortAfterTurn = false;
      if (running && this.processAtLevel) {
        this.opts.log(`Effort: default${was}: restarting Claude Code between turns so it runs at its settings' level.`);
        this.effortRefused();
      } else {
        this.opts.log(`Effort: default${was}.`);
      }
    } else {
      this.opts.log(`Effort: ${effort}${was}.`);
      if (running) {
        if (this.busy) {
          this.effortAfterTurn = true;
        } else {
          this.sendEffort();
        }
      }
    }
    this.opts.onChange();
  }

  /** The effort picked (setEffort, or `effort` at the start); undefined for Claude Code's own. */
  get chosenEffort(): string | undefined {
    return this.pickedEffort;
  }

  private sendEffort(): void {
    this.effortAfterTurn = false;
    const effort = this.pickedEffort;
    if (!effort) {
      return;
    }
    const id = `effort-${++this.requestSeq}`;
    // Counted from the send: a refusal restarts the process anyway, so Default restarting it too costs nothing more.
    this.processAtLevel = true;
    const timer = setTimeout(() => this.effortUnanswered(id), this.opts.effortReplyWaitMs ?? EFFORT_REPLY_WAIT_MS);
    timer.unref?.();
    this.effortRequests.set(id, { effort, timer });
    this.write(setEffortLine(id, effort));
  }

  /**
   * A reply to one of the chat's own effort requests; true when it was one. A refusal (a CLI without
   * `apply_flag_settings`) restarts the process between turns instead, so the next one starts with `--effort`.
   */
  private effortReply(c: ControlReply): boolean {
    if (this.effortGivenUp.delete(c.requestId)) {
      this.opts.log(`Claude Code answered the effort request after the chat gave up on it (${c.ok ? 'success' : c.error}): the restart stays.`);
      return true;
    }
    const asked = this.effortRequests.get(c.requestId);
    if (!asked) {
      return false;
    }
    clearTimeout(asked.timer);
    this.effortRequests.delete(c.requestId);
    if (c.ok) {
      this.opts.log(`Claude Code set the effort to ${asked.effort}.`);
      return true;
    }
    this.opts.log(`Claude Code did not take the effort ${asked.effort} (${c.error}): restarting it between turns.`);
    this.effortRefused();
    return true;
  }

  /** No reply to an effort request in EFFORT_REPLY_WAIT_MS: a CLI that stays silent on it is taken as refusing it. */
  private effortUnanswered(id: string): void {
    const asked = this.effortRequests.get(id);
    if (!asked) {
      return;
    }
    this.effortRequests.delete(id);
    this.effortGivenUp.add(id);
    this.opts.log(`No reply to the effort request (${asked.effort}): taking it as refused and restarting Claude Code between turns.`);
    this.effortRefused();
    this.opts.onChange();
  }

  /**
   * The running process will not run at the effort picked (a refused level, or Default): a new one, started with
   * `--effort` for a level and without it for Default, takes over between turns.
   */
  private effortRefused(): void {
    if (!this.child || this.closing || this.disposed) {
      return;
    }
    if (this.busy) {
      this.effortRestart = true;
    } else {
      void this.close();
    }
  }

  /** Nothing is waiting on an effort reply any more: the process is gone or a new one starts at the picked level. */
  private dropEffortRequests(): void {
    for (const { timer } of this.effortRequests.values()) {
      clearTimeout(timer);
    }
    this.effortRequests.clear();
    this.effortGivenUp.clear();
  }

  /**
   * Turns Remote Control on or off for this chat's process (doc section 10). On with no process up starts one, with no
   * turn: the remote side can then send the first message. The reply's `session_url` is the link the chat bar shows;
   * a refusal (`subtype: "error"`: an org policy, a first-use confirmation) is shown as its text.
   */
  setRemoteControl(on: boolean): void {
    if (this.disposed) {
      return;
    }
    this.remoteWanted = on;
    if (on && this.remote.state === 'off') {
      if (this.closing) {
        // A restart is under way: the new process turns it on as it starts (close).
        this.remote = { state: 'starting' };
      } else if (this.child || this.start()) {
        this.sendRemote(true);
      }
    } else if (!on && this.remote.state !== 'off') {
      if (this.child && !this.closing) {
        this.sendRemote(false);
      }
      this.remote = { state: 'off' };
    }
    this.opts.onChange();
  }

  private sendRemote(enabled: boolean): string {
    const id = `remote-${++this.requestSeq}`;
    this.remoteRequests.set(id, enabled);
    this.opts.log(`Remote Control: asking to turn it ${enabled ? 'on' : 'off'}.`);
    this.write(remoteControlLine(id, enabled));
    if (enabled) {
      this.remote = { state: 'starting' };
    }
    return id;
  }

  /** A reply to one of the chat's own `remote_control` requests; true when the chat changed. Others are not its. */
  private remoteReply(c: ControlReply): boolean {
    const enabled = this.remoteRequests.get(c.requestId);
    if (enabled === undefined) {
      return false;
    }
    this.remoteRequests.delete(c.requestId);
    if (this.remoteOff?.id === c.requestId) {
      this.remoteOff.go();
    }
    if (!c.ok) {
      // The link is never logged: only whether it came.
      this.opts.log(`Remote Control: the request to turn it ${enabled ? 'on' : 'off'} failed.`);
      if (enabled && this.remoteWanted) {
        this.remoteWanted = false;
        this.remote = { state: 'off' };
        this.live.notice(`Remote Control did not turn on: ${c.error}`, 'error');
      } else if (!enabled && !this.disposed) {
        this.live.notice(`Remote Control may still be on: Claude Code could not turn it off (${c.error}). End chat to be sure.`, 'error');
      }
      return true;
    }
    if (!enabled || !this.remoteWanted) {
      // Off, or an on that was turned off again before its reply came: the off sent since then is what holds.
      return false;
    }
    const url = webUrl(c.response?.session_url) ?? webUrl(c.response?.connect_url);
    this.opts.log(`Remote Control: on${url ? ', with a link' : ', but the reply had no link'}.`);
    this.remote = { state: 'on', url, bridge: this.remote.bridge };
    return true;
  }

  /** A turn is running (including one finishing after the chat was ended). */
  get replying(): boolean {
    return this.busy && !!this.child;
  }

  /** The running process's pid, so its entry in Claude Code's registry of live sessions is known to be this chat. */
  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** When the running process was started (ms since epoch). */
  get startedAt(): number | undefined {
    return this.child && this.childStartedAt;
  }

  /**
   * Every pid of this chat's that may be in Claude Code's registry of live sessions: the running process's, and those of
   * processes it let go of (abandon) whose exit is not heard yet, so a stuck one does not count as open somewhere else.
   */
  get pids(): number[] {
    return [this.child, ...this.lingering].map((c) => c?.pid).filter((p): p is number => typeof p === 'number');
  }

  /** A process is up or a turn is pending: the session has a writer. */
  get active(): boolean {
    return !!this.child || this.busy || this.queue.length > 0;
  }

  /**
   * Whether the session moved on without this chat (SA-478): its process has exited, or never started, and something
   * else, a terminal say, wrote to the log since. That is so when the log's latest message (`lastTime`) is from after
   * the exit, or when its last reply (`lastReply`) came while the chat's process was up but is not one the process
   * said, and later than its own. Every reply of a turn is on its stdout, whoever started the turn, under the id the
   * log has.
   */
  leftBehind(log: Pick<SessionInfo, 'lastTime' | 'lastReply'>): boolean {
    return !this.active && this.olderThan(log);
  }

  /** Its mode is older than the log's: a turn from elsewhere came after the chat's last, and after a pick that took none. */
  modeOlderThan(log: Pick<SessionInfo, 'lastTime' | 'lastReply'>): boolean {
    return this.olderThan(log) && (log.lastTime ?? 0) > this.pickedAt;
  }

  private olderThan({ lastTime, lastReply }: Pick<SessionInfo, 'lastTime' | 'lastReply'>): boolean {
    return (
      (lastTime !== undefined && lastTime > Math.max(this.madeAt, this.lastActivity)) ||
      (lastReply !== undefined && lastReply.at > Math.max(this.madeAt, this.repliedAt) && !this.ownReplies.has(lastReply.id))
    );
  }

  send(text: string, images: ChatImage[] = [], context?: SentContext): void {
    if (this.disposed || (!text.trim() && !images.length)) {
      return;
    }
    const withContext = context?.blocks.length ? context : undefined;
    this.live.addUser(text, this.busy || this.queue.length > 0 || !!this.closing, images, withContext?.label);
    this.queue.push({ text, ...(images.length ? { images } : {}), ...(withContext ? { context: withContext.blocks, contextLabel: withContext.label } : {}) });
    this.opts.onChange();
    void this.pump();
  }

  /**
   * Passes `text` on to the running background subagent `agentId` (shown as `name`): a turn of the main session that
   * asks it to send the text on with SendMessage (relayPrompt), sent as client-composed. It goes the way a typed message
   * does: at once when the chat is idle, queued behind a running turn otherwise, and shown in the chat as it goes.
   */
  sendToSubagent(agentId: string, name: string, text: string): void {
    if (this.disposed || !text.trim()) {
      return;
    }
    const prompt = relayPrompt(agentId, name, text);
    this.live.addUser(prompt, this.busy || this.queue.length > 0 || !!this.closing);
    this.queue.push({ text: prompt, composed: true, relay: { agentId, text } });
    this.opts.log(`A message for subagent ${agentId} goes through the main session (${prompt.length} characters).`);
    this.opts.onChange();
    void this.pump();
  }

  /**
   * Stops one running task, `taskId`, and leaves the main session's turn running (stop_task, doc section 1b): a
   * subagent by its agent id (a subagent it started stops with it), or a background shell by its task id (SA-294).
   * Resolves `stopped` once Claude Code's `task_notification` for it says so, and `not-running` when none comes within
   * STOP_TASK_WAIT_MS or the process is not up: Claude Code's reply to the request says success whatever the id, so it
   * proves nothing. A second call for the same id while one waits shares it.
   */
  stopTask(taskId: string): Promise<StopTaskResult> {
    const waiting = this.stops.get(taskId);
    if (waiting) {
      return waiting.done;
    }
    if (this.disposed || !this.child || !/^[\w-]+$/.test(taskId)) {
      return Promise.resolve('not-running');
    }
    let settle!: (r: StopTaskResult) => void;
    const done = new Promise<StopTaskResult>((resolve) => {
      const timer = setTimeout(() => settle('not-running'), STOP_TASK_WAIT_MS);
      settle = (r) => {
        clearTimeout(timer);
        if (this.stops.get(taskId)?.done === done) {
          this.stops.delete(taskId);
        }
        this.opts.log(`Stop task ${taskId}: ${r}.`);
        resolve(r);
      };
    });
    this.stops.set(taskId, { done, settle });
    this.write(stopTaskLine(`stop-task-${++this.requestSeq}`, taskId));
    return done;
  }

  /** A task's notification: a stop waiting on it is settled, stopped or not (it ended by itself first). */
  private taskEnded(taskId: string, status: string): void {
    this.stops.get(taskId)?.settle(stoppedStatus(status) ? 'stopped' : 'not-running');
  }

  /**
   * Why Rewind cannot go now, or undefined when it can (SA-324). It is refused, never queued, while a turn runs (one the
   * chat sent, one Remote Control or a hand-back started, one finishing after End chat), a card waits, messages wait to
   * be sent or a message sent with Send now has not been taken in, another rewind is under way, or the chat is ending
   * or restarting. Checked again just before each request is written, since a turn can start meanwhile.
   */
  rewindRefusal(): string | undefined {
    if (this.disposed || this.closing) {
      return REWIND_ENDING_REASON;
    }
    if (this.busy) {
      return REWIND_BUSY_REASON;
    }
    if (this.live.pendingPermissions().length) {
      return REWIND_CARD_REASON;
    }
    if (this.queue.length || this.earlyWait || this.pendingEarly().length) {
      return REWIND_QUEUED_REASON;
    }
    if (this.rewindRequests.size) {
      return REWIND_IN_FLIGHT_REASON;
    }
    return undefined;
  }

  /**
   * Waits for a rewind to be able to go (SA-421): first up to `startMs` for a turn Claude Code may start by itself
   * (after a task was stopped, or for queued commands) to show, then until nothing refuses a rewind (rewindRefusal),
   * `capMs` at most in all. Resolves the refusal still standing at the cap, or undefined when a rewind can go.
   */
  async waitForRewind(startMs: number, capMs: number, pollMs = 100): Promise<string | undefined> {
    const started = Date.now();
    const sleep = () => new Promise<void>((resolve) => setTimeout(resolve, pollMs));
    while (Date.now() - started < startMs && !this.rewindRefusal()) {
      await sleep();
    }
    let why = this.rewindRefusal();
    while (why && why !== REWIND_ENDING_REASON && Date.now() - started < capMs) {
      await sleep();
      why = this.rewindRefusal();
    }
    return why;
  }

  /**
   * Makes sure a process is up for a rewind, starting one (with no turn) when none is: the requests go to a running
   * process (doc: rewind-and-checkpoints.md). Waits for a restart under way. False when none could be started.
   */
  async readyForRewind(): Promise<boolean> {
    if (this.closing && !this.disposed) {
      await this.closing;
    }
    if (this.disposed) {
      return false;
    }
    if (this.child) {
      return true;
    }
    const started = this.start();
    this.opts.onChange();
    return started;
  }

  /**
   * `rewind_files` for the prompt `uuid` (SA-324): with `dryRun`, which files would go back and by how many lines; without,
   * puts them back. Refused, with nothing written, when a rewind cannot go now (rewindRefusal) or no process is up.
   */
  async rewindFiles(uuid: string, dryRun: boolean): Promise<RewindFilesReply> {
    const reply = await this.rewindRequest(`rewind-files-${++this.requestSeq}`, (id) => rewindFilesLine(id, uuid, dryRun), `files${dryRun ? ' (dry run)' : ''}`);
    const r = rewindFilesReply(reply);
    this.opts.log(`Rewind files${dryRun ? ' (dry run)' : ''}: ${r.canRewind ? `${r.filesChanged.length} files, +${r.insertions} -${r.deletions}` : `no: ${r.error}`}.`);
    return r;
  }

  /**
   * `rewind_conversation` to before the prompt `uuid` (SA-324), naming `lastSeen`, the latest prompt the user was shown.
   * Once it has gone, the chat's own leftovers of the cut turns (notices, answered cards, bubbles waiting for the log)
   * go with them: the transcript, read again from the log, shows the new branch.
   */
  async rewindConversation(uuid: string, lastSeen?: string): Promise<RewindConversationReply> {
    const reply = await this.rewindRequest(`rewind-conversation-${++this.requestSeq}`, (id) => rewindConversationLine(id, uuid, lastSeen), 'conversation');
    const r = rewindConversationReply(reply);
    this.opts.log(`Rewind conversation: ${r.rewound ? `${r.removedUserMessageUuids.length} prompts cut` : `no: ${r.error}`}.`);
    if (r.rewound) {
      this.live.pieces = this.live.pieces.filter((p) => p.kind === 'permission' && p.state === 'pending');
      this.lastTurn = undefined;
      this.opts.onChange();
    }
    return r;
  }

  /** A line in the chat about a rewind, shown until the next message is sent, as any notice is. */
  rewindNotice(text: string, tone: 'error' | 'info'): void {
    this.live.notice(text, tone);
    this.opts.onChange();
  }

  /** Writes one rewind request and waits for its reply; a refusal, no process, an exit or no reply in time answers an error. */
  private rewindRequest(id: string, line: (id: string) => string, what: string): Promise<ControlReply> {
    const refused = this.child ? this.rewindRefusal() : 'Claude Code is not running';
    if (refused) {
      this.opts.log(`Rewind ${what}: not sent (${refused}).`);
      return Promise.resolve({ requestId: id, ok: false, error: `${refused}.` });
    }
    return new Promise<ControlReply>((resolve) => {
      const timer = setTimeout(() => settle({ requestId: id, ok: false, error: 'Claude Code did not answer the rewind.' }), this.opts.rewindReplyWaitMs ?? REWIND_REPLY_WAIT_MS);
      timer.unref?.();
      const settle = (c: ControlReply) => {
        clearTimeout(timer);
        if (this.rewindRequests.delete(id)) {
          resolve(c);
        }
      };
      this.rewindRequests.set(id, settle);
      this.write(line(id));
    });
  }

  /** A reply to one of the chat's own rewind requests; true when it was one. */
  private rewindReply(c: ControlReply): boolean {
    const settle = this.rewindRequests.get(c.requestId);
    settle?.(c);
    return !!settle;
  }

  /** The process is gone: rewind requests still waiting get an error. */
  private dropRewindRequests(why: string): void {
    for (const [id, settle] of [...this.rewindRequests]) {
      settle({ requestId: id, ok: false, error: why });
    }
  }

  /**
   * The user answered a permission card: Allow lets the tool run, Deny declines it and Claude carries on. Only the
   * oldest open card can be answered, so requests go in order; an answer to any other is ignored. "Allow for this
   * session" (`scope` `session`) also sends the card's grants, which last as long as this process. "Always allow"
   * (`project`) sends its rules for `localSettings`, which Claude Code saves to the project's settings.local.json.
   */
  answer(requestId: string, allow: boolean, scope: AllowScope | boolean = 'once', planMode?: PlanApproveMode): boolean {
    const plan = this.live.pendingPermissions()[0]?.toolName === 'ExitPlanMode';
    const answered = this.live.answerLine(requestId, allow, scope, planMode);
    if (!answered) {
      return false;
    }
    this.write(answered.line);
    if (answered.cliMode) {
      // A plan approved into a mode: Claude Code's next mode report says whether it took it (modeReported).
      this.awaitingPlanMode = plan && answered.cliMode !== 'default' ? answered.cliMode : undefined;
      if (!plan && answered.cliMode !== this.runningCliMode) {
        this.grantedMode = answered.cliMode;
      }
      this.followCliMode(answered.cliMode);
    }
    this.opts.onChange();
    return true;
  }

  /**
   * The user answered Claude's questions (AskUserQuestion): the call is allowed with the answers, which Claude gets as
   * its tool result (doc section 14). Skip goes through answer() as a deny.
   */
  answerQuestions(requestId: string, picks: unknown): boolean {
    const line = this.live.answerQuestionsLine(requestId, picks);
    if (!line) {
      return false;
    }
    this.write(line);
    this.opts.onChange();
    return true;
  }

  /** Deny with note: the oldest open card is denied with the user's note, so Claude can change course (SA-118). */
  denyWithNote(requestId: string, note: unknown): boolean {
    const line = this.live.denyWithNoteLine(requestId, note);
    if (!line) {
      return false;
    }
    this.write(line);
    this.opts.onChange();
    return true;
  }

  /**
   * Allow with my edits: the oldest open card is allowed once with the user's version of its input, or denied when the
   * user kept the file as it is (SA-123).
   */
  allowEdited(requestId: string, answer: EditedAnswer): boolean {
    const line = 'kept' in answer ? this.live.keptFileLine(requestId) : this.live.allowEditedLine(requestId, answer.input);
    if (!line) {
      return false;
    }
    this.write(line);
    this.opts.onChange();
    return true;
  }

  /**
   * The process is now in `cliMode`, by its own doing: a `setMode` grant, a plan approved, or what a turn's `init`
   * reports. The picker follows it (doc section 6a), so it does not say Plan once the plan is approved, and so a mode
   * change that matches it does not restart the process. A change the user picked during the turn still wins: the
   * process restarts into it after the turn. The next process starts in it too, unless a grant switched to it
   * (backToPicked), or it is what following the settings gave (`own` false). True when the picker's mode changed.
   */
  private followCliMode(cliMode: string, own = true): boolean {
    if (cliMode === this.runningCliMode || !this.child) {
      return false;
    }
    this.opts.log(`Claude Code is now in ${cliMode} mode (was ${this.runningCliMode}).`);
    this.runningCliMode = cliMode;
    if (this.restartAfterTurn) {
      this.restartAfterTurn = cliPermissionMode(this.mode) !== cliMode;
      this.pickPending &&= this.restartAfterTurn;
      return false;
    }
    const mode = pickerMode(cliMode, this.mode);
    if (mode && own && cliMode !== this.grantedMode) {
      // The session's own mode from here on, no longer the settings'.
      this.following = false;
      this.unlisted = undefined;
      this.next = pickerMode(cliMode, this.next) ?? this.next;
    }
    if (this.following) {
      // Following Claude Code's settings, the picker shows whatever mode it runs in, one it has no entry for included.
      const unlisted = mode ? undefined : cliMode;
      if (unlisted === this.unlisted && (!mode || mode === this.mode)) {
        return false;
      }
      this.unlisted = unlisted;
      if (!mode || mode === this.mode) {
        return true;
      }
    } else if (!mode || mode === this.mode) {
      return false;
    }
    this.mode = mode;
    if (!this.disposed) {
      // Never decline-prompts here (that runs as `default`, which keeps it), so cards are shown again.
      this.live.decline = undefined;
    }
    return true;
  }

  /**
   * The process reported its mode: a turn's `init`, or a `status` event when it switched mid-turn. The picker follows it
   * (followCliMode). After a plan approved into Auto or Accept edits, a report of another mode means Claude Code did not
   * take it: the chat says so, and after a refused Auto its plan cards offer no Auto (SA-186). True when the picker's
   * mode or the pieces changed.
   */
  private modeReported(cliMode: string, own: boolean): boolean {
    const wanted = this.awaitingPlanMode;
    this.awaitingPlanMode = undefined;
    let changed = this.followCliMode(cliMode, own);
    if (wanted && cliMode !== wanted) {
      this.opts.log(`A plan was approved into ${wanted}, but Claude Code reports ${cliMode}.`);
      if (wanted === 'auto') {
        this.autoRefused = true;
      }
      const name = (cli: string) => {
        const m = pickerMode(cli, this.mode);
        return m ? MODE_NAMES[m] : cli;
      };
      this.live.notice(
        `Claude Code went on in the "${name(cliMode)}" mode, not "${name(wanted)}": ${name(wanted)} may not be available to this Claude Code version or account.`,
        'info',
      );
      changed = true;
    }
    return changed;
  }

  /**
   * While following Claude Code's settings: the picker's mode for the mode they give, and that mode's CLI name when the
   * picker has no entry for it (it then shows "Ask me" underneath, which only matters once the user picks another).
   */
  private settingsPick(): { mode: PermissionMode; unlisted?: string } {
    const mode = pickerMode(this.settingsMode, DEFAULT_PERMISSION_MODE);
    return mode ? { mode } : { mode: DEFAULT_PERMISSION_MODE, unlisted: this.settingsMode };
  }

  /**
   * The process that followCliMode followed is gone: the picker goes back to the mode the next process starts in,
   * which is the same one unless a grant switched it: a grant's mode never carries over to a new process.
   */
  private backToPicked(): void {
    if (this.following) {
      // A new process starts with no --permission-mode again: in the mode Claude Code's settings give.
      const back = this.settingsPick();
      this.next = back.mode;
      if (this.mode === back.mode && this.unlisted === back.unlisted) {
        return;
      }
      this.opts.log(`Back to the mode Claude Code's settings give, ${this.settingsMode}: the process that switched to ${this.unlisted ?? this.mode} has ended.`);
      this.mode = back.mode;
      this.unlisted = back.unlisted;
      return;
    }
    if (this.mode === this.next) {
      return;
    }
    this.opts.log(`Back to the picked mode, ${this.next}: the process that switched to ${this.mode} has ended.`);
    this.mode = this.next;
    if (!this.disposed) {
      this.live.decline = this.next === 'deny' ? DENY_MESSAGE : undefined;
    }
  }

  /**
   * The settings the chat follows changed since the picker last showed what they give: the next process is started in
   * the stricter of the two, and the picker shows that one first (SA-829).
   */
  private keepShownMode(): void {
    const now = this.following ? this.opts.settingsNow?.() : undefined;
    if (now === undefined || now === this.settingsRead) {
      return;
    }
    this.settingsRead = now;
    this.following = false;
    this.mode = this.next = shownStartMode(this.unlisted ?? this.mode, now);
    this.unlisted = undefined;
    this.opts.onShownMode?.();
  }

  /**
   * Stops the running turn with the interrupt control request; messages still waiting go back to the message box. Open
   * permission cards are denied first, since the turn is blocked on them. A message sent with Send now stays where it
   * is: Claude Code keeps a line once written and runs it as the next turn (doc section 1), so it is neither given back
   * nor dropped.
   *
   * When the turn to stop may not have begun yet, it is stopped as it begins (`stopping`, SA-670).
   */
  interrupt(): void {
    const dropped = this.queue.splice(0);
    if (dropped.length) {
      this.live.dropQueued();
      this.giveBack(dropped, 'stop');
    }
    if (this.busy && this.child) {
      if (this.inFlight !== undefined ? !this.live.ownTurnRuns : this.earlyWait) {
        this.stopping ??= this.inFlight !== undefined ? 'sent' : 'all';
      }
      this.denyPending(STOP_DENY_MESSAGE, 'Stopped before it was answered.');
      this.sendInterrupt();
    }
    this.opts.onChange();
  }

  private sendInterrupt(): void {
    this.live.interrupting = true;
    this.write(interruptLine(`interrupt-${++this.requestSeq}`));
  }

  /**
   * One waiting message out of the queue (SA-117); the running turn, and the other messages, carry on as they were. A
   * message for a subagent goes back to the run's view (onRelayUnsent) and comes back with `relay` set, which the
   * caller must not put in the main message box.
   */
  takeQueued(id: number, action: 'edit' | 'remove' = 'edit'): ChatMessage | undefined {
    const at = this.live.takeQueued(id, this.queue.length, this.opts.log);
    if (at < 0) {
      return undefined;
    }
    const [message] = this.queue.splice(at, 1);
    if (message.relay) {
      this.giveBack([message], action);
    }
    this.opts.onChange();
    return message;
  }

  /** Send now is offered: a turn runs in a process that stays, and no restart is due after it. */
  private get canSendNow(): boolean {
    // Nor while a stop is still to reach a turn: the message could be stopped with it.
    return this.busy && !!this.child && !this.closing && !this.disposed && !this.restartAfterTurn && !this.effortRestart && !this.stopping;
  }

  /**
   * Send now on a queued bubble (SA-136): the message leaves the queue, the others keep their order, and it is written to
   * the process at once. Claude Code takes it into the running turn at the next tool result, or, when no tool call
   * comes, runs it as a turn of its own after this one's `result` (doc section 1). Once written it cannot be taken back,
   * so its bubble loses Edit and Remove, and Stop does not give it back either.
   */
  sendNow(id: number): boolean {
    if (!this.canSendNow) {
      return false;
    }
    const at = this.live.sendEarly(id, this.queue.length, this.opts.log);
    if (at < 0) {
      return false;
    }
    const [message] = this.queue.splice(at, 1);
    this.early.set(id, message);
    this.opts.log(`Send now: a queued message went to the running turn (${this.queue.length} still queued).`);
    this.write(messageLine(message));
    this.opts.onChange();
    return true;
  }

  /** The messages sent with Send now that Claude has not taken in; those it has are forgotten. */
  private pendingEarly(): number[] {
    const pending = this.live.pendingEarly();
    // One taken in by a fork that is not known to be there may be in no session: kept until that is known.
    const held = this.forkMade || this.forkKnown !== undefined;
    for (const id of [...this.early.keys()]) {
      if (held && !pending.includes(id)) {
        this.early.delete(id);
      }
    }
    return pending;
  }

  /**
   * The process is gone with messages sent with Send now never taken in: their bubbles go, and the messages come back.
   * `taken`: those it took in too, as no session has them.
   */
  private takeBackEarly(taken = false): ChatMessage[] {
    this.pendingEarly();
    const messages = this.live.dropEarly(taken).flatMap((id) => this.early.get(id) ?? []);
    this.early.clear();
    return messages;
  }

  private stopEarlyWait(): void {
    if (this.earlyWait) {
      clearTimeout(this.earlyWait);
      this.earlyWait = undefined;
    }
  }

  /**
   * A new permission mode. Claude Code takes a new process for a new --permission-mode: now when idle, after the
   * running turn otherwise. Between "Ask me" and decline-prompts only the answer changes, so the process stays (and
   * open cards are declined when switching to decline).
   */
  setMode(mode: PermissionMode): void {
    // A pick ends following Claude Code's settings: every later process starts with --permission-mode for it.
    this.following = false;
    this.settingsInitPending = false;
    this.picked = true;
    if (mode === this.mode && !this.unlisted) {
      // Already the running process's mode, maybe by its own doing: now it is the user's pick too.
      this.next = mode;
      this.grantedMode = undefined;
      this.pickPending = !this.inSession || this.restartAfterTurn || !!this.closing;
      this.pickedAt = Date.now();
      this.opts.onChange();
      return;
    }
    this.unlisted = undefined;
    if (mode === 'plan') {
      // A plan card's main approve button goes back to this mode (SA-186).
      this.beforePlan = this.mode;
    }
    this.mode = mode;
    this.next = mode;
    this.pickPending = true;
    if (!this.disposed) {
      this.live.decline = mode === 'deny' ? DENY_MESSAGE : undefined;
      if (mode === 'deny') {
        this.denyPending(DENY_MESSAGE, 'Declined: the permission mode was changed to decline.');
      }
    }
    if (this.child && !this.closing) {
      const restart = cliPermissionMode(mode) !== this.runningCliMode;
      this.pickPending = restart || !this.initSeen;
      this.pickedAt = Date.now();
      if (this.busy) {
        this.restartAfterTurn = restart;
      } else if (restart) {
        void this.close();
      }
    }
    this.opts.onChange();
  }

  private denyPending(message: string, why: string): void {
    for (const line of this.live.denyPending(message, why)) {
      this.write(line);
    }
  }

  /**
   * Ends the chat and lets a running turn finish: no more turns start, messages still waiting go back to the message
   * box, and once the turn's `result` is in, stdin closes and the process exits (killed if it will not). Resolves once
   * it has exited.
   */
  end(graceMs = CLOSE_GRACE_MS): Promise<void> {
    this.graceMs = Math.min(this.graceMs, graceMs);
    if (!this.disposed) {
      this.disposed = true;
      // An on still waiting for its reply is not wanted any more: the reply that comes while the process closes is not
      // shown as on, and its link never shows. The process is closed with Remote Control turned off (close).
      this.remoteWanted = false;
      // Nobody is left to answer a card: open ones are denied, and so is any request the finishing turn still makes.
      this.live.decline = ENDED_DENY_MESSAGE;
      this.denyPending(ENDED_DENY_MESSAGE, 'The chat was ended before it was answered.');
      const unsent = this.queue.splice(0);
      this.live.dropQueued();
      this.giveBack(unsent, 'end');
    }
    return this.close(true);
  }

  /** Ends the chat now: a running turn is interrupted and stdin closes at once. Resolves once the process has exited. */
  stopNow(graceMs = CLOSE_GRACE_MS): Promise<void> {
    const done = this.end(graceMs);
    if (this.busy && this.child && !this.live.interrupting) {
      this.sendInterrupt();
    }
    this.letGo?.();
    return done;
  }

  /**
   * The window is closing: a running turn gets `turnGraceMs` to finish and is then interrupted, and the process is
   * killed if it has not exited `graceMs` after its stdin closed. With Remote Control on (or turning on), stdin closes
   * only once the `enabled: false` sent first is answered, or after REMOTE_OFF_WAIT_MS without a reply. So the longest
   * wait is `turnGraceMs` + REMOTE_OFF_WAIT_MS + `graceMs` + KILL_WAIT_MS (after the kill, for an exit never reported).
   */
  dispose(turnGraceMs = TURN_GRACE_MS, graceMs = CLOSE_GRACE_MS): Promise<void> {
    const done = this.end(graceMs);
    if (turnGraceMs <= 0) {
      void this.stopNow(graceMs);
    } else if (this.letGo) {
      const timer = setTimeout(() => void this.stopNow(graceMs), turnGraceMs);
      void done.then(() => clearTimeout(timer));
    }
    return done;
  }

  private async pump(): Promise<void> {
    if (this.busy || !this.queue.length || this.disposed) {
      return;
    }
    if (this.closing) {
      // A restart: the old process exits before the new one opens the same log.
      await this.closing;
      return this.pump();
    }
    if (!this.child && !this.start()) {
      return;
    }
    const message = this.queue.shift()!;
    this.busy = true;
    this.inFlight = message;
    this.began = false;
    this.requests = new Map();
    this.live.markSent();
    this.write(messageLine(message));
    this.opts.onChange();
  }

  private start(): boolean {
    const fork = this.forkMade ? undefined : this.forkToMake();
    if (fork && 'error' in fork) {
      this.failStart(fork.error, false, BACK_IN_BOX);
      return false;
    }
    const unsafe = [this.sessionId, fork?.original, fork?.id, fork?.at].map((id) => (id === undefined ? undefined : unsafeClaudeSessionId(id))).find((why) => why);
    if (unsafe) {
      this.failStart(unsafe, false);
      return false;
    }
    const where = this.opts.launch();
    if ('error' in where) {
      this.failStart(where.error, false);
      return false;
    }
    this.backToPicked();
    this.keepShownMode();
    this.grantedMode = undefined;
    this.startedPicked = this.picked;
    const exe = where.exe;
    const hookEvents = !noHookEvents.has(exe);
    const first = this.opts.startArgs?.() ?? [];
    const args = [
      ...first,
      ...chatArgs(this.sessionId, this.following ? undefined : this.mode, this.pickedModel, this.opts.agent, hookEvents, this.pickedEffort, this.opts.name, fork),
      ...(this.opts.extraArgs ?? []),
    ];
    this.hookEventsRefused = false;
    this.forkAsked = fork?.id;
    this.initSeen = false;
    // The new process starts on the picked model and effort, so nothing picked before is still to be sent or answered.
    this.modelAfterTurn = undefined;
    this.modelRequests.clear();
    this.effortAfterTurn = false;
    this.effortRestart = false;
    this.processAtLevel = !!this.pickedEffort;
    this.dropEffortRequests();
    this.opts.log(`Starting: ${where.exe} ${args.join(' ')}${where.cwd ? ` (in ${where.cwd})` : ''}`);
    let child: ChatChild;
    try {
      child = this.opts.fileCheckpoints === false
        ? this.opts.spawn(where.exe, args, where.cwd)
        : this.opts.spawn(where.exe, args, where.cwd, FILE_CHECKPOINT_ENV);
    } catch (err) {
      // Node throws EINVAL synchronously for a .cmd shim without a shell (doc section 8).
      this.failStart((err as Error).message);
      return false;
    }
    this.child = child;
    this.childStartedAt = Date.now();
    this.runningCliMode = this.following ? this.settingsMode : cliPermissionMode(this.mode);
    this.awaitingInitMode = argPermissionMode(args);
    this.settingsInitPending = this.following && !this.awaitingInitMode;
    this.awaitingPlanMode = undefined;
    this.initModel = undefined;
    this.stdout = '';
    this.stderrTail = [];
    // A stop was for the process before.
    this.stopping = undefined;
    this.live.interrupting = false;
    child.stdin?.on('error', (err) => this.opts.log(`stdin: ${err.message}`));
    // A process let go of (close) may still print: its lines are not read, so a late `result` ends no new turn. Not
    // checked against this.child, since Node can deliver a process's last output after its exit.
    onText(child.stdout, (text) => {
      if (!this.abandoned.has(child)) {
        this.onStdout(text, child);
      }
    });
    onText(child.stderr, (text) => {
      this.opts.log(`stderr: ${text.trimEnd()}`);
      if (this.abandoned.has(child)) {
        return;
      }
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      this.stderrTail = [...this.stderrTail, ...lines].slice(-5);
      if (hookEvents && hookEventsRefused(lines)) {
        // Every later start of this executable leaves the flag out, even if this one's exit was already handled.
        noHookEvents.add(exe);
        if (this.child === child) {
          this.hookEventsRefused = true;
        }
      }
      if (fork && sessionIdInUse(lines)) {
        // Also when this one's exit was already handled.
        this.forkKnown = fork.id;
      }
    });
    child.on('error', (err) => {
      // ENOENT and the like arrive here, after spawn() returned.
      if (this.child === child) {
        this.child = undefined;
        this.dropRewindRequests(`Claude Code did not start: ${err.message}`);
        this.failStart(err.message);
      }
    });
    child.on('exit', (code, signal) => this.onExit(child, code, signal));
    this.askCommandDetails();
    this.askSettings(first);
    return true;
  }

  /**
   * The fork the next process is to make; undefined when there is one already, which it resumes; or why it can't start.
   * Until the fork's log was found it is looked for each time (ChatOptions.fork), whatever the last process said.
   */
  private forkToMake(): { original: string; id: string; at?: string } | { error: string } | undefined {
    // One let go of (abandon) may still be making the fork. With a fork that is there it is as in any other chat: the next
    // process starts beside it. Without, nothing starts until it is gone, whether its exit is reported or not.
    const fork = this.opts.fork!;
    const left = [...fork.draft.left].filter(this.opts.isAlive ?? processAlive);
    if (left.length && this.forkKnown === undefined && fork.look() !== 'message') {
      return { error: forkStillStarting(left) };
    }
    const next = fork.start();
    if (next.kind === 'refused') {
      return { error: next.error };
    }
    if (next.kind === 'resume') {
      this.forkMade = next.found;
      this.nameFork(next.id);
      return undefined;
    }
    if (next.id.toLowerCase() === next.original.toLowerCase()) {
      return { error: FORK_SAME_ID };
    }
    this.sessionId = undefined;
    return next;
  }

  /** The id under which Claude Code has the fork by its own word (ForkDraft.known). */
  private get forkKnown(): string | undefined {
    return this.opts.fork?.draft.known;
  }

  private set forkKnown(id: string | undefined) {
    if (this.opts.fork) {
      this.opts.fork.draft.known = id;
    }
  }

  /** The fork is the session `id`. */
  private nameFork(id: string): void {
    if (this.sessionId !== id) {
      this.sessionId = id;
      this.opts.log(`The fork is session ${id}.`);
      this.opts.onSessionId?.(id);
    }
  }

  /**
   * The process said why it can't go on, before any `init`: the session's log is gone, say (SA-809), or a fork's original,
   * or the point to fork at. That comes as a turn's `result`, but no turn began (docs/dev/claude-fork.md section 2), so
   * what was sent goes back to the box. The process exits by itself; what is sent meanwhile waits for that.
   */
  private startRefused(why: string): void {
    const stopped = !!this.stopping || this.live.interrupting;
    const waited = this.inFlight !== undefined && this.live.takeBackWaiting(false, this.opts.readLog) ? [this.inFlight] : [];
    const unsent = [...waited, ...this.takeBackEarly(), ...this.queue.splice(0)];
    this.live.dropQueued();
    this.inFlight = undefined;
    this.busy = false;
    this.stopping = undefined;
    this.live.interrupting = false;
    this.restartAfterTurn = false;
    // It may have been an id that Claude Code has a log for and can't resume: the next start looks again.
    this.forkKnown = undefined;
    this.stopEarlyWait();
    this.remoteOffNow();
    const back = unsent.some((m) => !m.relay);
    const said = !this.opts.fork
      ? sessionRefused(why, this.sessionId !== undefined, back)
      : (this.forkMade ? forkResumeFailed : forkFailed)(why, unsent.length > 0);
    this.live.notice(said, 'error');
    // Whoever switched away is told, as of a turn that failed (chatAttention).
    this.lastTurn = stopped ? { interrupted: true } : { error: true };
    this.giveBack(unsent, 'start');
    this.letGo?.();
    void this.close();
    this.opts.onStartRefused?.(why);
  }

  /**
   * Asks a process just started with a `--settings` file whether it took it (onSettings). Nothing waits for the reply. It
   * goes before anything else that is sent: after an `apply_flag_settings`, the reply no longer tells.
   */
  private askSettings(first: readonly string[]): void {
    this.settingsRequest = undefined;
    const at = first.indexOf('--settings');
    if (at < 0 || !this.opts.onSettings) {
      return;
    }
    this.settingsRequest = { id: `settings-${++this.requestSeq}`, file: first[at + 1] };
    this.write(getSettingsLine(this.settingsRequest.id));
  }

  /**
   * The reply to askSettings, if `reply` is it. When Claude Code refused the file, the running turn is stopped as
   * Stop does it, and a notice says why. The next message runs, in the same process.
   */
  private settingsReply(reply: ControlReply): void {
    const asked = this.settingsRequest;
    if (!asked || reply.requestId !== asked.id) {
      return;
    }
    this.settingsRequest = undefined;
    if (!this.child || (this.closing && !this.busy)) {
      // The process is gone or on its way out: the next one is asked again.
      return;
    }
    if (!reply.ok) {
      // Without Claude Code's text, which could hold a value from the file.
      this.opts.log("get_settings: an error reply, so it isn't known whether Claude Code took the settings passed to it.");
      return;
    }
    const running = this.replying;
    const text = this.opts.onSettings?.(reply.response, asked.file, running);
    if (text !== undefined) {
      if (running) {
        this.stopping = 'all';
        this.interrupt();
      }
      this.live.notice(text, 'error');
      this.opts.onChange();
    }
  }

  /**
   * Sends `initialize` to a process just started, for the `/` menu's descriptions (doc section 18). Nothing waits for
   * the reply: the message goes right after it, and Claude Code answered it before the turn's `init` in the probe.
   */
  private askCommandDetails(): void {
    this.commandDetails = undefined;
    this.mcpDetails = undefined;
    this.initCommands = undefined;
    this.initializeRequest = undefined;
    this.account = undefined;
    if (!this.opts.onCommands) {
      return;
    }
    this.initializeRequest = `initialize-${++this.requestSeq}`;
    this.write(initializeLine(this.initializeRequest));
  }

  /**
   * The reply to the chat's `initialize`, if `reply` is it. A refusal, or a reply without a command list (an
   * older CLI), leaves the menu names only. A reply after the turn's `init` sends that list again, with the details.
   */
  private initializeReply(reply: ControlReply): void {
    if (reply.requestId !== this.initializeRequest) {
      return;
    }
    this.initializeRequest = undefined;
    // Its `account` says whether an API key is in use, which get_usage alone cannot tell (doc section 11).
    this.account = (reply.ok ? accountFromInitialize(reply.response) : undefined) ?? this.account;
    const details = reply.ok ? detailsFromInitialize(reply.response) : undefined;
    if (!details) {
      this.opts.log(reply.ok ? 'initialize: no command list in the reply; the / menu has names only.' : `initialize refused: ${reply.error}`);
      return;
    }
    this.commandDetails = details;
    if (this.initCommands) {
      this.opts.onCommands?.(withDetails(this.initCommands, this.allDetails()));
    }
  }

  /** The `initialize` reply's details with the MCP prompts' from `commands_changed`; undefined when neither came. */
  private allDetails(): Record<string, CommandDetail> | undefined {
    return this.commandDetails || this.mcpDetails ? { ...this.commandDetails, ...this.mcpDetails } : undefined;
  }

  /**
   * A `commands_changed` event's MCP prompt details (SA-399): kept with those of the process's earlier ones, never in
   * their place, since each server that connects sends one. One after the turn's `init` (a server slow to connect)
   * sends that list again, with them.
   */
  private commandsChanged(mcp: Record<string, CommandDetail>): void {
    if (!this.opts.onCommands || !Object.keys(mcp).length) {
      return;
    }
    this.mcpDetails = { ...this.mcpDetails, ...mcp };
    if (this.initCommands) {
      this.opts.onCommands(withDetails(this.initCommands, this.allDetails()));
    }
  }

  /** The process could not start: nothing was sent, so every message goes back to the message box. `back` says so. */
  private failStart(message: string, prefix = true, back = ''): void {
    const text = prefix ? `Could not start Claude Code: ${message}` : message;
    this.opts.log(text);
    const unsent = [...(this.inFlight !== undefined && !this.began ? [this.inFlight] : []), ...this.takeBackEarly(), ...this.queue];
    this.busy = false;
    this.inFlight = undefined;
    this.queue = [];
    this.stopEarlyWait();
    this.remoteOffNow();
    this.live.dropUnsent();
    this.live.notice(unsent.length ? text + back : text, 'error');
    this.giveBack(unsent, 'start');
    this.opts.onChange();
  }

  /**
   * Messages taken back unsent go to the message box: their texts, and their images with them, in their order. One for a
   * subagent (`relay`) never does: its own text goes back to the run's view (onRelayUnsent), with `why`.
   */
  private giveBack(messages: ChatMessage[], why: RelayUnsentWhy): void {
    const typed = messages.filter((m) => !m.relay);
    const relays = messages.flatMap((m) => (m.relay ? [{ agentId: m.relay.agentId, text: m.relay.text, why }] : []));
    if (typed.length) {
      this.opts.onUnsent(
        typed.map((m) => m.text),
        typed.flatMap((m) => m.images ?? []),
      );
    }
    if (relays.length) {
      this.opts.log(`${relays.length} message(s) for a subagent taken back unsent (${why}); they stay out of the message box.`);
      this.opts.onRelayUnsent?.(relays);
    }
  }

  /**
   * The process exited, or (`heard` false) the chat let go of it without hearing its exit (abandon). The exit of a
   * process let go of earlier is only logged: the chat was done with it then.
   */
  private onExit(child: ChatChild, code: number | null, signal: string | null, heard = true): void {
    if (heard) {
      const how = `code ${code}${signal ? `, signal ${signal}` : ''}`;
      this.opts.log(this.abandoned.has(child) ? `Exited after the chat let go of it: ${how}` : `Exited: ${how}`);
      this.lingering.delete(child);
      if (child.pid !== undefined) {
        this.opts.fork?.draft.left.delete(child.pid);
      }
    }
    // A process may write to the log as it exits; that is still this chat's own write.
    this.lastActivity = Date.now();
    if (this.child !== child) {
      return;
    }
    this.child = undefined;
    // A subagent waiting to be stopped went with the process.
    for (const s of [...this.stops.values()]) {
      s.settle('not-running');
    }
    // So did any rewind waiting for its reply.
    this.dropRewindRequests('Claude Code exited before it answered the rewind.');
    const expected = !!this.closing || this.disposed;
    // So did the message it had been given, when it never got to it (SA-533, SA-576), but not when the process refused the
    // hook flag: that one is sent again, below. Looked for before the ones sent with Send now: what the log says may be of
    // those too.
    const resend = !expected && this.hookEventsRefused && !this.began;
    // Whether a fork came of it is on the disk now. If none did, no session has the message, whatever was begun.
    const holds = this.forkMade || !heard ? undefined : this.opts.fork?.look();
    if (holds === 'message') {
      this.forkMade = true;
      this.nameFork(this.opts.fork!.draft.id);
    }
    const inUse = !this.initSeen && this.forkAsked !== undefined && this.forkAsked === this.forkKnown;
    const unread = holds === 'unreadable' && !inUse && this.forkKnown === undefined;
    const noFork = !this.forkMade && heard && !unread && (inUse || this.forkKnown === undefined);
    if (noFork) {
      this.sessionId = undefined;
    }
    // With a fork's log that can't be read, only the message's replay says that it ran.
    const waited =
      this.inFlight !== undefined && !resend && (noFork ? this.live.takeBackUnheld() : this.live.takeBackWaiting(this.began && !unread, this.opts.readLog));
    // Messages sent with Send now that it never took in went with it: they come back to the box (SA-136). One whose turn
    // had begun before its replay came is in the log.
    this.live.lookUpEarly(this.opts.readLog);
    this.giveBack(this.takeBackEarly(noFork), 'exit');
    if (this.earlyWait) {
      // It exited between a turn's result and the turn it owed a message sent with Send now (End chat now, say).
      this.stopEarlyWait();
      this.busy = false;
    }
    // What the process switched itself to ended with it.
    this.backToPicked();
    if (this.initSeen) {
      this.opts.onRanAndExited?.();
    }
    // A card still open can no longer be answered: nothing hangs on it, and it says why.
    this.live.abandonPending('Claude Code exited before it was answered.');
    if (!expected && this.hookEventsRefused && this.startWithoutHookEvents()) {
      this.opts.onChange();
      return;
    }
    // Remote Control ended with the process. A restart the chat made turns it on again in the next one (close).
    const remoteWasOn = this.remote.state !== 'off';
    const restartRemote = expected && !this.disposed && this.remoteWanted;
    this.remoteOffNow();
    if (restartRemote) {
      this.remoteWanted = true;
      this.remote = { state: 'starting' };
    } else if (remoteWasOn && !this.disposed) {
      this.live.notice('Remote Control is off: Claude Code exited. Turn it on again to reconnect.', 'info');
    }
    if (!expected) {
      const tail = this.stderrTail.length ? ` ${this.stderrTail.join(' ')}` : '';
      // Given back last, the message it never got to goes above the ones before in the box: it was sent first.
      const unsent = [...(this.inFlight !== undefined && waited ? [this.inFlight] : []), ...this.queue.splice(0)];
      const ended = `(exit code ${code ?? signal}).${tail}`;
      const said = noFork
        ? inUse
          ? forkExists(unsent.length > 0)
          : forkFailed(`Claude Code exited ${ended}`, unsent.length > 0)
        : `Claude Code ${this.busy ? 'stopped in the middle of the turn' : 'exited'} ${ended} The next message starts it again.`;
      this.live.notice(unread && waited ? `${said} ${FORK_UNSURE}` : said, code === 0 && !this.busy ? 'info' : 'error');
      this.live.dropQueued();
      this.live.expireAll();
      this.busy = false;
      this.inFlight = undefined;
      this.giveBack(unsent, 'exit');
    } else if (this.inFlight !== undefined && waited) {
      // The chat was ended: its queue came back then (end).
      if (unread) {
        this.live.notice(FORK_UNSURE, 'error');
      }
      this.giveBack([this.inFlight], 'end');
      this.inFlight = undefined;
    }
    this.opts.onChange();
  }

  /**
   * The process just exited because it does not know HOOK_EVENTS_FLAG (a Claude Code older than 2.1.89). It refused the
   * flag before reading stdin, so nothing was sent: a new process starts without the flag and gets the same message,
   * and Remote Control is asked for again if it was on its way. The chat goes on as it did before hook notices; none
   * show. False when there was nothing to start it for (no message in flight, no Remote Control), or the message may
   * have been read after all: the exit is then handled as any other, and the next start leaves the flag out anyway.
   */
  private startWithoutHookEvents(): boolean {
    this.hookEventsRefused = false;
    const resend = this.busy && this.inFlight !== undefined && !this.began ? this.inFlight : undefined;
    const remote = this.remoteWanted && this.remote.state !== 'off';
    if ((this.busy && !resend) || (!resend && !remote)) {
      return false;
    }
    this.opts.log(`This Claude Code does not know ${HOOK_EVENTS_FLAG} (it came in 2.1.89): starting it again without it. Hook notices will not show.`);
    this.remoteOffNow();
    const stopping = this.stopping;
    if (!this.start()) {
      // failStart has handed the message back and said why.
      return true;
    }
    if (resend) {
      this.write(messageLine(resend));
      // Stop was pressed before the first process exited: it is for this message all the same.
      this.stopping = stopping;
    }
    if (remote) {
      this.remoteWanted = true;
      this.sendRemote(true);
    }
    return true;
  }

  /** Why `child` refused to start, when this line of its stdout says so. */
  private refusal(ev: unknown, child: ChatChild): string | undefined {
    if (this.opts.fork) {
      return this.initSeen ? undefined : refusedStart(ev);
    }
    // Read after its exit, `initSeen` and `began` may be of the process started since.
    const began = this.child === child && this.busy && this.began;
    return this.inited.has(child) || began ? undefined : refusedSession(ev);
  }

  private onStdout(chunk: string, child: ChatChild): void {
    this.lastActivity = Date.now();
    this.stdout += chunk;
    let nl: number;
    let changed = false;
    let toStop = false;
    while ((nl = this.stdout.indexOf('\n')) >= 0) {
      const line = this.stdout.slice(0, nl).trim();
      this.stdout = this.stdout.slice(nl + 1);
      if (!line) {
        continue;
      }
      let ev: unknown;
      try {
        ev = JSON.parse(line);
      } catch {
        // Not a JSON line (a stray diagnostic): one bad line must not stop the chat.
        this.opts.log(`stdout (not JSON): ${line.slice(0, 200)}`);
        continue;
      }
      const reply = replyId(ev);
      if (reply) {
        this.ownReplies.add(reply);
        this.repliedAt = Date.now();
      }
      const refused = this.refusal(ev, child);
      if (refused !== undefined && !this.opts.fork && this.child !== child) {
        // Read after the process's exit, which gave the messages back. What was sent since is for the next process.
        if (!this.live.pieces.some((p) => p.kind === 'notice' && p.text.includes(refused))) {
          this.live.notice(sessionRefused(refused, this.sessionId !== undefined, false), 'error');
          changed = true;
        }
        continue;
      }
      if (refused !== undefined) {
        this.startRefused(refused);
        changed = true;
        continue;
      }
      const r = this.live.apply(ev, this.opts.readLog, !!this.stopping);
      changed ||= r.changed;
      this.began ||= beginsTurn(ev);
      if (r.control) {
        this.initializeReply(r.control);
        this.settingsReply(r.control);
      }
      if (r.control && this.remoteReply(r.control)) {
        changed = true;
      }
      if (r.control && this.modelReply(r.control)) {
        changed = true;
      }
      if (r.control && this.effortReply(r.control)) {
        changed = true;
      }
      if (r.control) {
        this.rewindReply(r.control);
      }
      if (r.control && this.usageRequests.delete(r.control.requestId)) {
        // A refusal, or an account without plan limits, leaves the figures as they were. How the login is billed is
        // passed on when the reply, with what the process said about the account, decides it.
        const limits = r.control.ok ? limitsFromUsageReply(r.control.response) : undefined;
        if (limits) {
          this.opts.onLimits?.(limits);
        }
        const billing = r.control.ok ? billingFrom(r.control.response, this.account) : undefined;
        if (billing) {
          this.opts.onBilling?.(billing);
        } else if (r.control.ok && noApiKeyInUse(r.control.response, this.account)) {
          this.opts.onNoApiKey?.();
        }
      }
      if (r.limits) {
        this.opts.onLimits?.(r.limits);
      }
      if (r.taskEnded) {
        this.taskEnded(r.taskEnded.taskId, r.taskEnded.status);
      }
      if (r.mcpDetails) {
        this.commandsChanged(r.mcpDetails);
      }
      if (r.bridge && this.remote.state !== 'off') {
        this.remote = { ...this.remote, bridge: r.bridge };
        changed = true;
      }
      if (r.init && !this.busy && this.child && !this.closing) {
        // `init` opens every turn (doc section 2). One the chat did not send came through Remote Control, or Claude Code
        // started it for a background agent's hand-back or a task's notification (doc section 1a). The chat counts it
        // as running, so Stop works and a message typed meanwhile waits for it (SA-233).
        this.opts.log(this.remote.state !== 'off' ? 'A turn started through Remote Control.' : 'A turn started that the chat did not send (a background task or agent reported back).');
        this.busy = true;
        this.requests = new Map();
        changed = true;
      }
      if (r.init && this.stopping) {
        // An interrupt read before this turn began doesn't stop it: it gets one below, unless it has ended by then.
        toStop = true;
      }
      if (r.init && this.earlyWait) {
        // The turn Claude Code runs for a message sent with Send now: the chat was kept busy for it (turnEnded).
        this.stopEarlyWait();
        this.requests = new Map();
      }
      if (r.init?.apiKeySource && !this.account?.apiKeySource) {
        // A CLI that did not say in `initialize` still names the key source in every turn's `init` (`none` for no key).
        this.account = { ...this.account, ...accountFromInitKeySource(r.init.apiKeySource) };
      }
      if (r.init) {
        this.initSeen = true;
        this.pickPending &&= this.restartAfterTurn;
        this.ranPicked ||= this.startedPicked;
        this.inited.add(child);
        this.initModel = r.init.model ?? this.initModel;
        if (r.init.model && r.init.model !== this.reportedModel) {
          this.reportedModel = r.init.model;
          changed = true;
        }
        this.opts.onInit?.(r.init);
        if (r.init.commands) {
          this.initCommands = r.init.commands;
          this.opts.onCommands?.(withDetails(r.init.commands, this.allDetails()));
        }
      }
      if (this.sessionId === undefined && r.init?.sessionId && !unsafeClaudeSessionId(r.init.sessionId)) {
        // A new session's first init names it (doc section 15): a restart from here on resumes it, never starts another.
        this.sessionId = r.init.sessionId;
        this.opts.log(`New session ${r.init.sessionId}.`);
        this.opts.onSessionId?.(r.init.sessionId);
      }
      if (!this.forkMade && this.sessionId !== undefined && this.initSeen) {
        // An id that is not the one asked for can't be looked for on the disk: the `init` has to do.
        this.forkMade = this.sessionId !== this.forkAsked;
        this.forkKnown = r.turnEnd ? this.sessionId : this.forkKnown;
      }
      const asked = r.init?.permissionMode ? this.awaitingInitMode : undefined;
      // A process's first mode is a change of the session's only when it is stricter than the one asked for.
      let own = asked === undefined || stricterMode(r.init?.permissionMode ?? asked, asked);
      if (r.init?.permissionMode) {
        this.awaitingInitMode = undefined;
        if (this.settingsInitPending && this.following) {
          // Started with no --permission-mode: the first init says which mode Claude Code's settings give. It wins over
          // what the extension read from them, and the next process the chat starts goes back to it.
          if (r.init.permissionMode !== this.settingsMode) {
            this.opts.log(`Claude Code's settings give the ${r.init.permissionMode} mode (the settings files read said ${this.settingsMode}).`);
            // The picker showed what the files gave, and now moves: the chat says why (SA-207).
            if (!this.opts.declineAll) {
              this.live.notice(settingsFallbackNotice(this.settingsMode, r.init.permissionMode), 'info');
            }
            changed = true;
          }
          this.settingsMode = r.init.permissionMode;
          this.next = this.settingsPick().mode;
          own = false;
        }
        this.settingsInitPending = false;
      }
      const reportedMode = r.init?.permissionMode ?? r.mode;
      if (reportedMode && this.modeReported(reportedMode, own)) {
        changed = true;
      }
      if (asked === 'auto' && r.init?.permissionMode && r.init.permissionMode !== asked) {
        this.autoRefused = true;
      }
      if (asked && r.init?.permissionMode && r.init.permissionMode !== asked) {
        // Claude Code did not take the mode it was started in. The picker follows it as for any init; this says why.
        const reported = r.init.permissionMode;
        this.opts.log(`Started with --permission-mode ${asked}, but init reports ${reported}.`);
        if (!this.opts.declineAll) {
          this.live.notice(modeFallbackNotice(asked, reported, pickerMode(reported, this.mode) === this.mode, this.mode), 'info');
        }
        changed = true;
      }
      if (r.request) {
        // One request sends an `assistant` event per content block; the last one's usage is the request's.
        this.requests.set(r.request.messageId ?? `request-${this.requests.size}`, r.request);
      }
      if (r.reply) {
        this.write(r.reply);
      }
      if (r.turnEnd) {
        changed = true;
        toStop = false;
        this.turnEnded(r.turnEnd);
      }
    }
    // Once stdin is closed (End chat now) nothing more can be written: the process is killed if it doesn't exit in time.
    if (toStop && this.child && (!this.closing || this.letGo || this.remoteOff)) {
      this.sendInterrupt();
    }
    if (changed) {
      this.opts.onChange();
    }
  }

  /**
   * A `result`. One result may answer two prompts, when the turn took in a message sent with Send now (SA-136): the
   * cost and the report are the turn's, once. A message sent with Send now that the turn did not take in runs as the
   * next turn (doc section 1), so the chat stays busy for it, and nothing queued is written before its `result`.
   */
  private turnEnded(end: TurnEnd): void {
    if (this.child && this.inFlight !== undefined && (end.foreign || end.unsure)) {
      // A turn Claude Code ran for a hand-back or a notification it had queued before the chat's message came
      // (LiveChat.result). The message runs as the next turn, also when this one was stopped (doc section 1a), so the
      // chat stays busy for it, as for a message sent with Send now. With a stop still to reach the message, so does it for
      // a turn that may have been such a one: the message's own would then begin with nothing to stop it.
      this.opts.log(
        end.foreign
          ? 'A turn the chat did not send ended first: the message sent runs as the next one.'
          : 'A turn ended after Stop with no sign that it was of the message sent: waiting for whether that one still begins.',
      );
      this.lastTurn = { cost: end.cost, durationMs: end.durationMs, error: end.isError || undefined, interrupted: end.interrupted || undefined };
      this.opts.onTurnEnd?.({ ...end, model: this.initModel, requests: [...this.requests.values()] });
      this.requests = new Map();
      this.stopEarlyWait();
      this.earlyWait = setTimeout(() => this.earlyTurnMissed(), this.opts.earlyTurnWaitMs ?? EARLY_TURN_WAIT_MS);
      this.earlyWait.unref?.();
      return;
    }
    const unread = this.stopping && end.unread ? this.inFlight : undefined;
    this.inFlight = undefined;
    if (this.stopping === 'sent') {
      // The message's turn is over: one sent with Send now that runs next is not stopped.
      this.stopping = undefined;
    }
    if (unread) {
      // Stopped before Claude Code took the message in: the session doesn't have it.
      this.live.dropLastSent();
      this.giveBack([unread], 'stop');
    }
    this.lastTurn = { cost: end.cost, durationMs: end.durationMs, error: end.isError || undefined, interrupted: end.interrupted || undefined };
    const requests = [...this.requests.values()];
    this.requests = new Map();
    this.opts.onTurnEnd?.({ ...end, model: this.initModel, requests });
    if (this.child && this.pendingEarly().length) {
      this.opts.log('A message sent with Send now was not taken into the turn: it runs as the next one.');
      this.stopEarlyWait();
      this.earlyWait = setTimeout(() => this.earlyTurnMissed(), this.opts.earlyTurnWaitMs ?? EARLY_TURN_WAIT_MS);
      this.earlyWait.unref?.();
      return;
    }
    this.afterTurn();
  }

  /**
   * No turn came for the messages sent with Send now: Claude Code took them in after all, and the chat is idle. Not sooner,
   * also when a stop was still to reach them: Claude Code runs a line once written, whatever was interrupted.
   */
  private earlyTurnMissed(): void {
    this.earlyWait = undefined;
    if (!this.busy) {
      return;
    }
    if (this.stopping) {
      // The turns were stopped (SA-622, SA-670): what neither a replay nor the log has was not taken in.
      this.opts.log('No turn started for the message sent: it goes back to the box unless the session has it.');
      const waited = this.live.takeBackUnread(this.opts.readLog) && this.inFlight !== undefined ? [this.inFlight] : [];
      this.giveBack([...waited, ...this.takeBackEarly()], 'stop');
    } else {
      this.opts.log('No turn started for the message sent with Send now: taking it as answered.');
    }
    this.inFlight = undefined;
    this.live.settleEarly();
    this.early.clear();
    this.afterTurn();
    this.opts.onChange();
  }

  /**
   * The chat is between turns: an ended chat closes, a restart or a model or effort change goes, and the next queued
   * message is sent.
   */
  private afterTurn(): void {
    this.busy = false;
    this.stopping = undefined;
    // A Stop pressed while the chat waited for a turn that never came (earlyWait) is not for the next message's.
    this.live.interrupting = false;
    this.askUsage();
    // An ended chat's last turn is in: now its stdin closes.
    this.letGo?.();
    if (this.restartAfterTurn || this.effortRestart) {
      // The new process starts on the picked model and effort (start), so neither is sent to this one.
      this.restartAfterTurn = false;
      this.effortRestart = false;
      void this.close();
    } else if (this.child && !this.closing && !this.disposed) {
      // Before the next queued message, so that one runs on the new model and effort.
      if (this.modelAfterTurn) {
        this.sendModel(this.modelAfterTurn.before);
      }
      if (this.effortAfterTurn) {
        this.sendEffort();
      }
    }
    void this.pump();
  }

  /**
   * Asks the process for the plan's usage limits (doc section 11), so each turn confirms them even when no
   * `rate_limit_event` came. Only for a chat that shows them, and not more often than USAGE_ASK_MS.
   */
  private askUsage(): void {
    if (!this.opts.onLimits || !this.child || this.closing || Date.now() - this.usageAskedAt < USAGE_ASK_MS) {
      return;
    }
    this.usageAskedAt = Date.now();
    const id = `usage-${++this.requestSeq}`;
    this.usageRequests.add(id);
    this.write(usageRequestLine(id));
  }

  /** The process is gone (or never started): Remote Control is off, and nothing waits on a reply about it. */
  private remoteOffNow(): void {
    this.remote = { state: 'off' };
    this.remoteWanted = false;
    this.remoteRequests.clear();
    if (this.remoteOff) {
      clearTimeout(this.remoteOff.timer);
      this.remoteOff = undefined;
    }
  }

  private write(line: string): void {
    try {
      this.child?.stdin?.write(line);
    } catch (err) {
      this.opts.log(`stdin: ${(err as Error).message}`);
    }
  }

  /**
   * Ends the process: stdin closed, then killed if it does not exit within the grace period. With a turn running,
   * `finishTurn` keeps stdin open until the turn's result (letting it finish); otherwise the turn is interrupted first.
   */
  private close(finishTurn = false): Promise<void> {
    const child = this.child;
    if (!child) {
      return Promise.resolve();
    }
    if (this.closing) {
      return this.closing;
    }
    // A background subagent's card can still be open between turns. After this nothing reads an answer, and the agent ends
    // with the process. (An ended chat has denied its cards already: end.)
    this.denyPending(RESTART_DENY_MESSAGE, 'Claude Code was restarted before it was answered.');
    if (this.busy && !finishTurn) {
      // Closing stdin alone lets the running turn finish (doc section 4), so it is interrupted first.
      this.sendInterrupt();
    }
    this.closing = new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let fallback: ReturnType<typeof setTimeout> | undefined;
      child.on('exit', () => {
        if (this.abandoned.has(child)) {
          // Late: the chat let go of it already, and a restart since may have a close of its own under way.
          return;
        }
        this.letGo = undefined;
        clearTimeout(timer);
        clearTimeout(fallback);
        resolve();
      });
      const endStdin = () => {
        timer = setTimeout(() => {
          this.opts.log('Did not exit after stdin closed; killing it.');
          try {
            child.kill();
          } catch {
            // Already gone.
          }
          // A kill whose exit is never reported must not hold up whoever waits for this (window close above all).
          fallback = setTimeout(() => {
            this.abandon(child);
            resolve();
          }, KILL_WAIT_MS);
        }, this.graceMs);
        try {
          child.stdin?.end();
        } catch {
          // Already closed.
        }
      };
      this.letGo = () => {
        this.letGo = undefined;
        if (this.remote.state === 'off' || this.child !== child) {
          endStdin();
          return;
        }
        // Remote Control is turned off first, so the log does not keep naming the bridge session (doc section 10).
        // Its state goes to off at once; stdin closes on the reply, or after a short wait for one.
        const id = this.sendRemote(false);
        this.remote = { state: 'off' };
        let gone = false;
        const go = () => {
          if (gone) {
            return;
          }
          gone = true;
          if (this.remoteOff?.id === id) {
            clearTimeout(this.remoteOff.timer);
            this.remoteOff = undefined;
          }
          endStdin();
        };
        this.remoteOff = { id, go, timer: setTimeout(go, REMOTE_OFF_WAIT_MS) };
      };
      if (!(this.busy && finishTurn)) {
        this.letGo();
      }
    }).then(() => {
      this.closing = undefined;
      this.letGo = undefined;
      this.busy = false;
      // A restart the chat made (a new permission mode) with Remote Control on: the new process starts now and turns it
      // on again, so the remote side is not left without a chat until the next message from here.
      if (this.remoteWanted && !this.disposed && !this.child) {
        if (this.start()) {
          this.sendRemote(true);
        }
      }
      this.opts.onChange();
    });
    this.opts.onChange();
    return this.closing;
  }

  /**
   * A closing process whose exit was not reported KILL_WAIT_MS after the kill: the chat lets go of it as if it had
   * exited, while `closing` is still set, so it is taken as the expected exit of a restart (no notice). The next message
   * then starts a new process rather than going to this one, and its late output and exit are not read (SA-380).
   */
  private abandon(child: ChatChild): void {
    this.opts.log('No exit reported after the kill; no longer waiting for it.');
    if (this.child !== child) {
      return;
    }
    this.abandoned.add(child);
    this.lingering.add(child);
    if (child.pid !== undefined && !this.forkMade) {
      this.opts.fork?.draft.left.add(child.pid);
    }
    this.onExit(child, null, null, false);
  }
}

// ---------- a one-shot turn: the keep-warm ping ----------

/**
 * What a keep-warm ping adds to chatArgs (keep-alive doc section 9): the turn leaves the session's log alone, a tool
 * loop stops after one request, and Claude Code denies any tool call itself without asking.
 */
export const ONE_SHOT_ARGS: readonly string[] = ['--no-session-persistence', '--max-turns', '1', '--permission-mode', 'dontAsk'];

/**
 * A log written this recently by something other than the extension's own chat may have another writer (doc section
 * 8): the chat asks before starting, and keep-warm skips its ping.
 */
export const RECENT_WRITE_MS = 10_000;

/** Why a one-shot run stopped when its `signal` was aborted. */
export const ONE_SHOT_ABORTED = 'Stopped: the window is closing.';
/** How long an aborted one-shot run's process gets to exit after its stdin closes before it is killed. */
export const ONE_SHOT_ABORT_GRACE_MS = 1500;

/** What a one-shot run answers a permission request with, should one still come. */
export const ONE_SHOT_DENY_MESSAGE = 'Not approved: this run takes no tool calls. Reply in text only.';

export interface OneShotOptions {
  sessionId: string;
  launch: ChatOptions['launch'];
  spawn: Spawner;
  log: (line: string) => void;
  /** The one user turn. */
  text: string;
  /** Appended to chatArgs; ONE_SHOT_ARGS when not given. */
  extraArgs?: readonly string[];
  /** Put before chatArgs, as ChatOptions' startArgs: a keep-warm ping's `--mcp-config`, the same as its chat's (SA-430). */
  startArgs?: () => readonly string[];
  /** Asked when `init` arrives: a reason to stop the run (the model is not the session's), or undefined to go on. */
  checkInit?: (init: { permissionMode?: string; model?: string }) => string | undefined;
  /** Stops the run when no `result` has come by then. */
  timeoutMs?: number;
  /** Stops the run when aborted (the window is closing); it resolves as failed once its process has exited. */
  signal?: AbortSignal;
}

/** How a one-shot run went. Its process has exited by the time this is known. */
export type OneShotResult =
  | { ok: true; turn: TurnReport }
  | {
      ok: false;
      error: string;
      /** The turn, when it ended with an error or was stopped. */
      turn?: TurnReport;
      /** The model `init` reported, when it came. */
      model?: string;
    };

/**
 * Runs one turn in its own ClaudeChat and ends it: the same process code as the chat, with `extraArgs` on the command
 * line and every permission request declined at once, since nobody is there to answer a card. Resolves once the
 * process has exited, with the turn's model and per-request usage, or with why there was none: the CLI would not
 * start or exited early, checkInit refused the run, the timeout passed, or the turn failed.
 */
export function runOneShot(o: OneShotOptions): Promise<OneShotResult> {
  if (!o.text.trim()) {
    return Promise.resolve({ ok: false, error: 'Nothing to send.' });
  }
  if (o.signal?.aborted) {
    return Promise.resolve({ ok: false, error: ONE_SHOT_ABORTED });
  }
  return new Promise<OneShotResult>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let model: string | undefined;
    const lastError = (): string | undefined => {
      // A hook's blocked or failed line is error-toned too, but it is not why the run ended: the exit's own notice is.
      const notes = chat.live.pieces.filter((p): p is Extract<LivePiece, { kind: 'notice' }> => p.kind === 'notice' && p.tone === 'error' && !p.hook);
      return notes[notes.length - 1]?.text;
    };
    // The window is closing: the process gets as long to exit as the chats get then, not a stopped run's 3 s.
    const onAbort = (): void => finish({ ok: false, error: ONE_SHOT_ABORTED, model }, true, ONE_SHOT_ABORT_GRACE_MS);
    const finish = (r: OneShotResult, stop = false, graceMs?: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      void (stop ? chat.stopNow(graceMs) : chat.end()).then(() => resolve(r));
    };
    const chat: ClaudeChat = new ClaudeChat({
      sessionId: o.sessionId,
      launch: o.launch,
      // Overridden by the --permission-mode in extraArgs when it has one; declineAll answers any request either way.
      mode: 'deny',
      spawn: o.spawn,
      // A one-shot run makes no edits, so it keeps nothing to rewind: no file-history copies or log records.
      fileCheckpoints: false,
      log: o.log,
      extraArgs: [...(o.extraArgs ?? ONE_SHOT_ARGS)],
      startArgs: o.startArgs,
      declineAll: ONE_SHOT_DENY_MESSAGE,
      onUnsent: () => undefined,
      onChange: () => {
        // Nothing running and no result: the CLI would not start, or exited before the turn ended.
        if (!settled && !chat.active) {
          finish({ ok: false, error: lastError() ?? 'Claude Code exited before the turn ended.', model });
        }
      },
      onInit: (init) => {
        model = init.model ?? model;
        const why = o.checkInit?.(init);
        if (why) {
          finish({ ok: false, error: why, model }, true);
        }
      },
      // The bare reason: the chat's own words are about a message box, and nobody typed this message.
      onStartRefused: (why) => finish({ ok: false, error: why, model }),
      onTurnEnd: (turn) =>
        finish(turn.isError || turn.interrupted ? { ok: false, error: turn.error ?? 'The turn was stopped.', turn, model: turn.model } : { ok: true, turn }),
    });
    if (o.timeoutMs !== undefined) {
      const ms = o.timeoutMs;
      timer = setTimeout(() => finish({ ok: false, error: `No reply within ${Math.round(ms / 1000)}s.`, model }, true), ms);
    }
    o.signal?.addEventListener('abort', onAbort);
    chat.send(o.text);
  });
}
