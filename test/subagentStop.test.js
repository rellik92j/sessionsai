// Stopping one running subagent (SA-280): what the logs record for a stopped run, when Stop is offered, and its markup.
// The stop_task line and stopTask are in claudeChat.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseTranscript, parseSubagentRun, isUserInterrupt } = require('../out/sessionParser');
const { readSubagentRuns } = require('../out/sessionStore');
const { subagentProgress } = require('../out/subagentProgress');
const { collectInsights } = require('../out/insights');
const { renderLiveNotice } = require('../out/liveSessions');
/** Who has the session open, for renderLiveNotice: the other processes, else this window's chat, and every holder. */
const at = (elsewhere, own) => ({ elsewhere, own, holders: own ? [...elsewhere, own] : elsewhere });
const {
  stopBlock,
  stopButtonHtml,
  stopConfirm,
  stopName,
  stopNotRunningNote,
  renderRunMessage,
  renderRunStop,
  RUN_ELSEWHERE_REASON,
  STOP_FINISHED_REASON,
  STOP_NO_CHAT_REASON,
  STOP_TITLE,
} = require('../out/runMessage');

const SESSION = '5a0f0280-1111-4222-8333-944455556666';
const dir = path.join(__dirname, 'fixtures', 'claude-code', 'subagent-stopped');
const mainLog = path.join(dir, `${SESSION}.jsonl`);
const sub = (id, ext = 'jsonl') => path.join(dir, SESSION, 'subagents', `agent-${id}.${ext}`);
const FG = 'a5f0000000000001';
const BG = 'a5f0000000000002';
const NESTED = 'a5f0000000000003';
const read = (f) => fs.readFileSync(f, 'utf8');

test("a stopped run's own log reads as ended and stopped, not still running", () => {
  for (const id of [FG, BG, NESTED]) {
    const log = read(sub(id));
    const p = subagentProgress(log);
    assert.equal(p.finished, true, id);
    assert.equal(p.stopped, true, id);
    // Up to the row before the stop row, it was still running.
    const lines = log.split('\n').filter(Boolean);
    assert.equal(subagentProgress(lines.slice(0, -1).join('\n')).finished, false, `${id} before its stop row`);
  }
  // Taken up again after the stop (SendMessage resumes an ended run), it runs, and is no longer stopped.
  const resumed = JSON.stringify({ isSidechain: true, type: 'assistant', message: { id: 'm9', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'ls' } }], stop_reason: 'tool_use' } });
  const p = subagentProgress(`${read(sub(FG))}${resumed}\n`);
  assert.equal(p.finished, false);
  assert.equal(p.stopped, undefined);
});

test("only Claude Code's own stop row counts, not a tool result or a prompt that mentions it", () => {
  assert.equal(isUserInterrupt({ type: 'user', message: { content: '[Request interrupted by user for tool use]' } }), true);
  assert.equal(isUserInterrupt({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }), true);
  assert.equal(isUserInterrupt({ type: 'user', message: { content: [{ type: 'tool_result', content: '[Request interrupted by user for tool use]' }] } }), false);
  assert.equal(isUserInterrupt({ type: 'user', message: { content: 'Why was the [Request interrupted by user] row there?' } }), false);
  assert.equal(isUserInterrupt({ type: 'assistant', message: { content: '[Request interrupted by user]' } }), false);
  assert.equal(isUserInterrupt(null), false);
});

test('a stopped run has no reply, whatever it wrote last, and says it was stopped: meta flag or its log alone', () => {
  const fg = parseSubagentRun(read(sub(FG)), read(sub(FG, 'meta.json')));
  assert.equal(fg.stopped, true);
  assert.equal(fg.reply, undefined, '"Starting the first sleep." was no reply');
  assert.equal(fg.prompt, 'Run sleep 10 three times.');
  // A run stopped because its parent was has no meta flag: its log's stop row says it.
  const nested = parseSubagentRun(read(sub(NESTED)), read(sub(NESTED, 'meta.json')));
  assert.equal(nested.stopped, true);
  assert.equal(nested.reply, undefined);
  // The meta flag alone says it too, and a meta file that says it finished does not.
  const plain = '{"isSidechain":true,"type":"user","message":{"role":"user","content":"Go."}}\n';
  assert.equal(parseSubagentRun(plain, '{"stoppedByUser":true}').stopped, true);
  assert.equal(parseSubagentRun(plain, '{"finished":true}').stopped, undefined);
});

