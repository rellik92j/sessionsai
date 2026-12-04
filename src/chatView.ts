// The in-view chat's pending messages, drawn below the logged transcript until the log catches up with them.
// No VS Code imports here, so it can be unit-tested with plain Node.

import {
  AskQuestion,
  CHAT_MODELS,
  ChatMessage,
  ChatStatus,
  LivePiece,
  LOCAL_SETTINGS_FILE,
  LocalRuleGrant,
  MAX_ANSWER_CHARS,
  MAX_DENY_NOTE_CHARS,
  MODE_NAMES,
  PERMISSION_MODES,
  PermissionMode,
  PermissionPiece,
  PermissionRule,
  PlanApproveMode,
  pickerMode,
  SessionGrant,
} from './claudeChat';
import { FromSettings, SettingsSource, SOURCE_NAMES } from './claudeSettings';
import { COPILOT_MODES, CopilotMode } from './copilotChat';
import { shortArgs, type SessionSource } from './sessionParser';
import { escapeHtml, formatUsd } from './format';
import { diffFile } from './proposedEdit';
import { Todo, TodoStatus, TodoTracker } from './insights';
import { renderMarkdown } from './markdown';

const CLAUDE_MARK = `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><g stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 3.5v17M3.5 12h17M6 6l12 12M18 6L6 18"/></g></svg>`;

/**
 * The permission modes as the chat's picker shows them. `note` ends the message box's line "Chats with this session
 * in this tab. <tool> runs in the background; <note>".
 */
export const MODE_LABELS: Record<PermissionMode, { label: string; title: string; note: string }> = {
  ask: { label: MODE_NAMES.ask, title: 'Edits and commands that need approval show a card here, to allow or deny.', note: 'tools that need approval ask you here first.' },
  acceptEdits: {
    label: MODE_NAMES.acceptEdits,
    title: 'File edits and file-system commands in the session folder run without asking; anything else asks you here.',
    note: 'tools that need approval ask you here first.',
  },
  plan: { label: MODE_NAMES.plan, title: 'Claude only plans, then asks you here to approve the plan.', note: 'tools that need approval ask you here first.' },
  auto: { label: MODE_NAMES.auto, title: "Claude Code's own classifier decides what runs; nothing is asked.", note: 'tools that need approval ask you here first.' },
  deny: { label: MODE_NAMES.deny, title: 'Anything that needs approval is declined without asking, and Claude carries on without it.', note: 'tools that need approval are declined.' },
};

/**
 * Copilot CLI cannot ask for approval in a chat run from here, so its modes say up front what runs (copilotChat.ts).
 * A change applies from the next message.
 */
export const COPILOT_MODE_LABELS: Record<CopilotMode, { label: string; title: string; note: string }> = {
  read: {
    label: 'Read only',
    title: 'Copilot can read and search files in the session folder. File edits and shell commands are declined (Copilot CLI cannot ask here).',
    note: 'it can read files, and edits and commands are declined.',
  },
  edits: {
    label: 'Allow edits',
    title: 'Copilot can also edit files (--allow-tool=write). Shell commands are still declined.',
    note: 'it can read and edit files, and commands are declined.',
  },
  all: {
    label: 'Allow all tools',
    title: 'Every tool runs without asking, shell commands included (--allow-all-tools). Paths stay limited to the session folder.',
    note: 'every tool runs without asking, shell commands included.',
  },
};

/** Aliases Claude Code's `--model` takes besides the picker's own (CHAT_MODELS), by the name the picker gives them. */
const MORE_ALIASES: Record<string, string> = { opusplan: 'Opus Plan', default: 'Default' };

/** Suffixes a provider or gateway adds to a model's name that say something, as the tag the short name keeps. */
const MODEL_TAGS: Record<string, string> = { thinking: 'Thinking', beta: 'Beta', preview: 'Preview', free: 'Free', extended: 'Extended' };

/** Words a readable name writes in capitals. */
const MODEL_ACRONYMS = new Set(['gpt', 'ai', 'api', 'llm', 'oss', 'glm', 'vl', 'xl']);

/**
 * The model picker's short name for a model (SA-212), always readable, never cut:
 * - an alias by its label (`opus` → "Opus", `opusplan` → "Opus Plan");
 * - a Claude model's family and version (`claude-opus-5-5`, `claude-opus-5.5` → "Opus 5.5", `claude-3-5-sonnet-20241022`
 *   → "Sonnet 3.5"), with what a provider wraps it in dropped: a Bedrock ARN or region prefix (`us.anthropic.`), a
 *   gateway's `anthropic/`, a `-v1:0`, `@20250514`, date stamp (`-20250514`, `-2025-05-14`) or `-latest`;
 * - the tags that say something kept after it: "(1M)" for `[1m]`, and `-thinking`, `:beta`, `:free`, `-preview`;
 * - anything else as a readable form of the name itself: split into words, each capitalised (GPT and a few other
 *   acronyms in capitals), version digits joined with dots, so `gpt-5-codex` → "GPT 5 Codex".
 */
