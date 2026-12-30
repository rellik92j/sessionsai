// SA-785: a fork's log has the calls of the subagents its original ran, but Claude Code leaves their logs in the
// original's folder (docs/dev/claude-fork.md section 7). The fork's transcript reads them from there. The original is
// test/fixtures/claude-subagents; its forks are made here, as `claude --fork-session` copies a log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore, readShownRuns } = require('../out/sessionStore');
const { originalsOf } = require('../out/forks');
const { collectInsights } = require('../out/insights');
const { parseTranscriptAndTasks } = require('../out/transcripts');
const { activateWithSidebar, relocate, waitFor } = require('./helpers/activation');

const A = '5e1f0c2a-1111-4222-8333-944455556666';
const B = 'b0b0b0b0-1111-4222-8333-944455556666';
const C = 'c0c0c0c0-1111-4222-8333-944455556666';
const BACKGROUND = 'a1111111111111111';
const ONE_OFF = 'a2222222222222222';
const OWN = 'a8888888888888888';
const at = (s) => new Date(Date.parse('2026-11-20T11:00:00.000Z') + s * 1000).toISOString();

/** A projects folder with the original A, B forked from A (with a run of its own), and C forked from B. */
async function withForks(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-fork-runs-'));
  const dir = path.join(root, 'claude', 'C--repo');
  const log = (id) => path.join(dir, `${id}.jsonl`);
  const lines = (recs) => recs.map((r) => `${JSON.stringify(r)}\n`).join('');
  const fork = (from, id, list, own) => {
    const copied = fs.readFileSync(log(from), 'utf8').split('\n').filter((l) => l && !l.includes('"derived-from"')).map((l) => l.split(from).join(id) + '\n').join('');
    fs.writeFileSync(log(id), lines([{ type: 'derived-from', v: 1, sessionId: id, sessions: list.map((from) => ({ type: 'claude_code_session', id: from, via: 'fork' })) }]) + copied + lines(own));
  };
  const cwd = path.join(root, 'repo');
  const base = (id, s) => ({ sessionId: id, isSidechain: false, cwd, uuid: `${id.slice(0, 2)}-${s}`, timestamp: at(s) });
  const user = (id, s, content) => ({ ...base(id, s), type: 'user', message: { role: 'user', content } });
  const said = (id, s, content) => ({ ...base(id, s), type: 'assistant', message: { id: `msg_${id.slice(0, 2)}${s}`, role: 'assistant', model: 'claude-sonnet-5-5', content, usage: { input_tokens: 10, output_tokens: 5 } } });
  try {
    fs.cpSync(path.join(__dirname, 'fixtures', 'claude-subagents'), path.join(root, 'claude'), { recursive: true });
    relocate(path.join(root, 'claude'), 'C:\\repo', cwd);
    for (const other of fs.readdirSync(dir).filter((n) => !n.startsWith(A))) {
      fs.rmSync(path.join(dir, other), { recursive: true });
    }
    fork(A, B, [A], [
      { type: 'custom-title', sessionId: B, customTitle: 'Fork B' },
      user(B, 1, 'Ask one more in the fork'),
      said(B, 2, [{ type: 'tool_use', id: 'toolu_OWN', name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Own run', prompt: 'Look once more.' } }]),
      user(B, 9, [{ type: 'tool_result', tool_use_id: 'toolu_OWN', content: [{ type: 'text', text: `Seen.\nagentId: ${OWN}` }] }]),
    ]);
    const ownDir = path.join(dir, B, 'subagents');
    fs.mkdirSync(ownDir, { recursive: true });
    fs.writeFileSync(path.join(ownDir, `agent-${OWN}.jsonl`), lines([
      { ...user(B, 3, 'Look once more.'), isSidechain: true, agentId: OWN },
      { ...said(B, 4, [{ type: 'text', text: 'Seen it in the fork.' }]), isSidechain: true, agentId: OWN },
    ]));
    fork(B, C, [A, B], [{ type: 'custom-title', sessionId: C, customTitle: 'Fork C' }, user(C, 20, 'And on in the second fork')]);
    await run({ root, dir, log, load: () => new SessionStore(path.join(root, 'claude')).load() });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const agentFile = (dir, id, agent) => path.join(dir, id, 'subagents', `agent-${agent}.jsonl`);

test("a fork's transcript has the runs it copied, from the original and on up, and its own from its own folder", () =>
  withForks(async ({ dir, log, load }) => {
    const all = await load();
    const session = (id) => all.find((s) => s.id === id);
    const shown = async (id) => {
      const s = session(id);
      const { originals } = originalsOf(s, all);
      const { runs, copied } = await readShownRuns(s, originals);
      const { entries } = parseTranscriptAndTasks(s, fs.readFileSync(log(id), 'utf8'), runs);
      return { agents: collectInsights(entries).subagents.map((a) => a.agentId), copied: Object.fromEntries(copied), entries };
    };
    const [a, b, c] = [agentFile(dir, A, BACKGROUND), agentFile(dir, A, ONE_OFF), agentFile(dir, B, OWN)];
    const first = await shown(A);
    assert.deepEqual([first.agents, first.copied], [[BACKGROUND, ONE_OFF], {}]);
    const second = await shown(B);
    assert.deepEqual([second.agents, second.copied], [[BACKGROUND, ONE_OFF, OWN], { [BACKGROUND]: a, [ONE_OFF]: b }]);
    const third = await shown(C);
    assert.deepEqual([third.agents, third.copied], [[BACKGROUND, ONE_OFF, OWN], { [BACKGROUND]: a, [ONE_OFF]: b, [OWN]: c }]);
    assert.ok(![second, third].some((s) => /FOREIGN REPLY|OTHER SESSION REPLY/.test(JSON.stringify(s.entries))), "a log in the original's folder that answered another session");
    // A run the fork has a log of itself is read there, not from the original.
    fs.copyFileSync(a, agentFile(dir, B, BACKGROUND));
    fs.writeFileSync(agentFile(dir, B, BACKGROUND), fs.readFileSync(a, 'utf8').split(A).join(B));
    assert.deepEqual((await shown(B)).copied, { [ONE_OFF]: b });
    assert.equal((await shown(C)).copied[BACKGROUND], agentFile(dir, B, BACKGROUND), 'the nearest one');
  }));

test('what a session costs, changed and committed does not take in the runs it only shows', () =>
  withForks(async ({ dir, load }) => {
    const figures = (all) => all.map((s) => [s.id, s.usage, s.requestCosts, s.changedFiles, s.commitCount, s.vaultWork]).sort();
    const before = figures(await load());
    const forkCost = (all) => all.find(([id]) => id === B)[1].subagentCost;
    assert.ok(before.find(([id]) => id === A)[1].subagentCost > 0, 'the runs cost the original something');
    for (const agent of [BACKGROUND, ONE_OFF]) {
      fs.rmSync(agentFile(dir, A, agent));
    }
    const after = figures(await load());
    assert.equal(forkCost(after), forkCost(before));
    assert.deepEqual(after.filter(([id]) => id !== A), before.filter(([id]) => id !== A));
  }));

test('Open run, progress and Session details in a fork, and what is said when the original is gone', () =>
  withForks(async ({ root, dir, log }) => {
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none') },
      providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [],
    };
    await activateWithSidebar(state);
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${C}` });
    const [panel] = state.panels;
    const page = () => panel.webview.html;
    const open = (agent) => panel.onMessage({ command: 'openSubagent', arg: agent });
    const fork = page();
    for (const agent of [BACKGROUND, ONE_OFF, OWN]) {
      assert.match(fork, new RegExp(`class="subagent-open" data-cmd="openSubagent" data-arg="${agent}"`), `Open run on the card of ${agent}`);
      assert.match(fork, new RegExp(`class="side-row subagent-row" data-cmd="openSubagent" data-arg="${agent}"[^>]*Tokens are counted`), `its row, with its figures`);
    }
    // The run opens as the original's, two forks up, and Back to session leads to the fork again.
    await open(BACKGROUND);
    assert.match(page(), new RegExp(`data-session="claude:${A}`));
    assert.match(page(), /88 of 88 pass/);
    assert.match(page(), /title="Back to this fork of the session that ran this agent"><i class="codicon codicon-arrow-left"><\/i>Fork C</);
    assert.match(page(), /title="Back to Fork C"/);
    await panel.onMessage({ command: 'openParent' });
    assert.match(page(), new RegExp(`data-session="claude:${C}"`));
    // A run of the first fork, from the second.
    await open(OWN);
    assert.match(page(), new RegExp(`data-session="claude:${B}`));
    assert.match(page(), /Seen it in the fork\./);
    // The same run from the session that ran it goes back there.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${B}` });
    await open(OWN);
    assert.match(page(), /title="Back to the session that ran this agent"><i class="codicon codicon-arrow-left"><\/i>Fork B</);
    // With the original there but the run's log gone, nothing is said of the original.
    await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${B}` });
    fs.rmSync(agentFile(dir, A, ONE_OFF));
    await open(ONE_OFF);
    assert.match(state.infos.at(-1), /^This subagent run's log is no longer on disk/);
    // The original gone.
    fs.rmSync(log(A));
    fs.rmSync(path.join(dir, A), { recursive: true });
    await state.commands['claudeSessions.refresh']();
    await open(BACKGROUND);
    assert.match(state.infos.at(-1), /^This session is a fork\. If it copied this subagent's run, the run's log was with the original session, which is gone\./);
    await panel.onMessage({ command: 'refresh' });
    await waitFor(() => page().includes('Forked, original gone'), 'the page to be drawn again');
    assert.doesNotMatch(page(), new RegExp(`data-arg="${BACKGROUND}"`));
    assert.match(page(), /class="side-row subagent-row static" title="This session is a fork\./);
    assert.match(page(), new RegExp(`class="subagent-open" data-cmd="openSubagent" data-arg="${OWN}"`), "the fork's own run is still there");
    assert.deepEqual(state.errors, []);
  }));

test("By subagents in a fork's Session details: what its own runs changed and committed, not what the original's did", () =>
  withForks(async ({ root, dir }) => {
    /** Has a run edit `file` and commit as `subject`. */
    const works = (id, agent, file, subject, hash) => {
      const rec = (n, type, content) => ({ type, isSidechain: true, agentId: agent, sessionId: id, uuid: `${agent}-w${n}`, timestamp: at(5), message: { id: `${agent}-w${n}`, role: type, content } });
      const call = (n, name, input, result) => [rec(n, 'assistant', [{ type: 'tool_use', id: `${agent}-t${n}`, name, input }]), rec(n + 1, 'user', [{ type: 'tool_result', tool_use_id: `${agent}-t${n}`, content: result }])];
      const recs = [...call(1, 'Edit', { file_path: path.join(root, 'repo', file), old_string: 'a', new_string: 'b' }, 'Edited.'), ...call(3, 'Bash', { command: `git commit -m "${subject}"` }, `[main ${hash}] ${subject}\n 1 file changed`)];
      fs.appendFileSync(agentFile(dir, id, agent), recs.map((r) => `${JSON.stringify(r)}\n`).join(''));
    };
    works(A, BACKGROUND, 'original.ts', 'Work of the original', 'aaaaaa1');
    works(B, OWN, 'fork.ts', 'Work of the fork', 'bbbbbb2');
    const state = {
      projectsDir: path.join(root, 'claude'),
      config: { copilotDir: path.join(root, 'none'), vscodeUserDir: path.join(root, 'none') },
      providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [], infos: [],
    };
    await activateWithSidebar(state);
    const listed = async (id) => {
      await state.commands['claudeSessions.openTranscript']({ sessionKey: `claude:${id}` });
      const html = state.panels[0].webview.html;
      assert.ok(html.includes(`data-arg="${BACKGROUND}"`), 'the run is shown');
      return [...['original.ts', 'fork.ts'].filter((f) => new RegExp(`data-cmd="openSubagentFile"[^>]*><span class="side-main">${f.replace('.', '\\.')}<`).test(html)), ...['aaaaaa1', 'bbbbbb2'].filter((h) => html.includes(`data-cmd="showCommit" data-arg="${h}"`))];
    };
    assert.deepEqual(await listed(A), ['original.ts', 'aaaaaa1']);
    assert.deepEqual(await listed(B), ['fork.ts', 'bbbbbb2']);
    assert.deepEqual(await listed(C), []);
  }));
