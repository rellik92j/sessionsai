// A prompt's images as thumbnails in the transcript (SA-110): where the parser finds them in the log, reading one back
// by that reference only, the thumbnails drawn without their bytes, and the placeholder when one cannot be read.
// SA-111: each image is read from its own line's bytes, never the whole log.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseTranscript, records, numberedRecords } = require('../out/sessionParser');
const { fixImageRanges, readLoggedImages } = require('../out/loggedImages');

const fixture = (...p) => path.join(__dirname, 'fixtures', ...p);
const read = (...p) => fs.readFileSync(fixture(...p), 'utf8');
/** The 2x2 PNG the image fixtures carry. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
const PNG_BYTES = Buffer.from(PNG, 'base64').length;
const prompts = (text) => parseTranscript(text).filter((e) => e.role === 'user');

/** Where line `n` (from 0) is in the file's bytes, without its `\n`: counted here from the bytes, not by the parser. */
function byteRange(file, n) {
  const buf = fs.readFileSync(file);
  let start = 0;
  for (let i = 0; i < n; i++) {
    start = buf.indexOf(0x0a, start) + 1;
  }
  const nl = buf.indexOf(0x0a, start);
  return { offset: start, length: (nl === -1 ? buf.length : nl) - start };
}

/** A temp folder, removed after the test. */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-images-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("each prompt's images are referenced by log line, block and byte range, in the order sent, without their bytes", async () => {
  const file = fixture('claude-code', 'image-prompt.jsonl');
  const text = read('claude-code', 'image-prompt.jsonl');
  const users = prompts(text);
  assert.equal(users.length, 3);
  const ref = (line, block, n) => ({ line, block, ...byteRange(file, line), uuid: `a1000000-0000-4000-8000-0000000000${n}`, mediaType: 'image/png', bytes: PNG_BYTES });
  assert.deepEqual(users[0].images, [ref(1, 1, '02')]);
  assert.deepEqual(users[1].images, [ref(4, 0, '11'), ref(4, 1, '11')]);
  assert.deepEqual(users[2].images, [ref(6, 1, '13')]);
  // The parts are as before: the placeholder after the text, the label as an image-only prompt's text, none after [Image #n].
  assert.deepEqual(users[0].parts, [
    { kind: 'text', text: 'Which colour is on the left of this picture?' },
    { kind: 'text', text: '[image]' },
  ]);
  assert.deepEqual(users[1].parts, [{ kind: 'text', text: '[2 images]' }]);
  assert.deepEqual(users[2].parts, [{ kind: 'text', text: 'And this one, [Image #4]?' }]);
  assert.ok(!JSON.stringify(users).includes(PNG), 'no image data in the transcript entries');
  // Each reads back as the image logged there.
  const all = users.flatMap((u) => u.images);
  assert.deepEqual(await readLoggedImages(file, all), all.map(() => `data:image/png;base64,${PNG}`));
  // Prompts without images carry no field.
  assert.ok(prompts(read('claude-code', 'queued-prompt.jsonl')).every((e) => !('images' in e)));
});

test('an image the log no longer has, or one the transcript cannot draw, reads as nothing', async (t) => {
  const file = fixture('claude-code', 'image-prompt.jsonl');
  const text = read('claude-code', 'image-prompt.jsonl');
  const [im] = prompts(text)[0].images;
  const one = async (image, max, f = file) => (await readLoggedImages(f, [image], max))[0];
  assert.equal(await one({ ...im, uuid: 'another-record' }), undefined, 'the log was rewritten: another record on that line');
  assert.equal(await one({ ...im, ...byteRange(file, 2) }), undefined, 'a line with no image there');
  assert.equal(await one({ ...im, offset: im.offset + 1 }), undefined, 'the range starts inside the line');
  assert.equal(await one({ ...im, length: im.length - 5 }), undefined, 'the range ends inside the line');
  assert.equal(await one({ ...im, offset: 10_000_000 }), undefined, 'past the end of the log');
  assert.equal(await one({ ...im, offset: -1 }), undefined);
  assert.equal(await one({ ...im, length: 0 }), undefined);
  assert.equal(await one({ ...im, block: 0 }), undefined, 'a text block');
  assert.equal(await one({ ...im, block: 7 }), undefined, 'no such block');
  assert.equal(await one(im, PNG_BYTES - 1), undefined, 'larger than the cap');
  assert.equal(await one(im, PNG_BYTES), `data:image/png;base64,${PNG}`);
  assert.equal(await one(im, undefined, path.join(tempDir(t), 'gone.jsonl')), undefined, 'the log is gone');
  assert.deepEqual(await readLoggedImages(file, []), []);

  const bad = read('claude-code', 'image-unreadable.jsonl');
  const badFile = fixture('claude-code', 'image-unreadable.jsonl');
  const users = prompts(bad);
  assert.equal(users.length, 3, 'a torn line hides nothing after it');
  // A bitmap, an image by URL, and a PNG: only the PNG reads.
  assert.deepEqual(users[0].images.map((i) => [i.mediaType, i.bytes > 0]), [['image/bmp', true], ['', false], ['image/png', true]]);
  assert.deepEqual((await readLoggedImages(badFile, users[0].images)).map((s) => !!s), [false, false, true]);
  // Data that is not base64, and an image block with no source.
  assert.deepEqual((await readLoggedImages(badFile, users[1].images)).map((s) => !!s), [false, false]);
  // Line numbers count the torn line too, and so do the byte offsets.
  assert.equal(users[2].images[0].line, 5);
  assert.deepEqual({ offset: users[2].images[0].offset, length: users[2].images[0].length }, byteRange(badFile, 5));
  assert.equal(await one(users[2].images[0], undefined, badFile), `data:image/jpeg;base64,${PNG}`);
});

