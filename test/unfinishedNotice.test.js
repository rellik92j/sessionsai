// Claude Code started again on a session whose background agents hadn't finished logs a notice about them, which the
// transcript shows as a line of its own (SA-896). It is no prompt: everything else reads the log as if it weren't there.
// Fixtures: record shapes from Claude Code 2.1.337 and 2.1.358, text, ids and paths made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript, parseSession, rewoundRecords, startsTurn, unfinishedNotice } = require('../out/sessionParser');
const { collectHandoffFacts } = require('../out/handoff');
const { runningTasks } = require('../out/liveSessions');
const { activateWithSidebar, deactivateBundle } = require('./helpers/activation');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', name), 'utf8');
const recordsOf = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
const ONE = fixture('resume-unfinished-notice.jsonl');
// Its summary has no ids, so the one agent the log never launched ("Old run") can't be told by name.
const BATCH = fixture('resume-unfinished-notice-batched.jsonl');
// As 2.1.358 writes a batch: ids and escapes in the summary. The third agent's launch is not in the log.
const ESCAPED = fixture('resume-unfinished-notice-escaped.jsonl');
const FORK = fixture('fork-unfinished-notice.jsonl');
// Two agents and two commands cut off together: a notice for the agents, and one for the commands with a marker id.
const SHELLS = fixture('resume-unfinished-notice-shells.jsonl');
// The user pressed Stop while the agent ran. The next start says that it was stopped.
const STOPPED = fixture('resume-stopped-notice.jsonl');

const lines = (text, options) => parseTranscript(text, options).filter((e) => e.unfinished);
const text = (e) => e.parts.map((p) => p.text).join('');
const run = (agentId, description) => ({ agentId, description, prompt: 'Do it.', file: `agent-${agentId}.jsonl` });

test('the notice is one line where it was logged, for one agent, for several and in a fork', () => {
  const entries = parseTranscript(ONE);
  assert.deepEqual(entries.map((e) => e.role), ['user', 'assistant', 'subagent', 'assistant', 'system']);
  assert.deepEqual(entries.at(-1), {
    role: 'system',
    timestamp: '2026-12-05T11:00:04.400Z',
    parts: [{ kind: 'text', text: "1 background agent hadn't finished when Claude Code was started again: Sleep a while" }],
    unfinished: { total: 1, agents: [{ description: 'Sleep a while' }] },
  });
  for (const log of [ESCAPED, FORK]) {
    const all = parseTranscript(log);
    const at = all.findIndex((e) => e.unfinished);
    assert.deepEqual(all.slice(at - 1).map((e) => e.role), ['assistant', 'system', 'user', 'assistant'], 'between the last reply and the next prompt');
    assert.equal(lines(log).length, 1, 'once, for its enqueue and its record');
  }
  assert.deepEqual(lines(FORK)[0].unfinished, { total: 1, agents: [{ description: 'Draft the notes' }] });
});

test('each agent is named by its launch, its run or the summary, in that order; one with no name is only counted', () => {
  const [line] = lines(ESCAPED);
  assert.deepEqual(line.unfinished.agents.map((a) => a.description), ['Review the diff', 'Check <a> & "b"', 'Compare <old> & "new"']);
  assert.equal(text(line), '3 background agents hadn\'t finished when Claude Code was started again: Review the diff, Check <a> & "b", Compare <old> & "new"');
  assert.deepEqual([...unfinishedNotice(recordsOf(ESCAPED).find((r) => r.origin))], [
    ['a8960000000000001', 'Review the diff'],
    ['a8960000000000002', 'Check <a> & "b"'],
    ['a8960000000000003', 'Compare <old> & "new"'],
  ]);

  const [batch] = lines(BATCH);
  assert.deepEqual(batch.unfinished, { total: 3, agents: [{ description: 'Review the diff' }, { description: 'Draft the notes' }] });
  assert.match(text(batch), /: Review the diff, Draft the notes, and 1 more$/);
  const [known] = lines(BATCH, { subagents: [run('a3060000000000009', 'An old run')] });
  assert.deepEqual(known.unfinished.agents.at(-1), { description: 'An old run', agentId: 'a3060000000000009' });

  const alone = recordsOf(BATCH).filter((r) => r.origin?.kind === 'task-notification').slice(0, 1);
  assert.deepEqual(lines(jsonl(alone))[0].unfinished, { total: 3, agents: [] });
  assert.equal(text(lines(jsonl(alone))[0]), "3 background agents hadn't finished when Claude Code was started again");
});

