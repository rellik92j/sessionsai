// What a tab keeps of its waiting question cards (SA-488), read back from saved state (media/askState.js, loaded by the
// page as is).
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { readAskState } = require('../media/askState.js');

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

test('transcript.js reads its saved cards only through it', () => {
  const js = readFileSync(path.join(__dirname, '..', 'media', 'transcript.js'), 'utf8');
  assert.match(js, /window\.SessionsAskState\.readAskState\(saved\.asks\)/);
  assert.doesNotMatch(js, /saved\.asks\??\.(cards|inputs)/);
});
