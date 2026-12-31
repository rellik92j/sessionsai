// Pure parsing of GitHub Copilot CLI session logs
// (~/.copilot/session-state/<id>/events.jsonl, with workspace.yaml beside it).
// No VS Code imports here so it can be unit-tested with plain Node.

import * as path from 'path';
import {
  LoggedImage,
  SessionInfo,
  SubagentRun,
  TranscriptEntry,
  TranscriptPart,
  base64ImageUri,
  base64Size,
  imagesLabel,
  marksImages,
  numberedRecords,
  oneLine,
  parseTime,
  records,
  shortArgs,
  toolHint,
  truncate,
} from './sessionParser';
import {
  FileCalls,
  PR_URL,
  copilotCallSucceeded,
  fileAccess,
  fileKey,
  filePathOf,
  isCommitCommand,
  isPrCreateCommand,
  isShellTool,
  longCommand,
  patchFiles,
  skillCallLoaded,
} from './tools';
import { CopilotCall, CopilotUsageCollector, NANO_AIU_PER_USD } from './copilotUsage';
import { answerCopilotAsk, COPILOT_ASK_TOOL, loggedCopilotAsk } from './copilotQuestions';
import { copilotDenial } from './denyMessages';
import { SubagentProgress, toolStep } from './subagentProgress';
import { VaultCalls, copilotVaultToolName } from './vaultWork';

type ToolUsePart = Extract<TranscriptPart, { kind: 'tool_use' }>;

/**
 * Whether an error says Copilot CLI refused `model`: the text names that model and says it is not available (Copilot
 * CLI 1.0.116 said `Model "<id>" is not available.`, 1.0.122 `Execution failed: Model "<id>" is not available.`, for a
 * model the account does not have). Both must hold, so another error that happens to name the model, or a refusal of
 * some other model, is not taken for it. The model must appear as a whole name, case-insensitive: a refusal of
 * `gpt-5-mini` or `gpt-5.1` does not name `gpt-5` (ids are often prefixes of each other). A sentence's closing `.`
 * after the name still counts as the end of it.
 *
 * Terminal colour and other CSI escape sequences are taken out first, so a coloured id in plain error text still reads
 * as the id. When the text has Copilot CLI's own `Model "<id>" is not available` phrase, only the ids quoted in that
 * phrase count: `Model "y" is not available. Try gpt-5.` refuses y, not gpt-5. The whole-id search over the text is
 * the fallback for text without that phrase.
 */
export function refusesModel(text: string, model: string): boolean {
  if (!model) {
    return false;
  }
  const lower = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').toLowerCase();
  const want = model.toLowerCase();
  const quoted = [...lower.matchAll(/\bmodel\s+"([^"]+)"\s+is\s+not\s+available\b/g)].map((m) => m[1].trim());
  if (quoted.length) {
    return quoted.includes(want);
  }
  const id = want.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const named = new RegExp(`(?<![\\w.-])${id}(?![\\w-]|\\.[\\w-])`).test(lower);
  return named && /\b(not available|unavailable|not supported|not enabled|not allowed)\b/.test(lower);
}

/**
 * The name a user types for a Copilot CLI skill: `<plugin>:<skill>` for a plugin's skill (`/<plugin>:<skill>` in the
 * CLI), just `<plugin>` when the skill has its plugin's name, and the name as it is for any other skill. A `name` that
 * already starts with `<plugin>:` (any letter case) is not prefixed twice. Copilot CLI 1.0.122 logs a plugin skill's
 * short name in both `skill.invoked`'s `name` and the `skill` tool call's argument, with `pluginName` beside it.
 */
export function copilotSkillName(name: string, pluginName?: unknown): string {
  const n = name.trim();
  const plugin = typeof pluginName === 'string' ? pluginName.trim() : '';
  if (!n || !plugin) {
    return n;
  }
  const prefix = `${plugin.toLowerCase()}:`;
  const short = n.toLowerCase().startsWith(prefix) ? n.slice(prefix.length).trim() : n;
  return !short || short.toLowerCase() === plugin.toLowerCase() ? plugin : `${plugin}:${short}`;
}

/**
 * Every name a `skill` tool call may give for the skill a `skill.invoked` record names, trimmed and lowercased: the
 * record's own name, and for a plugin's skill also `<plugin>:<skill>`, the short name and the plugin name (a skill
 * with its plugin's name). Empty for an empty name.
 */
export function copilotSkillSpellings(name: string, pluginName?: unknown): string[] {
  const n = name.trim();
  if (!n) {
    return [];
  }
  const canonical = copilotSkillName(n, pluginName);
  const plugin = typeof pluginName === 'string' ? pluginName.trim() : '';
  if (!plugin) {
    return [n.toLowerCase()];
  }
  const short = canonical.toLowerCase() === plugin.toLowerCase() ? plugin : canonical.slice(plugin.length + 1);
  return [...new Set([n, canonical, short, `${plugin}:${short}`].map((s) => s.toLowerCase()))];
}

/**
 * Whether a `user.message`'s data is a hidden skill injection: the Copilot CLI 1.0.122 schema documents `source` as the
 * message's origin, "e.g. `skill-pdf` for hidden skill injection". Its `content` is the skill's text, which the user
 * never typed, so it is neither shown nor counted as a prompt (SA-363). Schema only: no log seen so far has one. An
 * `agent-<id>` source is isAgentMessage's; any other (`session-memory-rollover`) is left as it was.
 */
export function isHiddenSkillMessage(data: unknown): boolean {
  return sourceOfMessage(data).startsWith('skill-');
}

/**
 * Whether a `user.message`'s data is an inter-agent message: the 1.0.122 schema documents a `source` of
 * `agent-<agent-id>` for one. A subagent's own first message has one too, with `agentId` on the record (its brief,
 * shown as its run's prompt, SA-343). One with no `agentId` is some agent writing into the main conversation: it shows
 * as a message from another agent and is not counted as a prompt (SA-386). That case is from the schema only: no log
 * seen so far has it.
 */
export function isAgentMessage(data: unknown): boolean {
  return sourceOfMessage(data).startsWith('agent-');
}

/** The id an inter-agent message's `source` names (`agent-<id>`), or undefined. */
function agentMessageSender(data: unknown): string | undefined {
  const source = sourceOfMessage(data);
  return source.startsWith('agent-') && source.length > 6 ? source.slice(6) : undefined;
}

function sourceOfMessage(data: unknown): string {
  const source = data && typeof data === 'object' ? (data as { source?: unknown }).source : undefined;
  return typeof source === 'string' ? source.trim() : '';
}

/** Who an inter-agent message is shown as from when its source names no run the log started (else that run's name). */
const AGENT_MESSAGE_FROM = 'Another agent';

/**
 * The text of a block scalar (`|` literal or `>` folded, with any chomping or indentation indicator) whose header is
 * on `lines[start - 1]`: the indented lines from `start` on, up to the first non-blank line that is not indented (the
 * next top-level key). Returns the text, trimmed, and the index of the first line after the block.
 */
function readBlockScalar(lines: string[], start: number, header: string): { value: string; next: number } {
  const explicit = /[1-9]/.exec(header);
  let end = start;
  while (end < lines.length && (!lines[end].trim() || /^[ \t]/.test(lines[end]))) {
    end++;
  }
  // Trailing blank lines belong to the block only for chomping, which trimming discards anyway.
  const body = lines.slice(start, end);
  const firstText = body.find((l) => l.trim());
  const indent = explicit ? Number(explicit[0]) : firstText ? /^[ \t]*/.exec(firstText)![0].length : 0;
  const content = body.map((l) => (l.trim() ? l.slice(Math.min(indent, /^[ \t]*/.exec(l)![0].length)) : ''));
  let value: string;
  if (header.startsWith('>')) {
    // Folded: a single line break becomes a space, each blank line a line break; more-indented lines keep theirs.
    value = '';
    content.forEach((l, i) => {
      const prev = content[i - 1];
      if (i === 0) {
        value = l;
      } else if (!l) {
        value += '\n';
      } else if (!prev) {
        value += l;
      } else if (/^[ \t]/.test(l) || /^[ \t]/.test(prev)) {
        value += '\n' + l;
      } else {
        value += ' ' + l;
      }
    });
  } else {
    value = content.join('\n');
  }
  return { value: value.trim(), next: end };
}

