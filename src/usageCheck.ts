// "Check now" on the Plan usage line: one short `claude -p` process in stream-json mode, with no session, asked for
// the plan's usage limits by a `get_usage` control request and then closed (docs/dev/claude-stream-json.md section
// 11). It also sends `initialize`, whose `account` tells an API key from a subscription's setup-token, which get the
// same get_usage reply; a login billed through the API or by usage is an answer too (SA-160). Runs when the user
// clicks, and by itself when the figures have got old while a transcript is in view (autoCheckDue). No VS Code imports
// here, so it can be unit-tested with plain Node.

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onText } from './childOutput';
import { ChatChild, getSettingsLine, Spawner } from './claudeChat';
import { killedWithTree, turnSpawnOptions } from './copilotProcess';
import { accountFromInitialize, BillingInfo, billingFrom, keyHelperPending, LoginAccount, noApiKeyInUse, otherLoginInUse } from './loginBilling';
import { initializeLine } from './slashCommands';
import { limitsFromUsageReply, UsageLimits, usageRequestLine } from './usageLimits';

/**
 * The check's own settings, for its process only. No hook runs. Nor does a command of the user's that signs in to a cloud
 * provider or supplies its credentials or request headers: it could open a browser at every check, and the check needs
 * none of it to name the provider. Empty counts as not set. `apiKeyHelper` is left alone: it is what says that the login
 * is an API key, and a chat runs it too. Settings the organisation manages win over these.
 */
export const USAGE_CHECK_SETTINGS: Readonly<Record<string, unknown>> = {
  disableAllHooks: true,
  awsAuthRefresh: '',
  awsCredentialExport: '',
  gcpAuthRefresh: '',
  otelHeadersHelper: '',
  customHeadersHelper: '',
  proxyAuthHelper: '',
};

/**
 * The check's command line. No `--resume`, so no session is opened, and `--no-session-persistence`, so none is written.
 * `--setting-sources user` reads the user's own settings, as a chat does: an `apiKeyHelper` there, or an `env` block with
 * a key or a cloud provider, decides the login, so without them the check would report another login than the chat's
 * (SA-775). The new empty folder of the check's own (UsageCheckOptions.tempRoot) leaves out every project's settings, so
 * a key set only there is not seen (noKeyOverrides). `--settings` is USAGE_CHECK_SETTINGS, and `--strict-mcp-config` with
 * no `--mcp-config` starts no MCP server.
 */
export const USAGE_CHECK_ARGS: readonly string[] = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--setting-sources',
  'user',
  '--settings',
  JSON.stringify(USAGE_CHECK_SETTINGS),
];

/** No answer by then and the check fails. The CLI answered in about a second when tried; a cold start takes longer. */
export const USAGE_CHECK_TIMEOUT_MS = 20_000;

/** After the answer, stdin is closed and the process exits by itself; one still there this much later is killed. */
export const USAGE_CHECK_EXIT_MS = 3_000;

/**
 * An `apiKeyHelper` still running at the answer gets this long to finish, so one that saves a renewed token is not cut
 * off. Claude Code stays open meanwhile: it would leave the helper behind if it exited. Then both are killed.
 */
export const USAGE_CHECK_HELPER_MS = 5_000;

/** How often Claude Code is asked, during that time, whether the helper has finished. */
export const USAGE_CHECK_HELPER_ASK_MS = 500;

/** Each check runs in a new folder named this, under the temp folder, removed once the process has gone. */
export const USAGE_CHECK_DIR_PREFIX = 'sessionsai-usage-';

/** A folder that could not be removed when its process had gone is tried again this much later, and at each check. */
export const USAGE_CHECK_DIR_RETRY_MS = 2_000;

/** A check's folder this old is no running check's, whichever window made it: the next check removes it, if empty. */
export const USAGE_CHECK_DIR_OLD_MS = 10 * 60_000;

/** The user's commands that Claude Code names on stderr when one fails, with the command's own words after it. */
const HELPER_NAMES = /\b(apiKeyHelper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh|otelHeadersHelper|customHeadersHelper|proxyAuthHelper)\b/;

/**
 * After get_usage has answered without plan figures, how long to wait for the `initialize` reply, which says whether
 * an API key is in use. Claude Code answered it first when tried; an older CLI may not answer it at all.
 */