export function shortModelName(id: string): string {
  if (typeof id !== 'string' || !id.trim()) return '';
  let rest = id.trim();
  const tags: string[] = [];
  const oneM = /\[1m\]$/i.test(rest);
  if (oneM) rest = rest.slice(0, -4);
  // A Bedrock ARN: the model or inference profile after the `/`. An application inference profile's own id says
  // nothing about the model, so it is named as one.
  const arn = /^arn:aws[\w-]*:bedrock:[^:]*:[^:]*:([\w-]+)\/(.+)$/i.exec(rest);
  if (arn) {
    if (/^application-inference-profile$/i.test(arn[1]) && !/claude|anthropic/i.test(arn[2])) return `Bedrock profile ${arn[2]}${oneM ? ' (1M)' : ''}`;
    rest = arn[2];
  }
  // A gateway's or proxy's prefix: `anthropic/claude-sonnet-4.5`, `my-proxy/foo_model-2`.
  rest = rest.slice(rest.lastIndexOf('/') + 1);
  // What providers add at either end, as often as it comes.
  for (let before = ''; before !== rest; ) {
    before = rest;
    rest = rest
      .replace(/^(?:[a-z]{2,6}\.)?anthropic\./i, '')
      .replace(/-v\d+(?::\d+)?$/i, '')
      .replace(/@(?:\d{8}|latest)$/i, '')
      .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/i, '');
    const tag = /[-:](thinking|beta|preview|free|extended)$/i.exec(rest);
    if (tag) {
      tags.unshift(MODEL_TAGS[tag[1].toLowerCase()]);
      rest = rest.slice(0, tag.index);
    }
  }
  if (oneM) tags.push('1M');
  const tail = tags.length ? ` (${tags.join(', ')})` : '';
  const lower = rest.toLowerCase();
  const alias = CHAT_MODELS.find((m) => m.id === lower)?.label ?? MORE_ALIASES[lower];
  if (alias) return alias + tail;
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  const version = (major: string, minor?: string) => (minor ? `${major}.${minor}` : major);
  // claude-<family>-<major>[-<minor>], as names have gone since Claude 4; a gateway writes `4.5` for `4-5`.
  let m = /^claude-([a-z]+)-(\d{1,2})(?:[-.](\d{1,2}))?$/i.exec(rest);
  if (m) return `${cap(m[1])} ${version(m[2], m[3])}${tail}`;
  // claude-<major>[-<minor>]-<family>, as they went before.
  m = /^claude-(\d{1,2})(?:[-.](\d{1,2}))?-([a-z]+)$/i.exec(rest);
  if (m) return `${cap(m[3])} ${version(m[1], m[2])}${tail}`;
  // claude-<major>[.<minor>], with no family.
  m = /^claude-(\d{1,2})(?:[-.](\d{1,2}))?$/i.exec(rest);
  if (m) return `Claude ${version(m[1], m[2])}${tail}`;
  return readableModelName(rest) + tail || id;
}

/** A model name no rule above knows, made readable: `gpt-4-1-mini` → "GPT 4.1 Mini", `foo_model-2` → "Foo Model 2". */
function readableModelName(name: string): string {
  const words: string[] = [];
  for (const w of name.split(/[-_.:\s]+/).filter(Boolean)) {
    const prev = words[words.length - 1];
    // Version digits run together: 4 then 1 is 4.1.
    if (/^\d{1,2}$/.test(w) && prev !== undefined && /^\d{1,2}(?:\.\d{1,2})*$/.test(prev)) words[words.length - 1] = `${prev}.${w}`;
    else if (MODEL_ACRONYMS.has(w.toLowerCase())) words.push(w.toUpperCase());
    else words.push(w.charAt(0).toUpperCase() + w.slice(1));
  }
  return words.join(' ');
}

/** The picker's modes for a session's tool. */
export const chatModes = (source: SessionSource = 'claude') =>
  source === 'copilot-cli'
    ? COPILOT_MODES.map((id) => ({ id, ...COPILOT_MODE_LABELS[id] }))
    : PERMISSION_MODES.map((id) => ({ id, ...MODE_LABELS[id] }));

/** Who replies in the chat's pending part: the name over the reply, and its avatar. */
export interface ChatSpeaker {
  name: string;
  /** The avatar's class and inner HTML. */
  avatarClass: string;
  mark: string;
}

export const CLAUDE_SPEAKER: ChatSpeaker = { name: 'Claude', avatarClass: 'claude-avatar', mark: CLAUDE_MARK };
export const COPILOT_SPEAKER: ChatSpeaker = { name: 'Copilot', avatarClass: 'source-avatar', mark: '<i class="codicon codicon-copilot"></i>' };

export const chatSpeaker = (source: SessionSource): ChatSpeaker => (source === 'copilot-cli' ? COPILOT_SPEAKER : CLAUDE_SPEAKER);

const TOOL_STATUS: Record<'running' | 'ok' | 'failed' | 'denied', { icon: string; title: string; cls: string }> = {
  running: { icon: 'loading codicon-modifier-spin', title: 'Running', cls: 'pending' },
  ok: { icon: 'check', title: 'Succeeded', cls: 'ok' },
  failed: { icon: 'error', title: 'Failed', cls: 'error' },
  denied: { icon: 'circle-slash', title: 'Declined', cls: 'error' },
};

/** How many lines of a command, a file or a diff a card shows before it says how many more there are. */
const CARD_LINES = 12;

function clip(text: string, max = CARD_LINES): string {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  return lines.length > max ? `${lines.slice(0, max).join('\n')}\n… ${lines.length - max} more line${lines.length - max === 1 ? '' : 's'}` : lines.join('\n');
}

const strOf = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const lineCount = (s: string) => (s ? s.replace(/\n$/, '').split('\n').length : 0);
const pre = (text: string, cls = '') => `<pre class="perm-pre${cls ? ` ${cls}` : ''}">${escapeHtml(text)}</pre>`;
const pathRow = (p: string) => `<div class="perm-path"><i class="codicon codicon-file"></i><span>${escapeHtml(p)}</span></div>`;

/** A diff of one edit, as - and + lines, clipped. */
function editDiff(oldText: string, newText: string): string {
  const minus = oldText ? oldText.replace(/\n$/, '').split('\n').map((l) => `- ${l}`) : [];
  const plus = newText ? newText.replace(/\n$/, '').split('\n').map((l) => `+ ${l}`) : [];
  return clip([...minus, ...plus].join('\n'), CARD_LINES * 2);
}

