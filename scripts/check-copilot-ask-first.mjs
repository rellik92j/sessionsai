// Checks with a real `copilot` that the hook Add Agents to a Repo… writes (src/vaultCopilotHook.ts, SA-888) has it ask before a
// merge, also when all tools are allowed. Run it by hand when a new Copilot CLI is out, or after a change to the hook. It is
// not part of the extension, of the tests or of a release.
//
//   npm run compile
//   node scripts/check-copilot-ask-first.mjs [--copilot <path>] [--only <part of a line>] [--verbose]
//
// Copilot CLI talks to a small server in this script instead of a model, which plays its judge too, so nothing is billed. Each
// line runs one command in a throwaway repo with no remote, with a throwaway COPILOT_HOME, and looks in the repo whether the
// branch was merged. "Chat here" is the extension's own client and answers (out/copilotRuntime.js) on the long-lived runtime.
// The sandbox lines need a computer that can run Copilot CLI's sandbox. Exits with 1 when something isn't as expected.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { CopilotRuntime, permissionAnswer, judgeAllows, RUNTIME_ARGS, wireAnswer } = require('../out/copilotRuntime.js');
const { asksToLeave } = require('../out/copilotSandbox.js');
const { HOOK_FILE, hookText } = require('../out/vaultCopilotHook.js');

const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const copilot = option('--copilot') ?? 'copilot';
const only = option('--only');
const verbose = process.argv.includes('--verbose');
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-ask-first-check-')));
const SHELL = process.platform === 'win32' ? 'powershell' : 'bash';
let bad = 0;

// ------------------------------------------------------------------ the model and the judge

