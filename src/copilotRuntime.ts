// The client side of Copilot CLI's SDK runtime, `copilot --headless --no-auto-update --stdio` (docs/dev/copilot-chat.md,
// "Long-lived chat"): JSON-RPC 2.0 over the process's stdin and stdout, each message framed by a `Content-Length`
// header as vscode-jsonrpc frames them. It is what `@github/copilot-sdk` speaks; this is a small hand-written client of
// the few calls Chat here needs, so the extension carries no SDK, no native module and no protocol copy of its own.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { ChatChild } from './claudeChat';

/**
 * The runtime protocol versions Chat here has been tested with (`connect` reports one). Copilot CLI 1.0.116 to 1.0.123
 * speak 4; 1.0.93 spoke 3. Any other version gets the one-process-per-message mode instead, since the runtime's surface
 * is undocumented and may change shape with the version.
 */
export const TESTED_PROTOCOL_VERSIONS: readonly number[] = [4];

/** The runtime's command line: no auto-update (it would replace the binary under a running chat), stdio transport. */
export const RUNTIME_ARGS: readonly string[] = ['--headless', '--no-auto-update', '--stdio'];

/** The largest frame read; anything bigger is a broken stream, not a message. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * Splits a byte stream into JSON-RPC messages framed as `Content-Length: <n>\r\n\r\n<n bytes of JSON>`. Other header
 * lines (`Content-Type`) are ignored. A frame whose body is not JSON is skipped and reported, and reading goes on with
 * the next frame: one bad message must not end a chat. A header with no length cannot be skipped by size, so the
 * reader drops it and looks for the next header.
 */
export class FrameReader {
  private buf = Buffer.alloc(0);

  constructor(private readonly onBad: (why: string) => void = () => undefined) {}

