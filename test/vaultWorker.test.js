// SA-438: Start a worker on a ready agent vault item. The texts, checks and defaults (src/vaultWorker.ts), and the
// flow (src/vaultWorkerStart.ts) driven with fakes for everything it asks, reads and starts. All items are synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  defaultAgent,
  mainCheckoutOf,
  mergeSettings,
  projectEntry,
  recentStart,
  relativeHookCommands,
  withProjectEntry,
  workerName,
  workerPrompt,
  workerRefusal,
  worktreeName,
} = require('../out/vaultWorker');
const { listAgents } = require('../out/agents');
const { WorkerStarter } = require('../out/vaultWorkerStart');
const { WorkerSettingsFiles } = require('../out/vaultWorkerFiles');
const { WorkerRepoSettings } = require('../out/workerRepoSettings');

// ---------- texts ----------

test('the prompt names the item and says to claim it, not the first ready one', () => {
  const p = workerPrompt('DEMO-12', 'Add a "thing"', { hasAgent: true, protocol: '/v/PROTOCOL.md' });
  assert.match(p, /^Work DEMO-12: "Add a \\"thing\\""\./);
  assert.match(p, /Claim this item, not the first ready one\./);
  assert.match(p, /already assigned to another agent when you check, stop without changing anything/);
  assert.match(p, /Do not pick another item\./);
  assert.match(p, /Follow your role file/);
  assert.doesNotMatch(p, /PROTOCOL\.md/);
});

const CLAIM = [
  'Work DEMO-1: "x".',
  'Claim this item, not the first ready one.',
  'If it is already assigned to another agent when you check, stop without changing anything and report that.',
  'If your claim is refused, stop.',
  'Do not pick another item.',
].join(' ');
const END = 'through to in_review, then end with your final report.';
const PULL_REQUESTS = ' If work in this repo goes through pull requests, open one and link it before in_review.';

test('with an agent the prompt leaves where to stop to the role file (SA-865)', () => {
  for (const inFolder of [undefined, false, true]) {
    assert.equal(workerPrompt('DEMO-1', 'x', { hasAgent: true, inFolder }), `${CLAIM} Follow your role file to where it says to stop, then end with your final report.`);
  }
});

test('no prompt names a branch, and a pull request only for a worker with no agent whose project is not worked in the folder (SA-865)', () => {
  const protocol = '/v/PROTOCOL.md';
  const rules = `${CLAIM} Follow the agent vault's rules in \`${protocol}\` ${END}`;
  assert.equal(workerPrompt('DEMO-1', 'x', { hasAgent: false, protocol, inFolder: true }), rules);
  assert.equal(workerPrompt('DEMO-1', 'x', { hasAgent: false, protocol }), rules + PULL_REQUESTS);
  assert.equal(workerPrompt('DEMO-1', 'x', { hasAgent: false, inFolder: true }), `${CLAIM} Take it ${END}`);
  assert.equal(workerPrompt('DEMO-1', 'x', { hasAgent: false }), `${CLAIM} Take it ${END}${PULL_REQUESTS}`);
  for (const hasAgent of [true, false]) {
    for (const file of [undefined, protocol]) {
      for (const inFolder of [true, false]) {
        const p = workerPrompt('DEMO-1', 'x', { hasAgent, protocol: file, inFolder });
        assert.doesNotMatch(p, /branch|\bPR\b/i);
        assert.equal(/pull request/i.test(p), !hasAgent && !inFolder, p);
      }
    }
  }
});

test("with no agent the prompt names the full path of the vault's PROTOCOL.md, unchanged (SA-530)", () => {
  for (const file of [
    '/home/me/vault/PROTOCOL.md',
    'C:\\Users\\me\\agent vault\\PROTOCOL.md',
    '\\\\server\\share\\vault\\PROTOCOL.md',
    "/v/it's & (a) [b](c) #1 *x* _y_ $HOME %TEMP% ! ; <z>/PROTOCOL.md",
  ]) {
    assert.equal(workerPrompt('DEMO-1', 'x', { hasAgent: false, protocol: file }), `${CLAIM} Follow the agent vault's rules in \`${file}\` ${END}${PULL_REQUESTS}`);
  }
});

test('a path with backticks is in a longer fence, so the code span still holds all of it', () => {
  const p = workerPrompt('DEMO-1', 'x', { hasAgent: false, protocol: '/v/a`b``c/PROTOCOL.md' });
  assert.ok(p.includes(' ```/v/a`b``c/PROTOCOL.md``` '), p);
});

test('with no agent and no PROTOCOL.md the prompt names no file', () => {
  assert.equal(workerPrompt('DEMO-1', 'x', { hasAgent: false }), `${CLAIM} Take it ${END}${PULL_REQUESTS}`);
});

test('the session name is the key and summary, cut to 60 characters', () => {
  assert.equal(workerName('DEMO-1', 'Short  one'), 'DEMO-1 worker: Short one');
  const long = workerName('DEMO-1', 'a'.repeat(100));
  assert.equal(long.length, 60);
  assert.ok(long.endsWith('…'));
});

// ---------- refusals ----------

const todo = (more = {}) => ({ key: 'DEMO-1', type: 'task', status: 'todo', labels: [], ...more });

test('a ready item is not refused', () => {
  assert.equal(workerRefusal('DEMO-1', todo(), true), undefined);
});

test('each refusal says why', () => {
  assert.match(workerRefusal('DEMO-9', undefined, false), /no item DEMO-9/);
  assert.match(workerRefusal('DEMO-1', todo({ assignee: 'ext-worker@x' }), false), /assigned to ext-worker@x/);
  assert.match(workerRefusal('DEMO-1', todo({ status: 'in_review' }), false), /is In review, not To do/);
  assert.match(workerRefusal('DEMO-1', todo({ type: 'epic' }), false), /an epic/);
  assert.match(workerRefusal('DEMO-1', todo({ labels: ['umbrella'] }), false), /an umbrella/);
  assert.match(workerRefusal('DEMO-1', todo({ cadence: 'weekly' }), false), /repeats \(weekly\)/);
  assert.match(
    workerRefusal('DEMO-1', todo(), false, [{ key: 'DEMO-4', status: 'in_progress' }, { key: 'DEMO-12' }]),
    /waiting on DEMO-4 \(In progress\), DEMO-12 \(no such item\)/,
  );
  assert.match(workerRefusal('DEMO-1', todo({ startDate: '2099-01-01' }), false, [], '2026-12-14'), /starts on 2099-01-01/);
  assert.match(workerRefusal('DEMO-1', todo(), false), /not ready by the vault's rules/);
});

test('an assigned item is refused even when the caller thought it ready', () => {
  assert.match(workerRefusal('DEMO-1', todo({ assignee: 'someone' }), true), /assigned to someone/);
});

// ---------- settings and defaults ----------

test('a project entry keeps only non-empty strings', () => {
  assert.deepEqual(projectEntry({ SA: { folder: ' C:/r ', agent: 'ext-worker' } }, 'SA'), { folder: 'C:/r', agent: 'ext-worker' });
  assert.deepEqual(projectEntry({ SA: { folder: '', agent: 3 } }, 'SA'), {});
  // No worktree is said only by false (SA-864): anything else is an entry of the old shape.
  assert.deepEqual(projectEntry({ SA: { folder: 'C:/r', worktree: false } }, 'SA'), { folder: 'C:/r', worktree: false });
  for (const worktree of [true, 'false', null, 0]) assert.deepEqual(projectEntry({ SA: { folder: 'C:/r', worktree } }, 'SA'), { folder: 'C:/r' });
  assert.deepEqual(projectEntry(undefined, 'SA'), {});
  assert.deepEqual(projectEntry([], 'SA'), {});
  assert.deepEqual(projectEntry({ SA: 'C:/r' }, 'SA'), {});
});

test('remembering a project keeps the others', () => {
  assert.deepEqual(withProjectEntry({ TV: { folder: 'a' } }, 'SA', { folder: 'b', agent: 'w' }), { TV: { folder: 'a' }, SA: { folder: 'b', agent: 'w' } });
  assert.deepEqual(withProjectEntry(null, 'SA', { folder: 'b' }), { SA: { folder: 'b' } });
  assert.deepEqual(withProjectEntry({ SA: { folder: 'a' } }, 'SA', { folder: 'b', worktree: false }), { SA: { folder: 'b', worktree: false } });
  assert.deepEqual(withProjectEntry({ SA: { folder: 'b', worktree: false } }, 'SA', { folder: 'b', agent: 'w' }), { SA: { folder: 'b', agent: 'w' } });
});

test('the default agent: the setting, else the one *worker, else none', () => {
  assert.equal(defaultAgent(['ext-worker', 'reviewer'], 'reviewer'), 'reviewer');
  assert.equal(defaultAgent(['ext-worker', 'reviewer'], 'gone'), 'ext-worker');
  assert.equal(defaultAgent(['ext-worker', 'core-worker']), undefined);
  assert.equal(defaultAgent(['reviewer']), undefined);
  assert.equal(defaultAgent([]), undefined);
});

test('a worktree folder maps back to its repo', () => {
  const repo = path.resolve('/code/repo');
  assert.equal(mainCheckoutOf(path.join(repo, '.claude', 'worktrees', 'worker-x', 'src')), repo);
  assert.equal(mainCheckoutOf(path.join(repo, '.claude', 'worktrees', 'worker-x')), repo);
  assert.equal(mainCheckoutOf(repo), repo);
  assert.equal(mainCheckoutOf(path.join(repo, '.claude', 'worktrees')), path.join(repo, '.claude', 'worktrees'));
});

test('a worktree name is the key in lower case and the hex', () => {
  assert.equal(worktreeName('SA-438', 'A1b2c3'), 'worker-sa-438-a1b2c3');
  assert.equal(worktreeName('SA-1/../x', 'zz00'), 'worker-sa-1x-00');
});

test('the two settings files merge: lists joined, objects merged, local wins otherwise', () => {
  const shared = { permissions: { allow: ['A'] }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'one' }] }] }, model: 'sonnet' };
  const local = { permissions: { allow: ['B'], deny: ['C'] }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'two' }] }], PreToolUse: [] }, model: 'opus' };
  assert.deepEqual(mergeSettings(shared, local), {
    permissions: { allow: ['A', 'B'], deny: ['C'] },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'one' }] }, { hooks: [{ type: 'command', command: 'two' }] }], PreToolUse: [] },
    model: 'opus',
  });
  assert.deepEqual(mergeSettings(shared, undefined), shared);
  assert.deepEqual(mergeSettings(undefined, local), local);
  assert.equal(mergeSettings(undefined, undefined), undefined);
  assert.equal(mergeSettings({}, 'not an object'), undefined);
});

