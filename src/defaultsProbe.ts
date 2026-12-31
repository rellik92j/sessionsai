// What Claude Code applies when no settings file decides it (SA-266): a model's own default effort level, and the model
// a chat started with no --model runs on. Only Claude Code knows either (its model catalog, the login's account), and it
// says both in the `applied` block of its `get_settings` control reply, from the same resolver a turn uses (docs/dev/
// claude-stream-json.md section 16b). So one short `claude -p` process with no session is asked that and nothing else,
// in a new empty folder of its own, and closed. The chat bar's effort and model chips name what it answers. No VS Code
// imports here, so it can be unit-tested with plain Node.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onText } from './childOutput';
import type { ChatChild, Spawner } from './claudeChat';
import { getSettingsLine, isChatModel } from './claudeChat';
import { CheckProcess, CheckStderr, ControlReply, controlReply, HelperState, obj, SHORT_CHECK_SETTINGS } from './shortCheck';

/**
 * The probe's command line, before `--model`. No `--resume`, so no session is opened, and `--no-session-persistence`,
 * so none is written; no user line is ever sent, so no turn runs and no model is asked. `--setting-sources user` in a
 * new empty folder leaves out every project's settings, while the user's own still apply as they do in a chat: their
 * `env` block (a provider switch, an ANTHROPIC_DEFAULT_<FAMILY>_MODEL) and their `maxEffortLevel`. Managed settings
 * always apply. `--settings` is SHORT_CHECK_SETTINGS (no hook and no cloud sign-in command runs), and
 * `--strict-mcp-config` with no `--mcp-config` starts no MCP server.
 */
export const DEFAULTS_PROBE_ARGS: readonly string[] = [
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
  JSON.stringify(SHORT_CHECK_SETTINGS),
];

/** The probe's arguments for `model` (none: the model Claude Code starts on by itself). */
export function defaultsProbeArgs(model?: string): string[] {
  return model ? [...DEFAULTS_PROBE_ARGS, '--model', model] : [...DEFAULTS_PROBE_ARGS];
}

/** No answer by then and the probe fails. Claude Code answered in 0.5 to 5 seconds when tried; a cold start takes longer. */
export const DEFAULTS_PROBE_TIMEOUT_MS = 20_000;

/** After the answer, stdin is closed and the process exits by itself; one still there this much later is killed. */
export const DEFAULTS_PROBE_EXIT_MS = 3_000;

/** An answer is asked for again after this long, in case Anthropic has changed a default since. */
export const DEFAULTS_PROBE_FRESH_MS = 30 * 60_000;

/** A model whose probe failed is not probed again for this long. */
export const DEFAULTS_PROBE_RETRY_MS = 10 * 60_000;

/** A folder that could not be removed when its process had gone is tried again once, this much later. */
export const DEFAULTS_PROBE_DIR_RETRY_MS = 2_000;

/** Each probe runs in a new folder named this, under the temp folder, removed once the process has gone. */
export const DEFAULTS_PROBE_DIR_PREFIX = 'sessionsai-defaults-';

/**
 * What Claude Code applies, from `get_settings`: the model, and its effort level. `effort` null: Claude Code reports no
 * level for the model (one that takes none). Either is missing when the reply does not say.
 */
export interface AppliedDefaults {
  model?: string;
  effort?: string | null;
}

/**
 * The managed settings Claude Code composed for itself (SA-192), as its `get_settings` reply reports them: the settings
 * object of the `policySettings` entry in `sources`. Claude Code picks that tier from every source it reads (server-
 * managed settings, the macOS plist or Windows registry policy, the managed file and its drop-ins, a policy helper),
 * with its own ranking, so the extension reads none of them itself (docs/dev/claude-stream-json.md section 7).
 */
export type ManagedSettings = Record<string, unknown>;

/**
 * A probe's outcome: what Claude Code applies, or why there is no answer. `managed`: the managed settings it reported
 * (managedFromSettings), null when it reported none; left out when the reply cannot say (an older CLI).
 */
