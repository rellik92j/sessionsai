// Images pasted into the Chat here box (SA-74): the stdin line the extension writes, the checks on what the page
// sends, the chat taking and giving back images, and the transcript's placeholder once the log has them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { base64Bytes, chatImages, ClaudeChat, LiveChat, MAX_IMAGE_BYTES, MAX_IMAGES, userLine } = require('../out/claudeChat');
const { renderLive } = require('../out/chatView');
const { parseSession, parseTranscript } = require('../out/sessionParser');

const read = (...p) => fs.readFileSync(path.join(__dirname, 'fixtures', ...p), 'utf8');
const lines = (text) =>
  text
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));

/** A 2x2 PNG, as in both fixtures. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
const image = { mediaType: 'image/png', data: PNG };

test('a message with an image goes on stdin as text and image blocks, the shape Claude Code takes and replays', () => {
  const replay = lines(read('claude-stream', 'image-turn.jsonl')).find((e) => e.type === 'user' && e.isReplay);
  const line = userLine('Which colour is on the left of this picture?', [image]);
  assert.ok(line.endsWith('\n') && !line.slice(0, -1).includes('\n'), 'one line');
  const sent = JSON.parse(line);
  assert.deepEqual(sent.message, replay.message, 'the content blocks are the ones Claude Code replayed and logged');
  assert.equal(sent.type, 'user');
  assert.equal(sent.parent_tool_use_id, null);
  // Images alone: no empty text block.
  assert.deepEqual(JSON.parse(userLine('', [image])).message.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]);
  // No images: the plain string, as before.
  assert.equal(JSON.parse(userLine('Say ok.')).message.content, 'Say ok.');
  assert.equal(JSON.parse(userLine('Say ok.', [])).message.content, 'Say ok.');
});

test('the images the page sends are checked: type, size, count and base64', () => {
  assert.deepEqual(chatImages(undefined), []);
  assert.deepEqual(chatImages(null), []);
  assert.deepEqual(chatImages([image, { mediaType: 'image/jpeg', data: 'AAAA' }]), [image, { mediaType: 'image/jpeg', data: 'AAAA' }]);
  // Only the two fields go on.
  assert.deepEqual(chatImages([{ ...image, size: 99, name: 'x.png' }]), [image]);
  assert.match(chatImages('nope'), /could not be read/);
  assert.match(chatImages([{ mediaType: 'image/png' }]), /could not be read/);
  assert.match(chatImages([{ mediaType: 'image/png', data: 'not base64!' }]), /could not be read/);
  assert.match(chatImages([{ mediaType: 'image/bmp', data: 'AAAA' }]), /image\/bmp images cannot be sent/);
  assert.match(chatImages([{ mediaType: 'image/svg+xml', data: 'AAAA' }]), /cannot be sent/);
  assert.match(chatImages(Array(MAX_IMAGES + 1).fill(image)), new RegExp(`up to ${MAX_IMAGES} images`));
  assert.equal(chatImages(Array(MAX_IMAGES).fill(image)).length, MAX_IMAGES);
  // The limit is on the decoded bytes.
  const whole = 'A'.repeat(Math.floor(MAX_IMAGE_BYTES / 3) * 4);
  const atLimit = `${whole}${MAX_IMAGE_BYTES % 3 === 1 ? 'AA==' : 'AAA='}`;
  assert.equal(base64Bytes(atLimit), MAX_IMAGE_BYTES);
  assert.equal(chatImages([{ mediaType: 'image/png', data: atLimit }]).length, 1);
  assert.match(chatImages([{ mediaType: 'image/png', data: `${whole}AAAA` }]), /larger than 10 MB/);
  assert.equal(base64Bytes('AA=='), 1);
  assert.equal(base64Bytes('AAA='), 2);
  assert.equal(base64Bytes(PNG), Buffer.from(PNG, 'base64').length);
});

function fakeChat() {
  const spawns = [];
  const unsent = [];
  const chat = new ClaudeChat({
    sessionId: 'sess-0001',
    mode: 'ask',
    launch: () => ({ exe: '/bin/claude', cwd: '/work/demo' }),
    spawn: () => {
      const child = new EventEmitter();
      child.written = [];
      child.stdin = Object.assign(new EventEmitter(), { write: (s) => child.written.push(s), end: () => setImmediate(() => child.emit('exit', 0, null)) });
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => setImmediate(() => child.emit('exit', null, 'SIGTERM'));
      child.say = (...events) => child.stdout.emit('data', Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n'));
      child.users = () => child.written.map((l) => JSON.parse(l)).filter((m) => m.type === 'user').map((m) => m.message.content);
      spawns.push(child);
      return child;
    },
    onChange: () => undefined,
    onUnsent: (texts, images) => unsent.push({ texts, images }),
    log: () => undefined,
  });
  return { chat, spawns, unsent };
}

const tick = () => new Promise((r) => setImmediate(r));

test('the chat sends a message with images, takes images alone, and gives queued images back on Stop', async () => {
  const { chat, spawns, unsent } = fakeChat();
  chat.send('   ', []);
  await tick();
  assert.equal(spawns.length, 0, 'nothing to send: no process');

  chat.send('', [image]);
  await tick();
  const child = spawns[0];
  assert.deepEqual(child.users(), [[{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]]);
  const first = chat.live.pieces.find((p) => p.kind === 'user');
  assert.equal(first.images, 1);

  // Two more wait behind the running turn; Stop gives them back, texts and images.
  chat.send('Look at these', [image, image]);
  chat.send('And this text');
  chat.interrupt();
  assert.deepEqual(unsent, [{ texts: ['Look at these', 'And this text'], images: [image, image] }]);
  assert.equal(child.users().length, 1, 'neither was written');
});

test('the live bubble says how many images went, and leaves once the log records the message', () => {
  const events = lines(read('claude-stream', 'image-turn.jsonl'));
  const live = new LiveChat();
  live.addUser('Which colour is on the left of this picture?', false, 1);
  let html = renderLive(live.pieces, true);
  assert.match(html, /1 image</);
  assert.doesNotMatch(html, /base64|iVBOR/, 'the image itself is not put in the page again');
  for (const e of events) {
    live.apply(e);
  }
  const user = live.pieces.find((p) => p.kind === 'user');
  assert.equal(user.uuid, 'a1000000-0000-4000-8000-000000000002', 'the replay gave it its log uuid');
  live.forget(read('claude-code', 'image-prompt.jsonl'));
  assert.ok(!live.pieces.some((p) => p.kind === 'user'), 'gone once the log has it');

  html = renderLive([{ kind: 'user', id: 1, text: '', images: 3 }], false);
  assert.match(html, /3 images</);
  assert.doesNotMatch(html, /class="md"/, 'no empty text');
  html = renderLive([], false, [{ text: 'waits', images: [image, image] }]);
  assert.match(html, /waits for the previous reply/);
  assert.match(html, /2 images</);
});

test('the transcript shows a placeholder where a prompt had images, and an image-only prompt is a turn of its own', () => {
  const log = read('claude-code', 'image-prompt.jsonl');
  const entries = parseTranscript(log);
  const users = entries.filter((e) => e.role === 'user').map((e) => e.parts.map((p) => p.text));
  assert.deepEqual(users, [
    ['Which colour is on the left of this picture?', '[image]'],
    // Images alone: the placeholder is the prompt.
    ['[2 images]'],
    // Claude Code's terminal already wrote where the image went.
    ['And this one, [Image #4]?'],
  ]);
  // The `isMeta` record naming where Claude Code saved the image is not shown.
  assert.ok(!entries.some((e) => e.parts.some((p) => typeof p.text === 'string' && p.text.includes('[Image: source:'))));
  assert.deepEqual(
    entries.filter((e) => e.role === 'assistant').map((e) => e.parts[0].text),
    ['The left half is blue.', 'Both are the same picture.', 'Blue on the left again.'],
  );
  assert.ok(entries.filter((e) => e.role === 'user').every((e) => e.turn), 'each prompt starts its own turn');
  const info = parseSession(log, 'f', 'p', '0f0f0f0f-2222-4333-8444-955566667777');
  assert.equal(info.title, 'Which colour is on the left of this picture?');
});
