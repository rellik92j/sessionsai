// The bundled extension against a fake VS Code API (test/helpers/activation.js): what the transcript shows of a session's
// log, its diffs and changes, subagents, a session live elsewhere, and the view's own settings (zoom, pin, width).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { stopStandInsAndRemove, waitFor, wholeLines, writeSession, relocate, activateWithSidebar } = require('./helpers/activation');

test('subagent runs render as their own collapsible speakers in the transcript', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-subagents-'));
  const projectsDir = path.join(root, 'claude');
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), projectsDir, { recursive: true });
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    const { send, last } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:5e1f0c2a-1111-4222-8333-944455556666' });
    const html = state.panels[0].webview.html;
    const blocks = [...html.matchAll(/<div class="msg subagent">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]);
    assert.equal(blocks.length, 2);
    assert.match(blocks[0], /<strong>release-checker<\/strong><span class="pill subagent-pill">subagent<\/span>/);
    assert.match(blocks[0], /<span class="subagent-desc">Check release 1\.2\.0<\/span>/);
    assert.match(blocks[0], /class="subagent-prompt" open><summary>.*Prompt/, 'a short prompt is shown open');
    assert.match(blocks[0], /Check that release 1\.2\.0 is ready to ship/);
    // It ran in the background: the launch says so, and its reply is its own block where it arrived.
    assert.match(blocks[0], /codicon-run-all"><\/i>background<\/span>/);
    assert.match(blocks[0], /Started in the background/);
    assert.doesNotMatch(blocks[0], /88 of 88 pass/);
    // A one-off agent: generic label, no pill; its own log names the model it ran on, with no effort recorded (SA-278).
    assert.match(
      blocks[1],
      /<strong>Subagent<\/strong><span class="subagent-model" role="img" aria-label="Model claude-sonnet-5-5" title="Model: claude-sonnet-5-5 · Effort: not recorded \(its latest request\)">Sonnet<\/span><time/,
      'a one-off agent: generic label, no pill, and the model its log records',
    );
    assert.match(blocks[1], /Faster search/);
    const handbacks = [...html.matchAll(/<div class="msg subagent handback">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]);
    assert.equal(handbacks.length, 1);
    assert.match(handbacks[0], /<strong>release-checker<\/strong><span class="pill subagent-pill">subagent<\/span><span class="pill subagent-pill"><i class="codicon codicon-reply"><\/i>reply<\/span>/);
    assert.match(handbacks[0], /<span class="subagent-desc">Reply: Check release 1\.2\.0<\/span>/);
    assert.match(handbacks[0], /88 of 88 pass/);
    assert.match(handbacks[0], /<details class="subagent-card" open>/, 'a short reply is shown open');
    assert.doesNotMatch(handbacks[0], /subagent-prompt/, 'the prompt is shown once, at the launch');
    assert.doesNotMatch(html, /FOREIGN REPLY|OTHER SESSION REPLY|Subagent hand-back/);
    // Order: the main reply is split around each run, so it doesn't read as one block.
    const order = ['have the release checker look first', 'release-checker</strong>', 'While that runs', '<strong>Subagent</strong>', 'Reply: Check release 1.2.0', 'Both agents are done', 'Docs Lead'].map((s) => html.indexOf(s));
    assert.ok(order.every((i) => i > 0), `all found: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.equal((html.match(/<div class="msg assistant">/g) ?? []).length, 3);

    // A long reply starts collapsed, with a one-line preview in its header.
    const sub = path.join(projectsDir, 'C--repo', '5e1f0c2a-1111-4222-8333-944455556666', 'subagents');
    const longLog = fs
      .readFileSync(path.join(sub, 'agent-a2222222222222222.jsonl'), 'utf8')
      .replace('- Faster search', `- Faster search${'\\n- more'.repeat(40)}`);
    fs.writeFileSync(path.join(sub, 'agent-a2222222222222222.jsonl'), longLog);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:5e1f0c2a-1111-4222-8333-944455556666' });
    const again = state.panels[0].webview.html;
    assert.match(again, /<details class="subagent-card">\s*<summary>[\s\S]*?<span class="subagent-preview">## Notes for 1\.2\.0 - Faster search - more/);

    // Background runs that hand back later: each reply where it arrived, a long one collapsed.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:9b9b9b9b-1111-4222-8333-944455556666' });
    const bg = state.panels[0].webview.html;
    const replies = [...bg.matchAll(/<div class="msg subagent handback">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]);
    assert.deepEqual(
      replies.map((b) => /<strong>([^<]*)<\/strong>/.exec(b)[1]),
      ['ext-worker', 'Subagent', 'ext-worker', 'reviewer', 'Subagent'],
    );
    assert.match(replies[0], /<details class="subagent-card">\s*<summary>[\s\S]*?<span class="subagent-preview">\*\*SA-1 is done up to the merge/, 'a long reply starts collapsed');
    assert.match(replies[2], /<details class="subagent-card" open>[\s\S]*Lint fixed in a second commit/);
    const bgOrder = ['waiting for their reports', 'SA-1 is done up to the merge', 'Asking it to fix the lint', 'no entry for 0.4.7', 'Noted: the changelog', 'Lint fixed', 'Verdict on PR #47', 'shared fixture moved', 'Ready for you to merge'].map((s) => bg.indexOf(s));
    assert.ok(bgOrder.every((i) => i > 0), `all found: ${bgOrder}`);
    assert.deepEqual([...bgOrder].sort((a, b) => a - b), bgOrder);
    assert.doesNotMatch(bg, /task-notification|Subagent hand-back/);

    // Searching for a subagent's reply finds the session.
    send({ type: 'search', query: '"88 of 88"' });
    assert.deepEqual(last('searchResults').ids, ['claude:5e1f0c2a-1111-4222-8333-944455556666']);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('with a transcript open, a change to the main log reads no subagent log again, and a changed one is read once (SA-751)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-subagent-reads-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '9b9b9b9b-1111-4222-8333-944455556666';
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), projectsDir, { recursive: true });
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    const reads = [];
    fsp.readFile = function (f, ...rest) {
      if (/^agent-.*\.jsonl$/.test(path.basename(String(f)))) {
        reads.push(path.basename(String(f)));
      }
      return realReadFile.call(this, f, ...rest);
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    assert.match(state.panels[0].webview.html, /SA-1 is done up to the merge/);
    const names = ['5e1f0c2a-1111-4222-8333-944455556666', '7a7a7a7a-1111-4222-8333-944455556666', ID]
      .map((id) => path.join(projectsDir, 'C--repo', id, 'subagents'))
      .flatMap((dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []))
      .filter((n) => n.endsWith('.jsonl'));
    assert.ok(names.length > 3);
    assert.deepEqual(reads.splice(0).sort(), names.sort(), 'the sidebar and the transcript read each once between them');

    const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
    const sub = path.join(projectsDir, 'C--repo', ID, 'subagents');
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const promptArrives = async (text, uuid) => {
      fs.appendFileSync(log, JSON.stringify({ type: 'user', sessionId: ID, isSidechain: false, uuid, timestamp: '2026-11-30T10:00:00.000Z', message: { role: 'user', content: text } }) + '\n');
      sessionWatcher.change.forEach((f) => f());
      await waitFor(() => state.panelPosts.some((m) => m.type === 'update' && JSON.stringify(m).includes(text)), 'the tab to show the new prompt');
    };
    await promptArrives('And the next one?', 'e0000000-0000-4000-8000-000000000001');
    assert.deepEqual(reads, []);

    const changed = fs.readdirSync(sub).find((n) => n.endsWith('.jsonl'));
    fs.appendFileSync(path.join(sub, changed), '{"type":"custom-title","customTitle":"x"}\n');
    await promptArrives('And the last one?', 'e0000000-0000-4000-8000-000000000002');
    assert.deepEqual(reads, [changed]);
    assert.deepEqual(state.errors, []);
  } finally {
    fsp.readFile = realReadFile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent's full run opens from the transcript as a read-only transcript of its own log", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-subagent-run-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5e1f0c2a-1111-4222-8333-944455556666';
  const BG = '9b9b9b9b-1111-4222-8333-944455556666';
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), projectsDir, { recursive: true });
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
      // Claude Code is installed, so the parent page has its Open in chat button and the run's page must not.
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: root } } },
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const parent = panel.webview.html;
    // Launch, hand-back and the one-off drafter each offer their run; the side panel's Subagents rows open the same.
    const opens = [...parent.matchAll(/<button class="subagent-open" data-cmd="openSubagent" data-arg="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(opens, ['a1111111111111111', 'a2222222222222222', 'a1111111111111111']);
    const side = /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(parent)[0];
    assert.deepEqual([...side.matchAll(/data-cmd="openSubagent" data-arg="([^"]+)"/g)].map((m) => m[1]), ['a1111111111111111', 'a2222222222222222']);
    assert.match(parent, /data-cmd="resume"/);

    await panel.onMessage({ command: 'openSubagent', arg: 'a1111111111111111' });
    assert.equal(state.panels.length, 1, 'opens in the preview tab, like any transcript');
    const run = panel.webview.html;
    assert.equal(panel.title, 'release-checker: Check release 1.2.0');
    assert.match(run, /<h1>release-checker: Check release 1\.2\.0<\/h1>/);
    assert.match(run, /<span class="chip agent" title="Agent type"><i class="codicon codicon-hubot"><\/i>release-checker<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-5-5" title="Model: claude-opus-5-5 · Effort: not recorded \(its latest request\)">Opus<\/span>/, 'the model its log records, as on its card (SA-281)');
    const parentTitle = /<h1>(.*?)<\/h1>/.exec(parent)[1];
    assert.ok(run.includes(`<i class="codicon codicon-arrow-left"></i>${parentTitle}</button>`), 'a chip names the session that ran it');
    assert.match(run, /<span>Back to session<\/span>/);
    // Its tool calls and text, in order, with the main session as the one prompting it.
    const order = ['Main session', 'Check that release 1.2.0 is ready to ship', '<strong>release-checker</strong>', 'npm test', '88 passing', '88 of 88 pass'].map((s) => run.indexOf(s));
    assert.ok(order.every((i) => i > 0), `all found: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    // Read-only: nothing that resumes, continues, sends to or renames it.
    for (const cmd of ['resume', 'continueInNewSession', 'continueInNewSessionWithModel', 'openInClaudeCode', 'rename']) {
      assert.doesNotMatch(run, new RegExp(`data-cmd="${cmd}"`), cmd);
    }
    assert.doesNotMatch(run, /id="composer"/);
    // Its own message box (SA-279) says why it can't send: the run has handed back. One sent anyway is refused.
    assert.match(run, /<footer class="composer run-message" id="run-message" data-blocked="This subagent has finished/);
    assert.match(run, /<textarea id="run-message-input"[^>]* disabled>/);
    const runPosts = state.panelPosts.length;
    await panel.onMessage({ command: 'runMessage', text: 'Also check the docs.' });
    const refused = state.panelPosts.slice(runPosts).filter((m) => m.type === 'runMessageState');
    assert.equal(refused.length, 1);
    assert.equal(refused[0].refused, true);
    assert.match(refused[0].blocked, /has finished/);
    assert.ok(!state.panelPosts.slice(runPosts).some((m) => m.type === 'runMessageSent'), 'nothing was sent');
    // And the messages are ignored even if one arrives.
    for (const command of ['resume', 'continueInNewSession', 'openInClaudeCode', 'rename']) {
      await panel.onMessage({ command });
    }
    await panel.onMessage({ command: 'send', text: 'hello', target: 'claude', mode: 'same' });
    // No chat either: the page has no chat, and a chat message is ignored.
    assert.doesNotMatch(run, /id="chat-live"|id="chat-bar"/);
    const postsBefore = state.panelPosts.length;
    await panel.onMessage({ command: 'chatSend', text: 'hello', permissionMode: 'auto' });
    assert.equal(state.panelPosts.length, postsBefore, 'no reply, no chat');
    assert.equal(state.terminals.length, 0, 'nothing was resumed or sent');
    assert.equal(panel.webview.html, run);

    // Back to the session that ran it.
    await panel.onMessage({ command: 'openParent' });
    assert.match(panel.webview.html, /data-cmd="resume"/);
    assert.equal(/<h1>(.*?)<\/h1>/.exec(panel.webview.html)[1], parentTitle);

    // A run whose log is missing has no open control, and asking for it anyway shows a message, not an error.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${BG}` });
    const bg = panel.webview.html;
    const reviewer = [...bg.matchAll(/<div class="msg subagent[^"]*">[\s\S]*?<\/details>\s*<\/div>\s*<\/div>/g)].map((m) => m[0]).filter((b) => b.includes('<strong>reviewer</strong>'));
    assert.equal(reviewer.length, 2);
    assert.ok(reviewer.every((b) => !b.includes('subagent-open')));
    await panel.onMessage({ command: 'openSubagent', arg: 'a7777777777777777' });
    assert.equal(panel.webview.html, bg);
    assert.match(state.infos.at(-1), /no longer on disk/);

    // The worker's run: the main session's follow-up is its own prompt, between its two replies; Keep open keeps it.
    await panel.onMessage({ command: 'openSubagent', arg: 'a5555555555555555' });
    const worker = panel.webview.html;
    assert.equal((worker.match(/<div class="msg user"/g) ?? []).length, 2);
    assert.ok(worker.indexOf('SA-1 is done up to the merge') < worker.indexOf('Fix the lint warning'));
    assert.ok(worker.indexOf('Fix the lint warning') < worker.indexOf('Lint fixed in a second commit'));
    await panel.onMessage({ command: 'keepOpen' });
    await panel.onMessage({ command: 'openParent' });
    assert.equal(state.panels.length, 2, 'the kept run stays; the session opens in a new preview tab');
    assert.match(state.panels[1].webview.html, /data-cmd="resume"/);

    // A log deleted after the page rendered: a message, no throw.
    fs.rmSync(path.join(projectsDir, 'C--repo', BG, 'subagents', 'agent-a6666666666666666.jsonl'));
    await state.panels[1].onMessage({ command: 'openSubagent', arg: 'a6666666666666666' });
    assert.match(state.infos.at(-1), /no longer on disk/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a reply from the other branch of a forked log renders under its own prompt, marked as the other branch', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-forked-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '2b2b2b2b-1111-4222-8333-944455556666';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'forked-session.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const mark = 'codicon-git-branch"></i>other branch</span>';
    const pill = html.indexOf(mark);
    assert.ok(pill > 0, 'the forked reply is marked');
    assert.equal(html.indexOf(mark, pill + 1), -1, 'only the forked reply is marked');
    // The other writer's "No response requested." is not shown above the real answer; the later one, closing an
    // interrupted turn that nothing else answered, still is.
    const order = ['Explain the whole config pipeline', 'other branch</span>', 'reads, merges, then validates', 'Which file holds the defaults?', 'defaults.ts', 'Now run the config tests', 'No response requested.', 'Try the tests again'].map((s) => html.indexOf(s));
    assert.ok(order.every((at) => at > 0), String(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a prompt typed while Claude was mid-turn renders as a user message marked as sent mid-turn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-queued-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '0e0e0e0e-1111-4222-8333-944455556666';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'queued-prompt.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    const { send, last } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+"(?: data-seen="[^"]*")?><div class="msg-meta">([\s\S]*?)<\/div><div class="bubble">([\s\S]*?)<\/div><\/div>/g)];
    assert.equal(users.length, 3);
    assert.doesNotMatch(users[0][1], /sent mid-turn/);
    assert.match(users[0][1], /turn-chip/, 'the prompt that started the turn carries its cost');
    assert.match(users[1][1], /codicon-history"><\/i>sent mid-turn<\/span>/);
    assert.doesNotMatch(users[1][1], /turn-chip/, 'a queued prompt has no cost of its own');
    assert.match(users[1][2], /read the handoff file if there is one/);
    assert.doesNotMatch(users[2][1], /sent mid-turn/);
    // SA-332: each carries what Claude Code knows it by as the latest prompt seen; the queued one, its source_uuid.
    const seen = [...html.matchAll(/<div class="msg user" id="msg-\d+" data-seen="([^"]*)">/g)].map((m) => m[1]);
    assert.deepEqual(seen, ['85af937e-8f2c-485c-9aff-4e34b5696db9', 'c67799aa-6531-4e1e-8135-8257ee3e0b05', '0effb273-7a47-4ebb-90e1-6cc7d5ff952c']);

    send({ type: 'search', query: '"read the handoff file if there is one"' });
    assert.deepEqual(last('searchResults').ids, [`claude:${ID}`]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SA-332: a slash command renders with the id Claude Code knows it by, and no Rewind button', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-seen-command-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a332000-aaaa-4000-8000-000000000001';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--work-sample'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'rewind-latest-command.jsonl'), path.join(projectsDir, 'C--work-sample', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\work\\sample', path.join(root, 'sample'));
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+" data-seen="([^"]*)"><div class="msg-meta">([\s\S]*?)<\/div><div class="bubble">([\s\S]*?)<\/div>/g)];
    assert.deepEqual(
      users.map((m) => m[1]),
      ['5a332000-0000-4000-8000-000000000001', '5a332000-0000-4000-8000-000000000003', '5a332000-0000-4000-8000-000000000005', '5a332000-0000-4000-8000-000000000009'],
    );
    assert.match(users[1][2], /data-rewind="5a332000-0000-4000-8000-000000000003"/);
    assert.doesNotMatch(users[2][2], /msg-rewind/, 'a command has no Rewind button');
    assert.doesNotMatch(users[3][2], /msg-rewind/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SA-408: a prompt taken into a running turn renders a Rewind button on its source_uuid, marked mid-turn', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-mid-turn-rewind-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a332100-aaaa-4000-8000-000000000001';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--work-sample'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'rewind-latest-queued.jsonl'), path.join(projectsDir, 'C--work-sample', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\work\\sample', path.join(root, 'sample'));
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+" data-seen="([^"]*)"><div class="msg-meta">([\s\S]*?)<\/div><div class="bubble">([\s\S]*?)<\/div>/g)];
    assert.equal(users.length, 3);
    const queued = users[2];
    assert.equal(queued[1], '5a332100-0000-4000-8000-0000000000cc');
    // With the prompt that started its turn, whose files Code Only puts back (SA-418).
    assert.match(queued[2], /data-rewind="5a332100-0000-4000-8000-0000000000cc" data-mid-turn="1" data-turn-prompt="5a332100-0000-4000-8000-000000000003"/);
    assert.match(queued[2], /sent mid-turn/);
    // A typed prompt's button is not marked.
    assert.match(users[1][2], /data-rewind="5a332100-0000-4000-8000-000000000003" title=/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("SA-418: Code Only on a mid-turn message dry-runs and restores the starting prompt's checkpoint, never the message's own id", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-mid-turn-code-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a418000-aaaa-4000-8000-000000000001';
  // A stand-in for claude: every rewind_files answers with one changed file, and every request is written to a file.
  const got = path.join(root, 'requests.jsonl');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.type !== 'control_request') continue;
    fs.appendFileSync(${JSON.stringify(got)}, JSON.stringify(m.request) + '\\n');
    const response = m.request.subtype === 'rewind_files' ? { canRewind: true, filesChanged: ['notes.txt'], insertions: 0, deletions: 1 } : {};
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } }) + '\\n');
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
    if (exe !== process.execPath || args[0] === standIn || args[0] === 'help') return realSpawn(exe, args, opts);
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    return child;
  };
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--work-sample'), { recursive: true });
    const log = path.join(projectsDir, 'C--work-sample', `${ID}.jsonl`);
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'mid-turn-turn-starters.jsonl'), log);
    relocate(projectsDir, 'C:\\work\\sample', path.join(root, 'sample'));
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(log, old, old);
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
    const asked = [];
    let stray = false;
    vscode.window.showWarningMessage = async (message, options, ...buttons) => {
      asked.push({ message, detail: options?.detail, buttons });
      return stray ? buttons[0] : buttons.includes('Code Only') ? 'Code Only' : undefined;
    };
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const files = () => wholeLines(got).map((l) => JSON.parse(l)).filter((r) => /^rewind_/.test(r.subtype));
    const buttonOf = (text) => {
      const m = new RegExp(`<div class="msg-meta">(?:(?!</div>)[\\s\\S])*?data-rewind="([^"]*)" data-mid-turn="1"(?: data-turn-prompt="([^"]*)")?(?:(?!</div>)[\\s\\S])*</div><div class="bubble">(?:(?!</div>)[\\s\\S])*${text}`).exec(panel.webview.html);
      assert.ok(m, `no mid-turn Rewind button on "${text}"`);
      return { uuid: m[1], turnPrompt: m[2] ?? '' };
    };
    const press = (b, turnPromptText) => panel.onMessage({ command: 'chatRewind', ...b, seen: '5a418000-0000-4000-8000-0000000000c9', prompt: 'the message', images: [], midTurn: true, turnPromptText });

    // Started by a slash command: its record's checkpoint is the one asked for, both times, and the conversation stays.
    const three = buttonOf('Mid-turn three');
    assert.equal(three.uuid, '5a418000-0000-4000-8000-0000000000c3');
    assert.ok(three.turnPrompt);
    await press(three, '/mk');
    assert.deepEqual(asked.at(-1).buttons, ["Don't Rewind", 'Conversation Only', 'Code Only']);
    assert.match(asked.at(-1).detail, /It puts back 1 file Claude changed since “\/mk”, in later turns too/);
    assert.deepEqual(files().map((r) => [r.subtype, r.user_message_id, !!r.dry_run]), [
      ['rewind_files', three.turnPrompt, true],
      ['rewind_files', three.turnPrompt, false],
    ]);

    // The page does not show that prompt: it is named plainly, and Code Only still goes to it.
    await press(three, '');
    assert.match(asked.at(-1).detail, /since the prompt that started this turn, in later turns too/);
    assert.deepEqual(files().slice(2).map((r) => [r.subtype, r.user_message_id, !!r.dry_run]), [
      ['rewind_files', three.turnPrompt, true],
      ['rewind_files', three.turnPrompt, false],
    ]);

    // Started by a task notification: nothing is asked of Claude Code, and only Conversation Only is offered.
    const four = buttonOf('Mid-turn four');
    assert.equal(four.turnPrompt, '');
    await press(four, '');
    assert.deepEqual(asked.at(-1).buttons, ["Don't Rewind", 'Conversation Only']);
    assert.match(asked.at(-1).detail, /this turn wasn't started by one/);
    assert.equal(files().length, 4);
    assert.equal(asked.length, 3);

    // A stray key presses the first button: after the dry run, nothing is asked of Claude Code (SA-647).
    stray = true;
    await press(three, '/mk');
    assert.equal(asked.length, 4);
    assert.deepEqual(files().slice(4).map((r) => [r.subtype, !!r.dry_run]), [['rewind_files', true]]);
    assert.deepEqual(state.errors, []);
    await require(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'dist', 'extension.js')).deactivate();
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test('an Edit or Write the user changed before allowing it renders what ran, with a note (SA-157)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-user-modified-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '6b6b6b6b-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'user-modified-edits.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const rows = [...html.matchAll(/<details class="tool[^"]*">([\s\S]*?)<\/details>/g)].map((m) => m[1]);
    assert.equal(rows.length, 3);
    const [edit, write, plain] = rows;
    // The Edit: the applied text, not Claude's proposal, flagged in the row and noted in its body.
    assert.match(edit, /<span class="tool-edited" title="You changed Claude&#39;s proposal before allowing it\. This is what ran\.">/);
    assert.match(edit, /<div class="tool-edited-note">[\s\S]*?This is what ran\.<\/span><\/div><div class="pane-label">Change <span>−1 \+1<\/span><button class="tool-open-diff"[^>]*>[\s\S]*?<\/button><\/div>/);
    // As a line diff from the logged hunks (SA-167): numbered, with the line after it as context.
    assert.match(edit, /<tr class="add"><td class="ln"><\/td><td class="ln">1<\/td><td class="sign">\+<\/td><td class="code"><span class="w">farewell<\/span> world<\/td><\/tr>/);
    assert.match(edit, /<tr class="ctx"><td class="ln">2<\/td><td class="ln">2<\/td><td class="sign"> <\/td><td class="code">second line<\/td><\/tr>/);
    assert.doesNotMatch(edit, /goodbye world/);
    // The Write: the content it wrote, a new file, so every line added.
    assert.match(write, /class="tool-edited"/);
    assert.match(write, /<tr class="add"><td class="ln"><\/td><td class="ln">3<\/td><td class="sign">\+<\/td><td class="code">The version the user kept\.<\/td><\/tr>/);
    assert.doesNotMatch(write, /A first draft/);
    // An Edit allowed as proposed has no note.
    assert.doesNotMatch(plain, /tool-edited/);
    assert.match(plain, /<tr class="add"><td class="ln"><\/td><td class="ln">1<\/td><td class="sign">\+<\/td><td class="code"># <span class="w">Project notes<\/span><\/td><\/tr>/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Open diff on an edit's row opens it in VS Code's text diff editor, with no git and no file on disk (SA-168)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-edit-diff-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    // The files the session edited are not on disk, and the folder is no repository.
    relocate(projectsDir, 'C:\\repo', repo);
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
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // Every edit row offers it: the Edit, the MultiEdit, both Writes, the Edit of a large file and the old-style one.
    const ids = [...panel.webview.html.matchAll(/<button class="tool-open-diff" data-cmd="openEditDiff" data-arg="([^"]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids, [
      'toolu_01PatchEditFixture000001',
      'toolu_01PatchMultiEditFixture01',
      'toolu_01PatchWriteCreateFixture1',
      'toolu_01PatchWriteUpdateFixture1',
      'toolu_01PatchEditLargeFixture01',
      'toolu_01PatchEditOldStyleFixture',
    ]);
    const provider = state.contentProviders['sessionsai-edit'];
    const open = async (id) => {
      await panel.onMessage({ command: 'openEditDiff', arg: id });
      await waitFor(() => diffs.length > 0, `the diff of ${id} to open`);
      const d = diffs.pop();
      return { ...d, before: await provider.provideTextDocumentContent(d.left), after: await provider.provideTextDocumentContent(d.right) };
    };
    // With the file before: the whole file before the call against the whole file after it.
    const edit = await open('toolu_01PatchEditFixture000001');
    assert.equal(edit.title, 'app.ts, edit 1 of 2');
    assert.equal(edit.left.scheme, 'sessionsai-edit');
    assert.equal(edit.right.scheme, 'sessionsai-edit');
    // Both sides keep the file's path, so its name and language.
    const appPath = `/${path.join(repo, 'app.ts').replace(/\\/g, '/').replace(/^\/+/, '')}`;
    assert.equal(edit.left.path, appPath);
    assert.equal(edit.right.path, appPath);
    assert.notEqual(edit.left.query, edit.right.query);
    assert.match(edit.before, /^const a = 1;\nconst b = 2;\n[\s\S]*ONLY-IN-THE-FILE-BEFORE/);
    assert.equal(edit.after, edit.before.replace('const b = 2;', 'const b = 20;'));
    // A text diff beside the transcript whatever the file type's editor association (SA-172), and no layout: inline or
    // side by side stays the user's diffEditor.renderSideBySide.
    assert.deepEqual(edit.options, { preview: true, viewColumn: -2, override: true });
    assert.equal((await open('toolu_01PatchMultiEditFixture01')).title, 'app.ts, edit 2 of 2');
    const created = await open('toolu_01PatchWriteCreateFixture1');
    assert.equal(created.title, 'notes.md, edit 1 of 1');
    assert.deepEqual([created.before, created.after], ['', '# Notes\n\nA first draft.\n']);
    // Without it: the old text against the new text alone, and the title says so.
    const large = await open('toolu_01PatchEditLargeFixture01');
    assert.equal(large.title, 'large.ts, edit 1 of 1, changed text only');
    assert.deepEqual([large.before, large.after], ['const limit = 5;', 'const limit = 50;']);
    // An id the page did not draw opens nothing.
    await panel.onMessage({ command: 'openEditDiff', arg: 'toolu_not_drawn' });
    assert.equal(diffs.length, 0);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Show this session's edits opens a file's whole change in the text diff editor, or says why it cannot (SA-169)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-whole-change-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-3333-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    // The files the session changed are not on disk, and the folder is no repository.
    relocate(projectsDir, 'C:\\repo', repo);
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
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => /data-cmd="showEdits"/.test(panel.webview.html), "the changed files with Show this session's edits");
    // Offered where the log has the file before the first change or the edits' text, so for the files a Write created
    // or overwrote too. Both actions' tooltips say where they read from and up to when.
    const offered = [...panel.webview.html.matchAll(/data-cmd="showEdits" data-arg="([^"]+)"/g)].map((m) => path.basename(m[1]));
    assert.deepEqual(offered, ['app.ts', 'notes.md', 'config.json', 'large.ts', 'old.txt']);
    assert.match(panel.webview.html, /data-cmd="compareFile"[^>]*title="Compare with before the session: [^"]*from git, so changes made since show too"/);
    assert.match(panel.webview.html, /data-cmd="showEdits"[^>]*title="Show this session's edits: [^"]*from the session's log, so changes made since do not show"/);
    const provider = state.contentProviders['sessionsai-edit'];
    const show = async (name) => {
      await panel.onMessage({ command: 'showEdits', arg: path.join(repo, name) });
    };
    const open = async (name) => {
      await show(name);
      await waitFor(() => diffs.length > 0, `the whole change of ${name} to open`);
      const d = diffs.pop();
      return { ...d, before: await provider.provideTextDocumentContent(d.left), after: await provider.provideTextDocumentContent(d.right) };
    };
    // A file the session edited twice: the file before the first edit against the file after the second.
    const app = await open('app.ts');
    assert.equal(app.title, 'app.ts (before the session) ↔ after its 2 changes');
    const appPath = `/${path.join(repo, 'app.ts').replace(/\\/g, '/').replace(/^\/+/, '')}`;
    assert.deepEqual([app.left.scheme, app.left.path, app.right.scheme, app.right.path], ['sessionsai-edit', appPath, 'sessionsai-edit', appPath]);
    assert.match(app.before, /^const a = 1;\nconst b = 2;\n[\s\S]*const d = 4;/);
    assert.equal(app.after, app.before.replace('const b = 2;', 'const b = 20;').replace('const d = 4;', 'const d = 40;').replace('const f = 6;', 'const f = 60;'));
    // A text diff beside the transcript whatever the file type's editor association (SA-172).
    assert.deepEqual(app.options, { preview: true, viewColumn: -2, override: true });
    // Compare with before the session on a file outside any git repository falls back to the same whole-change diff (SA-221).
    await panel.onMessage({ command: 'compareFile', arg: path.join(repo, 'app.ts') });
    await waitFor(() => diffs.length > 0, 'the fallback whole change of app.ts to open');
    const compared = diffs.pop();
    assert.equal(compared.title, app.title);
    assert.deepEqual([compared.left.scheme, compared.left.path, compared.right.scheme, compared.right.path], [app.left.scheme, app.left.path, app.right.scheme, app.right.path]);
    assert.equal(await provider.provideTextDocumentContent(compared.left), app.before);
    assert.equal(await provider.provideTextDocumentContent(compared.right), app.after);
    assert.deepEqual(compared.options, app.options);
    // A file it created: empty before.
    const notes = await open('notes.md');
    assert.equal(notes.title, 'notes.md (new in the session) ↔ after its change');
    assert.deepEqual([notes.before, notes.after], ['', '# Notes\n\nA first draft.\n']);
    // No file before the first edit: the edits as a diff-text document, which says why. It is served read-only from
    // memory, not opened untitled, so its tab closes without asking to save (SA-197), under the file's path with
    // ".diff" added, which titles the tab and gives it the diff language.
    const before = (state.opened ?? []).length;
    await show('large.ts');
    await waitFor(() => (state.opened ?? []).length > before, 'the edits as a diff-text document');
    const doc = state.opened.at(-1);
    assert.equal(doc.content, undefined, 'opened untitled');
    const largePath = `/${path.join(repo, 'large.ts').replace(/\\/g, '/').replace(/^\/+/, '')} (this session's edits).diff`;
    assert.deepEqual([doc.scheme, doc.path], ['sessionsai-edit', largePath]);
    const content = await provider.provideTextDocumentContent(doc);
    assert.match(content, /^--- .*large\.ts \(before the session's edits\)\n\+\+\+ .*\n# This log does not record the file before the edits, /);
    assert.match(content, /-const limit = 5;\n\+const limit = 50;/);
    // Opened again with the same edits: the same URI, so VS Code shows the open document rather than a second one.
    await show('large.ts');
    await waitFor(() => state.opened.length > before + 1, 'the edits document to open again');
    assert.equal(state.opened.at(-1).toString(), doc.toString());
    assert.equal(diffs.length, 0);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Open diff and Show this session's edits open beside the transcript's group even while another group is the active one (SA-268)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-beside-transcript-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-5555-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', repo);
    // The group VS Code has as active, which a test sets: the transcript's, or the last diff's while VS Code has not yet
    // seen the click in the transcript.
    const active = { viewColumn: 1 };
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
      tabGroups: { all: [], activeTabGroup: active, close: async () => true, onDidChangeTabs: () => ({ dispose() {} }) },
    };
    await activateWithSidebar(state);
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ title, column: options.viewColumn });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => /data-cmd="showEdits"/.test(panel.webview.html), "the changed files with Show this session's edits");
    const open = async (message) => {
      await panel.onMessage(message);
      await waitFor(() => diffs.length > 0, `the diff for ${JSON.stringify(message)} to open`);
      return diffs.pop().column;
    };
    const editDiff = { command: 'openEditDiff', arg: 'toolu_01PatchEditFixture000001' };
    const wholeChange = { command: 'showEdits', arg: path.join(repo, 'app.ts') };
    // The transcript in the first column, and its group the active one: Beside, as before.
    panel.viewColumn = 1;
    assert.equal(await open(editDiff), -2);
    assert.equal(await open(wholeChange), -2);
    // The diff's group still the active one: the column after the transcript's, where that diff is, not beside it.
    active.viewColumn = 2;
    assert.equal(await open(editDiff), 2);
    assert.equal(await open(wholeChange), 2);
    // The transcript in the second column, with a group before it: still the column after its own.
    panel.viewColumn = 2;
    active.viewColumn = 3;
    assert.equal(await open(editDiff), 3);
    active.viewColumn = 1;
    assert.equal(await open(wholeChange), 3);
    // A panel VS Code reports no column for (not shown): Beside.
    panel.viewColumn = undefined;
    assert.equal(await open(editDiff), -2);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Review all changes opens every changed file's whole change in the multi-file changes editor, naming the files it cannot show (SA-171)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-review-all-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '7c7c7c7c-4444-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', repo);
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
    const opened = [];
    const diffs = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    state.commands['vscode.diff'] = async (left, right, title) => diffs.push({ left, right, title });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // The action is in the Files changed heading, before its count.
    await waitFor(() => /data-cmd="reviewChanges"/.test(panel.webview.html), 'the Files changed heading with Review all changes');
    assert.match(panel.webview.html, /<details class="side-section" data-section="changed" open>\s*<summary>[^]*?<span>Files changed<\/span><button class="icon-btn side-head-action" data-cmd="reviewChanges" title="Review all changes: [^"]*"[^>]*>[^]*?<span class="side-count">5<\/span><\/summary>/);
    // The heading's own icon is not the button's, so the button does not read as the same glyph repeated.
    const heading = panel.webview.html.match(/data-section="changed" open>\s*<summary>([^]*?)<\/summary>/)[1];
    assert.deepEqual([...heading.matchAll(/codicon-([\w-]+)/g)].map((m) => m[1]), ['diff', 'diff-multiple']);
    const provider = state.contentProviders['sessionsai-edit'];
    const read = async (u) => (u ? provider.provideTextDocumentContent(u) : undefined);
    await panel.onMessage({ command: 'reviewChanges' });
    await waitFor(() => opened.length === 1, 'the changes editor to open');
    // Titled by the session, one entry per file whose log has the file before the session, in Files changed's order.
    assert.ok(panel.title);
    assert.equal(opened[0].title, `Changes in ${panel.title}`);
    const names = opened[0].resources.map(([file]) => path.basename(file.fsPath));
    assert.deepEqual(names, ['app.ts', 'notes.md', 'config.json']);
    // Each entry opens the file on disk, and its sides are the whole-change diff's own, from the same provider.
    const [app, notes, config] = opened[0].resources;
    assert.equal(app[0].fsPath, path.join(repo, 'app.ts'));
    assert.deepEqual([app[1].scheme, app[2].scheme], ['sessionsai-edit', 'sessionsai-edit']);
    const appBefore = await read(app[1]);
    assert.match(appBefore, /^const a = 1;\nconst b = 2;\n[\s\S]*const d = 4;/);
    assert.equal(await read(app[2]), appBefore.replace('const b = 2;', 'const b = 20;').replace('const d = 4;', 'const d = 40;').replace('const f = 6;', 'const f = 60;'));
    // A file the session created has no left side, so the editor marks it added.
    assert.equal(notes[1], undefined);
    assert.equal(await read(notes[2]), '# Notes\n\nA first draft.\n');
    assert.equal(await read(config[1]), '{\n  "name": "demo",\n  "debug": false\n}\n');
    // The files it cannot show are named once it is open, not dropped.
    await waitFor(() => state.infos.some((m) => /could not be shown/.test(m)), 'the message naming the files left out');
    assert.deepEqual(
      state.infos.filter((m) => /could not be shown/.test(m)),
      ["2 files could not be shown: large.ts, old.txt. The log does not record the whole file before the session's edits, or between two of them; Show this session's edits on each lists its edits."],
    );
    // The same URIs Show this session's edits opens for one file.
    await panel.onMessage({ command: 'showEdits', arg: path.join(repo, 'app.ts') });
    await waitFor(() => diffs.length === 1, "app.ts's whole change to open");
    assert.deepEqual([diffs[0].left.toString(), diffs[0].right.toString()], [app[1].toString(), app[2].toString()]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Review all changes of two sessions in a row keeps both reviews' sides, the last 3 reviews', until their tab closes (SA-171)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-review-twice-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const IDS = ['7c7c7c7c-5555-4333-8444-955566667771', '7c7c7c7c-5555-4333-8444-955566667772', '7c7c7c7c-5555-4333-8444-955566667773', '7c7c7c7c-5555-4333-8444-955566667774'];
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    for (const id of IDS) {
      fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'edit-patches.jsonl'), path.join(projectsDir, 'C--repo', `${id}.jsonl`));
    }
    relocate(projectsDir, 'C:\\repo', repo);
    const state = {
      projectsDir,
      // A tab per session.
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none'), reuseTranscriptTab: false },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    await activateWithSidebar(state);
    const opened = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    for (const id of IDS) {
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    }
    const panels = state.panels.slice(0, IDS.length);
    assert.equal(new Set(panels).size, IDS.length);
    for (const panel of panels) {
      await waitFor(() => /data-cmd="reviewChanges"/.test(panel.webview.html), 'each tab with Review all changes');
    }
    const provider = state.contentProviders['sessionsai-edit'];
    const GONE = "This edit's text is not loaded any more. Open its diff again from the transcript.";
    // Each review's app.ts after side: the same text, under a URI of that session's own log.
    const appAfter = (review) => review.resources.find(([file]) => path.basename(file.fsPath) === 'app.ts')[2];
    const review = async (panel) => {
      const before = opened.length;
      await panel.onMessage({ command: 'reviewChanges' });
      await waitFor(() => opened.length === before + 1, 'the changes editor to open');
      return opened.at(-1);
    };
    // Two sessions' reviews back to back: the first editor still reads its sides after the second has opened.
    const first = await review(panels[0]);
    const second = await review(panels[1]);
    assert.notEqual(appAfter(first).toString(), appAfter(second).toString());
    const text = await provider.provideTextDocumentContent(appAfter(second));
    assert.match(text, /const b = 20;/);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), text);
    // A tab's reviews are dropped when it closes, and the others' stay.
    await panels[1].dispose();
    assert.equal(await provider.provideTextDocumentContent(appAfter(second)), GONE);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), text);
    // The last 3 reviews are kept: a fourth drops the oldest.
    const third = await review(panels[2]);
    const fourth = await review(panels[3]);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), text);
    const again = await review(panels[2]);
    assert.equal(again.resources.length, third.resources.length);
    assert.equal(await provider.provideTextDocumentContent(appAfter(first)), GONE);
    assert.equal(await provider.provideTextDocumentContent(appAfter(third)), text);
    assert.equal(await provider.provideTextDocumentContent(appAfter(fourth)), text);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a logged call a PreToolUse hook refused renders as declined, not failed (SA-140)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-hook-refused-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5a5a5a5a-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'hook-blocked.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const rows = [...html.matchAll(/<details class="tool([^"]*)">\s*<summary>[\s\S]*?<span class="tool-name">([^<]*)<\/span>[\s\S]*?<i class="codicon codicon-([\w-]+) status \w+" title="([^"]*)"><\/i>/g)].map((m) => [
      m[2],
      m[1].trim(),
      m[3],
      m[4],
    ]);
    assert.deepEqual(rows, [
      ['Bash', 'declined', 'circle-slash', 'Declined by a hook'],
      ['Glob', 'failed', 'error', 'Failed'],
      ['Glob', '', 'check', 'Succeeded'],
    ]);
    assert.match(html, /3 tool calls <span class="failed-count">· 1 failed<\/span> <span class="declined-count">· 1 declined<\/span>/);
    assert.match(html, /<div class="pane-label">Declined by a hook <span>1 lines<\/span><\/div><pre class="error">PreToolUse:Bash hook error: /);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a logged call the user denied renders as declined, with the note they gave under its row (SA-229)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-user-denied-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '7c7c7c7c-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'user-denied.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const rows = [
      ...html.matchAll(
        /<details class="tool([^"]*)">\s*<summary>[\s\S]*?<span class="tool-name">([^<]*)<\/span>[\s\S]*?<i class="codicon codicon-([\w-]+) status \w+" title="([^"]*)"><\/i>[\s\S]*?<\/details>(?:<div class="tool-declined-note">[\s\S]*?<span>([^<]*)<\/span><\/div>)?/g,
      ),
    ].map((m) => [m[2], m[1].trim(), m[3], m[4], m[5]]);
    assert.deepEqual(rows, [
      ['Bash', 'declined', 'circle-slash', 'Declined', undefined],
      ['Write', 'declined', 'circle-slash', 'Declined', 'You said: Move it to notes/archive instead.'],
      ['Edit', 'declined', 'circle-slash', 'Declined', undefined],
      ['Bash', 'declined', 'circle-slash', 'Declined', 'You said: Keep the old notes, just list them.'],
      ['Read', 'failed', 'error', 'Failed', undefined],
      ['Glob', '', 'check', 'Succeeded', undefined],
    ]);
    assert.match(html, /6 tool calls <span class="failed-count">· 1 failed<\/span> <span class="declined-count">· 4 declined<\/span>/);
    assert.match(html, /<div class="pane-label">Declined <span>1 lines<\/span><\/div><pre class="error">The user declined this tool call\./);
    assert.doesNotMatch(html, /Declined by a hook/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a message from another session that arrived mid-turn renders as a session message from its sender', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-queued-peer-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '0f0f0f0f-2222-4333-8444-955566667777';
  try {
    fs.mkdirSync(path.join(projectsDir, 'C--repo'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'queued-peer-message.jsonl'), path.join(projectsDir, 'C--repo', `${ID}.jsonl`));
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    const { send, last } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const html = state.panels[0].webview.html;
    const peers = [...html.matchAll(/<div class="msg peer">[\s\S]*?<strong>([^<]*)<\/strong><span class="pill">session message<\/span>[\s\S]*?<div class="peer-card">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>/g)];
    assert.equal(peers.length, 2);
    assert.equal(peers[0][1], 'Project Lead — split the parser work');
    assert.match(peers[0][2], /start on the parser scope now/);
    assert.match(peers[1][2], /Hold off on the Copilot reader/);

    send({ type: 'search', query: '"start on the parser scope now"' });
    assert.deepEqual(last('searchResults').ids, [`claude:${ID}`]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a prompt's images: thumbnails with no bytes in the page, each image sent when the page asks for it by id, the placeholder when it cannot be read", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-images-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '0f0f0f0f-2222-4333-8444-955566667777';
  const BAD = '1b1b1b1b-3333-4444-8555-966677778888';
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
  const log = path.join(projectsDir, 'C--work-demo', `${ID}.jsonl`);
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'image-prompt.jsonl'), log);
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'image-unreadable.jsonl'), path.join(projectsDir, 'C--work-demo', `${BAD}.jsonl`));
    relocate(projectsDir, 'C:\\work\\demo', path.join(root, 'demo'));
    // A log with a line torn in the middle of a character before its second image (written after relocate, which
    // would decode and re-encode it): that image is read from its place in the bytes on disk all the same.
    const TORN = '2c2c2c2c-4444-4555-8666-977788889999';
    const tornLines = fs
      .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'image-bom-multibyte.jsonl'), 'utf8')
      .split(JSON.stringify('C:\\work\\demo').slice(1, -1))
      .join(JSON.stringify(path.join(root, 'demo')).slice(1, -1))
      .split('\n');
    fs.writeFileSync(
      path.join(projectsDir, 'C--work-demo', `${TORN}.jsonl`),
      Buffer.concat([Buffer.from(tornLines[0] + '\n{"type":"assistant","text":"'), Buffer.from('🎨').subarray(0, 2), Buffer.from('\n' + tornLines.slice(1).join('\n'))]),
    );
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
    const { posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${TORN}` });
    const tornPanel = state.panels[0];
    assert.deepEqual([...tornPanel.webview.html.matchAll(/data-image="([^"]+)"/g)].map((m) => m[1]), ['0.1', '3.1']);
    const tornN = state.panelPosts.filter((m) => m.type === 'images').length;
    await tornPanel.onMessage({ command: 'loadImages', ids: ['0.1', '3.1'] });
    await waitFor(() => state.panelPosts.filter((m) => m.type === 'images').length > tornN, 'the torn log images reply');
    assert.deepEqual(state.panelPosts.filter((m) => m.type === 'images').pop().images, [
      { id: '0.1', src: `data:image/png;base64,${PNG}` },
      { id: '3.1', src: `data:image/png;base64,${PNG}` },
    ]);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[state.panels.length - 1];
    const html = panel.webview.html;
    // Thumbnails in the order sent, by line and block; the page has none of the bytes.
    assert.deepEqual([...html.matchAll(/<button type="button" class="prompt-image" data-image="([^"]+)"/g)].map((m) => m[1]), ['1.1', '4.0', '4.1', '6.1']);
    assert.ok(!html.includes(PNG), 'no image data in the first render');
    assert.doesNotMatch(html, /data:image\//);
    const users = [...html.matchAll(/<div class="msg user" id="msg-\d+"(?: data-seen="[^"]*")?>[\s\S]*?<div class="bubble">([\s\S]*?)<\/div><\/div>/g)].map((m) => m[1]);
    assert.equal(users.length, 3);
    // The thumbnails take the placeholder's place.
    assert.match(users[0], /Which colour is on the left of this picture\?/);
    assert.doesNotMatch(users[0], /\[image\]/);
    assert.doesNotMatch(users[1], /\[2 images\]/);
    assert.match(users[1], /aria-label="Image 1, open full size"[\s\S]*aria-label="Image 2, open full size"/);
    assert.match(users[2], /And this one, \[Image #4\]\?/);
    // The CSP is as it was: images from the webview's own source and data: URIs.
    assert.match(html, /img-src [^;]* data:;/);

    const images = () => state.panelPosts.filter((m) => m.type === 'images');
    const ask = async (ids) => {
      const before = images().length;
      await panel.onMessage({ command: 'loadImages', ids });
      await waitFor(() => images().length > before, 'the images reply');
      return images().pop().images;
    };
    // Only ids the page was drawn with are read; anything else, a path among them, gets no image.
    assert.deepEqual(await ask(['1.1', '4.1', '1.1', '9.9', '../../secret.png', 7]), [
      { id: '1.1', src: `data:image/png;base64,${PNG}` },
      { id: '4.1', src: `data:image/png;base64,${PNG}` },
      { id: '9.9' },
      { id: '../../secret.png' },
    ]);
    const before = images().length;
    await panel.onMessage({ command: 'loadImages', ids: 'all' });
    await panel.onMessage({ command: 'loadImages' });
    assert.equal(images().length, before, 'nothing to answer');

    // The log rewritten under the page: the record on that line is another one now, so no image for it.
    const text = fs.readFileSync(log, 'utf8');
    fs.writeFileSync(log, text.replace('a1000000-0000-4000-8000-000000000011', 'a1000000-0000-4000-8000-0000000000ff'));
    assert.deepEqual(await ask(['4.0', '6.1']), [{ id: '4.0' }, { id: '6.1', src: `data:image/png;base64,${PNG}` }]);
    // Rewritten with a line more at the top: every image's bytes moved, so none is read at the old place.
    fs.writeFileSync(log, '{"type":"summary","summary":"Rewritten"}\n' + text);
    assert.deepEqual(await ask(['1.1', '6.1']), [{ id: '1.1' }, { id: '6.1' }]);
    fs.writeFileSync(log, text);
    assert.deepEqual(await ask(['6.1']), [{ id: '6.1', src: `data:image/png;base64,${PNG}` }]);

    // A prompt with an image arrives while the tab is open: the update draws its thumbnail, and it can be asked for.
    const next = JSON.parse(text.trimEnd().split('\n')[6]);
    next.uuid = 'a1000000-0000-4000-8000-000000000020';
    next.parentUuid = 'a1000000-0000-4000-8000-000000000014';
    next.timestamp = '2026-11-29T10:05:00.000Z';
    next.message.content = [{ type: 'text', text: 'One more' }, { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'R0lGODlhAQABAAAAACw=' } }];
    fs.appendFileSync(log, JSON.stringify(next) + '\n');
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const states = posted.filter((m) => m.type === 'state').length;
    sessionWatcher.change.forEach((f) => f());
    await waitFor(() => posted.filter((m) => m.type === 'state').length > states, 'the model to reload', 5000);
    await waitFor(() => state.panelPosts.some((m) => m.type === 'update'), 'the tab to post an update');
    const update = state.panelPosts.find((m) => m.type === 'update');
    const added = update.patch.blocks.map((b) => b.html).join('');
    assert.match(added, /data-image="8\.1"/);
    assert.ok(!added.includes('R0lGODlh'), 'no image data in the update either');
    assert.deepEqual(await ask(['8.1']), [{ id: '8.1', src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=' }]);

    // A session whose images cannot all be drawn: a bitmap and an image by URL are the placeholder from the start; data
    // that is not base64 is a thumbnail the extension then has no image for, which the page turns into the placeholder.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${BAD}` });
    const badPanel = state.panels[state.panels.length - 1];
    const badHtml = badPanel.webview.html;
    assert.deepEqual([...badHtml.matchAll(/data-image="([^"]+)"/g)].map((m) => m[1]), ['0.3', '2.0', '5.1']);
    assert.equal([...badHtml.matchAll(/<span class="prompt-image-missing">\[image\]<\/span>/g)].length, 3, 'the bitmap, the URL and the block with no source');
    const badAsk = async (ids) => {
      const n = images().length;
      await badPanel.onMessage({ command: 'loadImages', ids });
      await waitFor(() => images().length > n, 'the images reply');
      return images().pop().images;
    };
    assert.deepEqual(await badAsk(['2.0', '0.1', '4.1']), [{ id: '2.0' }, { id: '0.1' }, { id: '4.1' }]);
    // An id from the other tab is not one this tab drew.
    assert.deepEqual(await badAsk(['1.1']), [{ id: '1.1' }]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a Copilot CLI prompt's images (SA-341): thumbnails from the log's assets, or from the attachment's file, the placeholder when neither is there", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-copilot-images-'));
  const copilotDir = path.join(root, 'copilot');
  const ID = '5c1e7d20-8a4b-4f36-9e12-3b7d0c6a9f51';
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
  try {
    const shots = path.join(root, 'shots');
    fs.mkdirSync(shots);
    const dir = path.join(copilotDir, 'session-state', ID);
    fs.mkdirSync(dir, { recursive: true });
    const src = path.join(__dirname, 'fixtures', 'copilot-cli-images');
    fs.writeFileSync(path.join(dir, 'events.jsonl'), fs.readFileSync(path.join(src, 'events.jsonl'), 'utf8').split('/work/garden/shots').join(JSON.stringify(shots).slice(1, -1)));
    fs.copyFileSync(path.join(src, 'workspace.yaml'), path.join(dir, 'workspace.yaml'));
    fs.writeFileSync(path.join(shots, 'leaf.png'), Buffer.from(PNG, 'base64'));
    const state = { projectsDir: path.join(root, 'claude'), config: { copilotDir, vscodeUserDir: path.join(root, 'none') }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `copilot-cli:${ID}` });
    const panel = state.panels[state.panels.length - 1];
    const html = panel.webview.html;
    // Thumbnails by prompt line and attachment index; the page has none of the bytes, and the CSP is as it was.
    assert.deepEqual([...html.matchAll(/<button type="button" class="prompt-image" data-image="([^"]+)"/g)].map((m) => m[1]), ['2.0', '4.0', '4.5', '4.7', '6.0', '8.0', '8.1', '11.0']);
    assert.ok(!html.includes(PNG), 'no image data in the first render');
    assert.match(html, /img-src [^;]* data:;/);
    const bubbles = [...html.matchAll(/<div class="msg user" id="msg-\d+"(?: data-seen="[^"]*")?>[\s\S]*?<div class="bubble">([\s\S]*?)<\/div><\/div><\/div>/g)].map((m) => m[1]);
    // Not the subagent's task, which is on its card (SA-343), nor the message from another agent, which is its own row
    // with its thumbnail (SA-386).
    assert.equal(bubbles.length, 4);
    assert.match(bubbles[1], /Compare @shots\/leaf\.png/);
    assert.match(html, /<div class="msg peer">[\s\S]*?<strong>Another agent<\/strong><span class="pill">agent message<\/span>[\s\S]*?Look at \[image 1\] here[\s\S]*?data-image="11\.0"/);
    assert.ok(bubbles.every((b) => !/\[(image|\d+ images)\]/.test(b)), "the thumbnails take the placeholder text's place");
    const images = () => state.panelPosts.filter((m) => m.type === 'images');
    const ask = async (ids) => {
      const before = images().length;
      await panel.onMessage({ command: 'loadImages', ids });
      await waitFor(() => images().length > before, 'the images reply');
      return images().pop().images;
    };
    const uri = `data:image/png;base64,${PNG}`;
    // From the asset, from the file, none for a missing file or one the page was not drawn with.
    assert.deepEqual(await ask(['2.0', '4.0', '4.5', '6.0', '8.0', '8.1', '1.0', path.join(shots, 'leaf.png')]), [
      { id: '2.0', src: uri },
      { id: '4.0', src: uri },
      { id: '4.5' },
      { id: '6.0', src: uri },
      { id: '8.0', src: uri },
      { id: '8.1' },
      { id: '1.0' },
      { id: path.join(shots, 'leaf.png') },
    ]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an open transcript follows its log as it grows, redrawing only what changed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-live-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '1a1a1a1a-1111-4222-8333-944455556666';
  const log = path.join(projectsDir, 'C--repo', `${ID}.jsonl`);
  try {
    // The session so far: a prompt, a Read with its result, and an Edit still waiting for its result.
    const lines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'live-session.jsonl'), 'utf8').trimEnd().split('\n');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, lines.slice(0, 5).join('\n') + '\n');
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
    const repo = JSON.stringify(path.join(root, 'repo')).slice(1, -1);
    const rest = lines.slice(5).map((l) => l.split('C:\\\\repo').join(repo));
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
    const { posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    const page = panel.webview.html;
    // The page's blocks as drawn: one per entry, a prompt and the reply so far.
    const conversation = /<main class="conversation">\n([\s\S]*)\n<\/main>/.exec(page)[1];
    const pageBlocks = conversation.split(/\n?<div class="block" data-block="\d+">/).slice(1).map((b) => b.replace(/<\/div>$/, ''));
    const shown = pageBlocks.length;
    assert.equal(shown, 2);
    assert.match(page, /codicon-circle-large-outline status pending/, 'the Edit has no result yet');

    // The session watcher fires; the model re-reads the logs, and each open tab looks at its own.
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const reload = async () => {
      const before = posted.filter((m) => m.type === 'state').length;
      sessionWatcher.change.forEach((f) => f());
      await waitFor(() => posted.filter((m) => m.type === 'state').length > before, 'the model to reload', 5000);
    };
    const updates = () => state.panelPosts.filter((m) => m.type === 'update');

    // Nothing changed on disk: the tab is left alone.
    await reload();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(updates().length, 0, 'a log that did not change is not redrawn');

    // The Edit's result, the reply, the turn's end, a second prompt and its answer arrive.
    fs.appendFileSync(log, rest.join('\n') + '\n');
    await reload();
    await waitFor(() => updates().length === 1, 'the tab to post an update');
    assert.equal(panel.webview.html, page, 'the page is patched in place, not rebuilt');
    const { patch, heroStats, side, composer, title } = updates()[0];
    assert.ok(patch.length > shown, `new entries: ${patch.length} after ${shown}`);
    assert.equal(patch.added, patch.length - shown);
    const indexes = patch.blocks.map((b) => b.index);
    assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b), 'in order');
    for (const b of patch.blocks.filter((x) => x.index < shown)) {
      assert.notEqual(b.html, pageBlocks[b.index], `block ${b.index} is only resent because it changed`);
    }
    // An earlier entry changed: the Edit's result landed on the tool call already on the page, and the reply that
    // followed it joined the same entry.
    const edit = patch.blocks.find((b) => b.index < shown && /tool-name">Edit</.test(b.html));
    assert.ok(edit, 'the Edit block is resent');
    assert.match(edit.html, /codicon-check status ok/);
    assert.match(edit.html, /<strong>loadConfig<\/strong>/);
    const added = patch.blocks.filter((b) => b.index >= shown).map((b) => b.html).join('');
    assert.match(added, /Now run the tests/);
    assert.match(added, /All 12 tests pass\./);
    // The rest of the page follows too: usage, side panel, the message box's view of the context.
    assert.match(heroStats, /class="stats"/);
    assert.match(side, /data-section="prompts"/);
    assert.equal(typeof composer.contextTokens, 'number');
    assert.equal(title, /<h1>(.*?)<\/h1>/.exec(page)[1]);

    // And once it is up to date, another reload sends nothing.
    await reload();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(updates().length, 1);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent run's tab follows the run's own log", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-live-run-'));
  const projectsDir = path.join(root, 'claude');
  const ID = '5e1f0c2a-1111-4222-8333-944455556666';
  const AGENT = 'a1111111111111111';
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), projectsDir, { recursive: true });
    relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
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
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await panel.onMessage({ command: 'openSubagent', arg: AGENT });
    const page = panel.webview.html;
    const runLog = path.join(projectsDir, 'C--repo', ID, 'subagents', `agent-${AGENT}.jsonl`);
    const watcher = state.watchers.find((w) => w.pattern.pattern === path.basename(runLog) && !w.disposed);
    assert.ok(watcher, "the tab watches the run's log");
    assert.equal(watcher.pattern.base.fsPath, path.dirname(runLog));

    const updates = () => state.panelPosts.filter((m) => m.type === 'update');
    fs.appendFileSync(
      runLog,
      JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        agentId: AGENT,
        sessionId: ID,
        parentUuid: 'r1u4',
        message: { role: 'assistant', id: 'msg_live_r9', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Release 1.2.0 handed over to the main session.' }] },
        uuid: 'r1a9',
        timestamp: '2026-11-20T10:02:00.000Z',
      }) + '\n',
    );
    watcher.change.forEach((f) => f());
    await waitFor(() => updates().length === 1, "the run's tab to post an update");
    assert.equal(panel.webview.html, page);
    const { patch, composer } = updates()[0];
    // The reply joins the agent's last entry, after its tool call: that one block is redrawn.
    assert.equal(patch.blocks.length, 1);
    assert.equal(patch.blocks[0].index, patch.length - 1);
    assert.match(patch.blocks[0].html, /Release 1\.2\.0 handed over to the main session\./);
    assert.equal(composer, undefined, 'a run has no message box');

    // Going back to the session stops watching the run.
    await panel.onMessage({ command: 'openParent' });
    assert.ok(watcher.disposed);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Compare with before the session opens a text diff, whatever editor the file type is associated with (SA-172)', async () => {
  // The temp folder as the OS gives it: on a Windows runner that is a short (8.3) name, which git's --show-toplevel
  // spells out in full, so this also covers a session whose path is spelled differently from git's (SA-174).
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-compare-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const notes = path.join(repo, 'docs', 'notes.md');
  const ID = '3c3c3c3c-1111-4222-8333-944455556666';
  try {
    // A repository whose one commit is from two days ago, and a session an hour ago that edited docs/notes.md.
    fs.mkdirSync(path.dirname(notes), { recursive: true });
    fs.writeFileSync(notes, '# Notes\n\nhelo world\n');
    const dayBefore = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
    const gitEnv = { ...process.env, GIT_AUTHOR_DATE: dayBefore, GIT_COMMITTER_DATE: dayBefore };
    const run = (...args) => require('child_process').execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: gitEnv, stdio: 'pipe' });
    run('init', '-q');
    run('add', '.');
    run('commit', '-q', '-m', 'Add notes');
    fs.writeFileSync(notes, '# Notes\n\nhello world\n');
    const at = new Date(Date.now() - 3600_000).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), ID, [
      { type: 'user', message: { content: 'Fix the typo in the notes' }, cwd: repo, uuid: 'c-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_c1', name: 'Edit', input: { file_path: notes, old_string: 'helo world', new_string: 'hello world' } }] }, cwd: repo, uuid: 'c-2', timestamp: at },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_c1', content: 'The file has been updated.' }] }, cwd: repo, uuid: 'c-3', timestamp: at },
    ]);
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
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => /data-cmd="compareFile"/.test(panel.webview.html), 'the changed file with its Compare action');
    await panel.onMessage({ command: 'compareFile', arg: notes });
    await waitFor(() => diffs.length === 1, 'the compare diff to open');
    const [d] = diffs;
    assert.match(d.title, /^notes\.md \(at [0-9a-f]{7}, before the session\) ↔ now$/);
    // The left side keeps the file's name, so the diff has the file's language; the right side is the file itself.
    assert.equal(d.left.scheme, 'sessionsai-git');
    assert.equal(d.left.path, '/docs/notes.md');
    assert.equal(d.right.fsPath, notes);
    assert.equal((await state.contentProviders['sessionsai-git'].provideTextDocumentContent(d.left)).replace(/\r\n/g, '\n'), '# Notes\n\nhelo world\n');
    // The default text editor, not the markdown preview an association could name, and no layout: inline or side by
    // side stays the user's diffEditor.renderSideBySide.
    assert.deepEqual(d.options, { override: true });
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Compare with before the session finds the file when the session's path reaches its repository through a junction or symlink (SA-174)", async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-compare-link-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repository-with-a-long-name');
  // The session reached the repository through a link, so its paths are spelled differently from the top level git
  // prints, which is the link's target. A short (8.3) name or a subst drive differs from git's in the same way.
  const link = path.join(root, 'via-link');
  const notes = path.join(link, 'docs', 'notes.md');
  const gone = path.join(link, 'old', 'gone.md');
  const ID = '3c3c3c3c-1111-4222-8333-944455557777';
  try {
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'old'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs', 'notes.md'), '# Notes\n\nhelo world\n');
    fs.writeFileSync(path.join(repo, 'old', 'gone.md'), 'old text\n');
    const dayBefore = new Date(Date.now() - 2 * 24 * 3600_000).toISOString();
    const gitEnv = { ...process.env, GIT_AUTHOR_DATE: dayBefore, GIT_COMMITTER_DATE: dayBefore };
    const run = (...args) => require('child_process').execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, env: gitEnv, stdio: 'pipe' });
    run('init', '-q');
    run('add', '.');
    run('commit', '-q', '-m', 'Add notes');
    // A junction needs no admin rights on Windows; elsewhere the type is ignored and this is a symlink.
    fs.symlinkSync(repo, link, 'junction');
    fs.writeFileSync(notes, '# Notes\n\nhello world\n');
    // The second file's folder is gone since, so the repository is found from a folder above it.
    fs.rmSync(path.join(repo, 'old'), { recursive: true, force: true });
    const at = new Date(Date.now() - 3600_000).toISOString();
    writeSession(path.join(projectsDir, 'C--via-link'), ID, [
      { type: 'user', message: { content: 'Fix the typo in the notes' }, cwd: link, uuid: 'l-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [
        { type: 'tool_use', id: 'toolu_l1', name: 'Edit', input: { file_path: notes, old_string: 'helo world', new_string: 'hello world' } },
        { type: 'tool_use', id: 'toolu_l2', name: 'Write', input: { file_path: gone, content: 'new text\n' } },
      ] }, cwd: link, uuid: 'l-2', timestamp: at },
      { type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'toolu_l1', content: 'The file has been updated.' },
        { type: 'tool_result', tool_use_id: 'toolu_l2', content: 'The file has been written.' },
      ] }, cwd: link, uuid: 'l-3', timestamp: at },
    ]);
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
    const diffs = [];
    state.commands['vscode.diff'] = async (left, right, title, options) => diffs.push({ left, right, title, options });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => (panel.webview.html.match(/data-cmd="compareFile"/g) || []).length >= 2, 'both changed files with their Compare actions');
    const provide = (uri) => state.contentProviders['sessionsai-git'].provideTextDocumentContent(uri);

    await panel.onMessage({ command: 'compareFile', arg: notes });
    await waitFor(() => diffs.length === 1, 'the compare diff to open');
    assert.match(diffs[0].title, /^notes\.md \(at [0-9a-f]{7}, before the session\) ↔ now$/);
    assert.equal(diffs[0].left.path, '/docs/notes.md');
    assert.equal((await provide(diffs[0].left)).replace(/\r\n/g, '\n'), '# Notes\n\nhelo world\n');
    // The right side keeps the session's own spelling.
    assert.equal(diffs[0].right.fsPath, notes);

    await panel.onMessage({ command: 'compareFile', arg: gone });
    await waitFor(() => diffs.length === 2, 'the compare diff of the file whose folder is gone');
    assert.match(diffs[1].title, /^gone\.md \(at [0-9a-f]{7}, before the session\) ↔ deleted$/);
    assert.equal(diffs[1].left.path, '/old/gone.md');
    assert.equal((await provide(diffs[1].left)).replace(/\r\n/g, '\n'), 'old text\n');
    assert.equal(await provide(diffs[1].right), '');
    assert.deepEqual(state.errors, []);
  } finally {
    // Remove the link itself first, so the cleanup never walks through it.
    try {
      fs.unlinkSync(link);
    } catch {
      fs.rmSync(link, { force: true });
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("A session's commit opens in the multi-file changes editor, its message from the row's action (SA-170)", async () => {
  // The long form of the temp folder: --show-toplevel spells out a short (8.3) name, and this test compares the paths
  // it is given with its own.
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-commit-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const plain = path.join(root, 'plain');
  const ID = '4d4d4d4d-1111-4222-8333-944455556666';
  const PLAIN_ID = '4e4e4e4e-1111-4222-8333-944455556666';
  try {
    // A root commit; one that changes, adds, deletes and renames a file; and a merge of a side branch.
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(plain, { recursive: true });
    const run = (...args) =>
      require('child_process')
        .execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' })
        .toString()
        .trim();
    const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }), fs.writeFileSync(path.join(repo, rel), text));
    run('init', '-q');
    write('a.txt', 'one\n');
    write('b.txt', 'gone\n');
    write('old.md', '# Notes\n\nThese lines stay the same through the rename.\nSo git sees it as one.\n');
    run('add', '.');
    run('commit', '-q', '-m', 'Start the notes');
    const first = run('rev-parse', 'HEAD');
    write('a.txt', 'one\ntwo\n');
    write('c.txt', 'new\n');
    fs.rmSync(path.join(repo, 'b.txt'));
    fs.mkdirSync(path.join(repo, 'docs'));
    run('mv', 'old.md', 'docs/notes.md');
    run('add', '-A');
    run('commit', '-q', '-m', 'Change, add, delete and rename');
    const second = run('rev-parse', 'HEAD');
    run('checkout', '-q', '-b', 'side');
    write('side.txt', 'from the side\n');
    run('add', '.');
    run('commit', '-q', '-m', 'Side work');
    run('checkout', '-q', '-');
    write('a.txt', 'one\ntwo\nthree\n');
    run('commit', '-q', '-am', 'Main work');
    run('merge', '-q', '--no-ff', '-m', 'Merge the side work', 'side');
    const merge = run('rev-parse', 'HEAD');
    const at = new Date(Date.now() - 3600_000).toISOString();
    // The session made the second commit; git commit's output names its hash, which puts it in Session details.
    writeSession(path.join(projectsDir, 'C--repo'), ID, [
      { type: 'user', message: { content: 'Commit the notes' }, cwd: repo, uuid: 'g-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_g1', name: 'Bash', input: { command: 'git commit -am "Change, add, delete and rename"' } }] }, cwd: repo, uuid: 'g-2', timestamp: at },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_g1', content: `[main ${second.slice(0, 7)}] Change, add, delete and rename\n 4 files changed` }] }, cwd: repo, uuid: 'g-3', timestamp: at },
    ]);
    writeSession(path.join(projectsDir, 'C--plain'), PLAIN_ID, [{ type: 'user', message: { content: 'No repository here' }, cwd: plain, uuid: 'p-1', timestamp: at }]);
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
    const opened = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    // The Commits row opens the changes; its hover action shows the message.
    await waitFor(() => /data-cmd="showCommitMessage"/.test(panel.webview.html), 'the commit row with its message action');
    assert.match(panel.webview.html, new RegExp(`<li class="has-actions"><button class="side-row" data-cmd="showCommit" data-arg="${second.slice(0, 7)}"`));
    const read = async (u) => (u ? (await state.contentProviders['sessionsai-git'].provideTextDocumentContent(u)).replace(/\r\n/g, '\n') : undefined);
    // Each entry as [the file it opens, left text, right text], by the path the entry is listed under.
    const entries = async (resources) =>
      Object.fromEntries(
        await Promise.all(resources.map(async ([file, left, right]) => [path.relative(repo, file.fsPath).split(path.sep).join('/'), [await read(left), await read(right)]])),
      );

    await panel.onMessage({ command: 'showCommit', arg: second.slice(0, 7) });
    await waitFor(() => opened.length === 1, 'the changes editor to open');
    assert.equal(opened[0].title, `${second.slice(0, 7)} Change, add, delete and rename`);
    assert.deepEqual(await entries(opened[0].resources), {
      'a.txt': ['one\n', 'one\ntwo\n'],
      'b.txt': ['gone\n', undefined], // deleted: no right side
      'c.txt': [undefined, 'new\n'], // added: no left side
      'docs/notes.md': ['# Notes\n\nThese lines stay the same through the rename.\nSo git sees it as one.\n', '# Notes\n\nThese lines stay the same through the rename.\nSo git sees it as one.\n'],
    });
    // Both sides are read from the commit and its parent, by full hash, under the file's own path.
    const renamed = opened[0].resources.find(([file]) => file.fsPath.endsWith('notes.md'));
    assert.equal(renamed[1].scheme, 'sessionsai-git');
    assert.deepEqual(JSON.parse(renamed[1].query).rev, first);
    assert.equal(JSON.parse(renamed[1].query).rel, 'old.md');
    assert.equal(renamed[2].path, '/docs/notes.md');
    assert.equal(JSON.parse(renamed[2].query).rev, second);

    // The root commit compares against nothing; the merge against its first parent, so only the side's file shows.
    await panel.onMessage({ command: 'showCommit', arg: first });
    await waitFor(() => opened.length === 2, 'the root commit to open');
    assert.equal(opened[1].title, `${first.slice(0, 7)} Start the notes`);
    assert.deepEqual(Object.keys(await entries(opened[1].resources)).sort(), ['a.txt', 'b.txt', 'old.md']);
    assert.ok(opened[1].resources.every(([, left]) => left === undefined));
    await panel.onMessage({ command: 'showCommit', arg: merge });
    await waitFor(() => opened.length === 3, 'the merge to open');
    assert.deepEqual(await entries(opened[2].resources), { 'side.txt': [undefined, 'from the side\n'] });
    assert.equal(JSON.parse(opened[2].resources[0][2].query).rev, merge);

    // The row's action shows the message and the stat, with no patch, in a read-only document the extension serves
    // rather than an untitled one, so its tab closes without asking to save (SA-190).
    await panel.onMessage({ command: 'showCommitMessage', arg: second });
    await waitFor(() => state.opened?.length === 1, 'the commit message to open');
    const message = state.opened[0];
    assert.equal(message.scheme, 'sessionsai-git');
    assert.equal(message.path, `/commit ${second.slice(0, 7)}`);
    const shown = await read(message);
    assert.match(shown, /Change, add, delete and rename/);
    assert.match(shown, /4 files changed/);
    assert.doesNotMatch(shown, /^@@/m);
    // Served once from what the click read; read again (the tab restored in a new window), it runs git itself.
    assert.equal(await read(message), shown);

    // An unknown hash, and a folder with no repository, give git's own reason, as before; nothing opens.
    await panel.onMessage({ command: 'showCommit', arg: 'deadbeef' });
    await waitFor(() => state.infos.length === 1, 'the unknown hash message');
    assert.match(state.infos[0], new RegExp(`^Could not show commit deadbeef in ${repo.replace(/[\\.]/g, '\\$&')}: fatal: `));
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${PLAIN_ID}` });
    await state.panels.at(-1).onMessage({ command: 'showCommit', arg: second });
    await waitFor(() => state.infos.length === 2, 'the no-repository message');
    assert.match(state.infos[1], /^Could not show commit [0-9a-f]{40} in .*plain: fatal: not a git repository/);
    assert.equal(opened.length, 3);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('A signed commit still opens in the changes editor with log.showSignature set (SA-170)', async (t) => {
  const { execFileSync, spawnSync } = require('child_process');
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-signed-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const key = path.join(root, 'key');
  const ID = '4f4f4f4f-1111-4222-8333-944455556666';
  // log.showSignature=true from the environment, as a user's git config would set it; the extension's git inherits it.
  const showSignature = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'log.showSignature', GIT_CONFIG_VALUE_0: 'true' };
  const saved = Object.fromEntries(Object.keys(showSignature).map((k) => [k, process.env[k]]));
  try {
    const keygen = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'test', '-f', key], { stdio: 'pipe' });
    if (keygen.error) {
      t.skip('ssh-keygen is not installed');
      return;
    }
    assert.equal(keygen.status, 0, String(keygen.stderr));
    fs.mkdirSync(repo, { recursive: true });
    const run = (...args) =>
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`, ...args], { cwd: repo, stdio: 'pipe' })
        .toString()
        .trim();
    run('init', '-q');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    run('add', '.');
    run('commit', '-q', '--no-gpg-sign', '-m', 'Start');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
    run('commit', '-q', '-S', '-am', 'Signed change');
    const signed = run('rev-parse', 'HEAD');
    // Without --no-show-signature, git puts the signature check ahead of the hash: the output the fix guards against.
    const plain = execFileSync('git', ['show', '-s', '--format=%H', signed], { cwd: repo, stdio: 'pipe', env: { ...process.env, ...showSignature } }).toString();
    assert.notEqual(plain.trim(), signed, 'git printed no signature lines, so this test would prove nothing');
    const at = new Date(Date.now() - 3600_000).toISOString();
    writeSession(path.join(projectsDir, 'C--repo'), ID, [
      { type: 'user', message: { content: 'Commit it' }, cwd: repo, uuid: 's-1', timestamp: at },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_s1', name: 'Bash', input: { command: 'git commit -S -am "Signed change"' } }] }, cwd: repo, uuid: 's-2', timestamp: at },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_s1', content: `[main ${signed.slice(0, 7)}] Signed change\n 1 file changed` }] }, cwd: repo, uuid: 's-3', timestamp: at },
    ]);
    Object.assign(process.env, showSignature);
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
    const opened = [];
    state.commands['vscode.changes'] = async (title, resources) => opened.push({ title, resources });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await panel.onMessage({ command: 'showCommit', arg: signed.slice(0, 7) });
    await waitFor(() => opened.length === 1 || state.infos.length > 0, 'the changes editor to open');
    assert.deepEqual(state.infos, []);
    assert.equal(opened[0].title, `${signed.slice(0, 7)} Signed change`);
    assert.deepEqual(
      opened[0].resources.map(([file, left, right]) => [path.basename(file.fsPath), JSON.parse(left.query).rev, JSON.parse(right.query).rev]),
      [['a.txt', run('rev-parse', 'HEAD~1'), signed]],
    );
    assert.deepEqual(state.errors, []);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a session live in another Claude Code process: shown on its card and transcript, and every action asks first', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-live-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = 'b7000000-1111-4222-8333-944455556666';
  try {
    const dir = path.join(projectsDir, 'C--repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'background-tasks.jsonl'), path.join(dir, `${id}.jsonl`));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    // This test's own process stands in for the terminal's Claude Code: its pid is alive. Started before the launches.
    fs.mkdirSync(registry, { recursive: true });
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-11-20T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'idle' };
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      warnings: [],
    };
    const { vscode, last } = await activateWithSidebar(state);
    // Modal warnings are recorded; state.answer picks the button.
    vscode.window.showWarningMessage = async (message, ...items) => (state.warnings.push(message), (state.buttons = items.slice(1)), state.answer?.(message, items));
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    assert.deepEqual(card().live, { label: 'Live in a terminal · idle', busy: false });

    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const html = state.panels[0].webview.html;
    const notice = /<div class="live-elsewhere" id="live-elsewhere" role="status">([\s\S]*?)<\/ul><\/div>/.exec(html)?.[1] ?? '';
    assert.match(notice, /Live in a terminal · idle/);
    assert.match(notice, /reviewer &quot;Review the pull request&quot;/);
    assert.match(notice, /ext-worker &quot;Build the feature&quot;.*waiting on its own background work/);
    assert.match(notice, /background shell &quot;Run the tests in watch mode&quot;/);
    assert.doesNotMatch(notice, /Draft the notes|Check the release|npm run build|Wait a while/, 'what finished, handed back, failed or was stopped is not listed');

    const named = /^"Start the review, the notes and the tests in the background\." is live in a terminal \(idle\), with 2 subagents and 1 background shell still running: reviewer "Review the pull request"/;
    // Resume (the sidebar's hover button, right-click and Ctrl+Enter, the top bar and the palette all run this command):
    // asks, and nothing starts.
    const session = { sessionKey: `claude:${id}` };
    assert.equal(await state.commands['claudeSessions.resume'](session), false);
    assert.match(state.warnings.pop(), named);
    assert.equal(state.terminals.length, 0);
    // Open in Claude Code Chat asks the same way.
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), false);
    assert.match(state.warnings.pop(), /Opening it in the Claude Code chat as well would put a second Claude Code process/);
    // The message box's Send to the CLI.
    assert.equal(await state.commands['claudeSessions.sendMessage'](session, 'Carry on', 'claude', 'same', false), false);
    assert.match(state.warnings.pop(), /Sending your message to it from here would/);
    assert.equal(state.terminals.length, 0);
    // Chat here refuses unless told to go ahead, and the message stays in the box. The preview tab is the session's own
    // from the press on (SA-619).
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'hello' });
    assert.match(state.warnings.pop(), /Chatting here as well would put a second Claude Code process/);
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['promoted', 'sendFailed']);
    // The first button of each, as a stray key presses it, does nothing either, and the sidebar has the keyboard again
    // when its menu asked (SA-647).
    state.answer = (_m, items) => items[1];
    let keyboards = 0;
    state.commands['claudeSessions.list.focus'] = () => void keyboards++;
    assert.equal(await state.commands['claudeSessions.resume']({ ...session, webview: 'claudeSessions.list' }), false);
    assert.deepEqual(state.buttons, ["Don't Resume", 'Resume Anyway']);
    assert.equal(keyboards, 1);
    assert.equal(await state.commands['claudeSessions.openInClaudeCode'](session), false);
    assert.deepEqual(state.buttons, ["Don't Open", 'Open Anyway']);
    assert.equal(await state.commands['claudeSessions.sendMessage'](session, 'Carry on', 'claude', 'same', false), false);
    assert.deepEqual(state.buttons, ["Don't Send", 'Send Anyway']);
    assert.equal(state.terminals.length, 0);
    state.panelPosts.length = 0;
    await state.panels[0].onMessage({ command: 'chatSend', text: 'hello' });
    assert.deepEqual(state.buttons, ["Don't Chat", 'Chat Anyway']);
    assert.deepEqual(state.panelPosts.map((m) => m.type), ['sendFailed']);
    assert.equal(state.warnings.length, 4);
    state.warnings.length = 0;
    // Going ahead anyway resumes.
    state.answer = (_m, items) => items.find((i) => i === 'Resume Anyway');
    assert.equal(await state.commands['claudeSessions.resume'](session), true);
    assert.equal(state.terminals.length, 1);
    state.answer = undefined;

    // The process exits (cleanly: its file goes): the card and the open transcript stop saying so.
    fs.rmSync(path.join(registry, `${process.pid}.json`));
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    assert.ok(watcher, 'the registry folder is watched');
    watcher.change.forEach((f) => f());
    await waitFor(() => !card().live, 'the card to stop showing the session live');
    await waitFor(() => state.panelPosts.some((m) => m.type === 'liveElsewhere' && m.html === ''), 'the transcript to drop its notice');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Session details: a subagent's row shows its tokens and tool uses, and its current step while it runs, following its own log", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-progress-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '0e0e0e0e-1111-4222-8333-944455556666';
  const AGENT = 'a7777777777777777';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Find where tokens are counted.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_prog_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Find the token counting', prompt: 'Find where the usage tile counts tokens.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:59.000Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    fs.writeFileSync(runLog, runLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_prog_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    fs.writeFileSync(regFile, JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    const { last } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    const first = agentsOf(state.panels[0].webview.html);
    assert.match(first, /class="side-row subagent-row running" data-cmd="openSubagent" data-arg="a7777777777777777"/);
    // The model its log records (with no effort there) as a chip on the title line; then who it is and what it did.
    assert.match(
      first,
      /<span class="side-main">[^<]*<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-4-1" title="Model: claude-opus-4-1 · Effort: not recorded \(its latest request\)">Opus<\/span><span class="side-sub">general-purpose · 2 tool uses · 6\.2k in · 70 out<\/span>/,
    );
    assert.match(first, /<span class="side-step"><i class="codicon codicon-loading codicon-modifier-spin" title="Running"><\/i><span>Bash: npm test<\/span><\/span>/);

    // The run's log grows: only the side panel is sent, with the new step and counts.
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.ok(watcher, "the tab watches the session's subagent logs");
    assert.equal(watcher.pattern.base.fsPath, dir);
    const sides = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string' && !m.patch).map((m) => agentsOf(m.side));
    fs.appendFileSync(runLog, runLines.slice(6, 10).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => sides().some((s) => s.includes('Grep formatTokens')), 'the row to show the new step');
    assert.match(sides().at(-1), /3 tool uses · 9\.5k in · 90 out/);

    // The process exits: the run cannot be running any more, so its step goes and its counts stay.
    fs.rmSync(regFile);
    const regWatcher = state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    regWatcher.change.forEach((f) => f());
    await waitFor(() => !card().live, 'the card to stop showing the session live');
    await waitFor(() => !sides().at(-1).includes('side-step'), 'the step to go once the process has exited');
    assert.match(sides().at(-1), /3 tool uses · 9\.5k in · 90 out/);
    // Live again: the step is back.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    regWatcher.change.forEach((f) => f());
    await waitFor(() => sides().at(-1).includes('Grep formatTokens'), 'the step to come back');

    // It ends its turn: the step goes, the final totals stay.
    fs.appendFileSync(runLog, runLines.slice(10).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => /3 tool uses · 13k in · 105 out/.test(sides().at(-1)), 'the final totals');
    assert.doesNotMatch(sides().at(-1), /side-step|subagent-row running/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a foreground subagent still running shows as running on its card and Agent row, following its own log, until its reply arrives", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-running-card-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '0e0e0e0e-1111-4222-8333-944455556666';
  const AGENT = 'a7777777777777777';
  // A second run that finished with nothing to say: the same record shapes, under its own id.
  const DONE = 'a8888888888888888';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332', isSidechain: false };
    const agentCall = (msgId, callId, description, uuid, timestamp) => ({
      ...common,
      type: 'assistant',
      message: {
        id: msgId,
        role: 'assistant',
        model: 'claude-opus-4-1',
        content: [{ type: 'tool_use', id: callId, name: 'Agent', input: { subagent_type: 'general-purpose', description, prompt: `${description}, please.` } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 3, output_tokens: 5 },
      },
      uuid,
      timestamp,
    });
    const agentResult = (callId, agentId, text, uuid, timestamp) => ({
      ...common,
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            tool_use_id: callId,
            type: 'tool_result',
            content: [...(text ? [{ type: 'text', text }] : []), { type: 'text', text: `agentId: ${agentId} (use SendMessage with to: '${agentId}' to continue this agent)` }],
          },
        ],
      },
      toolUseResult: { status: 'completed', agentId, agentType: 'general-purpose' },
      uuid,
      timestamp,
    });
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Check the prices, then find where tokens are counted.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      agentCall('msg_main_0', 'toolu_done_agent', 'Check the price table', 'm2', '2026-10-05T09:59:51.000Z'),
      agentResult('toolu_done_agent', DONE, '', 'm3', '2026-10-05T09:59:55.000Z'),
      agentCall('msg_main_1', 'toolu_prog_agent', 'Find the token counting', 'm4', '2026-10-05T09:59:59.000Z'),
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    fs.writeFileSync(runLog, runLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_prog_agent' }));
    fs.writeFileSync(path.join(sub, `agent-${DONE}.jsonl`), runLines.slice(0, 7).join('\n').split(AGENT).join(DONE) + '\n');
    fs.writeFileSync(path.join(sub, `agent-${DONE}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Check the price table', toolUseId: 'toolu_done_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    fs.writeFileSync(regFile, JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    const { last, posted } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });

    /** The subagent card with this description in `html`: from its message to the next one. */
    const cardOf = (html, desc) => {
      const at = html.indexOf(`<span class="subagent-desc">${desc}</span>`);
      if (at < 0) {
        return '';
      }
      const start = html.lastIndexOf('<div class="msg subagent', at);
      const end = html.indexOf('<div class="msg ', at);
      return html.slice(start, end < 0 ? undefined : end);
    };
    const RUNNING_ROW = /codicon-loading codicon-modifier-spin status running" title="Running"/;
    const page = state.panels[0].webview.html;
    const running = cardOf(page, 'Find the token counting');
    assert.match(running, /<div class="subagent-reply running"><i class="codicon codicon-loading codicon-modifier-spin"><\/i><span>Running · Bash: npm test<\/span><\/div>/);
    assert.match(running, /class="pill subagent-pill running"/);
    assert.doesNotMatch(running, /No reply recorded/);
    assert.match(cardOf(page, 'Check the price table'), /No reply recorded\./, 'a run that ended without a reply still says so');
    assert.equal(page.split('status running" title="Running"').length - 1, 1, "only the running call's Agent row shows it running");

    // Its log grows: the card follows with its new step, without the main log changing.
    const patches = () => state.panelPosts.filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => b.html));
    const latestCard = () => patches().map((h) => cardOf(h, 'Find the token counting')).filter(Boolean).at(-1) ?? '';
    /** The block with the Agent call's row, as last sent. */
    const latestRow = () => patches().filter((h) => h.includes('class="tool-group"') && h.includes('Find the token counting')).at(-1) ?? '';
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    fs.appendFileSync(runLog, runLines.slice(6, 10).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('Running · Grep formatTokens'), 'the card to show the new step');

    // The process exits before the run ends: it will not answer now, so the card says no reply was recorded.
    fs.rmSync(regFile);
    const regWatcher = state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    regWatcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('No reply recorded.'), 'the card to stop showing the run as running');
    assert.doesNotMatch(latestCard(), /subagent-reply running|subagent-pill running/);
    assert.doesNotMatch(latestRow(), RUNNING_ROW, 'the Agent row is back to no result');
    assert.match(latestRow(), /status pending" title="No result recorded"/);

    // Live again, then the run ends and its result reaches the main log: the card shows the reply, the row its tick.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    regWatcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('Running · Grep formatTokens'), 'the card to show the run running again');
    fs.appendFileSync(runLog, runLines.slice(10).join('\n') + '\n');
    fs.appendFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(agentResult('toolu_prog_agent', AGENT, 'The tile adds prompt and output tokens in renderStats.', 'm5', '2026-10-05T10:00:30.000Z')) + '\n');
    const sessionWatcher = state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl');
    const states = posted.filter((m) => m.type === 'state').length;
    sessionWatcher.change.forEach((f) => f());
    await waitFor(() => posted.filter((m) => m.type === 'state').length > states, 'the model to reload', 5000);
    await waitFor(() => latestCard().includes('The tile adds prompt and output tokens in renderStats.'), 'the reply to arrive on the card');
    assert.match(latestCard(), /<div class="pane-label">Reply<\/div>/);
    assert.doesNotMatch(latestCard(), /Running|No reply recorded/);
    await waitFor(() => /status ok" title="Succeeded"/.test(latestRow()), 'the Agent row to show its result');
    assert.doesNotMatch(latestRow(), RUNNING_ROW);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent resumed by the session: a foreground one's card keeps its reply while its Agents row runs, a background one's cards stay as they were, and the run's own Stop comes on (SA-581)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-resumed-card-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '5b5b5b5b-1111-4222-8333-958155556666';
  const FG = 'a5810000000000011';
  const BG = 'a5810000000000012';
  const HALTED = 'a5810000000000013';
  // A stand-in for claude.exe that answers each message and stays up until its stdin closes.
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
    try {
      if (JSON.parse(line).type === 'user') process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 }) + '\\n');
    } catch {}
  }
});
process.stdin.on('end', () => process.exit(0));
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
    spawned.push(child);
    return child;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    let n = 0;
    const t0 = Date.parse('2026-10-05T10:00:00.000Z');
    /** The next record, a second after the last. */
    const rec = (r) => ({ sessionId: id, cwd: 'C:\\repo', version: '2.1.357', isSidechain: false, uuid: `r${++n}`, timestamp: new Date(t0 + n * 1000).toISOString(), ...r });
    const said = (content, stop_reason = 'tool_use') => ({ type: 'assistant', message: { id: `msg_${n}`, role: 'assistant', model: 'claude-opus-4-1', content, stop_reason, usage: { input_tokens: 3, output_tokens: 5 } } });
    const call = (callId, name, input) => rec(said([{ type: 'tool_use', id: callId, name, input }]));
    const result = (callId, text, toolUseResult) => rec({ type: 'user', message: { role: 'user', content: [{ tool_use_id: callId, type: 'tool_result', content: [{ type: 'text', text }] }] }, toolUseResult });
    const agent = (callId, description, more) => call(callId, 'Agent', { subagent_type: 'general-purpose', description, prompt: `${description}, please.`, ...more });
    const handback = `<agent-message from="${BG}">\n[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n  THE BACKGROUND REPLY.\n</agent-message>`;
    const note = (agentId, callId, more) => rec({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<task-id>${agentId}</task-id>\n${callId ? `<tool-use-id>${callId}</tool-use-id>\n` : ''}${more}\n</task-notification>` });
    const ENDED = '<status>completed</status>\n<summary>Agent finished</summary>';
    const send = (callId, to) => [
      call(callId, 'SendMessage', { to, summary: 'One more', message: 'One more file.' }),
      result(callId, '{"success":true}', { success: true, message: `Resuming agent ${to.slice(0, 7)}`, resumedAgentId: to, revivedAgentId: to, pin: { id: to, name: to, ref: 'e58100' } }),
    ];
    writeSession(dir, id, [
      rec({ type: 'user', message: { role: 'user', content: 'Review the change.' } }),
      agent('toolu_fg', 'Read the change'),
      result('toolu_fg', 'THE FIRST REPLY.', { status: 'completed', agentId: FG, agentType: 'general-purpose' }),
      agent('toolu_halted', 'Read the tests'),
      result('toolu_halted', '[Request interrupted by user for tool use]', { status: 'completed', agentId: HALTED, agentType: 'general-purpose' }),
      agent('toolu_bg', 'Check the docs', { run_in_background: true }),
      result('toolu_bg', `Async agent launched successfully.\nagentId: ${BG}`, { isAsync: true, status: 'async_launched', agentId: BG, description: 'Check the docs' }),
      rec({ type: 'user', isMeta: true, message: { role: 'user', content: `Another Claude session sent a message:\n${handback}` }, origin: { kind: 'peer', from: BG, body: 'THE BACKGROUND REPLY.', handback: true, handbackReportText: 'THE BACKGROUND REPLY.' } }),
      note(BG, 'toolu_bg', ENDED),
    ]);
    const mainLog = path.join(dir, `${id}.jsonl`);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = (agentId) => path.join(sub, `agent-${agentId}.jsonl`);
    const append = (file, ...recs) => fs.appendFileSync(file, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const own = (agentId, r) => rec({ isSidechain: true, agentId, ...r });
    const works = (agentId) => own(agentId, said([{ type: 'tool_use', id: `toolu_own_${n}`, name: 'Bash', input: { command: 'git show' } }]));
    const start = (agentId, callId, description, ...rest) => {
      append(runLog(agentId), own(agentId, { type: 'user', message: { role: 'user', content: `${description}, please.` } }), ...rest);
      fs.writeFileSync(path.join(sub, `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description, toolUseId: callId, requestShape: agentId === BG ? 'background' : 'foreground' }));
    };
    start(FG, 'toolu_fg', 'Read the change', own(FG, said([{ type: 'text', text: 'THE FIRST REPLY.' }], 'end_turn')));
    start(HALTED, 'toolu_halted', 'Read the tests', works(HALTED), own(HALTED, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }));
    start(BG, 'toolu_bg', 'Check the docs', own(BG, said([{ type: 'tool_use', id: 'toolu_back', name: 'SubagentHandback', input: { message: 'THE BACKGROUND REPLY.' } }])));
    /** What a resumed run's own log gets: the message, by the main session or the user, and its next call. */
    const takesUp = (agentId, kind) => append(runLog(agentId), own(agentId, { type: 'user', isMeta: true, origin: { kind }, message: { role: 'user', content: 'One more file.' } }), works(agentId));
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(mainLog, old, old);
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const main = state.panels[0];
    /** The last card with this description in `html`, without its Stop. */
    const cardOf = (html, desc) => {
      const at = html.indexOf(`<span class="subagent-desc">${desc}</span>`);
      if (at < 0) return '';
      const from = html.lastIndexOf('<div class="msg subagent', at);
      return html.slice(from, html.indexOf('</details>\n      </div>\n    </div>', at));
    };
    const STOP = /<button class="subagent-stop[\s\S]*?<\/button>/;
    /** The card as the page shows it now: its page, then what was posted to it since. */
    const card = (desc) => {
      const patched = postsOf.get(main).filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => cardOf(b.html, desc))).filter(Boolean);
      return patched.at(-1) ?? cardOf(main.webview.html, desc);
    };
    const plain = (desc) => card(desc).replace(STOP, '');
    const rowRuns = (agentId) => {
      const side = postsOf.get(main).filter((m) => m.type === 'update' && m.side).at(-1)?.side ?? main.webview.html;
      return new RegExp(`class="side-row subagent-row running"[^>]*data-agent="${agentId}"`).test(side);
    };
    const mainChanged = () => state.watchers.filter((w) => !w.disposed && w.pattern.pattern === '*/*.jsonl').forEach((w) => w.change.forEach((f) => f()));
    const logs = async (...recs) => {
      append(mainLog, ...recs);
      mainChanged();
    };

    // A chat here with the session, and the foreground run's view beside it.
    const handled = main.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(main).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(main).some((m) => m.type === 'sent'), 'the chat started');
    await main.onMessage({ command: 'openSubagent', arg: FG });
    const run = state.panels.at(-1);
    assert.notEqual(run, main);
    const runStop = () => {
      const stop = postsOf.get(run).filter((m) => m.type === 'runStopState').at(-1);
      return stop ? stop.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(run.webview.html)?.[1];
    };
    assert.match(runStop(), /has finished/);
    const first = Object.fromEntries(['Read the change', 'Read the tests', 'Check the docs', 'Reply: Check the docs'].map((d) => [d, plain(d)]));
    assert.match(first['Read the change'], /<div class="pane-label">Reply<\/div>[\s\S]*THE FIRST REPLY\./);
    assert.match(first['Read the tests'], /Stopped before it replied\./);
    assert.match(first['Check the docs'], /Started in the background\./);
    assert.match(first['Reply: Check the docs'], /THE BACKGROUND REPLY\./);

    // The session resumes both foreground runs: their rows run, and their cards still say what their calls returned.
    takesUp(FG, 'coordinator');
    takesUp(HALTED, 'coordinator');
    await logs(...send('toolu_send1', FG), ...send('toolu_send2', HALTED));
    await waitFor(() => rowRuns(FG) && rowRuns(HALTED), "the resumed runs' rows to run");
    await waitFor(() => runStop() === '', "the run's own Stop to come on");
    await waitFor(() => STOP.test(card('Read the change')), "the card's Stop to come on");
    assert.equal(plain('Read the change'), first['Read the change']);
    assert.equal(plain('Read the tests'), first['Read the tests']);
    // Its end takes them back.
    append(runLog(FG), own(FG, said([{ type: 'tool_use', id: 'toolu_back2', name: 'SubagentHandback', input: { message: 'THE SECOND REPLY.' } }])));
    await logs(note(FG, 'toolu_send1', ENDED), note(HALTED, 'toolu_send2', ENDED));
    await waitFor(() => !rowRuns(FG) && !rowRuns(HALTED), 'their rows to stop running');
    await waitFor(() => /has finished/.test(runStop()), "the run's own Stop to go off");

    // A background run: its launch and its reply read the same while it runs again, resumed by the session or the user.
    takesUp(BG, 'coordinator');
    await logs(...send('toolu_send3', BG));
    await waitFor(() => rowRuns(BG), "the background run's row to run");
    assert.equal(plain('Check the docs'), first['Check the docs']);
    assert.equal(plain('Reply: Check the docs'), first['Reply: Check the docs']);
    await logs(note(BG, 'toolu_send3', ENDED));
    await waitFor(() => !rowRuns(BG), 'its row to stop running');
    takesUp(BG, 'human');
    await logs(note(BG, undefined, '<summary>Agent "Check the docs" was resumed by the user</summary>'));
    await waitFor(() => rowRuns(BG), 'its row to run once the user resumed it');
    assert.equal(plain('Check the docs'), first['Check the docs']);
    assert.equal(plain('Reply: Check the docs'), first['Reply: Check the docs']);
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a run's view offers no Stop, its own or its nested run's, without this window's chat or while another process has the session; its nested card follows its log (SA-302)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-nested-stop-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '3c3c3c3c-1111-4222-8333-944455556666';
  const OUTER = 'a3020000000000001';
  const INNER = 'a3020000000000002';
  const FIXTURE_ID = '0e0e0e0e-1111-4222-8333-944455556666';
  // The nested run's log: the shapes of subagent-progress.jsonl, under this run's ids.
  const innerLines = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8')
    .split(FIXTURE_ID)
    .join(id)
    .split('a7777777777777777')
    .join(INNER)
    .split('\n')
    .filter(Boolean);
  // A stand-in for claude.exe that answers each message and stays up until its stdin closes.
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === 'user') {
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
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
    spawned.push(child);
    return child;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332' };
    const agentCall = (agentId, callId, description, uuid) => ({
      ...common,
      ...(agentId ? { isSidechain: true, agentId } : { isSidechain: false }),
      type: 'assistant',
      message: {
        id: `msg_${uuid}`,
        role: 'assistant',
        model: 'claude-opus-4-1',
        content: [{ type: 'tool_use', id: callId, name: 'Agent', input: { subagent_type: 'general-purpose', description, prompt: `${description}, please.` } }],
        stop_reason: 'tool_use',
        usage: { input_tokens: 3, output_tokens: 5 },
      },
      uuid,
      timestamp: '2026-10-05T09:59:59.000Z',
    });
    // The main session waits on the outer run, a foreground call, and the outer run on the nested one.
    writeSession(dir, id, [
      { ...common, isSidechain: false, type: 'user', message: { role: 'user', content: 'Plan the release.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      agentCall(undefined, 'toolu_outer', 'Plan the release', 'm2'),
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(sub, `agent-${OUTER}.jsonl`),
      [
        { ...common, isSidechain: true, agentId: OUTER, type: 'user', message: { role: 'user', content: 'Plan the release, please.' }, uuid: 'o1', timestamp: '2026-10-05T09:59:55.000Z' },
        agentCall(OUTER, 'toolu_nested', 'Find the token counting', 'o2'),
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    fs.writeFileSync(path.join(sub, `agent-${OUTER}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Plan the release', toolUseId: 'toolu_outer', spawnDepth: 1 }));
    const innerLog = path.join(sub, `agent-${INNER}.jsonl`);
    fs.writeFileSync(innerLog, innerLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(
      path.join(sub, `agent-${INNER}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_nested', parentAgentId: OUTER, spawnDepth: 2 }),
    );
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(dir, `${id}.jsonl`), old, old);
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: repo, startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    // Each panel's own posts, as the run's and the session's pages are told apart here.
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    const { vscode } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), items.find((i) => i === 'Chat Anyway'));
    const regWatcher = () => state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    const liveChanged = () => regWatcher().change.forEach((f) => f());

    /** The nested run's card in `html`: from its message to the next one. */
    const cardOf = (html) => {
      const at = html.indexOf('<span class="subagent-desc">Find the token counting</span>');
      if (at < 0) {
        return '';
      }
      const start = html.lastIndexOf('<div class="msg subagent', at);
      const end = html.indexOf('<div class="msg ', at);
      return html.slice(start, end < 0 ? undefined : end);
    };
    /** The nested card and the run's own Stop as `panel` shows them now: its page, then what was posted to it since. */
    const runView = (panel) => {
      const posts = postsOf.get(panel);
      const patched = posts.filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => cardOf(b.html))).filter(Boolean);
      const stopState = posts.filter((m) => m.type === 'runStopState').at(-1);
      return {
        card: patched.at(-1) ?? cardOf(panel.webview.html),
        stop: stopState ? stopState.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(panel.webview.html)?.[1],
      };
    };
    const NO_CHAT = /not running in Chat here in this window/;
    // SA-305: while another process has the session, the reason says it runs there.
    const ELSEWHERE = /open in another process .* so it can only be messaged or stopped from there/;
    const STOP_ON_CARD = new RegExp(`class="[^"]*subagent-stop[^"]*"[^>]*data-arg="${INNER}"`);

    // (a) No chat in this window and no process with the session: neither the nested card nor the run offers a Stop.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const first = state.panels[0];
    await first.onMessage({ command: 'openSubagent', arg: OUTER });
    assert.match(first.webview.html, /id="run-stop"/, "the outer run's view is open");
    let v = runView(first);
    assert.ok(v.card, 'the nested run has its card in the run view');
    assert.match(v.card, new RegExp(`data-arg="${INNER}"`), "the card carries the nested run's agent id");
    assert.doesNotMatch(v.card, STOP_ON_CARD);
    assert.match(v.stop, NO_CHAT);

    // (b) The session open in another Claude Code process (a terminal's): the nested run runs, and still no Stop.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    liveChanged();
    await waitFor(() => /class="pill subagent-pill running"/.test(runView(first).card), 'the nested card to show it running');
    // The card's patch and the run's Stop state are posted from separate refreshes, in no set order (SA-311).
    await waitFor(() => ELSEWHERE.test(runView(first).stop ?? ''), "the run's Stop to say another process has the session");
    v = runView(first);
    assert.doesNotMatch(v.card, STOP_ON_CARD);
    assert.match(v.stop, ELSEWHERE);

    // (c) A chat here as well, started anyway: this window's chat is up, but the process that runs the subagents is the
    // other one, so the run's own Stop stays off as the card's does, and a press anyway asks nothing.
    await first.onMessage({ command: 'openParent' });
    const handled = first.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(first).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(first).some((m) => m.type === 'sent'), 'the chat started');
    assert.ok(warnings.some((w) => /Chatting here as well/.test(w)), 'it asked first');
    assert.equal(spawned.length, 1);
    await first.onMessage({ command: 'openSubagent', arg: OUTER });
    const run = state.panels.at(-1);
    assert.notEqual(run, first, "the chat's tab stays; the run opens beside it");
    await waitFor(() => /class="pill subagent-pill running"/.test(runView(run).card), 'the nested card to show it running');
    await waitFor(() => ELSEWHERE.test(runView(run).stop ?? ''), "the run's Stop to say another process has the session");
    v = runView(run);
    assert.doesNotMatch(v.card, STOP_ON_CARD);
    assert.match(v.stop, ELSEWHERE, "the run's own Stop follows the card's rule");
    warnings.length = 0;
    state.infos.length = 0;
    await run.onMessage({ command: 'stopSubagent', arg: OUTER });
    await run.onMessage({ command: 'stopSubagent', arg: INNER });
    assert.deepEqual(warnings, [], 'no confirm opened');
    assert.equal(state.infos.filter((m) => ELSEWHERE.test(m)).length, 2, `each press says why: ${JSON.stringify(state.infos)}`);

    // (d) The other process exits: this window's chat is the session's only one, so both Stops come on.
    fs.rmSync(regFile);
    liveChanged();
    await waitFor(() => STOP_ON_CARD.test(runView(run).card), 'the Stop on the nested card');
    await waitFor(() => runView(run).stop === '', "the run's own Stop to come on");

    // Point 2: the outer run waits on the nested one, so its own log does not change; the nested log's growth alone
    // moves its card's step on, through the run view's watch on the runs it started itself.
    const subWatchers = state.watchers.filter((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.equal(subWatchers.length, 2, "the session's tab and the run's tab each watch the subagent logs");
    assert.match(runView(run).card, /Running · Bash: npm test/);
    fs.appendFileSync(innerLog, innerLines.slice(6, 10).join('\n') + '\n');
    subWatchers.at(-1).change.forEach((f) => f({ fsPath: innerLog }));
    await waitFor(() => /Running · Grep formatTokens/.test(runView(run).card), "the nested card to show the new step");
    // A run of the session that this one did not start leaves the run's view alone.
    const otherLog = path.join(sub, 'agent-a3020000000000009.jsonl');
    fs.writeFileSync(otherLog, innerLines.slice(0, 2).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, 'agent-a3020000000000009.meta.json'), JSON.stringify({ agentType: 'general-purpose', description: 'Elsewhere', toolUseId: 'toolu_other', spawnDepth: 1 }));
    const html = run.webview.html;
    const before = postsOf.get(run).length;
    subWatchers.at(-1).create.forEach((f) => f({ fsPath: otherLog }));
    subWatchers.at(-1).change.forEach((f) => f({ fsPath: otherLog }));
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(run.webview.html, html, 'the run view was not drawn again');
    assert.equal(postsOf.get(run).length, before, 'nothing was posted to the run view');
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a background run's Send and Stop are off while another process has the session open, a chat here or not, and a press is checked again (SA-305)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-run-elsewhere-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '3c3c3c3c-1111-4222-8333-930555556666';
  const BG = 'a3050000000000001';
  const SHELL = 'b647shell';
  const INNER = 'a3050000000000002';
  const LATE = 'a3050000000000003';
  const FIXTURE_ID = '0e0e0e0e-1111-4222-8333-944455556666';
  const innerLines = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8')
    .split(FIXTURE_ID)
    .join(id)
    .split('a7777777777777777')
    .join(INNER)
    .split('\n')
    .filter(Boolean);
  // A stand-in for claude.exe that answers each message, notes every line it is sent, and stays up until stdin closes.
  const stdinLog = path.join(root, 'stdin.log');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `const fs = require('fs');
let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    fs.appendFileSync(${JSON.stringify(stdinLog)}, line + '\\n');
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === 'user') {
      out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    }
  }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
`,
  );
  const sentLines = () => (fs.existsSync(stdinLog) ? fs.readFileSync(stdinLog, 'utf8') : '');
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  // How many lines the chat has written to the stand-in's stdin so far. The stand-in notes each one in its log only
  // once it has read it, which under load can be well after the write (SA-360).
  let written = 0;
  cp.spawn = (exe, args, opts) => {
    if (exe !== process.execPath || !args.includes('--input-format')) {
      return realSpawn(exe, args, opts);
    }
    const child = realSpawn(process.execPath, [standIn], opts);
    spawned.push(child);
    const write = child.stdin.write;
    child.stdin.write = function (chunk, ...rest) {
      written += String(chunk).split('\n').length - 1;
      return write.call(this, chunk, ...rest);
    };
    return child;
  };
  /** The stand-in's log once it has noted every line the chat has written to it so far. */
  const settledLines = async () => {
    await waitFor(() => sentLines().split('\n').length - 1 >= written, 'the stand-in to note every line it was sent');
    return sentLines();
  };
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  const metaReads = new Map();
  const metaReadsDone = new Map();
  fsp.readFile = function (f, ...rest) {
    const read = realReadFile.call(this, f, ...rest);
    if (typeof f === 'string' && f.endsWith('.meta.json')) {
      const name = path.basename(f);
      metaReads.set(name, (metaReads.get(name) ?? 0) + 1);
      const done = () => metaReadsDone.set(name, (metaReadsDone.get(name) ?? 0) + 1);
      read.then(done, done);
    }
    return read;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.337' };
    // The main session started BG in the background, and BG waits on a nested run of its own.
    writeSession(dir, id, [
      { ...common, isSidechain: false, type: 'user', message: { role: 'user', content: 'Watch the release in the background.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      {
        ...common,
        isSidechain: false,
        type: 'assistant',
        message: {
          id: 'msg_m2',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Watch the release', prompt: 'Watch it.', run_in_background: true } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:51.000Z',
      },
      {
        ...common,
        isSidechain: false,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: 'toolu_bg', type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${BG}` }] },
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: BG, description: 'Watch the release' },
        uuid: 'm3',
        timestamp: '2026-10-05T09:59:52.000Z',
      },
      // And a background shell, for the confirm of its Stop (SA-647).
      {
        ...common,
        isSidechain: false,
        type: 'assistant',
        message: {
          id: 'msg_m4',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_shell', name: 'Bash', input: { command: 'npx serve docs', description: 'Serve the docs', run_in_background: true } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm4',
        timestamp: '2026-10-05T09:59:52.100Z',
      },
      {
        ...common,
        isSidechain: false,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: 'toolu_shell', type: 'tool_result', content: `Command running in background with ID: ${SHELL}.` }] },
        toolUseResult: { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: false, backgroundTaskId: SHELL },
        uuid: 'm5',
        timestamp: '2026-10-05T09:59:52.200Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(
      path.join(sub, `agent-${BG}.jsonl`),
      [
        { ...common, isSidechain: true, agentId: BG, type: 'user', message: { role: 'user', content: 'Watch it.' }, uuid: 'b1', timestamp: '2026-10-05T09:59:53.000Z' },
        {
          ...common,
          isSidechain: true,
          agentId: BG,
          type: 'assistant',
          message: {
            id: 'msg_b2',
            role: 'assistant',
            model: 'claude-opus-4-1',
            content: [{ type: 'tool_use', id: 'toolu_nested', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Find the token counting', prompt: 'Find it.' } }],
            stop_reason: 'tool_use',
            usage: { input_tokens: 3, output_tokens: 5 },
          },
          uuid: 'b2',
          timestamp: '2026-10-05T09:59:54.000Z',
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n') + '\n',
    );
    fs.writeFileSync(path.join(sub, `agent-${BG}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Watch the release', toolUseId: 'toolu_bg', spawnDepth: 1, requestShape: 'background' }));
    fs.writeFileSync(path.join(sub, `agent-${INNER}.jsonl`), innerLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(
      path.join(sub, `agent-${INNER}.meta.json`),
      JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_nested', parentAgentId: BG, spawnDepth: 2 }),
    );
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(dir, `${id}.jsonl`), old, old);
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    const entry = { pid: process.pid, sessionId: id, cwd: repo, startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'idle' };
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    const { vscode } = await activateWithSidebar(state);
    let confirm = async () => undefined;
    const warnings = [];
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), confirm(m, items));
    const regWatcher = () => state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry);
    const liveChanged = () => regWatcher().change.forEach((f) => f());

    // A chat here with the session, and the background run's view beside it.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const main = state.panels[0];
    const handled = main.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(main).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(main).some((m) => m.type === 'sent'), 'the chat started');
    // Its turn ends with a get_usage request the chat writes once the reply is in, so the lines it sends of its own
    // accord are all written before (a) takes what was sent so far (SA-360).
    await waitFor(() => {
      const posts = postsOf.get(main);
      const sent = posts.findIndex((m) => m.type === 'sent');
      return posts.slice(sent).filter((m) => m.type === 'chatState').at(-1)?.busy === false;
    }, 'the first turn to end');
    assert.deepEqual(warnings, [], 'nothing else had the session, so it asked nothing');
    await main.onMessage({ command: 'openSubagent', arg: BG });
    const run = state.panels.at(-1);
    assert.notEqual(run, main);
    /** The run's box and Stop as its page shows them now: its page, then what was posted to it since. */
    const runView = () => {
      const posts = postsOf.get(run);
      const send = posts.filter((m) => m.type === 'runMessageState').at(-1);
      const stop = posts.filter((m) => m.type === 'runStopState').at(-1);
      return {
        send: send ? send.blocked : /id="run-message" data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
        stop: stop ? stop.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
      };
    };
    const ELSEWHERE = /open in another process .* so it can only be messaged or stopped from there\. A message sent from here would start a second copy of it\./;
    await waitFor(() => runView().send === '' && runView().stop === '', 'the box to take a message and Stop to be on');

    // (a) A terminal's Claude Code opens the session too: the subagent runs in that process, so neither works from here.
    fs.writeFileSync(regFile, JSON.stringify(entry));
    liveChanged();
    await waitFor(() => ELSEWHERE.test(runView().send ?? ''), 'the box to say the session is open in another process');
    await waitFor(() => ELSEWHERE.test(runView().stop ?? ''), 'Stop to say the same');
    // A press anyway is refused, its text given back, and nothing reaches this window's chat.
    const before = await settledLines();
    await run.onMessage({ command: 'runMessage', text: 'Also check the docs.' });
    const refused = postsOf.get(run).filter((m) => m.type === 'runMessageState' && m.refused).at(-1);
    assert.ok(refused, 'the press was refused');
    assert.match(refused.blocked, ELSEWHERE);
    assert.equal(refused.text, 'Also check the docs.');
    assert.ok(!postsOf.get(run).some((m) => m.type === 'runMessageSent'), 'nothing was sent');
    state.infos.length = 0;
    await run.onMessage({ command: 'stopSubagent', arg: BG });
    assert.deepEqual(warnings, [], 'no confirm opened');
    assert.ok(state.infos.some((m) => ELSEWHERE.test(m)), `the press says why: ${JSON.stringify(state.infos)}`);
    // A grace period for a write the press might still make; then what was written is compared once the stand-in has it.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await settledLines(), before, 'the chat was sent nothing');

    // (b) That process exits: both come back on.
    fs.rmSync(regFile);
    liveChanged();
    await waitFor(() => runView().send === '' && runView().stop === '', 'the box and Stop to come back on');

    // The confirm's first button, as a stray key presses it, stops nothing (SA-647).
    confirm = async (_m, [, ...buttons]) => (assert.deepEqual(buttons, ['Keep It Running', 'Stop Subagent']), buttons[0]);
    await run.onMessage({ command: 'stopSubagent', arg: BG });
    assert.equal(warnings.length, 1, 'the confirm opened');
    warnings.length = 0;
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(await settledLines(), /stop_task/, 'no stop_task was sent');

    // The same for the background shell's confirm. Its Stop also needs the live scan to see this window's chat.
    const ownFile = path.join(registry, `${spawned[0].pid}.json`);
    fs.writeFileSync(ownFile, JSON.stringify({ ...entry, pid: spawned[0].pid }));
    liveChanged();
    await waitFor(() => postsOf.get(main).some((m) => JSON.stringify(m).includes('stopShell')), "the shell's Stop to show");
    confirm = async (_m, [, ...buttons]) => (assert.deepEqual(buttons, ['Keep It Running', 'Stop Shell']), buttons[0]);
    await main.onMessage({ command: 'stopShell', arg: SHELL });
    assert.deepEqual(warnings, ['Stop the background shell "Serve the docs"?'], 'the confirm opened');
    warnings.length = 0;
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(await settledLines(), /stop_task/, 'no stop_task was sent');
    fs.rmSync(ownFile);
    liveChanged();

    // (c) Stop pressed, and the terminal opens the session while its confirm is up: checked again after it, so no
    // stop_task goes, and the message says why.
    confirm = async (m, items) => {
      fs.writeFileSync(regFile, JSON.stringify(entry));
      liveChanged();
      await waitFor(() => ELSEWHERE.test(runView().stop ?? ''), 'the live scan to see the other process');
      return items.find((i) => i === 'Stop Subagent');
    };
    state.infos.length = 0;
    await run.onMessage({ command: 'stopSubagent', arg: BG });
    assert.equal(warnings.length, 1, 'the confirm opened');
    assert.ok(state.infos.some((m) => ELSEWHERE.test(m)), `the press says why: ${JSON.stringify(state.infos)}`);
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(await settledLines(), /stop_task/, 'no stop_task was sent');
    fs.rmSync(regFile);
    liveChanged();
    await waitFor(() => runView().send === '', 'the box to come back on');

    // A message from the box now goes through this window's chat.
    await run.onMessage({ command: 'runMessage', text: 'Also check the docs.' });
    await waitFor(() => postsOf.get(run).some((m) => m.type === 'runMessageSent'), 'the message to go');
    await waitFor(() => /message-for-subagent/.test(sentLines()) && sentLines().includes(BG), 'the chat to be asked to pass it on');

    // A log whose meta file comes after it: its meta file is read once, not on each of the log's changes, until the
    // meta file itself arrives (SA-302 review).
    const subWatchers = state.watchers.filter((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.equal(subWatchers.length, 2, "the session's tab and the run's tab each watch the subagent logs");
    const metaWatchers = state.watchers.filter((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.meta.json`);
    assert.equal(metaWatchers.length, 1, "only the run's tab watches the meta files");
    const lateLog = path.join(sub, `agent-${LATE}.jsonl`);
    const lateMeta = `agent-${LATE}.meta.json`;
    fs.writeFileSync(lateLog, innerLines.slice(0, 2).join('\n').split(INNER).join(LATE) + '\n');
    for (let i = 0; i < 3; i++) {
      subWatchers.at(-1)[i ? 'change' : 'create'].forEach((f) => f({ fsPath: lateLog }));
      // Each event's read, if it made one, has come back before the next event arrives (SA-360).
      await waitFor(() => (metaReadsDone.get(lateMeta) ?? 0) >= (metaReads.get(lateMeta) ?? 0), 'the meta file read to come back');
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(metaReads.get(lateMeta), 1, 'its missing meta file was read once');
    // Its meta file arrives, naming the run as its parent: read then, and the run's page is drawn again to take it in.
    fs.writeFileSync(path.join(sub, lateMeta), JSON.stringify({ agentType: 'general-purpose', description: 'Late', toolUseId: 'toolu_late', parentAgentId: BG, spawnDepth: 2 }));
    const posts = postsOf.get(run).length;
    const html = run.webview.html;
    metaWatchers[0].create.forEach((f) => f({ fsPath: path.join(sub, lateMeta) }));
    await waitFor(() => (metaReads.get(lateMeta) ?? 0) >= 2, 'its meta file to be read when it arrives');
    await waitFor(() => postsOf.get(run).length > posts || run.webview.html !== html, 'the run view to be drawn again');
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    fsp.readFile = realReadFile;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a terminal's background subagent stays running after a resume's \"didn't finish\" notice while the terminal holds the session, and ends with it (SA-306)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-resume-orphan-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const repo = path.join(root, 'repo');
  const noSources = path.join(root, 'none');
  const id = '3d3d3d3d-1111-4222-8333-930655556666';
  const BG = 'a3060000000000011';
  const FIXTURE_ID = '0e0e0e0e-1111-4222-8333-944455556666';
  const ownLines = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8')
    .split(FIXTURE_ID)
    .join(id)
    .split('a7777777777777777')
    .join(BG)
    .split('\n')
    .filter(Boolean);
  // The main log's resume records, as the fixture has them, moved to this session and agent.
  const resume = fs
    .readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'resume-unfinished-notice.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l.split('e3060000-1111-4222-8333-944455556666').join(id).split('a3060000000000001').join(BG)))
    .filter((r) => (r.type === 'queue-operation' && r.timestamp >= '2026-12-05T11:00:04') || r.origin?.kind === 'task-notification')
    .map((r) => ({ ...r, timestamp: r.timestamp.replace('2026-12-05T11:00:04', '2026-10-05T10:00:10') }));
  assert.equal(resume.length, 3, 'its enqueue, dequeue and user record');
  const standIn = path.join(root, 'stand-in.js');
  fs.writeFileSync(
    standIn,
    `let buf = '';
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    try {
      if (JSON.parse(line).type === 'user') out({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 });
    } catch {}
  }
});
process.stdin.on('end', () => process.exit(0));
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
    spawned.push(child);
    return child;
  };
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.337', isSidechain: false };
    // The terminal started BG in the background and ended its turn; a process that resumed the session since wrote
    // that BG "didn't finish before the previous session ended". BG's own log has not ended.
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Start the sleeper in the background.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:50.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_m2',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_bg', name: 'Agent', input: { subagent_type: 'sleeper', description: 'Sleep a while', prompt: 'go', run_in_background: true } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:51.000Z',
      },
      {
        ...common,
        type: 'user',
        message: { role: 'user', content: [{ tool_use_id: 'toolu_bg', type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${BG}` }] },
        toolUseResult: { isAsync: true, status: 'async_launched', agentId: BG, description: 'Sleep a while' },
        uuid: 'm3',
        timestamp: '2026-10-05T09:59:52.000Z',
      },
      {
        ...common,
        type: 'assistant',
        message: { id: 'msg_m4', role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'text', text: 'It is running.' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 5 } },
        uuid: 'm4',
        timestamp: '2026-10-05T09:59:53.000Z',
      },
      ...resume,
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `agent-${BG}.jsonl`), ownLines.slice(0, 6).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${BG}.meta.json`), JSON.stringify({ agentType: 'sleeper', description: 'Sleep a while', toolUseId: 'toolu_bg', spawnDepth: 1, requestShape: 'background' }));
    relocate(dir, 'C:\\repo', repo);
    // Old enough that Chat here does not take the log for one being written elsewhere.
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(dir, `${id}.jsonl`), old, old);
    // The terminal: this test's own process stands in for it, started before the launch.
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    fs.writeFileSync(regFile, JSON.stringify({ pid: process.pid, sessionId: id, cwd: repo, startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'idle' }));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources, claudeCommand: process.execPath },
      extensions: { 'anthropic.claude-code': { extensionUri: { fsPath: noSources } } },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
      infos: [],
    };
    const postsOf = new Map();
    state.onPanel = (p) => {
      const list = [];
      postsOf.set(p, list);
      const post = p.webview.postMessage;
      p.webview.postMessage = async (m) => (list.push(m), post(m));
    };
    const { vscode, last } = await activateWithSidebar(state);
    const warnings = [];
    vscode.window.showWarningMessage = async (m, ...items) => (warnings.push(m), items.find((i) => i === 'Chat Anyway'));
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');

    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const main = state.panels[0];
    // The notice as the page last got it: drawn with the page, then posted on each change.
    const notice = () =>
      postsOf.get(main).filter((m) => m.type === 'liveElsewhere').at(-1)?.html ??
      /<div class="live-elsewhere" id="live-elsewhere" role="status">([\s\S]*?)<\/ul><\/div>/.exec(main.webview.html)?.[1] ??
      '';
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    const row = () => agentsOf(postsOf.get(main).filter((m) => m.type === 'update' && typeof m.side === 'string').at(-1)?.side ?? main.webview.html);
    const RUNNING_ROW = new RegExp(`class="side-row subagent-row running" data-cmd="openSubagent" data-arg="${BG}"`);
    // The Live notice lists it with its step, and its Session details row runs.
    assert.match(notice(), /Live in a terminal · idle/);
    assert.match(notice(), /sleeper &quot;Sleep a while&quot;/, 'the notice lists the agent');
    assert.match(notice(), /Bash: npm test/, "with its step from its own log");
    assert.match(row(), RUNNING_ROW, 'its row runs');

    // Chat Anyway: the warning names it as still running, and the chat starts.
    const handled = main.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => postsOf.get(main).some((m) => m.type === 'sent' || m.type === 'sendFailed'), 'the message to be sent');
    await handled;
    assert.ok(postsOf.get(main).some((m) => m.type === 'sent'), 'the chat started');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /is live in a terminal \(idle\), with 1 subagent still running: sleeper "Sleep a while"/);
    await new Promise((r) => setTimeout(r, 300));
    assert.match(notice(), /sleeper &quot;Sleep a while&quot;/, 'still listed with a chat here');
    assert.match(row(), RUNNING_ROW);

    // Its run's view: Send and Stop say the session is open in another process, not that it has finished.
    await main.onMessage({ command: 'openSubagent', arg: BG });
    const run = state.panels.at(-1);
    assert.notEqual(run, main);
    const runView = () => {
      const posts = postsOf.get(run);
      const send = posts.filter((m) => m.type === 'runMessageState').at(-1);
      const stop = posts.filter((m) => m.type === 'runStopState').at(-1);
      return {
        send: send ? send.blocked : /id="run-message" data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
        stop: stop ? stop.blocked : /id="run-stop"[^>]*data-blocked="([^"]*)"/.exec(run.webview.html)?.[1],
      };
    };
    const ELSEWHERE = /open in another process .* so it can only be messaged or stopped from there/;
    const FINISHED = /This subagent has finished/;
    await waitFor(() => ELSEWHERE.test(runView().send ?? '') && ELSEWHERE.test(runView().stop ?? ''), 'Send and Stop to name the other process');
    assert.doesNotMatch(runView().send, FINISHED);
    assert.doesNotMatch(runView().stop, FINISHED);

    // The terminal exits with no word of the agent ending: nothing that predates its launch holds the session, so the
    // notice was right. It leaves the notice, its row stops running, and its run's view says it has finished.
    fs.rmSync(regFile);
    state.watchers.find((w) => !w.disposed && w.pattern.base.fsPath === registry).change.forEach((f) => f());
    await waitFor(() => !card().live, 'the card to stop showing the session live');
    await waitFor(() => !/Sleep a while/.test(notice()), 'the agent to leave the notice');
    await waitFor(() => !RUNNING_ROW.test(row()), 'its row to stop running');
    await waitFor(() => FINISHED.test(runView().send ?? '') && FINISHED.test(runView().stop ?? ''), 'Send and Stop to say it has finished');
    assert.deepEqual(state.errors, []);
  } finally {
    cp.spawn = realSpawn;
    await stopStandInsAndRemove(root, spawned);
  }
});

test("a subagent's card and Session details row show the model and effort its log records: nothing before its first request, then the latest pair", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-model-effort-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '2b2b2b2b-1111-4222-8333-944455556666';
  const AGENT = 'a9999999999999999';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-model-effort.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.340', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Have someone review the prices.' }, uuid: 'm1', timestamp: '2026-10-09T08:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        effort: 'high',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'toolu_me_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Review the price table', prompt: 'Review the price table.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-09T08:59:59.000Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    // Only its prompt so far: no request has run, so nothing says which model it is on.
    fs.writeFileSync(runLog, runLines.slice(0, 1).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', model: 'sonnet', description: 'Review the price table', toolUseId: 'toolu_me_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const regFile = path.join(registry, `${process.pid}.json`);
    fs.writeFileSync(regFile, JSON.stringify({ pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-09T08:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' }));
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { last } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    const cardOf = (html) => {
      const at = html.indexOf('<span class="subagent-desc">Review the price table</span>');
      return at < 0 ? '' : html.slice(html.lastIndexOf('<div class="msg subagent', at), at);
    };
    const page = state.panels[0].webview.html;
    assert.match(cardOf(page), /subagent-pill running/);
    assert.doesNotMatch(cardOf(page), /subagent-model/, "before its first request: nothing, and never meta.json's requested model");
    assert.doesNotMatch(agentsOf(page), /subagent-model|Sonnet/);

    // Its first request: the card is redrawn with the model and effort, and the row shows them too.
    const patches = () => state.panelPosts.filter((m) => m.type === 'update' && m.patch).flatMap((m) => m.patch.blocks.map((b) => b.html));
    const latestCard = () => patches().map(cardOf).filter(Boolean).at(-1) ?? '';
    const sides = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string' && !m.patch).map((m) => agentsOf(m.side));
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    fs.appendFileSync(runLog, runLines.slice(1, 4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => latestCard().includes('Opus · med'), 'the card to show the model and effort');
    assert.match(
      latestCard(),
      /running<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-5-5, effort medium" title="Model: claude-opus-5-5 · Effort: medium \(its latest request\)">Opus · med<\/span>(<time[^]*?<\/time>)?<button class="subagent-open"/,
    );
    await waitFor(() => sides().some((s) => s.includes('Opus · med')), 'the row to show the model and effort');
    assert.match(sides().at(-1), /<\/span><span class="subagent-model"[^>]*>Opus · med<\/span><span class="side-sub">general-purpose · 1 tool use · /);

    // A later request on another model and effort: the latest pair shows, the earlier one is in the tooltip.
    fs.appendFileSync(runLog, runLines.slice(4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => sides().at(-1).includes('Sonnet · high'), 'the row to follow the change');
    assert.match(sides().at(-1), /title="Model: claude-sonnet-5-5 · Effort: high \(its latest request\)\nEarlier in this run: Opus 5\.5 · med">Sonnet · high</);
    await waitFor(() => latestCard().includes('Sonnet · high'), 'the card to follow the change');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a subagent's Open run tab shows its card's model and effort chip in the header: nothing before its first request, then the latest pair", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-run-model-'));
  const projectsDir = path.join(root, 'claude');
  const noSources = path.join(root, 'none');
  const id = '2b2b2b2b-1111-4222-8333-944455556666'; // the fixture run log's session
  const AGENT = 'a9999999999999999';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-model-effort.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.340', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Have someone review the prices.' }, uuid: 'm1', timestamp: '2026-10-09T08:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'toolu_me_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Review the price table', prompt: 'Review the price table.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-09T08:59:59.000Z',
      },
    ]);
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    // Only its prompt so far: nothing says which model it is on, and meta.json's requested model is never a guess.
    fs.writeFileSync(runLog, runLines.slice(0, 1).join('\n') + '\n');
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', model: 'sonnet', description: 'Review the price table', toolUseId: 'toolu_me_agent' }));
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    const state = { projectsDir, config: { copilotDir: noSources, vscodeUserDir: noSources }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const panel = state.panels[0];
    await panel.onMessage({ command: 'openSubagent', arg: AGENT });
    assert.deepEqual(state.infos, []);
    const chipsOf = (html) => /<div class="chips">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
    const page = panel.webview.html;
    assert.match(page, /<body class="[^"]*subagent-run/);
    assert.match(chipsOf(page), /<span class="chip agent" title="Agent type">/);
    assert.doesNotMatch(chipsOf(page), /subagent-model|Sonnet/, 'nothing before its first request');

    // Its first request: the header gains the chip its card has, right after the agent type.
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `agent-${AGENT}.jsonl`);
    // A redraw either rebuilds the page (its first tool call adds the tool switch) or posts the header's chips.
    const shownChips = (has) => [chipsOf(panel.webview.html), ...state.panelPosts.filter((m) => m.type === 'update' && typeof m.chips === 'string').map((m) => m.chips)].find((c) => c.includes(has));
    fs.appendFileSync(runLog, runLines.slice(1, 4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => shownChips('Opus · med'), 'the header to show the model and effort');
    assert.match(
      shownChips('Opus · med'),
      /general-purpose<\/span><span class="subagent-model" role="img" aria-label="Model claude-opus-5-5, effort medium" title="Model: claude-opus-5-5 · Effort: medium \(its latest request\)">Opus · med<\/span><button class="chip parent"/,
    );

    // A later request on another model and effort: the latest pair shows, the earlier one is in its tooltip.
    fs.appendFileSync(runLog, runLines.slice(4).join('\n') + '\n');
    watcher.change.forEach((f) => f());
    await waitFor(() => shownChips('Sonnet · high'), 'the header to follow the change');
    assert.match(shownChips('Sonnet · high'), /title="Model: claude-sonnet-5-5 · Effort: high \(its latest request\)\nEarlier in this run: Opus 5\.5 · med">Sonnet · high</);
    assert.doesNotMatch(shownChips('Sonnet · high'), /Opus · med</);

    // The session's own tab has no such chip in its header: it is the run's.
    await panel.onMessage({ command: 'openParent' });
    assert.doesNotMatch(chipsOf(panel.webview.html), /subagent-model/);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Session details: a run whose log changes before it is tied to its Agent call is drawn in once it is, and rows keep updating under writes that never pause", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-progress-late-'));
  const projectsDir = path.join(root, 'claude');
  const registry = path.join(root, 'sessions');
  const noSources = path.join(root, 'none');
  const id = '0e0e0e0e-1111-4222-8333-944455556666';
  const AGENT = 'a7777777777777777';
  const runLines = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8').split('\n').filter(Boolean);
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const common = { sessionId: id, cwd: 'C:\\repo', version: '2.1.332', isSidechain: false };
    writeSession(dir, id, [
      { ...common, type: 'user', message: { role: 'user', content: 'Find where tokens are counted.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:58.000Z' },
      {
        ...common,
        type: 'assistant',
        message: {
          id: 'msg_main_1',
          role: 'assistant',
          model: 'claude-opus-4-1',
          content: [{ type: 'tool_use', id: 'toolu_prog_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Find the token counting', prompt: 'Find where the usage tile counts tokens.' } }],
          stop_reason: 'tool_use',
          usage: { input_tokens: 3, output_tokens: 5 },
        },
        uuid: 'm2',
        timestamp: '2026-10-05T09:59:59.000Z',
      },
    ]);
    // The run's first lines are on disk, but its meta file, which ties it to the Agent call, is not yet.
    const sub = path.join(dir, id, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const runLog = path.join(sub, `agent-${AGENT}.jsonl`);
    fs.writeFileSync(runLog, runLines.slice(0, 3).join('\n') + '\n');
    relocate(dir, 'C:\\repo', path.join(root, 'repo'));
    fs.mkdirSync(registry, { recursive: true });
    const entry = { pid: process.pid, sessionId: id, cwd: path.join(root, 'repo'), startedAt: Date.parse('2026-10-05T09:00:00.000Z'), kind: 'interactive', entrypoint: 'cli', status: 'busy' };
    fs.writeFileSync(path.join(registry, `${process.pid}.json`), JSON.stringify(entry));
    const state = {
      projectsDir,
      config: { copilotDir: noSources, vscodeUserDir: noSources },
      providers: {},
      commands: {},
      panels: [],
      panelPosts: [],
      errors: [],
      terminals: [],
    };
    const { last } = await activateWithSidebar(state);
    const card = () => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    await waitFor(() => card()?.live, 'the card to show the session live');
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const agentsOf = (html) => /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
    assert.doesNotMatch(agentsOf(state.panels[0].webview.html), /data-agent=/, 'the run is not tied to its call yet');

    // The meta file arrives and the log grows: the change comes from a log the rows do not know, so the page is drawn again.
    fs.writeFileSync(path.join(sub, `agent-${AGENT}.meta.json`), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: 'Find the token counting', toolUseId: 'toolu_prog_agent' }));
    fs.appendFileSync(runLog, runLines.slice(3, 6).join('\n') + '\n');
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === `${id}/subagents/*.jsonl`);
    assert.ok(watcher, "the tab watches the session's subagent logs");
    const uri = { fsPath: runLog, scheme: 'file', path: runLog };
    const sides = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string').map((m) => agentsOf(m.side));
    watcher.change.forEach((f) => f(uri));
    await waitFor(() => sides().some((s) => s.includes(`data-agent="${AGENT}"`) && s.includes('Bash: npm test')), 'the late-linked run to get its row');

    // Writes every 100 ms for 2.5 s, never pausing for the 500 ms debounce: the row still follows, at least every 1.5 s.
    const before = sides().length;
    const seen = [];
    for (let n = 0; n < 25; n++) {
      fs.appendFileSync(
        runLog,
        JSON.stringify({
          parentUuid: null,
          isSidechain: true,
          agentId: AGENT,
          sessionId: id,
          type: 'assistant',
          uuid: `burst-${n}`,
          timestamp: '2026-10-05T10:00:30.000Z',
          message: { id: `msg_burst_${n}`, type: 'message', role: 'assistant', model: 'claude-opus-4-1', content: [{ type: 'tool_use', id: `toolu_burst_${n}`, name: 'Grep', input: { pattern: `burst${n}` } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 1 } },
        }) + '\n',
      );
      watcher.change.forEach((f) => f(uri));
      await new Promise((r) => setTimeout(r, 100));
      seen.push(sides().length);
    }
    assert.ok(seen.at(-1) - before >= 1, `the rows were redrawn while the writes went on (redraws seen: ${seen.join(',')})`);
    assert.ok(sides().slice(before).some((s) => /Grep burst\d+/.test(s)), 'a redraw during the writes shows a step from them');
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a log that changed is read within 5 s while another session keeps writing, and 1.5 s after the last write otherwise', async (t) => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-busy-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-busy-repo-'));
  try {
    const dir = path.join(projectsDir, 'C--repo');
    const prompt = (content) => ({ type: 'user', message: { content }, cwd: repo, timestamp: '2026-12-01T10:00:00.000Z' });
    writeSession(dir, 'open-aaaa', [prompt('The open one')]);
    writeSession(dir, 'busy-bbbb', [prompt('The busy one')]);
    const none = path.join(projectsDir, 'none');
    const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { posted } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:open-aaaa' });
    const watcher = state.watchers.find((w) => !w.disposed && w.pattern.pattern === '*/*.jsonl');
    const append = (id, text) => {
      fs.appendFileSync(path.join(dir, `${id}.jsonl`), text);
      watcher.change.forEach((f) => f());
    };
    const updates = () => JSON.stringify(state.panelPosts.filter((m) => m.type === 'update'));

    // A fake clock for the wait, so a busy machine changes nothing. The file reads it leads to are real: they are waited
    // for with setImmediate and performance.now, which stay real.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const settle = async (done, what) => {
      const start = performance.now();
      while (!done()) {
        assert.ok(performance.now() - start < 10_000, `timed out waiting for ${what}`);
        await new Promise((r) => setImmediate(r));
      }
    };
    const pause = (ms) => {
      const start = performance.now();
      return settle(() => performance.now() - start >= ms, 'the pause');
    };

    // The open session gets a message and the first half of a next line; the other one is then written every 0.5 s.
    const next = JSON.stringify(prompt('The line finished later'));
    append('open-aaaa', JSON.stringify(prompt('Shown while the other writes')) + '\n' + next.slice(0, -40));
    for (let at = 500; at < 5000; at += 500) {
      t.mock.timers.tick(500);
      append('busy-bbbb', JSON.stringify(prompt(`Busy at ${at}`)) + '\n');
    }
    t.mock.timers.tick(499);
    await pause(100);
    assert.ok(!updates().includes('Shown while'), 'not read before the limit');
    t.mock.timers.tick(1);
    await settle(() => updates().includes('Shown while the other writes'), 'the open transcript to show the message at the limit');
    assert.ok(!updates().includes('The line finished'), 'the half-written line is left out');

    // Its second half arrives, with nothing else written: the ordinary wait, and the line is whole.
    await pause(50);
    append('open-aaaa', next.slice(-40) + '\n');
    t.mock.timers.tick(1499);
    await pause(100);
    assert.ok(!updates().includes('The line finished'), 'not read before the ordinary wait is over');
    t.mock.timers.tick(1);
    await settle(() => updates().includes('The line finished later'), 'the finished line');
    assert.deepEqual(state.errors, []);
  } finally {
    t.mock.timers.reset();
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('transcript zoom: Ctrl+wheel steps and the commands reach every open tab, and the level is kept in transcriptZoom', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['zoom-aaaa', 'zoom-bbbb']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: `Question in ${id}` }, cwd: repo, timestamp: ts },
      { type: 'assistant', message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'An answer.' }] }, timestamp: ts },
    ]);
  }
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none, transcriptZoom: 125 },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:zoom-aaaa' });
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:zoom-bbbb' });
    assert.equal(state.panels.length, 2, 'two tabs');
    // The saved level is set before the page draws anything.
    for (const p of state.panels) {
      assert.match(p.webview.html, /<body[^>]*>\n<script nonce="[^"]+">document\.body\.style\.zoom = '1\.25'; document\.body\.style\.setProperty\('--zoom', '1\.25'\);[^<]*<\/script>/);
    }
    const zooms = () => state.panelPosts.filter((m) => m.type === 'zoom');

    // Ctrl+wheel in one tab: one step, sent to both tabs, shown with the badge.
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    assert.deepEqual(zooms(), [
      { type: 'zoom', value: 150, show: true },
      { type: 'zoom', value: 150, show: true },
    ]);
    await state.panels[1].onMessage({ command: 'zoom', step: -1 });
    assert.equal(zooms().at(-1).value, 125);
    // Not a step: ignored.
    await state.panels[0].onMessage({ command: 'zoom', step: 5 });
    assert.equal(zooms().length, 4);

    // The commands, and the limits.
    await state.commands['claudeSessions.zoomOutTranscript']();
    assert.equal(zooms().at(-1).value, 110);
    for (let i = 0; i < 10; i++) await state.commands['claudeSessions.zoomOutTranscript']();
    assert.equal(zooms().at(-1).value, 70, 'stops at 70%');
    for (let i = 0; i < 12; i++) await state.commands['claudeSessions.zoomInTranscript']();
    assert.equal(zooms().at(-1).value, 200, 'stops at 200%');

    // Written once the steps stop, not on every one.
    assert.deepEqual(state.updates ?? [], []);
    await waitFor(() => state.updates?.length, 'the level to be written to the setting');
    assert.deepEqual(state.updates, [['transcriptZoom', 200]]);
    // A tab opened now starts at it.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:zoom-aaaa' });
    assert.match(state.panels[0].webview.html, /document\.body\.style\.zoom = '2'/);

    // Reset: 100%, and the setting goes back to its default rather than holding 100.
    await state.commands['claudeSessions.resetTranscriptZoom']();
    assert.equal(zooms().at(-1).value, 100);
    await waitFor(() => state.updates.length === 2, 'the reset to be written');
    assert.deepEqual(state.updates[1], ['transcriptZoom', undefined]);

    // The page says when it has the keyboard, for the Ctrl+0 keybinding's context.
    const contexts = [];
    state.commands.setContext = (k, v) => contexts.push([k, v]);
    await state.panels[0].onMessage({ command: 'pageFocus', focused: true });
    await state.panels[1].onMessage({ command: 'pageFocus', focused: true });
    await state.panels[0].onMessage({ command: 'pageFocus', focused: false });
    await state.panels[1].onMessage({ command: 'pageFocus', focused: false });
    assert.deepEqual(contexts, [
      ['claudeSessions.transcriptFocus', true],
      ['claudeSessions.transcriptFocus', false],
    ]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Paste as Plain Text: on the message box's right-click menu only, hidden from the palette, and the clipboard's text goes to the active tab (SA-226)", async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.env.EXT_DIR || path.join(__dirname, '..'), 'package.json'), 'utf8'));
  const cmd = 'claudeSessions.pastePlainText';
  assert.equal(pkg.contributes.commands.find((c) => c.command === cmd)?.title, 'Paste as Plain Text');
  assert.equal(pkg.contributes.menus.commandPalette.find((m) => m.command === cmd)?.when, 'false', 'hidden from the command palette');
  const entries = pkg.contributes.menus['webview/context'].filter((m) => m.command === cmd);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].when, "webviewId == 'claudeSessions.transcript' && webviewSection == 'composer'", 'the transcript\'s message box only');
  assert.match(entries[0].group, /^5_cutcopypaste@/, "beside VS Code's own Cut, Copy and Paste");

  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-paste-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-paste-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['paste-aaaa', 'paste-bbbb']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [
      { type: 'user', message: { content: `Question in ${id}` }, cwd: repo, timestamp: ts },
      { type: 'assistant', message: { id: `m-${id}`, model: 'claude-opus-5-5', content: [{ type: 'text', text: 'An answer.' }] }, timestamp: ts },
    ]);
  }
  const none = path.join(projectsDir, 'none');
  const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
  try {
    const { vscode } = await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:paste-aaaa' });
    await state.commands['claudeSessions.openTranscriptInNewTab']({ sessionKey: 'claude:paste-bbbb' });
    assert.equal(state.panels.length, 2, 'two tabs');
    // The box, and only the box, names the section the menu entry asks for.
    for (const p of state.panels) {
      assert.match(p.webview.html, /<textarea id="composer-input"[^>]* data-vscode-context="\{&quot;webviewSection&quot;:&quot;composer&quot;\}"/);
      assert.equal(p.webview.html.match(/data-vscode-context=/g).length, 1, 'no other part of the page is the composer section');
    }
    const posts = state.panels.map((p) => {
      const mine = [];
      p.webview.postMessage = async (m) => mine.push(m);
      return mine;
    });
    const pastes = (i) => posts[i].filter((m) => m.type === 'pastePlainText');
    // Excel's cells as text: tabs and line breaks kept as they are.
    const cells = 'a\tb\r\n1\t2';
    let reads = 0;
    vscode.env.clipboard.readText = async () => (reads++, cells);

    // No transcript tab active (the menu can't show then): nothing is read or sent.
    await state.commands[cmd]({ webview: 'claudeSessions.transcript', webviewSection: 'composer' });
    assert.equal(reads, 0);
    assert.deepEqual([pastes(0), pastes(1)], [[], []]);

    // The second tab was right-clicked, so it is the active one: it alone gets the text.
    state.panels[1].active = true;
    await state.commands[cmd]({ webview: 'claudeSessions.transcript', webviewSection: 'composer' });
    assert.deepEqual(pastes(1), [{ type: 'pastePlainText', text: cells }]);
    assert.deepEqual(pastes(0), [], 'the tab not right-clicked gets nothing');

    // An empty clipboard (an image alone, say) sends nothing.
    vscode.env.clipboard.readText = async () => '';
    await state.commands[cmd]({ webview: 'claudeSessions.transcript', webviewSection: 'composer' });
    assert.equal(pastes(1).length, 1);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('pin button: it writes pinTranscriptHeader, which every transcript tab follows, and which pins the header of a page drawn later', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-pin-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-pin-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['pin-a', 'pin-b']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [{ type: 'user', message: { content: `Question ${id}` }, cwd: repo, timestamp: ts }]);
  }
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none, reuseTranscriptTab: false },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
    reportUpdates: true,
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:pin-a' });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:pin-b' });
    assert.equal(state.panels.length, 2);
    const [a, b] = state.panels;
    // Off by default: the button is there, not pressed, and the page isn't pinned.
    assert.match(a.webview.html, /id="pin-header"[^>]*aria-pressed="false"/);
    assert.doesNotMatch(a.webview.html, /header-pinned/);

    // Pressing it in one tab writes the setting (the page has pinned itself), and every tab hears the change.
    await a.onMessage({ command: 'pinHeader', on: true });
    assert.deepEqual(state.updates, [['pinTranscriptHeader', true]]);
    const pinPosts = () => state.panelPosts.filter((m) => m.type === 'pinHeader');
    assert.deepEqual(pinPosts().map((m) => m.value), [true, true], 'both tabs follow');

    // A page drawn from now on starts pinned, with the button pressed.
    await b.onMessage({ command: 'refresh' });
    await waitFor(() => /<body class="[^"]*header-pinned/.test(b.webview.html), 'the page to be drawn pinned');
    assert.match(b.webview.html, /id="pin-header"[^>]*aria-pressed="true"[^>]*><i class="codicon codicon-pinned">/);

    // Unpinning writes it back; anything but true counts as off.
    await b.onMessage({ command: 'pinHeader', on: 'yes' });
    assert.deepEqual(state.updates.at(-1), ['pinTranscriptHeader', false]);
    assert.deepEqual(pinPosts().slice(-2).map((m) => m.value), [false, false]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Session details width: a drag writes transcriptDetailsWidth, which every tab follows and a page drawn later starts at', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-side-width-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-side-width-repo-'));
  const ts = new Date().toISOString();
  for (const id of ['side-a', 'side-b']) {
    writeSession(path.join(projectsDir, 'C--repo'), id, [{ type: 'user', message: { content: `Question ${id}` }, cwd: repo, timestamp: ts }]);
  }
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none, reuseTranscriptTab: false },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
    reportUpdates: true,
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:side-a' });
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:side-b' });
    const [a, b] = state.panels;
    // The default: 300, and a handle before the panel that a keyboard and a screen reader can reach.
    assert.match(a.webview.html, /document\.body\.dataset\.sideWidth = '300';/);
    assert.match(a.webview.html, /<div class="side-sash" id="side-sash" role="separator" aria-orientation="vertical" aria-controls="side" aria-label="Resize Session details" aria-valuemin="300" aria-valuenow="300" tabindex="0"><\/div>\s*<aside class="side" id="side"/);

    // A drag that ends at 480 writes the setting, to the user settings, and both tabs hear it.
    await a.onMessage({ command: 'sideWidth', value: 480.4 });
    assert.deepEqual(state.updates, [['transcriptDetailsWidth', 480]]);
    assert.deepEqual(state.updateTargets, [1], 'written to the user settings (ConfigurationTarget.Global)');
    const widthPosts = () => state.panelPosts.filter((m) => m.type === 'sideWidth').map((m) => m.value);
    assert.deepEqual(widthPosts(), [480, 480], 'both tabs follow');

    // A page drawn from now on starts at it.
    await b.onMessage({ command: 'refresh' });
    await waitFor(() => /document\.body\.dataset\.sideWidth = '480';/.test(b.webview.html), 'the page to be drawn at 480');
    assert.match(b.webview.html, /aria-valuenow="480"/);

    // Out of range or not a number: kept within 300..2000, or nothing written.
    await a.onMessage({ command: 'sideWidth', value: 5000 });
    assert.deepEqual(state.updates.at(-1), ['transcriptDetailsWidth', 2000]);
    const writes = state.updates.length;
    await a.onMessage({ command: 'sideWidth', value: 'wide' });
    assert.equal(state.updates.length, writes, 'a width that is not a number writes nothing');

    // Back to the default (a double-click) removes the setting rather than writing 300.
    await a.onMessage({ command: 'sideWidth', value: 300 });
    assert.deepEqual(state.updates.at(-1), ['transcriptDetailsWidth', undefined]);
    assert.deepEqual(widthPosts().slice(-2), [300, 300]);

    // A width the workspace sets stays the workspace's.
    state.inspect = { transcriptDetailsWidth: { workspaceValue: 400 } };
    await a.onMessage({ command: 'sideWidth', value: 300 });
    assert.deepEqual(state.updates.at(-1), ['transcriptDetailsWidth', 300]);
    assert.equal(state.updateTargets.at(-1), 2, 'written to the workspace settings (ConfigurationTarget.Workspace)');

    // An edit by hand reaches the open tabs, and one out of range or not a number is drawn within range.
    state.config.transcriptDetailsWidth = 'huge';
    state.changeConfig('transcriptDetailsWidth');
    assert.deepEqual(widthPosts().slice(-2), [300, 300]);
    state.config.transcriptDetailsWidth = 120;
    state.changeConfig('transcriptDetailsWidth');
    assert.deepEqual(widthPosts().slice(-2), [300, 300]);
    state.config.transcriptDetailsWidth = 650;
    state.changeConfig('transcriptDetailsWidth');
    assert.deepEqual(widthPosts().slice(-2), [650, 650]);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('transcript zoom: a transcriptZoom edit made while a zoom step waits to be written is kept, and our own write is not taken for one', async () => {
  const projectsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-edit-'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-zoom-edit-repo-'));
  const ts = new Date().toISOString();
  writeSession(path.join(projectsDir, 'C--repo'), 'zoom-edit', [
    { type: 'user', message: { content: 'A question' }, cwd: repo, timestamp: ts },
    { type: 'assistant', message: { id: 'm-zoom-edit', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'An answer.' }] }, timestamp: ts },
  ]);
  const none = path.join(projectsDir, 'none');
  const state = {
    projectsDir,
    config: { copilotDir: none, vscodeUserDir: none },
    providers: {},
    commands: {},
    panels: [],
    panelPosts: [],
    errors: [],
    terminals: [],
    infos: [],
    // Our own writes report a change, as in VS Code.
    reportUpdates: true,
  };
  try {
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: 'claude:zoom-edit' });
    const zooms = () => state.panelPosts.filter((m) => m.type === 'zoom');

    // A step, then an edit by hand before the step's write is due (it waits for the wheel to stop).
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    assert.deepEqual(zooms().at(-1), { type: 'zoom', value: 110, show: true });
    state.config.transcriptZoom = 150;
    state.changeConfig('transcriptZoom');
    assert.deepEqual(zooms().at(-1), { type: 'zoom', value: 150, show: false }, 'the tab follows the edit at once');
    // Well past the write's delay: the waiting write was dropped, so the edit stays.
    await new Promise((r) => setTimeout(r, 900));
    assert.deepEqual(state.updates ?? [], [], 'no write after the edit');
    assert.equal(state.config.transcriptZoom, 150, 'the edit is kept');
    assert.equal(zooms().at(-1).value, 150);

    // A step from there is written as usual, and the change its own write reports does not move the tabs.
    const before = zooms().length;
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    await waitFor(() => state.updates?.length === 1, 'the step to be written');
    assert.deepEqual(state.updates, [['transcriptZoom', 175]]);
    assert.equal(zooms().length, before + 1, 'only the step itself was sent to the tab');

    // A late report of that write, while the next step waits, is not taken for an edit: the next step is still written.
    // The same holds for any report that leaves the setting's value as it was (a Global change under a workspace's own level).
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    state.changeConfig('transcriptZoom');
    assert.equal(zooms().at(-1).value, 200, 'the tab stays at the step');
    await waitFor(() => state.updates.length === 2, 'the next step to be written');
    assert.deepEqual(state.updates[1], ['transcriptZoom', 200]);

    // Once an edit has replaced our write's level, an edit back to that level is an edit too, not a late report.
    state.config.transcriptZoom = 130;
    state.changeConfig('transcriptZoom');
    assert.equal(zooms().at(-1).value, 130, 'the tab follows the edit to 130');
    await state.panels[0].onMessage({ command: 'zoom', step: 1 });
    assert.equal(zooms().at(-1).value, 150);
    state.config.transcriptZoom = 200;
    state.changeConfig('transcriptZoom');
    assert.deepEqual(zooms().at(-1), { type: 'zoom', value: 200, show: false }, 'the tab follows the edit back to 200');
    await new Promise((r) => setTimeout(r, 900));
    assert.equal(state.updates.length, 2, 'the waiting step to 150 was dropped');
    assert.equal(state.config.transcriptZoom, 200, 'the edit back to 200 is kept');
    assert.equal(zooms().at(-1).value, 200);
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(projectsDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('By subagents: a file opens where a subagent changed it, in the project once the worktree is gone, or is said to be gone (SA-773)', async () => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-by-subagents-'));
  const projectsDir = path.join(root, 'claude');
  const repo = path.join(root, 'repo');
  const ID = '4f4f4f4f-1111-4222-8333-944455556666';
  try {
    const git = (...args) =>
      require('child_process')
        .execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' })
        .toString()
        .trim();
    const live = path.join(repo, '.claude', 'worktrees', 'live');
    const gone = path.join(repo, '.claude', 'worktrees', 'gone');
    const write = (file) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, 'x\n'));
    write(path.join(repo, 'merged.txt'));
    write(path.join(repo, 'both.txt'));
    write(path.join(live, 'both.txt'));
    write(path.join(live, 'merged.txt'));
    write(path.join(live, 'only-there.txt'));
    git('init', '-q');
    git('add', 'merged.txt', 'both.txt');
    git('commit', '-q', '-m', 'Made quietly');
    const hash = git('rev-parse', 'HEAD');

    const at = new Date(Date.now() - 60_000).toISOString();
    const project = path.join(projectsDir, 'C--repo');
    const common = { cwd: repo, sessionId: ID, timestamp: at };
    const main = [
      { ...common, type: 'user', message: { content: 'Have it done' }, uuid: 'm-1' },
      { ...common, type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: { description: 'Do it', prompt: 'Do it.' } }] }, uuid: 'm-2' },
      { ...common, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Done.' }] }, uuid: 'm-3' },
    ];
    writeSession(project, ID, main);
    const calls = [
      ...[
        [live, 'merged.txt'],
        [gone, 'merged.txt'],
        [gone, 'both.txt'],
        [live, 'both.txt'],
        [live, 'only-there.txt'],
        [gone, 'only-there.txt'],
        [gone, 'never-merged.txt'],
      ].map((p) => path.join(...p)).map((file_path) => ({ name: 'Edit', input: { file_path, old_string: 'a', new_string: 'b' } })),
      { name: 'Bash', input: { command: 'git commit -q -m "Made quietly"' } },
    ].map((c, i) => ({ type: 'tool_use', id: `toolu_r${i}`, ...c }));
    const own = { ...common, isSidechain: true, agentId: 'a1' };
    fs.mkdirSync(path.join(project, ID, 'subagents'), { recursive: true });
    fs.writeFileSync(
      path.join(project, ID, 'subagents', 'agent-a1.jsonl'),
      [
        { ...own, type: 'user', message: { role: 'user', content: 'Do it.' } },
        { ...own, type: 'assistant', message: { id: 'r1', role: 'assistant', content: calls } },
        ...calls.map((c) => ({ ...own, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: c.id, content: '' }] } })),
      ].map((r) => JSON.stringify(r) + '\n').join(''),
    );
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
    const opened = [];
    state.commands['vscode.open'] = async (uri) => opened.push(uri.fsPath);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
    const panel = state.panels[0];
    await waitFor(() => /data-section="bySubagents"/.test(panel.webview.html), 'the group');
    const section = /<details class="side-section" data-section="bySubagents"[\s\S]*?<\/details>/.exec(panel.webview.html)[0];
    assert.match(section, /<span class="side-count">5<\/span>/);
    // The hash of the quiet commit came from the repository.
    assert.match(section, new RegExp(`data-cmd="showCommit" data-arg="${hash}"`));

    const open = (name) => panel.onMessage({ command: 'openSubagentFile', arg: path.join(repo, name) });
    await open('merged.txt');
    await open('both.txt');
    await open('only-there.txt');
    // Where it was changed last, then the project, then an earlier worktree.
    assert.deepEqual(opened, [path.join(repo, 'merged.txt'), path.join(live, 'both.txt'), path.join(live, 'only-there.txt')]);
    assert.deepEqual(state.infos, []);
    await open('never-merged.txt');
    assert.deepEqual(state.infos, [`${path.join(repo, 'never-merged.txt')} no longer exists, nor does it in the subagent's worktree.`]);
    // A path that is not one of the rows' opens nothing.
    await open('other.txt');
    assert.equal(opened.length, 3);
    assert.equal(state.infos.length, 1);

    // The log grows, and git is not asked for the same commit again: it would give another hash now.
    git('commit', '-q', '--amend', '--reset-author', '-m', 'Made quietly', '--date', '2026-01-01T00:00:00Z');
    const amended = git('rev-parse', 'HEAD');
    assert.notEqual(amended, hash);
    const say = async (text) => {
      fs.appendFileSync(path.join(project, `${ID}.jsonl`), JSON.stringify({ ...common, type: 'user', message: { content: text }, uuid: `m-${text}` }) + '\n');
      state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl').change.forEach((f) => f());
      const side = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string').at(-1)?.side ?? '';
      await waitFor(() => side().includes(text), 'the live update');
      return side();
    };
    assert.match(await say('And now?'), new RegExp(`data-cmd="showCommit" data-arg="${hash}"`));
    // Once a subagent's log has the amend, it is.
    const amend = { type: 'tool_use', id: 'toolu_r99', name: 'Bash', input: { command: 'git commit -q --amend --no-edit' } };
    fs.appendFileSync(
      path.join(project, ID, 'subagents', 'agent-a1.jsonl'),
      [
        { ...own, type: 'assistant', message: { id: 'r2', role: 'assistant', content: [amend] } },
        { ...own, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: amend.id, content: '' }] } },
      ].map((r) => JSON.stringify(r) + '\n').join(''),
    );
    assert.match(await say('And after that?'), new RegExp(`data-cmd="showCommit" data-arg="${amended}"`));
    assert.deepEqual(state.errors, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A session in a repository of its own, open in a tab: `log` adds records to its log and gives Session details once they show. */
async function quietCommitSession(t, id, subagent) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'claude-sessions-quiet-commits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  let minute = 0;
  /** Runs git, each time as if a minute later. */
  const git = (...args) => {
    const date = new Date(Date.now() - 1_800_000 + ++minute * 60_000).toISOString();
    return require('child_process')
      .execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } })
      .toString()
      .trim();
  };
  git('init', '-q');
  /** Commits with this subject; the hash. */
  const commit = (subject, ...more) => (git('commit', '-q', '--allow-empty', '-m', subject, ...more), git('rev-parse', 'HEAD'));
  const common = { cwd: repo, sessionId: id, timestamp: new Date(Date.now() - 1_800_000).toISOString() };
  let n = 0;
  /** A shell call and its result. */
  const ran = (command, output = '') => {
    const call = `toolu_${++n}`;
    return [
      { type: 'assistant', message: { id: `msg_${n}`, role: 'assistant', content: [{ type: 'tool_use', id: call, name: 'Bash', input: { command } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call, content: output }] } },
    ];
  };
  const projectsDir = path.join(root, 'claude');
  const project = path.join(projectsDir, 'C--repo');
  writeSession(project, id, [{ ...common, type: 'user', message: { content: 'Begin' }, uuid: 'u-0' }, ...ran('ls').map((r, i) => ({ ...common, uuid: `u-0-${i}`, ...r }))]);
  if (subagent) {
    const own = { ...common, isSidechain: true, agentId: 'a1' };
    fs.mkdirSync(path.join(project, id, 'subagents'), { recursive: true });
    fs.writeFileSync(
      path.join(project, id, 'subagents', 'agent-a1.jsonl'),
      [{ type: 'user', message: { role: 'user', content: 'Do it.' } }, ...subagent({ commit, ran })].map((r) => JSON.stringify({ ...own, ...r }) + '\n').join(''),
    );
  }
  const none = path.join(root, 'none');
  const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
  await activateWithSidebar(state);
  await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
  await waitFor(() => /Begin/.test(state.panels[0]?.webview.html ?? ''), 'the tab');
  let turn = 0;
  const log = async (...records) => {
    const text = `Turn ${++turn}.`;
    const all = [...records, { type: 'user', message: { content: text } }];
    fs.appendFileSync(path.join(project, `${id}.jsonl`), all.map((r, i) => JSON.stringify({ ...common, uuid: `u-${turn}-${i}`, ...r }) + '\n').join(''));
    state.watchers.find((w) => w.pattern.pattern === '*/*.jsonl').change.forEach((f) => f());
    const side = () => state.panelPosts.filter((m) => m.type === 'update' && typeof m.side === 'string').at(-1)?.side ?? '';
    await waitFor(() => side().includes(text), 'the live update');
    assert.deepEqual(state.errors, []);
    return side();
  };
  return { commit, ran, log };
}

