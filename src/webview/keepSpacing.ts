/**
 * Keeps a file's own blank lines when the vault's core writes a description back.
 *
 * Core puts one blank line between blocks, and most descriptions are not written that way: `Done when:` has its list on
 * the next line. This lines up the new text with the old and puts the old blank lines back wherever the lines around
 * them are unchanged. It compares lines and knows nothing of the grammar, so the caller has to check that core still
 * reads the result as the same document.
 */

/** A text as its lines with something on them, and the blank lines around those. */
export interface Lines {
  lines: string[];
  /** `gaps[i]` is the blank lines before `lines[i]`; the last one is after the last line. */
  gaps: string[][];
  /** The line number, from 1, of each of `lines`. */
  numbers: number[];
}

export function splitLines(text: string): Lines {
  const out: Lines = { lines: [], gaps: [], numbers: [] };
  let gap: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') {
      gap.push(line);
      return;
    }
    out.gaps.push(gap);
    out.lines.push(line);
    out.numbers.push(i + 1);
    gap = [];
  });
  out.gaps.push(gap);
  return out;
}

export function sameLines(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((line, i) => line === b[i]);
}

/** Above this many pairs of changed lines, a match is not worth its memory: they all count as new. */
const MAX_PAIRS = 10_000_000;

/** For each line of `to`, the line of `from` it is, or -1: a longest common subsequence. */
function matchLines(from: readonly string[], to: readonly string[]): number[] {
  const map = new Array<number>(to.length).fill(-1);
  let start = 0;
  while (start < from.length && start < to.length && from[start] === to[start]) {
    map[start] = start;
    start++;
  }
  let fromEnd = from.length;
  let toEnd = to.length;
  while (fromEnd > start && toEnd > start && from[fromEnd - 1] === to[toEnd - 1]) map[--toEnd] = --fromEnd;

  const rows = fromEnd - start;
  const width = toEnd - start + 1;
  if (rows * width > MAX_PAIRS) return map;
  // best[i * width + j]: the longest match of what is left from line i of `from` and line j of `to`.
  const best = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = width - 2; j >= 0; j--) {
      best[i * width + j] =
        from[start + i] === to[start + j]
          ? best[(i + 1) * width + j + 1] + 1
          : Math.max(best[(i + 1) * width + j], best[i * width + j + 1]);
    }
  }
  for (let i = 0, j = 0; i < rows && j < width - 1; ) {
    if (from[start + i] === to[start + j]) map[start + j++] = start + i++;
    else if (best[(i + 1) * width + j] >= best[i * width + j + 1]) i++;
    else j++;
  }
  return map;
}

/** Counts a run of changed lines as long as the run it replaced as those lines edited in place. */
function editedInPlace(map: readonly number[], count: number): number[] {
  const out = [...map];
  for (let j = 0; j < out.length; ) {
    if (out[j] >= 0) {
      j++;
      continue;
    }
    let end = j;
    while (end < out.length && out[end] < 0) end++;
    const from = j ? out[j - 1] + 1 : 0;
    const to = end < out.length ? out[end] : count;
    if (to - from === end - j) for (let k = j; k < end; k++) out[k] = from + k - j;
    j = end;
  }
  return out;
}

/**
 * `text` with the blank lines of `source`, best first. `normal` is what core writes for `source` with no edit, and has
 * the same lines but for blank ones.
 *
 * The first also uses the old blank lines beside a line that was edited, added or removed. That can go wrong: with a
 * paragraph added between `Done when:` and its list, no blank line after `Done when:` would make the two one paragraph.
 * The second leaves the blank lines beside a change as core wrote them.
 */
export function keepSpacing(source: string, normal: string, text: string): string[] {
  const own = splitLines(source);
  const before = splitLines(normal);
  const after = splitLines(text);
  const unchanged = matchLines(before.lines, after.lines);
  const edited = editedInPlace(unchanged, before.lines.length);
  const last = after.lines.length;

  /** The gap of `before` to use for gap j of `after`: the first of `from` that core wrote the same way. */
  const write = (from: (j: number) => number[]): string => {
    const out: string[] = [];
    for (let j = 0; j <= last; j++) {
      const i = from(j).find((g) => g >= 0 && sameLines(after.gaps[j], before.gaps[g]));
      // One at a time: a very long run of blank lines is more arguments than a call can take.
      for (const blank of i === undefined ? after.gaps[j] : own.gaps[i]) out.push(blank);
      if (j < last) out.push(after.lines[j]);
    }
    return out.join('\n');
  };
  /**
   * The gap after the line above gap j, and the one before the line below it. After the last line it is the end of the
   * text first: the gap after the line above can be one inside a list or a paragraph, which has no blank lines.
   */
  const around = (map: readonly number[], j: number): [number, number] => {
    const above = j === 0 ? 0 : map[j - 1] >= 0 ? map[j - 1] + 1 : -1;
    return j === last ? [before.lines.length, above] : [above, map[j]];
  };
  return [
    write((j) => around(edited, j)),
    write((j) => {
      const [first, second] = around(unchanged, j);
      return first === second ? [first] : [];
    }),
  ];
}
