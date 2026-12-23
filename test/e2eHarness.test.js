// What the e2e harness says when a pinned VS Code will not open a window (test/e2e/harness.mjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, 'e2e/harness.mjs')).href);

test('the update mutex in VS Code output gets an error that names it and what to do', async () => {
  const { updateMutexError } = await load();
  const held = '2026-12-10 07:40:01.123 [info] checkInnoSetupMutex: vscode-updating is held, waiting up to 30s for setup to finish...\n';
  const gaveUp =
    '[warning] checkInnoSetupMutex: vscode-updating still held after 31058ms, giving up\n' +
    'Error: Code is currently being updated. Please wait for the update to complete before launching.\n';
  for (const text of [held, gaveUp, 'Code is currently being updated. Please wait']) {
    const why = updateMutexError(text);
    assert.ok(why, text);
    assert.match(why, /"vscode-updating" mutex/);
    assert.match(why, /finish its update/);
    assert.match(why, /E2E_VSCODE_VERSION/);
  }
});

test('a failure is reported once, from its first call, even when the window answers nothing', async () => {
  const { failureReporter } = await load();
  const gone = () => Promise.reject(new Error('page closed'));
  const shots = [];
  const ctx = { page: { screenshot: ({ path: p }) => (shots.push(p), gone()), evaluate: gone, frames: () => [] } };
  const failed = failureReporter(ctx, 'a.png');
  const first = await failed(new Error('timed out'), { onDisk: async () => ({ status: 'todo' }), edits: gone });
  assert.equal(first.error, 'timed out');
  assert.deepEqual(first.shows.onDisk, { status: 'todo' });
  assert.equal(first.shows.edits, 'unknown: page closed');
  assert.equal(first.shows.picker, 'unknown: page closed');
  assert.equal(await failed(new Error('the cleanup failed too')), first);
  assert.deepEqual(shots, ['a.png']);
});

test('other start failures are left as they are', async () => {
  const { updateMutexError } = await load();
  assert.equal(updateMutexError(''), null);
  assert.equal(updateMutexError('[error] Extension host terminated unexpectedly\n'), null);
});
