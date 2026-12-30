// SA-733: which session a fork came from, and a session's own forks. On the sidebar card, in the transcript's header and
// in Session details. Synthetic logs, in the shape `claude --fork-session` writes (docs/dev/rewind-and-checkpoints.md).
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseSession } = require('../out/sessionParser');
const { forkLabel, forkLinks, forkOrigin } = require('../out/forks');
const { activateWithSidebar, deactivateBundle, removeTempFolder, waitFor, writeSession } = require('./helpers/activation');

/** out/transcriptPanel.js, loaded against a stand-in for the vscode module that it only needs at load time. */
function loadPanel() {
  const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? stub : originalLoad.call(this, request, ...rest);
  };
  try {
    return require(path.join(__dirname, '..', 'out', 'transcriptPanel.js'));
  } finally {
    Module._load = originalLoad;
  }
}

const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-01T09:00:00.000Z');
/** A `derived-from` record; each entry is `[via, id]`. What the original's own record held comes first. */
const derivedFrom = (sessionId, ...entries) => ({ type: 'derived-from', v: 1, sessionId, sessions: entries.map(([via, id]) => ({ type: 'claude_code_session', id, via })) });
const derived = (sessionId, from) => derivedFrom(sessionId, ['subprocess', 'the-shell'], ['fork', from]);
const named = (sessionId, title) => ({ type: 'custom-title', sessionId, customTitle: title });
const prompt = (sessionId, hours, text = 'Do the work') => ({ type: 'user', uuid: `u-${hours}`, sessionId, cwd: '/north', message: { content: text }, timestamp: new Date(T0 + hours * HOUR).toISOString() });
const parse = (id, recs) => parseSession(recs.map((r) => JSON.stringify(r)).join('\n') + '\n', `p/${id}.jsonl`, 'p', id);

const original = parse('aaa', [prompt('aaa', 0), named('aaa', 'First')]);
const fork = parse('bbb', [derived('bbb', 'aaa'), prompt('bbb', 0), prompt('bbb', 1), named('bbb', 'Second')]);
const forkOfFork = parse('ccc', [derivedFrom('ccc', ['fork', 'aaa'], ['fork', 'bbb']), prompt('ccc', 0), prompt('ccc', 2), named('ccc', 'Third')]);

test('a fork names its original, and the original lists it; neither end has the other', () => {
  const all = [fork, original];
  assert.deepEqual(forkLinks(fork, all), { from: { key: 'claude:aaa', title: 'First' }, forks: [] });
  assert.deepEqual(forkLinks(original, all), { forks: [{ key: 'claude:bbb', title: 'Second', lastTime: T0 + HOUR }] });
});

test('a fork of a fork names the fork it came from, and only that one lists it', () => {
  const all = [forkOfFork, fork, original];
  assert.deepEqual(forkOrigin(forkOfFork, all), { key: 'claude:bbb', title: 'Second' });
  assert.deepEqual(forkLinks(fork, all).forks.map((f) => f.key), ['claude:ccc']);
  assert.deepEqual(forkLinks(original, all).forks.map((f) => f.key), ['claude:bbb']);
});

test('entries inherited from the original, of any kind and on either side, do not change which fork is named', () => {
  const from = (...recs) => forkOrigin(parse('ccc', [...recs, prompt('ccc', 0)]), [fork, original])?.key;
  assert.equal(from(derivedFrom('ccc', ['subprocess', 'shell-1'], ['fork', 'bbb'], ['subprocess', 'shell-2'])), 'claude:bbb');
  assert.equal(from(derivedFrom('ccc', ['resume', 'bbb'], ['fork', 'bbb'], ['clear', 'bbb'], ['launch', 'bbb'])), 'claude:bbb');
  assert.equal(from(derivedFrom('ccc', ['subprocess', 'shell-1'], ['fork', 'aaa'], ['subprocess', 'shell-2'], ['fork', 'bbb'], ['subprocess', 'shell-3'])), 'claude:bbb');
  assert.equal(from(derivedFrom('ccc', ['fork', 'aaa'], ['fork', 'bbb'], ['fork', 'ccc'])), 'claude:bbb', 'not of itself');
});

