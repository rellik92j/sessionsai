// Compares src/workerSettingsShapes.ts, the shapes SessionsAI expects of a repo's settings, with what a real `claude`
// accepts (SA-614). Run it by hand after adding a key to the table, or when a new Claude Code is out. It is not part of the
// extension, of the tests or of a release.
//
//   npm run compile
//   node scripts/check-settings-shapes.mjs [--claude <path>] [--parallel <n>]
//
// 1. Every key of both tables with values that fit and values that don't, and `sandbox.filesystem` with `ask` beside its lists,
//    as they are in a file: do both refuse the same ones?
// 2. Files with one wrong value, put through `carriedSettings` beside a file with rules and a hook: does all of that arrive?
//    And `sandbox.filesystem.ask`: is what is passed for it a block for the same paths, and are the same ones allowed beside it?
//
// Each `claude` runs in a throwaway folder with an empty CLAUDE_CONFIG_DIR and is asked only for `initialize` and
// `get_settings`: no login, no turn, no tokens. It takes about ten minutes. Exits with 1 when the two disagree.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { fitted, NEVER_PASSED, SHAPES, shapeOf } = require('../out/workerSettingsShapes.js');
const { carriedSettings } = require('../out/workerSettings.js');

const option = (name, otherwise) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : otherwise);
const claude = option('--claude', 'claude');
const parallel = Number(option('--parallel', 4));

// ---- Asking Claude Code ----

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC|CLAUDE)/i.test(k)));

/** Everything goes in here, and is removed at the end: a `claude` that has exited can hold its folder a little longer. */
const all = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-shapes-'));
process.on('exit', () => {
  try {
    fs.rmSync(all, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  } catch {
    console.log(`Could not remove ${all}`);
  }
});

/** What Claude Code says of `text`, a settings file passed with `--settings`: the paths it refuses and what it uses, or that it exited. */
async function ask(text) {
  const root = fs.mkdtempSync(path.join(all, 'run-'));
  const [cwd, config, file] = ['repo', 'config', 'settings.json'].map((n) => path.join(root, n));
  execFileSync('git', ['init', '-q', cwd]);
  fs.mkdirSync(config);
  fs.writeFileSync(file, text);
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--settings', file];
  const child = spawn(claude, args, { cwd, env: { ...env, CLAUDE_CONFIG_DIR: config } });
  const answers = {};
  let [out, err] = ['', ''];
  child.stderr.on('data', (d) => (err += d));
  child.stdin.on('error', () => {}); // It may exit before it reads.
  child.stdout.on('data', (d) => {
    const lines = (out + d).split('\n');
    out = lines.pop();
    for (const line of lines.filter((l) => l.includes('"control_response"'))) {
      const { response } = JSON.parse(line);
      answers[response.request_id] = response.response;
    }
    if (answers.settings) {
      child.stdin.end();
    }
  });
  const closed = new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
  const timer = setTimeout(() => child.kill(), 120_000);
  for (const [request_id, subtype] of [['init', 'initialize'], ['settings', 'get_settings']]) {
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id, request: { subtype } }) + '\n');
  }
  const code = await closed;
  clearTimeout(timer);
  if (!answers.settings && !/failed validation/.test(err)) {
    throw new Error(`claude gave no answer (exit ${code}): ${err.trim().slice(0, 300)}`);
  }
  return { exited: !answers.settings, refused: (answers.settings?.errors ?? []).map((e) => e.path), used: answers.settings?.effective ?? {} };
}

async function each(list, work) {
  const out = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await work(list[i]);
      }
    }),
  );
  return out;
}

// ---- The values to try ----

/** `v` as JSON, with the number in it that JSON.parse reads as Infinity and JSON.stringify can't write. */
const json = (v) => JSON.stringify(v, (_, x) => (x === Infinity ? '1e999' : x))?.replaceAll('"1e999"', '1e999');

