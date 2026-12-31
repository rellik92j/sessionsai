// The agent vault writes a session's log records (SA-437): which items it claimed, commented on or changed, under
// which name. Read in the same pass as the rest of the log, so it costs no extra read. No VS Code imports.

/**
 * One item a thread of a session wrote to through the agent vault's MCP tools, with a result that was not an error. One
 * entry per item, thread and name, however many writes it made.
 */
export interface VaultWork {
  key: string;
  /** The name the write was signed with: a claim's `agent`, a comment's `author`, an update's `assignee`. */
  name?: string;
  /** The part of `name` after its first `@` (`ext-worker@my-branch` gives `my-branch`). */
  branch?: string;
  /** A `vault_claim` that went through. */
  claim?: true;
  /** The subagent run's agent id; unset for the session's own thread. */
  run?: string;
  /** When it last wrote (ms since the epoch), from the record's timestamp. */
  at?: number;
  /** How many writes. */
  n: number;
}

/** At most this many entries per session, so a session that wrote to the whole vault stays small. */
export const VAULT_WORK_CAP = 200;

/** The tools that write to an item, by their name after `vault_`. Creating an item makes new work; it owns nothing. */
const WRITES = new Set(['claim', 'transition_item', 'update_item', 'add_comment', 'link_item', 'unlink_item', 'relabel_link']);

/**
 * An agent vault tool's short name (`claim`, `add_comment`) from its MCP tool name, or undefined for any other tool. The
 * server is `agent-vault` as SessionsAI and the protocol name it, or one whose name ends in it (a plugin's).
 */
export function vaultToolName(name: unknown): string | undefined {
  if (typeof name !== 'string') {
    return undefined;
  }
  const m = /^mcp__(?:[\w-]*?[_-])?agent[-_]vault__vault_([a-z_]+)$/.exec(name);
  return m && WRITES.has(m[1]) ? m[1] : undefined;
}

/** A server name SessionsAI and the protocol use (`agent-vault`), or one that ends in it (a plugin's). */
const SERVER = /^(?:[\w-]*?[_-])?agent[-_]vault$/;

/**
 * An agent vault tool's short name from a Copilot CLI tool call's record data, or undefined for any other tool. Copilot
 * CLI 1.0.123 logs the server and tool apart (`mcpServerName: "agent-vault"`, `mcpToolName: "vault_claim"`) beside the
 * joined `<server>-<tool>` name (`toolName` on `tool.execution_start`, `name` on an `assistant.message` tool
 * request). The separate fields are read first; the joined name only when they are missing. The server is matched by
 * the same rule as Claude Code's.
 */
export function copilotVaultToolName(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') {
    return undefined;
  }
  const d = data as Record<string, unknown>;
  if (typeof d.mcpServerName === 'string' && typeof d.mcpToolName === 'string') {
    const m = /^vault_([a-z_]+)$/.exec(d.mcpToolName);
    return SERVER.test(d.mcpServerName) && m && WRITES.has(m[1]) ? m[1] : undefined;
  }
  const joined = typeof d.toolName === 'string' ? d.toolName : d.name;
  if (typeof joined !== 'string') {
    return undefined;
  }
  const m = /^(?:[\w-]*?[_-])?agent[-_]vault-vault_([a-z_]+)$/.exec(joined);
  return m && WRITES.has(m[1]) ? m[1] : undefined;
}

const KEY = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The branch in a signed name: what follows its first `@`, or undefined when there is none. */
export function branchOfName(name: string | undefined): string | undefined {
  const at = name ? name.indexOf('@') : -1;
  return at > 0 ? text(name!.slice(at + 1)) : undefined;
}

/** One vault call as it counts once its result comes back: no text of it is kept. */
export interface VaultCall {
  id: string;
  keys: string[];
  name?: string;
  claim: boolean;
  at?: number;
}

/**
 * A vault call by its id, its short tool name (`vaultToolName`, `copilotVaultToolName`) and its arguments; undefined
 * for another tool's, or one that names no item.
 */
export function vaultCall(id: unknown, tool: string | undefined, input: any, at: number | undefined): VaultCall | undefined {
  if (!tool || typeof id !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) {
    return undefined;
  }
  const keys: string[] = (tool === 'add_comment' && Array.isArray(input.keys) ? (input.keys as unknown[]) : [input.key as unknown]).filter(
    (k: unknown): k is string => typeof k === 'string' && KEY.test(k),
  );
  if (!keys.length) {
    return undefined;
  }
  const name = tool === 'claim' ? text(input.agent) : tool === 'add_comment' ? text(input.author) : tool === 'update_item' ? text(input.assignee) : undefined;
  // A comment signed with the default "me" names nobody.
  return { id, keys: [...new Set(keys)], name: name === 'me' ? undefined : name, claim: tool === 'claim', at };
}

