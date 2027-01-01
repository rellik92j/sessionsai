// The client side of Copilot CLI's SDK runtime, `copilot --headless --no-auto-update --stdio` (docs/dev/copilot-chat.md,
// "Long-lived chat"): JSON-RPC 2.0 over the process's stdin and stdout, each message framed by a `Content-Length`
// header as vscode-jsonrpc frames them. It is what `@github/copilot-sdk` speaks; this is a small hand-written client of
// the few calls Chat here needs, so the extension carries no SDK, no native module and no protocol copy of its own.
// No VS Code imports here, so it can be unit-tested with plain Node.

import { ChatChild } from './claudeChat';
import { asksToLeave } from './copilotSandbox';
import { diffPaths, pathKey, placePaths } from './diffPaths';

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

const LENGTH_NAME = 'Content-Length:';

/** The last `Content-Length: <n>` in a header block, wherever it starts (text that is not a frame may come before it). */
const LENGTH_FIELD = /Content-Length:[ \t]*(\d+)/gi;

/** Header lines and nothing else: what may come before Content-Length in a well-formed header block. */
const HEADER_LINES = /^(?:[!-9;-~]+:[^\r\n]*\r\n)*$/;

/**
 * Splits a byte stream into JSON-RPC messages framed as `Content-Length: <n>\r\n\r\n<n bytes of JSON>`. Other header
 * lines (`Content-Type`) are ignored. Nothing that goes wrong in the stream ends the reading, since every later reply
 * and event would be lost with it (one bad message must not end a chat); each is reported and dropped:
 *
 * - Text before a header (a stray line on stdout) is skipped: Content-Length is looked for anywhere in the header block.
 * - A header with no length cannot be skipped by size, so it is dropped and the next header looked for.
 * - A body that is not JSON (a wrong length, say) is dropped, and reading starts again at the next `Content-Length:`
 *   after its header, which may lie inside the bytes the wrong length took as the body.
 *
 * Chunks are kept as they come while a frame's body is still short, and joined once it is all there, so a large frame
 * arriving in many chunks costs one copy, not one per chunk.
 */