test('an agent has its id, to open its run, only when the run was read', () => {
  const [line] = lines(ESCAPED, { subagents: [run('a8960000000000002', 'Check')] });
  assert.deepEqual(line.unfinished.agents.map((a) => a.agentId), [undefined, 'a8960000000000002', undefined]);
});

test('commands that were cut off and an agent the user stopped get no line, though their notices look the same', () => {
  const notices = (log) => recordsOf(log).filter((r) => r.origin).map((r) => r.message.content);
  for (const log of [SHELLS, STOPPED]) {
    assert.ok(notices(log).every((n) => n.includes('<status>stopped</status>') && !n.includes('<tool-use-id>')));
  }
  assert.equal(notices(SHELLS).length, 2);
  assert.deepEqual(lines(SHELLS).map((e) => e.unfinished), [{ total: 2, agents: [{ description: 'Review the diff' }, { description: 'Draft the notes' }] }], "the agents' only");
  const shellsOnly = jsonl(recordsOf(SHELLS).filter((r) => !r.message?.content.includes?.('2 background agents')));
  assert.equal(notices(shellsOnly).length, 1);
  assert.deepEqual(lines(shellsOnly), []);
  assert.deepEqual(lines(STOPPED), []);
  assert.deepEqual(runningTasks(STOPPED), [], 'nor is it listed as running');
});

test('no other notification gets the line', () => {
  const [record] = recordsOf(ONE).filter((r) => r.origin);
  const as = (change, rest = {}) => lines(jsonl([...recordsOf(ONE).filter((r) => !r.origin), { ...record, ...rest, message: { role: 'user', content: change(record.message.content) } }])).length;
  const summary = (s) => (c) => c.replace(/<summary>.*<\/summary>/, `<summary>${s}</summary>`);
  const status = (s) => (c) => c.replace('<status>stopped</status>', s && `<status>${s}</status>`);
  const same = (c) => c;
  assert.equal(as(same), 1);
  assert.equal(as((c) => [{ type: 'text', text: c }]), 1, 'as a text block');
  assert.equal(as((c) => status('completed')(summary('Agent "Sleep a while" finished')(c))), 0, 'completed');
  assert.equal(as((c) => status('completed')(summary('Agent "Sleep a while" is waiting on its own background work')(c))), 0, 'waiting');
  assert.equal(as((c) => status('failed')(summary('Agent "Sleep a while" failed')(c))), 0, 'failed');
  assert.equal(as((c) => status('failed')(summary('Background agent "Sleep a while" failed')(c))), 0, 'failed');
  assert.equal(as(summary('Background agent "Find why "sync" didn\'t finish" was stopped')), 0, 'stopped, with the words in its name');
  assert.equal(as(summary('Background agent "Find why "sync" didn\'t finish" didn\'t finish before the previous session ended')), 1, 'the words in its name too');
  assert.equal(as(summary("Background workflow didn't finish before the previous session ended")), 0, 'a workflow');
  assert.equal(as((c) => status('')(summary('Agent "Sleep a while" was resumed by the user')(c))), 0, 'resumed');
  assert.equal(as((c) => c.replace('</task-id>', '</task-id>\n<tool-use-id>toolu_1</tool-use-id>')), 0, "a shell's, or a real stop");
  assert.equal(as((c) => c.replace(/<task-id>.*<\/task-id>/, '')), 0, 'no agent');
  assert.equal(as(same, { origin: undefined }), 0, 'pasted');
  assert.equal(as(same, { origin: { kind: 'human' } }), 0, 'pasted');
  assert.equal(as((c) => `Look at this: ${c}`), 0, 'quoted');
});

test('it goes with the turns a rewind takes out', () => {
  const [u1, a1] = [
    { type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'One' } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { id: 'm1', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'First.' }] } },
  ];
  const second = [{ ...u1, uuid: 'u2', parentUuid: 'a1', message: { role: 'user', content: 'Two' } }, { ...a1, uuid: 'a2', parentUuid: 'u2', message: { ...a1.message, id: 'm2' } }];
  const notice = { ...recordsOf(ONE).find((r) => r.origin), uuid: 'n1', parentUuid: 'a2' };
  assert.equal(lines(jsonl([u1, a1, ...second, notice])).length, 1);
  const rewound = jsonl([u1, a1, ...second, notice, { type: 'last-prompt', rewound: true, cutUuid: 'u2' }, { ...u1, uuid: 'u3', parentUuid: 'a1', message: { role: 'user', content: 'Three' } }]);
  assert.deepEqual(parseTranscript(rewound).map((e) => [e.role, text(e)]), [['user', 'One'], ['assistant', 'First.'], ['system', 'Rewound: 1 later prompt left out of the conversation'], ['user', 'Three']]);
});

