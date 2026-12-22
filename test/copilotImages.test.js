// A Copilot CLI prompt's image attachments as thumbnails (SA-341): where the parser finds their bytes (a
// session.binary_asset record, an inline blob, or only the file the attachment names), reading one back by that
// reference, and nothing for one that cannot be read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseCopilotTranscript, copilotImageFromLogLine, imageTypeOfPath } = require('../out/copilotCliParser');
const { fixImageRanges, readLoggedImages, imageFromFile, imageTypeOfBytes, isNetworkOrDevicePath } = require('../out/loggedImages');

const fixture = (...p) => path.join(__dirname, 'fixtures', ...p);
const FILE = fixture('copilot-cli-images', 'events.jsonl');
const TEXT = fs.readFileSync(FILE, 'utf8');
/** The 2x2 PNG the fixture carries. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
const PNG_URI = `data:image/png;base64,${PNG}`;
// The prompts, and the message from another agent (SA-386), which carry images.
const users = (text) => parseCopilotTranscript(text).filter((e) => e.role === 'user' || e.role === 'peer');

/** Where line `n` (from 0) is in the file's bytes, without its `\n`, counted here from the bytes. */
function byteRange(file, n) {
  const buf = fs.readFileSync(file);
  let start = 0;
  for (let i = 0; i < n; i++) {
    start = buf.indexOf(0x0a, start) + 1;
  }
  const nl = buf.indexOf(0x0a, start);
  return { offset: start, length: (nl === -1 ? buf.length : nl) - start };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-copilot-images-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The fixture with its `/work/garden/shots` paths pointed at `dir`, written to `dir/events.jsonl`. */
function relocated(dir) {
  const text = TEXT.split('/work/garden/shots').join(JSON.stringify(dir).slice(1, -1));
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, text);
  return { file, text };
}

test("a prompt's image attachments are found in order, by where their bytes are, without the bytes", () => {
  const u = users(TEXT);
  assert.equal(u.length, 5, 'five prompts with images (one an agent-written message); a subagent task is on its card (SA-343)');
  const asset = (line, uuid) => ({ ...byteRange(FILE, line), line, uuid });
  // The probe's shape: a file attachment whose bytes are a session.binary_asset logged before the prompt.
  assert.deepEqual(u[0].images, [
    { ...asset(1, 'e5000000000002'), block: 0, mediaType: 'image/png', bytes: 75, copilot: { prompt: 2, assetId: 'sha256:aaaa000000000000000000000000000000000000000000000000000000000001', path: '/work/garden/shots/sky.png' } },
  ]);
  assert.deepEqual(u[0].parts, [
    { kind: 'text', text: 'What is in this picture?' },
    { kind: 'text', text: '[image]' },
  ]);
  // Path only (no assetId): the files named; a text file, a folder, an unknown type and entries that are not objects
  // are skipped. A file left out as too large is an image all the same, to be read from disk if it can.
  assert.deepEqual(
    u[1].images.map((i) => [i.block, i.mediaType, i.bytes, i.length, i.copilot]),
    [
      [0, 'image/png', 0, 0, { prompt: 4, path: '/work/garden/shots/leaf.png' }],
      [5, 'image/jpeg', 0, 0, { prompt: 4, path: '/work/garden/shots/gone.jpg' }],
      [7, 'image/png', 0, 0, { prompt: 4, path: '/work/garden/shots/huge.png' }],
    ],
  );
  assert.deepEqual(u[1].parts.map((p) => p.text), ['Compare @shots/leaf.png with @shots/gone.jpg, see @notes.txt', '[3 images]']);
  // A pasted image held inline, as the whole prompt: its placeholder is the prompt's text.
  assert.deepEqual(u[2].images, [{ ...asset(6, 'e5000000000007'), block: 0, mediaType: 'image/png', bytes: 75, copilot: { prompt: 6, inline: true } }]);
  assert.deepEqual(u[2].parts, [{ kind: 'text', text: '[image]' }]);
  // An asset logged after its prompt is found all the same; one the log does not hold leaves the path to read.
  assert.deepEqual(u[3].images[0], { ...asset(9, 'e5000000000010'), block: 0, mediaType: 'image/png', bytes: 75, copilot: { prompt: 8, assetId: 'sha256:bbbb000000000000000000000000000000000000000000000000000000000002', path: '/work/garden/shots/late.webp' } });
  assert.deepEqual(u[3].images[1], { line: 8, block: 1, offset: 0, length: 0, mediaType: 'image/png', bytes: 75, copilot: { prompt: 8, path: '/work/garden/shots/lost.png' } });
  // A message from another agent shows its images too, on its own row (SA-386); a subagent's task does not.
  assert.equal(u[4].role, 'peer');
  assert.equal(u[4].parts[0].from, 'Another agent');
  assert.equal(u[4].images.length, 1);
  assert.equal(u[4].images[0].line, 1);
  assert.ok(!u.some((e) => e.parts[0].text === 'Subagent task with an image'));
  assert.ok(!JSON.stringify(u).includes(PNG), 'no image data in the transcript entries');
});