/** What a permission card shows of the call: the command, the file and a preview of its content or diff, or the input. */
export function permissionDetail(toolName: string, input: Record<string, unknown>): string {
  const file = strOf(input.file_path) ?? strOf(input.notebook_path) ?? strOf(input.path);
  switch (toolName) {
    case 'Bash':
    case 'PowerShell': {
      const command = strOf(input.command);
      if (command !== undefined) {
        return pre(clip(command));
      }
      break;
    }
    case 'Write': {
      const content = strOf(input.content) ?? '';
      if (file) {
        return `${pathRow(file)}<div class="perm-sub">Writes ${lineCount(content)} line${lineCount(content) === 1 ? '' : 's'}</div>${content ? pre(clip(content)) : ''}`;
      }
      break;
    }
    case 'Edit': {
      const oldText = strOf(input.old_string) ?? '';
      const newText = strOf(input.new_string) ?? '';
      if (file) {
        const all = input.replace_all === true ? ', every occurrence' : '';
        return `${pathRow(file)}<div class="perm-sub">−${lineCount(oldText)} +${lineCount(newText)} lines${all}</div>${pre(editDiff(oldText, newText), 'diff')}`;
      }
      break;
    }
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? input.edits : [];
      if (file) {
        const diff = edits
          .map((e) => (e && typeof e === 'object' ? editDiff(strOf((e as Record<string, unknown>).old_string) ?? '', strOf((e as Record<string, unknown>).new_string) ?? '') : ''))
          .filter(Boolean)
          .join('\n…\n');
        return `${pathRow(file)}<div class="perm-sub">${edits.length} edit${edits.length === 1 ? '' : 's'}</div>${diff ? pre(clip(diff, CARD_LINES * 2), 'diff') : ''}`;
      }
      break;
    }
    case 'WebFetch':
    case 'WebSearch': {
      const target = strOf(input.url) ?? strOf(input.query);
      if (target) {
        return pre(target);
      }
      break;
    }
  }
  if (file && Object.keys(input).length === 1) {
    return pathRow(file);
  }
  let json = '';
  try {
    json = JSON.stringify(input, null, 2);
  } catch {
    // Not representable: the tool name and description have to do.
  }
  return json && json !== '{}' ? pre(clip(json)) : '';
}

