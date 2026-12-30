// Images pasted into the Chat here box (SA-74): the stdin line the extension writes, the checks on what the page
// sends, the chat taking and giving back images, and the transcript's placeholder once the log has them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { base64Bytes, chatImages, ClaudeChat, LiveChat, MAX_IMAGE_BYTES, MAX_IMAGES, MAX_MESSAGE_IMAGE_BYTES, userLine } = require('../out/claudeChat');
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
  // Base64 comes in whole groups of four, with `=` only as the last group's padding.
  for (const bad of ['AAAAA', 'AAA', 'AAAA=', 'A===', 'AA=A', '=AAA', 'AAAA AAAA', 'AA-_']) {
    assert.match(chatImages([{ mediaType: 'image/png', data: bad }]), /could not be read/, JSON.stringify(bad));
  }
  for (const good of ['AAAA', 'AA==', 'AAA=', 'AAAAAA==', 'ab+/']) {
    assert.equal(chatImages([{ mediaType: 'image/png', data: good }]).length, 1, good);
  }
  assert.equal(base64Bytes('AA=='), 1);
  assert.equal(base64Bytes('AAA='), 2);
  assert.equal(base64Bytes(PNG), Buffer.from(PNG, 'base64').length);
});

/** Base64 of exactly `n` bytes. */
const ofBytes = (n) => `${'A'.repeat(Math.floor(n / 3) * 4)}${['', 'AA==', 'AAA='][n % 3]}`;

test("a message's images may add up to 25 MB, and not a byte more", () => {
  const MB = 1024 * 1024;
  assert.equal(MAX_MESSAGE_IMAGE_BYTES, 25 * MB);
  const ten = { mediaType: 'image/png', data: ofBytes(10 * MB) };
  const five = { mediaType: 'image/png', data: ofBytes(5 * MB) };
  const fiveAndOne = { mediaType: 'image/png', data: ofBytes(5 * MB + 1) };
  assert.equal(base64Bytes(five.data), 5 * MB);
  assert.equal(base64Bytes(fiveAndOne.data), 5 * MB + 1);
  // Each image is within its own 10 MB; together they are at the cap, then one byte past it.
  assert.equal(chatImages([ten, ten, five]).length, 3);
  assert.match(chatImages([ten, ten, fiveAndOne]), /add up to 25 MB at most/);
  // The cap counts every image, in any order, and small ones too.
  assert.match(chatImages([five, ten, ten, { mediaType: 'image/png', data: ofBytes(1) }]), /add up to 25 MB/);
  assert.equal(chatImages(Array(5).fill(five)).length, 5);
  assert.match(chatImages([...Array(5).fill(five), { mediaType: 'image/png', data: ofBytes(1) }]), /add up to 25 MB/);
});

function fakeChat(launch = () => ({ exe: '/bin/claude', cwd: '/work/demo' })) {
  const spawns = [];
  const unsent = [];
  const chat = new ClaudeChat({
    sessionId: 'sess-0001',
    mode: 'ask',
    launch,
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

test('one queued message is taken out with its images while the turn runs on; the rest go in order (SA-117)', async () => {
  const { chat, spawns, unsent } = fakeChat();
  chat.send('Running now');
  await tick();
  const child = spawns[0];
  chat.send('First waiting', [image]);
  chat.send('Second waiting', [image, image]);
  chat.send('Third waiting');
  const bubbles = () => chat.live.pieces.filter((p) => p.kind === 'user');
  const id = (text) => bubbles().find((p) => p.text === text).id;

  // Edit or Remove on the second: it comes out with both its images, and only it.
  const taken = chat.takeQueued(id('Second waiting'));
  assert.deepEqual(taken, { text: 'Second waiting', images: [image, image] });
  assert.equal(chat.status.queued, 2);
  assert.deepEqual(bubbles().map((p) => [p.text, !!p.queued]), [['Running now', false], ['First waiting', true], ['Third waiting', true]]);
  assert.equal(chat.status.busy, true, 'the running turn carries on');
  assert.equal(child.written.filter((l) => /interrupt/.test(l)).length, 0, 'no interrupt was sent');
  assert.deepEqual(unsent, [], 'nothing went back to the box by itself');
  // Already out, or never queued (the running one): nothing is taken.
  assert.equal(chat.takeQueued(id('Running now')), undefined);
  assert.equal(chat.takeQueued(99999), undefined);

  // The turn ends: the next one is the first still waiting, then the third, with its own images.
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  await tick();
  assert.deepEqual(child.users().slice(1), [[{ type: 'text', text: 'First waiting' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]]);
  // Sent since: no longer taken.
  assert.equal(chat.takeQueued(id('First waiting')), undefined);
  child.say({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  await tick();
  assert.deepEqual(child.users().slice(2), ['Third waiting']);
  assert.equal(child.users().length, 3, 'the one taken out was never written');
});

test('End chat during a turn gives the queued messages back, images and all; the running one is not sent twice', async () => {
  const { chat, spawns, unsent } = fakeChat();
  chat.send('Running now', [image]);
  await tick();
  chat.send('Waiting', [image, image]);
  chat.send('Also waiting');
  const ended = chat.end(10);
  assert.deepEqual(unsent, [{ texts: ['Waiting', 'Also waiting'], images: [image, image] }]);
  assert.equal(spawns[0].users().length, 1, 'only the running message was written');
  assert.ok(!chat.live.pieces.some((p) => p.kind === 'user' && p.queued), 'the queued bubbles went');
  spawns[0].say({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  await ended;
  assert.equal(unsent.length, 1, 'nothing more came back once the turn ended');
});

test('a start that fails gives the message and its images back to the box', async () => {
  // Claude Code cannot be found: nothing is spawned.
  const notFound = fakeChat(() => ({ error: 'Claude Code was not found.' }));
  notFound.chat.send('Look', [image]);
  await tick();
  assert.equal(notFound.spawns.length, 0);
  assert.deepEqual(notFound.unsent, [{ texts: ['Look'], images: [image] }]);
  assert.ok(!notFound.chat.live.pieces.some((p) => p.kind === 'user'), 'its bubble went');
  assert.ok(notFound.chat.live.pieces.some((p) => p.kind === 'notice' && /not found/.test(p.text)));

  // Spawned, then an error (ENOENT) before a word from it: the written message never reached it.
  const broken = fakeChat();
  broken.chat.send('', [image, image]);
  await tick();
  assert.equal(broken.spawns[0].users().length, 1);
  broken.spawns[0].emit('error', new Error('spawn ENOENT'));
  assert.deepEqual(broken.unsent, [{ texts: [''], images: [image, image] }]);
  assert.ok(broken.chat.live.pieces.some((p) => p.kind === 'notice' && /Could not start Claude Code: spawn ENOENT/.test(p.text)));
});

test('the live bubble says how many images went, and leaves once the log records the message', () => {
  const events = lines(read('claude-stream', 'image-turn.jsonl'));
  const live = new LiveChat();
  live.addUser('Which colour is on the left of this picture?', false, [image]);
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
