// Claude's plans (ExitPlanMode) as the session's log keeps them: the plan, and whether the user approved it. The
// transcript shows them as the chat's answered plan card does, so the plan stays readable, and its outcome is not read
// as a failed tool call, once that card leaves the chat's live part (SA-228).

import { escapeHtml } from './format';
import { renderMarkdown } from './markdown';

/** The tool Claude asks to leave plan mode with (claudeChat's PLAN_TOOL; not imported, as claudeChat imports the parser). */
export const PLAN_TOOL_NAME = 'ExitPlanMode';

/** A logged ExitPlanMode call: its plan, and how the call ended. */
export interface LoggedPlan {
  /** The plan, as markdown. Undefined when the call carried none (older Claude Code read it from a file). */
  plan?: string;
  /**
   * `approved`: the call ran. `declined`: the user did not approve it (Keep planning, a rejection at the terminal, or
   * the chat answering for them when it was stopped or closed). `hook`: a PreToolUse hook declined it. `error`: an
   * error result that is none of these. Undefined while the log has no result for the call.
   */
  outcome?: 'approved' | 'declined' | 'hook' | 'error';
  /** What the user said when they did not approve it, when they said something. */
  note?: string;
  /** An `error` result's text: what Claude was told. */
  told?: string;
  /**
   * The permission mode Claude Code went on in once the plan was approved, as Claude Code names it (`default`, `auto`,
   * `acceptEdits`, …), from the first `permission-mode` record after the result and before the next prompt.
   */
  mode?: string;
}

/** The most of a plan the transcript shows, and of an error result. */
const MAX_PLAN = 40_000;
const MAX_TOLD = 400;

const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max).trimEnd()}…` : s);
const planText = (v: unknown): string | undefined =>
  v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { plan?: unknown }).plan === 'string' && (v as { plan: string }).plan.trim()
    ? cap((v as { plan: string }).plan, MAX_PLAN)
    : undefined;

/** An ExitPlanMode call's input as a logged plan: its plan text when it has one. Every call is one, plan or not. */
export function loggedPlan(input: unknown): LoggedPlan {
  const plan = planText(input);
  return plan ? { plan } : {};
}

/**
 * Fills in how a logged plan call ended, from its result as the parser reads it (`declined`, `declinedBy` and `note`
 * from declinedResult in sessionParser.ts), and the record's `toolUseResult` when the record carries this result alone
 * (`useResult`), whose `plan` stands in for a call that had none in its input.
 */
export function settleLoggedPlan(
  plan: LoggedPlan,
  result: { text: string; isError: boolean; declined?: true; declinedBy?: 'hook' | 'user'; note?: string },
  useResult?: unknown,
): void {
  const logged = plan.plan === undefined ? planText(useResult) : undefined;
  if (logged) {
    plan.plan = logged;
  }
  if (!result.isError) {
    plan.outcome = 'approved';
  } else if (result.declined && result.declinedBy === 'user') {
    plan.outcome = 'declined';
    if (result.note) {
      plan.note = result.note;
    }
  } else if (result.declined) {
    plan.outcome = 'hook';
  } else {
    plan.outcome = 'error';
    const told = result.text.replace(/^\s*(?:<tool_use_error>)?\s*(?:Error:\s*)?/, '').replace(/<\/tool_use_error>\s*$/, '').trim();
    if (told) {
      plan.told = cap(told, MAX_TOLD);
    }
  }
}

/**
 * Claude Code's permission modes by the picker's names for them (claudeChat's MODE_NAMES and cliPermissionMode). A
 * mode not here (`plan`, `dontAsk`, a new one) is not named on the card.
 */
const MODE_NAMES: Record<string, string> = { default: 'Ask me', acceptEdits: 'Accept edits', auto: 'Auto', bypassPermissions: 'Bypass permissions' };

/** The picker's name for a mode as Claude Code names it, or undefined for one the card does not name. */
export function planModeName(mode: string | undefined): string | undefined {
  return mode !== undefined && Object.prototype.hasOwnProperty.call(MODE_NAMES, mode) ? MODE_NAMES[mode] : undefined;
}

/**
 * A logged ExitPlanMode as the transcript shows it: the chat's plan card, the plan as markdown, and whether it was
 * approved. `callId` marks a card still without a result, which the page hides while the chat's own card for the same
 * call waits below (transcript.js), so the plan is never shown twice.
 */
export function renderLoggedPlan(plan: LoggedPlan, callId?: string): string {
  const head = '<i class="codicon codicon-checklist"></i><span>Claude made a plan</span>';
  const body = plan.plan ? `<div class="perm-plan md">${renderMarkdown(plan.plan, 'assistant')}</div>` : '';
  let state: string;
  let foot: string;
  const notApproved = (why = '') => `<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>Plan not approved${why}</span></div>`;
  switch (plan.outcome) {
    case 'approved': {
      const mode = planModeName(plan.mode);
      state = 'allowed';
      foot = `<div class="perm-outcome allowed"><i class="codicon codicon-check"></i><span>${mode ? `Plan approved: Claude went on in ${escapeHtml(mode)}` : 'Plan approved'}</span></div>`;
      break;
    }
    case 'declined':
      state = 'denied';
      foot = notApproved() + (plan.note ? `<div class="perm-sub perm-note-sent">You said: ${escapeHtml(plan.note)}</div>` : '');
      break;
    case 'hook':
      state = 'denied';
      foot = notApproved('. Declined by a hook');
      break;
    case 'error':
      state = 'denied';
      foot = notApproved() + (plan.told ? `<div class="perm-sub ask-told">Claude was told: ${escapeHtml(plan.told)}</div>` : '');
      break;
    default:
      state = 'pending';
      foot = '<div class="perm-outcome waiting"><i class="codicon codicon-history"></i><span>No answer recorded</span></div>';
  }
  const call = !plan.outcome && callId ? ` data-ask-call="${escapeHtml(callId)}"` : '';
  return `<div class="chat-permission logged-plan ${state}"${call} role="group" aria-label="Plan from Claude"><div class="perm-head">${head}</div>${body}${foot}</div>`;
}
