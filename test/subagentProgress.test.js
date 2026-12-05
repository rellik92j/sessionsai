// A subagent's progress from its own log, for the transcript's Session details rows: tokens counted as the Tokens tile
// counts them, tool uses, the current step, and whether its own log says it is done. Read incrementally.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  subagentProgress,
  toolStep,
  progressCounts,
  SubagentProgressReader,
  debounceWithMaxWait,
  modelEffortLabel,
  modelEffortTitle,
  modelEffortHtml,
  modelEffortChipLabel,
  modelEffortSpoken,
} = require('../out/subagentProgress');
const { parseSession } = require('../out/sessionParser');
const { formatTokens } = require('../out/format');
const { renderLiveNotice } = require('../out/liveSessions');
/** Who has the session open, for renderLiveNotice: the other processes, else this window's chat, and every holder. */
const at = (elsewhere, own) => ({ elsewhere, own, holders: own ? [...elsewhere, own] : elsewhere });

const log = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-progress.jsonl'), 'utf8');
const lines = log.split('\n').filter(Boolean);
const upTo = (n) => lines.slice(0, n).join('\n') + '\n';

test('the current step follows the latest act: thinking, each tool call in short, then writing', () => {
  assert.equal(subagentProgress(upTo(1)).step, undefined, 'only its prompt so far');
  assert.equal(subagentProgress(upTo(2)).step, 'Thinking…');
  assert.equal(subagentProgress(upTo(3)).step, 'Read src/usage.ts', 'a path in its folder is shown relative to it');
  assert.equal(subagentProgress(upTo(5)).step, 'Read src/usage.ts', "a tool's result and a hook record leave the step as it is");
  assert.equal(subagentProgress(upTo(6)).step, 'Bash: npm test', "a command's first line");
  assert.equal(subagentProgress(upTo(10)).step, 'Grep formatTokens', 'an unknown record type and a broken line are skipped');
  assert.equal(subagentProgress(log).step, 'Writing…');
});

test('it is running until its last message ends the turn with text, or it hands back', () => {
  for (let n = 1; n < lines.length; n++) {
    assert.equal(subagentProgress(upTo(n)).finished, false, `after ${n} lines`);
  }
  assert.equal(subagentProgress(log).finished, true, 'end_turn with text');
  // A message from the main session sets it going again.
  const resumed = JSON.stringify({ isSidechain: true, type: 'user', isMeta: true, origin: { kind: 'coordinator' }, message: { role: 'user', content: 'Also check the overview.' }, uuid: 'p-11' });
  assert.equal(subagentProgress(log + resumed + '\n').finished, false);
  const handback = JSON.stringify({
    isSidechain: true,
    type: 'assistant',
    cwd: 'C:\\repo',
    message: { id: 'msg_prog_5', model: 'claude-opus-4-1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_prog_5', name: 'SubagentHandback', input: { message: 'Done.' } }], stop_reason: 'tool_use', usage: { input_tokens: 1, output_tokens: 2 } },
    uuid: 'p-12',
  });
  const handed = subagentProgress(log + resumed + '\n' + handback + '\n');
  assert.equal(handed.finished, true, 'a hand-back is its last act');
  assert.equal(handed.toolUses, 3, 'the hand-back is not counted as a tool use');
  assert.equal(handed.step, 'Writing…', 'the hand-back is not a step');
});

test('tokens are counted once per request, as the Tokens tile counts them, and tool uses once per call', () => {
  const p = subagentProgress(log);
  // msg_prog_1 is logged as two lines (thinking, then the Read call) that repeat its usage: counted once.
  assert.equal(p.inputTokens, 3010 + 3205 + 3305 + 3355);
  assert.equal(p.outputTokens, 40 + 30 + 20 + 15);
  assert.equal(p.toolUses, 3);
  // The same numbers the session's own usage gives for this log as a subagent log of a session.
  const main = JSON.stringify({ type: 'user', sessionId: '0e0e0e0e-1111-4222-8333-944455556666', message: { role: 'user', content: 'Go.' }, uuid: 'm1', timestamp: '2026-10-05T09:59:00.000Z' });
  const info = parseSession(main + '\n', 'x.jsonl', 'C--repo', '0e0e0e0e-1111-4222-8333-944455556666', [log]);
  const t = info.usage.tokens;
  assert.equal(t.input + t.cacheWrite5m + t.cacheWrite1h + t.cacheRead, p.inputTokens);
  assert.equal(t.output, p.outputTokens);
  assert.equal(progressCounts(p, formatTokens), '3 tool uses · 13k in · 105 out');
  assert.equal(progressCounts({ ...subagentProgress(upTo(1)) }, formatTokens), '0 tool uses');
});