export class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;
  /** How many bytes the frame being read needs before parsing is worth trying again; 0 when that is not known. */
  private need = 0;

  constructor(private readonly onBad: (why: string) => void = () => undefined) {}

  /** Adds `chunk` and returns every whole message it completes, in order. */
  push(chunk: Buffer | string): unknown[] {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (bytes.length === 0) {
      return [];
    }
    this.chunks.push(bytes);
    this.size += bytes.length;
    if (this.size < this.need) {
      return [];
    }
    const buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.size);
    this.need = 0;
    const out: unknown[] = [];
    let off = 0;
    for (;;) {
      const head = buf.indexOf('\r\n\r\n', off);
      if (head < 0) {
        if (buf.length - off > MAX_FRAME_BYTES) {
          this.onBad('a header longer than any frame; dropped');
          off = buf.length;
        }
        break;
      }
      const header = buf.toString('latin1', off, head);
      let m: RegExpExecArray | null = null;
      for (const found of header.matchAll(LENGTH_FIELD)) {
        m = found;
      }
      const len = m ? Number(m[1]) : NaN;
      if (!m || !Number.isSafeInteger(len) || len > MAX_FRAME_BYTES) {
        this.onBad(`a frame header with no usable Content-Length: ${JSON.stringify(header.slice(0, 80))}`);
        off = head + 4;
        continue;
      }
      const before = header.slice(0, m.index);
      if (!HEADER_LINES.test(before)) {
        this.onBad(`text that is not a frame: ${JSON.stringify(before.slice(0, 80))}`);
      }
      const start = head + 4;
      if (buf.length < start + len) {
        this.need = start + len - off;
        break;
      }
      const body = buf.toString('utf8', start, start + len);
      try {
        out.push(JSON.parse(body));
        off = start + len;
      } catch {
        this.onBad(`a frame that is not JSON: ${JSON.stringify(body.slice(0, 80))}`);
        // A body too long may have taken the start of the next header with it: its tail stays, read as text before it.
        const next = buf.indexOf(LENGTH_NAME, start);
        off = next >= 0 ? next : Math.max(start, start + len - (LENGTH_NAME.length - 1));
      }
    }
    const rest = buf.subarray(off);
    this.chunks = rest.length ? [rest] : [];
    this.size = rest.length;
    return out;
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
  /** The result of a request the runtime makes of the client; undefined for one that is not offered. */
  onRequest?: (method: string, params: unknown) => unknown;
  log: (line: string) => void;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * One runtime process and the JSON-RPC conversation with it. Requests resolve with their `result` and reject with a
 * RuntimeError (the runtime's own error message, or that the process went away). Requests the runtime makes of the
 * client are answered by onRequest, or "method not found": Chat here offers no client-side tools, file system or prompts.
 * Every `session.event` goes to onEvent; other notifications are skipped.
 */
export class CopilotRuntime {
  private readonly reader: FrameReader;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: RuntimeError) => void; method: string; onReply?: (result: unknown) => void }>();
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

  /**
   * `onReply` is called as the request is answered with a result, before anything the runtime sent after that answer is
   * handled. The promise says so only later, when events that came in the same chunk have been handled too.
   */
  request(method: string, params: unknown, onReply?: (result: unknown) => void): Promise<unknown> {
    if (this.gone !== undefined) {
      return Promise.reject(new RuntimeError(`${method}: ${this.gone}`));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method, onReply });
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

  /** Closes the runtime's stdin (end of input, as when the client goes away); nothing more is written after it. */
  endInput(): void {
    if (this.inputEnded) {
      return;
    }
    this.inputEnded = true;
    try {
      this.child.stdin?.end();
    } catch (err) {
      this.handlers.log(`runtime stdin: ${(err as Error).message}`);
    }
  }

  private inputEnded = false;

  private write(message: unknown): boolean {
    if (this.inputEnded) {
      return false;
    }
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
        p.onReply?.(msg.result);
        p.resolve(msg.result);
      }
      return;
    }
    if (method !== undefined && msg.id !== undefined && msg.id !== null) {
      const result = this.handlers.onRequest?.(method, msg.params);
      if (result !== undefined) {
        this.write({ jsonrpc: '2.0', id: msg.id, result });
        return;
      }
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
  /** A write's files, `{ before?, after? }` each, of `{ path, content }`: one side missing for a new or deleted file. */
  fileEdits?: unknown;
  /** A write's unified diff, whose headers name its files too. */
  diff?: unknown;
  possiblePaths?: unknown;
  managedApprovalRequired?: unknown;
  /** The tool asks to run this outside its sandbox (asksToLeave). */
  requestSandboxBypass?: unknown;
  requestSandboxPermissive?: unknown;
  /** A shell request's commands, `{ identifier, readOnly }` each. */
  commands?: unknown;
  /** The web addresses a shell command may reach, `{ url }` each. */
  possibleUrls?: unknown;
  hasWriteFileRedirection?: unknown;
  /** Copilot CLI's own warning about a shell command. */
  warning?: unknown;
  /** Shell and write requests say whether they may be approved for the rest of the session; other kinds do not say. */
  canOfferSessionApproval?: unknown;
  /** An MCP request's server, and an MCP or custom tool request's tool. */
  serverName?: unknown;
  toolName?: unknown;
}

/**
 * What the chat answers a permission request with: approve once; decline as Copilot CLI's prompt mode does
 * (`user-not-available`: the model carries on); or `reject`, the user's own no. A `reject` with feedback is told to the
 * model as "The user rejected this tool call. User feedback: <feedback>". One with none ends the whole turn (seen with
 * 1.0.123), so only Stop sends it bare. `approvedInteractively` says a person approved it, on a card.
 */
export type PermissionAnswer = { kind: 'approve-once'; approvedInteractively?: true } | { kind: 'user-not-available' } | { kind: 'reject'; feedback?: string };

