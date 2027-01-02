// Copilot CLI subagent runs (SA-343): the records a run writes (`agentId`, inline in the session's events.jsonl) stay
// out of the main transcript, each run shows as a card after its `task` call, and its own view can be opened. The
// fixture has Copilot CLI 1.0.123's record shapes with synthetic text and ids.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { findCopilotSubagentRun, parseCopilotSession, parseCopilotTranscript } = require('../out/copilotCliParser');
const { collectInsights } = require('../out/insights');
const { CopilotLive } = require('../out/copilotChat');

const file = path.join(__dirname, 'fixtures', 'copilot-cli-subagents', 'events.jsonl');
const text = fs.readFileSync(file, 'utf8');
const SYNC = 'a0000001-0000-4000-8000-000000000001';
const STOPPED = 'a0000002-0000-4000-8000-000000000002';
const BACKGROUND = 'a0000003-0000-4000-8000-000000000003';
const FAILED = 'a0000004-0000-4000-8000-000000000004';
const NESTED = 'a0000005-0000-4000-8000-000000000005';
const RUNNING = 'a0000006-0000-4000-8000-000000000006';

const jsonl = (...recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const textOf = (e) => e.parts.map((p) => (p.kind === 'text' ? p.text : '')).join('');
const cards = (entries) => entries.filter((e) => e.role === 'subagent');

test('a subagent\'s records stay out of the main transcript: no user bubble for its prompt, no tool calls of its own', () => {
  const entries = parseCopilotTranscript(text);
  const users = entries.filter((e) => e.role === 'user').map(textOf);
  assert.deepEqual(users, ['Find where the parser reads lines', 'Run the slow check in a subagent', 'Check the docs in the background, and fix the typo']);
  const tools = entries.flatMap((e) => e.parts).filter((p) => p.kind === 'tool_use').map((p) => p.id);
  // The main agent's `task` calls only: not the subagents' grep and bash, nor the nested run's task call.
  assert.deepEqual(tools, ['call_sync', 'call_stop', 'call_bg', 'call_fail', 'call_live']);
  assert.ok(!entries.some((e) => e.role === 'assistant' && /Let me search|No broken links in docs\.$|The link works/.test(textOf(e))));
});

test('each run is a card right after the call that started it, with its prompt and reply', () => {
  const entries = parseCopilotTranscript(text);
  assert.deepEqual(
    entries.map((e) => e.role),
    ['user', 'assistant', 'subagent', 'assistant', 'user', 'assistant', 'subagent', 'user', 'assistant', 'subagent', 'subagent', 'assistant', 'subagent'],
  );
  const [sync, stopped, background, failed, running] = cards(entries);
  assert.deepEqual(sync.subagent, {
    name: 'explore',
    description: 'Find the line reader',
    prompt: 'Find the function that reads the log one line at a time.',
    toolUseId: 'call_sync',
    agentId: SYNC,
  });
  assert.equal(textOf(sync), 'readLine in src/reader.ts reads one line at a time.');
  // A foreground card is dated when the run ended.
  assert.equal(sync.timestamp, '2026-12-01T10:00:04.030Z');
  // A built-in agent's card has no name of its own ("Subagent"), as Claude Code's.
  assert.equal(stopped.subagent.name, undefined);
  assert.equal(stopped.subagent.stopped, true);
  assert.deepEqual(stopped.parts, []);
  // A background launch: its card marks the launch, and shows the run's last message once it ended.
  assert.equal(background.subagent.background, true);
  assert.equal(background.timestamp, '2026-12-01T10:02:01.100Z');
  assert.equal(textOf(background), 'No broken links in docs.');
  assert.equal(textOf(failed), 'The subagent failed: Model limit reached');
  assert.equal(failed.subagent.stopped, undefined);
  // Still running: no reply yet.
  assert.equal(running.subagent.agentId, RUNNING);
  assert.deepEqual(running.parts, []);
});

test('progress per run: tokens, tool calls, step, model and effort, and whether it ended', () => {
  const progress = new Map();
  parseCopilotTranscript(text, { progress });
  assert.deepEqual([...progress.keys()].sort(), [SYNC, STOPPED, BACKGROUND, FAILED, NESTED, RUNNING].sort());
  assert.deepEqual(progress.get(SYNC), {
    inputTokens: 4600,
    outputTokens: 50,
    latestTokens: 2620,
    toolUses: 1,
    step: 'Writing…',
    finished: true,
    // The model the run's requests ran on, not subagent.started's.
    model: 'mai-code-2-flash',
    effort: 'high',
  });
  assert.equal(progress.get(STOPPED).stopped, true);
  assert.equal(progress.get(STOPPED).finished, true);
  assert.equal(progress.get(RUNNING).finished, false);
  assert.equal(progress.get(RUNNING).step, 'bash: npm run build -- --watch');
});

test("a run's own view: its prompt, its messages and tool calls, and the runs it started itself", () => {
  const entries = parseCopilotTranscript(text, { agentId: BACKGROUND });
  assert.deepEqual(entries.map((e) => e.role), ['user', 'assistant', 'subagent', 'assistant']);
  assert.equal(textOf(entries[0]), 'Read the docs folder for broken links.');
  // Its prompt is the main agent's brief: no prompt figure.
  assert.equal(entries[0].turn, undefined);
  assert.deepEqual(entries[2].subagent, { name: 'explore', description: 'Check one link', prompt: 'Check the link in guide.md.', toolUseId: 'call_nested', agentId: NESTED });
  assert.equal(textOf(entries[2]), 'The link works.');
  assert.equal(textOf(entries[3]), 'No broken links in docs.');
  const sync = parseCopilotTranscript(text, { agentId: SYNC });
  assert.deepEqual(sync.map((e) => e.role), ['user', 'assistant']);
  assert.equal(sync[1].parts.find((p) => p.kind === 'tool_use').result.text, 'src/reader.ts:12: function readLine()');
  // An id the log does not name: nothing.
  assert.deepEqual(parseCopilotTranscript(text, { agentId: 'nope' }), []);
});

test('Session details lists every run with its agent type, its Open run, and whether it ran in the background', () => {
  const ins = collectInsights(parseCopilotTranscript(text));
  assert.deepEqual(ins.subagents, [
    { type: 'explore', description: 'Find the line reader', callId: 'call_sync', agentId: SYNC },
    { type: 'general-purpose', description: 'Run the slow check', callId: 'call_stop', agentId: STOPPED },
    { type: 'general-purpose', description: 'Check the docs', callId: 'call_bg', agentId: BACKGROUND, background: true, replied: true },
    { type: 'general-purpose', description: 'Fix the typo', callId: 'call_fail', agentId: FAILED },
    { type: 'general-purpose', description: 'Watch the build', callId: 'call_live', agentId: RUNNING, pending: true },
  ]);
  // The subagents' tool calls are theirs, not the main agent's.
  assert.deepEqual(ins.tools.map((t) => t.name), ['task']);
  assert.deepEqual(ins.prompts.map((p) => p.text.slice(0, 12)), ['Find where t', 'Run the slow', 'Check the do']);
});

test('findCopilotSubagentRun: the run for its own tab, a nested one too', () => {
  assert.deepEqual(findCopilotSubagentRun(text, file, SYNC), {
    agentId: SYNC,
    file,
    agentType: 'explore',
    isBuiltIn: false,
    toolUseId: 'call_sync',
    description: 'Find the line reader',
    prompt: 'Find the function that reads the log one line at a time.',
  });
  const bg = findCopilotSubagentRun(text, file, BACKGROUND);
  assert.equal(bg.background, true);
  assert.equal(bg.isBuiltIn, true);
  assert.equal(findCopilotSubagentRun(text, file, NESTED).toolUseId, 'call_nested');
  assert.equal(findCopilotSubagentRun(text, file, 'a-missing-id'), undefined);
});

test("session metadata: a subagent's prompt is no prompt of the session and its model not the session's", () => {
  const s = parseCopilotSession(text, file, 'f0000000-0000-4000-8000-00000000a343', '');
  assert.equal(s.promptCount, 3);
  assert.equal(s.firstPrompt, 'Find where the parser reads lines');
  assert.equal(s.lastPrompt, 'Check the docs in the background, and fix the typo');
  assert.equal(s.model, 'gpt-6-luna');
  // What the subagents said is still found by search, as the transcript shows it.
  assert.match(s.searchText, /No broken links in docs/);
});

test("prompt figures count the main agent's requests only", () => {
  const first = parseCopilotTranscript(text).find((e) => e.role === 'user');
  assert.equal(first.turn.requests, 1);
});

test('a task call with no subagent.started (an older log): a card from the call, tied to the run its telemetry names', () => {
  const rec = (type, data, extra = {}) => ({ type, data, timestamp: '2026-12-01T10:00:00.000Z', ...extra });
  const call = { toolCallId: 'c1', name: 'task', arguments: { description: 'Read it', prompt: 'Read the reader' }, type: 'function' };
  const base = [
    rec('user.message', { content: 'Go' }),
    rec('assistant.message', { content: '', toolRequests: [call] }),
    rec('user.message', { content: 'Read the reader', source: 'agent-s' }, { agentId: 'old-agent' }),
    rec('assistant.message', { content: 'Read it.', toolRequests: [] }, { agentId: 'old-agent' }),
  ];
  const plain = parseCopilotTranscript(jsonl(...base, rec('tool.execution_complete', { toolCallId: 'c1', success: true, result: { content: 'Read it.' } })));
  assert.deepEqual(plain.map((e) => e.role), ['user', 'assistant', 'subagent']);
  assert.equal(textOf(plain[2]), 'Read it.');
  assert.equal(plain[2].subagent.prompt, 'Read the reader');
  // No telemetry: the one run given the call's prompt is its run, so it has Open run.
  assert.equal(plain[2].subagent.agentId, 'old-agent');
  const named = parseCopilotTranscript(
    jsonl(...base, rec('tool.execution_complete', { toolCallId: 'c1', success: true, result: { content: 'Read it.' }, toolTelemetry: { restrictedProperties: { agent_id: 'old-agent' } } })),
  );
  assert.equal(cards(named)[0].subagent.agentId, 'old-agent');
  // Nothing ties them (no telemetry, another prompt): a card from the call, with no Open run.
  const other = [...base];
  other[2] = rec('user.message', { content: 'Something else', source: 'agent-s' }, { agentId: 'old-agent' });
  const untied = parseCopilotTranscript(jsonl(...other, rec('tool.execution_complete', { toolCallId: 'c1', success: true, result: { content: 'Read it.' } })));
  assert.equal(cards(untied)[0].subagent.agentId, undefined);
  assert.equal(cards(untied)[0].subagent.prompt, 'Read the reader');
});

test('an older log: the card comes right after its call, before what the main agent wrote after the run returned', () => {
  const at = (s) => `2026-12-01T10:00:0${s}.000Z`;
  const rec = (type, data, s, extra = {}) => ({ type, data, timestamp: at(s), ...extra });
  const task = (id, prompt) => ({ toolCallId: id, name: 'task', arguments: { description: prompt, prompt }, type: 'function' });
  const done = (id, text) => rec('tool.execution_complete', { toolCallId: id, success: true, result: { content: text } }, 5);
  const view = { toolCallId: 'v1', name: 'view', arguments: { path: 'a.ts' }, type: 'function' };
  const run = (agentId, prompt, reply) => [
    rec('user.message', { content: prompt, source: 'agent-s' }, 2, { agentId }),
    rec('assistant.message', { content: reply, toolRequests: [] }, 3, { agentId }),
  ];
  const final = rec('assistant.message', { content: 'Main agent final answer.', toolRequests: [] }, 6);
  const shape = (entries) => entries.map((e) => `${e.role}:${e.parts.map((p) => (p.kind === 'text' ? p.text : p.id)).join('|')}`);

  // The result comes, then the main agent answers in the same entry the call was in.
  const one = parseCopilotTranscript(
    jsonl(rec('user.message', { content: 'Go' }, 0), rec('assistant.message', { content: 'Looking.', toolRequests: [view, task('c1', 'Read it')] }, 1), ...run('a1', 'Read it', 'Read it.'), done('c1', 'Read it.'), final),
  );
  assert.deepEqual(shape(one), ['user:Go', 'assistant:Looking.|v1|c1', 'subagent:Read it.', 'assistant:Main agent final answer.']);
  assert.equal(one[3].timestamp, at(6));

  // Only subagent.completed ties the run to its call, after the result and the main agent's later text.
  const late = parseCopilotTranscript(
    jsonl(
      rec('user.message', { content: 'Go' }, 0),
      rec('assistant.message', { content: '', toolRequests: [task('c1', 'Read it')] }, 1),
      ...run('a1', 'Read this', 'Read it.'),
      done('c1', 'Read it.'),
      final,
      rec('subagent.completed', { toolCallId: 'c1', agentDisplayName: 'Read it' }, 7, { agentId: 'a1' }),
    ),
  );
  assert.deepEqual(shape(late), ['user:Go', 'assistant:c1', 'subagent:Read it.', 'assistant:Main agent final answer.']);
  assert.equal(cards(late)[0].subagent.agentId, 'a1');

  // Two runs started in one message stay side by side after it, and the later answer after both.
  const two = parseCopilotTranscript(
    jsonl(
      rec('user.message', { content: 'Go' }, 0),
      rec('assistant.message', { content: '', toolRequests: [task('c1', 'First'), task('c2', 'Second')] }, 1),
      ...run('a1', 'First', 'One.'),
      ...run('a2', 'Second', 'Two.'),
      done('c1', 'One.'),
      done('c2', 'Two.'),
      final,
    ),
  );
  assert.deepEqual(shape(two), ['user:Go', 'assistant:c1|c2', 'subagent:One.', 'subagent:Two.', 'assistant:Main agent final answer.']);
  assert.deepEqual(cards(two).map((c) => c.subagent.agentId), ['a1', 'a2']);
});

test('unknown record types, malformed lines and half-written subagent records are skipped, never thrown', () => {
  const lines = text.split('\n');
  for (let cut = 0; cut < lines.length; cut += 3) {
    const partial = lines.slice(0, cut).join('\n') + '\n' + (lines[cut] ?? '').slice(0, 25);
    assert.doesNotThrow(() => parseCopilotTranscript(partial));
    assert.doesNotThrow(() => parseCopilotTranscript(partial, { agentId: BACKGROUND, progress: new Map() }));
  }
  const odd = jsonl(
    { type: 'subagent.started', data: null, agentId: 'x' },
    { type: 'subagent.completed', data: { toolCallId: 42 }, agentId: 'x' },
    { type: 'subagent.started', data: { toolCallId: 'nowhere' } },
    { type: 'assistant.message', data: { toolRequests: 'no' }, agentId: 'x' },
    { type: 'tool.execution_complete', data: { toolCallId: 'nowhere', success: false, error: 'boom' }, agentId: 'x' },
  );
  assert.deepEqual(parseCopilotTranscript(odd), []);
});

test("Chat here's live reply leaves a subagent's streamed records out", () => {
  const live = new CopilotLive();
  assert.equal(live.applyCopilot({ type: 'assistant.message_delta', data: { messageId: 'sm1', deltaContent: 'sub text' }, agentId: SYNC }), false);
  assert.equal(live.applyCopilot({ type: 'tool.execution_start', data: { toolCallId: 'call_grep', toolName: 'grep' }, agentId: SYNC }), false);
  assert.equal(live.applyCopilot({ type: 'assistant.message_delta', data: { messageId: 'm1', deltaContent: 'main text' } }), true);
});
