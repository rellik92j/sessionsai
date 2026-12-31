// A request that more than one session's log holds is counted once in the Overview and in API spend (SA-714): a fork's
// log starts as a copy of the original's records, and a log can be copied by hand. Synthetic logs, in the shape
// `claude --fork-session` writes: the copied records keep their uuids, message ids and times, and take the new session
// id; the fork's own `derived-from` record names the original.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSession } = require('../out/sessionParser');
const { parseCopilotSession } = require('../out/copilotCliParser');
const { SessionStore } = require('../out/sessionStore');
const { buildOverview, OVERVIEW_RANGES, projectKey } = require('../out/overview');
const { monthSpend } = require('../out/apiSpend');
const { dayKey } = require('../out/usage');

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 9, 15, 12).getTime();
const jsonl = (recs) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 1e-9, `${what ?? ''} ${a} is not ${b}`);
const sum = (rows) => rows.reduce((n, r) => n + r.cost, 0);

/** Requests `ids`, each `daysAgo` back and costing $4 (1M Opus 5.5 input tokens), or $2 on Sonnet 5.5. */
const requests = (daysAgo, ids, model = 'claude-opus-5-5', usage = { input_tokens: 1_000_000, output_tokens: 0 }) =>
  ids.map((id) => ({ id, at: NOW - daysAgo * DAY, model, usage }));

const reply = (r, sessionId, more = {}) => ({
  type: 'assistant',
  uuid: `u-${r.id}`,
  sessionId,
  message: { ...(r.noId ? {} : { id: r.id }), model: r.model, content: [{ type: 'text', text: 'ok' }], usage: r.usage },
  timestamp: new Date(r.at).toISOString(),
  ...(r.more ?? {}),
  ...more,
});

/** The records of a session's log; `forkOf` adds the record a fork writes. For a fork of a fork it is a list, oldest first. `list`: the whole record, as `via:id`. */
function log(id, reqs, { cwd = '/north', forkOf, list } = {}) {
  return [
    ...(list?.length ? [{ type: 'derived-from', v: 1, sessionId: id, sessions: list.map((e) => e.split(':')).map(([via, from]) => ({ type: 'claude_code_session', id: from, via })) }] : []),
    ...(forkOf ? [{ type: 'derived-from', v: 1, sessionId: id, sessions: [{ type: 'claude_code_session', id: 'the-shell', via: 'subprocess' }, ...[forkOf].flat().map((from) => ({ type: 'claude_code_session', id: from, via: 'fork' }))] }] : []),
    { type: 'user', uuid: 'u-prompt', sessionId: id, cwd, message: { content: 'Do the work' }, timestamp: new Date(reqs[0].at).toISOString() },
    ...reqs.map((r) => reply(r, id)),
  ];
}

const session = (id, reqs, opts = {}) => parseSession(jsonl(log(id, reqs, opts)), `${opts.dir ?? 'p'}/${id}.jsonl`, 'p', id, opts.runs);

function permutations(list) {
  return list.length < 2 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
}

/** The Overview, checked: its bars, projects and models add up to its total, whatever order the sessions come in. */
function overview(sessions, range = 0, filter) {
  const views = permutations(sessions).map((list) => buildOverview(list, range, NOW, filter));
  const [o] = views;
  near(sum(o.buckets), o.totals.cost, 'bars');
  near(sum(o.projects), o.totals.cost, 'projects');
  near(sum(o.models), o.totals.cost, 'models');
  for (const b of o.buckets) {
    near(Object.values(b.byModel).reduce((n, c) => n + c, 0), b.cost, 'a bar by model');
    near(Object.values(b.byProject).reduce((n, c) => n + c, 0), b.cost, 'a bar by project');
  }
  const listed = (v) => Object.fromEntries(v.recentSessions.map((s) => [s.id.replace('claude:', ''), s.cost]).sort());
  for (const v of views) {
    near(v.totals.cost, o.totals.cost, 'another order');
    assert.deepEqual(listed(v), listed(o), 'the order the sessions come in does not matter');
  }
  return { ...o, listed: listed(o) };
}

const spend = (sessions) => {
  const [m, ...rest] = permutations(sessions).map((list) => monthSpend(list, NOW));
  for (const r of rest) {
    assert.deepEqual([r.usd, r.sessions], [m.usd, m.sessions]);
  }
  return [m.usd, m.sessions];
};