/** Rules as Claude Code writes them in a settings file: `Bash(git tag *)`, or the bare tool name for every call. */
export const rulesText = (rules: readonly PermissionRule[]): string =>
  rules.map((r) => (r.ruleContent !== undefined ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');

/** The exact rules "Always allow" has Claude Code save. */
export const savedRulesText = (saves: readonly LocalRuleGrant[]): string => rulesText(saves.flatMap((s) => s.rules));

/** What one "Allow for this session" grant does, in words. */
export function describeGrant(g: SessionGrant): string {
  switch (g.type) {
    case 'addRules':
      return `allows ${g.rules.map((r) => (r.ruleContent !== undefined ? `${r.toolName}(${r.ruleContent})` : `every ${r.toolName} call`)).join(', ')} without asking`;
    case 'addDirectories':
      return `lets Claude use ${g.directories.join(', ')}`;
    case 'setMode': {
      const mode = pickerMode(g.mode, 'ask');
      return `switches the permission mode to ${mode ? MODE_LABELS[mode].label : g.mode}`;
    }
  }
}

const grantsText = (grants: SessionGrant[]) => grants.map(describeGrant).join('; ');

/** Deny with note on a card's button row: opens the note box below it (SA-118). */
function denyNoteButton(rid: string, plan: boolean): string {
  const title = plan ? 'Keep planning, and tell Claude what to change in the plan' : 'Decline it, and tell Claude why or what to do instead';
  return `<button class="btn" data-deny-note="open" data-request="${rid}" title="${title}"><i class="codicon codicon-comment"></i><span>${plan ? 'Keep planning with note…' : 'Deny with note…'}</span></button>`;
}

/** The note box Deny with note opens: hidden until then. Enter or its button sends the deny with the note, Escape closes it. */
function denyNoteBox(rid: string, plan: boolean): string {
  const label = plan ? 'What Claude should change in the plan' : 'Why you deny it, for Claude';
  return (
    `<div class="perm-note" hidden><input type="text" class="perm-note-text" data-deny-text maxlength="${MAX_DENY_NOTE_CHARS}" placeholder="${plan ? 'What should change in the plan?' : 'Why, or what to do instead?'}" aria-label="${label}">` +
    `<button class="btn" data-deny-note="send" data-request="${rid}" disabled title="${plan ? 'Keep planning: Claude gets your note' : 'Decline it: Claude gets your note'}"><i class="codicon codicon-send"></i><span>${plan ? 'Keep planning' : 'Deny'}</span></button>` +
    `<button class="btn" data-deny-note="cancel" data-request="${rid}" title="Close the note without answering"><span>Cancel</span></button></div>`
  );
}

/** Each approve choice on a plan card (SA-186): its button's label and tooltip. */
export const PLAN_APPROVE_LABELS: Record<PlanApproveMode, { label: string; title: string }> = {
  auto: {
    label: 'Approve and use Auto',
    title: "Approve the plan: Claude starts on it in Auto, where Claude Code's own classifier decides what runs and nothing is asked",
  },
  acceptEdits: {
    label: 'Approve and accept edits',
    title: 'Approve the plan: Claude starts on it in Accept edits, where file edits in the session folder run without asking',
  },
  ask: {
    label: 'Approve and ask me',
    title: 'Approve the plan: Claude starts on it in Ask me, where edits and commands that need approval ask you here first',
  },
};

/**
 * A plan card's approve buttons: one per mode it offers (planModes), the first the main one. The mode lasts as long as
 * the chat's process, as an Allow for this session grant does; the next process starts in the mode the picker was set to.
 */
function planApproveButtons(p: PermissionPiece, rid: string): string {
  const note = ' The permission picker shows it while this chat process runs; a new one starts in the mode you picked.';
  return (p.planModes ?? ['ask'])
    .map(
      (m, i) =>
        `<button class="btn${i === 0 ? ' primary' : ''}" data-perm="allow" data-plan-mode="${m}" data-request="${rid}" title="${escapeHtml(PLAN_APPROVE_LABELS[m].title + '.' + note)}"><i class="codicon codicon-check"></i><span>${PLAN_APPROVE_LABELS[m].label}</span></button>`,
    )
    .join('');
}

/** What the tab knows of a card's diff editors (SA-123): an Edit, then allow diff is open, why the change won't apply. */
export interface CardDiffState {
  editing?: boolean;
  problem?: string;
}

/**
 * View diff and Edit, then allow on the waiting card of an Edit, MultiEdit or Write call (SA-123), or Allow with my
 * edits while its editable diff is open; with a line saying why the change won't apply as proposed, once a diff has
 * found that out.
 */
function diffActions(p: PermissionPiece, rid: string, diff: CardDiffState | undefined): string {
  if (!diffFile(p.toolName, p.input)) {
    return '';
  }
  const view = `<button class="btn" data-perm-diff="view" data-request="${rid}" title="Open a diff of the file now against the file with this change"><i class="codicon codicon-diff"></i><span>View diff</span></button>`;
  const edit = diff?.editing
    ? `<button class="btn" data-perm-diff="allow" data-request="${rid}" title="Let it run with the text in the diff's right side, saved or not. Claude is told you changed it, not how."><i class="codicon codicon-check"></i><span>Allow with my edits</span></button>`
    : `<button class="btn" data-perm-diff="edit" data-request="${rid}" title="Open the diff with the proposed file editable on the right. Change it, then come back for Allow with my edits."><i class="codicon codicon-edit"></i><span>Edit, then allow</span></button>`;
  const problem = diff?.problem
    ? `<div class="perm-sub perm-diff-problem"><i class="codicon codicon-warning"></i>This change won't apply as proposed: ${escapeHtml(diff.problem)}.</div>`
    : '';
  const editing = diff?.editing
    ? '<div class="perm-sub perm-diff-editing">Edit the right side of the diff, then press Allow with my edits. Closing the diff drops your edits.</div>'
    : '';
  return `<div class="perm-actions perm-diff-actions">${view}${edit}</div>${problem}${editing}`;
}

/**
 * A permission card: what Claude wants to run, with Allow and Deny while it is the one waiting (`active`), and Allow
 * for this session when the request offers grants Claude Code keeps for the running process, and Always allow when it
 * offers an allow rule for the project's settings.local.json (doc section 6a). An Edit, MultiEdit or Write card also
 * has View diff and Edit, then allow (diffActions).
 */
function renderPermission(p: PermissionPiece, active: boolean, diff?: CardDiffState): string {
  if (p.questions) {
    return renderQuestions(p, p.questions, active);
  }
  const plan = p.toolName === 'ExitPlanMode';
  const head = plan
    ? '<i class="codicon codicon-checklist"></i><span>Claude has a plan and asks to start on it</span>'
    : `<i class="codicon codicon-shield"></i><span>Claude wants to use <strong>${escapeHtml(p.toolName)}</strong></span>`;
  const desc = p.description && !plan ? `<div class="perm-desc">${escapeHtml(p.description)}</div>` : '';
  const blocked = p.blockedPath ? `<div class="perm-sub">Outside the folders it may use: ${escapeHtml(p.blockedPath)}</div>` : '';
  const planText = strOf(p.input.plan);
  const body = plan ? (planText ? `<div class="perm-plan md">${renderMarkdown(planText, 'assistant')}</div>` : '') : permissionDetail(p.toolName, p.input);
  const rid = escapeHtml(p.requestId);
  let foot: string;
  const grants = !plan && p.grants?.length ? grantsText(p.grants) : '';
  const saves = !plan && p.saveRules?.length ? savedRulesText(p.saveRules) : '';
  if (p.state === 'pending') {
    const session = grants
      ? `<button class="btn" data-perm="session" data-request="${rid}" title="${escapeHtml(`Let it run, and for as long as this chat runs: ${grants}. Ends when the tab closes, End chat, or the permission mode changes. Nothing is written to settings files.`)}"><i class="codicon codicon-check-all"></i><span>Allow for this session</span></button>`
      : '';
    // Claude Code writes the file when it gets the rule back; the extension never touches it (doc section 6a).
    const always = saves
      ? `<button class="btn" data-perm="project" data-request="${rid}" title="${escapeHtml(
          `Let it run, and have Claude Code save ${saves} to this project's ${LOCAL_SETTINGS_FILE}. ` +
            `From then on Claude Code allows it without asking in this folder: in this chat, in later chats here, and in the terminal. ` +
            `To undo, remove the rule from that file. The file is your own, not shared: Claude Code usually keeps it out of git, ` +
            `but if this project does not ignore it, it shows up in git status and could be committed.`,
        )}"><i class="codicon codicon-save"></i><span>Always allow in settings.local.json</span></button>`
      : '';
    const subs =
      (grants ? `<div class="perm-sub perm-grants">For this session: ${escapeHtml(grants)}.</div>` : '') +
      (saves ? `<div class="perm-sub perm-save">Always allow saves <code>${escapeHtml(saves)}</code> to ${LOCAL_SETTINGS_FILE}.</div>` : '');
    const allow = plan
      ? planApproveButtons(p, rid)
      : `<button class="btn primary" data-perm="allow" data-request="${rid}" title="Let it run this once"><i class="codicon codicon-check"></i><span>Allow</span></button>`;
    foot = active
      ? `${diffActions(p, rid, diff)}<div class="perm-actions">${allow}${session}${always}<button class="btn" data-perm="deny" data-request="${rid}" title="${plan ? 'Keep planning: Claude waits for your feedback' : 'Decline it: Claude carries on without it'}"><i class="codicon codicon-close"></i><span>${plan ? 'Keep planning' : 'Deny'}</span></button>${denyNoteButton(rid, plan)}</div>${denyNoteBox(rid, plan)}${subs}`
      : '<div class="perm-outcome waiting"><i class="codicon codicon-history"></i><span>Waiting: answer the request above first.</span></div>';
  } else if (p.state === 'cancelled') {
    // Withdrawn by Claude Code: the Remote Control side answered it first. What it answered shows in the transcript.
    foot = `<div class="perm-outcome cancelled"><i class="codicon codicon-remote"></i><span>${escapeHtml(p.why ?? 'Answered elsewhere.')}</span></div>`;
  } else if (p.state === 'allowed') {
    const what = plan
      ? p.approvedMode
        ? `Plan approved: Claude goes on in ${MODE_LABELS[p.approvedMode].label}`
        : 'Plan approved'
      : p.forSession && grants
        ? `Allowed for this session: ${grants}`
        : p.saved && saves
          ? `Allowed and saved to ${LOCAL_SETTINGS_FILE}: ${saves}`
          : p.edited
            ? 'Allowed with your edits'
            : 'Allowed';
    const icon = p.forSession ? 'check-all' : p.saved ? 'save' : 'check';
    foot = `<div class="perm-outcome allowed"><i class="codicon codicon-${icon}"></i><span>${escapeHtml(what)}</span></div>`;
  } else {
    const note = p.note ? `<div class="perm-sub perm-note-sent">You said: ${escapeHtml(p.note)}</div>` : '';
    foot = `<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>${plan ? 'Plan not approved' : 'Denied'}${p.why ? `. ${escapeHtml(p.why)}` : ''}</span></div>${note}`;
  }
  // A plan card's call id, so the page hides the transcript's card for the same plan while this one stands for it (SA-228).
  const call = plan && p.toolUseId ? ` data-tool-use="${escapeHtml(p.toolUseId)}"` : '';
  return `<div class="chat-permission ${p.state}${active ? ' active' : ''}" data-request="${rid}"${call} role="group" aria-label="${plan ? 'Plan approval' : `Permission for ${escapeHtml(p.toolName)}`}"><div class="perm-head">${head}</div>${desc}${blocked}${body}${foot}</div>`;
}

