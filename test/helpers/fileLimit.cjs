'use strict';
// Loaded into every test file's process by the `test` and `coverage` scripts (`--require`). A file whose tests have all
// ended can still never exit, when one of them left something running (SA-492: a folder watcher). Node's runner has no
// limit for that, and it prints nothing of a file until the file ends, so CI hung with no word of which one. After
// LIMIT_MS this says which file it is and what keeps it open, and ends it: the file fails and the rest is reported.
// A single test that hangs is stopped by `--test-timeout`, which names it. Neither can interrupt a synchronous call.

const path = require('node:path');

const LIMIT_MS = Number(process.env.SESSIONSAI_TEST_FILE_LIMIT_MS) || 6 * 60_000;

// The runner's own process is not a test file; it has no NODE_TEST_CONTEXT.
if (process.env.NODE_TEST_CONTEXT && /\.test\.js$/.test(process.argv[1] ?? '')) {
  setTimeout(() => {
    const open = new Map();
    for (const r of process.getActiveResourcesInfo()) {
      open.set(r, (open.get(r) ?? 0) + 1);
    }
    const list = [...open].map(([name, n]) => `${name} x${n}`).join(', ');
    process.stderr.write(`${path.basename(process.argv[1])} was still running after ${LIMIT_MS / 1000} s, so it was stopped. Still open: ${list} (PipeWrap x2 is its own output).\n`, () => process.exit(1));
  }, LIMIT_MS).unref();
}
