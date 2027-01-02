// A background agent's card shows a reply only when the agent replied: not its last words while it works, waits, or once
// it was cut off (SA-899). The fixture has one agent for each way a run's log ends (docs/dev/claude-stream-json.md, "How a
// subagent's own log ends"): record shapes from Claude Code 2.1.358, text, ids and paths made up.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSession, parseSubagentRun, parseTranscript } = require('../out/sessionParser');
const { readSubagentRuns } = require('../out/sessionStore');
const { subagentProgress } = require('../out/subagentProgress');
const { LiveSessions, trackTasks } = require('../out/liveSessions');
const { parseTranscriptAndTasks } = require('../out/transcripts');
const { activateWithSidebar, deactivateBundle, relocate, stopStandInsAndRemove, waitFor } = require('./helpers/activation');

const ID = 'e8990000-1111-4222-8333-944455556666';
const FIXTURE = path.join(__dirname, 'fixtures', 'claude-agent-ends');
const MAIN = path.join(FIXTURE, 'C--repo', `${ID}.jsonl`);
const AGENTS = {
  works: 'Read the parser', replied: 'Read the README', limit: 'List the settings', failed: 'Check the prices', waits: 'Watch the build', again: 'Count the tests',
  stopped: 'Read the log', begins: 'Check the links', maxTokens: 'Write the summary', woken: 'Watch the checks', handedBack: 'Review the diff',
};
const idOf = (name) => `a89900000000000${String(Object.keys(AGENTS).indexOf(name) + 1).padStart(2, '0')}`;
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
const recordsOf = (text) => text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
const logOf = (name, dir = path.join(FIXTURE, 'C--repo')) => path.join(dir, ID, 'subagents', `agent-${idOf(name)}.jsonl`);
const own = (name) => recordsOf(fs.readFileSync(logOf(name), 'utf8'));
const metaOf = (name) => fs.readFileSync(logOf(name).replace(/\.jsonl$/, '.meta.json'), 'utf8');
const launchesOf = (entries) => Object.fromEntries(entries.filter((e) => e.subagent && !e.subagent.handback).map((e) => [Object.keys(AGENTS).find((k) => AGENTS[k] === e.subagent.description), e]));

const user = (content, more) => ({ type: 'user', message: { role: 'user', content }, ...more });
let n = 0;
/** One record of a message: `stop_reason` undefined leaves it out, as the oldest logs do. */
const said = (content, stop_reason, id = `m${++n}`) => ({ type: 'assistant', message: { id, role: 'assistant', model: 'claude-haiku-5-5', content: [content], ...(stop_reason === undefined ? {} : { stop_reason }) } });
const text = (t) => ({ type: 'text', text: t });
const tool = { type: 'tool_use', id: 'toolu_x', name: 'Bash', input: { command: 'ls' } };
const result = user([{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'a' }]);
const run = (...records) => parseSubagentRun(jsonl([user('Do it.'), ...records]));

test('each way a log ends: a reply only for a run that replied, failed or reached its limit; otherwise stopped or unfinished', async () => {
  const entries = launchesOf(parseTranscript(fs.readFileSync(MAIN, 'utf8'), { sessionId: ID, subagents: await readSubagentRuns(MAIN, ID) }));
  const got = Object.fromEntries(Object.entries(entries).map(([k, e]) => [k, e.parts.map((p) => p.text).join('') || (e.subagent.stopped ? 'STOPPED' : e.subagent.unfinished ? 'UNFINISHED' : 'NONE')]));
  assert.deepEqual(got, {
    works: 'UNFINISHED',
    replied: 'The README has four parts.',
    limit: 'I have the first half of the settings.',
    failed: 'The subagent failed: API Error: 400 made up',
    waits: 'I wait for the build.', // the session's log says that it waits
    again: 'There are 12 tests.', // the reply from before it was sent a message
    stopped: 'STOPPED',
    begins: 'UNFINISHED',
    maxTokens: 'UNFINISHED',
    woken: 'UNFINISHED', // what it said before its background work ended was no reply
    handedBack: 'NONE', // it is where it arrived
  });
  const replyAt = own('again')[1].timestamp;
  assert.equal(entries.again.timestamp, replyAt, 'the time of the reply, not of what it wrote since');
  assert.equal(parseSubagentRun(jsonl(own('again')), metaOf('again')).timestamp, own('again').at(-2).timestamp, "the run's own time is that of its last text, as before");
});

test('only the meta file tells the turn limit from a run cut off after a tool, and it has no say over a stop', () => {
  const log = jsonl(own('limit'));
  assert.equal(parseSubagentRun(log).reply, undefined);
  assert.equal(parseSubagentRun(log).unfinished, true);
  assert.equal(parseSubagentRun(log, metaOf('limit')).reply, 'I have the first half of the settings.');
  const stopped = parseSubagentRun(jsonl(own('stopped')), JSON.stringify({ finished: true }));
  assert.deepEqual([stopped.stopped, stopped.reply, stopped.unfinished], [true, undefined, undefined]);
});

