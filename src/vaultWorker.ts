import * as path from 'path';

/**
 * Start a worker on a ready agent vault item (SA-438): the texts, the checks and the defaults, with no vscode import,
 * so the tests run them as they are. The flow that asks and starts is vaultWorkerStart.ts.
 */

/** The palette command, and what a row's or a panel's Start a Worker runs with the item's key. */
export const START_WORKER_COMMAND = 'claudeSessions.vault.startWorker';
/**
 * `{ "<PROJECT>": { "folder": "<repo>", "agent": "<role>", "worktree": false } }`: where a project's workers start, and as
 * whom. `worktree` is only ever `false`: its work is done in the folder itself, so its workers get none (SA-864, SA-865).
 */
export const WORKER_PROJECTS_SETTING = 'agentVault.projects';
/** 'chatHere' (a SessionsAI tab) or 'terminal'. */
export const START_WORKER_IN_SETTING = 'agentVault.startWorkerIn';
/** On: each worker starts in a git worktree of its own that SessionsAI makes, but for a project saved with `worktree` false; off: in the folder itself. */
export const WORKER_WORKTREE_SETTING = 'agentVault.workerWorktree';
/** Start a Worker asks first at or over these % of the 5-hour and weekly windows (SA-460); 0 never asks. */
export const WORKER_USAGE_WARN_FIVE_HOUR_SETTING = 'agentVault.workerUsageWarnFiveHour';
export const WORKER_USAGE_WARN_WEEKLY_SETTING = 'agentVault.workerUsageWarnWeekly';

/** How long after a start a second start on the same, still unassigned, item asks first. */
export const RECENT_START_MS = 15 * 60 * 1000;

/** The most a session name (`--name`) is cut to. */
const NAME_MAX = 60;

/** `text` as a Markdown code span, so no character of it is read as Markdown and the model gets it as it is. */
export function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${text}${fence}`;
}

/**
 * The worker's first message: claim this item, not the first ready one, and stop if it is taken. A worker with an agent
 * follows its role file, which says how work is done and where it stops (SA-865); one with none follows the vault's
 * PROTOCOL.md at `protocol`, its full path, or is told of no file when the vault has none (SA-530). With no role file to
 * say it, that one is told of a pull request where the repo works with them, unless the project's work is done `inFolder`.
 */
export function workerPrompt(key: string, summary: string, opts: { hasAgent: boolean; protocol?: string; inFolder?: boolean }): string {
  const end = 'through to in_review, then end with your final report.';
  const pr = opts.inFolder ? '' : ' If work in this repo goes through pull requests, open one and link it before in_review.';
  const follow = opts.hasAgent
    ? 'Follow your role file to where it says to stop, then end with your final report.'
    : !opts.protocol
      ? `Take it ${end}${pr}`
      : `Follow the agent vault's rules in ${codeSpan(opts.protocol)} ${end}${pr}`;
  return [
    `Work ${key}: ${JSON.stringify(summary)}.`,
    'Claim this item, not the first ready one.',
    'If it is already assigned to another agent when you check, stop without changing anything and report that.',
    'If your claim is refused, stop.',
    'Do not pick another item.',
    follow,
  ].join(' ');
}

/** The session's name: `<KEY> worker: <summary>`, cut to 60 characters. */
export function workerName(key: string, summary: string): string {
  const full = `${key} worker: ${summary.replace(/\s+/g, ' ').trim()}`;
  return full.length > NAME_MAX ? `${full.slice(0, NAME_MAX - 1).trimEnd()}…` : full;
}

/** What workerRefusal reads of an item: core's Item has these and more. */
export interface WorkerItem {
  key: string;
  type: string;
  status: string;
  assignee?: string;
  labels?: string[];
  cadence?: string;
  startDate?: string;
}

const STATUS_WORDS: Record<string, string> = {
  todo: 'To do',
  in_progress: 'In progress',
  in_review: 'In review',
  blocked: 'Blocked',
  done: 'Done',
  disregard: 'Disregarded',
};
const statusWord = (s: string) => STATUS_WORDS[s] ?? s.replace(/_/g, ' ');

/**
 * Why no worker may start on `key`, from the item as it is on disk now, or undefined when one may. `ready` is core's
 * own answer (AgentVaultHost.isReady); the other checks only say why, in the order a reader would look. `unmet` is the
 * item's unmet dependencies, each with its item's status, or none for a key that names nothing.
 */
export function workerRefusal(
  key: string,
  item: WorkerItem | undefined,
  ready: boolean,
  unmet: ReadonlyArray<{ key: string; status?: string }> = [],
  today = new Date().toISOString().slice(0, 10),
): string | undefined {
  if (!item) {
    return `The agent vault has no item ${key}.`;
  }
  if (item.assignee) {
    return `${key} is assigned to ${item.assignee}, so no worker was started.`;
  }
  if (item.status !== 'todo') {
    return `${key} is ${statusWord(item.status)}, not To do, so no worker was started.`;
  }
  if (item.type === 'epic' || (item.labels ?? []).includes('umbrella')) {
    return `${key} is ${item.type === 'epic' ? 'an epic' : 'an umbrella'}: it gathers other work, so no worker was started.`;
  }
  if (item.cadence && item.cadence !== 'none') {
    return `${key} repeats (${item.cadence}): recurring work is ticked off, not claimed, so no worker was started.`;
  }
  if (unmet.length) {
    const list = unmet.map((d) => `${d.key} (${d.status ? statusWord(d.status) : 'no such item'})`).join(', ');
    return `${key} is waiting on ${list}, so no worker was started.`;
  }
  if (item.startDate && item.startDate > today) {
    return `${key} starts on ${item.startDate}, so no worker was started yet.`;
  }
  if (!ready) {
    return `${key} is not ready by the vault's rules (it may have open children), so no worker was started.`;
  }
  return undefined;
}