const ANY = ['zzz', '', 'a b', 'a.b', 'a:b', 0, 1, -1, 0.5, 1.5, 1e16, Infinity, true, false, null, [], ['x'], ['a b', 'a.b', 'a:b'], [''], [1], [null], [{}], ['x', 1], [['x']], {}, { a: 'x' }, { a: 1 }, { a: true }, { a: ['x'] }, { a: [1] }, { a: null }, { a: {} }];
/** Fewer, for what is deep inside. */
const FEW = ['zzz', '', 'a b', 1, true, null, [], ['x'], [1], {}, { a: 'x' }, { a: 1 }];
const command = { type: 'command', command: 'x' };
/** What a hook does when it fails: `command` and `http` ones take two words, the others anything. */
const FAILURES = [{ type: 'http', url: 'https://example.com' }, { type: 'prompt', prompt: 'x' }, { type: 'agent', prompt: 'x' }, { type: 'mcp_tool', server: 'a', tool: 'b' }, command].flatMap((h) =>
  ['continue', 'block', 'deny', '', 'Block', 1, true, null].map((onFailure) => ({ ...h, onFailure })),
);
const HOOKS = [
  command,
  ...FAILURES,
  { type: 'command' }, { command: 'x' }, { type: 'zzz', command: 'x' }, { ...command, zzz: 1 },
  ...[['command', [1, '']], ['timeout', ['x', 0, 0.5, Infinity]], ['if', [1, '', 'Bash(']], ['args', [1, ['a'], [''], [1]]], ['shell', ['zzz', '', 'bash', 'powershell']], ...['statusMessage', 'rewakeMessage', 'rewakeSummary'].map((k) => [k, [1, '', 'a b']]), ...['once', 'async', 'asyncRewake'].map((k) => [k, [1, true]])].flatMap(([k, vs]) => vs.map((v) => ({ ...command, [k]: v }))),
  ...['prompt', 'agent'].flatMap((type) => [{ type }, { type, prompt: 'x' }, { type, prompt: '' }, { type, prompt: 1 }, { type, prompt: 'x', model: 1 }, { type, prompt: 'x', model: '' }]),
  { type: 'prompt', prompt: 'x', continueOnBlock: 1 },
  ...[{}, { url: 'https://example.com' }, { url: 'zzz' }, { url: '' }, { url: 'https://example.com', headers: { a: 1 } }, { url: 'https://example.com', headers: { a: '' } }, { url: 'https://example.com', allowedEnvVars: [1] }].map((h) => ({ type: 'http', ...h })),
  ...[{ server: 'a' }, { server: 'a', tool: 'b' }, { server: '', tool: 'b' }, { server: 'a', tool: '' }, { server: 1, tool: 'b' }, { server: 'a', tool: 'b', input: 1 }].map((h) => ({ type: 'mcp_tool', ...h })),
];
const EVENTS = ['x', 1, false, {}, { hooks: [command] }, null, [], ['x'], [null], [{}], [{ hooks: 'x' }], [{ hooks: [] }], [{ matcher: 1, hooks: [command] }], [{ matcher: '', hooks: [command] }], [{ matcher: 'Bash', hooks: [command, 'x'] }], ...HOOKS.map((h) => [{ hooks: [h] }])];
const MARKETS = [
  ...['url', 'github', 'git', 'npm', 'file', 'directory', 'skills-dir', 'hostPattern', 'pathPattern', 'settings', 'archive', 'zzz', 1].map((source) => ({ source })),
  ...['github', 'url', 'npm', 'git-subdir', 'archive', 'unsupported', 'git', 'pip', 'zzz', 1].map((source) => ({ source: 'settings', name: 'a', plugins: [{ name: 'p', source: { source } }] })),
];

