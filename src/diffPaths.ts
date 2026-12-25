// Which files a unified diff names. Copilot CLI's write requests carry one (copilotRuntime.ts, `writeTargets`), and it is
// the only word on a second file, or on where a moved file comes from, when the request leaves `fileEdits` out (SA-390).
// No VS Code imports here, so it can be unit-tested with plain Node.

export interface DiffPaths {
  /** Every path the headers name, as they spell it: without `a/` and `b/`, and without /dev/null. */
  paths: string[];
  /** Every line was understood and every hunk belongs to a named file, so `paths` is all of them. */
  complete: boolean;
  /** A line that may name a file could not be read. */
  unread: boolean;
}

/** Header lines that name no file. Copilot CLI 1.0.123's own diffs say `create file mode` where git says `new file mode`. */
const NAMELESS = /^(?:index |(?:old|new|new file|create file|delete file|deleted file) mode |similarity index |dissimilarity index |=+$|\\ |\s*$)/;
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const NAMED = /^(?:rename from|rename to|copy from|copy to|Index:) (.*)$/;
const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** A path as git quotes it (`"a/caf\303\251.txt"`, its bytes in octal), unquoted; undefined when it is not one. */
function unquote(text: string): string | undefined {
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(text);
  if (!m) {
    return undefined;
  }
  const parts: Buffer[] = [];
  for (const [, octal, escape, plain] of m[1].matchAll(/\\([0-3][0-7]{2})|\\(.)|([^\\]+)/g)) {
    const code = octal !== undefined ? parseInt(octal, 8) : escape !== undefined ? ESCAPES[escape] : undefined;
    if (plain === undefined && code === undefined) {
      return undefined;
    }
    parts.push(plain !== undefined ? Buffer.from(plain, 'utf8') : Buffer.from([code!]));
  }
  return Buffer.concat(parts).toString('utf8');
}

/**
 * The files `diff` names in its headers: `diff --git`, `---` and `+++`, `rename from` and `rename to`, `copy from` and
 * `copy to`, `Index:`. Hunks are skipped by their line counts, so a changed line that looks like a header is not read as
 * one. `absolute`: the paths are POSIX ones from the root, whose first slash may be lost behind `a/`.
 */
export function diffPaths(diff: string, absolute = false): DiffPaths {
  const paths = new Set<string>();
  let complete = true;
  let unread = false;
  /** A header has named the file the lines are about. */
  let named = false;
  /** Its `diff --git` line without those words, read once the lines after it have named what they can. */
  let git: string | undefined;
  // Lines of the hunk still to come, before and after the change.
  let before = 0;
  let after = 0;

  /** The path a header gives, null for /dev/null, undefined when it cannot be read. */
  const read = (raw: string, prefix = ''): string | null | undefined => {
    // A date may follow the path after a tab.
    const text = raw.replace(/\t(?:\d{4}-\d\d-\d\d[^\t]*)?$/, '');
    const name = text.startsWith('"') ? unquote(text) : text.includes('\t') ? undefined : text;
    if (name === undefined || !name.trim()) {
      return undefined;
    }
    if (name === '/dev/null' || (prefix && name === `${prefix}dev/null`)) {
      return null;
    }
    const bare = prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
    return !bare ? undefined : absolute && !/^(?:[A-Za-z]:|[\\/])/.test(bare) ? `/${bare}` : bare;
  };
  const add = (path: string | null | undefined) => {
    if (path === undefined) {
      unread = true;
    } else if (path !== null) {
      paths.add(path);
    }
  };
  /** Both paths of a `diff --git` line. Nothing marks where the first ends when they hold spaces, so each way is tried. */
  const addPair = (rest: string) => {
    const ways: [string | null, string | null][] = [];
    const unprefixed: typeof ways = [];
    for (let at = rest.indexOf(' '); at !== -1; at = rest.indexOf(' ', at + 1)) {
      const one = read(rest.slice(0, at), 'a/');
      const two = read(rest.slice(at + 1), 'b/');
      if (one !== undefined && two !== undefined) {
        (/^"?a\//.test(rest) && /^"?b\//.test(rest.slice(at + 1)) ? ways : unprefixed).push([one, two]);
      }
    }
    const all = ways.length ? ways : unprefixed;
    const known = (p: string | null) => p === null || paths.has(p);
    const pair = all.length === 1 ? all[0] : (all.find(([one, two]) => known(one) && known(two)) ?? all.find(([one, two]) => one === two));
    add(pair?.[0]);
    add(pair?.[1]);
  };
  const endFile = () => {
    if (git !== undefined) {
      addPair(git);
    }
    git = undefined;
  };

  for (const raw of diff.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (before > 0 || after > 0) {
      if (line.startsWith('\\')) {
        continue;
      }
      if (line === '' || line.startsWith(' ')) {
        before--;
        after--;
        continue;
      }
      if (line.startsWith('-') && before > 0) {
        before--;
        continue;
      }
      if (line.startsWith('+') && after > 0) {
        after--;
        continue;
      }
      // The hunk is shorter than it said: from here on, lines are read as headers again.
      complete = false;
      before = after = 0;
    }
    const hunk = HUNK.exec(line);
    const side = /^(---|\+\+\+) (.*)$/.exec(line);
    const other = NAMED.exec(line);
    if (hunk) {
      complete &&= named;
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
    } else if (line.startsWith('diff --git ')) {
      endFile();
      git = line.slice('diff --git '.length);
      named = true;
    } else if (side || other) {
      named = true;
      add(side ? read(side[2], side[1] === '---' ? 'a/' : 'b/') : read(other![1]));
    } else if (/^[-+ ]/.test(line) && line.trim()) {
      // A changed line in no hunk names no file, but whose it is nobody says.
      complete = false;
    } else if (!NAMELESS.test(line) && !(named && /^Binary files .* differ$/.test(line))) {
      unread = true;
    }
  }
  endFile();
  return { paths: [...paths], complete: complete && !unread && before <= 0 && after <= 0 && paths.size > 0, unread };
}
