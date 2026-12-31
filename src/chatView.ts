// The in-view chat's pending messages, drawn below the logged transcript until the log catches up with them.
// No VS Code imports here, so it can be unit-tested with plain Node.

import {
  askId,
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
import { renderHookLine, renderStartHooks } from './loggedHooks';
import { stillRunningText } from './copilotBackground';
import { copilotCardDetail } from './copilotCard';
import { diffFile } from './proposedEdit';
import { Todo, TodoStatus, TodoTracker } from './insights';
import { renderMarkdown } from './markdown';
import { shortModelName } from './modelNames';

// shortModelName moved to modelNames.ts; the unit tests and older callers still import it from here.
export { shortModelName };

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

/** Approvals the user saved in Copilot CLI count whatever the mode: it asks nobody about what they cover. */
const REMEMBERED = 'What you told Copilot CLI not to ask about again in this repo still runs.';

/**
 * Copilot CLI's modes (copilotChat.ts): Ask me shows a card for what needs approval (SA-390), Assisted for what Copilot
 * CLI's judge doesn't approve (SA-880), and the others say up front what runs. A change applies from the next tool call.
 */
export const COPILOT_MODE_LABELS: Record<CopilotMode, { label: string; title: string; note: string }> = {
  ask: {
    label: MODE_NAMES.ask,
    title: `Copilot can read and search files in the session folder. File edits, shell commands and anything else show a card here, to allow or deny. ${REMEMBERED}`,
    note: 'tools that need approval ask you here first.',
  },
  assisted: {
    label: 'Assisted',
    title: `A model checks each request and lets it run if it judges it safe, also outside the session folder. Anything else shows a card here. The model can be wrong: this is not a security boundary. Each check uses AI credits. ${REMEMBERED}`,
    note: 'a model checks each request, and what it does not approve asks you here.',
  },
  read: {
    label: 'Read only',
    title: `Copilot can read and search files in the session folder. File edits and shell commands are declined without asking. ${REMEMBERED}`,
    note: 'it can read files, and edits and commands are declined.',
  },
  edits: {
    label: 'Allow edits',
    title: `Copilot can also edit files (--allow-tool=write). Shell commands are still declined. ${REMEMBERED}`,
    note: 'it can read and edit files, and commands are declined.',
  },
  all: {
    label: 'Allow all tools',
    title: `Every tool runs without asking, shell commands included (--allow-all-tools), unless a hook asks: that shows a card here. Paths stay limited to the session folder, apart from what you had Copilot CLI remember. Requests to leave Copilot CLI's sandbox are declined. ${REMEMBERED}`,
    note: 'every tool runs without asking, shell commands included, unless a hook asks.',
  },
};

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

/** Deny with note on a card's button row: opens the note box below it (SA-118). `who` gets the note: Claude or Copilot. */
function denyNoteButton(rid: string, plan: boolean, who: string): string {
  const title = plan ? 'Keep planning, and tell Claude what to change in the plan' : `Decline it, and tell ${who} why or what to do instead`;
  return `<button class="btn" data-deny-note="open" data-request="${rid}" title="${title}"><i class="codicon codicon-comment"></i><span>${plan ? 'Keep planning with note…' : 'Deny with note…'}</span></button>`;
}

/** The note box Deny with note opens: hidden until then. Enter or its button sends the deny with the note, Escape closes it. */
function denyNoteBox(rid: string, plan: boolean, who: string): string {
  const label = plan ? 'What Claude should change in the plan' : `Why you deny it, for ${who}`;
  return (
    `<div class="perm-note" hidden><input type="text" class="perm-note-text" data-deny-text maxlength="${MAX_DENY_NOTE_CHARS}" placeholder="${plan ? 'What should change in the plan?' : 'Why, or what to do instead?'}" aria-label="${label}">` +
    `<button class="btn" data-deny-note="send" data-request="${rid}" disabled title="${plan ? 'Keep planning: Claude gets your note' : `Decline it: ${who} gets your note`}"><i class="codicon codicon-send"></i><span>${plan ? 'Keep planning' : 'Deny'}</span></button>` +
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
 * found that out. A Copilot CLI write (SA-390) has View diff alone, since Copilot CLI takes no edited version of a call.
 */
function diffActions(p: PermissionPiece, rid: string, diff: CardDiffState | undefined): string {
  const files = p.copilot?.files?.length ?? 0;
  if (p.copilot ? !files : !diffFile(p.toolName, p.input)) {
    return '';
  }
  const viewTitle = files > 1 ? `Open a diff of each of the ${files} files now against the file with this change` : 'Open a diff of the file now against the file with this change';
  const view = `<button class="btn" data-perm-diff="view" data-request="${rid}" title="${viewTitle}"><i class="codicon codicon-diff"></i><span>${files > 1 ? `View ${files} diffs` : 'View diff'}</span></button>`;
  const edit = p.copilot
    ? ''
    : diff?.editing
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
  const plan = !p.copilot && p.toolName === 'ExitPlanMode';
  const who = p.copilot ? COPILOT_SPEAKER.name : CLAUDE_SPEAKER.name;
  const head = plan
    ? '<i class="codicon codicon-checklist"></i><span>Claude has a plan and asks to start on it</span>'
    : `<i class="codicon codicon-shield"></i><span>${p.copilot?.subagent ? `A ${who} subagent` : who} wants to use <strong>${escapeHtml(p.toolName)}</strong></span>`;
  const desc = p.description && !plan ? `<div class="perm-desc">${escapeHtml(p.description)}</div>` : '';
  const blocked = p.blockedPath ? `<div class="perm-sub">Outside the folders it may use: ${escapeHtml(p.blockedPath)}</div>` : '';
  const planText = strOf(p.input.plan);
  const body = plan
    ? planText
      ? `<div class="perm-plan md">${renderMarkdown(planText, 'assistant')}</div>`
      : ''
    : p.copilot
      ? copilotCardDetail(p.copilot, p.input)
      : permissionDetail(p.toolName, p.input);
  const rid = escapeHtml(p.requestId);
  let foot: string;
  const grants = p.copilot ? (p.copilot.session?.text ?? '') : !plan && p.grants?.length ? grantsText(p.grants) : '';
  // A card the mode picked while it waited has answered says which mode that was.
  const mode = COPILOT_MODE_LABELS[p.copilot?.byMode as CopilotMode]?.label;
  const saves = !plan && p.saveRules?.length ? savedRulesText(p.saveRules) : '';
  if (p.state === 'pending') {
    const session = grants
      ? `<button class="btn" data-perm="session" data-request="${rid}" title="${escapeHtml(`Let it run, and for as long as this chat runs: ${grants}. Ends when the tab closes, End chat, or the permission mode changes.${p.copilot ? '' : ' Nothing is written to settings files.'}`)}"><i class="codicon codicon-check-all"></i><span>Allow for this session</span></button>`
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
      ? `${diffActions(p, rid, diff)}<div class="perm-actions">${allow}${session}${always}<button class="btn" data-perm="deny" data-request="${rid}" title="${plan ? 'Keep planning: Claude waits for your feedback' : `Decline it: ${who} carries on without it`}"><i class="codicon codicon-close"></i><span>${plan ? 'Keep planning' : 'Deny'}</span></button>${denyNoteButton(rid, plan, who)}</div>${denyNoteBox(rid, plan, who)}${subs}`
      : '<div class="perm-outcome waiting"><i class="codicon codicon-history"></i><span>Waiting: answer the request above first.</span></div>';
  } else if (p.state === 'cancelled') {
    // Withdrawn by Claude Code: the Remote Control side answered it first. What it answered shows in the transcript.
    foot = `<div class="perm-outcome cancelled"><i class="codicon codicon-remote"></i><span>${escapeHtml(p.why ?? 'Answered elsewhere.')}</span></div>`;
  } else if (p.state === 'allowed') {
    const what = plan
      ? p.approvedMode
        ? `Plan approved: Claude goes on in ${MODE_LABELS[p.approvedMode].label}`
        : 'Plan approved'
      : mode
        ? `Allowed by the mode you picked: ${mode}`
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
    foot = `<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>${plan ? 'Plan not approved' : mode ? `Declined by the mode you picked: ${mode}` : 'Denied'}${p.why ? `. ${escapeHtml(p.why)}` : ''}</span></div>${note}`;
  }
  // A plan card's call id, so the page hides the transcript's card for the same plan while this one stands for it (SA-228).
  const call = plan && p.toolUseId ? ` data-tool-use="${escapeHtml(p.toolUseId)}"` : '';
  return `<div class="chat-permission ${p.state}${active ? ' active' : ''}" data-request="${rid}"${call} role="group" aria-label="${plan ? 'Plan approval' : `Permission for ${escapeHtml(p.toolName)}`}"><div class="perm-head">${head}</div>${desc}${blocked}${body}${foot}</div>`;
}

/**
 * A question card (AskUserQuestion, doc section 14, or Copilot CLI's ask_user): each question with its options as radio
 * buttons, or check boxes when several may be picked, and an "Other" choice with a text box, or a text box alone. Send
 * answers stays disabled until every question has an answer (the page checks); Skip declines the call. Once answered, it
 * shows each question with the answer sent.
 *
 * A waiting card with several questions carries the controls of both layouts (claudeSessions.chatQuestionLayout), and the
 * page's `ask-stacked` body class says which show (transcript.css): one question at a time, with "1 of 3", Next and a Skip
 * for the question shown, or all of them stacked, with Skip all. So a changed setting needs no redraw.
 */
function renderQuestions(p: PermissionPiece, questions: readonly AskQuestion[], active: boolean): string {
  const rid = escapeHtml(p.requestId);
  const who = p.copilot ? COPILOT_SPEAKER.name : CLAUDE_SPEAKER.name;
  const head = `<i class="codicon codicon-question"></i><span>${who} has ${questions.length === 1 ? 'a question' : `${questions.length} questions`} for you</span>`;
  const message = p.message !== undefined ? `<div class="ask-message">${escapeHtml(p.message)}</div>` : '';
  const many = questions.length > 1;
  const pager =
    many && p.state === 'pending'
      ? `<span class="ask-pager"><button class="icon-btn" data-ask-nav="prev" aria-label="Previous question" title="Previous question" disabled><i class="codicon codicon-chevron-left"></i></button>` +
        `<span class="ask-pos" aria-atomic="true"><span class="ask-sr">Question </span><span data-ask-pos>1 of ${questions.length}</span></span>` +
        '<button class="icon-btn" data-ask-nav="next" aria-label="Next question" title="Next question"><i class="codicon codicon-chevron-right"></i></button></span>'
      : '';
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
        const picked = (on?: boolean) => (on ? ' checked' : '');
        const typed = q.preset?.other !== undefined ? ` value="${escapeHtml(q.preset.other)}"` : '';
        const box = (what: string) => `<input type="text" class="ask-other-text" data-ask-text maxlength="${MAX_ANSWER_CHARS}"${typed} placeholder="Type your ${what}" aria-label="Your ${what}: ${escapeHtml(q.question)}"${off}>`;
        const options = q.options
          .map(
            (o, j) =>
              `<label class="ask-option"><input type="${type}" name="${name}" value="${j}" data-ask-option${picked(q.preset?.options.includes(j))}${off}><span class="ask-text"><span class="ask-label">${escapeHtml(o.label)}</span>${o.description ? `<span class="ask-desc">${escapeHtml(o.description)}</span>` : ''}</span></label>`,
          )
          .join('');
        const other =
          q.text === 'none'
            ? ''
            : q.text === 'only'
              ? `<div class="ask-option ask-other">${box('answer')}</div>`
              : `<div class="ask-option ask-other"><label><input type="${type}" name="${name}" value="other" data-ask-other${picked(!!typed)}${off}><span class="ask-label">Other</span></label>${box('own answer')}</div>`;
        const help = q.help ? `<div class="perm-sub ask-help">${escapeHtml(q.help)}</div>` : '';
        const hint = q.multiSelect ? '<div class="perm-sub">Pick any that apply.</div>' : '';
        const skipped = many ? '<div class="perm-sub ask-skipped" hidden><i class="codicon codicon-circle-slash" aria-hidden="true"></i><span>Skipped. Pick or type an answer to answer it after all.</span></div>' : '';
        return `<fieldset class="ask-q${many && !i ? ' ask-shown' : ''}" data-q="${i}"><legend>${legend(q)}</legend>${skipped}${help}${hint}${options}${other}</fieldset>`;
      })
      .join('');
    const next = many
      ? '<button class="btn primary" data-ask-nav="next" title="Go to the next question"><span>Next</span><i class="codicon codicon-arrow-right"></i></button>'
      : '';
    const skipOne = many
      ? `<button class="btn" data-ask-skip title="Skip this question only. ${p.copilot ? 'Copilot gets the answers to the others.' : 'Claude is told you skipped it.'}"><i class="codicon codicon-debug-step-over"></i><span>Skip</span></button>`
      : '';
    foot = active
      ? `${many ? '<div class="perm-sub ask-missing" hidden></div>' : ''}<div class="perm-actions">${next}<button class="btn primary" data-ask="submit" data-request="${rid}" disabled title="Send your answers to ${who}${many ? ', once every question is answered or skipped.' : '. Every question needs an answer first.'}"><i class="codicon codicon-send"></i><span>Send answers</span></button>${skipOne}<button class="btn" data-ask="skip" data-request="${rid}" title="${p.copilot ? 'Answer nothing: Copilot is told you cancelled the question, and may stop there' : 'Answer nothing: Claude carries on without the answers'}"><i class="codicon codicon-close"></i><span>${many ? 'Skip all' : 'Skip'}</span></button></div>`
      : '<div class="perm-outcome waiting"><i class="codicon codicon-history"></i><span>Waiting: answer the request above first.</span></div>';
  } else {
    const answers = p.answers ?? {};
    body = questions
      .map((q) => {
        if (p.skipped?.includes(askId(q))) {
          // As the logged card draws it (loggedQuestions.ts), so the log's copy takes its place unchanged.
          return `<div class="ask-answered"><div>${legend(q)}</div><div class="ask-reply ask-unanswered"><i class="codicon codicon-circle-slash" aria-hidden="true"></i><span>Skipped</span></div></div>`;
        }
        const a = answers[askId(q)];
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
  return `<div class="chat-permission chat-ask ${p.state}${active ? ' active' : ''}${pager ? ' ask-many' : ''}" data-request="${rid}"${call} role="group" aria-label="Questions from ${who}"><div class="perm-head">${head}${pager}</div>${message}${body}${foot}</div>`;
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
      if (p.startHooks) {
        // One collapsed row, drawn as the logged reply draws it, so the log's copy takes its place unchanged (SA-417).
        return renderStartHooks(p.startHooks);
      }
      if (p.hook) {
        return renderHookLine(p.hook);
      }
      return `<div class="chat-notice ${p.tone}" role="${p.tone === 'error' ? 'alert' : 'status'}"><i class="codicon codicon-${p.tone === 'error' ? 'error' : 'info'}"></i><span>${escapeHtml(p.text)}</span></div>`;
    case 'permission':
      return renderPermission(p, p.requestId === activeRequest, cardDiff?.(p.requestId));
    default:
      return '';
  }
}

/** A pending message's bubble: its text, and a line saying how many images go with it (not the images themselves). */
function userBody(text: string, images = 0, context?: string): string {
  const md = text.trim() ? `<div class="md">${renderMarkdown(text, 'user')}</div>` : '';
  const chip = images
    ? `<div class="chat-images"><i class="codicon codicon-file-media"></i>${images === 1 ? '1 image' : `${images} images`}</div>`
    : '';
  return md + chip + (context ? contextChips([{ label: context, title: 'Sent with the message: the open file, and the selected lines if any' }]) : '');
}

/**
 * The chips under a user bubble for the editor context that went with it (SA-345): the file and its selected lines, in
 * place of the `<ide_selection>` / `<ide_opened_file>` text Claude got.
 */
export function contextChips(chips: readonly { label: string; title: string }[]): string {
  return chips.length
    ? `<div class="prompt-context">${chips
        .map((c) => `<span class="prompt-context-chip" title="${escapeHtml(c.title)}"><i class="codicon codicon-file-code" aria-hidden="true"></i><span>${escapeHtml(c.label)}</span></span>`)
        .join('')}</div>`
    : '';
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
  /** One button, or several in a row (Show Terminal and Back to chat here, SA-218). */
  noticeButton?: NoticeButton | readonly NoticeButton[],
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
      out.push(`<div class="msg user chat-pending${p.queued ? ' queued' : p.early && !p.uuid ? ' sent-now' : ''}"><div class="msg-meta">${pill}You</div><div class="bubble">${userBody(p.text, p.images, p.context)}</div></div>`);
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
      `<div class="msg user chat-pending waiting"><div class="msg-meta"><span class="pill" title="Sent once the ended chat has finished its reply and stopped; it starts a new chat"><i class="codicon codicon-watch"></i>waits for the previous reply to finish</span>You</div><div class="bubble">${userBody(m.text, m.images?.length, m.contextLabel)}</div></div>`,
    );
  }
  if (notice) {
    const buttons: readonly NoticeButton[] = !noticeButton ? [] : 'command' in noticeButton ? [noticeButton] : noticeButton;
    const button = buttons.length
      ? `<div class="notice-actions">${buttons
          .map(
            (b) =>
              `<button class="btn" data-notice="${escapeHtml(b.command)}" title="${escapeHtml(b.title)}"><i class="codicon codicon-${b.icon}"></i><span>${escapeHtml(b.label)}</span></button>`,
          )
          .join('')}</div>`
      : '';
    out.push(`<div class="chat-notice info tab-notice" role="status"><i class="codicon codicon-info"></i><div class="notice-body"><span>${escapeHtml(notice)}</span>${button}</div></div>`);
  }
  return out.join('');
}