/** `sandbox.filesystem` as it is in a file: `ask` and `deny` change what is accepted beside them. */
const BESIDE_ASK = [undefined, null, [], { path: 1 }, '~/a', { path: '~/a', access: 'write' }, [{ path: '~/a', access: 'write' }, '~/b'], [{ file: '~/a' }], { reason: '~/a' }].flatMap((ask) =>
  [undefined, null, '~/d', ['~/d'], [{ path: ['~/d'], access: 'write' }]].flatMap((deny) =>
    [{}, ...['denyRead', 'denyWrite'].flatMap((k) => ['~/r', null, 1].map((v) => ({ [k]: v })))].map((more) => JSON.parse(JSON.stringify({ ask, deny, ...more }))),
  ),
);
/** Beside an entry of `ask` without a path, anything is accepted as these. SessionsAI is stricter, for a Claude Code that doesn't know `ask`. */
const ALLOW_BESIDE_ASK = [undefined, null, 1, [], {}, ['~/a'], ['~/a', 1], ['~/a', {}], [[]], [{ path: 1 }], [{ reason: '~/a' }], [{ file: '~/a' }], [{ path: ['~/a', 1] }], [{ path: '~/a', access: 'write' }], [{ path: '~/a', access: 'write' }, null]].flatMap((ask) =>
  ['allowRead', 'allowWrite'].flatMap((k) => ['~/r', null, [1]].map((v) => JSON.parse(JSON.stringify({ ask, [k]: v })))),
);

/** What a masked credential can have, and how it goes together. The same beside `deny` isn't looked at. */
const MASKING = [
  ...['(a)', '(?<n>a)', 'a|()', '(a)\\2', '(a{1000}){1000}', '(?:a)', '\\(a\\)', '[(]a[)]', '(?<!a)', '(', ')', '*(a)', '(?i)(a)', '[z-a](a)'].map((extract) => ({ extract })),
  ...[['a'], ['a', ''], ['a', 1], [' '], []].flatMap((maskClaims) => [{ maskClaims }, { maskClaims, decode: 'jwt' }]),
  { decode: 'jwt', extract: '(a)' }, ...['warn', 'deny', 'error'].flatMap((onExtractNoMatch) => [{ onExtractNoMatch, decode: 'jwt' }, { onExtractNoMatch, extract: '(a)' }]),
];
const masked = (field) => ['mask', 'deny'].flatMap((mode) => [...MASKING.map((m) => [{ [field]: 'a', mode, ...m }]), ...['a/', '/', 'a/.', 'a\\'].map((v) => [{ [field]: v, mode }])]);

/** Sources in a list of marketplaces that are right or wrong only in their text. */
const inSettings = (more) => ({ source: 'settings', name: 'a', plugins: [], ...more });
const LISTED = [
  ...['@a..b/c', '@a../b', 'a..b', '@a.b/c', '@a./b', 'a.', '.a', 'A'].flatMap((name) => [{ source: 'npm', package: name }, inSettings({ plugins: [{ name: 'p', source: { source: 'npm', package: name } }] })]),
  ...['http:x', 'https:/x', 'http:///x', 'http:\\\\x', 'http://x', 'HTTPS://x', ' http://x', 'http:\n//x', 'ftp://x'].flatMap((registry) => [{ source: 'npm', package: 'a', registry }, inSettings({ plugins: [{ name: 'p', source: { source: 'npm', package: 'a', registry } }] })]),
  ...['Inline', 'BUILTIN', 'Skills-Dir', '\u017fkills-dir', 'inline-x', 'a..b', '.'].map((name) => inSettings({ name })),
].map((source) => [source]);

/** `sandbox.filesystem.ask` as it is in a file: which paths does each block? */
const WRITE = { path: '~/p', access: 'write' };
const ASKS = [
  '~/p', ['~/p', WRITE], WRITE, [WRITE], [WRITE, { file: '~/q' }, 1], [[WRITE]], [['~/q', WRITE]], { paths: ['~/p'] }, [{ '~/k': 1, 'a/b': 1, '~': 1, 'a~b': 1, 'C:\\x': 1, '.ssh': 1, '*': 1, plain: 1 }], [{ '~/k': 'write' }],
  ...[{ path: '~/p' }, { path: '~/p', access: 'read' }, { paths: ['~/p'] }, { file: '~/p' }, { file: '~/p', access: 'write', reason: '~/r' }, { a: { b: [{ c: '~/p', reason: '~/r', access: '~/s', yesLasts: '~/t' }] } }, { reason: '~/r' }, { reason: { path: '~/r' } }, { access: '~/r' }, { path: 1 }, { path: [] }].map((e) => [e]),
  ...[{ reason: 'x' }, { reason: '' }, { reason: 1 }, { reason: null }, { yesLasts: 'session' }, { yesLasts: 'forever' }, { yesLasts: '' }, { yesLasts: null }, { access: 'Write' }, { access: ['write'] }, { access: null }, { more: 1 }, { more: 'a b' }, { path: ['~/p', '~/q'] }, { path: ['~/p', 1] }, { path: [['~/p']] }, { path: WRITE }, { path: [WRITE] }, { path: '' }].map((more) => [{ ...WRITE, ...more }]),
];

