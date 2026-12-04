// Claude's questions (AskUserQuestion) as the session's log keeps them: the call's questions, and the answers its
// tool result carries (docs/dev/claude-stream-json.md section 14). The transcript shows them as the chat's answered
// card does, so nothing of the answer is lost once that card leaves the chat's live part (SA-227).

import { escapeHtml } from './format';

/** The tool Claude asks the user questions with (claudeChat's ASK_TOOL; not imported, as claudeChat imports the parser). */
export const ASK_TOOL_NAME = 'AskUserQuestion';

/** One question of a logged AskUserQuestion call, with the answer it got, if any. */
export interface LoggedQuestion {
  question: string;
  header?: string;
  answer?: string;
}

/** A logged AskUserQuestion call: its questions and how the call ended. */
export interface LoggedAsk {
  questions: LoggedQuestion[];
  /**
   * `answered`: answers came back. `unanswered`: the call was allowed with none ("The user did not answer the
   * questions."). `skipped`: an error result, which is how Skip, Deny, Stop and a closed chat all end it. Undefined
   * while the log has no result for the call.
   */
  outcome?: 'answered' | 'unanswered' | 'skipped';
  /** A skipped call's result: what Claude was told instead of the answers. */
  told?: string;
}

/** The most of a skipped call's result the transcript shows. */
const MAX_TOLD = 400;

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/**
 * The questions of an AskUserQuestion call's input, or undefined when it has none with text. Options are not kept: the
 * transcript shows the question and the answer, not the choices.
 */
export function loggedAsk(input: unknown): LoggedAsk | undefined {
  const list = obj(input)?.questions;
  const questions: LoggedQuestion[] = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const q = obj(raw);
    const question = text(q?.question);
    if (!question) {
      continue;
    }
    const header = text(q?.header)?.trim();
    questions.push(header ? { question, header } : { question });
  }
  return questions.length ? { questions } : undefined;
}

/**
 * Fills in how a logged call ended, from its tool result: the result's text, whether it is an error, and the record's
 * `toolUseResult` when the record carries this result alone (`useResult`). The answers come from its `answers`, keyed
 * by question text as Claude Code keys them; without that object (an older log, a record with several results) they
 * are read from the text Claude got, `"<question>"="<answer>"`.
 */
export function answerLoggedAsk(ask: LoggedAsk, resultText: string, isError: boolean, useResult?: unknown): void {
  if (isError) {
    ask.outcome = 'skipped';
    const told = resultText.replace(/^\s*(?:<tool_use_error>)?\s*(?:Error:\s*)?/, '').replace(/<\/tool_use_error>\s*$/, '').trim();
    ask.told = told.length > MAX_TOLD ? `${told.slice(0, MAX_TOLD).trimEnd()}…` : told || undefined;
    return;
  }
  const logged = obj(obj(useResult)?.answers);
  const fromText = logged ? undefined : answersInText(resultText, ask.questions);
  for (const q of ask.questions) {
    const a = logged ? logged[q.question] : fromText?.get(q.question);
    const answer = typeof a === 'string' ? a : Array.isArray(a) ? a.filter((x) => typeof x === 'string').join(', ') : undefined;
    if (answer !== undefined && answer.trim()) {
      q.answer = answer;
    }
  }
  ask.outcome = ask.questions.some((q) => q.answer !== undefined) ? 'answered' : 'unanswered';
}

/**
 * The answers in the text Claude got for an answered call: `"<question>"="<answer>"`, one per question, joined with
 * `", "`. Claude Code does not escape quotes in either, so each answer runs from its question's marker to the last `"`
 * before the next question's marker (or the end).
 */
function answersInText(resultText: string, questions: readonly LoggedQuestion[]): Map<string, string> {
  const found = questions
    .map((q) => ({ q: q.question, marker: `"${q.question}"="` }))
    .map((m) => ({ ...m, at: resultText.indexOf(m.marker) }))
    .filter((m) => m.at >= 0)
    .sort((a, b) => a.at - b.at);
  const answers = new Map<string, string>();
  found.forEach((m, i) => {
    const start = m.at + m.marker.length;
    const region = resultText.slice(start, i + 1 < found.length ? found[i + 1].at : resultText.length);
    const end = region.lastIndexOf('"');
    if (end >= 0) {
      answers.set(m.q, region.slice(0, end));
    }
  });
  return answers;
}

/**
 * A logged AskUserQuestion as the transcript shows it: the chat's answered question card, each question with the
 * answer it got, and how the call ended. `callId` marks a card still without a result, which the page hides while the
 * chat's own card for the same call waits below (transcript.js), so the question is never shown twice.
 */
export function renderLoggedAsk(ask: LoggedAsk, callId?: string): string {
  const n = ask.questions.length;
  const head = `<i class="codicon codicon-question"></i><span>Claude asked ${n === 1 ? 'a question' : `${n} questions`}</span>`;
  const body = ask.questions
    .map((q) => {
      const legend = `${q.header ? `<span class="ask-header">${escapeHtml(q.header)}</span>` : ''}<span class="ask-question">${escapeHtml(q.question)}</span>`;
      return `<div class="ask-answered"><div>${legend}</div>${q.answer !== undefined ? `<div class="ask-reply">${escapeHtml(q.answer)}</div>` : ''}</div>`;
    })
    .join('');
  let state: string;
  let foot: string;
  switch (ask.outcome) {
    case 'answered':
      state = 'allowed';
      foot = '<div class="perm-outcome allowed"><i class="codicon codicon-check"></i><span>Answered</span></div>';
      break;
    case 'unanswered':
      state = 'denied';
      foot = '<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>Not answered</span></div>';
      break;
    case 'skipped':
      state = 'denied';
      foot =
        '<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>Not answered</span></div>' +
        (ask.told ? `<div class="perm-sub ask-told">Claude was told: ${escapeHtml(ask.told)}</div>` : '');
      break;
    default:
      state = 'pending';
      foot = '<div class="perm-outcome waiting"><i class="codicon codicon-history"></i><span>No answer recorded</span></div>';
  }
  const call = !ask.outcome && callId ? ` data-ask-call="${escapeHtml(callId)}"` : '';
  return `<div class="chat-permission chat-ask logged-ask ${state}"${call} role="group" aria-label="Questions from Claude"><div class="perm-head">${head}</div>${body}${foot}</div>`;
}