test('a rewritten or cut-short log: an image whose bytes moved falls back to the placeholder', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'session.jsonl');
  const text = read('claude-code', 'image-prompt.jsonl');
  fs.writeFileSync(file, text);
  const images = prompts(text).flatMap((u) => u.images);
  assert.ok((await readLoggedImages(file, images)).every(Boolean));
  // One line added at the top: every record is where it was, a line further on, so nothing reads at the old ranges.
  fs.writeFileSync(file, '{"type":"summary","summary":"Rewritten"}\n' + text);
  assert.deepEqual(await readLoggedImages(file, images), images.map(() => undefined));
  // A rewrite that keeps each line's length but changes the record on it: the uuid check catches it.
  fs.writeFileSync(file, text.replace('a1000000-0000-4000-8000-000000000011', 'a1000000-0000-4000-8000-0000000000ff'));
  assert.deepEqual((await readLoggedImages(file, images)).map(Boolean), [true, false, false, true]);
  // Cut short in the middle of the last image's line.
  const last = images[images.length - 1];
  fs.writeFileSync(file, Buffer.from(text).subarray(0, last.offset + 100));
  assert.deepEqual((await readLoggedImages(file, images)).map(Boolean), [true, true, true, false]);
  // Parsed again, the new ranges read.
  fs.writeFileSync(file, '{"type":"summary","summary":"Rewritten"}\n' + text);
  const again = prompts(fs.readFileSync(file, 'utf8')).flatMap((u) => u.images);
  assert.ok((await readLoggedImages(file, again)).every(Boolean));
});

test('byte ranges count UTF-8 bytes, a byte-order mark on line 0 and CRLF line ends', async (t) => {
  const file = fixture('claude-code', 'image-bom-multibyte.jsonl');
  const raw = fs.readFileSync(file);
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'the fixture starts with a byte-order mark');
  const text = raw.toString('utf8');
  assert.equal(text.charCodeAt(0), 0xfeff, 'kept as the text is read');
  const check = async (f, text) => {
    const images = prompts(text).flatMap((u) => u.images);
    assert.deepEqual(images.map((i) => i.line), [0, 2]);
    assert.deepEqual(images.map(({ offset, length }) => ({ offset, length })), [byteRange(f, 0), byteRange(f, 2)]);
    // Line 0 with the mark loads as any other; so does the line after text with characters of 2, 3 and 4 bytes.
    assert.deepEqual(await readLoggedImages(f, images), [`data:image/png;base64,${PNG}`, `data:image/png;base64,${PNG}`]);
  };
  await check(file, text);
  // The same log with LF line ends, and with CRLF ones, whichever the checkout gave the fixture: each `\r` is a byte of
  // its line.
  const dir = tempDir(t);
  const lf = path.join(dir, 'lf.jsonl');
  fs.writeFileSync(lf, text.replace(/\r\n/g, '\n'));
  await check(lf, fs.readFileSync(lf, 'utf8'));
  const crlf = path.join(dir, 'crlf.jsonl');
  fs.writeFileSync(crlf, text.replace(/\r?\n/g, '\r\n'));
  await check(crlf, fs.readFileSync(crlf, 'utf8'));
  const [first] = prompts(fs.readFileSync(crlf, 'utf8'))[0].images;
  assert.equal(fs.readFileSync(crlf)[first.offset + first.length - 1], 0x0d, 'the range ends with the line\'s \\r');
});

