// realData.test.js reads the user's own logs, so nothing from them may reach its output, also when it fails. These
// cases run it over a made-up session, whose title, folder, id and text are looked for in what it prints.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ID = 'aaaaaaaa-0000-4000-8000-000000000797';
const PRIVATE = /private|aaaaaaaa/i;

/** Runs the test over the made-up session. `breakIt` is code that spoils a module in out/ before the test loads it. */
function run(t, args, breakIt = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'real-data-private-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const project = path.join(root, 'projects', 'C--private-folder');
  fs.mkdirSync(project, { recursive: true });
  const common = { sessionId: ID, cwd: 'C:\\private-folder', timestamp: '2026-01-02T03:04:05.000Z' };
  const records = [
    { ...common, type: 'user', uuid: 'u1', parentUuid: null, message: { role: 'user', content: 'private question' } },
    { ...common, type: 'custom-title', customTitle: 'private title' },
  ];
  fs.writeFileSync(path.join(project, `${ID}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const preload = path.join(root, 'break.cjs');
  fs.writeFileSync(preload, `const out = ${JSON.stringify(path.join(__dirname, '..', 'out'))};\n${breakIt}`);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: root };
  // Without this the child reports to this file's runner instead of printing.
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--require', preload, path.join(__dirname, 'realData.test.js'), ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, output: r.stdout + r.stderr };
}

test('without its own command the real-logs test is skipped, and names the command', (t) => {
  const { status, output } = run(t, []);
  assert.equal(status, 0, output);
  assert.match(output, /skipped 1\b/);
  const name = /npm run ([\w:-]+)/.exec(output)?.[1];
  assert.match(require('../package.json').scripts[name], /realData\.test\.js --real-logs$/);
});

test('the real-logs test prints counts only when it passes', (t) => {
  const { status, output } = run(t, ['--real-logs']);
  assert.equal(status, 0, output);
  assert.match(output, /1 sessions in \d+ ms/);
  assert.match(output, /largest session: 1 entries/);
  assert.doesNotMatch(output, PRIVATE);
});

test('the real-logs test prints counts only when a check fails', (t) => {
  const { status, output } = run(
    t,
    ['--real-logs'],
    `const { SessionStore } = require(out + '/sessionStore');
     const load = SessionStore.prototype.load;
     SessionStore.prototype.load = async function () { return (await load.call(this)).map((s) => ({ ...s, id: '' })); };`,
  );
  assert.equal(status, 1, output);
  assert.match(output, /1 of 1 sessions have no title or no id/);
  assert.doesNotMatch(output, PRIVATE);
});

test('the real-logs test leaves out the message of an error, which can quote a log', (t) => {
  const { status, output } = run(
    t,
    ['--real-logs'],
    `const parser = require(out + '/sessionParser');
     parser.parseTranscript = (text) => { throw new SyntaxError('Unexpected token in ' + text); };`,
  );
  assert.equal(status, 1, output);
  assert.match(output, /SyntaxError at realData\.test\.js:\d+/);
  assert.doesNotMatch(output, PRIVATE);
});
