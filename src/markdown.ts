import hljs from 'highlight.js/lib/common';
import MarkdownIt from 'markdown-it';
import { escapeHtml } from './format';

function highlight(code: string, lang: string): string {
  const language = lang.trim().split(/\s+/)[0]?.toLowerCase();
  let body: string;
  try {
    if (language && hljs.getLanguage(language)) {
      body = hljs.highlight(code, { language, ignoreIllegals: true }).value;
    } else if (code.length < 20_000) {
      body = hljs.highlightAuto(code).value;
    } else {
      body = escapeHtml(code);
    }
  } catch {
    body = escapeHtml(code);
  }
  const label = language ? `<span class="code-lang">${escapeHtml(language)}</span>` : '';
  return (
    `<div class="code-block"><div class="code-head">${label}` +
    `<button class="icon-btn copy-code" title="Copy code"><i class="codicon codicon-copy"></i></button></div>` +
    `<pre><code class="hljs">${body}</code></pre></div>`
  );
}

// html: false — raw HTML in messages is shown as text, never rendered.
const assistantMd = new MarkdownIt({ html: false, linkify: true, breaks: false, highlight });
// Prompts are typed by hand, so single newlines are meaningful.
const userMd = new MarkdownIt({ html: false, linkify: true, breaks: true, highlight });

// The agent vault's item panel (SA-435): the same, except an image is drawn as a link to it, since the panel's page
// loads no images (its CSP has no img-src). The link opens through the panel's own URL rule, like any other.
const vaultMd = new MarkdownIt({ html: false, linkify: true, breaks: false, highlight });
const vaultUserMd = new MarkdownIt({ html: false, linkify: true, breaks: true, highlight });
const vaultHandoffMd = new MarkdownIt({ html: false, linkify: true, breaks: true, highlight });
for (const md of [vaultMd, vaultUserMd, vaultHandoffMd]) {
  md.renderer.rules.image = (tokens, idx) => {
    const token = tokens[idx];
    const src = String(token.attrGet('src') ?? '');
    const alt = token.children?.length ? token.children.map((c) => c.content).join('') : token.content;
    return (
      `<a href="${escapeHtml(src)}" title="${escapeHtml(src)}" class="md-image">` +
      `<i class="codicon codicon-file-media"></i>${escapeHtml(alt || src)}</a>`
    );
  };
}

for (const md of [assistantMd, userMd, vaultMd, vaultUserMd, vaultHandoffMd]) {
  // markdown-it wraps highlight() output in another <pre> unless it already starts with "<pre"; return ours as-is.
  md.renderer.rules.fence = (tokens, idx) => highlight(tokens[idx].content.replace(/\n$/, ''), tokens[idx].info || '');
  const defaultLink = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    tokens[idx].attrSet('title', tokens[idx].attrGet('href') ?? '');
    return defaultLink(tokens, idx, options, env, self);
  };
}

/**
 * The lines a HANDOFF is made of: the five of the vault protocol's template, whose last was `Branch/PR` before template 3
 * and still is in older vaults, then the ones agents often add. Each may be bold, or have a note in brackets before its
 * colon. A list of names, not any "Word:", since a bullet's second line can start that way too.
 */
const HANDOFF_LINE =
  /^(?:\*\*)?(?:State|Done this session|Next steps?|Open questions?|Where the work is|Branch\/PR|Not verified|Not checked|Not run|Results|Tests|Plan usage)(?: \([^)]*\))?(?:\*\*)?:/;

// The template has no blank line after the bullets of "Done this session:", and markdown takes a line straight after a
// bullet as more of it. So in a HANDOFF one of its own lines, at the very start of a line, ends the list (SA-660). The
// rule only ever ends a paragraph inside a list; a quote's lines, code and indented lines never reach it or don't match.
vaultHandoffMd.block.ruler.before(
  'paragraph',
  'handoff_line',
  (state, line, _endLine, silent) => {
    const start = state.bMarks[line];
    return (
      silent &&
      state.sCount[line] < state.blkIndent &&
      (start === 0 || state.src[start - 1] === '\n') &&
      HANDOFF_LINE.test(state.src.slice(start, state.eMarks[line]))
    );
  },
  { alt: ['paragraph'] },
);

export function renderMarkdown(text: string, kind: 'assistant' | 'user' = 'assistant'): string {
  return (kind === 'user' ? userMd : assistantMd).render(text);
}

/**
 * As renderMarkdown, with images drawn as links (the vault item panel loads no images). 'handoff' is 'user' with a
 * HANDOFF's own lines kept out of the list above them.
 */
export function renderVaultMarkdown(text: string, kind: 'assistant' | 'user' | 'handoff' = 'assistant'): string {
  return (kind === 'handoff' ? vaultHandoffMd : kind === 'user' ? vaultUserMd : vaultMd).render(text);
}

export function highlightCode(code: string, lang: string): string {
  return highlight(code, lang);
}