test('a tool call in short form', () => {
  assert.equal(toolStep('Read', { file_path: '/home/u/repo/src/a.ts' }, '/home/u/repo'), 'Read src/a.ts');
  assert.equal(toolStep('Edit', { file_path: '/elsewhere/b.ts' }, '/home/u/repo'), 'Edit /elsewhere/b.ts', 'outside its folder: the whole path');
  assert.equal(toolStep('Bash', { command: 'git status\ngit diff' }), 'Bash: git status');
  assert.equal(toolStep('Glob', { pattern: '**/*.ts' }), 'Glob **/*.ts');
  assert.equal(toolStep('WebFetch', { url: 'https://example.invalid/x' }), 'WebFetch: https://example.invalid/x');
  assert.equal(toolStep('TodoWrite', { todos: [] }), 'TodoWrite');
  assert.equal(toolStep('Weird', null), 'Weird');
  assert.ok(toolStep('Bash', { command: 'x'.repeat(300) }).length <= 80, 'kept short');
});

test('the reader reads only what was appended, whole lines only, and starts again when the log is rewritten', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-progress-'));
  const file = path.join(dir, 'agent-a7777777777777777.jsonl');
  try {
    const reader = new SubagentProgressReader();
    assert.equal(await reader.read(file), undefined, 'no log yet');
    fs.writeFileSync(file, upTo(3));
    assert.equal((await reader.read(file)).step, 'Read src/usage.ts');
    // Half a line: not read until the rest of it is there.
    const rest = log.slice(upTo(3).length);
    const sixth = upTo(6).length - upTo(3).length;
    fs.appendFileSync(file, rest.slice(0, sixth - 40));
    assert.equal((await reader.read(file)).step, 'Read src/usage.ts');
    fs.appendFileSync(file, rest.slice(sixth - 40));
    const whole = await reader.read(file);
    assert.deepEqual(whole, subagentProgress(log), 'read in pieces, the same as read at once');
    // Rewritten shorter: read again from the start, not counted twice.
    fs.writeFileSync(file, upTo(2));
    const again = await reader.read(file);
    assert.equal(again.step, 'Thinking…');
    assert.equal(again.inputTokens, 3010);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the latest request's prompt plus output, as Claude Code's agent list counts \"↓ N tokens\"", () => {
  // Checked against a real run (SA-127): the Agent result's totalTokens was its last request's prompt plus output,
  // not a running total and not output alone.
  assert.equal(subagentProgress(upTo(1)).latestTokens, 0, 'no request yet');
  assert.equal(subagentProgress(upTo(2)).latestTokens, 3010 + 40);
  assert.equal(subagentProgress(upTo(6)).latestTokens, 3205 + 30, 'the next request replaces it');
  assert.equal(subagentProgress(log).latestTokens, 3355 + 15);
  const other = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-latest-tokens.jsonl'), 'utf8');
  const otherLines = other.split('\n').filter(Boolean);
  assert.equal(subagentProgress(otherLines.slice(0, 3).join('\n')).latestTokens, 3 + 23942 + 330, 'a message logged as two lines is one request');
  assert.equal(subagentProgress(otherLines.slice(0, 6).join('\n')).latestTokens, 27444);
  // An API error logged as a message with no output, and a usage of a shape not known, leave it as it was.
  assert.equal(subagentProgress(other).latestTokens, 27444);
});

test("the still-running notice shows a running subagent's current step and tokens", () => {
  const proc = { pid: 1, sessionId: 's', kind: 'interactive', status: 'idle', startedAt: 0 };
  const tasks = [
    { kind: 'agent', id: 'a1', name: 'reviewer', description: 'Review it', since: 10 },
    { kind: 'agent', id: 'a2', description: 'Wait', since: 10, waiting: true },
  ];
  const progress = new Map([
    ['a1', { step: 'Bash: npm <test>', tokens: 160_700 }],
    ['a2', { step: 'Read x', tokens: 900 }],
  ]);
  const html = renderLiveNotice(at([proc]), tasks, progress, 10 + 599_000);
  const rows = [...html.matchAll(/<li class="live-task">([\s\S]*?)<\/li>/g)].map((m) => m[1]);
  assert.match(rows[0], /reviewer &quot;Review it&quot;<\/span><span class="live-step" title="Bash: npm &lt;test&gt;">· Bash: npm &lt;test&gt;<\/span>/);
  assert.match(rows[0], />9m 59s<\/time> · <span class="live-tokens"[^>]*>↓ 160.7k<\/span>/);
  assert.doesNotMatch(rows[1], /Read x/, 'one waiting on its own background work shows that instead');
  assert.match(rows[1], /waiting on its own background work/);
  assert.match(rows[1], /↓ 900/, 'its tokens still show');
  assert.doesNotMatch(renderLiveNotice(at([proc]), tasks), /live-tokens|· Bash/, 'nothing read from its log yet: no step, no tokens');
});

test('the refresh debounce waits for a pause, but fires at least every maxWait while calls keep coming', (t) => {
  // A fake clock, so nothing here depends on how busy the machine is.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const fired = [];
  const start = Date.now();
  const d = debounceWithMaxWait(() => fired.push(Date.now() - start), 100, 300);
  // Calls every 20 ms for 1 s: a trailing-only debounce would not fire until they stop.
  for (let at = 0; at < 1000; at += 20) {
    d.call();
    t.mock.timers.tick(20);
  }
  const during = fired.length;
  assert.ok(during >= 2, `fired ${during} times during 1 s of calls, at ${fired.join(', ')} ms`);
  assert.equal(fired[0], 300, 'the first refresh comes at maxWait, not after the pause');
  for (let i = 1; i < fired.length; i++) {
    assert.ok(fired[i] - fired[i - 1] <= 320, `a gap of ${fired[i] - fired[i - 1]} ms between refreshes`);
  }
  // Once they stop, the calls since the last refresh get at most one more, after the pause, then nothing.
  t.mock.timers.tick(250);
  const after = fired.length;
  assert.ok(after - during <= 1, `fired ${after - during} times after the calls stopped`);
  t.mock.timers.tick(200);
  assert.equal(fired.length, after);

  // A lone call waits only for the pause, and cancel drops it.
  const lone = [];
  const l = debounceWithMaxWait(() => lone.push(1), 50, 300);
  l.call();
  t.mock.timers.tick(49);
  assert.equal(lone.length, 0, 'not before the pause');
  t.mock.timers.tick(1);
  assert.equal(lone.length, 1);
  l.call();
  l.cancel();
  t.mock.timers.tick(120);
  assert.equal(lone.length, 1, 'cancelled');
});

// SA-278: the model and effort a run's latest request ran at, from its own log, never a guess.
const meLog = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-model-effort.jsonl'), 'utf8');
const meLines = meLog.split('\n').filter(Boolean);
const meUpTo = (n) => meLines.slice(0, n).join('\n') + '\n';

test("model and effort come from the same assistant record: its message.model and its top-level effort", () => {
  const p = subagentProgress(meUpTo(3));
  assert.equal(p.model, 'claude-opus-5-5');
  assert.equal(p.effort, 'medium');
  assert.equal(p.earlier, undefined, 'one request logged as two lines is one pair');
  assert.equal(modelEffortLabel(p), 'Opus 5.5 · med');
  assert.equal(modelEffortChipLabel(p), 'Opus · med', 'the chip names the family, without the version');
  assert.equal(modelEffortTitle(p), 'Model: claude-opus-5-5 · Effort: medium (its latest request)');
  assert.equal(modelEffortSpoken(p), 'Model claude-opus-5-5, effort medium');
});

test('before its first request, and for records with neither, nothing is known and nothing is shown', () => {
  const p = subagentProgress(meUpTo(1));
  assert.equal(p.model, undefined);
  assert.equal(p.effort, undefined);
  assert.equal(modelEffortLabel(p), '');
  assert.equal(modelEffortTitle(p), '');
  assert.equal(modelEffortChipLabel(p), '');
  assert.equal(modelEffortSpoken(p), '');
  assert.equal(modelEffortHtml(p, (s) => s), '');
  // An assistant record with no model and no effort (the same shape with both fields taken out) says nothing either.
  const bare = JSON.parse(meLines[1]);
  delete bare.message.model;
  delete bare.effort;
  const q = subagentProgress(meUpTo(1) + JSON.stringify(bare) + '\n');
  assert.equal(q.step, 'Thinking…', 'the record still counts for its step');
  assert.equal(q.model, undefined);
  assert.equal(q.effort, undefined);
  // An effort with no model is not shown on its own.
  const effortOnly = JSON.parse(meLines[1]);
  delete effortOnly.message.model;
  assert.equal(modelEffortLabel(subagentProgress(meUpTo(1) + JSON.stringify(effortOnly) + '\n')), '');
});

test('a model with no effort recorded shows the model alone', () => {
  const haiku = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'subagent-latest-tokens.jsonl'), 'utf8');
  const p = subagentProgress(haiku);
  assert.equal(p.model, 'claude-haiku-4-5', 'its <synthetic> API error record is not a model that ran');
  assert.equal(p.effort, undefined);
  assert.equal(modelEffortLabel(p), 'Haiku 4.5');
  assert.equal(modelEffortChipLabel(p), 'Haiku');
  assert.equal(modelEffortSpoken(p), 'Model claude-haiku-4-5');
  assert.equal(modelEffortTitle(p), 'Model: claude-haiku-4-5 · Effort: not recorded (its latest request)');
});

