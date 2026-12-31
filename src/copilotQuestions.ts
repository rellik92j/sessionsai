// Copilot CLI's questions to the user (`ask_user`), in its form version (docs/dev/copilot-chat.md, "Questions"): the
// options that turn it on, a form as the question card shows it, the card's answers as the runtime takes them, and the
// question and its answer as the session log keeps them. No VS Code imports here, so it can be unit-tested with plain Node.

import { AskQuestion, askId, askPick, MAX_ANSWER_CHARS } from './claudeChat';
import type { LoggedAsk } from './loggedQuestions';

/** The tool Copilot CLI asks the user questions with. */
export const COPILOT_ASK_TOOL = 'ask_user';

/**
 * What `session.create` and `session.resume` get so that Copilot CLI has its `ask_user`, in the version its terminal uses.
 * The other version (`interaction.requestUserInput`) also asks the client directly, and is over once that is turned down.
 * `askUserVariant` is marked experimental, so a session has to open without them too (CopilotChat.openAsking).
 */
export const ASKS_USER = { requestElicitation: true, askUserVariant: 'elicitation' } as const;

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/** One field of a form. */
interface FormField {
  name: string;
  /** What it is called: its title, else its name. */
  label: string;
  help?: string;
  kind: 'choice' | 'choices' | 'yesno' | 'number' | 'text';
  options: { value: string; label: string }[];
  preset: unknown;
}

/** The options of a field: `enum` with `enumNames`, or `oneOf`/`anyOf` of `{ const, title }`. One without a value is left out. */
function fieldOptions(from: Record<string, unknown> | undefined): FormField['options'] {
  const titled = [from?.oneOf, from?.anyOf].find(Array.isArray);
  const names = Array.isArray(from?.enumNames) ? from.enumNames : [];
  const listed: { value: unknown; label: unknown }[] = titled
    ? titled.map((o) => ({ value: obj(o)?.const, label: obj(o)?.title }))
    : (Array.isArray(from?.enum) ? from.enum : []).map((value, i) => ({ value, label: names[i] }));
  return listed.flatMap(({ value, label }) => {
    const v = text(value);
    return v === undefined ? [] : [{ value: v, label: text(label) ?? v }];
  });
}

/**
 * The fields of a form's `requestedSchema`, in order. One of a type not known here, or a choice with nothing to choose, is a
 * text box: Copilot CLI takes text for any field.
 */
function formFields(schema: unknown): FormField[] {
  return Object.entries(obj(obj(schema)?.properties) ?? {}).map(([name, raw]) => {
    const f = obj(raw);
    const list = f?.type === 'array';
    const options = fieldOptions(list ? obj(f?.items) : f);
    const kind = options.length ? (list ? 'choices' : 'choice') : f?.type === 'boolean' ? 'yesno' : f?.type === 'number' || f?.type === 'integer' ? 'number' : 'text';
    return { name, label: text(f?.title) ?? name, help: text(f?.description)?.trim(), kind, options, preset: f?.default };
  });
}

const YES_NO = ['Yes', 'No'];

/** What of a field is picked and typed when its card is first shown: its default, as in Copilot CLI's terminal. */
function presetOf(f: FormField): AskQuestion['preset'] {
  if (f.kind === 'yesno') {
    return typeof f.preset === 'boolean' ? { options: [f.preset ? 0 : 1] } : undefined;
  }
  const values = (f.kind === 'choices' && Array.isArray(f.preset) ? f.preset : [f.preset]).flatMap((v) => (typeof v === 'string' || typeof v === 'number' ? [String(v)] : []));
  const at = (v: string) => f.options.findIndex((o) => o.value === v);
  const options = [...new Set(values.map(at).filter((i) => i >= 0))];
  const own = values.find((v) => v.trim() && at(v) < 0)?.trim();
  const other = own !== undefined && own.length <= MAX_ANSWER_CHARS ? own : undefined;
  return options.length || other !== undefined ? { options, ...(other !== undefined ? { other } : {}) } : undefined;
}

/** A form as a card shows it: what it says above its questions, and the questions, one per field. */
export interface CopilotForm {
  message?: string;
  questions: AskQuestion[];
}

/** An `elicitation.requested`'s form. Its questions are empty when it has no fields. */
export function copilotForm(data: unknown): CopilotForm {
  const questions = formFields(obj(data)?.requestedSchema).map((f, i): AskQuestion => {
    const preset = presetOf(f);
    return {
      // By place, as two fields can have the same title, and a field any name.
      id: `q${i}`,
      question: f.label.trim(),
      options: f.kind === 'yesno' ? YES_NO.map((label) => ({ label })) : f.options.map(({ label }) => ({ label })),
      multiSelect: f.kind === 'choices',
      ...(f.help ? { help: f.help } : {}),
      ...(f.kind === 'yesno' ? { text: 'none' as const } : f.options.length ? {} : { text: 'only' as const }),
      ...(preset ? { preset } : {}),
    };
  });
  const message = text(obj(data)?.message)?.trim();
  return { ...(message ? { message } : {}), questions };
}

