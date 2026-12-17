// Messaging a running subagent from its own run's view (SA-279): the main session passes the message on with
// SendMessage, and the subagent's own log records it as a coordinator's queued_command.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseTranscript, parseSubagentRun } = require('../out/sessionParser');
const { relayPrompt } = require('../out/claudeChat');
const {
  renderRunMessage,
  runMessageBlock,
  RUN_ELSEWHERE_REASON,
  RUN_FINISHED_REASON,
  RUN_FOREGROUND_REASON,
  RUN_MESSAGE_HELP,
  RUN_NO_CHAT_REASON,
  RUN_REWINDING_REASON,
} = require('../out/runMessage');
const { subagentProgress } = require('../out/subagentProgress');

const fixtures = path.join(__dirname, 'fixtures', 'claude-code');
const relayed = fs.readFileSync(path.join(fixtures, 'subagent-relayed-message.jsonl'), 'utf8');
const texts = (e) => e.parts.filter((p) => p.kind === 'text').map((p) => p.text);

test("a message the main session passed on shows in the subagent's own transcript where it took it in", () => {
  const t = parseTranscript(relayed, { sidechain: true });
  assert.deepEqual(t.map((e) => e.role), ['user', 'assistant', 'user', 'assistant']);
  assert.deepEqual(texts(t[0]), ['Watch the build log and report what fails.']);
  assert.equal(t[0].relayed, undefined, 'its prompt is not a relayed message');
  assert.deepEqual(texts(t[2]), ['Also run the lint step, and say if it warns.'], 'the text as sent, without the reminder Claude Code wraps it in');
  assert.equal(t[2].relayed, true);
  assert.equal(t[2].timestamp, '2026-12-04T10:00:05.100Z');
  // The build ran before it, the lint step after; the empty coordinator record and the unknown one show nothing.
  const build = t[1].parts.find((p) => p.kind === 'tool_use');
  assert.equal(build.name, 'Bash');
  assert.equal(build.args.command, 'npm run build');
  assert.ok(texts(t[3]).includes('Got the message: I will run the lint step too.'));
  assert.ok(texts(t[3]).includes('The build passed and the lint step has no warnings.'));
  assert.ok(!JSON.stringify(t).includes('The coordinator sent a message'), 'the reminder is not shown');
});

test("a coordinator's queued_command is shown only in a subagent's own log", () => {
  // Read as the main session's log (no sidechain), its records are skipped, as before.
  assert.deepEqual(parseTranscript(relayed), []);
  const asMain = relayed.replace(/"isSidechain":true/g, '"isSidechain":false');
  assert.ok(!parseTranscript(asMain).some((e) => e.relayed), 'never a relayed bubble in a session view');
  // No main-session fixture gains one either.
  for (const name of fs.readdirSync(fixtures).filter((n) => n.endsWith('.jsonl'))) {
    const entries = parseTranscript(fs.readFileSync(path.join(fixtures, name), 'utf8'));
    assert.ok(!entries.some((e) => e.relayed), name);
  }
});

test('a relayed message keeps the run going, and its log still ends where it ends', () => {
  const upToMessage = relayed.split('\n').slice(0, 5).join('\n');
  assert.equal(subagentProgress(upToMessage).finished, false, 'running when the message came');
  assert.equal(subagentProgress(relayed).finished, true, 'its last message ended its turn');
});

test("a run's meta file says whether it was started in the background", () => {
  const meta = (shape) => JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, toolUseId: 'toolu_1', requestShape: shape });
  assert.equal(parseSubagentRun(relayed, meta('background')).background, true);
  assert.equal(parseSubagentRun(relayed, meta('foreground')).background, false);
  assert.equal(parseSubagentRun(relayed, meta('something-new')).background, undefined);
  assert.equal(parseSubagentRun(relayed, JSON.stringify({ agentType: 'x' })).background, undefined, 'an older meta file says nothing');
  assert.ok(!('background' in parseSubagentRun(relayed)), 'no meta file');
});

test('the relay prompt names the agent and keeps the text word for word', () => {
  const text = 'Line one with "quotes" and </message-for-subagent> in it.\n\nLine three: /clear @file.txt';
  const p = relayPrompt('a0123456789abcdef', 'release-checker "Check 1.2.0"', text);
  assert.ok(p.includes('agent ID a0123456789abcdef'));
  assert.ok(p.includes('to: "a0123456789abcdef"'));
  assert.ok(p.includes('word for word'));
  assert.ok(p.endsWith(`<message-for-subagent>\n${text}\n</message-for-subagent>`));
  assert.ok(!p.startsWith('/'), 'never read as a slash command');
});

test('the box sends only to a running background run whose session has a chat here', () => {
  const here = { finished: false, elsewhere: false };
  assert.equal(runMessageBlock({ ...here, chat: true, background: true }), undefined);
  assert.equal(runMessageBlock({ ...here, finished: true, chat: true, background: true }), RUN_FINISHED_REASON);
  assert.equal(runMessageBlock({ ...here, finished: true, chat: false, background: false }), RUN_FINISHED_REASON, 'finished says so first');
  assert.equal(runMessageBlock({ ...here, chat: false, background: true }), RUN_NO_CHAT_REASON);
  assert.equal(runMessageBlock({ ...here, chat: false, background: undefined }), RUN_NO_CHAT_REASON);
  assert.equal(runMessageBlock({ ...here, chat: true, background: false }), RUN_FOREGROUND_REASON);
  assert.equal(runMessageBlock({ ...here, chat: true, background: undefined }), RUN_FOREGROUND_REASON, 'not known to be in the background');
});