test('a fork: what it copied counts once, in the original, by day, month and model', () => {
  const first = [...requests(2, ['m1']), ...requests(1, ['m2'], 'claude-sonnet-5-5')];
  const original = session('aaa', [...first, ...requests(0, ['m3'])]);
  const fork = session('000', [...first, ...requests(0, ['m4'])], { forkOf: 'aaa' });
  assert.equal(fork.forkedFrom, 'aaa');
  assert.equal(original.forkedFrom, undefined);
  const o = overview([fork, original]);
  near(o.totals.cost, 4 + 2 + 4 + 4);
  assert.deepEqual(o.buckets.map((b) => [b.start, b.cost]), [[dayKey(NOW - 2 * DAY), 4], [dayKey(NOW - DAY), 2], [dayKey(NOW), 8]]);
  assert.deepEqual(o.models, [{ model: 'opus-5-5', cost: 12 }, { model: 'sonnet-5-5', cost: 2 }]);
  assert.deepEqual(o.listed, { '000': 4, aaa: 10 });
  assert.deepEqual(o.topSessions.map((s) => s.id), ['claude:aaa', 'claude:000']);
  assert.deepEqual(spend([fork, original]), [14, 2]);
  // Its own card and transcript read `usage`, which keeps what it inherited.
  near(fork.usage.cost, 10);
  near(fork.usage.daily[dayKey(NOW - 2 * DAY)]['opus-5-5'], 4);
  // Only cost is shared out: both are sessions, with their prompts.
  assert.deepEqual([o.totals.sessions, o.totals.prompts, o.totals.activeDays], [2, 2, 3]);
});

test('a fork with nothing of its own costs nothing, and is not a session that spent', () => {
  const reqs = requests(1, ['m1', 'm2']);
  const both = [session('aaa', reqs), session('bbb', reqs, { forkOf: 'aaa' })];
  const o = overview(both);
  assert.deepEqual(o.listed, { aaa: 8, bbb: 0 });
  assert.deepEqual(o.topSessions.map((s) => s.id), ['claude:aaa']);
  assert.deepEqual(spend(both), [8, 1]);
});

test('a fork of a fork: each request belongs to the session that made it', () => {
  const [a, b, c] = [requests(3, ['m1', 'm2']), requests(2, ['m3']), requests(1, ['m4'])];
  const first = session('ccc', a);
  const second = session('bbb', [...a, ...b], { forkOf: 'ccc' });
  // Its record starts with what the second's held. Taken for a fork of the first, it would claim the second's request.
  const third = session('aaa', [...a, ...b, ...c], { forkOf: ['ccc', 'bbb'] });
  assert.equal(third.forkedFrom, 'bbb');
  assert.deepEqual(overview([first, second, third]).listed, { ccc: 8, bbb: 4, aaa: 4 });
  assert.deepEqual(spend([first, second, third]), [16, 3]);
  // The one between deleted: its own request goes to the fork that still has it.
  assert.deepEqual(overview([first, third]).listed, { ccc: 8, aaa: 8 });
  // The original deleted: the earlier fork takes its place. Nothing is lost.
  assert.deepEqual(overview([second, third]).listed, { bbb: 12, aaa: 4 });
  assert.deepEqual(overview([third]).listed, { aaa: 16 });
});