/**
 * `answer` as the runtime takes it for a request of `kind`. A hook's own question (`hook`) is answered in other words
 * than a tool's: Copilot CLI 1.0.123's terminal answers it `approved` or `denied-interactively-by-user`.
 */
export function wireAnswer(kind: unknown, answer: PermissionAnswer): Record<string, unknown> {
  if (kind === 'hook' && answer.kind === 'approve-once') {
    return { kind: 'approved' };
  }
  if (kind === 'hook' && answer.kind === 'reject') {
    return { ...answer, kind: 'denied-interactively-by-user' };
  }
  return { ...answer };
}

/**
 * Who gave an answer, as Copilot CLI's `decisionContext`. It shows its judge the earlier answers, and counts one labelled
 * as a person's as the user's own word. So `person` is only for what the user did on a card, never for an answer the chat
 * gave by itself: those go without a label, or with the judge's when its yes was used.
 *
 * An Allow goes without one too: in Assisted, 1.0.129 takes a person's yes to a file edit for the same edit later as well,
 * and runs that without asking, also when its judge says no. The user allowed it once.
 */
export type AnsweredBy = 'person' | 'judge';

export const DECISION_CONTEXT: Record<AnsweredBy, Readonly<Record<string, string>>> = {
  person: { source: 'human_response', outcome: 'prompted_user', surface: 'sdk', responseCapability: 'interactive' },
  judge: { source: 'assisted_approval', outcome: 'auto_approved', surface: 'sdk' },
};

/** The files a write request changes, as far as it says. */
export interface WriteTargets {
  /** Every path it names, `fileName` first. */
  paths: string[];
  /** Those its diff's headers name. */
  inDiff: string[];
  /** `paths` is all of them: `fileEdits` or the diff's headers gave the whole list. */
  complete: boolean;
  /** It names a file in a way not understood here, so there may be a path that `paths` lacks. */
  unread: boolean;
}

/**
 * Every path a write request names: its `fileName`, both sides of each of its `fileEdits` (a move has two), and its
 * diff's headers. Copilot CLI leaves `fileEdits` out when it has no complete text to send, and then only the headers
 * name a second file, or where a moved one comes from. A header path that may be from the root as well as from the
 * session's folder (placePaths) is `unread` even beside a good `fileEdits`, since it is none of the files there.
 */
export function writeTargets(ask: PermissionAsk): WriteTargets {
  const names: string[] = [];
  const add = (p: unknown): boolean => typeof p === 'string' && p.trim() !== '' && names.push(p) > 0;
  const named = add(ask.fileName);
  const edits = Array.isArray(ask.fileEdits) ? ask.fileEdits : [];
  let understood = ask.fileEdits == null || Array.isArray(ask.fileEdits);
  for (const raw of edits) {
    const sides = [obj(raw)?.before, obj(raw)?.after].filter((s) => s != null);
    const read = sides.map((s) => add(obj(s)?.path));
    understood &&= read.length > 0 && read.every(Boolean);
  }
  const diff = diffPaths(typeof ask.diff === 'string' ? ask.diff : '');
  const { paths: inDiff, placed } = placePaths(diff.paths, names);
  // The diff spells a Windows path with forward slashes: the same file is named once.
  const byFile = new Map<string, string>();
  for (const p of [...names, ...inDiff]) {
    const key = pathKey(p);
    if (!byFile.has(key)) {
      byFile.set(key, p);
    }
  }
  const listed = understood && edits.length > 0;
  const unread = !placed || (!listed && !diff.complete && (diff.unread || !understood));
  return { paths: [...byFile.values()], inDiff, complete: named && placed && (listed || diff.complete), unread };
}

const isPathIn = (inFolder: (p: string) => boolean) => (p: unknown) => typeof p === 'string' && p.trim() !== '' && inFolder(p);

/** Policy, or leaving the sandbox, wants a person to answer: no mode does it, nor the judge. */
const needsPerson = (ask: PermissionAsk): boolean => ask.managedApprovalRequired === true || asksToLeave(ask);

