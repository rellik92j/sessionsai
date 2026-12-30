// What a tool call does, by tool name across Claude Code, GitHub Copilot CLI and VS Code Chat: which ones change or
// read files, run shell commands or commit, and when a skill call counts as used. Shared by the parsers (for search
// filters), the handoff and the insights panel.
// No imports, so it can be used from anywhere and unit-tested with plain Node.

const WRITE_TOOLS = new Set(['write', 'create', 'create_file', 'copilot_createfile']);
const EDIT_TOOLS = new Set([
  'edit',
  'multiedit',
  'notebookedit',
  'str_replace',
  'apply_patch',
  'insert',
  'copilot_editfile',
  'copilot_replacestring',
  'copilot_multireplacestring',
  'copilot_insertedit',
  'copilot_applypatch',
]);
const READ_TOOLS = new Set(['read', 'view', 'read_file', 'copilot_readfile']);
const SHELL_TOOLS = new Set(['bash', 'powershell', 'shell', 'run_in_terminal', 'copilot_runinterminal']);

export type FileAccess = 'write' | 'edit' | 'read';

/** Kind of file access a tool call is, or undefined when it isn't one. */
export function fileAccess(name: string, input: Record<string, unknown> | undefined): FileAccess | undefined {
  const n = name.toLowerCase();
  if (n === 'str_replace_editor') {
    const cmd = input?.command;
    return cmd === 'view' ? 'read' : cmd === 'create' ? 'write' : 'edit';
  }
  if (WRITE_TOOLS.has(n)) {
    return 'write';
  }
  if (EDIT_TOOLS.has(n)) {
    return 'edit';
  }
  if (READ_TOOLS.has(n)) {
    return 'read';
  }
  return undefined;
}

/** The file a tool call names. */
export function filePathOf(input: Record<string, unknown> | undefined): string | undefined {
  for (const key of ['file_path', 'notebook_path', 'filePath', 'path']) {
    const v = input?.[key];
    if (typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return undefined;
}

export const isShellTool = (name: string) => SHELL_TOOLS.has(name.toLowerCase());

/** A shell command that runs `git commit`. */
export const isCommitCommand = (command: string) => /\bgit\b[^|;&\n]*\bcommit\b/.test(command);

/** A shell command that runs a git command that makes, replaces or drops commits, `git commit` among them. */
export const isHistoryCommand = (command: string) => /\bgit\b[^|;&\n]*\b(?:commit|merge|rebase|cherry-pick|revert|reset|am|pull)\b/.test(command);

/** A GitHub pull request's address, as `gh pr create` prints it. Global: use with `match`/`matchAll`. */
export const PR_URL = /https:\/\/github\.com\/[^\s/]+\/[^\s/]+\/pull\/\d+/g;

/** A shell command that runs `gh pr create`. */
export const isPrCreateCommand = (command: string) => /\bgh\s+pr\s+create\b/.test(command);

/**
 * The files an `apply_patch` patch adds, updates, deletes or moves to, in order (`*** Add File: <path>`,
 * `*** Update File: <path>`, `*** Delete File: <path>`, `*** Move to: <path>`).
 */
export function patchFiles(patch: string): string[] {
  const files: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): *(.+?) *$/gm)) {
    files.push(m[1]);
  }
  return files;
}

/** A file's path to compare by: either slash, and any letter case on a Windows drive. */
export const fileKey = (file: string) => {
  const f = file.replace(/\\/g, '/');
  return /^[A-Za-z]:/.test(f) ? f.toLowerCase() : f;
};

/**
 * The files one tool call changed: the rule Session details and the handoff share. None for a call that failed or was
 * declined. One with no result yet counts, as in the `file:` filter. `part.files` is what the parser found where the
 * arguments name no file of their own (a Copilot CLI `apply_patch`); otherwise it is the file they name, for a tool
 * that writes or edits.
 */
export function changedFilesOf(part: { name: string; args?: Record<string, string>; files?: string[]; result?: { isError?: boolean } }): string[] {
  if (part.result?.isError) {
    return [];
  }
  if (part.files) {
    return part.files;
  }
  const access = fileAccess(part.name, part.args);
  const file = access && access !== 'read' ? filePathOf(part.args) : undefined;
  return file ? [file] : [];
}

// When a skill tool call counts as used: it has an id, its result came back, and that result is not an error. A call
// for an unknown skill, one a hook or the user refused, and one still running are left out, and so is a call that
// names no skill. One helper per shape the call is read in.

