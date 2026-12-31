import { execFile } from 'child_process';
import { existsSync } from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { e2eEnv } from './e2eEnv';
import { asAsked, programPath, runGit } from './programs';
import { vaultGitEnv } from './vaultGitEnv';
import { AgentVaultHost } from './vaultHost';
import { realFolder } from './vaultServer';
import { WORKER_WORKTREES_DIR, WorktreeRecords } from './workerWorktreeRecords';
import {
  freshStatuses,
  GH_TIMEOUT_MS,
  insideAny,
  isClosed,
  OFFER_WORKTREE_REMOVAL_SETTING,
  REMOVE_WORKER_WORKTREES_COMMAND,
  WORKER_WORKTREES_STATE,
  WorkerWorktreeCleaner,
} from './workerWorktrees';

/**
 * The VS Code side of removing the worktrees Start a Worker made (SA-459): where the records are, gh, what the
 * window has open in a folder, the toast on a vault change, the Remove Finished Worker Worktrees… command, and the
 * `worker-settings/` sweep. The rule itself is in workerWorktrees.ts.
 */

/** End-to-end tests only (docs/dev/e2e.md): a Node script that stands in for gh. Unset for every user. */
const GH_STAND_IN_ENV = 'SESSIONSAI_E2E_GH';

/** A session written to this recently in a folder counts as a worker still running there. */
const RECENT_SESSION_MS = 3600_000;
/** How long after a vault change the worktrees are looked at, so a burst of writes gives one look. */
const OFFER_DEBOUNCE_MS = 2_000;
/** The `worker-settings/` sweep: first a little after start, then this often. */
const SWEEP_FIRST_MS = 30_000;
const SWEEP_EVERY_MS = 30 * 60_000;

export interface WorkerWorktreesWiring {
  host: AgentVaultHost;
  records: WorktreeRecords;
  git(args: string[], cwd: string, timeoutMs?: number): Promise<string>;
  /** Folders of the open transcript tabs. */
  openFolders(): string[];
  /** Folder and last-written time of each loaded session. */
  sessions(): Array<{ folder?: string; lastTime: number }>;
  /** The worker-settings files' sweep. */
  sweep(): void;
  config(): vscode.WorkspaceConfiguration;
  log(line: string): void;
  record(event: Record<string, unknown>): void;
}

/**
 * git for the workers' worktrees, with no shell. Only `cwd` decides which repository it works on, never a variable VS Code
 * was started with (SA-788). `timeout` 0 is none, for a removal.
 */
export function workerGit(args: string[], cwd: string, timeout = 30_000): Promise<string> {
  return new Promise((resolve, reject) =>
    runGit(args, { cwd, timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: vaultGitEnv(process.env) }, (err, stdout, stderr) =>
      // git missing or not runnable (ENOENT, EACCES) is told apart from git refusing the folder (SA-438).
      err
        ? reject(Object.assign(new Error(String(stderr || err.message).trim()), typeof err.code === 'string' ? { notRun: true, code: err.code } : {}))
        : resolve(stdout),
    ),
  );
}

/** The GitHub CLI with `args`, with no shell; rejects when it can't be run, fails or takes too long. It finds its repository through git, so `cwd` decides that too. */
export function gh(args: string[], cwd: string): Promise<string> {
  const standIn = e2eEnv(GH_STAND_IN_ENV);
  const own = vaultGitEnv(process.env);
  const [exe, argv, env] = standIn ? [process.execPath, [standIn, ...args], { ...own, ELECTRON_RUN_AS_NODE: '1' }] : [programPath('gh'), args, own];
  return new Promise((resolve, reject) =>
    execFile(exe, argv, { cwd, env, timeout: GH_TIMEOUT_MS, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const timedOut = err.killed || err.signal === 'SIGTERM';
        reject(new Error(timedOut ? `gh did not answer within ${GH_TIMEOUT_MS / 1000} s` : String(stderr || asAsked(err, [exe, ...argv], ['gh', ...args]).message).trim()));
      } else {
        resolve(stdout);
      }
    }),
  );
}

