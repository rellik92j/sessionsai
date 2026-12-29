// The tools whose sessions the extension lists, and what differs between them.
// No VS Code imports here so it can be unit-tested with plain Node.

import { isInside } from './format';
import { decodeProjectDir, SessionInfo, SessionSource } from './sessionParser';

export type { SessionSource };

export const SOURCE_IDS: SessionSource[] = ['claude', 'copilot-cli', 'vscode-chat'];

export interface SourceInfo {
  id: SessionSource;
  /** Full name, for settings, menus and tooltips. */
  label: string;
  /** Chip and badge text. */
  short: string;
  /** Codicon name. */
  icon: string;
  /** Who replies in the transcript. */
  assistant: string;
  /** The primary action's button text and tooltip. */
  resumeLabel: string;
  resumeTitle: string;
}

export const SOURCES: Record<SessionSource, SourceInfo> = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    short: 'Claude',
    icon: 'sparkle',
    assistant: 'Claude',
    resumeLabel: 'Resume',
    resumeTitle: 'Resume this session with the Claude Code CLI',
  },
  'copilot-cli': {
    id: 'copilot-cli',
    label: 'GitHub Copilot CLI',
    short: 'Copilot CLI',
    icon: 'copilot',
    assistant: 'Copilot',
    resumeLabel: 'Resume',
    resumeTitle: 'Resume this session with the GitHub Copilot CLI',
  },
  'vscode-chat': {
    id: 'vscode-chat',
    label: 'VS Code Chat',
    short: 'VS Code Chat',
    icon: 'chat-sparkle',
    assistant: 'Copilot',
    resumeLabel: 'Open in Chat',
    resumeTitle: 'Open this conversation in VS Code Chat',
  },
};

/** Group label for sessions with no known folder (VS Code chats in an empty window, for example). */
export const NO_FOLDER = 'No folder';

/**
 * Where a session can be continued: one of the tools, the Claude Code extension's chat (vs its CLI), or 'chat-here', a
 * new Claude Code session in one of this extension's own transcript tabs (Chat here), whatever tool the session was in.
 */
export type ContinueTarget = SessionSource | 'claude-chat' | 'chat-here';
export const CONTINUE_TARGETS: ContinueTarget[] = [...SOURCE_IDS, 'claude-chat', 'chat-here'];

/** Whether a message can go to this same session in `target`, rather than to a new one with a handoff. */
export function canResumeIn(source: SessionSource, target: ContinueTarget): boolean {
  // VS Code Chat can reopen a saved chat but not put a message into it, so it always takes a handoff.
  return source === 'claude' ? target === 'claude' || target === 'claude-chat' : source === 'copilot-cli' && target === 'copilot-cli';
}

/**
 * Where the one-click Continue in New Session goes (the transcript's top bar, the sidebar card and its right-click, the
 * /clear note's button), as the `continueInNewSessionTarget` setting says: 'chatHere' (the default) a new Chat here tab,
 * 'sameTool' the session's own tool. A value this build does not know is the default.
 */
export type OneClickContinueSetting = 'chatHere' | 'sameTool';
export const oneClickContinueSetting = (value: unknown): OneClickContinueSetting => (value === 'sameTool' ? 'sameTool' : 'chatHere');

/** The one-click's target for a session from `source`, with the setting's value `setting`. */
export function oneClickContinueTarget(source: SessionSource, setting: unknown): ContinueTarget {
  return oneClickContinueSetting(setting) === 'sameTool' ? source : 'chat-here';
}

/** The one-click's tooltip where it goes to Chat here, in every place it shows. */
export const CHAT_HERE_CONTINUE_TITLE = 'Continue in a new Chat here tab, with a handoff of where this one left off';

/**
 * The one-click's tooltip: on the sidebar card (`card`), or on the transcript's top bar and the /clear note (`topBar`).
 * With 'sameTool' these are the tooltips from before Chat here was the default, word for word.
 */
export function oneClickContinueTitle(place: 'card' | 'topBar', source: SessionSource, setting: unknown): string {
  if (oneClickContinueSetting(setting) === 'chatHere') {
    return CHAT_HERE_CONTINUE_TITLE;
  }
  if (place === 'card') {
    return source === 'vscode-chat'
      ? 'Continue in a new chat, with a handoff of where this one left off'
      : 'Continue in a new session: starts the CLI with a handoff of where this one left off';
  }
  return source === 'vscode-chat'
    ? 'Start a new chat with a handoff of where this one left off'
    : `Start a new ${SOURCES[source].label} session with a handoff of where this one left off`;
}

/** Added to a one-click Chat here tab's start error: the setting that takes the one-click back to the session's tool. */
export const ONE_CLICK_SAME_TOOL_HINT =
  "To continue in the session's own tool instead, set claudeSessions.continueInNewSessionTarget to sameTool.";

/**
 * Where a Chat here tab's Claude Code process starts: the executable `resolve` finds, in the session's folder `cwd`
 * (`folderExists`: whether it is there), or why it cannot. `isNew`: a new session's tab rather than a resumed one.
 * `oneClick`: the tab was opened by the one-click Continue in New Session, so when the executable can't be started from
 * here (not found, or a Windows script shim the chat refuses) the error also names the setting that sends the one-click
 * to the session's own tool. A folder that is gone gets no hint: the session's own tool would miss it as well.
 */