test('the images read back from the log, or from the file when the log does not hold them', async (t) => {
  const dir = tempDir(t);
  const { file, text } = relocated(dir);
  const all = users(text).flatMap((e) => e.images ?? []);
  // No files on disk yet: what the log holds reads, the path-only ones do not.
  assert.deepEqual((await readLoggedImages(file, all)).map(Boolean), [true, false, false, false, true, true, false, true]);
  // The files appear: leaf.png reads from disk, and so does lost.png, whose asset the log lacks.
  fs.writeFileSync(path.join(dir, 'leaf.png'), Buffer.from(PNG, 'base64'));
  fs.writeFileSync(path.join(dir, 'lost.png'), Buffer.from(PNG, 'base64'));
  fs.writeFileSync(path.join(dir, 'huge.png'), Buffer.concat([Buffer.from(PNG, 'base64'), Buffer.alloc(1000)]));
  const read = await readLoggedImages(file, all, 500);
  assert.deepEqual(read.map(Boolean), [true, true, false, false, true, true, true, true], 'gone.jpg is missing; huge.png is over the cap');
  assert.ok(read.filter(Boolean).every((s) => s === PNG_URI));
  // The log gone: the files still read.
  const noLog = await readLoggedImages(path.join(dir, 'gone.jsonl'), all, 500);
  assert.deepEqual(noLog.map(Boolean), [false, true, false, false, false, false, true, false]);
});

test("a rewritten log: an image whose record moved or changed is not read from the log, but its file still is", async (t) => {
  const dir = tempDir(t);
  const { file, text } = relocated(dir);
  const [first] = users(text)[0].images;
  const one = async (image) => (await readLoggedImages(file, [image]))[0];
  assert.equal(await one(first), PNG_URI);
  assert.equal(await one({ ...first, uuid: 'another-record' }), undefined, 'another record on that line');
  assert.equal(await one({ ...first, copilot: { ...first.copilot, assetId: 'sha256:other' } }), undefined, 'another asset');
  assert.equal(await one({ ...first, ...byteRange(file, 2) }), undefined, 'the prompt line, not the asset');
  assert.equal(await one({ ...first, offset: 10_000_000 }), undefined, 'past the end');
  // The same, with the file there to fall back on.
  fs.writeFileSync(path.join(dir, 'sky.png'), Buffer.from(PNG, 'base64'));
  assert.equal(await one({ ...first, uuid: 'another-record' }), PNG_URI);
  // A line added at the top: the ranges are stale, the file is read instead; parsed again, the log reads.
  fs.writeFileSync(file, '{"type":"session.info","data":{}}\n' + text);
  fs.rmSync(path.join(dir, 'sky.png'));
  assert.equal(await one(first), undefined);
  const [again] = users(fs.readFileSync(file, 'utf8'))[0].images;
  assert.equal(await one(again), PNG_URI);
});

test('an asset or blob the transcript cannot draw reads as nothing', () => {
  const image = { line: 0, block: 0, offset: 0, length: 1, mediaType: 'image/png', bytes: 75, uuid: 'x1', copilot: { prompt: 1, assetId: 'a1' } };
  const asset = (data) => JSON.stringify({ type: 'session.binary_asset', id: 'x1', data: { assetId: 'a1', type: 'image', ...data } });
  assert.equal(copilotImageFromLogLine(asset({ mimeType: 'image/png', data: PNG }), image), PNG_URI);
  assert.equal(copilotImageFromLogLine(asset({ mimeType: 'image/png', data: PNG }) + '\r', image), PNG_URI, 'a CRLF line end');
  assert.equal(copilotImageFromLogLine(asset({ mimeType: 'image/bmp', data: PNG }), image), undefined, 'a type it does not draw');
  assert.equal(copilotImageFromLogLine(asset({ mimeType: 'image/png', data: 'not base64!' }), image), undefined);
  assert.equal(copilotImageFromLogLine(asset({ mimeType: 'image/png' }), image), undefined, 'no data');
  assert.equal(copilotImageFromLogLine(asset({ mimeType: 'image/png', data: PNG }), image, 74), undefined, 'over the cap');
  assert.equal(copilotImageFromLogLine('{"type":"session.binary_asset"', image), undefined, 'a torn line');
  assert.equal(copilotImageFromLogLine('null', image), undefined);
  assert.equal(copilotImageFromLogLine(asset({ mimeType: 'image/png', data: PNG }), { ...image, copilot: { prompt: 1, path: '/x.png' } }), undefined, 'no bytes in the log');
  const blob = { ...image, block: 1, copilot: { prompt: 0, inline: true } };
  const message = (attachments) => JSON.stringify({ type: 'user.message', id: 'x1', data: { content: '', attachments } });
  assert.equal(copilotImageFromLogLine(message([{}, { type: 'blob', mimeType: 'image/png', data: PNG }]), blob), PNG_URI);
  assert.equal(copilotImageFromLogLine(message([{ type: 'blob', mimeType: 'image/png', data: PNG }]), blob), undefined, 'no such attachment');
  assert.equal(copilotImageFromLogLine(message([{}, { type: 'file', mimeType: 'image/png', data: PNG }]), blob), undefined, 'not a blob');
  assert.equal(copilotImageFromLogLine(message([{}, null]), blob), undefined);
});

