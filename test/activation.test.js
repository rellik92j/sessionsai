// Loads the bundled extension (dist/extension.js) against a fake VS Code API (test/helpers/activation.js) and drives its
// webviews. Catches packaging problems such as a dependency failing to load at activation. This file: activation, the
// sidebar and its menus, Copilot CLI's sessions, the Agent Vault views, and keep-warm. The other activation*.test.js files
// do the same for the rest of the extension, one subject each, so that none comes near the time limit of a test file.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');
const {
  stopStandInsAndRemove,
  fakeVscode,
  waitFor,
  deactivateBundle,
  removeTempFolder,
  waitForLoadedState,
  writeSession,
  relocate,
  activateWithSidebar,
} = require('./helpers/activation');

test('bundled extension activates, fills the sidebar, and renders a transcript', async () => {
  // EXT_DIR lets this run against an unpacked .vsix to check what actually ships.
  const extDir = process.env.EXT_DIR || path.join(__dirname, '..');
  const bundle = path.join(extDir, 'dist', 'extension.js');
  assert.ok(fs.existsSync(bundle), 'run `npm run bundle` first');

  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-'));
  // The session's folder: an empty temp folder, so no project agents.
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-repo-'));
  const ts = new Date().toISOString();
  writeSession(path.join(projectsDir, 'C--repo'), 'aaaa-1111', [
    { type: 'user', message: { content: 'Add a **dark mode** toggle' }, cwd: repo, gitBranch: 'main', timestamp: ts },
    {
      type: 'assistant',
      message: {
        id: 'm1',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: 'Done:\n\n```ts\nconst x = 1;\n```' }],
        usage: { input_tokens: 10, cache_creation_input_tokens: 20000, cache_creation: { ephemeral_1h_input_tokens: 20000 }, cache_read_input_tokens: 0, output_tokens: 500 },
      },
      effort: 'high',
      timestamp: ts,
    },
    { type: 'ai-title', aiTitle: 'Dark mode toggle' },
  ]);

  const noSources = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-none-'));
  const state = {
    projectsDir,
    config: { copilotDir: noSources, vscodeUserDir: noSources, continueInNewSessionTarget: 'sameTool' },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
  };
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[bundle];
    const ext = require(bundle);
    // globalState: a plain object, so the test can see what is remembered.
    const globalState = { get: (k) => state.memento?.[k], update: async (k, v) => ((state.memento ??= {})[k] = v) };
    ext.activate({ subscriptions: [], extensionUri: vscode.Uri.file(extDir), globalState });

    // SA-433: the agent vault's host code is neither bundled nor loaded at activation; a vault view loads it on first use.
    const vaultFiles = /[\\/]vendor[\\/]vault[\\/](host|rules)\.cjs$/;
    assert.deepEqual(Object.keys(require.cache).filter((f) => vaultFiles.test(f)), []);
    assert.doesNotMatch(fs.readFileSync(bundle, 'utf8'), /var VaultService = class|chokidar/);

    const provider = state.providers['claudeSessions.list'];
    assert.ok(provider, 'sidebar webview provider registered');

    const posted = [];
    let handler;
    const view = {
      visible: true,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((handler = f), { dispose() {} }) },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    };
    // Focus Session Search before the view was ever opened: it is opened, and its page told once it is there.
    let focused = 0;
    state.commands['claudeSessions.list.focus'] = () => void focused++;
    await state.commands['claudeSessions.focusSearch']();
    assert.equal(focused, 1, 'the view is opened');
    provider.resolveWebviewView(view);
    assert.match(view.webview.html, /sidebar\.js/);
    assert.match(view.webview.html, /codicon\.css/);
    // The shared tooltips (SA-289): their stylesheet, and their script before the page's own, which writes the titles.
    assert.match(view.webview.html, /tooltip\.css/);
    assert.match(view.webview.html, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*viewKeyboard\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*sidebar\.js"/);

    handler({ type: 'ready' });
    assert.equal(posted.filter((m) => m.type === 'focusSearch').length, 1, 'the search box gets the keyboard once the page is there');
    const msg = await waitForLoadedState(posted);
    assert.ok(msg, 'state posted to sidebar');
    assert.equal(msg.loaded, true);
    assert.equal(msg.total, 1);
    assert.equal(msg.groups[0].sessions[0].title, 'Dark mode toggle');

    await state.commands['claudeSessions.openTranscript']({ sessionId: 'aaaa-1111' });
    const html = state.panels[0]?.webview.html ?? '';
    assert.match(html, /<strong>dark mode<\/strong>/);
    assert.match(html, /hljs-keyword/);
    assert.doesNotMatch(html, /data-highlight/);
    // Usage stats: context, a warm 1-hour cache, cost (10 input at $4, 20k 1h writes at $8 and 500 output at $20 per MTok = $0.17).
    assert.match(html, /claude-opus-5-5 · high/);
    assert.match(html, /20k<span> \/ 1M<\/span>/);
    assert.match(html, /class="stat cache" data-expires="\d+"/);
    assert.match(html, /<div class="stat-value">\$0\.17<\/div>/);
    // The same stats, compact, in the sticky top bar, with a second tool-call switch.
    assert.match(html, /<div class="topbar-stats"><button class="strip-stats" id="to-top"[^>]*>.*claude-opus-5-5 · high.*20k \/ 1M · 2%.*\$0\.17/);
    // Each figure's text in a span of its own, which a narrow bar cuts short, and its whole value in the title.
    assert.match(html, /<span class="model" title="Model: claude-opus-5-5 · high"><i class="codicon codicon-sparkle"><\/i><span>claude-opus-5-5 · high<\/span><\/span>/);
    assert.match(html, /<span title="Context window at the last request: 20k \/ 1M · 2%"><i class="codicon codicon-pie-chart"><\/i><span>20k \/ 1M · 2%<\/span><\/span>/);
    assert.match(html, /<span title="Cost at Claude API prices: \$0\.17"><i class="codicon codicon-credit-card"><\/i><span>\$0\.17<\/span><\/span>/);
    assert.match(html, /<span title="Tokens in and out: (\S+ in · \S+ out)"><i class="codicon codicon-symbol-numeric"><\/i><span>\1<\/span><\/span>/);
    assert.equal(html.match(/data-tools-toggle/g)?.length ?? 0, 0, 'no tool calls in this session, so no switches');
    const card = msg.groups[0].sessions[0];
    assert.ok(Math.abs(card.cost - 0.17004) < 1e-6);
    assert.ok(card.cacheExpires > Date.now());

    // Search: the sidebar sends the query, the host answers with matching ids, snippets and highlight words.
    const search = (query) => {
      handler({ type: 'search', query });
      return posted.filter((m) => m.type === 'searchResults').pop();
    };
    let results = search('"x = 1" toggle');
    assert.equal(results.query, '"x = 1" toggle');
    // Results are session keys, which stay unique across sources.
    assert.deepEqual(results.ids, ['claude:aaaa-1111']);
    assert.deepEqual(results.highlight, ['x = 1', 'toggle']);
    assert.match(results.snippets['claude:aaaa-1111'], /x = 1/);
    // Matched on the card alone: no snippet.
    results = search('dark OR nothing');
    assert.deepEqual(results.ids, ['claude:aaaa-1111']);
    assert.deepEqual(results.snippets, {});
    assert.deepEqual(search('"toggle dark"').ids, []);
    assert.deepEqual(search('toggle -const').ids, []);

    // Right-clicking a file searches the sidebar for its name, quoted when it has spaces.
    await state.commands['claudeSessions.searchForFile'](vscode.Uri.file(path.join(repo, 'toggle.ts')));
    assert.deepEqual(posted.filter((m) => m.type === 'setQuery').pop(), { type: 'setQuery', query: 'toggle.ts' });
    await state.commands['claudeSessions.searchForFile'](vscode.Uri.file(path.join(repo, 'dark mode.md')));
    assert.equal(posted.filter((m) => m.type === 'setQuery').pop().query, '"dark mode.md"');

    // Focus Session Search right after it, with the page not there yet: the file's name is not lost.
    provider.resolveWebviewView(view);
    const before = posted.length;
    await state.commands['claudeSessions.searchForFile'](vscode.Uri.file(path.join(repo, 'toggle.ts')));
    await state.commands['claudeSessions.focusSearch']();
    handler({ type: 'ready' });
    assert.deepEqual(posted.slice(before).filter((m) => m.type === 'setQuery' || m.type === 'focusSearch'), [{ type: 'setQuery', query: 'toggle.ts' }]);

    // Opening from a search passes the words on to the transcript page.
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111', highlight: ['const', 42] });
    await waitFor(() => /data-highlight=/.test(state.panels[0].webview.html), 'the transcript to render with highlights');
    assert.equal(state.panels.length, 1, 'existing panel reused');
    assert.match(state.panels[0].webview.html, /<body class="line-full reduce-motion-auto" data-session="[^"]*" data-highlight="\[&quot;const&quot;\]">/);
    assert.deepEqual(state.errors, []);

    // The transcriptLineWidth setting becomes a class on the page; an unknown value falls back to full.
    state.config = { ...(state.config ?? {}), transcriptLineWidth: 'narrow' };
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111' });
    await waitFor(() => !/line-full/.test(state.panels[0].webview.html), 'the transcript to render again');
    assert.match(state.panels[0].webview.html, /<body class="line-narrow reduce-motion-auto"/);
    state.config.transcriptLineWidth = 'huge';
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111' });
    await waitFor(() => !/line-narrow/.test(state.panels[0].webview.html), 'the transcript to render again');
    assert.match(state.panels[0].webview.html, /<body class="line-full reduce-motion-auto"/);
    delete state.config.transcriptLineWidth;

    // chatQuestionLayout: one question at a time unless it says stacked, and an open tab follows a change (SA-488).
    assert.doesNotMatch(state.panels[0].webview.html, /ask-stacked/);
    state.config.chatQuestionLayout = 'stacked';
    state.changeConfig('chatQuestionLayout');
    const layouts = () => state.panelPosts.filter((m) => m.type === 'questionLayout').map((m) => m.value);
    assert.deepEqual(layouts(), ['stacked']);
    handler({ type: 'run', command: 'openTranscript', id: 'aaaa-1111' });
    await waitFor(() => /<body class="[^"]* ask-stacked"/.test(state.panels[0].webview.html), 'the page to be drawn stacked');
    state.config.chatQuestionLayout = 'sideways';
    state.changeConfig('chatQuestionLayout');
    assert.deepEqual(layouts(), ['stacked', 'oneAtATime'], 'an unknown value is the default');
    delete state.config.chatQuestionLayout;

    // Transcripts share one preview tab until kept open (Keep open button, or keepOpen from a double-click).
    const open = (id, ...args) =>
      state.commands['claudeSessions.openTranscript']({ ...sessionA, id, title: `Session ${id}` }, ...args);
    const sessionA = { id: 'aaaa-1111', filePath: path.join(projectsDir, 'C--repo', 'aaaa-1111.jsonl'), projectDir: 'C--repo', cwd: repo, promptCount: 1 };
    const keepButton = /data-cmd="keepOpen"/;
    assert.match(state.panels[0].webview.html, keepButton, 'first tab is the preview');
    await open('bbbb');
    assert.equal(state.panels.length, 1, 'preview tab reused for another session');
    assert.equal(state.panels[0].title, 'Session bbbb');
    await state.panels[0].onMessage({ command: 'keepOpen' });
    await waitFor(() => !keepButton.test(state.panels[0].webview.html), 'the kept tab to render again');
    assert.doesNotMatch(state.panels[0].webview.html, keepButton, 'kept tab drops the button');
    await open('cccc');
    assert.equal(state.panels.length, 2, 'next transcript gets a new preview tab');
    await open('bbbb');
    assert.equal(state.panels.length, 2, 'kept session is focused, not reopened');
    assert.equal(state.panels[1].title, 'Session cccc', 'preview untouched');
    await open('cccc', [], true);
    assert.equal(state.panels.length, 2, 'keepOpen on the previewed session promotes it');
    assert.doesNotMatch(state.panels[1].webview.html, keepButton);
    await state.commands['claudeSessions.openTranscriptInNewTab']({ ...sessionA, id: 'dddd', title: 'Session dddd' });
    await open('eeee');
    assert.equal(state.panels.length, 4);
    assert.doesNotMatch(state.panels[2].webview.html, keepButton, 'Open in New Tab keeps it open');
    assert.match(state.panels[3].webview.html, keepButton);
    state.panels[3].dispose();
    await open('ffff');
    assert.equal(state.panels.length, 5, 'closing the preview tab means a new one next time');
    assert.deepEqual(state.errors, []);

    // A new tab is focused again once its first page has loaded, as long as it is still the active tab; the pages
    // after it (a rebuild, another session in the preview tab) leave focus alone.
    const reveals = (panel) => {
      const calls = [];
      panel.reveal = (...args) => calls.push(args);
      return calls;
    };
    const fresh = state.panels[4];
    const freshReveals = reveals(fresh);
    Object.assign(fresh, { active: true, viewColumn: 1 });
    await fresh.onMessage({ command: 'pageLoaded' });
    assert.deepEqual(freshReveals, [[1, false]], 'the new tab takes the keyboard once its page has loaded');
    await fresh.onMessage({ command: 'pageLoaded' });
    assert.equal(freshReveals.length, 1, 'a later page does not take focus again');
    fresh.dispose();
    await open('gggg');
    assert.equal(state.panels.length, 6, 'gggg opens in a new preview tab');
    const background = state.panels[5];
    const backgroundReveals = reveals(background);
    background.active = false;
    await background.onMessage({ command: 'pageLoaded' });
    assert.deepEqual(backgroundReveals, [], 'a tab that is no longer active is not brought forward');
    // A page that loads late after it was set leaves focus alone: by then the reader may be typing in a terminal or
    // the sidebar, which does not make the tab inactive.
    background.dispose();
    await open('hhhh');
    assert.equal(state.panels.length, 7, 'hhhh opens in a new preview tab');
    const late = state.panels[6];
    const lateReveals = reveals(late);
    Object.assign(late, { active: true, viewColumn: 1 });
    const realNow = Date.now;
    Date.now = () => realNow() + 2_000;
    try {
      await late.onMessage({ command: 'pageLoaded' });
    } finally {
      Date.now = realNow;
    }
    assert.deepEqual(lateReveals, [], 'a page that loads 2 s after it was set does not take the keyboard');

    // The time spent before the page is set (reading a big log, a slow git call) does not count: the reader is waiting
    // for the tab, so a page set 2 s after the tab opened still takes the keyboard when it loads at once (SA-70).
    // The fake's clock jumps 2 s as the extension sets the new tab's page.
    late.dispose();
    let skew = 0;
    Date.now = () => realNow() + skew;
    state.onPanel = (panel) => {
      let html = '';
      Object.defineProperty(panel.webview, 'html', {
        get: () => html,
        set: (v) => {
          if (!html) skew += 2_000;
          html = v;
        },
      });
    };
    let slowReveals;
    try {
      await open('iiii');
      const slow = state.panels[7];
      assert.equal(state.panels.length, 8, 'iiii opens in a new preview tab');
      slowReveals = reveals(slow);
      Object.assign(slow, { active: true, viewColumn: 1 });
      await slow.onMessage({ command: 'pageLoaded' });
      slow.dispose();
    } finally {
      Date.now = realNow;
      delete state.onPanel;
    }
    assert.equal(skew, 2_000, 'the page was set 2 s after the tab opened');
    assert.deepEqual(slowReveals, [[1, false]], 'a page set late but loaded at once takes the keyboard');

    // Opens a new preview tab for `id`, does `meanwhile` before its page loads, and returns the tab's reveals.
    const loadAfter = async (id, meanwhile, loaded = {}) => {
      await open(id);
      const panel = state.panels[state.panels.length - 1];
      const calls = reveals(panel);
      Object.assign(panel, { active: true, viewColumn: 1 });
      await meanwhile();
      calls.length = 0; // only what the page's load does
      await panel.onMessage({ command: 'pageLoaded', ...loaded });
      panel.dispose();
      return calls;
    };
    // The reader clicks or types somewhere else while the page loads: it stays there, though the tab is still active.
    assert.deepEqual(await loadAfter('jjjj', () => handler({ type: 'input' })), [], 'a click in the sidebar meanwhile keeps the keyboard there');
    assert.deepEqual(await loadAfter('kkkk', () => state.windowState.fire({ focused: false })), [], 'the window losing focus meanwhile');
    assert.deepEqual(await loadAfter('llll', () => state.activeTerminal.fire({})), [], 'another terminal becoming active meanwhile');
    // The reader clicked in the page before it loaded: a picker that click opened would close if the page took focus.
    assert.deepEqual(await loadAfter('tttt', () => {}, { touched: true }), [], 'a page already clicked in does not take the keyboard again');
    assert.deepEqual(await loadAfter('uuuu', () => {}, { touched: false }), [[1, false]], 'a page nobody touched takes it');
    // A click before the tab opened (the one that opens it) does not count, and neither does the second click of a
    // double-click, which asks for the same tab again.
    handler({ type: 'input' });
    const doubleClick = async () => {
      handler({ type: 'input' });
      await open('mmmm', [], true);
    };
    assert.deepEqual(await loadAfter('mmmm', doubleClick), [[1, false]], 'the second click of a double-click meanwhile');

    // Continue in new session, with continueInNewSessionTarget sameTool (state.config), so the session's own tool as
    // before Chat here was the default: the CLI is the terminal's process, with the handoff as one argument.
    await state.panels[0].onMessage({ command: 'continueInNewSession' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    const t = state.terminals.pop();
    assert.ok(t, 'terminal created');
    assert.equal(t.shellPath, 'claude');
    assert.equal(t.sent, undefined, 'nothing typed into a shell');
    assert.deepEqual(t.shellArgs.slice(0, 2), ['--name', 'Continued: Session bbbb']);
    const handoff = t.shellArgs[2];
    assert.equal(t.shellArgs.length, 3);
    assert.match(handoff, /## My last request\nAdd a \*\*dark mode\*\* toggle/);
    assert.match(handoff, /## Your last reply\nDone:/);
    assert.match(handoff, /wait for my instruction\.$/);
    assert.deepEqual(state.errors, []);

    // With model: tool, model, effort and agent picks (Default agent), then --model and --effort ahead of the handoff.
    const titles = [];
    state.pick = (items, options) => {
      titles.push(options.title);
      if (titles.length === 3) {
        assert.deepEqual(items.map((i) => i.label).slice(1), ['Low', 'Medium', 'High', 'Extra high', 'Max']);
        assert.equal(items.find((i) => i.value === 'xhigh').description, 'xhigh');
      }
      return items.find((i) => i.value === ['claude', 'sonnet', 'xhigh'][titles.length - 1]);
    };
    await state.panels[0].onMessage({ command: 'continueInNewSessionWithModel' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    const tm = state.terminals.pop();
    assert.equal(titles.length, 4, 'tool, model, effort, agent');
    assert.deepEqual(tm.shellArgs.slice(0, 6), ['--model', 'sonnet', '--effort', 'xhigh', '--name', 'Continued: Session bbbb']);
    // Default for both adds no flags; cancelling starts nothing.
    state.pick = (items) => items[0];
    await state.panels[0].onMessage({ command: 'continueInNewSessionWithModel' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    assert.equal(state.terminals.pop().shellArgs[0], '--name');
    state.pick = () => undefined;
    await state.panels[0].onMessage({ command: 'continueInNewSessionWithModel' });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(state.terminals.length, 0);
    // Continuing a continued session doesn't stack the prefix.
    await state.commands['claudeSessions.continueInNewSession']({ ...sessionA, title: 'Continued: Continued: Session aaaa' });
    await waitFor(() => state.terminals.length > 0, 'a terminal');
    assert.deepEqual(state.terminals.pop().shellArgs.slice(0, 2), ['--name', 'Continued: Session aaaa']);

    // Message box: the page says where it sends; sending resumes this session with the message as one argument.
    const composerData = (html) =>
      JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
    const box = composerData(state.panels[0].webview.html);
    assert.equal(box.target, 'here', 'Chat here by default, for a Claude Code session');
    assert.deepEqual(box.targets.map((t) => [t.id, t.same]), [['here', true], ['claude', true], ['chat-here', false], ['copilot-cli', false], ['vscode-chat', false]]);
    assert.deepEqual(box.chat.modes.map((m) => m.id), ['ask', 'acceptEdits', 'plan', 'auto', 'deny']);
    assert.equal(box.chat.mode, 'ask', '"Ask me" by default');
    assert.match(state.panels[0].webview.html, /id="chat-live"/);
    assert.match(state.panels[0].webview.html, /id="chat-mode"/);
    // The pickers are chips that open a list (SA-212), in the one composer-menu of the chat bar, not native selects.
    for (const [id, role] of [['chat-mode', 'Permission mode'], ['chat-model', 'Model'], ['chat-effort', 'Effort']]) {
      assert.match(state.panels[0].webview.html, new RegExp(`<button type="button" class="chat-pick" id="${id}" aria-haspopup="listbox" aria-expanded="false" aria-controls="chat-pick-menu" data-role="${role}"`));
    }
    assert.match(state.panels[0].webview.html, /<div class="composer-menu chat-pick-menu" id="chat-pick-menu" role="listbox" hidden>/);
    assert.doesNotMatch(state.panels[0].webview.html, /<select/);
    // SA-213: the chips sit in a toolbar inside the message box, before Send, and their list opens from the box. The
    // status row above the box holds the state, Stop, and Remote Control and End chat as icon-only named buttons.
    {
      const html = state.panels[0].webview.html;
      const boxHtml = html.slice(html.indexOf('<div class="composer-box">'), html.indexOf('id="composer-status"'));
      assert.match(boxHtml, /id="chat-pickers"[^>]*hidden>[^]*id="chat-mode"[^]*id="chat-model"[^]*id="chat-effort"[^]*<\/div>\s*<div class="composer-actions">/);
      assert.match(boxHtml, /id="chat-pick-menu"/);
      const bar = /<div class="chat-bar" id="chat-bar" hidden>([^]*?)\n {2}<\/div>/.exec(html)[1];
      assert.doesNotMatch(bar, /chat-pick/, 'no picker in the status row');
      assert.match(bar, /id="chat-state"[^]*id="chat-stop"[^]*id="chat-remote"[^]*id="chat-end"/);
      assert.match(bar, /id="chat-remote" aria-label="Remote Control" aria-pressed="false" hidden><i class="codicon codicon-remote" aria-hidden="true"><\/i><\/button>/);
      assert.match(bar, /id="chat-end" aria-label="End chat" title="End chat: closes the Claude Code process behind it" hidden><i class="codicon codicon-close" aria-hidden="true"><\/i><\/button>/);
    }
    // The model picker (SA-119): the aliases, and the session's own model from its log until one is picked.
    assert.match(state.panels[0].webview.html, /id="chat-model"/);
    assert.deepEqual(box.chat.models.map((m) => m.id), ['opus', 'sonnet', 'haiku', 'fable']);
    assert.equal(box.chat.state.model, undefined, 'no model in this log, none picked: the page shows Default');
    assert.equal(box.context, 0);
    assert.equal(typeof box.cacheExpires, 'number', 'when the prompt cache lapses, for the default');
    assert.equal(typeof box.contextTokens, 'number', 'and how big the conversation is');
    state.config = { ...(state.config ?? {}), closeTranscriptOnResume: false };
    const sendBox = async (msg) => {
      state.panelPosts.length = 0;
      await state.panels[0].onMessage({ command: 'send', ...msg });
      await waitFor(() => state.panelPosts.some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the page to hear sent or sendFailed');
      return state.panelPosts.map((m) => m.type).filter((t) => t === 'sent' || t === 'sendFailed').pop();
    };
    assert.equal(await sendBox({ text: 'Add tests\nfor it', target: 'claude', mode: 'same' }), 'sent');
    const rt = state.terminals.pop();
    assert.equal(rt.shellPath, 'claude');
    assert.deepEqual(rt.shellArgs, ['--resume', 'bbbb', 'Add tests\nfor it']);
    assert.equal(rt.sent, undefined, 'nothing typed into a shell');
    // A new session with a handoff that ends with the message.
    assert.equal(await sendBox({ text: 'Next step', target: 'claude', mode: 'handoff' }), 'sent');
    const ht = state.terminals.pop();
    assert.deepEqual(ht.shellArgs.slice(0, 2), ['--name', 'Continued: Session bbbb']);
    assert.match(ht.shellArgs[2], /Carry on with my next request:\n\nNext step$/);
    // VS Code Chat can't take a message into this session, so it gets a handoff, and is remembered.
    let chatOpen;
    state.commands['workbench.action.chat.newChat'] = () => {};
    state.commands['workbench.action.chat.open'] = (o) => (chatOpen = o);
    // Its folder isn't open in this window, whose folder the chat would work in: the message waits in the chat's box, and stays in this one (SA-719).
    const other = path.join(path.dirname(repo), 'other-folder');
    const folders = (...dirs) => (vscode.workspace.workspaceFolders = dirs.map((d) => ({ name: path.basename(d), uri: vscode.Uri.file(d) })));
    for (const [dirs, sends] of [
      [[], false],
      [[other], false],
      [[other, repo], true],
      [[path.dirname(repo)], true],
    ]) {
      folders(...dirs);
      state.infos = [];
      assert.equal(await sendBox({ text: 'Over to chat', target: 'vscode-chat', mode: 'same' }), sends ? 'sent' : 'sendFailed');
      assert.equal(chatOpen.isPartialQuery, !sends, `folders: ${dirs}`);
      assert.match(chatOpen.query, /Over to chat$/);
      assert.deepEqual(state.infos.map((i) => /^Your message was not sent/.test(i)), sends ? [] : [true]);
    }
    folders();
    delete state.infos;
    assert.equal(state.memento['composerTarget.claude'], 'vscode-chat');
    await state.panels[0].onMessage({ command: 'refresh' });
    await waitFor(() => composerData(state.panels[0].webview.html).target !== 'here', 'the transcript to render again');
    assert.equal(composerData(state.panels[0].webview.html).target, 'vscode-chat', 'the last tool chosen is the next default');
    // Nothing to send, or an unknown target: nothing happens and the page keeps the text.
    assert.equal(await sendBox({ text: '   ', target: 'claude', mode: 'same' }), 'sendFailed');
    assert.equal(await sendBox({ text: 'x', target: 'nope', mode: 'same' }), 'sendFailed');
    assert.equal(state.terminals.length, 0);
    delete state.config.closeTranscriptOnResume;
    delete state.memento['composerTarget.claude'];
    assert.deepEqual(state.errors, []);

    // Overview: one editor tab, filled when its page is ready, for the range the page asks for.
    const panelsBefore = state.panels.length;
    await state.commands['claudeSessions.openOverview']();
    await state.commands['claudeSessions.openOverview']();
    const overview = state.panels[state.panels.length - 1];
    assert.equal(state.panels.length, panelsBefore + 1, 'overview opened once');
    assert.match(overview.webview.html, /overview\.js/);
    assert.match(overview.webview.html, /tooltip\.css/);
    assert.match(overview.webview.html, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*overview\.js"/);
    state.panelPosts.length = 0;
    overview.onMessage({ type: 'ready', range: 7, scope: 'workspace' });
    const ov = state.panelPosts.filter((m) => m.type === 'state').pop();
    assert.ok(ov, 'state posted to overview');
    assert.equal(ov.scope, 'all', 'no folder open, so the workspace scope shows all projects');
    assert.equal(ov.hasWorkspace, false);
    assert.equal(ov.overview.range, 7);
    assert.equal(ov.overview.totals.sessions, 1);
    assert.ok(Math.abs(ov.overview.totals.cost - 0.17004) < 1e-6);
    assert.match(ov.overview.projects[0].name, /repo/);
    assert.deepEqual(ov.overview.models.map((m) => m.model), ['opus-5-5']);
    // Project filter: keys from allProjects; unknown ones are dropped.
    const repoKey = ov.overview.allProjects[0].key;
    overview.onMessage({ type: 'setFilters', range: 30, scope: 'pick', projects: [repoKey, 'nowhere'] });
    const filtered = state.panelPosts.filter((m) => m.type === 'state').pop();
    assert.equal(filtered.scope, 'pick');
    assert.equal(filtered.overview.range, 30);
    assert.deepEqual(filtered.overview.filter, [repoKey]);
    assert.equal(filtered.overview.totals.sessions, 1);
    // With a folder open, the workspace scope shows only sessions started inside it.
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(path.join(projectsDir, 'elsewhere')) }];
    overview.onMessage({ type: 'setFilters', range: 30, scope: 'workspace' });
    const ws = state.panelPosts.filter((m) => m.type === 'state').pop();
    assert.equal(ws.scope, 'workspace');
    assert.deepEqual(ws.workspaceKeys, []);
    assert.equal(ws.overview.totals.sessions, 0);
    vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(repo) }];
    overview.onMessage({ type: 'setFilters', range: 30, scope: 'workspace' });
    assert.equal(state.panelPosts.filter((m) => m.type === 'state').pop().overview.totals.sessions, 1);
    vscode.workspace.workspaceFolders = [];

    // Assets referenced by the webviews must exist on disk.
    for (const f of ['media/sidebar.js', 'media/sidebar.css', 'media/transcript.js', 'media/askState.js', 'media/transcript.css', 'media/overview.js', 'media/costLabel.js', 'media/overview.css', 'media/tooltip.js', 'media/tooltip.css', 'node_modules/@vscode/codicons/dist/codicon.css', 'node_modules/@vscode/codicons/dist/codicon.ttf']) {
      assert.ok(fs.existsSync(path.join(extDir, f)), `${f} exists`);
    }
  } finally {
    Module._load = originalLoad;
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(noSources, { recursive: true, force: true });
  }
});

test('the --agent agent is a label on the sidebar card, the transcript header and the Overview rows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-agent-label-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  try {
    const dir = path.join(projectsDir, 'C--work-demo');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'agent-setting.jsonl'), path.join(dir, 'agent-0001.jsonl'));
    const demo = path.join(root, 'demo');
    relocate(dir, 'C:\\work\\demo', demo);
    // Renamed but started without --agent: agent-name holds its name, which is no agent.
    writeSession(dir, 'plain-0002', [
      { type: 'custom-title', customTitle: 'Tidy the docs' },
      { type: 'agent-name', agentName: 'Tidy the docs' },
      { type: 'user', message: { content: 'Tidy the README' }, cwd: demo, timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { send, last } = await activateWithSidebar(state);
    const cards = last('state').groups.flatMap((g) => g.sessions);
    const card = (id) => cards.find((c) => c.id === `claude:${id}`);
    assert.equal(card('agent-0001').agent, 'planner');
    // A rename is the title, exactly as typed, whether or not the session ran under --agent.
    assert.equal(card('agent-0001').title, 'Plan the release');
    assert.equal(card('plain-0002').agent, undefined, 'no agent, no label');
    assert.equal(card('plain-0002').title, 'Tidy the docs');
    send({ type: 'search', query: 'planner' });
    assert.deepEqual(last('searchResults').ids, ['claude:agent-0001'], 'the label is searchable');

    const chip = /<span class="chip agent" title="Agent"><i class="codicon codicon-hubot"><\/i>planner<\/span>/;
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:agent-0001' });
    assert.match(state.panels[0].webview.html, chip);
    assert.match(state.panels[0].webview.html, /<h1>Plan the release<\/h1>/);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:plain-0002' });
    assert.doesNotMatch(state.panels[0].webview.html, /chip agent/);
    assert.match(state.panels[0].webview.html, /<h1>Tidy the docs<\/h1>/);

    await state.commands['claudeSessions.openOverview']();
    const overview = state.panels[state.panels.length - 1];
    overview.onMessage({ type: 'ready', range: 0, scope: 'all' });
    const ov = state.panelPosts.filter((m) => m.type === 'state').pop().overview;
    assert.deepEqual(ov.recentSessions.map((s) => [s.id, s.agent, s.title]), [['claude:agent-0001', 'planner', 'Plan the release'], ['claude:plain-0002', undefined, 'Tidy the docs']]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an item panel holds the vault only while it is visible, and one hold at most (SA-435)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-panel-'));
  const state = { config: {}, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    const { VaultItemPanels } = require('../out/vaultItemPanel');
    let holds = 0;
    let most = 0;
    const host = {
      state: { kind: 'closed' },
      acquire() {
        most = Math.max(most, ++holds);
        let held = true;
        return { dispose: () => held && ((held = false), holds--) };
      },
      onDidChangeState: () => ({ dispose() {} }),
      onChanged: () => ({ dispose() {} }),
    };
    state.onPanel = (p) => (p.visible = true);
    const panels = new VaultItemPanels({ extensionUri: vscode.Uri.file(root), host, log() {}, revealInOS: async () => {} });
    panels.open('DEMO-1');
    assert.equal(holds, 1);
    const p = state.panels[0];
    p.visible = false;
    p.viewState();
    assert.equal(holds, 0);
    p.visible = true;
    p.viewState();
    p.viewState();
    assert.equal(holds, 1);
    panels.open('DEMO-1');
    assert.equal(state.panels.length, 1, 'an open item is revealed, not opened twice');
    p.dispose();
    assert.equal(holds, 0);
    assert.equal(most, 1);
    assert.deepEqual(panels.openKeys, []);
  } finally {
    Module._load = originalLoad;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the Agent Vault view (SA-434): its page, the vault held only while visible, its rows, and a row opening the item panel (SA-435) and its edits (SA-436)', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-view-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  // How long a wait on the vault gets: see `edit` below.
  const VAULT_WAIT_MS = 30_000;
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic ready thing' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic taken thing', assignee: 'ext-worker@a-branch' });
    // For the item panel (SA-435): a HANDOFF, a URL, a stream path the guard refuses, and an item link.
    await svc.updateItem('DEMO-1', { description: '## Synthetic\n\nSee [the page](https://example.com/page).' });
    await svc.addComment('DEMO-1', 'HANDOFF\nState: synthetic');
    await svc.addLink('DEMO-1', { type: 'url', target: 'https://example.com/x', label: 'PR #1' });
    await svc.addLink('DEMO-1', { type: 'file', target: 'C:\\x\\evil.exe::$DATA' });
    await svc.addLink('DEMO-1', { type: 'item', target: 'DEMO-2' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    writeSession(path.join(projectsDir, 'C--work-demo'), 'vault-0001', [
      { type: 'user', message: { content: 'Plan the work' }, cwd: path.join(root, 'demo'), timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    // The view's core comes through requireOnOwnRepo, never a plain `require`, whose Git commands would follow a variable
    // that names another repository (SA-554). A cached file's `require` comes through `_load` too.
    const required = [];
    const originalLoad = Module._load;
    t.mock.method(Module, '_load', function (request, ...rest) {
      required.push(request);
      return originalLoad.call(this, request, ...rest);
    });
    const { vscode } = await activateWithSidebar(state);
    const provider = state.providers['claudeSessions.vault'];
    assert.ok(provider, 'the Agent Vault view is registered');
    assert.ok(state.commands['claudeSessions.vault.openItem'], 'and its open command');
    // Contributed beside Sessions, collapsed until opened; the command is in the palette once a vault folder is set.
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes;
    assert.deepEqual(manifest.views.claudeSessions.map((v) => v.id), ['claudeSessions.list', 'claudeSessions.vault']);
    assert.equal(manifest.views.claudeSessions[1].visibility, 'collapsed');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.openItem')?.when, "config.claudeSessions.agentVault.folder != ''");
    // Start a Worker (SA-438): registered, in the palette once a folder is set, with its three settings.
    assert.ok(state.commands['claudeSessions.vault.startWorker'], 'and its start-a-worker command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.startWorker')?.when, "config.claudeSessions.agentVault.folder != ''");
    const props = (Array.isArray(manifest.configuration) ? manifest.configuration[0] : manifest.configuration).properties;
    assert.equal(props['claudeSessions.agentVault.startWorkerIn'].default, 'chatHere');
    assert.equal(props['claudeSessions.agentVault.workerWorktree'].default, true);
    assert.equal(props['claudeSessions.agentVault.projects'].scope, 'machine');
    // Removing finished workers' worktrees (SA-459): registered, in the palette and the view's title menu, its setting on.
    assert.ok(state.commands['claudeSessions.vault.addProject'], 'and its add-project command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.addProject')?.when, "config.claudeSessions.agentVault.folder != ''");
    assert.equal(manifest.menus['view/title'].find((m) => m.command === 'claudeSessions.vault.addProject')?.when, "view == claudeSessions.vault && config.claudeSessions.agentVault.folder != ''");
    assert.ok(state.commands['claudeSessions.vault.addAgents'], 'and its add-agents command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.addAgents')?.when, "config.claudeSessions.agentVault.folder != ''");
    assert.equal(manifest.menus['view/title'].find((m) => m.command === 'claudeSessions.vault.addAgents')?.when, "view == claudeSessions.vault && config.claudeSessions.agentVault.folder != ''");
    assert.ok(state.commands['claudeSessions.vault.tailorAgents'], 'and its tailor-agents command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.tailorAgents')?.when, "config.claudeSessions.agentVault.folder != ''");
    const inMenu = manifest.menus['view/title'].filter((m) => m.group?.startsWith('1_workers@')).sort((a, b) => a.group.localeCompare(b.group));
    assert.deepEqual(inMenu.map((m) => m.command.split('.').at(-1)), ['addProject', 'addAgents', 'tailorAgents', 'removeWorkerWorktrees']);
    assert.equal(inMenu[2].when, "view == claudeSessions.vault && config.claudeSessions.agentVault.folder != ''");
    assert.ok(state.commands['claudeSessions.vault.removeWorkerWorktrees'], 'and its remove-worktrees command');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === 'claudeSessions.vault.removeWorkerWorktrees')?.when, "config.claudeSessions.agentVault.folder != ''");
    assert.equal(manifest.menus['view/title'].find((m) => m.command === 'claudeSessions.vault.removeWorkerWorktrees')?.when, 'view == claudeSessions.vault');
    assert.equal(props['claudeSessions.agentVault.offerWorkerWorktreeRemoval'].default, true);

    const posted = [];
    let send;
    let visibility;
    const view = {
      visible: false,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((send = f), { dispose() {} }) },
      onDidChangeVisibility: (f) => ((visibility = f), { dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    };
    provider.resolveWebviewView(view);
    const html = view.webview.html;
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    assert.doesNotMatch(html, /unsafe-inline/);
    assert.match(html, /codicon\.css/);
    assert.match(html, /vault\.css">\s*<link rel="stylesheet" href="[^"]*vaultView\.css">\s*<link rel="stylesheet" href="[^"]*tooltip\.css/);
    assert.match(html, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultFilter\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultPage\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultRowMenu\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*viewKeyboard\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vault\.js"/);
    assert.match(html, /<body class="reduce-motion-[a-z]+"/);

    // Resolved while hidden (a collapsed view is never resolved at all): the vault is not opened.
    send({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(posted.filter((m) => m.type === 'state' && m.state.kind === 'open').length, 0);

    // Shown: it opens the vault and posts the rows.
    view.visible = true;
    visibility();
    send({ type: 'ready' });
    const open = () => posted.filter((m) => m.type === 'state' && m.state.kind === 'open').pop();
    await waitFor(() => open(), 'the view to post the open vault', VAULT_WAIT_MS);
    Module._load.mock.restore();
    assert.deepEqual(required.map((r) => /[\\/]vendor[\\/]vault[\\/](\w+)\.cjs$/.exec(r)?.[1]).filter(Boolean), ['rules']);
    const model = open().state.model;
    assert.deepEqual(model.ready.map((r) => r.key), ['DEMO-1']);
    assert.deepEqual(model.groups.find((g) => g.status === 'todo').rows.map((r) => [r.key, r.assignee]), [['DEMO-1', undefined], ['DEMO-2', 'ext-worker@a-branch']]);
    assert.equal(view.description, '1 ready');

    // A row's menu runs the vault tab's commands (SA-513), told apart by the webview it was in: only a picker of the
    // view's rows switches its Escape key binding on.
    const contexts = [];
    state.commands.setContext = (key, on) => void (key === 'claudeSessions.vaultRowPicker' && contexts.push(on));
    let pickers = 0;
    const { showQuickPick } = vscode.window;
    vscode.window.showQuickPick = async () => void pickers++;
    for (const [webview, seen] of [['claudeSessions.vaultTab', []], ['claudeSessions.vault', [true, false]]]) {
      await state.commands['claudeSessions.vault.row.priority']({ webview, webviewSection: 'vaultItem', vaultItemKey: 'DEMO-1', vaultRoot: open().state.root });
      assert.deepEqual(contexts, seen, webview);
    }
    assert.equal(pickers, 2);
    vscode.window.showQuickPick = showQuickPick;

    // A row opens the item's panel (SA-435), not its file.
    state.onPanel = (p) => (p.visible = true);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);
    const external = [];
    vscode.env.openExternal = async (u) => void external.push(u.fsPath);
    send({ type: 'open', key: 'DEMO-1' });
    await waitFor(() => state.panels.length === 1, 'the item panel to open');
    const panel = state.panels[0];
    assert.equal(panel.iconPath.id, 'tasklist');
    assert.equal(state.shownDocuments?.length ?? 0, 0, 'no editor was opened');
    const panelHtml = panel.webview.html;
    const panelCsp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(panelHtml)?.[1] ?? '';
    // The whole policy: the formatted description editor (SA-522) must not loosen it.
    assert.match(panelCsp, /^default-src 'none'; style-src [^;' ]+; font-src [^;' ]+; script-src 'nonce-[A-Za-z0-9+/=]+'$/);
    assert.match(panelHtml, /data-description-editor="[^"]*dist[^"]*webview[^"]*descriptionEditor\.js"/);
    assert.doesNotMatch(panelHtml, /unsafe-inline/);
    assert.match(panelHtml, /src="[^"]*tooltip\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*vaultItem\.js"/);
    assert.match(panelHtml, /<body class="reduce-motion-[a-z]+"/);
    await panel.onMessage({ type: 'ready' });
    const itemState = (key) => state.panelPosts.filter((m) => m.type === 'state' && m.state.kind === 'open' && m.state.model.key === key).pop();
    await waitFor(() => itemState('DEMO-1'), 'the panel to post the item', VAULT_WAIT_MS);
    const item = itemState('DEMO-1').state.model;
    assert.equal(panel.title, 'DEMO-1 Synthetic ready thing');
    assert.equal(item.pinned, 0);
    assert.equal(item.comments[0].handoff, true);
    assert.match(item.descriptionHtml, /<h2>Synthetic<\/h2>/);
    assert.deepEqual(item.links.map((l) => [l.type, l.status]), [['url', undefined], ['file', undefined], ['item', 'todo']]);
    assert.deepEqual(item.backlinks, []);

    // The same row again reveals the panel rather than opening a second one.
    send({ type: 'open', key: 'DEMO-1' });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(state.panels.length, 1);

    // Links: the URL opens; the stream path is refused before anything opens; the item link opens its panel.
    await panel.onMessage({ type: 'openLink', i: 0 });
    assert.deepEqual(external, ['https://example.com/x']);
    await panel.onMessage({ type: 'openLink', i: 1 });
    assert.match(warnings.at(-1), /colon/);
    await panel.onMessage({ type: 'openHref', href: 'command:workbench.action.quit' });
    assert.equal(external.length, 1, 'a command: link in markdown was opened');
    await panel.onMessage({ type: 'openHref', href: 'https://example.com/page' });
    assert.deepEqual(external, ['https://example.com/x', 'https://example.com/page']);
    await panel.onMessage({ type: 'openLink', i: 99 });
    await panel.onMessage({ type: 'openLink', i: 2 });
    assert.equal(state.panels.length, 2);
    await state.panels[1].onMessage({ type: 'ready' });
    await waitFor(() => itemState('DEMO-2'), 'the item link to open DEMO-2\'s panel', VAULT_WAIT_MS);
    assert.equal(state.panels[1].title, 'DEMO-2 Synthetic taken thing');
    state.panels[1].dispose();

    // Edits (SA-436). What is on disk is read back through a second VaultService, as an agent would see it.
    const rules = require(path.join(__dirname, '..', 'vendor', 'vault', 'rules.cjs'));
    const onDisk = async (key) => (await svc.snapshot()).items.find((i) => i.key === key);
    const results = () => state.panelPosts.filter((m) => m.type === 'editResult');
    const lastResult = () => results().at(-1);
    // The page's message, and the panel's answer to it: the next editResult for that edit.
    const opOf = (type) => ({ saveSummary: 'summary', saveDescription: 'description', addComment: 'comment' })[type] ?? type.slice(4).toLowerCase();
    // Each write is a vault commit, a git process. Under load (32 test processes and 24 CPU burners, SA-465) an answer
    // took up to 8.8 s, near the default 10 s deadline, and a full suite beside other workers is busier still. The
    // answer is the signal; the longer deadline only says how long a stuck write gets before the test names it.
    const edit = async (msg) => {
      const before = results().length;
      // The page sends the vault each text was started in (SA-482): the one its state named.
      panel.onMessage({ root: itemState('DEMO-1').state.root, ...msg });
      await waitFor(() => results().slice(before).some((r) => r.op === opOf(msg.type)), `the answer to ${msg.type}`, VAULT_WAIT_MS);
    };
    let modal;
    vscode.window.showWarningMessage = async (m, ...rest) => {
      warnings.push(m);
      return typeof rest[0] === 'object' && rest[0]?.modal ? modal?.(m, rest.slice(1)) : undefined;
    };
    state.infos = [];

    // A save carries no key the panel listens to: a forged one still writes DEMO-1 only.
    await edit({ type: 'saveSummary', text: '  Renamed ready thing ', base: 'Synthetic ready thing', key: 'DEMO-2' });
    assert.deepEqual(lastResult(), { type: 'editResult', op: 'summary', outcome: 'saved' });
    assert.equal((await onDisk('DEMO-1')).summary, 'Renamed ready thing');
    assert.equal((await onDisk('DEMO-2')).summary, 'Synthetic taken thing');
    // A summary that isn't one line is refused here, before the vault.
    await edit({ type: 'saveSummary', text: 'two\nlines', base: 'Renamed ready thing' });
    assert.equal(lastResult().outcome, 'failed');
    assert.match(lastResult().error, /one line/);

    // The status picker offers only the workflow's moves from todo, and writes the one picked.
    let offered;
    state.pick = (items) => ((offered = items.map((i) => i.status)), items.find((i) => i.status === 'in_progress'));
    await edit({ type: 'pickStatus' });
    assert.deepEqual(offered, [...rules.TRANSITIONS.todo]);
    assert.ok(!offered.includes('in_review'));
    assert.equal((await onDisk('DEMO-1')).status, 'in_progress');
    assert.equal(lastResult().outcome, 'saved');

    // Another writer moves it while the picker is open: nothing is written, and the picker opens again from there.
    const picks = [];
    state.pick = async (items) => {
      picks.push(items.map((i) => i.status));
      if (picks.length === 1) {
        await svc.transition('DEMO-1', 'blocked');
        return items.find((i) => i.status === 'done');
      }
      return undefined;
    };
    await edit({ type: 'pickStatus' });
    assert.deepEqual(picks, [[...rules.TRANSITIONS.in_progress], [...rules.TRANSITIONS.blocked]]);
    assert.match(state.infos.at(-1), /DEMO-1 moved to Blocked while the picker was open/);
    assert.equal((await onDisk('DEMO-1')).status, 'blocked');
    assert.equal(lastResult().outcome, 'cancelled');

    // Priority; and while one picker is open, a second edit is refused rather than run beside it.
    let release;
    state.pick = (items) => new Promise((r) => (release = () => r(items.find((i) => i.priority === 'high'))));
    const first = edit({ type: 'pickPriority' });
    await waitFor(() => release, 'the priority picker');
    await edit({ type: 'pickLabels' });
    assert.deepEqual(lastResult(), { type: 'editResult', op: 'labels', outcome: 'failed', error: 'Another change to this item is still being made.' });
    release();
    await first;
    assert.equal((await onDisk('DEMO-1')).priority, 'high');

    // Labels: ticked and new ones become labels to add and remove. The picker opens from the item as the panel last heard
    // of it (SA-514), so wait for the panel to show the label another writer set.
    await svc.updateItem('DEMO-1', { labels: ['old-label'] });
    await waitFor(() => itemState('DEMO-1').state.model.fields.labels.includes('old-label'), 'the panel to show the new label', VAULT_WAIT_MS);
    state.pick = (items, options) => {
      assert.equal(options.canPickMany, true);
      assert.equal(items.find((i) => i.value === 'old-label').picked, true);
      return items.filter((i) => i.label.includes('New label'));
    };
    state.input = (options) => (assert.equal(options.validateInput('a,b'), 'A label has no comma.'), 'fresh-label');
    await edit({ type: 'pickLabels' });
    assert.deepEqual((await onDisk('DEMO-1')).labels, ['fresh-label']);

    // Assignee: typed, then replacing it asks first (Cancel keeps it; Unassign clears it).
    state.pick = (items) => items.find((i) => i.label.includes('Someone else'));
    state.input = (options) => (assert.equal(options.validateInput('me'), '"me" names nobody: use a name.'), 'ext-worker@typed');
    await edit({ type: 'pickAssignee' });
    assert.equal((await onDisk('DEMO-1')).assignee, 'ext-worker@typed');
    state.pick = (items) => items.find((i) => i.value === null);
    modal = () => undefined;
    await edit({ type: 'pickAssignee' });
    assert.equal((await onDisk('DEMO-1')).assignee, 'ext-worker@typed');
    assert.match(warnings.at(-1), /ext-worker@typed holds DEMO-1\. Unassign it\?/);
    modal = (m, actions) => actions[0];
    await edit({ type: 'pickAssignee' });
    assert.equal((await onDisk('DEMO-1')).assignee, undefined);

    // The description changed on disk while it was being edited: Cancel writes nothing, Overwrite writes the draft.
    await svc.updateItem('DEMO-1', { description: 'Written by an agent meanwhile' });
    modal = () => undefined;
    await edit({ type: 'saveDescription', text: 'My draft', base: '## Synthetic\n\nSee [the page](https://example.com/page).' });
    assert.equal(lastResult().outcome, 'cancelled');
    assert.match(warnings.at(-1), /DEMO-1's description changed on disk while you were editing it/);
    assert.equal((await onDisk('DEMO-1')).description, 'Written by an agent meanwhile');
    modal = (m, actions) => actions.at(-1);
    await edit({ type: 'saveDescription', text: 'My draft\r\n', base: '## Synthetic\n\nSee [the page](https://example.com/page).' });
    assert.equal(lastResult().outcome, 'saved');
    assert.equal((await onDisk('DEMO-1')).description, 'My draft');
    // Unchanged since the editor opened (as core stores it): no question asked.
    const asked = warnings.length;
    await edit({ type: 'saveDescription', text: 'My second draft', base: 'My draft\r\n  ' });
    assert.equal(warnings.length, asked);
    assert.equal((await onDisk('DEMO-1')).description, 'My second draft');
    // The preview is drawn by the panel's markdown renderer.
    panel.onMessage({ type: 'preview', text: '## Previewed', n: 3 });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'preview' && m.n === 3), 'the preview');
    assert.match(state.panelPosts.filter((m) => m.type === 'preview').at(-1).html, /<h2>Previewed<\/h2>/);

    // Comments (SA-454): signed with the comment author setting, "user" when unset, at application scope; never "me".
    assert.equal(props['claudeSessions.agentVault.commentAuthor'].default, 'user');
    assert.equal(props['claudeSessions.agentVault.commentAuthor'].scope, 'application');
    assert.deepEqual(itemState('DEMO-1').state.commentAs, { author: 'user' });
    const commentsOn = async (key) => ((await onDisk(key)).comments ?? []).map((c) => [c.author, c.body]);
    const before = (await commentsOn('DEMO-1')).length;
    // A forged key is not read: the comment goes on the panel's own item.
    await edit({ type: 'addComment', body: '  A synthetic review  ', key: 'DEMO-2' });
    assert.deepEqual(lastResult(), { type: 'editResult', op: 'comment', outcome: 'saved' });
    assert.deepEqual((await commentsOn('DEMO-1')).at(-1), ['user', 'A synthetic review']);
    assert.deepEqual(await commentsOn('DEMO-2'), []);
    // A blank body is refused before the vault.
    await edit({ type: 'addComment', body: ' \n ' });
    assert.equal(lastResult().outcome, 'failed');
    assert.match(lastResult().error, /empty/);
    assert.match(warnings.at(-1), /^Could not add the comment to DEMO-1: /);
    // "me" in the setting: the page is told why, and nothing is signed with it.
    state.config['agentVault.commentAuthor'] = 'me';
    state.changeConfig('agentVault.commentAuthor');
    await waitFor(() => 'problem' in (itemState('DEMO-1')?.state.commentAs ?? {}), 'the page to be told "me" is no name', VAULT_WAIT_MS);
    assert.match(itemState('DEMO-1').state.commentAs.problem, /names nobody/);
    await edit({ type: 'addComment', body: 'Would be unsigned' });
    assert.equal(lastResult().outcome, 'failed');
    assert.match(lastResult().error, /names nobody.*Comment Author/);
    // A name: the page says it, and the next comment carries it.
    state.config['agentVault.commentAuthor'] = '  e2e-reviewer ';
    state.changeConfig('agentVault.commentAuthor');
    await waitFor(() => itemState('DEMO-1')?.state.commentAs?.author === 'e2e-reviewer', 'the page to be told the new name', VAULT_WAIT_MS);
    await edit({ type: 'addComment', body: 'HANDOFF\nState: synthetic, from the panel' });
    assert.equal(lastResult().outcome, 'saved');
    assert.equal((await commentsOn('DEMO-1')).length, before + 2);
    assert.deepEqual((await commentsOn('DEMO-1')).at(-1), ['e2e-reviewer', 'HANDOFF\nState: synthetic, from the panel']);
    delete state.config['agentVault.commentAuthor'];
    let openedCommentSetting;
    state.commands['workbench.action.openSettings'] = (q) => (openedCommentSetting = q);
    await panel.onMessage({ type: 'openCommentSetting' });
    assert.equal(openedCommentSetting, 'claudeSessions.agentVault.commentAuthor');
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);

    // From the palette: a typed key in any case; a key that names nothing opens nothing and says so.
    state.drive = (qp) => (qp.type('demo-2'), qp.enter());
    await state.commands['claudeSessions.vault.openItem']();
    delete state.drive;
    assert.equal(state.panels.length, 3);
    await state.commands['claudeSessions.vault.openItem']('DEMO-99');
    assert.equal(state.panels.length, 3);
    assert.equal(warnings.at(-1), 'The agent vault has no item DEMO-99.');
    state.panels[2].dispose();
    // Hidden, then closed: the panel lets the vault go.
    panel.visible = false;
    panel.viewState();
    panel.dispose();

    // Hidden again: the page is gone until it says ready, so nothing more is posted to it.
    view.visible = false;
    visibility();
    const count = posted.length;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(posted.length, count);

    // The no-vault states, and the setting the page's button opens.
    let openedSetting;
    state.commands['workbench.action.openSettings'] = (q) => (openedSetting = q);
    send({ type: 'openSetting' });
    assert.equal(openedSetting, 'claudeSessions.agentVault.folder');
    delete state.config['agentVault.folder'];
    state.changeConfig('agentVault.folder');
    view.visible = true;
    visibility();
    send({ type: 'ready' });
    await waitFor(() => posted.at(-1)?.state?.kind === 'none', 'the no-folder state');
    assert.match(posted.at(-1).state.reason, /empty/);
    assert.equal(view.description, undefined);
    state.config['agentVault.folder'] = projectsDir;
    state.changeConfig('agentVault.folder');
    await waitFor(() => posted.at(-1)?.state?.kind === 'refused', 'the not-a-vault state');
    assert.match(posted.at(-1).state.reason, /not a vault/);
    view.visible = false;
    visibility();
    assert.deepEqual(state.errors, []);

    // The extension stops: the Escape key binding is off, whatever was open.
    contexts.length = 0;
    await deactivateBundle();
    assert.deepEqual(contexts, [false]);
  } finally {
    await svc.stopWatching();
    // SA-464: however the test ended, the window closes. A view or panel still holding the vault (a test that failed
    // part-way) leaves its watcher open, which can hold the folder and keeps this process from exiting.
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test('the agent vault\'s editor tab (SA-496): one per window, its rows and orders, the vault held only while it is visible', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-tab-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  const VAULT_WAIT_MS = 30_000;
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic epic', type: 'epic', status: 'in_progress' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic child', parent: 'DEMO-1' });
    await svc.createItem({ project: 'DEMO', summary: 'A synthetic finished thing', status: 'done' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    fs.mkdirSync(projectsDir, { recursive: true });
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    await activateWithSidebar(state);

    // The command and the view's title icon, both only once a vault folder is set.
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes;
    const id = 'claudeSessions.vault.openTab';
    const folderSet = "config.claudeSessions.agentVault.folder != ''";
    assert.equal(manifest.commands.find((c) => c.command === id)?.icon, '$(table)');
    assert.equal(manifest.menus.commandPalette.find((m) => m.command === id)?.when, folderSet);
    const icon = manifest.menus['view/title'].find((m) => m.command === id);
    assert.equal(icon?.when, `view == claudeSessions.vault && ${folderSet}`);
    assert.match(icon.group, /^navigation/);

    state.onPanel = (p) => (p.visible = true);
    state.commands[id]();
    assert.equal(state.panels.length, 1);
    const panel = state.panels[0];
    assert.equal(panel.iconPath.id, 'table');
    let revealed = 0;
    panel.reveal = () => revealed++;
    state.commands[id]();
    assert.equal(state.panels.length, 1, 'a second open brings the same tab forward');
    assert.equal(revealed, 1);

    const { html } = panel.webview;
    const csp = /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)?.[1] ?? '';
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    assert.doesNotMatch(html, /unsafe-inline/);
    const files = [...html.matchAll(/(?:src|href)="[^"]*?([\w.]+\.(?:js|css))"/g)].map((m) => m[1]);
    assert.deepEqual(files, ['codicon.css', 'vault.css', 'vaultTab.css', 'tooltip.css', 'tooltip.js', 'vaultFilter.js', 'vaultPage.js', 'vaultRowMenu.js', 'vaultTabRows.js', 'vaultTabDrag.js', 'vaultTab.js']);

    // Its rows, by status until asked otherwise.
    const states = () => state.panelPosts.filter((m) => m.type === 'state');
    const isOpen = (m) => m?.state.kind === 'open' && !m.state.updating;
    const shows = (what, check = () => true) => waitFor(() => isOpen(states().at(-1)) && check(states().at(-1).state.model), what, VAULT_WAIT_MS);
    const entries = (sections) => sections.flatMap((s) => s.entries.map((e) => [e.key, e.depth]));
    panel.onMessage({ type: 'ready', view: null, seq: 0 });
    await shows('the tab to post the open vault');
    const { model } = states().at(-1).state;
    assert.deepEqual(model.rows.map((r) => [r.key, r.ready, r.closed]).sort(), [['DEMO-1', false, false], ['DEMO-2', true, false], ['DEMO-3', false, true]]);
    assert.deepEqual(model.view, { group: 'status', sort: null });
    assert.deepEqual(model.sections.map((s) => s.status), ['in_progress', 'in_review', 'blocked', 'todo', 'done', 'disregard']);

    // Another order is answered at once, with the rows it has and which request it answers.
    const view = { group: 'parent', sort: { column: 'key', dir: 'desc' } };
    const before = state.panelPosts.length;
    panel.onMessage({ type: 'arrange', view, seq: 1 });
    assert.equal(state.panelPosts.length, before + 1);
    const order = state.panelPosts.at(-1);
    assert.deepEqual([order.type, order.view, order.seq], ['order', view, 1]);
    assert.deepEqual(entries(order.sections), [['DEMO-3', 0], ['DEMO-1', 0], ['DEMO-2', 1]]);

    // A change on disk: the new rows, in the order asked for last.
    await svc.open(vault);
    await svc.updateItem('DEMO-2', { summary: 'Changed on disk' });
    await svc.stopWatching();
    await shows('the change on disk', (m) => m.rows.some((r) => r.summary === 'Changed on disk'));
    assert.deepEqual(states().at(-1).state.model.view, view);
    assert.equal(states().at(-1).seq, 1);

    // Hidden: nothing more is posted, and the vault is let go of. Shown again: the last rows at once, then as read.
    panel.visible = false;
    panel.viewState();
    await new Promise((r) => setTimeout(r, 100));
    const hiddenAt = state.panelPosts.length;
    panel.visible = true;
    panel.viewState();
    panel.onMessage({ type: 'ready', view, seq: 0 });
    await shows('the tab shown again to be up to date');
    const back = state.panelPosts.slice(hiddenAt).filter((m) => m.type === 'state');
    assert.equal(back[0].state.kind, 'open', 'the rows it had show while the vault opens');
    assert.equal(back[0].state.updating, true);
    assert.ok(!back.some((m) => m.state.kind === 'opening'));
    assert.deepEqual(back.at(-1).state.model.view, view);

    // Shown again with another folder set: never the old vault's rows.
    panel.visible = false;
    panel.viewState();
    state.config['agentVault.folder'] = projectsDir;
    state.changeConfig('agentVault.folder');
    const otherAt = state.panelPosts.length;
    panel.visible = true;
    panel.viewState();
    panel.onMessage({ type: 'ready', view, seq: 0 });
    await waitFor(() => states().at(-1)?.state.kind === 'refused', 'the not-a-vault state', VAULT_WAIT_MS);
    assert.ok(!state.panelPosts.slice(otherAt).some((m) => m.state?.kind === 'open'), "another vault's rows were shown");
    delete state.config['agentVault.folder'];
    state.changeConfig('agentVault.folder');
    await waitFor(() => states().at(-1)?.state.kind === 'none', 'the no-folder state', VAULT_WAIT_MS);

    // Closed and opened again: a new tab, back to the first order.
    panel.dispose();
    state.config['agentVault.folder'] = vault;
    state.changeConfig('agentVault.folder');
    state.commands[id]();
    assert.equal(state.panels.length, 2);
    state.panels[1].onMessage({ type: 'ready', view: null, seq: 0 });
    await shows('the new tab to post the vault');
    assert.deepEqual(states().at(-1).state.model.view, { group: 'status', sort: null });

    // Cards moved one right after the other as the window closes are all saved by the time deactivate is done (SA-527).
    const drops = [['DEMO-1', 'in_progress', 'blocked'], ['DEMO-2', 'todo', 'in_progress'], ['DEMO-3', 'done', 'todo']];
    drops.forEach(([key, from, to], i) => state.panels[1].onMessage({ type: 'move', id: String(i + 1), key, root: vault, from, to }));
    await deactivateBundle();
    for (const [key, , to] of drops) assert.match(fs.readFileSync(path.join(vault, 'items', `${key}.md`), 'utf8'), new RegExp(`^status: ${to}$`, 'm'), key);
    assert.deepEqual(state.errors, []);
  } finally {
    await svc.stopWatching();
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test('the vault tab holds the vault only while it is visible, and one hold at most (SA-496)', async () => {
  const state = { config: {}, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
  const vscode = fakeVscode(state);
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : originalLoad.call(this, request, ...rest);
  };
  try {
    const { VaultTab } = require('../out/vaultTab');
    let holds = 0;
    let most = 0;
    const host = {
      state: { kind: 'closed' },
      acquire() {
        most = Math.max(most, ++holds);
        let held = true;
        return { dispose: () => held && ((held = false), holds--) };
      },
      onDidChangeState: () => ({ dispose() {} }),
      onChanged: () => ({ dispose() {} }),
    };
    state.onPanel = (p) => (p.visible = true);
    const tab = new VaultTab({ extensionUri: vscode.Uri.file(os.tmpdir()), host, folder: () => '', log() {} });
    assert.equal(holds, 0, 'held before the tab is opened');
    tab.open();
    tab.open();
    assert.equal(holds, 1);
    const p = state.panels[0];
    for (const visible of [false, true, true, false, true]) {
      p.visible = visible;
      p.viewState();
      assert.equal(holds, visible ? 1 : 0);
    }
    p.dispose();
    assert.equal(holds, 0);
    assert.equal(most, 1);

    // Closed while the vault is read and something else holds it: nothing is posted to the closed page, whether the
    // read then succeeds or fails, and the rows it read are not kept.
    host.state = { kind: 'open', root: os.tmpdir() };
    Object.assign(host, { ready: () => [], dependencies: () => [], rules: () => require('../vendor/vault/rules.cjs') });
    for (const end of ['resolve', 'reject']) {
      const read = {};
      host.snapshot = () => new Promise((resolve, reject) => Object.assign(read, { resolve, reject }));
      tab.open();
      const page = state.panels.at(-1);
      page.onMessage({ type: 'ready', view: null, seq: 0 });
      assert.ok(read[end], 'the tab reads the vault');
      page.dispose();
      const posted = state.panelPosts.length;
      read[end](end === 'resolve' ? { items: [], projects: [], errors: [] } : new Error('the read failed'));
      await new Promise((r) => setImmediate(r));
      assert.equal(state.panelPosts.length, posted, `posted to a closed tab after a read that ${end}s`);
      assert.equal(tab.base, undefined);
    }
  } finally {
    Module._load = originalLoad;
  }
});

test('SA-452: the Agent Vault view is revealed once when its folder is first set, and its welcome picks the folder', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-reveal-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  try {
    fs.mkdirSync(path.join(vault, 'items'), { recursive: true });
    writeSession(path.join(projectsDir, 'C--work-demo'), 'reveal-0001', [
      { type: 'user', message: { content: 'Plan the work' }, cwd: path.join(root, 'demo'), timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], memento: {} };
    const { vscode } = await activateWithSidebar(state);
    const reveals = [];
    state.commands['claudeSessions.vault.focus'] = (options) => reveals.push(options);
    const vaultFiles = /[\\/]vendor[\\/]vault[\\/](host|rules)\.cjs$/;
    const loaded = () => Object.keys(require.cache).filter((f) => vaultFiles.test(f));
    const before = loaded().length;

    // Another setting changing reveals nothing.
    state.changeConfig('sources');
    assert.deepEqual(reveals, []);
    // Empty to a value: revealed once, without taking focus, and remembered. Nothing of the vault is loaded for it.
    state.config['agentVault.folder'] = vault;
    state.changeConfig('agentVault.folder');
    assert.deepEqual(reveals, [{ preserveFocus: true }]);
    assert.equal(state.memento['agentVault.viewRevealed'], true);
    assert.equal(loaded().length, before);
    // A value to another value is not "first set"; nor is empty to a value again once it has been revealed.
    state.config['agentVault.folder'] = projectsDir;
    state.changeConfig('agentVault.folder');
    delete state.config['agentVault.folder'];
    state.changeConfig('agentVault.folder');
    state.config['agentVault.folder'] = vault;
    state.changeConfig('agentVault.folder');
    assert.equal(reveals.length, 1);

    // The welcome's Pick Vault Folder…: a folder dialog, and the folder it returns written to the user settings.
    delete state.config['agentVault.folder'];
    const posted = [];
    let send;
    const view = {
      visible: true,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((send = f), { dispose() {} }) },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    };
    state.providers['claudeSessions.vault'].resolveWebviewView(view);
    send({ type: 'ready' });
    await waitFor(() => posted.at(-1)?.state?.kind === 'none', 'the no-folder state');
    const dialogs = [];
    let answer;
    vscode.window.showOpenDialog = async (options) => (dialogs.push(options), answer);
    state.updates = [];
    // Cancelled: nothing is written.
    send({ type: 'pickFolder' });
    await waitFor(() => dialogs.length === 1, 'the folder dialog');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(state.updates, []);
    assert.equal(dialogs[0].canSelectFolders, true);
    assert.equal(dialogs[0].canSelectFiles, false);
    assert.equal(dialogs[0].canSelectMany, false);
    // Picked: the folder goes in the user settings, and the view follows the change.
    answer = [vscode.Uri.file(vault)];
    state.reportUpdates = true;
    send({ type: 'pickFolder' });
    await waitFor(() => state.updates.length === 1, 'the setting to be written');
    assert.deepEqual(state.updates, [['agentVault.folder', vault]]);
    assert.equal(state.updateTargets.at(-1), vscode.ConfigurationTarget.Global);
    await waitFor(() => posted.at(-1)?.state?.kind !== 'none' && posted.at(-1)?.state?.kind !== undefined, 'the view to leave the no-folder state');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('SA-499: Create Agent Vault… from the welcome and the palette makes a vault, sets its folder, and gives it to sessions only on a click', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-create-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    const manifest = require('../package.json').contributes;
    assert.ok(manifest.commands.some((c) => c.command === 'claudeSessions.vault.create' && c.title === 'Create Agent Vault…'));
    assert.ok(!manifest.menus.commandPalette.some((m) => m.command === 'claudeSessions.vault.create'), 'the palette always has it');
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], memento: {}, reportUpdates: true, updates: [] };
    const { vscode } = await activateWithSidebar(state);
    const posted = [];
    let send;
    state.providers['claudeSessions.vault'].resolveWebviewView({
      visible: true,
      webview: { ...vscode._webview(posted), onDidReceiveMessage: (f) => ((send = f), { dispose() {} }) },
      onDidChangeVisibility: () => ({ dispose() {} }),
      onDidDispose: () => ({ dispose() {} }),
      show() {},
    });
    send({ type: 'ready' });
    await waitFor(() => posted.at(-1)?.state?.kind === 'none', 'the no-folder state');
    let folder;
    let turnOn;
    const offers = [];
    vscode.window.showOpenDialog = async () => [vscode.Uri.file(folder)];
    state.input = (o) => o.value || 'Demo';
    state.infoPick = (text, items) => {
      if (/^Create an agent vault in /.test(text)) return 'Create Without History';
      offers.push(text);
      return turnOn && items.find((i) => i === 'Turn On');
    };
    for (const [name, start] of [
      ['from-view', () => send({ type: 'createVault' })],
      ['from-palette', () => state.commands['claudeSessions.vault.create']()],
    ]) {
      folder = path.join(root, name);
      fs.mkdirSync(folder);
      turnOn = name === 'from-palette';
      start();
      await waitFor(() => offers.length >= (turnOn ? 2 : 1), `the vault ${name} to be made`, 30_000);
      assert.ok(fs.existsSync(path.join(folder, 'projects', 'DEMO.md')) && fs.existsSync(path.join(folder, 'PROTOCOL.md')));
      if (turnOn) await waitFor(() => state.updates.length === 3, 'the switch to be turned on');
      assert.equal(state.config['agentVault.folder'], folder);
      assert.equal(state.config['agentVault.giveToSessions'], turnOn ? true : undefined);
      await waitFor(() => posted.at(-1)?.state?.kind === 'open' && posted.at(-1).state.root === folder, 'the view to show the new vault', 30_000);
    }
    assert.deepEqual(state.updates.map(([k]) => k), ['agentVault.folder', 'agentVault.folder', 'agentVault.giveToSessions']);
    assert.ok(state.updateTargets.every((target) => target === vscode.ConfigurationTarget.Global));
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test("the sidebar and the transcript follow VS Code's Reduce Motion setting, at load and on change", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-reduce-motion-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  try {
    writeSession(path.join(projectsDir, 'C--work-demo'), 'motion-0001', [
      { type: 'user', message: { content: 'Run the tests' }, cwd: path.join(root, 'demo'), timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    // `reduceMotion` is VS Code's workbench.reduceMotion: the fake settings have one list for every section.
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, reduceMotion: 'on' }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { webview, posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:motion-0001' });
    const page = () => state.panels[0].webview.html;
    // At load, the setting is a class on each page's <body>, which their CSS keys off (not the system's media query alone).
    assert.match(webview.html, /<body class="reduce-motion-on"/);
    assert.match(page(), /<body class="[^"]*\breduce-motion-on\b/);
    // Changed while they are open: each page is told, without a rebuild.
    const change = (value) => {
      if (value === undefined) delete state.config.reduceMotion;
      else state.config.reduceMotion = value;
      state.configListeners.forEach((l) => l({ affectsConfiguration: (s) => s === 'workbench.reduceMotion' || s === 'workbench' }));
    };
    const told = (list) => list.filter((m) => m.type === 'reduceMotion').map((m) => m.value);
    change('off');
    // Anything other than on or off is auto, VS Code's default: the system's setting decides.
    change('sometimes');
    change(undefined);
    assert.deepEqual(told(posted), ['off', 'auto', 'auto']);
    assert.deepEqual(told(state.panelPosts), ['off', 'auto', 'auto']);
    // A page built after the change starts with it.
    state.config.reduceMotion = 'off';
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:motion-0001' });
    assert.match(page(), /<body class="[^"]*\breduce-motion-off\b/);
    // A change to another workbench setting tells the pages nothing.
    state.configListeners.forEach((l) => l({ affectsConfiguration: (s) => s === 'workbench.hover.delay' || s === 'workbench' }));
    assert.equal(told(posted).length, 3);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Copy Log Path and Reveal Log are hidden from the command palette, as they need a session to act on (SA-138)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'package.json'), 'utf8'));
  const palette = (cmd) => pkg.contributes.menus.commandPalette.find((m) => m.command === cmd)?.when;
  assert.equal(palette('claudeSessions.copyLogPath'), 'false');
  assert.equal(palette('claudeSessions.revealLog'), 'false');
});

test('Copy Log Path, Reveal Log and Copy Resume Command, from the sidebar and from the transcript ⌄ menu (SA-122)', async () => {
  const fixtures = path.join(__dirname, 'fixtures');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copy-log-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  const userDir = path.join(root, 'Code', 'User');
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const claudeDir = path.join(projectsDir, 'C--repo');
    writeSession(claudeDir, 'copy-0001', [{ type: 'user', message: { content: 'A session to copy from' }, cwd: repo, timestamp: new Date().toISOString() }]);
    fs.cpSync(path.join(fixtures, 'copilot-cli'), path.join(copilotDir, 'session-state'), { recursive: true });
    const chats = path.join(userDir, 'workspaceStorage', 'abc123', 'chatSessions');
    fs.mkdirSync(chats, { recursive: true });
    fs.copyFileSync(path.join(fixtures, 'vscode-chat', '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'), path.join(chats, '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'));
    const state = { projectsDir, config: { copilotDir, vscodeUserDir: userDir, closeTranscriptOnResume: false }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { vscode, last } = await activateWithSidebar(state);
    const cards = last('state').groups.flatMap((g) => g.sessions);
    const copilot = cards.find((c) => c.source === 'copilot-cli');
    const chat = cards.find((c) => c.source === 'vscode-chat');
    assert.ok(copilot && chat, 'a Copilot CLI session and a VS Code chat are listed');
    const copied = [];
    vscode.env.clipboard.writeText = async (t) => copied.push(t);
    const revealed = [];
    state.commands.revealFileInOS = (u) => revealed.push(u.fsPath);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => warnings.push(m);
    const claudeLog = path.join(claudeDir, 'copy-0001.jsonl');

    // From the sidebar's right-click menu (the card's context is its sessionKey).
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: 'claude:copy-0001' });
    assert.equal(copied.pop(), claudeLog);
    await state.commands['claudeSessions.revealLog']({ sessionKey: 'claude:copy-0001' });
    assert.equal(revealed.pop(), claudeLog);
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: copilot.id });
    assert.match(copied.pop(), /session-state[\\/].+\.jsonl$/);
    await state.commands['claudeSessions.revealLog']({ sessionKey: copilot.id });
    assert.match(revealed.pop(), /session-state[\\/].+\.jsonl$/);
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: chat.id });
    assert.match(copied.pop(), /chatSessions[\\/]63869299-99f3-491c-89c4-bb361f7147f7\.jsonl$/);
    assert.deepEqual(warnings, []);

    // The transcript's ⌄ menu: after the tools, a line and Fork Session for a Claude Code session (SA-737), then a line
    // and the three entries; a VS Code chat has no resume command.
    const menuOf = async (key, pickLabel) => {
      await state.commands['claudeSessions.openTranscript']({ sessionKey: key });
      const panel = state.panels.at(-1);
      let items;
      state.pick = (list) => ((items = list), pickLabel && list.find((i) => i.label === pickLabel));
      await panel.onMessage({ command: 'continueInNewSessionWithModel' });
      return items;
    };
    let items = await menuOf('claude:copy-0001', '$(terminal) Copy resume command');
    const sep = items.findIndex((i) => i.kind === vscode.QuickPickItemKind.Separator);
    assert.ok(sep > 0, 'a separator after the tools');
    assert.deepEqual(
      items.slice(sep + 1).map((i) => (i.kind === vscode.QuickPickItemKind.Separator ? '---' : i.label)),
      ['$(repo-forked) Fork Session', '---', '$(terminal) Copy resume command', '$(copy) Copy log path', '$(folder-opened) Reveal log in file explorer'],
    );
    const resumeLine = copied.pop();
    assert.match(resumeLine, /^cd ".+" && claude --resume copy-0001$/);
    assert.equal(items.find((i) => i.label === '$(terminal) Copy resume command').description, resumeLine, 'the menu describes what is copied');
    assert.deepEqual(state.terminals, [], 'nothing was continued');
    await menuOf('claude:copy-0001', '$(copy) Copy log path');
    assert.equal(copied.pop(), claudeLog);
    items = await menuOf(copilot.id, '$(folder-opened) Reveal log in file explorer');
    assert.ok(!items.some((i) => /Fork/.test(i.label)), 'a Copilot CLI session offers no fork');
    assert.match(revealed.pop(), /session-state[\\/].+\.jsonl$/);
    items = await menuOf(chat.id);
    assert.deepEqual(
      items.slice(items.findIndex((i) => i.kind === vscode.QuickPickItemKind.Separator) + 1).map((i) => i.label),
      ['$(copy) Copy log path', '$(folder-opened) Reveal log in file explorer'],
    );

    // The same command from the sidebar offers none of them.
    state.pick = (list) => ((items = list), undefined);
    await state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: 'claude:copy-0001' });
    assert.ok(!items.some((i) => /Copy|Reveal/.test(i.label)), 'the sidebar\'s Continue with Tool or Model has no copy entries');

    // A log gone from disk: the ⌄ menu leaves its two entries out, and the commands say so and copy nothing.
    await menuOf('claude:copy-0001');
    fs.rmSync(claudeLog);
    state.pick = (list) => ((items = list), undefined);
    await state.panels.at(-1).onMessage({ command: 'continueInNewSessionWithModel' });
    assert.ok(!items.some((i) => /log/.test(i.label)), 'no log entries for a log that is gone');
    assert.ok(items.some((i) => i.label === '$(terminal) Copy resume command'));
    await state.commands['claudeSessions.copyLogPath']({ sessionKey: 'claude:copy-0001' });
    await state.commands['claudeSessions.revealLog']({ sessionKey: 'claude:copy-0001' });
    assert.deepEqual(copied, []);
    assert.deepEqual(revealed, []);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /This session's log is no longer there/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Copilot CLI and VS Code Chat sessions: source chips, filters, search, transcripts and actions', async () => {
  const fixtures = path.join(__dirname, 'fixtures');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-sources-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  const userDir = path.join(root, 'Code', 'User');
  try {
    // One Claude session whose id is also a Copilot session's id, to check keys keep them apart.
    const shared = 'b380c8e3-1729-4e04-a560-1517aa38fb97';
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    writeSession(path.join(projectsDir, 'C--repo'), shared, [
      { type: 'user', message: { content: 'Fix the login race' }, cwd: repo, timestamp: new Date().toISOString() },
    ]);
    fs.cpSync(path.join(fixtures, 'copilot-cli'), path.join(copilotDir, 'session-state'), { recursive: true });
    // The fixtures ran in a home folder and C:\Users\me\repo; here those are empty temp folders.
    relocate(copilotDir, 'C:\\Users\\bisch', path.join(root, 'home'));
    relocate(copilotDir, 'C:\\Users\\me\\repo', path.join(root, 'me-repo'));
    const chats = path.join(userDir, 'workspaceStorage', 'abc123', 'chatSessions');
    fs.mkdirSync(chats, { recursive: true });
    fs.copyFileSync(path.join(fixtures, 'vscode-chat', '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'), path.join(chats, '63869299-99f3-491c-89c4-bb361f7147f7.jsonl'));
    const site = path.join(root, 'work', 'site');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(userDir, 'workspaceStorage', 'abc123', 'workspace.json'), JSON.stringify({ folder: pathToFileURL(site).href }));
    // An empty chat in an empty window: hidden like any empty session.
    const empty = path.join(userDir, 'globalStorage', 'emptyWindowChatSessions');
    fs.mkdirSync(empty, { recursive: true });
    fs.writeFileSync(path.join(empty, 'e0.jsonl'), JSON.stringify({ kind: 0, v: { version: 3, sessionId: 'e0', customTitle: 'Untouched', requests: [] } }) + '\n');

    const state = {
      projectsDir,
      config: { copilotDir, vscodeUserDir: userDir, continueInNewSessionTarget: 'sameTool' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode, posted, send, last } = await activateWithSidebar(state);
    let msg = last('state');
    const cards = msg.groups.flatMap((g) => g.sessions);
    const bySource = (src) => cards.filter((c) => c.source === src);
    assert.equal(bySource('claude').length, 1);
    assert.equal(bySource('copilot-cli').length, 2, 'the real capture and the synthetic one with tool calls');
    assert.equal(bySource('vscode-chat').length, 1, 'the empty chat is hidden');
    assert.equal(new Set(cards.map((c) => c.id)).size, cards.length, 'keys are unique across sources');
    assert.ok(cards.some((c) => c.id === `claude:${shared}`) && cards.some((c) => c.id === `copilot-cli:${shared}`));
    assert.deepEqual(msg.sources.map((x) => [x.id, x.count, x.on]), [['claude', 1, true], ['copilot-cli', 2, true], ['vscode-chat', 1, true]]);
    const chat = bySource('vscode-chat')[0];
    assert.equal(chat.title, 'Chat session overview');
    assert.match(chat.projectPath, /work[\\/]site$/);

    // Chips filter for this window only.
    send({ type: 'setSources', value: ['copilot-cli'] });
    msg = last('state');
    assert.equal(msg.total, 2);
    assert.deepEqual(msg.sources.map((x) => x.on), [false, true, false]);
    assert.deepEqual(msg.sources.map((x) => x.count), [1, 2, 1], 'counts ignore the source filter');
    send({ type: 'setSources', value: ['nonsense'] });
    assert.equal(last('state').total, 0);
    assert.equal(last('state').hiddenBySource, true);
    send({ type: 'setSources', value: null });
    assert.equal(last('state').total, 4, 'anything but a list means every source');

    // source: narrows the search and is never highlighted.
    send({ type: 'search', query: 'source:copilot' });
    let results = last('searchResults');
    assert.deepEqual(results.ids.sort(), bySource('copilot-cli').map((c) => c.id).sort());
    assert.deepEqual(results.highlight, []);
    send({ type: 'search', query: '-source:claude -source:cli' });
    assert.deepEqual(last('searchResults').ids, [chat.id]);
    send({ type: 'search', query: 'login source:chat' });
    assert.deepEqual(last('searchResults').ids, []);

    // Transcripts render with each source's parser and branding.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: chat.id });
    let html = state.panels[0].webview.html;
    assert.match(html, /source-avatar/);
    assert.match(html, /<strong>Copilot<\/strong>/);
    assert.match(html, /<span>Open in Chat<\/span>/);
    assert.match(html, /data-cmd="continueInNewSession" title="Start a new chat/);
    // Keep-warm is for Claude Code sessions only (keep-alive doc section 9).
    assert.doesNotMatch(html, /data-keep-warm/);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${shared}` });
    html = state.panels[0].webview.html;
    assert.match(html, /GitHub Copilot CLI/);
    assert.match(html, /Create Chat Session/);
    assert.doesNotMatch(html, /data-keep-warm/);
    // "Chat here" is offered for a Copilot CLI session too, with Copilot's own modes, Ask me first.
    assert.match(html, /id="chat-live"/);
    assert.match(html, /id="chat-bar"/);
    const copilotBox = JSON.parse(/data-composer="([^"]*)"/.exec(html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    assert.equal(copilotBox.target, 'here');
    assert.deepEqual(copilotBox.targets.map((x) => x.id).slice(0, 2), ['here', 'copilot-cli']);
    assert.equal(copilotBox.chat.mode, 'ask');
    assert.deepEqual(copilotBox.chat.modes.map((m) => m.id), ['ask', 'assisted', 'read', 'edits', 'all']);
    // A model picker (SA-334), whose list comes with the chat state, and an effort picker with Copilot CLI's levels (SA-338).
    assert.deepEqual(copilotBox.chat.models, []);
    assert.equal(copilotBox.chat.modelsFor, 'copilot');
    assert.match(html, /class="chat-pick" id="chat-model"[^>]*data-role="Model"/);
    assert.match(html, /class="chat-pick" id="chat-mode"[^>]*data-role="Tool permissions"/);
    assert.deepEqual(copilotBox.chat.efforts, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.match(html, /class="chat-pick" id="chat-effort"[^>]*data-role="Effort"/);
    assert.equal(copilotBox.chat.tool, 'GitHub Copilot CLI');
    assert.equal(copilotBox.chat.assistant, 'Copilot');
    // A VS Code chat has no CLI to run here: not offered, and refused if asked for.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: chat.id });
    assert.doesNotMatch(state.panels[0].webview.html, /id="chat-live"|id="chat-bar"|&quot;here&quot;/);
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'hello' });
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${shared}` });
    // Images go only to Claude Code (SA-74): a Copilot CLI box takes none, and a message carrying some is refused
    // before any Copilot process starts.
    assert.equal(copilotBox.chat.images, null);
    assert.match(state.panels[0].webview.html, /id="composer-images"/);
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'look', images: [{ mediaType: 'image/png', data: 'AAAA' }] });
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    // A Claude Code box takes them, within its limits; one the extension's own check refuses is not sent.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${shared}` });
    const claudeBox = JSON.parse(/data-composer="([^"]*)"/.exec(state.panels[0].webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    assert.deepEqual(claudeBox.chat.images, { types: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'], maxBytes: 10 * 1024 * 1024, max: 8, maxTotalBytes: 25 * 1024 * 1024 });
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'look', images: [{ mediaType: 'image/bmp', data: 'AAAA' }] });
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${shared}` });

    // Open in Claude Code Chat refuses other sources; resuming Copilot runs its CLI in the session's folder.
    const copilotSession = { sessionKey: `copilot-cli:${shared}` };
    await state.commands['claudeSessions.openInClaudeCode'](copilotSession);
    assert.equal(state.terminals.length, 0);
    assert.match(state.infos.pop(), /only for Claude Code sessions/);
    await state.commands['claudeSessions.resume'](copilotSession);
    const t = state.terminals.pop();
    assert.equal(t.sent, `copilot --resume ${shared}`);
    assert.match(t.name, /^GitHub Copilot CLI · /);
    await state.commands['claudeSessions.resume']({ sessionKey: `claude:${shared}` });
    assert.equal(state.terminals.pop().sent, `claude --resume ${shared}`);
    // A chat from another workspace offers that folder's window instead of opening here.
    await state.commands['claudeSessions.resume']({ sessionKey: chat.id });
    assert.match(state.infos.pop(), /VS Code opens a chat only in the window of its own folder/);

    // Continue in New Session, Copilot CLI: one shell line pointing at the handoff file, which the CLI may read.
    await state.commands['claudeSessions.continueInNewSession'](copilotSession);
    const ct = state.terminals.pop();
    assert.match(ct.name, /^GitHub Copilot CLI · Continued: Create Chat Session/);
    const line = ct.sent;
    assert.doesNotMatch(line, /\n/);
    const [, dir] = /--add-dir "([^"]+)"/.exec(line);
    const [, file] = /Read the handoff in (.+?\.md):/.exec(line);
    assert.ok(file.startsWith(dir));
    assert.match(line, /--name "Continued: Create Chat Session" -i "/);
    const copilotHandoff = fs.readFileSync(file, 'utf8');
    fs.rmSync(file);
    assert.match(copilotHandoff, /^I'm continuing work from an earlier GitHub Copilot CLI session \("Create Chat Session"\)/);
    assert.match(copilotHandoff, /## My last request\nThis is a chat session/);
    assert.match(copilotHandoff, /## Your last reply\nHello!/);

    // VS Code Chat: a new chat in agent mode with the handoff typed in but not sent.
    const chatOpens = [];
    state.commands['workbench.action.chat.newChat'] = () => chatOpens.push('new');
    state.commands['workbench.action.chat.open'] = (o) => chatOpens.push(o);
    await state.commands['claudeSessions.continueInNewSession']({ sessionKey: chat.id });
    assert.equal(chatOpens[0], 'new');
    assert.equal(chatOpens[1].mode, 'agent');
    assert.equal(chatOpens[1].isPartialQuery, true);
    assert.match(state.infos.pop(), /^The handoff is in a new chat's message box\. The session ran in .*site, which isn't open in this window/);
    assert.match(chatOpens[1].query, /That session ran in .*site, and file names below/);
    assert.match(chatOpens[1].query, /^I'm continuing work from an earlier VS Code Chat session \("Chat session overview"\)/);

    // SA-719: a typed message left unsent keeps its transcript open (closeTranscriptOnResume is on, its default) with
    // the text: the page keeps it on `sendFailed`. From each tool's session, by each way the message box sends.
    const sentFrom = async (sessionKey, message) => {
      await state.commands['claudeSessions.openTranscript']({ sessionKey });
      const panel = state.panels[0];
      const close = panel.dispose;
      let closed = false;
      panel.dispose = () => (closed = true);
      state.panelPosts.length = 0;
      state.infos.length = 0;
      state.errors.length = 0;
      chatOpens.length = 0;
      try {
        await panel.onMessage(message);
      } finally {
        panel.dispose = close;
      }
      return { closed, answers: state.panelPosts.map((m) => m.type).filter((x) => x === 'sent' || x === 'sendFailed') };
    };
    const keys = [`claude:${shared}`, `copilot-cli:${shared}`, chat.id];
    const toChat = { command: 'send', text: 'Carry on there', target: 'vscode-chat' };
    const kept = { closed: false, answers: ['sendFailed'] };
    for (const key of keys) {
      for (const how of [{ mode: 'same' }, { mode: 'handoff' }, { mode: 'handoff', pickModel: true }]) {
        assert.deepEqual(await sentFrom(key, { ...toChat, ...how }), kept, `${key} ${JSON.stringify(how)}`);
        assert.equal(chatOpens[1].isPartialQuery, true);
        assert.match(chatOpens[1].query, /Carry on there$/);
        assert.match(state.infos.join('\n'), /^Your message was not sent\. It is in a new chat's message box, and still in the transcript's too\. /);
      }
      // A handoff with no typed message: the tab closes, as before.
      if (key === chat.id) {
        assert.deepEqual(await sentFrom(key, { command: 'continueInNewSession' }), { closed: true, answers: [] });
        assert.match(state.infos.join('\n'), /^The handoff is in a new chat's message box\. The session ran/);
      }
    }
    // With its folder open here, the message is sent and the tab closes.
    vscode.workspace.workspaceFolders = [{ name: 'site', uri: vscode.Uri.file(site) }];
    assert.deepEqual(await sentFrom(chat.id, { ...toChat, mode: 'handoff' }), { closed: true, answers: [] });
    assert.equal(chatOpens[1].isPartialQuery, false);
    assert.deepEqual(state.infos, []);
    // A chat command that fails, whether the message was to be sent or not: an error, no notice, and the tab stays.
    for (const command of ['newChat', 'open']) {
      const id = `workbench.action.chat.${command}`;
      const works = state.commands[id];
      state.commands[id] = async () => {
        throw new Error('no chat here');
      };
      for (const folder of [site, repo]) {
        vscode.workspace.workspaceFolders = [{ name: 'open', uri: vscode.Uri.file(folder) }];
        assert.deepEqual(await sentFrom(chat.id, { ...toChat, mode: 'handoff' }), kept, `${command} in ${folder}`);
        assert.deepEqual(state.errors.splice(0), ['Could not open a VS Code chat: no chat here']);
        assert.deepEqual(state.infos, []);
      }
      assert.deepEqual(await sentFrom(chat.id, { command: 'continueInNewSession' }), { closed: false, answers: [] });
      assert.deepEqual(state.errors.splice(0), ['Could not open a VS Code chat: no chat here']);
      state.commands[id] = works;
    }
    vscode.workspace.workspaceFolders = undefined;
    chatOpens.length = 0;

    // Into another tool: pick Claude Code for the Copilot session; the earlier replies are Copilot's, not "yours".
    state.pick = (items) => items.find((i) => i.value === 'claude') ?? items[0];
    await state.commands['claudeSessions.continueInNewSessionWithModel'](copilotSession);
    const cc = state.terminals.pop();
    assert.equal(cc.shellPath, 'claude');
    const crossHandoff = cc.shellArgs[cc.shellArgs.length - 1];
    assert.match(crossHandoff, /## Copilot's last reply\nHello!/);
    // A VS Code chat as the target takes no model or effort.
    let picks = 0;
    state.pick = (items) => (picks++, items.find((i) => i.value === 'vscode-chat'));
    chatOpens.length = 0;
    await state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${shared}` });
    assert.equal(picks, 1);
    assert.match(chatOpens[1].query, /earlier Claude Code session/);
    assert.match(chatOpens[1].query, /## Claude's last reply|## My last request/);

    // The Claude Code chat is offered only with the Claude Code extension, right after its CLI, and takes no model or
    // effort; the handoff goes into a new tab's input box as the open command's second argument.
    let tools;
    state.pick = (items) => ((tools = items), undefined);
    await state.commands['claudeSessions.continueInNewSessionWithModel'](copilotSession);
    assert.ok(!tools.some((i) => i.value === 'claude-chat'));
    state.extensions = { 'anthropic.claude-code': { extensionUri: { fsPath: root } } };
    const claudeOpens = [];
    state.commands['claude-vscode.editor.open'] = (...args) => claudeOpens.push(args);
    picks = 0;
    state.pick = (items) => ((tools = items), picks++, items.find((i) => i.value === 'claude-chat'));
    await state.commands['claudeSessions.continueInNewSessionWithModel'](copilotSession);
    assert.deepEqual(tools.map((i) => i.value), ['copilot-cli', 'claude', 'claude-chat', 'chat-here', 'vscode-chat']);
    assert.match(tools[1].label, /Claude Code CLI$/);
    assert.equal(picks, 1);
    assert.equal(state.terminals.length, 0, 'no terminal');
    assert.equal(claudeOpens.length, 1);
    const [sessionId, prompt] = claudeOpens[0];
    assert.equal(sessionId, undefined, 'a new conversation, not a resumed one');
    assert.match(prompt, /^I'm continuing work from an earlier GitHub Copilot CLI session/);
    assert.match(prompt, /## Copilot's last reply\nHello!/);
    state.extensions = undefined;

    // The overview labels its cost by the sources counted in the projects it shows, not by every source present.
    await state.commands['claudeSessions.openOverview']();
    const overview = state.panels[state.panels.length - 1];
    assert.match(overview.webview.html, /src="[^"]*costLabel\.js"><\/script>\s*<script nonce="[^"]*" src="[^"]*tooltip\.js"/);
    const overviewState = () => state.panelPosts.filter((m) => m.type === 'state' && m.overview).pop();
    overview.onMessage({ type: 'ready', range: 0, scope: 'all' });
    assert.deepEqual(overviewState().shownSources, ['claude', 'copilot-cli', 'vscode-chat']);
    const keyOf = (re) => overviewState().overview.allProjects.find((p) => re.test(p.name))?.key;
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: [keyOf(/^repo$/)] });
    assert.deepEqual(overviewState().shownSources, ['claude'], 'only the Claude Code project is shown');
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: [keyOf(/^repo$/), keyOf(/^site$/)] });
    assert.deepEqual(overviewState().shownSources, ['claude', 'vscode-chat']);
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'all', sources: ['claude', 'copilot-cli'] });
    assert.deepEqual(overviewState().shownSources, ['claude', 'copilot-cli'], 'a source turned off is not counted');

    // A picked project with nothing from the sources shown stays picked, and shows again with its source (SA-776).
    const every = ['claude', 'copilot-cli', 'vscode-chat'];
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'all', sources: every });
    const twoPicks = [keyOf(/^repo$/), keyOf(/^site$/)];
    const pickedKeys = () => overviewState().picked.map((p) => p.key);
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: twoPicks, sources: ['claude'] });
    assert.deepEqual(pickedKeys(), twoPicks);
    assert.deepEqual(overviewState().picked.map((p) => p.name), ['repo', 'site'], 'named for its pill, though the sources shown have no such project');
    assert.deepEqual(overviewState().overview.filter, [twoPicks[0]]);
    // With nothing at all to show, the page is empty rather than showing projects nobody picked.
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: twoPicks, sources: ['copilot-cli'] });
    assert.equal(overviewState().scope, 'pick');
    assert.deepEqual(pickedKeys(), twoPicks);
    assert.equal(overviewState().overview.totals.sessions, 0);
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: twoPicks, sources: every });
    assert.deepEqual(overviewState().overview.filter, twoPicks);

    // Only one source is left and it is turned off: its chip still shows, or nothing could turn it on again. The
    // project that went with its source is no longer picked.
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: twoPicks, sources: ['copilot-cli'] });
    fs.rmSync(copilotDir, { recursive: true, force: true });
    fs.rmSync(userDir, { recursive: true, force: true });
    await state.commands['claudeSessions.refresh']();
    assert.deepEqual(overviewState().sources.map((x) => [x.id, x.on]), [['claude', false]]);
    assert.deepEqual(pickedKeys(), [twoPicks[0]]);
    assert.equal(overviewState().overview.totals.sessions, 0);
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: twoPicks, sources: every });
    assert.deepEqual(overviewState().sources, [], 'one source, shown: no choice to offer');
    assert.equal(overviewState().overview.totals.sessions, 1);
    overview.onMessage({ type: 'setFilters', range: 0, scope: 'pick', projects: [twoPicks[1]], sources: every });
    assert.equal(overviewState().scope, 'all', 'every picked project is gone');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Rename Session for a Copilot CLI session: workspace.yaml, the sidebar and the tab; refused while Copilot CLI has it open', async () => {
  const id = 'b380c8e3-1729-4e04-a560-1517aa38fb97';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-rename-'));
  const copilotDir = path.join(root, 'copilot');
  try {
    const folder = path.join(copilotDir, 'session-state', id);
    fs.cpSync(path.join(__dirname, 'fixtures', 'copilot-cli', id), folder, { recursive: true });
    relocate(copilotDir, 'C:\\Users\\bisch', path.join(root, 'home'));
    const yamlPath = path.join(folder, 'workspace.yaml');
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir, vscodeUserDir: path.join(root, 'none') },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode, last } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.source === 'copilot-cli');
    assert.equal(card().title, 'Create Chat Session');

    // The sidebar's right-click menu offers it for Copilot CLI sessions, not VS Code chats.
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    const when = pkg.contributes.menus['webview/context'].find((m) => m.command === 'claudeSessions.rename').when;
    assert.match(when, /sessionSource != 'vscode-chat'$/);

    // The transcript's pencil.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${id}` });
    const panel = state.panels.at(-1);
    assert.match(panel.webview.html, /data-cmd="rename"/);
    let box;
    state.input = (options) => ((box = options), 'Login fix: part #2');
    await panel.onMessage({ command: 'rename' });
    assert.equal(box.prompt, 'New name for this GitHub Copilot CLI session');
    // The name Copilot CLI generated is offered for editing, as an AI title is for Claude Code.
    assert.equal(box.value, 'Create Chat Session');
    const yaml = fs.readFileSync(yamlPath, 'utf8');
    assert.match(yaml, /^name: "Login fix: part #2"$/m);
    assert.match(yaml, /^user_named: true$/m);
    assert.match(yaml, /^mc_session_id: b380c8e3/m, 'other keys kept');
    assert.equal(card().title, 'Login fix: part #2');
    // The tab is drawn again after the rename, without the message waiting for it.
    for (let i = 0; i < 100 && panel.title !== 'Login fix: part #2'; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(panel.title, 'Login fix: part #2');
    assert.deepEqual(warnings, []);

    // From the sidebar while Copilot CLI has it open (this process stands in for it): refused, the file untouched.
    fs.writeFileSync(path.join(folder, `inuse.${process.pid}.lock`), '');
    state.input = () => 'Never written';
    assert.equal(await state.commands['claudeSessions.rename']({ sessionKey: `copilot-cli:${id}` }), false);
    assert.equal(fs.readFileSync(yamlPath, 'utf8'), yaml);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Copilot CLI has this session open\. Rename it there with \/rename/);
    assert.equal(card().title, 'Login fix: part #2');
    state.input = undefined;
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude Code agents: an agent step after effort for a new Claude Code CLI session, passed as --agent', async () => {
  const fixtures = path.join(__dirname, 'fixtures', 'claude-agents');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-agents-'));
  const projectsDir = path.join(root, 'projects');
  const repo = path.join(root, 'repo');
  const bare = path.join(root, 'bare');
  // The user's agents are read from CLAUDE_CONFIG_DIR/agents, so this keeps the test away from ~/.claude/agents.
  const configDir = path.join(root, 'config');
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  // And Copilot CLI's from COPILOT_HOME/agents. The repo has a .git, so the walk up from it ends there.
  const savedCopilotHome = process.env.COPILOT_HOME;
  process.env.COPILOT_HOME = path.join(root, 'copilot-home');
  try {
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.cpSync(path.join(fixtures, 'project'), path.join(repo, '.claude', 'agents'), { recursive: true });
    fs.cpSync(path.join(fixtures, 'user'), path.join(configDir, 'agents'), { recursive: true });
    fs.mkdirSync(bare);
    const id = 'aaaa-2222';
    const ts = new Date().toISOString();
    writeSession(path.join(projectsDir, 'repo'), id, [{ type: 'user', message: { content: 'Plan the release' }, cwd: repo, timestamp: ts }]);
    writeSession(path.join(projectsDir, 'bare'), 'bbbb-3333', [{ type: 'user', message: { content: 'No agents here' }, cwd: bare, timestamp: ts }]);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none') },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    const session = { sessionKey: `claude:${id}` };
    const continueWithModel = (s = session) => state.commands['claudeSessions.continueInNewSessionWithModel'](s);
    const OTHER = '\0other-agent';

    // Tool, then model, effort and agent counted from 1: the agent step lists Default first, the project's agents,
    // the user's, and a typed name last.
    let shown = [];
    const answer = (values) => (items, options) => (shown.push({ items, title: options.title }), items.find((i) => i.value === values[shown.length - 1]));
    state.pick = answer(['claude', undefined, 'high', 'ship-it']);
    await continueWithModel();
    assert.deepEqual(shown.map((s) => s.title), [
      'Continue in New Session: tool',
      'Continue in New Session (1/3): model',
      'Continue in New Session (2/3): effort',
      'Continue in New Session (3/3): agent',
    ]);
    const agentStep = shown[3].items;
    assert.match(agentStep[0].label, /Default \(no agent\)$/);
    assert.equal(agentStep[0].value, undefined);
    assert.deepEqual(agentStep.slice(1).map((i) => [i.value, i.description]), [
      ['planner', 'project agent'],
      ['ship-it', 'project agent'],
      ['reviewer', 'user agent'],
      [OTHER, 'any agent Claude Code knows, as for claude --agent'],
    ]);
    assert.match(agentStep[4].label, /Enter an agent name…$/);
    assert.match(agentStep[3].detail, /^Reviews a diff/);
    let t = state.terminals.pop();
    assert.equal(t.shellPath, 'claude');
    assert.deepEqual(t.shellArgs.slice(0, 6), ['--effort', 'high', '--agent', 'ship-it', '--name', 'Continued: Plan the release']);

    // Default (no agent) adds no flag.
    shown = [];
    state.pick = answer(['claude', undefined, undefined, undefined]);
    await continueWithModel();
    t = state.terminals.pop();
    assert.equal(shown.length, 4);
    assert.deepEqual(t.shellArgs.slice(0, 2), ['--name', 'Continued: Plan the release']);

    // A typed name, trimmed. An empty name, or Esc in the name box, goes back to the list rather than cancelling.
    shown = [];
    state.pick = answer(['claude', undefined, undefined, OTHER, OTHER, OTHER]);
    const typed = ['   ', undefined, '  plugin:helper  '];
    state.input = () => typed.shift();
    await continueWithModel();
    assert.equal(shown.length, 6, 'the agent list came back twice');
    assert.deepEqual(state.terminals.pop().shellArgs.slice(0, 4), ['--agent', 'plugin:helper', '--name', 'Continued: Plan the release']);
    state.input = undefined;

    // Cancelling the agent step starts nothing.
    shown = [];
    state.pick = (items, options) => (shown.push(options.title), shown.length < 4 ? items.find((i) => i.value === 'claude') ?? items[0] : undefined);
    await continueWithModel();
    assert.equal(shown.length, 4);
    assert.equal(state.terminals.length, 0);

    // No agents in the session's folder or the user's: the step still shows, with Default and a typed name.
    fs.rmSync(path.join(configDir, 'agents'), { recursive: true });
    shown = [];
    state.pick = answer(['claude', undefined, undefined, undefined]);
    await continueWithModel({ sessionKey: 'claude:bbbb-3333' });
    assert.equal(shown[3].title, 'Continue in New Session (3/3): agent');
    assert.deepEqual(shown[3].items.map((i) => i.value), [undefined, OTHER]);
    assert.deepEqual(state.terminals.pop().shellArgs.slice(0, 2), ['--name', 'Continued: No agents here']);

    // Copilot CLI as the target has a list of its own (SA-676): the id is the file's name, not its `name:`, and Claude
    // Code's user agents are not in it.
    shown = [];
    state.pick = answer(['copilot-cli', undefined, undefined, 'release-checker']);
    await continueWithModel();
    assert.deepEqual(shown.slice(1).map((s) => s.title), ['Continue in New Session (1/3): model', 'Continue in New Session (2/3): effort', 'Continue in New Session (3/3): agent']);
    assert.deepEqual(shown[3].items.map((i) => i.value), [undefined, 'no-name', 'planner', 'release-checker', OTHER]);
    assert.match(state.terminals.pop().sent, / --agent "release-checker" --name "/);

    // Send with a model into a new Claude Code session: model, effort, agent.
    await state.commands['claudeSessions.openTranscript'](session);
    const send = async (mode) => {
      shown = [];
      state.pick = answer([undefined, undefined, 'ship-it']);
      await state.panels[0].onMessage({ command: 'send', text: 'Go on', target: 'claude', mode, pickModel: true });
      await waitFor(() => state.terminals.length > 0, 'a terminal');
      return state.terminals.pop();
    };
    t = await send('handoff');
    assert.deepEqual(shown.map((s) => s.title), ['Send (1/3): model', 'Send (2/3): effort', 'Send (3/3): agent']);
    assert.deepEqual(t.shellArgs.slice(0, 4), ['--agent', 'ship-it', '--name', 'Continued: Plan the release']);
    // Resuming this same session: Claude Code ignores --agent with --resume, so there is no agent step.
    t = await send('same');
    assert.deepEqual(shown.map((s) => s.title), ['Send (1/2): model', 'Send (2/2): effort']);
    assert.deepEqual(t.shellArgs, ['--resume', id, 'Go on']);
    assert.deepEqual(state.errors, []);
  } finally {
    if (savedConfigDir === undefined) {
      delete process.env.CLAUDE_CONFIG_DIR;
    } else {
      process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    }
    if (savedCopilotHome === undefined) {
      delete process.env.COPILOT_HOME;
    } else {
      process.env.COPILOT_HOME = savedCopilotHome;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keep-warm from the transcript: the cache tile's and timer's menu, start and stop, the ⌄ entry, the spend cap and window close", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const WARM = 'a1a1a1a1-1111-4222-8333-944455556666';
  const COLD = 'b2b2b2b2-1111-4222-8333-944455556666';
  const session = (id, at) => {
    const ts = new Date(at).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: `Keep-warm test ${id.slice(0, 4)}` }, cwd: repo, uuid: `${id}-1`, timestamp: ts },
      {
        type: 'assistant',
        message: {
          id: `m-${id}`,
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 10, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_1h_input_tokens: 120_000 }, cache_read_input_tokens: 0, output_tokens: 50 },
        },
        cwd: repo,
        uuid: `${id}-2`,
        timestamp: ts,
      },
    ]);
  };
  try {
    fs.mkdirSync(repo);
    session(WARM, Date.now() - 2 * 60_000);
    session(COLD, Date.now() - 3 * 3_600_000);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none') },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      // A stop note from a window closed long ago, and one from a window that stopped a moment ago (SA-95 review).
      memento: { 'keepWarm.released.old-session.old-window': Date.now() - 3_600_000, 'keepWarm.released.s.recent-window': Date.now() - 1_000 },
    };
    const { vscode } = await activateWithSidebar(state);
    assert.ok(!('keepWarm.released.old-session.old-window' in state.memento), 'a stale stop note is dropped on activation');
    assert.ok('keepWarm.released.s.recent-window' in state.memento, 'a recent one is kept');
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${WARM}` }, [], true);
    const panel = state.panels[0];
    // The tile and the top-bar timer offer it (transcript.js turns them into buttons while the cache is warm).
    assert.match(panel.webview.html, /class="stat cache" data-expires="\d+" data-last="\d+" data-keep-warm="64000"/);
    assert.match(panel.webview.html, /<span class="cache" data-expires="\d+" data-keep-warm="64000"/);
    assert.match(panel.webview.html, /data-cmd="keepWarmStop"[^>]*hidden/);
    assert.doesNotMatch(panel.webview.html, /data-keep-warm-view/, 'not started yet');
    const views = () => state.panelPosts.filter((m) => m.type === 'keepWarm').map((m) => m.view);

    // The tile's click: the four durations, each with its estimate, and the cap in the prompt.
    let asked;
    state.pick = (items, options) => ((asked = { items, options }), items.find((i) => i.label === 'Keep warm for 1 hour'));
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.deepEqual(
      asked.items.map((i) => i.label),
      ['Keep warm for 30 min', 'Keep warm for 1 hour', 'Keep warm for 4 hours', 'Keep warm until I stop', 'Keep warm for a custom time…'],
    );
    assert.equal(asked.options.title, 'Keep Prompt Cache Warm');
    assert.match(asked.options.placeHolder, /Up to \$1\.00 a run/);
    assert.match(asked.items[2].description, /^about \d+ refreshes, \$\d/);
    assert.match(asked.items[1].detail, /^A cold resume would cost \$\d+\.\d+ to write the context again/);
    let v = views().at(-1);
    assert.equal(v.active, true);
    assert.equal(v.state, 'warm');
    assert.equal(v.spent, '$0.00 of $1.00 this run');
    assert.ok(Math.abs(v.until - (Date.now() + 3_600_000)) < 10_000, 'kept warm for an hour');
    assert.ok(v.expiresAt > Date.now(), 'the timer counts down to the expiry');
    // A rebuilt page starts with it.
    await panel.onMessage({ command: 'refresh' });
    await waitFor(() => /data-keep-warm-view="[^"]*&quot;active&quot;:true/.test(panel.webview.html), 'the page to carry the view');
    // The message box judges the cache by the same expiry as the tile, so it never calls a kept-warm cache expired.
    const box = JSON.parse(/data-composer="([^"]*)"/.exec(panel.webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.equal(box.cacheExpires, v.expiresAt);

    // The menu again: Stop comes first. The tile's Stop button stops it too.
    state.pick = (items) => ((asked = { items }), items[0]);
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(asked.items[0].label, '$(debug-stop) Stop keeping warm');
    assert.match(asked.items[0].description, /^kept warm until .+, \$0\.00 of \$1\.00 this run$/);
    v = views().at(-1);
    assert.equal(v.active, false);
    assert.deepEqual(v.note, { text: 'Stopped keeping the cache warm.', tone: 'info' });

    // The ⌄ menu in the transcript ends with a keep-warm entry, which opens the same menu. The spend cap comes from the
    // setting, and each start is a run of its own.
    state.config['keepWarm.spendCapUsd'] = 0.5;
    const picks = [];
    state.pick = (items, options) => {
      picks.push({ items, options });
      return picks.length === 1 ? items.at(-1) : items.find((i) => i.label === 'Keep warm until I stop');
    };
    await panel.onMessage({ command: 'continueInNewSessionWithModel' });
    assert.equal(picks[0].items.at(-1).label, '$(watch) Keep prompt cache warm…');
    assert.equal(picks[1].options.title, 'Keep Prompt Cache Warm');
    assert.match(picks[1].options.placeHolder, /Up to \$0\.50 a run/);
    v = views().at(-1);
    assert.equal(v.active, true);
    assert.equal(v.until, undefined, 'until stopped');
    assert.equal(v.spent, '$0.00 of $0.50 this run');
    await panel.onMessage({ command: 'keepWarmStop' });
    assert.equal(views().at(-1).active, false);
    assert.deepEqual(state.terminals, [], 'nothing was continued');

    // The custom choice asks for hours: the box checks what is typed, and Escape starts nothing.
    const custom = (items) => items.find((i) => i.label === 'Keep warm for a custom time…');
    let box2;
    state.pick = custom;
    state.input = (options) => ((box2 = options), undefined);
    const before = views().length;
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(box2.title, 'Keep Prompt Cache Warm');
    assert.match(box2.prompt, /from 0\.02 \(a minute\) up to 24, such as 1\.5\. \$\d+\.\d+ a refresh, every 50 min, up to the \$0\.50 cap\.$/);
    assert.deepEqual(box2.validateInput('0'), { message: 'Enter a number of hours above 0.', severity: 3 });
    assert.deepEqual(box2.validateInput('25'), { message: 'Enter at most 24 hours. For longer, choose Keep warm until I stop.', severity: 3 });
    assert.equal(box2.validateInput('two').severity, 3);
    assert.equal(box2.validateInput('').severity, 3, 'Enter on an empty box keeps it open');
    assert.match(box2.validateInput('0.0001').message, /at least 1 minute/);
    const hint = box2.validateInput('2.5');
    assert.equal(hint.severity, 1);
    assert.match(hint.message, /^Kept warm until .+: about \d+ refresh/);
    assert.equal(views().length, before, 'Escape started nothing');
    // While a run goes, Escape leaves it running.
    state.pick = (items) => items.find((i) => i.label === 'Keep warm for 30 min');
    await panel.onMessage({ command: 'keepWarmMenu' });
    const running = views().at(-1);
    assert.equal(running.active, true);
    state.pick = custom;
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.deepEqual(views().at(-1), running, 'the 30-minute run is left as it was');
    // A valid entry starts a run of that length, under the same cap.
    state.input = () => '2.5';
    await panel.onMessage({ command: 'keepWarmMenu' });
    v = views().at(-1);
    assert.equal(v.active, true);
    assert.ok(Math.abs(v.until - (Date.now() + 2.5 * 3_600_000)) < 10_000, 'kept warm for two and a half hours');
    assert.equal(v.spent, '$0.00 of $0.50 this run');
    await panel.onMessage({ command: 'keepWarmStop' });
    delete state.input;
    // From the sidebar, the same command offers no keep-warm entry (the sidebar's own entries are SA-71's).
    picks.length = 0;
    state.pick = (items) => (picks.push({ items }), undefined);
    await state.commands['claudeSessions.continueInNewSessionWithModel']({ sessionKey: `claude:${WARM}` });
    assert.ok(!picks[0].items.some((i) => /Keep prompt cache warm/.test(i.label)));

    // A cold cache: no menu, a message saying a refresh cannot bring it back, and no ⌄ entry.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${COLD}` }, [], true);
    const cold = state.panels[1];
    picks.length = 0;
    await cold.onMessage({ command: 'keepWarmMenu' });
    assert.deepEqual(picks, []);
    assert.match(state.infos.at(-1), /already expired/);
    await cold.onMessage({ command: 'continueInNewSessionWithModel' });
    assert.ok(!picks[0].items.some((i) => /Keep prompt cache warm/.test(i.label)));

    // Window close stops it, and says so.
    state.pick = (items) => items.find((i) => i.label === 'Keep warm for 4 hours');
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(views().at(-1).active, true);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    v = views().at(-1);
    assert.equal(v.active, false);
    assert.match(v.note.text, /the window closed/);
    assert.deepEqual(warnings, []);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("keep-warm's refresh moves the message box's cache expiry past the log's, which never sees it", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-ping-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = 'e5e5e5e5-1111-4222-8333-944455556666';
  // A stand-in for claude.exe: answers the one user message (the refresh) with a result, and exits when stdin ends.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (line.includes('"type":"user"')) process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 1 }) + '\\n');
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 20));
setInterval(() => {}, 1000);
`,
  );
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(Object.assign(child, { args }));
    return child;
  };
  try {
    fs.mkdirSync(repo);
    // The last request wrote a 5-minute cache three and a half minutes ago: by the log, it expires in 90 s, and the
    // first refresh is due already (2 minutes before the expiry).
    const at = new Date(Date.now() - 210_000);
    const ts = at.toISOString();
    const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
    writeSession(path.dirname(log), ID, [
      { type: 'user', message: { content: 'Keep-warm refresh test' }, cwd: repo, uuid: `${ID}-1`, timestamp: ts },
      {
        type: 'assistant',
        message: {
          id: `m-${ID}`,
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 10, cache_creation_input_tokens: 30_000, cache_creation: { ephemeral_5m_input_tokens: 30_000 }, cache_read_input_tokens: 0, output_tokens: 50 },
        },
        cwd: repo,
        uuid: `${ID}-2`,
        timestamp: ts,
      },
    ]);
    // A log written just now has another writer, and keep-warm would skip the refresh.
    fs.utimesSync(log, at, at);
    const logExpires = at.getTime() + 5 * 60_000;
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), claudeCommand: process.execPath },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m) => (warnings.push(m), undefined);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` }, [], true);
    const panel = state.panels[0];
    const box = () =>
      JSON.parse(/data-composer="([^"]*)"/.exec(panel.webview.html)[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.equal(box().cacheExpires, logExpires, 'before any refresh, the log says when the cache expires');

    const views = () => state.panelPosts.filter((m) => m.type === 'keepWarm').map((m) => m.view);
    state.pick = (items) => items.find((i) => i.label === 'Keep warm for 1 hour');
    await panel.onMessage({ command: 'keepWarmMenu' });
    assert.equal(views().at(-1)?.active, true, 'keep-warm started');
    // The refresh runs (after the claim's few seconds) and succeeds: the cache now expires 5 minutes after it.
    await waitFor(() => views().at(-1)?.pings === 1, 'the refresh to run', 30_000);
    const v = views().at(-1);
    assert.equal(v.active, true);
    assert.equal(v.state, 'warm');
    assert.equal(spawned.length, 1, 'one refresh process');
    assert.ok(spawned[0].args.includes('--no-session-persistence'), 'the refresh leaves the log alone');
    assert.ok(v.expiresAt > logExpires + 60_000, `the refresh moved the expiry past the log's: ${v.expiresAt - logExpires} ms`);

    // A page drawn now starts its message box from keep-warm's expiry, not the log's, which the refresh never reached.
    await panel.onMessage({ command: 'refresh' });
    await waitFor(() => /data-keep-warm-view="[^"]*&quot;pings&quot;:1/.test(panel.webview.html), 'the page to carry the view');
    assert.equal(box().cacheExpires, v.expiresAt, "the message box judges the cache by keep-warm's refresh");

    await panel.onMessage({ command: 'keepWarmStop' });
    assert.equal(views().at(-1).active, false);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(warnings, []);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('keep-warm from the sidebar, the command palette and the status bar, with the default duration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-entry-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const WARM = 'c3c3c3c3-1111-4222-8333-944455556666';
  const WARM2 = 'd4d4d4d4-1111-4222-8333-944455556666';
  const COLD = 'e5e5e5e5-1111-4222-8333-944455556666';
  const session = (id, at, title) => {
    const ts = new Date(at).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: title }, cwd: repo, uuid: `${id}-1`, timestamp: ts },
      {
        type: 'assistant',
        message: {
          id: `m-${id}`,
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: 'Done.' }],
          usage: { input_tokens: 10, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_1h_input_tokens: 120_000 }, cache_read_input_tokens: 0, output_tokens: 50 },
        },
        cwd: repo,
        uuid: `${id}-2`,
        timestamp: ts,
      },
      { type: 'ai-title', aiTitle: title },
    ]);
  };
  const contexts = [];
  try {
    fs.mkdirSync(repo);
    session(WARM, Date.now() - 2 * 60_000, 'Warm one');
    session(WARM2, Date.now() - 5 * 60_000, 'Warm two');
    session(COLD, Date.now() - 3 * 3_600_000, 'Cold one');
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none') },
      providers: {},
      commands: { setContext: (k, v) => contexts.push([k, v]) },
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
      memento: {},
    };
    const { posted } = await activateWithSidebar(state);
    const cards = () => Object.fromEntries(posted.filter((m) => m.type === 'state').pop().groups.flatMap((g) => g.sessions).map((c) => [c.id.split(':').pop(), c]));
    const bar = () => state.statusBar.find((i) => i.command === 'claudeSessions.stopKeepingSessionsWarm');
    const keptWarmContext = () => contexts.filter(([k]) => k === 'claudeSessions.keepingWarm').pop()?.[1];
    const ctx = (id) => ({ webviewSection: 'session', sessionKey: `claude:${id}`, sessionSource: 'claude' });

    // The cards: a warm session offers keep-warm until a minute and the claim before its expiry; a cold one does not.
    let c = cards();
    assert.equal(c[WARM].canKeepWarm, true);
    assert.ok(Math.abs(c[WARM].keepWarmOfferUntil - (c[WARM].cacheExpires - 64_000)) < 2, 'offered until the lead before the expiry');
    assert.equal(c[WARM].keptWarm, undefined);
    assert.equal(c[COLD].canKeepWarm, undefined);
    assert.ok(bar(), 'a status bar item is made');
    assert.equal(bar().visible, false, 'hidden while nothing is kept warm');

    // The right-click entries are for Claude Code sessions only, and each needs its context key.
    const pkg = JSON.parse(fs.readFileSync(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'package.json'), 'utf8'));
    const menu = (cmd) => pkg.contributes.menus['webview/context'].find((m) => m.command === cmd)?.when ?? '';
    assert.match(menu('claudeSessions.keepWarm'), /sessionSource == 'claude' && sessionCanKeepWarm$/);
    assert.match(menu('claudeSessions.stopKeepWarm'), /sessionSource == 'claude' && sessionKeptWarm$/);
    const palette = (cmd) => pkg.contributes.menus.commandPalette.find((m) => m.command === cmd)?.when;
    assert.equal(palette('claudeSessions.keepWarm'), 'false');
    assert.equal(palette('claudeSessions.stopKeepingSessionsWarm'), 'claudeSessions.keepingWarm');
    assert.equal(palette('claudeSessions.keepSessionWarm'), undefined, 'always in the palette');
    assert.equal(pkg.contributes.configuration.properties['claudeSessions.keepWarm.defaultDuration'].default, '1h');

    // Sidebar right-click, Keep Prompt Cache Warm…: the menu has the default duration (1 hour) selected; Enter starts it.
    let asked;
    state.pick = (items, options) => ((asked = { items, options }), options.activeItems?.[0]);
    await state.commands['claudeSessions.keepWarm'](ctx(WARM));
    assert.equal(asked.options.title, 'Keep Prompt Cache Warm');
    assert.equal(asked.options.activeItems[0].label, 'Keep warm for 1 hour');
    assert.match(asked.options.activeItems[0].description, / · default$/);
    assert.equal(asked.items.filter((i) => / · default$/.test(i.description)).length, 1, 'one default');
    c = cards();
    assert.match(c[WARM].keptWarm.summary, /^until .+ · \$0\.00 of \$1\.00 this run$/);
    assert.equal(c[WARM].keptWarm.state, 'warm');
    assert.equal(c[WARM].canKeepWarm, true, 'the menu stays offered, with Stop first');
    assert.equal(c[WARM].keepWarmOfferUntil, undefined);
    assert.equal(bar().visible, true);
    assert.equal(bar().text, '$(flame) 1 kept warm, $0.00');
    assert.match(bar().tooltip, /Warm one: until .+ · \$0\.00 of \$1\.00 this run/);
    assert.equal(keptWarmContext(), true);

    // Sidebar right-click, Stop Keeping Warm.
    await state.commands['claudeSessions.stopKeepWarm'](ctx(WARM));
    assert.equal(cards()[WARM].keptWarm, undefined);
    assert.equal(bar().visible, false);
    assert.equal(keptWarmContext(), false);

    // Palette, Keep Session's Prompt Cache Warm…: only the warm Claude Code sessions, most recent first; the default
    // duration comes from the setting.
    state.config['keepWarm.defaultDuration'] = '4h';
    const picks = [];
    state.pick = (items, options) => {
      picks.push({ items, options });
      return picks.length === 1 ? items[0] : options.activeItems[0];
    };
    await state.commands['claudeSessions.keepSessionWarm']();
    assert.deepEqual(picks[0].items.map((i) => i.label), ['Warm one', 'Warm two']);
    assert.equal(picks[0].options.title, "Keep Session's Prompt Cache Warm");
    assert.match(picks[0].items[0].description, /^cache \d+m left · /);
    assert.equal(picks[1].options.activeItems[0].label, 'Keep warm for 4 hours');
    assert.ok(cards()[WARM].keptWarm);
    // A setting that is none of the four falls back to 1 hour.
    state.config['keepWarm.defaultDuration'] = 'forever';
    picks.length = 0;
    await state.commands['claudeSessions.keepSessionWarm']();
    assert.match(picks[0].items[0].description, /^kept warm until .+ · \$0\.00 of \$1\.00 this run · /, 'a kept-warm session says so');
    assert.equal(picks[1].items[0].label, '$(debug-stop) Stop keeping warm');
    assert.equal(picks[1].options.activeItems[0].label, 'Keep warm for 1 hour');
    picks.length = 0;
    state.pick = (items, options) => (picks.push({ items, options }), picks.length === 1 ? items.find((i) => i.label === 'Warm two') : options.activeItems[0]);
    await state.commands['claudeSessions.keepSessionWarm']();
    assert.equal(bar().text, '$(flame) 2 kept warm, $0.00');

    // The status bar's click (and the palette's Stop Keeping Sessions Warm): each session with its end and spend, and
    // Stop all. Picking one stops that one.
    assert.equal(bar().command, 'claudeSessions.stopKeepingSessionsWarm');
    state.pick = (items, options) => ((asked = { items, options }), items.find((i) => i.label === '$(debug-stop) Warm two'));
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.equal(asked.options.title, 'Prompt Caches Kept Warm');
    assert.deepEqual(asked.items.map((i) => i.label), ['$(debug-stop) Warm one', '$(debug-stop) Warm two', '$(debug-stop) Stop all']);
    assert.match(asked.items[0].description, /^until .+ · \$0\.00 of \$1\.00 this run$/);
    assert.equal(asked.items[2].description, '2 kept warm, $0.00');
    assert.equal(cards()[WARM2].keptWarm, undefined);
    assert.ok(cards()[WARM].keptWarm);
    assert.equal(bar().text, '$(flame) 1 kept warm, $0.00');
    // With one left, no Stop all; dismissing stops nothing.
    state.pick = (items) => ((asked = { items }), undefined);
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.deepEqual(asked.items.map((i) => i.label), ['$(debug-stop) Warm one']);
    assert.ok(cards()[WARM].keptWarm);
    // Stop all.
    state.pick = (items, options) => (options?.activeItems ? options.activeItems[0] : items.find((i) => i.label === 'Warm two'));
    await state.commands['claudeSessions.keepSessionWarm']();
    state.pick = (items) => items.at(-1);
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.equal(cards()[WARM].keptWarm, undefined);
    assert.equal(cards()[WARM2].keptWarm, undefined);
    assert.equal(bar().visible, false);
    // Nothing kept warm: the list says so.
    await state.commands['claudeSessions.stopKeepingSessionsWarm']();
    assert.equal(state.infos.at(-1), 'No session is kept warm in this window.');

    // A cold session from the sidebar: no menu, the message instead.
    picks.length = 0;
    state.pick = (items) => (picks.push(items), undefined);
    await state.commands['claudeSessions.keepWarm'](ctx(COLD));
    assert.deepEqual(picks, []);
    assert.match(state.infos.at(-1), /already expired/);
    assert.deepEqual(state.errors, []);
  } finally {
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('window close waits at most 3 s for a keep-warm globalState write that never settles', async () => {
  // SA-100. Only the ping's exit was bounded: a hung write (the stop note other windows read) held window close until
  // VS Code's own shutdown limit. The writes now share the ping's 3 s limit.
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-keep-warm-close-'));
  try {
    const writes = [];
    const state = {
      projectsDir,
      config: { copilotDir: path.join(projectsDir, 'none'), vscodeUserDir: path.join(projectsDir, 'none') },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      // A stale stop note, which activation drops: that keep-warm write never settles.
      memento: { 'keepWarm.released.old-session.old-window': Date.now() - 3_600_000 },
      mementoUpdate: (k) => (writes.push(k), k.startsWith('keepWarm.') ? new Promise(() => {}) : Promise.resolve()),
    };
    await activateWithSidebar(state);
    assert.deepEqual(writes, ['keepWarm.released.old-session.old-window'], 'a keep-warm write is pending');
    const started = Date.now();
    const closed = await Promise.race([
      require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js'))
        .deactivate()
        .then(() => true),
      new Promise((r) => setTimeout(() => r(false), 6_000)),
    ]);
    const took = Date.now() - started;
    assert.ok(closed, 'window close finished despite the hung write');
    assert.ok(took >= 2_500 && took < 4_500, `waited for the write up to the limit (${took} ms)`);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
  }
});

test("The Sessions view's … menu: Settings opens this extension's settings, and Permission Mode for New Chats… writes the user setting new chats start in (SA-208)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-new-chat-mode-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const id = '8d8d8d8d-1111-4222-8333-944455556661';
  const userSettings = path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json');
  try {
    // The one workspace folder's project settings start chats in Accept edits; the user's, in Auto.
    fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits' } }));
    fs.writeFileSync(userSettings, JSON.stringify({ permissions: { defaultMode: 'auto' } }));
    const old = new Date(Date.now() - 60_000);
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: 'New chat mode test' }, cwd: repo, uuid: 'ncm-1', timestamp: old.toISOString() },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Ready.' }] }, uuid: 'ncm-2', timestamp: old.toISOString() },
    ]);
    const state = {
      projectsDir,
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), chatPermissionMode: 'plan' },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const { vscode } = await activateWithSidebar(state);
    const folder = (p) => ({ name: path.basename(p), uri: { ...vscode.Uri.file(p), scheme: 'file' } });
    vscode.workspace.workspaceFolders = [folder(repo)];

    // Settings opens the Settings editor on this extension's settings, by the id package.json gives it.
    const opened = [];
    state.commands['workbench.action.openSettings'] = (query) => opened.push(query);
    await state.commands['claudeSessions.openSettings']();
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.deepEqual(opened, [`@ext:${pkg.publisher}.${pkg.name}`]);

    // The picker: Claude Code's settings first, saying what the folder's settings give, then the five modes, with
    // the setting's mode marked and active, so Enter keeps it.
    let shown;
    const choose = async (label) => {
      state.pick = (items, options) => ((shown = { items, options }), label && items.find((i) => i.label === label));
      await state.commands['claudeSessions.chooseNewChatPermissionMode']();
    };
    await choose('Auto');
    assert.deepEqual(
      shown.items.map((i) => [i.label, i.description]),
      [
        ["Claude Code's settings", undefined],
        ['Ask me', undefined],
        ['Accept edits', undefined],
        ['Plan', 'current'],
        ['Auto', undefined],
        ['Decline prompts', undefined],
      ],
    );
    assert.equal(shown.items[0].detail, "Accept edits, from the project's .claude/settings.json");
    assert.equal(shown.options.title, 'Permission Mode for New Chats');
    assert.deepEqual(shown.options.activeItems.map((i) => i.label), ['Plan']);
    // The pick is written to the user settings.
    assert.deepEqual(state.updates, [['chatPermissionMode', 'auto']]);
    assert.deepEqual(state.updateTargets, [vscode.ConfigurationTarget.Global]);
    assert.equal(state.config.chatPermissionMode, 'auto');

    // A transcript opened now starts its chat in the mode picked.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    assert.equal(/&quot;chat&quot;:\{&quot;mode&quot;:&quot;(\w+)&quot;/.exec(state.panels[0].webview.html)?.[1], 'auto');

    // Dismissed, nothing is written.
    await choose(undefined);
    assert.deepEqual(shown.options.activeItems.map((i) => i.label), ['Auto']);
    assert.equal(state.updates.length, 1);

    // Claude Code's settings removes the setting, its default. With no single workspace folder, the detail is the
    // user's settings, and says a project may set another.
    vscode.workspace.workspaceFolders = [];
    await choose("Claude Code's settings");
    assert.equal(shown.items[0].detail, "Auto, from your ~/.claude/settings.json; a project's own .claude settings can set another");
    assert.deepEqual(state.updates.at(-1), ['chatPermissionMode', undefined]);
    assert.ok(!('chatPermissionMode' in state.config));
    await choose(undefined);
    assert.deepEqual(shown.items.filter((i) => i.description === 'current').map((i) => i.label), ["Claude Code's settings"]);
    // With nothing set, an earlier version's registered default (Ask me, as after Restart Extensions) is not the
    // current row: a new chat ignores it too, and follows Claude Code's settings (SA-207).
    state.registeredDefaults = { chatPermissionMode: 'ask' };
    await choose(undefined);
    assert.deepEqual(shown.items.filter((i) => i.description === 'current').map((i) => i.label), ["Claude Code's settings"]);
    assert.deepEqual(shown.options.activeItems.map((i) => i.label), ["Claude Code's settings"]);
    assert.deepEqual(state.infos, []);

    // A workspace's own value still wins in this window: the pick is saved, and the user is told.
    state.inspect = { chatPermissionMode: { workspaceValue: 'deny' } };
    await choose('Accept edits');
    assert.deepEqual(state.updates.at(-1), ['chatPermissionMode', 'acceptEdits']);
    assert.equal(state.infos.length, 1);
    assert.match(state.infos[0], /this workspace's own claudeSessions\.chatPermissionMode \(deny\) still applies/);
    // The workspace's value is the one a new chat here starts in, so it is the row marked current.
    await choose(undefined);
    assert.deepEqual(shown.items.filter((i) => i.description === 'current').map((i) => i.label), ['Decline prompts']);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(userSettings, { force: true });
    await stopStandInsAndRemove(root);
  }
});

