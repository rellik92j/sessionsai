// The end of a session's log, read at once (src/logTail.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readLogTail, LOG_TAIL_BYTES } = require('../out/logTail');

test('the end of a log is read in whole lines, and only when it goes back far enough', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessions-log-tail-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    const start = Date.parse('2026-12-01T10:00:00Z');
    const line = (i, more = {}) => JSON.stringify({ i, text: 'é'.repeat(40), ...more, timestamp: new Date(start + i * 1000).toISOString() }) + '\n';
    const lines = Array.from({ length: 10 }, (_, i) => line(i));
    fs.writeFileSync(file, lines.join(''));
    const size = Buffer.byteLength(lines[0]);
    // The whole log, however late it starts: a new session's first message is its first record.
    assert.equal(readLogTail(file, start - 60_000), lines.join(''));
    // A part of it, cut inside a line and inside a character: from the next line on.
    for (let cut = 0; cut < size; cut++) {
      const text = readLogTail(file, start + 8000, 3 * size + cut);
      assert.equal(text, lines.slice(cut ? 7 : 8).join(''), `cut ${cut}`);
    }
    assert.equal(readLogTail(file, start + 6000, 3 * size + 5), undefined, 'the part starts after the time asked for');
    // Records with no time, and a line still being written, do not tell when the part starts.
    fs.writeFileSync(file, line(0) + '{"type":"summary"}\n' + line(1) + '{"torn');
    const tail = Buffer.byteLength('{"type":"summary"}\n' + line(1) + '{"torn') + 1;
    assert.equal(readLogTail(file, start + 1000, tail), '{"type":"summary"}\n' + line(1) + '{"torn');
    assert.equal(readLogTail(file, start + 999, tail), undefined);
    // Nothing whole in the part, no time in it, no file, an empty one.
    fs.writeFileSync(file, line(0, { text: 'x'.repeat(500) }));
    assert.equal(readLogTail(file, start + 9000, 100), undefined);
    assert.equal(readLogTail(path.join(dir, 'none.jsonl'), start), undefined);
    fs.writeFileSync(file, '');
    assert.equal(readLogTail(file, start), '');
    assert.ok(LOG_TAIL_BYTES >= 1024 * 1024);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
