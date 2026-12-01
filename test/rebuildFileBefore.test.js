// The file before an Edit whose originalFile Claude Code left out (a file over 10,000 characters) is rebuilt on demand
// from the session's other logged changes of it, or by undoing them on the file on disk, and only when every step
// checks out exactly; otherwise there is none (SA-175).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { readFileBefore, readFileBeforeSession, readFilesBeforeSession, applyPatch, fileKey, ranAlone } = require('../out/loggedEdits');

// Every folder a test makes, removed when the file's tests are done.
const tempDirs = [];
const tempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuild-before-'));
  tempDirs.push(dir);
  return dir;
};
test.after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Record shapes from Claude Code 2.1.333; the text, ids and paths are synthetic. Its files are under C:\repo, named
// `C:\repo\big.ts`, `C:/repo/gen.ts` and `C:\repo\drift.ts` as Claude Code's calls name them either way.
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-code', 'rebuild-file-before.jsonl'), 'utf8');

const lines = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';
// big.ts: never in the log whole. Edited three times.
const BIG0 = lines(600, (i) => `export const v${i} = ${i};`);
const BIG1 = BIG0.replace('\nexport const v10 = 10;\n', '\nexport const v10 = 100;\n');
const BIG2 = BIG1.replace('\nexport const v300 = 300;\n', '\nexport const v300 = 3000;\n');
const BIG3 = BIG2.replace('\nexport const v500 = 500;\n', '\nexport const v500 = 500;\nexport const extra = 1;\n');
// gen.ts: created by a Write, then edited twice.
const GEN0 = lines(300, (i) => `// generated row ${i}: ${'x'.repeat(12)}`);
const GEN1 = GEN0.replace('\n// generated row 50: ', '\n// generated row 50 (kept): ');
const GEN2 = GEN1.replace('\n// generated row 250: ', '\n// generated row 250 (kept): ');
// drift.ts: created by a Write, then changed by something the log does not show (line 20), then edited twice.
const D0 = lines(60, (i) => `drift line ${i} ${'y'.repeat(14)}`);
const D1 = D0.replace('\ndrift line 20 ', '\ndrift line 20 (changed elsewhere) ').replace('\ndrift line 21 ', '\ndrift line 21 (edited) ');
const D2 = D1.replace('\ndrift line 50 ', '\ndrift line 50 (edited) ');

const rec = (r) => JSON.stringify(r);
const prompt = rec({ type: 'user', uuid: 'x-prompt', message: { role: 'user', content: 'and one more thing' } });
const queued = rec({ type: 'attachment', uuid: 'x-queued', attachment: { type: 'queued_command', prompt: 'also this', commandMode: 'prompt', origin: { kind: 'human' } } });
const note = (file) => rec({ type: 'attachment', uuid: 'x-note', attachment: { type: 'edited_text_file', filename: file, snippet: '20\tchanged' } });
const call = (id, name, input) => rec({ type: 'assistant', uuid: `a-${id}`, message: { id: `m-${id}`, role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, toolUseResult, content = 'ok') => rec({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, toolUseResult });
// A subagent that runs to its end, and one run in the background with Claude Code's notification that it ended.
const agentCall = (id = 'toolu_agent') => call(id, 'Agent', { description: 'help', prompt: 'help', subagent_type: 'general-purpose' });
const agentDone = (id = 'toolu_agent', agentId = 'a0') => result(id, { status: 'completed', agentId, prompt: 'help', content: [] });
const agentLaunched = (id = 'toolu_agent', agentId = 'a0') => result(id, { isAsync: true, status: 'async_launched', agentId, description: 'help', prompt: 'help', outputFile: 'C:\\tmp\\a0.output' }, 'Async agent launched successfully.');
const agentEnded = (id = 'toolu_agent', agentId = 'a0') =>
  rec({ type: 'attachment', uuid: 'x-ended', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: `<task-notification>\n<task-id>${agentId}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>` } });
const shell = (id, command) => [call(id, 'Bash', { command, description: 'run' }), result(id, { stdout: '', stderr: '', interrupted: false, isImage: false, noOutputExpected: true })];
const peer = rec({ type: 'user', uuid: 'x-peer', isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: '<cross-session-message from="other">hello</cross-session-message>' } });
const read = (id, file, start, text, total) => [
  rec({ type: 'assistant', uuid: `a-${id}`, message: { id: `m-${id}`, role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } }),
  rec({
    type: 'user',
    uuid: `r-${id}`,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'the file' }] },
    toolUseResult: { type: 'text', file: { filePath: file, content: text, numLines: text.split('\n').length, startLine: start, totalLines: total } },
  }),
];

