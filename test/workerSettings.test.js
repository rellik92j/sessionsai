'use strict';
// What a worker is given of its repo's settings files (SA-608).

const assert = require('node:assert');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { carriedSettings, leftOutLine, leftOutNotice, overreach, readIfThere, repoTrusted, trustFiles } = require('../out/workerSettings.js');
const vaultWorker = require('../out/vaultWorker.js');

const HOME = '/home/demo';
const carry = (shared, local, o = {}) => carriedSettings({ shared, local, trusted: true, localIsOwn: true, terminal: false, home: HOME, ...o });
const keys = (r) => r.leftOut.map((l) => `${l.file}: ${l.key}${l.untilTrusted ? ' (trust)' : ''}`);

test('bypassPermissions and auto are passed on from neither file, trusted or not; the other modes are', () => {
  for (const mode of ['bypassPermissions', 'auto', 'BypassPermissions', ['auto'], null]) {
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
    sandbox: { enabled: true, ripgrep: {}, filesystem: { disabled: true, denyRead: ['~/x'] }, network: { strictAllowlist: false, tlsTerminate: {}, allowedDomains: ['example.com'] }, credentials: { preset: 'none' }, windows: { backend: 'mxc' } },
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
    permissions: { ask: ['A', { odd: 1 }], deny: ['D'], allow: ['L'] },
    sandbox: { enabled: true, network: { allowedDomains: ['example.com'] }, filesystem: {}, credentials: { files: [{ path: '~/.pgpass', mode: 'deny' }] }, ignoreViolations: { 'npm run': ['/etc/hosts'] } },
    hooks: { NewEvent: [{ hooks: [], newField: 1 }] },
    worktree: { baseRef: 'head' },
  };
  const names = ['someNewKey', 'permissions.allow', '(a key with an unusual name)', 'permissions.allow.more', 'permissions.newRule', 'sandbox.newOne', 'sandbox.network.deep', 'sandbox.filesystem.newOne', 'sandbox.credentials.newOne', 'sandbox.credentials.files.extra'];
  for (const [r, file] of [[carry(s(), undefined), 'settings.json'], [carry(undefined, s()), 'settings.local.json']]) {
    assert.deepEqual(r.settings, want);
    assert.equal(r.stopped, undefined);
    assert.deepEqual(r.leftOut, names.map((key) => ({ file, key, unknown: true })));
    const line = leftOutLine(r.leftOut);
    assert.ok(line.startsWith(`someNewKey (${file}, not known to SessionsAI), `), line);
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
  assert.deepEqual(carry(odd, undefined, { trusted: false }).settings, odd);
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
  const local = { permissions: { allow: ['L'], ask: ['B'], defaultMode: 'auto' }, hooks: { Stop: [{ matcher: 'x' }] } };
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
      [JSON.parse('{"model":[{"__proto__":{}}]}'), '__proto__'],
    ]) {
      vaultWorker.mergeSettings = () => ({ model: 'opus', ...add });
      const r = carry(shared, local, o);
      assert.deepEqual(r.stopped, [key]);
      assert.deepEqual(r.settings, { permissions: { ask: ['A', 'B'], deny: ['D'] }, hooks: { Stop: [{ hooks: [] }, { matcher: 'x' }] } });
      assert.match(leftOutNotice(r, '/code/repo'), /^Only the ask and deny rules and hooks of the settings in \/code\/repo were passed on/);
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
    for (const v of [true, 'true', 1, null]) {
      for (const [r, file] of [[carry({ fastMode: v, model: 'opus' }, undefined, o), 'settings.json'], [carry(undefined, { fastMode: v, model: 'opus' }, o), 'settings.local.json']]) {
        assert.deepEqual(r, { settings: { model: 'opus' }, leftOut: [{ file, key: 'fastMode' }] });
        assert.equal(leftOutLine(r.leftOut), `fastMode (${file})`);
      }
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

test('sandbox paths to deny of a wrong shape are left out, and cost the worker nothing else', () => {
  const rules = { permissions: { ask: ['Bash(git push:*)'], deny: ['Read(.env)'] } };
  const inFiles = (deny, o) => [
    ['settings.json', carry({ sandbox: { filesystem: { deny, denyRead: ['~/r'] } } }, rules, o)],
    ['settings.local.json', carry(rules, { sandbox: { filesystem: { deny, denyRead: ['~/r'] } } }, o)],
  ];
  for (const o of [{}, { trusted: false, localIsOwn: false, terminal: true }]) {
    // No list: nothing of it is passed.
    for (const deny of ['~/D', null, 1, true, {}, { path: '~/D' }]) {
      for (const [file, r] of inFiles(deny, o)) {
        assert.deepEqual(r, { settings: { ...rules, sandbox: { filesystem: { denyRead: ['~/r'] } } }, leftOut: [{ file, key: 'sandbox.filesystem.deny' }] }, JSON.stringify(deny));
        assert.equal(leftOutLine(r.leftOut), `sandbox.filesystem.deny (${file})`);
      }
    }
    // A list: the entries that are fine still arrive.
    const fine = ['~/D', { path: '~/W', access: 'write' }];
    for (const wrong of [1, null, true, {}, { access: 'write' }, { path: 1 }, { path: null }, { path: ['~/x'] }, ['~/x']]) {
      for (const [file, r] of inFiles([fine[0], wrong, fine[1]], o)) {
        assert.deepEqual(r, { settings: { ...rules, sandbox: { filesystem: { denyRead: ['~/r'], deny: fine } } }, leftOut: [{ file, key: 'sandbox.filesystem.deny' }] }, JSON.stringify(wrong));
      }
    }
  }
  // One file's wrong shape does not cost the other its entries.
  assert.deepEqual(carry({ sandbox: { filesystem: { deny: '~/S' } } }, { sandbox: { filesystem: { deny: ['~/L'] } } }).settings, { sandbox: { filesystem: { deny: ['~/L'] } } });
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
    const list = () => [f + rnd(9), f + rnd(9)];
    const odd = () => pick([null, 'x', 1, [], { pairs: [] }]);
    const obj = (makers, n) => ({ pairs: Array.from({ length: rnd(n) + 1 }, () => pick(makers)).map(([k, make]) => [k, rnd(9) ? make() : odd()]) });
    const permissions = () => obj([['allow', list], ['ask', list], ['deny', list], ['additionalDirectories', list], ['defaultMode', () => pick(['auto', 'bypassPermissions', 'plan', 'acceptEdits'])], ['denyInsteadOfPrompting', () => true], ['unheardOf', () => f], [PROTO, permissions]], 5);
    const makers = [
      ['permissions', permissions],
      ['permissions', permissions],
      ['hooks', () => ({ pairs: [['Stop', list()]] })],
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
    const o = { trusted: !!rnd(2), localIsOwn: !!rnd(2), terminal: !!rnd(2) };
    const r = carry(rnd(9) ? JSON.parse(s) : undefined, rnd(9) ? JSON.parse(l) : undefined, o);
    // As Claude Code would read it.
    const got = JSON.parse(JSON.stringify(r.settings ?? {}));
    const why = JSON.stringify({ i, s, l, o, got });
    const p = got.permissions ?? {};
    assert.equal(r.stopped, undefined, why);
    assert.ok(!/__proto__|unheardOf|permissions\.allow|additionalMarketplaces|autoMode|bypassPermissions|"auto"|denyInstead|"HOME"|gateway|headersHelper|"fastMode":[^f]|"disabled"|"filesystem":\{[^}]*"ask"/.test(JSON.stringify(got)), why);
    for (const [f, own] of [['S', false], ['L', o.localIsOwn]]) {
      if (!own) {
        assert.ok(o.trusted || !(from(p.allow, f) || from(p.additionalDirectories, f)), why);
        assert.ok(o.trusted || !o.terminal || !from(got.env, f), why);
        assert.notEqual(got.enabledPlugins?.[f + '@m'], true, why);
      }
    }
    assert.ok(o.localIsOwn || got.skipDangerousModePermissionPrompt === undefined, why);
    assert.ok(o.trusted || got.extraKnownMarketplaces === undefined, why);
  }
});