/**
 * The chat's to-do list as it stands now: the list the log leaves (`base`, todoTracker; for Copilot CLI, the list its
 * to-do database holds, SA-389), carried on through the chat's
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
  blocked: { icon: 'circle-slash', label: 'Blocked' },
};

/**
 * The to-do panel above the message box: its head (how many are done, and what the agent is on now), which folds the
 * list away, then the list. Empty, so the panel hides, when there is no list, and when every item is done once the turn
 * is over: a finished list has nothing more to follow. `who` names whose list it is, Claude's or Copilot's.
 */
export function renderTodos(todos: readonly Todo[], busy: boolean, who = CLAUDE_SPEAKER.name): string {
  if (!todos.length || (!busy && todos.every((t) => t.status === 'done'))) {
    return '';
  }
  const done = todos.filter((t) => t.status === 'done').length;
  const now = todos.find((t) => t.status === 'active');
  const head =
    `<button class="todos-head" data-todos="toggle" aria-expanded="true" aria-controls="chat-todos-list" title="Show or hide ${escapeHtml(who)}'s to-do list">` +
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
 * `defaults.effortManaged` (SA-236): the effort is one managed settings give, which a level picked here overrides (SA-475).
 * `defaults.effortCap` (SA-241): the `maxEffortLevel` Claude Code clamps any level above to, a picked one included, or
 * the organization's cap for the model when that is lower (SA-255, source `organization`).
 * `modeSeq` (SA-257): the number of the page's last mode pick the tab has handled. Until a state carries its number,
 * the page's mode picker keeps showing that pick, so an older state cannot put the mode from before it back.
 * `defaults.effortOwn` (SA-266): no settings file sets an effort for the model, so it runs at the model's own default:
 * `model`, the model it is for, and `level`, that default as Claude Code reported it (null: Claude Code reports none
 * for the model; unset: not known). `defaults.effortUserSkipped`: the user's own top-level `effortLevel`, which Claude
 * Code does not apply to that model (SA-235). `defaults.modelOwn`: no settings file names a model, so a chat with no
 * --model starts on the one Claude Code picks itself, `model` when it has said which.
 * `lastUsed` (SA-312): which pickers show what the session last ran with, from its log, rather than a default.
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
  lastUsed?: { mode?: boolean; modeUnoffered?: string; model?: boolean; effort?: boolean; modelDefaultPickable?: boolean; modelDefaultAlways?: boolean },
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
    // Copilot CLI only: a turn it started itself, and what it has running in the background.
    ownTurn: !!status?.ownTurn,
    background: status?.background?.length ? stillRunningText(status.background) : undefined,
    finishing: !!status?.finishing,
    stopping: !!status?.stopping,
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
    // SA-236: managed settings give the effort for this model, so the picker's Default entry says it is theirs.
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
    // The effort picker's value ('' for Default), and the level to mark as the session's last (Claude Code, and Copilot
    // CLI since SA-338).
    effort: effort?.picked ?? '',
    usedEffort: effort?.used,
    // SA-312: with nothing picked and no chat, the pickers start on what the session last ran with, from its log: each
    // flag says the picker shows that, and the page marks it as last used. `modeUnoffered`: the mode it last ran in when
    // Chat here does not offer it. `modelDefaultPickable`: Default can be picked over the session's model (no chat yet).
    modeLastUsed: !status && !!lastUsed?.mode,
    modeUnoffered: !status ? lastUsed?.modeUnoffered : undefined,
    // SA-334: a Copilot CLI tab's chat starts a process per turn, so its model stays marked as last used, and Default
    // stays pickable, while a chat runs too (`modelDefaultAlways`).
    modelLastUsed: (!status || !!lastUsed?.modelDefaultAlways) && !!lastUsed?.model,
    effortLastUsed: !status && !!lastUsed?.effort,
    modelDefaultPickable: (!status || !!lastUsed?.modelDefaultAlways) && !!lastUsed?.modelDefaultPickable,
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