test('a change mid-run shows the latest pair, the earlier one in the tooltip; a <synthetic> model, a hook record and a broken line are skipped', () => {
  assert.equal(subagentProgress(meUpTo(5)).model, 'claude-opus-5-5', 'the <synthetic> error record changes nothing');
  const p = subagentProgress(meLog + '{"type":"assistant","message":{\n' + JSON.stringify({ type: 'some-new-record', model: 'x' }) + '\n');
  assert.equal(p.model, 'claude-sonnet-5-5');
  assert.equal(p.effort, 'high');
  assert.deepEqual(p.earlier, [{ model: 'claude-opus-5-5', effort: 'medium' }]);
  assert.equal(modelEffortLabel(p), 'Sonnet 5.5 · high');
  assert.equal(modelEffortTitle(p), 'Model: claude-sonnet-5-5 · Effort: high (its latest request)\nEarlier in this run: Opus 5.5 · med');
  // Back to the first pair: it is the latest again, and the other is the earlier one.
  const back = JSON.parse(meLines[2]);
  const q = subagentProgress(meLog + JSON.stringify(back) + '\n');
  assert.equal(modelEffortLabel(q), 'Opus 5.5 · med');
  assert.deepEqual(q.earlier, [{ model: 'claude-sonnet-5-5', effort: 'high' }]);
  // An effort that is not a string is not recorded.
  const odd = JSON.parse(meLines[1]);
  odd.effort = 3;
  assert.equal(modelEffortLabel(subagentProgress(meUpTo(1) + JSON.stringify(odd) + '\n')), 'Opus 5.5');
});

