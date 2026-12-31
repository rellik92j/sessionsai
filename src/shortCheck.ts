// What the short Claude Code processes share: Check now (usageCheck.ts), the chips' defaults probe (defaultsProbe.ts) and
// the `/` menu's probe (commandProbe.ts). Each starts `claude -p` in stream-json mode with no session, asks one thing
// and closes it (docs/dev/claude-stream-json.md sections 11, 16b and 18). Here are the settings they start with, how a
// reply and stderr are read, and how such a process is let go. No VS Code imports, so it can be unit-tested with plain
// Node.

import * as fs from 'fs';
import * as path from 'path';
import { ChatChild, getSettingsLine } from './claudeChat';
import { accountFromInitialize, keyHelperPending, LoginAccount } from './loginBilling';
import { initializeLine } from './slashCommands';

/**
 * A short check's own settings, for its process only. No hook runs. Nor does a command that signs in to a cloud provider
 * or supplies its credentials or request headers: it could open a browser, and the check needs none of it. Empty counts
 * as not set. `apiKeyHelper` is left alone: it is what says that the login is an API key, which also decides some of the
 * `/` menu, and a chat runs it too. Settings the organisation manages win over these.
 */
export const SHORT_CHECK_SETTINGS: Readonly<Record<string, unknown>> = {
  disableAllHooks: true,
  awsAuthRefresh: '',
  awsCredentialExport: '',
  gcpAuthRefresh: '',
  otelHeadersHelper: '',
  customHeadersHelper: '',
  proxyAuthHelper: '',
};

/**
 * An `apiKeyHelper` still running at the answer gets this long to finish, so one that saves a renewed token is not cut
 * off. Claude Code stays open meanwhile: it would leave the helper behind if it exited. Then both are killed.
 */
export const SHORT_CHECK_HELPER_MS = 5_000;

/** How often Claude Code is asked, during that time, whether the helper has finished. */
export const SHORT_CHECK_HELPER_ASK_MS = 500;

/** A check's own folder this old is no running check's, whichever window made it (removeOldCheckDirs). */
export const SHORT_CHECK_DIR_OLD_MS = 10 * 60_000;

/** The user's commands that Claude Code names on stderr when one fails, with the command's own words after it. */
const HELPER_NAMES = /\b(apiKeyHelper|awsAuthRefresh|awsCredentialExport|gcpAuthRefresh|otelHeadersHelper|customHeadersHelper|proxyAuthHelper)\b/;

export function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export type ControlReply = { requestId: unknown; ok: true; response: unknown } | { requestId: unknown; ok: false; error: string };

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

/**
 * A check's stderr by whole lines, for the output channel and a failure's reason (`last`). Once Claude Code says that one
 * of the user's commands failed, only that is said: the command's own words follow, on any number of lines, and may hold
 * a secret. Nothing is said while `quiet`: once the check has killed the process, a helper killed with it did not fail.
 */
export class CheckStderr {
  /** The last line said. */
  last?: string;
  private buf = '';
  private muted = false;

  constructor(
    private readonly log: (line: string) => void,
    private readonly quiet: () => boolean,
  ) {}

  add(text: string): void {
    const parts = (this.buf + text).split(/\r?\n/);
    this.buf = parts.pop() ?? '';
    parts.forEach((line) => this.line(line));
  }

  /** The process has gone: says what it wrote without a newline. */
  end(): void {
    this.line(this.buf);
    this.buf = '';
  }

  private line(raw: string): void {
    if (this.muted || this.quiet() || !raw.trim()) {
      return;
    }
    const helper = HELPER_NAMES.exec(raw)?.[1];
    this.muted = !!helper;
    this.last = helper ? `${helper} failed` : raw.trimEnd();
    this.log(this.last);
  }
}

/** Removes the empty folders under `root` that checks named with `prefix` and left there, once they are old. */
export function removeOldCheckDirs(root: string, prefix: string): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root).filter((name) => name.startsWith(prefix));
  } catch {
    // No temp folder to read: making the check's own folder says so.
  }
  for (const dir of names.map((name) => path.join(root, name))) {
    try {
      const st = fs.lstatSync(dir);
      if (st.isDirectory() && Date.now() - st.mtimeMs > SHORT_CHECK_DIR_OLD_MS) {
        fs.rmdirSync(dir);
      }
    } catch {
      // Still in use, not empty or not ours: left for a later check.
    }
  }
}

/** What a check has learned when it is over: the login, and the reply to get_settings if it asked for that. */
export interface CheckAnswers {
  account?: LoginAccount;
  settings?: ControlReply;
}

export interface CheckProcessOptions {
  /** What the log calls the check, "Usage check". */
  label: string;
  /** The start and the end of the ids of the requests sent while a helper is waited for. */
  id: string;
  n: number;
  log: (line: string) => void;
  /** How long after stdin is closed a process still there is killed. */
  exitMs: number;
  helperMs?: number;
  helperAskMs?: number;
}

