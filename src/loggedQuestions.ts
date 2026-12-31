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
  /** Why the question got no answer, when the log says (see UnansweredReason). A question with one has no `answer`. */
  unanswered?: UnansweredReason;
}

/**
 * Why a logged question got no answer. The first three are Claude Code's own `annotations[question].unanswered`
 * values (2.1.336): the user skipped it, sent a chat message instead, or closed the card. `no_preference` is the
 * `[No preference]` answer Claude Code stores for a question left without one, and `none` an answer that only says
 * the question went unanswered, without saying how.
 */
export type UnansweredReason = 'skipped' | 'replied_in_chat' | 'dismissed' | 'no_preference' | 'none';

/** A logged AskUserQuestion call, or Copilot CLI's `ask_user` (copilotQuestions.ts): its questions and how it ended. */
export interface LoggedAsk {
  /** Who asked; Claude when unset. */
  by?: 'Copilot';
  /** What a Copilot CLI form says above its questions. */
  message?: string;
  questions: LoggedQuestion[];
  /**
   * `answered`: answers came back, or text the user typed instead (`response`). `unanswered`: the call was allowed
   * with none ("The user did not answer the questions."). `skipped`: an error result, which is how Skip, Deny, Stop and
   * a closed chat all end it. `follow_up`: the user asked for another round of questions, with any answers so far.
   * `idle`: the card gave up after `idleSeconds` with no reply, with whatever was selected before then. Undefined while
   * the log has no result for the call.
   */
  outcome?: 'answered' | 'unanswered' | 'skipped' | 'follow_up' | 'idle';
  /** A skipped call's result: what Claude was told instead of the answers. */
  told?: string;
  /** Text the user typed for the whole card instead of, or as well as, picking answers. */
  response?: string;
  /** How long an `idle` call waited, in whole seconds as Claude Code tells Claude. */
  idleSeconds?: number;
}

/** The most of a skipped call's result the transcript shows. */
const MAX_TOLD = 400;
/** The most of a selected preview, and of the user's notes, the transcript shows. */
const MAX_PREVIEW = 4000;
const MAX_NOTES = 2000;
/** The answer Claude Code records for a question the user gave notes on and picked nothing for. */
const NOTES_ONLY = '(notes only)';
/** The reasons Claude Code records in `annotations[question].unanswered`; any other value is treated as absent. */
const UNANSWERED_REASONS: readonly UnansweredReason[] = ['skipped', 'replied_in_chat', 'dismissed'];
/**
 * The answer Claude Code stores for a question left without one (2.1.336). It counts only as the whole answer: free
 * text that starts with it (`[No preference], but X is fine`) is an answer, as Claude Code reads it. It is also a
 * label Claude Code refuses on an option, so it is never a pick.
 */
const NO_PREFERENCE = '[No preference]';
/**
 * Answers that say the question went unanswered rather than answer it: the start of each of the other texts Claude
 * Code reserves for that (2.1.336, matched as prefixes, as Claude Code does), and the reason the card gives for it.
 */
const UNANSWERED_ANSWERS: readonly [string, UnansweredReason][] = [
  ['[User dismissed', 'dismissed'],
  ['[User did not answer this question', 'none'],
  ['The user did not answer this question.', 'none'],
];
/** How the text Claude gets names the skipped questions, by their place in the call: `question 1, question 3`. */
const SKIPPED_IN_TEXT = / The user skipped ((?:question \d+(?:, )?)+); a skip is not a yes\./g;

/** The reason an answer that only says the question went unanswered gives, or undefined for a real answer. */
function stoodInFor(answer: string): UnansweredReason | undefined {
  if (answer.trim() === NO_PREFERENCE) {
    return 'no_preference';
  }
  return UNANSWERED_ANSWERS.find(([start]) => answer.trimStart().startsWith(start))?.[1];
}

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
 * results) all three are read from the text Claude got (see answersInText), with the call's `input` saying which
 * options had a preview. A question with notes and no answer still counts as answered, as Claude Code tells Claude.
 * Why a question went unanswered comes from its annotation's `unanswered`, else from an answer that only says so
 * (`[No preference]` and the like), else from the text's list of skipped questions; such a question has no answer.
 * Text the user typed for the whole card (`response`), a request for more questions (`followUp`) and a card that went
 * idle (`afkTimeoutMs`) come from the same object, or from a text that opens as Claude Code writes those (endingInText).
 */
