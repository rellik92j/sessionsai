/**
 * What an agent's comment on a vault item is, by its first line, for the sentence the item panel opens it with (SA-664):
 * "reviewer asked for changes". Agents write these lines by their protocol, not by a format, so each rule takes only a
 * line that says it outright. Everything else has no kind and is shown as "commented", since a wrong sentence misleads.
 * No vscode import, so the tests run it as it is.
 */
export type CommentKind = 'handoff' | 'plan' | 'approved' | 'changes' | 'ready' | 'said' | 'released';

/** A review's own words, up to its colon: "Review", "REVIEW", "Review 2", "Review of the fix round". */
const REVIEW = /^review\b[^:.]{0,60}:\s*(.*)$/i;
/** After the verdict comes the end of the line, a mark, or what was reviewed. */
const CHANGES = /^(?:not ready|changes needed)(?=$|[\s.,:;(])/i;
const READY = /^(?:ready(?: for (?:the )?(?:user's )?merge(?: decision)?)?|approve(?: for PR #\d+)?)(?=$|\s*[.,:;(]|\s+at\s)/i;
/** A condition in the verdict's sentence: it is not ready as it stands. */
const CONDITION = /\b(?:not|but|except|apart from|once|until|unless|if|when|after|pending)\b/i;

/** `handoff` is the vault's own rule (rules.cjs `isHandoff`), which outranks the rest. */
export function commentKind(body: string, author: string, handoff: boolean): CommentKind | undefined {
  if (handoff) {
    return 'handoff';
  }
  // A first line that is a heading or bold says the same as a plain one.
  const line = body.trim().split(/\r?\n/, 1)[0].replace(/^#{1,6}\s+/, '').replace(/\*\*/g, '').trim();
  if (/^PLAN:? approved\b/.test(line)) {
    return 'approved';
  }
  // "PLAN" alone, or with a note in brackets. "PLAN read, not approved" is about a plan, and isn't one.
  if (/^PLAN:?(?:$|\s*\()/.test(line)) {
    return 'plan';
  }
  const verdict = REVIEW.exec(line)?.[1];
  if (verdict !== undefined) {
    if (CHANGES.test(verdict)) {
      return 'changes';
    }
    // Up to the end of the sentence; a dot inside a version or a file name does not end it.
    return READY.test(verdict) && !CONDITION.test(verdict.split(/\.(?:\s|$)/, 1)[0]) ? 'ready' : undefined;
  }
  if (/^User, in chat\b/.test(line)) {
    return 'said';
  }
  // Others note a release they did not make.
  if (/^Released in v?\d/.test(line) && /^release-manager(?:@|$)/.test(author)) {
    return 'released';
  }
  return undefined;
}