/** The commits a section of Session details lists: each one's subject, and its hash when it has one. */
const commitsIn = (side, section) =>
  [...(new RegExp(`data-section="${section}"[\\s\\S]*?</details>`).exec(side)?.[0] ?? '').matchAll(/(?:data-cmd="showCommit" data-arg="(\w+)"[^>]*>|<div class="side-row static"[^>]*>)<span class="side-main">([^<]*)</g)].map((m) => [m[2], m[1]]);

test("a quiet commit with the subject of one already listed keeps its row, the main thread's and a subagent's (SA-773)", async (t) => {
  let printed;
  let quiet;
  const { commit, ran, log } = await quietCommitSession(t, '4f4f4f4f-1111-4222-8333-944455557701', (s) => {
    printed = s.commit('Mend it').slice(0, 7);
    quiet = s.commit('Test it');
    return [...s.ran('git commit -m "Mend it"', `[fix ${printed}] Mend it`), ...s.ran('git commit -q -m "Test it"')];
  });
  const squashed = commit('Mend it');
  const picked = commit('Test it').slice(0, 7);
  const side = await log(...ran('git merge --squash fix && git commit -q -m "Mend it"'), ...ran('git commit -m "Test it"', `[main ${picked}] Test it`));
  assert.deepEqual(commitsIn(side, 'commits'), [['Test it', picked], ['Mend it', squashed]]);
  assert.deepEqual(commitsIn(side, 'bySubagents'), [['Mend it', printed], ['Test it', quiet]]);
});