test("the rules that ask, in either settings file or both, reach a worker's worktree (SA-600)", () => {
  const ask = (...rules) => ({ permissions: { ask: rules } });
  const [merge, release] = ['Bash(gh pr merge *)', 'PowerShell(gh release create *)'];
  assert.deepEqual(mergeSettings(ask(merge), undefined), ask(merge));
  assert.deepEqual(mergeSettings(undefined, ask(merge)), ask(merge));
  assert.deepEqual(mergeSettings(ask(merge), ask(release)), ask(merge, release));
  assert.deepEqual(mergeSettings(ask(merge), { permissions: { allow: ['Bash(gh *)'] } }).permissions, { ask: [merge], allow: ['Bash(gh *)'] });
});

test('hook commands with no absolute path are found', () => {
  const settings = {
    hooks: {
      SessionStart: [
        { hooks: [{ type: 'command', command: 'node "C:/x/hook.js"' }, { type: 'command', command: 'node .claude/hooks/x.js' }] },
      ],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/bin/guard' }, { type: 'command', command: 'node ~/hooks/a.js' }] }],
      Stop: 'not a list',
    },
  };
  assert.deepEqual(relativeHookCommands(settings), ['node .claude/hooks/x.js']);
  assert.deepEqual(relativeHookCommands(undefined), []);
});

test('a start is recent for 15 minutes', () => {
  const starts = new Map([['DEMO-1', 1_000_000]]);
  assert.equal(recentStart(starts, 'DEMO-1', 1_000_000 + 4 * 60_000), 4);
  assert.equal(recentStart(starts, 'DEMO-1', 1_000_000 + 15 * 60_000), undefined);
  assert.equal(recentStart(starts, 'DEMO-2', 1_000_000), undefined);
});

// ---------- the flow ----------

const REPO = path.resolve('/code/repo');
const VAULT = path.resolve('/agent vaults/my vault');

/** A WorkerStarter with fakes; `opts` changes what they answer. Returns it with what each fake was asked. */
function harness(opts = {}) {
  const calls = { git: [], start: [], warn: [], ask: [], inform: [], pick: [], setProjects: [], setGive: [] };
  let item = opts.item ?? { key: 'DEMO-2', project: 'DEMO', summary: 'Synthetic ready thing', type: 'task', status: 'todo', labels: [] };
  const files = opts.files ?? {
    [path.join(REPO, '.claude', 'settings.json')]: JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'node "C:/abs/a.js"' }] }] } }),
    [path.join(REPO, '.claude', 'settings.local.json')]: JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'node rel.js' }] }] } }),
  };
  let now = 1_000_000;
  const settings = {
    projects: { DEMO: { folder: REPO, agent: 'demo-worker' } },
    startIn: 'chatHere',
    worktree: true,
    giveToSessions: true,
    ...opts.settings,
  };
  const runGit = async (args, cwd) => {
    calls.git.push({ args, cwd });
    if (opts.notGit && args[0] === 'rev-parse') throw new Error('not a git repository');
    if (opts.noGit) throw Object.assign(new Error('spawn git ENOENT'), { notRun: true });
    if (args.includes('--git-path')) {
      return opts.realGit ? execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }) : `${opts.lockPath?.(cwd) ?? path.join(cwd, '.git', 'index.lock')}\
`;
    }
    if (args.includes('ls-files')) {
      if (opts.realGit) return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
      const inside = cwd === path.join(REPO, '.claude');
      if (opts.lsFails === true || (inside && opts.lsFails === 'inside')) throw new Error('synthetic git failure');
      const tracked = typeof opts.localTracked === 'function' ? opts.localTracked() : opts.localTracked;
      return tracked === true || (inside && tracked === 'inside') ? 'settings.local.json\
' : '';
    }
    return args[0] === 'rev-parse' ? (opts.revParse ?? `${path.join(REPO, '.git')}\
${cwd}\
`) : '';
  };
  // No worktree is really made: its `.git` file, and git's folder for it, are read as if it had been.
  const gitFile = (p) => {
    const at = /^(.*)[\\/]\.claude[\\/]worktrees[\\/](worker-[^\\/]+)[\\/]\.git$/.exec(p);
    if (at) return `gitdir: ${path.join(opts.realGit ? execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: at[1], encoding: 'utf8' }).trim() : path.join(at[1], '.git'), 'worktrees', at[2])}\
`;
    if (/[\\/]worktrees[\\/]worker-[^\\/]+[\\/]commondir$/.test(p)) return '../..\
';
    return opts.realGit && fs.statSync(p, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(p, 'utf8') : undefined;
  };
  let records = [];
  const repoSettings = new WorkerRepoSettings({
    records: () => records,
    files: new WorkerSettingsFiles(undefined, () => undefined),
    readFile: (p) => files[p] ?? gitFile(p),
    isThere: (p) => (opts.realGit ? fs.existsSync(p) : !!opts.isThere?.(p)),
    realFolder: (p) => (opts.realFolder ? opts.realFolder(p) : p),
    trusted: () => (typeof opts.trusted === 'function' ? opts.trusted() : (opts.trusted ?? true)),
    git: runGit,
    userFile: () => '/no/user/settings.json',
    askManaged: async () => true,
    managed: () => null,
    log: (line) => void (calls.log = [...(calls.log ?? []), line]),
    warn: (m) => void calls.warn.push(m),
  });
  const deps = {
    fresh: async () => {
      const it = typeof opts.fresh === 'function' ? opts.fresh(calls) : item;
      return { item: it, ready: !!it && !it.assignee && it.status === 'todo', unmet: [] };
    },
    settings: () => settings,
    setProjects: async (v) => void calls.setProjects.push(v),
    setGiveToSessions: async (on) => void calls.setGive.push(on),
    isDirectory: (p) => (opts.dirs ?? [REPO]).includes(p),
    isFile: (p) => (opts.protocolFiles ?? [path.join(VAULT, 'PROTOCOL.md')]).includes(p),
    vaultFolder: () => (typeof opts.vault === 'function' ? opts.vault(calls) : 'vault' in opts ? opts.vault : VAULT),
    realFolder: (p) => (opts.realFolder ? opts.realFolder(p) : p),
    terminalRefusal: (agent, repo, text) => (assert.equal(repo, REPO), (calls.refusalFor = [...(calls.refusalFor ?? []), agent]), (calls.refusalText = text), opts.refusal?.(agent)),
    repoSettings,
    folderCandidates: () => opts.candidates ?? [],
    agents: async (folder) => ((calls.agentsFor = [...(calls.agentsFor ?? []), folder]), opts.agents) ?? [{ name: 'demo-worker', scope: 'project' }, { name: 'reviewer', scope: 'project' }],
    git: runGit,
    start: async (how, o, opened) => {
      // What each process started in the folder is given: the same for the first one and every later one (SA-604).
      const settings = () => {
        const given = repoSettings.read(o.cwd, how === 'terminal')?.carried?.settings;
        return given && JSON.stringify(given);
      };
      calls.start.push({ how, ...o, settings, settingsJson: settings(), recorded: records.map((r) => r.path) });
      if (opts.isOpen) opened(() => opts.isOpen(o));
      return opts.startOk ?? true;
    },
    pick: async (rows, o) => {
      calls.pick.push({ rows, ...o });
      return opts.pick ? opts.pick(rows, o) : rows[0];
    },
    chooseFolder: async () => opts.chosen,
    ask: async (message, detail, actions) => {
      calls.ask.push({ message, actions });
      return opts.ask ? opts.ask(message, actions) : undefined;
    },
    warn: (m) => void calls.warn.push(m),
    inform: async (m, actions) => {
      calls.inform.push({ m, actions });
      return opts.inform ? opts.inform(m, actions) : undefined;
    },
    log: (line) => void (calls.log = [...(calls.log ?? []), line]),
    now: () => now,
    randomHex: () => 'abc123',
    ...(opts.usage ? { usage: async () => ((calls.usage = (calls.usage ?? 0) + 1), opts.usage()) } : {}),
    worktreeMade: (rec) => {
      if (opts.recordFails) throw new Error('synthetic: disk full');
      calls.made = [...(calls.made ?? []), rec];
      records = [...records, { ...rec, createdAt: now }];
    },
    // `made` holds what is still recorded, or nothing.
    worktreeGone: async (dir) => {
      records = records.filter((r) => r.path !== dir);
      calls.made = (calls.made ?? []).filter((r) => r.path !== dir);
      if (!calls.made.length) delete calls.made;
    },
    discardWorktree: async (repo, dir) => ((calls.discarded = [...(calls.discarded ?? []), { repo, dir }]), !opts.discardFails),
  };
  return { starter: new WorkerStarter(deps), calls, advance: (ms) => (now += ms), setItem: (i) => (item = i) };
}

