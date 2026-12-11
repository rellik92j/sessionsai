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

const KEY = /^[A-Z][A-Z0-9]{1,9}-\d+$/;
const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The branch in a signed name: what follows its first `@`, or undefined when there is none. */
export function branchOfName(name: string | undefined): string | undefined {
  const at = name ? name.indexOf('@') : -1;
  return at > 0 ? text(name!.slice(at + 1)) : undefined;
}

interface Pending {
  keys: string[];
  name?: string;
  claim: boolean;
  run?: string;
  at?: number;
}

/**
 * Collects a log's vault writes: `call` for each tool_use part, `result` for each tool_result part, and `done()` at the
 * end. A call counts once its result comes back without `is_error`; a refused claim (a lost race) counts for nothing.
 * Malformed input is skipped.
 */
export class VaultCalls {
  private readonly pending = new Map<string, Pending>();
  private readonly found = new Map<string, VaultWork>();

  get size(): number {
    return this.pending.size;
  }

  call(part: any, at: number | undefined, run?: string): void {
    const tool = vaultToolName(part?.name);
    const input = part?.input;
    if (!tool || typeof part.id !== 'string' || !input || typeof input !== 'object') {
      return;
    }
    const keys: string[] = (tool === 'add_comment' && Array.isArray(input.keys) ? (input.keys as unknown[]) : [input.key as unknown]).filter(
      (k: unknown): k is string => typeof k === 'string' && KEY.test(k),
    );
    if (!keys.length) {
      return;
    }
    const name = tool === 'claim' ? text(input.agent) : tool === 'add_comment' ? text(input.author) : tool === 'update_item' ? text(input.assignee) : undefined;
    // A comment signed with the default "me" names nobody.
    this.pending.set(part.id, { keys: [...new Set(keys)], name: name === 'me' ? undefined : name, claim: tool === 'claim', run, at });
  }

  result(part: any): void {
    const p = typeof part?.tool_use_id === 'string' ? this.pending.get(part.tool_use_id) : undefined;
    if (!p) {
      return;
    }
    this.pending.delete(part.tool_use_id);
    if (part.is_error) {
      return;
    }
    for (const key of p.keys) {
      const id = `${key}\0${p.run ?? ''}\0${p.name ?? ''}`;
      const w = this.found.get(id);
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
      if (this.found.size >= VAULT_WORK_CAP) {
        continue;
      }
      const branch = branchOfName(p.name);
      this.found.set(id, {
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

  /** Every write found, or undefined when there were none. Calls still waiting for a result are dropped. */
  done(): VaultWork[] | undefined {
    this.pending.clear();
    return this.found.size ? [...this.found.values()] : undefined;
  }
}
