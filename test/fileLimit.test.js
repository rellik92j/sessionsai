// The time limit per test file (test/helpers/fileLimit.cjs), run the way the `test` script runs it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const LIMIT = path.join(__dirname, 'helpers', 'fileLimit.cjs');

test('a test file that never exits is stopped at its limit, named with what keeps it open, and counted as a failure (SA-494)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-file-limit-'));
  try {
    const file = path.join(dir, 'neverExits.test.js');
    // Its one test passes: only the timer left running keeps the process alive. It ends after 30 s, so that if the limit
    // ever stops working this test fails and no process is left behind.
    fs.writeFileSync(file, "require('node:test')('passes', () => {});\nsetTimeout(() => {}, 30_000);\n");
    const env = { ...process.env, SESSIONSAI_TEST_FILE_LIMIT_MS: '2000' };
    // With this set, as it is in here, Node takes the new runner for a test file of this run and runs nothing.
    delete env.NODE_TEST_CONTEXT;
    // `npm run coverage` measures src/, not a throwaway file.
    delete env.NODE_V8_COVERAGE;
    const run = spawnSync(process.execPath, ['--require', LIMIT, '--test', '--test-reporter=tap', file], { env, encoding: 'utf8', timeout: 60_000 });
    const out = `${run.stdout}\n${run.stderr}`;
    assert.equal(run.error, undefined, `the run did not end by itself:\n${out}`);
    assert.equal(run.status, 1, out);
    assert.match(out, /neverExits\.test\.js was still running after 2 s, so it was stopped\. Still open: .*Timeout x1/);
    assert.match(out, /^# fail 1$/m);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
