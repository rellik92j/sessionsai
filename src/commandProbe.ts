// The `/` menu of a Chat here tab before its first message: one short `claude -p` process in the session's folder,
// with no session and no turn, asked only the `initialize` control request, whose reply lists every command and skill
// the folder has, with their descriptions (docs/dev/claude-stream-json.md section 18). Started when the page asks, as
// `/` is typed, at most one per folder at a time: for a folder with no list of its own yet (SA-187), and once per
// window for one with a stored list (SA-193, decided in transcriptPanel.ts). No VS Code imports here, so it can be
// unit-tested with plain Node.

import type { ChatChild, Spawner } from './claudeChat';
import { initializeLine } from './slashCommands';
import { controlReply } from './usageCheck';

/**
 * The probe's command line. No `--resume`, so no session is opened, and `--no-session-persistence`, so no log is
 * written; no user line is ever sent, so no turn runs and no model is asked. It runs in the folder itself, since a
 * project's own commands and skills come from there, with the user's settings, so their skills and plugins are listed
 * too. `--settings` turns every hook off for this process only (a SessionStart hook would otherwise run at each
 * probe), and `--strict-mcp-config` with no `--mcp-config` starts no MCP server.
 */
export const COMMANDS_PROBE_ARGS: readonly string[] = [
  '-p',
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
  '--no-session-persistence',
  '--strict-mcp-config',
  '--settings',
  '{"disableAllHooks":true}',
];

/** No answer by then and the probe fails. Claude Code answered in about half a second when tried; a cold start takes longer. */
export const COMMANDS_PROBE_TIMEOUT_MS = 20_000;

/** After the answer, stdin is closed and the process exits by itself; one still there this much later is killed. */
export const COMMANDS_PROBE_EXIT_MS = 3_000;

/** A folder whose probe failed is not probed again for this long, however often `/` is typed there. */
export const COMMANDS_PROBE_RETRY_MS = 10 * 60_000;

/** The `initialize` reply's `response`, or why there is none. */
export type CommandsProbeResult = { ok: true; response: unknown } | { ok: false; error: string };

export interface CommandsProbeOptions {
  /** The executable, or why there is none. Asked at each probe. */
  launch: () => { exe: string } | { error: string };
  spawn: Spawner;
  /** Diagnostics: the start, stderr and the outcome. */
  log: (line: string) => void;
  timeoutMs?: number;
  exitMs?: number;
  retryMs?: number;
  now?: () => number;
}

/** Runs the probes: one per folder at a time, none again soon for a folder whose probe failed. */
export class CommandsProber {
  /** The running probes, by folder key. */
  private readonly running = new Map<string, Promise<CommandsProbeResult>>();
  /** When a folder's probe last failed, by folder key. */
  private readonly failedAt = new Map<string, number>();
  /** Kills for every probe process that has not exited yet, answered or not, so dispose() reaches them all. */
  private readonly live = new Set<() => void>();
  private seq = 0;
  private disposed = false;

  constructor(private readonly opts: CommandsProbeOptions) {}

  /** A probe for the folder is running. */
  busy(key: string): boolean {
    return this.running.has(key);
  }

  /**
   * Probes `cwd`, filed under `key`. While one for `key` runs, that one's result is returned and nothing new starts;
   * after one failed, nothing starts for COMMANDS_PROBE_RETRY_MS (undefined), nor once disposed.
   */
  probe(key: string, cwd: string): Promise<CommandsProbeResult> | undefined {
    if (this.disposed) {
      return undefined;
    }
    const running = this.running.get(key);
    if (running) {
      return running;
    }
    const now = this.opts.now ?? Date.now;
    const failed = this.failedAt.get(key);
    if (failed !== undefined && now() - failed < (this.opts.retryMs ?? COMMANDS_PROBE_RETRY_MS)) {
      return undefined;
    }
    const promise = new Promise<CommandsProbeResult>((resolve) => this.run(cwd, resolve)).then((r) => {
      this.running.delete(key);
      if (r.ok) {
        this.failedAt.delete(key);
        this.opts.log(`Commands probe in ${cwd}: answered`);
      } else {
        this.failedAt.set(key, now());
        this.opts.log(`Commands probe in ${cwd} failed: ${r.error}`);
      }
      return r;
    });
    this.running.set(key, promise);
    return promise;
  }

  /** The window is closing: kills every probe process still there (a running probe's result is then a failure). */
  dispose(): void {
    this.disposed = true;
    for (const kill of [...this.live]) {
      kill();
    }
  }

  /** Starts the process and settles `done` once. */
  private run(cwd: string, done: (r: CommandsProbeResult) => void): void {
    let settled = false;
    let child: ChatChild | undefined;
    let exited = false;
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stderrTail: string[] = [];
    const settle = (r: CommandsProbeResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        done(r);
      }
    };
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
      killTimer = setTimeout(kill, this.opts.exitMs ?? COMMANDS_PROBE_EXIT_MS);
    };

    const where = this.opts.launch();
    if ('error' in where) {
      settle({ ok: false, error: where.error });
      return;
    }
    const id = `commands-probe-${++this.seq}`;
    this.opts.log(`Commands probe: ${where.exe} ${COMMANDS_PROBE_ARGS.join(' ')} (in ${cwd})`);
    try {
      child = this.opts.spawn(where.exe, [...COMMANDS_PROBE_ARGS], cwd);
    } catch (err) {
      // Node throws EINVAL synchronously for a .cmd shim without a shell (doc section 8).
      settle({ ok: false, error: `Could not start Claude Code: ${(err as Error).message}` });
      return;
    }
    const proc = child;
    this.live.add(kill);
    const gone = () => {
      if (!exited) {
        exited = true;
        this.live.delete(kill);
        clearTimeout(killTimer);
      }
    };
    let buf = '';
    proc.stdin?.on('error', (err) => this.opts.log(`Commands probe stdin: ${err.message}`));
    proc.stdout?.on('data', (chunk) => {
      buf += String(chunk);
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        // Hook events, an older CLI's other lines, and lines not JSON are all skipped.
        const reply = line ? controlReply(line) : undefined;
        if (!reply || reply.requestId !== id) {
          continue;
        }
        settle(reply.ok ? { ok: true, response: reply.response } : { ok: false, error: `Claude Code refused initialize: ${reply.error}` });
        letGo();
      }
    });
    proc.stderr?.on('data', (chunk) => {
      const text = String(chunk);
      this.opts.log(`Commands probe stderr: ${text.trimEnd()}`);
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
      const how = signal ? `was stopped (${signal})` : `exited with code ${code}`;
      const why = stderrTail[stderrTail.length - 1];
      settle({ ok: false, error: `Claude Code ${how} before it answered${why ? `: ${why}` : '.'}` });
    });
    const ms = this.opts.timeoutMs ?? COMMANDS_PROBE_TIMEOUT_MS;
    timer = setTimeout(() => {
      settle({ ok: false, error: `Claude Code did not answer within ${Math.max(1, Math.round(ms / 1000))}s.` });
      kill();
    }, ms);
    try {
      proc.stdin?.write(initializeLine(id));
    } catch (err) {
      settle({ ok: false, error: `Could not ask Claude Code: ${(err as Error).message}` });
      kill();
    }
  }
}