export type DefaultsProbeResult = { ok: true; applied: AppliedDefaults; managed?: ManagedSettings | null } | { ok: false; error: string };

const EFFORT_RE = /^[a-z][a-z-]{0,19}$/;

/**
 * The `applied` model and effort in a `get_settings` reply's `response`, or undefined when it has no `applied` block
 * (an older CLI) or names neither. A value of the wrong kind is left out; every other key is ignored.
 */
export function appliedFromSettings(response: unknown): AppliedDefaults | undefined {
  const r = response && typeof response === 'object' && !Array.isArray(response) ? (response as Record<string, unknown>) : undefined;
  const a = r?.applied && typeof r.applied === 'object' && !Array.isArray(r.applied) ? (r.applied as Record<string, unknown>) : undefined;
  if (!a) {
    return undefined;
  }
  const out: AppliedDefaults = {};
  if (isChatModel(a.model)) {
    out.model = a.model;
  }
  if (a.effort === null) {
    out.effort = null;
  } else if (typeof a.effort === 'string' && EFFORT_RE.test(a.effort.trim().toLowerCase())) {
    out.effort = a.effort.trim().toLowerCase();
  }
  return out.model !== undefined || out.effort !== undefined ? out : undefined;
}

/**
 * The managed settings in a `get_settings` reply's `response` (SA-192): the `settings` object of its `policySettings`
 * entry in `sources`. Null when the reply lists `sources` with no such entry: Claude Code found no managed settings, or
 * none it applies. Undefined when the reply cannot say: no `sources` list (an older CLI), or a `policySettings` entry
 * whose settings are not an object. Any other entry, and any entry that is not an object, is skipped.
 */
export function managedFromSettings(response: unknown): ManagedSettings | null | undefined {
  const r = response && typeof response === 'object' && !Array.isArray(response) ? (response as Record<string, unknown>) : undefined;
  if (!Array.isArray(r?.sources)) {
    return undefined;
  }
  const entry = r.sources.find(
    (s): s is Record<string, unknown> => !!s && typeof s === 'object' && !Array.isArray(s) && (s as Record<string, unknown>).source === 'policySettings',
  );
  if (!entry) {
    return null;
  }
  const settings = entry.settings;
  return settings && typeof settings === 'object' && !Array.isArray(settings) ? (settings as ManagedSettings) : undefined;
}

/**
 * Whether an `apiKeyHelper` may still be running, from the reply to get_settings: none when the user's settings set none.
 * Unknown for a refusal or a reply with no `effective` settings, so then `initialize` is asked, as with one set.
 * Nothing else of the settings is read.
 */
function helperFromSettings(reply: ControlReply): HelperState {
  const effective = reply.ok ? obj(obj(reply.response)?.effective) : undefined;
  return effective && !effective.apiKeyHelper ? 'none' : 'maybe';
}

export interface DefaultsProbeOptions {
  /** The executable, or why there is none. Asked at each probe. */
  launch: () => { exe: string } | { error: string };
  spawn: Spawner;
  /** Diagnostics: the start, stderr and the outcome. */
  log: (line: string) => void;
  /** Where each probe's own folder is made (default os.tmpdir()); the process never starts in this folder itself. */
  tempRoot?: string;
  timeoutMs?: number;
  exitMs?: number;
  helperMs?: number;
  helperAskMs?: number;
  dirRetryMs?: number;
  freshMs?: number;
  retryMs?: number;
  now?: () => number;
}

/** What a model's last answer was, and what it was asked under (DefaultsProber.probe's `stamp`). */
interface Answer {
  applied: AppliedDefaults;
  managed?: ManagedSettings | null;
  stamp: string;
  at: number;
}

/**
 * Runs the probes and keeps their answers, by model (`''` for none): one per model at a time, none again for a model
 * answered within freshMs under the same stamp, nor for one whose probe failed within retryMs under it.
 */
