// A child's output as a pipe may hand it over: Buffers cut inside a character (src/childOutput.ts).
const assert = require('node:assert/strict');

/** Whether `bytes` cut at `at` are cut inside a UTF-8 character. */
const insideCharacter = (bytes, at) => at > 0 && at < bytes.length && (bytes[at] & 0xc0) === 0x80;

/** `text` as two Buffers, cut inside the first `character` in it. */
function cutInside(text, character) {
  const before = text.indexOf(character);
  assert.ok(before >= 0, `no ${character} in the text`);
  const bytes = Buffer.from(text);
  const at = Buffer.byteLength(text.slice(0, before)) + 1;
  assert.ok(insideCharacter(bytes, at), `the cut is inside ${character}`);
  return [bytes.subarray(0, at), bytes.subarray(at)];
}

/** `text` as two Buffers, cut inside the character nearest the middle that has more than one byte, else in the middle. */
function halves(text) {
  const bytes = Buffer.from(text);
  const middle = Math.floor(bytes.length / 2);
  let at = middle;
  for (let d = 0; d <= bytes.length; d++) {
    const found = [middle - d, middle + d].find((i) => insideCharacter(bytes, i));
    if (found !== undefined) {
      at = found;
      break;
    }
  }
  return [bytes.subarray(0, at), bytes.subarray(at)];
}

/** Prints `text` on `stream`, a fake's stdout or stderr, cut inside the first `character` in it. */
const emitCut = (stream, text, character) => cutInside(text, character).forEach((chunk) => stream.emit('data', chunk));

module.exports = { insideCharacter, cutInside, halves, emitCut };
