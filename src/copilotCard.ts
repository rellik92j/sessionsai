// What a Copilot CLI permission card in Chat here (SA-390) shows of the request it asks about. The request is what the
// runtime sent (copilotRuntime.ts, `permission.requested`); a kind or a shape not known here shows as JSON, so nothing
// is ever approved unseen. No VS Code imports, so it can be unit-tested with plain Node.

import type { CopilotCard } from './claudeChat';
import { writeTargets } from './copilotRuntime';
import { asksToLeave } from './copilotSandbox';
import { diffPaths } from './diffPaths';
import { escapeHtml } from './format';

/** The most a card shows of one text. It scrolls, so this only guards the page against a huge one. */
const MAX_SHOWN_CHARS = 100_000;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const sub = (text: string) => `<div class="perm-sub">${escapeHtml(text)}</div>`;
const warn = (text: string) => `<div class="perm-sub perm-warning"><i class="codicon codicon-warning"></i><span>${escapeHtml(text)}</span></div>`;
const pathRow = (p: string) => `<div class="perm-path"><i class="codicon codicon-file"></i><span>${escapeHtml(p)}</span></div>`;

function pre(text: string, cls = ''): string {
  const rest = text.length - MAX_SHOWN_CHARS;
  const shown = rest > 0 ? `${text.slice(0, MAX_SHOWN_CHARS)}\n… ${rest} more characters` : text;
  return `<pre class="perm-pre${cls ? ` ${cls}` : ''}">${escapeHtml(shown)}</pre>`;
}

function json(v: unknown): string {
  if (v === undefined || v === null) {
    return '';
  }
  try {
    const text = JSON.stringify(v, null, 2);
    return text && text !== '{}' ? pre(text) : '';
  } catch {
    return '';
  }
}

/**
 * A unified diff without the header lines above its first hunk, when all they do is name the one file the card already
 * shows. A move keeps them, since they say which path is which, and so does a header not understood here, or `unsure`.
 */
function diffBody(diff: string, unsure: boolean): string {
  const lines = diff.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
  const hunk = lines.findIndex((l) => l.startsWith('@@'));
  const header = hunk > 0 && lines.slice(0, hunk).every((l) => /^(diff --git |index |--- |\+\+\+ |(?:new|create|deleted?) file mode |old mode |new mode |copilot:whole-file-v1$|=+$|$)/.test(l));
  const { paths, unread } = diffPaths(diff);
  // With another file's header further down, every line stays: only they say which file a hunk is in.
  return header && !unsure && paths.length <= 1 && !unread && !lines.slice(hunk).some((l) => /^(diff --git |\+\+\+ )/.test(l)) ? lines.slice(hunk).join('\n') : lines.join('\n');
}

function detailOf(card: CopilotCard, ask: Record<string, unknown>): string | undefined {
  switch (card.kind) {
    case 'write': {
      const file = str(ask.fileName);
      if (!file) {
        return undefined;
      }
      // One request can change more files than the one it names, or move one: every path it names shows.
      const { paths, unread } = writeTargets(ask);
      const diff = diffBody(str(ask.diff) ?? '', unread);
      const contents = !diff.trim() && str(ask.newFileContents);
      const unknown = unread ? warn('Copilot CLI names a file here in a way SessionsAI does not understand, so it may change more files than these.') + json(ask.fileEdits) : '';
      return paths.map(pathRow).join('') + unknown + (diff.trim() ? pre(diff, 'diff') : contents ? pre(contents) : card.files ? '' : warn('Copilot CLI did not say what the change is.'));
    }
    case 'shell': {
      const command = str(ask.fullCommandText);
      return command === undefined ? undefined : pre(command);
    }
    case 'read': {
      const p = str(ask.path);
      return p ? pathRow(p) : undefined;
    }
    case 'url': {
      const url = str(ask.url);
      const from = str(ask.redirectedFrom);
      return url ? pre(url) + (from ? sub(`Redirected from ${from}`) : '') : undefined;
    }
    case 'mcp': {
      const server = str(ask.serverDisplayName) ?? str(ask.serverName);
      const tool = str(ask.toolTitle) ?? str(ask.toolName);
      return server && tool ? sub(`${tool}, from the MCP server ${server}${ask.readOnly === true ? ' (it says it only reads)' : ''}`) + json(ask.args) : undefined;
    }
    case 'custom-tool': {
      const tool = str(ask.toolName);
      return tool ? sub(str(ask.toolDescription)?.trim() || tool) + json(ask.args) : undefined;
    }
    case 'memory': {
      const fact = str(ask.fact);
      return fact && ask.action !== 'vote' ? sub("Saves to Copilot's memory:") + pre(fact) : undefined;
    }
    case 'hook': {
      const tool = str(ask.toolName);
      const covers = "A hook asks this. If you allow it, Copilot CLI asks nothing more about this call, also when it goes outside the session's folder.";
      return tool ? sub(str(ask.hookMessage)?.trim() || `One of your hooks asks before ${tool} runs.`) + json(ask.toolArgs) + sub(covers) : undefined;
    }
    default:
      return undefined;
  }
}

