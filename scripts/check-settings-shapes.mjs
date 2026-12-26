// Compares src/workerSettingsShapes.ts, the shapes SessionsAI expects of a repo's settings, with what a real `claude`
// accepts (SA-614). Run it by hand after adding a key to the table, or when a new Claude Code is out. It is not part of the
// extension, of the tests or of a release.
//
//   npm run compile
//   node scripts/check-settings-shapes.mjs [--claude <path>] [--parallel <n>]
//
// 1. Every key of the table with values that fit and values that don't: do both refuse the same ones?
// 2. Files with one wrong value, put through `carriedSettings` beside a file with rules and a hook: does all of that arrive?
//
// Each `claude` runs in a throwaway folder with an empty CLAUDE_CONFIG_DIR and is asked only for `initialize` and
// `get_settings`: no login, no turn, no tokens. It takes a few minutes. Exits with 1 when the two disagree.

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { SHAPES } = require('../out/workerSettingsShapes.js');
const { carriedSettings, KNOWN } = require('../out/workerSettings.js');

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

/** What Claude Code says of `settings` passed with `--settings`: the paths it refuses and what it uses, or that it exited. */
async function ask(settings) {
  const root = fs.mkdtempSync(path.join(all, 'run-'));
  const [cwd, config, file] = ['repo', 'config', 'settings.json'].map((n) => path.join(root, n));
  execFileSync('git', ['init', '-q', cwd]);
  fs.mkdirSync(config);
  fs.writeFileSync(file, JSON.stringify(settings));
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

const ANY = ['zzz', '', 0, 1, -1, 0.5, 1.5, 1e16, true, false, null, [], ['x'], [''], [1], [null], [{}], ['x', 1], [['x']], {}, { a: 'x' }, { a: 1 }, { a: true }, { a: ['x'] }, { a: [1] }, { a: null }, { a: {} }];
const command = { type: 'command', command: 'x' };
const HOOKS = [
  command,
  { type: 'command' }, { command: 'x' }, { type: 'zzz', command: 'x' }, { ...command, zzz: 1 },
  ...[['command', [1, '']], ['timeout', ['x', 0, 0.5]], ['if', [1, 'Bash(']], ['args', [1, ['a'], [1]]], ['shell', ['zzz', 'bash', 'powershell']], ['statusMessage', [1]], ['rewakeMessage', [1]], ['rewakeSummary', [1]], ...['once', 'async', 'asyncRewake'].map((k) => [k, [1, true]])].flatMap(([k, vs]) => vs.map((v) => ({ ...command, [k]: v }))),
  ...['prompt', 'agent'].flatMap((type) => [{ type }, { type, prompt: 'x' }, { type, prompt: 1 }, { type, prompt: 'x', model: 1 }]),
  { type: 'prompt', prompt: 'x', continueOnBlock: 1 },
  ...[{}, { url: 'https://example.com' }, { url: 'zzz' }, { url: 'https://example.com', headers: { a: 1 } }, { url: 'https://example.com', allowedEnvVars: [1] }].map((h) => ({ type: 'http', ...h })),
  ...[{ server: 'a' }, { server: 'a', tool: 'b' }, { server: 1, tool: 'b' }, { server: 'a', tool: 'b', input: 1 }].map((h) => ({ type: 'mcp_tool', ...h })),
];
const EVENTS = ['x', 1, false, {}, { hooks: [command] }, null, [], ['x'], [null], [{}], [{ hooks: 'x' }], [{ hooks: [] }], [{ matcher: 1, hooks: [command] }], [{ matcher: 'Bash', hooks: [command, 'x'] }], ...HOOKS.map((h) => [{ hooks: [h] }])];
const MARKETS = [
  ...['url', 'github', 'git', 'npm', 'file', 'directory', 'skills-dir', 'hostPattern', 'pathPattern', 'settings', 'archive', 'zzz', 1].map((source) => ({ source })),
  ...['github', 'url', 'npm', 'git-subdir', 'archive', 'unsupported', 'git', 'pip', 'zzz', 1].map((source) => ({ source: 'settings', name: 'a', plugins: [{ name: 'p', source: { source } }] })),
];

/** A value that fits `shape`. */
function fine(shape) {
  switch (shape.is) {
    case 'flag': return true;
    case 'text': case 'any': return 'x';
    case 'number': return 1;
    case 'word': return shape.words[0];
    case 'list': case 'rules': return ['Bash(x)'];
    case 'object': return Object.fromEntries([...(shape.needs ?? []).map((n) => [n, fine(shape.fields[n])]), ...(shape.each ? [['a', fine(shape.each)]] : [])]);
    case 'either': return fine(shape.of[0]);
    case 'hooks': return { PreToolUse: [{ hooks: [command] }] };
    case 'marketplaces': return { a: { source: { source: 'github', repo: 'a/b' } } };
  }
}

/** The values to try for `shape`: some of every kind, and the ones it names. */
function tries(shape) {
  switch (shape.is) {
    case 'word': return [...ANY, ...shape.words];
    case 'either': return [...ANY, ...shape.of.flatMap(tries)];
    case 'list': return [...ANY, ...(shape.of && shape.of.is !== 'text' ? tries(shape.of).map((v) => [v]) : []), ['a*b'], ['a*']];
    case 'object': {
      const whole = fine(shape);
      return [...ANY, whole, ...Object.entries(shape.fields ?? {}).flatMap(([k, s]) => tries(s).map((v) => ({ ...whole, [k]: v }))), ...(shape.each ? tries(shape.each).map((v) => ({ a: v })) : [])];
    }
    case 'hooks': return [...ANY, ...['PreToolUse', 'PermissionRequest', 'Stop'].flatMap((e) => EVENTS.map((v) => ({ [e]: v })))];
    case 'marketplaces': return [...ANY, ...MARKETS.map((source) => ({ a: { source } }))];
    default: return ANY;
  }
}

/** The keys to try by themselves: those of an object that may have any of its fields are tried one by one. */
function units(shape, key) {
  const parts = shape.is === 'object' && shape.fields && !shape.needs && !shape.soft ? Object.entries(shape.fields).flatMap(([k, s]) => units(s, `${key}.${k}`)) : [];
  // `ask` changes what is accepted beside it, so it is only in the second half.
  return key === 'sandbox.filesystem.ask' ? [] : parts.length ? [...parts, [key, ANY.filter((v) => !v || typeof v !== 'object' || Array.isArray(v) || !Object.keys(v).length)]] : [[key, tries(shape)]];
}

const carried = (files) => carriedSettings({ trusted: true, localIsOwn: true, terminal: false, ...files });
const put = (into, key, value) => {
  const names = key.split('.');
  const last = names.pop();
  names.reduce((o, k) => (o[k] ??= {}), into)[last] = value;
};
const clash = (a, b) => a === b || a.startsWith(b + '.') || b.startsWith(a + '.');

// ---- 1. The table ----

const cases = Object.entries(SHAPES).flatMap(([key, shape]) =>
  units(shape, key).flatMap(([k, values]) => [...new Map(values.map((v) => [JSON.stringify(v), v])).values()].map((value) => ({ key: k, value }))),
);
// Many keys go in one process, but with these a wrong value anywhere stops it before it answers.
const ALONE = ['sandbox', 'sandbox.enabled', 'sandbox.failIfUnavailable'];
const runs = [];
for (const c of cases) {
  let run = ALONE.includes(c.key) ? undefined : runs.find((r) => !r.alone && !r.cases.some((o) => clash(o.key, c.key)));
  if (!run) {
    runs.push((run = { alone: ALONE.includes(c.key), cases: [] }));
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
await each(runs, async (run) => {
  const settings = {};
  run.cases.forEach(({ key, value }) => put(settings, key, value));
  const { exited, refused } = await ask(settings);
  for (const { key, value } of run.cases) {
    const theirs = exited || refused.some((p) => p === key || p.startsWith(key + '.'));
    const file = {};
    put(file, key, value);
    const { settings, leftOut } = carried({ shared: file });
    const ours = leftOut.some((l) => l.wrongType === 'file');
    const passed = JSON.stringify(key.split('.').reduce((o, k) => o?.[k], settings)) === JSON.stringify(value);
    const what = `${key} = ${JSON.stringify(value)}`;
    if (theirs && !ours && passed) {
      say(`NOT CAUGHT   ${what}: Claude Code refuses it, SessionsAI passes it on`);
    } else if (!theirs && ours) {
      say(`TOO STRICT   ${what}: Claude Code accepts it, SessionsAI refuses its file`);
    } else if (!theirs && leftOut.some((l) => l.unknown && KNOWN.has(l.key))) {
      newWords.push(what);
    }
  }
});
if (newWords.length) {
  console.log(`Accepted, but not known to the table, so left out:\n  ${newWords.join('\n  ')}`);
}

// ---- 2. What is passed ----

const guard = (h) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [h] }] } });
const OTHER = { permissions: { ask: ['Bash(other-ask *)'], deny: ['Bash(other-deny *)'] }, ...guard({ type: 'command', command: 'other-hook' }) };
const OWN = { permissions: { ask: ['Bash(own-ask *)'], deny: ['Bash(own-deny *)'], allow: ['Bash(own-allow *)'] }, hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'own-hook' }] }] } };
const fsys = (filesystem) => ({ sandbox: { filesystem } });
/** Added to `OWN`, whose rules and hook must arrive with those of the other file. `allow`: its allow rule must too. */
const FILES = [
  { add: {}, allow: true }, { add: { sandbox: { enabled: false } }, allow: true }, { add: { tui: 'zzz' }, allow: true }, { add: { theme: 1, allowedMcpServers: 'x' }, allow: true },
  ...[{ cleanupPeriodDays: 'x' }, { model: null }, { env: [] }, { tui: 1 }, { statusLine: { type: 'command' } }, { worktree: { symlinkDirectories: 1 } }, { availableModels: ['opus', 1] }, { fastMode: 'true' }].map((add) => ({ add })),
  ...[{ network: { httpProxyPort: 'x' } }, { filesystem: { denyRead: ['~/a', 1] } }, { filesystem: null }, { enabled: 1 }, { enabled: true, network: { httpProxyPort: 'x' } }].map((sandbox) => ({ add: { sandbox } })),
  { add: { sandbox: { enabled: true }, tui: 1 } }, { add: { sandbox: 1 } }, { add: { permissions: { ...OWN.permissions, additionalDirectories: [1] } } }, { add: { permissions: { ...OWN.permissions, defaultMode: 1 } } },
  { add: { permissions: { ...OWN.permissions, ask: OWN.permissions.ask[0] } } }, { add: { permissions: { ...OWN.permissions, deny: [1, null, {}, ...OWN.permissions.deny] } }, allow: true },
  ...[{ type: 'command' }, { type: 'zzz' }, { ...command, timeout: 'x' }].map((h) => ({ add: { hooks: { PreToolUse: [...OWN.hooks.PreToolUse, { hooks: [h] }] } } })),
  { add: { hooks: { ...OWN.hooks, PermissionRequest: 'x' } } }, { add: { hooks: { ...OWN.hooks, Stop: 'x', Other: [{ hooks: [{ type: 'command' }] }] } }, allow: true },
  { add: { extraKnownMarketplaces: { a: { source: { source: 'zzz' } } } }, allow: true },
  // `ask` and what Claude Code takes beside it. `blocks`: the paths that must arrive as `denyRead`.
  { add: fsys({ ask: '~/b' }), allow: true, blocks: ['~/b'] }, { add: fsys({ ask: [['~/b', [{ path: '~/c' }]]] }), allow: true, blocks: ['~/b', '~/c'] },
  { add: fsys({ ask: 1, denyRead: '~/b', denyWrite: null, deny: { path: '~/c' } }), allow: true, blocks: ['~/b', '~/c'] },
  { add: fsys({ ask: ['~/b'], denyRead: 1 }), blocks: ['~/b'] },
  { add: fsys({ deny: ['~/b', ['~/c'], { path: ['~/d', '~/e'] }] }), allow: true, blocks: ['~/b', '~/c', '~/d', '~/e'] }, { add: fsys({ deny: ['~/b', [], ['~/c', 1]] }), blocks: ['~/b'] }, { add: fsys({ deny: '~/b' }) },
];
const olderBlocks = [];
await each(FILES.flatMap((f) => [{ ...f, order: 'shared' }, { ...f, order: 'local' }]), async ({ add, allow, blocks = [], order }) => {
  const own = { ...OWN, ...add };
  const both = order === 'shared' ? { shared: own, local: OTHER } : { shared: OTHER, local: own };
  const { settings } = carried(both);
  const { exited, refused, used } = await ask(settings);
  const what = `${JSON.stringify(add)} in the ${order} file`;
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
if (olderBlocks.length) {
  console.log(`Not blocked, as with a Claude Code that doesn't know sandbox.filesystem.deny:\n  ${olderBlocks.join('\n  ')}`);
}
console.log(wrong ? `${wrong} to look at.` : `All agree; ${FILES.length * 2} pairs of files arrived as they should.`);
process.exitCode = wrong ? 1 : 0;
