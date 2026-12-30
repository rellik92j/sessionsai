// A session's subagent logs are read once, and again only when they change (src/subagentLogs.ts), by the sidebar's store
// and the transcripts together; and reading only the lines that count gives what reading every line would.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseSession, parseSubagentRun, readSubagentLog } = require('../out/sessionParser');
const { findSubagentRun, readNestedRuns, readSubagentRuns, SessionStore } = require('../out/sessionStore');
const { SubagentLogs } = require('../out/subagentLogs');
const { UsageCollector } = require('../out/usage');
const live = require('../out/liveSessions');

const ID = '5a5a5a5a-1111-4222-8333-944455556666';
const at = (s) => new Date(Date.parse('2026-10-05T10:00:00.000Z') + s * 1000).toISOString();
const usage = (output, more = {}) => ({ input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: output, ...more });
const base = (agentId) => ({ sessionId: ID, isSidechain: true, agentId });
const prompt = (agentId, text) => ({ ...base(agentId), type: 'user', message: { role: 'user', content: text }, uuid: `${agentId}-p`, timestamp: at(0) });
const says = (agentId, id, content, s, output = 50, more = {}) => ({
  ...base(agentId),
  type: 'assistant',
  message: { id, role: 'assistant', model: 'claude-opus-4-1', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, usage: usage(output, more) },
  uuid: `${agentId}-${id}-${s}`,
  timestamp: at(s),
});
const result = (agentId, toolId, content, s, more = {}) => ({
  ...base(agentId),
  type: 'user',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content, ...more }] },
  uuid: `${agentId}-${toolId}-${s}`,
  timestamp: at(s),
});
const claim = (toolId, key, agent) => ({ type: 'tool_use', id: toolId, name: 'mcp__agent-vault__vault_claim', input: { key, agent } });
const stopRow = (agentId, s) => ({ ...base(agentId), type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }, uuid: `${agentId}-stop${s}`, timestamp: at(s) });
const jsonl = (records) => records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';
const simple = (agentId, n) => [prompt(agentId, `Do part ${n}.`), says(agentId, `msg_${agentId}`, `Part ${n} is done.`, 5 + n, 100 * n)];
const MAIN = [
  { sessionId: ID, isSidechain: false, type: 'user', cwd: 'C:\\repo', message: { role: 'user', content: 'Do it all.' }, uuid: 'm1', timestamp: at(0) },
  { ...says('x', 'msg_main', 'Starting.', 1), isSidechain: false, agentId: undefined, uuid: 'm2' },
];