export function answerLoggedAsk(ask: LoggedAsk, resultText: string, isError: boolean, useResult?: unknown, input?: unknown): void {
  if (isError) {
    ask.outcome = 'skipped';
    const told = resultText.replace(/^\s*(?:<tool_use_error>)?\s*(?:Error:\s*)?/, '').replace(/<\/tool_use_error>\s*$/, '').trim();
    ask.told = cap(told, MAX_TOLD) || undefined;
    return;
  }
  const result = obj(useResult);
  const logged = obj(result?.answers);
  const annotations = obj(result?.annotations);
  // How the call ended besides its answers (typed text, a request for more questions, idle), and, for a text that
  // says so, just the part of it that holds the pairs. A text in neither of those shapes is read whole, as before.
  const ending = logged ? endingInResult(result!) : endingInText(resultText, ask.questions);
  const fromText = logged ? undefined : answersInText(ending.pairs ?? resultText, ask.questions, input, ending.pairs !== undefined);
  const skippedInText = logged ? undefined : skippedQuestions(ending.skips ?? resultText, ask.questions, input);
  for (const q of ask.questions) {
    const a = logged ? logged[q.question] : fromText?.get(q.question)?.answer;
    const answer = typeof a === 'string' ? a : Array.isArray(a) ? a.filter((x) => typeof x === 'string').join(', ') : undefined;
    const note = logged ? obj(annotations?.[q.question]) : fromText?.get(q.question);
    const preview = text(note?.preview);
    const notes = text(note?.notes)?.trim();
    // Claude Code's own reason first, then an answer that only says there was none, then the text's list of skips.
    const reason = logged ? UNANSWERED_REASONS.find((r) => r === obj(annotations?.[q.question])?.unanswered) : undefined;
    const stoodIn = answer !== undefined ? stoodInFor(answer) : undefined;
    // Claude Code writes no answer for a skipped question, so one that has an answer in the text was not skipped,
    // whatever a skip sentence inside some free-text answer says.
    const skipped = skippedInText?.has(q.question) && !fromText?.get(q.question)?.answer ? 'skipped' : undefined;
    const unanswered = reason ?? stoodIn ?? skipped;
    if (unanswered) {
      // The card says why instead of showing the stand-in answer, and no preview with it (Claude Code drops a skipped
      // question's preview from the text Claude gets). Notes are still shown.
      q.unanswered = unanswered;
    } else if (answer !== undefined && answer.trim() && !(answer === NOTES_ONLY && notes)) {
      q.answer = answer;
    }
    if (preview && !unanswered) {
      q.preview = cap(preview.replace(/^\n+|\s+$/g, ''), MAX_PREVIEW);
    }
    if (notes) {
      q.notes = cap(notes, MAX_NOTES);
    }
  }
  if (ending.kind === 'idle') {
    // Claude Code tells Claude only what was selected before the card gave up, never typed text.
    ask.outcome = 'idle';
    ask.idleSeconds = ending.idleSeconds;
    return;
  }
  const response = ending.response?.trim();
  if (response) {
    ask.response = cap(response, MAX_NOTES);
  }
  ask.outcome =
    ending.kind === 'follow_up'
      ? 'follow_up'
      : ask.response !== undefined || ask.questions.some((q) => q.answer !== undefined || q.notes !== undefined)
        ? 'answered'
        : 'unanswered';
}

/**
 * How a call ended besides its answers, and where in the text Claude got its pairs are. `pairs` is the part of the
 * text holding just the `"<question>"=…` pairs, and `skips` that part with the skip sentence after it; both are
 * undefined for a text read whole (an answered call's, or one in a shape this does not know).
 */
interface Ending {
  kind?: 'responded' | 'follow_up' | 'idle';
  response?: string;
  idleSeconds?: number;
  pairs?: string;
  skips?: string;
}

/**
 * The texts Claude Code 2.1.336 gives Claude for the other ways an allowed call ends (its result builder, which picks
 * the first that applies): the card went idle (`afkTimeoutMs`), the user asked for more questions (`followUp`), or
 * the user typed text instead of picking (`response`).
 */
const IDLE = /^No response after (\d+)s — the user may be away from keyboard\. /;
const IDLE_SELECTED = '\n\nBefore going idle the user had selected: ';
const FOLLOW_UP = 'The user asked for more questions';
const FOLLOW_UP_SO_FAR = `${FOLLOW_UP} before you proceed. So far they answered: `;
const FOLLOW_UP_SO_FAR_END = ` Call ${ASK_TOOL_NAME} again with follow-up questions that build on these answers (do not repeat these); do not start the task yet.`;
const FOLLOW_UP_NONE = `${FOLLOW_UP} before answering.`;
const FOLLOW_UP_NONE_END = ` Call ${ASK_TOOL_NAME} again now with further questions about this decision (do not repeat these); do not proceed with the task yet.`;
const ALSO_WROTE = ' They also wrote: "';
const RESPONDED = 'The user responded: ';
/** The skip sentence, as the last thing before the end of the part it is cut from. */
const SKIPPED_AT_END = / The user skipped (?:question \d+(?:, )?)+; a skip is not a yes\.$/;

