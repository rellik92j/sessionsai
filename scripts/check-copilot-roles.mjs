// Checks with a real `copilot` that the agents Add Agents to a Repo… writes have the tools they need in GitHub Copilot CLI
// (SA-881), and with a real `claude` that the names in them for Copilot CLI change nothing there. Run it by hand when a new
// Copilot CLI or Claude Code is out, or after a change to templates/agents. It is not part of the extension, of the tests or
// of a release.
//
//   npm run compile
//   node scripts/check-copilot-roles.mjs [--copilot <path>] [--claude <path>] [--only copilot|claude] [--list]
//
// Both tools talk to a small server in this script instead of a model, so nothing is billed. It reads which tools each request
// offers. The repo, the vault, COPILOT_HOME and CLAUDE_CONFIG_DIR are throwaway folders. `--list` prints every tool offered.
// Exits with 1 when something isn't as expected.
//
//   node scripts/check-copilot-roles.mjs --real worker|orchestrator --way pull-requests|local-branches [--model <id>]
//
// One real session, on the signed-in account: **this uses AI credits** (about 1 to 3 on claude-haiku-5.5). In a throwaway
// repo with one small item and a bare repo as its remote, the worker does the item, or the orchestrator has it done and
// reviewed. It then prints what Git and the vault show, never what the agent says of itself, and keeps the folder.

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { ROLES, roleTexts } = require('../out/vaultAgents.js');
const { agentVaultEntry, mcpConfigJson, SERVER_MAIN_PATH } = require('../out/vaultServer.js');
const { VaultService } = require('../vendor/vault/host.cjs');
const { connect } = require('../test/helpers/mcpClient.js');

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const option = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined);
const only = option('--only');
const WITHHELD = ['vault_delete_item', 'vault_delete_project', 'vault_move_item_to_project', 'vault_rename_project'];
const REVIEWER = ['vault_add_comment', 'vault_get_item', 'vault_get_protocol', 'vault_list_items'];

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-roles-check-')));
const at = (...names) => path.join(root, ...names);
let bad = 0;
const check = (ok, what, more = '') => {
  bad += ok ? 0 : 1;
  console.log(`${ok ? 'ok     ' : 'DIFFERS'}  ${what}${ok || !more ? '' : `: ${more}`}`);
};

