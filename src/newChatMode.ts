// The sidebar's Permission Mode for New Chats… picker (SA-208): the `claudeSessions.chatPermissionMode` values, the
// first one ("Claude Code's settings") saying what Claude Code's own settings give now. No VS Code imports here, so it
// can be unit-tested with plain Node.

import { FOLLOW_CLAUDE_CODE, MODE_NAMES, PERMISSION_MODES, pickerMode, StartingMode, startingPermissionMode } from './claudeChat';
import { ClaudeDefaults, SOURCE_NAMES } from './claudeSettings';

/** One row of the picker. */
export interface NewChatModeItem {
  /** The setting's value this row writes. */
  value: StartingMode;
  label: string;
  /** "current" on the row the setting names now. */
  description?: string;
  detail: string;
  /** Whether the setting names this row now. */
  current: boolean;
}

/** What each mode does, as the setting's own descriptions say it. */
const MODE_DETAILS: Record<(typeof PERMISSION_MODES)[number], string> = {
  ask: 'Edits and commands that need approval show a card in the transcript, to allow or deny.',
  acceptEdits: 'File edits and file-system commands in the session folder run without asking; anything else asks you.',
  plan: 'Claude only plans, then asks you to approve the plan.',
  auto: "Claude Code's own classifier decides what runs; nothing is asked.",
  deny: 'Anything that needs approval is declined without asking, and Claude carries on without it.',
};

/**
 * What Claude Code's settings give a new chat now, as the first row's detail: the mode, named as the chat's picker
 * names it (a mode it has no entry for keeps its CLI name), and where it came from. `projectKnown` is false when the
 * settings were read without a project folder (no single workspace folder), so a project's own may set another.
 */
export function claudeCodeModeDetail(defaults: ClaudeDefaults, projectKnown: boolean): string {
  const caveat = projectKnown ? '' : "; a project's own .claude settings can set another";
  const mode = defaults.mode;
  if (!mode) {
    return `${MODE_NAMES.ask}: none of your Claude Code settings sets a mode${caveat}`;
  }
  const shown = pickerMode(mode.value, 'ask');
  return `${shown ? MODE_NAMES[shown] : mode.value}, from ${SOURCE_NAMES[mode.source]}${caveat}`;
}

/**
 * The picker's rows: "Claude Code's settings" first, then each mode in the chat picker's order. `setting` is the
 * setting's value now; a missing or unknown one is Claude Code's settings, as the chat reads it.
 */
export function newChatModeItems(setting: unknown, defaults: ClaudeDefaults, projectKnown: boolean): NewChatModeItem[] {
  const now = startingPermissionMode(setting);
  const row = (value: StartingMode, label: string, detail: string): NewChatModeItem => ({
    value,
    label,
    detail,
    current: value === now,
    ...(value === now ? { description: 'current' } : {}),
  });
  return [
    row(FOLLOW_CLAUDE_CODE, "Claude Code's settings", claudeCodeModeDetail(defaults, projectKnown)),
    ...PERMISSION_MODES.map((m) => row(m, MODE_NAMES[m], MODE_DETAILS[m])),
  ];
}

/**
 * The value to write for a picked row: none (the setting removed, as the Settings editor does for a default) for
 * Claude Code's settings, which is the setting's default; else the mode.
 */
export const settingValueFor = (value: StartingMode): string | undefined => (value === FOLLOW_CLAUDE_CODE ? undefined : value);