/** A session with subagents a1, a2 and a3 in a temporary projects folder, and a store whose subagent reads are counted. */
async function withSession(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-sublogs-'));
  try {
    const main = path.join(root, 'C--repo', `${ID}.jsonl`);
    const sub = path.join(root, 'C--repo', ID, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(main, jsonl(MAIN));
    const logFile = (id) => path.join(sub, `agent-${id}.jsonl`);
    const metaFile = (id) => path.join(sub, `agent-${id}.meta.json`);
    ['a1', 'a2', 'a3'].forEach((id, i) => {
      fs.writeFileSync(logFile(id), jsonl(simple(id, i + 1)));
      fs.writeFileSync(metaFile(id), JSON.stringify({ agentType: 'helper', toolUseId: `toolu_${id}`, ...(id === 'a3' ? { parentAgentId: 'a1' } : {}) }));
    });
    const reads = [];
    /** Names of the files read since the last call, sorted. */
    const taken = () => reads.splice(0).sort();
    const hooks = { before: undefined };
    const logs = new SubagentLogs(async (file) => {
      reads.push(path.basename(file));
      await hooks.before?.(file);
      return fs.promises.readFile(file);
    });
    const store = new SessionStore(root, {}, logs);
    let grown = 0;
    const growMain = () => fs.appendFileSync(main, jsonl([{ type: 'custom-title', customTitle: `Name ${++grown}`, sessionId: ID }]));
    /** The store's session, checked to be what a store that read everything afresh gives. */
    const load = async () => {
      const sessions = await store.load();
      assert.deepEqual(sessions, await new SessionStore(root).load());
      return sessions[0];
    };
    await run({ root, main, sub, logFile, metaFile, taken, hooks, logs, store, growMain, load });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a main log change reads no subagent log, and a changed, new, replaced or removed one is the only one read', () =>
  withSession(async ({ main, logFile, taken, growMain, load }) => {
    const first = await load();
    assert.deepEqual(taken(), ['agent-a1.jsonl', 'agent-a2.jsonl', 'agent-a3.jsonl'], 'each once, and no meta file');
    assert.equal(first.usage.tokens.output, 50 + 100 + 200 + 300);
    assert.equal(first.usage.requests, 4);
    assert.match(first.searchText, /Part 2 is done/);

    growMain();
    const renamed = await load();
    assert.equal(renamed.title, 'Name 1');
    assert.deepEqual(renamed.usage, first.usage);
    assert.deepEqual(taken(), []);

    // Grown.
    growMain();
    fs.appendFileSync(logFile('a2'), jsonl([says('a2', 'msg_a2b', 'And one more thing.', 20, 1000)]));
    assert.equal((await load()).usage.tokens.output, 1650);
    assert.deepEqual(taken(), ['agent-a2.jsonl']);

    // New.
    fs.writeFileSync(logFile('a4'), jsonl(simple('a4', 4)));
    assert.equal((await load()).usage.tokens.output, 2050);
    assert.deepEqual(taken(), ['agent-a4.jsonl']);

    // Shortened.
    fs.writeFileSync(logFile('a2'), jsonl(simple('a2', 2)));
    assert.equal((await load()).usage.tokens.output, 1050);
    assert.deepEqual(taken(), ['agent-a2.jsonl']);

    // Replaced by one as long, with an earlier time.
    fs.writeFileSync(logFile('a2'), jsonl(simple('a2', 2)).replace('"output_tokens":200', '"output_tokens":900'));
    fs.utimesSync(logFile('a2'), new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'));
    assert.equal((await load()).usage.tokens.output, 1750);
    assert.deepEqual(taken(), ['agent-a2.jsonl']);

    // Removed: what it added goes, and nothing of it is kept.
    const text = fs.readFileSync(logFile('a2'));
    fs.rmSync(logFile('a2'));
    assert.equal((await load()).usage.tokens.output, 850);
    assert.deepEqual(taken(), []);
    fs.writeFileSync(logFile('a2'), text);
    fs.utimesSync(logFile('a2'), new Date('2026-10-01T00:00:00Z'), new Date('2026-10-01T00:00:00Z'));
    assert.equal((await load()).usage.tokens.output, 1750);
    assert.deepEqual(taken(), ['agent-a2.jsonl']);

    // The session's log gone: so is all that was kept for it.
    const mainText = fs.readFileSync(main);
    fs.rmSync(main);
    assert.equal(await load(), undefined);
    fs.writeFileSync(main, mainText);
    await load();
    assert.equal(taken().length, 4);
  }));

test("the sidebar and a transcript share one read, also when both ask at once; a run's meta file is read on its own", () =>
  withSession(async ({ main, metaFile, taken, logs, store, load }) => {
    const [, runs] = await Promise.all([store.load(), readSubagentRuns(main, ID, logs), readSubagentRuns(main, ID, logs)]);
    const metas = ['agent-a1.meta.json', 'agent-a2.meta.json', 'agent-a3.meta.json'];
    assert.deepEqual(taken(), ['agent-a1.jsonl', ...metas.slice(0, 1), 'agent-a2.jsonl', metas[1], 'agent-a3.jsonl', metas[2]].sort());
    assert.deepEqual(runs, await readSubagentRuns(main, ID));
    assert.equal(runs[1].reply, 'Part 2 is done.');

    // What a caller does to a run stays its own.
    runs[1].reply = 'changed';
    assert.equal((await readSubagentRuns(main, ID, logs))[1].reply, 'Part 2 is done.');
    assert.deepEqual((await readNestedRuns(main, ID, 'a1', logs)).map((r) => r.agentId), ['a3']);
    assert.deepEqual(taken(), []);

    // A meta file that changed, and one that comes after its log.
    fs.writeFileSync(metaFile('a2'), JSON.stringify({ agentType: 'helper', toolUseId: 'toolu_a2', parentAgentId: 'a1', stoppedByUser: true }));
    const nested = await readNestedRuns(main, ID, 'a1', logs);
    assert.deepEqual(nested.map((r) => [r.agentId, r.stopped, r.reply]), [['a2', true, undefined], ['a3', undefined, 'Part 3 is done.']]);
    assert.deepEqual(taken(), ['agent-a2.meta.json']);
    fs.rmSync(metaFile('a3'));
    assert.equal((await readSubagentRuns(main, ID, logs))[2].toolUseId, undefined);
    fs.writeFileSync(metaFile('a3'), JSON.stringify({ toolUseId: 'toolu_late' }));
    assert.equal((await readSubagentRuns(main, ID, logs))[2].toolUseId, 'toolu_late');
    assert.deepEqual(taken(), ['agent-a3.meta.json']);
    await load();
    assert.deepEqual(taken(), []);
  }));

test('a log that grows while it is read is read again, and a read of its older self is not shared', () =>
  withSession(async ({ main, logFile, taken, hooks, logs, store, load }) => {
    const more = jsonl([says('a1', 'msg_more', 'More.', 30, 5000)]);
    // The write lands once the log's size and time were taken and before its bytes are: what is kept must not pass for
    // the grown log's, whichever of the two it holds.
    hooks.before = (file) => {
      if (file === logFile('a1')) {
        hooks.before = undefined;
        fs.appendFileSync(file, more);
      }
    };
    await store.load();
    taken();
    assert.equal((await load()).usage.tokens.output, 5650);
    assert.deepEqual(taken(), ['agent-a1.jsonl']);

    // A read is under way when the log grows, and a second caller asks: it reads for itself.
    let release;
    const held = new Promise((r) => (release = r));
    let started;
    const reading = new Promise((r) => (started = r));
    fs.appendFileSync(logFile('a1'), jsonl([says('a1', 'msg_more2', 'Still more.', 31, 1)]));
    hooks.before = () => {
      hooks.before = undefined;
      started();
      return held;
    };
    const slow = readSubagentRuns(main, ID, logs);
    await reading;
    fs.appendFileSync(logFile('a1'), jsonl([says('a1', 'msg_more3', 'The last word.', 32, 1)]));
    assert.equal((await readSubagentRuns(main, ID, logs))[0].reply, 'The last word.');
    release();
    await slow;
    assert.deepEqual(taken().filter((n) => n.endsWith('.jsonl')), ['agent-a1.jsonl', 'agent-a1.jsonl']);
    // The slow read coming back last leaves the newer one's in place.
    assert.equal((await readSubagentRuns(main, ID, logs))[0].reply, 'The last word.');
    assert.deepEqual(taken(), []);
  }));

test('a subagent log that could not be read is tried again, and what was read of the others is kept', () =>
  withSession(async ({ logFile, taken, hooks, store, load }) => {
    hooks.before = (file) => {
      if (file === logFile('a2')) {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      }
    };
    const [without] = await store.load();
    assert.equal(without.usage.tokens.output, 450);
    taken();
    // Still not readable: only that log is tried, and the session is not parsed again.
    assert.equal((await store.load())[0], without);
    assert.deepEqual(taken(), ['agent-a2.jsonl']);
    hooks.before = undefined;
    assert.equal((await load()).usage.tokens.output, 650);
    assert.deepEqual(taken(), ['agent-a2.jsonl']);
    await load();
    assert.deepEqual(taken(), []);
  }));

test("a Copilot CLI session whose workspace.yaml could not be read gets it at the next load, and one without the file is not read again", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-yaml-'));
  const fsp = require('fs/promises');
  const realReadFile = fsp.readFile;
  try {
    const dir = path.join(root, 'session-state', 'c1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), jsonl([{ type: 'user.message', data: { content: 'Hello.' }, id: 'e1', timestamp: at(0) }]));
    const yaml = path.join(dir, 'workspace.yaml');
    fs.writeFileSync(yaml, 'id: c1\ncwd: C:\\repo\\garden\n');
    let busy = true;
    let reads = [];
    fsp.readFile = function (f, ...rest) {
      reads.push(path.basename(String(f)));
      return busy && f === yaml ? Promise.reject(Object.assign(new Error('busy'), { code: 'EBUSY' })) : realReadFile.call(this, f, ...rest);
    };
    const store = new SessionStore(path.join(root, 'none'), { copilotDir: root });
    assert.equal((await store.load())[0].cwd, undefined);
    busy = false;
    assert.equal((await store.load())[0].cwd, 'C:\\repo\\garden');
    reads = [];
    await store.load();
    assert.deepEqual(reads, []);
    fs.rmSync(yaml);
    assert.equal((await store.load())[0].cwd, undefined);
    reads = [];
    await store.load();
    assert.deepEqual(reads, [], 'no file is not a failed read');
  } finally {
    fsp.readFile = realReadFile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("opening one run reads its log alone; one under another name is looked for, and an id never leads out of the folder", () =>
  withSession(async ({ root, main, sub, logFile, taken, logs }) => {
    const run = await findSubagentRun(main, ID, 'a2', logs);
    assert.equal(run.reply, 'Part 2 is done.');
    assert.equal(run.file, logFile('a2'));
    assert.equal(run.agentType, 'helper');
    assert.deepEqual(taken(), ['agent-a2.jsonl', 'agent-a2.meta.json']);

    // Its records name another agent, and another log's name this one.
    fs.writeFileSync(logFile('a2'), jsonl(simple('a9', 9)));
    fs.writeFileSync(logFile('moved'), jsonl(simple('a2', 2)));
    assert.equal((await findSubagentRun(main, ID, 'a2', logs)).file, logFile('moved'));
    assert.equal((await findSubagentRun(main, ID, 'a9', logs)).file, logFile('a2'));
    assert.equal(await findSubagentRun(main, ID, 'a0', logs), undefined);

    // Another session's run.
    fs.writeFileSync(logFile('b1'), jsonl(simple('b1', 1)).replaceAll(ID, 'other'));
    assert.equal(await findSubagentRun(main, ID, 'b1', logs), undefined);

    fs.writeFileSync(path.join(root, 'C--repo', 'outside.jsonl'), jsonl(simple('out', 1)));
    fs.mkdirSync(path.join(sub, 'agent-x'));
    taken();
    assert.equal(await findSubagentRun(main, ID, 'x/../../../outside', logs), undefined);
    assert.ok(!taken().includes('outside.jsonl'));
  }));

test('a waiting subagent: its log is read once, and a later wait gets another answer from it', () =>
  withSession(async ({ main, logFile, taken, hooks, logs }) => {
    // It started a shell, which ended, and went on with a tool call at 40 s.
    fs.writeFileSync(
      logFile('a1'),
      jsonl([
        prompt('a1', 'Build it.'),
        says('a1', 'msg_1', [{ type: 'tool_use', id: 'toolu_sh', name: 'Bash', input: { command: 'npm run build', run_in_background: true } }], 10),
        { ...result('a1', 'toolu_sh', 'Command running in background with ID: sh1.', 11), toolUseResult: { backgroundTaskId: 'sh1' } },
        {
          ...base('a1'),
          type: 'user',
          message: { role: 'user', content: '<task-notification>\n<task-id>sh1</task-id>\n<status>completed</status>\n<summary>Done</summary>\n</task-notification>' },
          uuid: 'n1',
          timestamp: at(35),
        },
        says('a1', 'msg_2', [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: 'a.txt' } }], 40),
      ]),
    );
    const settle = async (since) => {
      const tasks = [{ kind: 'agent', id: 'a1', waiting: true, waitingSince: Date.parse(at(since)) }];
      const kept = await live.settleWaitingFromDisk(tasks, main, ID, (f) => logs.waiting(f));
      assert.deepEqual(kept, await live.settleWaitingFromDisk(tasks, main, ID));
      return kept.map((t) => !!t.waiting);
    };
    assert.deepEqual(await settle(20), [false], 'it went on since: working');
    assert.deepEqual(await settle(50), [], 'it has not gone on since, and its shell ended: done');
    assert.deepEqual(taken(), ['agent-a1.jsonl']);
    fs.appendFileSync(logFile('a1'), jsonl([says('a1', 'msg_3', [{ type: 'tool_use', id: 'toolu_r2', name: 'Read', input: { file_path: 'b.txt' } }], 60)]));
    assert.deepEqual(await settle(50), [false]);
    assert.deepEqual(taken(), ['agent-a1.jsonl']);
    // A log that cannot be read leaves the task as the main log has it.
    fs.appendFileSync(logFile('a1'), '\n');
    hooks.before = () => Promise.reject(new Error('busy'));
    assert.deepEqual(await live.settleWaitingFromDisk([{ kind: 'agent', id: 'a1', waiting: true }], main, ID, (f) => logs.waiting(f)), [{ kind: 'agent', id: 'a1', waiting: true }]);
  }));

/** The usage and vault work of a session from every line of every log, in order, as they were worked out before SA-751. */
function everyLine(mainRecords, subagents) {
  const all = new UsageCollector();
  mainRecords.filter((r) => r.type === 'assistant').forEach((r) => all.add(r, false));
  subagents.flat().filter((r) => r?.type === 'assistant').forEach((r) => all.add(r, true));
  return all.summary([]);
}

test("a request's lines count once, by the last one's figures, also when the main log or another subagent has the same request", () => {
  const mainReply = (id, s, output) => ({ ...says('x', id, 'Main.', s, output), isSidechain: false, agentId: undefined });
  const main = [MAIN[0], mainReply('msg_shared', 1, 7), mainReply('msg_main', 2, 9)];
  const first = [
    prompt('a1', 'One.'),
    says('a1', 'msg_split', 'a', 10, 1),
    says('a1', 'msg_shared', 'b', 11, 20, { speed: 'fast', cache_creation: { ephemeral_1h_input_tokens: 150 } }),
    // The same request again, later, with other figures, and after another one began.
    says('a1', 'msg_split', 'c', 86400, 400, { input_tokens: 77, server_tool_use: { web_search_requests: 2 }, inference_geo: 'us' }),
    { ...says('a1', 'msg_untimed', 'd', 12, 3), timestamp: undefined },
    says('a1', 'msg_untimed', 'e', 13, 5),
  ];
  const second = [prompt('a2', 'Two.'), says('a2', 'msg_split', 'f', 172800, 401, { cache_read_input_tokens: 1 }), says('a2', 'msg_shared', 'g', 15, 21)];
  const logs = [first, second].map((r) => readSubagentLog(Buffer.from(jsonl(r))));
  assert.equal(logs[0].requests.length, 3, 'each request is kept once');
  const s = parseSession(jsonl(main), 'x.jsonl', 'C--repo', ID, logs);
  assert.deepEqual(s.usage, everyLine(main, [first, second]));
  assert.equal(s.usage.requests, 4);
  assert.equal(s.usage.tokens.output, 21 + 9 + 401 + 5);
  assert.equal(s.usage.tokens.input, 40);
  assert.equal(s.requestCosts.find((c) => c.id === 'msg_split').time, Date.parse(at(10)));
  assert.deepEqual(parseSession(jsonl(main), 'x.jsonl', 'C--repo', ID, [first, second].map(jsonl)), s, 'the same from their text');
});

test('vault calls count once their result came, though only the lines that hold it are read', () => {
  const quoted = '{"type":"assistant","message":{"id":"msg_quoted","model":"claude-opus-4-1","content":[],"usage":{"output_tokens":999}}}';
  const log = [
    prompt('a1', 'Take one.'),
    says('a1', 'm1', [claim('toolu_v1', 'SA-1', 'w@one')], 10),
    result('a1', 'toolu_v1', 'held by another', 11, { is_error: true }),
    // Called again under the same id, as a resumed log does, and gone through; then a result that no call waits for.
    says('a1', 'm2', [claim('toolu_v1', 'SA-1', 'w@one')], 12),
    result('a1', 'toolu_other', `about toolu_v1: ${quoted}`, 13),
    result('a1', 'toolu_v1', 'ok', 14),
    result('a1', 'toolu_v1', 'ok', 15, { is_error: true }),
    says('a1', 'm3', [claim('toolu_v2', 'SA-2', 'w@one'), claim('toolu_v3', 'SA-3', 'w@one')], 16),
    result('a1', 'toolu_v3', 'ok', 17),
  ];
  const s = parseSession(jsonl(MAIN), 'x.jsonl', 'C--repo', ID, [readSubagentLog(Buffer.from(jsonl(log)))]);
  assert.deepEqual(s.vaultWork, [
    { key: 'SA-1', name: 'w@one', branch: 'one', claim: true, run: 'a1', at: Date.parse(at(12)), n: 1 },
    { key: 'SA-3', name: 'w@one', branch: 'one', claim: true, run: 'a1', at: Date.parse(at(16)), n: 1 },
  ]);
  assert.equal(s.usage.requests, 4, 'a reply quoted in a result is not one');
});

test('a log is read the same with a stop row last or before a reply, spaces in its JSON, a cut last line and ids that come late', () => {
  const run = (records) => parseSubagentRun(jsonl(records));
  const two = simple('a1', 1);
  assert.equal(run([...two, stopRow('a1', 20)]).stopped, true);
  assert.equal(run([...two, stopRow('a1', 20)]).reply, undefined);
  // A line follows the stop row that is no reply; and a reply cut short in the middle, which says nothing.
  assert.equal(run([...two, stopRow('a1', 20), { type: 'custom-title', customTitle: 'x' }]).stopped, true);
  const cut = JSON.stringify(says('a1', 'msg_cut', 'Cut.', 21)).slice(0, -30);
  assert.match(cut, /"type":"assistant"/);
  assert.equal(run([...two, stopRow('a1', 20), cut]).stopped, true);
  const resumed = run([...two, stopRow('a1', 20), says('a1', 'msg_after', 'Went on.', 22)]);
  assert.equal(resumed.stopped, undefined);
  assert.equal(resumed.reply, 'Went on.');
  assert.equal(resumed.timestamp, at(22));

  // Spaces after the colons, and Windows line ends with a byte-order mark.
  const spaced = two.map((r) => JSON.stringify(r).replace('"type":"assistant"', '"type" : "assistant"')).join('\r\n');
  assert.match(spaced, /"type" : "assistant"/);
  assert.deepEqual(readSubagentLog(Buffer.from(`\ufeff${spaced}`)), readSubagentLog(Buffer.from(jsonl(two))));

  // No agent id on the first records, a blank and a broken line, and a prompt that is no plain one.
  const late = [
    '',
    '{broken',
    'null',
    { type: 'user', isMeta: true, message: { content: 'Not the prompt.' } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'nor this' }] } },
    { type: 'user', message: { content: [{ type: 'text', text: '<system-reminder>no</system-reminder>The prompt.' }] } },
    { type: 'system', agentId: 'a1' },
    { type: 'system', sessionId: ID },
    says('a1', 'msg_1', 'One, ', 5),
    says('a1', 'msg_1', 'two.', 6),
  ];
  assert.deepEqual(run(late), { agentId: 'a1', sessionId: ID, prompt: 'The prompt.', reply: 'One, \n\ntwo.', timestamp: at(6) });
  assert.deepEqual(readSubagentLog(Buffer.alloc(0)), { stoppedRow: false, requests: [], vault: [] });
});
