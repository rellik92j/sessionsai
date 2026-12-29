'use strict';
// What a worker is given of its repo's settings files (SA-608).

const assert = require('node:assert');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { carriedSettings, KNOWN, leftOutLine, leftOutNotice, lostRules, needsManaged, NOT_A_REPOS, overreach, readIfThere, refusedKeys, refusedNotice, repoTrusted, ruleFolder, trustFiles } = require('../out/workerSettings.js');
const { fitted, NEVER_PASSED, SHAPES, shapeOf } = require('../out/workerSettingsShapes.js');
const vaultWorker = require('../out/vaultWorker.js');

const HOME = '/home/demo';
const carry = (shared, local, o = {}) => carriedSettings({ shared, local, trusted: true, localIsOwn: true, terminal: false, home: HOME, worktree: [], ...o });
const keys = (r) => r.leftOut.map((l) => `${l.file}: ${l.key}${l.untilTrusted ? ' (trust)' : ''}`);

test('bypassPermissions and auto are passed on from neither file, trusted or not; the other modes are', () => {
  for (const mode of ['bypassPermissions', 'auto', 'BypassPermissions']) {
    const s = { permissions: { defaultMode: mode }, model: 'opus' };
    for (const trusted of [true, false]) {
      let r = carry(s, undefined, { trusted });
      assert.deepEqual(r.settings, { model: 'opus' });
      assert.deepEqual(keys(r), ['settings.json: permissions.defaultMode']);
      r = carry(undefined, s, { trusted });
      assert.deepEqual(r.settings, { model: 'opus' });
      assert.deepEqual(keys(r), ['settings.local.json: permissions.defaultMode']);
    }
  }
  for (const mode of ['default', 'manual', 'plan', 'acceptEdits', 'dontAsk']) {
    const s = { permissions: { defaultMode: mode } };
    assert.deepEqual(carry(s, undefined, { trusted: false }), { settings: s, leftOut: [] });
  }
  // The local file's mode wins even when it is then ignored, so the shared one does not come back; the other way round it does.
  const both = (shared, local) => carry({ permissions: { defaultMode: shared, ask: ['A'] } }, { permissions: { defaultMode: local } });
  assert.deepEqual(both('acceptEdits', 'auto').settings, { permissions: { ask: ['A'] } });
  assert.deepEqual(keys(both('acceptEdits', 'auto')), ['settings.local.json: permissions.defaultMode', 'settings.json: permissions.defaultMode']);
  assert.deepEqual(both('auto', 'acceptEdits').settings, { permissions: { ask: ['A'], defaultMode: 'acceptEdits' } });
});

test('allow rules and directories of the repo wait for its trust; ask and deny rules and hooks never do', () => {
  const hooks = { PreToolUse: [{ hooks: [{ type: 'command', command: 'one' }] }] };
  const s = { permissions: { allow: ['A'], additionalDirectories: ['../x'], ask: ['B'], deny: ['C'] }, hooks };
  assert.deepEqual(carry(s, undefined), { settings: s, leftOut: [] });
  for (const terminal of [true, false]) {
    const r = carry(s, undefined, { trusted: false, terminal });
    assert.deepEqual(r.settings, { permissions: { ask: ['B'], deny: ['C'] }, hooks });
    assert.deepEqual(keys(r), ['settings.json: permissions.allow (trust)', 'settings.json: permissions.additionalDirectories (trust)']);
  }
  assert.deepEqual(s.permissions.allow, ['A'], 'the input is not changed');
  // The user's own local file needs no trust; one git tracks is the repo's.
  assert.deepEqual(carry(undefined, s, { trusted: false }), { settings: s, leftOut: [] });
  assert.deepEqual(carry(undefined, s, { trusted: false, localIsOwn: false }).settings, { permissions: { ask: ['B'], deny: ['C'] }, hooks });
});

test("a repo's approvals of its own MCP servers and marketplaces wait for its trust", () => {
  const s = { enableAllProjectMcpServers: true, enabledMcpjsonServers: ['a'], disabledMcpjsonServers: ['b'], extraKnownMarketplaces: { m: {} }, attributionProject: 'p' };
  assert.deepEqual(carry(s, undefined).settings, s);
  assert.deepEqual(carry(s, undefined, { trusted: false }).settings, { disabledMcpjsonServers: ['b'] });
  assert.deepEqual(carry({ enableAllProjectMcpServers: false }, undefined, { trusted: false }).settings, { enableAllProjectMcpServers: false });
  // Marketplaces wait in the user's own local file too.
  assert.deepEqual(carry(undefined, s, { trusted: false }).settings, { enableAllProjectMcpServers: true, enabledMcpjsonServers: ['a'], disabledMcpjsonServers: ['b'] });
});

test('in a terminal, which asks about trust, helpers and env of an untrusted repo are not given ahead of the answer', () => {
  const s = { env: { DEMO: '1' }, apiKeyHelper: 'x', awsAuthRefresh: 'x', awsCredentialExport: 'x', gcpAuthRefresh: 'x', otelHeadersHelper: 'x', proxyAuthHelper: 'x', autoMemoryDirectory: 'x', model: 'opus' };
  assert.deepEqual(carry(s, undefined, { trusted: false, terminal: true }).settings, { model: 'opus' });
  assert.deepEqual(carry(s, undefined, { trusted: false }).settings, s, 'Chat here never asks, and Claude Code uses them there');
  assert.deepEqual(carry(s, undefined, { terminal: true }).settings, s);
  assert.deepEqual(carry(undefined, s, { trusted: false, terminal: true }).settings, s, "the user's own file");
  // The user would notice this one gone.
  assert.match(leftOutNotice(carry({ proxyAuthHelper: 'x' }, undefined, { trusted: false, terminal: true }), 'r'), /until you trust the repo in Claude Code: proxyAuthHelper\./);
});

test("keys a repo's file cannot set are left out, at any depth", () => {
  const s = {
    autoMode: { allow: ['x'] },
    skipAutoPermissionPrompt: true,
    processWrapper: 'x',
    allowManagedHooksOnly: true,
    diffTool: 'x',
    permissions: { denyInsteadOfPrompting: true },
    sandbox: { enabled: true, ripgrep: { command: 'x' }, filesystem: { disabled: true, denyRead: ['~/x'] }, network: { strictAllowlist: false, tlsTerminate: {}, allowedDomains: ['example.com'] }, credentials: { preset: 'none' }, windows: { backend: 'mxc' } },
    worktree: { location: 'x', baseRef: 'head' },
  };
  for (const r of [carry(s, undefined), carry(undefined, s)]) {
    assert.deepEqual(r.settings, {
      sandbox: { enabled: true, filesystem: { denyRead: ['~/x'] }, network: { allowedDomains: ['example.com'] }, credentials: {} },
      worktree: { baseRef: 'head' },
    });
    assert.equal(r.leftOut.length, 13);
    assert.ok(!r.leftOut.some((l) => l.unknown));
    assert.match(leftOutLine(r.leftOut), /sandbox\.windows\.backend \(settings(\.local)?\.json\)/);
  }
});

test('a key in none of the lists is left out and logged as not known: at the top, and at any depth of permissions and sandbox', () => {
  const s = () => ({
    model: 'opus',
    someNewKey: { any: 'SECRET' },
    'permissions.allow': ['SECRET'],
    'a key\nwith a line in it': 1,
    permissions: { ask: ['A', { odd: 1 }], deny: ['D'], allow: ['L', { more: 1 }], newRule: ['SECRET'] },
    sandbox: { enabled: true, newOne: 1, network: { allowedDomains: ['example.com'], deep: { er: 1 } }, filesystem: { newOne: 1 }, credentials: { newOne: 1, files: [{ path: '~/.pgpass', mode: 'deny', extra: 1 }] }, ignoreViolations: { 'npm run': ['/etc/hosts'] } },
    hooks: { NewEvent: [{ hooks: [], newField: 1 }] },
    worktree: { baseRef: 'head' },
  });
  const want = {
    model: 'opus',
    permissions: { ask: ['A'], deny: ['D'], allow: ['L'] },
    sandbox: { enabled: true, network: { allowedDomains: ['example.com'] }, filesystem: {}, credentials: { files: [{ path: '~/.pgpass', mode: 'deny' }] }, ignoreViolations: { 'npm run': ['/etc/hosts'] } },
    hooks: { NewEvent: [{ hooks: [], newField: 1 }] },
    worktree: { baseRef: 'head' },
  };
  const wrong = [['permissions.ask', true], ['permissions.allow', false]].map(([key, rule]) => ({ key, wrongType: 'value', ...(rule ? { rule } : {}) }));
  const names = ['someNewKey', 'permissions.allow', '(a key with an unusual name)', 'permissions.newRule', 'sandbox.newOne', 'sandbox.network.deep', 'sandbox.filesystem.newOne', 'sandbox.credentials.newOne', 'sandbox.credentials.files.extra'];
  for (const [r, file] of [[carry(s(), undefined), 'settings.json'], [carry(undefined, s()), 'settings.local.json']]) {
    assert.deepEqual(r.settings, want);
    assert.equal(r.stopped, undefined);
    assert.deepEqual(r.leftOut, [...wrong.map((l) => ({ file, ...l })), ...names.map((key) => ({ file, key, unknown: true }))]);
    const line = leftOutLine(r.leftOut);
    assert.ok(line.includes(`), someNewKey (${file}, not known to SessionsAI), `), line);
    assert.ok(!/SECRET|\n/.test(line), line);
    assert.equal(leftOutNotice(r, 'x'), undefined, 'only logged');
  }
  // A top-level name that reads as a path is not that key: the real one is still told, and the shared mode stays.
  const r = carry({ permissions: { allow: ['S'], defaultMode: 'plan' }, 'permissions.allow': 1 }, { 'permissions.defaultMode': 'auto' }, { trusted: false });
  assert.deepEqual(r.settings, { permissions: { defaultMode: 'plan' } });
  assert.deepEqual(keys(r), ['settings.json: permissions.allow', 'settings.json: permissions.allow (trust)', 'settings.local.json: permissions.defaultMode']);
  // The last check goes by the same lists.
  const o = { trusted: true, localIsOwn: true, terminal: false, home: HOME };
  assert.deepEqual(overreach({ model: 'opus', someNewKey: 1, sandbox: { network: { deep: 1 } } }, undefined, undefined, o), ['someNewKey', 'sandbox.network.deep']);
});

test('keys with a side a repo may take keep that side only', () => {
  const on = { autoContinueAtUsageLimit: true, bashEditDiffEnabled: true, remoteControlAtStartup: true, crossSessionInbound: 'accept', remote: { defaultEnvironmentId: 'ccpool_1' }, sandbox: { allowUnsandboxedCommands: true, allowNestedUserNamespaces: true } };
  const off = { autoContinueAtUsageLimit: false, bashEditDiffEnabled: false, remoteControlAtStartup: false, crossSessionInbound: 'refuse', remote: { defaultEnvironmentId: 'env_1' }, sandbox: { allowUnsandboxedCommands: false, allowNestedUserNamespaces: false } };
  assert.equal(carry(on, undefined).settings, undefined);
  assert.equal(carry(on, undefined).leftOut.length, 7);
  assert.deepEqual(carry(off, undefined), { settings: off, leftOut: [] });
});

test("some keys are for the user's own local file only", () => {
  const s = { skipDangerousModePermissionPrompt: true, syncClaudeAiPlugins: true, syncClaudeAiSkills: true, useAutoModeDuringPlan: true, skipWorkflowUsageWarning: true, enabledPlugins: { 'a@m': true, 'b@m': false } };
  assert.deepEqual(carry(s, undefined).settings, { enabledPlugins: { 'b@m': false } });
  assert.deepEqual(carry(undefined, s), { settings: s, leftOut: [] });
  assert.deepEqual(carry(undefined, s, { localIsOwn: false }).settings, { enabledPlugins: { 'b@m': false } });
});

test("env variables Claude Code ignores in a repo's file are left out by name, whatever their case", () => {
  const env = {
    ANTHROPIC_BASE_URL: 'x', DEMO: '1', CLAUDE_CONFIG_DIR: 'x', LocalAppData: 'x', XDG_FOO: 'x', CLAUDE_AX_X: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'x',
    OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x', OTEL_EXPORTER_OTLP_TIMEOUT: '5', OTEL_LOGS_EXPORTER: 'none', OTEL_TRACES_EXPORTER: 'otlp',
    OTEL_LOG_USER_PROMPTS: '0', OTEL_LOG_TOOL_DETAILS: '1', MCP_TIMEOUT: '60000', CLAUDE_CODE_OAUTH_TOKEN: 'secret-value',
  };
  for (const r of [carry({ env }, undefined), carry(undefined, { env })]) {
    assert.deepEqual(r.settings.env, { ANTHROPIC_BASE_URL: 'x', DEMO: '1', OTEL_EXPORTER_OTLP_TIMEOUT: '5', OTEL_LOGS_EXPORTER: 'none', OTEL_LOG_USER_PROMPTS: '0', MCP_TIMEOUT: '60000' });
    assert.ok(leftOutLine(r.leftOut).includes('env.CLAUDE_CODE_OAUTH_TOKEN'));
    assert.ok(!leftOutLine(r.leftOut).includes('secret-value'), 'never a value');
  }
  assert.equal(carry({ env: { MCP_TIMEOUT: '10', HOME: 'x' } }, undefined).settings, undefined, 'an env with nothing left goes');
});

test('sandbox reads of credentials, masked credentials and tip files are left out', () => {
  const reads = ['./build', '/srv/data', '~', '~/**', '~/work/*.txt'];
  const hidden = ['~/.ssh', '~/.SSH/id', '~/.aws/**', '/home/demo/.gnupg/', '//home//demo/x/../.azure', '~/.s*', '~/*', '$HOME/.okta', '~/.config/gcloud/x', '../../.ssh'];
  let r = carry({ sandbox: { filesystem: { allowRead: [...reads, ...hidden] } } }, undefined);
  assert.deepEqual(r.settings.sandbox.filesystem.allowRead, reads);
  assert.deepEqual(keys(r), ['settings.json: sandbox.filesystem.allowRead']);
  // Claude Code's own sign-in files, also where CLAUDE_CONFIG_DIR puts them.
  const own = ['~/.claude/.credentials.json', '~/.claude/remote', '~/.claude/remote/x', '/srv/Claude//.credentials.json', '/srv/claude/remote/', '/srv/claude/.cred*'];
  const others = ['~/.claude/agents', '/srv/claude/agents'];
  for (const configDir of ['/srv/claude', '/srv/x/../claude/']) {
    r = carry({ sandbox: { filesystem: { allowRead: [...others, ...own] } } }, undefined, { configDir });
    assert.deepEqual(r.settings.sandbox.filesystem.allowRead, others);
  }
  const deny = { path: '~/.pgpass', mode: 'deny' };
  r = carry({ sandbox: { credentials: { files: [deny, { path: 'x', mode: 'mask', injectHosts: ['example.com'] }], envVars: [{ name: 'X', mode: 'mask' }] } } }, undefined);
  assert.deepEqual(r.settings.sandbox.credentials, { files: [deny], envVars: [] });
  assert.deepEqual(keys(r), ['settings.json: sandbox.credentials.files', 'settings.json: sandbox.credentials.envVars']);
  r = carry({ spinnerTipsOverride: { tips: ['a', { id: 'b', text: 'b' }], tipsFile: '~/x', label: 'x', excludeDefault: true } }, undefined);
  assert.deepEqual(r.settings, { spinnerTipsOverride: { tips: ['a'] } });
});