test('a message of several records, one still being written, and a log cut mid-line', () => {
  assert.equal(run(said(text('One.'), 'end_turn', 'a'), said(text('Two.'), 'end_turn', 'a')).reply, 'One.\n\nTwo.');
  assert.equal(run(said(text('I look.'), 'tool_use', 'a')).unfinished, true, 'its tool call is not logged yet');
  // Claude Code writes the reason as null while the message still comes, and may not get to the rest.
  assert.equal(run(said(text('I look.'), null, 'a')).unfinished, true);
  assert.equal(run(said(tool, 'tool_use'), result, said(text('I look.'), null, 'a')).unfinished, true);
  assert.equal(run(said(text('I look.'), null, 'a'), said(tool, 'tool_use', 'a')).unfinished, true);
  assert.equal(run(said(text('All is well.'), null, 'a'), said(text('Bye.'), 'end_turn', 'a')).reply, 'All is well.\n\nBye.');
  const log = jsonl([user('Do it.'), said(text('All is well.'), 'end_turn'), said(tool, 'tool_use')]);
  assert.equal(parseSubagentRun(log.slice(0, -20)).reply, 'All is well.');
  assert.equal(parseSubagentRun(jsonl([user('Do it.'), said(text('I look.'), 'tool_use'), said(tool, 'tool_use')]).slice(0, -20)).unfinished, true);
});

test('logs without stop reasons are judged by the tool calls alone', () => {
  for (const none of [undefined, null]) {
    assert.equal(run(said(text('I look.'), none, 'a'), said(tool, none, 'a'), result, said(text('All is well.'), none)).reply, 'All is well.');
    const cut = run(said(text('I look.'), none, 'a'), said(tool, none, 'a'), result);
    assert.deepEqual([cut.reply, cut.unfinished], [undefined, true]);
  }
  assert.equal(run(said(text('All is well.'), undefined)).reply, 'All is well.');
});

test('a reply that Claude Code asks the model to go on with is no reply, and its progress says that it works', () => {
  for (const reason of ['max_tokens', 'model_context_window_exceeded', 'refusal', 'pause_turn']) {
    const log = [user('Do it.'), said(text('The first half'), reason), user('Go on.', { isMeta: true })];
    assert.deepEqual([run(...log.slice(1)).reply, run(...log.slice(1)).unfinished], [undefined, true], reason);
    assert.equal(subagentProgress(jsonl(log)).finished, false, reason);
  }
  const gaveUp = { ...said(text('API Error: too long'), 'stop_sequence'), isApiErrorMessage: true };
  for (const error of [gaveUp, { ...gaveUp, message: { ...gaveUp.message, stop_reason: 'refusal' } }]) {
    const failed = run(said(text('The first half'), 'max_tokens'), error);
    assert.deepEqual([failed.reply, failed.failed], ['API Error: too long', true]);
    assert.equal(subagentProgress(jsonl([user('Do it.'), error])).finished, true);
  }
});

test('a run that goes on: its reply stays, but not a failure, nor what it said before its own background work ended', () => {
  const message = user('One more.', { isMeta: true, origin: { kind: 'coordinator' } });
  const notice = user('<task-notification>…</task-notification>', { isMeta: true, origin: { kind: 'task-notification' } });
  const goesOn = [said(text('Let me look.'), 'tool_use', 'z'), said(tool, 'tool_use', 'z')];
  assert.equal(run(said(text('All is well.'), 'end_turn'), message, ...goesOn).reply, 'All is well.');
  assert.equal(run(said(text('All is well.'), 'end_turn'), message, ...goesOn, result, said(text('Two more.'), 'end_turn')).reply, 'Two more.');
  const failed = { ...said(text('API Error: made up'), 'stop_sequence'), isApiErrorMessage: true };
  assert.equal(run(failed, message, ...goesOn).unfinished, true);
  assert.equal(run(said(text('I wait.'), 'end_turn'), notice, ...goesOn).unfinished, true);
  assert.equal(run(said(text('I wait.'), 'end_turn'), notice, said(text('All is well.'), 'end_turn')).reply, 'All is well.');
  const quoted = user([{ type: 'tool_result', tool_use_id: 'toolu_x', content: '{"origin":{"kind":"task-notification"}}' }]);
  assert.equal(run(said(text('All is well.'), 'end_turn'), quoted).reply, 'All is well.', 'a quoted one is not one');
});

test('a run with its first words and no prompt still has its card, and an empty log or one that answered elsewhere none', () => {
  const main = fs.readFileSync(MAIN, 'utf8');
  const shown = (run) => launchesOf(parseTranscript(main, { sessionId: ID, subagents: [run] })).works;
  const meta = metaOf('works');
  const noPrompt = { ...parseSubagentRun(jsonl(own('works').slice(1)), meta), agentId: idOf('works') };
  assert.equal(noPrompt.prompt, undefined);
  assert.deepEqual([shown(noPrompt).subagent.agentId, shown(noPrompt).subagent.unfinished], [idOf('works'), true]);
  const empty = { ...parseSubagentRun('', meta), agentId: idOf('works') };
  assert.deepEqual([shown(empty).subagent.agentId, shown(empty).subagent.unfinished], [undefined, undefined]);
});

