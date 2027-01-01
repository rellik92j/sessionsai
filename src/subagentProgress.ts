// How far a subagent run has got, from its own log (`<sessionId>/subagents/agent-<id>.jsonl`): the tokens it used,
// counted as the transcript's Tokens tile counts them, its tool calls, and what it is doing now. The log is read
// incrementally, only the bytes added since the last read, so a long run is not parsed again on every change.
// No VS Code imports here so it can be unit-tested with plain Node.

import * as fs from 'fs/promises';
import * as path from 'path';
import { shortModelName } from './modelNames';
import { endsTurn, isUserInterrupt, oneLine } from './sessionParser';
import { UsageCollector } from './usage';

/** The model a request ran on, and the effort level its record gives, if any. */
export interface ModelEffort {
  /** The full model id, as `message.model` gives it (`claude-opus-5-5`). */
  model: string;
  /** The effort level the request ran at (`medium`), when its record says; a model with no effort setting has none. */
  effort?: string;
}

export interface SubagentProgress {
  /** Prompt tokens (input, cache writes and cache reads), as the Tokens tile's "in". */
  inputTokens: number;
  /** Output tokens, as the Tokens tile's "out". */
  outputTokens: number;
  /**
   * Its latest request's prompt (input, cache writes and cache reads) plus that request's output: the figure Claude
   * Code's agent list shows as "↓ N tokens", and its Agent result's totalTokens. Not a running total; 0 before any.
   */
  latestTokens: number;
  /** Tool calls made, its hand-back not counted. */
  toolUses: number;
  /** The latest act in a short form ("Read src/usage.ts", "Bash: npm test", "Thinking…", "Writing…"). */
  step?: string;
  /** Its own log says it is done: it handed back, its last message ended its turn with text, or it was stopped. */
  finished: boolean;
  /**
   * Its own log ends with Claude Code's "[Request interrupted by user…]" row: it was stopped (its own Stop, its parent's,
   * or the main session's whole-turn Stop) before it handed back.
   */
  stopped?: true;
  /**
   * Its own log ends with the notice that background work it started has ended: Claude Code woke it, and what it writes
   * next isn't logged yet. `finished` is then about the turn before.
   */
  woken?: true;
  /** The model its latest request ran on, from that record's `message.model`; none before its first request. */
  model?: string;
  /** The effort its latest request ran at, from that same record's `effort`; none when the record has none. */
  effort?: string;
  /** The other model and effort pairs its earlier requests used, oldest first; none when it never changed. */
  earlier?: ModelEffort[];
}

/** The tool call that is a subagent's last act. */
const HANDBACK = 'SubagentHandback';
const MAX_STEP = 80;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v : undefined);
/** A token count from a usage object; anything else is 0. */
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** A file path as short as it can be said: relative to the run's folder when inside it, with forward slashes. */
function shortPath(file: string, cwd: string | undefined): string {
  let p = file;
  if (cwd) {
    // The log's paths are the machine's that wrote it, whatever this one is.
    const paths = /^[A-Za-z]:[\\/]|\\/.test(cwd) ? path.win32 : path.posix;
    const rel = paths.relative(cwd, file);
    if (rel && !rel.startsWith('..') && !paths.isAbsolute(rel)) {
      p = rel;
    }
  }
  return p.replace(/\\/g, '/');
}

/**
 * A tool call in a short form, as Claude Code's terminal names a subagent's current step: the tool and what it works
 * on ("Read src/usage.ts", "Bash: npm test", "Grep TODO").
 */
export function toolStep(name: string, input: unknown, cwd?: string): string {
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const file = str(o.file_path) ?? str(o.notebook_path);
  let what: string | undefined;
  let sep = ' ';
  if (file) {
    what = shortPath(file, cwd);
  } else if (str(o.command)) {
    what = str(o.command)!.split(/\r?\n/)[0];
    sep = ': ';
  } else if (str(o.pattern)) {
    what = str(o.pattern);
  } else {
    what = str(o.description) ?? str(o.url) ?? str(o.query) ?? str(o.skill) ?? str(o.path);
    sep = ': ';
  }
  return oneLine(what ? `${name}${sep}${what}` : name, MAX_STEP);
}

/** Follows a subagent's own log record by record (see `SubagentProgress`). */
export class ProgressTracker {
  private readonly usage = new UsageCollector();
  private readonly tools = new Set<string>();
  private step: string | undefined;
  private latest = 0;
  private handedBack = false;
  private ended = false;
  private woken = false;
  private stopped = false;
  /** Each model and effort pair its requests used, in the order last used: the latest request's is last. */
  private readonly pairs: ModelEffort[] = [];

  add(r: any): void {
    try {
      this.addUnsafe(r);
    } catch {
      // A record of a shape this does not know is skipped.
    }
  }

