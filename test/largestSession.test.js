// realData.test.js reads logs other processes can delete. These cases delete them on purpose, in a temporary folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readLargestSession } = require('./helpers/largestSession');

function makeSessions(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'largest-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return ['small', 'the middle one', 'the largest one of all'].map((text, i) => {
    const filePath = path.join(dir, `${i}.jsonl`);
    fs.writeFileSync(filePath, text);
    return { filePath };
  });
}

test('the largest session is the one read', (t) => {
  assert.equal(readLargestSession(makeSessions(t)), 'the largest one of all');
});

test('a session deleted after it was listed is passed over', (t) => {
  const sessions = makeSessions(t);
  fs.rmSync(sessions[2].filePath);
  assert.equal(readLargestSession(sessions), 'the middle one');
});

test('a session deleted between being measured and being read is passed over', (t) => {
  const sessions = makeSessions(t);
  const deletesFirst = {
    statSync: fs.statSync,
    readFileSync: (file, encoding) => {
      if (file === sessions[2].filePath) {
        fs.rmSync(file);
      }
      return fs.readFileSync(file, encoding);
    },
  };
  assert.equal(readLargestSession(sessions, deletesFirst), 'the middle one');
});

test('nothing is returned when every session is gone', (t) => {
  const sessions = makeSessions(t);
  sessions.forEach((s) => fs.rmSync(s.filePath));
  assert.equal(readLargestSession(sessions), undefined);
});

test('an error other than a missing file is not hidden', (t) => {
  const denied = {
    statSync: () => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    },
  };
  assert.throws(() => readLargestSession(makeSessions(t), denied), { code: 'EACCES' });
});