test('an image file is read only when it is an absolute path to an image of a drawn type, within the cap', async (t) => {
  const dir = tempDir(t);
  const png = Buffer.from(PNG, 'base64');
  const write = (name, bytes) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, bytes);
    return f;
  };
  assert.equal(await imageFromFile(write('a.png', png)), PNG_URI);
  assert.equal(await imageFromFile(write('A.PNG.JPG', png)), PNG_URI, "the bytes' type, whatever the extension");
  assert.equal(await imageFromFile(write('b.png', Buffer.from('plain text, not a PNG'))), undefined, 'not an image');
  assert.equal(await imageFromFile(write('c.txt', png)), undefined, 'not an image extension');
  assert.equal(await imageFromFile(write('d.png', Buffer.alloc(0))), undefined, 'empty');
  assert.equal(await imageFromFile(write('e.png', png), png.length - 1), undefined, 'over the cap');
  assert.equal(await imageFromFile(write('e2.png', png), png.length), PNG_URI);
  assert.equal(await imageFromFile('a.png'), undefined, 'a relative path');
  fs.mkdirSync(path.join(dir, 'folder.png'));
  assert.equal(await imageFromFile(path.join(dir, 'folder.png')), undefined, 'a folder');
  assert.equal(await imageFromFile(path.join(dir, 'missing.png')), undefined);

  assert.equal(imageTypeOfBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
  assert.equal(imageTypeOfBytes(Buffer.from('GIF89a......')), 'image/gif');
  assert.equal(imageTypeOfBytes(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(imageTypeOfBytes(Buffer.from('RIFF\0\0\0\0WAVEfmt ')), undefined);
  assert.equal(imageTypeOfBytes(Buffer.from('BM')), undefined);
  assert.deepEqual(['x.PNG', 'x.jpg', 'x.jpeg', 'x.gif', 'x.webp', 'x.bmp', 'x', 'png'].map(imageTypeOfPath), ['image/png', 'image/jpeg', 'image/jpeg', 'image/gif', 'image/webp', undefined, undefined, undefined]);
});

test('a UNC or device path is never opened, statted or read, and its prompt shows the placeholder', async (t) => {
  const touched = [];
  for (const name of ['open', 'stat', 'lstat', 'readFile']) {
    t.mock.method(fs.promises, name, async (p) => {
      touched.push(`${name} ${p}`);
      throw new Error('must not be called');
    });
  }
  const paths = [
    '\\\\host\\share\\pic.png',
    '//host/share/pic.png',
    '\\\\?\\C:\\pics\\pic.png',
    '\\\\.\\C:\\pics\\pic.png',
    '//?/C:/pics/pic.png',
    '//./C:/pics/pic.png',
    '\\/host/share/pic.png',
    '\\??\\C:\\pics\\pic.png',
  ];
  for (const p of paths) {
    assert.equal(isNetworkOrDevicePath(p), true, p);
    assert.equal(await imageFromFile(p), undefined, p);
  }
  // Through readLoggedImages as the panel calls it: a path-only Copilot image with a UNC path reads as nothing.
  const images = paths.map((p, i) => ({ line: 0, offset: 0, length: 0, uuid: 'u', block: i, bytes: 0, copilot: { path: p } }));
  assert.deepEqual(await readLoggedImages(path.join(os.tmpdir(), 'no-such-log.jsonl'), images, 1000), paths.map(() => undefined));
  assert.deepEqual(touched, [], 'nothing was opened');
  // Local absolute paths are not network paths.
  for (const p of ['C:\\pics\\pic.png', 'C:/pics/pic.png', '/home/u/pic.png', '\\pics\\pic.png']) {
    assert.equal(isNetworkOrDevicePath(p), false, p);
  }
});

test('an image file is read through one handle, at most the cap plus one byte, and refused when larger', async (t) => {
  const dir = tempDir(t);
  const png = Buffer.from(PNG, 'base64');
  // A PNG with more bytes after it, so it is still an image but larger than the cap below.
  const big = path.join(dir, 'big.png');
  fs.writeFileSync(big, Buffer.concat([png, Buffer.alloc(64 * 1024, 7)]));
  const realOpen = fs.promises.open;
  /** Each read: the size of the buffer it read into, and the bytes it got. */
  const reads = [];
  const total = () => reads.reduce((a, r) => a + r.got, 0);
  let lie = false;
  t.mock.method(fs.promises, 'readFile', async () => {
    throw new Error('readFile must not be called');
  });
  t.mock.method(fs.promises, 'stat', async () => {
    throw new Error('stat on the path must not be called');
  });
  t.mock.method(fs.promises, 'open', async (...args) => {
    const h = await realOpen(...args);
    return {
      // When `lie` is set, the handle reports the file as the PNG's size, as if it grew after it was opened.
      stat: async () => {
        const s = await h.stat();
        return lie ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { size: png.length }) : s;
      },
      read: async (buf, off, len, pos) => {
        const r = await h.read(buf, off, len, pos);
        reads.push({ buf: buf.length, got: r.bytesRead });
        return r;
      },
      close: () => h.close(),
    };
  });

  // Larger than the cap when opened: refused before any read.
  assert.equal(await imageFromFile(big, png.length), undefined, 'over the cap');
  assert.deepEqual(reads, []);

  // Grew after it was opened: no more than the size it had plus one byte is read, and it is refused.
  lie = true;
  assert.equal(await imageFromFile(big, 20 * 1024 * 1024), undefined, 'grew while read');
  assert.ok(reads.length > 0, 'it was read');
  assert.equal(total(), png.length + 1, `read ${JSON.stringify(reads)}`);
  assert.ok(reads.every((r) => r.buf === png.length + 1), `buffers ${JSON.stringify(reads)}`);

  // Within the cap: read whole, as before, into a buffer one byte larger than the file.
  lie = false;
  reads.length = 0;
  const ok = path.join(dir, 'ok.png');
  fs.writeFileSync(ok, png);
  assert.equal(await imageFromFile(ok, png.length), PNG_URI);
  assert.equal(total(), png.length);
  assert.ok(reads.every((r) => r.buf === png.length + 1), `buffers ${JSON.stringify(reads)}`);
});