/** How a call ended, from the record's `toolUseResult`, read in the order Claude Code's result builder reads it. */
function endingInResult(result: Record<string, unknown>): Ending {
  const ms = result.afkTimeoutMs;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) {
    return { kind: 'idle', idleSeconds: Math.round(ms / 1000) };
  }
  const response = text(result.response);
  return { kind: result.followUp === true ? 'follow_up' : response ? 'responded' : undefined, response };
}

/**
 * How a call ended, from the text Claude got, when that text opens as one of the endings above does. Only such a
 * text is cut down to its pairs: one that opens `Your questions have been answered:`, `The user answered:` or any
 * other way is left for answersInText to read whole, exactly as before these endings were known.
 */
function endingInText(resultText: string, questions: readonly LoggedQuestion[]): Ending {
  const idle = IDLE.exec(resultText);
  if (idle) {
    // `No response after 120s — …\n\nBefore going idle the user had selected: <pairs>.`, the last part only when
    // something was selected. The first sentence is Claude Code's own, so the marker after it cannot be an answer's.
    const at = resultText.indexOf(IDLE_SELECTED, idle[0].length);
    const pairs = at >= 0 ? resultText.slice(at + IDLE_SELECTED.length).replace(/\.$/, '') : '';
    return { kind: 'idle', idleSeconds: Number(idle[1]), pairs, skips: '' };
  }
  if (resultText.startsWith(RESPONDED)) {
    // The typed text is all Claude got: Claude Code leaves any answers out of this text.
    return { kind: 'responded', response: resultText.slice(RESPONDED.length), pairs: '', skips: '' };
  }
  if (resultText.startsWith(FOLLOW_UP_NONE) && resultText.endsWith(FOLLOW_UP_NONE_END)) {
    // `… before answering.[ They also wrote: "<text>".] Call … yet.`: no answers, maybe typed text.
    const mid = resultText.slice(FOLLOW_UP_NONE.length, resultText.length - FOLLOW_UP_NONE_END.length);
    const response = mid.startsWith(ALSO_WROTE) && mid.endsWith('".') ? mid.slice(ALSO_WROTE.length, -2) : undefined;
    return { kind: 'follow_up', response, pairs: '', skips: '' };
  }
  if (resultText.startsWith(FOLLOW_UP_SO_FAR) && resultText.endsWith(FOLLOW_UP_SO_FAR_END)) {
    // `… So far they answered: <pairs>.[ The user skipped …; a skip is not a yes.][ They also wrote: "<text>".] Call
    // … yet.` Claude Code escapes nothing, so the typed text is taken from the first ` They also wrote: "` after the
    // start of the last pair; an answer and typed text that both hold that marker cannot be told apart.
    let body = resultText.slice(FOLLOW_UP_SO_FAR.length, resultText.length - FOLLOW_UP_SO_FAR_END.length);
    const lastPair = Math.max(0, ...questions.map((q) => body.lastIndexOf(`"${q.question}"=`)));
    const also = body.indexOf(`.${ALSO_WROTE}`, lastPair);
    let response: string | undefined;
    if (also >= 0 && body.endsWith('".')) {
      response = body.slice(also + 1 + ALSO_WROTE.length, -2);
      body = body.slice(0, also + 1);
    }
    return { kind: 'follow_up', response, pairs: body.replace(SKIPPED_AT_END, '').replace(/\.$/, ''), skips: body };
  }
  // A follow-up text in a shape this does not know still says what it is; its answers are read as before.
  return resultText.startsWith(FOLLOW_UP) ? { kind: 'follow_up' } : {};
}

/**
 * The questions the text Claude got names as skipped (` The user skipped question 1, question 3; a skip is not a
 * yes.`), by their place in the call's input, or in `questions` when the input has no list. A skipped question has no
 * pair in that text, so without a `toolUseResult` this is the only sign of it. Claude Code writes the sentence after
 * the last pair, so only its last match that starts after the last pair counts; an earlier one is free text.
 */