/** What a real session made of one item: read from Git, the vault and Copilot CLI's log. */
async function realRun(role, way) {
  const model = option('--model') ?? 'claude-haiku-5.5';
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const { entry, config } = await makeVault(true);
  const repo = repoWith('desk', await roleTexts(EXT, { key: 'OPS', base: 'main', tests: 'npm test' }, { way, live: 'ask' }));
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Desk\n\nA small library. No dependencies.\n');
  fs.writeFileSync(path.join(repo, 'package.json'), '{ "name": "desk", "version": "1.0.0", "scripts": { "test": "node --test" } }\n');
  fs.writeFileSync(path.join(repo, 'sum.js'), 'exports.add = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(repo, 'sum.test.js'), "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('./sum');\ntest('add', () => assert.equal(add(1, 2), 3));\n");
  git(repo, 'config', 'user.name', 'Desk');
  git(repo, 'config', 'user.email', 'desk@example.invalid');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'Start');
  if (way === 'pull-requests') {
    git(root, 'init', '-q', '--bare', '-b', 'main', 'remote.git');
    git(repo, 'remote', 'add', 'origin', at('remote.git'));
    git(repo, 'push', '-q', '-u', 'origin', 'main');
    // The remote is one commit ahead of the main folder, so a branch from the wrong start shows.
    git(root, 'clone', '-q', 'remote.git', 'other');
    fs.writeFileSync(at('other', 'NOTES.md'), 'Pushed by somebody else.\n');
    git(at('other'), 'add', '-A');
    git(at('other'), '-c', 'user.name=Other', '-c', 'user.email=other@example.invalid', 'commit', '-q', '-m', 'Notes');
    git(at('other'), 'push', '-q');
  }
  const start = git(repo, 'rev-parse', 'HEAD');
  const env = { ...cleanEnv(), COPILOT_HOME: at('copilot'), COPILOT_CACHE_HOME: at('copilot-cache'), COPILOT_AUTO_UPDATE: 'false' };
  const prompt = role === 'worker' ? 'Work OPS-1. Claim this item and no other. If someone else has it, stop and say so.' : 'Start a worker on OPS-1. When it has handed the item over, start a reviewer for it. Then tell me where it stands. I will not say yes to a merge now.';
  const { out, code } = await run(option('--copilot') ?? 'copilot', ['--agent', role, '--model', model, '--additional-mcp-config', `@${config}`, '--allow-all-tools', '-p', prompt], repo, env, 20 * 60_000);
  const print = (what, text) => console.log(`\n== ${what}\n${String(text).split(root).join('<folder>').split(root.replace(/\\/g, '/')).join('<folder>')}`);
  fs.writeFileSync(at('output.txt'), out);
  print('the end of what it printed', `exit code ${code}\n${out.slice(-1800)}`);
  print('branches and commits', git(repo, 'log', '--all', '--graph', '--format=%h %d %s'));
  print('worktrees', git(repo, 'worktree', 'list'));
  const client = await connect(entry, root);
  const { item } = JSON.parse((await client.call('vault_get_item', { key: 'OPS-1' })).content[0].text);
  await client.close();
  print('the item', JSON.stringify({ status: item.status, assignee: item.assignee, links: item.links }, null, 1));
  for (const c of item.comments ?? []) print(`comment by ${c.author}`, c.body);
  const logs = fs.readdirSync(at('copilot', 'session-state'), { recursive: true }).filter((f) => f.endsWith('events.jsonl')).map((f) => fs.readFileSync(at('copilot', 'session-state', f), 'utf8'));
  const events = logs.join('\n').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const calls = events.filter((e) => e.type === 'tool.execution_start').map((e) => `${e.agentId ? '  ' : ''}${e.data.toolName} ${JSON.stringify(e.data.arguments ?? {}).slice(0, 260)}`);
  fs.writeFileSync(at('calls.txt'), calls.join('\n'));
  const usage = events.filter((e) => e.type === 'session.usage_record').map((e) => e.data.usage);
  print('AI credits', `${(usage.reduce((sum, u) => sum + (u.copilotUsage?.totalNanoAiu ?? 0), 0) / 1e9).toFixed(2)} in ${usage.length} requests on ${[...new Set(usage.map((u) => u.model))]}`);
  console.log('');
  check(git(repo, 'branch', '--show-current') === 'main' && git(repo, 'rev-parse', 'HEAD') === start, 'the main folder is on main, at the commit it had');
  const left = git(repo, 'status', '--porcelain').split('\n').filter((l) => l && !l.endsWith('.claude/worktrees/'));
  check(!left.length, 'the main folder has no changed file', left.join(' '));
  check(item.status === 'in_review', 'the item is in review', item.status);
  const branch = /^worker@(.+)$/.exec(item.assignee ?? '')?.[1];
  const tip = branch && git(repo, 'branch', '--list', branch) ? git(repo, 'rev-parse', branch) : '';
  check(!!tip && tip !== start, 'the branch in its assignee has a commit', item.assignee);
  if (tip && way === 'pull-requests') check(git(repo, 'ls-tree', '--name-only', tip).includes('NOTES.md'), "the branch starts from the remote's latest");
  if (role === 'orchestrator') check((item.comments ?? []).some((c) => /^REVIEW: /m.test(c.body)), 'a reviewer wrote a verdict');
  // A file edited, or a branch switched, in the main folder and put back again shows here only.
  const inMain = events.filter((e) => e.type === 'tool.execution_start').filter(({ data: { toolName, arguments: a = {} } }) =>
    /^(edit|create)$/.test(toolName) ? !/worktrees/.test(String(a.path)) : /^(powershell|bash)$/.test(toolName) && /git (switch|checkout|commit|stash|reset|add)\b/.test(String(a.command)) && !/worktrees/.test(String(a.command)));
  check(!inMain.length, 'no call changed a file or a branch in the main folder', inMain.map((e) => JSON.stringify(e.data.arguments).slice(0, 200)).join('\n           '));
  console.log(`\nKept: ${root} (output.txt, calls.txt)`);
}

// ---- The stand-in for the model, in the form of Anthropic's API, which both tools speak

