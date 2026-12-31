// Smoke test against the real ~/.claude/projects folder. It reads every log there, so it runs only when asked for, with
// `npm run test:real-logs`, and is skipped in `npm test`. What it prints is counts, times and kinds of error, never
// anything from a log: the output ends up in terminals and in agents' transcripts.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SessionStore, defaultProjectsDir } = require('../out/sessionStore');
const { SubagentLogs } = require('../out/subagentLogs');
const { parseTranscript } = require('../out/sessionParser');
const { readLargestSession } = require('./helpers/largestSession');

const dir = defaultProjectsDir();
const skip = !process.argv.includes('--real-logs')
  ? 'it reads all of your own Claude Code logs; to run it: npm run test:real-logs'
  : !fs.existsSync(dir) && 'this computer has no Claude Code projects folder, so nothing was checked';

/** The error's class and code, such as "Error EACCES": never its message, which can quote a log or name its file. */
const kindOf = (e) => [e?.constructor?.name, /^[A-Z_]+$/.exec(e?.code)?.[0]].filter(Boolean).join(' ') || 'unknown error';

/** Collects what reading or parsing logs threw, as a count of each kind. A log deleted meanwhile is no failure. */
function failures() {
  const kinds = new Map();
  return {
    add: (e) => e?.code !== 'ENOENT' && kinds.set(kindOf(e), (kinds.get(kindOf(e)) ?? 0) + 1),
    count: () => [...kinds.values()].reduce((a, b) => a + b, 0),
    toString: () => [...kinds].map(([kind, n]) => `${n} ${kind}`).join(', ') || 'none',
  };
}

/**
 * The error to fail with instead of `e`. The checks below word their own messages, from counts. Any other error can
 * quote a log or name its file, so only its kind and the lines of ours it came through are kept.
 */
function withoutLogContent(e) {
  let message = e?.message;
  if (e?.code !== 'ERR_ASSERTION') {
    const repo = path.join(__dirname, '..') + path.sep;
    const frames = String(e?.stack).split('\n').filter((l) => /^ +at /.test(l) && l.includes(repo));
    const lines = frames.map((l) => /([\w.-]+\.js:\d+):\d+\)?$/.exec(l)?.[1]).filter(Boolean);
    message = `${kindOf(e)} at ${lines.join(' < ') || 'an unknown line'} (its message is left out: it can quote a log)`;
  }
  const clean = new Error(message);
  clean.stack = `Error: ${message}`;
  return clean;
}

// It took 99 s with other work going on, and over 5 minutes beside the whole suite. The logs only grow.
test('loads real sessions', { skip, timeout: 10 * 60_000 }, async () => {
  try {
    let t = Date.now();
    // The store leaves out a log that throws, so the side bar shows the others. Here that is a failure.
    const failed = failures();
    const failedSubagents = failures();
    const sessions = await new SessionStore(dir, {}, new SubagentLogs(undefined, failedSubagents.add), failed.add).load();
    console.log(`${sessions.length} sessions in ${Date.now() - t} ms`);
    assert.equal(failed.count() + failedSubagents.count(), 0, `logs that threw: sessions: ${failed}; subagents: ${failedSubagents}`);
    assert.ok(sessions.length > 0, 'found no session');
    const unnamed = sessions.filter((s) => !s.title || !s.id).length;
    assert.equal(unnamed, 0, `${unnamed} of ${sessions.length} sessions have no title or no id`);
    const unsorted = sessions.filter((s, i) => i > 0 && (sessions[i - 1].lastTime ?? 0) < (s.lastTime ?? 0)).length;
    assert.equal(unsorted, 0, `${unsorted} of ${sessions.length} sessions are newer than the one before them`);
    const text = readLargestSession(sessions);
    if (text === undefined) {
      console.log('every session was deleted while the test ran; no transcript to parse');
      return;
    }
    t = Date.now();
    const { length } = parseTranscript(text);
    console.log(`transcript of the largest session: ${length} entries in ${Date.now() - t} ms`);
    assert.ok(length > 0, 'the largest session has no transcript entries');
  } catch (e) {
    throw withoutLogContent(e);
  }
});
