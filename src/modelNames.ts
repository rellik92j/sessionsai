// A model's short, readable name, and the aliases the chat's model picker offers. No imports, so a module that only
// needs a name (subagentProgress) does not load the chat view and what it pulls in.

/**
 * The models the chat's model picker offers, as `claude --model` and the `set_model` control request take them: each
 * alias is the latest model of its family, so the list does not go stale. The picker also shows the model the session
 * runs on when that is not one of these (a full name, from `init` or the log).
 */
export const CHAT_MODELS: readonly { id: string; label: string }[] = [
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
  { id: 'fable', label: 'Fable' },
];

/** Aliases Claude Code's `--model` takes besides the picker's own (CHAT_MODELS), by the name the picker gives them. */
const MORE_ALIASES: Record<string, string> = { opusplan: 'Opus Plan', default: 'Default' };

/** Suffixes a provider or gateway adds to a model's name that say something, as the tag the short name keeps. */
const MODEL_TAGS: Record<string, string> = { thinking: 'Thinking', beta: 'Beta', preview: 'Preview', free: 'Free', extended: 'Extended' };

/** Words a readable name writes in capitals. */
const MODEL_ACRONYMS = new Set(['gpt', 'ai', 'api', 'llm', 'oss', 'glm', 'vl', 'xl']);

/**
 * The model picker's short name for a model (SA-212), always readable, never cut:
 * - an alias by its label (`opus` → "Opus", `opusplan` → "Opus Plan");
 * - a Claude model's family and version (`claude-opus-5-5`, `claude-opus-5.5` → "Opus 5.5", `claude-3-5-sonnet-20241022`
 *   → "Sonnet 3.5"), with what a provider wraps it in dropped: a Bedrock ARN or region prefix (`us.anthropic.`), a
 *   gateway's `anthropic/`, a `-v1:0`, `@20250514`, date stamp (`-20250514`, `-2025-05-14`) or `-latest`;
 * - the tags that say something kept after it: "(1M)" for `[1m]`, and `-thinking`, `:beta`, `:free`, `-preview`;
 * - anything else as a readable form of the name itself: split into words, each capitalised (GPT and a few other
 *   acronyms in capitals), version digits joined with dots, so `gpt-5-codex` → "GPT 5 Codex".
 */
export function shortModelName(id: string): string {
  if (typeof id !== 'string' || !id.trim()) return '';
  let rest = id.trim();
  const tags: string[] = [];
  const oneM = /\[1m\]$/i.test(rest);
  if (oneM) rest = rest.slice(0, -4);
  // A Bedrock ARN: the model or inference profile after the `/`. An application inference profile's own id says
  // nothing about the model, so it is named as one.
  const arn = /^arn:aws[\w-]*:bedrock:[^:]*:[^:]*:([\w-]+)\/(.+)$/i.exec(rest);
  if (arn) {
    if (/^application-inference-profile$/i.test(arn[1]) && !/claude|anthropic/i.test(arn[2])) return `Bedrock profile ${arn[2]}${oneM ? ' (1M)' : ''}`;
    rest = arn[2];
  }
  // A gateway's or proxy's prefix: `anthropic/claude-sonnet-4.5`, `my-proxy/foo_model-2`.
  rest = rest.slice(rest.lastIndexOf('/') + 1);
  // What providers add at either end, as often as it comes.
  for (let before = ''; before !== rest; ) {
    before = rest;
    rest = rest
      .replace(/^(?:[a-z]{2,6}\.)?anthropic\./i, '')
      .replace(/-v\d+(?::\d+)?$/i, '')
      .replace(/@(?:\d{8}|latest)$/i, '')
      .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$/i, '');
    const tag = /[-:](thinking|beta|preview|free|extended)$/i.exec(rest);
    if (tag) {
      tags.unshift(MODEL_TAGS[tag[1].toLowerCase()]);
      rest = rest.slice(0, tag.index);
    }
  }
  if (oneM) tags.push('1M');
  const tail = tags.length ? ` (${tags.join(', ')})` : '';
  const lower = rest.toLowerCase();
  const alias = CHAT_MODELS.find((m) => m.id === lower)?.label ?? MORE_ALIASES[lower];
  if (alias) return alias + tail;
  const cap = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
  const version = (major: string, minor?: string) => (minor ? `${major}.${minor}` : major);
  // claude-<family>-<major>[-<minor>], as names have gone since Claude 4; a gateway writes `4.5` for `4-5`.
  let m = /^claude-([a-z]+)-(\d{1,2})(?:[-.](\d{1,2}))?$/i.exec(rest);
  if (m) return `${cap(m[1])} ${version(m[2], m[3])}${tail}`;
  // claude-<major>[-<minor>]-<family>, as they went before.
  m = /^claude-(\d{1,2})(?:[-.](\d{1,2}))?-([a-z]+)$/i.exec(rest);
  if (m) return `${cap(m[3])} ${version(m[1], m[2])}${tail}`;
  // claude-<major>[.<minor>], with no family.
  m = /^claude-(\d{1,2})(?:[-.](\d{1,2}))?$/i.exec(rest);
  if (m) return `Claude ${version(m[1], m[2])}${tail}`;
  return readableModelName(rest) + tail || id;
}

/** A model name no rule above knows, made readable: `gpt-4-1-mini` → "GPT 4.1 Mini", `foo_model-2` → "Foo Model 2". */
function readableModelName(name: string): string {
  const words: string[] = [];
  for (const w of name.split(/[-_.:\s]+/).filter(Boolean)) {
    const prev = words[words.length - 1];
    // Version digits run together: 4 then 1 is 4.1.
    if (/^\d{1,2}$/.test(w) && prev !== undefined && /^\d{1,2}(?:\.\d{1,2})*$/.test(prev)) words[words.length - 1] = `${prev}.${w}`;
    else if (MODEL_ACRONYMS.has(w.toLowerCase())) words.push(w.toUpperCase());
    else words.push(w.charAt(0).toUpperCase() + w.slice(1));
  }
  return words.join(' ');
}