/** Whether `mode` shows a card for what it doesn't answer itself. */
export const asksOnCard = (mode: string): boolean => mode === 'ask' || mode === 'assisted';

/**
 * Whether the yes of Copilot CLI's judge may be used for a `permission.requested`'s `data`. Only on its own word that it
 * may, `canAcceptAssistedApproval` at exactly `true`: `hostAutoApprovalAllowed`, beside it, is true for a no as well. Never
 * for a hook's question, where that is true too: whoever wrote the hook wants a person asked.
 */
export function judgeAllows(data: unknown): boolean {
  const d = obj(data);
  const ask = obj(d?.permissionRequest);
  return !!ask && obj(d?.approvalPolicy)?.canAcceptAssistedApproval === true && ask.kind !== 'hook' && !needsPerson(ask);
}

/** The revision of SessionsAI's own rule for the request below; the runtime only takes an answer that names it. */
export const PRE_CHECK_REVISION = 1;

/**
 * The answer to `hostPolicy.preCheck`, which the runtime asks before it has its judge look at a request (Assisted). Yes,
 * so that no review is paid for, only to what Ask me approves without a card; `defer` to anything else.
 */
export function preCheckAnswer(params: unknown, inFolder: (p: string) => boolean): { decision: 'approve' | 'defer'; policyRevision: number } {
  const p = obj(params);
  const ask = obj(p?.permissionRequest);
  const answer = ask && p?.policyRevision === PRE_CHECK_REVISION ? permissionAnswer('ask', ask, inFolder) : 'ask';
  return { decision: answer !== 'ask' && answer.kind === 'approve-once' ? 'approve' : 'defer', policyRevision: PRE_CHECK_REVISION };
}

/**
 * The answer a mode gives a permission request. The runtime asks about every read too, even in the session's folder,
 * which prompt mode allows by rule. Read only, Allow edits and Allow all tools run tools exactly as the
 * one-process-per-message mode's flags do (copilotModeArgs); prompt mode never reaches outside the folder (no
 * --allow-all-paths), so neither do they.
 *
 *   ask       reads inside the folder; everything else is `ask`, for the user to answer on a card (SA-390)
 *   assisted  the same: `ask` is then first for Copilot CLI's judge (judgeAllows), and a card when it doesn't approve
 *   read      reads inside the folder
 *   edits     reads and file writes inside the folder (--allow-tool=write)
 *   all       those, shell commands whose paths are all inside the folder, MCP and custom tools, memory (--allow-all-tools);
 *             a hook's question is `ask`: its hook is there to have a person asked, and in `allow-all` the terminal asks too
 *
 * What the last three do not allow is declined with `user-not-available`, which Copilot CLI records as
 * `denied-no-approval-rule-and-could-not-request-from-user` and the model carries on, as in prompt mode. A hook's question
 * is declined in the first two. URLs, extensions and kinds not known here are declined in all three, as is anything else
 * policy says a person must answer, and a write that names a file in a way not understood here (writeTargets): it could be
 * one outside the folder. So is every request to leave the sandbox (asksToLeave), whatever it is for and wherever its paths
 * are. In Ask me and Assisted a person answers those, so they get a card. A request that names no kind is declined in every
 * mode.
 */