  private addUnsafe(r: any): void {
    if (!r || typeof r !== 'object') {
      return;
    }
    if (r.type === 'user') {
      this.woken = r.origin?.kind === 'task-notification';
      if (isUserInterrupt(r)) {
        // Claude Code's last row for a run that was stopped (docs/dev/claude-stream-json.md section 1b): it ended there.
        this.stopped = true;
        this.ended = true;
        return;
      }
      // A tool's result: the turn carries on. A message from the main session, or from the user resuming it from its
      // transcript view, even after it handed back: a new turn, not finished until that one ends (SA-307).
      const message = r.isMeta && (r.origin?.kind === 'coordinator' || r.origin?.kind === 'human');
      if (!r.isMeta || message) {
        this.ended = false;
        this.stopped = false;
      }
      if (message) {
        this.handedBack = false;
      }
      return;
    }
    if (r.type !== 'assistant' || !Array.isArray(r.message?.content)) {
      return;
    }
    this.woken = false;
    this.usage.add(r, true);
    this.notePair(r);
    // A request after the stop: it was taken up again (SendMessage resumes a run that has ended).
    this.stopped = false;
    // As Claude Code counts it: a message's usage once it has output, the latest replacing the one before.
    const u = r.message.usage;
    if (u && typeof u === 'object' && count(u.output_tokens) > 0) {
      this.latest = count(u.input_tokens) + count(u.cache_creation_input_tokens) + count(u.cache_read_input_tokens) + count(u.output_tokens);
    }
    const cwd = str(r.cwd);
    for (const p of r.message.content) {
      if (p?.type === 'tool_use' && typeof p.name === 'string') {
        if (p.name === HANDBACK) {
          this.handedBack = true;
          continue;
        }
        if (typeof p.id === 'string') {
          this.tools.add(p.id);
        }
        this.step = toolStep(p.name, p.input, cwd);
        this.ended = false;
      } else if (p?.type === 'thinking' || p?.type === 'redacted_thinking') {
        this.step = 'Thinking…';
        this.ended = false;
      } else if (p?.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
        this.step = 'Writing…';
        this.ended = endsTurn(r);
      }
    }
  }

  /**
   * The request's model and effort, a pair from the one record. A model in angle brackets (`<synthetic>`) is no
   * request that ran, so it is skipped, as the Tokens tile skips it; an effort that is not a string is left unknown.
   */
  private notePair(r: any): void {
    const model = str(r.message.model)?.trim();
    if (!model || model.startsWith('<')) {
      return;
    }
    const effort = str(r.effort)?.trim();
    const at = this.pairs.findIndex((p) => p.model === model && p.effort === effort);
    if (at >= 0 && at === this.pairs.length - 1) {
      return;
    }
    if (at >= 0) {
      this.pairs.splice(at, 1);
    }
    this.pairs.push(effort ? { model, effort } : { model });
  }

  progress(): SubagentProgress {
    const t = this.usage.summary()?.tokens;
    const latest = this.pairs[this.pairs.length - 1];
    return {
      inputTokens: t ? t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead : 0,
      outputTokens: t?.output ?? 0,
      latestTokens: this.latest,
      toolUses: this.tools.size,
      ...(this.step ? { step: this.step } : {}),
      finished: this.handedBack || this.ended,
      ...(this.stopped && !this.handedBack ? { stopped: true as const } : {}),
      ...(this.woken && !this.handedBack ? { woken: true as const } : {}),
      ...(latest ? { model: latest.model } : {}),
      ...(latest?.effort ? { effort: latest.effort } : {}),
      ...(this.pairs.length > 1 ? { earlier: this.pairs.slice(0, -1).map((p) => ({ ...p })) } : {}),
    };
  }
}

/** Effort levels in the short form a row has room for; any other level is written as it is. */
const SHORT_EFFORT: Record<string, string> = { medium: 'med' };

/** A model and effort in short ("Opus 5.5 · med", "Haiku 4.5"), or '' when the model is not known. */
export function modelEffortLabel(p: Partial<ModelEffort> | undefined): string {
  const model = p?.model ? shortModelName(p.model) : '';
  if (!model) {
    return '';
  }
  return p?.effort ? `${model} · ${SHORT_EFFORT[p.effort] ?? p.effort}` : model;
}

/**
 * The full names behind `modelEffortLabel`, for its tooltip: "Model: claude-opus-5-5 · Effort: medium", "Effort: not
 * recorded" when the record has none, and the earlier pairs when the run changed. '' when the model is not known.
 */
export function modelEffortTitle(p: (Partial<ModelEffort> & { earlier?: readonly ModelEffort[] }) | undefined): string {
  if (!p?.model) {
    return '';
  }
  const lines = [`Model: ${p.model} · Effort: ${p.effort ?? 'not recorded'} (its latest request)`];
  if (p.earlier?.length) {
    lines.push(`Earlier in this run: ${p.earlier.map((e) => modelEffortLabel(e)).join(', ')}`);
  }
  return lines.join('\n');
}

