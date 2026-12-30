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

test('work that never answers is given up at its limit, by name', async () => {
  const { within } = await load();
  await assert.rejects(within(50, 'the reset', () => new Promise(() => {})), { message: 'the reset took over 0.05s', late: true });
  assert.equal(await within(5_000, 'the reset', async () => 'done'), 'done');
  // A failure of the work's own is not late: the runner keeps the window then.
  await assert.rejects(within(5_000, 'the reset', () => Promise.reject(new Error('page closed'))), (err) => err.message === 'page closed' && !err.late);
});

test("a failure's report has <sandbox> for the sandbox folder, however its path is written", async () => {
  const { hideSandbox } = await load();
  const home = 'C:\\Users\\Sam Lee';
  const dir = `${home}\\AppData\\Local\\sessionsai-e2e\\sandboxes\\run-aB3xYz`;
  const hide = (text) => hideSandbox(text, dir, home);
  assert.equal(hide(`EPERM: ${dir}\\vault\\DEMO-1.md, then ${dir}`), 'EPERM: <sandbox>\\vault\\DEMO-1.md, then <sandbox>');
  assert.equal(hide(`${dir.replace(/\\/g, '/')}/vault`), '<sandbox>/vault');
  assert.equal(hide(JSON.stringify({ at: `${dir}\\vault` })), '{"at":"<sandbox>\\\\vault"}');
  assert.equal(hide(`${dir[0].toLowerCase()}${dir.slice(1)}\\vault`), '<sandbox>\\vault');
  assert.equal(hide('file:///c%3A/Users/Sam%20Lee/AppData/Local/sessionsai-e2e/sandboxes/run-aB3xYz/a.md'), 'file:///<sandbox>/a.md');
  assert.equal(hide('~\\AppData\\Local\\sessionsai-e2e\\sandboxes\\run-aB3xYz\\work'), '<sandbox>\\work');
  assert.equal(hide('projects/C--Users-Sam-Lee-AppData-Local-sessionsai-e2e-sandboxes-run-aB3xYz-work-demo'), 'projects/<sandbox>-work-demo');
  // Any other path is left: one in the real profile is what a report has to show.
  assert.equal(hide(`${home}\\.claude\\settings.json`), `${home}\\.claude\\settings.json`);
  assert.equal(hideSandbox('/home/sam/.cache/run-1/a', '/home/sam/.cache/run-1', '/home/sam'), '<sandbox>/a');
  assert.deepEqual(hide({ tabs: [dir], picker: null, n: 1 }), { tabs: ['<sandbox>'], picker: null, n: 1 });
});

test('the report hides a sandbox path that ends past where a notification is cut', async () => {
  const { failureReporter } = await load();
  const dir = path.join(os.homedir(), 'sandboxes', 'run-aB3xYz');
  const text = `${'x'.repeat(290)} ${dir}${path.sep}a.md`;
  const evaluate = async (fn) => (String(fn).includes('__e2eToasts') ? [{ at: 5, text }] : {});
  const ctx = { s: { dir }, page: { screenshot: async () => undefined, evaluate, frames: () => [] } };
  const { error, shows } = await failureReporter(ctx, 'a.png')(new Error(`no ${dir}`), { onDisk: async () => ({ file: dir }) });
  assert.equal(error, 'no <sandbox>');
  assert.equal(shows.toasts[0].text, `${'x'.repeat(290)} <sandbox>`);
  assert.equal(shows.onDisk.file, '<sandbox>');
});

test('other start failures are left as they are', async () => {
  const { updateMutexError } = await load();
  assert.equal(updateMutexError(''), null);
  assert.equal(updateMutexError('[error] Extension host terminated unexpectedly\n'), null);
});

// ---------- a failed start leaves no window (SA-799) ----------

const { spawn } = require('node:child_process');

/** A process that runs until it is ended, standing in for a VS Code window. */
const running = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
const ended = (proc) => (proc.exitCode !== null || proc.signalCode !== null ? Promise.resolve() : new Promise((r) => proc.once('exit', r)));
/** What `readyPage` uses of Playwright's app: `close` ends the process, unless `stuck`. */
const fakeApp = (proc, { stuck = false, page = { waitForSelector: async () => undefined } } = {}) => {
  const app = {
    closes: 0,
    process: () => proc,
    firstWindow: async () => {
      if (page instanceof Error) throw page;
      return page;
    },
    close: () => {
      app.closes++;
      if (stuck) return new Promise(() => undefined);
      proc.kill();
      return ended(proc);
    },
  };
  return app;
};