function skippedQuestions(resultText: string, questions: readonly LoggedQuestion[], input: unknown): Set<string> | undefined {
  const lastPair = Math.max(-1, ...questions.map((q) => resultText.lastIndexOf(`"${q.question}"=`)));
  const m = [...resultText.matchAll(SKIPPED_IN_TEXT)].pop();
  if (!m || (m.index ?? -1) < lastPair) {
    return undefined;
  }
  const list = obj(input)?.questions;
  const asked = Array.isArray(list) ? list.map((raw) => text(obj(raw)?.question)) : questions.map((q) => q.question);
  const skipped = new Set<string>();
  for (const n of m[1].match(/\d+/g) ?? []) {
    const question = asked[Number(n) - 1];
    if (question) {
      skipped.add(question);
    }
  }
  return skipped;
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
/** How the text opens when an answer is free text or has notes; otherwise it opens `Your questions have been answered:`. */
const ANSWERED_FREELY = 'The user answered:';
/** The sentences Claude Code ends an answered call's text with, after the last question's pair. */
const ENDINGS = ['. You can now continue with these answers in mind.', '. Read the answers carefully'];

/**
 * The labels of each question's options that carry a preview, from the call's input, keyed by question text. Only
 * such an option, once picked, is followed by ` selected preview:` in the text Claude gets.
 */
function previewLabels(input: unknown): Map<string, string[]> {
  const labels = new Map<string, string[]>();
  const list = obj(input)?.questions;
  for (const raw of Array.isArray(list) ? list : []) {
    const q = obj(raw);
    const question = text(q?.question);
    const options = q?.options;
    if (!question || !Array.isArray(options)) {
      continue;
    }
    const withPreview = options.map(obj).filter((o) => text(o?.preview) && typeof o?.label === 'string').map((o) => o!.label as string);
    if (withPreview.length) {
      labels.set(question, withPreview);
    }
  }
  return labels;
}

/**
 * The answers in the text Claude got for an answered call, one pair per question, joined with `", "`:
 * `"<question>"="<answer>"`, then ` selected preview:\n<preview>` when the picked option had one, then
 * ` notes: <notes>` when the user added notes. A question with notes and no answer reads `"<question>"=(no option
 * selected) notes: <notes>`. Claude Code escapes none of this, so each pair runs to the next question's marker, and
 * an answer runs to the last `"` in its pair. Two checks keep free text from being misread as markers: a preview is
 * looked for only after an option label that has one (from the call's `input`), and notes only in a text that opens
 * `The user answered:`, as notes make it do. Free text holding `" notes: ` in such a text is still misread; the
 * record's `toolUseResult`, read first, has none of this ambiguity. `exact` says `resultText` is just the pairs (cut
 * out by endingInText): the last pair then runs to its end, and no notes are looked for, as nothing in those texts
 * says whether there are any.
 */
function answersInText(resultText: string, questions: readonly LoggedQuestion[], input: unknown, exact = false): Map<string, TextAnswer> {
  const notesAllowed = !exact && resultText.trimStart().startsWith(ANSWERED_FREELY);
  const labels = previewLabels(input);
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
      const end = exact ? -1 : Math.max(...ENDINGS.map((e) => pair.lastIndexOf(e)));
      pair = end >= 0 ? pair.slice(0, end) : pair;
    } else {
      pair = pair.replace(/, $/, '');
    }
    const read = readPair(pair, notesAllowed, labels.get(m.q) ?? []);
    if (read) {
      answers.set(m.q, read);
    }
  });
  return answers;
}

/**
 * One question's pair, after its `"<question>"=`: see answersInText. `notesAllowed` says the text may carry notes,
 * and `previewLabels` are the labels of the question's options that have a preview.
 */
function readPair(pair: string, notesAllowed: boolean, previewLabels: readonly string[]): TextAnswer | undefined {
  const out: TextAnswer = {};
  let rest: string;
  if (pair.startsWith(NO_OPTION)) {
    rest = pair.slice(NO_OPTION.length);
  } else {
    const body = pair.slice(1);
    const picked = previewLabels.find((label) => body.startsWith(`${label}"${PREVIEW_MARK}`));
    const notesAt = notesAllowed && picked === undefined ? body.indexOf(`"${NOTES_MARK}`) : -1;
    if (picked !== undefined) {
      out.answer = picked;
      rest = body.slice(picked.length + 1);
    } else if (notesAt >= 0) {
      out.answer = body.slice(0, notesAt);
      rest = body.slice(notesAt + 1);
    } else {
      const end = body.lastIndexOf('"');
      return end >= 0 ? { answer: body.slice(0, end) } : undefined;
    }
  }
  if (rest.startsWith(PREVIEW_MARK)) {
    const after = rest.slice(PREVIEW_MARK.length);
    const notesAt = notesAllowed ? after.lastIndexOf(NOTES_MARK) : -1;
    out.preview = notesAt >= 0 ? after.slice(0, notesAt) : after;
    rest = notesAt >= 0 ? after.slice(notesAt) : '';
  }
  if (notesAllowed && rest.startsWith(NOTES_MARK)) {
    out.notes = rest.slice(NOTES_MARK.length);
  }
  return out;
}