/** A vault call that went through, by the id Claude gave it. `run`: the subagent run that made it. */
export type VaultCallDone = Omit<VaultCall, 'claim'> & { claim?: true; run?: string };

/** The calls added up, one entry per item, thread and name; undefined when there are none. */
export function vaultWorkOf(calls: readonly VaultCallDone[]): VaultWork[] | undefined {
  const found = new Map<string, VaultWork>();
  for (const p of calls) {
    for (const key of p.keys) {
      const id = `${key}\0${p.run ?? ''}\0${p.name ?? ''}`;
      const w = found.get(id);
      if (w) {
        w.n++;
        if (p.claim) {
          w.claim = true;
        }
        if (p.at !== undefined && (w.at === undefined || p.at > w.at)) {
          w.at = p.at;
        }
        continue;
      }
      if (found.size >= VAULT_WORK_CAP) {
        continue;
      }
      const branch = branchOfName(p.name);
      found.set(id, {
        key,
        ...(p.name ? { name: p.name } : {}),
        ...(branch ? { branch } : {}),
        ...(p.claim ? { claim: true as const } : {}),
        ...(p.run ? { run: p.run } : {}),
        ...(p.at !== undefined ? { at: p.at } : {}),
        n: 1,
      });
    }
  }
  return found.size ? [...found.values()] : undefined;
}

/**
 * What a fork did in the vault itself: its work without the calls that its original's log has too. A fork's log starts
 * with the original's records, each tool call under the id it had, and no two calls share an id
 * (docs/dev/claude-fork.md section 6). With no `original` (no fork, or one whose original is gone) nothing tells the two
 * apart, so all of it is given.
 */
export function ownVaultWork(session: VaultCallsOf, original: VaultCallsOf | undefined): VaultWork[] | undefined {
  if (!session.vaultCalls || !original?.vaultCalls) {
    return session.vaultWork;
  }
  const copied = new Set(original.vaultCalls.map((c) => c.id));
  return vaultWorkOf(session.vaultCalls.filter((c) => !copied.has(c.id)));
}

/** The part of a session `ownVaultWork` reads. */
export interface VaultCallsOf {
  vaultWork?: VaultWork[];
  vaultCalls?: VaultCallDone[];
}

/**
 * Collects a log's vault writes: `call` for each Claude Code tool_use part and `result` for each tool_result part, or
 * `add` and `settle` for Copilot CLI's records, and `done()` at the end. A call counts once its result comes back
 * without an error; a refused claim (a lost race) counts for nothing. Malformed input is skipped.
 */
export class VaultCalls {
  private readonly pending = new Map<string, VaultCall & { run?: string }>();
  /** The calls that went through, in the order their results came. */
  readonly went: VaultCallDone[] = [];
  private readonly settled = new Set<string>();

  get size(): number {
    return this.pending.size;
  }

  call(part: any, at: number | undefined, run?: string): void {
    this.add(part?.id, vaultToolName(part?.name), part?.input, at, run);
  }

  /** One vault call by what `vaultCall` takes. */
  add(id: unknown, tool: string | undefined, input: any, at: number | undefined, run?: string): void {
    const call = vaultCall(id, tool, input, at);
    if (call) {
      this.wait(call, run);
    }
  }

  /**
   * One vault call. One already waiting, or one that already went through, under its id is left as it is, so a call a
   * log announces twice counts once.
   */
  wait(call: VaultCall, run?: string): void {
    if (!this.pending.has(call.id) && !this.settled.has(call.id)) {
      this.pending.set(call.id, { ...call, run });
    }
  }

  result(part: any): void {
    this.settle(part?.tool_use_id, !part?.is_error);
  }

  /** A call's outcome by its id: `ok` counts it; otherwise (a refused claim, an error) it counts for nothing. */
  settle(id: unknown, ok: boolean): void {
    const p = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (!p) {
      return;
    }
    this.pending.delete(id as string);
    // Only a call that went through is settled: one whose result was an error can come back (a resumed log repeats
    // the tool_use id with a later result) and still count.
    if (!ok) {
      return;
    }
    this.settled.add(id as string);
    const { claim, ...call } = p;
    this.went.push(claim ? { ...call, claim } : call);
  }

  /** Every write found, or undefined when there were none. Calls still waiting for a result are dropped. */
  done(): VaultWork[] | undefined {
    this.pending.clear();
    this.settled.clear();
    return vaultWorkOf(this.went);
  }
}