/**
 * Top-level `key: value` pairs of a simple YAML file: plain, quoted and block (`|`, `>`, with chomping and indentation
 * indicators) scalars. Nested mappings, lists and comments are ignored.
 */
export function readYamlScalars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    let v = m[2].trim();
    // A block scalar header: `|` or `>`, then an optional indentation digit and chomping sign in either order, then
    // an optional comment. Copilot CLI writes a multi-line session name this way.
    const block = /^([|>](?:[1-9][+-]?|[+-][1-9]?)?)(?:[ \t]+#.*)?$/.exec(v);
    if (block) {
      const { value, next } = readBlockScalar(lines, i + 1, block[1]);
      i = next - 1;
      if (value) {
        out[m[1]] = value;
      }
      continue;
    }
    if (!v || v === '~' || v === 'null') {
      continue;
    }
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    } else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
      v = v.slice(1, -1).replace(/''/g, "'");
    } else {
      v = v.replace(/\s+#.*$/, '');
    }
    if (v) {
      out[m[1]] = v;
    }
  }
  return out;
}

/** The text of a tool result, which the CLI logs as a string or as `{ content, detailedContent }`. */
function resultText(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  if (result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    for (const key of ['content', 'detailedContent', 'text']) {
      if (typeof r[key] === 'string') {
        return r[key] as string;
      }
    }
    return JSON.stringify(result, null, 2);
  }
  return '';
}

/** The first pull request address in a `gh pr create` call's own output, or undefined when it has none. */
function createdPrUrl(result: any): string | undefined {
  const outputs = typeof result === 'string' ? [result] : [result?.content, result?.detailedContent];
  return outputs.map((o) => (typeof o === 'string' ? o.match(PR_URL)?.[0] : undefined)).find(Boolean);
}

function parseArgs(args: unknown): unknown {
  if (typeof args === 'string') {
    try {
      return JSON.parse(args);
    } catch {
      return { arguments: args };
    }
  }
  return args ?? {};
}

/** `file` in the session's folder `cwd`, by the rules of the system the log was written on, not of this one. */
function inFolder(file: string, cwd: string | undefined): string {
  const absolute = path.win32.isAbsolute(file) || path.posix.isAbsolute(file);
  return absolute || !cwd ? file : (/^[A-Za-z]:|\\/.test(cwd) ? path.win32 : path.posix).join(cwd, file);
}

/**
 * The files a patch changed: those it names, and those its result's `fileEdits: [{ path, kind }]` lists. A patch names
 * them from the session's folder and `fileEdits` in full, so one that both have is taken from `fileEdits` (found by the
 * end of its path when the log doesn't say the folder). Both are used, since some successful patches have no
 * `fileEdits`, and which of a move's two files it lists is unverified.
 */
function withFileEdits(named: readonly string[], fileEdits: unknown, cwd: string | undefined): string[] {
  const edited: string[] = (Array.isArray(fileEdits) ? fileEdits : []).map((e) => (typeof e?.path === 'string' ? e.path.trim() : '')).filter(Boolean);
  const files = new Map<string, string>();
  for (const file of named) {
    const full = inFolder(file, cwd);
    const end = `/${fileKey(file).replace(/^\.\//, '')}`;
    const same =
      edited.find((e) => fileKey(e) === fileKey(full)) ??
      (cwd ? undefined : edited.filter((e) => fileKey(e).endsWith(end)).sort((a, b) => a.length - b.length)[0]);
    files.set(fileKey(same ?? full), same ?? full);
  }
  for (const file of edited) {
    if (!files.has(fileKey(file))) {
      files.set(fileKey(file), file);
    }
  }
  return [...files.values()];
}

/**
 * The MCP server and tool a call's record names apart from the joined tool name: `mcpServerName` and `mcpToolName`, on
 * the message's tool request and on `tool.execution_start` (1.0.123). Undefined for any other tool, and for an MCP call
 * logged without a server's name (older Copilot CLI): the joined name does not say where the server's ends.
 */
function mcpOf(call: any): ToolUsePart['mcp'] {
  const { mcpServerName: server, mcpToolName: tool } = call ?? {};
  if (typeof server !== 'string' || !server.trim()) {
    return undefined;
  }
  return { server, ...(typeof tool === 'string' && tool.trim() ? { tool } : {}) };
}

/** `call` is the record the call was read from, for the MCP server it names. */
function toolUse(id: unknown, name: unknown, args: unknown, cwd: string | undefined, call: unknown): ToolUsePart {
  const mcp = mcpOf(call);
  const input = parseArgs(args) as any;
  // An MCP server's own tool can have the name too.
  const ask = name === COPILOT_ASK_TOOL && !mcp ? loggedCopilotAsk(input) : undefined;
  const access = fileAccess(String(name ?? ''), input);
  // A custom tool such as `apply_patch` takes the patch itself as a string argument.
  const patched = access && access !== 'read' && !filePathOf(input) && typeof input?.arguments === 'string' ? patchFiles(input.arguments) : [];
  return {
    kind: 'tool_use',
    id: typeof id === 'string' ? id : undefined,
    name: String(name ?? 'tool'),
    hint: toolHint(input),
    input: truncate(JSON.stringify(input, null, 2)),
    args: shortArgs(input),
    ...(ask ? { ask } : {}),
    ...(mcp ? { mcp } : {}),
    ...(patched.length ? { files: withFileEdits(patched, undefined, cwd) } : {}),
    ...longCommand(String(name ?? ''), input),
    diff:
      typeof input?.old_str === 'string' && typeof input?.new_str === 'string'
        ? { before: truncate(input.old_str), after: truncate(input.new_str) }
        : undefined,
  };
}

/** The image types a file attachment's extension names, for one logged with no `mimeType`. */
const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** The image type a path's extension names (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, any case), or undefined. */
export function imageTypeOfPath(path: string): string | undefined {
  const m = /\.[A-Za-z0-9]+$/.exec(path.trim());
  return m ? IMAGE_EXTENSIONS[m[0].toLowerCase()] : undefined;
}

/** Where a `session.binary_asset` record is in the log, and how many bytes it holds. */
type AssetRef = { line: number; offset: number; length: number; uuid?: string; mimeType?: string; bytes: number };

/**
 * The image attachments of a Copilot CLI `user.message`, in order (SA-341). Copilot CLI 1.0.93+ logs an attachment as
 * `{ type: "file", path, displayName }`, and once its bytes are interned also `assetId`, `mimeType` and `byteLength`,
 * the bytes themselves in a `session.binary_asset` record with that `assetId`. A `{ type: "blob", mimeType, data }`
 * holds them inline. A file attachment is an image when its `mimeType` says so, or, with none, when its path's
 * extension does; a blob when its `mimeType` does. Any other attachment (a text file, a folder, a selection, a GitHub
 * reference) and any entry that is not an object are skipped. `assetId` is resolved later (resolveCopilotImages), since
 * the asset may come after the message. `at` gives the prompt line's byte range, for an inline blob.
 */
function copilotPromptImages(attachments: unknown, line: number, uuid: unknown, at: () => { offset: number; length: number }): LoggedImage[] {
  if (!Array.isArray(attachments)) {
    return [];
  }
  const out: LoggedImage[] = [];
  attachments.forEach((a, block) => {
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      return;
    }
    const mime = typeof a.mimeType === 'string' ? a.mimeType.trim().toLowerCase() : '';
    const path = typeof a.path === 'string' && a.path.trim() ? a.path.trim() : undefined;
    let mediaType: string | undefined;
    if (a.type === 'file') {
      mediaType = mime ? (mime.startsWith('image/') ? mime : undefined) : path ? imageTypeOfPath(path) : undefined;
    } else if (a.type === 'blob') {
      mediaType = mime.startsWith('image/') ? mime : undefined;
    }
    if (!mediaType) {
      return;
    }
    const logged = typeof a.byteLength === 'number' && Number.isSafeInteger(a.byteLength) && a.byteLength >= 0 ? a.byteLength : 0;
    const image: LoggedImage = { line, block, offset: 0, length: 0, mediaType, bytes: logged, copilot: { prompt: line } };
    if (a.type === 'blob' && typeof a.data === 'string' && a.data) {
      Object.assign(image, at());
      image.bytes = base64Size(a.data);
      image.copilot!.inline = true;
      if (typeof uuid === 'string') {
        image.uuid = uuid;
      }
    } else if (typeof a.assetId === 'string' && a.assetId) {
      image.copilot!.assetId = a.assetId;
    }
    if (path) {
      image.copilot!.path = path;
    }
    out.push(image);
  });
  return out;
}