/** The model families a chip names by family alone, without the version. */
const FAMILY = /^(Opus|Sonnet|Haiku)\b/i;

/**
 * A model and effort as the chip has room for: the family without its version ("Opus · med", "Haiku"), or for a
 * family it does not know, the short name `shortModelName` gives ("Nova 1 · max"). '' when the model is not known.
 */
export function modelEffortChipLabel(p: Partial<ModelEffort> | undefined): string {
  const name = p?.model ? shortModelName(p.model) : '';
  if (!name) {
    return '';
  }
  const family = FAMILY.exec(name);
  const model = family ? family[1][0].toUpperCase() + family[1].slice(1).toLowerCase() : name;
  return p?.effort ? `${model} · ${SHORT_EFFORT[p.effort] ?? p.effort}` : model;
}

/** What a screen reader says for the chip: the full model id and effort ("Model claude-opus-5-5, effort medium"). */
export function modelEffortSpoken(p: Partial<ModelEffort> | undefined): string {
  if (!p?.model) {
    return '';
  }
  return `Model ${p.model}${p.effort ? `, effort ${p.effort}` : ''}`;
}

/**
 * The model and effort as a small chip ("Opus · med") that sits on a title line, its full names on hover and in its
 * accessible name; '' when the model is not known.
 */
export function modelEffortHtml(
  p: (Partial<ModelEffort> & { earlier?: readonly ModelEffort[] }) | undefined,
  escape: (s: string) => string,
  cls = '',
): string {
  const label = modelEffortChipLabel(p);
  return label
    ? `<span class="subagent-model${cls ? ` ${cls}` : ''}" role="img" aria-label="${escape(modelEffortSpoken(p))}" title="${escape(modelEffortTitle(p))}">${escape(label)}</span>`
    : '';
}

/** The progress of a whole log at once. */
export function subagentProgress(log: string): SubagentProgress {
  const tracker = new ProgressTracker();
  for (const line of log.split('\n')) {
    addLine(tracker, line);
  }
  return tracker.progress();
}

function addLine(tracker: ProgressTracker, line: string): void {
  const text = line.trim();
  if (!text) {
    return;
  }
  try {
    tracker.add(JSON.parse(text));
  } catch {
    // A corrupt line; the rest of the log still counts.
  }
}

interface Followed {
  /** Bytes read so far, up to the end of the last whole line. */
  offset: number;
  tracker: ProgressTracker;
}

/**
 * Keeps one tracker per log and reads only what was appended since the last read. A log that got shorter was
 * rewritten, so it is read again from the start.
 */
export class SubagentProgressReader {
  private readonly logs = new Map<string, Followed>();

  async read(file: string): Promise<SubagentProgress | undefined> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(file, 'r');
      const { size } = await handle.stat();
      let f = this.logs.get(file);
      if (!f || size < f.offset) {
        f = { offset: 0, tracker: new ProgressTracker() };
        this.logs.set(file, f);
      }
      if (size > f.offset) {
        const buf = Buffer.alloc(size - f.offset);
        const { bytesRead } = await handle.read(buf, 0, buf.length, f.offset);
        // Only whole lines: a line still being written is read next time, from its start.
        const end = buf.lastIndexOf(0x0a, bytesRead - 1);
        if (end >= 0) {
          for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
            addLine(f.tracker, line);
          }
          f.offset += end + 1;
        }
      }
      return f.tracker.progress();
    } catch {
      // Gone, or not readable now: no progress to show.
      return undefined;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
}

/** "12 tool uses · 1.2M in · 8.4k out" style counts, given a token formatter. */
export function progressCounts(p: SubagentProgress, tokens: (n: number) => string): string {
  const tools = `${p.toolUses} tool use${p.toolUses === 1 ? '' : 's'}`;
  return p.inputTokens || p.outputTokens ? `${tools} · ${tokens(p.inputTokens)} in · ${tokens(p.outputTokens)} out` : tools;
}

/**
 * Calls `fn` once calls stop for `delay` ms, and at least every `maxWait` ms while they keep coming, so logs that are
 * written to without a pause (several subagents at once) still show their progress. `cancel` drops a pending call.
 */
export function debounceWithMaxWait(fn: () => void, delay: number, maxWait: number): { call: () => void; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  let first: number | undefined;
  const fire = () => {
    timer = undefined;
    first = undefined;
    fn();
  };
  return {
    call: () => {
      const now = Date.now();
      first ??= now;
      clearTimeout(timer);
      timer = setTimeout(fire, Math.max(0, Math.min(delay, first + maxWait - now)));
    },
    cancel: () => {
      clearTimeout(timer);
      timer = undefined;
      first = undefined;
    },
  };
}