/** A project's entry in the projects setting: its folder and agent, each only when it is a non-empty string, and `worktree` only when it is false. */
export function projectEntry(setting: unknown, project: string): { folder?: string; agent?: string; worktree?: false } {
  const all = setting && typeof setting === 'object' && !Array.isArray(setting) ? (setting as Record<string, unknown>) : {};
  const e = all[project];
  if (!e || typeof e !== 'object' || Array.isArray(e)) {
    return {};
  }
  const { folder, agent, worktree } = e as Record<string, unknown>;
  return {
    ...(typeof folder === 'string' && folder.trim() ? { folder: folder.trim() } : {}),
    ...(typeof agent === 'string' && agent.trim() ? { agent: agent.trim() } : {}),
    ...(worktree === false ? { worktree } : {}),
  };
}

/** The projects setting with `project`'s entry set to `entry`, every other entry kept as it was. */
export function withProjectEntry(setting: unknown, project: string, entry: { folder: string; agent?: string; worktree?: false }): Record<string, unknown> {
  const all = setting && typeof setting === 'object' && !Array.isArray(setting) ? { ...(setting as Record<string, unknown>) } : {};
  all[project] = { folder: entry.folder, ...(entry.agent ? { agent: entry.agent } : {}), ...(entry.worktree === false ? { worktree: false } : {}) };
  return all;
}

/**
 * The agent the picker starts on: the setting's when the folder has it, else the one agent whose name ends in
 * "worker" when there is exactly one, else none (Default, no agent).
 */
export function defaultAgent(names: readonly string[], settingAgent?: string): string | undefined {
  if (settingAgent && names.includes(settingAgent)) {
    return settingAgent;
  }
  const workers = names.filter((n) => /worker$/i.test(n));
  return workers.length === 1 ? workers[0] : undefined;
}

/**
 * A session folder as the repo it belongs to: a path inside `<repo>/.claude/worktrees/<name>` (a worker's worktree)
 * is `<repo>`; any other path is itself.
 */
export function mainCheckoutOf(folder: string): string {
  const parts = path.resolve(folder).split(/[\\/]/);
  for (let i = parts.length - 2; i >= 1; i--) {
    if (parts[i - 1] === '.claude' && parts[i] === 'worktrees' && i + 1 < parts.length) {
      return parts.slice(0, i - 1).join(path.sep) || path.sep;
    }
  }
  return path.resolve(folder);
}

/**
 * The main checkout of the repo `folder` is in, from what `git rev-parse --path-format=absolute --git-common-dir
 * --show-toplevel` said there. A normal repo's common dir is `<main checkout>/.git`, in a worktree of it too; for any
 * other, a submodule's say, the top level it is.
 */
export function mainCheckoutFrom(out: string, folder: string): string {
  const [common, top] = out.split(/\r?\n/).map((l) => l.trim());
  return path.resolve((common && path.basename(common) === '.git' ? path.dirname(common) : top) || folder);
}

/** The folder name of a worker's worktree: `worker-<key, lower case>-<hex>`. */
export function worktreeName(key: string, hex: string): string {
  return `worker-${key.toLowerCase().replace(/[^a-z0-9-]/g, '')}-${hex.replace(/[^0-9a-f]/gi, '').toLowerCase()}`;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * `.claude/settings.json` and `.claude/settings.local.json` as one settings object, for `--settings` (which takes one):
 * lists are joined (hooks per event, permission rules), objects merged key by key, and for anything else the local
 * file's value wins, as in Claude Code's own merge. Undefined when neither file has anything. The keys come from files, so
 * none is assigned: a `__proto__` stays a key like any other, and sets no prototype.
 */
export function mergeSettings(shared: unknown, local: unknown): Json | undefined {
  const merge = (a: unknown, b: unknown): unknown => {
    if (Array.isArray(a) && Array.isArray(b)) {
      return [...a, ...b];
    }
    if (isObject(a) && isObject(b)) {
      const out = new Map(Object.entries(a));
      for (const [k, v] of Object.entries(b)) {
        out.set(k, out.has(k) ? merge(out.get(k), v) : v);
      }
      return Object.fromEntries(out);
    }
    return b === undefined ? a : b;
  };
  const a = isObject(shared) ? shared : undefined;
  const b = isObject(local) ? local : undefined;
  const out = a && b ? (merge(a, b) as Json) : (a ?? b);
  return out && Object.keys(out).length ? out : undefined;
}

/** A command with an absolute path in it: a drive (`C:\`, `C:/`), a UNC or root path, or `~/`. */
const ABSOLUTE = /(^|[\s"'=])([A-Za-z]:[\\/]|\\\\|\/|~\/)/;

/**
 * The hook commands in `settings` that name no absolute path, such as `node .claude/hooks/x.js`: they run against
 * the worker's worktree, where such a path may not exist.
 */
export function relativeHookCommands(settings: Json | undefined): string[] {
  const out: string[] = [];
  const hooks = isObject(settings?.hooks) ? (settings!.hooks as Json) : {};
  for (const groups of Object.values(hooks)) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of isObject(g) && Array.isArray(g.hooks) ? g.hooks : []) {
        if (isObject(h) && typeof h.command === 'string' && !ABSOLUTE.test(h.command)) {
          out.push(h.command);
        }
      }
    }
  }
  return out;
}

/** Minutes since a start on the item `id` that is still recent, or undefined. */
export function recentStart(starts: ReadonlyMap<string, number>, id: string, now: number, windowMs = RECENT_START_MS): number | undefined {
  const at = starts.get(id);
  return at !== undefined && now - at >= 0 && now - at < windowMs ? Math.floor((now - at) / 60_000) : undefined;
}
