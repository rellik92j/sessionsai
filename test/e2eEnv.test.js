// The e2e stand-in variables and the events file the extension writes to in end-to-end tests (src/e2eEnv.ts).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { e2eRecord, honourE2eEnv } = require('../out/e2eEnv');

test('e2eRecord appends a line to the events file only outside production mode (SA-274)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-record-'));
  const file = path.join(dir, 'events.jsonl');
  const env = { SESSIONSAI_E2E_EVENTS: file };
  try {
    e2eRecord({ event: 'focus-on-load', refocused: true }, env);
    assert.equal(fs.existsSync(file), false, 'production mode: nothing is written');
    honourE2eEnv(true);
    e2eRecord({ event: 'focus-on-load', refocused: true }, env);
    e2eRecord({ event: 'focus-on-load', refocused: false }, env);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map(({ event, refocused }) => ({ event, refocused })),
      [
        { event: 'focus-on-load', refocused: true },
        { event: 'focus-on-load', refocused: false },
      ],
    );
    assert.ok(lines.every((l) => typeof l.t === 'number'), 'each line has its time');
    // No variable: nothing, and a file that cannot be written is no error.
    e2eRecord({ event: 'x' }, {});
    assert.doesNotThrow(() => e2eRecord({ event: 'x' }, { SESSIONSAI_E2E_EVENTS: path.join(dir, 'missing', 'events.jsonl') }));
  } finally {
    honourE2eEnv(false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