export class DefaultsProber {
  private readonly answers = new Map<string, Answer>();
  private readonly failedAt = new Map<string, { stamp: string; at: number }>();
  private readonly running = new Map<string, Promise<DefaultsProbeResult>>();
  /** Kills for every probe process that has not exited yet, answered or not, so dispose() reaches them all. */
  private readonly live = new Set<() => void>();
  private seq = 0;
  private disposed = false;

  constructor(private readonly opts: DefaultsProbeOptions) {}

  /** The key a model's answer is kept under: its name as given, in lower case; `''` for none. */
  static key(model: string | undefined): string {
    return (model ?? '').trim().toLowerCase();
  }

  /** The last answer for `model`, however old: a newer one replaces it once it comes. */
  answer(model: string | undefined): AppliedDefaults | undefined {
    return this.answers.get(DefaultsProber.key(model))?.applied;
  }

  /**
   * The managed settings Claude Code reported with its last answer for `model` (managedFromSettings): null for none,
   * undefined with no answer yet or one that cannot say (an older CLI). With `stamp`, also undefined when the answer
   * was given under another stamp: what it depends on has changed since. With `fresh`, also when it is older than freshMs,
   * so when asking again just failed.
   */
  managed(model: string | undefined, stamp?: string, fresh = false): ManagedSettings | null | undefined {
    const a = this.answers.get(DefaultsProber.key(model));
    return a && (stamp === undefined || a.stamp === stamp) && (!fresh || this.isFresh(a)) ? a.managed : undefined;
  }

  private isFresh(a: Answer): boolean {
    return (this.opts.now ?? Date.now)() - a.at < (this.opts.freshMs ?? DEFAULTS_PROBE_FRESH_MS);
  }

  /** Whether a probe for `model` is running. */
  busy(model: string | undefined): boolean {
    return this.running.has(DefaultsProber.key(model));
  }