/**
 * The fixture's session with its files in a new folder: `files` is what is on disk now, `edit` changes the log's
 * records (an array of lines) before it is written, and the log is written last, so its time is the latest. `logName`
 * is where in the folder the log goes; `parent`, when given, is the log written beside it as its parent session's.
 */
function session(files = {}, edit = (records) => records, logName = 'session.jsonl', parent) {
  const dir = tempDir();
  const inJson = JSON.stringify(dir).slice(1, -1);
  const log = edit(FIXTURE.trimEnd().split('\n').map((l) => l.split('C:\\\\repo').join(inJson).split('C:/repo').join(dir.replace(/\\/g, '/')))).join('\n') + '\n';
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  if (parent) {
    fs.writeFileSync(path.join(dir, 'parent.jsonl'), parent.join('\n') + '\n');
  }
  const logFile = path.join(dir, logName);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, log);
  const entries = parseTranscript(log, { sidechain: logName.includes('subagents') });
  const tools = entries.flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
  const of = (name) => tools.filter((t) => t.name !== 'Read' && t.args?.file_path?.endsWith(name));
  return { dir, logFile, entries, big: of('big.ts'), gen: of('gen.ts'), drift: of('drift.ts'), pathOf: (name) => of(name)[0].args.file_path };
}
/** The file a tool call record names. */
const pathIn = (record) => JSON.parse(record).message.content[0].input.file_path;
/** The log's records with `extra` inserted before the record at `index`. */
const insert = (index, ...extra) => (records) => [...records.slice(0, index), ...extra, ...records.slice(index)];
// The fixture's records, by index: 0 prompt, 1-2 Read big.ts, 3-8 three Edits of big.ts, 9-10 Write gen.ts, 11-14 two
// Edits of gen.ts, 15-16 Write drift.ts, 17-20 two Edits of drift.ts, 21 the reply.
const before = async (s, calls) => Promise.all(calls.map((c) => readFileBefore(s.logFile, c)));

test('the fixture: three large files, every Edit logged with no originalFile', () => {
  const s = session();
  assert.equal(s.big.length, 3);
  assert.deepEqual(s.gen.map((t) => t.name), ['Write', 'Edit', 'Edit']);
  assert.deepEqual(s.drift.map((t) => t.name), ['Write', 'Edit', 'Edit']);
  for (const t of [...s.big, s.gen[1], s.gen[2], s.drift[1], s.drift[2]]) {
    assert.equal(t.fileBefore, undefined);
    assert.ok(t.patch.length);
  }
  assert.ok(BIG0.length > 10_000 && GEN0.length > 10_000);
  assert.ok(FIXTURE.includes('"originalFile":null') && !FIXTURE.includes('"originalFile":"'));
});

test('forward: a large file created by a Write and then edited twice', async () => {
  const s = session();
  assert.deepEqual(await before(s, s.gen), ['', GEN0, GEN1]);
  assert.equal(await readFileBeforeSession(s.logFile, s.entries, s.pathOf('gen.ts')), '');
});

test('backward: a large file edited three times and left alone since', async () => {
  const s = session({ 'big.ts': BIG3 });
  assert.deepEqual(await before(s, s.big), [BIG0, BIG1, BIG2]);
  assert.equal(await readFileBeforeSession(s.logFile, s.entries, s.pathOf('big.ts')), BIG0);
  // Every changed file at once, with one read of the log.
  assert.deepEqual(await readFilesBeforeSession(s.logFile, s.entries, ['big.ts', 'gen.ts', 'drift.ts'].map(s.pathOf)), [BIG0, '', '']);
  // A file with `\r\n` line ends on disk: the log has `\n` ones, and so does the file rebuilt.
  const crlf = session({ 'big.ts': BIG3.replace(/\n/g, '\r\n') });
  assert.deepEqual(await before(crlf, crlf.big), [BIG0, BIG1, BIG2]);
});

