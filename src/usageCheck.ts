// "Check now" on the Plan usage line: one short `claude -p` process in stream-json mode, with no session, asked for
// the plan's usage limits by a `get_usage` control request and then closed (docs/dev/claude-stream-json.md section
// 11). Runs only when the user clicks. No VS Code imports here, so it can be unit-tested with plain Node.

import type { ChatChild, Spawner } from './claudeChat';
import { limitsFromUsageReply, UsageLimits, usageRequestLine } from './usageLimits';

/**
 * The check's command line. No `--resume`, so no session is opened, and `--no-session-persistence`, so none is written.
 * `--setting-sources project` in a folder with no project (os.tmpdir()) leaves out the user's settings and their
 * hooks, and `--strict-mcp-config` with no `--mcp-config` starts no MCP server. The login is still the user's.
 */
export const USAGE_CHECK_ARGS: readonly string[] = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--setting-sources',
  'project',
  '--no-session-persistence',
  '--strict-mcp-config',
];

/** No answer by then and the check fails. The CLI answered in about a second when tried; a cold start takes longer. */
export const USAGE_CHECK_TIMEOUT_MS = 20_000;

/** After the answer, stdin is closed and the process exits by itself; one still there this much later is killed. */
export const USAGE_CHECK_EXIT_MS = 3_000;

export type UsageCheckResult = { ok: true; limits: UsageLimits } | { ok: false; error: string };

export interface UsageCheckOptions {
  /** The executable, and the folder to start it in, or why there is none. Asked at each check. */
  launch: () => { exe: string; cwd: string } | { error: string };
  spawn: Spawner;
  /** Diagnostics: the start, stderr and the outcome. */
  log: (line: string) => void;
  timeoutMs?: number;
  exitMs?: number;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * Runs one check at a time. check() while one is running is ignored (it returns undefined), so a second click starts
 * no second process. dispose() (the window is closing) kills a running check's process.
 */
export class UsageChecker {
  private running?: { promise: Promise<UsageCheckResult>; stop: () => void };
  private seq = 0;
  private disposed = false;

  constructor(private readonly opts: UsageCheckOptions) {}

  /** A check is running. */
  get busy(): boolean {
    return !!this.running;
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
      this.opts.log(r.ok ? `Usage check: ${r.limits.windows.map((w) => `${w.id} ${w.usedPct}%`).join(', ')}` : `Usage check failed: ${r.error}`);
      return r;
    });
    this.running = { promise, stop };
    return promise;
  }

  /** Ends a running check's process at once; its result is a failure. */
  dispose(): void {
    this.disposed = true;
    this.running?.stop();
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
    const settle = (r: UsageCheckResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      done(r);
    };

    const where = this.opts.launch();
    if ('error' in where) {
      settle({ ok: false, error: where.error });
      return () => undefined;
    }
    const id = `usage-check-${++this.seq}`;
    this.opts.log(`Usage check: ${where.exe} ${USAGE_CHECK_ARGS.join(' ')} (in ${where.cwd})`);
    try {
      child = this.opts.spawn(where.exe, [...USAGE_CHECK_ARGS], where.cwd);
    } catch (err) {
      // Node throws EINVAL synchronously for a .cmd shim without a shell (doc section 8).
      settle({ ok: false, error: `Could not start Claude Code: ${(err as Error).message}` });
      return () => undefined;
    }
    const proc = child;
    let buf = '';
    proc.stdin?.on('error', (err) => this.opts.log(`Usage check stdin: ${err.message}`));
    proc.stdout?.on('data', (chunk) => {
      buf += String(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        const r = line ? this.reply(line, id) : undefined;
        if (r) {
          settle(r);
          letGo();
        }
      }
    });
    proc.stderr?.on('data', (chunk) => {
      const text = String(chunk);
      this.opts.log(`Usage check stderr: ${text.trimEnd()}`);
      stderrTail.push(...text.split(/\r?\n/).filter((l) => l.trim()));
      stderrTail.splice(0, Math.max(0, stderrTail.length - 3));
    });
    proc.on('error', (err) => {
      // ENOENT and the like arrive here, after spawn() returned.
      exited = true;
      clearTimeout(killTimer);
      settle({ ok: false, error: `Could not start Claude Code: ${err.message}` });
    });
    proc.on('exit', (code, signal) => {
      exited = true;
      clearTimeout(killTimer);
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

  /** The answer to request `id` in one stdout line, or undefined for any other line (skipped, as is one not JSON). */
  private reply(line: string, id: string): UsageCheckResult | undefined {
    let ev: Record<string, unknown> | undefined;
    try {
      ev = obj(JSON.parse(line));
    } catch {
      return undefined;
    }
    const r = obj(ev?.response);
    if (ev?.type !== 'control_response' || r?.request_id !== id) {
      return undefined;
    }
    if (r.subtype === 'error') {
      const error = typeof r.error === 'string' && r.error.trim() ? r.error.trim() : 'it refused the request';
      return { ok: false, error: `Claude Code could not report usage: ${error}` };
    }
    const limits = limitsFromUsageReply(r.response);
    return limits ? { ok: true, limits } : { ok: false, error: 'This login has no plan usage limits to show.' };
  }
}