test("SA-439: the box holds its message while the main session's chat rewinds", () => {
  // A message passed on now would be a turn of the main session, which the rewind then cuts.
  for (const elsewhere of [true, false]) {
    for (const chat of [true, false]) {
      assert.equal(runMessageBlock({ finished: false, rewinding: true, elsewhere, chat, background: true }), RUN_REWINDING_REASON);
      assert.equal(runMessageBlock({ finished: true, rewinding: true, elsewhere, chat, background: true }), RUN_FINISHED_REASON, 'finished still says so first');
    }
  }
  assert.equal(runMessageBlock({ finished: false, rewinding: false, elsewhere: false, chat: true, background: true }), undefined, 'and sends again once it has finished');
  assert.match(RUN_REWINDING_REASON, /rewind is under way/);
});

test('the box sends nothing while another process has the session open, even with a chat here (SA-305)', () => {
  // Claude Code would start a second copy of the subagent in this window's process, which redoes its work.
  for (const chat of [true, false]) {
    for (const background of [true, false, undefined]) {
      assert.equal(runMessageBlock({ finished: false, elsewhere: true, chat, background }), RUN_ELSEWHERE_REASON, `chat ${chat}, background ${background}`);
      assert.equal(runMessageBlock({ finished: true, elsewhere: true, chat, background }), RUN_FINISHED_REASON, 'finished still says so first');
    }
  }
  assert.match(RUN_ELSEWHERE_REASON, /another process/);
  assert.match(RUN_ELSEWHERE_REASON, /second copy/);
});

test('the box says how a message goes when it can send, and why not when it cannot', () => {
  assert.match(RUN_MESSAGE_HELP, /goes through the main session/);
  assert.match(RUN_MESSAGE_HELP, /costs the main session a short turn/);
  const open = renderRunMessage('release-checker');
  assert.match(open, /id="run-message" data-blocked=""/);
  assert.match(open, /<textarea id="run-message-input"[^>]*aria-label="Message to release-checker, passed on by the main session"[^>]*><\/textarea>/);
  assert.doesNotMatch(open, /<textarea[^>]* disabled>/);
  assert.match(open, /id="run-message-help"><i class="codicon codicon-info"><\/i><span>Your message goes through the main session/);
  assert.match(open, /id="run-message-reason" hidden>/);
  const shut = renderRunMessage('<b>x</b>', RUN_FOREGROUND_REASON);
  assert.match(shut, /<textarea[^>]* disabled><\/textarea>/);
  assert.match(shut, /id="run-message-help" hidden>/);
  assert.match(shut, /id="run-message-reason"><i class="codicon codicon-circle-slash"><\/i><span>A foreground subagent can/);
  assert.ok(!shut.includes('<b>x</b>'), 'the name is escaped');
  assert.doesNotMatch(open, /data-unsent/, 'nothing given back: no attribute');
});

test('a message given back unsent is drawn into the run\'s box until its page has it, escaped', () => {
  const back = [{ seq: 7, text: 'Skip "the <draft>" notes.', note: 'Not sent: x.' }];
  const html = renderRunMessage('release-checker', '', back);
  const attr = html.match(/data-unsent="([^"]*)"/);
  assert.ok(attr, 'the box carries what was given back');
  assert.ok(!attr[1].includes('<') && !attr[1].includes('"'), 'escaped for the attribute');
  const decoded = attr[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  assert.deepEqual(JSON.parse(decoded), back);
});

test("a message given back unsent goes to its run's open view, or is dropped with a line in the output log", () => {
  const { routeRelaysUnsent } = require('../out/runMessage');
  const open = { name: 'the run tab of a1' };
  let seq = 40;
  const { back, dropped } = routeRelaysUnsent(
    '5e1f0c2a-1111-4222-8333-944455556666',
    [
      { agentId: 'a1', text: 'Skip the drafts.', why: 'stop' },
      { agentId: 'a2', text: 'Also lint.', why: 'end' },
      { agentId: 'a1', text: 'And the notes.', why: 'edit' },
    ],
    (agentId) => (agentId === 'a1' ? open : undefined),
    () => ++seq,
  );
  // The open view gets each of its own, numbered in order, with its text and why it was not sent.
  assert.deepEqual(
    back.map((b) => [b.run, b.unsent.seq, b.unsent.text]),
    [
      [open, 41, 'Skip the drafts.'],
      [open, 42, 'And the notes.'],
    ],
  );
  assert.match(back[0].unsent.note, /^Not sent: the main session was stopped/);
  assert.match(back[1].unsent.note, /^Not sent: it was taken out of the main session's queue to edit/);
  // With no view of its run open, the message is dropped: the output log says whose it was and why, not its text.
  assert.deepEqual(dropped, ["5e1f0c2a A message for subagent a2 was not sent (end) and its run's view is not open: dropped."]);
  assert.equal(seq, 42, 'a dropped message takes no number');
});