/** The most a card shows of what the judge, a model, wrote. */
const MAX_JUDGE_CHARS = 400;

/** Why the judge gave no verdict, by the `reason` of a `failed` assessment. */
const JUDGE_FAILED: Record<string, string> = {
  timeout: 'it took too long',
  model_error: 'its model gave an error',
  parse_error: 'its answer was unclear',
  empty_response: 'it gave no answer',
  context_too_large: 'the request is too long for it',
};

/** The same for a request it doesn't look at, `excluded`. */
const JUDGE_EXCLUDED: Record<string, string> = {
  'sandbox-bypass': 'it never does for a request to leave the sandbox',
  'managed-approval-required': "your organization's policy wants a person to answer",
};

/**
 * What an Assisted card says of Copilot CLI's judge, from the request's `assistedApprovalAssessment`. Copilot CLI's docs say
 * new states and reasons can come, so one not known here is named as it is, or says only that nothing was approved. `kind`
 * is the request's: a hook's question is asked whatever the judge says.
 */
export function judgeText(assessment: unknown, kind?: unknown): string {
  const a = (assessment && typeof assessment === 'object' ? assessment : {}) as Record<string, unknown>;
  const cut = (v: unknown): string | undefined => {
    const text = str(v)?.replace(/\s+/g, ' ').trim();
    return text && text.length > MAX_JUDGE_CHARS ? `${text.slice(0, MAX_JUDGE_CHARS).trimEnd()}…` : text || undefined;
  };
  const because = (known: Record<string, string>): string => {
    const reason = cut(a.reason);
    const words = reason && (Object.hasOwn(known, reason) ? known[reason] : reason);
    return words ? ` (${words})` : '';
  };
  switch (a.status) {
    case 'completed': {
      if (a.recommendation === 'approve') {
        return kind === 'hook' ? "Copilot's check approved this, but a hook's question is always yours to answer." : "Copilot's check approved this, but Copilot CLI doesn't let that count here.";
      }
      const why = cut(a.rationale);
      return `Copilot's check didn't approve this${why ? `: ${why}` : '.'}`;
    }
    case 'failed': {
      const message = cut(a.message);
      return `Copilot's check couldn't run${because(JUDGE_FAILED)}${message ? `: ${message}` : '.'}`;
    }
    case 'excluded':
      return `Copilot's check didn't look at this${because(JUDGE_EXCLUDED)}.`;
    case 'not-run':
      return "Copilot's check didn't look at this.";
    default:
      return "Copilot's check didn't approve this.";
  }
}

/** The request as its card shows it: by kind, or as JSON; then any warning that comes with it, and what the judge said. */
export function copilotCardDetail(card: CopilotCard, ask: Record<string, unknown>): string {
  const { toolCallId: _call, intention: _intention, canOfferSessionApproval: _offer, ...rest } = ask;
  const warning = str(ask.warning)?.trim();
  const why = str(ask.requestSandboxBypassReason)?.trim();
  const leaves = asksToLeave(ask) ? warn(`Asks to leave the sandbox. If you allow it, this can run with your full access to the computer.${why ? ` Copilot CLI's reason: ${why}` : ''}`) : '';
  return (detailOf(card, ask) ?? json(rest)) + (warning ? warn(warning) : '') + leaves + (card.judge ? sub(card.judge) : '');
}
