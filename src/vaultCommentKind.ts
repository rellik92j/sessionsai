/**
 * What an agent's comment on a vault item is, by its first line, for the sentence the item panel opens it with (SA-664):
 * "reviewer asked for changes". Agents write these lines by their protocol, not by a format, so each rule takes only a
 * line that says it outright. Everything else has no kind and is shown as "commented", since a wrong sentence misleads.
 * No vscode import, so the tests run it as it is.
 */
export type CommentKind = 'handoff' | 'plan' | 'approved' | 'changes' | 'ready' | 'plan-changes' | 'plan-ready' | 'said' | 'released';

/** A review's own words, up to its colon: "Review", "REVIEW", "Review 2", "Review of the fix round". */
const REVIEW = /^review\b([^:.]{0,60}):\s*(.*)$/i;
/** What was reviewed is the plan itself: "of the plan", "2 of the PLAN for SA-12". "Of the plan panel" is something else. */
const OF_THE_PLAN =
  /^(?:,?(?: round)? \d+)? of (?:(?:the|this) )?(?:(?:new|revised|updated) )?plan(?: (?:for|of|on) [A-Z][A-Z0-9]+-\d+)?(?:,? round \d+)?\s*(?:\([^()]*\))?\s*$/i;
/** A review that is still to come. */
const TO_COME = /\b(?:asked|awaiting|due|needed|not|pending|requested|waiting|wanted)\b|\?/i;
/** After the verdict comes the end of the line, a mark, or what was reviewed. */
const CHANGES = /^(?:not ready|changes needed)(?=$|[\s.,:;(])/i;
const READY = /^(?:ready(?: for (?:the )?(?:user's )?merge(?: decision)?)?|approve(?: for PR #\d+)?)(?=$|\s*[.,:;(]|\s+at\s)/i;
/** A question, or a "no" that answers one: "approved? Not yet", "approved: no". */
const DENIED = /\?|[:,;(\u2013\u2014-]\s*(?:no|none)\s*(?:$|[.,:;)])/i;
/** A condition in the sentence: what it says does not hold as it stands. */
const CONDITION =
  /\b(?:not|cannot|but|except|apart from|once|until|unless|if|when|after|before|pending|awaiting|waiting|subject to|provided|providing|assuming|depending|on condition|as long as|as soon as)\b|n['\u2019]t\b|\bwith\b.*(?<!\bthe )\bfirst\b/i;
/** The user has said nothing: "has not answered yet". */
const NO_ANSWER = /\b(?:no|not|never|yet|still|pending|awaiting|waiting)\b|n['\u2019]t\b|\?/i;

/** Up to the end of the first sentence; a dot inside a version or a file name does not end it. */
const sentence = (text: string) => text.split(/\.(?:\s|$)/, 1)[0];
/** The first sentence says it with no condition and no question. */
const outright = (text: string) => !DENIED.test(sentence(text)) && !CONDITION.test(sentence(text));

/** `handoff` is the vault's own rule (rules.cjs `isHandoff`), which outranks the rest. */
export function commentKind(body: string, author: string, handoff: boolean): CommentKind | undefined {
  if (handoff) {
    return 'handoff';
  }
  // A first line that is a heading or bold says the same as a plain one.
  const line = body.trim().split(/\r?\n/, 1)[0].replace(/^#{1,6}\s+/, '').replace(/\*\*/g, '').trim();
  if (/^PLAN:? approved\b/.test(line)) {
    return outright(line) ? 'approved' : undefined;
  }
  // "PLAN" alone, or with a note in brackets. "PLAN read, not approved" is about a plan, and isn't one.
  if (/^PLAN:?(?:$|\s*\()/.test(line)) {
    return 'plan';
  }
  const review = REVIEW.exec(line);
  if (review) {
    const [, about, verdict] = review;
    if (TO_COME.test(about)) {
      return undefined;
    }
    const plan = OF_THE_PLAN.test(about);
    if (CHANGES.test(verdict)) {
      return DENIED.test(sentence(verdict)) ? undefined : plan ? 'plan-changes' : 'changes';
    }
    return READY.test(verdict) && outright(verdict) ? (plan ? 'plan-ready' : 'ready') : undefined;
  }
  const said = /^User, in chat\b(?:[\s,(]*\d{4}-\d\d-\d\d)?[\s,()]*(.*)$/.exec(line);
  if (said) {
    // The user's own words, after a colon or in quotes, can say anything, and so can the question they answer. So with
    // words to show, only the start of the line can say there is no answer.
    const words = /[:"\u201c]/.test(sentence(line));
    const start = /^(?:\S+\s+){0,2}\S*/.exec(said[1].split(/[:"\u201c]/, 1)[0])?.[0] ?? '';
    return NO_ANSWER.test(words ? start : sentence(line)) ? undefined : 'said';
  }
  // Others note a release they did not make.
  if (/^Released in v?\d/.test(line) && /^release-manager(?:@|$)/.test(author)) {
    return outright(line) ? 'released' : undefined;
  }
  return undefined;
}