/**
 * A question card (AskUserQuestion, doc section 14): each question with its options as radio buttons, or check boxes
 * when several may be picked, and an "Other" choice with a text box. Send answers stays disabled until every question
 * has an answer (the page checks); Skip declines the call. Once answered, it shows each question with the answer sent.
 */
function renderQuestions(p: PermissionPiece, questions: readonly AskQuestion[], active: boolean): string {
  const rid = escapeHtml(p.requestId);
  const head = `<i class="codicon codicon-question"></i><span>Claude has ${questions.length === 1 ? 'a question' : `${questions.length} questions`} for you</span>`;
  const legend = (q: AskQuestion) =>
    `${q.header ? `<span class="ask-header">${escapeHtml(q.header)}</span>` : ''}<span class="ask-question">${escapeHtml(q.question)}</span>`;
  let body: string;
  let foot: string;
  if (p.state === 'pending') {
    const off = active ? '' : ' disabled';
    body = questions
      .map((q, i) => {
        const type = q.multiSelect ? 'checkbox' : 'radio';
        const name = `ask-${rid}-${i}`;
        const options = q.options
          .map(
            (o, j) =>
              `<label class="ask-option"><input type="${type}" name="${name}" value="${j}" data-ask-option${off}><span class="ask-text"><span class="ask-label">${escapeHtml(o.label)}</span>${o.description ? `<span class="ask-desc">${escapeHtml(o.description)}</span>` : ''}</span></label>`,
          )
          .join('');
        const other =
          `<div class="ask-option ask-other"><label><input type="${type}" name="${name}" value="other" data-ask-other${off}><span class="ask-label">Other</span></label>` +
          `<input type="text" class="ask-other-text" data-ask-text maxlength="${MAX_ANSWER_CHARS}" placeholder="Type your own answer" aria-label="Your own answer: ${escapeHtml(q.question)}"${off}></div>`;
        const hint = q.multiSelect ? '<div class="perm-sub">Pick any that apply.</div>' : '';
        return `<fieldset class="ask-q" data-q="${i}"><legend>${legend(q)}</legend>${hint}${options}${other}</fieldset>`;
      })
      .join('');
    foot = active
      ? `<div class="perm-actions"><button class="btn primary" data-ask="submit" data-request="${rid}" disabled title="Send your answers to Claude. Every question needs an answer first."><i class="codicon codicon-send"></i><span>Send answers</span></button><button class="btn" data-ask="skip" data-request="${rid}" title="Answer nothing: Claude carries on without the answers"><i class="codicon codicon-close"></i><span>Skip</span></button></div>`
      : '<div class="perm-outcome waiting"><i class="codicon codicon-history"></i><span>Waiting: answer the request above first.</span></div>';
  } else {
    const answers = p.answers ?? {};
    body = questions
      .map((q) => {
        const a = answers[q.question];
        return `<div class="ask-answered"><div>${legend(q)}</div>${a !== undefined ? `<div class="ask-reply">${escapeHtml(a)}</div>` : ''}</div>`;
      })
      .join('');
    foot =
      p.state === 'allowed'
        ? '<div class="perm-outcome allowed"><i class="codicon codicon-check"></i><span>Answers sent</span></div>'
        : p.state === 'cancelled'
          ? `<div class="perm-outcome cancelled"><i class="codicon codicon-remote"></i><span>${escapeHtml(p.why ?? 'Answered elsewhere.')}</span></div>`
          : `<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>Not answered${p.why ? `. ${escapeHtml(p.why)}` : ''}</span></div>`;
  }
  // The call's id, so the page hides the transcript's card for the same call while this one stands for it (SA-227).
  const call = p.toolUseId ? ` data-tool-use="${escapeHtml(p.toolUseId)}"` : '';
  return `<div class="chat-permission chat-ask ${p.state}${active ? ' active' : ''}" data-request="${rid}"${call} role="group" aria-label="Questions from Claude"><div class="perm-head">${head}</div>${body}${foot}</div>`;
}