test('of several own records the last that names a fork counts', () => {
  const from = (...recs) => forkOrigin(parse('ccc', [...recs, prompt('ccc', 0)]), [fork, original])?.key;
  const own = derivedFrom('ccc', ['fork', 'aaa'], ['fork', 'bbb']);
  assert.equal(from(own, own), 'claude:bbb', 'written again');
  assert.equal(from(own, derivedFrom('ccc', ['fork', 'aaa'], ['fork', 'bbb'], ['compact', 'ccc'])), 'claude:bbb', 'written again with more');
  assert.equal(from(own, derivedFrom('ccc', ['compact', 'ccc'])), 'claude:bbb', 'a later one with no fork takes nothing away');
  assert.equal(from(derivedFrom('ccc', ['fork', 'aaa']), own), 'claude:bbb', 'the later one knows more');
});

test('an original that is gone is said to be, with nothing to open', () => {
  assert.deepEqual(forkOrigin(fork, [fork]), {});
  // The one between deleted: the first session is not named in its place.
  assert.deepEqual(forkOrigin(forkOfFork, [forkOfFork, original]), {});
  assert.deepEqual(forkLinks(original, [forkOfFork, original]), { forks: [] });
});

test("an old fork's copied records still carry the original's id: only a record of its own makes it a fork", () => {
  // Copied from a session that was a fork itself: that record says where the original came from, not this one.
  const copied = [derived('bbb', 'aaa'), prompt('bbb', 0)];
  const old = parse('ddd', [...copied, prompt('ddd', 3), named('ddd', 'Old')]);
  assert.equal(forkOrigin(old, [old, fork, original]), undefined);
  assert.deepEqual(forkLinks(original, [old, fork, original]).forks.map((f) => f.key), ['claude:bbb']);
  // With one of its own as well, it is a fork of the session it was copied from.
  const both = parse('eee', [...copied, derived('eee', 'bbb'), prompt('eee', 3)]);
  assert.deepEqual(forkOrigin(both, [both, fork, original]), { key: 'claude:bbb', title: 'Second' });
});

test('no record, or one that is not a fork, gives nothing; nor does another tool\'s session with the same id', () => {
  const compacted = parse('fff', [{ ...derived('fff', 'aaa'), sessions: [{ id: 'aaa', via: 'compact' }] }, prompt('fff', 0)]);
  assert.deepEqual(forkLinks(compacted, [compacted, original]), { forks: [] });
  assert.deepEqual(forkLinks(original, [compacted, original]), { forks: [] });
  const other = { ...original, source: 'copilot-cli', key: 'copilot-cli:aaa' };
  assert.deepEqual(forkOrigin(fork, [fork, other]), {});
  assert.deepEqual(forkLinks(other, [fork, other]), { forks: [] });
});

test('two logs of one fork are listed once, and sessions that name each other do not hang', () => {
  assert.equal(forkLinks(original, [fork, { ...fork, filePath: 'q/bbb.jsonl' }, original]).forks.length, 1);
  const [x, y] = [{ ...fork, id: 'x', key: 'claude:x', forkedFrom: 'y' }, { ...fork, id: 'y', key: 'claude:y', forkedFrom: 'x' }];
  assert.equal(forkLinks(x, [x, y]).from.key, 'claude:y');
});

test('the transcript: a chip that opens the original, words alone when it is gone, titles escaped, and nothing for the rest', () => {
  const { renderForkChip, renderSideSections } = loadPanel();
  const insights = { changed: [], read: [], commits: [], unresolvedCommits: [], pullRequests: [], todos: [], skills: [], commands: [], subagents: [], web: [], mcpServers: [], tools: [], prompts: [], failedTools: 0 };
  const chip = renderForkChip({ from: { key: 'claude:aaa', title: 'Fix <b>"it"</b>' }, forks: [] });
  assert.match(chip, /^<button class="chip fork" data-cmd="openForkOrigin"/);
  assert.match(chip, /<span>Forked from Fix &lt;b&gt;/);
  assert.doesNotMatch(chip, /<b>|""it/);
  const gone = renderForkChip({ from: {}, forks: [] });
  assert.match(gone, /^<span class="chip fork"/);
  assert.match(gone, /<span>Forked, original gone<\/span>/);
  assert.doesNotMatch(gone, /data-cmd|<button|undefined/);
  assert.equal(renderForkChip({ forks: [] }), '');
  assert.equal(renderForkChip(undefined), '');

  const side = (forks) => renderSideSections(insights, '', undefined, undefined, undefined, forks);
  const listed = side({ forks: [{ key: 'claude:bbb', title: 'A <i>fork</i>', lastTime: T0 }] });
  assert.match(listed, /data-section="forks"[\s\S]*data-cmd="openFork" data-arg="claude:bbb"[\s\S]*A &lt;i&gt;fork/);
  assert.doesNotMatch(listed, /<i>fork/);
  assert.equal(side({ forks: [] }), side(undefined), 'a session with no forks has no section');
  assert.equal(forkLabel({ key: 'k', title: 'T' }).text, 'Forked from T');
});