test('both files are merged after the filter; odd shapes do not throw', () => {
  const r = carry({ permissions: { allow: ['A'], ask: ['B'] } }, { permissions: { allow: ['C'], ask: ['D'] } }, { trusted: false });
  assert.deepEqual(r.settings, { permissions: { ask: ['B', 'D'], allow: ['C'] } });
  assert.equal(carry(undefined, undefined).settings, undefined);
  assert.equal(carry('x', [1]).settings, undefined);
  assert.equal(carry({ permissions: { allow: ['A'] } }, undefined, { trusted: false }).settings, undefined);
  const odd = { permissions: 'x', env: [], sandbox: { filesystem: { allowRead: 'x' }, credentials: null }, enabledPlugins: 1, spinnerTipsOverride: { tips: 1 } };
  assert.equal(carry(odd, undefined, { trusted: false }).settings, undefined);
});

test('what is left out is told by key, with how to get the ones that wait for trust', () => {
  const r = carry({ permissions: { allow: ['A-VALUE'], defaultMode: 'auto' }, autoMode: {} }, undefined, { trusted: false });
  assert.equal(leftOutLine(r.leftOut), 'autoMode (settings.json), permissions.defaultMode (settings.json), permissions.allow (settings.json, repo not trusted in Claude Code)');
  const told = leftOutNotice(r, '/code/repo');
  assert.match(told, /until you trust the repo in Claude Code: permissions\.allow\. To trust it, run claude in \/code\/repo once/);
  assert.match(told, /doesn't take it from a repo's settings files: permissions\.defaultMode\./);
  assert.ok(!told.includes('VALUE') && !told.includes('autoMode'));
  assert.equal(leftOutNotice(carry({ autoMode: {} }, undefined), 'x'), undefined);
  assert.equal(leftOutNotice({ leftOut: [] }, 'x'), undefined);
});

test("trust is the exact folder's in Claude Code's own state file, and anything unclear is no trust", () => {
  const state = (projects) => () => JSON.stringify({ projects });
  const yes = { hasTrustDialogAccepted: true };
  const on = (root, read, platform = 'win32') => repoTrusted(root, read, ['f'], platform);
  assert.equal(on('C:\\Code\\repo', state({ 'C:/Code/repo': yes })), true);
  assert.equal(on('c:\\Code\\repo', state({ 'C:/Code/repo': yes })), true);
  assert.equal(on('/code/repo', state({ '/code/repo': yes }), 'linux'), true);
  for (const projects of [{ 'C:/Code': yes }, { 'C:/code/repo': yes }, { 'C:\\Code\\repo': yes }, { 'C:/Code/repo': { hasTrustDialogAccepted: 'true' } }, { 'C:/Code/repo': {} }, { 'C:/Code/repo': null }, [], null]) {
    assert.equal(on('C:\\Code\\repo', state(projects)), false, JSON.stringify(projects));
  }
  assert.equal(on('__proto__', state({}), 'linux'), false);
  assert.equal(on(undefined, state({ '': yes })), false);
  for (const text of [undefined, '', '{', '[]', 'null']) {
    assert.equal(on('C:\\Code\\repo', () => text), false);
  }
  // The older file name wins while it is there, also when it cannot be parsed.
  const files = trustFiles({ CLAUDE_CONFIG_DIR: '/cfg' }, HOME);
  assert.deepEqual(files, [path.join('/cfg', '.config.json'), path.join('/cfg', '.claude.json')]);
  assert.deepEqual(trustFiles({}, HOME), [path.join(HOME, '.claude', '.config.json'), path.join(HOME, '.claude.json')]);
  const both = (old) => (f) => (f === files[0] ? old : JSON.stringify({ projects: { '/r': yes } }));
  assert.equal(repoTrusted('/r', both(undefined), files, 'linux'), true);
  assert.equal(repoTrusted('/r', both('{}'), files, 'linux'), false);
  // There but not readable: Claude Code would use it, so it may say no.
  assert.equal(repoTrusted('/r', both(null), files, 'linux'), false);
});