/** Why `p` is in use in this window, or undefined. */
function inUse(p: string, w: WorkerWorktreesWiring): string | undefined {
  if (insideAny(p, w.openFolders())) {
    return 'a SessionsAI tab is open in it';
  }
  const terminalFolders = vscode.window.terminals
    .filter((t) => t.exitStatus === undefined)
    .map((t) => {
      const cwd = (t.creationOptions as vscode.TerminalOptions).cwd;
      return typeof cwd === 'string' ? cwd : cwd?.fsPath;
    })
    .filter((c): c is string => !!c);
  if (insideAny(p, terminalFolders)) {
    return 'a terminal is running in it';
  }
  if (insideAny(p, (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath))) {
    return 'it is open as a workspace folder';
  }
  const since = Date.now() - RECENT_SESSION_MS;
  if (insideAny(p, w.sessions().filter((s) => s.lastTime >= since && s.folder).map((s) => s.folder!))) {
    return 'a session in it was active within the last hour';
  }
  return undefined;
}

/** The records of the worktrees Start a Worker made. */
export const worktreeRecords = (context: vscode.ExtensionContext, log: (line: string) => void): WorktreeRecords =>
  new WorktreeRecords(
    context.globalStorageUri && path.join(context.globalStorageUri.fsPath, WORKER_WORKTREES_DIR),
    {
      get: () => context.globalState?.get<unknown>(WORKER_WORKTREES_STATE),
      update: (list) => Promise.resolve(context.globalState?.update(WORKER_WORKTREES_STATE, list)),
    },
    log,
  );

export function registerWorkerWorktrees(context: vscode.ExtensionContext, w: WorkerWorktreesWiring): WorkerWorktreeCleaner {
  const records = w.records.all;
  // Those an older version kept get their files now.
  records();
  const cleaner = new WorkerWorktreeCleaner({
    git: w.git,
    gh,
    exists: (p) => existsSync(p),
    vault: () => (w.host.state.kind === 'open' ? w.host.state.root : undefined),
    realFolder,
    itemStatus: async (key) => (await w.host.fresh(key)).item?.status,
    inUse: (p) => inUse(p, w),
    records,
    drop: (paths) => w.records.drop(paths),
    offerOn: () => w.config().get<boolean>(OFFER_WORKTREE_REMOVAL_SETTING, true) !== false,
    turnOfferOff: () => Promise.resolve(w.config().update(OFFER_WORKTREE_REMOVAL_SETTING, false, vscode.ConfigurationTarget.Global)),
    toast: (message, actions) => Promise.resolve(vscode.window.showInformationMessage(message, ...actions)),
    pickMany: async (rows, title) => {
      const picked = await vscode.window.showQuickPick(rows, { title, canPickMany: true, placeHolder: 'The worker worktrees to remove. Gitignored files in them, such as node_modules or .env, go too.' });
      return picked?.map((r) => r.value);
    },
    info: (message) => void vscode.window.showInformationMessage(message),
    progress: (title, task) => Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, task)),
    log: w.log,
    record: w.record,
  });

  // The toast: looked at when the vault opens and after each change, for the items now closed.
  let timer: NodeJS.Timeout | undefined;
  const look = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (w.host.state.kind !== 'open' || !records().length) {
        return;
      }
      void freshStatuses(w.host, records().map((r) => r.key))
        .then((statuses) => cleaner.offer(new Set([...statuses].filter(([, status]) => isClosed(status)).map(([key]) => key))))
        .catch((err) => w.log(`Worker worktrees: ${err instanceof Error ? err.message : String(err)}`));
    }, OFFER_DEBOUNCE_MS);
  };
  const changed = w.host.onChanged(look);
  const state = w.host.onDidChangeState((s) => s.kind === 'open' && look());

  context.subscriptions.push(
    vscode.commands.registerCommand(REMOVE_WORKER_WORKTREES_COMMAND, async () => {
      const hold = w.host.acquire();
      try {
        const s = await w.host.whenSettled();
        if (s.kind !== 'open') {
          void vscode.window.showWarningMessage('Could not look at the worker worktrees: the agent vault is not open, so their items cannot be read.');
          return;
        }
        await cleaner.command();
      } catch (err) {
        void vscode.window.showWarningMessage(`Could not look at the worker worktrees: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        hold.dispose();
      }
    }),
  );

  // worker-settings/: swept even when no worker starts.
  const first = setTimeout(() => w.sweep(), SWEEP_FIRST_MS);
  const every = setInterval(() => w.sweep(), SWEEP_EVERY_MS);
  // Neither keeps a process alive that would otherwise end (the tests').
  first.unref?.();
  every.unref?.();
  context.subscriptions.push({
    dispose: () => {
      clearTimeout(first);
      clearInterval(every);
      if (timer) {
        clearTimeout(timer);
      }
      changed.dispose();
      state.dispose();
    },
  });
  return cleaner;
}