test("the main session's cards say a foreground and a background run were stopped", async () => {
  const runs = await readSubagentRuns(mainLog, SESSION);
  const entries = parseTranscript(read(mainLog), { sessionId: SESSION, subagents: runs });
  const cards = entries.filter((e) => e.role === 'subagent');
  const fg = cards.find((e) => e.subagent.agentId === FG);
  const bg = cards.find((e) => e.subagent.agentId === BG);
  assert.equal(fg.subagent.stopped, true);
  assert.deepEqual(fg.parts, [], 'no reply on the card');
  assert.equal(bg.subagent.stopped, true);
  assert.equal(bg.subagent.background, true);
  assert.deepEqual(bg.parts, []);
  // The killed notification is no prompt of the user's, and the nested run is not one of the main session's cards.
  assert.ok(!entries.some((e) => e.role === 'user' && e.parts.some((p) => /task-notification/.test(p.text ?? ''))));
  assert.ok(!cards.some((e) => e.subagent.agentId === NESTED));
  // With no run logs at all, the foreground call's result alone says it was stopped.
  const bare = parseTranscript(read(mainLog), { sessionId: SESSION, subagents: [{ toolUseId: 'toolu_STFG', agentId: FG, prompt: 'Run sleep 10 three times.', reply: 'Starting the first sleep.' }] });
  const card = bare.find((e) => e.role === 'subagent' && e.subagent.agentId === FG);
  assert.equal(card.subagent.stopped, true);
  assert.deepEqual(card.parts, []);
  // Both still count as the session's subagents.
  const insights = collectInsights(entries);
  assert.deepEqual(insights.subagents.map((a) => a.agentId).sort(), [FG, BG]);
});

test('no existing fixture gains a stopped card', () => {
  const fixtures = path.join(__dirname, 'fixtures', 'claude-code');
  for (const name of fs.readdirSync(fixtures).filter((n) => n.endsWith('.jsonl'))) {
    const entries = parseTranscript(read(path.join(fixtures, name)));
    assert.ok(!entries.some((e) => e.subagent?.stopped), name);
  }
});

test('Stop is offered for a running run whose session has a chat here, foreground or background', () => {
  assert.equal(stopBlock({ finished: false, elsewhere: false, chat: true }), undefined);
  assert.equal(stopBlock({ finished: true, elsewhere: false, chat: true }), STOP_FINISHED_REASON);
  assert.equal(stopBlock({ finished: false, elsewhere: false, chat: false }), STOP_NO_CHAT_REASON);
  assert.equal(stopBlock({ finished: true, elsewhere: false, chat: false }), STOP_FINISHED_REASON, 'finished says more than where it runs');
});

test("Stop is off while another process has the session open, with its box's reason (SA-305)", () => {
  assert.equal(stopBlock({ finished: false, elsewhere: true, chat: true }), RUN_ELSEWHERE_REASON, 'a chat here as well does not stop it');
  assert.equal(stopBlock({ finished: false, elsewhere: true, chat: false }), RUN_ELSEWHERE_REASON, 'where it runs, before that no chat is here');
  assert.equal(stopBlock({ finished: true, elsewhere: true, chat: true }), STOP_FINISHED_REASON, 'finished still says so first');
  assert.match(RUN_ELSEWHERE_REASON, /messaged or stopped from there/);
});

test('the confirm names the subagent, and its button is the only way on', () => {
  assert.equal(stopName('reviewer', 'Check the diff'), 'reviewer "Check the diff"');
  assert.equal(stopName('general-purpose', 'Count the notes'), 'subagent "Count the notes"');
  assert.equal(stopName(undefined, ''), 'subagent');
  const c = stopConfirm(stopName('reviewer', 'Check the diff'));
  assert.equal(c.message, 'Stop the reviewer "Check the diff"?');
  assert.match(c.detail, /main session carries on/);
  assert.match(c.detail, /subagents it started/);
  assert.equal(c.button, 'Stop Subagent');
  assert.equal(c.keep, 'Keep It Running');
  assert.equal(stopNotRunningNote('subagent "Count the notes"'), 'The subagent "Count the notes" had already finished, so there was nothing to stop.');
});

