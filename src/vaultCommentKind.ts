/**
 * What an agent's comment on a vault item is, by its first line, for the sentence the item panel opens it with (SA-664):
 * "reviewer asked for changes". Agents write these lines by their protocol, not by a format, so each rule lists the forms
 * a line may have, up to an ending it knows. Every other line has no kind and is shown as "commented", since a wrong
 * sentence misleads. The forms are the ones agents' vaults use; add one here when a real one is missing.
 * No vscode import, so the tests run it as it is.
 */
export type CommentKind = 'handoff' | 'plan' | 'approved' | 'changes' | 'ready' | 'plan-changes' | 'plan-ready' | 'said' | 'released';

/** The changes themselves, after "with changes:", are not read. */
const APPROVED = /^PLAN:? approved(?:$|\.(?:\s|$)| with (?:changes|one change)(?:$|[.:]| \((?:the )?answers\b))/;
/** "PLAN" alone, or with a note in brackets. */
const PLAN = /^PLAN:?(?:$|\s*\()/;
/** Up to the colon: "Review", "REVIEW 2", "Review, round 2", "Review of the plan". Any other words may be a review to come. */
const REVIEW = /^review(?: \d+)?(?:, round \d+)?(?: of (?:the fix round|PR #\d+|((?:the|a) plan(?: for [A-Z][A-Z0-9]+-\d+)?)))?:\s*/i;
/** A review's verdict, after the colon. */
const CHANGES = /^(?:not ready(?: for merge)?|changes needed)(?:$|\.(?:\s|$)| \(|,? on PR #\d|, (?:for|a|one|two|three|needing)\b)/i;
const READY =
  /^(?:ready(?: for (?:merge|the user's merge decision))?|approve)(?:, (?:then|and) merged)?(?: for PR #\d+)?(?: at (?:head )?[0-9a-f]{7,40})?(?:$|\.(?:\s|$)|: PR #\d| \((?:recheck of )?PR #?\d)/i;
/** What the user said follows a colon or a quote mark, or is what they picked. */
const SAID =
  /^User, in chat(?:,? \(?\d{4}-\d\d-\d\d[^():"\u201c]*\)?)?(?:(?:, (?:asked|answer(?:ed|ing)|after|for|on)\b[^:"\u201c]*)?,? ?[:"\u201c]|, picked\b)/;
const RELEASED =
  /^Released in v?\d+(?:\.\d+)*(?: \((?:preview|PR #\d)[^)]*\))?(?:, PR #\d+(?: \([^)]*\))?)?(?:$|\.(?:\s|$)|: https?:|, the first\b)/;

/** `handoff` is the vault's own rule (rules.cjs `isHandoff`), which outranks the rest. */
export function commentKind(body: string, author: string, handoff: boolean): CommentKind | undefined {
  if (handoff) {
    return 'handoff';
  }
  // A first line that is a heading or bold says the same as a plain one.
  const line = body.trim().split(/\r?\n/, 1)[0].replace(/^#{1,6}\s+/, '').replace(/\*\*/g, '').trim();
  if (APPROVED.test(line)) {
    return 'approved';
  }
  if (PLAN.test(line)) {
    return 'plan';
  }
  const review = REVIEW.exec(line);
  if (review) {
    const [start, plan] = review;
    const verdict = line.slice(start.length);
    if (CHANGES.test(verdict)) {
      return plan ? 'plan-changes' : 'changes';
    }
    return READY.test(verdict) ? (plan ? 'plan-ready' : 'ready') : undefined;
  }
  if (SAID.test(line)) {
    return 'said';
  }
  // Others note a release they did not make.
  return RELEASED.test(line) && /^release-manager(?:@|$)/.test(author) ? 'released' : undefined;
}