/** The meta file of `name` without `finished`: as Claude Code 2.1.296 writes it, and newer ones once the run goes on. */
const unfinishedMeta = (name) => metaOf(name).replace(',"finished":true', '');
const sends = (name, id, at) => [
  { type: 'assistant', timestamp: at, message: { id: `m${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to: idOf(name), summary: 'Go on', message: 'Go on.' } }], stop_reason: 'tool_use' } },
  { ...user([{ type: 'tool_result', tool_use_id: id, content: 'Resuming agent' }]), timestamp: at, toolUseResult: { success: true, message: 'Resuming agent', resumedAgentId: idOf(name) } },
];
const note = (name, toolUseId, at, summary, status = 'completed') => ({
  type: 'queue-operation', operation: 'enqueue', timestamp: at,
  content: `<task-notification>\n<task-id>${idOf(name)}</task-id>\n${toolUseId ? `<tool-use-id>${toolUseId}</tool-use-id>\n` : ''}${status ? `<status>${status}</status>\n` : ''}<summary>Agent "${AGENTS[name]}" ${summary}</summary>\n</task-notification>`,
});
const AT_LIMIT = 'stopped at its 2-turn limit (partial result; SendMessage to task-id to continue)';

test("an older version's run at its turn limit: its last words are its reply once the session's log says that it ended", () => {
  const first = 'I have the first half of the settings.';
  const launch = recordsOf(fs.readFileSync(MAIN, 'utf8')).filter((r) => !/task-notification|agent-message/.test(JSON.stringify(r)));
  const limit = { ...parseSubagentRun(jsonl(own('limit')), unfinishedMeta('limit')), agentId: idOf('limit') };
  assert.deepEqual([limit.reply, limit.unfinished], [undefined, true], 'its own files do not say that it ended');
  const shown = (run, ...records) => {
    const e = launchesOf(parseTranscriptAndTasks({ id: ID, filePath: MAIN, source: 'claude' }, jsonl([...launch, ...records]), [run]).entries).limit;
    return e.parts[0]?.text ?? (e.subagent.unfinished ? 'UNFINISHED' : 'NONE');
  };
  const ended = note('limit', 'toolu_L3', '2026-12-31T10:00:43.000Z', AT_LIMIT);
  assert.equal(shown(limit), 'UNFINISHED');
  assert.equal(shown(limit, ended), first);
  assert.equal(shown(limit, { ...user(ended.content, { origin: { kind: 'task-notification' } }), timestamp: ended.timestamp }), first, 'in the turn that the notice starts');
  assert.equal(shown(limit, note('limit', 'toolu_L3', ended.timestamp, 'is waiting on its own background work')), 'UNFINISHED');
  assert.equal(shown(limit, note('limit', undefined, ended.timestamp, "didn't finish", 'stopped')), 'UNFINISHED');

  // It goes on after that: what the log said of the run before says nothing of this one.
  const again = { ...parseSubagentRun(jsonl([...own('limit'), user('Go on.', { isMeta: true, origin: { kind: 'coordinator' } }), said(text('Now the second half.'), 'tool_use', 'z'), said(tool, 'tool_use', 'z')]), unfinishedMeta('limit')), agentId: idOf('limit') };
  const resumed = [ended, ...sends('limit', 'toolu_S1', '2026-12-31T10:20:00.000Z')];
  assert.equal(shown(again, ...resumed), 'UNFINISHED', 'sent a message');
  assert.equal(shown(again, ...resumed, { ...ended, timestamp: '2026-12-31T10:20:01.000Z' }), 'UNFINISHED', "the first run's notice, written late");
  assert.equal(shown(again, ...resumed, note('limit', 'toolu_S1', '2026-12-31T10:25:00.000Z', AT_LIMIT)), 'Now the second half.');
  // That version says `finished` of one that waits too, and nothing of its own work waking it.
  const wakeUp = user('<task-notification>…</task-notification>', { isMeta: true, origin: { kind: 'task-notification' }, timestamp: '2026-12-31T10:10:00.000Z' });
  const goesOn = (...records) => ({ ...parseSubagentRun(jsonl([...own('limit'), wakeUp, ...records.map((r) => ({ ...r, timestamp: '2026-12-31T10:10:05.000Z' }))]), unfinishedMeta('limit')), agentId: idOf('limit') });
  const delivered = { ...user(ended.content, { origin: { kind: 'task-notification' } }), timestamp: '2026-12-31T10:30:00.000Z' };
  for (const woken of [goesOn(), goesOn(said(text('Now the second half.'), 'tool_use', 'z'), said(tool, 'tool_use', 'z'))]) {
    assert.equal(shown(woken, ended), 'UNFINISHED', 'woken after the notice');
    assert.equal(shown(woken, ended, delivered), 'UNFINISHED', 'and the same notice delivered later');
  }
  assert.equal(shown(goesOn(said(text('Now the second half.'), 'tool_use', 'z'), said(tool, 'tool_use', 'z')), ended, note('limit', 'toolu_L3', '2026-12-31T10:10:10.000Z', AT_LIMIT)), 'Now the second half.');
  assert.equal(shown(again, ended, note('limit', undefined, '2026-12-31T10:20:00.000Z', 'was resumed by the user', '')), 'UNFINISHED', 'resumed from a terminal');
});

test("an older version's foreground run at its turn limit: the call's result says that it ended, unless it was resumed since", () => {
  const call = { type: 'assistant', uuid: 'a1', timestamp: '2026-12-31T10:00:03.000Z', message: { id: 'q', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_L3', name: 'Agent', input: { description: AGENTS.limit, prompt: 'List the settings, please.' } }], stop_reason: 'tool_use' } };
  const answer = (content, more) => ({ ...user([{ type: 'tool_result', tool_use_id: 'toolu_L3', content, ...more }]), timestamp: '2026-12-31T10:00:43.000Z', toolUseResult: more ? 'Error' : { status: 'completed', agentId: idOf('limit'), content: [] } });
  const limit = { ...parseSubagentRun(jsonl(own('limit')), unfinishedMeta('limit')), agentId: idOf('limit') };
  const shown = (...records) => {
    const entries = parseTranscriptAndTasks({ id: ID, filePath: MAIN, source: 'claude' }, jsonl([user('Go.', { uuid: 'u1' }), call, ...records]), [limit]).entries;
    const cards = entries.filter((e) => e.subagent);
    assert.equal(cards.length, 1);
    return cards[0].parts.map((p) => p.text);
  };
  const first = ['I have the first half of the settings.'];
  assert.deepEqual(shown(), [], 'no result: it works, or was cut off');
  assert.deepEqual(shown(answer('It stopped at its limit.')), first);
  assert.deepEqual(shown({ ...answer(`It stopped at its limit.\nagentId: ${idOf('limit')}`), toolUseResult: undefined }), first, 'the id in the text alone');
  assert.deepEqual(shown(answer('No.', { is_error: true })), []);
  assert.deepEqual(shown(answer('[Request interrupted by user for tool use]')), []);
  const resumed = [answer('It stopped at its limit.'), ...sends('limit', 'toolu_S1', '2026-12-31T10:20:00.000Z')];
  assert.deepEqual(shown(...resumed), []);
  assert.deepEqual(shown(...resumed, note('limit', 'toolu_S1', '2026-12-31T10:25:00.000Z', AT_LIMIT)), first);
});

test('the log of a woken agent: woken until it writes again', () => {
  const log = own('woken');
  const at = log.findIndex((r) => r.origin?.kind === 'task-notification');
  const state = (...records) => (({ finished, woken }) => [finished, !!woken])(subagentProgress(jsonl(records)));
  assert.deepEqual(state(...log.slice(0, at)), [true, false]);
  assert.deepEqual(state(...log.slice(0, at + 1)), [true, true]);
  assert.deepEqual(state(...log.slice(0, at + 1), said({ type: 'thinking', thinking: 'Hm.' }, null)), [false, false]);
  assert.deepEqual(state(...log.slice(0, at + 1), said(text('All is well.'), 'end_turn')), [true, false]);
  assert.deepEqual([...trackTasks().completed()], []);
});

test('a foreground run that was cut off has no reply, and one that an agent started follows the same rule', () => {
  const call = { type: 'assistant', uuid: 'a1', message: { id: 'q', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_L1', name: 'Agent', input: { description: AGENTS.works, prompt: 'Go.' } }], stop_reason: 'tool_use' } };
  const fg = parseSubagentRun(jsonl(own('works')), metaOf('works'));
  const [, , card] = parseTranscript(jsonl([user('Go.', { uuid: 'u1' }), call]), { subagents: [fg] });
  assert.deepEqual([card.role, card.parts, card.subagent.unfinished], ['subagent', [], undefined]);
  const nested = launchesOf(parseTranscript(jsonl(recordsOf(fs.readFileSync(MAIN, 'utf8')).map((r) => ({ ...r, isSidechain: true }))), { sidechain: true, sessionId: ID, subagents: [fg] }));
  assert.equal(nested.works.subagent.unfinished, true);
});

test('a fork that starts before the agents ended says nothing of how they stand', async () => {
  const main = fs.readFileSync(MAIN, 'utf8');
  const until = recordsOf(main).find((r) => r.type === 'assistant' && r.message.content[0].text === 'They are running.').uuid;
  const cards = Object.values(launchesOf(parseTranscript(main, { sessionId: ID, subagents: await readSubagentRuns(MAIN, ID), until })));
  assert.equal(cards.length, 11);
  assert.ok(cards.every((e) => !e.parts.length && !e.subagent.unfinished));
});

test('the search text keeps the last words of a run that has no reply', () => {
  const logs = Object.keys(AGENTS).map((k) => fs.readFileSync(logOf(k), 'utf8'));
  const found = parseSession(fs.readFileSync(MAIN, 'utf8'), MAIN, 'C--repo', ID, logs);
  const all = JSON.stringify(found);
  for (const words of ['I will start with the parser.', 'The README has four parts.', 'Let me look at the skipped ones.', 'The first half of the summary', 'API Error: 400 made up', 'The diff is fine.']) {
    assert.ok(all.includes(words), words);
  }
  assert.ok(!all.includes('The subagent failed'), 'as logged');
  assert.ok(!all.includes('I open the log.'), 'nor those of a stopped one, as before');
});

test('the list of processes counts as read only once it was', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-read-'));
  try {
    const entry = { pid: 1, sessionId: ID };
    fs.writeFileSync(path.join(dir, '1.json'), JSON.stringify(entry));
    let broken = true;
    const live = new LiveSessions(() => dir, { platform: 'x', isAlive: () => { if (broken) throw new Error('made up'); return true; } });
    assert.equal(live.read, false);
    await live.refresh();
    assert.equal(live.read, false, 'a failed read is not one');
    broken = false;
    await live.refresh();
    assert.equal(live.read, true);
    const none = new LiveSessions(() => path.join(dir, 'none'));
    await none.refresh();
    assert.equal(none.read, true, 'no folder: nothing runs');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- the page ----------

const TEXT = {
  running: 'Running in the background.',
  waiting: 'Waiting on its own background work.',
  'cut-off': 'Didn&#39;t finish, so there is no reply.',
  stopped: 'Stopped before it replied.',
  background: 'Started in the background. Its reply appears where it reached the main session.',
};
const PILL = { running: 'running', waiting: 'waiting', 'cut-off': 'unfinished', stopped: 'stopped', background: 'background' };

/** The fixture's session on a page, with what the page shows of each agent's card now. */
async function page({ registry = {}, before, chat } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-finished-replies-'));
  const projectsDir = path.join(root, 'claude');
  const sessions = path.join(root, 'sessions');
  fs.cpSync(FIXTURE, projectsDir, { recursive: true });
  relocate(projectsDir, 'C:\\repo', path.join(root, 'repo'));
  fs.mkdirSync(sessions);
  const register = (pid, startedAt) => fs.writeFileSync(path.join(sessions, `${pid}.json`), JSON.stringify({ pid, sessionId: ID, startedAt: Date.parse(startedAt), kind: 'interactive', entrypoint: 'cli', status: 'idle' }));
  Object.entries(registry).forEach(([pid, startedAt]) => register(Number(pid), startedAt));
  const dir = path.join(projectsDir, 'C--repo');
  const mainLog = path.join(dir, `${ID}.jsonl`);
  before?.({ root, dir, mainLog, sessions });
  // Old enough that Chat here does not take the log for one being written elsewhere.
  const old = new Date(Date.now() - 600_000);
  fs.utimesSync(mainLog, old, old);
  const none = path.join(root, 'none');
  const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none, ...(chat ? { claudeCommand: process.execPath } : {}) }, extensions: {}, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [] };
  const posts = [];
  state.onPanel = (p) => {
    const post = p.webview.postMessage;
    p.webview.postMessage = async (m) => (posts.push(m), post(m));
  };
  await activateWithSidebar(state);
  await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${ID}` });
  const panel = state.panels[0];
  const cardIn = (html, name) => {
    const at = html.indexOf(`<span class="subagent-desc">${AGENTS[name]}</span>`);
    return at < 0 ? '' : html.slice(html.lastIndexOf('<div class="msg subagent', at), html.indexOf('</details>\n      </div>\n    </div>', at));
  };
  const drawn = (name) => posts.flatMap((m) => (m.type === 'update' && m.patch ? m.patch.blocks : [])).map((b) => cardIn(b.html, name)).filter(Boolean);
  const card = (name) => drawn(name).at(-1) ?? cardIn(panel.webview.html, name);
  /** The tag on its row in Session details, as last sent; '' when it has none. */
  const tag = (name) => {
    const side = posts.filter((m) => m.type === 'update' && m.side).at(-1)?.side ?? panel.webview.html;
    const agents = /<details class="side-section" data-section="agents"[\s\S]*?<\/details>/.exec(side)[0];
    const row = agents.split('<li').find((li) => li.includes(`<span class="side-main">${AGENTS[name]}</span>`));
    assert.ok(row, `the row of "${AGENTS[name]}"`);
    return [...row.matchAll(/<span class="side-tag [^>]*>([^<]*)</g)].map((m) => m[1]).join();
  };
  const change = (pattern) => state.watchers.filter((w) => !w.disposed && (w.pattern.pattern ?? w.pattern) === pattern).forEach((w) => w.change.forEach((f) => f()));
  return {
    root, dir, mainLog, panel, posts, state, card, drawn, tag, register,
    /** What the card says: one of TEXT's keys, or its reply. Its label and its summary have to agree with its text. */
    says(name) {
      const html = card(name);
      const reply = /<div class="pane-label">Reply<\/div><div class="md">([\s\S]*?)<\/div>/.exec(html)?.[1].replace(/<[^>]+>/g, '').trim();
      const key = Object.keys(TEXT).find((k) => html.includes(`>${TEXT[k]}<`) && (k !== 'background' || !reply));
      const pill = [.../<span class="pill subagent-pill[^"]*"[^>]*>(?:<i[^>]*><\/i>)?([^<]+)<\/span>/g[Symbol.matchAll](html)].map((m) => m[1]).filter((t) => t !== 'subagent');
      assert.deepEqual(pill, key ? [PILL[key]] : [], `the label of "${AGENTS[name]}"`);
      const preview = /<span class="subagent-preview">([^<]*)</.exec(html)[1];
      assert.equal(preview, reply ?? (key === 'background' ? '' : TEXT[key]), 'its summary');
      assert.ok(!(key && reply), 'a state or a reply, not both');
      return reply ?? key;
    },
    /** Every card, each with its row's tag checked against it: one that was cut off or stopped has one (SA-904). */
    all() {
      const said = Object.fromEntries(Object.keys(AGENTS).map((k) => [k, this.says(k)]));
      const tags = { 'cut-off': 'Unfinished', stopped: 'Stopped' };
      assert.deepEqual(Object.fromEntries(Object.keys(AGENTS).map((k) => [k, tag(k)])), Object.fromEntries(Object.entries(said).map(([k, v]) => [k, tags[v] ?? ''])), 'the tags in Session details');
      return said;
    },
    appendMain(...records) {
      fs.appendFileSync(mainLog, jsonl(records));
      change('*/*.jsonl');
    },
    appendOwn(name, ...records) {
      fs.appendFileSync(logOf(name, dir), jsonl(records));
      const w = state.watchers.find((x) => !x.disposed && x.pattern.pattern === `${ID}/subagents/*.jsonl`);
      w.change.forEach((f) => f({ fsPath: logOf(name, dir) }));
    },
    unregister(pid) {
      fs.rmSync(path.join(sessions, `${pid}.json`));
      this.registryChanged();
    },
    registryChanged() {
      state.watchers.filter((w) => !w.disposed && w.pattern.base?.fsPath === sessions).forEach((w) => w.change.forEach((f) => f()));
    },
  };
}
const ENDED = { replied: 'The README has four parts.', limit: 'I have the first half of the settings.', failed: 'The subagent failed: API Error: 400 made up', stopped: 'stopped', handedBack: 'background' };
const WORKING = { ...ENDED, works: 'running', begins: 'running', maxTokens: 'running', woken: 'running', again: 'running', waits: 'waiting' };
const CUT_OFF = { ...ENDED, works: 'cut-off', begins: 'cut-off', maxTokens: 'cut-off', woken: 'cut-off', waits: 'cut-off', again: 'There are 12 tests.' };
const notice = (name, summary, more = '') => ({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-12-31T10:30:00.000Z', sessionId: ID, content: `<task-notification>\n<task-id>${idOf(name)}</task-id>\n${more}<status>completed</status>\n<summary>Agent "${AGENTS[name]}" ${summary}</summary>\n</task-notification>` });
const BEFORE = '2026-12-31T09:00:00.000Z';
const AFTER = '2026-12-31T11:00:00.000Z';
const settle = () => new Promise((r) => setTimeout(r, 700));

test("an agent in a terminal: Running, then its reply, or that it didn't finish once the terminal is gone", async () => {
  const p = await page({ registry: { [process.pid]: BEFORE } });
  try {
    await waitFor(() => p.says('works') === 'running', 'the card to say that it runs');
    assert.deepEqual(p.all(), WORKING);
    assert.match(p.card('works'), /<div class="subagent-reply running"><i class="codicon codicon-loading codicon-modifier-spin"><\/i><span>Running in the background\.<\/span>/);

    // Its steps are Session details': they don't draw the card again.
    const before = p.drawn('works').length;
    const sides = () => p.posts.filter((m) => m.type === 'update' && m.side).at(-1)?.side ?? '';
    p.appendOwn('works', { ...result, isSidechain: true, agentId: idOf('works') }, { ...said({ ...tool, id: 'toolu_y', input: { command: 'git log' } }, 'tool_use'), isSidechain: true, agentId: idOf('works'), effort: 'medium' });
    await waitFor(() => /Bash: git log/.test(sides()), 'its row to show the next step');
    assert.equal(p.drawn('works').length, before);

    // It ends by itself: until the session's log says so too, the card claims nothing.
    p.appendOwn('works', { ...said(text('The parser is fine.'), 'end_turn'), isSidechain: true, agentId: idOf('works') });
    await waitFor(() => p.says('works') !== 'running', 'the card to stop saying that it runs');
    assert.equal(p.says('works'), 'background');
    p.appendMain(notice('works', 'finished'));
    await waitFor(() => p.says('works') === 'The parser is fine.', 'its reply');

    p.unregister(process.pid);
    await waitFor(() => p.says('begins') === 'cut-off', 'the card to say that it did not finish');
    assert.deepEqual(p.all(), { ...CUT_OFF, works: 'The parser is fine.' });
    assert.match(p.card('begins'), /title="It stopped with the Claude Code process that ran it\. If that one is still open, it goes on there\."/);
    assert.deepEqual(p.state.errors, []);
  } finally {
    await deactivateBundle();
    await stopStandInsAndRemove(p.root);
  }
});

test("until the list of processes was read, the card says neither that it runs nor that it didn't finish", async () => {
  const fsp = require('fs/promises');
  const real = fsp.readdir;
  let release;
  const held = new Promise((r) => (release = r));
  let sessions;
  fsp.readdir = async (dir, ...rest) => {
    if (dir === sessions) await held;
    return real(dir, ...rest);
  };
  let p;
  try {
    p = await page({ before: (o) => (sessions = o.sessions) });
    await settle();
    const unknown = { ...ENDED, works: 'background', begins: 'background', maxTokens: 'background', woken: 'background', waits: 'I wait for the build.', again: 'There are 12 tests.' };
    const shown = p.all();
    assert.deepEqual({ ...shown, waits: undefined }, { ...unknown, waits: undefined });
    assert.equal(shown.waits, 'background', 'what it said before it waited is no reply');
    release();
    await waitFor(() => p.says('works') === 'cut-off', 'the card to follow the list');
    assert.deepEqual(p.all(), CUT_OFF);
  } finally {
    release();
    fsp.readdir = real;
    await deactivateBundle();
    if (p) await stopStandInsAndRemove(p.root);
  }
});

test('another process that still runs the agents: Running, whichever process is listed first and whatever a later start said', async () => {
  // Two processes of this test's: the one that launched the agents and one that resumed the session since.
  for (const [first, second] of [[process.pid, process.ppid], [process.ppid, process.pid]]) {
    const p = await page({ registry: { [first]: BEFORE, [second]: AFTER } });
    try {
      await waitFor(() => p.says('works') === 'running', 'the card to say that it runs');
      assert.deepEqual(p.all(), WORKING, 'before the notice');
      const names = ['works', 'begins', 'maxTokens', 'woken', 'again'];
      p.appendMain({
        type: 'user', uuid: 'late', parentUuid: null, isSidechain: false, sessionId: ID, timestamp: '2026-12-31T11:00:04.000Z', origin: { kind: 'task-notification' },
        message: { role: 'user', content: `<task-notification>\n${names.map((k) => `<task-id>${idOf(k)}</task-id>\n`).join('')}<status>stopped</status>\n<summary>5 background agents didn't finish before the previous session ended: ${names.map((k) => `"${AGENTS[k]}" (${idOf(k)})`).join(', ')}.</summary>\n</task-notification>` },
      });
      await waitFor(() => p.posts.some((m) => m.type === 'update' && m.patch?.blocks.some((b) => b.html.includes('divider system unfinished'))), 'the line about them');
      assert.deepEqual(p.all(), WORKING, 'the notice is wrong while the first process is open');
      p.unregister(first);
      await waitFor(() => p.says('works') === 'cut-off', 'the card to say that it did not finish');
      assert.deepEqual(p.all(), CUT_OFF);
    } finally {
      await deactivateBundle();
      await stopStandInsAndRemove(p.root);
    }
  }
});

test("agents that Chat here's own process runs: Running until it ends, and those of an earlier process never", async () => {
  const cp = require('child_process');
  const realSpawn = cp.spawn;
  const spawned = [];
  const p = await page({
    chat: true,
    before: ({ root }) => {
      fs.writeFileSync(
        path.join(root, 'stand-in.js'),
        `require('readline').createInterface({ input: process.stdin }).on('line', (l) => {
  if (JSON.parse(l).type === 'user') console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok', duration_ms: 5 }));
}).on('close', () => process.exit(0));\n`,
      );
      cp.spawn = (exe, args, opts) => {
        if (exe !== process.execPath || !args.includes('--input-format')) return realSpawn(exe, args, opts);
        const child = realSpawn(process.execPath, [path.join(root, 'stand-in.js')], opts);
        spawned.push(child);
        return child;
      };
    },
  });
  try {
    await waitFor(() => p.says('works') === 'cut-off', 'the card to say that it did not finish');
    const handled = p.panel.onMessage({ command: 'chatSend', text: 'hello' });
    await waitFor(() => p.posts.some((m) => m.type === 'sent'), 'the message to be sent');
    await handled;
    // Claude Code's list doesn't have the chat's process yet, as for its first seconds.
    const now = new Date().toISOString();
    const launched = { type: 'user', uuid: 'now2', parentUuid: 'now1', isSidechain: false, sessionId: ID, timestamp: now, toolUseResult: { isAsync: true, status: 'async_launched', agentId: 'a8990000000000099' } };
    const late = path.join(p.dir, ID, 'subagents', 'agent-a8990000000000099.jsonl');
    AGENTS.late = 'Check the new one';
    fs.writeFileSync(late, jsonl([user('Check it.', { isSidechain: true, agentId: 'a8990000000000099', sessionId: ID }), said(text('I begin.'), 'tool_use', 'late'), said(tool, 'tool_use', 'late')]));
    fs.writeFileSync(late.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: AGENTS.late, toolUseId: 'toolu_late', requestShape: 'background' }));
    p.appendMain(
      { ...said({ type: 'tool_use', id: 'toolu_late', name: 'Agent', input: { description: AGENTS.late, prompt: 'Check it.', run_in_background: true } }, 'tool_use'), uuid: 'now1', parentUuid: null, isSidechain: false, sessionId: ID, timestamp: now },
      { ...launched, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_late', content: 'Async agent launched successfully.\nagentId: a8990000000000099' }] } },
    );
    await waitFor(() => p.card('late') && p.says('late') === 'running', "the chat's agent to run");
    assert.equal(p.says('works'), 'cut-off', "the earlier process's agents don't run in this one");
    assert.doesNotMatch(p.card('works'), /subagent-stop/);
    assert.match(p.card('late'), /subagent-stop/, 'the chat can stop its own');
    p.register(spawned[0].pid, now);
    p.registryChanged();
    await settle();
    assert.equal(p.says('late'), 'running', 'also once the list has it');
    assert.equal(p.says('works'), 'cut-off');

    const exited = new Promise((r) => spawned[0].once('exit', r));
    spawned[0].kill();
    await exited;
    p.unregister(spawned[0].pid);
    await waitFor(() => p.says('late') === 'cut-off', 'the card to say that it did not finish');
    assert.deepEqual(p.state.errors, []);
  } finally {
    delete AGENTS.late;
    cp.spawn = realSpawn;
    await deactivateBundle();
    await stopStandInsAndRemove(p.root, spawned);
  }
});

/** What the log of an agent that waits for a build gets when that has ended: Claude Code wakes it. */
const wakes = {
  type: 'user', isMeta: true, isSidechain: true, sessionId: ID, agentId: idOf('waits'), timestamp: '2026-12-31T10:10:00.000Z', origin: { kind: 'task-notification', producer: 'session-task' },
  message: { role: 'user', content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\n\n<task-notification>\n<task-id>bshell5</task-id>\n<tool-use-id>toolu_4</tool-use-id>\n<status>completed</status>\n<summary>Background command "Build" completed (exit code 0)</summary>\n</task-notification>' },
};
const after = (name, content, reason) => ({ ...said(content, reason), isSidechain: true, sessionId: ID, agentId: idOf(name), timestamp: '2026-12-31T10:10:05.000Z' });
/** Wakes `waits`, whose meta file then no longer says that it finished. */
const wake = (dir) => {
  fs.appendFileSync(logOf('waits', dir), jsonl([wakes]));
  fs.writeFileSync(logOf('waits', dir).replace(/\.jsonl$/, '.meta.json'), unfinishedMeta('waits'));
};
/** The log of `woken`, up to its wake-up. */
const justWoken = () => own('woken').slice(0, 5);

test('an agent woken by its own background work: Running before its first tool call too, then its reply, or that it was cut off', async () => {
  const p = await page({
    registry: { [process.pid]: BEFORE },
    before: ({ dir }) => {
      wake(dir);
      fs.writeFileSync(logOf('woken', dir), jsonl([...justWoken(), after('woken', { type: 'thinking', thinking: 'Hm.', signature: 'x' }, null)]));
    },
  });
  try {
    await waitFor(() => p.says('works') === 'running', 'the cards to say that they run');
    assert.deepEqual(p.all(), { ...WORKING, waits: 'running' });
    p.appendOwn('waits', after('waits', text('The build is fine.'), 'end_turn'));
    await waitFor(() => p.says('waits') !== 'running', 'the card to stop saying that it runs');
    assert.equal(p.says('waits'), 'background', "until the session's log has its end");
    p.appendMain(notice('waits', 'finished'));
    await waitFor(() => p.says('waits') === 'The build is fine.', 'its reply');
    assert.equal(p.says('woken'), 'running');
    p.unregister(process.pid);
    await waitFor(() => p.says('woken') === 'cut-off', 'the card to say that it did not finish');
    assert.deepEqual(p.all(), { ...CUT_OFF, waits: 'The build is fine.' });
    assert.deepEqual(p.state.errors, []);
  } finally {
    await deactivateBundle();
    await stopStandInsAndRemove(p.root);
  }
});

test("a session opened after its process ended: an agent cut off just after it was woken didn't finish, and one that had replied keeps its reply", async () => {
  const p = await page({
    before: ({ dir }) => {
      wake(dir);
      fs.writeFileSync(logOf('woken', dir), jsonl([...justWoken(), after('woken', text('The checks are fine.'), 'end_turn')]));
      // And an older version's run at its turn limit, which only the session's log says ended.
      fs.writeFileSync(logOf('limit', dir).replace(/\.jsonl$/, '.meta.json'), unfinishedMeta('limit'));
    },
  });
  try {
    await waitFor(() => p.says('works') === 'cut-off', 'the cards to say that they did not finish');
    assert.deepEqual(p.all(), { ...CUT_OFF, woken: 'The checks are fine.' });
  } finally {
    await deactivateBundle();
    await stopStandInsAndRemove(p.root);
  }
});