test('the Stop buttons: icon and label on the card, icon only on the rows, disabled while stopping, escaped', () => {
  const card = stopButtonHtml('a1', 'subagent "Count"', 'card');
  assert.match(card, /class="subagent-stop" data-cmd="stopSubagent" data-arg="a1"/);
  assert.match(card, /codicon-debug-stop"><\/i><span>Stop<\/span>/);
  assert.match(card, /aria-label="Stop subagent &quot;Count&quot;"/);
  assert.ok(card.includes(`title="${STOP_TITLE}"`));
  assert.doesNotMatch(card, /disabled/);
  const row = stopButtonHtml('a1', 'subagent', 'row');
  assert.match(row, /class="icon-btn side-stop"/);
  assert.doesNotMatch(row, /<span>/);
  assert.match(stopButtonHtml('a1', 'subagent', 'notice'), /class="icon-btn live-stop"/);
  const stopping = stopButtonHtml('a1', 'subagent', 'card', true);
  assert.match(stopping, /class="subagent-stop stopping"/);
  assert.match(stopping, / disabled>/);
  assert.match(stopping, /Stopping…/);
  assert.match(stopButtonHtml('x"><b>', 'n', 'row'), /data-arg="x&quot;&gt;&lt;b&gt;"/);
});

test("a run's own view has a Stop beside Send: off with the reason, or on", () => {
  const off = renderRunStop({ blocked: STOP_NO_CHAT_REASON, agentId: 'a1' });
  assert.match(off, /id="run-stop" data-agent="a1"/);
  assert.match(off, /aria-disabled="true"/);
  assert.ok(off.includes(`title="${STOP_NO_CHAT_REASON}"`), 'the reason is its tooltip');
  const on = renderRunStop({ blocked: '', agentId: 'a1' });
  assert.match(on, /aria-disabled="false"/);
  assert.match(on, /Stop subagent/);
  assert.match(renderRunStop({ blocked: '', stopping: true, agentId: 'a1' }), /aria-disabled="true".*Stopping…/);
  // In the box, before Send; a foreground run's box cannot send, but its Stop works.
  const box = renderRunMessage('Subagent', 'cannot send', [], { blocked: '', agentId: 'a1' });
  assert.ok(box.indexOf('id="run-stop"') < box.indexOf('id="run-message-send"'));
  assert.match(box, /id="run-stop"[^>]*aria-disabled="false"/);
  // With no stop state given, it is off as finished.
  assert.match(renderRunMessage('Subagent'), /id="run-stop"[^>]*aria-disabled="true"/);
});

test("the Live notice's Stop sits after the chip and before Open run, only when it can be stopped from here", () => {
  const own = { pid: 1, sessionId: SESSION };
  const tasks = [{ kind: 'agent', id: BG, description: 'Sleep in the background', since: 0 }, { kind: 'shell', id: 'b1', description: 'npm run watch', since: 0 }];
  const can = renderLiveNotice(at([], own), tasks, new Map([[BG, { step: 'Bash: sleep 10', model: 'claude-haiku-4-5', stop: 'can', name: 'sleeper "Sleep in the background"' }]]), 1000);
  const row = [...can.matchAll(/<li class="live-task">[\s\S]*?<\/li>/g)].map((m) => m[0]).find((r) => r.includes('codicon-hubot'));
  assert.ok(row.indexOf('subagent-model') < row.indexOf('live-stop') && row.indexOf('live-stop') < row.indexOf('live-open'), row);
  assert.match(row, /aria-label="Stop sleeper &quot;Sleep in the background&quot;"/);
  assert.equal((can.match(/live-stop/g) || []).length, 1, 'a background shell has none');
  assert.doesNotMatch(renderLiveNotice(at([], own), tasks, new Map([[BG, { step: 'x' }]]), 1000), /live-stop/);
  assert.match(renderLiveNotice(at([], own), tasks, new Map([[BG, { stop: 'stopping' }]]), 1000), /live-stop stopping"[^>]* disabled/);
});

test("a run's view finds the runs it started itself, by the parentAgentId in their meta files, as cards (SA-295)", async () => {
  const { readNestedRuns } = require('../out/sessionStore');
  const nested = await readNestedRuns(mainLog, SESSION, FG);
  assert.deepEqual(nested.map((r) => r.agentId), [NESTED]);
  assert.equal(nested[0].file, sub(NESTED));
  assert.equal(nested[0].stopped, true);
  assert.deepEqual(await readNestedRuns(mainLog, SESSION, BG), [], 'a run that started none');
  assert.deepEqual(await readNestedRuns(path.join(dir, 'missing.jsonl'), 'missing', FG), [], 'no subagents folder');
  // The parent's log with its Agent call and no result yet, as while the nested run goes on: its card carries the
  // nested run's agent id, which its Stop and Open run need, and the run counts among the view's subagents.
  const rec = (o) => JSON.stringify({ isSidechain: true, agentId: FG, sessionId: SESSION, timestamp: '2026-12-04T09:00:04.000Z', ...o });
  const log = [
    rec({ type: 'user', message: { role: 'user', content: 'Run sleep 10 three times.' } }),
    rec({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_NESTED', name: 'Agent', input: { subagent_type: 'sleeper', description: 'Sleep once', prompt: 'Sleep.' } }] } }),
  ].join('\n');
  const entries = parseTranscript(log, { sidechain: true, sessionId: SESSION, subagents: nested });
  const card = entries.find((e) => e.role === 'subagent');
  assert.equal(card.subagent.agentId, NESTED);
  assert.equal(card.subagent.toolUseId, 'toolu_NESTED');
  const insights = collectInsights(entries);
  assert.deepEqual(insights.subagents, [{ type: 'sleeper', description: 'Sleep once', callId: 'toolu_NESTED', agentId: NESTED, pending: true }]);
  // Without the runs, as before: the card has no agent id, so nothing on it to open or stop.
  assert.equal(parseTranscript(log, { sidechain: true }).find((e) => e.role === 'subagent')?.subagent.agentId, undefined);
});