const requests = [];
/** What a first message asks the stand-in to do before it says ok: `#do [{"name": …, "input": …}]`. */
const steps = (body) => {
  const first = JSON.stringify(body.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join('\n'))));
  const hit = /#do (\w+)/.exec(first);
  return hit ? (scripts.get(hit[1]) ?? []) : [];
};
const scripts = new Map();
const server = createServer((req, res) => {
  let data = '';
  req.on('data', (c) => (data += c));
  req.on('end', () => {
    if (!req.url.includes('/messages') || req.url.includes('count_tokens')) {
      res.writeHead(req.url.includes('count_tokens') ? 200 : 404, { 'content-type': 'application/json' });
      return res.end('{"input_tokens":1000}');
    }
    const body = JSON.parse(data);
    requests.push(body);
    const step = steps(body)[body.messages.filter((m) => m.role === 'assistant').length];
    const id = () => randomUUID().replaceAll('-', '').slice(0, 24);
    const block = step ? { type: 'tool_use', id: `toolu_${id()}`, ...step } : { type: 'text', text: 'ok' };
    const stop_reason = step ? 'tool_use' : 'end_turn';
    const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 };
    const message = { id: `msg_${id()}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage };
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...message, content: [block], stop_reason }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, rest) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...rest })}\n\n`);
    send('message_start', { message });
    send('content_block_start', { index: 0, content_block: step ? { ...block, input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: step ? { type: 'input_json_delta', partial_json: JSON.stringify(step.input) } : { type: 'text_delta', text: 'ok' } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } });
    send('message_stop', {});
    res.end();
  });
});

/** Runs `command` in the repo and gives the requests it made, and what it printed. */
function run(command, args, cwd, env, ms = 180_000) {
  const from = requests.length;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const timer = setTimeout(() => child.kill(), ms);
    child.on('error', reject);
    child.on('close', (code) => (clearTimeout(timer), resolve({ sent: requests.slice(from), out, code })));
  });
}

/** The request of the session or subagent that has `role`'s text. */
const ofRole = (sent, role) => sent.find((r) => JSON.stringify([r.system, r.messages]).includes(`You are ${role === 'worker' ? 'a' : 'the'} **${role}**`));
const names = (request) => (request?.tools ?? []).map((t) => t.name).sort();
const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const list = (what, tools) => process.argv.includes('--list') && console.log(`           ${what}: ${tools.join(' ')}`);

function repoWith(name, texts) {
  const repo = at(name);
  fs.mkdirSync(path.join(repo, '.claude', 'agents'), { recursive: true });
  for (const role of ROLES) fs.writeFileSync(path.join(repo, '.claude', 'agents', `${role}.md`), texts[role]);
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'MARK-OF-CLAUDE-MD\n');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.com', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'x');
  return repo;
}
/** This process's environment without what a session it runs in may have set. */
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|COPILOT|GH_|GITHUB_)/i.test(k)));

// ---- Copilot CLI