test('effort levels in short: medium as med, the others as written; the chip escapes and names itself', () => {
  for (const [effort, short] of [['low', 'low'], ['medium', 'med'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max'], ['turbo', 'turbo']]) {
    assert.equal(modelEffortLabel({ model: 'claude-opus-5-5', effort }), `Opus 5.5 · ${short}`);
    assert.equal(modelEffortChipLabel({ model: 'claude-opus-5-5', effort }), `Opus · ${short}`);
  }
  assert.equal(modelEffortLabel(undefined), '');
  assert.equal(modelEffortChipLabel(undefined), '');
  const html = modelEffortHtml({ model: 'claude-opus-5-5', effort: '<b>' }, (s) => s.replace(/</g, '&lt;').replace(/>/g, '&gt;'), 'live-model');
  assert.equal(
    html,
    '<span class="subagent-model live-model" role="img" aria-label="Model claude-opus-5-5, effort &lt;b&gt;" title="Model: claude-opus-5-5 · Effort: &lt;b&gt; (its latest request)">Opus · &lt;b&gt;</span>',
  );
});

test('the chip names a known family without its version, and any other model by its short name', () => {
  for (const [model, chip] of [
    ['claude-sonnet-5-5', 'Sonnet · low'],
    ['claude-haiku-4-5', 'Haiku · low'],
    ['claude-opus-4-1-20250805', 'Opus · low'],
    ['claude-opus-4-6[1m]', 'Opus · low'],
    ['claude-nova-1', 'Nova 1 · low'],
  ]) {
    assert.equal(modelEffortChipLabel({ model, effort: 'low' }), chip, model);
  }
  // The full id stays in the tooltip and the accessible name, whatever the chip leaves out.
  const html = modelEffortHtml({ model: 'claude-opus-4-6[1m]', effort: 'max' }, (s) => s);
  assert.match(html, /aria-label="Model claude-opus-4-6\[1m\], effort max" title="Model: claude-opus-4-6\[1m\] · Effort: max/);
});

test('the reader follows a model change at the next append', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-model-'));
  try {
    const file = path.join(dir, 'agent-a9999999999999999.jsonl');
    const reader = new SubagentProgressReader();
    fs.writeFileSync(file, meUpTo(1));
    assert.equal((await reader.read(file)).model, undefined);
    fs.appendFileSync(file, meLines.slice(1, 4).join('\n') + '\n');
    assert.equal(modelEffortLabel(await reader.read(file)), 'Opus 5.5 · med');
    fs.appendFileSync(file, meLines.slice(4).join('\n') + '\n');
    const p = await reader.read(file);
    assert.equal(modelEffortLabel(p), 'Sonnet 5.5 · high');
    assert.deepEqual(p.earlier, [{ model: 'claude-opus-5-5', effort: 'medium' }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the still-running notice shows a subagent's model and effort before its time, and nothing when not known", () => {
  const proc = { pid: 1, sessionId: 's', kind: 'interactive', status: 'idle', startedAt: 0 };
  const tasks = [
    { kind: 'agent', id: 'a1', name: 'reviewer', description: 'Review it', since: 10 },
    { kind: 'agent', id: 'a2', name: 'scout', description: 'Look', since: 10 },
    { kind: 'shell', id: 'b1', description: 'npm test', since: 10 },
  ];
  const progress = new Map([
    ['a1', { step: 'Read x', tokens: 900, model: 'claude-opus-5-5', effort: 'medium', earlier: [{ model: 'claude-sonnet-5-5', effort: 'high' }] }],
    ['a2', { step: 'Read y', tokens: 900 }],
    ['b1', { model: 'claude-opus-5-5', effort: 'medium' }],
  ]);
  const rows = [...renderLiveNotice(at([proc]), tasks, progress, 10 + 5_000).matchAll(/<li class="live-task">([\s\S]*?)<\/li>/g)].map((m) => m[1]);
  assert.match(
    rows[0],
    /<\/span><span class="subagent-model live-model" role="img" aria-label="Model claude-opus-5-5, effort medium" title="Model: claude-opus-5-5 · Effort: medium \(its latest request\)\nEarlier in this run: Sonnet 5\.5 · high">Opus · med<\/span><span class="live-meta"><time/,
  );
  assert.doesNotMatch(rows[1], /subagent-model/, 'no model in its log: nothing shown');
  assert.doesNotMatch(rows[2], /subagent-model/, 'a shell has no model');
});
