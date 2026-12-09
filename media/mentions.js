// The `@` menu's text handling in Chat here's message box (SA-124; Copilot CLI tabs too, SA-318): where an `@` mention is being typed, how the menu
// ranks the folder's files for it, and what picking one puts in the box; and the same for a `/word` of the `/` menu
// (SA-188). No DOM here: the page loads it before
// transcript.js (as `window.SessionsMentions`), and test/fileMentions.test.js requires it as a module.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SessionsMentions = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  /** At most this many rows show; typing more of the path narrows the rest down. */
  const MAX_ROWS = 50;

  /**
   * The mention the cursor is at the end of: an `@` at the start of the text or after whitespace, then what follows it
   * up to the cursor, with no space in it (or, after `@"`, no closing quote). `{ start, query }`, `start` being the
   * index of the `@` and `query` what was typed after it (without the quote); null when the cursor is not in one, as
   * in an email address (`me@example.com`).
   */
  function mentionAt(text, cursor) {
    const m = /(^|\s)@("[^"\n]*|[^\s"]*)$/.exec(String(text).slice(0, cursor));
    if (!m) return null;
    return { start: m.index + m[1].length, query: m[2].replace(/^"/, '') };
  }

  /**
   * `@path` as the tab's tool reads it. Claude Code (`'claude'`, the default) takes `@"path"` for a path with a space
   * (docs/dev/claude-stream-json.md section 19); Copilot CLI (`'copilot'`) has no quoting, so its mention is always bare
   * (docs/dev/copilot-chat.md, "`@path` mentions").
   */
  function mentionText(rel, tool) {
    return tool !== 'copilot' && /\s/.test(rel) ? `@"${rel}"` : `@${rel}`;
  }

  /**
   * The entries the tab's tool can take as a mention. Copilot CLI ends a mention at whitespace or a second `@`, with no
   * way to quote or escape either, so a path holding one is left out; Claude Code takes every path.
   */
  function mentionable(entries, tool) {
    return tool === 'copilot' ? entries.filter((p) => !/[\s@]/.test(p)) : entries;
  }

  /**
   * The text with the mention typed from `start` to `cursor` (and whatever of the same word runs on after the cursor)
   * replaced by `rel`'s mention (`mentionText` for `tool`) and a space: `{ text, cursor }`, the cursor just after the
   * space. A folder's trailing `/` is dropped, as Claude Code and Copilot CLI both take the folder by its name.
   */
  function insertMention(text, start, cursor, rel, tool) {
    const before = text.slice(0, start);
    const quoted = text[start + 1] === '"';
    const after = text.slice(cursor).replace(quoted ? /^[^"\n]*"?/ : /^[^\s]*/, '');
    const mention = mentionText(String(rel).replace(/\/$/, ''), tool);
    // No second space when a space or tab follows; before a line break one is added, so the cursor stays on the line.
    const gap = /^[ \t]/.test(after) ? '' : ' ';
    return { text: `${before}${mention}${gap}${after}`, cursor: before.length + mention.length + 1 };
  }

  /** What was typed is `rel` in full (case aside, a folder with or without its `/`): Enter sends rather than picks. */
  function typedInFull(rel, query) {
    const bare = (s) => String(s).toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
    return !!rel && bare(rel) === bare(query);
  }

  /** Whether the letters of `q` come in order in `s`. */
  function inOrder(s, q) {
    let i = 0;
    for (const c of s) if (c === q[i] && ++i === q.length) return true;
    return q.length === 0;
  }

  /**
   * The entries that match what was typed, best first, at most `limit`: those whose name starts with it, then those
   * whose path does, then those whose path has it anywhere, then those with its letters in order (two or more typed).
   * Case is ignored, `\` counts as `/`, and a leading `./` is dropped. Within each kind the list's own order holds
   * (shallowest first). `{ rows, more }`, `more` being how many matched beyond `limit`.
   */
  function rankMentions(entries, query, limit = MAX_ROWS) {
    const q = String(query).toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '');
    const tiers = [[], [], [], []];
    for (const e of entries) {
      const p = e.toLowerCase();
      const bare = p.replace(/\/$/, '');
      const name = bare.slice(bare.lastIndexOf('/') + 1);
      if (name.startsWith(q)) tiers[0].push(e);
      else if (p.startsWith(q)) tiers[1].push(e);
      else if (p.includes(q)) tiers[2].push(e);
      else if (q.length > 1 && inOrder(p, q)) tiers[3].push(e);
    }
    const all = tiers.flat();
    return { rows: all.slice(0, limit), more: Math.max(0, all.length - limit) };
  }

  /**
   * The `/word` the cursor is at the end of, for the `/` menu (SA-188): a `/` at the start of the text or after
   * whitespace, then what follows it up to the cursor, with no whitespace or `/` in it, and nothing but whitespace (or
   * the end) right after the cursor. `{ start, query }`, `start` being the index of the `/`; null otherwise, as inside
   * a path or a link (`src/a`, `http://`). The one exception is an MCP prompt's name, `mcp__<server>__<prompt>`, whose
   * prompt part may hold a `/` (SA-403): a word starting `mcp__` may hold one too.
   */
  function slashAt(text, cursor) {
    const t = String(text);
    if (cursor < t.length && !/\s/.test(t[cursor])) return null;
    const m = /(^|\s)\/(mcp__\S*|[^\s/]*)$/i.exec(t.slice(0, cursor));
    if (!m) return null;
    return { start: m.index + m[1].length, query: m[2] };
  }

  /**
   * The text with the `/word` typed from `start` to `cursor` replaced by `/name` and a space, the rest of the text
   * kept: `{ text, cursor }`, the cursor just after the space. No second space when a space or tab follows already;
   * before a line break the space is still added, so the cursor stays on the name's line.
   */
  function insertSlash(text, start, cursor, name) {
    const before = text.slice(0, start);
    const after = text.slice(cursor).replace(/^[^\s]*/, '');
    const gap = /^[ \t]/.test(after) ? '' : ' ';
    return { text: `${before}/${name}${gap}${after}`, cursor: before.length + name.length + 2 };
  }

  return { MAX_ROWS, mentionAt, mentionText, mentionable, insertMention, rankMentions, typedInFull, slashAt, insertSlash };
});