/** A value that fits `shape`. */
function fine(shape) {
  switch (shape.is) {
    case 'flag': return true;
    case 'any': return 'x';
    case 'text': return ['x', 'https://example.com', 'a'.repeat(40), 'a'.repeat(64)].find((t) => !shape.like || shape.like.test(t));
    case 'number': return 1;
    case 'word': return shape.words[0];
    case 'rules': return ['Bash(x)'];
    case 'list': return [shape.of ? fine(shape.of) : 'x'];
    case 'source': return withSource(...Object.entries(shape.of)[0]);
    case 'object': return Object.fromEntries([...(shape.needs ?? []).map((n) => [n, fine(shape.fields[n])]), ...(shape.each ? [['a', fine(shape.each)]] : [])]);
    case 'either': return fine(shape.of[0]);
    case 'hooks': return { PreToolUse: [{ hooks: [command] }] };
    case 'marketplaces': return { a: { source: { source: 'github', repo: 'a/b' } } };
  }
}

const withSource = (source, shape) => ({ source, ...fine(shape) });

/** The values to try for `shape`: those of `some`, and the ones it names. */
function tries(shape, some = ANY) {
  switch (shape.is) {
    case 'word': return [...some, ...shape.words];
    case 'either': return [...some, ...shape.of.flatMap((s) => tries(s, some))];
    case 'list': return [...some, ...(shape.of && shape.of.is !== 'text' ? tries(shape.of, some).map((v) => [v]) : []), ['a*b'], ['a*']];
    case 'object': {
      const whole = fine(shape);
      return [...some, whole, ...Object.entries(shape.fields ?? {}).flatMap(([k, s]) => tries(s, some).map((v) => ({ ...whole, [k]: v }))), ...(shape.each ? tries(shape.each, some).map((v) => ({ a: v })) : [])];
    }
    case 'source': return [...some, { source: 'zzz' }, { source: 1 }, ...Object.entries(shape.of).flatMap(([k, s]) => [{ source: k }, ...tries(s, FEW).filter((v) => v && typeof v === 'object' && !Array.isArray(v)).map((v) => ({ ...withSource(k, s), ...v }))])];
    case 'hooks': return [...ANY, ...['PreToolUse', 'PermissionRequest', 'Stop'].flatMap((e) => EVENTS.map((v) => ({ [e]: v })))];
    case 'marketplaces': return [...ANY, ...MARKETS.map((source) => ({ a: { source } }))];
    default: return some;
  }
}

/** The keys to try by themselves: those of an object that may have any of its fields are tried one by one. */
function units(shape, key) {
  const parts = shape.is === 'object' && shape.fields && !shape.needs && !shape.soft ? Object.entries(shape.fields).flatMap(([k, s]) => units(s, `${key}.${k}`)) : [];
  // `ask` changes what is accepted beside it, so it is only in the second half.
  return key === 'sandbox.filesystem.ask' ? [] : parts.length ? [...parts, [key, ANY.filter((v) => !v || typeof v !== 'object' || Array.isArray(v) || !Object.keys(v).length)]] : [[key, tries(shape)]];
}

const carried = (files) => carriedSettings({ trusted: true, localIsOwn: true, terminal: false, worktree: [], ...files });
const put = (into, key, value) => {
  const names = key.split('.');
  const last = names.pop();
  names.reduce((o, k) => (o[k] ??= {}), into)[last] = value;
};
const clash = (a, b) => a === b || a.startsWith(b + '.') || b.startsWith(a + '.');

// ---- 1. The table ----