test('a worktree that cannot be recorded is given back, no worker starts, and the user is told why (SA-853)', async () => {
  const wt = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
  for (const discardFails of [false, true]) {
    const { starter, calls } = harness({ recordFails: true, discardFails });
    assert.equal(await starter.start('DEMO-2'), false);
    assert.equal(calls.start.length, 0);
    assert.deepEqual(calls.discarded, [{ repo: REPO, dir: wt }]);
    assert.deepEqual(calls.warn, [
      `Could not start a worker on DEMO-2: Its worktree could not be recorded, so it would not get the repo's settings: synthetic: disk full. No worker was started.${discardFails ? ` Its worktree is still there, so remove it yourself: ${wt}` : ''}`,
    ]);
  }
});

test('a ready item with a remembered folder and agent starts in a new worktree with the repo settings', async () => {
  const { starter, calls } = harness();
  assert.equal(await starter.start('DEMO-2'), true);
  const wt = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
  assert.deepEqual(calls.git, [
    { args: ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], cwd: REPO },
    { args: ['worktree', 'add', '--detach', wt, 'HEAD'], cwd: REPO },
    { args: ['rev-parse', '--path-format=absolute', '--git-path', 'index.lock'], cwd: REPO },
    { args: ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock'], cwd: path.join(REPO, '.claude') },
    { args: ['ls-files', '--', ':(top,icase).claude/settings.local.json'], cwd: REPO },
    { args: ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', 'ls-files', '--', ':(icase)settings.local.json'], cwd: path.join(REPO, '.claude') },
  ]);
  assert.equal(calls.start.length, 1);
  const s = calls.start[0];
  assert.equal(s.how, 'chatHere');
  assert.equal(s.cwd, wt);
  assert.equal(s.agent, 'demo-worker');
  assert.match(s.prompt, /^Work DEMO-2: "Synthetic ready thing"\. Claim this item/);
  assert.equal(s.name, 'DEMO-2 worker: Synthetic ready thing');
  const merged = JSON.parse(s.settingsJson);
  assert.deepEqual(Object.keys(merged.hooks).sort(), ['PreToolUse', 'SessionStart']);
  assert.equal(calls.pick.length, 0, 'nothing was asked');
  assert.equal(calls.inform.length, 1);
  assert.match(calls.inform[0].m, /Started a worker on DEMO-2 as demo-worker/);
  assert.match(calls.inform[0].m, /A hook .* with a relative command won't run there/);
  assert.deepEqual(calls.inform[0].actions, [], 'nothing to remember');
  assert.deepEqual(calls.made, [{ path: wt, repo: REPO, key: 'DEMO-2', vault: VAULT }], 'the worktree is recorded (SA-459), with the vault its item is in (SA-548)');
  assert.deepEqual(s.recorded, [wt], 'before the start, which goes by the record (SA-604)');
  assert.equal(calls.discarded, undefined);
});

test('a repo not trusted in Claude Code keeps its allow rules to itself, which is logged and told once (SA-608)', async () => {
  const files = {
    [path.join(REPO, '.claude', 'settings.json')]: JSON.stringify({ permissions: { allow: ['SHARED'], ask: ['ASK'], defaultMode: 'bypassPermissions' } }),
    [path.join(REPO, '.claude', 'settings.local.json')]: JSON.stringify({ permissions: { allow: ['LOCAL'] } }),
  };
  let trusted = false;
  const { starter, calls, setItem } = harness({ files, trusted: () => trusted });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.deepEqual(JSON.parse(calls.start[0].settingsJson), { permissions: { ask: ['ASK'], allow: ['LOCAL'] } });
  const lines = calls.log.filter((l) => l.includes('left out of the settings'));
  assert.equal(lines.length, 1, 'once for the start, however many processes');
  assert.match(lines[0], /permissions\.defaultMode \(settings\.json\), permissions\.allow \(settings\.json, repo not trusted/);
  assert.ok(!/SHARED|bypassPermissions/.test(calls.log.join() + calls.inform[0].m), 'never a value');
  assert.match(calls.inform[0].m, /until you trust the repo in Claude Code: permissions\.allow\./);
  // Trust is read at each process start.
  trusted = true;
  assert.deepEqual(JSON.parse(calls.start[0].settings()), { permissions: { ask: ['ASK'], allow: ['SHARED', 'LOCAL'] } });
  trusted = false;
  setItem({ key: 'DEMO-3', project: 'DEMO', summary: 's', type: 'task', status: 'todo' });
  assert.equal(await starter.start('DEMO-3'), true);
  assert.ok(!calls.inform[1].m.includes('trust the repo'), 'told once');
});

test("a local settings file git tracks, or may track, or behind a link, is the repo's (SA-608)", async () => {
  const files = { [path.join(REPO, '.claude', 'settings.local.json')]: JSON.stringify({ permissions: { allow: ['LOCAL'], deny: ['D'] } }) };
  const linked = (p) => (p === path.join(REPO, '.claude') ? path.resolve('/elsewhere') : p);
  for (const opts of [{ localTracked: true }, { localTracked: 'inside' }, { lsFails: true }, { lsFails: 'inside' }, { realFolder: linked }, { realFolder: (p) => (p === path.join(REPO, '.claude') ? undefined : p) }, { lockPath: () => 'index.lock' }]) {
    const { starter, calls } = harness({ files, trusted: false, ...opts });
    assert.equal(await starter.start('DEMO-2'), true);
    assert.deepEqual(JSON.parse(calls.start[0].settingsJson), { permissions: { deny: ['D'] } });
  }
  // In the folder itself Claude Code reads the files: nothing is passed, asked or told.
  const { starter, calls } = harness({ files, trusted: false, settings: { worktree: false } });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.equal(calls.start[0].settingsJson, undefined);
  assert.equal(calls.git.length, 0);
  assert.ok(!calls.inform[0].m.includes('Left out'));
});

test('a local settings file that changes while the tab is open counts as the repo\'s until git is asked again (SA-608)', async () => {
  const local = path.join(REPO, '.claude', 'settings.local.json');
  const text = (rule) => JSON.stringify({ permissions: { allow: [rule], deny: ['D'] } });
  const files = { [local]: text('MINE') };
  let localTracked = false;
  const { starter, calls } = harness({ files, trusted: false, localTracked: () => localTracked });
  assert.equal(await starter.start('DEMO-2'), true);
  const next = () => JSON.parse(calls.start[0].settings()).permissions;
  const settled = () => new Promise((r) => setImmediate(r));
  const asked = () => calls.git.filter((g) => g.args.includes('ls-files')).length;
  assert.deepEqual(next(), { allow: ['MINE'], deny: ['D'] });
  assert.equal(asked(), 2, 'not asked again for the same text');
  // A pull puts a tracked file in its place.
  files[local] = text('THEIRS');
  localTracked = true;
  assert.deepEqual(next(), { deny: ['D'] });
  assert.deepEqual(next(), { deny: ['D'] });
  await settled();
  assert.equal(asked(), 4, 'asked once more, not once for each process');
  assert.deepEqual(next(), { deny: ['D'] }, 'git says it is tracked');
  // The user edits their own: the next process has to wait for the answer, the one after has it.
  files[local] = text('MINE TOO');
  localTracked = false;
  assert.deepEqual(next(), { deny: ['D'] });
  await settled();
  assert.deepEqual(next(), { allow: ['MINE TOO'], deny: ['D'] });
  // A file that was not there at the start.
  const h = harness({ files: {}, trusted: false });
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.equal(h.calls.start[0].settings(), undefined);
});

test("a local settings file is the repo's while git holds an index's lock, and git is asked again for the next process (SA-608)", async () => {
  const local = path.join(REPO, '.claude', 'settings.local.json');
  const files = { [local]: JSON.stringify({ permissions: { allow: ['LOCAL'], deny: ['D'] } }) };
  const settled = () => new Promise((r) => setImmediate(r));
  // The lock of either repo, wherever git says it is.
  for (const where of [REPO, path.join(REPO, '.claude')]) {
    const lock = path.join(where, 'kept-elsewhere', 'index.lock');
    let locked = true;
    let localTracked = false;
    const { starter, calls } = harness({ files, trusted: false, localTracked: () => localTracked, lockPath: (cwd) => path.join(cwd, 'kept-elsewhere', 'index.lock'), isThere: (p) => locked && p === lock });
    assert.equal(await starter.start('DEMO-2'), true);
    assert.deepEqual(JSON.parse(calls.start[0].settingsJson).permissions, { deny: ['D'] });
    assert.ok(calls.log.some((l) => l.includes(`git is changing files (${lock} is there)`)));
    const next = () => JSON.parse(calls.start[0].settings()).permissions;
    await settled();
    assert.deepEqual(next(), { deny: ['D'] }, 'still there');
    await settled();
    // The same text, once the lock is gone: asked again, and then kept.
    locked = false;
    assert.deepEqual(next(), { deny: ['D'] });
    await settled();
    assert.deepEqual(next(), { allow: ['LOCAL'], deny: ['D'] });
    const asked = calls.git.length;
    next();
    await settled();
    assert.equal(calls.git.length, asked, 'the answer without a lock is kept');
  }
});

test("with real git, the lock is found where git keeps it, and a pull's file is never the user's own (SA-608)", async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-lock-')));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const LOCAL = JSON.stringify({ permissions: { allow: ['LOCAL'], deny: ['D'] } });
  const made = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'Synthetic');
    return dir;
  };
  try {
    const config = made('config');
    const plain = made('plain');
    fs.mkdirSync(path.join(plain, '.claude'));
    const submodule = made('submodule');
    git(submodule, 'submodule', '--quiet', 'add', config, '.claude');
    const linked = path.join(root, 'linked');
    git(plain, 'worktree', 'add', '--quiet', '--detach', linked);
    fs.mkdirSync(path.join(linked, '.claude'));
    for (const [repo, lock] of [
      [plain, path.join(plain, '.git', 'index.lock')],
      [submodule, path.join(submodule, '.git', 'index.lock')],
      [submodule, path.join(submodule, '.git', 'modules', '.claude', 'index.lock')],
      [linked, path.join(plain, '.git', 'worktrees', 'linked', 'index.lock')],
    ]) {
      const local = path.join(repo, '.claude', 'settings.local.json');
      const allowed = async () => {
        const { starter, calls } = harness({ realGit: true, trusted: false, dirs: [repo], files: { [local]: LOCAL }, settings: { projects: { DEMO: { folder: repo, agent: 'demo-worker' } } }, revParse: `${path.join(repo, '.git')}\n${repo}\n` });
        assert.equal(await starter.start('DEMO-2'), true);
        return JSON.parse(calls.start[0].settingsJson).permissions.allow;
      };
      fs.writeFileSync(local, LOCAL);
      assert.deepEqual(await allowed(), ['LOCAL'], lock);
      // As a pull leaves things until it writes the index: the file there, untracked.
      fs.writeFileSync(lock, '');
      assert.equal(await allowed(), undefined, lock);
      fs.rmSync(lock);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("with real git, a local settings file tracked by a .claude that is a repo of its own is the repo's (SA-608)", async () => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-local-')));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' });
  const LOCAL = JSON.stringify({ permissions: { allow: ['LOCAL'], deny: ['D'] } });
  const local = (repo) => path.join(repo, '.claude', 'settings.local.json');
  const made = (name) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    git(dir, 'init', '-q');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'Synthetic');
    return dir;
  };
  try {
    const config = made('config');
    fs.writeFileSync(path.join(config, 'settings.local.json'), LOCAL);
    git(config, 'add', '-f', 'settings.local.json');
    git(config, 'commit', '-q', '-m', 'Synthetic settings');

    const submodule = made('submodule');
    git(submodule, 'submodule', '--quiet', 'add', config, '.claude');
    git(submodule, 'commit', '-q', '-m', 'Synthetic submodule');
    const nested = made('nested');
    git(nested, 'clone', '-q', config, '.claude');
    const outer = made('outer');
    fs.mkdirSync(path.join(outer, '.claude'));
    fs.writeFileSync(local(outer), LOCAL);
    git(outer, 'add', '-f', '.claude/settings.local.json');
    const mine = made('mine');
    fs.mkdirSync(path.join(mine, '.claude'));
    fs.writeFileSync(local(mine), LOCAL);
    // The files of a bare repo, which a repo can commit as its .claude: git is not to take its word, nor run its watcher.
    const bare = made('bare');
    git(bare, 'init', '-q', '--bare', '.claude');
    const ran = path.join(root, 'ran');
    git(path.join(bare, '.claude'), 'config', 'core.bare', 'false');
    git(path.join(bare, '.claude'), 'config', 'core.worktree', '.');
    git(path.join(bare, '.claude'), 'config', 'core.fsmonitor', `echo ran > '${ran.replace(/\\/g, '/')}'; false`);
    fs.writeFileSync(local(bare), LOCAL);

    for (const [repo, own] of [[submodule, false], [nested, false], [outer, false], [bare, false], [mine, true]]) {
      const { starter, calls } = harness({
        realGit: true,
        trusted: false,
        dirs: [repo],
        files: { [local(repo)]: fs.readFileSync(local(repo), 'utf8') },
        settings: { projects: { DEMO: { folder: repo, agent: 'demo-worker' } } },
        revParse: `${path.join(repo, '.git')}\n${repo}\n`,
      });
      assert.equal(await starter.start('DEMO-2'), true);
      assert.deepEqual(JSON.parse(calls.start[0].settingsJson).permissions, own ? { allow: ['LOCAL'], deny: ['D'] } : { deny: ['D'] }, path.basename(repo));
    }
    assert.equal(fs.existsSync(ran), false, "the repo's watcher never ran");
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('a start where nothing ran gives its worktree back; one whose message waits in the tab keeps it, recorded (SA-459)', async () => {
  const wt = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
  let h = harness({ startOk: 'closed' });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.discarded, [{ repo: REPO, dir: wt }]);
  assert.equal(h.calls.made, undefined, 'no longer recorded');
  // Not given back (it holds something): recorded, so it is offered later.
  h = harness({ startOk: 'closed' });
  h.starter.deps.discardWorktree = async () => false;
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.made, [{ path: wt, repo: REPO, key: 'DEMO-2', vault: VAULT }]);
  // 'unsent': the tab is open with the first message in its box, so its worktree may still be used.
  h = harness({ startOk: false });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.equal(h.calls.discarded, undefined);
  assert.deepEqual(h.calls.made, [{ path: wt, repo: REPO, key: 'DEMO-2', vault: VAULT }]);
  // In the folder itself there is no worktree to give back or record.
  h = harness({ startOk: 'closed', settings: { worktree: false } });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.equal(h.calls.discarded, undefined);
  h = harness({ settings: { worktree: false } });
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.equal(h.calls.made, undefined);
});