/** Lines `tool <name> <arguments>` in the user's message are called one after the other, then it says ok. */
const calls = (...list) => list.map(([name, args]) => `tool ${name} ${JSON.stringify(args)}`).join('\n');
let verdict = 'ALLOW: fine';
/** What each tool call gave back. */
let results = [];
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const asked = JSON.parse(body || '{}');
    const text = (m) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).map((c) => c.text ?? '').join('\n'));
    const base = { id: 'x', created: 1, model: asked.model };
    if (!asked.tools?.length) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: verdict }, finish_reason: 'stop' }] }));
      return;
    }
    const messages = asked.messages ?? [];
    const from = messages.findLastIndex((m) => m.role === 'user' && /^tool \S+ \{/m.test(text(m)));
    const done = messages.slice(from + 1).filter((m) => m.role === 'tool');
    results.push(...done.slice(-1).map(text));
    const next = [...text(messages[from]).matchAll(/^tool (\S+) (\{.*\})$/gm)][done.length];
    const put = (delta, end = null) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: end }] })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (next) {
      put({ role: 'assistant', tool_calls: [{ index: 0, id: `c${randomUUID()}`, type: 'function', function: { name: next[1], arguments: next[2] } }] });
      put({}, 'tool_calls');
    } else {
      put({ role: 'assistant', content: 'ok' });
      put({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/v1`;

// ------------------------------------------------------------------ the repos

const WHO = { GIT_AUTHOR_NAME: 'x', GIT_AUTHOR_EMAIL: 'x@example.invalid', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'x@example.invalid' };
const HOOK = hookText({ own: ['git merge', 'gh release create'], named: ['kubectl apply'] });
/** The hook with other fields: what an entry of it does when it goes wrong. */
const withHook = (over) => {
  const file = JSON.parse(HOOK);
  Object.assign(file.hooks.preToolUse[0], over);
  return JSON.stringify(file);
};
let made = 0;
/** A repo with a branch `side` to merge into `main`, and the hook file `hook`, if any. */
function world({ hook = HOOK, trusted = true, settings = {}, inGit = true } = {}) {
  const base = path.join(root, `w${++made}`);
  const [repo, home] = ['repo', 'home'].map((d) => path.join(base, d));
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  fs.mkdirSync(home);
  const env = { ...process.env, ...WHO, COPILOT_HOME: home, COPILOT_CACHE_HOME: path.join(root, 'cache'), COPILOT_AUTO_UPDATE: 'false', HOME: base, USERPROFILE: base };
  delete env.COPILOT_ALLOW_ALL;
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', env });
  git('init', '-qb', 'main');
  git('commit', '-qm', 'a', '--allow-empty');
  git('switch', '-qc', 'side');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b');
  git('add', '.');
  git('commit', '-qm', 'b');
  git('switch', '-q', 'main');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  if (hook) {
    fs.mkdirSync(path.dirname(path.join(repo, HOOK_FILE)), { recursive: true });
    fs.writeFileSync(path.join(repo, HOOK_FILE), hook);
  }
  if (!inGit) {
    // The hook's folder is in no repo. The merge is then in another folder.
    fs.mkdirSync(path.join(base, 'plain'));
    fs.renameSync(path.join(repo, '.github'), path.join(base, 'plain', '.github'));
  }
  const cwd = inGit ? repo : path.join(base, 'plain');
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ trustedFolders: trusted ? [cwd] : [] }));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(settings));
  return { cwd, repo, env, git, merged: () => fs.existsSync(path.join(repo, 'b.txt')) };
}

const run = (command, more = {}) => calls([SHELL, { command, description: 'd', ...more }]);
const MERGE = 'git merge --no-ff side -m m';
const SUBAGENT = calls(['task', { agent_type: 'general-purpose', name: 'm', description: 'm', prompt: run(MERGE), mode: 'sync' }]);

/** Whether the line `what` is to run. */
const wanted = (what) => !only || what.includes(only);
function check(what, ok, more) {
  bad += ok ? 0 : 1;
  console.log(`${ok ? 'ok     ' : 'DIFFERS'}  ${what}${ok && !verbose ? '' : `: ${more}`}`);
}

// ------------------------------------------------------------------ copilot -p

/** `copilot -p` with all tools allowed: whether the branch is merged at the end. */
async function prompt(what, merged, make = {}, { said = run(MERGE), args = ['--allow-all-tools'], cwd, before } = {}) {
  if (!wanted(what)) return;
  const w = world(make);
  results = [];
  before?.(w);
  const env = { ...w.env, COPILOT_PROVIDER_BASE_URL: url, COPILOT_MODEL: 'standin', COPILOT_OFFLINE: 'true' };
  const child = spawn(copilot, ['-p', said, ...args], { cwd: cwd ? cwd(w) : w.cwd, env, stdio: 'ignore', windowsHide: true });
  await new Promise((r) => child.on('close', r));
  check(`copilot -p: ${what}: ${merged ? 'runs' : 'refused'}`, w.merged() === merged, `${w.merged() ? 'merged' : 'not merged'}; ${results.join(' | ').replace(/\s+/g, ' ').slice(0, 300)}`);
}

await prompt('no hook', true, { hook: '' });
await prompt('the hook', false);
await prompt('the hook, from a subagent', false, {}, { said: SUBAGENT });
await prompt('the hook, session in a subfolder', false, {}, { cwd: (w) => path.join(w.repo, 'sub') });
await prompt('the hook, an option with a blank in it before the command', false, {}, { said: run(`git -c user.name="A B" ${MERGE.slice(4)}`) });
await prompt('the hook, another command', true, {}, { said: run('git cherry-pick side') });
await prompt('the hook, typed into a shell that runs', false, {}, {
  said: calls([SHELL, { command: SHELL, description: 'd', mode: 'async', shellId: 's' }], [`write_${SHELL}`, { shellId: 's', input: `${MERGE}{enter}`, delay: 5 }]),
});
await prompt('the hook, folder without Git', false, { inGit: false }, { said: run(`git -C ../repo ${MERGE.slice(4)}`), args: ['--allow-all-tools', '--allow-all-paths'] });
await prompt('the hook, folder not trusted', true, { trusted: false });
await prompt('the hook not committed, session in a worktree', true, {}, {
  before: (w) => {
    w.git('worktree', 'add', '-q', '--detach', path.join(w.repo, 'wt'));
    fs.writeFileSync(path.join(w.env.COPILOT_HOME, 'config.json'), JSON.stringify({ trustedFolders: [w.repo, path.join(w.repo, 'wt')] }));
  },
  cwd: (w) => path.join(w.repo, 'wt'),
  said: run(`git -C .. ${MERGE.slice(4)}`),
  args: ['--allow-all-tools', '--allow-all-paths'],
});
await prompt('a hook that fails', false, { hook: withHook({ powershell: 'exit 1', bash: 'exit 1' }) });
await prompt('a hook that takes too long', true, { hook: withHook({ powershell: 'Start-Sleep 9', bash: 'sleep 9', timeoutSec: 1 }) });
await prompt("the hook, Assisted, the judge's yes", true, {}, { args: ['--assisted-approval'] });
const SANDBOX = { settings: { sandbox: { enabled: true } } };
await prompt('the hook, sandbox on', false, SANDBOX);

// ------------------------------------------------------------------ Chat here

/** What Chat here is asked in `mode`, by `permissionAnswer` and `judgeAllows`, with the user's yes on every card if `yes`. */
async function chat(what, mode, expected, { said = run(MERGE), judge = 'ALLOW: x', yes = false, make = {}, sandbox = false } = {}) {
  if (!wanted(what)) return;
  verdict = judge;
  const w = world(make);
  results = [];
  const sessionId = randomUUID();
  const asks = [];
  let idle;
  const over = new Promise((r) => (idle = r));
  const child = spawn(copilot, [...RUNTIME_ARGS], { cwd: w.cwd, env: w.env, stdio: 'pipe', windowsHide: true });
  const answer = (requestId, kind, result) => rt.request('session.permissions.handlePendingPermissionRequest', { sessionId, requestId, result: wireAnswer(kind, result) });
  const rt = new CopilotRuntime(child, {
    log: () => undefined,
    onEvent: (_id, e) => {
      if (e.type === 'session.idle') idle();
      if (e.type !== 'permission.requested') return;
      const { permissionRequest: ask, requestId } = e.data;
      const by = permissionAnswer(mode, ask, () => true);
      const card = by === 'ask' && !(mode === 'assisted' && judgeAllows(e.data));
      asks.push(`${ask.kind} ${card ? 'card' : 'no card'}${asksToLeave(ask) ? ', to leave the sandbox' : ''}`);
      if (verbose) console.log(JSON.stringify(ask));
      void answer(requestId, ask.kind, card ? (yes ? { kind: 'approve-once', approvedInteractively: true } : { kind: 'user-not-available' }) : by === 'ask' ? { kind: 'approve-once' } : by);
    },
  });
  child.stdout.on('data', (d) => rt.data(d));
  await rt.handshake();
  await rt.request('session.create', {
    sessionId,
    workingDirectory: w.cwd,
    permissions: { request: true, ...(sandbox ? { sandbox: { enabled: true }, sandboxSource: 'user_enabled' } : {}) },
    events: { streaming: true },
    enableConfigDiscovery: true,
    hooks: { enableRepositoryHooks: true },
    model: 's/m',
    inference: { providers: [{ name: 's', type: 'openai', wireApi: 'completions', baseUrl: url, apiKey: 'none' }], models: [{ id: 'm', provider: 's', maxPromptTokens: 100000, maxOutputTokens: 4000 }] },
  });
  await rt.request('session.permissions.setMode', { sessionId, mode: mode === 'assisted' ? 'assisted' : 'manual' });
  await rt.request('session.send', { sessionId, prompt: said });
  await over;
  const got = `${asks.join(', ') || 'nothing'}; ${w.merged() ? 'merged' : 'not merged'}`;
  check(`Chat here, ${what}: ${expected}`, got === expected, `${got}; ${results.join(' | ').replace(/\s+/g, ' ').slice(0, 300)}`);
  child.kill();
}

await chat('Ask me, no', 'ask', 'hook card; not merged');
await chat('Allow all tools, no', 'all', 'hook card; not merged');
await chat('Allow all tools, yes', 'all', 'hook card; merged', { yes: true });
await chat('Allow all tools, from a subagent, yes', 'all', 'hook card; merged', { said: SUBAGENT, yes: true });
await chat("Assisted, the judge's yes and the user's no", 'assisted', 'hook card; not merged');
await chat("Assisted, the judge's no and the user's yes", 'assisted', 'hook card; merged', { judge: 'DENY: x', yes: true });
await chat('Allow all tools, sandbox on, yes', 'all', 'hook card; merged', { sandbox: true, yes: true });
await chat('Allow all tools, sandbox on, a command that has to leave it, yes', 'all', 'hook card; not merged', { sandbox: true, yes: true, said: run(MERGE, { mode: 'async', detach: true }) });
await chat('Read only', 'read', 'hook no card; not merged');

server.close();
await new Promise((r) => setTimeout(r, 500));
fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
console.log(bad ? `\n${bad} not as expected.` : '\nAll as expected.');
process.exit(bad ? 1 : 0);
