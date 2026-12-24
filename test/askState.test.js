// What a tab keeps of its waiting question cards (SA-488), read back from saved state (media/askState.js, loaded by the
// page as is).
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { HANDOVER_MS, isHandover, isOwnNote, readAskState, readDenyNote } = require('../media/askState.js');

test('what the page saved comes back whole', () => {
  const { cards, inputs } = readAskState({
    cards: { r1: { at: 2, skipped: [0, 1] }, r2: { at: 0, skipped: [] } },
    inputs: [['r1|2|0', true], ['r1|2|other', false], ['r1|2|text', 'Plums']],
  });
  assert.deepEqual([...cards], [['r1', { at: 2, skipped: new Set([0, 1]) }], ['r2', { at: 0, skipped: new Set() }]]);
  assert.deepEqual([...inputs], [['r1|2|0', true], ['r1|2|other', false], ['r1|2|text', 'Plums']]);
});

test('state of the wrong shape is left out and never throws', () => {
  for (const odd of [undefined, null, 'text', 7, true, [], {}, { cards: null, inputs: null }, { cards: 'ab', inputs: 'ab' }, { cards: [1], inputs: {} }, { cards: 3, inputs: 3 }]) {
    const { cards, inputs } = readAskState(odd);
    assert.equal(cards.size, 0, JSON.stringify(odd));
    assert.equal(inputs.size, 0, JSON.stringify(odd));
  }
});

test('one odd card or input does not take the good ones with it', () => {
  const { cards, inputs } = readAskState({
    cards: { r1: null, r2: 'x', r3: { skipped: 5 }, r4: { at: '1', skipped: { 0: 1 } }, r5: { at: -1, skipped: [0, '1', null, 1.5] }, r6: { at: NaN }, r7: { at: 1, skipped: [2] } },
    inputs: [null, 'r|0|0', [], [3, true], ['r|0|0', 'yes'], ['r|0|text', true], ['r|0|1', null], ['r|0|1', true], ['r|0|text', 'Pears']],
  });
  const at = (r) => cards.get(r) && { at: cards.get(r).at, skipped: [...cards.get(r).skipped] };
  assert.equal(at('r1'), undefined);
  assert.equal(at('r2'), undefined);
  for (const r of ['r3', 'r4', 'r6']) assert.deepEqual(at(r), { at: 0, skipped: [] }, r);
  assert.deepEqual(at('r5'), { at: 0, skipped: [0] });
  assert.deepEqual(at('r7'), { at: 1, skipped: [2] });
  assert.deepEqual([...inputs], [['r|0|1', true], ['r|0|text', 'Pears']]);
});

test('a note is only for the session that left it, under either of its names, and only for a moment (SA-551)', () => {
  const now = 1_000_000;
  const note = { sessions: ['claude:a', 'claude:new-1'], at: now - 50 };
  assert.ok(isHandover(note, ['claude:a'], now));
  assert.ok(isHandover({ ...note, sessions: ['claude:new-1'] }, ['claude:a', 'claude:new-1'], now), "a new session's first page, then the page under its log's key");
  assert.ok(!isHandover(note, ['claude:b'], now), 'another session');
  assert.ok(!isHandover(note, [], now), 'a page with no session');
  assert.ok(isHandover({ ...note, at: now - HANDOVER_MS }, ['claude:a'], now));
  for (const at of [now - HANDOVER_MS - 1, now + 1, undefined, NaN, String(now)]) assert.ok(!isHandover({ ...note, at }, ['claude:a'], now), `at ${at}`);
  for (const odd of [undefined, null, 'text', 7, [], {}, { at: now }, { sessions: 'claude:a', at: now }, { sessions: [null], at: now }]) {
    assert.ok(!isOwnNote(odd, ['claude:a']), JSON.stringify(odd));
    assert.ok(!isHandover(odd, ['claude:a'], now), JSON.stringify(odd));
  }
});

test('an open deny note comes back for its own session, and only whole (SA-550)', () => {
  const note = { sessions: ['claude:a'], request: 'r1', value: 'Not now.' };
  assert.deepEqual(readDenyNote(note, ['claude:a']), { request: 'r1', value: 'Not now.' });
  assert.deepEqual(readDenyNote({ ...note, value: '' }, ['claude:a']), { request: 'r1', value: '' });
  for (const odd of [undefined, null, 'text', [], {}, { ...note, request: 1 }, { ...note, value: null }, { ...note, sessions: undefined }]) assert.equal(readDenyNote(odd, ['claude:a']), undefined, JSON.stringify(odd));
  assert.equal(readDenyNote(note, ['claude:b']), undefined, 'another session');
});

test('transcript.js reads its saved cards only through it', () => {
  const js = readFileSync(path.join(__dirname, '..', 'media', 'transcript.js'), 'utf8');
  assert.match(js, /window\.SessionsAskState\.readAskState\(saved\.asks\)/);
  assert.doesNotMatch(js, /saved\.asks\??\.(cards|inputs)/);
});