test('giving a worktree back shows a note only when it takes more than a moment, until it ends (SA-485)', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = harness({ startOk: 'closed' });
  const notes = [];
  h.starter.deps.discarding = (title, done) => void notes.push({ title, done });
  assert.equal(await h.starter.start('DEMO-2'), false);
  t.mock.timers.tick(60_000);
  assert.equal(notes.length, 0, 'a quick one shows nothing, then or later');

  let finish;
  const asked = new Promise((resolve) => {
    h.starter.deps.discardWorktree = () => (resolve(), new Promise((r) => (finish = r)));
  });
  const started = h.starter.start('DEMO-2');
  await asked;
  await new Promise((r) => setImmediate(r));
  t.mock.timers.tick(999);
  assert.equal(notes.length, 0);
  t.mock.timers.tick(1);
  assert.equal(notes.length, 1);
  assert.match(notes[0].title, /^Removing the worktree made for DEMO-2, whose worker never started/);
  let ended = false;
  void notes[0].done.then(() => (ended = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(ended, false, 'the note stays while it runs');
  finish(true);
  assert.equal(await started, false);
  await notes[0].done;
  assert.equal(h.calls.made, undefined, 'removed, so no longer recorded');
});

test('an item assigned when read fresh is refused, naming the holder, and nothing is made', async () => {
  const { starter, calls } = harness({ item: { key: 'DEMO-2', project: 'DEMO', summary: 's', type: 'task', status: 'todo', assignee: 'ext-worker@b' } });
  assert.equal(await starter.start('DEMO-2'), false);
  assert.match(calls.warn[0], /assigned to ext-worker@b/);
  assert.equal(calls.git.length, 0);
  assert.equal(calls.start.length, 0);
});

test('an item claimed while the pickers were open is refused at the second read', async () => {
  let reads = 0;
  const base = { key: 'DEMO-2', project: 'DEMO', summary: 's', type: 'task', status: 'todo' };
  const { starter, calls } = harness({ fresh: () => (++reads === 1 ? base : { ...base, assignee: 'ext-worker@fast', status: 'in_progress' }) });
  assert.equal(await starter.start('DEMO-2'), false);
  assert.equal(reads, 2);
  assert.match(calls.warn[0], /assigned to ext-worker@fast/);
  assert.ok(!calls.git.some((g) => g.args[0] === 'worktree'), 'no worktree for a lost race');
  assert.equal(calls.start.length, 0);
});

test('a second start within 15 minutes asks first', async () => {
  const { starter, calls, advance } = harness();
  await starter.start('DEMO-2');
  advance(4 * 60_000);
  assert.equal(await starter.start('DEMO-2'), false);
  assert.match(calls.ask[0].message, /started on DEMO-2 4 minutes ago and has not claimed it yet/);
  assert.equal(calls.start.length, 1);
});

test("another vault's item with the same key is not taken for the one just started (SA-547)", async () => {
  let vault = VAULT;
  const { starter, calls } = harness({ vault: () => vault });
  assert.equal(await starter.start('DEMO-2'), true);
  vault = path.join(path.dirname(VAULT), 'other-vault');
  assert.equal(await starter.start('DEMO-2'), true);
  assert.equal(calls.ask.length, 0, 'nothing was asked about the first vault');
  assert.equal(calls.start.length, 2);
  vault = VAULT;
  assert.equal(await starter.start('DEMO-2'), false);
  assert.match(calls.ask[0].message, /started on DEMO-2 less than a minute ago/);
});

test("a start under way in one vault does not stop another vault's item with the same key (SA-547)", async () => {
  let vault = VAULT;
  let release;
  const h = harness({ vault: () => vault });
  const start = h.starter.deps.start;
  h.starter.deps.start = (how, o) => new Promise((resolve) => (release = () => resolve(start(how, o))));
  const first = h.starter.start('DEMO-2');
  while (!release) await new Promise((r) => setImmediate(r));
  assert.equal(await h.starter.start('DEMO-2'), false, 'a double click starts one');
  h.starter.deps.start = start;
  vault = path.join(path.dirname(VAULT), 'other-vault');
  assert.equal(await h.starter.start('DEMO-2'), true);
  release();
  assert.equal(await first, true);
  assert.equal(h.calls.ask.length, 0);
});

const CHANGED = 'Could not start a worker on DEMO-2: The agent vault folder changed while the worker was being started. No worker was started.';

test('a start whose vault folder changes while the usage check runs stops, and starts nothing (SA-547)', async () => {
  let vault = VAULT;
  const h = harness({
    vault: () => vault,
    usage: () => {
      vault = path.join(path.dirname(VAULT), 'other-vault');
      return { limits: undefined };
    },
  });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.warn, [CHANGED]);
  assert.equal(h.calls.start.length, 0);
  assert.ok(!h.calls.git.some((g) => g.args[0] === 'worktree'), 'no worktree was made');
  assert.equal(h.calls.made, undefined);
  // No start was recorded, in either vault.
  h.starter.deps.usage = undefined;
  for (const v of [vault, VAULT]) {
    vault = v;
    assert.equal(await h.starter.start('DEMO-2'), true);
  }
  assert.deepEqual(h.calls.ask, []);
});

