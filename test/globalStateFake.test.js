'use strict';
// The fake globalState (test/helpers/globalState.js) keeps two values written after each other as VS Code's does.
const test = require('node:test');
const assert = require('node:assert/strict');
const { sharedGlobalState, wait } = require('./helpers/globalState');

/** Writes `a`, waits, writes `b`; whether `b` was ever gone afterwards, and whether it is there in the end. */
async function twoWrites(delay, whenGone) {
  // Slower than the real one, so a busy computer doesn't change the order.
  const shared = sharedGlobalState({ echoMs: 40, flushMs: 250, storeMs: 250 });
  const w = shared.window();
  void w.update('a', 1);
  await wait(delay);
  await w.update('b', 1);
  let gone = false;
  const poll = setInterval(() => {
    if (!gone && w.get('b') !== 1) {
      gone = true;
      void whenGone?.(w);
    }
  }, 3);
  await shared.settled();
  clearInterval(poll);
  return { gone, kept: w.get('b') === 1, stored: shared.stored.b === 1 };
}

test('what is kept of two values depends on the time between their writes', async () => {
  const [close, apart, late, third] = await Promise.all([twoWrites(10), twoWrites(130), twoWrites(375), twoWrites(375, (w) => w.update('c', 1))]);
  assert.deepEqual(close, { gone: true, kept: false, stored: false }, 'right after the first');
  assert.deepEqual(apart, { gone: false, kept: true, stored: true }, 'before the first is stored');
  assert.deepEqual(late, { gone: true, kept: true, stored: true }, 'while the first is being stored');
  assert.deepEqual(third, { gone: true, kept: false, stored: false }, 'a third write while it is gone');
});

test("a window's write replaces what another window wrote just before", async () => {
  const shared = sharedGlobalState();
  const [one, two] = [shared.window(), shared.window()];
  await one.update('a', 1);
  await two.update('b', 1);
  await shared.settled();
  assert.deepEqual(Object.keys(shared.stored).length, 1);
  assert.deepEqual(one.value, two.value);
});