/** What the card says in place of the answer for a question that got none. */
const UNANSWERED_LABEL: Record<UnansweredReason, string> = {
  skipped: 'Skipped',
  replied_in_chat: 'Answered in chat',
  dismissed: 'Dismissed',
  no_preference: 'No preference',
  none: 'Not answered',
};

/**
 * A logged AskUserQuestion as the transcript shows it: the chat's answered question card, each question with the
 * answer it got, and how the call ended. `callId` marks a card still without a result, which the page hides while the
 * chat's own card for the same call waits below (transcript.js), so the question is never shown twice.
 */
export function renderLoggedAsk(ask: LoggedAsk, callId?: string): string {
  const n = ask.questions.length;
  const who = ask.by ?? 'Claude';
  const head = `<i class="codicon codicon-question"></i><span>${who} asked ${n === 1 ? 'a question' : `${n} questions`}</span>`;
  const message = ask.message !== undefined ? `<div class="ask-message">${escapeHtml(ask.message)}</div>` : '';
  const body = ask.questions
    .map((q) => {
      const legend = `${q.header ? `<span class="ask-header">${escapeHtml(q.header)}</span>` : ''}<span class="ask-question">${escapeHtml(q.question)}</span>`;
      const reply =
        q.unanswered !== undefined
          ? `<div class="ask-reply ask-unanswered"><i class="codicon codicon-circle-slash" aria-hidden="true"></i><span>${UNANSWERED_LABEL[q.unanswered]}</span></div>`
          : q.answer !== undefined
            ? `<div class="ask-reply">${escapeHtml(q.answer)}</div>`
            : '';
      // The preview is shown as the text it is, never as markup, whatever Claude wrote in it.
      const preview = q.preview !== undefined ? `<pre class="ask-preview" aria-label="Selected preview">${escapeHtml(q.preview)}</pre>` : '';
      const notes = q.notes !== undefined ? `<div class="ask-notes"><span class="ask-notes-label">Notes:</span> ${escapeHtml(q.notes)}</div>` : '';
      return `<div class="ask-answered"><div>${legend}</div>${reply}${preview}${notes}</div>`;
    })
    .join('');
  // Text typed for the whole card rather than one question: shown after the questions, as the reply it is.
  const response =
    ask.response !== undefined
      ? `<div class="ask-answered ask-response"><div class="ask-response-label">${ask.by ? 'Reply' : 'Typed reply'}</div><div class="ask-reply">${escapeHtml(ask.response)}</div></div>`
      : '';
  let state: string;
  let foot: string;
  switch (ask.outcome) {
    case 'answered':
      state = 'allowed';
      foot = '<div class="perm-outcome allowed"><i class="codicon codicon-check"></i><span>Answered</span></div>';
      break;
    case 'follow_up':
      state = 'follow-up';
      foot =
        '<div class="perm-outcome follow-up"><i class="codicon codicon-comment-discussion"></i><span>Asked for more questions</span></div>' +
        '<div class="perm-sub">Claude was asked to ask again before going on.</div>';
      break;
    case 'idle': {
      state = 'denied';
      const s = ask.idleSeconds ?? 0;
      const after = s >= 90 ? `${Math.round(s / 60)} min` : `${s}s`;
      const selected = ask.questions.some((q) => q.answer !== undefined);
      foot =
        `<div class="perm-outcome cancelled"><i class="codicon codicon-watch"></i><span>No response after ${after}</span></div>` +
        `<div class="perm-sub">Claude went on ${selected ? 'with what was selected by then' : 'without an answer'}.</div>`;
      break;
    }
    case 'unanswered':
      state = 'denied';
      foot = '<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>Not answered</span></div>';
      break;
    case 'skipped':
      state = 'denied';
      foot =
        '<div class="perm-outcome denied"><i class="codicon codicon-circle-slash"></i><span>Not answered</span></div>' +
        (ask.told ? `<div class="perm-sub ask-told">${who} was told: ${escapeHtml(ask.told)}</div>` : '');
      break;
    default:
      state = 'pending';
      foot = '<div class="perm-outcome waiting"><i class="codicon codicon-history"></i><span>No answer recorded</span></div>';
  }
  const call = !ask.outcome && callId ? ` data-ask-call="${escapeHtml(callId)}"` : '';
  return `<div class="chat-permission chat-ask logged-ask ${state}"${call} role="group" aria-label="Questions from ${who}"><div class="perm-head">${head}</div>${message}${body}${response}${foot}</div>`;
}