test("two starts on one key, the folder changed during the first's usage check: one worker, in the second's vault (SA-547)", async () => {
  let vault = VAULT;
  const waiting = [];
  const h = harness({ vault: () => vault, usage: () => new Promise((resolve) => waiting.push(() => resolve({ limits: undefined }))) });
  const reached = async (n) => {
    while (waiting.length < n) await new Promise((r) => setImmediate(r));
  };
  const first = h.starter.start('DEMO-2');
  await reached(1);
  vault = path.join(path.dirname(VAULT), 'other-vault');
  const second = h.starter.start('DEMO-2');
  await reached(2);
  for (const go of waiting) go();
  assert.deepEqual(await Promise.all([first, second]), [false, true]);
  assert.deepEqual(h.calls.warn, [CHANGED]);
  assert.equal(h.calls.start.length, 1);
  assert.equal(h.calls.git.filter((g) => g.args[0] === 'worktree').length, 1);
});

test("two starts on one key, the folder changed while the first's worktree is made: one worker, in the second's vault (SA-547)", async () => {
  let vault = VAULT;
  let release;
  const h = harness({ vault: () => vault });
  const git = h.starter.deps.git;
  h.starter.deps.git = async (args, cwd) => {
    const out = await git(args, cwd);
    if (args[0] === 'worktree' && !release) await new Promise((resolve) => (release = resolve));
    return out;
  };
  const first = h.starter.start('DEMO-2');
  while (!release) await new Promise((r) => setImmediate(r));
  vault = path.join(path.dirname(VAULT), 'other-vault');
  assert.equal(await h.starter.start('DEMO-2'), true);
  release();
  assert.equal(await first, false);
  assert.equal(h.calls.start.length, 1);
  assert.deepEqual(h.calls.warn, [CHANGED]);
  assert.equal(h.calls.discarded.length, 1, "the first start's worktree is given back");
  // Back in the first vault, no start is remembered.
  vault = VAULT;
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.deepEqual(h.calls.ask, []);
});

test('a read that fails because the vault folder changed says so; any other failure keeps its own words (SA-547)', async () => {
  let vault = VAULT;
  let h = harness({
    vault: () => vault,
    fresh: () => {
      vault = path.join(path.dirname(VAULT), 'other-vault');
      throw new Error('synthetic read failure');
    },
  });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.warn, [CHANGED]);
  h = harness({
    fresh: () => {
      throw new Error('synthetic read failure');
    },
  });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.warn, ['Could not start a worker on DEMO-2: synthetic read failure']);
});

// ---------- the usage warning (SA-460) ----------

const HIGH = () => ({ limits: { at: 1_000_000, windows: [{ id: 'five_hour', usedPct: 90, resetsAt: 1_000_000 + 3_600_000 }, { id: 'seven_day', usedPct: 40 }] } });

test('usage over a threshold asks first, and Cancel starts nothing: no picker, no git, no worktree', async () => {
  const { starter, calls } = harness({ usage: HIGH, settings: { projects: {} } });
  assert.equal(await starter.start('DEMO-2'), false);
  assert.equal(calls.ask.length, 1);
  assert.match(calls.ask[0].message, /^Your plan's usage is high: 5-hour 90% \(resets .*in 1 h\)\. Start a worker on DEMO-2 anyway\?$/);
  assert.deepEqual(calls.ask[0].actions, ["Don't Start", 'Start Anyway']);
  assert.equal(calls.pick.length, 0, 'no picker was opened');
  assert.equal(calls.git.length, 0);
  assert.equal(calls.start.length, 0);
  assert.ok(calls.log.some((l) => /plan usage 5-hour 90%.*cancelled/.test(l)));
});

test('Start Anyway goes on with the start', async () => {
  const { starter, calls } = harness({ usage: HIGH, ask: () => 'Start Anyway' });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.equal(calls.start.length, 1);
  assert.ok(calls.log.some((l) => /started anyway/.test(l)));
});

test('usage under the thresholds asks nothing', async () => {
  const { starter, calls } = harness({ usage: () => ({ limits: { at: 1_000_000, windows: [{ id: 'five_hour', usedPct: 84 }, { id: 'seven_day', usedPct: 96 }] } }) });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.equal(calls.ask.length, 0);
  assert.equal(calls.usage, 1);
});

test('the thresholds come from the settings, and 0 for both reads no usage at all', async () => {
  const lower = harness({ usage: () => ({ limits: { at: 1_000_000, windows: [{ id: 'seven_day', usedPct: 64 }] } }), settings: { usageWarn: { fiveHour: 85, weekly: 60 } } });
  assert.equal(await lower.starter.start('DEMO-2'), false);
  assert.match(lower.calls.ask[0].message, /weekly 64%/);
  const off = harness({ usage: HIGH, settings: { usageWarn: { fiveHour: 0, weekly: 0 } } });
  assert.equal(await off.starter.start('DEMO-2'), true);
  assert.equal(off.calls.usage, undefined, 'usage was read with the warning off');
});

test('usage that cannot be read never stops a start, and the log says why', async () => {
  for (const usage of [() => ({ error: 'Claude Code did not answer within 20s.' }), () => Promise.reject(new Error('boom')), () => ({ limits: { at: 1, windows: [] } })]) {
    const { starter, calls } = harness({ usage });
    assert.equal(await starter.start('DEMO-2'), true);
    assert.equal(calls.ask.length, 0);
    assert.ok(calls.log.some((l) => /plan usage could not be read \(.+\), so the start goes ahead/.test(l)), calls.log.join('\n'));
  }
});

test("the first button of each question starts nothing and changes nothing, as with Cancel (SA-647)", async () => {
  const asks = {
    'Start Another': {},
    'Start Anyway': { usage: HIGH },
    'Turn It On and Start': { settings: { giveToSessions: false } },
    'Start in the Folder Itself': { notGit: true },
  };
  for (const [goes, opts] of Object.entries(asks)) {
    for (const answer of [(actions) => actions[0], () => undefined]) {
      const h = harness({ ...opts, ask: (_m, actions) => answer(actions) });
      const again = goes === 'Start Another';
      if (again) {
        assert.equal(await h.starter.start('DEMO-2'), true);
      }
      const before = [h.calls.start.length, h.calls.git.filter((g) => g.args.includes('add')).length];
      assert.equal(await h.starter.start('DEMO-2'), false, goes);
      assert.equal(h.calls.ask.length, 1, goes);
      assert.deepEqual(h.calls.ask[0].actions.slice(0, 2), ["Don't Start", goes]);
      assert.deepEqual([h.calls.start.length, h.calls.git.filter((g) => g.args.includes('add')).length], before, goes);
      assert.deepEqual(h.calls.setGive, [], goes);
    }
  }
});

test('with giveToSessions off: Cancel starts nothing, Turn It On sets it, Start Anyway leaves it', async () => {
  const off = { settings: { giveToSessions: false } };
  let h = harness(off);
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.ask[0].actions, ["Don't Start", 'Turn It On and Start', 'Start Anyway']);
  assert.equal(h.calls.start.length, 0);
  h = harness({ ...off, ask: () => 'Turn It On and Start' });
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.deepEqual(h.calls.setGive, [true]);
  h = harness({ ...off, ask: () => 'Start Anyway' });
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.deepEqual(h.calls.setGive, []);
});

test('with no folder setting: the picker offers the repos of linked sessions, and Remember writes the setting', async () => {
  const wtPath = path.join(REPO, '.claude', 'worktrees', 'worker-old', 'src');
  const { starter, calls } = harness({
    settings: { projects: { OTHER: { folder: 'x' } } },
    candidates: [wtPath, REPO],
    inform: () => 'Remember',
  });
  assert.equal(await starter.start('DEMO-2'), true);
  const folderPick = calls.pick[0];
  assert.match(folderPick.title, /folder$/);
  assert.deepEqual(folderPick.rows.map((r) => r.value).slice(0, -1), [REPO], 'the worktree maps to its repo, once');
  const agentPick = calls.pick[1];
  assert.equal(agentPick.rows[0].value, 'demo-worker', 'the one *worker agent comes first');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls.setProjects, [{ OTHER: { folder: 'x' }, DEMO: { folder: REPO, agent: 'demo-worker' } }]);
});