export function claudeChatLaunch(
  cwd: string | undefined,
  folderExists: boolean,
  isNew: boolean,
  resolve: () => { exe: string } | { error: string },
  oneClick = false,
): { exe: string; cwd: string } | { error: string } {
  if (!cwd || !folderExists) {
    return {
      error: isNew
        ? `The folder for this new session no longer exists (${cwd || 'unknown'}), so Claude Code cannot start there.`
        : `The session's folder no longer exists (${cwd || 'unknown'}). Claude Code finds a session by the folder it ran in, so it cannot be resumed from here.`,
    };
  }
  const found = resolve();
  if ('error' in found) {
    return oneClick ? { error: `${found.error} ${ONE_CLICK_SAME_TOOL_HINT}` } : found;
  }
  return { exe: found.exe, cwd };
}

/**
 * The warning Continue in New Session shows before it starts a new session in `target` for a session whose folder is
 * `cwd` (`exists`: whether that folder is there), or undefined for none. The chats (VS Code Chat, the Claude Code
 * extension) take no folder. Chat here warns only for a folder that is known but gone: a session that never had one (a
 * VS Code chat from an empty window) opens quietly in the workspace folder, or asks for one.
 */
export function continueFolderWarning(cwd: string, exists: boolean, target: ContinueTarget): string | undefined {
  if (exists || target === 'vscode-chat' || target === 'claude-chat' || (target === 'chat-here' && !cwd)) {
    return undefined;
  }
  return `The session's folder no longer exists (${cwd || 'unknown'}). The new session starts in the default folder.`;
}

/**
 * Whether the session's folder `cwd` is open in a window on `folders`: one of them, or a folder inside one. True for a
 * session with no known folder ('') too, since nothing says it belongs elsewhere. Only the paths are compared, so a
 * folder that is gone counts by where it was.
 */
export const folderOpenHere = (cwd: string, folders: readonly string[]): boolean => !cwd || folders.some((f) => isInside(cwd, f));

/**
 * What putting a handoff in a new VS Code chat does (SA-719). An agent there works in the window's folders and may edit
 * files without asking, so a request (`send`) goes at once only when the session's folder `cwd` is open in the window
 * (`folders`). Otherwise the text waits in the chat's box, as a handoff with no request always does, and `notice` says
 * why and what to do. `exists`: whether `cwd` is still there.
 */
export function vscodeChatHandoff(cwd: string, exists: boolean, folders: readonly string[], send: boolean): { send: boolean; notice?: string } {
  if (folderOpenHere(cwd, folders)) {
    return { send };
  }
  const where = folders.length === 0 ? 'with no folder open' : folders.length === 1 ? "in this window's folder instead" : "in this window's folders instead";
  return {
    send: false,
    notice:
      `${send ? "Your message was not sent. It is in a new chat's message box, and still in the transcript's too." : "The handoff is in a new chat's message box."} ` +
      (exists
        ? `The session ran in ${cwd}, which isn't open in this window, so the chat would work ${where}. To work there, open that folder in VS Code and continue the session from that window.`
        : `The session ran in ${cwd}, which no longer exists, so the chat would work ${where}.`) +
      ' To go on here, send it from the chat.',
  };
}

/** A session's source; sessions built without one (by commands' callers, say) are Claude Code's. */
export const sourceOf = (s: SessionInfo): SessionSource => s.source ?? 'claude';

/** Identifies a session across sources, whose ids may collide. */
export const sessionKey = (s: SessionInfo): string => s.key ?? `${sourceOf(s)}:${s.id}`;

export const isClaude = (s: SessionInfo) => sourceOf(s) === 'claude';

/**
 * Whether the sidebar's Hide Empty Sessions leaves a session out: nothing typed and nothing answered. A Claude Code
 * session renamed before its first prompt is kept; an untouched chat with a title is not.
 */
export const isEmptySession = (s: SessionInfo) =>
  s.promptCount === 0 && s.assistantCount === 0 && !(isClaude(s) && s.titleSource !== 'none');

/** Whether Rename Session can set this session's name: Claude Code's and Copilot CLI's; VS Code Chat keeps its own. */
export const canRename = (s: SessionInfo) => sourceOf(s) === 'claude' || sourceOf(s) === 'copilot-cli';

/** The folder a session was started in; '' when unknown (only possible outside Claude Code). */
export function sessionFolder(s: SessionInfo): string {
  return s.cwd ?? (isClaude(s) && s.projectDir ? decodeProjectDir(s.projectDir) : '');
}

export const isSource = (v: unknown): v is SessionSource => typeof v === 'string' && (SOURCE_IDS as string[]).includes(v);

/** A sources setting or message as a list of known sources; anything that isn't an array means all of them. */
export function toSources(value: unknown): SessionSource[] {
  return Array.isArray(value) ? SOURCE_IDS.filter((id) => value.includes(id)) : [...SOURCE_IDS];
}

/** Names accepted after `source:` in a search. */
const ALIASES: Record<string, SessionSource> = {
  claude: 'claude',
  'claude-code': 'claude',
  copilot: 'copilot-cli',
  cli: 'copilot-cli',
  'copilot-cli': 'copilot-cli',
  chat: 'vscode-chat',
  vscode: 'vscode-chat',
  'vscode-chat': 'vscode-chat',
};

export const sourceAlias = (name: string): SessionSource | undefined => ALIASES[name.toLowerCase()];
