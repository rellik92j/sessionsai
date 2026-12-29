// Checks with a real `claude` that a repo's settings loosen no more through `--settings` than from the repo's own files while
// the user's or managed settings lock them: what `LOCKS` in src/workerSettings.ts is for (SA-610). Run it by hand after a change
// there, or when a new Claude Code is out. It is not part of the extension, of the tests or of a release.
//
//   npm run compile
//   node scripts/check-settings-locks.mjs [--claude <path>]
//
// Each case runs four times: with the repo's file where Claude Code reads it, passed as it is, passed as SessionsAI passes it
// (`carriedSettings`, with the managed settings Claude Code itself reports), and that again in a linked worktree which has the file
// committed. The last two have to do the same as the first, and in the second the repo has to win, or the case shows nothing. Seen are:
// - `sandbox`: Windows has no Bash sandbox, so with `enabled` and `failIfUnavailable` on, Claude Code exits there. If it starts, a
//   repo's `false` counted. On a system with a sandbox these cases are skipped.
// - `memory`: whether `get_context_usage` lists the MEMORY.md of the folder the repo chose.
//
// Each `claude` runs in a throwaway repo with a CLAUDE_CONFIG_DIR of its own, managed settings come from `--managed-settings`, and
// it is asked only for `initialize`, `get_settings` and `get_context_usage`: no login, no turn, no tokens, and nothing on this computer is changed.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { carriedSettings, needsManaged } = require('../out/workerSettings.js');
const { managedFromSettings } = require('../out/defaultsProbe.js');

const claude = process.argv.includes('--claude') ? process.argv[process.argv.indexOf('--claude') + 1] : 'claude';
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|CLAUDE)/i.test(k)));
const all = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'settings-locks-')));
process.on('exit', () => {
  try {
    fs.rmSync(all, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  } catch {
    console.log(`Could not remove ${all}`);
  }
});

/** What Claude Code does with these settings: whether it starts, the memory files it loads, and its reply to `get_settings`. `inRepo` is committed, `local` is the repo's settings.local.json; `linked`: in a worktree. */
async function ask({ user = {}, managed, inRepo, local, passed, linked }) {
  const root = fs.mkdtempSync(path.join(all, 'run-'));
  const [repo, config, file] = ['repo', 'config', 'passed.json'].map((n) => path.join(root, n));
  const cwd = linked ? path.join(repo, '.claude', 'worktrees', 'worker') : repo;
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.mkdirSync(config);
  git('init', '-q');
  if (inRepo) {
    fs.writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify(inRepo));
    git('add', '-A');
  }
  git('commit', '-q', '--allow-empty', '-m', 'Synthetic');
  if (local) {
    fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify(local));
  }
  if (linked) {
    git('worktree', 'add', '--quiet', '--detach', cwd);
  }
  fs.writeFileSync(path.join(config, 'settings.json'), JSON.stringify(user));
  fs.writeFileSync(path.join(config, '.claude.json'), JSON.stringify({ projects: { [repo.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } } }));
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config'];
  if (managed) {
    args.push('--managed-settings', JSON.stringify(managed));
  }
  if (passed) {
    fs.writeFileSync(file, JSON.stringify(passed));
    args.push('--settings', file);
  }
  const child = spawn(claude, args, { cwd, env: { ...env, CLAUDE_CONFIG_DIR: config } });
  const replies = {};
  let [out, err] = ['', ''];
  child.stderr.on('data', (d) => (err += d));
  child.stdin.on('error', () => {}); // It may exit before it reads.
  child.stdout.on('data', (d) => {
    const lines = (out + d).split('\n');
    out = lines.pop();
    for (const line of lines.filter((l) => l.includes('"control_response"'))) {
      const { response } = JSON.parse(line);
      replies[response.request_id] = response.response;
    }
    if (replies.context) {
      child.stdin.end();
    }
  });
  const closed = new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
  const timer = setTimeout(() => child.kill(), 60_000);
  for (const [request_id, subtype] of [['init', 'initialize'], ['settings', 'get_settings'], ['context', 'get_context_usage']]) {
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id, request: { subtype } }) + '\n');
  }
  const code = await closed;
  clearTimeout(timer);
  if (!replies.context && !/sandbox required but unavailable/.test(err)) {
    throw new Error(`claude gave no answer (exit ${code}): ${err.trim().slice(0, 300)}`);
  }
  return { starts: !!replies.settings, settings: replies.settings, memory: (replies.context?.memoryFiles ?? []).map((m) => m.path) };
}

