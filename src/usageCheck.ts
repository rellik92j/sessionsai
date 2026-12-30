// "Check now" on the Plan usage line: one short `claude -p` process in stream-json mode, with no session, asked for
// the plan's usage limits by a `get_usage` control request and then closed (docs/dev/claude-stream-json.md section
// 11). It also sends `initialize`, whose `account` tells an API key from a subscription's setup-token, which get the
// same get_usage reply; a login billed through the API or by usage is an answer too (SA-160). Runs when the user
// clicks, and by itself when the figures have got old while a transcript is in view (autoCheckDue). No VS Code imports
// here, so it can be unit-tested with plain Node.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onText } from './childOutput';
import type { ChatChild, Spawner } from './claudeChat';
import { accountFromInitialize, BillingInfo, billingFrom, LoginAccount, noApiKeyInUse } from './loginBilling';
import { initializeLine } from './slashCommands';
import { limitsFromUsageReply, UsageLimits, usageRequestLine } from './usageLimits';

/**
 * The check's command line. No `--resume`, so no session is opened, and `--no-session-persistence`, so none is written.
 * `--setting-sources user` reads the user's own settings, as a chat does: an `apiKeyHelper` there, or an `env` block with
 * a key or a cloud provider, decides the login, so without them the check would report another login than the chat's
 * (SA-775). The new empty folder of the check's own (UsageCheckOptions.tempRoot) leaves out every project's settings, so
 * a key set only there is not seen (noKeyOverrides). `--settings` turns every hook off for this process only, and
 * `--strict-mcp-config` with no `--mcp-config` starts no MCP server. DEFAULTS_PROBE_ARGS has the same flags.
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
  '{"disableAllHooks":true}',
];

/** No answer by then and the check fails. The CLI answered in about a second when tried; a cold start takes longer. */
export const USAGE_CHECK_TIMEOUT_MS = 20_000;

/** After the answer, stdin is closed and the process exits by itself; one still there this much later is killed. */
export const USAGE_CHECK_EXIT_MS = 3_000;

/** Each check runs in a new folder named this, under the temp folder, removed once the process has gone. */
export const USAGE_CHECK_DIR_PREFIX = 'sessionsai-usage-';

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
 */
export type UsageCheckResult = { ok: true; billing: BillingInfo; limits?: UsageLimits } | { ok: false; error: string; noApiKey?: true };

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
  accountWaitMs?: number;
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

  /** Starts the process and settles `done` once; returns what stops it. */
  private run(done: (r: UsageCheckResult) => void): () => void {
    let settled = false;
    let child: ChatChild | undefined;
    let exited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stderrTail: string[] = [];
    const kill = () => {
      if (child && !exited) {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }
    };
    /** Closes stdin, so the process exits by itself, and kills it if it has not after exitMs. */
    let released = false;
    const letGo = () => {
      if (!child || exited || released) {
        return;
      }
      released = true;
      try {
        child.stdin?.end();
      } catch {
        // A closed pipe: the kill below still ends it.
      }
      killTimer = setTimeout(kill, this.opts.exitMs ?? USAGE_CHECK_EXIT_MS);
    };
    let accountTimer: ReturnType<typeof setTimeout> | undefined;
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
    let cwd: string;
    try {
      cwd = fs.mkdtempSync(path.join(this.opts.tempRoot ?? os.tmpdir(), USAGE_CHECK_DIR_PREFIX));
    } catch (err) {
      settle({ ok: false, error: `Could not make a folder for the check: ${(err as Error).message}` });
      return () => undefined;
    }
    /** Removes the check's folder, once its process has gone (Windows will not remove a running process's folder). */
    const removeDir = () => {
      try {
        fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (err) {
        this.opts.log(`Usage check: could not remove ${cwd}: ${(err as Error).message}`);
      }
    };
    const n = ++this.seq;
    const id = `usage-check-${n}`;
    const initId = `usage-check-initialize-${n}`;
    /** What `initialize` said about the account: undefined until it answers, null for a reply without one or a refusal. */
    let account: LoginAccount | null | undefined;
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
    onText(proc.stderr, (text) => {
      this.opts.log(`Usage check stderr: ${text.trimEnd()}`);
      stderrTail.push(...text.split(/\r?\n/).filter((l) => l.trim()));
      stderrTail.splice(0, Math.max(0, stderrTail.length - 3));
    });
    proc.on('error', (err) => {
      // ENOENT and the like arrive here, after spawn() returned.
      gone();
      settle({ ok: false, error: `Could not start Claude Code: ${err.message}` });
    });
    proc.on('exit', (code, signal) => {
      gone();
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
    return noApiKeyInUse(response, account) ? { ok: false, error, noApiKey: true } : { ok: false, error };
  }
}

/** A control reply in one stdout line, or undefined for any other line (skipped, as is one not JSON). */
export function controlReply(line: string): { requestId: unknown; ok: true; response: unknown } | { requestId: unknown; ok: false; error: string } | undefined {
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