/**
 * Points each image whose bytes are an asset at that asset's record. One whose asset the log does not hold is left
 * with no log range, to be read from its file if it names one.
 */
function resolveCopilotImages(images: readonly LoggedImage[], assets: ReadonlyMap<string, AssetRef>): void {
  for (const image of images) {
    const assetId = image.copilot?.assetId;
    if (!assetId) {
      continue;
    }
    const asset = assets.get(assetId);
    if (!asset) {
      delete image.copilot!.assetId;
      continue;
    }
    image.line = asset.line;
    image.offset = asset.offset;
    image.length = asset.length;
    if (asset.uuid !== undefined) {
      image.uuid = asset.uuid;
    }
    image.bytes = asset.bytes || image.bytes;
    // The asset's type is the one its bytes are read as.
    if (asset.mimeType) {
      image.mediaType = asset.mimeType;
    }
  }
}

/**
 * One Copilot CLI prompt image (SA-341), as a `data:` URI, from the log line the parser found its bytes on: the
 * `session.binary_asset` record with its `assetId`, or the prompt's own record for an inline blob. Undefined when that
 * line no longer holds them (the log was rewritten: another record, id or asset there), or they are not an image the
 * transcript draws, not well-formed base64, or larger than `maxBytes`.
 */
export function copilotImageFromLogLine(lineText: string, image: LoggedImage, maxBytes = Infinity): string | undefined {
  const source = image.copilot;
  if (!source || (!source.assetId && !source.inline)) {
    return undefined;
  }
  let r: any;
  try {
    r = JSON.parse(lineText.trim());
  } catch {
    return undefined;
  }
  if (!r || typeof r !== 'object' || (image.uuid !== undefined && r.id !== image.uuid)) {
    return undefined;
  }
  const d = r.data && typeof r.data === 'object' ? r.data : undefined;
  if (!d) {
    return undefined;
  }
  if (source.assetId) {
    return r.type === 'session.binary_asset' && d.assetId === source.assetId ? base64ImageUri(d.mimeType, d.data, maxBytes) : undefined;
  }
  const a = r.type === 'user.message' && Array.isArray(d.attachments) ? d.attachments[image.block] : undefined;
  return a && typeof a === 'object' && a.type === 'blob' ? base64ImageUri(a.mimeType, a.data, maxBytes) : undefined;
}

/**
 * Extracts summary metadata for one Copilot CLI session. `workspaceYaml` is the session's
 * workspace.yaml, which holds its cwd, branch and generated summary.
 */