export function permissionAnswer(mode: string, ask: PermissionAsk, inFolder: (p: string) => boolean): PermissionAnswer | 'ask' {
  const yes: PermissionAnswer = { kind: 'approve-once' };
  const no: PermissionAnswer = { kind: 'user-not-available' };
  const inside = isPathIn(inFolder);
  const byPerson = needsPerson(ask);
  if (asksOnCard(mode)) {
    if (typeof ask.kind !== 'string' || !ask.kind) {
      return no;
    }
    return ask.kind === 'read' && inside(ask.path) && !byPerson ? yes : 'ask';
  }
  if (mode === 'all' && ask.kind === 'hook') {
    return 'ask';
  }
  if (byPerson) {
    return no;
  }
  switch (ask.kind) {
    case 'read':
      return inside(ask.path) ? yes : no;
    case 'write': {
      const { paths, unread } = writeTargets(ask);
      return (mode === 'edits' || mode === 'all') && inside(ask.fileName) && !unread && paths.every(inside) ? yes : no;
    }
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

/** The first path a read, write or shell request names that is outside the session's folder, for its card. */
export function outsidePath(ask: PermissionAsk, inFolder: (p: string) => boolean): string | undefined {
  const paths = ask.kind === 'read' ? [ask.path] : ask.kind === 'write' ? writeTargets(ask).paths : ask.kind === 'shell' && Array.isArray(ask.possiblePaths) ? ask.possiblePaths : [];
  return paths.find((p): p is string => typeof p === 'string' && p.trim() !== '' && !inFolder(p));
}

/** What "Allow for this session" on a card covers: the keys the chat remembers, and the words the card says it with. */
export interface SessionApproval {
  keys: string[];
  text: string;
}

/**
 * What "Allow for this session" on a card covers (SA-390). A later request is approved without a card when it could offer
 * this itself and every one of its keys was allowed. Undefined when the card has no such button: Copilot CLI does not
 * offer it for the request (`canOfferSessionApproval`), or it is a request worth asking about each time. Those are a read, a web
 * address or an unknown kind, anything outside the session's folder, a command that writes a file by redirection, reaches
 * a web address or comes with a warning, a command or a write that does not say every path it touches, and what policy or
 * the sandbox wants a person to answer.
 *
 * The chat keeps these itself rather than answering `approve-for-session`, so that picking another mode, or ending the
 * chat, ends them: the runtime would keep its own until it exits.
 *
 *   write        `write`: every file edit inside the folder
 *   shell        `shell:<identifier>` for each command in it, as Copilot CLI names it: with its subcommand for some
 *                (`git status`), the program alone for others (`node`), whatever that is given to run
 *   mcp          `mcp:<server>/<tool>`
 *   custom-tool  `custom-tool:<tool>`
 *   memory       `memory`
 */
export function sessionApproval(ask: PermissionAsk, inFolder: (p: string) => boolean): SessionApproval | undefined {
  if (ask.canOfferSessionApproval === false || ask.managedApprovalRequired === true || asksToLeave(ask)) {
    return undefined;
  }
  const name = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const inside = isPathIn(inFolder);
  switch (ask.kind) {
    case 'write': {
      const { paths, complete } = writeTargets(ask);
      return ask.canOfferSessionApproval === true && complete && paths.every(inside) ? { keys: ['write'], text: "file edits in the session's folder" } : undefined;
    }
    case 'shell': {
      const ids = (Array.isArray(ask.commands) ? ask.commands : []).map((c) => name((c as { identifier?: unknown } | null)?.identifier));
      const paths = Array.isArray(ask.possiblePaths) ? ask.possiblePaths : undefined;
      const urls = Array.isArray(ask.possibleUrls) ? ask.possibleUrls : [];
      if (
        ask.canOfferSessionApproval !== true ||
        !ids.length ||
        ids.includes(undefined) ||
        !paths?.every(inside) ||
        urls.length ||
        ask.hasWriteFileRedirection === true ||
        name(ask.warning)
      ) {
        return undefined;
      }
      const list = [...new Set(ids as string[])];
      return { keys: list.map((id) => `shell:${id}`), text: `anything run with ${list.join(' or ')}, unless Copilot CLI spots a path outside the session's folder in it` };
    }
    case 'mcp': {
      const server = name(ask.serverName);
      const tool = name(ask.toolName);
      return server && tool ? { keys: [`mcp:${server}/${tool}`], text: `the tool ${tool} of the MCP server ${server}` } : undefined;
    }
    case 'custom-tool': {
      const tool = name(ask.toolName);
      return tool ? { keys: [`custom-tool:${tool}`], text: `the tool ${tool}` } : undefined;
    }
    case 'memory':
      return { keys: ['memory'], text: "changes to Copilot's memory" };
    default:
      return undefined;
  }
}