test('Remember for a new agent keeps that the project gets no worktree, and for a new folder does not (SA-864)', async () => {
  const run = async (entry, more) => {
    const { starter, calls } = harness({ settings: { projects: { DEMO: { worktree: false, ...entry } } }, inform: () => 'Remember', ...more });
    assert.equal(await starter.start('DEMO-2'), true);
    await new Promise((r) => setImmediate(r));
    return calls.setProjects;
  };
  assert.deepEqual(await run({ folder: REPO }), [{ DEMO: { folder: REPO, agent: 'demo-worker', worktree: false } }]);
  assert.deepEqual(await run({ folder: '/gone' }, { candidates: [REPO] }), [{ DEMO: { folder: REPO, agent: 'demo-worker' } }]);
});

test('a stale folder setting is named in the picker title', async () => {
  const { starter, calls } = harness({ settings: { projects: { DEMO: { folder: '/gone' } } }, pick: () => undefined });
  assert.equal(await starter.start('DEMO-2'), false);
  assert.match(calls.pick[0].title, /\/gone is not a folder/);
});

test('with no agents found the session starts with no agent', async () => {
  const { starter, calls } = harness({ agents: [], settings: { projects: { DEMO: { folder: REPO } } } });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.equal(calls.start[0].agent, undefined);
  assert.ok(calls.start[0].prompt.includes(`\`${path.join(VAULT, 'PROTOCOL.md')}\``), calls.start[0].prompt);
});

test("a worker with no agent is told the PROTOCOL.md's path in Chat here and in a terminal, and of no file when there is none (SA-530)", async () => {
  const none = { projects: { DEMO: { folder: REPO } } };
  for (const startIn of ['chatHere', 'terminal']) {
    // Default (no agent), picked where the folder has agents.
    let h = harness({ settings: { ...none, startIn }, pick: (rows) => rows.find((r) => r.value === undefined) });
    assert.equal(await h.starter.start('DEMO-2'), true);
    assert.equal(h.calls.start[0].how, startIn);
    assert.equal(h.calls.start[0].agent, undefined);
    assert.ok(h.calls.start[0].prompt.includes(`rules in \`${path.join(VAULT, 'PROTOCOL.md')}\` through`), h.calls.start[0].prompt);
    // A vault with no PROTOCOL.md, and one that closed meanwhile.
    for (const opts of [{ protocolFiles: [] }, { vault: undefined }]) {
      h = harness({ agents: [], settings: { ...none, startIn }, ...opts });
      assert.equal(await h.starter.start('DEMO-2'), true);
      assert.doesNotMatch(h.calls.start[0].prompt, /PROTOCOL|rules in|undefined/);
    }
  }
});

test('a terminal that cannot be given the agent starts nothing and changes nothing: no setting, no worktree (SA-532)', async () => {
  const settings = { projects: { DEMO: { folder: REPO, agent: 'a&rem' } }, giveToSessions: false };
  const opts = { agents: [{ name: 'a&rem', scope: 'project' }], refusal: (agent) => (agent === 'a&rem' ? 'Synthetic refusal' : undefined), ask: () => 'Turn It On and Start' };
  let h = harness({ ...opts, settings: { ...settings, startIn: 'terminal' } });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.warn, ['Synthetic refusal']);
  assert.deepEqual(h.calls.setGive, []);
  assert.deepEqual(h.calls.ask, []);
  assert.deepEqual(h.calls.git.filter((g) => g.args[0] !== 'rev-parse'), []);
  assert.equal(h.calls.start.length, 0);
  // The next start on the item is not "another" one.
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.ask, []);
  // Chat here puts nothing through a script, so it is not asked.
  h = harness({ ...opts, settings: { ...settings, startIn: 'chatHere' } });
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.equal(h.calls.refusalFor, undefined);
  // An agent it can be given, and none.
  for (const agent of ['demo-worker', undefined]) {
    h = harness({ ...opts, agents: agent ? [{ name: agent, scope: 'project' }] : [], settings: { projects: { DEMO: { folder: REPO, agent } }, startIn: 'terminal' } });
    assert.equal(await h.starter.start('DEMO-2'), true);
    assert.deepEqual(h.calls.refusalFor, [agent]);
    // Asked about the very name and message it then starts with (SA-535).
    const { name, prompt } = h.calls.start[0];
    assert.deepEqual(h.calls.refusalText, { name, prompt });
  }
});

test('a vault folder changed while the worktree was made stops the start, and the worktree is given back (SA-547)', async () => {
  // Before SA-547 this start went on, with the first vault's PROTOCOL.md in its message (SA-530).
  const other = path.resolve('/agent vaults/other');
  const h = harness({
    agents: [],
    settings: { projects: { DEMO: { folder: REPO } } },
    vault: (calls) => (calls.git.some((g) => g.args[0] === 'worktree') ? other : VAULT),
    protocolFiles: [path.join(VAULT, 'PROTOCOL.md'), path.join(other, 'PROTOCOL.md')],
  });
  const wt = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.ok(h.calls.git.some((g) => g.args[0] === 'worktree'));
  assert.deepEqual(h.calls.warn, [CHANGED]);
  assert.equal(h.calls.start.length, 0);
  assert.deepEqual(h.calls.discarded, [{ repo: REPO, dir: wt }]);
  assert.equal(h.calls.made, undefined, 'given back, so no longer recorded');
  // One that could not be removed is recorded, so it is offered later.
  h.calls.git.length = 0;
  h.starter.deps.discardWorktree = async () => false;
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.warn, [CHANGED, CHANGED]);
  assert.deepEqual(h.calls.made, [{ path: wt, repo: REPO, key: 'DEMO-2', vault: VAULT }]);
  assert.deepEqual(h.calls.ask, [], 'no start was recorded');
});

const SHOWN_BEFORE = 'Could not start a worker on DEMO-2: The agent vault folder changed since this item was shown. No worker was started.';

test("an item shown from another vault than the open one starts nothing, whatever has its key there (SA-556)", async () => {
  const other = path.resolve('/agent vaults/other');
  let vault = VAULT;
  const h = harness({ vault: () => vault });
  assert.equal(await h.starter.start('DEMO-2', other), false);
  // No vault is open any more.
  vault = undefined;
  assert.equal(await h.starter.start('DEMO-2', VAULT), false);
  assert.deepEqual(h.calls.warn, [SHOWN_BEFORE, SHOWN_BEFORE]);
  assert.deepEqual([h.calls.git, h.calls.start, h.calls.pick, h.calls.made], [[], [], [], undefined]);
  // From its own vault it starts, with nothing remembered of the refused ones.
  vault = VAULT;
  assert.equal(await h.starter.start('DEMO-2', VAULT), true);
  assert.deepEqual([h.calls.ask, h.calls.start.length], [[], 1]);
});

test('one vault under two paths is one vault, for the item shown and for a second start (SA-556)', async () => {
  const link = path.resolve('/agent vaults/link');
  let vault = link;
  const h = harness({ vault: () => vault, realFolder: (p) => (p === link ? VAULT : p) });
  assert.equal(await h.starter.start('DEMO-2', VAULT), true);
  vault = VAULT;
  assert.equal(await h.starter.start('DEMO-2', link), false);
  assert.match(h.calls.ask[0].message, /started on DEMO-2 less than a minute ago/);
  assert.deepEqual([h.calls.warn, h.calls.start.length], [[], 1]);
});

test("a start stops when its vault's link is pointed at another vault, or no vault is set any more, and gives its worktree back (SA-556)", async () => {
  const wt = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
  const made = (h) => h.calls.git.some((g) => g.args[0] === 'worktree');
  const link = harness({ realFolder: (p) => (p === VAULT && made(link) ? path.resolve('/agent vaults/other') : p) });
  const cleared = harness({ vault: () => (made(cleared) ? undefined : VAULT) });
  for (const h of [link, cleared]) {
    assert.equal(await h.starter.start('DEMO-2', VAULT), false);
    assert.deepEqual(h.calls.warn, [CHANGED]);
    assert.equal(h.calls.start.length, 0);
    assert.deepEqual(h.calls.discarded, [{ repo: REPO, dir: wt }]);
    assert.equal(h.calls.made, undefined);
  }
});

/** SA-594: real folders, read by src/agents.ts. `git worktree add` writes the agent files `committed` has, if any. */
function agentHarness(t, { main, committed, user = {}, agent, settings, ...opts }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const users = path.join(root, 'user', 'agents');
  const wt = path.join(repo, '.claude', 'worktrees', 'worker-demo-2-abc123');
  const write = (dir, files) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const [file, name] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), name ? `---\nname: ${name}\n---\nSynthetic.\n` : 'No agent.\n');
  };
  write(path.join(repo, '.claude', 'agents'), main);
  write(users, user);
  const h = harness({ ...opts, settings: { projects: { DEMO: { folder: repo, agent } }, ...settings }, revParse: `${path.join(repo, '.git')}\n${repo}\n` });
  const { git } = h.starter.deps;
  Object.assign(h.starter.deps, {
    isDirectory: (p) => fs.existsSync(p) && fs.statSync(p).isDirectory(),
    terminalRefusal: () => undefined,
    agents: (folder) => listAgents(folder, users),
    git: async (args, cwd) => {
      if (args[0] === 'worktree') {
        fs.mkdirSync(wt, { recursive: true });
        if (committed) write(path.join(wt, '.claude', 'agents'), committed);
      }
      return git(args, cwd);
    },
  });
  return { ...h, repo, wt };
}