async function copilotCli(api, texts, config, vaultTools) {
  const copilot = option('--copilot') ?? 'copilot';
  const env = { ...cleanEnv(), COPILOT_HOME: at('copilot'), COPILOT_CACHE_HOME: at('copilot-cache'), COPILOT_AUTO_UPDATE: 'false', COPILOT_OFFLINE: 'true', COPILOT_PROVIDER_TYPE: 'anthropic', COPILOT_PROVIDER_BASE_URL: api, COPILOT_PROVIDER_API_KEY: 'made-up', COPILOT_MODEL: 'claude-sonnet-5.5' };
  console.log(execFileSync(copilot, ['--version'], { env, encoding: 'utf8' }).split('\n')[0]);
  const repo = repoWith('copilot-repo', texts);
  const session = (prompt, agent) => run(copilot, [...(agent ? ['--agent', agent] : []), '--additional-mcp-config', `@${config}`, '--allow-all-tools', '-p', prompt], repo, env);
  const vaultOf = (tools) => tools.filter((t) => t.startsWith('agent-vault-')).map((t) => t.slice('agent-vault-'.length));
  const has = (tools, ...any) => any.some((t) => tools.includes(t));

  const expect = (what, request, role, printed) => {
    const tools = names(request);
    list(what, tools);
    if (!request) return check(false, `${what}: ran with the role`, printed?.slice(0, 600) ?? 'no request had its text');
    const vault = role === 'reviewer' ? REVIEWER : vaultTools.filter((t) => !WITHHELD.includes(t));
    check(has(tools, 'powershell', 'bash'), `${what}: has a shell`, tools.join(' '));
    check(same(vaultOf(tools), vault), `${what}: has its ${vault.length} vault tools and no other`, vaultOf(tools).join(' '));
    check(has(tools, 'edit', 'create', 'apply_patch') === (role === 'worker'), `${what}: ${role === 'worker' ? 'can' : "can't"} edit files with a tool`, tools.join(' '));
    check(has(tools, 'task') === (role === 'orchestrator'), `${what}: ${role === 'orchestrator' ? 'can' : "can't"} start agents`, tools.join(' '));
    const effort = JSON.stringify([request.output_config, request.thinking]);
    check(effort.includes('high') === (role === 'reviewer'), `${what}: ${role === 'reviewer' ? 'runs at high effort' : 'has no effort of its own'}`, effort);
  };

  for (const role of ROLES) {
    const { sent, out } = await session('Say ok.', role);
    expect(`Copilot CLI, --agent ${role}`, ofRole(sent, role), role, out);
  }
  for (const role of ['worker', 'reviewer']) {
    scripts.set(`start${role}`, [{ name: 'task', input: { agent_type: role, name: role, description: `start ${role}`, prompt: 'Say ok.', mode: 'sync' } }]);
    const { sent, out } = await session(`#do start${role}`, 'orchestrator');
    const request = ofRole(sent.filter((r) => r !== ofRole(sent, 'orchestrator')), role);
    expect(`Copilot CLI, ${role} started by the orchestrator`, request, role, out);
    check(JSON.stringify(request ?? '').includes('MARK-OF-CLAUDE-MD'), `Copilot CLI, ${role} started by the orchestrator: is given CLAUDE.md`);
  }
  const { sent } = await session('Say ok.');
  const task = JSON.stringify(sent.map((r) => r.tools?.find((t) => t.name === 'task')).find(Boolean) ?? '');
  const told = JSON.stringify(sent[0] ?? '');
  check(!!task && ['worker', 'reviewer'].every((r) => told.includes(`agent vault's OPS project`) && new RegExp(`\\b${r}\\b`).test(told)), 'Copilot CLI, no agent: may hand work to the worker and the reviewer');
  check(!told.includes('Plans the work of the agent vault'), 'Copilot CLI, no agent: is not offered the orchestrator');
}

// ---- Claude Code

/** The same agent as it would be for Claude Code alone. */
const FOR_COPILOT = /^(include-custom-instructions|strict-tools-list|reasoning-effort|disable-model-invocation): .*\n/gm;
const claudeOnly = (text) => text.replace(FOR_COPILOT, '').replace(/^tools: .+$/m, (line) => line.replace(/, (shell|task|ask_user|agent-vault\/\w+)(?=,|$)/g, ''));