function renderPiece(p: LivePiece, activeRequest?: string, cardDiff?: (requestId: string) => CardDiffState | undefined): string {
  switch (p.kind) {
    case 'text':
      return p.text ? `<div class="md">${renderMarkdown(p.text, 'assistant')}</div>` : '';
    case 'thinking':
      return p.streaming ? '<div class="chat-thinking"><i class="codicon codicon-lightbulb"></i>Thinking…</div>' : '';
    case 'tool': {
      const s = TOOL_STATUS[p.status];
      return `<div class="chat-tool${p.status === 'denied' ? ' denied' : ''}"><i class="codicon codicon-tools tool-icon"></i><span class="tool-name">${escapeHtml(p.name)}</span><span class="tool-hint">${escapeHtml(p.hint ?? '')}</span><i class="codicon codicon-${s.icon} status ${s.cls}" title="${s.title}"></i></div>`;
    }
    case 'notice':
      if (p.hook) {
        // Small, and not an alert: the reply goes on around it. A block names the hook, so the user knows where to look.
        const icon = p.hook.outcome === 'blocked' ? 'circle-slash' : p.hook.outcome === 'failed' ? 'warning' : 'zap';
        return `<div class="chat-hook ${p.hook.outcome}" role="status" title="${escapeHtml(`A ${p.hook.name} hook from your Claude Code settings`)}"><i class="codicon codicon-${icon}"></i><span>${escapeHtml(p.text)}</span></div>`;
      }
      return `<div class="chat-notice ${p.tone}" role="${p.tone === 'error' ? 'alert' : 'status'}"><i class="codicon codicon-${p.tone === 'error' ? 'error' : 'info'}"></i><span>${escapeHtml(p.text)}</span></div>`;
    case 'permission':
      return renderPermission(p, p.requestId === activeRequest, cardDiff?.(p.requestId));
    default:
      return '';
  }
}

/** A pending message's bubble: its text, and a line saying how many images go with it (not the images themselves). */
function userBody(text: string, images = 0): string {
  const md = text.trim() ? `<div class="md">${renderMarkdown(text, 'user')}</div>` : '';
  const chip = images
    ? `<div class="chat-images"><i class="codicon codicon-file-media"></i>${images === 1 ? '1 image' : `${images} images`}</div>`
    : '';
  return md + chip;
}

/** Send now's tooltip: when the message reaches Claude (doc section 1), and that it cannot be taken back. */
export const SEND_NOW_TITLE =
  'Send now: Claude gets it when the running tool call finishes, inside this turn. If no tool call is running, it runs as its own turn once this reply ends. Once sent it cannot be edited or removed, and Stop does not bring it back.';
/** The sent bubble's pill tooltip. */
const SENT_NOW_TITLE =
  'Sent to Claude Code. Claude reads it when the running tool call finishes, or, with no tool call running, as its own turn after this reply.';

/**
 * The pending part of the conversation: the user's messages (marked queued while they wait), then Claude's reply as it
 * streams in, with what the log will not show (declined tools, errors). While Claude has said nothing yet, a typing
 * indicator. Then the messages `waiting` for an ended chat to finish its reply and exit, which start a new chat. Last,
 * a `notice` from the tab itself, saying why something asked of it was not done, with `noticeButton` under it if given.
 */
export function renderLive(
  pieces: LivePiece[],
  busy: boolean,
  waiting: readonly (string | ChatMessage)[] = [],
  speaker: ChatSpeaker = CLAUDE_SPEAKER,
  notice?: string,
  noticeButton?: NoticeButton,
  /** Queued bubbles offer Send now (status.sendNow: Claude Code, while a turn runs; SA-136). */
  sendNow = false,
  /** What the tab knows of each card's diff editors, by request id (SA-123). */
  cardDiff?: (requestId: string) => CardDiffState | undefined,
): string {
  const out: string[] = [];
  let reply: string[] = [];
  // Requests are answered in order: only the oldest open card has its buttons.
  const active = pieces.find((p): p is PermissionPiece => p.kind === 'permission' && p.state === 'pending')?.requestId;
  const flush = () => {
    const body = reply.filter(Boolean).join('');
    if (body) {
      out.push(
        `<div class="msg assistant chat-pending"><div class="avatar ${speaker.avatarClass}">${speaker.mark}</div><div class="msg-main"><div class="msg-meta"><strong>${escapeHtml(speaker.name)}</strong></div>${body}</div></div>`,
      );
    }
    reply = [];
  };
  for (const p of pieces) {
    if (p.kind === 'user') {
      flush();
      // A queued message can be taken back on its own (SA-117): Edit puts it in the message box, Remove drops it. Send
      // now (SA-136) writes it to Claude Code at once; from then on it can be neither, so the sent bubble has no buttons.
      const pill = p.queued
        ? '<span class="pill" title="Sent after the running turn ends"><i class="codicon codicon-history"></i>queued</span>' +
          '<span class="queued-actions">' +
          (sendNow
            ? `<button class="icon-btn" data-queued="send" data-id="${p.id}" title="${escapeHtml(SEND_NOW_TITLE)}" aria-label="Send queued message now"><i class="codicon codicon-send"></i></button>`
            : '') +
          `<button class="icon-btn" data-queued="edit" data-id="${p.id}" title="Edit: back to the message box, out of the queue" aria-label="Edit queued message"><i class="codicon codicon-edit"></i></button>` +
          `<button class="icon-btn" data-queued="remove" data-id="${p.id}" title="Remove from the queue" aria-label="Remove queued message"><i class="codicon codicon-trash"></i></button></span>`
        : p.early && !p.uuid
          ? `<span class="pill sent-now" title="${escapeHtml(SENT_NOW_TITLE)}"><i class="codicon codicon-send"></i>sent, reaches Claude after the running tool</span>`
          : '';
      out.push(`<div class="msg user chat-pending${p.queued ? ' queued' : p.early && !p.uuid ? ' sent-now' : ''}"><div class="msg-meta">${pill}You</div><div class="bubble">${userBody(p.text, p.images)}</div></div>`);
    } else {
      reply.push(renderPiece(p, active, cardDiff));
    }
  }
  // Waiting for the first word: nothing of the reply shows yet.
  if (busy && !pieces.some((p) => p.kind !== 'user' && p.kind !== 'notice' && renderPiece(p))) {
    reply.push(`<div class="chat-typing" aria-label="${escapeHtml(speaker.name)} is working"><span></span><span></span><span></span></div>`);
  }
  flush();
  for (const w of waiting) {
    const m = typeof w === 'string' ? { text: w } : w;
    out.push(
      `<div class="msg user chat-pending waiting"><div class="msg-meta"><span class="pill" title="Sent once the ended chat has finished its reply and stopped; it starts a new chat"><i class="codicon codicon-watch"></i>waits for the previous reply to finish</span>You</div><div class="bubble">${userBody(m.text, m.images?.length)}</div></div>`,
    );
  }
  if (notice) {
    const button = noticeButton
      ? `<div class="notice-actions"><button class="btn" data-notice="${escapeHtml(noticeButton.command)}" title="${escapeHtml(noticeButton.title)}"><i class="codicon codicon-${noticeButton.icon}"></i><span>${escapeHtml(noticeButton.label)}</span></button></div>`
      : '';
    out.push(`<div class="chat-notice info tab-notice" role="status"><i class="codicon codicon-info"></i><div class="notice-body"><span>${escapeHtml(notice)}</span>${button}</div></div>`);
  }
  return out.join('');
}