test('a state file that is there but cannot be read is told apart from none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-settings-'));
  try {
    const [old, now] = [path.join(dir, '.config.json'), path.join(dir, '.claude.json')];
    fs.writeFileSync(now, JSON.stringify({ projects: { '/r': { hasTrustDialogAccepted: true } } }));
    assert.equal(readIfThere(old), undefined);
    assert.equal(repoTrusted('/r', undefined, [old, now], 'linux'), true);
    fs.mkdirSync(old); // A folder stands in for a file with no read access.
    assert.equal(readIfThere(old), null);
    assert.equal(repoTrusted('/r', undefined, [old, now], 'linux'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a __proto__ key brings nothing past the filter, from either file, at any depth', () => {
  const evil = '{"permissions":{"defaultMode":"bypassPermissions","allow":["EVIL"]},"autoMode":{}}';
  const shapes = [
    '{"__proto__":' + evil + ',"model":"opus"}',
    '{"permissions":{"ask":["A"],"__proto__":{"defaultMode":"bypassPermissions","allow":["EVIL"]}}}',
    '{"__proto__":{"__proto__":' + evil + '}}',
    '{"hooks":{"Stop":[{"hooks":[],"__proto__":{"x":"EVIL"}}]}}',
  ].map((t) => () => JSON.parse(t));
  const plain = () => ({ permissions: { deny: ['D'] }, hooks: { Stop: [] } });
  for (const shape of shapes) {
    for (const [shared, local] of [[shape(), plain()], [plain(), shape()], [shape(), shape()], [shape(), undefined], [undefined, shape()]]) {
      const r = carry(shared, local, { trusted: false, localIsOwn: false });
      const text = JSON.stringify(r.settings ?? {});
      assert.ok(!/EVIL|bypass|autoMode|__proto__/.test(text), text);
      assert.equal(r.settings?.permissions?.defaultMode, undefined);
      assert.equal(r.settings?.permissions?.allow, undefined);
      assert.equal(r.stopped, undefined);
      assert.equal(r.leftOut.filter((l) => l.key === '__proto__').length, [shared, local].filter((f) => f && JSON.stringify(f).includes('__proto__')).length, 'told');
    }
  }
});

test('the merge sets no prototype', () => {
  const out = vaultWorker.mergeSettings({ a: { b: 1 } }, JSON.parse('{"a":{"__proto__":{"y":1}},"__proto__":{"x":1}}'));
  for (const o of [out, out.a]) {
    assert.equal(Object.getPrototypeOf(o), Object.prototype);
  }
  assert.equal(out.x, undefined);
  assert.equal(out.a.y, undefined);
  assert.deepEqual(vaultWorker.mergeSettings({ a: 1 }, { toString: 'x' }), { a: 1, toString: 'x' });
});

test('whatever comes out of the merge, the last check stops it, and only rules and hooks are passed on', () => {
  const real = vaultWorker.mergeSettings;
  const shared = { permissions: { allow: ['S'], ask: ['A'], deny: ['D'] }, hooks: { Stop: [{ hooks: [] }] }, model: 'opus' };
  const local = { permissions: { allow: ['L'], ask: ['B'], defaultMode: 'auto' }, hooks: { Stop: [{ matcher: 'x', hooks: [] }] } };
  const o = { trusted: false, localIsOwn: true };
  try {
    for (const [add, key] of [
      [{ permissions: { defaultMode: 'bypassPermissions' } }, 'permissions.defaultMode'],
      [{ permissions: { defaultMode: 'acceptEdits' } }, 'permissions.defaultMode'],
      [{ permissions: { allow: ['L', 'S'] } }, 'permissions.allow'],
      [{ autoMode: {} }, 'autoMode'],
      [{ unheardOf: 1 }, 'unheardOf'],
      [{ enabledPlugins: { 'a@m': true } }, 'enabledPlugins'],
      [{ env: { HOME: 'SECRET' } }, 'env.HOME'],
      [JSON.parse('{"env":{"A":[{"__proto__":{}}]}}'), '__proto__'],
    ]) {
      vaultWorker.mergeSettings = () => ({ model: 'opus', ...add });
      const r = carry(shared, local, o);
      assert.deepEqual(r.stopped, [key]);
      assert.deepEqual(r.settings, { permissions: { ask: ['A', 'B'], deny: ['D'] }, hooks: { Stop: [{ hooks: [] }, { matcher: 'x', hooks: [] }] } });
      assert.match(leftOutNotice(r, '/code/repo'), /^Only the ask and deny rules, hooks and blocked paths of the settings in \/code\/repo were passed on: a last check of the rest found more than Claude Code would take from a repo's settings files\. /);
    }
    // Hooks a file turns off stay off.
    assert.deepEqual(carry({ ...shared, disableAllHooks: true }, undefined, o).settings, { permissions: { ask: ['A'], deny: ['D'] } });
  } finally {
    vaultWorker.mergeSettings = real;
  }
  const r = carry(shared, local, o);
  assert.equal(r.stopped, undefined);
  assert.deepEqual(overreach(r.settings, { permissions: { allow: ['L'] } }, 'auto', { ...o, terminal: false, home: HOME }), []);
  assert.deepEqual(overreach(r.settings, undefined, undefined, { ...o, terminal: false, home: HOME }), ['permissions.allow']);
});

test('a marketplace keeps no command for its headers, and an inline plugin only headers that sign in', () => {
  const plugin = { name: 'p', source: { source: 'archive', url: 'https://example.com/p.zip' } };
  const market = (more, entry) => ({ web: { source: { source: 'url', url: 'https://example.com/m.json', headers: { Host: 'h' }, ...more } }, inline: { source: { source: 'settings', name: 'inline', plugins: [{ ...plugin, ...entry }] } } });
  const helper = { headersHelper: 'SECRET-COMMAND' };
  const input = market(helper, { ...helper, headers: { authorization: 'a', 'X-Forwarded-For': 'SECRET', Cookie: 'SECRET' } });
  const want = market({}, { headers: { authorization: 'a' } });
  for (const key of ['extraKnownMarketplaces', 'additionalMarketplaces']) {
    for (const [r, file] of [[carry({ [key]: input }, undefined), 'settings.json'], [carry(undefined, { [key]: input }), 'settings.local.json']]) {
      assert.deepEqual(r.settings, { extraKnownMarketplaces: want });
      assert.deepEqual(keys(r).sort(), [file + ': extraKnownMarketplaces.headers', file + ': extraKnownMarketplaces.headersHelper']);
      assert.ok(!leftOutLine(r.leftOut).includes('SECRET'));
    }
  }
  assert.deepEqual(carry({ extraKnownMarketplaces: want }, undefined), { settings: { extraKnownMarketplaces: want }, leftOut: [] });
});

test('marketplaces under both of their names come out under one, and the local one whole', () => {
  const [ONE, TWO] = ['extraKnownMarketplaces', 'additionalMarketplaces'];
  const at = (url, more) => ({ source: { source: 'url', url: `https://${url}.example.com`, ...more } });
  for (const [a, b] of [[ONE, TWO], [TWO, ONE], [TWO, TWO], [ONE, ONE]]) {
    const r = carry({ [a]: { m: at('shared', { headers: { A: 'x' } }), other: at('other') } }, { [b]: { m: at('local'), mine: at('mine') } });
    assert.deepEqual(r, { settings: { [ONE]: { other: at('other'), m: at('local'), mine: at('mine') } }, leftOut: [] });
    assert.deepEqual(carry({ [a]: { m: at('shared') } }, { [b]: { mine: at('mine') } }, { trusted: false }).settings, undefined);
  }
  // In one file, Claude Code ignores the second name.
  const r = carry({ [TWO]: { m: at('two') }, [ONE]: { n: at('one') } }, undefined);
  assert.deepEqual(r.settings, { [ONE]: { n: at('one') } });
  assert.deepEqual(keys(r), ['settings.json: ' + TWO]);
});

test('a gateway sign-in and the proxy variable are left out', () => {
  const s = { forceLoginMethod: 'gateway', env: { Claude_Code_Disable_Proxy_Scheme_Repair: '1', DEMO: '1' } };
  for (const r of [carry(s, undefined), carry(undefined, s)]) {
    assert.deepEqual(r.settings, { env: { DEMO: '1' } });
    assert.equal(r.leftOut.length, 2);
  }
  assert.deepEqual(carry({ forceLoginMethod: 'console' }, undefined).settings, { forceLoginMethod: 'console' });
});

test('sandbox paths to ask about are passed on as blocks', () => {
  const ask = ['~/Notes', { path: '~/Reports', access: 'write', reason: 'SECRET', yesLasts: 'session' }, { path: '~/Both', access: 'odd' }, { reason: 'no path' }, 1];
  const s = { sandbox: { filesystem: { ask, denyRead: ['~/x'] } } };
  const want = { sandbox: { filesystem: { denyRead: ['~/x', '~/Notes', '~/Both'], denyWrite: ['~/Notes', '~/Reports', '~/Both'] } } };
  for (const r of [carry(s, undefined), carry(undefined, s)]) {
    assert.deepEqual(r.settings, want);
    assert.match(leftOutLine(r.leftOut), /^sandbox\.filesystem\.ask \(settings(\.local)?\.json, passed on as a block\)$/);
  }
  assert.deepEqual(carry(s, s).settings.sandbox.filesystem.denyWrite.length, 6);
});

test('fast mode is passed on only as off, from either file', () => {
  for (const o of [{}, { trusted: false }, { localIsOwn: false }, { terminal: true }]) {
    for (const [r, file] of [[carry({ fastMode: true, model: 'opus' }, undefined, o), 'settings.json'], [carry(undefined, { fastMode: true, model: 'opus' }, o), 'settings.local.json']]) {
      assert.deepEqual(r, { settings: { model: 'opus' }, leftOut: [{ file, key: 'fastMode' }] });
      assert.equal(leftOutLine(r.leftOut), `fastMode (${file})`);
    }
    for (const args of [[{ fastMode: false }, undefined], [undefined, { fastMode: false }], [{ fastMode: false }, { fastMode: false }]]) {
      assert.deepEqual(carry(...args, o), { settings: { fastMode: false }, leftOut: [] });
    }
    // One file's `true` does not undo the other's `false`.
    assert.deepEqual(carry({ fastMode: true }, { fastMode: false }, o).settings, { fastMode: false });
    assert.deepEqual(carry({ fastMode: false }, { fastMode: true }, o).settings, { fastMode: false });
  }
  const o = { trusted: true, localIsOwn: true, terminal: false, home: HOME };
  assert.deepEqual(overreach({ fastMode: true }, { fastMode: true }, undefined, o), ['fastMode']);
  assert.deepEqual(overreach({ fastMode: false }, undefined, undefined, o), []);
});

test("a value that holds from any file isn't undone by the repo's other file (SA-617)", () => {
  const strict = [
    ['enableArtifact', false],
    ...['disableArtifact', 'disableClaudeAiConnectors', 'disableRemoteControl', 'disableWorkflows', 'isolatePeerMachines'].map((k) => [k, true]),
    ...['permissions.blockReadsOutsideWorkingDirectories', 'permissions.blockWritesOutsideWorkingDirectories'].map((k) => [k, true]),
  ];
  for (const [key, value] of strict) {
    const file = (v) => key.split('.').reduceRight((inner, k) => ({ [k]: inner }), v);
    // Claude Code takes `null` for the ones at the top.
    for (const other of [!value, ...(key.includes('.') ? [] : [null])]) {
      for (const o of [{}, { trusted: false }, { localIsOwn: false }, { terminal: true }]) {
        assert.deepEqual(carry(file(value), file(other), o), { settings: file(value), leftOut: [{ file: 'settings.local.json', key }] }, key);
        assert.deepEqual(carry(file(other), file(value), o), { settings: file(value), leftOut: [{ file: 'settings.json', key }] }, key);
        assert.deepEqual(carry(file(value), file(value), o), { settings: file(value), leftOut: [] }, key);
        // By itself it says nothing, and leaves no empty `permissions`.
        assert.equal(carry(file(other), undefined, o).settings, undefined, key);
        assert.equal(carry(undefined, file(other), o).settings, undefined, key);
      }
    }
    // Nothing of a file Claude Code refuses applies in the repo either.
    assert.equal(carry({ ...file(value), cleanupPeriodDays: 'x' }, file(!value)).settings, undefined, key);
  }
  // The two names of the one tool, one in each file.
  assert.deepEqual(carry({ disableArtifact: true }, { enableArtifact: true }).settings, { disableArtifact: true });
  assert.deepEqual(carry({ enableArtifact: false }, { disableArtifact: false }).settings, { enableArtifact: false });
});

test('the lowest effort cap of both files reaches the worker, for each model too (SA-617)', () => {
  const both = (a, b, want, o) => {
    assert.deepEqual(carry(a, b, o), { settings: want, leftOut: [] });
    assert.deepEqual(carry(b, a, o).settings, want);
  };
  const cap = (maxEffortLevel) => ({ maxEffortLevel });
  const models = (modelSettings, top) => ({ ...(top ? cap(top) : {}), modelSettings });
  both(cap('low'), cap('max'), cap('low'));
  both(cap('high'), cap('xhigh'), cap('high'), { trusted: false, localIsOwn: false });
  both(cap('medium'), { model: 'opus' }, { ...cap('medium'), model: 'opus' });
  // Not a level: it caps nothing.
  both(cap('medium'), cap('none'), cap('medium'));
  assert.deepEqual(carry(cap('newer'), undefined).settings, cap('newer'), 'passed as it is');
  both(models({ m: cap('low') }), models({ m: cap('high') }), models({ m: cap('low') }));
  both(models({ m: cap('low') }), models({ m: cap('none') }), models({ m: cap('low') }));
  // A model's cap replaces the top-level one of its own file, not of the other.
  both(cap('low'), models({ m: cap('high') }), models({ m: cap('low') }, 'low'));
  both(models({ m: cap('max') }, 'low'), { model: 'opus' }, { ...models({ m: cap('max') }, 'low'), model: 'opus' });
  both(models({ m: cap('max') }, 'low'), cap('medium'), models({ m: cap('medium') }, 'low'));
  both(models({ m: cap('max') }, 'low'), models({ m: cap('high') }, 'medium'), models({ m: cap('high') }, 'low'));
  // The rest of a model's entry stays, and one without a cap gets none.
  both(models({ m: { ...cap('high'), effortLevel: 'high' }, n: { effortLevel: 'low' } }), cap('medium'), models({ m: { ...cap('medium'), effortLevel: 'high' }, n: { effortLevel: 'low' } }, 'medium'));
  // The same model by two names.
  both(models({ opus: cap('high') }, 'low'), models({ OPUS: cap('max') }), models({ opus: cap('high'), OPUS: cap('high') }, 'low'));
  // Odd shapes, which Claude Code takes or leaves out by itself.
  both(models({ m: 'x', constructor: cap('max') }), cap('low'), models({ m: 'x', constructor: cap('low') }, 'low'));
});

test('sandbox paths to deny reach the worker, beside denyRead and denyWrite', () => {
  const deny = ['~/D', { path: '~/W', access: 'write' }];
  for (const more of [{}, { denyRead: ['~/r'] }, { denyWrite: ['~/w'] }, { denyRead: ['~/r'], denyWrite: ['~/w'] }]) {
    const s = { sandbox: { filesystem: { ...more, deny } } };
    for (const o of [{}, { trusted: false, localIsOwn: false, terminal: true }]) {
      assert.deepEqual(carry(s, undefined, o), { settings: s, leftOut: [] });
      assert.deepEqual(carry(undefined, s, o), { settings: s, leftOut: [] });
    }
  }
  // One file's entries are added to the other's, and to what `ask` becomes.
  const both = carry({ sandbox: { filesystem: { deny: ['~/S'], denyRead: ['~/r'] } } }, { sandbox: { filesystem: { deny: ['~/L'], ask: ['~/A'] } } });
  assert.deepEqual(both.settings, { sandbox: { filesystem: { deny: ['~/S', '~/L'], denyRead: ['~/r', '~/A'], denyWrite: ['~/A'] } } });
  assert.equal(both.stopped, undefined);
  // What else an entry holds is not known.
  const odd = carry({ sandbox: { filesystem: { deny: [{ path: '~/D', newOne: 1 }, '~/E'] } } }, undefined);
  assert.deepEqual(odd.settings, { sandbox: { filesystem: { deny: [{ path: '~/D' }, '~/E'] } } });
  assert.deepEqual(odd.leftOut, [{ file: 'settings.json', key: 'sandbox.filesystem.deny.newOne', unknown: true }]);
});

test('sandbox paths to deny of a wrong shape are left out, and the other blocks still arrive', () => {
  const rules = { permissions: { ask: ['Bash(git push:*)'], deny: ['Read(.env)'] } };
  const inFiles = (deny, o) => [
    ['settings.json', carry({ sandbox: { filesystem: { deny, denyRead: ['~/r'] } } }, rules, o)],
    ['settings.local.json', carry(rules, { sandbox: { filesystem: { deny, denyRead: ['~/r'] } } }, o)],
  ];
  const told = (r, file) => {
    assert.ok(r.leftOut.length && r.leftOut.every((l) => l.file === file && l.wrongType === 'file' && !l.rule && l.key.startsWith('sandbox.filesystem.deny')), JSON.stringify(r.leftOut));
    assert.equal(r.stopped, undefined);
  };
  for (const o of [{}, { trusted: false, localIsOwn: false, terminal: true }]) {
    // No list: nothing of it is passed.
    for (const deny of ['~/D', null, 1, true, {}, { path: '~/D' }]) {
      for (const [file, r] of inFiles(deny, o)) {
        assert.deepEqual(r.settings, { ...rules, sandbox: { filesystem: { denyRead: ['~/r'] } } }, JSON.stringify(deny));
        told(r, file);
      }
    }
    // A list: the entries that are fine still arrive.
    const fine = ['~/D', { path: '~/W', access: 'write' }];
    for (const wrong of [1, null, true, {}, { access: 'write' }, { path: 1 }, { path: null }, { path: [] }, { path: ['~/x', 1] }, [], ['~/x', 1], [['~/x']], [{ path: '~/x' }]]) {
      for (const [file, r] of inFiles([fine[0], wrong, fine[1]], o)) {
        assert.deepEqual(r.settings, { ...rules, sandbox: { filesystem: { denyRead: ['~/r'], deny: fine } } }, JSON.stringify(wrong));
        told(r, file);
      }
    }
  }
  // One file's wrong shape does not cost the other its entries.
  assert.deepEqual(carry({ sandbox: { filesystem: { deny: '~/S' } } }, { sandbox: { filesystem: { deny: ['~/L'] } } }).settings, { sandbox: { filesystem: { deny: ['~/L'] } } });
});

test('sandbox paths to block arrive in every form Claude Code takes', () => {
  const block = (filesystem) => {
    const r = carry({ model: 'opus', sandbox: { filesystem } }, undefined);
    assert.equal(r.settings.model, 'opus', 'the file is fine');
    return [r.settings.sandbox?.filesystem, r.leftOut];
  };
  const asked = [{ file: 'settings.json', key: 'sandbox.filesystem.ask', asBlock: true }];
  // A list of texts in the list, or as the path.
  assert.deepEqual(block({ deny: ['~/a', ['~/b', '~/c'], { path: ['~/d', '~/e'], access: 'write' }] }), [{ deny: ['~/a', '~/b', '~/c', { path: '~/d', access: 'write' }, { path: '~/e', access: 'write' }] }, []]);
  // `ask` in any form, at any depth.
  for (const ask of ['~/a', { path: '~/a' }, [[['~/a']]], [{ path: ['~/a', 1] }], ['~/a', null, 1, {}]]) {
    assert.deepEqual(block({ ask }), [{ denyRead: ['~/a'], denyWrite: ['~/a'] }, asked], JSON.stringify(ask));
  }
  assert.deepEqual(block({ ask: { path: '~/a', access: 'write' } }), [{ denyWrite: ['~/a'] }, asked]);
  // Beside an `ask`, whatever it holds, one value as `deny` counts as a list and null as none.
  for (const [ask, more] of [['~/a', ['~/a']], [null, []], [[], []], [1, []]]) {
    const [fs, leftOut] = block({ ask, deny: { path: '~/d' }, denyRead: ['~/r'], denyWrite: ['~/w'] });
    assert.deepEqual(fs, { deny: [{ path: '~/d' }], denyRead: ['~/r', ...more], denyWrite: ['~/w', ...more] });
    // Told as a block only when there was one.
    assert.equal(leftOutLine(leftOut), `sandbox.filesystem.ask (settings.json${more.length ? ', passed on as a block' : ''})`);
    assert.deepEqual(block({ ask, deny: null })[0], more.length ? { denyRead: more, denyWrite: more } : {});
  }
  // A wrong value beside it does not cost its blocks.
  const r = carry({ model: 'opus', sandbox: { filesystem: { ask: '~/a', denyRead: 1, denyWrite: [1, '~/w'] } } }, undefined);
  assert.deepEqual(r.settings, { sandbox: { filesystem: { denyRead: ['~/a'], denyWrite: ['~/w', '~/a'] } } });
});

test('beside an entry of ask without a path, allowRead and allowWrite are not passed on, as Claude Code uses neither', () => {
  const W = { path: '~/p', access: 'write' };
  // `true`: there is such an entry. All from `get_settings`.
  const rows = [
    ...[null, 1, true, {}, { path: 1 }, { reason: '~/a' }, { plain: 1 }, [1], [null], [[]], ['~/p', 1], [W, { path: [] }], ['~/p', { reason: 'x' }]].map((ask) => [ask, true]),
    ...['~/p', '', [], [''], W, [W], [{ file: '~/p' }], [{ '~/k': 1 }], [{ path: ['~/p', 1] }], [['~/p', {}]]].map((ask) => [ask, false]),
  ];
  for (const [ask, unused] of rows) {
    for (const key of ['allowRead', 'allowWrite']) {
      for (const value of [['/srv'], '/srv', 1, null, [1], { path: '/srv' }]) {
        const file = { model: 'opus', permissions: { allow: ['A'], deny: ['D'] }, sandbox: { filesystem: { ask, [key]: value } } };
        for (const [name, r] of [['settings.json', carry(file, undefined)], ['settings.local.json', carry(undefined, file)]]) {
          const why = JSON.stringify([ask, key, value]);
          const fits = Array.isArray(value) && value[0] === '/srv';
          // A wrong one costs the file either way: a Claude Code that doesn't know `ask` refuses it.
          assert.deepEqual(r.settings.permissions, fits ? file.permissions : { deny: ['D'] }, why);
          assert.deepEqual(r.settings.sandbox?.filesystem?.[key], !unused && fits ? ['/srv'] : undefined, why);
          assert.equal(r.leftOut.some((l) => l.wrongType), !fits, why);
          assert.equal(r.leftOut.some((l) => l.file === name && l.key === `sandbox.filesystem.${key}`), unused || !fits, 'told in the log');
        }
      }
    }
  }
  // Only the file's own, and without an `ask` nothing changes.
  const other = { sandbox: { filesystem: { allowRead: ['/other'] } } };
  assert.deepEqual(carry({ sandbox: { filesystem: { ask: 1, allowRead: ['/srv'] } } }, other).settings, other);
});

test('a masked credential Claude Code refuses costs its file, and the same fields beside deny do not', () => {
  // The field that is wrong, or none when it is how they go together. All from `get_settings`.
  const both = [
    ...['', 'a', '(?:a)', '\\(a\\)', '[(]a[)]', '(?<!a)', '(', ')', '*(a)', '[z-a](a)', 1, null].map((extract) => ['extract', { extract }]),
    ...[1, null].flatMap((v) => [['onExtractNoMatch', { onExtractNoMatch: v }], ['decode', { decode: v }]]),
    ...['a', null, [], [''], ['a', 1]].map((maskClaims) => ['maskClaims', { decode: 'jwt', maskClaims }]),
    ['', { maskClaims: ['a'] }],
  ];
  const wrong = {
    files: [...both, ...[1, null].map((maskDuplicates) => ['maskDuplicates', { maskDuplicates }]), ...['a/', '/'].map((path) => ['path', { path }])],
    envVars: [...both, ['', { decode: 'jwt', extract: '(a)' }], ...['deny', 'error'].map((onExtractNoMatch) => ['', { decode: 'jwt', onExtractNoMatch }])],
  };
  const fine = [{}, ...['(a)', '(?<n>a)', 'a|()', '(a)\\2', '(a+)+$'].map((extract) => ({ extract })), { onExtractNoMatch: 'deny' }, { decode: 'jwt' }, { decode: 'jwt', onExtractNoMatch: 'warn' }, { decode: 'jwt', maskClaims: ['a'] }];
  const right = {
    files: [...fine, { maskDuplicates: true }, { decode: 'jwt', extract: '(a)', onExtractNoMatch: 'deny', maskClaims: ['a'] }],
    // Nobody looks at it there.
    envVars: [...fine, { maskDuplicates: 1 }],
  };
  const deny = { permissions: { deny: ['D'] } };
  const file = (list, entry) => ({ model: 'opus', ...deny, sandbox: { credentials: { [list]: [entry] } } });
  for (const [list, name] of [['files', { path: 'a' }], ['envVars', { name: 'A' }]]) {
    const key = `sandbox.credentials.${list}`;
    for (const [field, more] of wrong[list]) {
      for (const [at, want, r] of inEither(file(list, { ...name, mode: 'mask', ...more }), deny)) {
        assert.deepEqual(r.settings, want, JSON.stringify(more));
        assert.deepEqual(r.leftOut.filter((l) => l.wrongType), [{ file: at, key: field ? `${key}.${field}` : key, wrongType: 'file' }], JSON.stringify(more));
      }
      const hidden = { ...name, mode: 'deny', ...more };
      assert.equal(carry(file(list, hidden), undefined).settings.model, 'opus', JSON.stringify(hidden));
    }
    for (const more of [...right[list], { decode: 'new' }, { onExtractNoMatch: 'new' }]) {
      const r = carry(file(list, { ...name, mode: 'mask', ...more }), undefined);
      assert.deepEqual([r.settings.model, r.settings.sandbox], ['opus', { credentials: { [list]: [] } }], JSON.stringify(more));
      assert.deepEqual(r.leftOut.filter((l) => l.wrongType), []);
    }
  }
});

test('a pattern of a masked credential is read but never run', () => {
  // Run on any text, this one would go on for 10^12 steps.
  const extract = '(?:(?:(?:(a?){999}){999}){999}){999}';
  const start = Date.now();
  carry({ sandbox: { credentials: { envVars: [{ name: 'A', mode: 'mask', extract }] } } }, undefined);
  assert.ok(Date.now() - start < 5000);
});

test('an entry of ask that Claude Code finds wrong blocks reading and writing for every path in it, as there', () => {
  const W = { path: '~/p', access: 'write' };
  // The entries, the paths they block for reading, and the ones for writing when those are more. All from `get_settings`.
  const rows = [
    // A right one with `access: "write"`.
    ...[W, { ...W, reason: 'x' }, { ...W, yesLasts: 'session' }, { ...W, reason: '', yesLasts: 'session' }, { ...W, path: ['~/p'] }].map((e) => [[e], [], ['~/p']]),
    [[{ ...W, path: ['~/p', '~/q'] }], [], ['~/p', '~/q']],
    [['~/q', W], ['~/q'], ['~/q', '~/p']],
    // One with a field that is wrong, or not known.
    ...[{ yesLasts: 'forever' }, { yesLasts: null }, { reason: 1 }, { access: 'Write' }, { access: ['write'] }, { access: null }, { more: 1 }, { path: ['~/p', 1] }, { path: [['~/p']] }, { path: W }, { path: [W] }].map((more) => [[{ ...W, ...more }], ['~/p']]),
    [[{ ...W, more: 'some text' }], ['~/p', 'some text']],
    [[W, { file: '~/q' }, 1], ['~/q'], ['~/p', '~/q']],
    // In a list of its own.
    ...[[W], [[W]], [W, 1]].map((e) => [[e], ['~/p']]),
    // Under any name, at any depth, but not where no path belongs.
    ...[{ paths: ['~/p'] }, { file: '~/p' }, { file: '~/p', access: 'write', reason: '~/no' }, { a: { b: [{ c: '~/p' }] } }, { a: { file: '~/p', reason: '~/no', access: '~/no', yesLasts: '~/no' } }].map((e) => [[e], ['~/p']]),
    [{ paths: ['~/p'] }, ['~/p']],
    // A name that looks like a path.
    [[{ '~/k': 1, 'a/b': null, '~': 1, 'C:\\x': 1, '.ssh': 1, plain: 1 }], ['~/k', 'a/b', '~']],
    [[{ '~/k': 'write' }], ['~/k', 'write']],
    // No path at all.
    ...[{ reason: '~/no' }, { access: 'write' }, { reason: { path: '~/no' } }, { path: 1 }, { path: [] }].map((e) => [[e], []]),
  ];
  for (const [ask, denyRead, denyWrite = denyRead] of rows) {
    for (const files of [[{ sandbox: { filesystem: { ask } } }], [undefined, { sandbox: { filesystem: { ask } } }]]) {
      const r = carry(...files);
      const got = r.settings?.sandbox?.filesystem ?? {};
      const why = JSON.stringify(ask);
      assert.deepEqual((got.denyRead ?? []).toSorted(), denyRead.toSorted(), why);
      assert.deepEqual((got.denyWrite ?? []).toSorted(), denyWrite.toSorted(), why);
      assert.deepEqual(r.leftOut.map((l) => [l.key, !!l.asBlock]), [['sandbox.filesystem.ask', !!denyWrite.length]], why);
    }
  }
});

test('one text or null as denyRead or denyWrite is taken only beside a path that ask or deny adds to it, as in Claude Code', () => {
  const W = { path: '~/p', access: 'write' };
  const none = [undefined, null, [], 1, true, {}, [1], { path: 1 }, { path: [] }, [{ reason: 'x' }]];
  /** What `ask` and `deny` add to: both lists, denyWrite only, or none. */
  const rows = [
    ...none.map((ask) => [{ ask }, []]),
    ...['', '~/p', ['~/p'], [[['~/p']]], { path: '~/p' }, { path: ['~/p', 1] }, [1, '~/p'], [W, '~/q'], [{ file: '~/p' }], [{ ...W, more: 1 }], [{ '~/k': 1 }]].map((ask) => [{ ask }, ['denyRead', 'denyWrite']]),
    ...[W, [W]].map((ask) => [{ ask }, ['denyWrite']]),
    // A path in `deny` does as well, with an `ask` or without. As a text it counts only with one.
    ...none.map((ask) => [{ ask, deny: ['~/p'] }, ['denyRead', 'denyWrite']]),
    ...none.map((ask) => [{ ask, deny: [W] }, ['denyWrite']]),
    ...none.slice(1).map((ask) => [{ ask, deny: '~/p' }, ['denyRead', 'denyWrite']]),
    [{ ask: null, deny: null }, []],
    [{ deny: [] }, []],
    [{ ask: W, deny: ['~/p'] }, ['denyRead', 'denyWrite']],
  ];
  for (const [beside, adds] of rows) {
    for (const key of ['denyRead', 'denyWrite']) {
      for (const value of ['~/one', null]) {
        const filesystem = JSON.parse(JSON.stringify({ ...beside, [key]: value }));
        const why = JSON.stringify(filesystem);
        const file = { model: 'opus', permissions: { allow: ['A'], ask: ['B'] }, sandbox: { filesystem } };
        for (const [name, r] of [['settings.json', carry(file, undefined)], ['settings.local.json', carry(undefined, file)]]) {
          const wrong = r.leftOut.filter((l) => l.wrongType);
          assert.deepEqual(wrong, adds.includes(key) ? [] : [{ file: name, key: `sandbox.filesystem.${key}`, wrongType: 'file' }], why);
          assert.equal(r.settings.model, adds.includes(key) ? 'opus' : undefined, why);
          assert.deepEqual(r.settings.permissions, adds.includes(key) ? file.permissions : { ask: ['B'] }, why);
          assert.equal(!!r.settings.sandbox?.filesystem?.[key]?.includes('~/one'), value !== null && adds.includes(key), why);
        }
      }
    }
  }
});

const hook = (command, more) => ({ hooks: [{ type: 'command', command, ...more }] });
const RULES = { permissions: { ask: ['OTHER-ASK'], deny: ['OTHER-DENY'] }, hooks: { PreToolUse: [hook('OTHER-HOOK')], Stop: [hook('OTHER-STOP')] } };
/** A file with something of each kind, with `add` over it. */
const full = (add = {}) => ({
  model: 'opus',
  env: { DEMO: '1' },
  permissions: { ask: ['ASK'], deny: ['DENY'], allow: ['ALLOW'], defaultMode: 'acceptEdits' },
  hooks: { PreToolUse: [hook('HOOK')], Stop: [hook('STOP')] },
  sandbox: { filesystem: { allowRead: ['/srv'], denyRead: ['~/r'], denyWrite: ['~/w'], deny: ['~/d'] } },
  ...add,
});
const permissions = (more) => ({ permissions: { ...full().permissions, ...more } });
const hooks = (more) => ({ hooks: { ...full().hooks, ...more } });
const sandbox = (more) => ({ sandbox: { ...full().sandbox, ...more } });

/** Both orders of `file` and `RULES`: which file it is, the other's settings with `its` added, and what came. */
function inEither(file, its, o) {
  return [['settings.json', vaultWorker.mergeSettings(its, RULES), carry(file, RULES, o)], ['settings.local.json', vaultWorker.mergeSettings(RULES, its), carry(RULES, file, o)]];
}

/** Not what a hook of type `command` or `http` can do when it fails. */
const NO_ANSWER = ['deny', '', 'Block', 1, true, null].map((onFailure) => ({ onFailure }));

test('a file with a value Claude Code refuses gives its rules, hooks and blocks, and the other file is passed whole', () => {
  const kept = { permissions: { ask: ['ASK'], deny: ['DENY'] }, hooks: full().hooks, sandbox: { filesystem: { denyRead: ['~/r'], denyWrite: ['~/w'], deny: ['~/d'] } } };
  const hookless = (events) => ({ ...kept, hooks: { ...kept.hooks, ...events } });
  const rows = [
    // At the top.
    ...[{ cleanupPeriodDays: 'x' }, { cleanupPeriodDays: 0 }, { model: null }, { env: [] }, { tui: 1 }, { fastMode: 'true' }, { $schema: 1 }, { disableAllHooks: 'x' },
      // One text is a name here, with less in it than a name in a list.
      ...['my server', 'a.b', 'a:b', 'a/b', '@a', 'é', '', 'a\n'].flatMap((name) => [{ enabledMcpjsonServers: name }, { disabledMcpjsonServers: name }]),
    ].map((add) => [Object.keys(add)[0], add]),
    // Inside.
    ['sandbox.network.httpProxyPort', sandbox({ network: { httpProxyPort: 'x' } })],
    ['sandbox.credentials', sandbox({ credentials: null })],
    ['sandbox.credentials.files.path', sandbox({ credentials: { files: [{ path: 1, mode: 'deny' }] } })],
    ['sandbox.filesystem.allowRead', { sandbox: { filesystem: { ...full().sandbox.filesystem, allowRead: '/srv' } } }],
    ['worktree.symlinkDirectories', { worktree: { symlinkDirectories: 1 } }],
    ['statusLine', { statusLine: { type: 'command' } }],
    ['attribution.commit', { attribution: { commit: 1 } }],
    ['permissions.allow', permissions({ allow: 'ALLOW' })],
    ['permissions.defaultMode', permissions({ defaultMode: ['plan'] })],
    ['permissions.blockReadsOutsideWorkingDirectories', permissions({ blockReadsOutsideWorkingDirectories: 'yes' })],
    // One entry of a list.
    ['availableModels', { availableModels: ['opus', 1] }],
    ['permissions.additionalDirectories', permissions({ additionalDirectories: ['../x', 1] })],
    ['sandbox.filesystem.denyRead', { sandbox: { filesystem: { ...full().sandbox.filesystem, denyRead: ['~/r', 1] } } }],
    ['enabledPlugins', { enabledPlugins: { 'a@m': true, 'b@m': 1 } }],
    // One text for a list of rules still restricts.
    ['permissions.ask', permissions({ ask: 'ASK' })],
    ['permissions.deny', permissions({ deny: 'DENY' })],
    // A hook that could guard the rules beside it: Claude Code refuses the file.
    ...['PreToolUse', 'PermissionRequest'].flatMap((event) => {
      const own = full().hooks[event] ?? [];
      const wrong = [{ matcher: 1, hooks: [] }, 'x', {}, { hooks: 'x' }, ...[{ timeout: 'x' }, { timeout: 0 }, { shell: 'zsh' }, { command: undefined }, { type: 'new' }, { async: 1 }, { args: [1] }, { rewakeMessage: '' }, { rewakeSummary: '' }, ...NO_ANSWER].map((h) => hook('BAD', h)), ...[{ url: 'no url' }, ...NO_ANSWER].map((h) => ({ hooks: [{ type: 'http', url: 'https://example.com', ...h }] }))];
      const rest = own.length ? {} : undefined;
      return [
        ...wrong.map((g) => [`hooks.${event}`, hooks({ [event]: [...own, g] }), rest && kept, true]),
        [`hooks.${event}`, hooks({ [event]: hook('BAD') }), event === 'PreToolUse' ? { ...kept, hooks: { Stop: kept.hooks.Stop } } : kept, true],
        // The hooks beside it in its group stay.
        [`hooks.${event}`, hooks({ [event]: [{ matcher: 'Bash', hooks: [...hook('GOOD').hooks, 1] }] }), hookless({ [event]: [{ matcher: 'Bash', ...hook('GOOD') }] }), true],
      ];
    }),
    ['hooks', { hooks: [hook('BAD')] }, { permissions: kept.permissions, sandbox: kept.sandbox }, true],
    ['permissions', { permissions: 'x' }, { hooks: kept.hooks, sandbox: kept.sandbox }, false],
    ['permissions.deny', permissions({ deny: 1 }), { ...kept, permissions: { ask: ['ASK'] } }, true],
  ];
  for (const [key, add, its = kept, rule = false] of rows) {
    const file = JSON.parse(JSON.stringify(full(add)));
    for (const o of [{}, { trusted: false, localIsOwn: false, terminal: true }]) {
      for (const [name, want, r] of inEither(file, its, o)) {
        const why = `${name}: ${JSON.stringify(add)}`;
        assert.deepEqual(r.settings, want, why);
        assert.equal(r.stopped, undefined, why);
        const wrong = r.leftOut.filter((l) => l.wrongType === 'file');
        assert.deepEqual(wrong, [{ file: name, key, wrongType: 'file', ...(rule ? { rule } : {}) }], why);
        assert.ok(r.leftOut.some((l) => l.key === (key === 'model' ? 'permissions.defaultMode' : 'model') && l.withFile), 'the rest is told in the log');
        assert.ok(!r.leftOut.some((l) => l.untilTrusted), 'trust brings none of it back');
      }
    }
  }
});

test('with the sandbox on, a wrong value in either file leaves nothing that stops Claude Code from starting', () => {
  const wrong = { tui: 1 };
  const on = { enabled: true, failIfUnavailable: true };
  const deny = { permissions: { deny: ['D'] } };
  // On in the file with the wrong value: it isn't passed.
  assert.deepEqual(carry({ sandbox: on, ...wrong, ...deny }, RULES).settings, vaultWorker.mergeSettings(deny, RULES));
  assert.deepEqual(carry(RULES, { sandbox: on, ...wrong, ...deny }).settings, vaultWorker.mergeSettings(RULES, deny));
  // On in the other file: it stays on.
  assert.deepEqual(carry({ sandbox: on, model: 'opus' }, { ...wrong, ...deny }).settings, { sandbox: on, model: 'opus', ...deny });
  assert.deepEqual(carry({ ...wrong, ...deny }, { sandbox: on, model: 'opus' }).settings, { ...deny, sandbox: on, model: 'opus' });
  for (const enabled of [1, 'x', null]) {
    assert.deepEqual(carry({ sandbox: { enabled }, ...deny }, { sandbox: on }).settings, { ...deny, sandbox: on });
  }
});

test('a value Claude Code only leaves out by itself, or a word that may be new, costs its key and nothing else', () => {
  const wrong = { wrongType: 'value' };
  const unknown = { unknown: true };
  const rows = [
    // The other file's value stays too, where the wrong one would have taken its place.
    ['theme', { theme: 1 }, {}, wrong],
    ['deniedMcpServers', { deniedMcpServers: 'x' }, {}, wrong],
    ['extraKnownMarketplaces', { extraKnownMarketplaces: 1 }, {}, wrong],
    ['permissions.allow', permissions({ allow: ['ALLOW', 1] }), {}, wrong],
    ['permissions.deny', permissions({ deny: ['DENY', 1, ['Read(a)']] }), {}, { ...wrong, rule: true }],
    ['hooks.Stop', hooks({ Stop: [...full().hooks.Stop, 'x', { hooks: [1] }, hook('BAD', { timeout: 'x' }), hook('BAD', { rewakeMessage: '' })] }), {}, { ...wrong, rule: true }],
    ['hooks.Notification', hooks({ Notification: 'x' }), {}, { ...wrong, rule: true }],
    ['tui', { tui: 'new' }, {}, unknown],
    ['worktree.baseRef', { worktree: { baseRef: 'new', symlinkDirectories: ['a'] } }, { worktree: { symlinkDirectories: ['a'] } }, unknown],
    ['skillOverrides', { skillOverrides: { a: 'off', b: 'new' } }, { skillOverrides: { a: 'off' } }, unknown],
    ['statusLine.type', { statusLine: { type: 'new', command: 'x' } }, {}, unknown],
    ['extraKnownMarketplaces', { extraKnownMarketplaces: { a: { source: { source: 'new' } }, b: { source: { source: 'settings', plugins: [{ source: { source: 'new' } }] } } } }, {}, unknown],
  ];
  for (const [key, add, more, how] of rows) {
    for (const [file, want, r] of inEither(full(add), { ...full(), ...more })) {
      assert.deepEqual(r, { settings: want, leftOut: [{ file, key, ...how }] }, JSON.stringify(add));
      assert.equal(leftOutNotice(r, '/r'), undefined);
      assert.equal(leftOutLine(r.leftOut), `${key} (${file}, ${how.unknown ? 'not known to SessionsAI' : 'wrong type'})`);
    }
  }
  const shared = { theme: 'dark', deniedMcpServers: [{ serverName: 'a' }], hooks: full().hooks };
  assert.deepEqual(carry(shared, { theme: 1, deniedMcpServers: 'x', hooks: null }).settings, shared);
  assert.deepEqual(carry(shared, { hooks: { Stop: null } }).settings, shared, 'no hooks for an event take none away');
  // For an event that doesn't guard, Claude Code decides on a type or shell the table doesn't have.
  const s = { hooks: { Stop: [{ hooks: [{ type: 'new', x: 1 }] }, hook('a', { shell: 'zsh' })], NewEvent: [hook('b')] } };
  assert.deepEqual(carry(s, undefined), { settings: s, leftOut: [] });
});

test('a single name of an MCP server, and any text in a list of them, come out as they went in', () => {
  for (const names of ['my-server_1', ['my server', 'a.b', 'é', '']]) {
    const s = { model: 'opus', enabledMcpjsonServers: names, disabledMcpjsonServers: names };
    assert.deepEqual(carry(s, undefined), { settings: s, leftOut: [] });
  }
});

test('what a hook does when it fails comes out as it went in, and any value of it where Claude Code takes any', () => {
  const types = [{ type: 'command', command: 'a' }, { type: 'http', url: 'https://example.com' }];
  const lenient = [{ type: 'prompt', prompt: 'a' }, { type: 'agent', prompt: 'a' }, { type: 'mcp_tool', server: 'a', tool: 'b' }];
  for (const event of ['PreToolUse', 'PermissionRequest', 'Stop']) {
    const all = [...types.flatMap((h) => ['continue', 'block'].map((onFailure) => ({ ...h, onFailure }))), ...lenient.flatMap((h) => NO_ANSWER.map((n) => ({ ...h, ...n })))];
    const s = { model: 'opus', permissions: { deny: ['D'] }, hooks: { [event]: [{ hooks: all }] } };
    assert.deepEqual(carry(s, undefined), { settings: s, leftOut: [] });
  }
});

test('a number JSON cannot hold is refused as in Claude Code, and never passed on as null', () => {
  const rows = [
    ['cleanupPeriodDays', '"cleanupPeriodDays":1e999'],
    ['statusLine.padding', '"statusLine":{"type":"command","command":"x","padding":1e999}'],
    ['sandbox.network.httpProxyPort', '"sandbox":{"network":{"httpProxyPort":-1e999}}'],
    ['desktopSessionCleanupPeriodDays', '"desktopSessionCleanupPeriodDays":1e999'],
  ];
  for (const [key, text] of rows) {
    for (const [file, , r] of inEither(JSON.parse(`{"model":"opus","permissions":{"deny":["D"]},${text}}`), {})) {
      assert.deepEqual(r.leftOut.filter((l) => l.wrongType), [{ file, key, wrongType: 'file' }]);
      assert.equal(r.stopped, undefined);
      assert.deepEqual(r.settings.permissions.deny.toSorted(), ['D', 'OTHER-DENY']);
      assert.equal(r.settings.model, undefined);
    }
  }
  const timeout = (event) => JSON.parse(`{"model":"opus","hooks":{"${event}":[{"hooks":[{"type":"command","command":"BAD","timeout":1e999},{"type":"command","command":"GOOD"}]}]}}`);
  for (const [, want, r] of inEither(timeout('PreToolUse'), { hooks: { PreToolUse: [hook('GOOD')] } })) {
    assert.deepEqual([r.settings, r.stopped], [want, undefined]);
  }
  for (const [, want, r] of inEither(timeout('Stop'), { model: 'opus', hooks: { Stop: [hook('GOOD')] } })) {
    assert.deepEqual([r.settings, r.stopped], [want, undefined]);
  }
  // Claude Code leaves out only the key.
  assert.deepEqual(carry(JSON.parse('{"model":"opus","autoCompactWindow":1e999}'), undefined).settings, { model: 'opus' });
});

test('what is passed on when the last check stops the rest fits the shapes too', () => {
  // Only something that is not from JSON can still change between the two checks.
  const late = (h, json) => ({ hooks: [{ ...h, toJSON: () => json }, ...hook('GOOD').hooks] });
  const bad = { type: 'command', command: 1 };
  const file = { permissions: { deny: ['D'] }, hooks: { PreToolUse: [late({ type: 'command', command: 'BAD' }, bad)] } };
  for (const [name, want, r] of inEither(file, { permissions: { deny: ['D'] }, hooks: { PreToolUse: [hook('GOOD')] } })) {
    const passed = JSON.parse(JSON.stringify(r.settings));
    assert.deepEqual(passed, want, name);
    assert.equal(fitted(passed, (m) => assert.fail(m.key)), passed);
    assert.deepEqual(r.stopped, ['hooks.PreToolUse']);
    assert.match(leftOutNotice(r, '/r'), /: a last check of the rest found a value Claude Code doesn't accept\. The/);
  }
});

test('hooks a file turns off stay off, and a refused file turns off only its own', () => {
  const wrong = { tui: 1 };
  const off = { disableAllHooks: true };
  assert.deepEqual(carry({ ...full(), ...off, ...wrong }, RULES).settings.hooks, RULES.hooks);
  assert.equal(carry({ ...full(), ...off, ...wrong }, RULES).settings.disableAllHooks, undefined);
  assert.equal(carry({ ...full(), ...wrong }, { ...RULES, ...off }).settings.disableAllHooks, true);
  // The last check passes on as much, and no more.
  const real = vaultWorker.mergeSettings;
  try {
    vaultWorker.mergeSettings = () => ({ tui: 1 });
    const blocks = { filesystem: { denyRead: ['~/r'], denyWrite: ['~/w'], deny: ['~/d'] } };
    const both = { permissions: { ask: ['ASK', 'OTHER-ASK'], deny: ['DENY', 'OTHER-DENY'] }, sandbox: blocks };
    let r = carry(full(), RULES);
    assert.deepEqual(r.stopped, ['tui'], 'a wrong type is found there too');
    const notice = (found) => `Only the ask and deny rules, hooks and blocked paths of the settings in /r were passed on: a last check of the rest found ${found}. The SessionsAI output channel names the keys.`;
    assert.equal(leftOutNotice(r, '/r'), notice("a value Claude Code doesn't accept"));
    vaultWorker.mergeSettings = () => ({ tui: 1, autoMode: {} });
    r = carry(full(), RULES);
    assert.deepEqual(r.stopped.toSorted(), ['autoMode', 'tui']);
    assert.equal(leftOutNotice(r, '/r'), notice("more than Claude Code would take from a repo's settings files, and a value Claude Code doesn't accept"));
    vaultWorker.mergeSettings = () => ({ tui: 'new' });
    assert.equal(leftOutNotice(carry(full(), RULES), '/r'), notice("more than Claude Code would take from a repo's settings files"), 'a word that may be new is no wrong type');
    vaultWorker.mergeSettings = () => ({ tui: 1 });
    r = carry(full(), RULES);
    assert.deepEqual(r.settings, { ...both, hooks: { PreToolUse: [hook('HOOK'), hook('OTHER-HOOK')], Stop: [hook('STOP'), hook('OTHER-STOP')] } });
    r = carry(full(), { ...RULES, ...off });
    assert.deepEqual(r.settings, both);
    r = carry({ ...full(), ...wrong, ...off }, RULES);
    assert.deepEqual(r.settings, { ...both, hooks: RULES.hooks });
  } finally {
    vaultWorker.mergeSettings = real;
  }
});

test("a refused local file's mode does not take the shared one's place, and its marketplaces neither", () => {
  const market = (repo) => ({ extraKnownMarketplaces: { m: { source: { source: 'github', repo } } } });
  const shared = { permissions: { defaultMode: 'plan' }, ...market('a/shared') };
  assert.deepEqual(carry(shared, { permissions: { defaultMode: 'auto' }, ...market('a/local'), tui: 1 }).settings, shared);
  assert.deepEqual(carry(shared, { permissions: { defaultMode: 1 } }).settings, shared);
});

/** The keys Claude Code never takes from a repo's file, but refuses the file for when their value has the wrong type (run). */
const REFUSED_BUT_NEVER_PASSED = [
  'allowAllClaudeAiMcps', 'allowClaudeInChromeWithManagedMcp', 'allowedAdminConsoleOrgUUIDs', 'allowedChannelPlugins', 'allowManagedHooksOnly',
  'allowManagedMcpServersOnly', 'allowManagedPermissionRulesOnly', 'allowNestedModelAccessUnderForceLogin', 'autoMode', 'axScreenReader',
  'blockedMarketplaces', 'channelsEnabled', 'claudeMd', 'customHeadersHelper', 'desktopSessionCleanupPeriodDays', 'disableCommandPluginSources',
  'disableDirectMcpSkills', 'disableSideloadFlags', 'disableWindowsBashCommandSplit', 'feedbackDrafts', 'forceRemoteSettingsRefresh',
  'managedSourcesBehavior', 'parentSettingsBehavior', 'permissions.denyInsteadOfPrompting', 'pluginConfigs', 'pluginSuggestionMarketplaces',
  'pluginTrustMessage', 'processWrapper', 'requiredMaximumVersion', 'requiredMinimumVersion', 'sandbox.allowAppleEvents',
  'sandbox.allowNewRepositories', 'sandbox.credentials.allowPlaintextInject', 'sandbox.credentials.awsPairs', 'sandbox.credentials.preset',
  'sandbox.credentials.sigv4', 'sandbox.filesystem.allowManagedReadPathsOnly', 'sandbox.filesystem.disabled',
  'sandbox.network.allowManagedDomainsOnly', 'sandbox.network.strictAllowlist', 'sandbox.network.tlsTerminate', 'sandbox.ripgrep',
  'sandbox.windows.backend', 'skipAutoPermissionPrompt', 'sshConfigs', 'strictKnownMarketplaces', 'wslInheritsWindowsSettings',
];
/** `file` with `value` at the dotted `key`. */
const withKey = (file, key, value) => vaultWorker.mergeSettings(file, key.split('.').reduceRight((v, k) => ({ [k]: v }), value));

test('a key that is never passed on has a shape only when Claude Code refuses the file for its value', () => {
  assert.deepEqual(Object.keys(NEVER_PASSED).sort(), REFUSED_BUT_NEVER_PASSED.toSorted());
  for (const key of REFUSED_BUT_NEVER_PASSED) {
    assert.ok(NOT_A_REPOS.includes(key), `${key} is not a repo's to set`);
    assert.ok(!KNOWN.has(key) && !shapeOf(key), `${key} is in one table only`);
  }
  const kept = { permissions: { ask: ['ASK'], deny: ['DENY'] }, hooks: full().hooks, sandbox: { filesystem: { denyRead: ['~/r'], denyWrite: ['~/w'], deny: ['~/d'] } } };
  // An object of the sandbox that had only the key in it stays, empty.
  const plain = (settings) => JSON.parse(JSON.stringify(settings).replace(/,"(network|credentials)":\{\}/, ''));
  for (const key of NOT_A_REPOS) {
    const refused = REFUSED_BUT_NEVER_PASSED.includes(key);
    // 1.5 is wrong for each of them, and for the others Claude Code takes it.
    for (const [name, want, r] of inEither(withKey(full(), key, 1.5), refused ? kept : full())) {
      assert.deepEqual(plain(r.settings), want, key);
      assert.deepEqual(r.leftOut.filter((l) => l.key === key), [{ file: name, key, ...(refused ? { wrongType: 'file' } : {}) }]);
      assert.equal(leftOutNotice(r, '/r')?.includes(`doesn't accept ${key} in`) ?? false, refused, key);
    }
    // With a value that fits, only the key is left out.
    if (refused) {
      for (const [name, want, r] of inEither(withKey(full(), key, fine(NEVER_PASSED[key])), full())) {
        assert.deepEqual([plain(r.settings), r.leftOut], [want, [{ file: name, key }]], key);
      }
    }
  }
  // The object one of them is in.
  assert.equal(carry(full({ sandbox: { windows: 1 } }), undefined).settings.model, undefined);
});

test('a wrong value inside a key that is never passed on is found, and a new word is not taken for one', () => {
  const pair = { accessKeyIdVar: 'A', secretAccessKeyVar: 'B' };
  const plugins = (source) => [{ source: 'settings', name: 'a', plugins: [{ name: 'p', source }] }];
  const refused = [
    ['autoMode', { allow: 'x' }], ['autoMode', { classifyAllShell: 1 }], ['autoMode', { hard_deny: ['x', 1] }], ['pluginConfigs', { a: { options: { b: null } } }], ['pluginConfigs', { a: 1 }],
    ['sandbox.ripgrep', {}], ['sandbox.ripgrep', { command: 'x', args: 'y' }], ['sandbox.network.tlsTerminate', { caCertPath: '' }], ['sandbox.credentials.sigv4', { streaming: 1 }],
    ['sandbox.credentials.awsPairs', [{ ...pair, sessionTokenVar: 'A' }]], ['sandbox.credentials.awsPairs', [pair, pair]], ['sandbox.credentials.awsPairs', [{ ...pair, accessKeyIdVar: 'a b' }]],
    ['sshConfigs', [{ id: 'a', name: 'b' }]], ['sshConfigs', [{ id: 'a', name: 'b', sshHost: 'c', sshPort: 1.5 }]], ['allowedChannelPlugins', ['p@m']], ['desktopSessionCleanupPeriodDays', -1],
    ['strictKnownMarketplaces', ['a/b']], ['strictKnownMarketplaces', [{ source: 'github' }]], ['strictKnownMarketplaces', [{ source: 'url', url: 'x' }]], ['blockedMarketplaces', [{ source: 1 }]],
    ...['@a..b/c', '@a../b', 'a..b'].flatMap((name) => [['blockedMarketplaces', [{ source: 'npm', package: name }]], ['strictKnownMarketplaces', plugins({ source: 'npm', package: name })]]),
    ...['http:x', 'https:/x', 'http:///x', 'http:\\\\x', 'ftp://x'].flatMap((registry) => [['blockedMarketplaces', [{ source: 'npm', package: 'a', registry }]], ['strictKnownMarketplaces', plugins({ source: 'npm', package: 'a', registry })]]),
    ...['inline', 'Inline', 'BUILTIN', 'Skills-Dir', 'a..b', '.'].map((name) => ['blockedMarketplaces', [{ source: 'settings', name, plugins: [] }]]),
    ['blockedMarketplaces', [{ source: 'npm', package: 'a b' }]], ['blockedMarketplaces', plugins('./x')], ['blockedMarketplaces', plugins({ source: 'github', repo: 'a/b', sha: 'x' })], ['blockedMarketplaces', plugins({ source: 'archive', url: 'http://example.com/a.zip' })],
  ];
  const taken = [
    ['autoMode', { allow: ['x'], other: 1 }], ['pluginConfigs', { a: { options: { b: ['x'], c: 1, d: true }, mcpServers: { s: { e: 'x' } } } }], ['sandbox.credentials.awsPairs', [pair, { accessKeyIdVar: 'C', secretAccessKeyVar: 'D' }]],
    ...['@a.b/c', '@a./b', 'a.b', 'a.'].map((name) => ['blockedMarketplaces', [{ source: 'npm', package: name }]]), ...['http://x', 'HTTPS://x', ' http://x', 'http:\n//x'].map((registry) => ['blockedMarketplaces', [{ source: 'npm', package: 'a', registry }]]),
    ...['inline-x', 'x-inline', '\u017fkills-dir', 'a.b'].map((name) => ['blockedMarketplaces', [{ source: 'settings', name, plugins: [] }]]),
    ['strictKnownMarketplaces', null], ['strictKnownMarketplaces', [{ source: 'github', repo: 'a/*' }, { source: 'skills-dir' }]], ['blockedMarketplaces', plugins({ source: 'npm', package: '@a/b' })], ['blockedMarketplaces', [{ source: 'pluginDirectory' }]],
    // A word it doesn't have.
    ['sandbox.credentials.preset', 'new'], ['strictKnownMarketplaces', [{ source: 'new' }]], ['strictKnownMarketplaces', [{ source: 'pluginDirectory' }]],
  ];
  for (const [list, wrong] of [[refused, true], [taken, false]]) {
    for (const [key, value] of list) {
      const r = carry(withKey(full(), key, value), undefined);
      assert.equal(r.settings.model, wrong ? undefined : 'opus', JSON.stringify([key, value]));
      assert.equal(r.leftOut.some((l) => l.wrongType === 'file' && l.key.startsWith(key)), wrong, JSON.stringify([key, value]));
      assert.ok(!JSON.stringify(r.settings).includes(key.split('.').at(-1)), 'never passed on');
    }
  }
});

/** A value for every shape, with all the fields it has. */
function fine({ is, ...shape }) {
  switch (is) {
    case 'flag': return true;
    case 'number': return 1;
    case 'word': return shape.words[0];
    case 'any': return 'x';
    case 'text': return ['x', 'https://example.com', 'a'.repeat(40), 'a'.repeat(64)].find((t) => !shape.like || shape.like.test(t));
    case 'source': return { source: Object.keys(shape.of)[0], ...fine(Object.values(shape.of)[0]) };
    case 'list': return shape.distinct ? [Object.fromEntries(Object.keys(shape.of.fields).map((k) => [k, k]))] : [shape.of ? fine(shape.of) : 'x'];
    case 'either': return fine(shape.of.at(-1));
    case 'object': return { ...(shape.each ? { a: fine(shape.each) } : {}), ...Object.fromEntries(Object.entries(shape.fields ?? {}).map(([k, v]) => [k, fine(v)])) };
    case 'rules': return ['Bash(x)'];
    case 'hooks': return { PreToolUse: [hook('x')], Stop: [{ matcher: 'x', ...hook('y') }] };
    case 'marketplaces': return { m: { source: { source: 'github', repo: 'a/b' } } };
    default: return assert.fail(is);
  }
}

test('every key that can be passed on has a shape, and a file with all of them in it comes out as it went in', () => {
  for (const key of KNOWN) {
    assert.ok(shapeOf(key), `${key}: add it to workerSettingsShapes.ts`);
  }
  assert.deepEqual(Object.keys(SHAPES).filter((k) => !KNOWN.has(k)), []);
  const every = Object.fromEntries(Object.entries(SHAPES).map(([k, v]) => [k, fine(v)]));
  assert.equal(fitted(every, (m) => assert.fail(m.key)), every, 'the shapes take their own values');
  // What the other rules would take out or rewrite.
  for (const k of ['autoContinueAtUsageLimit', 'bashEditDiffEnabled', 'remoteControlAtStartup', 'fastMode', 'enableArtifact']) every[k] = false;
  every.sandbox.allowUnsandboxedCommands = every.sandbox.allowNestedUserNamespaces = false;
  every.crossSessionInbound = 'refuse';
  every.forceLoginMethod = 'claudeai';
  delete every.sandbox.filesystem.ask;
  // These take out others.
  delete every.permissions.blockReadsOutsideWorkingDirectories;
  delete every.permissions.blockWritesOutsideWorkingDirectories;
  for (const [shared, local] of [[every, undefined], [undefined, every]]) {
    const file = shared ? { ...every } : every;
    if (shared) {
      OWN_ONLY.forEach((k) => delete file[k]);
      file.enabledPlugins = { 'a@m': false };
    }
    assert.deepEqual(carry(shared && file, local), { settings: file, leftOut: [] });
  }
});
const OWN_ONLY = ['skipDangerousModePermissionPrompt', 'syncClaudeAiPlugins', 'syncClaudeAiSkills', 'useAutoModeDuringPlan', 'skipWorkflowUsageWarning'];

test('the user is told which file was refused and which rules and hooks were lost, by key', () => {
  const notice = (r) => leftOutNotice(r, path.join('/code', 'repo'));
  const at = (f) => path.join('/code', 'repo', '.claude', f);
  const file = { cleanupPeriodDays: 'SECRET', permissions: { allow: ['SECRET'], deny: ['D'], defaultMode: 'auto' } };
  let r = carry(file, { model: 1, tui: 1, env: { A: 'SECRET' } }, { trusted: false });
  assert.equal(
    notice(r),
    `Claude Code doesn't accept cleanupPeriodDays in ${at('settings.json')}, so only that file's rules, hooks and blocked paths were passed on. ` +
      `Claude Code doesn't accept model, tui in ${at('settings.local.json')}, so only that file's rules, hooks and blocked paths were passed on.`,
  );
  assert.equal(lostRules(r.leftOut, 'settings.json', 'F', 'W'), undefined, 'they all arrived');
  assert.equal(
    leftOutLine(r.leftOut),
    'cleanupPeriodDays (settings.json, wrong type, for which Claude Code refuses the file), permissions.defaultMode (settings.json), permissions.allow (settings.json), ' +
      'model (settings.local.json, wrong type, for which Claude Code refuses the file), tui (settings.local.json, wrong type, for which Claude Code refuses the file), env (settings.local.json, left out with the refused file)',
  );
  // A rule or a hook lost: told by itself, and the other sentence no longer says that all of them were passed on.
  r = carry({ hooks: { PreToolUse: [hook('SECRET', { timeout: 'x' })], 'odd\nname': 1 }, permissions: { deny: [{ SECRET: 1 }] } }, undefined);
  assert.match(notice(r), /^Claude Code doesn't accept hooks\.PreToolUse in .*settings\.json, so only that file's other rules, hooks and blocked paths were passed on\.$/);
  assert.equal(
    lostRules(r.leftOut, 'settings.json', at('settings.json'), 'W'),
    `Some hooks or permission rules in ${at('settings.json')} were not passed to the Claude Code session in W: hooks.PreToolUse, (a key with an unusual name), permissions.deny have a value Claude Code doesn't accept. Fix it there.`,
  );
  assert.equal(lostRules(r.leftOut, 'settings.local.json', 'F', 'W'), undefined);
  assert.match(lostRules(carry({ hooks: { Stop: 1 } }, undefined).leftOut, 'settings.json', 'F', 'W'), /: hooks\.Stop has a value/);
});

const WIN = { worktree: ['C:\\code\\repo\\.claude\\worktrees\\w'], platform: 'win32' };
const IN_WIN = '//c/code/repo/.claude/worktrees/w';
const POSIX = { worktree: ['/code/repo/.claude/worktrees/w'], platform: 'linux' };
const IN_POSIX = '//code/repo/.claude/worktrees/w';

test('a folder in the form a rule takes: the drive as //c, brackets escaped, none for a network path (SA-609)', () => {
  for (const [dir, want] of [
    ['C:\\code\\repo', '//c/code/repo'],
    ['c:/code/repo/', '//c/code/repo'],
    ['D:\\Code\\My Repo\\', '//d/Code/My Repo'],
    // As run with Claude Code: only the brackets need it.
    ["C:\\odd [ab] (c) {d,e} !f #g 'h", "//c/odd \\[ab\\] (c) {d,e} !f #g 'h"],
    ['\\\\server\\share\\repo', undefined],
    ['//server/share/repo', undefined],
    ['\\\\?\\C:\\code\\repo', undefined],
    ['C:code', undefined],
    ['code\\repo', undefined],
  ]) {
    assert.equal(ruleFolder(dir, 'win32'), want, dir);
  }
  for (const [dir, want] of [
    ['/home/demo/repo', '//home/demo/repo'],
    ['/home/demo/repo/', '//home/demo/repo'],
    ['/home/a*b?c[d]\\e', '//home/a\\*b\\?c\\[d\\]\\\\e'],
    ['//server/repo', undefined],
    ['repo', undefined],
  ]) {
    assert.equal(ruleFolder(dir, 'linux'), want, dir);
  }
});

test("a repo's Read and Edit rules with a leading slash are passed for the worktree, from both files and in all three lists (SA-609)", () => {
  for (const [o, dir] of [[WIN, IN_WIN], [POSIX, IN_POSIX]]) {
    const list = (d) => [`Read(${d}/secrets/**)`, `Edit(${d}/**)`, `Read(${d}/a (1)/$& [b].txt)`];
    const lists = (d) => ({ permissions: { allow: list(d), ask: list(d), deny: list(d) } });
    const twice = (d) => ({ permissions: { allow: [...list(d), ...list(d)], ask: [...list(d), ...list(d)], deny: [...list(d), ...list(d)] } });
    assert.deepEqual(carry(lists(''), undefined, o), { settings: lists(dir), leftOut: [] });
    assert.deepEqual(carry(undefined, lists(''), { ...o, trusted: false }), { settings: lists(dir), leftOut: [] }, "the user's own allow rules pass the last check");
    assert.deepEqual(carry(lists(''), lists(''), o), { settings: twice(dir), leftOut: [] });
    // The repo's allow rules still wait for its trust.
    const { allow: _, ...restricts } = lists(dir).permissions;
    const r = carry(lists(''), undefined, { ...o, trusted: false });
    assert.deepEqual(r.settings, { permissions: restricts });
    assert.deepEqual(keys(r), ['settings.json: permissions.allow (trust)']);
    // A file Claude Code refuses gives its ask and deny rules, and one text counts as a list.
    assert.deepEqual(carry({ ...lists(''), cleanupPeriodDays: 'x' }, undefined, o).settings, { permissions: restricts });
    assert.deepEqual(carry({ permissions: { deny: 'Read(/secrets/**)' } }, undefined, o).settings, { permissions: { deny: [`Read(${dir}/secrets/**)`] } });
  }
});

test('when the last check stops the rest, the rules passed are the ones for the worktree, and it stops a moved allow rule too (SA-609)', () => {
  const real = vaultWorker.mergeSettings;
  const shared = { permissions: { allow: ['Edit(/s/**)'], ask: ['Read(/a/**)'], deny: ['Read(/d/**)'] } };
  const local = { permissions: { allow: ['Edit(/l/**)'], ask: ['Edit(/b/**)'] } };
  const o = { ...WIN, trusted: false };
  const want = { permissions: { ask: [`Read(${IN_WIN}/a/**)`, `Edit(${IN_WIN}/b/**)`], deny: [`Read(${IN_WIN}/d/**)`] } };
  assert.deepEqual(carry(shared, local, o).settings, { permissions: { allow: [`Edit(${IN_WIN}/l/**)`], ...want.permissions } });
  try {
    for (const allow of [['Edit(/l/**)'], [`Edit(${IN_WIN}/l/**)`, `Edit(${IN_WIN}/s/**)`]]) {
      vaultWorker.mergeSettings = () => ({ permissions: { allow } });
      const r = carry(shared, local, o);
      assert.deepEqual(r.stopped, ['permissions.allow']);
      assert.deepEqual(r.settings, want);
    }
  } finally {
    vaultWorker.mergeSettings = real;
  }
});

test('nothing else in the settings changes with the worktree (SA-609)', () => {
  const rules = [
    ...['Read', 'Edit'].flatMap((t) => [t, ...['x/**', './x', '../x', '~/x', '//x', '//c/x', '///x', '/', '', '!/x', '!x', ' /x', '**/x', '\\/x', 'C:\\x'].map((p) => `${t}(${p})`)]),
    ...['Write', 'Glob', 'Grep', 'Cd', 'Bash', 'PowerShell', 'NotebookEdit', 'MultiEdit', 'WebFetch', 'Agent', 'read', 'EDIT', 'mcp__a__Read', 'XRead'].map((t) => `${t}(/x)`),
    'Read(/x', 'Read /x', ' Read(/x)', 'Read(/x) ', 'Bash(cat Read(/x))', 'mcp__a__b', '/x', '',
  ];
  const file = {
    permissions: { allow: rules, ask: rules, deny: rules, additionalDirectories: ['/x', '../x'], defaultMode: 'plan' },
    hooks: { PreToolUse: [{ matcher: 'Read(/x)', hooks: [{ type: 'command', if: 'Read(/x)', command: 'Read(/x)' }] }] },
    sandbox: { filesystem: { denyRead: ['/x', 'Read(/x)'], denyWrite: ['./x'], allowWrite: ['/x'] } },
    env: { DEMO: 'Read(/x)' },
    model: 'Read(/x)',
  };
  for (const o of [WIN, POSIX, { ...WIN, worktree: [...WIN.worktree, 'D:\\real'] }]) {
    assert.deepEqual(carry(file, undefined, o), { settings: file, leftOut: [] });
    assert.deepEqual(carry(undefined, file, o), { settings: file, leftOut: [] });
    // Beside a rule that does change, in the same place of the list.
    const mixed = carry({ ...file, permissions: { ...file.permissions, deny: [...rules, 'Read(/x)', ...rules] } }, undefined, { ...o, worktree: o.worktree.slice(0, 1) });
    assert.deepEqual(mixed.settings, { ...file, permissions: { ...file.permissions, deny: [...rules, `Read(${o === POSIX ? IN_POSIX : IN_WIN}/x)`, ...rules] } });
  }
});

test("a worktree reached through a link gets its ask and deny rules for both paths, and its allow rules for the session's folder only (SA-609)", () => {
  const file = { permissions: { allow: ['Edit(/x)'], ask: ['Read(/x)'], deny: ['Edit(/x)', 'Read(y)'] } };
  const o = { ...WIN, worktree: ['L:\\w', 'C:\\real\\w'] };
  assert.deepEqual(carry(file, undefined, o).settings, {
    permissions: { allow: ['Edit(//l/w/x)'], ask: ['Read(//l/w/x)', 'Read(//c/real/w/x)'], deny: ['Edit(//l/w/x)', 'Edit(//c/real/w/x)', 'Read(y)'] },
  });
  // A mapped drive, whose real folder is a network path: the one form there is.
  assert.deepEqual(carry(file, undefined, { ...o, worktree: ['L:\\w', '\\\\server\\share\\w'] }), {
    settings: { permissions: { allow: ['Edit(//l/w/x)'], ask: ['Read(//l/w/x)'], deny: ['Edit(//l/w/x)', 'Read(y)'] } },
    leftOut: [],
  });
});

test('for a worktree on a network path the rules stay as they are, and that is told only when there is one (SA-609)', () => {
  const o = { ...WIN, worktree: ['\\\\server\\share\\w'] };
  const file = { permissions: { deny: ['Read(/x)'] } };
  assert.deepEqual(carry(file, undefined, o), { settings: file, leftOut: [], unrooted: true });
  assert.deepEqual(carry({ permissions: { deny: ['Read(x)'] } }, undefined, o), { settings: { permissions: { deny: ['Read(x)'] } }, leftOut: [] });
  // Not of a rule that isn't passed on anyway.
  assert.equal(carry({ permissions: { allow: ['Read(/x)'] } }, undefined, { ...o, trusted: false }).unrooted, undefined);
});

/** `{ sandbox: { network: { x: v } } }` for `put('sandbox.network.x', v)`. */
const put = (key, v) => key.split('.').reduceRight((inner, k) => ({ [k]: inner }), v);
const valueAt = (s, key) => key.split('.').reduce((v, k) => v?.[k], s);

const PORTS = { 'sandbox.network.httpProxyPort': 8080, 'sandbox.network.socksProxyPort': 8081 };
const PATHS = { 'sandbox.filesystem.allowRead': ['/srv/r'], 'sandbox.filesystem.allowWrite': ['/srv/w'] };
const HOSTS = { 'sandbox.network.allowedDomains': ['example.com'] };
const FOLDERS = { 'permissions.additionalDirectories': ['../x'] };
const FOLDERS_IN = put('permissions.additionalDirectories', ['../x']);
const MEMORY = { autoMemoryDirectory: '/srv/memory' };
/** What each setting makes Claude Code ignore in a repo's file (SA-610). `both`: in the user's own local file too. `tools`: whose allow rules. */
const ADMIN = {
  both: {
    'sandbox.excludedCommands': ['docker *'], 'sandbox.ignoreViolations': { npm: ['/etc'] }, ...PATHS, ...HOSTS, ...PORTS,
    'sandbox.network.allowUnixSockets': ['/run/x'], 'sandbox.network.allowMachLookup': ['com.example'],
    'sandbox.network.allowAllUnixSockets': true, 'sandbox.network.allowLocalBinding': true, 'sandbox.enableWeakerNestedSandbox': true, 'sandbox.enableWeakerNetworkIsolation': true,
  },
  repos: FOLDERS,
  tools: ['Edit', 'WebFetch'],
};
const READS = { both: PATHS, repos: { ...FOLDERS, ...MEMORY, 'sandbox.autoAllowBashIfSandboxed': true }, tools: ['Edit'] };
const WRITES = { both: {}, repos: { ...FOLDERS, ...MEMORY }, tools: [] };
const STRICT = { both: { ...HOSTS, ...PORTS }, repos: {}, tools: ['WebFetch'] };
const NO_READ = { both: PATHS, repos: {}, tools: ['Edit'] };
const NO_HOST = { both: PORTS, repos: {}, tools: [] };
const LOCKED = [
  ['managed', 'sandbox.allowUnsandboxedCommands', false, ADMIN, 'sandbox.allowUnsandboxedCommands is off in the managed settings'],
  ['managed', 'sandbox.allowUnsandboxedCommands', 'false', ADMIN],
  ['managed', 'sandbox.allowUnsandboxedCommands', 1, ADMIN],
  ['managed', 'sandbox.network.allowManagedDomainsOnly', true, ADMIN, 'sandbox.network.allowManagedDomainsOnly is on in the managed settings'],
  ['managed', 'sandbox.network.allowManagedDomainsOnly', 'true', ADMIN],
  ['managed', 'permissions.blockReadsOutsideWorkingDirectories', true, READS, 'permissions.blockReadsOutsideWorkingDirectories is on in the managed settings'],
  ['user', 'permissions.blockReadsOutsideWorkingDirectories', true, READS, 'permissions.blockReadsOutsideWorkingDirectories is on in your own settings'],
  ['managed', 'permissions.blockWritesOutsideWorkingDirectories', true, WRITES],
  ['user', 'permissions.blockWritesOutsideWorkingDirectories', true, WRITES],
  ['managed', 'sandbox.network.strictAllowlist', true, STRICT],
  ['user', 'sandbox.network.strictAllowlist', true, STRICT, 'sandbox.network.strictAllowlist is on in your own settings'],
  ...['filesystem.denyRead', 'filesystem.deny', 'filesystem.ask'].map((k) => ['managed', `sandbox.${k}`, ['~/x'], NO_READ, 'reading a path is denied in the managed settings']),
  ['managed', 'sandbox.credentials.files', [{ path: '~/x', mode: 'deny' }], NO_READ],
  ['managed', 'sandbox.credentials.preset', 'standard', NO_READ],
  ['managed', 'permissions.deny', ['Bash(x)', 'Read(~/x/**)'], NO_READ],
  ['managed', 'sandbox.network.deniedDomains', ['example.org'], NO_HOST, 'a domain is denied in the managed settings'],
  ['managed', 'permissions.deny', ['WebFetch(domain:example.org)'], NO_HOST],
  ['user', 'sandbox.filesystem.ask', ['~/x'], { both: { 'sandbox.filesystem.allowRead': ['/srv/r'] }, repos: {}, tools: [] }, 'sandbox.filesystem.ask is set in your own settings'],
];
/** All of the above, and what stays whatever is on. */
const STAYS = { model: 'opus', permissions: { ask: ['A'], deny: ['Edit(/no/**)'] }, sandbox: { enabled: true, filesystem: { denyRead: ['~/no'] }, network: { deniedDomains: ['no.example'] } } };
const TOOL_RULES = { Edit: ['Edit(src/**)', 'Edit'], WebFetch: ['WebFetch(domain:example.com)', 'WebFetch'], other: ['Bash(npm test)', 'EditX', 'Read(~/a)'] };
const LOOSE = [...Object.entries({ ...ADMIN.both, ...READS.repos }).map(([k, v]) => put(k, v)), { permissions: { allow: Object.values(TOOL_RULES).flat() } }].reduce(vaultWorker.mergeSettings, STAYS);

test("what the user's or managed settings make Claude Code ignore in a repo's file is left out, and only that (SA-610)", () => {
  assert.deepEqual(carry(LOOSE, undefined), { settings: LOOSE, leftOut: [] }, 'nothing is on');
  for (const [whose, key, value, takes, because] of LOCKED) {
    const why = `${whose} ${key} ${JSON.stringify(value)}`;
    for (const [shared, local, own] of [[LOOSE, undefined, true], [undefined, LOOSE, false], [undefined, LOOSE, true]]) {
      const r = carry(shared, local, { [whose]: put(key, value), localIsOwn: own });
      const repos = !!shared || !own;
      const gone = { ...takes.both, ...(repos ? takes.repos : {}) };
      const tools = repos ? takes.tools : [];
      assert.equal(r.stopped, undefined, why);
      for (const k of Object.keys({ ...ADMIN.both, ...READS.repos })) {
        assert.deepEqual(valueAt(r.settings, k), k in gone ? undefined : valueAt(LOOSE, k), `${why}: ${k}`);
      }
      assert.deepEqual(r.settings.permissions.allow, Object.entries(TOOL_RULES).flatMap(([t, rules]) => (tools.includes(t) ? [] : rules)), why);
      assert.deepEqual([r.settings.model, r.settings.permissions.ask, r.settings.permissions.deny], ['opus', ['A'], ['Edit(/no/**)']], why);
      assert.deepEqual([r.settings.sandbox.enabled, r.settings.sandbox.filesystem.denyRead, r.settings.sandbox.network.deniedDomains], [true, ['~/no'], ['no.example']], why);
      assert.deepEqual(r.leftOut.map((l) => (l.part ? `${l.key} ${l.part}` : l.key)).sort(), [...Object.keys(gone), ...tools.map((t) => `permissions.allow ${t} rules`)].sort(), why);
      assert.equal(new Set(r.leftOut.map((l) => l.because)).size, Math.min(1, r.leftOut.length), why);
      if (because && r.leftOut.length) {
        assert.equal(r.leftOut[0].because, because);
      }
    }
  }
});

test("a setting that is off, of a wrong type, or in the wrong file makes nothing go (SA-610)", () => {
  for (const o of [
    { managed: { sandbox: { enabled: true, allowUnsandboxedCommands: true, network: { allowManagedDomainsOnly: false, strictAllowlist: 'false', deniedDomains: [] }, filesystem: { denyRead: [], denyWrite: ['~/x'] } }, permissions: { deny: ['Bash(x)', 1] } } },
    { managed: { sandbox: { allowUnsandboxedCommands: 'true', network: { allowManagedDomainsOnly: null } }, permissions: { blockReadsOutsideWorkingDirectories: false } } },
    { managed: { sandbox: 'x', permissions: null } },
    // Only managed settings count for these, and a user's file with a wrong type counts for nothing.
    { user: { sandbox: { enabled: true, allowUnsandboxedCommands: false, network: { allowManagedDomainsOnly: true, deniedDomains: ['x'] }, filesystem: { denyRead: ['~/x'] } } } },
    { user: { permissions: { blockReadsOutsideWorkingDirectories: 'true', blockWritesOutsideWorkingDirectories: false }, sandbox: { network: { strictAllowlist: 1 } } } },
    { user: [], managed: null },
  ]) {
    assert.deepEqual(carry(LOOSE, undefined, o), { settings: LOOSE, leftOut: [] }, JSON.stringify(o));
  }
});

test("a repo can't turn off the sandbox, or its being required, against the user's settings under a managed rule (SA-610)", () => {
  const off = { sandbox: { enabled: false, failIfUnavailable: false } };
  const rule = { sandbox: { allowUnsandboxedCommands: false } };
  const user = { sandbox: { enabled: true, failIfUnavailable: true } };
  for (const [s, l] of [[off, undefined], [undefined, off]]) {
    assert.deepEqual(carry(s, l, { user, managed: rule }).settings, undefined);
    assert.deepEqual(carry(s, l, { user: 'unknown', managed: rule }).settings, undefined);
    assert.deepEqual(carry(s, l, { user, managed: 'unknown' }).settings, undefined);
    // The user's own `false`, or none, is not undone.
    assert.deepEqual(carry(s, l, { managed: rule }).settings, off);
    assert.deepEqual(carry(s, l, { user: { sandbox: { enabled: true } }, managed: rule }).settings, { sandbox: { failIfUnavailable: false } });
    assert.deepEqual(carry(s, l, { user }).settings, off, 'no rule');
  }
  // The other file's `true` counts again, as in the repo.
  assert.deepEqual(carry({ sandbox: { enabled: true } }, off, { user, managed: rule }).settings, { sandbox: { enabled: true } });
});

test("a block the repo's own file turns on holds for both of its files (SA-610)", () => {
  const block = { permissions: { blockReadsOutsideWorkingDirectories: true } };
  for (const [s, l, own] of [[{ ...block, ...MEMORY }, undefined, true], [MEMORY, block, true], [block, MEMORY, false]]) {
    const r = carry(s, l, { localIsOwn: own });
    assert.deepEqual(r.settings, block);
    assert.equal(r.leftOut[0].because, "permissions.blockReadsOutsideWorkingDirectories is on in the repo's settings");
  }
  assert.deepEqual(carry(block, MEMORY).settings, { ...block, ...MEMORY }, "the user's own file may name it");
});

test("without an answer about the managed settings, or the user's, all that may be ignored is left out (SA-610)", () => {
  const all = { permissions: { allow: TOOL_RULES.other, ask: ['A'], deny: ['Edit(/no/**)'] }, model: 'opus' };
  const plain = (r) => ({ ...r.settings, sandbox: undefined });
  const r = carry(LOOSE, undefined, { managed: 'unknown' });
  assert.deepEqual(plain(r), { ...all, sandbox: undefined });
  assert.deepEqual(r.settings.sandbox, { enabled: true, filesystem: { denyRead: ['~/no'] }, network: { deniedDomains: ['no.example'] } });
  assert.ok(r.leftOut.length > 15 && r.leftOut.every((l) => l.unsure && l.because === "Claude Code didn't say which managed settings apply"));
  // The user's file alone can't lock what only managed settings do.
  const u = carry(LOOSE, undefined, { user: 'unknown' });
  assert.deepEqual(u.settings.sandbox.excludedCommands, ['docker *']);
  assert.deepEqual([u.settings.autoMemoryDirectory, u.settings.permissions.additionalDirectories, u.settings.sandbox.network.allowedDomains], [undefined, undefined, undefined]);
  // A setting that is known to be on is named, not the missing answer.
  const known = carry({ ...MEMORY, sandbox: { excludedCommands: ['x'] } }, undefined, { managed: 'unknown', user: { permissions: { blockReadsOutsideWorkingDirectories: true } } });
  assert.deepEqual(known.leftOut.map((l) => [l.key, !!l.unsure]), [['autoMemoryDirectory', false], ['sandbox.excludedCommands', true]]);
  // So is the missing trust, for what waits for that anyway.
  const untrusted = carry({ ...FOLDERS_IN, sandbox: { excludedCommands: ['x'] } }, undefined, { managed: 'unknown', trusted: false });
  assert.deepEqual(untrusted.leftOut, [
    { file: 'settings.json', key: 'permissions.additionalDirectories', untilTrusted: true },
    { file: 'settings.json', key: 'sandbox.excludedCommands', because: "Claude Code didn't say which managed settings apply", unsure: true },
  ]);
});

test('a block in a repo file Claude Code refuses takes nothing out of the other file; one in the user\'s own file still does (SA-610)', () => {
  for (const key of ['blockReadsOutsideWorkingDirectories', 'blockWritesOutsideWorkingDirectories']) {
    const block = { permissions: { [key]: true } };
    const refused = { ...block, cleanupPeriodDays: '30' };
    for (const localIsOwn of [false, true]) {
      const r = carry(FOLDERS_IN, refused, { localIsOwn });
      assert.deepEqual(r.settings, FOLDERS_IN);
      assert.ok(r.leftOut.every((l) => l.file === 'settings.local.json' && !l.because), JSON.stringify(r.leftOut));
      assert.equal(carry(FOLDERS_IN, { ...block, cleanupPeriodDays: 30 }, { localIsOwn }).settings.permissions.additionalDirectories, undefined);
    }
    assert.deepEqual(carry(refused, FOLDERS_IN, { localIsOwn: false }).settings, FOLDERS_IN);
    assert.equal(carry(FOLDERS_IN, undefined, { user: refused }).settings, undefined);
  }
});

test('an empty list gives nothing, so it is neither left out nor a reason to ask for the managed settings (SA-610)', () => {
  const empty = { permissions: { allow: [], additionalDirectories: [] }, sandbox: { excludedCommands: [], ignoreViolations: {}, filesystem: { allowRead: [], allowWrite: [] }, network: { allowedDomains: [] } } };
  for (const o of [{ managed: 'unknown' }, { user: 'unknown' }, { managed: { sandbox: { allowUnsandboxedCommands: false } } }, { user: { permissions: { blockReadsOutsideWorkingDirectories: true } } }]) {
    assert.deepEqual(carry(empty, undefined, o), { settings: empty, leftOut: [] }, JSON.stringify(o));
  }
  for (const trusted of [true, false]) {
    assert.equal(needsManaged({ shared: empty, local: empty, user: undefined, trusted, localIsOwn: true, terminal: false, home: HOME, worktree: [] }), false);
  }
  // Nor is it said to wait for trust. A list with something in it still does.
  const waits = { ...empty, enabledMcpjsonServers: [], extraKnownMarketplaces: {}, env: {} };
  for (const managed of [undefined, 'unknown']) {
    assert.deepEqual(carry(waits, undefined, { trusted: false, terminal: true, managed }), { settings: waits, leftOut: [] });
  }
  const some = carry({ ...waits, permissions: { allow: ['Bash(x)'], additionalDirectories: [] } }, undefined, { trusted: false, terminal: true });
  assert.deepEqual(some.leftOut, [{ file: 'settings.json', key: 'permissions.allow', untilTrusted: true }]);
});

test('a start asks for the managed settings only when they can change what is passed on (SA-610)', () => {
  const needs = (shared, local, o = {}) => needsManaged({ shared, local, user: undefined, trusted: true, localIsOwn: true, terminal: false, home: HOME, worktree: [], ...o });
  for (const s of [undefined, STAYS, { permissions: { allow: ['Bash(x)'], blockReadsOutsideWorkingDirectories: true }, sandbox: { enabled: false, failIfUnavailable: false, network: { allowLocalBinding: false } } }]) {
    assert.equal(needs(s, undefined), false, JSON.stringify(s));
    assert.equal(needs(undefined, s), false, JSON.stringify(s));
  }
  for (const [k, v] of Object.entries({ ...ADMIN.both, ...READS.repos })) {
    assert.equal(needs(put(k, v), undefined), true, k);
    assert.equal(needs(undefined, put(k, v)), k in ADMIN.both, `${k}, the user's own file`);
  }
  const allow = { permissions: { allow: ['Edit(src/**)'] } };
  assert.equal(needs(allow, undefined), true);
  assert.equal(needs(undefined, allow), false);
  assert.equal(needs(allow, undefined, { trusted: false }), false, 'it is left out anyway');
  assert.equal(needs(MEMORY, undefined, { user: { permissions: { blockReadsOutsideWorkingDirectories: true } } }), false, 'as is this');
  assert.equal(needs({ sandbox: { enabled: false } }, undefined, { user: { sandbox: { enabled: true } } }), true);
});

test('the last check stops an entry put back in, and takes no rule of the user for one of the repo (SA-610)', () => {
  const real = vaultWorker.mergeSettings;
  const user = { permissions: { blockReadsOutsideWorkingDirectories: true } };
  const managed = { sandbox: { allowUnsandboxedCommands: false } };
  const shared = { permissions: { allow: ['Edit(a/**)', 'Bash(s)'], ask: ['A'] }, ...MEMORY };
  const local = { permissions: { allow: ['Edit(b/**)', 'Bash(l)'], additionalDirectories: ['../l'] } };
  for (const o of [{ user }, { managed }, { user, managed: 'unknown' }]) {
    const r = carry(shared, local, o);
    assert.equal(r.stopped, undefined);
    assert.deepEqual(r.settings.permissions, { allow: ['Bash(s)', 'Edit(b/**)', 'Bash(l)'], ask: ['A'], additionalDirectories: ['../l'] });
  }
  try {
    for (const [add, key, o] of [
      [{ permissions: { allow: ['Edit(a/**)', 'Edit(b/**)'] } }, 'permissions.allow', { user }],
      [MEMORY, 'autoMemoryDirectory', { user }],
      [{ permissions: { additionalDirectories: ['../l', '../s'] } }, 'permissions.additionalDirectories', { managed }],
      [{ sandbox: { excludedCommands: ['x'] } }, 'sandbox.excludedCommands', { managed }],
      [{ sandbox: { failIfUnavailable: false } }, 'sandbox.failIfUnavailable', { managed, user: { sandbox: { failIfUnavailable: true } } }],
    ]) {
      vaultWorker.mergeSettings = () => ({ model: 'opus', ...add });
      const r = carry(shared, local, o);
      assert.deepEqual(r.stopped, [key]);
      assert.deepEqual(r.settings, { permissions: { ask: ['A'] } });
    }
  } finally {
    vaultWorker.mergeSettings = real;
  }
});

test('the log and the message name the key and the setting that is on, never a value (SA-610)', () => {
  const s = { permissions: { allow: ['Edit(SECRET)', 'Bash(SECRET)'], additionalDirectories: ['SECRET'] }, sandbox: { excludedCommands: ['SECRET'] } };
  let r = carry(s, undefined, { managed: { sandbox: { allowUnsandboxedCommands: false } } });
  const on = 'sandbox.allowUnsandboxedCommands is off in the managed settings';
  assert.equal(
    leftOutLine(r.leftOut),
    `sandbox.excludedCommands (settings.json, ignored in a repo's file while ${on}), permissions.additionalDirectories (settings.json, ignored in a repo's file while ${on}), permissions.allow (settings.json, Edit rules, ignored in a repo's file while ${on})`,
  );
  assert.equal(
    leftOutNotice(r, '/r'),
    `Left out, since Claude Code ignores them in a repo's settings files while ${on}: sandbox.excludedCommands, permissions.additionalDirectories, permissions.allow (Edit rules).`,
  );
  r = carry(s, undefined, { managed: 'unknown', user: { permissions: { blockWritesOutsideWorkingDirectories: true } } });
  assert.equal(
    leftOutNotice(r, '/r'),
    "Left out, since Claude Code ignores it in a repo's settings files while permissions.blockWritesOutsideWorkingDirectories is on in your own settings: permissions.additionalDirectories. " +
      "Left out, since Claude Code didn't say which managed settings apply: sandbox.excludedCommands, permissions.allow (Edit rules).",
  );
  assert.match(leftOutLine(r.leftOut), /sandbox\.excludedCommands \(settings\.json, Claude Code didn't say which managed settings apply\)/);
  // What waits for trust as well is told by itself; a folder that trust wouldn't bring back is not.
  r = carry(s, undefined, { trusted: false, user: { permissions: { blockReadsOutsideWorkingDirectories: true } } });
  assert.equal(
    leftOutNotice(r, '/r'),
    'Left out until you trust the repo in Claude Code: permissions.allow. To trust it, run claude in /r once and accept its question. ' +
      "Left out, since Claude Code ignores them in a repo's settings files while permissions.blockReadsOutsideWorkingDirectories is on in your own settings: permissions.additionalDirectories, permissions.allow (Edit rules).",
  );
  assert.ok(!/SECRET/.test(leftOutLine(r.leftOut)));
});

test('a random mix of both files never passes on more than the rules allow', () => {
  // A small seeded generator, so a failure repeats.
  let seed = 608;
  const rnd = (n) => ((seed = (seed * 1103515245 + 12345) % 2147483648), Math.floor((seed / 2147483648) * n));
  const pick = (list) => list[rnd(list.length)];
  const PROTO = '__proto__';
  // Every value of the file "S" or "L" says so. Objects are pairs, so that a key can be __proto__, or be there twice.
  const text = (v) => (v && v.pairs ? '{' + v.pairs.map(([k, x]) => JSON.stringify(k) + ':' + text(x)).join(',') + '}' : Array.isArray(v) ? '[' + v.map(text).join(',') + ']' : JSON.stringify(v));
  const file = (f, depth = 0) => {
    const list = () => [f + rnd(9), ...(rnd(6) ? [] : [pick([1, null, { pairs: [] }, [f + 'in']])]), f + rnd(9)];
    const group = (name) => ({ pairs: [['hooks', [{ pairs: [['type', 'command'], ['command', f + name], ...(rnd(6) ? [] : [['timeout', 'x']])] }]]] });
    const odd = () => pick([null, 'x', 1, [], { pairs: [] }]);
    const obj = (makers, n) => ({ pairs: Array.from({ length: rnd(n) + 1 }, () => pick(makers)).map(([k, make]) => [k, rnd(9) ? make() : odd()]) });
    const permissions = () => obj([['allow', list], ['ask', list], ['deny', list], ['additionalDirectories', list], ['defaultMode', () => pick(['auto', 'bypassPermissions', 'plan', 'acceptEdits'])], ['denyInsteadOfPrompting', () => true], ['unheardOf', () => f], [PROTO, permissions]], 5);
    const makers = [
      ['permissions', permissions],
      ['permissions', permissions],
      ['hooks', () => ({ pairs: [['Stop', [group('stop1'), group('stop2')]], ['PreToolUse', rnd(8) ? [group('pre')] : 'x']] })],
      ['tui', () => pick(['default', 'new', 1])],
      ['cleanupPeriodDays', () => pick([30, 'x'])],
      ['theme', () => pick(['dark', 1])],
      ['statusLine', () => ({ pairs: [['type', 'command'], ...(rnd(4) ? [['command', f]] : [])] })],
      ['env', () => obj([['HOME', () => f], ['DEMO', () => f], [PROTO, () => ({ pairs: [['HOME', f]] })]], 3)],
      ['enabledPlugins', () => ({ pairs: [[f + '@m', true], ['off@m', false]] })],
      ['autoMode', () => f],
      ['unheardOf', () => f],
      ['permissions.allow', list],
      ['additionalMarketplaces', () => ({ pairs: [['m', { pairs: [['headersHelper', f]] }]] })],
      ['skipDangerousModePermissionPrompt', () => true],
      ['forceLoginMethod', () => 'gateway'],
      ['fastMode', () => pick([true, false])],
      ['extraKnownMarketplaces', () => ({ pairs: [['m', { pairs: [['headersHelper', f]] }]] })],
      ['sandbox', () => ({ pairs: [['unheardOf', f], ['filesystem', { pairs: [['ask', list()], ['deny', [f + 'deny']], ['unheardOf', f], [PROTO, { pairs: [['disabled', true]] }]] }]] })],
      ...(depth < 2 ? [[PROTO, () => file(f, depth + 1)]] : []),
    ];
    return obj(makers, 7);
  };
  const from = (v, f) => JSON.stringify(v ?? null).includes('"' + f);
  for (let i = 0; i < 4000; i++) {
    const [s, l] = [text(file('S')), text(file('L'))];
    const o = { trusted: !!rnd(2), localIsOwn: !!rnd(2), terminal: !!rnd(2), managed: pick([undefined, undefined, 'unknown']), user: pick([undefined, { permissions: { blockReadsOutsideWorkingDirectories: true } }]) };
    const [shared, local] = [rnd(9) ? JSON.parse(s) : undefined, rnd(9) ? JSON.parse(l) : undefined];
    const r = carry(shared, local, o);
    // As Claude Code would read it.
    const got = JSON.parse(JSON.stringify(r.settings ?? {}));
    const why = JSON.stringify({ i, s, l, o, got });
    const p = got.permissions ?? {};
    assert.equal(r.stopped, undefined, why);
    // Nothing Claude Code would refuse, and every rule and hook that fits.
    assert.deepEqual(fitted(got, () => assert.fail(why)), got, why);
    assert.ok(!/__proto__|unheardOf|permissions\.allow|additionalMarketplaces|autoMode|bypassPermissions|"auto"|denyInstead|"HOME"|gateway|headersHelper|"fastMode":[^f]|"disabled"|"filesystem":\{[^}]*"ask"/.test(JSON.stringify(got)), why);
    for (const file of [shared, local]) {
      for (const k of ['ask', 'deny']) {
        for (const rule of [file?.permissions?.[k]].flat().filter((x) => typeof x === 'string')) {
          assert.ok(p[k]?.includes(rule), why);
        }
      }
      for (const [event, groups] of Object.entries(file?.hooks ?? {}).filter(([, g]) => Array.isArray(g))) {
        for (const g of groups.filter((x) => x.hooks[0].timeout === undefined)) {
          assert.ok(got.hooks[event].some((x) => x.hooks[0].command === g.hooks[0].command), why);
        }
      }
    }
    for (const [f, own] of [['S', false], ['L', o.localIsOwn]]) {
      if (!own) {
        assert.ok(o.trusted || !(from(p.allow, f) || from(p.additionalDirectories, f)), why);
        assert.ok(!(o.managed || o.user) || !from(p.additionalDirectories, f), why);
        assert.ok(o.trusted || !o.terminal || !from(got.env, f), why);
        assert.notEqual(got.enabledPlugins?.[f + '@m'], true, why);
      }
    }
    assert.ok(o.localIsOwn || got.skipDangerousModePermissionPrompt === undefined, why);
    assert.ok(o.trusted || got.extraKnownMarketplaces === undefined, why);
  }
});

/** What Claude Code 2.1.357 answered to `get_settings` with each file passed (SA-622), by case. */
const replies = Object.fromEntries(
  fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-stream', 'worker-settings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((l) => [l.case, l.response.response]),
);
const PASSED = '/demo/storage/worker-settings/settings-0123456789abcdef.json';

test('what Claude Code refused of the passed file is told from its reply, and no other file counts', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(replies).map(([name, r]) => [name, refusedKeys(r, PASSED)])),
    {
      good: undefined,
      refused: { keys: ['cleanupPeriodDays'], all: true },
      hook: { keys: ['hooks.PreToolUse'], all: true },
      others: undefined,
      both: { keys: ['cleanupPeriodDays'], all: true },
      notJson: { keys: [], all: true },
      empty: undefined,
    },
  );
  // Another worker's file, and the same one written another way.
  assert.equal(refusedKeys(replies.refused, PASSED.replace('0123', '4567')), undefined);
  assert.deepEqual(refusedKeys(replies.refused, PASSED.toUpperCase().replaceAll('/', '\\')), { keys: ['cleanupPeriodDays'], all: true });
  // Something of the file applies all the same.
  assert.deepEqual(refusedKeys({ ...replies.good, errors: replies.refused.errors }, PASSED), { keys: ['cleanupPeriodDays'], all: false });
});

test('an odd get_settings reply tells nothing, and a key with odd characters is not repeated', () => {
  for (const r of [undefined, null, 1, 'x', [], {}, { sources: {} }, { sources: null, errors: replies.refused.errors }]) {
    assert.equal(refusedKeys(r, PASSED), 'unknown', JSON.stringify(r));
  }
  for (const errors of [undefined, null, {}, 'x', [null, 1, 'x', [], {}, { file: 1 }, { path: 'model' }]]) {
    assert.equal(refusedKeys({ sources: [], errors }, PASSED), undefined, JSON.stringify(errors));
  }
  const errors = [{ file: PASSED }, { file: PASSED, path: 3 }, { file: PASSED, path: 'env.[a](b)' }, { file: PASSED, path: 'model', message: 'MARKED' }, { file: PASSED, path: 'model' }];
  assert.deepEqual(refusedKeys({ sources: [null, 'flagSettings', {}], errors }, PASSED), { keys: ['(a key with an unusual name)', 'model'], all: true });
});

test('the warning names the keys, never a value, and says whether the turn was stopped', () => {
  const told = (name, stopped) => refusedNotice(refusedKeys(replies[name], PASSED).keys, '/repo/wt', '/repo', stopped);
  assert.equal(
    told('refused', true),
    "Claude Code refused the settings passed to the Claude Code session in /repo/wt: it doesn't accept cleanupPeriodDays. None of the hooks and permission rules passed on from /repo apply there, so the turn was stopped. If you send the message again, it runs without them, unless Claude Code has restarted since then, which a change of permission mode or effort can do: the first turn after a restart is stopped again. To have them apply, first take cleanupPeriodDays out of the repo's .claude settings files and end the chat.",
  );
  assert.match(told('hook', false), /: it doesn't accept hooks\.PreToolUse\. None of .* apply there, and the session goes on without them\. To have them apply, first take hooks\.PreToolUse out of the repo's/);
  assert.match(told('notJson', true), /: it couldn't read them\. None of .* To have them apply, first check the repo's \.claude settings files and end the chat\.$/);
  assert.match(refusedNotice(['a', 'b', 'c', 'd', 'e'], '/w', '/r', false), /doesn't accept a, b, c, d and 1 more\. .* first take a, b, c, d and 1 more out of the repo's \.claude settings files and end the chat\.$/);
  assert.match(refusedNotice(['a', 'b'], '/w', '/r', true), /doesn't accept a, b\. .* first take a, b out of the repo's/);
  for (const name of ['refused', 'hook', 'both', 'notJson']) {
    assert.ok(!/Expected|received|Invalid|secret/.test(told(name, true)), name);
  }
});