test("a quiet commit whose only match in the repository is listed for a subagent has its row without a hash (SA-773)", async (t) => {
  let printed;
  const { ran, log } = await quietCommitSession(t, '4f4f4f4f-1111-4222-8333-944455557702', (s) => {
    printed = s.commit('Mend it').slice(0, 7);
    return s.ran('git commit -m "Mend it"', `[fix ${printed}] Mend it`);
  });
  const side = await log(...ran('git commit -q -m "Mend it"'));
  assert.deepEqual(commitsIn(side, 'commits'), [['Mend it', undefined]]);
  assert.deepEqual(commitsIn(side, 'bySubagents'), [['Mend it', printed]]);
});

test('a commit made in the background is found once it is there, and git is not asked for it for ever (SA-773)', async (t) => {
  const { commit, ran, log } = await quietCommitSession(t, '4f4f4f4f-1111-4222-8333-944455557703');
  commit('Begin');
  const running = 'Command running in background with ID: b1.';
  assert.deepEqual(commitsIn(await log(...ran('git commit -a -m "Later"', running), ...ran('git commit -a -m "Much later"', running)), 'commits'), [['Later', undefined], ['Much later', undefined]]);
  const later = commit('Later');
  assert.deepEqual(commitsIn(await log(), 'commits'), [['Later', later], ['Much later', undefined]]);

  const now = Date.now;
  t.after(() => (Date.now = now));
  const muchLater = commit('Much later');
  Date.now = () => now() + 11 * 60_000;
  assert.deepEqual(commitsIn(await log(), 'commits'), [['Later', later], ['Much later', undefined]]);
  // A new git command has it asked again.
  assert.deepEqual(commitsIn(await log(...ran('git merge fix')), 'commits'), [['Later', later], ['Much later', muchLater]]);
});

test('a quiet commit amended with the same subject has its new hash (SA-773)', async (t) => {
  const { commit, ran, log } = await quietCommitSession(t, '4f4f4f4f-1111-4222-8333-944455557704');
  const first = commit('Mend it');
  assert.deepEqual(commitsIn(await log(...ran('git commit -q -m "Mend it"')), 'commits'), [['Mend it', first]]);
  const second = commit('Mend it', '--amend');
  assert.notEqual(second, first);
  assert.deepEqual(commitsIn(await log(...ran('git commit -q --amend -m "Mend it"')), 'commits'), [['Mend it', second]]);
});