export const USAGE_CHECK_ACCOUNT_WAIT_MS = 2_000;

/** A failure reason longer than this is cut on the Plan usage line; the output channel keeps the whole of it. */
export const USAGE_CHECK_REASON_MAX = 120;

/**
 * Figures read longer ago than this are checked again by themselves while a Claude Code session's transcript is in
 * view. A check that fails, or finds no Claude Code, is not tried again by itself for this long either.
 */
export const USAGE_AUTO_CHECK_MS = 15 * 60_000;

/** How often the window looks whether the figures have got that old (and once more each time a transcript is drawn). */
export const USAGE_AUTO_LOOK_MS = 60_000;

/**
 * Whether to check by itself at `now`: there are figures, read at `readAt` at least `afterMs` ago, and no check (by
 * itself or Check now) was started at `lastTry` within `afterMs`. No figures at all is not due: before the first
 * check, nothing has been asked for, so nothing is started on its own.
 */
export function autoCheckDue(now: number, readAt: number | undefined, lastTry: number | undefined, afterMs = USAGE_AUTO_CHECK_MS): boolean {
  if (readAt === undefined || now - readAt < afterMs) {
    return false;
  }
  return lastTry === undefined || now - lastTry >= afterMs;
}

/** The reason as the Plan usage line shows it: on one line and at most `max` characters. */
export function shortReason(text: string, max = USAGE_CHECK_REASON_MAX): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

/**
 * A check's outcome: how the login is billed, with the plan's figures for a plan, or none for a login billed through
 * the API or by usage, which has no windows (doc section 11); or why it failed. `noApiKey` marks a failure whose login
 * plainly uses no API key (a setup-token subscription, noApiKeyInUse): the login is a plan, whatever was learned earlier.
 * `otherLogin` with it: the check found such a login, rather than none at all (otherLoginInUse).
 */
export type UsageCheckResult =
  | { ok: true; billing: BillingInfo; limits?: UsageLimits }
  | { ok: false; error: string; noApiKey?: true; otherLogin?: true };

/**
 * Starts a check's process. Its kill() ends everything it started too: an `apiKeyHelper` that is still running would
 * outlive Claude Code otherwise, and keep the check's folder in use on Windows.
 */
export function spawnUsageCheck(exe: string, args: string[], cwd: string | undefined): ChatChild {
  return killedWithTree(spawn(exe, args, turnSpawnOptions({ cwd, shell: false, windowsHide: true, stdio: 'pipe' }))) as ChatChild;
}

export interface UsageCheckOptions {
  /** The executable, or why there is none. Asked at each check. */
  launch: () => { exe: string } | { error: string };
  /**
   * Where each check's own folder is made (default os.tmpdir()). The process never starts in this folder itself: on
   * Linux /tmp is writable by every user, and a .claude/settings.json planted there would load its hooks with no trust
   * prompt in -p mode. mkdtemp makes a new folder that only this user can open (0700 on POSIX).
   */
  tempRoot?: string;
  spawn: Spawner;
  /** Diagnostics: the start, stderr and the outcome. */
  log: (line: string) => void;
  timeoutMs?: number;
  exitMs?: number;
  helperMs?: number;
  helperAskMs?: number;
  accountWaitMs?: number;
  dirRetryMs?: number;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * Runs one check at a time, Check now's or one started by itself. check() while one is running is ignored (it returns undefined), so a second click starts
 * no second process. dispose() (the window is closing) kills a running check's process.
 */
export class UsageChecker {
  private running?: { promise: Promise<UsageCheckResult>; stop: () => void };
  /** Kills for every check process that has not exited yet, answered or not, so dispose() reaches them all. */
  private readonly live = new Set<() => void>();
  /** Folders of checks that have ended which could not be removed yet. */
  private readonly leftDirs = new Set<string>();
  private seq = 0;
  private disposed = false;

  constructor(private readonly opts: UsageCheckOptions) {}

  /** A check is running. */
  get busy(): boolean {
    return !!this.running;
  }

  /** The running check's result, for a caller that wants to wait on it rather than start a second; undefined when none runs. */
  get current(): Promise<UsageCheckResult> | undefined {
    return this.running?.promise;
  }

