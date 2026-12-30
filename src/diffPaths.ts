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

/**
 * Header lines that name no file. Copilot CLI 1.0.123's own diffs say `create file mode` where git says `new file mode`,
 * and have the line `copilot:whole-file-v1` above a new file's hunk.
 */
const NAMELESS = /^(?:index |(?:old|new|new file|create file|delete file|deleted file) mode |similarity index |dissimilarity index |copilot:whole-file-v1$|=+$|\\ |\s*$)/;
/** The most places a line that names two files is split at to tell them apart. */
const MAX_SPLITS = 1000;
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
 * `copy to`, `Index:`, `Binary files … and … differ`. Hunks are skipped by their line counts, so a changed line that
 * looks like a header is not read as one. A path from a POSIX root may have lost its first slash behind `a/`: placePaths
 * says which file each one is.
 */
export function diffPaths(diff: string): DiffPaths {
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
    return bare || undefined;
  };
  const add = (path: string | null | undefined) => {
    if (path === undefined) {
      unread = true;
    } else if (path !== null) {
      paths.add(path);
    }
  };
  /**
   * Both paths of a line that names two, with `between` between them. Nothing marks where the first ends when they hold
   * `between` themselves, so each way is tried.
   */
  const addPair = (rest: string, between: string) => {
    const ways: [string | null, string | null][] = [];
    const unprefixed: typeof ways = [];
    const prefixed = (name: string, prefix: string) => name === '/dev/null' || name.startsWith(prefix) || name.startsWith(`"${prefix}`);
    let tried = 0;
    for (let at = rest.indexOf(between); at !== -1; at = rest.indexOf(between, at + 1)) {
      if (++tried > MAX_SPLITS) {
        unread = true;
        return;
      }
      const first = rest.slice(0, at);
      const second = rest.slice(at + between.length);
      const one = read(first, 'a/');
      const two = read(second, 'b/');
      if (one !== undefined && two !== undefined) {
        (prefixed(first, 'a/') && prefixed(second, 'b/') ? ways : unprefixed).push([one, two]);
      }
    }
    const all = ways.length ? ways : unprefixed;
    // One line may keep a root path's first slash where another drops it.
    const known = (p: string | null) => p === null || paths.has(p) || paths.has(p.startsWith('/') ? p.slice(1) : `/${p}`);
    const pair = all.length === 1 ? all[0] : (all.find(([one, two]) => known(one) && known(two)) ?? all.find(([one, two]) => one === two));
    add(pair?.[0]);
    add(pair?.[1]);
  };
  const endFile = () => {
    if (git !== undefined) {
      addPair(git, ' ');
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
    const binary = /^Binary files (.*) differ$/.exec(line);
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
    } else if (binary) {
      named = true;
      addPair(binary[1], ' and ');
    } else if (/^[-+ ]/.test(line) && line.trim()) {
      // A changed line in no hunk names no file, but whose it is nobody says.
      complete = false;
    } else if (!NAMELESS.test(line)) {
      unread = true;
    }
  }
  endFile();
  return { paths: [...paths], complete: complete && !unread && before <= 0 && after <= 0 && paths.size > 0, unread };
}

const DRIVE = /^[A-Za-z]:/;
/** A file on a network share, or in WSL as Windows spells it: `\\server\share\file`, with slashes of either kind. */
const SHARED = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]+[^\\/]/;
/** The part of a WSL path, with forward slashes, whose case doesn't count. Under it, Linux tells `A` from `a`. */
const WSL = /^\/\/wsl(?:\$|\.localhost)(?:\/[^/]*)?/i;

/**
 * Two slashes that no server's name follows, with forward slashes: a third one, or `\\?\` or `\\.\` before anything but
 * a drive. Such a path may well end up in WSL (`\\?\UNC\wsl$\…`), so its case counts.
 */
const NO_SERVER = /^\/\/(?:\/|[?.]\/(?![a-z]:))/i;

const slashed = (p: string) => p.replace(/\\/g, '/');

/**
 * One spelling per file, to compare paths by: a Windows path's slashes and case don't count, but for the case of a file
 * in WSL, whose `/mnt/c` is no exception. `\\wsl$` and `\\wsl.localhost` stay two spellings. A path that starts with `//`
 * is a network one on Windows only.
 */
export function pathKey(p: string, posix = process.platform !== 'win32'): string {
  if (!DRIVE.test(p) && !p.startsWith('\\\\') && (posix || !/^[\\/]{2}/.test(p))) {
    return p;
  }
  const key = slashed(p);
  const wsl = NO_SERVER.test(key) ? '' : (WSL.exec(key)?.[0] ?? key);
  return wsl.toLowerCase() + key.slice(wsl.length);
}

