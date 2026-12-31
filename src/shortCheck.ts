// What the short Claude Code processes share: Check now (usageCheck.ts), the chips' defaults probe (defaultsProbe.ts) and
// the `/` menu's probe (commandProbe.ts). Each starts `claude -p` in stream-json mode with no session, asks one thing
// and closes it (docs/dev/claude-stream-json.md sections 11, 16b and 18). Here are the settings they start with, how a
// reply and stderr are read, and how such a process is let go. No VS Code imports, so it can be unit-tested with plain
// Node.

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

/**
 * Whether an `apiKeyHelper` may still be running when a check is over: `none`; `maybe`, and `initialize` tells once it
 * is not; or `ask`, when the settings have to be asked first whether one is set at all.
 */
export type HelperState = 'none' | 'maybe' | 'ask';

/** The same from an `initialize` reply's account (undefined for a reply without one, or a refusal). */
export function helperState(account: LoginAccount | undefined): HelperState {
  if (!keyHelperPending(account)) {
    return 'none';
  }
  // A token from the environment is named with or without a helper: only the settings tell.
  return account?.tokenSource === 'apiKeyHelper' ? 'maybe' : 'ask';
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

  /** The check is over: lets the process go, once a key helper it runs has finished (helperMs at most). */
  letGo(helper: HelperState): void {
    if (this.exited || this.released || this.killed) {
      return;
    }
    this.released = true;
    if (helper === 'none') {
      this.closeStdin();
      return;
    }
    this.helperWait = true;
    const ms = this.opts.helperMs ?? SHORT_CHECK_HELPER_MS;
    this.killTimer = setTimeout(() => {
      this.opts.log(`${this.opts.label}: apiKeyHelper was still running after ${Math.round(ms / 1000)}s more, so it was ended.`);
      this.kill();
    }, ms);
    if (helper === 'ask') {
      this.ask(getSettingsLine(this.settingsId));
    }
    this.askHelper();
  }

  /**
   * Any control reply: taken here only when it is about a key helper that is waited for. Claude Code names the helper's
   * key once it has ended, failed or not.
   */
  reply(reply: ControlReply): void {
    if (!this.helperWait || this.killed) {
      return;
    }
    let done: boolean;
    if (reply.requestId === this.settingsId) {
      // The reply holds the user's settings: nothing else of it is read or logged.
      done = !reply.ok || !obj(obj(reply.response)?.effective)?.apiKeyHelper;
    } else if (reply.requestId === this.helperId) {
      done = !reply.ok || !keyHelperPending(accountFromInitialize(reply.response));
      if (!done) {
        this.askHelper();
      }
    } else {
      return;
    }
    if (done) {
      this.helperWait = false;
      clearTimeout(this.helperTimer);
      this.closeStdin();
    }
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

  private askHelper(): void {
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