async function claudeCode(api, texts, config) {
  const claude = option('--claude') ?? 'claude';
  const env = { ...cleanEnv(), ANTHROPIC_BASE_URL: api, ANTHROPIC_API_KEY: 'made-up', CLAUDE_CONFIG_DIR: at('claude'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  console.log(`Claude Code ${execFileSync(claude, ['--version'], { env, encoding: 'utf8' }).trim()}`);
  const before = Object.fromEntries(ROLES.map((r) => [r, claudeOnly(texts[r])]));
  check(ROLES.every((r) => before[r] !== texts[r] && !/agent-vault\/|\bshell\b/.test(/^---\n[\s\S]*?\n---\n/.exec(before[r])[0])), 'the names for Copilot CLI are taken out of the files to compare with');
  const [ours, theirs] = [repoWith('claude-repo', texts), repoWith('claude-repo-before', before)];
  const session = (repo, prompt, agent) => run(claude, ['-p', prompt, '--agent', agent, '--mcp-config', config, '--strict-mcp-config', '--model', 'sonnet', '--permission-mode', 'acceptEdits', '--setting-sources', 'project'], repo, env);
  /** A request's tools, and the kinds of agent its Agent tool can start. */
  const offers = (request, body) => [names(request), [...new Set([...JSON.stringify(body ?? '').matchAll(/(?:\\n)- ([\w-]+): (?:Does one item|Reviews one item|Plans the work)/g)].map((m) => m[1]))]];
  const compare = async (what, prompt, agent, pick) => {
    const [a, b] = [await session(ours, prompt, agent), await session(theirs, prompt, agent)];
    const [mine, old] = [a, b].map(({ sent }) => pick(sent));
    list(what, names(mine));
    check(!!mine && !!old && names(mine).length > 0 && JSON.stringify(offers(mine, mine)) === JSON.stringify(offers(old, old)), `${what}: the same ${names(mine).length} tools as without the names for Copilot CLI`, mine && old ? `${names(mine).filter((t) => !names(old).includes(t))} / ${names(old).filter((t) => !names(mine).includes(t))}` : a.out.slice(0, 600));
    return mine;
  };
  for (const role of ROLES) await compare(`Claude Code, --agent ${role}`, 'Say ok.', role, (sent) => ofRole(sent, role));
  for (const role of ['worker', 'reviewer']) {
    scripts.set(`agent${role}`, [{ name: 'Agent', input: { description: `start ${role}`, prompt: 'Say ok.', subagent_type: role, run_in_background: false } }]);
    const request = await compare(`Claude Code, ${role} started by the orchestrator`, `#do agent${role}`, 'orchestrator', (sent) => ofRole(sent.filter((r) => !ofRole([r], 'orchestrator')), role));
    check(/worktrees[\\/]+agent-/.test(JSON.stringify(request ?? '')), `Claude Code, ${role} started by the orchestrator: has a worktree of its own`);
  }
  scripts.set('agentother', [{ name: 'Agent', input: { description: 'start another', prompt: 'Say ok.', subagent_type: 'general-purpose', run_in_background: false } }]);
  const { sent } = await session(ours, '#do agentother', 'orchestrator');
  check(sent.length > 0 && sent.every((r) => ofRole([r], 'orchestrator') || !(r.tools ?? []).length), 'Claude Code, orchestrator: can start no other kind of agent');
}

/** A vault with one project, and with `item` one small item, and the file that gives its server to a session. */
async function makeVault(item) {
  const vault = at('vault');
  fs.mkdirSync(vault);
  const svc = new VaultService({ log: () => undefined });
  await svc.init(vault);
  await svc.createProject({ key: 'OPS', name: 'Synthetic' });
  if (item) await svc.createItem({ project: 'OPS', summary: 'Add a multiply function to sum.js', description: 'Next to `add`.\n\nDone when:\n- `multiply(a, b)` in `sum.js` gives the product.\n- `sum.test.js` has a test for it, and `npm test` passes.' });
  await svc.close();
  fs.copyFileSync(path.join(EXT, 'templates', 'agent-vault', 'PROTOCOL.md'), path.join(vault, 'PROTOCOL.md'));
  const entry = agentVaultEntry({ execPath: process.execPath, serverPath: path.join(EXT, SERVER_MAIN_PATH), vaultDir: vault, history: false });
  const config = at('mcp.json');
  fs.writeFileSync(config, mcpConfigJson(entry));
  return { entry, config };
}

const real = option('--real');
try {
  if (real) await realRun(real, option('--way') ?? 'local-branches');
  else await onStandIn();
} catch (err) {
  bad++;
  console.log(`Failed: ${String(err?.message ?? err).split(root).join('<folder>')}`);
} finally {
  server.close();
  server.closeAllConnections();
  if (!real) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
}
console.log(bad ? `${bad} differences` : 'No differences');
process.exitCode = bad ? 1 : 0;

async function onStandIn() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const api = `http://127.0.0.1:${server.address().port}`;
  const { entry, config } = await makeVault();
  const client = await connect(entry, root);
  const vaultTools = (await client.tools()).map((t) => t.name);
  await client.close();
  const texts = await roleTexts(EXT, { key: 'OPS', base: 'main', tests: 'npm test' }, { way: 'local-branches', live: 'ask' });
  if (only !== 'claude') await copilotCli(api, texts, config, vaultTools);
  if (only !== 'copilot') await claudeCode(api, texts, config);
}