  /** Adds `chunk` and returns every whole message it completes, in order. */
  push(chunk: Buffer | string): unknown[] {
    this.buf = Buffer.concat([this.buf, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
    const out: unknown[] = [];
    for (;;) {
      const head = this.buf.indexOf('\r\n\r\n');
      if (head < 0) {
        if (this.buf.length > MAX_FRAME_BYTES) {
          this.onBad('a header longer than any frame; dropped');
          this.buf = Buffer.alloc(0);
        }
        return out;
      }
      const header = this.buf.subarray(0, head).toString('ascii');
      const m = /(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header);
      const len = m ? Number(m[1]) : NaN;
      if (!Number.isSafeInteger(len) || len > MAX_FRAME_BYTES) {
        this.onBad(`a frame header with no usable Content-Length: ${JSON.stringify(header.slice(0, 80))}`);
        this.buf = this.buf.subarray(head + 4);
        continue;
      }
      if (this.buf.length < head + 4 + len) {
        return out;
      }
      const body = this.buf.subarray(head + 4, head + 4 + len).toString('utf8');
      this.buf = this.buf.subarray(head + 4 + len);
      try {
        out.push(JSON.parse(body));
      } catch {
        this.onBad(`a frame that is not JSON: ${JSON.stringify(body.slice(0, 80))}`);
      }
    }
  }
}

/** One JSON-RPC message, framed for the runtime's stdin. */
export function frame(message: unknown): string {
  const body = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
}

/** An error the runtime answered a request with, or the reason a request never got an answer. */
export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** JSON-RPC's "method not found", which an older runtime answers to `connect`. */
const METHOD_NOT_FOUND = -32601;

export interface RuntimeHandlers {
  /** A `session.event` notification: one session record, as events.jsonl holds it, or an ephemeral one. */
  onEvent: (sessionId: string | undefined, event: unknown) => void;
  log: (line: string) => void;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * One runtime process and the JSON-RPC conversation with it. Requests resolve with their `result` and reject with a
 * RuntimeError (the runtime's own error message, or that the process went away). Requests the runtime makes of the
 * client are answered "method not found": Chat here offers no client-side tools, file system or prompts. Every
 * `session.event` goes to onEvent; other notifications are skipped.
 */
export class CopilotRuntime {
  private readonly reader: FrameReader;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: RuntimeError) => void; method: string }>();
  private gone?: string;

  constructor(
    readonly child: ChatChild,
    private readonly handlers: RuntimeHandlers,
  ) {
    this.reader = new FrameReader((why) => handlers.log(`runtime: skipped ${why}`));
  }

  /** Feeds a chunk of the process's stdout. */
  data(chunk: Buffer | string): void {
    for (const msg of this.reader.push(chunk)) {
      try {
        this.message(msg);
      } catch (err) {
        // A handler's own failure must not stop the stream.
        this.handlers.log(`runtime: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The process is gone: every request still waiting fails with `why`, and no more are sent. */
  closed(why: string): void {
    this.gone ??= why;
    for (const [id, p] of this.pending) {
      this.pending.delete(id);
      p.reject(new RuntimeError(`${p.method}: ${why}`));
    }
  }

  get isClosed(): boolean {
    return this.gone !== undefined;
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.gone !== undefined) {
      return Promise.reject(new RuntimeError(`${method}: ${this.gone}`));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      if (!this.write({ jsonrpc: '2.0', id, method, params })) {
        this.pending.delete(id);
        reject(new RuntimeError(`${method}: the runtime's input is closed`));
      }
    });
  }

  /**
   * The `connect` handshake: the runtime's protocol version, or `ping`'s for a runtime that has no `connect`. Rejects
   * when neither names a version.
   */
  async handshake(): Promise<{ protocolVersion: number; version?: string }> {
    let reply: Record<string, unknown> | undefined;
    try {
      reply = obj(await this.request('connect', {}));
    } catch (err) {
      if (!(err instanceof RuntimeError) || err.code !== METHOD_NOT_FOUND) {
        throw err;
      }
      reply = obj(await this.request('ping', {}));
    }
    const protocolVersion = reply?.protocolVersion;
    if (typeof protocolVersion !== 'number') {
      throw new RuntimeError('the runtime did not report a protocol version');
    }
    return { protocolVersion, version: typeof reply?.version === 'string' ? reply.version : undefined };
  }

  private write(message: unknown): boolean {
    try {
      this.child.stdin?.write(frame(message));
      return !!this.child.stdin;
    } catch (err) {
      this.handlers.log(`runtime stdin: ${(err as Error).message}`);
      return false;
    }
  }

  private message(raw: unknown): void {
    const msg = obj(raw);
    if (!msg) {
      return;
    }
    const method = typeof msg.method === 'string' ? msg.method : undefined;
    if (msg.id !== undefined && msg.id !== null && method === undefined) {
      const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
      if (!p) {
        return;
      }
      this.pending.delete(msg.id as number);
      const error = obj(msg.error);
      if (error) {
        const text = typeof error.message === 'string' ? error.message : 'unknown error';
        p.reject(new RuntimeError(text, typeof error.code === 'number' ? error.code : undefined));
      } else {
        p.resolve(msg.result);
      }
      return;
    }
    if (method !== undefined && msg.id !== undefined && msg.id !== null) {
      this.handlers.log(`runtime asked for ${method}; not offered`);
      this.write({ jsonrpc: '2.0', id: msg.id, error: { code: METHOD_NOT_FOUND, message: `Unhandled method ${method}` } });
      return;
    }
    if (method === 'session.event') {
      const params = obj(msg.params);
      const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : undefined;
      this.handlers.onEvent(sessionId, params?.event);
    }
  }
}

/** A permission request as `permission.requested` carries it (`data.permissionRequest`); only the fields read here. */
export interface PermissionAsk {
  kind?: unknown;
  path?: unknown;
  fileName?: unknown;
  possiblePaths?: unknown;
  managedApprovalRequired?: unknown;
}

/** What the chat answers a permission request with: approve once, or decline as Copilot CLI's prompt mode does. */
export type PermissionAnswer = { kind: 'approve-once' } | { kind: 'user-not-available' };

/**
 * The answer a mode gives a permission request, so the long-lived chat runs tools exactly as the one-process-per-message
 * mode's flags do (copilotModeArgs). The runtime asks about every read too, even in the session's folder, which prompt
 * mode allows by rule; prompt mode never reaches outside the folder (no --allow-all-paths), so neither does this.
 *
 *   read   reads inside the folder
 *   edits  reads and file writes inside the folder (--allow-tool=write)
 *   all    those, shell commands whose paths are all inside the folder, MCP and custom tools, memory (--allow-all-tools)
 *
 * Everything else is declined with `user-not-available`, which Copilot CLI records as
 * `denied-no-approval-rule-and-could-not-request-from-user` and the model carries on, as in prompt mode. `reject` is
 * never sent: 1.0.123 ends the whole turn on it. URLs, hooks, extensions and kinds not known here are declined in
 * every mode, as is anything policy says a person must answer.
 */
export function permissionAnswer(mode: string, ask: PermissionAsk, inFolder: (p: string) => boolean): PermissionAnswer {
  const yes: PermissionAnswer = { kind: 'approve-once' };
  const no: PermissionAnswer = { kind: 'user-not-available' };
  if (ask.managedApprovalRequired === true) {
    return no;
  }
  const inside = (p: unknown) => typeof p === 'string' && p.trim() !== '' && inFolder(p);
  switch (ask.kind) {
    case 'read':
      return inside(ask.path) ? yes : no;
    case 'write':
      return (mode === 'edits' || mode === 'all') && inside(ask.fileName) ? yes : no;
    case 'shell': {
      const paths = Array.isArray(ask.possiblePaths) ? ask.possiblePaths : [];
      return mode === 'all' && paths.every(inside) ? yes : no;
    }
    case 'mcp':
    case 'custom-tool':
    case 'memory':
      return mode === 'all' ? yes : no;
    default:
      return no;
  }
}
