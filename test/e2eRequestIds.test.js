// The e2e areas' seeded Claude Code logs must not share API request ids (SA-812). The Overview counts a request held by
// two sessions once (src/repeatedRequests.ts), so a run with both areas in it shows less than their scenarios expect.
// This runs each area's `seed` and its scenarios' `log` and `files` into a throwaway folder and reads the ids as the
// extension does. It fails for an id in two areas, or in two sessions of one area's `seed` that are not a fork and its
// original. Scenarios of one area may share ids, as several do on purpose. Logs a scenario writes as it runs are not seen.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { loggedRequest } = require('../out/usage');

const SCENARIOS = path.join(__dirname, 'e2e', 'scenarios');
const load = (file) => import(pathToFileURL(path.join(__dirname, 'e2e', file)).href);

/** The folders of makeSandbox (harness.mjs) that a seed may write to. */
function sandbox(dir, projectDirName) {
  const at = (...parts) => path.join(dir, ...parts);
  const s = {
    dir,
    claudeConfig: at('claude-config'),
    registry: at('claude-config', 'sessions'),
    copilot: at('copilot'),
    work: at('work', 'demo'),
    bin: at('bin'),
    events: at('events.jsonl'),
    userData: at('user-data'),
    extensions: at('extensions'),
    xdgState: at('xdg-state'),
    vscodeUser: at('vscode-user'),
    ghOpen: at('gh-open-prs.json'),
    managed: at('managed-settings'),
  };
  const projectDir = path.join(s.claudeConfig, 'projects', projectDirName(s.work));
  for (const d of [s.registry, s.copilot, s.work, s.bin, s.userData, s.vscodeUser, projectDir]) fs.mkdirSync(d, { recursive: true });
  return s;
}

const records = (text) =>
  text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return []; // A seed may hold a broken line on purpose.
    }
  });

/** A seeded log: its area, whose it is ({ session } of the area's `seed`, or { scenario }) and its records. */
function seededLog(area, whose, text) {
  const rs = records(text);
  const forkOf = rs.flatMap((r) => [r?.forkedFrom?.sessionId, ...(r?.type === 'derived-from' ? (r.sessions ?? []).map((x) => x?.id) : [])]);
  return { area, ...whose, forkOf: forkOf.filter(Boolean), records: rs };
}

async function seededLogs(root) {
  const { sessionIdFor, projectDirName } = await load('harness.mjs');
  const logs = [];
  let n = 0; // Session ids are numbered as run.mjs numbers them.
  for (const file of fs.readdirSync(SCENARIOS).filter((f) => f.endsWith('.mjs')).sort()) {
    const area = (await load(`scenarios/${file}`)).default;
    const s = sandbox(path.join(root, area.name), projectDirName);
    await area.seed?.(s);
    const projects = path.join(s.claudeConfig, 'projects');
    for (const rel of fs.readdirSync(projects, { recursive: true })) {
      if (!rel.endsWith('.jsonl')) continue;
      // <project>/<session>.jsonl, or a subagent's log under <project>/<session>/.
      const session = rel.split(path.sep)[1].replace(/\.jsonl$/, '');
      logs.push(seededLog(area.name, { session }, fs.readFileSync(path.join(projects, rel), 'utf8')));
    }
    n += (area.sessions ?? []).length;
    for (const sc of area.scenarios) {
      const at = { id: sessionIdFor(++n), cwd: s.work };
      if (sc.source === 'copilot-cli') continue;
      const texts = Object.entries(sc.files?.(at) ?? {}).flatMap(([rel, text]) => (rel.endsWith('.jsonl') ? [text] : []));
      if (sc.log) texts.push(sc.log(at));
      for (const text of texts) logs.push(seededLog(area.name, { scenario: sc.name }, text));
    }
  }
  return logs;
}

const mayShare = (a, b) =>
  a.area === b.area && (a.scenario !== undefined || b.scenario !== undefined || a.session === b.session || a.forkOf.includes(b.session) || b.forkOf.includes(a.session));

/** One line for each request id held by two logs that may not share one. */
function repeatedIds(logs) {
  const holders = new Map();
  for (const log of logs) {
    for (const r of log.records) {
      const id = r?.type === 'assistant' ? loggedRequest(r)?.id : undefined;
      if (id !== undefined) holders.set(id, (holders.get(id) ?? new Set()).add(log));
    }
  }
  return [...holders].flatMap(([id, set]) => {
    const all = [...set];
    const clash = all.filter((a) => all.some((b) => !mayShare(a, b)));
    const names = new Set(clash.map((l) => `${l.area}/${l.scenario ?? l.session}`));
    return clash.length ? [`${id}: ${[...names].join(' and ')}`] : [];
  });
}

test('the e2e areas seed no request id twice where it would change a total', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-ids-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const logs = await seededLogs(root);
  // Guards the check itself: seeds that stopped being read would leave nothing to compare.
  for (const area of ['overview', 'sidebar', 'chat']) {
    assert.ok(logs.some((l) => l.area === area && l.records.some((r) => r.type === 'assistant')), `no seeded log read for ${area}`);
  }
  const repeated = repeatedIds(logs);
  assert.equal(repeated.length, 0, `Give these sessions their own message ids, with the area's name in them:\n${repeated.join('\n')}`);
});

test('a repeat is reported across areas and between seeded sessions, not between a fork and its original', () => {
  const reply = { type: 'assistant', message: { id: 'msg_a', model: 'claude-sonnet-4-5', usage: { input_tokens: 1 } } };
  const log = (area, whose, forkOf = []) => ({ area, ...whose, forkOf, records: [reply, reply] });
  const x = { session: 'x' };
  const y = { session: 'y' };
  assert.deepEqual(repeatedIds([log('one', x), log('one', x)]), []);
  assert.deepEqual(repeatedIds([log('one', x), log('one', y, ['x'])]), []);
  assert.deepEqual(repeatedIds([log('one', { scenario: 's' }), log('one', { scenario: 't' })]), []);
  assert.deepEqual(repeatedIds([log('one', x), log('one', y)]), ['msg_a: one/x and one/y']);
  assert.deepEqual(repeatedIds([log('one', x), log('two', y, ['x'])]), ['msg_a: one/x and two/y']);
});