export function parseCopilotSession(text: string, filePath: string, id: string, workspaceYaml?: string): SessionInfo {
  const info: SessionInfo = {
    id,
    source: 'copilot-cli',
    key: `copilot-cli:${id}`,
    filePath,
    projectDir: '',
    title: '',
    titleSource: 'none',
    promptCount: 0,
    assistantCount: 0,
    peerMessageCount: 0,
    searchText: '',
  };
  const ws = workspaceYaml ? readYamlScalars(workspaceYaml) : {};
  const searchParts: string[] = [];
  // The facts the `file:`, `skill:` and `has:` search filters read, by the Claude Code parser's rules.
  const edits = new FileCalls();
  // Every skill name in first-seen order: record names as `copilotSkillName` gives them, tool-call names as called.
  const skills = new Set<string>();
  // Names from `skill.invoked` records, and every spelling of a recorded plugin skill (lowercased) to drop a tool
  // call's name for: the record already counted that use under the name a user types.
  const recordedSkills = new Set<string>();
  const pluginSkillAliases = new Set<string>();
  const seenCalls = new Set<string>();
  const commitCalls = new Set<string>();
  const prCalls = new Set<string>();
  const skillCalls = new Map<string, string>();
  let commitCount = 0;

  // The agent vault writes (SA-457): a call is announced by its `assistant.message` tool request and by its
  // `tool.execution_start`, with the run's `agentId` on both for a subagent's call, and counts once its
  // `tool.execution_complete` succeeds.
  const vaultCalls = new VaultCalls();

  const noteToolCall = (id: unknown, name: unknown, rawArgs: unknown, data?: unknown, at?: number, run?: unknown) => {
    const vaultTool = copilotVaultToolName(data);
    if (vaultTool) {
      vaultCalls.add(id, vaultTool, parseArgs(rawArgs), at, typeof run === 'string' && run ? run : undefined);
    }
    if (typeof id === 'string') {
      if (seenCalls.has(id)) {
        return;
      }
      seenCalls.add(id);
    }
    const toolName = typeof name === 'string' ? name : '';
    const parsed = parseArgs(rawArgs);
    const input = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    const access = fileAccess(toolName, input);
    if (access && access !== 'read') {
      const file = filePathOf(input);
      // A custom tool such as `apply_patch` takes the patch itself as a string argument.
      const patch = typeof rawArgs === 'string' ? rawArgs : typeof input.arguments === 'string' ? input.arguments : undefined;
      edits.call(id, [...(file ? [file] : []), ...(patch ? patchFiles(patch) : [])]);
    }
    // The `skill` tool: counted once its call succeeds, for CLIs that write no `skill.invoked` record. Only the
    // `skill` argument names the skill, as in the details panel: no real log has a call that gives it as `name`.
    if (toolName.toLowerCase() === 'skill' && typeof id === 'string') {
      const skill = typeof input.skill === 'string' ? input.skill : '';
      if (skill.trim()) {
        skillCalls.set(id, skill.trim());
      }
    }
    if (isShellTool(toolName) && typeof input.command === 'string' && typeof id === 'string') {
      if (isCommitCommand(input.command)) {
        commitCalls.add(id);
      }
      if (isPrCreateCommand(input.command)) {
        prCalls.add(id);
      }
    }
  };

  // The model the session was set to (selectedModel), "auto" included: session.start's, else the latest
  // session.model_change's. A `--model` the account does not have is written all the same, as a change (or, for a new
  // session, as session.start's selectedModel) followed by a session.error that refuses it and no turn (Copilot CLI
  // 1.0.122, SA-357). So a setting counts once a turn runs under it, or at the end of the log if nothing refused it;
  // a refused one is dropped, and `model` goes back to what it was before. The settings no turn has run under yet are
  // kept in order, so a refusal goes back to the one the session was on just before it: an earlier change no turn ran
  // under and nothing refused counts, as it would at the end of the log, rather than the last one a turn confirmed.
  // A setting a turn already ran under can be refused later too (the account loses the model): a resume with no
  // --model writes no change, only session.resume and the refusing session.error (SA-367). Then the setting goes back
  // to the one a turn ran under before it, or to auto if the session never ran on anything else; `model` stays the
  // model that last answered. That this pair reaches the log is inferred from SA-357's stdout, not seen in a log: a
  // log without it parses as before.
  type Pending = { selected: string; modelBefore: string | undefined; prev: Pending | undefined };
  let pending: Pending | undefined;
  // The settings turns ran under, oldest first, with no two in a row the same.
  let ranUnder: string[] = [];
  // The models Copilot CLI refused (lower-cased key, id as logged), less those a turn ran under since (SA-368): a chat
  // started on this session does not go back to one of them. `sessionModel` is the model the session runs a turn
  // under with no change: session.resume's selectedModel, then the change a turn confirmed.
  const refused = new Map<string, string>();
  let sessionModel: string | undefined;
  // SA-371: a model other than Auto was refused and no turn ran under one since; and a turn ran under Auto after it.
  let explicitRefused = false;
  let autoWorked = false;
  const isAuto = (m: string): boolean => m.toLowerCase() === 'auto';
  const propose = (model: string): void => {
    if (model.trim()) {
      pending = { selected: model.trim(), modelBefore: info.model, prev: pending };
    }
  };
  // `turn` false: the end of the log, where a change nothing refused counts, though no turn ran under it.
  const confirm = (turn = true): void => {
    if (pending) {
      info.selectedModel = pending.selected;
      sessionModel = pending.selected;
      if (ranUnder[ranUnder.length - 1] !== pending.selected) {
        ranUnder.push(pending.selected);
      }
      pending = undefined;
    }
    if (turn && sessionModel) {
      refused.delete(sessionModel.toLowerCase());
      if (isAuto(sessionModel)) {
        autoWorked = true;
      } else {
        explicitRefused = false;
      }
    }
  };

  const usage = new CopilotUsageCollector();
  // Each subagent run's name, by agent id, and the first message from another agent: who sent it is named after the
  // loop, since the run it names may be logged after it.
  const runNames = new Map<string, string>();
  let firstPeer: { sender: string | undefined; text: string } | undefined;

  for (const r of records(text)) {
    if (!r || typeof r !== 'object' || typeof r.type !== 'string') {
      continue;
    }
    usage.add(r);
    const d = r.data && typeof r.data === 'object' ? r.data : {};
    const t = parseTime(r.timestamp);
    if (t !== undefined) {
      info.startTime = info.startTime === undefined ? t : Math.min(info.startTime, t);
      info.lastTime = info.lastTime === undefined ? t : Math.max(info.lastTime, t);
    }
    switch (r.type) {
      case 'session.start': {
        const ctx = d.context && typeof d.context === 'object' ? d.context : {};
        if (typeof ctx.cwd === 'string') {
          info.cwd ??= ctx.cwd;
        }
        if (typeof ctx.branch === 'string' && ctx.branch) {
          info.gitBranch ??= ctx.branch;
        }
        if (typeof d.copilotVersion === 'string') {
          info.version = d.copilotVersion;
        }
        if (typeof d.selectedModel === 'string') {
          propose(d.selectedModel);
          info.model = d.selectedModel;
        }
        break;
      }
      case 'session.resume':
        if (typeof d.selectedModel === 'string' && d.selectedModel.trim()) {
          sessionModel = d.selectedModel.trim();
        }
        break;
      case 'session.model_change':
        if (typeof d.newModel === 'string') {
          propose(d.newModel);
        }
        // "auto" is resolved per turn; the assistant messages carry the model that answered.
        if (typeof d.newModel === 'string' && d.newModel !== 'auto') {
          info.model = d.newModel;
        }
        break;
      case 'session.error':
        if (typeof d.message === 'string') {
          const message = d.message;
          const candidates = [sessionModel, info.selectedModel];
          for (let p = pending; p; p = p.prev) {
            candidates.push(p.selected);
          }
          for (const m of candidates) {
            if (m && refusesModel(message, m)) {
              refused.set(m.toLowerCase(), m);
              if (!isAuto(m)) {
                explicitRefused = true;
                autoWorked = false;
              }
            }
          }
        }
        // A model Copilot CLI refused stays out of both (SA-357): the log records the change to it all the same.
        // A refusal can follow two changes to the same model (1.0.122 writes a second one for the reasoning effort).
        while (pending && typeof d.message === 'string' && refusesModel(d.message, pending.selected)) {
          info.model = pending.modelBefore;
          pending = pending.prev;
        }
        // No change left to blame: the setting a turn already ran under was refused, on a resume with no --model.
        if (!pending && info.selectedModel && typeof d.message === 'string' && refusesModel(d.message, info.selectedModel)) {
          const refused = info.selectedModel.toLowerCase();
          ranUnder = ranUnder.filter((m) => m.toLowerCase() !== refused);
          info.selectedModel = ranUnder[ranUnder.length - 1] ?? (refused === 'auto' ? undefined : 'auto');
        }
        break;
      case 'assistant.turn_start':
        confirm();
        break;
      case 'session.auto_mode_resolved':
        confirm();
        if (typeof d.chosenModel === 'string') {
          info.model = d.chosenModel;
        }
        break;
      case 'subagent.started': {
        const name = runDisplayName(d);
        if (typeof r.agentId === 'string' && r.agentId && name && !runNames.has(r.agentId)) {
          runNames.set(r.agentId, name);
        }
        break;
      }
      case 'user.message': {
        confirm();
        // `content` is what was typed; `transformedContent` adds the CLI's injected context.
        const content = typeof d.content === 'string' ? d.content.trim() : '';
        if (content && !isHiddenSkillMessage(d)) {
          // A subagent's prompt (`agentId`) is the main agent's brief, not one of the session's prompts; search still
          // finds it, as the transcript shows it on the subagent's card (SA-343). Another agent's message to the main
          // agent counts as a message from another agent, as Claude Code's peer messages do (SA-386).
          if (!r.agentId && isAgentMessage(d)) {
            info.peerMessageCount++;
            firstPeer ??= { sender: agentMessageSender(d), text: content };
          } else if (!r.agentId) {
            info.promptCount++;
            info.firstPrompt ??= content;
            info.lastPrompt = content;
          }
          searchParts.push(content);
        }
        break;
      }
      case 'assistant.message': {
        confirm();
        const content = typeof d.content === 'string' ? d.content.trim() : '';
        const tools = Array.isArray(d.toolRequests) ? d.toolRequests.length : 0;
        if ((content || tools) && !r.agentId) {
          info.assistantCount++;
        }
        if (content) {
          searchParts.push(content);
        }
        // A subagent may run on another model than the session's (SA-343).
        if (typeof d.model === 'string' && !r.agentId) {
          info.model = d.model;
        }
        for (const req of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
          if (req && typeof req === 'object') {
            noteToolCall(req.toolCallId, req.name, req.arguments, req, t, r.agentId);
          }
        }
        break;
      }
      case 'tool.execution_start':
        // Usually announced already by the assistant message's toolRequests.
        noteToolCall(d.toolCallId, d.toolName, d.arguments, d, t, r.agentId);
        break;
      case 'tool.execution_complete': {
        const id = typeof d.toolCallId === 'string' ? d.toolCallId : undefined;
        const ok = copilotCallSucceeded(d);
        edits.result(id, !ok);
        // Only what was really changed, so it counts for a failed call too.
        edits.call(undefined, withFileEdits([], d.fileEdits, undefined));
        vaultCalls.settle(id, ok);
        if (id && commitCalls.delete(id) && ok) {
          commitCount++;
        }
        const skill = id ? skillCalls.get(id) : undefined;
        if (id && skill !== undefined) {
          skillCalls.delete(id);
          if (copilotCallSucceeded(d, true)) {
            // The same name as its `skill.invoked` record, so one use is one entry in the set.
            skills.add(skill);
          }
        }
        if (id && prCalls.delete(id) && ok) {
          const url = createdPrUrl(d.result);
          const m = url && /^https:\/\/github\.com\/([^\s/]+\/[^\s/]+)\/pull\/(\d+)$/.exec(url);
          if (m) {
            info.prUrl = url;
            info.prRepository = m[1];
            info.prNumber = Number(m[2]);
          }
        }
        break;
      }
      // A skill the session used: typed as /name (`user-invoked`) or loaded by the model (`agent-invoked`).
      // A repeat use is `skill.invoked_ref`. A skill preloaded for a custom agent (`context-load`) was not
      // chosen for this session's work, and `session.skills_loaded` (the available list) is never counted.
      case 'skill.invoked':
      case 'skill.invoked_ref': {
        // A plugin's skill (`pluginName`) counts under `<plugin>:<skill>`; any other skill under its name.
        const name = typeof d.name === 'string' ? d.name.trim() : '';
        if (name && d.trigger !== 'context-load') {
          const canonical = copilotSkillName(name, d.pluginName);
          skills.add(canonical);
          recordedSkills.add(canonical);
          if (typeof d.pluginName === 'string' && d.pluginName.trim()) {
            copilotSkillSpellings(name, d.pluginName).forEach((alias) => pluginSkillAliases.add(alias));
          }
        }
        break;
      }
    }
  }
  // A change no turn ran under yet, and no refusal followed: what the session is set to all the same.
  confirm(false);
  if (refused.size) {
    info.refusedModels = [...refused.values()];
  }
  // Both facts, kept apart: a chat seeded from them still knows of a refusal that no Auto turn has followed yet.
  if (explicitRefused) {
    info.autoOnlyState = { explicitRefused, autoWorked };
  }

  info.changedFiles = [...new Set(edits.files())];
  // A tool call's name for a recorded plugin skill is that same use. A name a record gave (a project skill `doctor`
  // beside a plugin's `p:doctor`) stays its own skill. The filter is session-wide, not per use: the records carry no
  // toolCallId to pair them with a call. So a non-plugin skill seen only as a tool call, with no record, is dropped
  // when the session recorded a plugin skill with the same short name. On 1.0.122 every successful use writes a
  // record, so this does not happen there.
  info.skills = [...skills].filter((s) => recordedSkills.has(s) || !pluginSkillAliases.has(s.toLowerCase()));
  info.commitCount = commitCount;
  const vaultWork = vaultCalls.done();
  if (vaultWork) {
    info.vaultWork = vaultWork;
  }
  // Tokens and an estimated cost (copilotUsage.ts); none when the log records no usage, rather than $0.
  const summary = usage.summary();
  if (summary) {
    info.usage = summary;
    info.requestCosts = usage.requestCosts();
  }

  if (typeof ws.cwd === 'string') {
    info.cwd = ws.cwd;
  }
  if (ws.branch) {
    info.gitBranch = ws.branch;
  }
  info.searchText = searchParts.join('\n');
  if (firstPeer) {
    info.firstPeerMessage = { from: (firstPeer.sender && runNames.get(firstPeer.sender)) || AGENT_MESSAGE_FROM, text: firstPeer.text };
  }

  // `name` is generated from the first prompt unless the user renamed the session (`user_named: true`).
  const generated = ws.name ?? ws.summary;
  if (ws.name && ws.user_named === 'true') {
    info.title = oneLine(ws.name);
    info.titleSource = 'custom';
  } else if (generated) {
    info.title = oneLine(generated);
    info.titleSource = 'ai';
  } else if (info.firstPrompt) {
    info.title = oneLine(info.firstPrompt);
    info.titleSource = 'prompt';
  } else if (info.firstPeerMessage) {
    // As a Claude Code session started by a message from another session is named.
    info.title = oneLine(`${info.firstPeerMessage.from}: ${info.firstPeerMessage.text}`);
    info.titleSource = 'prompt';
  } else {
    info.title = '(empty session)';
  }
  return info;
}