/**
 * placePaths for Windows. A network path may have lost one or both of its first slashes behind `a/`, so where the diff
 * spells a known path like that, every name with as few slashes gets them back. A name with no slash first is relative
 * to the session's folder only in a diff that spells a known path so, and that of a file on a drive: beside a network
 * path, or whole ones, it may be a network path itself. So may one with a single slash. Then `placed` is false.
 */
function placeOnWindows(names: string[], known: string[]): { paths: string[]; placed: boolean } {
  const key = (p: string) => pathKey(p, false);
  const keys = new Set(known.map(key));
  const isWhole = (p: string) => DRIVE.test(p) || SHARED.test(p);
  const slashes = (p: string) => /^[\\/]*/.exec(p)![0].length;
  const restored = (n: string) => {
    const full = `//${n.replace(/^[\\/]/, '')}`;
    return slashes(n) < 2 && SHARED.test(full) ? full : undefined;
  };
  const isLost = (n: string) => {
    const full = isWhole(n) ? undefined : restored(n);
    return full !== undefined && keys.has(key(full));
  };
  const lost = new Set(names.filter(isLost).map(slashes));

  // The known file each relative name ends. Two names a known path ends with are two files, so only the longest is it.
  const files = new Map<string, string>();
  const bare = names.filter((n) => !isWhole(n) && !slashes(n));
  for (const file of known) {
    const whole = isWhole(file);
    const fold = (p: string) => (whole && !WSL.test(slashed(file)) && !NO_SERVER.test(slashed(file)) ? slashed(p).toLowerCase() : slashed(p));
    const given = new Set(names.map(fold));
    let end: string | undefined = whole ? fold(file) : fold(file).replace(/^\.\//, '');
    while (end !== undefined && !given.has(end)) {
      end = whole && end.includes('/') ? end.slice(end.indexOf('/') + 1) : undefined;
    }
    bare.filter((n) => fold(n) === end && !files.has(n)).forEach((n) => files.set(n, file));
  }

  const spelledWhole = lost.size > 0 || names.some((n) => isWhole(n) && keys.has(key(n)));
  const relative = files.size > 0 && !spelledWhole && !known.some((p) => SHARED.test(p));
  let placed = true;
  const paths = names.map((n) => {
    if (isWhole(n)) {
      return n;
    }
    const full = lost.has(slashes(n)) ? restored(n) : undefined;
    const file = full ?? files.get(n);
    placed &&= file !== undefined || (relative && !slashes(n));
    return file ?? n;
  });
  return { paths, placed };
}

/**
 * The files that `names`, the paths of a diff's headers, stand for in a write that names `known` itself, `fileName`
 * first. Copilot CLI's own diffs give each whole path, with a POSIX one's first slash lost behind `a/`; other diffs
 * may give paths from the session's folder. So a diff that spells a known path whole but for that slash spells them all
 * so. Otherwise a name that a known path ends with is that file. What is left may as well be from the root as relative to
 * the folder: then `placed` is false, and it stays as spelled. Windows paths have rules of their own (placeOnWindows).
 */
export function placePaths(names: string[], known: string[], posix = process.platform !== 'win32'): { paths: string[]; placed: boolean } {
  if (known.some((p) => DRIVE.test(p) || p.startsWith('\\\\')) || (!posix && !/^\/(?!\/)/.test(known[0] ?? ''))) {
    return placeOnWindows(names, known);
  }
  const keys = new Set(known);
  const isWhole = (p: string) => p.startsWith('/');
  const slashLost = names.some((n) => !isWhole(n) && keys.has(`/${n}`));
  const given = new Set(names);
  // Two names a known path ends with are two files, so only the longest is that one.
  const files = new Map<string, string>();
  for (const file of known) {
    let end: string | undefined = isWhole(file) ? file : file.replace(/^\.\//, '');
    while (end !== undefined && !given.has(end)) {
      end = isWhole(file) && end.includes('/') ? end.slice(end.indexOf('/') + 1) : undefined;
    }
    if (end !== undefined && !files.has(end)) {
      files.set(end, file);
    }
  }
  let placed = true;
  const paths = names.map((n) => {
    if (isWhole(n)) {
      return n;
    }
    if (slashLost) {
      return `/${n}`;
    }
    const file = files.get(n);
    placed &&= file !== undefined;
    return file ?? n;
  });
  return { paths, placed };
}
