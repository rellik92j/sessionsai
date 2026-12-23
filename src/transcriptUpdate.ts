/**
 * What an open transcript tab needs to redraw when its log grows. The page is rendered as one block per transcript
 * entry; a later read of the log yields new blocks, and only the ones that differ go to the page.
 *
 * Entries are not append-only: a tool call's result arrives in a later record and lands on the earlier entry, and a
 * prompt gets its cost chip once the turn ends. So a block is compared by its rendered HTML, not just counted.
 */
export interface BlockPatch {
  /** Blocks to replace (an index the page already has) or add (one it does not), in ascending index order. */
  blocks: { index: number; html: string }[];
  /** How many blocks the page should end up with; blocks at or past this index are removed. */
  length: number;
  /** How many of `blocks` are past the end of what was shown before: new entries rather than changed ones. */
  added: number;
}

/** The blocks that differ between what the page shows and what the log now renders to; undefined when none do. */
export function diffBlocks(prev: readonly string[], next: readonly string[]): BlockPatch | undefined {
  const blocks: BlockPatch['blocks'] = [];
  for (let i = 0; i < next.length; i++) {
    if (i >= prev.length || prev[i] !== next[i]) {
      blocks.push({ index: i, html: next[i] });
    }
  }
  if (!blocks.length && next.length === prev.length) {
    return undefined;
  }
  return { blocks, length: next.length, added: Math.max(0, next.length - prev.length) };
}

/**
 * Which of the entries a log read added (those from index `from` on) show what the chat's pending part already did, so
 * the page draws them without the entrance animation (SA-422). `before` and `after` are the pending pieces around the
 * read's forget(). The newest prompts are as many as bubbles went; a reply counts while the chat had one pending, or
 * when it follows a prompt whose bubble went. Another process's prompt, a subagent's reply and a peer's message were not
 * there.
 *
 * Known limit: entries are matched by role and order, not by text, so one read that holds two writers' messages can take
 * the wrong ones. While the chat has a reply pending, a terminal's reply in that read counts as the chat's; and a prompt
 * logged after the chat's own (a terminal's, or a message Copilot CLI wrote itself) is taken in its place, so the
 * chat's prompt gets the animation instead.
 */
export function tookLivePlace(
  entries: readonly { role: string; branch?: true }[],
  from: number,
  before: readonly { kind: string }[],
  after: readonly { kind: string }[],
): number[] {
  const kept = new Set(after);
  let prompts = before.filter((p) => p.kind === 'user' && !kept.has(p)).length;
  const pending = before.some((p) => p.kind !== 'user' && p.kind !== 'notice');
  const live: number[] = [];
  for (let i = entries.length - 1; i >= from; i--) {
    const e = entries[i];
    if (e.role === 'user' ? prompts-- > 0 : e.role === 'assistant' && !e.branch && (pending || prompts > 0)) {
      live.unshift(i);
    }
  }
  return live;
}

/** Size and modification time of a log, to tell a log that changed from one that did not without reading it. */
export function logSignature(stat: { size: number; mtimeMs: number } | undefined): string {
  return stat ? `${stat.size}:${stat.mtimeMs}` : '';
}