/** What the transcript reads of a Copilot CLI session (parseCopilotTranscript). */
export interface CopilotTranscriptOptions {
  /**
   * One subagent run's own view (SA-343): only the records with this `agentId`, its prompt as the prompt, its messages
   * and tool calls as the replies, and the runs it started itself as their cards. Without it, the main agent's view.
   */
  agentId?: string;
  /** Filled with each subagent run's progress, by agent id, from the same pass over the log. */
  progress?: Map<string, SubagentProgress>;
  /**
   * Filled with the address of each pull request opened with `gh pr create`, by the rule of the session's `prUrl`: in
   * the main agent's view by any agent, in a run's own view by that run.
   */
  pullRequests?: Set<string>;
}

/**
 * One subagent run in a Copilot CLI log (SA-343), from its `subagent.*` records, the `task` call that started it, and
 * the records it wrote itself, which carry its `agentId` and sit inline in the session's own events.jsonl.
 */
interface CopilotRun {
  agentId: string;
  toolCallId?: string;
  /** agentName / agentType: "general-purpose", "explore", or a custom agent's name. */
  agentType?: string;
  /** What a message it sends to the main agent is shown as from (runDisplayName). */
  displayName?: string;
  description?: string;
  background: boolean;
  prompt?: string;
  /** Its latest message with text: what it said last, the reply when its call's result is not logged. */
  lastText?: string;
  /** Its `task` call's result, as the main agent got it. */
  result?: string;
  /** `subagent.completed`, `subagent.failed`, or its call's result came: it ran its course. */
  ended: boolean;
  /** Cancelled (`cancelled: true`), or its call was interrupted: it stopped before it replied. */
  stopped: boolean;
  /** `subagent.failed`'s error. */
  error?: string;
  startedAt?: string;
  endedAt?: string;
  entry?: TranscriptEntry;
  tools: Set<string>;
  step?: string;
  inputTokens: number;
  outputTokens: number;
  latestTokens: number;
  /** `subagent.completed`'s own count of the tool calls it made. */
  totalToolCalls?: number;
  model?: string;
  effort?: string;
}

/** A Copilot CLI subagent run's progress, as subagentProgress gives a Claude Code run's from its own log. */
function runProgress(run: CopilotRun): SubagentProgress {
  return {
    inputTokens: run.inputTokens,
    outputTokens: run.outputTokens,
    latestTokens: run.latestTokens,
    toolUses: Math.max(run.tools.size, run.totalToolCalls ?? 0),
    ...(run.step ? { step: run.step } : {}),
    finished: run.ended,
    ...(run.stopped ? { stopped: true as const } : {}),
    ...(run.model ? { model: run.model } : {}),
    ...(run.effort ? { effort: run.effort } : {}),
  };
}

/** A subagent card's name: a named agent's type, or none for a built-in one-off agent (shown as "Subagent"). */
const runName = (type: string | undefined) => (type && type !== 'general-purpose' ? type : undefined);

/** What a `subagent.started` record calls its run, for a message it sends: its display name, else a named agent's type. */
function runDisplayName(d: any): string | undefined {
  return str(d?.agentDisplayName)?.trim() ?? runName(str(d?.agentType)?.trim() ?? str(d?.agentName)?.trim());
}

/**
 * One subagent run of a Copilot CLI session, by agent id (SA-343), for its own tab: `file` is the session's log, which
 * holds the run's records too. Undefined when the log does not name the run.
 */
export function findCopilotSubagentRun(text: string, file: string, agentId: string): SubagentRun | undefined {
  // The `task` calls' arguments by call id, for the run's description, prompt and mode when its records lack them.
  const calls = new Map<string, any>();
  let run: SubagentRun | undefined;
  let callId: string | undefined;
  for (const r of records(text)) {
    if (!r || typeof r !== 'object') {
      continue;
    }
    const d = r.data && typeof r.data === 'object' ? r.data : {};
    if (r.type === 'tool.execution_start' && typeof d.toolCallId === 'string' && d.arguments) {
      calls.set(d.toolCallId, parseArgs(d.arguments));
    } else if (r.type === 'subagent.started' && r.agentId === agentId && !run) {
      const type = str(d.agentType) ?? str(d.agentName);
      run = { agentId, file, agentType: type ?? 'general-purpose', isBuiltIn: !runName(type) };
      callId = str(d.toolCallId);
      if (callId) {
        run.toolUseId = callId;
      }
      if (str(d.agentDescription)) {
        run.description = d.agentDescription;
      }
      if (d.executionMode === 'background') {
        run.background = true;
      }
    } else if (r.type === 'user.message' && r.agentId === agentId && run && !run.prompt && str(d.content)) {
      run.prompt = d.content;
    }
  }
  const args = callId ? calls.get(callId) : undefined;
  if (run && args) {
    run.description ??= str(args.description);
    run.prompt ??= str(args.prompt);
    if (args.mode === 'background') {
      run.background = true;
    }
  }
  return run;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);

/**
 * Builds a readable transcript of a Copilot CLI session. Streaming deltas and reasoning are skipped. A subagent's
 * records (`agentId`) are kept out of the main view: each run shows as one card where its `task` call is, and its own
 * view (`options.agentId`) shows the rest.
 */