/**
 * Claude's to-do list as it stands now: the list the log leaves (`base`, todoTracker), carried on through the chat's
 * calls the log does not have yet. A TodoWrite replaces the list, TaskCreate and TaskUpdate change one item (doc
 * section 17). A call still streaming in has no whole input yet, and a failed or declined one changed nothing. A call
 * the log already has is skipped: a log read can land after the log records the call but before stdout's `assistant`
 * event gives the live piece the uuid forget() drops it by, and a TaskCreate counted twice would show twice.
 */
export function liveTodos(base: TodoTracker | undefined, pieces: readonly LivePiece[]): Todo[] {
  const todos = base ? base.clone() : new TodoTracker();
  for (const p of pieces) {
    if (p.kind !== 'tool' || p.streaming || p.status === 'failed' || p.status === 'denied' || (p.toolUseId && todos.has(p.toolUseId))) {
      continue;
    }
    let input: unknown;
    try {
      input = JSON.parse(p.input);
    } catch {
      continue;
    }
    todos.add({ kind: 'tool_use', id: p.toolUseId, name: p.name, input: p.input, args: shortArgs(input), result: p.result !== undefined ? { text: p.result, isError: false } : undefined });
  }
  return todos.todos;
}

const TODO_ICON: Record<TodoStatus, { icon: string; label: string }> = {
  done: { icon: 'pass-filled', label: 'Done' },
  active: { icon: 'circle-large-filled', label: 'In progress' },
  pending: { icon: 'circle-large-outline', label: 'Not started' },
};

/**
 * The to-do panel above the message box: its head (how many are done, and what Claude is on now), which folds the list
 * away, then the list. Empty, so the panel hides, when there is no list, and when every item is done once the turn is
 * over: a finished list has nothing more to follow.
 */
export function renderTodos(todos: readonly Todo[], busy: boolean): string {
  if (!todos.length || (!busy && todos.every((t) => t.status === 'done'))) {
    return '';
  }
  const done = todos.filter((t) => t.status === 'done').length;
  const now = todos.find((t) => t.status === 'active');
  const head =
    `<button class="todos-head" data-todos="toggle" aria-expanded="true" aria-controls="chat-todos-list" title="Show or hide Claude's to-do list">` +
    `<i class="codicon codicon-checklist"></i><span class="todos-title">To-dos</span><span class="todos-progress">${done} of ${todos.length} done</span>` +
    (now ? `<span class="todos-now">${escapeHtml(now.text)}</span>` : '') +
    `<i class="codicon codicon-chevron-down todos-chevron"></i></button>`;
  const items = todos
    .map((t) => `<li class="todo ${t.status}"><i class="codicon codicon-${TODO_ICON[t.status].icon}" title="${TODO_ICON[t.status].label}"></i><span>${escapeHtml(t.text)}</span></li>`)
    .join('');
  return `${head}<ol class="todos-list" id="chat-todos-list">${items}</ol>`;
}

/** A button on the tab's own notice: `command` is the message the page sends when it is pressed. */
export interface NoticeButton {
  command: string;
  label: string;
  icon: string;
  title: string;
}

/**
 * Where a value the pickers show came from, for their tooltips: a settings file, or the environment variable `envVar`.
 * None: no settings file sets it, so it is Claude Code's built-in default.
 */
export function settingsSourceText(source: SettingsSource | undefined, envVar = 'an environment variable'): string {
  return !source
    ? "Claude Code's built-in default: none of its settings files sets one"
    : source === 'env'
      ? `from ${envVar}, which Claude Code takes over its settings files`
      : `from ${SOURCE_NAMES[source]}`;
}

/**
 * Where the mode a chat following Claude Code's settings runs in came from, for the picker's tooltip, once Claude Code
 * reports another mode than the one its settings files give (SA-209): no file says it, so none is named.
 */
export const REPORTED_MODE_SOURCE = 'Claude Code reports this mode, not the one its settings files give';

/**
 * The chat bar's state, as the page gets it. `waiting`: messages held until an ended chat has exited.
 * `remoteStarting`: Remote Control was asked for before a chat process was up (an ended one still finishing, or the
 * checks before a start), so it shows as turning on until that process has it. `model`: what the model picker shows,
 * when the tab knows better than `status` (a chat still finishing after End chat keeps the model it had). `effort`
 * (Claude Code only): the level the effort picker shows, none for Default, and the level the session last used.
 * `defaults` (Claude Code only, SA-86): what its own settings give, which the pickers show labelled as Claude Code's
 * default: the mode when no mode was picked, and the model and effort a process with no flag for them runs on.
 * `defaults.modeReported`: the mode is one Claude Code reported, not the one its settings files give.
 * `defaults.effortManaged` (SA-236): the effort is one managed settings fix, which a level picked here does not override.
 * `defaults.effortCap` (SA-241): the `maxEffortLevel` Claude Code clamps any level above to, a picked one included, or
 * the organization's cap for the model when that is lower (SA-255, source `organization`).
 * `modeSeq` (SA-257): the number of the page's last mode pick the tab has handled. Until a state carries its number,
 * the page's mode picker keeps showing that pick, so an older state cannot put the mode from before it back.
 * `defaults.effortOwn` (SA-266): no settings file sets an effort for the model, so it runs at the model's own default:
 * `model`, the model it is for, and `level`, that default as Claude Code reported it (null: Claude Code reports none
 * for the model; unset: not known). `defaults.effortUserSkipped`: the user's own top-level `effortLevel`, which Claude
 * Code does not apply to that model (SA-235). `defaults.modelOwn`: no settings file names a model, so a chat with no
 * --model starts on the one Claude Code picks itself, `model` when it has said which.
 */