  /** Starts a check, or returns undefined when one is already running (or the checker is disposed). */
  check(): Promise<UsageCheckResult> | undefined {
    if (this.running || this.disposed) {
      return undefined;
    }
    let stop: () => void = () => undefined;
    const promise = new Promise<UsageCheckResult>((resolve) => {
      stop = this.run(resolve);
    }).then((r) => {
      this.running = undefined;
      this.opts.log(
        !r.ok
          ? `Usage check failed: ${r.error}`
          : r.limits
            ? `Usage check: ${r.limits.windows.map((w) => `${w.id} ${w.usedPct}%`).join(', ')}`
            : r.billing.billing === 'usage'
              ? `Usage check: ${r.billing.kind ?? 'billed by usage'}, no plan limits apply`
              : `Usage check: API billing${r.billing.kind ? ` (${r.billing.kind})` : ''}, no plan limits apply`,
      );
      return r;
    });
    this.running = { promise, stop };
    return promise;
  }

  /**
   * The window is closing: ends a running check's process at once (its result is a failure), and kills one that has
   * answered but not exited yet. Each folder is removed when its process's exit arrives.
   */
  dispose(): void {
    this.disposed = true;
    this.running?.stop();
    // One that answered and is still in its grace period before exiting by itself.
    for (const kill of [...this.live]) {
      kill();
    }
  }

  /** Removes a check's folder, once its process has gone (Windows will not remove a running process's folder). */
  private removeDir(dir: string): boolean {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      this.leftDirs.delete(dir);
      return true;
    } catch (err) {
      if (!this.leftDirs.has(dir)) {
        this.opts.log(`Usage check: could not remove ${dir} yet: ${(err as Error).message}`);
      }
      this.leftDirs.add(dir);
      return false;
    }
  }

  /** Removes what earlier checks left: this window's folders, and any old empty one (a window that ended mid-check). */
  private removeLeftDirs(root: string): void {
    for (const dir of [...this.leftDirs]) {
      this.removeDir(dir);
    }
    let names: string[] = [];
    try {
      names = fs.readdirSync(root).filter((name) => name.startsWith(USAGE_CHECK_DIR_PREFIX));
    } catch {
      // No temp folder to read: making this check's own folder says so.
    }
    for (const dir of names.map((name) => path.join(root, name))) {
      try {
        const st = fs.lstatSync(dir);
        if (st.isDirectory() && Date.now() - st.mtimeMs > USAGE_CHECK_DIR_OLD_MS) {
          fs.rmdirSync(dir);
        }
      } catch {
        // Still in use, not empty or not ours: left for a later check.
      }
    }
  }