/** With one of these, a wrong value anywhere stops the process before it answers. */
const ALONE = ['sandbox', 'sandbox.enabled', 'sandbox.failIfUnavailable'];
const NO_OBJECTS = ANY.filter((v) => !v || typeof v !== 'object' || Array.isArray(v));
const PAIR = { accessKeyIdVar: 'A', secretAccessKeyVar: 'B' };
const keys = [
  ...Object.entries(SHAPES).flatMap(([key, shape]) => units(shape, key)),
  ...Object.entries(NEVER_PASSED).map(([key, shape]) => [key, tries(shape)]),
  ['sandbox.windows', NO_OBJECTS],
  ['sandbox.filesystem', [...BESIDE_ASK, ...ALLOW_BESIDE_ASK]],
  ['sandbox.credentials.files', masked('path')],
  ['sandbox.credentials.envVars', masked('name')],
  ['blockedMarketplaces', LISTED],
  ['strictKnownMarketplaces', LISTED],
];
// Claude Code looks at the pairs together only when nothing else in `sandbox` is wrong.
const pairs = [[{ ...PAIR, sessionTokenVar: 'B' }], [PAIR, PAIR], [PAIR, { accessKeyIdVar: 'C', secretAccessKeyVar: 'D' }]].map((value) => ({ key: 'sandbox.credentials.awsPairs', value, alone: true }));
const cases = [...pairs, ...keys.flatMap(([key, values]) => [...new Map(values.map((v) => [json(v), v])).values()].map((value) => ({ key, value, alone: ALONE.includes(key) })))];
// Many keys go in one process.
const runs = [];
for (const c of cases) {
  let run = c.alone ? undefined : runs.find((r) => !r.alone && !r.cases.some((o) => clash(o.key, c.key)));
  if (!run) {
    runs.push((run = { alone: c.alone, cases: [] }));
  }
  run.cases.push(c);
}
console.log(`${claude}: ${cases.length} values for ${new Set(cases.map((c) => c.key)).size} keys, in ${runs.length} processes`);
let wrong = 0;
const say = (line) => {
  wrong++;
  console.log(line);
};
const newWords = [];
const stricter = [];
await each(runs, async (run) => {
  const settings = {};
  run.cases.forEach(({ key, value }) => put(settings, key, value));
  const { exited, refused } = await ask(json(settings));
  for (const { key, value } of run.cases) {
    const theirs = exited || refused.some((p) => p === key || p.startsWith(key + '.'));
    const file = {};
    put(file, key, value);
    const { leftOut } = carried({ shared: file });
    const ours = leftOut.some((l) => l.wrongType === 'file');
    // A word the table doesn't have, or a mode it leaves to workerSettings.ts: left out, and the rest of the file is passed.
    const open = typeof value === 'string' && shapeOf(key)?.open;
    let word = false;
    fitted(file, (m) => (word ||= m.costs === 'word'));
    const what = `${key} = ${json(value)}`;
    if (theirs && !ours && !word && !open) {
      say(`NOT CAUGHT   ${what}: Claude Code refuses it, SessionsAI passes on the rest of its file`);
    } else if (!theirs && ours && key === 'sandbox.filesystem' && (Object.hasOwn(value, 'allowRead') || Object.hasOwn(value, 'allowWrite'))) {
      stricter.push(what);
    } else if (!theirs && ours) {
      say(`TOO STRICT   ${what}: Claude Code accepts it, SessionsAI refuses its file`);
    } else if (!theirs && word) {
      newWords.push(what);
    }
  }
});
if (newWords.length) {
  console.log(`Accepted, but not known to the table, so left out:\n  ${newWords.join('\n  ')}`);
}
if (stricter.length) {
  console.log(`${stricter.length} files with a wrong allowRead or allowWrite beside an ask without a path: accepted, but refused by SessionsAI on purpose.`);
}

// ---- 2. What is passed ----