test('a start that fails closes the window it opened, by force when it hangs, and no other', async () => {
  const { readyPage } = await load();
  const s = { userData: path.join(__dirname, 'no-such-user-data') };
  const other = running();
  const mine = [];
  const app = (options) => {
    mine.push(running());
    return fakeApp(mine.at(-1), options);
  };
  try {
    const noHost = { hostReady: async () => Promise.reject(new Error('no extension host')), closeIn: 200 };
    const noWorkbench = { waitForSelector: async () => Promise.reject(new Error('no workbench')) };
    for (const [options, message] of [
      [{}, /no extension host/],
      [{ stuck: true }, /no extension host/],
      [{ page: noWorkbench }, /no workbench/],
      [{ page: new Error('no window') }, /no window/],
    ]) {
      const a = app(options);
      await assert.rejects(readyPage(a, s, noHost), message);
      assert.equal(a.closes, 1);
      await ended(a.process());
    }
    assert.equal(other.exitCode ?? other.signalCode, null, 'another process was ended');

    // A start that works leaves its window open.
    const good = app();
    assert.ok(await readyPage(good, s, { hostReady: async () => undefined }));
    assert.equal(good.closes, 0);
    assert.equal(good.process().exitCode ?? good.process().signalCode, null);
  } finally {
    for (const p of [other, ...mine]) p.kill();
  }
});

test('a window that has ended is not ended again: its process number may be another program by then', async () => {
  const { killApp } = await load();
  const other = running();
  try {
    killApp({ process: () => ({ pid: other.pid, exitCode: 0, signalCode: null, kill: () => other.kill() }) });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(other.exitCode ?? other.signalCode, null);
  } finally {
    other.kill();
  }
});

// ---------- the test copy keeps off the user's real profile (SA-574) ----------

const fs = require('node:fs');
const os = require('node:os');

const CACHE = 'C:\\Users\\sam\\AppData\\Local\\sessionsai-e2e\\vscode';
const HOME = 'C:\\Users\\sam';
const COPY = 'vscode-win32-x64-archive-1.151.1';
const INSTALLED = 'C:\\Users\\sam\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe';
/** Bytes as a jump list has them: a header, one 8-bit path, then UTF-16 text that starts at an odd or even offset. */
const listBytes = (ansi, wide, pad = 0) =>
  Buffer.concat([Buffer.from([2, 0, 0, 0]), Buffer.from(`${ansi}\0`, 'latin1'), Buffer.alloc(pad), Buffer.from(`${wide}\0`, 'utf16le')]);

