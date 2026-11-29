// A prompt's images as thumbnails in the transcript (SA-110): where the parser finds them in the log, reading one back
// by that reference only, the thumbnails drawn without their bytes, and the placeholder when one cannot be read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseTranscript, readLoggedImage, records, numberedRecords } = require('../out/sessionParser');

const read = (...p) => fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8');
/** The 2x2 PNG both image fixtures carry. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
const PNG_BYTES = Buffer.from(PNG, 'base64').length;
const prompts = (text) => parseTranscript(text).filter((e) => e.role === 'user');

test("each prompt's images are referenced by log line and block, in the order sent, without their bytes", () => {
  const text = read('claude-code', 'image-prompt.jsonl');
  const users = prompts(text);
  assert.equal(users.length, 3);
  const ref = (line, block, n) => ({ line, block, uuid: `a1000000-0000-4000-8000-0000000000${n}`, mediaType: 'image/png', bytes: PNG_BYTES });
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
  for (const u of users) {
    for (const im of u.images) {
      assert.equal(readLoggedImage(text, im), `data:image/png;base64,${PNG}`);
    }
  }
  // Prompts without images carry no field.
  assert.ok(prompts(read('claude-code', 'queued-prompt.jsonl')).every((e) => !('images' in e)));
});

test('an image the log no longer has, or one the transcript cannot draw, reads as nothing', () => {
  const text = read('claude-code', 'image-prompt.jsonl');
  const [im] = prompts(text)[0].images;
  assert.equal(readLoggedImage(text, { ...im, uuid: 'another-record' }), undefined, 'the log was rewritten: another record on that line');
  assert.equal(readLoggedImage(text, { ...im, line: 2 }), undefined, 'a line with no image there');
  assert.equal(readLoggedImage(text, { ...im, line: 999 }), undefined, 'past the end of the log');
  assert.equal(readLoggedImage(text, { ...im, block: 0 }), undefined, 'a text block');
  assert.equal(readLoggedImage(text, { ...im, block: 7 }), undefined, 'no such block');
  assert.equal(readLoggedImage(text, im, PNG_BYTES - 1), undefined, 'larger than the cap');
  assert.equal(readLoggedImage(text, im, PNG_BYTES), `data:image/png;base64,${PNG}`);
  assert.equal(readLoggedImage('', im), undefined);

  const bad = read('claude-code', 'image-unreadable.jsonl');
  const users = prompts(bad);
  assert.equal(users.length, 3, 'a torn line hides nothing after it');
  // A bitmap, an image by URL, and a PNG: only the PNG reads.
  assert.deepEqual(users[0].images.map((i) => [i.mediaType, i.bytes > 0]), [['image/bmp', true], ['', false], ['image/png', true]]);
  assert.deepEqual(users[0].images.map((i) => !!readLoggedImage(bad, i)), [false, false, true]);
  // Data that is not base64, and an image block with no source.
  assert.deepEqual(users[1].images.map((i) => !!readLoggedImage(bad, i)), [false, false]);
  // Line numbers count the torn line too.
  assert.equal(users[2].images[0].line, 5);
  assert.equal(readLoggedImage(bad, users[2].images[0]), `data:image/jpeg;base64,${PNG}`);
});

test('records and numberedRecords skip the same lines', () => {
  const text = read('claude-code', 'image-unreadable.jsonl') + '\n\n   \n' + read('claude-code', 'image-prompt.jsonl');
  const numbered = [...numberedRecords(text)];
  assert.deepEqual(numbered.map((n) => n.record), [...records(text)]);
  const lines = text.split('\n');
  for (const { record, line } of numbered) {
    assert.deepEqual(JSON.parse(lines[line]), record);
  }
});