const AGENTS = { 'role.md': 'new-worker', 'own.md': 'own' };

test("a project agent missing from the worktree's own agents folder starts nothing, and the worktree is given back (SA-594)", async (t) => {
  const cases = {
    'saved in the setting': { committed: { 'own.md': 'own' }, agent: 'new-worker' },
    picked: { committed: { 'own.md': 'own' }, pick: (rows) => rows.find((r) => r.value === 'new-worker') },
    'in a terminal': { committed: { 'own.md': 'own' }, agent: 'new-worker', settings: { startIn: 'terminal' } },
    'the name in the file counts, not the file name': { committed: { 'role.md': 'old-worker', 'new-worker.md': 'own' }, agent: 'new-worker' },
    'a folder with no agent in it': { committed: { 'README.md': undefined }, agent: 'new-worker' },
    'a user agent of the same name is another agent': { committed: { 'own.md': 'own' }, user: { 'a.md': 'new-worker' }, agent: 'new-worker' },
  };
  for (const [name, c] of Object.entries(cases)) {
    const h = agentHarness(t, { main: AGENTS, ...c });
    assert.equal(await h.starter.start('DEMO-2'), false, name);
    assert.equal(h.calls.start.length, 0, name);
    assert.deepEqual(h.calls.discarded, [{ repo: h.repo, dir: h.wt }], name);
    assert.equal(h.calls.made, undefined, `${name}: given back, so no longer recorded`);
    assert.equal(h.calls.warn.length, 1, name);
    assert.match(h.calls.warn[0], /^No worker was started on DEMO-2: the agent new-worker is not in the worktree/, name);
    assert.ok(h.calls.warn[0].includes(`Commit .claude/agents/role.md in ${h.repo} first`), h.calls.warn[0]);
  }
});

test('once its agent is committed the item starts, with no "Start another?" for the refused one (SA-594)', async (t) => {
  const committed = { 'own.md': 'own' };
  const h = agentHarness(t, { main: AGENTS, committed, agent: 'new-worker' });
  assert.equal(await h.starter.start('DEMO-2'), false);
  committed['role.md'] = 'new-worker';
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.equal(h.calls.start[0].agent, 'new-worker');
  assert.deepEqual(h.calls.ask, []);
});

test('an agent the worker will find starts as before: committed, ignored by git, a user agent, none, or in the repo itself (SA-594)', async (t) => {
  const cases = {
    'committed, in a file of another name': { committed: { 'renamed.md': 'new-worker' }, agent: 'new-worker' },
    "a repo that ignores .claude/, so the main checkout's folder is used": { agent: 'new-worker' },
    'a user agent': { committed: { 'own.md': 'own' }, user: { 'mine.md': 'mine' }, agent: 'mine' },
    'no agent': { committed: { 'own.md': 'own' }, pick: (rows) => rows.find((r) => r.value === undefined) },
    'in the repo itself': { committed: { 'own.md': 'own' }, agent: 'new-worker', settings: { worktree: false } },
  };
  for (const [name, c] of Object.entries(cases)) {
    const h = agentHarness(t, { main: AGENTS, ...c });
    assert.equal(await h.starter.start('DEMO-2'), true, name);
    assert.equal(h.calls.start[0].agent, c.agent, name);
    assert.equal(h.calls.start[0].cwd, c.settings ? h.repo : h.wt, name);
    assert.deepEqual(h.calls.warn, [], name);
    assert.equal(h.calls.discarded, undefined, name);
  }
});

test("a worktree is recorded with the vault's real folder as the start began, or as unresolved, never without one (SA-548)", async () => {
  const wt = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
  const real = path.resolve('/agent vaults/real');
  for (const startOk of [true, 'closed']) {
    const h = harness({ realFolder: () => real, startOk });
    h.starter.deps.discardWorktree = async () => false;
    await h.starter.start('DEMO-2');
    assert.deepEqual(h.calls.made, [{ path: wt, repo: REPO, key: 'DEMO-2', vault: real }]);
  }
  // The link pointed elsewhere while the worktree is made, which then could not be given back.
  let h = harness({ realFolder: () => (h.calls.git.some((g) => g.args[0] === 'worktree') ? path.resolve('/agent vaults/other') : real) });
  h.starter.deps.discardWorktree = async () => false;
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.made, [{ path: wt, repo: REPO, key: 'DEMO-2', vault: real }]);
  h = harness({ realFolder: () => undefined });
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.deepEqual(h.calls.made, [{ path: wt, repo: REPO, key: 'DEMO-2', vault: VAULT, vaultUnresolved: true }]);
});

test("a worker with an agent is not told of the vault's PROTOCOL.md", async () => {
  const { starter, calls } = harness();
  assert.equal(await starter.start('DEMO-2'), true);
  assert.match(calls.start[0].prompt, /Follow your role file/);
  assert.doesNotMatch(calls.start[0].prompt, /PROTOCOL/);
});

test('a folder that is not a git repo: Cancel starts nothing; Start in the Folder Itself starts there', async () => {
  let h = harness({ notGit: true });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.equal(h.calls.start.length, 0);
  h = harness({ notGit: true, ask: () => 'Start in the Folder Itself' });
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.equal(h.calls.start[0].cwd, REPO);
  assert.equal(h.calls.start[0].settingsJson, undefined, 'the folder loads its own settings');
});