test('sessions made with /clear and forks of them: each request counts once, whichever logs are gone', () => {
  // Which requests each log holds, oldest first, and its `derived-from` list (docs/dev/claude-fork.md section 6).
  const [a, b, e, y, z, f, g] = ['a1', 'b1', 'e1', 'y1', 'z1', 'f1', 'g1'].map((id, i) => requests(20 - i, [id]));
  const trees = {
    'a cleared fork, forked': { A: [a, []], B: [[...a, ...b], ['fork:A']], Z: [z, ['clear:B', 'fork:A']], F: [[...z, ...f], ['clear:B', 'fork:A', 'fork:Z']] },
    'cleared twice': { A: [a, []], B: [[...a, ...b], ['fork:A']], Y: [y, ['clear:B', 'fork:A']], Z: [z, ['clear:Y', 'clear:B', 'fork:A']] },
    'a cleared fork of a fork': { A: [a, []], B: [[...a, ...b], ['fork:A']], E: [[...a, ...b, ...e], ['fork:A', 'fork:B']], Z: [z, ['clear:E', 'fork:A', 'fork:B']] },
    'a cleared compacted fork': { A: [a, []], B: [[...a, ...b], ['fork:A', 'compact:B']], Z: [z, ['clear:B', 'fork:A', 'compact:B']] },
    'cleared in the process that made the fork': { A: [a, []], B: [[...a, ...b], ['fork:A']], Z: [z, ['clear:B']] },
    // The keys run backwards, so a tie would give the shared requests to the wrong one.
    'a cleared session, forked twice over': { Z: [z, ['clear:A']], F: [[...z, ...f], ['clear:A', 'fork:Z']], C: [[...z, ...f, ...g], ['clear:A', 'fork:Z', 'fork:F']] },
  };
  for (const [name, tree] of Object.entries(trees)) {
    const all = Object.entries(tree).map(([id, [reqs, list]]) => session(id, reqs, { list }));
    for (let here = 1; here < 1 << all.length; here++) {
      const some = all.filter((_, i) => here & (1 << i));
      const each = new Set(some.flatMap((s) => tree[s.id][0].map((r) => r.id)));
      near(overview(some).totals.cost, 4 * each.size, `${name}: ${some.map((s) => s.id)}`);
    }
    assert.deepEqual(overview(all).listed, Object.fromEntries(all.map((s) => [s.id, 4])), `${name}: each has its own`);
  }
  const [cleared, , last] = Object.entries(trees['a cleared session, forked twice over']).map(([id, [reqs, list]]) => session(id, reqs, { list }));
  assert.deepEqual(overview([cleared, last]).listed, { Z: 4, C: 8 }, 'the one between deleted');
});

test('two forks of one deleted original share what they copied once', () => {
  const a = requests(3, ['m1', 'm2']);
  const forks = [session('bbb', [...a, ...requests(1, ['m3'])], { forkOf: 'gone' }), session('aaa', [...a, ...requests(0, ['m4'])], { forkOf: 'gone' })];
  assert.deepEqual(overview(forks).listed, { aaa: 12, bbb: 4 });
});

test('forks that name each other do not hang, and count once', () => {
  const a = requests(1, ['m1']);
  near(overview([session('aaa', a, { forkOf: 'bbb' }), session('bbb', a, { forkOf: 'aaa' })]).totals.cost, 4);
});

test('a fork whose log does not say so: the earlier start, then the file made first, then the key', () => {
  const a = requests(2, ['m1']);
  const [x, y] = [session('aaa', a), session('bbb', a)];
  assert.deepEqual(overview([x, y]).listed, { aaa: 4, bbb: 0 }, 'nothing tells them apart');
  Object.assign(y, { fileCreated: 1000 });
  assert.deepEqual(overview([x, y]).listed, { aaa: 0, bbb: 4 }, 'only one has a date');
  Object.assign(x, { fileCreated: 2000 });
  assert.deepEqual(overview([x, y]).listed, { aaa: 0, bbb: 4 }, 'the file made first');
  const early = session('ccc', [...requests(5, ['m0']), ...a]);
  assert.deepEqual(overview([x, y, early]).listed, { aaa: 0, bbb: 0, ccc: 8 }, 'the session that started first');
});

test('the fork record: only its own, and only a fork', () => {
  const parse = (...recs) => parseSession(jsonl([...recs, ...log('me', requests(1, ['m1']))]), 'me.jsonl', 'p', 'me').forkedFrom;
  const from = (sessionId, ...sessions) => ({ type: 'derived-from', v: 1, sessionId, sessions });
  assert.equal(parse(from('me', { id: 'x', via: 'subprocess' }, { id: 'x', via: 'compact' })), undefined);
  assert.equal(parse(from('me', { id: 'me', via: 'fork' })), undefined, 'not of itself');
  assert.equal(parse(from('older', { id: 'oldest', via: 'fork' })), undefined, "a record copied from the original is the original's");
  assert.equal(parse(from('older', { id: 'oldest', via: 'fork' }), from('me', { id: 'older', via: 'fork' })), 'older');
  assert.equal(parse(from('me', null, 7, { via: 'fork' }, { id: 3, via: 'fork' }), { type: 'derived-from', sessionId: 'me' }, { type: 'derived-from', sessionId: 'me', sessions: {} }), undefined);
});