test('in the extension: the card and the header open the original, Session details opens the fork, and an open tab follows', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-forks-'));
  try {
    const cwd = path.join(root, 'demo');
    fs.mkdirSync(cwd);
    const none = path.join(root, 'none');
    const projectsDir = path.join(root, 'claude');
    const dir = path.join(projectsDir, 'C--work-demo');
    const at = (r) => (r.type === 'user' ? { ...r, cwd } : r);
    const write = (id, recs) => writeSession(dir, id, recs.map(at));
    write('aaa', [prompt('aaa', 0), named('aaa', 'First')]);
    write('bbb', [derived('bbb', 'aaa'), prompt('bbb', 0), prompt('bbb', 1), named('bbb', 'Second')]);
    write('zzz', [derived('zzz', 'deleted'), prompt('zzz', 0), named('zzz', 'Orphan')]);
    const state = { projectsDir, config: { copilotDir: none, vscodeUserDir: none }, providers: {}, commands: {}, panels: [], panelPosts: [], errors: [], terminals: [] };
    const { last, send } = await activateWithSidebar(state);
    const card = (id) => last('state').groups.flatMap((g) => g.sessions).find((c) => c.id === `claude:${id}`);
    assert.deepEqual([card('bbb').fork.text, card('bbb').fork.opens], ['Forked from First', true]);
    assert.deepEqual([card('zzz').fork.text, card('zzz').fork.opens], ['Forked, original gone', false]);
    assert.ok(!('fork' in card('aaa')), 'a session that is no fork got a label');

    // The card's label: the original's transcript, which lists the fork and has no label of its own.
    send({ type: 'run', command: 'openForkOrigin', id: 'claude:zzz' });
    send({ type: 'run', command: 'openForkOrigin', id: 'claude:bbb' });
    const page = () => state.panels.at(-1)?.webview.html ?? '';
    const shows = (id) => waitFor(() => page().includes(`data-session="claude:${id}"`), `the transcript of ${id}`);
    await shows('aaa');
    assert.equal(state.panels.length, 1, 'a label with nothing to open opened something');
    assert.match(page(), /data-section="forks"[\s\S]*data-cmd="openFork" data-arg="claude:bbb"/);
    assert.doesNotMatch(page(), /class="chip fork"/);

    // Its row: the fork. A key that is none of its forks opens nothing.
    const panel = state.panels.at(-1);
    await panel.onMessage({ command: 'openFork', arg: 'claude:zzz' });
    assert.match(page(), /data-session="claude:aaa"/);
    await panel.onMessage({ command: 'openFork', arg: 'claude:bbb' });
    await shows('bbb');
    assert.match(page(), /<button class="chip fork" data-cmd="openForkOrigin"[^>]*><i [^>]*><\/i><span>Forked from First</);
    assert.doesNotMatch(page(), /data-section="forks"/);

    // The header's chip: back to the original. Forked again while it is open, it lists the new one without a rebuild.
    await panel.onMessage({ command: 'openForkOrigin' });
    await shows('aaa');
    const before = page();
    write('ccc', [derived('ccc', 'aaa'), prompt('ccc', 0), prompt('ccc', 4), named('ccc', 'Another')]);
    await state.commands['claudeSessions.refresh']();
    await waitFor(() => state.panelPosts.some((m) => m.type === 'update' && /data-arg="claude:ccc"/.test(m.side ?? '')), 'the new fork in the open tab');
    assert.equal(page(), before, 'the page was rebuilt');

    // The original deleted while its fork is open: the chip says so.
    await panel.onMessage({ command: 'openFork', arg: 'claude:bbb' });
    await shows('bbb');
    fs.rmSync(path.join(dir, 'aaa.jsonl'));
    await state.commands['claudeSessions.refresh']();
    await waitFor(() => state.panelPosts.some((m) => m.type === 'update' && /<span class="chip fork"[^>]*>.*original gone/.test(m.chips ?? '')), 'the chip to say the original is gone');
    assert.deepEqual(state.errors, []);
  } finally {
    await deactivateBundle();
    await removeTempFolder(root, t);
  }
});