/** What a card's answers come to: the form's `content`, and what the card then shows. */
export interface FormReply {
  content: Record<string, string | number | boolean | string[]>;
  answers: Record<string, string>;
  skipped: string[];
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;

/** Text typed for a number field: a number when it is one, else the text, which Copilot CLI takes too. */
function numberOf(typed: string): number | string {
  const n = Number(typed);
  return NUMBER.test(typed) && Math.abs(n) <= Number.MAX_SAFE_INTEGER ? n : typed;
}

/**
 * The reply to the form `data` for the page's picks (askPick), one per question in order. A skipped question's field is left
 * out, which Copilot CLI takes, whatever its form called required. Undefined when a question is neither answered nor
 * skipped, and when all are skipped: that is a cancelled form.
 */
export function formReply(data: unknown, picks: unknown): FormReply | undefined {
  const fields = formFields(obj(data)?.requestedSchema);
  const { questions } = copilotForm(data);
  if (!Array.isArray(picks) || picks.length !== questions.length) {
    return undefined;
  }
  const content: [string, FormReply['content'][string]][] = [];
  const answers: Record<string, string> = {};
  const skipped: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const [q, f] = [questions[i], fields[i]];
    const pick = askPick(q, picks[i]);
    if (!pick) {
      return undefined;
    }
    if (pick.skipped) {
      skipped.push(askId(q));
      continue;
    }
    answers[askId(q)] = [...pick.options.map((n) => q.options[n].label), ...(pick.other ? [pick.other] : [])].join(', ');
    const values = [...pick.options.map((n) => f.options[n]?.value), ...(pick.other ? [pick.other] : [])];
    content.push([f.name, f.kind === 'yesno' ? pick.options[0] === 0 : f.kind === 'choices' ? values : f.kind === 'number' ? numberOf(pick.other) : values[0]]);
  }
  // fromEntries: a field may be called `__proto__`.
  return content.length ? { content: Object.fromEntries(content), answers, skipped } : undefined;
}

// ---------- the session log ----------

/**
 * The questions of a logged `ask_user` call, from its arguments: a form's fields, or the one question of the simple version
 * (`{ question, choices }`), which other clients and older versions use. Undefined when it has neither.
 */
export function loggedCopilotAsk(input: unknown): LoggedAsk | undefined {
  const args = obj(input);
  const simple = text(args?.question);
  if (simple) {
    return { by: 'Copilot', questions: [{ question: simple }] };
  }
  const message = text(args?.message)?.trim();
  const questions = formFields(args?.requestedSchema).map((f) => ({ question: f.label.trim() }));
  if (questions.length) {
    return { by: 'Copilot', questions, ...(message ? { message } : {}) };
  }
  return message ? { by: 'Copilot', questions: [{ question: message }] } : undefined;
}

/** How a result starts that has answers, `selected` being the simple version's for one of its choices. */
const ANSWERED = /^User (?:responded|selected):[ \n]?/;
/** The results that say there is no answer: cancelled, skipped, nobody there, a client that could not ask. */
const NOT_ANSWERED = /^(?:The )?user (?:cancell?ed|skipped|declined|dismissed|is not available|was unable)\b/i;
const NO_VALUES = 'User accepted but provided no values.';
const MAX_TOLD = 400;
const MAX_RESPONSE = 4000;
const cap = (s: string, max: number) => (s.length > max ? `${s.slice(0, max).trimEnd()}…` : s);

/**
 * Fills in how a logged `ask_user` call ended. A form's answers are the `<title>: <value>` lines of its result's
 * `detailedContent`, an answer running to the next field's line, so one with line breaks is cut where a line of it starts
 * as a field's does. An answer that can't be taken apart shows whole.
 */
export function answerCopilotAsk(ask: LoggedAsk, input: unknown, result: unknown, isError: boolean, errorText = ''): void {
  const r = obj(result);
  const content = typeof result === 'string' ? result : (text(r?.content) ?? '');
  const full = (text(r?.detailedContent) ?? content) || errorText;
  if (isError || NOT_ANSWERED.test(full.trimStart())) {
    ask.outcome = 'skipped';
    ask.told = cap(full.trim(), MAX_TOLD) || undefined;
    return;
  }
  if (full.trim() === NO_VALUES) {
    ask.outcome = 'unanswered';
    ask.questions.forEach((q) => (q.unanswered = 'skipped'));
    return;
  }
  ask.outcome = 'answered';
  const body = full.replace(ANSWERED, '');
  const fields = formFields(obj(input)?.requestedSchema);
  if (!fields.length && body !== full) {
    ask.questions[0].answer = body;
    return;
  }
  const answers = body === full ? undefined : answersByLine(body, fields);
  if (!answers) {
    ask.response = cap(body.trim(), MAX_RESPONSE) || undefined;
    return;
  }
  ask.questions.forEach((q, i) => {
    const a = answers.get(i);
    if (a === undefined) {
      q.unanswered = 'skipped';
    } else {
      q.answer = fields[i].kind === 'yesno' && (a === 'true' || a === 'false') ? YES_NO[a === 'true' ? 0 : 1] : a;
    }
  });
}

/** The answers in `body` by their field's place. Undefined when its first line is no field's. */
function answersByLine(body: string, fields: readonly FormField[]): Map<number, string> | undefined {
  const lines = new Map<number, string[]>();
  let open: string[] | undefined;
  for (const line of body.split('\n')) {
    // The longest title that fits, as one can start as another does; of two the same, the first not answered yet.
    const at = fields.reduce((best, f, i) => (!lines.has(i) && line.startsWith(`${f.label}: `) && (best < 0 || f.label.length > fields[best].label.length) ? i : best), -1);
    if (at >= 0) {
      open = [line.slice(fields[at].label.length + 2)];
      lines.set(at, open);
    } else if (!open) {
      return undefined;
    } else {
      open.push(line);
    }
  }
  return new Map([...lines].map(([i, l]) => [i, l.join('\n')]));
}