test('backward gives up when the file changed on disk after the session', async () => {
  // Inside the last Edit's hunk, which every rebuild from the disk undoes: the hunk does not match.
  const inHunk = session({ 'big.ts': BIG3.replace('export const v498 = 498;', 'export const v498 = 498; // later') });
  assert.deepEqual(await before(inHunk, inHunk.big), [undefined, undefined, undefined]);
  assert.equal(await readFileBeforeSession(inHunk.logFile, inHunk.entries, inHunk.pathOf('big.ts')), undefined);
  // Inside only the first Edit's hunk: the later two can still be undone, the first cannot.
  const inFirst = session({ 'big.ts': BIG3.replace('export const v11 = 11;', 'export const v11 = 11; // later') });
  assert.equal(await readFileBefore(inFirst.logFile, inFirst.big[0]), undefined);
  // Away from every hunk: the hunks still match, but the file was written after the log was.
  const away = session({ 'big.ts': BIG3.replace('export const v200 = 200;', 'export const v200 = 2;') });
  const later = new Date(fs.statSync(away.logFile).mtimeMs + 60_000);
  fs.utimesSync(path.join(away.dir, 'big.ts'), later, later);
  assert.deepEqual(await before(away, away.big), [undefined, undefined, undefined]);
  // Gone.
  const gone = session();
  assert.deepEqual(await before(gone, gone.big), [undefined, undefined, undefined]);
});

test('a hunk that does not match gives nothing', async () => {
  // drift.ts changed between its Write and its first Edit, so the Edit's hunk does not fit the Write's file: that is
  // not the file before it, and nor is anything replayed from there.
  const s = session();
  assert.deepEqual(await before(s, s.drift), ['', undefined, undefined]);
  // From the disk, both Edits can be undone: the change no call made is in the first one's hunk, as its context.
  const D0changed = D0.replace('\ndrift line 20 ', '\ndrift line 20 (changed elsewhere) ');
  const onDisk = session({ 'drift.ts': D2 });
  assert.deepEqual(await before(onDisk, onDisk.drift), ['', D0changed, D1]);
  assert.equal(applyPatch(D1, onDisk.drift[1].patch, true), D0changed);
});