export function parseCopilotTranscript(text: string, options: CopilotTranscriptOptions = {}): TranscriptEntry[] {
  const view = typeof options.agentId === 'string' && options.agentId ? options.agentId : undefined;
  const entries: TranscriptEntry[] = [];
  // Every subagent run the log names, by agent id, and by the `task` call that started it.
  const runs = new Map<string, CopilotRun>();
  const runOfCall = new Map<string, CopilotRun>();
  const runFor = (agentId: string): CopilotRun => {
    let run = runs.get(agentId);
    if (!run) {
      run = { agentId, background: false, ended: false, stopped: false, tools: new Set(), inputTokens: 0, outputTokens: 0, latestTokens: 0 };
      runs.set(agentId, run);
    }
    return run;
  };
  const toolUses = new Map<string, ToolUsePart>();
  /** The arguments of the calls that ask the user, which their results are read with. */
  const asked = new Map<ToolUsePart, unknown>();
  // Successful `skill` calls not yet paired with the `skill.invoked` record that follows them, oldest first.
  const skillCalls: ToolUsePart[] = [];
  // Prompts the user wrote, as opposed to a message the CLI wrote (`user.message` with a `source`; another agent's
  // "agent-<id>" shows as its own row, and a hidden skill injection's "skill-<name>" is not even shown).
  const prompts = new Set<TranscriptEntry>();
  // Messages from other agents (SA-386), with the agent id their source names, to name the sender once every run is read.
  const agentMessages: { part: TranscriptPart & { kind: 'text' }; sender: string | undefined }[] = [];
  // The latest prompt, while nothing has answered it yet: a skill the user invokes is loaded before the model runs.
  let openPrompt: TranscriptEntry | undefined;
  // The session's folder, which a patch names its files from. A resume can move it.
  let cwd: string | undefined;
  // A user-invoked skill logged before its prompt, kept for the next one.
  let pendingSkill: { name: string; spellings: string[] } | undefined;
  // Every name a `skill` call may give for a prompt's typed skill, lowercased (copilotSkillSpellings).
  const typedSpellings = new Map<TranscriptEntry, string[]>();
  // What answering each typed prompt took: the main agent's requests until the next typed prompt, as for Claude Code
  // (TurnStats). A subagent's requests count in the session's usage only. A prompt whose requests the log does not
  // itemize (a segment with totals only) gets no figure.
  const usage = new CopilotUsageCollector();
  type Turn = { entry: TranscriptEntry; start?: number; last?: number; over?: boolean; nano: number; requests: number; output: number };
  const turns: Turn[] = [];
  let turn: Turn | undefined;
  // The main agent is done with its reply: its last message called no tool and its last step ended, or it was stopped.
  // Copilot CLI goes on by itself when something in the background ends later (a `system.notification`, with nothing
  // typed). What that costs is still the prompt's, but its time is not: it would count the whole wait in between.
  let called = false;
  let replied = false;

  // Which logged message each assistant part came from, so a card placed late can split its call's entry there.
  const messageOf = new WeakMap<TranscriptPart, number>();
  const messageTimes: (string | undefined)[] = [];
  const pushAssistant = (timestamp: string | undefined, parts: TranscriptPart[]) => {
    openPrompt = undefined;
    messageTimes.push(timestamp);
    for (const p of parts) {
      messageOf.set(p, messageTimes.length - 1);
    }
    const prev = entries[entries.length - 1];
    if (prev?.role === 'assistant') {
      prev.parts.push(...parts);
    } else {
      entries.push({ role: 'assistant', timestamp, parts });
    }
  };

  // The prompts' images (SA-341), and the image assets by assetId, resolved against each other after the loop.
  const images: LoggedImage[] = [];
  const assets = new Map<string, AssetRef>();
  // Byte positions in the log, counted only up to the lines that hold image bytes, so a log without any costs nothing
  // more (as parseTranscript does).
  let bytesTo = { char: 0, byte: 0 };
  const byteAt = (char: number) => {
    bytesTo = { char, byte: bytesTo.byte + Buffer.byteLength(text.slice(bytesTo.char, char), 'utf8') };
    return bytesTo.byte;
  };

  /**
   * A run's card, right after the `task` call that started it, past the cards of the other runs it started alongside.
   * Usually that is the end of the transcript so far; a run first named by a later record goes back to its call. By
   * then the main agent's later messages may have joined the call's entry: they move to a new entry after the card, so
   * the card still comes before the answer that used its result.
   */
  const placeRun = (run: CopilotRun, ts: string | undefined) => {
    if (run.entry) {
      return;
    }
    run.entry = { role: 'subagent', timestamp: ts, parts: [] };
    const call = run.toolCallId ? toolUses.get(run.toolCallId) : undefined;
    let at = call ? entries.findIndex((e) => e.parts.includes(call)) : -1;
    if (at < 0) {
      entries.push(run.entry);
      openPrompt = undefined;
      return;
    }
    const held = entries[at];
    if (held.role === 'assistant') {
      // The calls made in the same message stay with it, so runs started together still show side by side.
      const message = messageOf.get(call!);
      let cut = held.parts.indexOf(call!) + 1;
      while (cut < held.parts.length && messageOf.get(held.parts[cut]) === message) {
        cut++;
      }
      if (cut < held.parts.length) {
        const later = held.parts.splice(cut);
        const first = messageOf.get(later[0]);
        entries.splice(at + 1, 0, { role: 'assistant', timestamp: first !== undefined ? messageTimes[first] : held.timestamp, parts: later });
      }
    }
    at++;
    while (entries[at]?.role === 'subagent') {
      at++;
    }
    entries.splice(at, 0, run.entry);
    if (at === entries.length - 1) {
      openPrompt = undefined;
    }
  };
  /** What a subagent's own record tells of its run: its prompt, what it said last, its tool calls and its requests. */
  const noteRun = (run: CopilotRun, r: any, d: any, ts: string | undefined, call: CopilotCall | undefined) => {
    if (call) {
      run.inputTokens += call.promptTokens;
      run.outputTokens += call.tokens.output;
      run.latestTokens = call.promptTokens + call.tokens.output;
      run.model = call.model;
      run.effort = call.effort ?? run.effort;
    }
    const step = (id: unknown, name: unknown, args: unknown) => {
      if (typeof id === 'string') {
        run.tools.add(id);
      }
      run.step = toolStep(String(name ?? 'tool'), parseArgs(args));
    };
    switch (r.type) {
      case 'user.message':
        run.prompt ??= str(d.content);
        break;
      case 'assistant.message': {
        if (str(d.content)) {
          run.lastText = d.content;
          run.step = 'Writing…';
        }
        for (const req of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
          if (req && typeof req === 'object') {
            step(req.toolCallId, req.name, req.arguments);
          }
        }
        if (!call && str(d.model)) {
          run.model ??= d.model;
        }
        break;
      }
      case 'tool.execution_start':
        if (typeof d.toolCallId !== 'string' || !run.tools.has(d.toolCallId)) {
          step(d.toolCallId, d.toolName, d.arguments);
        }
        break;
    }
    run.startedAt ??= ts;
  };
  /** A `subagent.*` record: the run started (its card goes after its call, in the view that made the call) or ended. */
  const subagentRecord = (run: CopilotRun, type: string, d: any, ts: string | undefined) => {
    switch (type) {
      case 'subagent.started': {
        run.toolCallId ??= str(d.toolCallId);
        run.agentType ??= str(d.agentType) ?? str(d.agentName);
        run.displayName ??= runDisplayName(d);
        run.description ??= str(d.agentDescription);
        run.background ||= d.executionMode === 'background';
        run.startedAt = ts ?? run.startedAt;
        if (run.toolCallId) {
          runOfCall.set(run.toolCallId, run);
          if (toolUses.has(run.toolCallId)) {
            placeRun(run, ts);
          }
        }
        break;
      }
      case 'subagent.configured':
        run.effort ??= str(d.reasoningEffort);
        break;
      case 'subagent.completed':
      case 'subagent.failed':
        // A run whose start was not logged is tied to its call here.
        if (!run.toolCallId && str(d.toolCallId) && !runOfCall.has(d.toolCallId)) {
          run.toolCallId = d.toolCallId;
          runOfCall.set(d.toolCallId, run);
          if (toolUses.has(d.toolCallId)) {
            placeRun(run, ts);
          }
          const back = returned.get(d.toolCallId);
          if (back) {
            returned.delete(d.toolCallId);
            applyReturn(run, back.d, back.ok, back.ts);
          }
        }
        run.ended = true;
        run.endedAt = ts;
        if (d.cancelled === true) {
          run.stopped = true;
        }
        if (type === 'subagent.failed') {
          run.error = str(d.error) ?? 'unknown error';
        }
        if (typeof d.totalToolCalls === 'number' && d.totalToolCalls >= 0) {
          run.totalToolCalls = d.totalToolCalls;
        }
        break;
    }
  };
  // `task` calls that returned before any record named their run, by call id: a later `subagent.completed` may name it.
  type Returned = { call: ToolUsePart; d: any; ok: boolean; ts: string | undefined };
  const returned = new Map<string, Returned>();
  /** A `task` call returned: what it says of the run it started, kept for later when no run is tied to it yet. */
  const taskReturned = (call: ToolUsePart, d: any, ok: boolean, ts: string | undefined) => {
    const run = runOfCall.get(call.id!);
    if (run) {
      applyReturn(run, d, ok, ts);
    } else if (call.name === 'task') {
      returned.set(call.id!, { call, d, ok, ts });
    }
  };
  /**
   * A `task` call no record ties a run to (a log with no subagent.* records for it): the run its telemetry names, if
   * that run's records are here, or else the one run not tied to a call that was given the call's prompt, or else a
   * card from the call alone.
   */
  const unclaimedReturn = ({ call, d, ok, ts }: Returned) => {
    const free = (r: CopilotRun | undefined) => (r && !r.toolCallId ? r : undefined);
    const prompt = str(call.args?.prompt)?.trim();
    const asked = prompt ? [...runs.values()].filter((r) => free(r) && r.prompt?.trim() === prompt) : [];
    const run =
      free(runs.get(str(d.toolTelemetry?.restrictedProperties?.agent_id) ?? '')) ??
      (asked.length === 1 ? asked[0] : undefined) ??
      runFor(`call:${call.id}`);
    run.toolCallId = call.id;
    run.background ||= call.args?.mode === 'background';
    runOfCall.set(call.id!, run);
    placeRun(run, ts);
    applyReturn(run, d, ok, ts);
  };
  const applyReturn = (run: CopilotRun, d: any, ok: boolean, ts: string | undefined) => {
    // A background launch returns at once; its run goes on, and ends with its own record.
    if (run.background && ok) {
      return;
    }
    run.ended = true;
    run.endedAt ??= ts;
    if (ok) {
      run.result = resultText(d.result);
    } else if (d.error?.code === 'interrupted' || /interrupt|cancel/i.test(typeof d.error === 'string' ? d.error : String(d.error?.message ?? ''))) {
      run.stopped = true;
    } else {
      run.error ??= typeof d.error === 'string' ? d.error : str(d.error?.message) ?? 'unknown error';
    }
  };

  // `gh pr create` calls with no result yet, a subagent's too (options.pullRequests).
  const prCalls = new Set<string>();
  const notePrCall = (id: unknown, name: unknown, args: unknown) => {
    if (typeof id === 'string' && typeof name === 'string' && isShellTool(name)) {
      const command = (parseArgs(args) as Record<string, unknown> | undefined)?.command;
      if (typeof command === 'string' && isPrCreateCommand(command)) {
        prCalls.add(id);
      }
    }
  };
  const notePullRequest = (type: string, d: any) => {
    if (type === 'assistant.message') {
      for (const req of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
        notePrCall(req?.toolCallId, req?.name, req?.arguments);
      }
    } else if (type === 'tool.execution_start') {
      notePrCall(d.toolCallId, d.toolName, d.arguments);
    } else if (type === 'tool.execution_complete' && prCalls.delete(d.toolCallId) && copilotCallSucceeded(d)) {
      const url = createdPrUrl(d.result);
      if (url) {
        options.pullRequests?.add(url);
      }
    }
  };

  for (const { record: r, line, start: lineStart, end: lineEnd } of numberedRecords(text)) {
    if (!r || typeof r !== 'object' || typeof r.type !== 'string') {
      continue;
    }
    const d = r.data && typeof r.data === 'object' ? r.data : {};
    const ts = typeof r.timestamp === 'string' ? r.timestamp : undefined;
    let at: { offset: number; length: number } | undefined;
    const where = () => {
      if (!at) {
        const offset = byteAt(lineStart);
        at = { offset, length: byteAt(lineEnd) - offset };
      }
      return at;
    };
    const call = usage.add(r);
    if (call && !call.subagent && turn) {
      turn.nano += call.nano ?? 0;
      turn.requests++;
      turn.output += call.tokens.output;
    }
    if (!r.agentId && turn) {
      if (r.type === 'system.notification' && replied) {
        turn.over = true;
      } else if (r.type === 'assistant.message') {
        called = Array.isArray(d.toolRequests) && d.toolRequests.length > 0;
        replied = false;
      } else if (r.type === 'abort' || (r.type === 'assistant.turn_end' && !called)) {
        replied = true;
      }
      const t = r.type === 'assistant.message' || r.type === 'assistant.turn_end' ? parseTime(ts) : undefined;
      if (t !== undefined && !turn.over) {
        turn.last = t;
      }
    }
    const agentId = typeof r.agentId === 'string' && r.agentId ? r.agentId : undefined;
    if (agentId) {
      noteRun(runFor(agentId), r, d, ts, call);
    }
    // The subagent's own records are its view's, not the main one's; a subagent's own run its parent's (SA-343).
    if (r.type.startsWith('subagent.')) {
      if (agentId) {
        subagentRecord(runFor(agentId), r.type, d, ts);
      }
      continue;
    }
    if (options.pullRequests && (!view || agentId === view)) {
      notePullRequest(r.type, d);
    }
    if (agentId !== view) {
      continue;
    }
    switch (r.type) {
      case 'session.start':
      case 'session.resume':
        cwd = str(d.context?.cwd) ?? cwd;
        break;
      case 'session.binary_asset': {
        // The bytes of an image attachment (SA-341): only where they are is kept, and read when shown.
        const mime = typeof d.mimeType === 'string' ? d.mimeType.trim().toLowerCase() : '';
        if (typeof d.assetId === 'string' && d.assetId && (d.type === 'image' || mime.startsWith('image/')) && !assets.has(d.assetId)) {
          const asset: AssetRef = { line, ...where(), mimeType: mime || undefined, bytes: typeof d.data === 'string' ? base64Size(d.data) : 0 };
          if (typeof r.id === 'string') {
            asset.uuid = r.id;
          }
          assets.set(d.assetId, asset);
        }
        break;
      }
      case 'user.message': {
        const content = typeof d.content === 'string' ? d.content.trim() : '';
        // A hidden skill injection is the skill's text, not a message: not shown, and not a prompt (SA-363).
        if (isHiddenSkillMessage(d)) {
          break;
        }
        // Its images (SA-341), not a subagent's: drawn as thumbnails, with a placeholder in the text as for Claude Code.
        const shown = r.agentId ? [] : copilotPromptImages(d.attachments, line, r.id, where);
        if (content || shown.length) {
          const first: TranscriptPart & { kind: 'text' } = { kind: 'text', text: content || imagesLabel(shown.length) };
          const parts: TranscriptPart[] = [first];
          if (content && shown.length && !marksImages(content)) {
            parts.push({ kind: 'text', text: imagesLabel(shown.length) });
          }
          // Another agent's message to the main agent (SA-386): its own row, from that agent, as Claude Code's peer
          // messages show. Not a prompt and no turn. Who sent it is named after the loop, from the run its source names.
          const fromAgent = !r.agentId && isAgentMessage(d);
          if (fromAgent) {
            first.from = AGENT_MESSAGE_FROM;
            agentMessages.push({ part: first, sender: agentMessageSender(d) });
          }
          const entry: TranscriptEntry = { role: fromAgent ? 'peer' : 'user', timestamp: ts, parts };
          if (shown.length) {
            entry.images = shown;
            images.push(...shown);
          }
          entries.push(entry);
          // Any other `source` (a context rollover's, an unknown one) marks a message the CLI wrote, not one the user
          // typed: it is shown, but it is not a prompt.
          const written = typeof d.source === 'string' && d.source.trim() !== '';
          if (!written && !r.agentId) {
            prompts.add(entry);
            openPrompt = entry;
            turn = { entry, start: parseTime(ts), nano: 0, requests: 0, output: 0 };
            replied = false;
            turns.push(turn);
            if (pendingSkill) {
              entry.typedSkill = pendingSkill.name;
              typedSpellings.set(entry, pendingSkill.spellings);
              pendingSkill = undefined;
            }
          }
        }
        break;
      }
      case 'assistant.message': {
        const parts: TranscriptPart[] = [];
        if (typeof d.content === 'string' && d.content.trim()) {
          parts.push({ kind: 'text', text: d.content });
        }
        for (const req of Array.isArray(d.toolRequests) ? d.toolRequests : []) {
          if (!req || typeof req !== 'object') {
            continue;
          }
          const part = toolUse(req.toolCallId, req.name, req.arguments, cwd, req);
          if (part.id) {
            toolUses.set(part.id, part);
          }
          if (part.ask) {
            asked.set(part, parseArgs(req.arguments));
          }
          parts.push(part);
        }
        if (parts.length) {
          pushAssistant(ts, parts);
        }
        break;
      }
      case 'tool.execution_start': {
        // Usually announced already by the assistant message's toolRequests.
        const known = typeof d.toolCallId === 'string' ? toolUses.get(d.toolCallId) : undefined;
        if (known) {
          // The request may not have named the MCP server; Copilot CLI documents the names for this record only.
          const mcp = known.mcp ?? mcpOf(d);
          if (mcp) {
            known.mcp = mcp;
          }
          break;
        }
        const part = toolUse(d.toolCallId, d.toolName, d.arguments, cwd, d);
        if (part.id) {
          toolUses.set(part.id, part);
        }
        if (part.ask) {
          asked.set(part, parseArgs(d.arguments));
        }
        pushAssistant(ts, [part]);
        break;
      }
      case 'tool.execution_complete': {
        const call = typeof d.toolCallId === 'string' ? toolUses.get(d.toolCallId) : undefined;
        // The same rule as the `skill:` filter: a skill load that reports `found: "false"` failed, whatever `success` says.
        const isError = !copilotCallSucceeded(d, call?.name.toLowerCase() === 'skill');
        const errText = typeof d.error === 'string' ? d.error : typeof d.error?.message === 'string' ? d.error.message : '';
        // A call the user denied on a Chat here card (SA-390), or in Copilot CLI's own prompt, never ran.
        const denial = isError ? copilotDenial(d.error?.code, errText) : undefined;
        // A call that failed partway lists what it had changed by then.
        const changed = isError ? withFileEdits([], d.fileEdits, cwd) : [];
        const result = {
          text: truncate(resultText(d.result) || errText),
          isError,
          ...(changed.length ? { changed } : {}),
          ...(denial ? { declined: true as const, declinedBy: 'user' as const, ...denial } : {}),
        };
        if (call) {
          call.result = result;
          if (call.ask) {
            answerCopilotAsk(call.ask, asked.get(call), d.result, isError, errText);
          }
          // Only where the arguments name no file: an `edit` or `create` lists again the one it was given.
          if (!isError && Array.isArray(d.fileEdits) && !filePathOf(call.args)) {
            const files = withFileEdits(call.files ?? [], d.fileEdits, cwd);
            if (files.length) {
              call.files = files;
            }
          }
          if (skillCallLoaded(call)) {
            skillCalls.push(call);
          }
          if (call.id) {
            taskReturned(call, d, !isError, ts);
          }
        } else {
          entries.push({ role: 'tool', timestamp: ts, parts: [{ kind: 'tool_result', ...result }] });
        }
        break;
      }
      // The record of a skill the model loaded names a plugin's skill by `pluginName`, which the `skill` call does not
      // carry (1.0.122 logs the short name in both). It has no toolCallId, so it is paired with the latest successful
      // `skill` call not yet paired that names the same skill: 1.0.122 writes it right after that call's
      // execution_complete. The call keeps its arguments as logged; `skillName` is the name the `skill:` filter counts
      // it under. Taking the latest call keeps a project skill `doctor` short when a plugin `doctor` record follows a
      // later `doctor` call. A record with no pluginName still takes its call, so a later plugin record for the same
      // name with no call of its own renames nothing. A skill preloaded for a custom agent (`context-load`) is not
      // this session's choice; a record with no call to pair (a replay, an unknown order) changes nothing, and the
      // call keeps the name it was logged with.
      //
      // A skill the user invoked (`user-invoked`: a typed /name, or a pick in the CLI's UI) has no call. It is listed
      // with the prompt that invoked it, under the name a user types, so the details panel counts it. The record
      // carries no id that ties it to its prompt, so it goes to the prompt nothing has answered yet, or else the next
      // one. In a real interactive 1.0.122 session the record comes before its `/name` prompt, after the previous
      // prompt's answer and after an agent-sourced user.message, so it is held for the `/name` prompt. Not from a
      // subagent (`agentId`) or a replayed copy (`checkpoint`).
      case 'skill.invoked':
      case 'skill.invoked_ref': {
        const name = typeof d.name === 'string' ? d.name.trim() : '';
        if (!name || d.trigger === 'context-load') {
          break;
        }
        if (d.trigger === 'user-invoked') {
          if (r.agentId || r.checkpoint === true) {
            break;
          }
          const typed = { name: copilotSkillName(name, d.pluginName), spellings: copilotSkillSpellings(name, d.pluginName) };
          if (openPrompt) {
            if (!typedSpellings.has(openPrompt)) {
              openPrompt.typedSkill = typed.name;
              typedSpellings.set(openPrompt, typed.spellings);
            }
          } else {
            pendingSkill ??= typed;
          }
          break;
        }
        const spellings = copilotSkillSpellings(name, d.pluginName);
        let i = skillCalls.length - 1;
        while (i >= 0 && !spellings.includes((skillCalls[i].args?.skill ?? '').trim().toLowerCase())) {
          i--;
        }
        if (i < 0) {
          break;
        }
        const [call] = skillCalls.splice(i, 1);
        const canonical = copilotSkillName(name, d.pluginName);
        if (typeof d.pluginName === 'string' && d.pluginName.trim() && canonical !== call.args?.skill) {
          call.skillName = canonical;
        }
        break;
      }
      case 'session.compaction_complete':
        entries.push({ role: 'system', timestamp: ts, parts: [{ kind: 'text', text: 'Conversation compacted' }] });
        break;
      case 'session.error':
        if (typeof d.message === 'string' && d.message.trim()) {
          entries.push({ role: 'system', timestamp: ts, parts: [{ kind: 'text', text: `Error: ${d.message}` }] });
        }
        break;
    }
  }

  // If the turn also loaded the same skill through a successful `skill` call, that call already counts the use. A
  // failed call counts nowhere, so it leaves the typed skill in place. The call's name (`skillName ?? args.skill`) is
  // compared trimmed and case-insensitively with every spelling of the typed skill, plugin prefix or not.
  const loads = (p: TranscriptPart, spellings: string[]) =>
    p.kind === 'tool_use' && skillCallLoaded(p) && spellings.includes((p.skillName ?? p.args?.skill ?? '').trim().toLowerCase());
  let typed: TranscriptEntry | undefined;
  for (const e of entries) {
    if (prompts.has(e)) {
      typed = typedSpellings.has(e) ? e : undefined;
    } else if (typed) {
      const spellings = typedSpellings.get(typed)!;
      if (e.parts.some((p) => loads(p, spellings))) {
        delete typed.typedSkill;
        typed = undefined;
      }
    }
  }
  resolveCopilotImages(images, assets);
  for (const t of turns) {
    if (t.requests) {
      t.entry.turn = {
        cost: t.nano / NANO_AIU_PER_USD,
        requests: t.requests,
        outputTokens: t.output,
        durationMs: t.start !== undefined && t.last !== undefined && t.last >= t.start ? t.last - t.start : undefined,
        pricing: 'copilot',
      };
    }
  }
  returned.forEach(unclaimedReturn);
  for (const m of agentMessages) {
    const name = m.sender ? runs.get(m.sender)?.displayName : undefined;
    if (name) {
      m.part.from = name;
    }
  }
  for (const run of runs.values()) {
    const logged = !run.agentId.startsWith('call:');
    if (logged) {
      options.progress?.set(run.agentId, runProgress(run));
    }
    if (run.entry) {
      fillRunEntry(run, run.entry, run.toolCallId ? toolUses.get(run.toolCallId) : undefined, logged);
    }
  }
  return entries;
}