/** A check's process, from its start until it has gone: let go once the check is over, or killed. */
export class CheckProcess {
  /** The check has killed it. */
  killed = false;
  private exited = false;
  private released = false;
  private helperWait = false;
  /** Whether the settings set an `apiKeyHelper`: undefined until they have been read, and when they don't say. */
  private helperSet: boolean | undefined;
  /** The login as `initialize` last named it. */
  private account: LoginAccount | undefined;
  private killTimer: ReturnType<typeof setTimeout> | undefined;
  private helperTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly settingsId: string;
  private readonly helperId: string;

  constructor(
    private readonly child: ChatChild,
    private readonly opts: CheckProcessOptions,
  ) {
    this.settingsId = `${opts.id}-settings-${opts.n}`;
    this.helperId = `${opts.id}-helper-${opts.n}`;
  }

  /** Ends the process at once, with no wait for a helper. */
  readonly kill = (): void => {
    if (this.exited) {
      return;
    }
    this.killed = true;
    clearTimeout(this.killTimer);
    clearTimeout(this.helperTimer);
    try {
      this.child.kill();
    } catch {
      // Already gone.
    }
  };

  /**
   * The check is over: lets the process go, once a key helper it runs has finished. After helperMs the process is killed
   * with what it started, since a helper would be left behind.
   */
  letGo(known: CheckAnswers): void {
    if (this.exited || this.released || this.killed) {
      return;
    }
    this.released = true;
    this.account = known.account;
    this.readSettings(known.settings);
    if (this.noHelperRuns()) {
      this.closeStdin();
      return;
    }
    this.helperWait = true;
    const ms = this.opts.helperMs ?? SHORT_CHECK_HELPER_MS;
    this.killTimer = setTimeout(() => {
      const after = `after ${Math.round(ms / 1000)}s more`;
      this.opts.log(
        this.helperRuns()
          ? `${this.opts.label}: apiKeyHelper was still running ${after}, so it was ended.`
          : `${this.opts.label}: an apiKeyHelper may still have been running ${after}, so Claude Code was ended with everything it had started.`,
      );
      this.kill();
    }, ms);
    this.askAccount();
    if (!known.settings && !this.helperRuns()) {
      this.ask(getSettingsLine(this.settingsId));
    }
  }

  /** Any control reply: taken here only when it is about a key helper that is waited for. */
  reply(reply: ControlReply): void {
    if (!this.helperWait || this.killed) {
      return;
    }
    if (reply.requestId === this.settingsId) {
      this.readSettings(reply);
    } else if (reply.requestId === this.helperId) {
      this.account = reply.ok ? accountFromInitialize(reply.response) : undefined;
      this.askAccount();
    } else {
      return;
    }
    if (this.noHelperRuns()) {
      this.helperWait = false;
      clearTimeout(this.helperTimer);
      this.closeStdin();
    }
  }

  /** Whether get_settings says a key helper is set. The reply holds the user's settings: nothing else is read or logged. */
  private readSettings(reply: ControlReply | undefined): void {
    const effective = reply?.ok ? obj(obj(reply.response)?.effective) : undefined;
    this.helperSet = effective && !!effective.apiKeyHelper;
  }

  /**
   * Only two things say that no key helper is running: settings without one, or a login that names the helper as its
   * key's source, which Claude Code does once the helper has ended, failed or not. With a cloud provider or a key from
   * the environment it starts the helper too, and never says when it has ended.
   */
  private noHelperRuns(): boolean {
    return this.helperSet === false || this.account?.apiKeySource === 'apiKeyHelper';
  }

  /** The login says that a key helper is set, or is known to be, and has not finished. */
  private helperRuns(): boolean {
    return keyHelperPending(this.account) && (!!this.helperSet || this.account?.tokenSource === 'apiKeyHelper');
  }

  /** The process has gone. False when that was known already. */
  gone(): boolean {
    if (this.exited) {
      return false;
    }
    this.exited = true;
    clearTimeout(this.killTimer);
    clearTimeout(this.helperTimer);
    return true;
  }

  /** Closes stdin, so the process exits by itself, and kills it if it has not after exitMs. */
  private closeStdin(): void {
    clearTimeout(this.killTimer);
    try {
      this.child.stdin?.end();
    } catch {
      // A closed pipe: the kill below still ends it.
    }
    this.killTimer = setTimeout(this.kill, this.opts.exitMs);
  }

  private askAccount(): void {
    this.helperTimer = setTimeout(() => this.ask(initializeLine(this.helperId)), this.opts.helperAskMs ?? SHORT_CHECK_HELPER_ASK_MS);
  }

  private ask(line: string): void {
    try {
      this.child.stdin?.write(line);
    } catch {
      // A closed pipe: the kill timer still ends the process.
    }
  }
}
