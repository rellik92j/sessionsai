'use strict';
// What a worker is given of its repo's settings files (SA-608).

const assert = require('node:assert');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { carriedSettings, KNOWN, leftOutLine, leftOutNotice, lostRules, overreach, readIfThere, repoTrusted, trustFiles } = require('../out/workerSettings.js');
const { fitted, SHAPES, shapeOf } = require('../out/workerSettingsShapes.js');
const vaultWorker = require('../out/vaultWorker.js');

const HOME = '/home/demo';
const carry = (shared, local, o = {}) => carriedSettings({ shared, local, trusted: true, localIsOwn: true, terminal: false, home: HOME, ...o });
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
      assert.match(leftOutNotice(r, '/code/repo'), /^Only the ask and deny rules, hooks and sandbox blocks of the settings in \/code\/repo were passed on/);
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
  // Beside an `ask`, whatever it holds, one value counts as a list and null as none.
  for (const [ask, more] of [['~/a', ['~/a']], [null, []], [[], []], [1, []]]) {
    const [fs, leftOut] = block({ ask, deny: { path: '~/d' }, denyRead: '~/r', denyWrite: '~/w' });
    assert.deepEqual(fs, { deny: [{ path: '~/d' }], denyRead: ['~/r', ...more], denyWrite: ['~/w', ...more] });
    // Told as a block only when there was one.
    assert.equal(leftOutLine(leftOut), `sandbox.filesystem.ask (settings.json${more.length ? ', passed on as a block' : ''})`);
    assert.deepEqual(block({ ask, deny: null, denyRead: null, denyWrite: null, allowRead: ['/srv'] })[0], { allowRead: ['/srv'], ...(more.length ? { denyRead: more, denyWrite: more } : {}) });
  }
  // A wrong value beside it does not cost its blocks.
  const r = carry({ model: 'opus', sandbox: { filesystem: { ask: '~/a', denyRead: 1, denyWrite: [1, '~/w'] } } }, undefined);
  assert.deepEqual(r.settings, { sandbox: { filesystem: { denyRead: ['~/a'], denyWrite: ['~/w', '~/a'] } } });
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

test('a file with a value Claude Code refuses gives its rules, hooks and blocks, and the other file is passed whole', () => {
  const kept = { permissions: { ask: ['ASK'], deny: ['DENY'] }, hooks: full().hooks, sandbox: { filesystem: { denyRead: ['~/r'], denyWrite: ['~/w'], deny: ['~/d'] } } };
  const hookless = (events) => ({ ...kept, hooks: { ...kept.hooks, ...events } });
  const rows = [
    // At the top.
    ...[{ cleanupPeriodDays: 'x' }, { cleanupPeriodDays: 0 }, { model: null }, { env: [] }, { tui: 1 }, { fastMode: 'true' }, { $schema: 1 }, { disableAllHooks: 'x' }].map((add) => [Object.keys(add)[0], add]),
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
      const wrong = [{ matcher: 1, hooks: [] }, 'x', {}, { hooks: 'x' }, ...[{ timeout: 'x' }, { timeout: 0 }, { shell: 'zsh' }, { command: undefined }, { type: 'new' }, { async: 1 }, { args: [1] }].map((h) => hook('BAD', h)), { hooks: [{ type: 'http', url: 'no url' }] }];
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
    ['hooks.Stop', hooks({ Stop: [...full().hooks.Stop, 'x', { hooks: [1] }, hook('BAD', { timeout: 'x' })] }), {}, { ...wrong, rule: true }],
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

/** A value for every shape, with all the fields it has. */
function fine({ is, ...shape }) {
  switch (is) {
    case 'flag': return true;
    case 'number': return 1;
    case 'word': return shape.words[0];
    case 'text': case 'any': return 'x';
    case 'list': return [shape.of ? fine(shape.of) : 'x'];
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
  for (const k of ['autoContinueAtUsageLimit', 'bashEditDiffEnabled', 'remoteControlAtStartup', 'fastMode']) every[k] = false;
  every.sandbox.allowUnsandboxedCommands = every.sandbox.allowNestedUserNamespaces = false;
  every.crossSessionInbound = 'refuse';
  every.forceLoginMethod = 'claudeai';
  delete every.sandbox.filesystem.ask;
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
    `Claude Code doesn't accept cleanupPeriodDays in ${at('settings.json')}, so only that file's rules, hooks and sandbox blocks were passed on. ` +
      `Claude Code doesn't accept model, tui in ${at('settings.local.json')}, so only that file's rules, hooks and sandbox blocks were passed on.`,
  );
  assert.equal(lostRules(r.leftOut, 'settings.json', 'F', 'W'), undefined, 'they all arrived');
  assert.equal(
    leftOutLine(r.leftOut),
    'cleanupPeriodDays (settings.json, wrong type, for which Claude Code refuses the file), permissions.defaultMode (settings.json), permissions.allow (settings.json), ' +
      'model (settings.local.json, wrong type, for which Claude Code refuses the file), tui (settings.local.json, wrong type, for which Claude Code refuses the file), env (settings.local.json, left out with the refused file)',
  );
  // A rule or a hook lost: told by itself, and the other sentence no longer says that all of them were passed on.
  r = carry({ hooks: { PreToolUse: [hook('SECRET', { timeout: 'x' })], 'odd\nname': 1 }, permissions: { deny: [{ SECRET: 1 }] } }, undefined);
  assert.match(notice(r), /^Claude Code doesn't accept hooks\.PreToolUse in .*settings\.json, so only that file's other rules, hooks and sandbox blocks were passed on\.$/);
  assert.equal(
    lostRules(r.leftOut, 'settings.json', at('settings.json'), 'W'),
    `Some hooks or permission rules in ${at('settings.json')} were not passed to the Claude Code session in W: hooks.PreToolUse, (a key with an unusual name), permissions.deny have a value Claude Code doesn't accept. Fix it there.`,
  );
  assert.equal(lostRules(r.leftOut, 'settings.local.json', 'F', 'W'), undefined);
  assert.match(lostRules(carry({ hooks: { Stop: 1 } }, undefined).leftOut, 'settings.json', 'F', 'W'), /: hooks\.Stop has a value/);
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
    const o = { trusted: !!rnd(2), localIsOwn: !!rnd(2), terminal: !!rnd(2) };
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
        assert.ok(o.trusted || !o.terminal || !from(got.env, f), why);
        assert.notEqual(got.enabledPlugins?.[f + '@m'], true, why);
      }
    }
    assert.ok(o.localIsOwn || got.skipDangerousModePermissionPrompt === undefined, why);
    assert.ok(o.trusted || got.extraKnownMarketplaces === undefined, why);
  }
});