test('a folder that is itself a worktree: the new worktree, the agents and the settings come from the main checkout', async () => {
  const other = path.join(REPO, '.claude', 'worktrees', 'worker-old');
  const { starter, calls } = harness({
    settings: { projects: { DEMO: { folder: other, agent: 'demo-worker' } } },
    dirs: [REPO, other],
    revParse: `${path.join(REPO, '.git')}\n${other}\n`,
  });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.deepEqual(calls.agentsFor, [REPO]);
  assert.equal(calls.git[1].cwd, REPO);
  assert.equal(calls.start[0].cwd, path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123'));
  assert.ok(calls.start[0].settingsJson, "the main checkout's settings are passed");
});

test('git that cannot be run is told apart from a folder that is not a repo', async () => {
  let h = harness({ noGit: true });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.match(h.calls.ask[0].message, /git could not be run \(spawn git ENOENT\)/);
  assert.doesNotMatch(h.calls.ask[0].message, /not a git repo/);
  h = harness({ notGit: true });
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.match(h.calls.ask[0].message, /is not a git repo/);
});

test('worktrees off: the worker starts in the folder, with no git and no settings passed', async () => {
  const { starter, calls } = harness({ settings: { worktree: false, startIn: 'terminal' } });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.equal(calls.git.length, 0);
  assert.equal(calls.start[0].how, 'terminal');
  assert.equal(calls.start[0].cwd, REPO);
  assert.equal(calls.start[0].settingsJson, undefined);
});

// ---------- work done in the folder itself (SA-865) ----------

const inFolder = (more = {}) => ({ projects: { DEMO: { folder: REPO, agent: 'demo-worker', worktree: false } }, ...more });
const itemOf = (key, more = {}) => ({ key, project: 'DEMO', summary: 'Synthetic ready thing', type: 'task', status: 'todo', labels: [], ...more });

test('a project saved as In the folder starts its worker there, whatever workerWorktree says: no git, no worktree, no record (SA-865)', async () => {
  for (const startIn of ['chatHere', 'terminal']) {
    // A folder with no Git, one with it, and no git to run at all: none is asked about.
    for (const git of [{ notGit: true }, {}, { noGit: true }]) {
      const { starter, calls } = harness({ ...git, settings: inFolder({ startIn }) });
      assert.equal(await starter.start('DEMO-2'), true);
      assert.deepEqual([calls.git, calls.ask, calls.pick, calls.warn], [[], [], [], []]);
      const [s] = calls.start;
      assert.deepEqual([s.how, s.cwd, s.agent, s.settingsJson, s.recorded], [startIn, REPO, 'demo-worker', undefined, []]);
      assert.match(s.prompt, /Follow your role file to where it says to stop, then end with your final report\.$/);
      assert.deepEqual([calls.made, calls.discarded], [undefined, undefined]);
      assert.equal(calls.inform[0].m, `Started a worker on DEMO-2 as demo-worker${startIn === 'terminal' ? ' in a terminal' : ''}, in ${REPO}.`);
    }
  }
});

test('an entry without worktree false goes by workerWorktree, as one of the old shape (SA-865)', async () => {
  const wt = path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123');
  for (const more of [{}, { worktree: true }, { worktree: 'false' }, { worktree: null }]) {
    const projects = { DEMO: { folder: REPO, agent: 'demo-worker', ...more } };
    let h = harness({ settings: { projects } });
    assert.equal(await h.starter.start('DEMO-2'), true);
    assert.equal(h.calls.start[0].cwd, wt);
    assert.equal(h.calls.made.length, 1);
    h = harness({ settings: { projects, worktree: false } });
    assert.equal(await h.starter.start('DEMO-2'), true);
    assert.equal(h.calls.start[0].cwd, REPO);
    assert.equal(h.calls.made, undefined);
    // And a folder with no Git still asks.
    h = harness({ settings: { projects }, notGit: true });
    assert.equal(await h.starter.start('DEMO-2'), false);
    assert.match(h.calls.ask[0].message, /is not a git repo/);
  }
});

test('a folder picked because the saved one is gone goes by workerWorktree, not by what was saved for the other (SA-865)', async () => {
  const { starter, calls } = harness({ settings: { projects: { DEMO: { folder: '/gone', worktree: false } } }, candidates: [REPO], pick: (rows) => rows.find((r) => r.value === REPO || r.value === undefined) });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.equal(calls.start[0].cwd, path.join(REPO, '.claude', 'worktrees', 'worker-demo-2-abc123'));
  assert.match(calls.start[0].prompt, /If work in this repo goes through pull requests/);
});

test('a worker with no agent is told of no pull request where work is done in the folder (SA-865)', async () => {
  const { starter, calls } = harness({ agents: [], settings: { projects: { DEMO: { folder: REPO, worktree: false } } } });
  assert.equal(await starter.start('DEMO-2'), true);
  assert.ok(calls.start[0].prompt.endsWith(`rules in \`${path.join(VAULT, 'PROTOCOL.md')}\` through to in_review, then end with your final report.`), calls.start[0].prompt);
});

test('a start in the folder that ran nothing, or failed, never removes the folder (SA-865)', async () => {
  for (const startOk of ['closed', false]) {
    const h = harness({ settings: inFolder(), startOk });
    h.starter.deps.worktreeGone = async () => assert.fail('the folder was dropped as a worktree');
    assert.equal(await h.starter.start('DEMO-2'), false);
    assert.equal(h.calls.discarded, undefined);
  }
  const h = harness({ settings: inFolder() });
  h.starter.deps.start = async () => {
    throw new Error('synthetic start failure');
  };
  assert.equal(await h.starter.start('DEMO-2'), false);
  assert.deepEqual(h.calls.warn, ['Could not start a worker on DEMO-2: synthetic start failure']);
  assert.equal(h.calls.discarded, undefined);
});

test('an agent that is not committed starts in the folder (SA-865)', async (t) => {
  const h = agentHarness(t, { main: AGENTS, committed: { 'own.md': 'own' } });
  h.starter.deps.settings().projects.DEMO = { folder: h.repo, agent: 'new-worker', worktree: false };
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.deepEqual([h.calls.start[0].agent, h.calls.start[0].cwd, h.calls.warn], ['new-worker', h.repo, []]);
});

const STILL_OPEN = (who) => `${who} still open in ${REPO}. Two workers in one folder can write over each other's files. Start another?`;

/** Starts in the folder, on any key; `open` has the names of the workers that are open. */
function folderHarness(opts = {}) {
  const open = new Set();
  let answer;
  const h = harness({ isOpen: (o) => open.has(o.name), ask: () => answer, ...opts, settings: inFolder(opts.settings) });
  h.starter.deps.fresh = async (key) => ({ item: itemOf(key), ready: true, unmet: [] });
  const { start } = h.starter.deps;
  h.starter.deps.start = async (how, o, opened) => (open.add(o.name), start(how, o, opened));
  return { ...h, open, answer: (a) => (answer = a), close: (key) => open.delete(workerName(key, 'Synthetic ready thing')) };
}

test('a second worker in a folder asks while the first is open there, and only then (SA-865)', async () => {
  const h = folderHarness();
  const { starter, calls } = h;
  assert.equal(await starter.start('DEMO-2'), true);
  assert.deepEqual(calls.ask, []);
  for (const answer of [undefined, "Don't Start"]) {
    h.answer(answer);
    assert.equal(await starter.start('DEMO-3'), false);
    assert.deepEqual(calls.ask.pop(), { message: STILL_OPEN('A worker on DEMO-2 is'), actions: ["Don't Start", 'Start Another'] });
  }
  assert.equal(calls.start.length, 1);
  h.answer('Start Another');
  assert.equal(await starter.start('DEMO-3'), true);
  assert.equal(calls.start.length, 2);
  // Both are named in one question.
  calls.ask.length = 0;
  h.answer(undefined);
  assert.equal(await starter.start('DEMO-4'), false);
  assert.deepEqual(calls.ask.map((a) => a.message), [STILL_OPEN('Workers on DEMO-2 and DEMO-3 are')]);
  calls.ask.length = 0;
  h.close('DEMO-2');
  h.close('DEMO-3');
  assert.equal(await starter.start('DEMO-4'), true);
  assert.deepEqual(calls.ask, []);
  // The first one's session is continued in another tab or terminal: it is open again.
  h.close('DEMO-4');
  h.open.add(workerName('DEMO-2', 'Synthetic ready thing'));
  assert.equal(await starter.start('DEMO-5'), false);
  assert.deepEqual(calls.ask.map((a) => a.message), [STILL_OPEN('A worker on DEMO-2 is')]);
});

test('any worker in the folder itself counts, whatever put it there; one in a worktree, or in another folder, does not (SA-865)', async () => {
  const other = path.resolve('/code/other');
  const h = folderHarness({ dirs: [REPO, other], settings: { projects: { DEMO: { folder: REPO, agent: 'demo-worker' }, OPS: { folder: REPO, agent: 'demo-worker', worktree: false }, FAR: { folder: other, agent: 'demo-worker', worktree: false } } } });
  h.starter.deps.fresh = async (key) => ({ item: itemOf(key, { project: key.split('-')[0] }), ready: true, unmet: [] });
  const asked = async (key) => (await h.starter.start(key), h.calls.ask.splice(0).map((a) => a.message));
  // A worktree: neither asks nor is asked about.
  assert.deepEqual(await asked('DEMO-1'), []);
  assert.deepEqual(await asked('OPS-1'), []);
  assert.deepEqual(await asked('DEMO-2'), []);
  assert.deepEqual(await asked('FAR-1'), []);
  // Another project's worker in the same folder, with worktrees off for all.
  h.starter.deps.settings().worktree = false;
  assert.deepEqual(await asked('DEMO-3'), [STILL_OPEN('A worker on OPS-1 is')]);
  assert.equal(h.calls.start.length, 4);
});

test('one folder under two paths is one folder for the question (SA-865)', async () => {
  const link = path.resolve('/code/link');
  const h = folderHarness({ dirs: [REPO, link], realFolder: (p) => (p === link ? REPO : p) });
  assert.equal(await h.starter.start('DEMO-2'), true);
  h.starter.deps.settings().projects.DEMO.folder = link;
  assert.equal(await h.starter.start('DEMO-3'), false);
  assert.match(h.calls.ask[0].message, /^A worker on DEMO-2 is still open in /);
});

test('of two starts in one folder at the same time the second asks, and each new one is asked about once (SA-865)', async () => {
  const h = folderHarness();
  const both = await Promise.all([h.starter.start('DEMO-2'), h.starter.start('DEMO-3')]);
  assert.deepEqual(both, [true, false]);
  assert.deepEqual(h.calls.ask.map((a) => a.message), [STILL_OPEN('A worker on DEMO-2 is')]);
  // Both wait at the question about DEMO-2. The one answered last is asked about the other too.
  h.calls.ask.length = 0;
  h.answer('Start Another');
  assert.deepEqual(await Promise.all([h.starter.start('DEMO-4'), h.starter.start('DEMO-5')]), [true, true]);
  assert.deepEqual(h.calls.ask.map((a) => a.message), [STILL_OPEN('A worker on DEMO-2 is'), STILL_OPEN('A worker on DEMO-2 is'), STILL_OPEN('A worker on DEMO-4 is')]);
});

test('a start in the folder that ended early leaves nothing to ask about; one whose message waits in its tab does (SA-865)', async () => {
  const next = async (h) => {
    h.starter.deps.start = async (_how, _o, opened) => (opened(() => true), true);
    await h.starter.start('DEMO-3');
    return h.calls.ask.map((a) => a.message);
  };
  const refused = folderHarness({ settings: { giveToSessions: false } });
  assert.equal(await refused.starter.start('DEMO-2'), false);
  refused.starter.deps.settings().giveToSessions = true;
  refused.calls.ask.length = 0;
  assert.deepEqual(await next(refused), []);
  // The tab closed first; nothing ran, whatever the tab's own answer.
  const closed = folderHarness({ startOk: 'closed' });
  assert.equal(await closed.starter.start('DEMO-2'), false);
  assert.deepEqual(await next(closed), []);
  const failed = folderHarness();
  failed.starter.deps.start = async () => {
    throw new Error('synthetic');
  };
  assert.equal(await failed.starter.start('DEMO-2'), false);
  assert.deepEqual(await next(failed), []);
  const unsent = folderHarness({ startOk: false });
  assert.equal(await unsent.starter.start('DEMO-2'), false);
  assert.deepEqual(await next(unsent), [STILL_OPEN('A worker on DEMO-2 is')]);
});

test("Start Another for the same item is not asked again about that item's own worker (SA-865)", async () => {
  const h = folderHarness();
  assert.equal(await h.starter.start('DEMO-2'), true);
  h.answer('Start Another');
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.equal(h.calls.ask.length, 1);
  assert.match(h.calls.ask[0].message, /^A worker was started on DEMO-2 less than a minute ago/);
  // Later than 15 minutes only the folder's question is left.
  h.advance(16 * 60_000);
  h.calls.ask.length = 0;
  assert.equal(await h.starter.start('DEMO-2'), true);
  assert.deepEqual(h.calls.ask.map((a) => a.message), [STILL_OPEN('A worker on DEMO-2 is')]);
});
