// A Copilot CLI inter-agent message (SA-386): a `user.message` whose `source` is `agent-<id>`. A subagent's own first
// message carries `agentId` and is its run's prompt (SA-343). One with no `agentId` is another agent writing into the
// main conversation: it shows as its own row, from that agent, and counts as a message from another agent, not as a
// prompt, as Claude Code's peer messages do.
//
// The fixture is synthetic. The subagent's own message is in the shape of a real 1.0.122 record; the top-level case is
// from the 1.0.122 schema only, as no log seen so far has one, so its shape is that record's without `agentId`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseCopilotSession, parseCopilotTranscript, isAgentMessage } = require('../out/copilotCliParser');
const { collectInsights } = require('../out/insights');
const { collectTranscriptFacts } = require('../out/handoff');

const ID = 'b3860000-0000-4000-8000-000000000386';
const RUN = 'c0000001-0000-4000-8000-000000000001';
const TEXT = fs.readFileSync(path.join(__dirname, 'fixtures', 'copilot-cli-agent-message', 'events.jsonl'), 'utf8');
const FROM_RUN = 'Scout here: row two is fenced off, should I skip it?';
const FROM_UNKNOWN = 'An agent this log never started says hello.';

test('isAgentMessage reads an agent- source, trimmed, and nothing else', () => {
  assert.equal(isAgentMessage({ source: 'agent-123' }), true);
  assert.equal(isAgentMessage({ source: '  agent-x ' }), true);
  for (const d of [{ source: 'skill-pdf' }, { source: 'session-memory-rollover' }, { source: 'Agent-1' }, { source: 7 }, {}, null, undefined, 'agent-1']) {
    assert.equal(isAgentMessage(d), false, JSON.stringify(d));
  }
});

test('session facts: a message from another agent is no prompt; it counts as a message from another agent', () => {
  const s = parseCopilotSession(TEXT, 'f', ID);
  // The two typed prompts and the unknown-source message (shown, counted as before). Not the subagent's brief (SA-343),
  // and not the two messages from other agents.
  assert.equal(s.promptCount, 3);
  assert.equal(s.firstPrompt, 'Count the trees in each row');
  assert.equal(s.lastPrompt, 'Thanks, how many in total?');
  assert.equal(s.peerMessageCount, 2);
  assert.deepEqual(s.firstPeerMessage, { from: 'scout', text: FROM_RUN }, 'named after the run its source names');
  assert.equal(s.title, 'Count the trees in each row');
  // Search still finds them.
  assert.match(s.searchText, /row two is fenced off/);
  assert.match(s.searchText, /never started says hello/);
});

test('session facts: a session with only a message from another agent is titled by it', () => {
  const lines = TEXT.split('\n');
  const only = [lines[0], lines.find((l) => l.includes(FROM_UNKNOWN))].join('\n');
  const s = parseCopilotSession(only, 'f', ID);
  assert.equal(s.promptCount, 0);
  assert.equal(s.firstPrompt, undefined);
  assert.equal(s.peerMessageCount, 1);
  assert.equal(s.title, `Another agent: ${FROM_UNKNOWN}`);
  assert.equal(s.titleSource, 'prompt');
});

test('transcript: a message from another agent is its own row, from the run it names or "Another agent"', () => {
  const entries = parseCopilotTranscript(TEXT);
  const peers = entries.filter((e) => e.role === 'peer');
  assert.deepEqual(
    peers.map((e) => e.parts),
    [[{ kind: 'text', text: FROM_RUN, from: 'scout' }], [{ kind: 'text', text: FROM_UNKNOWN, from: 'Another agent' }]],
  );
  assert.ok(peers.every((e) => !e.turn && !e.typedSkill));
  // The prompts: the two typed ones, and the unknown-source message shown as before. The subagent's brief is on its card.
  assert.deepEqual(
    entries.filter((e) => e.role === 'user').map((e) => e.parts[0].text),
    ['Count the trees in each row', 'A message from a source no schema names.', 'Thanks, how many in total?'],
  );
  const card = entries.find((e) => e.role === 'subagent');
  assert.equal(card.subagent.prompt, 'Walk each row and count the trees.');
  // In order, between the replies it came between.
  const at = (text) => entries.findIndex((e) => e.parts.some((p) => p.kind === 'text' && p.text === text));
  assert.ok(at('Scout is walking the rows.') < at(FROM_RUN) && at(FROM_RUN) < at('Skip row two.'));
});

test("the details panel's prompts and a handoff leave a message from another agent out", () => {
  const entries = parseCopilotTranscript(TEXT);
  const prompts = collectInsights(entries).prompts.map((p) => p.text);
  assert.ok(!prompts.includes(FROM_RUN) && !prompts.includes(FROM_UNKNOWN), prompts.join(' | '));
  assert.ok(prompts.includes('Count the trees in each row'));
  const facts = collectTranscriptFacts(entries);
  assert.equal(facts.lastPrompt, 'Thanks, how many in total?');
  assert.notEqual(facts.previousPrompt, FROM_UNKNOWN);
});

test("a run's own view still shows its brief as its prompt", () => {
  const entries = parseCopilotTranscript(TEXT, { agentId: RUN });
  assert.equal(entries[0].role, 'user');
  assert.equal(entries[0].parts[0].text, 'Walk each row and count the trees.');
  assert.ok(!entries.some((e) => e.role === 'peer'));
});

test('a malformed line and an empty rollover message do not hide the rest', () => {
  const entries = parseCopilotTranscript(TEXT);
  assert.ok(entries.some((e) => e.parts.some((p) => p.kind === 'text' && p.text === 'Twelve so far.')));
  assert.ok(!entries.some((e) => (e.role === 'user' || e.role === 'peer') && !e.parts[0].text));
});

test('every other Copilot CLI fixture without such a message parses as it did: only agent- sources with no agentId change', () => {
  const dir = path.join(__dirname, 'fixtures');
  for (const d of fs.readdirSync(dir).filter((n) => n.startsWith('copilot-cli'))) {
    for (const f of fs.readdirSync(path.join(dir, d)).filter((n) => n.endsWith('.jsonl'))) {
      const text = fs.readFileSync(path.join(dir, d, f), 'utf8');
      const topLevel = text.split('\n').filter((l) => {
        try {
          const r = JSON.parse(l);
          return r.type === 'user.message' && !r.agentId && isAgentMessage(r.data) && r.data.content?.trim();
        } catch {
          return false;
        }
      }).length;
      const s = parseCopilotSession(text, 'f', 'x');
      const peers = parseCopilotTranscript(text).filter((e) => e.role === 'peer').length;
      assert.equal(s.peerMessageCount, topLevel, `${d}/${f}`);
      assert.equal(peers, topLevel, `${d}/${f}`);
    }
  }
});