const guard = (h) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [h] }] } });
const OTHER = { permissions: { ask: ['Bash(other-ask *)'], deny: ['Bash(other-deny *)'] }, ...guard({ type: 'command', command: 'other-hook' }) };
const OWN = { permissions: { ask: ['Bash(own-ask *)'], deny: ['Bash(own-deny *)'], allow: ['Bash(own-allow *)'] }, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'own-hook' }] }] } };
const fsys = (filesystem) => ({ sandbox: { filesystem } });
/** Added to `OWN`, whose rules and hook must arrive with those of the other file. `allow`: its allow rule must too. */
const FILES = [
  { add: {}, allow: true }, { add: { sandbox: { enabled: false } }, allow: true }, { add: { tui: 'zzz' }, allow: true }, { add: { theme: 1, allowedMcpServers: 'x' }, allow: true },
  ...[{ cleanupPeriodDays: 'x' }, { model: null }, { env: [] }, { tui: 1 }, { statusLine: { type: 'command' } }, { worktree: { symlinkDirectories: 1 } }, { availableModels: ['opus', 1] }, { fastMode: 'true' }, { disabledMcpjsonServers: 'my server' }, { enabledMcpjsonServers: 'a.b', sandbox: { enabled: true } }].map((add) => ({ add })),
  ...[{ network: { httpProxyPort: 'x' } }, { filesystem: { denyRead: ['~/a', 1] } }, { filesystem: null }, { enabled: 1 }, { enabled: true, network: { httpProxyPort: 'x' } }].map((sandbox) => ({ add: { sandbox } })),
  ...[{ cleanupPeriodDays: Infinity }, { sandbox: { network: { httpProxyPort: Infinity } } }].map((add) => ({ add })), { add: { autoCompactWindow: Infinity, disabledMcpjsonServers: 'my-server', enabledMcpjsonServers: ['a b'] }, allow: true },
  // Never passed on, but refused.
  ...[{ autoMode: 'x' }, { processWrapper: 1 }, { sandbox: { enabled: true, filesystem: { disabled: 'x' } } }, { permissions: { ...OWN.permissions, denyInsteadOfPrompting: 1 } }].map((add) => ({ add })), { add: { autoMode: { allow: ['x'] }, diffTool: 1 }, allow: true },
  { add: { sandbox: { enabled: true }, tui: 1 } }, { add: { sandbox: 1 } }, { add: { permissions: { ...OWN.permissions, additionalDirectories: [1] } } }, { add: { permissions: { ...OWN.permissions, defaultMode: 1 } } },
  { add: { permissions: { ...OWN.permissions, ask: OWN.permissions.ask[0] } } }, { add: { permissions: { ...OWN.permissions, deny: [1, null, {}, ...OWN.permissions.deny] } }, allow: true },
  ...[{ type: 'command' }, { type: 'zzz' }, { ...command, timeout: 'x' }, { ...command, timeout: Infinity }, { ...command, rewakeMessage: '' }, { ...command, rewakeSummary: '' }, { ...command, onFailure: 'deny' }, { type: 'http', url: 'https://example.com', onFailure: 1 }].map((h) => ({ add: { hooks: { PreToolUse: [...OWN.hooks.PreToolUse, { hooks: [h] }] } } })),
  { add: { sandbox: { enabled: true }, hooks: { PreToolUse: [...OWN.hooks.PreToolUse, { hooks: [{ ...command, onFailure: 'deny' }] }] } } }, { add: { hooks: { ...OWN.hooks, PermissionRequest: 'x' } } }, { add: { hooks: { ...OWN.hooks, Stop: 'x', Other: [{ hooks: [{ type: 'command' }] }] } }, allow: true },
  { add: { extraKnownMarketplaces: { a: { source: { source: 'zzz' } } } }, allow: true },
  // `ask` and what Claude Code takes beside it. `blocks`: the paths that must arrive as `denyRead`.
  { add: fsys({ ask: '~/b' }), allow: true, blocks: ['~/b'] }, { add: fsys({ ask: [['~/b', [{ path: '~/c' }]]] }), allow: true, blocks: ['~/b', '~/c'] },
  { add: fsys({ ask: 1, denyRead: '~/b', denyWrite: null, deny: { path: '~/c' } }), allow: true, blocks: ['~/b', '~/c'] },
  { add: fsys({ ask: ['~/b'], denyRead: 1 }), blocks: ['~/b'] }, { add: fsys({ ask: ['~/b', 1], allowRead: ['~/c'], allowWrite: ['~/c'] }), allow: true, blocks: ['~/b'] }, { add: { sandbox: { credentials: { files: [{ path: 'a', mode: 'mask', extract: 'a' }] } } } }, { add: fsys({ ask: null, denyRead: '~/b' }) }, { add: fsys({ ask: { path: '~/b', access: 'write' }, denyRead: null }) },
  { add: fsys({ deny: ['~/c'], denyRead: '~/b', denyWrite: null }), allow: true, blocks: ['~/b', '~/c'] },
  { add: fsys({ deny: ['~/b', ['~/c'], { path: ['~/d', '~/e'] }] }), allow: true, blocks: ['~/b', '~/c', '~/d', '~/e'] }, { add: fsys({ deny: ['~/b', [], ['~/c', 1]] }), blocks: ['~/b'] }, { add: fsys({ deny: '~/b' }) },
];
const [olderBlocks, olderAsks] = [[], []];
await each(FILES.flatMap((f) => [{ ...f, order: 'shared' }, { ...f, order: 'local' }]), async ({ add, allow, blocks = [], order }) => {
  const own = { ...OWN, ...add };
  const both = order === 'shared' ? { shared: own, local: OTHER } : { shared: OTHER, local: own };
  const { settings } = carried(both);
  const { exited, refused, used } = await ask(JSON.stringify(settings));
  const what = `${json(add)} in the ${order} file`;
  if (exited || refused.length) {
    return say(`REFUSED      ${what}: ${exited ? 'Claude Code does not start' : refused.join(', ')}`);
  }
  const text = JSON.stringify(used);
  const wanted = ['other-ask', 'other-deny', 'other-hook', 'own-ask', 'own-deny', 'own-hook', ...(allow ? ['own-allow'] : [])].filter((w) => !text.includes(w));
  if (wanted.length || (!allow && text.includes('own-allow'))) {
    say(`NOT ARRIVED  ${what}: ${wanted.join(', ') || 'and an allow rule arrived that should not have'}`);
  }
  const missing = blocks.filter((b) => !used.sandbox?.filesystem?.denyRead?.includes(b));
  if (missing.length) {
    // An older Claude Code doesn't know `deny`; the paths it reads elsewhere arrive.
    (settings.sandbox.filesystem.deny ? olderBlocks : { push: say }).push(`NO BLOCK     ${what}: ${missing.join(', ')}`);
  }
});
// What an `ask` blocks in the file, and what is passed for it. The lists beside it, which Claude Code doesn't use with every `ask`, too.
await each(ASKS, async (asked) => {
  const file = fsys({ ask: asked, allowRead: ['/srv/r'], allowWrite: ['/srv/w'] });
  const { used } = await ask(json(file));
  const theirs = used.sandbox?.filesystem;
  const ours = carried({ shared: file }).settings?.sandbox?.filesystem;
  const what = `sandbox.filesystem.ask = ${json(asked)}`;
  if (!theirs?.ask) {
    return olderAsks.push(what);
  }
  const lists = (fs) => json(['denyRead', 'denyWrite', 'allowRead', 'allowWrite'].map((k) => [...new Set(fs?.[k])].sort()));
  if (lists(theirs) !== lists(ours)) {
    say(`OTHER PATHS  ${what}: Claude Code has ${lists(theirs)}, SessionsAI ${lists(ours)} (denyRead, denyWrite, allowRead, allowWrite)`);
  }
});
if (olderAsks.length) {
  console.log(`${olderAsks.length} values of sandbox.filesystem.ask not compared: this Claude Code doesn't know the key.`);
}
if (olderBlocks.length) {
  console.log(`Not blocked, as with a Claude Code that doesn't know sandbox.filesystem.deny:\n  ${olderBlocks.join('\n  ')}`);
}
console.log(wrong ? `${wrong} to look at.` : `All agree; ${FILES.length * 2} pairs of files arrived as they should, and ${ASKS.length - olderAsks.length} values of sandbox.filesystem.ask block the same.`);
process.exitCode = wrong ? 1 : 0;