test("no rebuild crosses Claude Code's note that the file changed, a prompt or a subagent", async () => {
  // A note between gen.ts's two Edits, naming it with the other slash: the second Edit's file before is not known.
  const noted = session({}, (r) => insert(13, note(pathIn(r[9]).replace(/\//g, '\\')))(r));
  assert.match(pathIn(FIXTURE.split('\n')[9]), /^C:\/repo\//);
  assert.deepEqual(await before(noted, noted.gen), ['', GEN0, undefined]);
  // A prompt between big.ts's second and third Edits: the third can be undone from the disk, the first two cannot.
  const prompted = session({ 'big.ts': BIG3 }, insert(7, prompt));
  assert.deepEqual(await before(prompted, prompted.big), [undefined, undefined, BIG2]);
  // A prompt queued while Claude was working counts the same.
  const queuedUp = session({ 'big.ts': BIG3 }, insert(7, queued));
  assert.deepEqual(await before(queuedUp, queuedUp.big), [undefined, undefined, BIG2]);
  const subagent = session({ 'big.ts': BIG3 }, insert(7, agentCall(), agentDone()));
  assert.deepEqual(await before(subagent, subagent.big), [undefined, undefined, BIG2]);
  // After the session's last change of it: the disk is not used at all.
  const after = session({ 'big.ts': BIG3 }, insert(21, prompt));
  assert.deepEqual(await before(after, after.big), [undefined, undefined, undefined]);
});

test('a forward rebuild must fit the change it is the file before', async () => {
  // A Read of all of big.ts, then a script the session ran changed it (three lines gone at the top) with no note and
  // nothing that names the file, then its first Edit, whose hunk is at lines 7 to 13 of the file before it.
  // (The fixture's own partial Read of big.ts, records 1 and 2, is left out.)
  const readThenScript = (text, total) => (r) => insert(1, ...read('toolu_whole', pathIn(r[3]), 1, text, total), ...shell('toolu_script', 'node scripts/tidy.js'))(r.filter((_, i) => i !== 1 && i !== 2));
  const changed = BIG0.split('\n').slice(3).join('\n');
  const s = session({}, readThenScript(changed, 598));
  assert.deepEqual(await before(s, s.big), [undefined, undefined, undefined]);
  // The same Read of the file as it was: the Edit fits it, and the later two are replayed from it.
  const same = session({}, readThenScript(BIG0, 601));
  assert.deepEqual(await before(same, same.big), [BIG0, BIG1, BIG2]);
});

test('a shell command that changes the working tree with git, or names the file, is a barrier', async () => {
  const writes = [
    'git switch other && git pull --ff-only',
    'git -C sub stash',
    'sed -i "s/v1/v2/" src/big.ts',
    "(Get-Content .\\BIG.TS) -replace 'a', 'b' | Set-Content .\\BIG.TS",
    "cat > big.ts <<'EOF'\nexport const v1 = 1;\nEOF",
    'node scripts/fix.js big.ts',
  ];
  for (const command of writes) {
    const s = session({ 'big.ts': BIG3 }, insert(7, ...shell('toolu_sh', command)));
    assert.deepEqual(await before(s, s.big), [undefined, undefined, BIG2], command);
  }
  // Commands that do neither, or only read the file they name, are not: the file is rebuilt across them.
  const reads = ['npm test', 'git status && git log --oneline -3', 'cat gen.ts', "sed -n '1,5p' big.ts | grep v1 2>/dev/null", 'git diff -- big.ts && git add big.ts', `gh pr create --title "Tidy" --body "$(cat <<'EOF'\nTidy big.ts > all\nEOF\n)"`];
  for (const command of reads) {
    const s = session({ 'big.ts': BIG3 }, insert(7, ...shell('toolu_sh', command)));
    assert.deepEqual(await before(s, s.big), [BIG0, BIG1, BIG2], command);
  }
  // A command that names gen.ts is a barrier for gen.ts only.
  const named = session({ 'big.ts': BIG3 }, insert(13, ...shell('toolu_sh', 'prettier --write gen.ts')));
  assert.deepEqual(await before(named, named.gen), ['', GEN0, undefined]);
  assert.deepEqual(await before(named, named.big), [BIG0, BIG1, BIG2]);
});

test('a subagent is a barrier from its call until it ends, and one in the background until Claude Code says it ended', async () => {
  // Called and not ended by the end of the log: the rest of the log is fenced off, and the disk is not used.
  const unended = session({ 'big.ts': BIG3 }, insert(7, agentCall()));
  assert.deepEqual(await before(unended, unended.big), [undefined, undefined, undefined]);
  // Run in the background before big.ts's second Edit and ended after the third: both are inside it.
  const across = session({ 'big.ts': BIG3 }, (r) => insert(5, agentCall(), agentLaunched())(insert(9, agentEnded())(r)));
  assert.deepEqual(await before(across, across.big), [undefined, undefined, undefined]);
  // Ended before the second Edit: the second and third can be undone from the disk.
  const ended = session({ 'big.ts': BIG3 }, insert(5, agentCall(), agentLaunched(), agentEnded()));
  assert.deepEqual(await before(ended, ended.big), [undefined, BIG1, BIG2]);
  // Called in the same message as the third Edit, which ran while it did.
  const sameMessage = session({ 'big.ts': BIG3 }, (r) => insert(7, agentCall())(insert(9, agentDone())(r)));
  assert.deepEqual(await before(sameMessage, sameMessage.big), [undefined, undefined, undefined]);
});

test('another session in touch with this one is a barrier everywhere', async () => {
  const messaged = session({ 'big.ts': BIG3 }, insert(21, peer));
  assert.deepEqual(await before(messaged, messaged.big), [undefined, undefined, undefined]);
  assert.deepEqual(await before(messaged, messaged.gen), ['', undefined, undefined]);
  const sent = session({ 'big.ts': BIG3 }, insert(21, call('toolu_send', 'SendMessage', { to: 'other', message: 'hi' })));
  assert.deepEqual(await before(sent, sent.big), [undefined, undefined, undefined]);
});

test("a subagent's log is used only when its parent's log shows it ran alone", async () => {
  const LOG = 'parent/subagents/agent-a1.jsonl';
  // The fixture as the subagent a1's own log.
  const asSubagent = (r) => r.map((l) => rec({ ...JSON.parse(l), isSidechain: true, agentId: 'a1' }));
  const parentWith = (...between) => [prompt, agentCall('toolu_a1'), ...between, agentDone('toolu_a1', 'a1')];
  const alone = session({ 'big.ts': BIG3 }, asSubagent, LOG, parentWith());
  assert.deepEqual(await before(alone, alone.big), [BIG0, BIG1, BIG2]);
  // A shell command of the parent's ran beside it, or a second subagent; or the parent's log is gone.
  for (const parent of [parentWith(...shell('toolu_sh', 'npm test')), parentWith(agentCall('toolu_a2'), agentDone('toolu_a2', 'a2'))]) {
    const beside = session({ 'big.ts': BIG3 }, asSubagent, LOG, parent);
    assert.deepEqual(await before(beside, beside.big), [undefined, undefined, undefined]);
  }
  const orphan = session({ 'big.ts': BIG3 }, asSubagent, LOG);
  assert.deepEqual(await before(orphan, orphan.big), [undefined, undefined, undefined]);
  // In the background: alone until its notification, so a shell command after that is not beside it.
  const text = (...records) => records.flat().join('\n');
  assert.equal(ranAlone(text(prompt, agentCall('toolu_a1'), agentLaunched('toolu_a1', 'a1'), agentEnded('toolu_a1', 'a1'), shell('toolu_sh', 'npm test')), 'a1'), true);
  assert.equal(ranAlone(text(prompt, agentCall('toolu_a1'), agentLaunched('toolu_a1', 'a1'), shell('toolu_sh', 'npm test'), agentEnded('toolu_a1', 'a1')), 'a1'), false);
  assert.equal(ranAlone(text(prompt, agentCall('toolu_a1'), agentLaunched('toolu_a1', 'a1')), 'a2'), false);
  assert.equal(ranAlone(text(peer, prompt, agentCall('toolu_a1'), agentDone('toolu_a1', 'a1')), 'a1'), false);
});

test('every file passed through must fit the Reads logged there, and a whole-file Read is a known file', async () => {
  // The fixture's Read of big.ts saw a file one line longer than the one rebuilt before the first Edit.
  const longer = session({ 'big.ts': BIG3 }, (r) => r.map((l, i) => (i === 2 ? l.replace('"totalLines":601', '"totalLines":602') : l)));
  assert.deepEqual(await before(longer, longer.big), [undefined, BIG1, BIG2]);
  // A Read of all of big.ts after its first Edit, and nothing on disk: the file is known from there both ways.
  const whole = session({}, (r) => insert(5, ...read('toolu_whole', pathIn(r[3]), 1, BIG1, 601))(r));
  assert.deepEqual(await before(whole, whole.big), [BIG0, BIG1, BIG2]);
  // The same Read with a line in the first Edit's hunk not as that Edit left it: the first Edit cannot be undone.
  const off = session({ 'big.ts': BIG3 }, (r) => insert(5, ...read('toolu_whole', pathIn(r[3]), 1, BIG1.replace('v8 = 8;', 'v8 = 80;'), 601))(r));
  assert.equal(await readFileBefore(off.logFile, off.big[0]), undefined);
});

test('older Edits with no hunks are replayed from their old and new strings, and only when exact', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'old.txt');
  const edit = (id, oldString, newString, replaceAll = false) => [
    call(id, 'Edit', { file_path: file, old_string: oldString, new_string: newString }),
    result(id, { filePath: file, oldString, newString, replaceAll }),
  ];
  const log = [
    rec({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } }),
    call('w', 'Write', { file_path: file, content: 'a\nb\nc\nb2\n' }),
    result('w', { type: 'create', filePath: file, content: 'a\nb\nc\nb2\n', structuredPatch: [], originalFile: null }),
    ...edit('e1', 'c\n', 'C\n'),
    ...edit('e2', 'a\n', 'A\n'),
    ...edit('e3', 'b', 'B', true),
    // A deletion of text with no line end at its end: Claude Code takes the line end after it too.
    ...edit('e4', 'C', ''),
    ...edit('e5', 'B2', 'B3'),
  ].join('\n');
  const logFile = path.join(dir, 'session.jsonl');
  fs.writeFileSync(logFile, log);
  const tools = parseTranscript(log).flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
  assert.deepEqual(await Promise.all(tools.map((t) => readFileBefore(logFile, t))), ['', 'a\nb\nc\nb2\n', 'a\nb\nC\nb2\n', 'A\nb\nC\nb2\n', 'A\nB\nC\nB2\n', 'A\nB\nB2\n']);
  // From the disk: a replace-all cannot be undone (the new text may have been there before), nor can a deletion, so
  // nothing before them is.
  fs.writeFileSync(file, 'A\nB\nB3\n');
  const noWrite = log.split('\n').filter((l) => !l.includes('"w"') && !l.includes('a-w') && !l.includes('r-w')).join('\n');
  fs.writeFileSync(logFile, noWrite);
  const rest = parseTranscript(noWrite).flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
  assert.deepEqual(await Promise.all(rest.map((t) => readFileBefore(logFile, t))), [undefined, undefined, undefined, undefined, 'A\nB\nB2\n']);
});

test('a change the log says too little about stops a rebuild; a record it cannot read is skipped', async () => {
  // The second Edit of big.ts with a result of a shape this does not know: it may have changed the file.
  const unknown = session({ 'big.ts': BIG3 }, (r) => r.map((l, i) => (i === 6 ? rec({ ...JSON.parse(l), toolUseResult: 'Updated.' }) : l)));
  assert.deepEqual(await before(unknown, unknown.big), [undefined, undefined, BIG2]);
  // Lines that are not JSON, and records of shapes this does not know, change nothing.
  const junk = ['not json', '{"type":"assistant","message":{"content":[null,{"type":"tool_use"},{"type":"tool_use","id":"x","name":"Edit","input":null}]}}', '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":5}]}}', '{"type":"attachment","attachment":null}', '{"type":"attachment","attachment":{"type":"edited_text_file","filename":7}}', '[]', 'null'];
  const noisy = session({ 'big.ts': BIG3 }, (r) => r.flatMap((l) => [l, ...junk]));
  assert.deepEqual(await before(noisy, noisy.big), [BIG0, BIG1, BIG2]);
});

test('applyPatch applies or undoes hunks only where they say, exactly', () => {
  const hunk = { oldStart: 2, oldLines: 3, newStart: 2, newLines: 3, lines: [' b', '-c', '+C', ' d'] };
  assert.equal(applyPatch('a\nb\nc\nd\ne\n', [hunk]), 'a\nb\nC\nd\ne\n');
  assert.equal(applyPatch('a\nb\nC\nd\ne\n', [hunk], true), 'a\nb\nc\nd\ne\n');
  // Not where it says it is, even though the lines are in the file a line further down.
  assert.equal(applyPatch('z\na\nb\nc\nd\ne\n', [hunk]), undefined);
  // Counts that do not add up, and a line of a kind this does not know.
  assert.equal(applyPatch('a\nb\nc\nd\ne\n', [{ ...hunk, oldLines: 4 }]), undefined);
  assert.equal(applyPatch('a\nb\nc\nd\ne\n', [{ ...hunk, lines: [' b', '-c', '+C', 'd'] }]), undefined);
  // A file with no line end at its end.
  const eof = { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' a', '-b', '\\ No newline at end of file', '+b', '+c', '\\ No newline at end of file'] };
  eof.newLines = 3;
  assert.equal(applyPatch('a\nb', [eof]), 'a\nb\nc');
  assert.equal(applyPatch('a\nb\nc', [eof], true), 'a\nb');
  assert.equal(applyPatch('a\nb\n', [eof]), undefined);
  // Two hunks: the second's new line number counts the first's added line.
  const two = [
    { oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a', '+a', '+a2'] },
    { oldStart: 5, oldLines: 1, newStart: 6, newLines: 1, lines: ['-e', '+E'] },
  ];
  assert.equal(applyPatch('a\nb\nc\nd\ne\n', two), 'a\na2\nb\nc\nd\nE\n');
  assert.equal(applyPatch('a\na2\nb\nc\nd\nE\n', two, true), 'a\nb\nc\nd\ne\n');
  assert.equal(applyPatch('a\nb\nc\nd\ne\n', [two[0], { ...two[1], newStart: 5 }]), undefined);
});

test('a path is the same file however Claude Code spells it', () => {
  assert.equal(fileKey('C:/Repo/src/a.ts'), fileKey('c:\\repo\\src\\a.ts'));
  assert.equal(fileKey('C:\\repo\\.\\src\\..\\src\\a.ts'), fileKey('C:\\repo\\src\\a.ts'));
  assert.notEqual(fileKey('/repo/A.ts'), fileKey('/repo/a.ts'));
});

test('nothing more is kept in the parsed transcript', () => {
  const known = new Set(['kind', 'id', 'name', 'hint', 'input', 'args', 'diff', 'patch', 'patchOmitted', 'fileBefore', 'userModified', 'result']);
  for (const t of parseTranscript(FIXTURE).flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'))) {
    assert.deepEqual(Object.keys(t).filter((k) => !known.has(k)), [], t.name);
  }
});