/**
 * Claude Code `Skill` tool calls in a raw log, paired with their `tool_result` blocks by id. Feed it every `tool_use`
 * block with `call` and every `tool_result` block with `result`; `result` gives the skill's name, as logged, when that
 * call loaded it.
 */
export class SkillCalls {
  private readonly calls = new Map<string, string>();

  /** Calls still waiting for their result. */
  get size(): number {
    return this.calls.size;
  }

  /** Remembers a `Skill` call that has an id and names a skill (not a blank one); any other block is ignored. */
  call(block: any): void {
    const skill = block?.input?.skill;
    if (block?.type === 'tool_use' && block.name === 'Skill' && typeof block.id === 'string' && typeof skill === 'string' && skill.trim()) {
      this.calls.set(block.id, skill);
    }
  }

  /**
   * The skill a remembered call loaded, when `block` is that call's result and not an error. The call is forgotten
   * either way; a result for any other call gives undefined.
   */
  result(block: any): string | undefined {
    if (block?.type !== 'tool_result') {
      return undefined;
    }
    const skill = this.calls.get(block.tool_use_id);
    if (skill === undefined) {
      return undefined;
    }
    this.calls.delete(block.tool_use_id);
    return block.is_error ? undefined : skill;
  }
}

/**
 * Whether a Copilot CLI `tool.execution_complete` record's call succeeded: not `success: false` and no `error`. For a
 * `skill` call, also not `toolTelemetry.properties.found: "false"`, whatever `success` says. A successful load
 * reports `found: "true"` (seen in 1.0.122); how a name that was not found is reported is unverified, so both
 * `success: false` + `error` and `found: "false"` count as failures.
 */
export function copilotCallSucceeded(data: any, isSkill = false): boolean {
  if (data?.success === false || data?.error) {
    return false;
  }
  if (!isSkill) {
    return true;
  }
  const tel = data.toolTelemetry && typeof data.toolTelemetry === 'object' ? data.toolTelemetry : {};
  const props = tel.properties && typeof tel.properties === 'object' ? tel.properties : {};
  return props.found !== 'false' && props.found !== false;
}

/**
 * A parsed `skill` tool call (any source, any letter case) that names a skill and whose result came back without an
 * error. The parsers have already applied their source's rule to `result.isError`.
 */
export function skillCallLoaded(part: { name: string; args?: Record<string, string>; result?: { isError?: boolean } }): boolean {
  return part.name.toLowerCase() === 'skill' && !!part.args?.skill?.trim() && !!part.result && !part.result.isError;
}

/**
 * A file in a worktree under a repository's `.claude/worktrees/` (a subagent's, say) as the same file in that
 * repository; any other path as it is. Taken from the path alone, so it holds for a worktree that is gone.
 */
export const projectFileOf = (file: string) => file.replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+(?=[\\/])/gi, '');

export interface Commit {
  hash: string;
  branch: string;
  subject: string;
}

/** `[main 1a2b3c4] Subject` and `[main (root-commit) 1a2b3c4] Subject`, as git commit prints them. */
export const COMMIT_LINE = /^\[([^\s\]]+)(?: \([^)]*\))? ([0-9a-f]{7,40})\] (.+)$/gm;

/**
 * The subject of the message a `git commit` command passes inline: `-m "…"` or a heredoc (`-F - <<'EOF'`).
 * Undefined when the message comes from elsewhere (an editor, a file).
 */
export function commitSubject(command: string): string | undefined {
  const m = /\bcommit\b[^\n]*?(?:-m|--message)[ =](?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/.exec(command);
  if (m) {
    const msg = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
    return msg.split('\n')[0].trim() || undefined;
  }
  const h = /\bcommit\b[^\n]*<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*)/.exec(command);
  if (h) {
    const first = h[2].split('\n').find((l) => l.trim());
    return first && first.trim() !== h[1] ? first.trim() : undefined;
  }
  return undefined;
}

/**
 * The commits a `git commit` command that did not fail made, from what it printed. One made quietly (`git commit -q`)
 * prints nothing: then `quiet` is its subject, when the command gives it, for the caller to look up in the repository.
 */
export function commitsOf(command: string, output: string): { commits: Commit[]; quiet?: string } {
  const commits = [...output.matchAll(COMMIT_LINE)].map((m) => ({ branch: m[1], hash: m[2], subject: m[3].trim() }));
  return commits.length ? { commits } : { commits, quiet: commitSubject(command) };
}