test('everything else reads the log as if the notice had no line: prompts, title, costs, handoff, rewind', () => {
  for (const log of [ONE, BATCH, ESCAPED, FORK, SHELLS]) {
    // The same record under an origin that gives it no line, as it was read before.
    const hidden = log.split('"origin":{"kind":"task-notification"').join('"origin":{"kind":"xask-notification"');
    assert.notEqual(hidden, log);
    assert.equal(lines(hidden).length, 0);
    assert.deepEqual(parseTranscript(log).filter((e) => !e.unfinished), parseTranscript(hidden));
    assert.deepEqual(parseSession(log, 'f', 'p', 'id'), parseSession(hidden, 'f', 'p', 'id'));
    assert.deepEqual(collectHandoffFacts(log), collectHandoffFacts(hidden));
    assert.deepEqual(rewoundRecords(log), rewoundRecords(hidden));
    assert.deepEqual(recordsOf(log).map(startsTurn), recordsOf(hidden).map(startsTurn));
  }
});

test('the page shows the line with each name, escaped, and a button only for a run it can open', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-unfinished-'));
  try {
    const projectsDir = path.join(root, 'claude');
    const dir = path.join(projectsDir, 'C--repo');
    const id = 'e8960000-1111-4222-8333-944455556666';
    const agentId = 'a8960000000000002';
    fs.mkdirSync(path.join(dir, id, 'subagents'), { recursive: true });
    // Without the prompt and reply after it, so that the line is the last thing in the conversation.
    const records = recordsOf(ESCAPED).slice(0, -2).map((r) => (r.cwd ? { ...r, cwd: root } : r));
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), jsonl(records));
    const common = { isSidechain: true, agentId, sessionId: id, cwd: root, timestamp: '2026-12-31T10:00:05.000Z' };
    fs.writeFileSync(
      path.join(dir, id, 'subagents', `agent-${agentId}.jsonl`),
      jsonl([{ ...common, type: 'user', uuid: 's1', parentUuid: null, message: { role: 'user', content: 'Do it.' } }]),
    );
    fs.writeFileSync(path.join(dir, id, 'subagents', `agent-${agentId}.meta.json`), JSON.stringify({ agentType: 'general-purpose', description: 'Check <a> & "b"', toolUseId: 'toolu_rn1' }));
    const none = path.join(root, 'none');
    const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none }, extensions: {}, providers: {}, commands: {}, panels: [], errors: [] };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
    const html = state.panels[0].webview.html;
    const block = /<div class="block"[^>]*>(<div class="divider system unfinished">[\s\S]*?<\/div><\/div><\/div>)<\/div>/.exec(html)?.[1];
    // The page's script takes a `.divider.system` right under its block for a line, not for a reply with nothing in it yet.
    assert.ok(block, 'the line is alone in its block');
    assert.doesNotMatch(block, /class="msg/);
    assert.match(block, /title="They stop with the Claude Code process that ran them\. If that one is still open, they go on there\."/);
    assert.match(block, /3 background agents hadn&#39;t finished when Claude Code was started again/);
    const names = /<div class="unfinished-agents">([\s\S]*?)<\/div>/.exec(block)[1].split(' · ');
    assert.equal(names.length, 3);
    assert.equal(names[0], 'Review the diff');
    assert.match(names[1], new RegExp(`^<button type="button" class="unfinished-agent" data-cmd="openSubagent" data-arg="${agentId}" title="[^"]+">Check &lt;a&gt; &amp; &quot;b&quot;</button>$`));
    assert.equal(names[2], 'Compare &lt;old&gt; &amp; &quot;new&quot;');
    assert.deepEqual(state.errors, []);

    await state.panels[0].onMessage({ command: 'openSubagent', arg: agentId });
    assert.match(state.panels.at(-1).webview.html, /class="chip parent"/, 'the name opens the run');
  } finally {
    await deactivateBundle();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
