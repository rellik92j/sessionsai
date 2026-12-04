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
  /** The preview of the option the user picked, when the question's options had previews (a mockup, a snippet). */
  preview?: string;
  /** Notes the user added to their answer, or in place of one. */
  notes?: string;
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
/** The most of a selected preview, and of the user's notes, the transcript shows. */
const MAX_PREVIEW = 4000;
const MAX_NOTES = 2000;
/** The answer Claude Code records for a question the user gave notes on and picked nothing for. */
const NOTES_ONLY = '(notes only)';

const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max).trimEnd()}…` : s);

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
 * by question text as Claude Code keys them, and a picked option's preview and the user's notes from its
 * `annotations`, keyed the same way (`{preview?, notes?}`); without that object (an older log, a record with several
 * results) all three are read from the text Claude got (see answersInText). A question with notes and no answer
 * still counts as answered, as Claude Code tells Claude.
 */
export function answerLoggedAsk(ask: LoggedAsk, resultText: string, isError: boolean, useResult?: unknown): void {
  if (isError) {
    ask.outcome = 'skipped';
    const told = resultText.replace(/^\s*(?:<tool_use_error>)?\s*(?:Error:\s*)?/, '').replace(/<\/tool_use_error>\s*$/, '').trim();
    ask.told = cap(told, MAX_TOLD) || undefined;
    return;
  }
  const result = obj(useResult);
  const logged = obj(result?.answers);
  const annotations = obj(result?.annotations);
  const fromText = logged ? undefined : answersInText(resultText, ask.questions);
  for (const q of ask.questions) {
    const a = logged ? logged[q.question] : fromText?.get(q.question)?.answer;
    const answer = typeof a === 'string' ? a : Array.isArray(a) ? a.filter((x) => typeof x === 'string').join(', ') : undefined;
    const note = logged ? obj(annotations?.[q.question]) : fromText?.get(q.question);
    const preview = text(note?.preview);
    const notes = text(note?.notes)?.trim();
    if (answer !== undefined && answer.trim() && !(answer === NOTES_ONLY && notes)) {
      q.answer = answer;
    }
    if (preview) {
      q.preview = cap(preview.replace(/^\n+|\s+$/g, ''), MAX_PREVIEW);
    }
    if (notes) {
      q.notes = cap(notes, MAX_NOTES);
    }
  }
  ask.outcome = ask.questions.some((q) => q.answer !== undefined || q.notes !== undefined) ? 'answered' : 'unanswered';
}

/** What the text Claude got says about one question. */
interface TextAnswer {
  answer?: string;
  preview?: string;
  notes?: string;
}

const NO_OPTION = '(no option selected)';
const PREVIEW_MARK = ' selected preview:\n';
const NOTES_MARK = ' notes: ';
/** The sentences Claude Code ends an answered call's text with, after the last question's pair. */
const ENDINGS = ['. You can now continue with these answers in mind.', '. Read the answers carefully'];

/**
 * The answers in the text Claude got for an answered call, one pair per question, joined with `", "`:
 * `"<question>"="<answer>"`, then ` selected preview:\n<preview>` when the picked option had one, then
 * ` notes: <notes>` when the user added notes. A question with notes and no answer reads `"<question>"=(no option
 * selected) notes: <notes>`. Claude Code escapes none of this, so each pair runs to the next question's marker, and
 * an answer runs to the last `"` in its pair, or to the first `" selected preview:` or `" notes: ` after it. An answer
 * or a preview that itself holds one of those markers is misread; the record's `toolUseResult`, read first, has none
 * of this ambiguity.
 */
function answersInText(resultText: string, questions: readonly LoggedQuestion[]): Map<string, TextAnswer> {
  const found = questions
    .map((q) => {
      const answered = resultText.indexOf(`"${q.question}"="`);
      const noOption = resultText.indexOf(`"${q.question}"=${NO_OPTION}`);
      const at = answered >= 0 && (noOption < 0 || answered <= noOption) ? answered : noOption;
      return { q: q.question, at, start: at + q.question.length + 3 };
    })
    .filter((m) => m.at >= 0)
    .sort((a, b) => a.at - b.at);
  const answers = new Map<string, TextAnswer>();
  found.forEach((m, i) => {
    const last = i + 1 >= found.length;
    let pair = resultText.slice(m.start, last ? resultText.length : found[i + 1].at);
    if (last) {
      const end = Math.max(...ENDINGS.map((e) => pair.lastIndexOf(e)));
      pair = end >= 0 ? pair.slice(0, end) : pair;
    } else {
      pair = pair.replace(/, $/, '');
    }
    const read = readPair(pair);
    if (read) {
      answers.set(m.q, read);
    }
  });
  return answers;
}

/** One question's pair, after its `"<question>"=`: see answersInText. */
function readPair(pair: string): TextAnswer | undefined {
  const out: TextAnswer = {};
  let rest: string;
  if (pair.startsWith(NO_OPTION)) {
    rest = pair.slice(NO_OPTION.length);
  } else {
    const body = pair.slice(1);
    const cut = [body.indexOf(`"${PREVIEW_MARK}`), body.indexOf(`"${NOTES_MARK}`)].filter((x) => x >= 0);
    if (!cut.length) {
      const end = body.lastIndexOf('"');
      return end >= 0 ? { answer: body.slice(0, end) } : undefined;
    }
    out.answer = body.slice(0, Math.min(...cut));
    rest = body.slice(Math.min(...cut) + 1);
  }
  if (rest.startsWith(PREVIEW_MARK)) {
    const after = rest.slice(PREVIEW_MARK.length);
    const notesAt = after.lastIndexOf(NOTES_MARK);
    out.preview = notesAt >= 0 ? after.slice(0, notesAt) : after;
    rest = notesAt >= 0 ? after.slice(notesAt) : '';
  }
  if (rest.startsWith(NOTES_MARK)) {
    out.notes = rest.slice(NOTES_MARK.length);
  }
  return out;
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
      const reply = q.answer !== undefined ? `<div class="ask-reply">${escapeHtml(q.answer)}</div>` : '';
      // The preview is shown as the text it is, never as markup, whatever Claude wrote in it.
      const preview = q.preview !== undefined ? `<pre class="ask-preview" aria-label="Selected preview">${escapeHtml(q.preview)}</pre>` : '';
      const notes = q.notes !== undefined ? `<div class="ask-notes"><span class="ask-notes-label">Notes:</span> ${escapeHtml(q.notes)}</div>` : '';
      return `<div class="ask-answered"><div>${legend}</div>${reply}${preview}${notes}</div>`;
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