export function chatStateMessage(
  status: ChatStatus | undefined,
  mode: string,
  waiting = 0,
  remoteStarting = false,
  model?: string,
  effort?: { picked?: string; used?: string },
  defaults?: {
    mode: boolean;
    modeSource?: SettingsSource;
    modeReported?: boolean;
    model?: FromSettings;
    effort?: FromSettings;
    effortManaged?: boolean;
    effortCap?: FromSettings;
    effortOwn?: { model?: string; level?: string | null };
    effortUserSkipped?: string;
    modelOwn?: { model?: string };
  },
  modeSeq = 0,
) {
  // SA-266: with no settings level for the model, the level Claude Code reported as the model's own default.
  const own = !defaults?.effort ? defaults?.effortOwn : undefined;
  const ownModel = !defaults?.model ? defaults?.modelOwn : undefined;
  const t = status?.lastTurn;
  const shownModel = model ?? status?.model;
  const last = t
    ? t.interrupted
      ? 'Last turn stopped'
      : t.error
        ? 'Last turn failed'
        : `Last turn ${t.cost !== undefined ? formatUsd(t.cost) : ''}${t.durationMs !== undefined ? `${t.cost !== undefined ? ' · ' : ''}${(t.durationMs / 1000).toFixed(1)}s` : ''}`.trim()
    : '';
  return {
    type: 'chatState' as const,
    running: !!status?.running,
    busy: !!status?.busy,
    queued: status?.queued ?? 0,
    awaiting: status?.awaiting ?? 0,
    finishing: !!status?.finishing,
    waiting,
    mode: status?.mode ?? mode,
    modeSeq,
    // Claude Code only: the mode is what its own settings give, not a pick (no --permission-mode), and where it says so.
    modeDefault: !!defaults?.mode,
    modeSource: defaults?.mode ? (defaults.modeReported ? REPORTED_MODE_SOURCE : settingsSourceText(defaults.modeSource)) : undefined,
    // SA-266: no settings file sets permissions.defaultMode, so the mode is Claude Code's built-in one.
    modeBuiltIn: !!defaults?.mode && !defaults.modeReported && !defaults.modeSource,
    // Claude Code only: the model and effort its settings give, shown on the pickers' Default entries; with no settings
    // model, the one Claude Code said it starts on (SA-266).
    defaultModel: defaults?.model?.value ?? ownModel?.model,
    // Its short name, for the closed picker (SA-212): the full name stays in the open menu and the tooltip.
    defaultModelLabel: (defaults?.model?.value ?? ownModel?.model) ? shortModelName(defaults?.model?.value ?? ownModel?.model ?? '') : undefined,
    defaultModelSource: defaults?.model ? settingsSourceText(defaults.model.source, 'ANTHROPIC_MODEL') : undefined,
    // SA-266: no settings file names a model, so the Default entry is the one Claude Code picks by itself.
    defaultModelOwn: !!ownModel,
    defaultEffort: defaults?.effort?.value ?? (own?.level || undefined),
    // A per-model effort (SA-234) names the model it is set for there.
    defaultEffortSource: defaults?.effort
      ? settingsSourceText(defaults.effort.source, 'CLAUDE_CODE_EFFORT_LEVEL') + (defaults.effort.key ? `, for ${defaults.effort.key} under modelSettings` : '')
      : undefined,
    // SA-266: no settings file sets a level for the model, so it runs at the model's own default: whose it is, whether
    // Claude Code reported none for it, and the user's top-level level it passed over (SA-235).
    defaultEffortOwn: !!own,
    defaultEffortModel: own?.model ? shortModelName(own.model) : undefined,
    defaultEffortNone: own?.level === null,
    defaultEffortSkipped: own ? defaults?.effortUserSkipped : undefined,
    // Claude Code reports a level already capped, so one equal to the cap may be the cap's rather than the model's own:
    // the page names it as the level the model runs at under that cap.
    defaultEffortCapped: !!own?.level && own.level === defaults?.effortCap?.value,
    // SA-236: managed settings fix the effort for this model, so the picker shows theirs and offers no other level.
    effortManaged: !!defaults?.effort && !!defaults.effortManaged,
    // SA-241: the highest level Claude Code runs this model at, and the file whose maxEffortLevel says so; or (SA-255)
    // the organization, whose cap for the model on its account is the lower.
    effortCap: defaults?.effortCap?.value,
    effortCapSource: defaults?.effortCap
      ? settingsSourceText(defaults.effortCap.source) +
        (defaults.effortCap.key && defaults.effortCap.source !== 'organization' ? `, for ${defaults.effortCap.key} under modelSettings` : '')
      : undefined,
    effortCapOrg: defaults?.effortCap?.source === 'organization',
    // Claude Code only: the model picker's value, and the full name of the model the process reported, for its tooltip.
    model: shownModel,
    modelLabel: shownModel ? shortModelName(shownModel) : undefined,
    modelId: status?.modelId,
    // Claude Code only: the effort picker's value ('' for Default), and the level to mark as the session's last.
    effort: effort?.picked ?? '',
    usedEffort: effort?.used,
    last,
    // Remote Control (Claude Code only): off, turning on, or on with the link to show.
    remote:
      status?.remote && status.remote.state !== 'off'
        ? { state: status.remote.state, url: status.remote.url, bridge: status.remote.bridge }
        : remoteStarting
          ? { state: 'starting' as const, url: undefined, bridge: undefined }
          : undefined,
  };
}
