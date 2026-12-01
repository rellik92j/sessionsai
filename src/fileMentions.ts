// The `@` menu in Chat here's message box (SA-124): the files and folders under a session's working folder, which
// Claude Code reads in when a message names one as `@path` (docs/dev/claude-stream-json.md section 19).
// No VS Code imports here, so it can be unit-tested with plain Node.

import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';

/** At most this many entries are offered: enough for any folder a person picks from by typing, small for the page. */
export const MAX_MENTION_ENTRIES = 5000;
/** How long git may take; past it the folder is walked instead. */
export const MENTION_GIT_MS = 2000;
/** How long the walk may take, its own budget (not what git left over), before it stops with what it has. */
export const MENTION_WALK_MS = 2000;
/** Folders the walk (no git) never goes into. */
const SKIPPED = new Set(['.git', 'node_modules']);

/** The menu's list: paths relative to the folder, with `/`, a folder's ending in `/`; shallow ones first. */
export interface MentionList {
  entries: string[];
  /** There was more than the cap (or the time) allowed, so some entries are not offered. */
  truncated: boolean;
}

export interface ListOptions {
  max?: number;
  gitMs?: number;
  walkMs?: number;
  /** Runs git; a test passes its own. Resolves with stdout, or null when git failed (not a repository, no git). */
  git?: (cwd: string, args: string[], timeoutMs: number) => Promise<string | null>;
}

const runGit = (cwd: string, args: string[], timeoutMs: number): Promise<string | null> =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) =>
      resolve(err ? null : stdout),
    );
  });

/** Depth first (top-level entries lead), then by path ignoring case; a folder sorts as its path without the slash. */
function byDepthThenPath(a: string, b: string): number {
  const bare = (p: string) => p.replace(/\/$/, '');
  const depth = (p: string) => bare(p).split('/').length;
  const [x, y] = [bare(a).toLowerCase(), bare(b).toLowerCase()];
  return depth(a) - depth(b) || (x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0);
}

/**
 * The files `git ls-files` gives in `cwd` (tracked, plus untracked ones `.gitignore` does not exclude), with every
 * folder that holds one. Null when `cwd` is not in a git repository or git cannot be run.
 */
async function fromGit(cwd: string, git: NonNullable<ListOptions['git']>, timeoutMs: number): Promise<string[] | null> {
  const out = await git(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], timeoutMs);
  if (out === null) return null;
  const seen = new Set<string>();
  for (const file of out.split('\0')) {
    if (!file) continue;
    seen.add(file);
    for (let i = file.indexOf('/'); i > 0; i = file.indexOf('/', i + 1)) seen.add(`${file.slice(0, i)}/`);
  }
  return [...seen];
}

/** Walks `cwd` breadth first, skipping `.git` and `node_modules`, until `max` entries or the deadline. */
async function walk(cwd: string, max: number, deadline: number): Promise<MentionList> {
  const entries: string[] = [];
  const queue = [''];
  while (queue.length) {
    if (Date.now() > deadline) return { entries, truncated: true };
    const rel = queue.shift()!;
    let dirents;
    try {
      dirents = await fs.readdir(path.join(cwd, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const d of dirents) {
      if (d.isDirectory() && SKIPPED.has(d.name)) continue;
      if (entries.length >= max) return { entries, truncated: true };
      const p = rel + d.name;
      if (d.isDirectory()) {
        entries.push(`${p}/`);
        queue.push(`${p}/`);
      } else {
        entries.push(p);
      }
    }
  }
  return { entries, truncated: false };
}

/**
 * What the `@` menu offers for `cwd`: in a git repository, what `git ls-files` lists (so `.gitignore` is honoured) and
 * their folders; when git lists nothing or fails, a walk of the folder. At most `max` entries, shallowest first. A folder that does not exist
 * (or is not a folder) gives an empty list, never an error.
 */
export async function listMentionFiles(cwd: string, o: ListOptions = {}): Promise<MentionList> {
  const max = o.max ?? MAX_MENTION_ENTRIES;
  const stat = cwd ? await fs.stat(cwd).catch(() => undefined) : undefined;
  if (!stat?.isDirectory()) return { entries: [], truncated: false };
  const all = await fromGit(cwd, o.git ?? runGit, o.gitMs ?? MENTION_GIT_MS);
  // Git listing nothing (a folder that is itself ignored, say) or failing (not a repository, too slow) walks instead.
  if (all?.length) {
    all.sort(byDepthThenPath);
    return { entries: all.slice(0, max), truncated: all.length > max };
  }
  const walked = await walk(cwd, max, Date.now() + (o.walkMs ?? MENTION_WALK_MS));
  walked.entries.sort(byDepthThenPath);
  return walked;
}