test('a Copilot CLI session shows its estimated cost on the card and in the header, with no keep-warm or handoff nudge (SA-340)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-usage-'));
  const projectsDir = path.join(root, 'claude');
  const copilotDir = path.join(root, 'copilot');
  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    // The usage fixture, moved so its last request was a minute ago and its prompt cache is still warm.
    const base = Date.parse('2026-11-20T10:01:20.000Z');
    const shift = Date.now() - 60 * 1000 - base;
    const text = fs
      .readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-usage', 'records.jsonl'), 'utf8')
      .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (t) => new Date(Date.parse(t) + shift).toISOString())
      .replace(/\/work\/demo/g, root.replace(/\\/g, '/'));
    const id = '5c0a1e2f-3b4d-4e6f-8a9b-0c1d2e3f4a5b';
    fs.mkdirSync(path.join(copilotDir, 'session-state', id), { recursive: true });
    fs.writeFileSync(path.join(copilotDir, 'session-state', id, 'events.jsonl'), text);
    const state = { projectsDir, config: { copilotDir, vscodeUserDir: path.join(root, 'none') }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { last } = await activateWithSidebar(state);
    const card = last('state').groups.flatMap((g) => g.sessions).find((c) => c.source === 'copilot-cli');
    assert.ok(card, 'the Copilot CLI session is listed');
    assert.ok(Math.abs(card.cost - 0.00485475) < 1e-12);
    assert.ok(card.cacheExpires > Date.now(), 'the card knows the cache is warm');
    assert.equal(card.canKeepWarm, undefined, 'no keep-warm for Copilot CLI');

    await state.commands['claudeSessions.openTranscript']({ sessionKey: card.id });
    const html = state.panels.at(-1).webview.html;
    assert.match(html, /Estimated cost/);
    assert.match(html, /0\.49 AI credits · 5 requests · 2 premium requests/);
    assert.match(html, /Not split by type/);
    assert.match(html, /this is not your bill/);
    assert.doesNotMatch(html, /Cost at API prices|Cost at Claude API prices/);
    assert.match(html, /30-minute cache/);
    assert.doesNotMatch(html, /data-keep-warm=/);
    // The per-prompt chip on the second prompt: the main agent's three requests only.
    assert.match(html, /class="turn-chip" title="Answering this prompt: 3 requests[^"]*Estimated from the AI credits Copilot CLI logged/);
    // The message box takes no handoff hint from a Copilot CLI session's context or cache.
    const attr = html.match(/data-composer="([^"]*)"/)[1];
    const box = JSON.parse(attr.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.equal(box.cacheExpires, 0);
    assert.equal(box.contextTokens, 0);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SA-437: a session on an item\'s branch gets its tag on the row, its chip and HANDOFF in the transcript, and a row in the item panel; with no folder, none of it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-links-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const bundle = path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic linked thing', status: 'in_progress', assignee: 'ext-worker@synthetic-branch' });
    await svc.addComment('DEMO-1', 'HANDOFF\nState: synthetic handoff', 'ext-worker@synthetic-branch');
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const cwd = path.join(root, 'demo');
    fs.mkdirSync(cwd, { recursive: true });
    writeSession(path.join(projectsDir, 'C--work-demo'), 'link-0001', [
      { type: 'user', message: { content: 'Build the synthetic thing' }, cwd, gitBranch: 'synthetic-branch', timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    writeSession(path.join(projectsDir, 'C--work-demo'), 'link-0002', [
      { type: 'user', message: { content: 'Something else' }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:00.000Z' },
    ]);
    const card = (posted, id) => posted.filter((m) => m.type === 'state' && m.loaded).pop()?.groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);

    // No folder: no tag, and the vault is never opened for the rows.
    {
      const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
      const { posted } = await activateWithSidebar(state);
      await new Promise((r) => setTimeout(r, 200));
      const c = card(posted, 'link-0001');
      assert.ok(c, 'the session is listed');
      assert.ok(!('vault' in c) && !('vaultRuns' in c), `a tag with no folder: ${JSON.stringify(c.vault)}`);
      await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:link-0001' });
      await waitFor(() => /class="chips"/.test(state.panels[0]?.webview.html ?? ''), 'the transcript');
      assert.doesNotMatch(state.panels[0].webview.html, /chip vault|data-section="vaultItems"/);
      assert.deepEqual(state.errors, []);
      await require(bundle).deactivate();
    }

    // With the folder: the row's tag, once the vault has opened after the first post.
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { vscode, posted, send } = await activateWithSidebar(state);
    await waitFor(() => card(posted, 'link-0001')?.vault, 'the row\'s vault tag', 15000);
    assert.deepEqual(card(posted, 'link-0001').vault, { key: 'DEMO-1', status: 'in_progress', summary: 'Synthetic linked thing', more: 0 });
    assert.ok(!card(posted, 'link-0002').vault, 'a session on main got a tag');
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).contributes;
    assert.match(manifest.menus['webview/context'].find((m) => m.command === 'claudeSessions.openSessionVaultItem')?.when ?? '', /sessionVaultItems/);

    // The tag opens the item's panel, through the extension's own list.
    send({ type: 'run', command: 'openVaultItem', id: 'claude:link-0001' });
    await waitFor(() => state.panels.some((p) => /data-key="DEMO-1"/.test(p.webview.html)), 'the item panel');
    const itemPanel = state.panels.find((p) => /data-key="DEMO-1"/.test(p.webview.html));
    await itemPanel.onMessage({ type: 'ready' });
    await waitFor(() => state.panelPosts.some((m) => m.type === 'state' && m.state.kind === 'open' && m.state.model.sessions?.length), 'the Sessions section');
    const model = state.panelPosts.filter((m) => m.type === 'state' && m.state.kind === 'open').pop().state.model;
    assert.deepEqual(model.sessions.map((r) => [r.sessionKey, r.tag, r.role]), [['claude:link-0001', 'on its branch', 'owned']]);

    // The transcript: the chip and the HANDOFF; its row opens the session's transcript.
    await itemPanel.onMessage({ type: 'openSession', i: 0 });
    await waitFor(() => state.panels.some((p) => /chip vault s-in_progress/.test(p.webview.html)), 'the transcript chip');
    const html = state.panels.find((p) => /chip vault s-in_progress/.test(p.webview.html)).webview.html;
    assert.match(html, /data-cmd="openVaultItem" data-arg="0"/);
    assert.match(html, /data-section="vaultItems"/);
    assert.match(html, /State: synthetic handoff/);

    // A link in that HANDOFF opens by the item panel's rule (SA-641).
    const transcript = state.panels.find((p) => /chip vault s-in_progress/.test(p.webview.html));
    const external = [];
    const warnings = [];
    vscode.env.openExternal = async (u) => void external.push(u.fsPath);
    vscode.window.showWarningMessage = async (m) => void warnings.push(m);
    await transcript.onMessage({ command: 'openVaultHref', arg: 'vscode://settings/editor.fontSize' });
    assert.deepEqual([external, warnings.length], [[], 1], 'a vscode: link in the HANDOFF was not refused');
    await transcript.onMessage({ command: 'openVaultHref', arg: 'https://example.com/handoff' });
    assert.deepEqual([external, warnings.length], [['https://example.com/handoff'], 1]);
    assert.deepEqual(state.errors, []);
    await require(bundle).deactivate();
  } finally {
    await svc.stopWatching().catch(() => undefined);
    // SA-464: the window closes however the test ended, so no watcher outlives it; the folder goes once the vault lets go.
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test('SA-461: vault:KEY in the Search Sessions quick pick lists the sidebar\'s sessions, each marked worked on or touched; with no folder, none', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-vault-pick-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const bundle = path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    await svc.createItem({ project: 'DEMO', summary: 'Synthetic linked thing', status: 'in_progress', assignee: 'ext-worker@synthetic-branch' });
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const cwd = path.join(root, 'demo');
    fs.mkdirSync(cwd, { recursive: true });
    const dir = path.join(projectsDir, 'C--work-demo');
    writeSession(dir, 'pick-0001', [
      { type: 'user', message: { content: 'Build the synthetic thing' }, cwd, gitBranch: 'synthetic-branch', timestamp: '2026-11-19T09:00:00.000Z' },
    ]);
    // A reviewer's session on main that only commented on the item.
    writeSession(dir, 'pick-0002', [
      { type: 'user', message: { content: 'Review the synthetic thing' }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:00.000Z' },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_pick_1', name: 'mcp__agent-vault__vault_add_comment', input: { key: 'DEMO-1', author: 'reviewer', body: 'A synthetic review' } }] }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:01.000Z' },
      { type: 'user', message: { role: 'user', content: [{ tool_use_id: 'toolu_pick_1', type: 'tool_result', content: '{}' }] }, cwd, gitBranch: 'main', timestamp: '2026-11-19T08:00:02.000Z' },
    ]);
    writeSession(dir, 'pick-0003', [
      { type: 'user', message: { content: 'Review something else' }, cwd, gitBranch: 'elsewhere', timestamp: '2026-11-19T07:00:00.000Z' },
    ]);
    const card = (posted, id) => posted.filter((m) => m.type === 'state' && m.loaded).pop()?.groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    /** Opens Search Sessions, types each query in turn, and gives back the rows each one leaves: [title, description]. */
    const search = async (state, ...queries) => {
      const results = [];
      state.pick = () => {
        const qp = state.quickPicks.at(-1);
        for (const q of queries) {
          qp.type(q);
          results.push(qp.items.map((p) => [p.label, p.description]));
        }
        return undefined;
      };
      await state.commands['claudeSessions.search']();
      await waitFor(() => results.length === queries.length, 'the quick pick');
      return { placeholder: state.quickPicks.at(-1).placeholder, results };
    };

    // No folder: vault:DEMO-1 matches nothing, -vault:DEMO-1 everything, as in the sidebar.
    {
      const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
      const { posted } = await activateWithSidebar(state);
      await waitFor(() => card(posted, 'pick-0003'), 'the sessions');
      const { placeholder, results } = await search(state, 'vault:DEMO-1', '-vault:DEMO-1');
      assert.match(placeholder, /vault:SA-12/);
      assert.deepEqual(results[0], []);
      assert.equal(results[1].length, 3);
      assert.deepEqual(state.errors, []);
      await require(bundle).deactivate();
    }

    // With the folder and the sidebar holding the vault: the worker's session, marked worked on, and the reviewer's, marked touched.
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { posted } = await activateWithSidebar(state);
    await waitFor(() => card(posted, 'pick-0001')?.vault, 'the row\'s vault tag', 15000);
    const { results } = await search(state, 'vault:demo-1', 'vault:DEMO-1 review', '');
    const [all, review, cleared] = results;
    assert.deepEqual(all.map(([label]) => label).sort(), ['Build the synthetic thing', 'Review the synthetic thing']);
    const [, touched] = all.find(([label]) => label.startsWith('Review'));
    const [, owned] = all.find(([label]) => label.startsWith('Build'));
    assert.match(touched, /^\$\(eye\) touched DEMO-1 · /);
    assert.match(owned, /^\$\(tasklist\) worked on DEMO-1 · /);
    assert.doesNotMatch(owned, /touched|eye/);
    assert.deepEqual(review.map(([label]) => label), ['Review the synthetic thing'], 'with a word as well, only the sessions both hold for');
    assert.equal(cleared.length, 3, 'an empty box lists every session again');
    assert.ok(cleared.every(([, d]) => !/touched/.test(d)), 'with the box cleared, no mark');
    assert.deepEqual(state.errors, []);
    await require(bundle).deactivate();
  } finally {
    await svc.stopWatching().catch(() => undefined);
    // SA-464: the window closes however the test ended, so no watcher outlives it; the folder goes once the vault lets go.
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});

