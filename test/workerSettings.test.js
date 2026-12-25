'use strict';
// What a worker is given of its repo's settings files (SA-608).

const assert = require('node:assert');
const { test } = require('node:test');
const path = require('node:path');
const { carriedSettings, leftOutLine, leftOutNotice, repoTrusted, trustFiles } = require('../out/workerSettings.js');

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
  const s = { enableAllProjectMcpServers: true, enabledMcpjsonServers: ['a'], disabledMcpjsonServers: ['b'], extraKnownMarketplaces: { m: {} }, additionalMarketplaces: { m: {} }, attributionProject: 'p' };
  assert.deepEqual(carry(s, undefined).settings, s);
  assert.deepEqual(carry(s, undefined, { trusted: false }).settings, { disabledMcpjsonServers: ['b'] });
  assert.deepEqual(carry({ enableAllProjectMcpServers: false }, undefined, { trusted: false }).settings, { enableAllProjectMcpServers: false });
  // Marketplaces wait in the user's own local file too.
  assert.deepEqual(carry(undefined, s, { trusted: false }).settings, { enableAllProjectMcpServers: true, enabledMcpjsonServers: ['a'], disabledMcpjsonServers: ['b'] });
});

test('in a terminal, which asks about trust, helpers and env of an untrusted repo are not given ahead of the answer', () => {
  const s = { env: { DEMO: '1' }, apiKeyHelper: 'x', awsAuthRefresh: 'x', awsCredentialExport: 'x', gcpAuthRefresh: 'x', otelHeadersHelper: 'x', autoMemoryDirectory: 'x', model: 'opus' };
  assert.deepEqual(carry(s, undefined, { trusted: false, terminal: true }).settings, { model: 'opus' });
  assert.deepEqual(carry(s, undefined, { trusted: false }).settings, s, 'Chat here never asks, and Claude Code uses them there');
  assert.deepEqual(carry(s, undefined, { terminal: true }).settings, s);
  assert.deepEqual(carry(undefined, s, { trusted: false, terminal: true }).settings, s, "the user's own file");
});

test("keys a repo's file cannot set are left out, at any depth", () => {
  const s = {
    autoMode: { allow: ['x'] },
    skipAutoPermissionPrompt: true,
    processWrapper: 'x',
    allowManagedHooksOnly: true,
    diffTool: 'x',
    permissions: { denyInsteadOfPrompting: true },
    sandbox: { enabled: true, ripgrep: {}, filesystem: { disabled: true, denyRead: ['~/x'] }, network: { strictAllowlist: false, tlsTerminate: {}, allowedDomains: ['example.com'] }, credentials: { preset: 'none' } },
    worktree: { location: 'x', baseRef: 'head' },
    someNewKey: { any: 1 },
  };
  for (const r of [carry(s, undefined), carry(undefined, s)]) {
    assert.deepEqual(r.settings, {
      sandbox: { enabled: true, filesystem: { denyRead: ['~/x'] }, network: { allowedDomains: ['example.com'] }, credentials: {} },
      worktree: { baseRef: 'head' },
      someNewKey: { any: 1 },
    });
    assert.equal(r.leftOut.length, 12);
  }
});

test('keys with a side a repo may take keep that side only', () => {
  const on = { autoContinueAtUsageLimit: true, bashEditDiffEnabled: true, remoteControlAtStartup: true, crossSessionInbound: 'accept', remote: { defaultEnvironmentId: 'ccpool_1' }, sandbox: { allowUnsandboxedCommands: true, allowNestedUserNamespaces: true } };
  const off = { autoContinueAtUsageLimit: false, bashEditDiffEnabled: false, remoteControlAtStartup: false, crossSessionInbound: 'refuse', remote: { defaultEnvironmentId: 'env_1' }, sandbox: { allowUnsandboxedCommands: false, allowNestedUserNamespaces: false } };
  assert.equal(carry(on, undefined).settings, undefined);
  assert.equal(carry(on, undefined).leftOut.length, 7);
  assert.deepEqual(carry(off, undefined), { settings: off, leftOut: [] });
});

test("some keys are for the user's own local file only", () => {
  const s = { skipDangerousModePermissionPrompt: true, syncClaudeAiPlugins: true, syncClaudeAiSkills: true, useAutoModeDuringPlan: true, enabledPlugins: { 'a@m': true, 'b@m': false } };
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
  const deny = { path: '~/.pgpass', mode: 'deny' };
  r = carry({ sandbox: { credentials: { files: [deny, { path: 'x', mode: 'mask' }], envVars: [{ name: 'X', mode: 'mask' }] } } }, undefined);
  assert.deepEqual(r.settings.sandbox.credentials, { files: [deny], envVars: [] });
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
  const told = leftOutNotice(r.leftOut, '/code/repo');
  assert.match(told, /until you trust the repo in Claude Code: permissions\.allow\. To trust it, run claude in \/code\/repo once/);
  assert.match(told, /doesn't take it from a repo's settings files: permissions\.defaultMode\./);
  assert.ok(!told.includes('VALUE') && !told.includes('autoMode'));
  assert.equal(leftOutNotice(carry({ autoMode: {} }, undefined).leftOut, 'x'), undefined);
  assert.equal(leftOutNotice([], 'x'), undefined);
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
});
