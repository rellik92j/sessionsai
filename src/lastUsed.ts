// What a Claude Code session last ran with (permission mode, model, effort), as Chat here's pickers start on it
// (SA-312). No VS Code imports here, so it can be unit-tested with plain Node.

import { isChatEffort, isChatModel, isPermissionMode, pickerMode, type PermissionMode } from './claudeChat';
import { canonicalModel } from './claudeSettings';
import type { SessionInfo } from './sessionParser';

/** Prompt tokens above this mean the session ran with a 1M context window. */
export const STANDARD_CONTEXT = 200_000;

/**
 * The model families Claude Code offers a `[1m]` form of (opus, sonnet, fable, as its model list in 2.1.337 has them).
 * The log names the model without the suffix, so a session on one of these may have run with the 1M window.
 */
const ONE_M_FAMILIES = /(^|[-./])(opus|sonnet|fable)([-.@:]|$)/;

/**
 * The mode the session last ran in, as the mode picker starts on it. `start` is the mode the picker would show without
 * it (the setting's, or Claude Code's settings'). Nothing when the log records no mode, or when it is the one `start`
 * already is, so a session that ran on the default starts as it would anyway. A mode Chat here does not offer
 * (`bypassPermissions`, `dontAsk`, a name this build does not know) is never started in: it comes back as `unoffered`,
 * for the picker's tooltip to say so. `beforePlan`: a session last in Plan, the mode it ran in before, which a plan
 * card's main approve button goes back to (SA-186).
 */
export function lastUsedMode(session: SessionInfo, start: string): { mode?: PermissionMode; beforePlan?: PermissionMode; unoffered?: string } {
  const cli = session.permissionMode;
  if (!cli) {
    return {};
  }
  // `default` is Ask me, or Deny all when that is where the tab starts: the log cannot tell the two apart.
  const current: PermissionMode = isPermissionMode(start) ? start : 'ask';
  const mode = pickerMode(cli, current);
  if (!mode) {
    return cli === start ? {} : { unoffered: cli };
  }
  if (mode === start) {
    return {};
  }
  const before = mode === 'plan' && session.modeBeforePlan ? pickerMode(session.modeBeforePlan, 'ask') : undefined;
  return { mode, beforePlan: before && before !== 'plan' ? before : undefined };
}

/**
 * The model the session last ran on, as the model picker starts on it and a chat passes it as `--model`. `fallback`
 * is the one a chat with no --model starts on (Claude Code's settings, or what it reported), when known. Nothing when
 * the log names no model, or the same model as `fallback`.
 *
 * The log's model id never carries `[1m]`, so a session on a family with a 1M form (Opus, Sonnet, Fable) that sent a
 * prompt above 200K tokens on that model (`usage.peakContext`) gets the `[1m]` form, as passing the bare id would drop
 * it to the standard window. Other families (Haiku, say) have no 1M form and are passed as logged. One of a family with a 1M form that never went above 200K
 * may have run with either window, which nothing on disk says: it gets nothing, so the chat keeps the default model
 * rather than risk dropping a 1M window.
 */
export function lastUsedModel(session: SessionInfo, fallback: string | undefined): string | undefined {
  const model = session.model;
  if (!model || !isChatModel(model)) {
    return undefined;
  }
  if (fallback && canonicalModel(model) === canonicalModel(fallback)) {
    return undefined;
  }
  if (/\[1m\]$/i.test(model)) {
    return model;
  }
  if (!ONE_M_FAMILIES.test(canonicalModel(model) ?? model)) {
    return model;
  }
  if ((session.usage?.peakContext ?? 0) > STANDARD_CONTEXT) {
    const oneM = `${model}[1m]`;
    return isChatModel(oneM) ? oneM : undefined;
  }
  return undefined;
}

/**
 * The effort level the session's last request ran at, as the effort picker starts on it and a chat passes it as
 * `--effort`. `fallback` is the level a chat with no --effort runs at, when known. Nothing when the log records no
 * level or one the picker does not offer, when it is `fallback`, or when managed settings give the level (`managed`,
 * SA-236): a chat with nothing picked then starts at theirs, and only a level the user picks in the tab overrides it.
 */
export function lastUsedEffort(session: SessionInfo, fallback: string | null | undefined, managed = false): string | undefined {
  const effort = session.usage?.effort;
  if (managed || !isChatEffort(effort) || effort === fallback) {
    return undefined;
  }
  return effort;
}