test('a line torn mid-character before an image line: the range is taken from the bytes on disk, and the image loads', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'torn.jsonl');
  const lines = read('claude-code', 'image-bom-multibyte.jsonl').split('\n');
  const emoji = Buffer.from('🎨');
  // After line 0: a line cut after half an emoji, then one with a lone 0xE9 (latin-1 é), each followed by more log.
  const raw = Buffer.concat([
    Buffer.from(lines[0] + '\n'),
    Buffer.from('{"type":"assistant","text":"'),
    emoji.subarray(0, 2),
    Buffer.from('\n{"type":"assistant","text":"caf'),
    Buffer.from([0xe9]),
    Buffer.from('"}\n'),
    Buffer.from(lines.slice(1).join('\n')),
  ]);
  fs.writeFileSync(file, raw);
  assert.equal(require('node:buffer').isUtf8(raw), false);
  const text = raw.toString('utf8');
  const entries = parseTranscript(text);
  const images = entries.filter((e) => e.role === 'user').flatMap((e) => e.images);
  assert.deepEqual(images.map((i) => i.line), [0, 4]);
  // Counted from the decoded text, the second range is off: each invalid byte became U+FFFD, 3 bytes.
  assert.notEqual(images[1].offset, byteRange(file, 4).offset);
  fixImageRanges(raw, entries);
  assert.deepEqual(images.map(({ offset, length }) => ({ offset, length })), [byteRange(file, 0), byteRange(file, 4)]);
  assert.deepEqual(await readLoggedImages(file, images), [`data:image/png;base64,${PNG}`, `data:image/png;base64,${PNG}`]);

  // A valid log is left as the parser placed it.
  const valid = fixture('claude-code', 'image-prompt.jsonl');
  const validEntries = parseTranscript(fs.readFileSync(valid, 'utf8'));
  const before = JSON.stringify(validEntries);
  fixImageRanges(fs.readFileSync(valid), validEntries);
  assert.equal(JSON.stringify(validEntries), before);
  // An image line past the end of the bytes (they changed since the parse) gets an empty range, which reads as nothing.
  const gone = { ...images[1], line: 99 };
  fixImageRanges(raw, [{ role: 'user', parts: [], images: [gone] }]);
  assert.equal(gone.length, 0);
  assert.deepEqual(await readLoggedImages(file, [gone]), [undefined]);
});

test('a 48-image request on a 50 MB log reads only the image lines', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'large.jsonl');
  // About 50 MB: 100k lines of tool output, with 48 prompts of a 16 KB image each spread through it.
  const filler = JSON.stringify({ type: 'progress', data: { output: 'x'.repeat(480) }, uuid: 'f' });
  const image = Buffer.alloc(16 * 1024, 7).toString('base64');
  const lines = [];
  for (let i = 0; i < 100_000; i++) {
    if (i % 2000 === 1000) {
      const n = String(lines.length).padStart(12, '0');
      lines.push(JSON.stringify({ type: 'user', uuid: `a3000000-0000-4000-8000-${n}`, message: { role: 'user', content: [{ type: 'text', text: `Prompt ${n} ✓` }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image } }] } }));
    } else {
      lines.push(filler);
    }
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
  assert.ok(fs.statSync(file).size > 50_000_000);
  const images = prompts(fs.readFileSync(file, 'utf8')).flatMap((u) => u.images);
  assert.equal(images.length, 50);
  const wanted = images.slice(1, 49);

  // Count what is read from the log.
  let bytesRead = 0;
  const open = fs.promises.open;
  fs.promises.open = async (...args) => {
    const handle = await open(...args);
    const readAt = handle.read.bind(handle);
    handle.read = async (...a) => {
      const r = await readAt(...a);
      bytesRead += r.bytesRead;
      return r;
    };
    return handle;
  };
  t.after(() => (fs.promises.open = open));
  const started = performance.now();
  const srcs = await readLoggedImages(file, wanted, 20 * 1024 * 1024);
  const ms = performance.now() - started;
  fs.promises.open = open;
  assert.deepEqual(srcs, wanted.map(() => `data:image/png;base64,${image}`));
  // The guard is on bytes read, which does not depend on how busy the machine is:
  // exactly the 48 image lines, and so a small fraction of the log.
  assert.equal(bytesRead, wanted.reduce((n, im) => n + im.length, 0), 'only the 48 image lines are read');
  assert.ok(bytesRead < fs.statSync(file).size / 20, `read ${bytesRead} bytes of the log`);
  t.diagnostic(`48 images from a ${(fs.statSync(file).size / 1e6).toFixed(0)} MB log in ${ms.toFixed(1)} ms, ${(bytesRead / 1e6).toFixed(2)} MB read`);
  // Coarse backstop only. The read takes tens of milliseconds alone but has taken over a
  // second when other test runs load the machine, so 5 s is far above that and still
  // well short of anything that would read and parse the whole 50 MB log repeatedly.
  assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
});

test('records and numberedRecords skip the same lines', () => {
  const text = read('claude-code', 'image-unreadable.jsonl') + '\n\n   \n' + read('claude-code', 'image-prompt.jsonl');
  const numbered = [...numberedRecords(text)];
  assert.deepEqual(numbered.map((n) => n.record), [...records(text)]);
  const lines = text.split('\n');
  for (const { record, line, start, end } of numbered) {
    assert.deepEqual(JSON.parse(lines[line]), record);
    assert.equal(text.slice(start, end), lines[line]);
  }
});