test('VS Code starts in portable mode on the sandbox, whose user-data is the one the harness fills', async () => {
  const { makeSandbox, vscodeEnv } = await load();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-harness-'));
  const saved = { LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME, VSCODE_PORTABLE: process.env.VSCODE_PORTABLE, VSCODE_PID: process.env.VSCODE_PID };
  Object.assign(process.env, { LOCALAPPDATA: home, HOME: home, VSCODE_PORTABLE: 'C:\\someone-elses', VSCODE_PID: '1' });
  try {
    const s = makeSandbox([]);
    assert.ok(s.dir.startsWith(home), s.dir);
    const env = vscodeEnv(s);
    assert.equal(env.VSCODE_PORTABLE, s.dir);
    assert.equal(env.VSCODE_PID, undefined);
    // VS Code reads its settings from <portable folder>/user-data, over --user-data-dir.
    assert.equal(s.userData, path.join(env.VSCODE_PORTABLE, 'user-data'));
    assert.ok(fs.existsSync(path.join(env.VSCODE_PORTABLE, 'user-data', 'User', 'settings.json')));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a jump list or link handler that names a downloaded VS Code is told from one that names the installed copy', async () => {
  const { testCopiesNamed } = await load();
  const named = (bytes) => testCopiesNamed(bytes, CACHE, HOME);
  const exe = `${CACHE}\\${COPY}\\Code.exe`;
  assert.deepEqual(named(listBytes(exe, '')), [COPY]);
  assert.deepEqual(named(listBytes('', exe, 0)), [COPY]);
  assert.deepEqual(named(listBytes('', exe, 1)), [COPY]);
  assert.deepEqual(named(listBytes('', `%USERPROFILE%\\AppData\\Local\\sessionsai-e2e\\vscode\\${COPY}\\Code.exe`, 1)), [COPY]);
  assert.deepEqual(named(listBytes(exe, exe.replace('1.151.1', '1.123.0').toUpperCase())), ['vscode-win32-x64-archive-1.123.0', COPY]);
  assert.deepEqual(named(`    (Default)    REG_SZ    "${exe}" "--open-url" "--" "%1"\r\n`), [COPY]);
  // The installed copy opening a folder in the cache is not a test copy, and neither is another program there.
  assert.deepEqual(named(listBytes(INSTALLED, `--folder-uri "file:///c%3A/Users/sam/AppData/Local/sessionsai-e2e/vscode"`)), []);
  assert.deepEqual(named(listBytes(INSTALLED, `${CACHE}\\${COPY}\\notes.txt`)), []);
  assert.deepEqual(named(''), []);
});

test('a run fails only when it left the list or the handler naming a copy they did not name before', async () => {
  const { compareLaunchers } = await load();
  const clean = { jumpList: [], linkHandler: [] };
  const old = { jumpList: [COPY], linkHandler: [COPY] };
  assert.deepEqual(compareLaunchers(clean, clean), { error: undefined, note: undefined });

  const left = compareLaunchers(clean, { jumpList: [COPY], linkHandler: [] });
  assert.match(left.error, /taskbar's VS Code list \(vscode-win32-x64-archive-1\.151\.1\)/);
  assert.match(left.error, /Restarting the installed VS Code/);
  assert.match(left.error, /checkout without SA-574's fix/);
  assert.doesNotMatch(left.error, /link handler \(/);
  assert.match(compareLaunchers(clean, { jumpList: [], linkHandler: [COPY] }).error, /vscode: link handler \(/);
  assert.match(compareLaunchers(old, { ...old, jumpList: ['vscode-win32-x64-archive-1.123.0'] }).error, /1\.123\.0/);

  // Left by an earlier run: a note, not a failure.
  const stale = compareLaunchers(old, old);
  assert.equal(stale.error, undefined);
  assert.match(stale.note, /before this run/);
  assert.match(stale.note, /Restarting the installed VS Code/);
  // The installed VS Code was restarted during the run and took both back.
  assert.deepEqual(compareLaunchers(old, clean), { error: undefined, note: undefined });
});

test('a VS Code that kept no shared data in the sandbox fails the run', async () => {
  const { realProfileCheck } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-harness-'));
  try {
    const check = realProfileCheck({ dir });
    assert.match(check().error, /shared-data.*not in portable mode/);
    fs.mkdirSync(path.join(dir, 'shared-data'));
    assert.doesNotMatch(check().error ?? '', /shared-data/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- the test sessions keep out of the user's own ~/.copilot (SA-726) ----------

const TEST_ID = 'e2e0070a-0000-4000-8000-000000000001';
const OWN_ID = '96dcb2d5-1c1e-4b7a-9d53-0a4f5f3f7b10';
const none = { folders: [], cached: [] };

test("VS Code's Copilot folders are in the sandbox, for the versions that read COPILOT_HOME and those that do not", async () => {
  const { makeSandbox, vscodeEnv } = await load();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-harness-'));
  const names = ['LOCALAPPDATA', 'HOME', 'COPILOT_HOME', 'XDG_STATE_HOME', 'Xdg_State_Home'];
  const saved = names.map((k) => [k, process.env[k]]);
  Object.assign(process.env, { LOCALAPPDATA: home, HOME: home, COPILOT_HOME: path.join(home, 'mine'), Xdg_State_Home: path.join(home, 'my-state') });
  try {
    const s = makeSandbox([]);
    const env = vscodeEnv(s);
    for (const name of ['COPILOT_HOME', 'XDG_STATE_HOME']) {
      assert.ok(env[name].startsWith(s.dir + path.sep), `${name}: ${env[name]}`);
      assert.ok(fs.existsSync(env[name]), name);
      // One in another letter case would be the same variable to Windows.
      assert.deepEqual(Object.keys(env).filter((k) => k.toUpperCase() === name), [name]);
    }
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a VS Code older than the extension supports is refused, with a plain message', async () => {
  const { versionRefusal } = await load();
  const [major, minor] = /(\d+)\.(\d+)/.exec(require('../package.json').engines.vscode).slice(1).map(Number);
  for (const v of [`${major}.${minor - 1}.9`, `${major}.${minor - 1}`, `${major - 1}.${minor + 1}.0`]) assert.match(versionRefusal(v), /is older than .* ~\/\.copilot/, v);
  for (const v of [`${major}.${minor}.0`, `${major}.${minor + 1}.0`, `${major + 1}.0.0`, 'stable', 'insiders', '1234567890abcdef1234567890abcdef12345678']) assert.equal(versionRefusal(v), null, v);
});

test("only a test session that is new in the user's own Copilot folder fails the run", async () => {
  const { compareCopilotSessions: compare } = await load();
  const clean = { error: undefined, note: undefined };
  assert.deepEqual(compare(none, none), clean);
  // The user's own Copilot, used during the run.
  assert.deepEqual(compare(none, { folders: [OWN_ID], cached: [OWN_ID] }), clean);

  for (const after of [{ folders: [TEST_ID], cached: [] }, { folders: [], cached: [TEST_ID] }]) {
    const { error } = compare(none, { ...after, folders: [...after.folders, OWN_ID] });
    assert.match(error, new RegExp(`1 test session \\(${TEST_ID}\\)`));
    assert.doesNotMatch(error, new RegExp(OWN_ID));
  }
  // A chat started in the run has a random id, told by the sandbox having it too.
  assert.match(compare(none, { folders: [OWN_ID], cached: [] }, [OWN_ID]).error, new RegExp(OWN_ID));

  // Copilot's own folder beside the sessions, which the sandbox has as well, is no session.
  const locks = '.session-operation-locks';
  assert.deepEqual(compare(none, { folders: [locks], cached: [] }, [locks]), clean);
  assert.deepEqual(compare({ folders: [locks], cached: [] }, { folders: [locks], cached: [] }, [locks]), clean);

  // Left by an earlier run: a note, and the installed VS Code listing what it finds is not this run's doing.
  const stale = { folders: [TEST_ID], cached: [] };
  const seen = compare(stale, { folders: [TEST_ID], cached: [TEST_ID] });
  assert.equal(seen.error, undefined);
  assert.match(seen.note, /1 test session .* earlier run/);
  // Another one beside it still counts.
  assert.match(compare(stale, { folders: [TEST_ID, 'e2e00000-0000-4000-8000-000000000123'], cached: [] }).error, /000000000123/);
});

test("the run's check reads a Copilot folder before and after, and writes nothing there", async () => {
  const { realProfileCheck } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-harness-'));
  const real = path.join(dir, 'real');
  const s = { dir, copilot: path.join(dir, 'copilot'), xdgState: path.join(dir, 'xdg-state') };
  try {
    // A folder that is not there yet is no error, and is not made.
    assert.doesNotMatch(realProfileCheck(s, [real])().error ?? '', /Copilot folder/);
    assert.equal(fs.existsSync(real), false);

    fs.mkdirSync(path.join(real, 'session-state', OWN_ID), { recursive: true });
    const cache = path.join(real, 'vscode.session.metadata.cache.json');
    fs.writeFileSync(cache, '{ half');
    const check = realProfileCheck(s, [real]);
    assert.doesNotMatch(check().error ?? '', /Copilot folder/);
    fs.mkdirSync(path.join(real, 'session-state', TEST_ID));
    fs.writeFileSync(cache, JSON.stringify({ [TEST_ID]: { origin: 'other' } }));
    assert.match(check().error, new RegExp(`1 test session \\(${TEST_ID}\\) came into your own Copilot folder`));
    assert.deepEqual(fs.readdirSync(real).sort(), ['session-state', 'vscode.session.metadata.cache.json']);

    // What VS Code wrote in the sandbox's own state folder is where it belongs, and names the run's sessions.
    const random = '0b1f4c52-7d0e-4c8e-9f43-5f6b7c8d9e0a';
    fs.mkdirSync(path.join(s.xdgState, '.copilot', 'session-state', random), { recursive: true });
    const again = realProfileCheck(s, [real]);
    assert.doesNotMatch(again().error ?? '', /Copilot folder/);
    fs.mkdirSync(path.join(real, 'session-state', random));
    assert.match(again().error, new RegExp(random));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