  /**
   * Asks Claude Code what it applies for `model`, unless that is known or not worth asking yet: a probe for it is
   * running (its promise is returned), it was answered within freshMs under `stamp`, or it failed within retryMs under
   * `stamp` (both undefined). `stamp` says what the answer depends on (the executable and the user's settings, as the
   * caller sees them): a new one asks again at once. Nothing starts once disposed, nor for a model that is no name.
   */
  probe(model: string | undefined, stamp = ''): Promise<DefaultsProbeResult> | undefined {
    model = model?.trim() || undefined;
    if (this.disposed || (model !== undefined && !isChatModel(model))) {
      return undefined;
    }
    const key = DefaultsProber.key(model);
    const running = this.running.get(key);
    if (running) {
      return running;
    }
    const now = this.opts.now ?? Date.now;
    const had = this.answers.get(key);
    if (had && had.stamp === stamp && this.isFresh(had)) {
      return undefined;
    }
    const failed = this.failedAt.get(key);
    if (failed && failed.stamp === stamp && now() - failed.at < (this.opts.retryMs ?? DEFAULTS_PROBE_RETRY_MS)) {
      return undefined;
    }
    const what = model ? `for ${model}` : 'with no model';
    const promise = new Promise<DefaultsProbeResult>((resolve) => this.run(model, resolve)).then((r) => {
      this.running.delete(key);
      if (r.ok) {
        this.failedAt.delete(key);
        this.answers.set(key, { applied: r.applied, managed: r.managed, stamp, at: now() });
        this.opts.log(`Defaults probe ${what}: model ${r.applied.model ?? '(none)'}, effort ${r.applied.effort === null ? '(none)' : (r.applied.effort ?? '(not said)')}`);
      } else {
        this.failedAt.set(key, { stamp, at: now() });
        this.opts.log(`Defaults probe ${what} failed: ${r.error}`);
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

  /** Starts the process in a new folder of its own and settles `done` once. */
  private run(model: string | undefined, done: (r: DefaultsProbeResult) => void): void {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (r: DefaultsProbeResult) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        done(r);
      }
    };

    const where = this.opts.launch();
    if ('error' in where) {
      settle({ ok: false, error: where.error });
      return;
    }
    let cwd: string;
    try {
      cwd = fs.mkdtempSync(path.join(this.opts.tempRoot ?? os.tmpdir(), DEFAULTS_PROBE_DIR_PREFIX));
    } catch (err) {
      settle({ ok: false, error: `Could not make a folder for the probe: ${(err as Error).message}` });
      return;
    }
    /** Removes the probe's folder, once its process has gone (Windows will not remove a running process's folder). */
    const removeDir = (again = true) => {
      try {
        fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch (err) {
        this.opts.log(`Defaults probe: could not remove ${cwd}${again ? ' yet' : ''}: ${(err as Error).message}`);
        if (again) {
          setTimeout(() => removeDir(false), this.opts.dirRetryMs ?? DEFAULTS_PROBE_DIR_RETRY_MS).unref();
        }
      }
    };
    const n = ++this.seq;
    const id = `defaults-probe-${n}`;
    const args = defaultsProbeArgs(model);
    this.opts.log(`Defaults probe: ${where.exe} ${args.join(' ')} (in ${cwd})`);
    let child: ChatChild;
    try {
      child = this.opts.spawn(where.exe, args, cwd);
    } catch (err) {
      // Node throws EINVAL synchronously for a .cmd shim without a shell (doc section 8).
      removeDir();
      settle({ ok: false, error: `Could not start Claude Code: ${(err as Error).message}` });
      return;
    }
    const proc = new CheckProcess(child, {
      label: 'Defaults probe',
      id: 'defaults-probe',
      n,
      log: this.opts.log,
      exitMs: this.opts.exitMs ?? DEFAULTS_PROBE_EXIT_MS,
      helperMs: this.opts.helperMs,
      helperAskMs: this.opts.helperAskMs,
    });
    this.live.add(proc.kill);
    /** The process has gone: forget it, stop its timers, and remove its folder. Runs once. */
    const gone = () => {
      if (proc.gone()) {
        this.live.delete(proc.kill);
        removeDir();
      }
    };
    let buf = '';
    child.stdin?.on('error', (err) => this.opts.log(`Defaults probe stdin: ${err.message}`));
    onText(child.stdout, (text) => {
      buf += text;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        // Hook events, an older CLI's other lines, and lines not JSON are all skipped.
        const reply = line ? controlReply(line) : undefined;
        if (reply) {
          proc.reply(reply);
        }
        if (!reply || reply.requestId !== id) {
          continue;
        }
        if (!reply.ok) {
          settle({ ok: false, error: `Claude Code refused get_settings: ${reply.error}` });
        } else {
          const applied = appliedFromSettings(reply.response);
          const managed = managedFromSettings(reply.response);
          settle(
            applied
              ? { ok: true, applied, ...(managed !== undefined ? { managed } : {}) }
              : { ok: false, error: 'The get_settings reply says nothing of the model or effort it applies.' },
          );
        }
        proc.letGo(helperFromSettings(reply));
      }
    });
    const stderr = new CheckStderr(
      (line) => this.opts.log(`Defaults probe stderr: ${line}`),
      () => proc.killed,
    );
    onText(child.stderr, (text) => stderr.add(text));
    child.on('error', (err) => {
      // ENOENT and the like arrive here, after spawn() returned.
      gone();
      settle({ ok: false, error: `Could not start Claude Code: ${err.message}` });
    });
    child.on('exit', (code, signal) => {
      gone();
      stderr.end();
      const how = signal ? `was stopped (${signal})` : `exited with code ${code}`;
      settle({ ok: false, error: `Claude Code ${how} before it answered${stderr.last ? `: ${stderr.last}` : '.'}` });
    });
    const ms = this.opts.timeoutMs ?? DEFAULTS_PROBE_TIMEOUT_MS;
    timer = setTimeout(() => {
      settle({ ok: false, error: `Claude Code did not answer within ${Math.max(1, Math.round(ms / 1000))}s.` });
      proc.kill();
    }, ms);
    try {
      child.stdin?.write(getSettingsLine(id));
    } catch (err) {
      settle({ ok: false, error: `Could not ask Claude Code: ${(err as Error).message}` });
      proc.kill();
    }
  }
}