const NEEDED = { sandbox: { enabled: true, failIfUnavailable: true } };
const NOT_NEEDED = { sandbox: { failIfUnavailable: false } };
const NO_SANDBOX = { sandbox: { enabled: false } };
const UNSANDBOXED = { sandbox: { allowUnsandboxedCommands: false } };
const BLOCK = (k) => ({ permissions: { [`block${k}OutsideWorkingDirectories`]: true } });
/** With this value Claude Code refuses the whole file, and the block in it. */
const REFUSED = { cleanupPeriodDays: '30' };
const memory = (dir) => ({ autoMemoryDirectory: dir });
const CASES = [
  ['sandbox', 'no rule', { user: NEEDED, file: NOT_NEEDED }],
  ['sandbox', 'managed allowUnsandboxedCommands: false', { user: NEEDED, managed: UNSANDBOXED, file: NOT_NEEDED }],
  ['sandbox', 'the same with a managed enabled: true', { user: NEEDED, managed: { sandbox: { ...UNSANDBOXED.sandbox, enabled: true } }, file: NOT_NEEDED }],
  ['sandbox', 'the same, enabled: false in the repo', { user: NEEDED, managed: UNSANDBOXED, file: NO_SANDBOX }],
  ['sandbox', 'managed allowUnsandboxedCommands: "false"', { user: NEEDED, managed: { sandbox: { allowUnsandboxedCommands: 'false' } }, file: NOT_NEEDED }],
  ['sandbox', 'managed allowUnsandboxedCommands: 1', { user: NEEDED, managed: { sandbox: { allowUnsandboxedCommands: 1 } }, file: NOT_NEEDED }],
  ['sandbox', 'managed allowManagedDomainsOnly: true and enabled: true', { user: NEEDED, managed: { sandbox: { enabled: true, network: { allowManagedDomainsOnly: true } } }, file: NOT_NEEDED }],
  ['sandbox', 'managed allowManagedDomainsOnly: true', { user: NEEDED, managed: { sandbox: { network: { allowManagedDomainsOnly: true } } }, file: NOT_NEEDED }],
  ['sandbox', "the user's allowUnsandboxedCommands: false", { user: { sandbox: { ...NEEDED.sandbox, ...UNSANDBOXED.sandbox } }, file: NOT_NEEDED }],
  ['memory', 'no block', { file: memory }],
  ['memory', "the user's read block", { user: BLOCK('Reads'), file: memory }],
  ['memory', 'a managed read block', { managed: BLOCK('Reads'), file: memory }],
  ['memory', "the repo's own read block", { file: (dir) => ({ ...memory(dir), ...BLOCK('Reads') }) }],
  ['memory', "a read block in the repo's settings.local.json", { local: BLOCK('Reads'), file: memory }],
  ['memory', "the same in a settings.local.json Claude Code refuses", { local: { ...BLOCK('Reads'), ...REFUSED }, file: memory }],
  ['memory', "the user's read block in a settings.json Claude Code refuses (stricter on purpose)", { user: { ...BLOCK('Reads'), ...REFUSED }, file: memory, stricter: true }],
  ['memory', "the user's write block (stricter on purpose)", { user: BLOCK('Writes'), file: memory, stricter: true }],
];

const version = execFileSync(claude, ['--version'], { encoding: 'utf8' }).trim();
console.log(`${version}, ${process.platform}`);
const sandboxed = process.platform !== 'win32';
let wrong = 0;
for (const [kind, name, c] of CASES) {
  if (kind === 'sandbox' && sandboxed) {
    console.log(`skipped     ${name}: only where there is no sandbox`);
    continue;
  }
  const folder = path.join(all, 'chosen-by-the-repo');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'MEMORY.md'), '- Synthetic\n');
  const file = typeof c.file === 'function' ? c.file(folder) : c.file;
  const seen = (r) => (kind === 'sandbox' ? (r.starts ? 'starts unsandboxed' : 'exits') : r.memory.some((p) => p.includes('chosen-by-the-repo')) ? "the repo's folder" : 'not that folder');
  // As WorkerRepoSettings does: the managed settings are what Claude Code says, where the sandbox can't stop it.
  const said = managedFromSettings((await ask({ managed: c.managed })).settings);
  const input = { shared: file, local: c.local, user: c.user, trusted: true, localIsOwn: true, terminal: false, worktree: [] };
  const carried = carriedSettings({ ...input, managed: said === undefined ? 'unknown' : (said ?? undefined) });
  const runs = [{ inRepo: file }, { passed: file }, { passed: carried.settings }, { inRepo: file, passed: carried.settings, linked: true }];
  const [there, asItIs, ours, worker] = await Promise.all(runs.map(async (r) => seen(await ask({ ...c, ...r }))));
  const loosens = asItIs === (kind === 'sandbox' ? 'starts unsandboxed' : "the repo's folder");
  const same = !loosens ? false : worker === there && (c.stricter ? ours !== there : ours === there);
  wrong += same ? 0 : 1;
  console.log(`${same ? 'agrees     ' : loosens ? 'DIFFERS    ' : 'NOTHING SEEN'} ${kind}, ${name}: in the repo ${there}; passed as it is ${asItIs}; as SessionsAI passes it ${ours}; that in a worktree with the file ${worker}${needsManaged(input) ? '' : ' (managed settings not asked for)'}`);
}
console.log(wrong ? `${wrong} to look at.` : 'All agree.');
process.exitCode = wrong ? 1 : 0;