test('a filter leaves the shared cost with the original, so projects add up to all of them', () => {
  const a = requests(3, ['m1', 'm2']);
  const all = [session('aaa', a, { cwd: '/north' }), session('bbb', [...a, ...requests(0, ['m3'])], { cwd: '/south', forkOf: 'aaa' }), session('ccc', requests(1, ['m9']), { cwd: '/south' })];
  const [north, south] = [projectKey(all[0]), projectKey(all[1])];
  for (const range of OVERVIEW_RANGES) {
    const total = overview(all, range).totals.cost;
    near(overview(all, range, [north]).totals.cost + overview(all, range, [south]).totals.cost, total, `${range}`);
  }
  assert.deepEqual(overview(all, 0, [south]).listed, { bbb: 4, ccc: 4 });
  assert.deepEqual(overview(all, 0, [north]).listed, { aaa: 8 });
});

test('an original older than the range leaves the fork only its own cost', () => {
  const a = requests(40, ['m1', 'm2']);
  const both = [session('aaa', a), session('bbb', [...a, ...requests(0, ['m3'])], { forkOf: 'aaa' })];
  assert.deepEqual(overview(both, 7).listed, { bbb: 4 });
  assert.deepEqual(spend(both), [4, 1]);
  assert.deepEqual(overview(both, 90).listed, { aaa: 8, bbb: 4 });
});