test("SA-528: what a session's right-click menu opens gives the sidebar the keyboard back when it is given up or stays there, and from anywhere else asks for nothing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-menu-keyboard-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const vault = path.join(root, 'vault');
  const id = 'f6f6f6f6-1111-4222-8333-944455556666';
  const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(vault);
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    for (const summary of ['One synthetic thing', 'Another synthetic thing']) {
      await svc.createItem({ project: 'DEMO', summary, status: 'in_progress', assignee: 'ext-worker@synthetic-branch' });
    }
    await svc.stopWatching();
    fs.writeFileSync(path.join(vault, 'PROTOCOL.md'), '# Protocol\n');
    const cwd = path.join(root, 'repo');
    fs.mkdirSync(cwd);
    const common = { cwd, gitBranch: 'synthetic-branch', timestamp: new Date(Date.now() - 2 * 60_000).toISOString() };
    const usage = { input_tokens: 10, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_1h_input_tokens: 120_000 }, cache_read_input_tokens: 0, output_tokens: 50 };
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { ...common, type: 'user', message: { content: 'Build the synthetic thing' }, uuid: 'm-1' },
      { ...common, type: 'assistant', message: { id: 'm-a', model: 'claude-opus-5-6', content: [{ type: 'text', text: 'Done.' }], usage }, uuid: 'm-2' },
    ]);
    const log = path.join(projectsDir, 'C--repo', `${id}.jsonl`);
    // This test's own process stands in for a terminal's Claude Code with the session open.
    fs.mkdirSync(registry);
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, cwd, startedAt: Date.now() - 60_000, kind: 'interactive', entrypoint: 'cli', status: 'idle' }));

    const steps = [];
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, 'agentVault.folder': vault },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [], memento: {},
    };
    let written;
    state.commands.setContext = (key, on) => void (key === 'claudeSessions.sessionRowPicker' && steps.push(on ? 'on' : 'off'));
    state.commands['claudeSessions.list.focus'] = () => void steps.push(fs.statSync(log).size === written ? 'keyboard' : 'keyboard, after the write');
    const { vscode, last, send } = await activateWithSidebar(state);
    assert.deepEqual(steps, ['off'], 'off when the extension starts');
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.vault?.more === 1 && card().live, "the card's two items and its live tag", 15_000);

    let answers = [];
    const next = (kind) => (items, options) => {
      steps.push(kind);
      const answer = answers.shift();
      return typeof answer === 'function' ? answer(items, options) : answer;
    };
    state.pick = next('picker');
    state.input = next('box');
    vscode.window.showWarningMessage = async (m, options, ...buttons) => (options?.modal ? next('question')(buttons) : undefined);
    const row = (label) => (items) => items.find((i) => i.label?.includes(label)) ?? assert.fail(`no "${label}" in ${items.map((i) => i.label)}`);
    const first = (items) => items[0];

    /** Runs `command` on the session from `webview`'s menu (or with none), and says what happened. */
    const run = async (command, webview, given) => {
      steps.length = 0;
      answers = [...given];
      written = fs.statSync(log).size;
      // As the page says when its menu opens.
      send({ type: 'keyboard', on: false, menu: true });
      await state.commands[`claudeSessions.${command}`]({ webviewSection: 'session', sessionKey: `claude:${id}`, sessionSource: 'claude', ...(webview ? { webview } : {}) });
      assert.deepEqual(answers, [], `${command}: every answer was asked for`);
      // A session whose terminal is open is only shown again, with no question.
      state.terminals.splice(0).forEach((x) => x.terminal.dispose());
      return [...steps];
    };
    const picker = ['on', 'picker', 'off'];
    const box = ['on', 'box', 'off'];
    const cases = [
      ['rename', 'given up', [undefined], box],
      ['rename', 'saved', ['A new name'], [...box, 'keyboard']],
      ['keepWarm', 'given up', [undefined], picker],
      ['keepWarm', 'custom hours given up', [row('custom time'), undefined], [...picker, ...box]],
      ['keepWarm', 'custom hours', [row('custom time'), '1.5'], [...picker, ...box, 'keyboard']],
      ['keepWarm', 'started', [row('Keep warm for 1 hour')], [...picker, 'keyboard']],
      ['keepWarm', 'stopped', [row('Stop keeping')], [...picker, 'keyboard']],
      ['continueInNewSessionWithModel', 'given up', [undefined], picker],
      ['continueInNewSessionWithModel', 'given up at the model', [row('CLI'), undefined], [...picker, ...picker]],
      ['continueInNewSessionWithModel', "another model's name given up", [row('CLI'), row('Other model'), undefined], [...picker, ...picker, ...box]],
      ['continueInNewSessionWithModel', 'given up at the effort', [row('CLI'), row('Sonnet'), undefined], [...picker, ...picker, ...picker]],
      ['continueInNewSessionWithModel', "an agent's name given up, then the agent", [row('CLI'), row('Sonnet'), row('Low'), row('Enter an agent name'), undefined, undefined], [...picker, ...picker, ...picker, ...picker, ...box, ...picker]],
      ['continueInNewSessionWithModel', 'gone ahead', [row('CLI'), row('Sonnet'), row('Low'), row('Default')], [...picker, ...picker, ...picker, ...picker]],
      ['openSessionVaultItem', 'given up', [undefined], picker],
      ['openSessionVaultItem', 'chosen', [first], picker],
      ['resume', 'given up', [undefined], ['question', 'keyboard']],
      // The first button does nothing, as a stray key presses it (SA-647).
      ['resume', 'given up by the first button', [first], ['question', 'keyboard']],
      ['resume', 'gone ahead', [(buttons) => buttons.find((b) => b === 'Resume Anyway')], ['question']],
      ['openInClaudeCode', 'given up', [undefined], ['question', 'keyboard']],
    ];
    for (const [command, what, given, expected] of cases) {
      assert.deepEqual(await run(command, 'claudeSessions.list', given), expected, `${command}, ${what}, from the sidebar's menu`);
    }
    // From the card's own buttons and Ctrl+Enter (SA-542), which the page asks for while it has the keyboard.
    const click = async (command, given, expected, what) => {
      steps.length = 0;
      answers = [...given];
      send({ type: 'keyboard', on: true });
      send({ type: 'run', command, id: `claude:${id}` });
      await waitFor(() => steps.length >= expected.length, `${command}, ${what}, from the card: ${expected.join(', ')}`);
      await new Promise((res) => setTimeout(res, 100));
      assert.deepEqual(steps, expected, `${command}, ${what}, from the card`);
      assert.deepEqual(answers, []);
      state.terminals.splice(0).forEach((x) => x.terminal.dispose());
    };
    await click('pickVaultItem', [undefined], picker, 'given up');
    await click('pickVaultItem', [first], picker, 'chosen');
    await click('resume', [undefined], ['question', 'keyboard'], 'given up');
    await click('resume', [first], ['question', 'keyboard'], 'given up by the first button');
    await click('resume', [(buttons) => buttons.find((b) => b === 'Resume Anyway')], ['question'], 'gone ahead');
    await click('openInClaudeCode', [undefined], ['question', 'keyboard'], 'given up');
    // As a transcript's menu runs them, with no sidebar: only what is asked, as before.
    for (const [command, what, given, expected] of cases) {
      const asked = expected.filter((s) => ['picker', 'box', 'question'].includes(s));
      const named = given.map((g) => (g === 'A new name' ? 'Another name' : g));
      assert.deepEqual(await run(command, command === 'rename' ? 'claudeSessions.transcript' : undefined, named), asked, `${command}, ${what}, from elsewhere`);
    }
    // From the palette, which asks for the session first.
    steps.length = 0;
    answers = [first, undefined];
    await state.commands['claudeSessions.rename']();
    assert.deepEqual(steps, ['picker', 'box']);

    // The system's folder dialog, the only way with no folder open and the session's own gone.
    fs.rmSync(cwd, { recursive: true });
    let dialogs = 0;
    vscode.window.showOpenDialog = async () => void dialogs++;
    assert.deepEqual(await run('continueInNewSessionWithModel', 'claudeSessions.list', [row('Chat here')]), [...picker, 'keyboard'], 'the folder dialog given up');
    assert.equal(dialogs, 1);
    await click('continueInNewSession', [], ['keyboard'], 'the folder dialog given up');
    assert.equal(dialogs, 2);
    assert.deepEqual(state.errors, []);

    steps.length = 0;
    await deactivateBundle();
    assert.deepEqual(steps, ['off'], 'off when the extension stops');
  } finally {
    if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
    await svc.stopWatching().catch(() => undefined);
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});
