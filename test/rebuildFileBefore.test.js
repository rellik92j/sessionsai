// The file before an Edit whose originalFile Claude Code left out (a file over 10,000 characters) is rebuilt on demand
// from the session's other logged changes of it, or by undoing them on the file on disk, and only when every step
// checks out exactly; otherwise there is none (SA-175).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript } = require('../out/sessionParser');
const { readFileBefore, readFileBeforeSession, readFilesBeforeSession, applyPatch, fileKey } = require('../out/loggedEdits');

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
const note = (file) => rec({ type: 'attachment', uuid: 'x-note', attachment: { type: 'edited_text_file', filename: file, snippet: '20\tchanged' } });
const agent = rec({ type: 'assistant', uuid: 'x-agent', message: { id: 'm-agent', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id: 'toolu_agent', name: 'Agent', input: { prompt: 'help' } }] } });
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
 * records (an array of lines) before it is written, and the log is written last, so its time is the latest.
 */
function session(files = {}, edit = (records) => records) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuild-before-'));
  const inJson = JSON.stringify(dir).slice(1, -1);
  const log = edit(FIXTURE.trimEnd().split('\n').map((l) => l.split('C:\\\\repo').join(inJson).split('C:/repo').join(dir.replace(/\\/g, '/')))).join('\n') + '\n';
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), text);
  }
  const logFile = path.join(dir, 'session.jsonl');
  fs.writeFileSync(logFile, log);
  const entries = parseTranscript(log);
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
  // drift.ts changed between its Write and its first Edit, so the Edit's hunk does not fit the Write's file.
  const s = session();
  assert.deepEqual(await before(s, s.drift), ['', D0, undefined]);
  // From the disk, the last Edit can still be undone: that does not go through the first.
  const onDisk = session({ 'drift.ts': D2 });
  assert.deepEqual(await before(onDisk, onDisk.drift), ['', D0, D1]);
  // Undoing the first as well would go through the change no call made, which no hunk of the first fits.
  assert.equal(applyPatch(D1, onDisk.drift[1].patch, true), D0.replace('\ndrift line 20 ', '\ndrift line 20 (changed elsewhere) '));
});

test("no rebuild crosses Claude Code's note that the file changed, a prompt or a subagent", async () => {
  // A note between gen.ts's two Edits, naming it with the other slash: the second Edit's file before is not known.
  const noted = session({}, (r) => insert(13, note(pathIn(r[9]).replace(/\//g, '\\')))(r));
  assert.match(pathIn(FIXTURE.split('\n')[9]), /^C:\/repo\//);
  assert.deepEqual(await before(noted, noted.gen), ['', GEN0, undefined]);
  // A prompt between big.ts's second and third Edits: the third can be undone from the disk, the first two cannot.
  const prompted = session({ 'big.ts': BIG3 }, insert(7, prompt));
  assert.deepEqual(await before(prompted, prompted.big), [undefined, undefined, BIG2]);
  const subagent = session({ 'big.ts': BIG3 }, insert(7, agent));
  assert.deepEqual(await before(subagent, subagent.big), [undefined, undefined, BIG2]);
  // After the session's last change of it: the disk is not used at all.
  const after = session({ 'big.ts': BIG3 }, insert(21, prompt));
  assert.deepEqual(await before(after, after.big), [undefined, undefined, undefined]);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebuild-before-'));
  const file = path.join(dir, 'old.txt');
  const call = (id, name, input) => rec({ type: 'assistant', uuid: `a-${id}`, message: { id: `m-${id}`, role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id, toolUseResult) => rec({ type: 'user', uuid: `r-${id}`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult });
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
  ].join('\n');
  const logFile = path.join(dir, 'session.jsonl');
  fs.writeFileSync(logFile, log);
  const tools = parseTranscript(log).flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
  assert.deepEqual(await Promise.all(tools.map((t) => readFileBefore(logFile, t))), ['', 'a\nb\nc\nb2\n', 'a\nb\nC\nb2\n', 'A\nb\nC\nb2\n']);
  // From the disk: a replace-all cannot be undone (the new text may have been there before), so nothing before it is.
  fs.writeFileSync(file, 'A\nB\nC\nB2\n');
  const noWrite = log.split('\n').filter((l) => !l.includes('"w"') && !l.includes('a-w') && !l.includes('r-w')).join('\n');
  fs.writeFileSync(logFile, noWrite);
  const rest = parseTranscript(noWrite).flatMap((e) => e.parts.filter((p) => p.kind === 'tool_use'));
  assert.deepEqual(await Promise.all(rest.map((t) => readFileBefore(logFile, t))), [undefined, undefined, undefined]);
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