  /** Starts the process and settles `done` once; returns what stops it. */
  private run(done: (r: UsageCheckResult) => void): () => void {
    let settled = false;
    let child: ChatChild | undefined;
    let exited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let helperTimer: ReturnType<typeof setTimeout> | undefined;
    let killed = false;
    const stderrTail: string[] = [];
    const kill = () => {
      if (child && !exited) {
        killed = true;
        clearTimeout(killTimer);
        clearTimeout(helperTimer);
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }
    };
    /** Closes stdin, so the process exits by itself, and kills it if it has not after exitMs. */
    const closeStdin = () => {
      clearTimeout(killTimer);
      try {
        child?.stdin?.end();
      } catch {
        // A closed pipe: the kill below still ends it.
      }
      killTimer = setTimeout(kill, this.opts.exitMs ?? USAGE_CHECK_EXIT_MS);
    };
    const ask = (line: string) => {
      try {
        child?.stdin?.write(line);
      } catch {
        // A closed pipe: the kill timer still ends the process.
      }
    };
    /** The check is over: lets the process go, once a key helper it runs has finished (helperMs at most). */
    let released = false;
    let helperWait = false;
    const letGo = () => {
      if (!child || exited || released) {
        return;
      }
      released = true;
      if (!keyHelperPending(account ?? undefined)) {
        closeStdin();
        return;
      }
      helperWait = true;
      const ms = this.opts.helperMs ?? USAGE_CHECK_HELPER_MS;
      killTimer = setTimeout(() => {
        this.opts.log(`Usage check: apiKeyHelper was still running after ${Math.round(ms / 1000)}s more, so it was ended.`);
        kill();
      }, ms);
      if (account?.tokenSource !== 'apiKeyHelper') {
        // A token from the environment is named with or without a helper: only the settings tell.
        ask(getSettingsLine(settingsId));
      }
      askHelper();
    };
    const askHelper = () => {
      helperTimer = setTimeout(() => ask(initializeLine(helperId)), this.opts.helperAskMs ?? USAGE_CHECK_HELPER_ASK_MS);
    };
    /** A reply while a key helper is waited for. Claude Code names the helper's key once it has ended, failed or not. */
    const helperReply = (reply: ControlReply) => {
      let done: boolean;
      if (reply.requestId === settingsId) {
        // The reply holds the user's settings: nothing else of it is read or logged.
        done = !reply.ok || !obj(obj(reply.response)?.effective)?.apiKeyHelper;
      } else if (reply.requestId === helperId) {
        done = !reply.ok || !keyHelperPending(accountFromInitialize(reply.response));
        if (!done) {
          askHelper();
        }
      } else {
        return;
      }
      if (done) {
        helperWait = false;
        clearTimeout(helperTimer);
        closeStdin();
      }
    };
    let accountTimer: ReturnType<typeof setTimeout> | undefined;
    /** What `initialize` said about the account: undefined until it answers, null for a reply without one or a refusal. */
    let account: LoginAccount | null | undefined;
    const settle = (r: UsageCheckResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(accountTimer);
      done(r);
    };

    const where = this.opts.launch();
    if ('error' in where) {
      settle({ ok: false, error: where.error });
      return () => undefined;
    }
    const root = this.opts.tempRoot ?? os.tmpdir();
    this.removeLeftDirs(root);
    let cwd: string;
    try {
      cwd = fs.mkdtempSync(path.join(root, USAGE_CHECK_DIR_PREFIX));
    } catch (err) {
      settle({ ok: false, error: `Could not make a folder for the check: ${(err as Error).message}` });
      return () => undefined;
    }
    const removeDir = () => {
      if (!this.removeDir(cwd)) {
        setTimeout(() => this.removeDir(cwd), this.opts.dirRetryMs ?? USAGE_CHECK_DIR_RETRY_MS).unref();
      }
    };
    const n = ++this.seq;
    const id = `usage-check-${n}`;
    const initId = `usage-check-initialize-${n}`;
    const settingsId = `usage-check-settings-${n}`;
    const helperId = `usage-check-helper-${n}`;
    /** A get_usage reply without plan figures, waiting for the `initialize` reply to decide (accountWaitMs at most). */
    let waiting: unknown;
    const decide = () => {
      settle(this.outcome(waiting, account ?? undefined));
      letGo();
    };
    this.opts.log(`Usage check: ${where.exe} ${USAGE_CHECK_ARGS.join(' ')} (in ${cwd})`);
    try {
      child = this.opts.spawn(where.exe, [...USAGE_CHECK_ARGS], cwd);
    } catch (err) {
      // Node throws EINVAL synchronously for a .cmd shim without a shell (doc section 8).
      removeDir();
      settle({ ok: false, error: `Could not start Claude Code: ${(err as Error).message}` });
      return () => undefined;
    }
    const proc = child;
    this.live.add(kill);
    /** The process has gone: forget it, stop its kill timer, and remove its folder. Runs once. */
    const gone = () => {
      if (exited) {
        return;
      }
      exited = true;
      this.live.delete(kill);
      clearTimeout(killTimer);
      clearTimeout(helperTimer);
      removeDir();
    };
    let buf = '';
    proc.stdin?.on('error', (err) => this.opts.log(`Usage check stdin: ${err.message}`));
    onText(proc.stdout, (text) => {
      buf += text;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        const reply = line ? controlReply(line) : undefined;
        if (reply && helperWait && !killed) {
          helperReply(reply);
        }
        if (!reply || settled) {
          continue;
        }
        if (reply.requestId === initId) {
          account = reply.ok ? (accountFromInitialize(reply.response) ?? null) : null;
          if (waiting !== undefined) {
            decide();
          }
        } else if (reply.requestId === id) {
          if (!reply.ok) {
            settle({ ok: false, error: `Claude Code could not report usage: ${reply.error}` });
            letGo();
          } else if (limitsFromUsageReply(reply.response) || account !== undefined) {
            // Figures need no account; and once `initialize` has answered, there is nothing to wait for.
            waiting = reply.response;
            decide();
          } else {
            waiting = reply.response ?? null;
            accountTimer = setTimeout(decide, this.opts.accountWaitMs ?? USAGE_CHECK_ACCOUNT_WAIT_MS);
          }
        }
      }
    });
    let errBuf = '';
    let muted = false;
    /**
     * One line of stderr, for the output channel and a failure's reason. Once Claude Code says that one of the user's
     * commands failed, only that is said: the command's own words follow, on any number of lines, and may hold a secret.
     * Nothing is said once the check has killed the process: a helper killed with it did not fail.
     */
    const errLine = (raw: string) => {
      if (muted || killed || !raw.trim()) {
        return;
      }
      const helper = HELPER_NAMES.exec(raw)?.[1];
      muted = !!helper;
      const line = helper ? `${helper} failed` : raw.trimEnd();
      this.opts.log(`Usage check stderr: ${line}`);
      stderrTail.push(line);
      stderrTail.splice(0, Math.max(0, stderrTail.length - 3));
    };
    onText(proc.stderr, (text) => {
      const parts = (errBuf + text).split(/\r?\n/);
      errBuf = parts.pop() ?? '';
      parts.forEach(errLine);
    });
    proc.on('error', (err) => {
      // ENOENT and the like arrive here, after spawn() returned.
      gone();
      settle({ ok: false, error: `Could not start Claude Code: ${err.message}` });
    });
    proc.on('exit', (code, signal) => {
      gone();
      errLine(errBuf);
      errBuf = '';
      if (waiting !== undefined) {
        // get_usage had answered, and `initialize` never will now.
        decide();
        return;
      }
      const how = signal ? `was stopped (${signal})` : `exited with code ${code}`;
      const why = stderrTail[stderrTail.length - 1];
      settle({ ok: false, error: `Claude Code ${how} before it answered${why ? `: ${why}` : '.'}` });
    });
    const ms = this.opts.timeoutMs ?? USAGE_CHECK_TIMEOUT_MS;
    timer = setTimeout(() => {
      settle({ ok: false, error: `Claude Code did not answer within ${Math.max(1, Math.round(ms / 1000))}s.` });
      kill();
    }, ms);
    try {
      // `initialize` first, so its account is known when get_usage answers; neither waits for the other.
      proc.stdin?.write(initializeLine(initId));
      proc.stdin?.write(usageRequestLine(id));
    } catch (err) {
      settle({ ok: false, error: `Could not ask Claude Code: ${(err as Error).message}` });
      kill();
    }
    return () => {
      settle({ ok: false, error: 'The check was stopped.' });
      clearTimeout(killTimer);
      kill();
    };
  }

  /**
   * What a successful get_usage reply, with what `initialize` said about the account, comes to: the plan's figures; a
   * login billed through the API or by usage, which is an answer, not a failure; or neither (a subscription with no
   * figures to give, such as one signed in with a setup-token), which has no plan usage limits to show.
   */
  private outcome(response: unknown, account: LoginAccount | undefined): UsageCheckResult {
    const limits = limitsFromUsageReply(response);
    const billing = billingFrom(response, account);
    if (limits) {
      return { ok: true, billing: billing ?? { billing: 'plan' }, limits };
    }
    if (billing && billing.billing !== 'plan') {
      return { ok: true, billing };
    }
    const error = 'This login has no plan usage limits to show.';
    if (!noApiKeyInUse(response, account)) {
      return { ok: false, error };
    }
    return { ok: false, error, noApiKey: true, ...(otherLoginInUse(account) ? { otherLogin: true as const } : {}) };
  }
}

type ControlReply = { requestId: unknown; ok: true; response: unknown } | { requestId: unknown; ok: false; error: string };

/** A control reply in one stdout line, or undefined for any other line (skipped, as is one not JSON). */
export function controlReply(line: string): ControlReply | undefined {
  let ev: Record<string, unknown> | undefined;
  try {
    ev = obj(JSON.parse(line));
  } catch {
    return undefined;
  }
  const r = obj(ev?.response);
  if (ev?.type !== 'control_response' || !r) {
    return undefined;
  }
  if (r.subtype === 'error') {
    return { requestId: r.request_id, ok: false, error: typeof r.error === 'string' && r.error.trim() ? r.error.trim() : 'it refused the request' };
  }
  return { requestId: r.request_id, ok: true, response: r.response };
}