test('invalid UTF-8 before an asset: its range is taken from the bytes, and a path-only image keeps none', async (t) => {
  const dir = tempDir(t);
  const lines = TEXT.trimEnd().split('\n');
  // A line torn mid-character before the asset logged late (line 9).
  const raw = Buffer.concat([Buffer.from(lines.slice(0, 7).join('\n') + '\n{"type":"assistant.message","x":"'), Buffer.from('🎨').subarray(0, 2), Buffer.from('\n' + lines.slice(8).join('\n') + '\n')]);
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, raw);
  const entries = parseCopilotTranscript(raw.toString('utf8'));
  fixImageRanges(raw, entries);
  const late = entries.filter((e) => e.role === 'user').flatMap((e) => e.images ?? []).filter((i) => i.copilot.prompt === 8 || i.line === 9);
  assert.equal(late.length, 2);
  assert.deepEqual({ offset: late[0].offset, length: late[0].length }, byteRange(file, 9));
  assert.equal(late[1].length, 0, 'the path-only image is not given a line');
  assert.deepEqual((await readLoggedImages(file, late)).map(Boolean), [true, false]);
});

test('the other Copilot CLI fixtures carry no images and parse as before', () => {
  const dirs = fs.readdirSync(fixture('.')).filter((d) => d.startsWith('copilot-cli') && d !== 'copilot-cli-images');
  let files = 0;
  for (const d of dirs) {
    const walk = (p) => (fs.statSync(p).isDirectory() ? fs.readdirSync(p).flatMap((c) => walk(path.join(p, c))) : [p]);
    for (const f of walk(fixture(d)).filter((p) => p.endsWith('events.jsonl'))) {
      files++;
      const entries = parseCopilotTranscript(fs.readFileSync(f, 'utf8'));
      assert.ok(entries.every((e) => !('images' in e)), f);
      assert.ok(entries.filter((e) => e.role === 'user').every((e) => e.parts.every((p) => !/^\[(image|\d+ images)\]$/.test(p.text))), f);
    }
  }
  assert.ok(files >= 5);
});