/**
 * A run's card, as a Claude Code run's (buildTranscript's subagentEntry): who ran and what it was asked, and the reply
 * the main agent got, or what the run said last when that is not logged. A background run's reply is its last message
 * once it ended. A stopped run has none; a failed one says why.
 */
function fillRunEntry(run: CopilotRun, entry: TranscriptEntry, call: ToolUsePart | undefined, logged: boolean): void {
  const reply = run.stopped
    ? undefined
    : run.background
      ? run.ended ? run.lastText ?? (run.error ? `The subagent failed: ${run.error}` : undefined) : undefined
      : (run.result ?? (run.error ? `The subagent failed: ${run.error}` : run.ended ? run.lastText : undefined));
  entry.parts = reply?.trim() ? [{ kind: 'text', text: reply }] : [];
  // A foreground run's card is dated when it replied; a background one's marks its launch.
  if (!run.background && run.endedAt) {
    entry.timestamp = run.endedAt;
  }
  const subagent: NonNullable<TranscriptEntry['subagent']> = {
    name: runName(run.agentType ?? call?.args?.agent_type),
    description: run.description ?? call?.args?.description,
    prompt: run.prompt ?? call?.args?.prompt,
  };
  if (run.toolCallId) {
    subagent.toolUseId = run.toolCallId;
  }
  // Its own view can be opened only when the log holds its records.
  if (logged) {
    subagent.agentId = run.agentId;
  }
  if (run.background) {
    subagent.background = true;
  }
  if (run.stopped) {
    subagent.stopped = true;
  }
  entry.subagent = subagent;
}