test('a request one log cut short mid-reply counts at its finished cost', () => {
  const part = requests(1, ['m1'], 'claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 1 });
  const done = requests(1, ['m1'], 'claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 1_000_000 });
  const full = session('zzz', done).usage.cost;
  assert.ok(full > 20);
  for (const [original, fork] of [[part, done], [done, part]]) {
    const both = [session('aaa', original), session('bbb', fork, { forkOf: 'aaa' })];
    assert.deepEqual(overview(both).listed, { aaa: full, bbb: 0 });
    assert.deepEqual(spend(both), [full, 1]);
  }
});

test('requests with no message id are known by request id, then record id; with neither they never counted', () => {
  const byRequest = { ...requests(2, ['m1'])[0], noId: true, more: { requestId: 'req_1' } };
  const byRecord = { ...requests(1, ['m2'])[0], noId: true };
  const nothing = { ...requests(1, ['m3'])[0], noId: true, more: { uuid: undefined } };
  const reqs = [byRequest, byRecord, nothing];
  const both = [session('aaa', reqs), session('bbb', [...reqs, ...requests(0, ['m4'])], { forkOf: 'aaa' })];
  assert.deepEqual(overview(both).listed, { aaa: 8, bbb: 4 });
});

test("a subagent's log copied with the fork counts once", () => {
  const a = requests(1, ['m1']);
  const run = (id) => jsonl(requests(1, ['s1', 's2']).map((r) => reply(r, id, { isSidechain: true, agentId: 'helper' })));
  const both = [session('aaa', a, { runs: [run('aaa')] }), session('bbb', a, { forkOf: 'aaa', runs: [run('bbb')] })];
  near(both[1].usage.subagentCost, 8);
  assert.deepEqual(overview(both).listed, { aaa: 12, bbb: 0 });
});

test('requests with no known price or no time stay out, as before', () => {
  const odd = [...requests(1, ['m1'], 'claude-unpriced-9'), ...requests(1, ['m2'])];
  const both = [session('aaa', odd), session('bbb', odd, { forkOf: 'aaa' })];
  assert.deepEqual(both[0].requestCosts.map((r) => r.id), ['m2']);
  near(overview(both).totals.cost, 4);
});

test('sessions that share nothing keep exactly their own figures', () => {
  // Thirds do not add up exactly, so adding them in another way would show.
  const third = { input_tokens: 333_333, output_tokens: 7 };
  const list = ['aaa', 'bbb', 'ccc'].map((id, i) => session(id, [...requests(i, [`${id}1`, `${id}2`], undefined, third), ...requests(i, [`${id}3`], 'claude-sonnet-5-5', third)]));
  const bare = list.map(({ requestCosts, forkedFrom, ...s }) => s);
  for (const range of OVERVIEW_RANGES) {
    assert.deepEqual(buildOverview(list, range, NOW), buildOverview(bare, range, NOW));
  }
  assert.deepEqual(monthSpend(list, NOW), monthSpend(bare, NOW));
});

test('Copilot CLI: a request two logs hold counts once, and a total with no request behind it always counts', () => {
  const at = (n) => new Date(NOW - n * DAY).toISOString();
  const record = (sequence, n) => ({
    type: 'session.usage_record',
    id: `r${sequence}`,
    timestamp: at(n),
    data: { usage: { model: 'claude-sonnet-4.5', initiator: 'user', inputTokens: 10, outputTokens: 5, accounting: { sourceSessionId: 'one', sequence }, copilotUsage: { totalNanoAiu: 1e11 } } },
  });
  const cop = (id, recs) => parseCopilotSession(jsonl([{ type: 'session.start', timestamp: at(3), data: { sessionId: id } }, ...recs]), `${id}/events.jsonl`, id);
  // The first log's running total holds $2 more than its one record.
  const one = cop('one', [record(1, 2), { type: 'session.usage_checkpoint', timestamp: at(1), data: { totalNanoAiu: 3e11 } }]);
  const two = cop('two', [record(1, 2), record(2, 0)]);
  near(one.usage.cost, 3);
  near(two.usage.cost, 2);
  const claude = session('aaa', requests(0, ['m1']));
  const o = overview([one, two, claude]);
  assert.deepEqual(o.listed, { 'copilot-cli:one': 3, 'copilot-cli:two': 1, aaa: 4 });
  near(o.totals.cost, 8);
  assert.deepEqual(spend([one, two, claude]), [4, 1], 'not Claude API spend');
});

// ---------- the store ----------

function tempProjects(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-copies-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    write(file, text) {
      const p = path.join(root, file);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
      return p;
    },
  };
}
const folders = (sessions) => sessions.map((s) => s.projectDir).sort();

test('an exact copy of a log is one session: the one in the folder its session ran in', async (t) => {
  const { root, write } = tempProjects(t);
  const text = jsonl(log('one', requests(1, ['m1'])));
  write('-north/one.jsonl', text);
  write('-a-copy/one.jsonl', text);
  write('-z-copy/one.jsonl', text);
  const store = new SessionStore(root);
  const sessions = await store.load();
  assert.deepEqual(folders(sessions), ['-north']);
  assert.ok(sessions[0].fileCreated > 0);
  const o = overview(sessions);
  assert.deepEqual([o.totals.cost, o.totals.sessions, o.totals.prompts], [4, 1, 1]);
  assert.deepEqual(spend(sessions), [4, 1]);

  // Work goes on in one copy: they are no longer the same, so neither is hidden, and what they share counts once.
  write('-z-copy/one.jsonl', text + jsonl([reply(requests(0, ['m2'])[0], 'one')]));
  const later = await store.load();
  assert.deepEqual(folders(later), ['-north', '-z-copy']);
  near(overview(later).totals.cost, 8);
  assert.deepEqual(spend(later)[0], 8);
});

test('a copy without the subagent logs does not hide the log that has them', async (t) => {
  const { root, write } = tempProjects(t);
  const text = jsonl(log('one', requests(1, ['m1'])));
  write('-north/one.jsonl', text);
  write('-other/one.jsonl', text);
  write('-other/one/subagents/agent-x.jsonl', jsonl(requests(1, ['s1']).map((r) => reply(r, 'one', { isSidechain: true, agentId: 'x' }))));
  const sessions = await new SessionStore(root).load();
  assert.deepEqual(folders(sessions), ['-other']);
  near(overview(sessions).totals.cost, 8);
});

test('two logs of one session of the same length but not the same are both kept', async (t) => {
  const { root, write } = tempProjects(t);
  write('-north/one.jsonl', jsonl(log('one', requests(1, ['m1']))));
  write('-other/one.jsonl', jsonl(log('one', requests(1, ['m2']))));
  const sessions = await new SessionStore(root).load();
  assert.equal(sessions.length, 2);
  near(overview(sessions).totals.cost, 8);
});
