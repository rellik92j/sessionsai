// The sidebar area: what README's "Browse every session in one place" and "Search everything you and Claude said"
// describe. The session list and its grouping, the Workspace and source filters, what a card shows, the search syntax,
// and which tab a click, a double-click or Keep open opens. See docs/dev/e2e.md for how to add a scenario.
//
// The sessions are synthetic, in real record shapes, and written by `seed` into the sandbox before VS Code starts:
// four Claude Code sessions in two projects, at different ages, and one Copilot CLI session. The scenarios find them by
// id and ignore every other card, and those that count them set the source chips to Claude Code first (withClaudeOnly),
// so they hold whichever other areas run beside them. Each scenario puts back what it
// changed (grouping, filters, search box, tabs) so the next one, in this area or another, starts from the same place.

import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { assert, centreCard, checkTooltipAccessibility, checkTooltipFocus, checkTooltipHover, clickMenuItem, copied, events, focusState, frameWith, logPath, openCommandPalette, pickInMenu, projectDirName, scrolledWebviews, sidebar, transcript, waitFor, waitForKeyboard } from '../harness.mjs';
import { asAPersonWould, clickEditor, editorHasFocus, runCommand, showsWhichIsOn, textEditor, vaultExpanded, vaultHeader } from './vault.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

// ---------- the synthetic sessions ----------

const sid = (n) => `e2e51de0-0000-4000-8000-${String(n).padStart(12, '0')}`;
const AUTH = sid(1); // alpha-api, minutes ago: edits, a skill, a commit, a pull request, an agent, a cost, two prompts
const FLAKY = sid(2); // alpha-api, minutes ago: edits
const ORDERS = sid(3); // beta-web, three days ago: conversation only
const OLD = sid(4); // beta-web, forty days ago: conversation only
const COPILOT = sid(5); // beta-web, two days ago: a Copilot CLI session
// The sandbox's own folder, three minutes ago, with a 1-hour prompt cache still warm: the second session the keep-warm
// scenarios keep warm. Not one of the seeds the list scenarios count.
const WARM2 = sid(6);
// The sandbox's own folder, days ago: the session `sidebar-fork-label` was forked from, and a fork whose original is gone.
const FORK_ORIGINAL = sid(7);
const FORK_ORPHAN = sid(8);
const CLAUDE_SEEDS = [AUTH, FLAKY, ORDERS, OLD];
const ALL_SEEDS = [...CLAUDE_SEEDS, COPILOT];

const AGES = { [AUTH]: 10 * MIN, [FLAKY]: 20 * MIN, [ORDERS]: 3 * DAY, [OLD]: 40 * DAY, [COPILOT]: 2 * DAY, [WARM2]: 3 * MIN, [FORK_ORIGINAL]: 5 * DAY, [FORK_ORPHAN]: 6 * DAY };
// Taken once, when the module loads, so what the seeds wrote and what the scenarios expect agree.
const NOW = Date.now();
const timeOf = (id) => NOW - AGES[id];

/** The date group the sidebar puts a time in (format.ts's dateBucket, written out so a scenario does not borrow it). */
function bucketOf(time) {
  const d = new Date(NOW);
  d.setHours(0, 0, 0, 0);
  const today = d.getTime();
  if (time >= today) return 'Today';
  if (time >= today - DAY) return 'Yesterday';
  if (time >= today - 7 * DAY) return 'Previous 7 Days';
  if (time >= today - 30 * DAY) return 'Previous 30 Days';
  return 'Older';
}

const TITLES = {
  [AUTH]: 'Sidebar auth bug in the login redirect',
  [FLAKY]: 'Sidebar flaky tests in the redis cache',
  [ORDERS]: 'Sidebar postgres migration for the orders table',
  [OLD]: 'Sidebar redis session store',
  [COPILOT]: 'Sidebar copilot router fix',
  [WARM2]: 'Sidebar keep-warm, the second warm session',
  // Both start with TAB_PREFIX, so closeMyTabs closes their tabs.
  [FORK_ORIGINAL]: 'E2E sidebar tab fork original <b>with</b> a title far too long to show whole on a card',
  [FORK_ORPHAN]: 'E2E sidebar tab fork of a session deleted since',
};

/** A request's usage that wrote a 1-hour prompt cache of 120 000 tokens. */
const WARM_USAGE = { input_tokens: 10, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 120_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 120_000 } };

/** A Claude Code log: `steps` are { user }, { assistant: [blocks], usage? } or { results: [[toolUseId, text]] }, the last at `ended`. */
function claudeLog(id, cwd, branch, steps, extra = [], ended = timeOf(id)) {
  const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: id, version: '2.1.332', gitBranch: branch };
  const records = [...extra];
  let parent = null;
  let t = ended - steps.length * 1000;
  steps.forEach((step, i) => {
    const uuid = `${id.slice(0, 8)}-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;
    const timestamp = new Date((t += 1000)).toISOString();
    if (step.assistant) {
      records.push({
        parentUuid: parent,
        ...common,
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-5',
          id: `msg_sidebar_${id.slice(-4)}_${i}`,
          type: 'message',
          role: 'assistant',
          content: step.assistant,
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: step.usage ?? { input_tokens: 1, output_tokens: 1 },
        },
        uuid,
        timestamp,
      });
    } else {
      const content = step.results
        ? step.results.map(([toolUseId, text]) => ({ type: 'tool_result', tool_use_id: toolUseId, content: text }))
        : step.user;
      records.push({ parentUuid: parent, ...common, type: 'user', message: { role: 'user', content }, uuid, timestamp });
    }
    parent = uuid;
  });
  return records;
}

/** The record `claude --fork-session` writes in a fork's log, naming the session it copied. */
const forkRecord = (id, from) => ({ type: 'derived-from', v: 1, sessionId: id, sessions: [{ type: 'claude_code_session', id: from, via: 'fork' }] });

const text = (t) => ({ type: 'text', text: t });
const tool = (toolId, name, input) => ({ type: 'tool_use', id: toolId, name, input });

function writeClaude(s, id, cwd, records) {
  const dir = path.join(s.claudeConfig, 'projects', projectDirName(cwd));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  utimesSync(file, new Date(timeOf(id)), new Date(timeOf(id)));
}

const SEARCHED_FILE = 'e2e-searched-file.ts';
const SEARCHED_AGENT = 'ae2esearched00001';

/**
 * The logs of `sidebar-search-for-this-file`: the session's own, which starts a subagent and never names the file, or
 * that subagent's, which edits SEARCHED_FILE in a worktree and commits it.
 */
function searchedLog(id, cwd, subagent) {
  const file = path.join(cwd, '.claude', 'worktrees', 'agent-gone', SEARCHED_FILE);
  const steps = subagent
    ? [
        { user: 'Change the file and commit it.' },
        { assistant: [tool('toolu_s1', 'Edit', { file_path: file, old_string: 'a', new_string: 'b' })] },
        { results: [['toolu_s1', 'The file has been updated.']] },
        { assistant: [tool('toolu_s2', 'Bash', { command: 'git commit -am "Change it"', description: 'Commit' })] },
        { results: [['toolu_s2', '[worker abc1234] Change it']] },
        { assistant: [text('Changed and committed.')] },
      ]
    : [
        { user: 'E2E sidebar search for this file' },
        { assistant: [tool('toolu_s0', 'Agent', { description: 'Change the file', prompt: 'Change the file and commit it.' })] },
        { results: [['toolu_s0', 'Changed and committed.']] },
        { assistant: [text('It is done.')] },
      ];
  return (
    claudeLog(id, cwd, 'main', steps, [], NOW - DAY)
      .map((r) => {
        if (!subagent) return JSON.stringify(r);
        // Its requests are its own, not the main log's.
        const message = r.message.id ? { ...r.message, id: `${r.message.id}_run` } : r.message;
        return JSON.stringify({ ...r, message, isSidechain: true, agentId: SEARCHED_AGENT });
      })
      .join('\n') + '\n'
  );
}

/** Writes the seeded sessions into the sandbox. Run by the runner once, before VS Code starts. */
function seed(s) {
  const alpha = path.join(s.dir, 'work', 'alpha-api');
  const beta = path.join(s.dir, 'work', 'beta-web');

  writeClaude(
    s,
    AUTH,
    alpha,
    claudeLog(
      AUTH,
      alpha,
      'feat/login',
      [
        { user: TITLES[AUTH] },
        // 90 000 input and 10 000 output tokens of claude-sonnet-4-5 ($3 and $15 per million): $0.42.
        {
          assistant: [text('The race condition is in the token refresh.'), tool('toolu_a1', 'Edit', { file_path: path.join(alpha, 'src', 'auth.ts'), old_string: 'a', new_string: 'b' })],
          usage: { input_tokens: 90000, output_tokens: 10000 },
        },
        { results: [['toolu_a1', 'hunter2output edited the file']] },
        { assistant: [tool('toolu_a2', 'Skill', { skill: 'ship-change' })] },
        { results: [['toolu_a2', 'Launching skill']] },
        { assistant: [tool('toolu_a3', 'Bash', { command: 'git commit -m "Fix the redirect"', description: 'Commit' })] },
        { results: [['toolu_a3', '[feat/login abc1234] Fix the redirect']] },
        { user: 'Commit the fix when the tests pass' },
        { assistant: [text('Committed.')] },
      ],
      [
        { type: 'agent-setting', agentSetting: 'planner', sessionId: AUTH },
        { type: 'pr-link', sessionId: AUTH, prNumber: 7, prUrl: 'https://github.com/example/demo/pull/7', prRepository: 'example/demo', timestamp: new Date(timeOf(AUTH)).toISOString() },
      ],
    ),
  );

  writeClaude(
    s,
    FLAKY,
    alpha,
    claudeLog(FLAKY, alpha, 'main', [
      { user: TITLES[FLAKY] },
      { assistant: [text('Pinning the redis version removes the flaky run.'), tool('toolu_f1', 'Edit', { file_path: path.join(alpha, 'src', 'cache.ts'), old_string: 'a', new_string: 'b' })] },
      { results: [['toolu_f1', 'ok']] },
    ]),
  );

  writeClaude(s, ORDERS, beta, claudeLog(ORDERS, beta, 'main', [{ user: TITLES[ORDERS] }, { assistant: [text('The migration adds an index on the status column.')] }]));
  writeClaude(s, OLD, beta, claudeLog(OLD, beta, 'main', [{ user: TITLES[OLD] }, { assistant: [text('Give every key a TTL.')] }]));
  writeClaude(s, WARM2, s.work, claudeLog(WARM2, s.work, 'main', [{ user: TITLES[WARM2] }, { assistant: [text('Ready.')], usage: WARM_USAGE }]));

  writeClaude(s, FORK_ORIGINAL, s.work, claudeLog(FORK_ORIGINAL, s.work, 'main', [{ user: TITLES[FORK_ORIGINAL] }, { assistant: [text('Ready.')] }]));
  writeClaude(s, FORK_ORPHAN, s.work, claudeLog(FORK_ORPHAN, s.work, 'main', [{ user: TITLES[FORK_ORPHAN] }, { assistant: [text('Ready.')] }], [forkRecord(FORK_ORPHAN, sid(999))]));

  // A GitHub Copilot CLI session: session-state/<id>/workspace.yaml and events.jsonl.
  const dir = path.join(s.copilot, 'session-state', COPILOT);
  mkdirSync(dir, { recursive: true });
  const at = (ms) => new Date(timeOf(COPILOT) + ms).toISOString();
  writeFileSync(
    path.join(dir, 'workspace.yaml'),
    [`id: ${COPILOT}`, `cwd: ${beta}`, `branch: main`, `summary: "${TITLES[COPILOT]}"`, `created_at: ${at(-60_000)}`, `updated_at: ${at(0)}`, ''].join('\n'),
  );
  const events = [
    { type: 'session.start', data: { sessionId: COPILOT, version: 1, producer: 'copilot-agent', copilotVersion: '0.0.330', context: { cwd: beta, branch: 'main' } }, id: 'ev1', timestamp: at(-60_000) },
    { type: 'user.message', data: { content: 'Why does the router redirect twice?', attachments: [] }, id: 'ev2', timestamp: at(-50_000) },
    { type: 'assistant.message', data: { messageId: 'm1', content: 'The guard runs once per route.', toolRequests: [] }, id: 'ev3', timestamp: at(0) },
  ];
  writeFileSync(path.join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  utimesSync(path.join(dir, 'events.jsonl'), new Date(timeOf(COPILOT)), new Date(timeOf(COPILOT)));
}

// ---------- steps ----------

const cardSel = (id) => `.card[data-id$=":${id}"]`;

/** The seeded sessions the sidebar lists, by id, sorted. Cards of every other session are ignored. */
const shownSeeds = async (frame) =>
  (await frame.$$eval('.card:not(.skeleton)', (els) => els.map((e) => e.dataset.id.split(':').pop()))).filter((id) => ALL_SEEDS.includes(id)).sort();

const names = (ids) => ids.map((id) => TITLES[id].replace('Sidebar ', '')).join(' | ') || 'none';

/** Waits until the list shows exactly `expected` of the seeded sessions, and keeps showing them (late results do not undo it). */
async function expectSeeds(frame, expected, what) {
  const want = [...expected].sort();
  const same = async () => {
    const got = await shownSeeds(frame);
    return got.length === want.length && got.every((id, i) => id === want[i]);
  };
  await waitFor(`${what} to show: ${names(want)} (showing: ${names(await shownSeeds(frame))})`, same, 10_000);
  await sleep(400);
  assert(await same(), `${what}: the list changed after it settled, now showing ${names(await shownSeeds(frame))}`);
}

/** Types a search and checks which seeded sessions it leaves. */
async function searchShows(frame, query, expected) {
  await frame.fill('#q', query);
  await expectSeeds(frame, expected, `searching ${query}`);
}

async function clearSearch(frame) {
  await frame.fill('#q', '');
  await frame.press('#q', 'Escape');
  await waitFor('the search box to be empty', async () => (await frame.$eval('#q', (el) => el.value)) === '');
}

/**
 * Keeps the extension's search results from the sidebar's page until `release`, as a busy extension host does. `waiting`
 * waits until a query's results are held. `release` hands the results over in order; `stop` does too, and ends the holding.
 * It changes what `event.data` gives: a listener added here, capturing or not, runs after the page's own on `window`.
 */
async function holdSearchResults(frame) {
  await frame.evaluate(() => {
    const held = [];
    const seen = new WeakSet();
    const own = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data');
    Object.defineProperty(MessageEvent.prototype, 'data', {
      ...own,
      get() {
        const data = own.get.call(this);
        if (data?.type !== 'searchResults' || data.e2eReleased) return data;
        if (!seen.has(this)) held.push(data);
        seen.add(this);
        return undefined;
      },
    });
    window.__e2eHeld = {
      queries: () => held.map((m) => m.query),
      release: () => held.splice(0).forEach((m) => window.dispatchEvent(new MessageEvent('message', { data: { ...m, e2eReleased: true } }))),
      stop: () => Object.defineProperty(MessageEvent.prototype, 'data', own),
    };
  });
  return {
    waiting: (query) => waitFor(`the results for "${query}" to be held`, () => frame.evaluate((q) => window.__e2eHeld.queries().includes(q), query), 10_000),
    release: () => frame.evaluate(() => window.__e2eHeld.release()),
    stop: () =>
      frame.evaluate(() => {
        window.__e2eHeld.stop();
        window.__e2eHeld.release();
      }),
  };
}

const group = (frame, label) => frame.locator('.group').filter({ has: frame.locator('.group-label', { hasText: new RegExp(`^${label}$`) }) });
const isCollapsed = async (g) => /\bcollapsed\b/.test((await g.getAttribute('class')) ?? '');

/** Opens the group if it is collapsed; returns whether it was, so the scenario can put it back. */
async function openGroup(frame, label) {
  const g = group(frame, label);
  await g.waitFor({ timeout: 10_000 });
  if (!(await isCollapsed(g))) return false;
  await g.locator('.group-header').click();
  await waitFor(`the ${label} group to open`, async () => !(await isCollapsed(g)));
  return true;
}

async function closeGroup(frame, label) {
  const g = group(frame, label);
  await g.locator('.group-header').click();
  await waitFor(`the ${label} group to close`, () => isCollapsed(g));
}

/** Runs `fn` with the alpha-api and beta-web groups open (a closed group shows no cards), then puts them back. */
async function withOpenGroups(frame, fn) {
  const opened = [];
  for (const label of ['alpha-api', 'beta-web']) if (await openGroup(frame, label)) opened.push(label);
  try {
    return await fn();
  } finally {
    for (const label of opened) await closeGroup(frame, label).catch(() => undefined);
  }
}

const groupCardIds = (g) => g.locator('.card').evaluateAll((els) => els.map((e) => e.dataset.id.split(':').pop()));

/** Clicks a source chip and waits for its pressed state. */
async function chip(frame, source) {
  await frame.click(`#sources .chip[data-source="${source}"]`);
}
const chipSel = (source) => `#sources .chip[data-source="${source}"]`;
const chipPressed = async (frame, source) => (await frame.getAttribute(chipSel(source), 'aria-pressed')) === 'true';

/** The source chips that are lit, besides All (with All lit, none of the others is). */
const litSources = (frame) => frame.$$eval('#sources .chip[aria-pressed="true"]', (els) => els.map((e) => e.dataset.source).filter((id) => id !== '*'));

/** Claude Code only, from whatever the chips show: every other tool's chip, this area's or another's, off. */
async function claudeOnly(frame) {
  await frame.waitForSelector('#sources:not([hidden])');
  const lit = await litSources(frame);
  if (lit.length === 1 && lit[0] === 'claude') return;
  if (!(await chipPressed(frame, '*'))) {
    await chip(frame, '*');
    await waitFor('All to light', () => chipPressed(frame, '*'));
  }
  await chip(frame, 'claude'); // with everything on, one click picks just Claude
  await waitFor('the Claude chip to be the only one lit', async () => {
    const now = await litSources(frame);
    return now.length === 1 && now[0] === 'claude';
  });
}

/** Puts the chips back to `before` (what `litSources` returned; empty for All), from whatever they show now. */
async function restoreSources(frame, before) {
  if (!(await chipPressed(frame, '*'))) await chip(frame, '*');
  await waitFor('All to light', () => chipPressed(frame, '*'));
  if (!before.length) return;
  // From everything on, the first click picks one source, and each next one adds it. A click works from the chips the
  // page last heard of, so each waits for the one before it to light.
  for (const id of before) {
    await chip(frame, id);
    await waitFor(`the ${id} chip to light`, () => chipPressed(frame, id));
  }
  await waitFor(`the sources to be ${before.join(', ')} again`, async () => (await litSources(frame)).sort().join() === [...before].sort().join());
}

/**
 * Runs `fn` on Claude Code only, then puts the chips back as they were. The window starts on the sources the harness
 * set (Claude Code, plus Copilot CLI when another area chose a Copilot CLI scenario), and an area run before this one
 * may have left another set, so these scenarios do not rely on either.
 */
async function withClaudeOnly(frame, fn) {
  await frame.waitForSelector('#sources:not([hidden])');
  const before = await litSources(frame);
  await claudeOnly(frame);
  try {
    return await fn();
  } finally {
    await restoreSources(frame, before).catch(() => undefined);
  }
}

const tabsWith = (page, text) => page.locator('.tabs-container .tab', { hasText: text });
const TAB_PREFIX = 'E2E sidebar tab';
const myTabs = (page) => tabsWith(page, TAB_PREFIX);

async function closeMyTabs(page) {
  for (let i = 0; i < 10 && (await myTabs(page).count()); i++) {
    const t = myTabs(page).first();
    await t.hover();
    await t.locator('.tab-actions .action-label').first().click();
    await sleep(200);
  }
  await waitFor('the transcript tabs to close', async () => (await myTabs(page).count()) === 0, 5_000);
}

/** Titles of the transcript tabs that are open, sorted. */
const openTitles = async (page) => (await myTabs(page).locator('.label-name').allTextContents()).sort();

async function expectTabs(page, titles, what) {
  const want = [...titles].sort();
  const same = async () => {
    const open = await openTitles(page);
    return open.length === want.length && open.every((t, i) => t === want[i]);
  };
  try {
    await waitFor(`${what}: the tabs to be ${want.join(', ') || 'none'}`, same, 10_000);
  } catch (err) {
    throw new Error(`${err.message}. Open: ${(await openTitles(page)).join(', ') || 'none'}`);
  }
}

const cardOf = (ctx, key) => ({ page: ctx.page, id: ctx.fixtures[key].id, title: ctx.fixtures[key].title });

// ---------- the keyboard after a card's right-click menu (SA-528) ----------

/** Opens an empty text editor. Without one the keyboard has nowhere else to go, and losing it could not show. */
export async function openTextEditor(ctx) {
  await runCommand(ctx, 'File: New Untitled Text File');
  await textEditor(ctx).waitFor({ state: 'visible', timeout: 10_000 });
}

/**
 * Picks `label` in the menu of the scenario's card, opened by a right-click or, with `byKey`, by Shift+F10 on the card with
 * the keyboard. No sooner than a person would: with the menu closed again after 200 ms the keyboard now and then stays on the
 * webview's outer frame, whatever is done next (SA-538).
 */
export async function pickInCardMenu(ctx, frame, label, byKey = false) {
  if (byKey) await ctx.page.keyboard.press('Shift+F10');
  else await frame.click(cardSel(ctx.id), { button: 'right' });
  const item = ctx.page.locator('.monaco-menu .action-item', { hasText: label }).first();
  await item.waitFor({ state: 'visible', timeout: 10_000 }).catch(async () => {
    const page = await frame.evaluate(() => ({ has: document.hasFocus(), on: document.activeElement?.className, listAt: document.getElementById('list').scrollTop }));
    throw new Error(`the card's menu with "${label}" never showed after ${byKey ? 'Shift+F10' : 'a right-click'}: ${JSON.stringify({ page, ...(await focusState(ctx, Date.now())) })}`);
  });
  await asAPersonWould();
  await clickMenuItem(item, { what: `"${label}" in the card's menu` });
}

/** The scenario's card has the keyboard, and still has it `later` ms on. */
export async function cardKeyboard(ctx, frame, what, later = 1_200) {
  await waitForKeyboard(ctx, () => frame, `the Sessions view to have the keyboard back ${what}`, Date.now(), 10_000);
  const on = () => frame.evaluate(() => (document.hasFocus() ? (document.activeElement?.closest('.card')?.dataset.id ?? document.activeElement?.tagName) : 'not in the view'));
  const mine = async () => String(await on()).endsWith(`:${ctx.id}`);
  await waitFor(`the card to have the keyboard ${what}`, mine, 5_000).catch(async (err) => {
    throw new Error(`${err.message}: it is on ${await on()}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
  });
  await sleep(later);
  assert(await mine(), `the card lost the keyboard ${what}: it is on ${await on()}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
}

const MENU_KEYBOARD_PROMPT = 'E2E sidebar menu keyboard';

// ---------- keep-warm ----------

const KEEP_WARM_CLICK_PROMPT = 'E2E sidebar keep-warm from the right-click menu';
const KEEP_WARM_PALETTE_PROMPT = 'E2E sidebar keep-warm from the palette and the status bar';
const KEEP_WARM_TITLE = 'Keep Prompt Cache Warm';
const KEPT_WARM_TITLE = 'Prompt Caches Kept Warm';

/**
 * A log of the scenario's own session whose last request, two minutes ago, wrote a 1-hour cache: warm for 58 more
 * minutes, so keep-warm's first refresh would be 48 minutes away and no scenario here starts one.
 */
const warmLog = (prompt) => ({ id, cwd }) => {
  const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: id, version: '2.1.332', gitBranch: 'main' };
  const at = new Date(Date.now() - 2 * MIN).toISOString();
  const u1 = `${id.slice(0, 8)}-0000-4000-8000-000000000001`;
  const records = [
    { parentUuid: null, ...common, type: 'user', message: { role: 'user', content: prompt }, uuid: u1, timestamp: at },
    {
      parentUuid: u1,
      ...common,
      type: 'assistant',
      message: { model: 'claude-opus-5-5', id: `msg_warm_${id.slice(-4)}`, type: 'message', role: 'assistant', content: [text('Ready.')], stop_reason: 'end_turn', stop_sequence: null, usage: WARM_USAGE },
      uuid: `${id.slice(0, 8)}-0000-4000-8000-000000000002`,
      timestamp: at,
    },
  ];
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
};

const quickInput = (page) => page.locator('.quick-input-widget');

/** Waits for the workbench picker whose title contains `title`, with its list showing. */
async function atPicker(page, title) {
  await waitFor(
    `the picker "${title}"`,
    async () => {
      const w = quickInput(page);
      return (await w.isVisible()) && ((await w.locator('.quick-input-title').first().innerText()) || '').includes(title) && (await w.locator('.quick-input-list').isVisible());
    },
    15_000,
    200,
  );
}

/** The open picker's rows (label, description), and the label of the row Enter would pick. */
const pickerRows = (page) =>
  page.locator('.quick-input-list .monaco-list-row').evaluateAll((rows) =>
    rows.map((r) => ({
      label: (r.querySelector('.label-name')?.textContent || '').replace(/\s+/g, ' ').trim(),
      description: (r.querySelector('.label-description')?.textContent || '').replace(/\s+/g, ' ').trim(),
      focused: r.classList.contains('focused'),
    })),
  );

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** In the picker titled `title`, clicks the row whose label is exactly `label`, and waits for the picker to close. */
async function pick(page, title, label) {
  await atPicker(page, title);
  const row = page
    .locator('.quick-input-list .monaco-list-row')
    .filter({ has: page.locator('.label-name', { hasText: new RegExp(`^\\s*${escapeRe(label)}\\s*$`) }) })
    .first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  await waitFor(`the picker "${title}" to close`, async () => !(await pickerShowing(page, title)), 10_000);
}

/**
 * Whether the picker titled `title` is still the one showing. A pick that opens another picker (a session, then its
 * keep-warm menu) reuses the same widget about 20-40 ms later (SA-103), so "no picker" may never be seen between them;
 * another title showing means this one has closed.
 */
async function pickerShowing(page, title) {
  const w = quickInput(page);
  return (await w.isVisible()) && ((await w.locator('.quick-input-title').first().innerText()) || '').includes(title);
}

/** Runs a command from View > Command Palette (see openCommandPalette). */
async function palette(page, title) {
  await openCommandPalette(page);
  await page.keyboard.type(title);
  const row = page
    .locator('.quick-input-list .monaco-list-row')
    .filter({ has: page.locator('.label-name', { hasText: new RegExp(`^${escapeRe(title)}$`) }) })
    .first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
}

/** The labels of the right-click menu of the card `id`; the menu is closed again. */
async function cardMenu(page, frame, id) {
  await frame.click(cardSel(id), { button: 'right' });
  const items = page.locator('.monaco-menu .action-item .action-label');
  await items.first().waitFor({ state: 'visible', timeout: 10_000 });
  const labels = (await items.allTextContents()).map((t) => t.trim()).filter(Boolean);
  await page.keyboard.press('Escape');
  await page.locator('.monaco-menu').first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined);
  return labels;
}

/** Right-clicks the card `id` and picks `label` (see pickInMenu). */
async function cardMenuPick(page, frame, id, label) {
  const item = page.locator('.monaco-menu .action-item', { hasText: label }).first();
  await pickInMenu(() => frame.click(cardSel(id), { button: 'right' }), item, `"${label}" in the card's menu`);
}

/** The card's cache tag: its text, and whether it shows the session as kept warm. */
const cacheTag = (frame, id) =>
  frame.$eval(cardSel(id), (card) => {
    const tag = card.querySelector('.tag.cache');
    return { text: (tag?.textContent || '').replace(/\s+/g, ' ').trim(), kept: !!tag?.classList.contains('kept-warm') };
  });

/** The status bar item while sessions are kept warm ("2 kept warm, $0.00"), or '' while it is hidden. */
async function keptWarmBar(page) {
  // Read in one go: the item can go between a visibility check and a read of its text.
  const shown = await page
    .locator('.statusbar-item', { hasText: 'kept warm' })
    .evaluateAll((els) => els.filter((e) => e.offsetParent !== null).map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim()));
  return shown[0] ?? '';
}

/** No ping process started for these sessions: the stand-in recorded nothing for them. */
function assertNoPing(ctx, ids) {
  for (const id of ids) {
    const started = events(ctx.s, id).filter((e) => e.event === 'start');
    assert(!started.length, `a claude process started for ${id}: ${JSON.stringify(started)}`);
  }
}

/**
 * Has the host send the list again, as a session's new log lines do, and waits for it to reach the page. Returns whether the
 * page has drawn it: a redraw replaces every group.
 */
async function sendList(frame) {
  await frame.evaluate(() => {
    if (window.__e2eStates === undefined) {
      window.__e2eStates = 0;
      window.addEventListener('message', (e) => e.data?.type === 'state' && window.__e2eStates++);
    }
    window.__e2eStates = 0;
    window.__e2eGroup = document.querySelector('.list .group');
    document.getElementById('refresh').click();
  });
  await waitFor('the list to be sent again', () => frame.evaluate(() => window.__e2eStates > 0), 10_000);
  return () => frame.evaluate(() => !window.__e2eGroup.isConnected);
}

// These look at the list as a whole, so they run with the projects open: a collapsed group shows no cards.
const NEEDS_OPEN_GROUPS = new Set([
  'sidebar-workspace-filter',
  'sidebar-source-chips',
  'sidebar-card-details',
  'sidebar-search-words',
  'sidebar-search-filters',
  'sidebar-search-for-this-file',
  'sidebar-search-help',
  'sidebar-search-enter',
  'sidebar-redraw-keeps-group-closed-in-search',
  // The cold session's card is in beta-web.
  'sidebar-keep-warm-right-click',
]);

// These count the seeded Claude Code sessions, or switch the Copilot CLI chip on and off, so they run on Claude Code
// only (withClaudeOnly), whatever sources the window started on or the area before left.
const NEEDS_CLAUDE_ONLY = new Set([
  'sidebar-groups-by-project',
  'sidebar-workspace-filter',
  'sidebar-source-chips',
  'sidebar-search-words',
  'sidebar-search-filters',
  'sidebar-search-for-this-file',
  'sidebar-search-enter',
]);

/** Wraps a scenario's run in withClaudeOnly and then withOpenGroups, as its name asks. */
function wrap(sc) {
  let run = sc.run;
  if (NEEDS_OPEN_GROUPS.has(sc.name)) {
    const inner = run;
    run = async (ctx) => withOpenGroups(await sidebar(ctx), () => inner(ctx));
  }
  if (NEEDS_CLAUDE_ONLY.has(sc.name)) {
    const inner = run;
    run = async (ctx) => withClaudeOnly(await sidebar(ctx), () => inner(ctx));
  }
  return run === sc.run ? sc : { ...sc, run };
}

const scenarios = [
    {
      // First in the area: in a run of this scenario alone the view was never opened before. In a longer run another
      // scenario has opened it, and then the command only has to bring the keyboard there.
      name: 'sidebar-focus-session-search',
      prompt: 'E2E sidebar focus session search',
      async run(ctx) {
        for (const when of ['the first time', 'from an editor']) {
          await openTextEditor(ctx);
          await runCommand(ctx, 'Focus Session Search');
          const frame = await frameWith(ctx.page, '#list .card:not(.skeleton)', `the Sessions view, ${when}`);
          await waitFor(`the search box to have the keyboard, ${when}`, () => frame.evaluate(() => document.hasFocus() && document.activeElement?.id === 'q'), 10_000);
        }
      },
    },
    {
      name: 'sidebar-redraw-keeps-click',
      prompt: 'E2E sidebar click during a redraw',
      async run(ctx) {
        const { page } = ctx;
        const frame = await sidebar(ctx);
        const tabs = () => page.locator('.part.editor .tabs-container .tab').count();
        const press = async (box) => {
          await page.mouse.move(box.x, box.y);
          await page.mouse.down();
        };
        const middle = async (sel) => {
          const b = await frame.locator(sel).boundingBox();
          return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
        };
        try {
          await centreCard(frame, cardSel(ctx.id));
          const title = await middle(`${cardSel(ctx.id)} .title`);

          // Let go outside the view, which the page does not hear of: no click, and the list is drawn a little later.
          await press(title);
          let drawn = await sendList(frame);
          assert(!(await drawn()), 'the list was drawn again under a pressed button');
          await page.mouse.move(title.x + 700, title.y);
          await page.mouse.up();
          await waitFor('the list to be drawn after a release outside the view', drawn, 10_000);
          assert((await tabs()) === 0, 'a release outside the view opened something');

          // A press on the list's scrollbar holds nothing back once it is over.
          const bar = await frame.locator('.list').boundingBox();
          await press({ x: bar.x + bar.width - 3, y: bar.y + 20 });
          drawn = await sendList(frame);
          await page.mouse.up();
          await page.mouse.move(title.x, title.y);
          await waitFor('the list to be drawn after a press on its scrollbar', drawn, 10_000);

          // Let go on the card: it opens, and then the list is drawn.
          await centreCard(frame, cardSel(ctx.id));
          await press(await middle(`${cardSel(ctx.id)} .title`));
          drawn = await sendList(frame);
          await page.mouse.up();
          await frameWith(page, `body[data-session*="${ctx.id}"]`, 'the transcript of the card clicked during a redraw');
          await waitFor('the list to be drawn after the click', drawn, 5_000);
        } finally {
          await page.mouse.up().catch(() => undefined);
          await frame.$eval('.list', (l) => (l.scrollTop = 0)).catch(() => undefined);
        }
      },
    },
    {
      name: 'sidebar-redraw-keeps-group-keyboard',
      prompt: 'E2E sidebar keyboard on a group',
      async run(ctx) {
        const frame = await sidebar(ctx);
        await openTextEditor(ctx);
        const redraw = async () => waitFor('the list to be drawn again', await sendList(frame), 5_000);
        const on = () =>
          frame.evaluate(() => {
            const el = document.activeElement;
            return el.closest('.card') ? 'a card' : (el.closest('.group-header')?.querySelector('.group-label').textContent ?? el.tagName);
          });
        const wasClosed = await openGroup(frame, 'alpha-api');
        try {
          // Two real clicks leave the group as it was, with the keyboard on its header.
          await closeGroup(frame, 'alpha-api');
          await openGroup(frame, 'alpha-api');
          assert((await on()) === 'alpha-api', `the keyboard is on ${await on()} after a click on the header`);
          await redraw();
          assert((await on()) === 'alpha-api', `a redraw took the keyboard from the group's header: it is on ${await on()}`);
          await ctx.page.keyboard.press('ArrowDown');
          await waitFor('ArrowDown to go on from the header', async () => (await on()) === 'a card', 5_000);
          await ctx.page.keyboard.press('ArrowUp');
          await waitFor('ArrowUp to come back to it', async () => (await on()) === 'alpha-api', 5_000);
          // The user has gone to an editor: a redraw leaves the keyboard there.
          await clickEditor(ctx);
          await waitFor('the editor to have the keyboard', () => editorHasFocus(ctx), 5_000);
          await redraw();
          await sleep(600);
          assert(await editorHasFocus(ctx), 'a redraw took the keyboard from the editor to the group header');
        } finally {
          if (wasClosed) await closeGroup(frame, 'alpha-api').catch(() => undefined);
        }
      },
    },
    {
      name: 'sidebar-redraw-keeps-group-closed-in-search',
      prompt: 'E2E sidebar group closed in a search',
      async run(ctx) {
        const frame = await sidebar(ctx);
        const alpha = group(frame, 'alpha-api');
        const redraw = async () => waitFor('the list to be drawn again', await sendList(frame), 5_000);
        try {
          await frame.fill('#q', 'redis');
          await waitFor('the search to leave one session in alpha-api', async () => (await alpha.locator('.count').textContent()).trim() === '1', 10_000);
          await closeGroup(frame, 'alpha-api');
          await redraw();
          assert(await isCollapsed(alpha), 'a group closed during a search opened again at the next redraw');
          await frame.fill('#q', 'redis flaky');
          await waitFor('the longer search to leave beta-web out', async () => (await group(frame, 'beta-web').count()) === 0, 10_000);
          assert(await isCollapsed(alpha), 'a group closed during a search opened again when more was typed');
          // The search over, the group is as it was before it; the next search starts with it open.
          await clearSearch(frame);
          await waitFor('beta-web to be back', async () => (await group(frame, 'beta-web').count()) === 1, 5_000);
          assert(!(await isCollapsed(alpha)), 'a group closed during a search stayed closed after it');
          await frame.fill('#q', 'redis');
          await waitFor('the second search to leave one session in alpha-api', async () => (await alpha.locator('.count').textContent()).trim() === '1', 10_000);
          assert(!(await isCollapsed(alpha)), 'a new search started with a group closed');
        } finally {
          await clearSearch(frame);
        }
      },
    },
    {
      // Up to 30 seconds: the page looks at its times that often.
      name: 'sidebar-active-dot-goes-out',
      prompt: 'E2E sidebar active dot',
      async run(ctx) {
        const frame = await sidebar(ctx);
        writeFileSync(logPath(ctx.s, ctx.id), claudeLog(ctx.id, ctx.s.work, 'main', [{ user: ctx.title }, { assistant: [text('Ready.')] }], [], Date.now()).map((r) => JSON.stringify(r)).join('\n') + '\n');
        const active = () => frame.$eval(cardSel(ctx.id), (c) => [c.classList.contains('is-live'), !!c.querySelector('.live')].join());
        await waitFor('the card to show the session as active', async () => (await active()) === 'true,true', 15_000);
        // Ten minutes on, with nothing new to draw the list for.
        await frame.evaluate(() => {
          const now = Date.now;
          window.__e2eNow = () => (Date.now = now);
          Date.now = () => now() + 10 * 60_000;
        });
        try {
          await waitFor('the active mark to go', async () => (await active()) === 'false,false', 40_000);
          // 11m when the page looked more than 30 s after the log was written: it rounds to the nearest minute (SA-854).
          const time = await frame.$eval(`${cardSel(ctx.id)} time`, (t) => t.textContent);
          assert(time === '10m' || time === '11m', `the card's time did not follow: it says ${time}`);
        } finally {
          await frame.evaluate(() => window.__e2eNow());
        }
      },
    },
    {
      name: 'sidebar-groups-by-project',
      prompt: 'E2E sidebar projects',
      async run(ctx) {
        const frame = await sidebar(ctx);
        assert((await frame.getAttribute('[data-group="project"]', 'aria-checked')) === 'true', 'the list is not grouped by project to start with');
        const alphaOpened = await openGroup(frame, 'alpha-api');
        const betaOpened = await openGroup(frame, 'beta-web');
        const alpha = group(frame, 'alpha-api');
        const beta = group(frame, 'beta-web');
        // Each project is a group with its own avatar (initials), its folder, a count and its sessions, newest first.
        assert((await alpha.locator('.avatar').textContent()).trim() === 'AA', 'alpha-api has no avatar with its initials');
        assert((await beta.locator('.avatar').textContent()).trim() === 'BW', 'beta-web has no avatar with its initials');
        assert((await alpha.locator('.group-path').textContent()).endsWith('alpha-api'), 'alpha-api does not show its folder');
        assert((await alpha.locator('.count').textContent()).trim() === '2', 'alpha-api does not count its 2 sessions');
        assert((await beta.locator('.count').textContent()).trim() === '2', 'beta-web does not count its 2 sessions (Claude Code only)');
        const inAlpha = await groupCardIds(alpha);
        const inBeta = await groupCardIds(beta);
        assert(inAlpha.join() === [AUTH, FLAKY].join(), `alpha-api lists ${inAlpha}, not its two sessions newest first`);
        assert(inBeta.join() === [ORDERS, OLD].join(), `beta-web lists ${inBeta}, not its two sessions newest first`);
        // The scenario's own session is in the sandbox's folder, a group of its own.
        assert((await groupCardIds(group(frame, 'demo'))).includes(ctx.id), 'the sandbox folder group does not hold its session');
        // A group header folds and unfolds its cards.
        await closeGroup(frame, 'beta-web');
        assert(!(await beta.locator('.card').first().isVisible()), 'a collapsed group still shows its cards');
        assert((await beta.locator('.group-header').getAttribute('aria-expanded')) === 'false', 'a collapsed group says it is expanded');
        await openGroup(frame, 'beta-web');
        assert((await beta.locator('.card').count()) === 2, 'an expanded group does not show its cards again');
        if (!betaOpened) await openGroup(frame, 'beta-web');
        else await closeGroup(frame, 'beta-web');
        if (alphaOpened) await closeGroup(frame, 'alpha-api');
      },
    },
    {
      name: 'sidebar-groups-by-date',
      prompt: 'E2E sidebar dates',
      async run(ctx) {
        const frame = await sidebar(ctx);
        try {
          await frame.click('[data-group="date"]');
          await waitFor('the list to be grouped by date', async () => (await frame.getAttribute('[data-group="date"]', 'aria-checked')) === 'true');
          const opened = [];
          for (const id of CLAUDE_SEEDS) {
            const label = bucketOf(timeOf(id));
            await group(frame, label).waitFor({ timeout: 10_000 });
            if (await openGroup(frame, label)) opened.push(label);
            const ids = await groupCardIds(group(frame, label));
            assert(ids.includes(id), `${TITLES[id]} is not under ${label} (that group lists ${ids.length} sessions)`);
          }
          // Date groups name the project on each card, as the group no longer does.
          assert((await frame.locator(`${cardSel(AUTH)} .tag.project`).textContent()).includes('alpha-api'), 'a card in a date group does not name its project');
          // The date groups are the ones the README lists, newest first.
          const labels = await frame.locator('.group .group-label').allTextContents();
          const order = ['Today', 'Yesterday', 'Previous 7 Days', 'Previous 30 Days', 'Older'];
          const ranks = labels.map((l) => order.indexOf(l));
          assert(ranks.every((r) => r >= 0) && ranks.every((r, i) => i === 0 || r > ranks[i - 1]), `the date groups are ${labels.join(', ')}`);
          for (const label of opened) await closeGroup(frame, label);
        } finally {
          await frame.click('[data-group="project"]');
          await waitFor('the list to be grouped by project again', async () => (await frame.getAttribute('[data-group="project"]', 'aria-checked')) === 'true');
        }
      },
    },
    {
      name: 'sidebar-workspace-filter',
      prompt: 'E2E sidebar workspace',
      async run(ctx) {
        const frame = await sidebar(ctx);
        const alphaOpened = await openGroup(frame, 'alpha-api');
        assert((await frame.getAttribute('#ws', 'aria-pressed')) === 'false', 'the Workspace filter is on to start with');
        await expectSeeds(frame, [AUTH, FLAKY, ORDERS, OLD], 'the list before filtering');
        try {
          // The window has the sandbox's folder open: only its sessions stay.
          await frame.click('#ws');
          await waitFor('the Workspace filter to turn on', async () => (await frame.getAttribute('#ws', 'aria-pressed')) === 'true');
          await expectSeeds(frame, [], 'the Workspace filter');
          assert((await group(frame, 'alpha-api').count()) === 0 && (await group(frame, 'beta-web').count()) === 0, 'projects outside the open folder are still listed');
          assert((await frame.$(cardSel(ctx.id))) !== null, 'the session in the open folder is gone');
        } finally {
          await frame.click('#ws');
          await waitFor('the Workspace filter to turn off', async () => (await frame.getAttribute('#ws', 'aria-pressed')) === 'false');
        }
        await expectSeeds(frame, [AUTH, FLAKY, ORDERS, OLD], 'the list after the filter');
        if (alphaOpened) await closeGroup(frame, 'alpha-api');
      },
    },
    {
      name: 'sidebar-source-chips',
      prompt: 'E2E sidebar sources',
      async run(ctx) {
        const frame = await sidebar(ctx);
        await frame.waitForSelector('#sources:not([hidden])');
        // Two tools have sessions, so there is a chip for each, with its count, and All. withClaudeOnly has put the chips
        // on Claude Code alone. (Other areas may add sessions of their own, so a chip for another tool, or more Copilot
        // CLI sessions, is fine.)
        for (const source of ['*', 'claude', 'copilot-cli']) {
          assert((await frame.locator(`#sources .chip[data-source="${source}"]`).count()) === 1, `there is no ${source} source chip`);
        }
        assert(Number((await frame.locator('#sources .chip[data-source="copilot-cli"] .n').textContent()).trim()) >= 1, 'the Copilot CLI chip does not count its session');
        assert(await chipPressed(frame, 'claude'), 'the Claude chip is not lit with Claude Code alone shown');
        assert(!(await chipPressed(frame, 'copilot-cli')), 'the Copilot CLI chip is lit with Claude Code alone shown');
        await expectSeeds(frame, CLAUDE_SEEDS, 'Claude Code alone');
        await showsWhichIsOn(ctx, frame, chipSel('claude'), chipSel('*'));
        const grouping = (on) => `[data-group][aria-checked="${on}"]`;
        await showsWhichIsOn(ctx, frame, grouping(true), grouping(false));
        try {
          // Adding the other source turns everything on, and All lights.
          await chip(frame, 'copilot-cli');
          await expectSeeds(frame, ALL_SEEDS, 'every source');
          // With these two tools only, All lights now; a chip for another area's tool needs All itself.
          if (!(await chipPressed(frame, '*')) && (await frame.locator('#sources .chip').count()) > 3) {
            await chip(frame, '*');
            await waitFor('All to light', () => chipPressed(frame, '*'));
          }
          assert(await chipPressed(frame, '*'), 'All is not lit with every source shown');
          const copilot = frame.locator(cardSel(COPILOT));
          await openGroup(frame, 'beta-web');
          assert((await copilot.locator('.tag.source').textContent()).includes('Copilot CLI'), 'the Copilot CLI card has no tag naming its tool');
          assert((await frame.locator(`${cardSel(AUTH)} .tag.source`).textContent()).includes('Claude'), 'the Claude Code card has no tag naming its tool');
          // With everything on, a click shows just that source.
          await chip(frame, 'copilot-cli');
          await expectSeeds(frame, [COPILOT], 'the Copilot CLI chip');
          await chip(frame, '*');
          await expectSeeds(frame, ALL_SEEDS, 'the All chip');
          await chip(frame, 'claude');
          await expectSeeds(frame, CLAUDE_SEEDS, 'the Claude chip');
        } finally {
          await claudeOnly(frame);
        }
      },
    },
    {
      name: 'sidebar-card-details',
      prompt: 'E2E sidebar card',
      async run(ctx) {
        const frame = await sidebar(ctx);
        await openGroup(frame, 'alpha-api');
        const card = frame.locator(cardSel(AUTH));
        const has = async (sel) => (await card.locator(sel).count()) > 0;
        assert((await card.locator('.title').textContent()).trim() === TITLES[AUTH], 'the card does not show its title');
        // The latest prompt shows under the title when it is not the title itself.
        assert((await card.locator('.excerpt').textContent()).includes('Commit the fix when the tests pass'), 'the card does not show the latest prompt');
        assert((await card.locator('.tag.agent').textContent()).trim() === 'planner', 'the card does not show the agent it ran as');
        assert((await card.locator('.tag.source').textContent()).includes('Claude'), 'the card does not show its tool');
        assert((await card.locator('.tag[data-tip="Git branch"]').textContent()).trim() === 'feat/login', 'the card does not show its git branch');
        const prompts = card.locator('.tag[data-tip$="prompts"]');
        assert((await prompts.textContent()).trim() === '2', 'the card does not count its 2 prompts');
        assert((await card.locator('.tag.pr').textContent()).trim() === '#7', 'the card does not show its pull request');
        assert((await card.locator('.tag[data-tip^="Cost at Claude API prices"]').textContent()).trim() === '$0.42', 'the card does not show the cost, $0.42');
        assert(!(await has('.live')), 'a session ten minutes old is marked live');
        // A session with nothing worth knowing about shows none of these.
        const plain = frame.locator(cardSel(FLAKY));
        assert((await plain.locator('.tag.agent, .tag.pr, [data-tip^="Cost at"]').count()) === 0, 'a plain session shows an agent, a pull request or a cost');
        assert((await plain.locator('.tag[data-tip="Git branch"]').textContent()).trim() === 'main', 'the plain session does not show its branch');
        // The scenario's own session has a model without a price: no cost either.
        assert((await frame.locator(`${cardSel(ctx.id)} [data-tip^="Cost at"]`).count()) === 0, 'a session with no priced usage shows a cost');
        // Hovering shows the quick actions.
        await card.hover();
        for (const a of ['resume', 'continueInNewSession', 'openTranscript', 'copyId']) {
          assert(await card.locator(`[data-action="${a}"]`).isVisible(), `hovering the card does not show its ${a} action`);
        }
      },
    },
    {
      // SA-733: a fork's card and header say where it came from and open it; the original lists its forks.
      name: 'sidebar-fork-label',
      prompt: `${TAB_PREFIX} fork`,
      log: ({ id, cwd }) => {
        const at = new Date(Date.now() - 2 * MIN).toISOString();
        const said = { parentUuid: null, isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: id, version: '2.1.332', gitBranch: 'main', type: 'user', message: { role: 'user', content: `${TAB_PREFIX} fork` }, uuid: `${id.slice(0, 8)}-0000-4000-8000-000000000001`, timestamp: at };
        return [forkRecord(id, FORK_ORIGINAL), said].map((r) => JSON.stringify(r)).join('\n') + '\n';
      },
      async run(ctx) {
        const side = await sidebar(ctx);
        const label = `Forked from ${TITLES[FORK_ORIGINAL]}`;
        /** The label's text, tooltip and size, and whether it is cut with "…" inside `box`. */
        const look = (frame, sel, box) =>
          frame.$eval(
            sel,
            (el, boxSel) => {
              const r = el.getBoundingClientRect();
              const words = el.querySelector('span');
              return { tag: el.tagName, text: words.textContent, tip: el.dataset.tip || el.title, width: r.width, height: r.height, cut: words.scrollWidth > words.clientWidth, inside: r.right <= el.closest(boxSel).getBoundingClientRect().right };
            },
            box,
          );
        try {
          const tag = `${cardSel(ctx.id)} .tag.fork`;
          await side.waitForSelector(tag, { timeout: 10_000 });
          const onCard = await look(side, tag, '.card');
          assert(onCard.tag === 'BUTTON' && onCard.text === label && onCard.tip.includes(TITLES[FORK_ORIGINAL]), `the card's label: ${JSON.stringify(onCard)}`);
          assert(onCard.width <= 201 && onCard.height <= 20 && onCard.cut && onCard.inside, `the card's label crowds the card: ${JSON.stringify(onCard)}`);
          const orphan = await look(side, `${cardSel(FORK_ORPHAN)} .tag.fork`, '.card');
          assert(orphan.tag === 'SPAN' && orphan.text === 'Forked, original gone' && !orphan.cut, `the label with the original gone: ${JSON.stringify(orphan)}`);
          assert(!(await side.$(`${cardSel(FORK_ORIGINAL)} .tag.fork, ${cardSel(WARM2)} .tag.fork`)), 'a session that is no fork has a label');

          // The card's label opens the original, not the fork, and its Session details lists the fork.
          await side.click(tag);
          const row = `body[data-session*="${FORK_ORIGINAL}"] [data-section="forks"] .side-row`;
          const original = await frameWith(ctx.page, row, 'the original with its forks listed');
          assert((await original.locator('[data-section="forks"] .side-row').count()) === 1, 'the original lists more than its one fork');
          assert(!(await original.$('.chip.fork')), 'the original has a fork label');
          if (!(await original.$eval('body', (b) => b.classList.contains('side-open')))) await original.click('#side-toggle');
          await original.click('[data-section="forks"] .side-row');

          // The fork's header: the same label, back to the original.
          const chip = `body[data-session*="${ctx.id}"] .hero .chip.fork`;
          const fork = await frameWith(ctx.page, chip, "the fork's header label");
          const inHeader = await look(fork, chip, '.hero');
          assert(inHeader.tag === 'BUTTON' && inHeader.text === label && inHeader.height <= 28 && inHeader.inside, `the header's label: ${JSON.stringify(inHeader)}`);
          assert(!(await fork.$('[data-section="forks"]')), 'the fork lists forks of its own');
          await fork.click(chip);
          await frameWith(ctx.page, row, 'the original again');
        } finally {
          await closeMyTabs(ctx.page);
        }
      },
    },
    {
      name: 'sidebar-search-words',
      prompt: 'E2E sidebar search words',
      async run(ctx) {
        const frame = await sidebar(ctx);
        try {
          // Both words, anywhere in the card or the conversation, in any case.
          await searchShows(frame, 'auth bug', [AUTH]);
          await searchShows(frame, 'AUTH BUG', [AUTH]);
          // An exact phrase; it is in Claude's reply only, so the card shows where it matched.
          await searchShows(frame, '"race condition"', [AUTH]);
          const found = frame.locator(`${cardSel(AUTH)} .excerpt.transcript-match`);
          await found.waitFor({ timeout: 10_000 });
          assert((await found.textContent()).includes('race condition'), 'the card does not show the matching passage');
          assert((await found.locator('mark').textContent()).toLowerCase() === 'race condition', 'the phrase is not highlighted in the passage');
          await searchShows(frame, '"condition race"', []);
          // Leaving a word out.
          await searchShows(frame, '-flaky', [AUTH, ORDERS, OLD]);
          await searchShows(frame, '-"orders table" -flaky', [AUTH, OLD]);
          // Either word.
          await searchShows(frame, 'redis OR postgres', [FLAKY, ORDERS, OLD]);
          // The paths of files Claude's tools edited are searched; their output is not.
          await searchShows(frame, 'cache.ts', [FLAKY]);
          await searchShows(frame, 'hunter2output', []);
          await frame.waitForSelector('.empty h3');
          assert((await frame.textContent('.empty h3')).trim() === 'No matches', 'a search that finds nothing does not say so');
          // The summary counts what matched.
          await searchShows(frame, 'redis', [FLAKY, OLD]);
          assert(/^\d+ of \d+ sessions$/.test((await frame.textContent('#summary')).trim()), 'the summary does not count the matches');
        } finally {
          await clearSearch(frame);
        }
        await expectSeeds(frame, CLAUDE_SEEDS, 'the list after clearing the search');
      },
    },
    {
      name: 'sidebar-search-filters',
      prompt: 'E2E sidebar search filters',
      async run(ctx) {
        const frame = await sidebar(ctx);
        try {
          // source: needs the tool's sessions in the list, so switch the Copilot CLI chip on first.
          await chip(frame, 'copilot-cli');
          await expectSeeds(frame, ALL_SEEDS, 'every source');
          await searchShows(frame, 'source:copilot', [COPILOT]);
          await searchShows(frame, 'source:claude', CLAUDE_SEEDS);
          await searchShows(frame, '-source:copilot', CLAUDE_SEEDS);
          await clearSearch(frame);
          await claudeOnly(frame);
          // The filters on what a Claude Code session did.
          await searchShows(frame, 'file:auth.ts', [AUTH]);
          await searchShows(frame, 'file:src/auth', [AUTH]);
          await searchShows(frame, 'file:cache', [FLAKY]);
          await searchShows(frame, 'skill:ship', [AUTH]);
          await searchShows(frame, 'skill:deploy', []);
          await searchShows(frame, 'has:commits', [AUTH]);
          await searchShows(frame, 'has:pr', [AUTH]);
          await searchShows(frame, 'has:edits', [AUTH, FLAKY]);
          await searchShows(frame, '-has:edits', [ORDERS, OLD]);
          await searchShows(frame, '-has:pr', [FLAKY, ORDERS, OLD]);
          // They combine with words.
          await searchShows(frame, 'has:edits redis', [FLAKY]);
        } finally {
          await clearSearch(frame);
          await claudeOnly(frame);
        }
      },
    },
    {
      // The scenario's own session: only its subagent changed the file and made a commit, in a worktree that is gone
      // since (SA-772). The same file is in the open folder.
      name: 'sidebar-search-for-this-file',
      prompt: 'E2E sidebar search for this file',
      log: ({ id, cwd }) => searchedLog(id, cwd, false),
      files: ({ id, cwd }) => ({ [`${id}/subagents/agent-${SEARCHED_AGENT}.jsonl`]: searchedLog(id, cwd, true) }),
      async run(ctx) {
        const { page } = ctx;
        const COMMAND = 'Search Sessions for This File';
        const file = path.join(ctx.s.work, SEARCHED_FILE);
        writeFileSync(file, 'export {};\n');
        /** The command opened the sidebar with the file's name, and the list shows this session for the subagent's path. */
        const finds = async (from) => {
          const frame = await sidebar(ctx);
          await waitFor(`${from} to put the file's name in the search box`, async () => (await frame.inputValue('#q')) === SEARCHED_FILE, 10_000);
          await expectSeeds(frame, [], `the search ${from} started`);
          const passage = await frame.locator(`${cardSel(ctx.id)} .transcript-match`).textContent({ timeout: 10_000 });
          assert(passage.includes('worktrees') && passage.includes(SEARCHED_FILE), `the card's passage is not the subagent's file: ${passage}`);
          await clearSearch(frame);
        };
        /** The file's row in the Explorer. */
        const inExplorer = async () => {
          const item = page.locator('.activitybar .action-item', { has: page.locator('[aria-label^="Explorer"]') }).first();
          if (!/\bchecked\b/.test((await item.getAttribute('class')) ?? '')) await item.click();
          const row = page.locator('.explorer-folders-view .monaco-list-row', { hasText: SEARCHED_FILE }).first();
          await row.waitFor({ state: 'visible', timeout: 15_000 });
          return row;
        };
        const pickInMenu = async (target, what) => {
          await target.click({ button: 'right' });
          await clickMenuItem(page.locator('.monaco-menu .action-item', { hasText: COMMAND }).first(), { what: `"${COMMAND}" in ${what}` });
        };
        try {
          await pickInMenu(await inExplorer(), "the Explorer's menu");
          await finds("the Explorer's menu");

          // From the Command Palette it takes the file in the active editor.
          await (await inExplorer()).dblclick();
          const tab = page.locator('.tabs-container .tab', { hasText: SEARCHED_FILE }).first();
          await tab.waitFor({ state: 'visible', timeout: 10_000 });
          await runCommand(ctx, COMMAND);
          await finds('the Command Palette');
          await pickInMenu(tab, "the tab's menu");
          await finds("the tab's menu");

          // The filters, each after one that shows the opposite.
          const frame = await sidebar(ctx);
          const listed = async (query, want) => {
            await frame.fill('#q', query);
            await waitFor(`${query} to ${want ? 'find' : 'leave out'} the session`, async () => !!(await frame.$(cardSel(ctx.id))) === want, 10_000);
          };
          await listed('-has:edits', false);
          await listed('has:edits', true);
          await listed('-has:commits', false);
          await listed('has:commits', true);
          await listed(`-file:${SEARCHED_FILE}`, false);
          await listed(`file:${SEARCHED_FILE}`, true);
        } finally {
          rmSync(file, { force: true });
          await clearSearch(await sidebar(ctx));
        }
      },
    },
    {
      // Enter goes by the words in the box: it waits for their results, and more typing or Escape takes it back (SA-758).
      name: 'sidebar-search-enter',
      prompt: 'E2E sidebar search Enter',
      async run(ctx) {
        const frame = await sidebar(ctx);
        const tabs = () => ctx.page.locator('.part.editor .tabs-container .tab').count();
        const inBox = () => frame.evaluate(() => document.activeElement?.id === 'q');
        const opened = (id, what) => frameWith(ctx.page, `body[data-session*="${id}"][data-highlight]`, what);
        assert((await tabs()) === 0, 'the editor area is not empty to start with');
        const results = await holdSearchResults(frame);
        try {
          // The first search, with every session still listed: Enter leaves the keyboard in the box, and typing goes on there.
          await frame.fill('#q', 'orders');
          await frame.press('#q', 'Enter');
          assert(await inBox(), 'Enter before the first results took the keyboard out of the search box');
          await results.waiting('orders');
          assert(await inBox(), 'the keyboard left the search box while the results were on their way');
          await frame.locator(':focus').pressSequentially(' table');
          assert((await frame.inputValue('#q')) === 'orders table', 'what was typed after Enter did not go in the search box');
          // More typing took that Enter back.
          await results.waiting('orders table');
          await results.release();
          await expectSeeds(frame, [ORDERS], 'the longer search');
          assert((await tabs()) === 0, 'an Enter opened a result although more was typed after it');

          // Escape takes it back too.
          await frame.fill('#q', 'flaky');
          await frame.press('#q', 'Enter');
          await results.waiting('flaky');
          await frame.press('#q', 'Escape');
          await results.release();
          await expectSeeds(frame, CLAUDE_SEEDS, 'the list after Escape');
          assert((await tabs()) === 0, 'an Enter opened a result although Escape followed it');

          // One search answered, another typed: Enter opens the first result of the one in the box, once it is in.
          await frame.fill('#q', '"orders table"');
          await results.waiting('"orders table"');
          await results.release();
          await expectSeeds(frame, [ORDERS], 'the search before');
          await frame.fill('#q', '"race condition"');
          await frame.press('#q', 'Enter');
          await results.waiting('"race condition"');
          await sleep(400);
          assert((await tabs()) === 0, 'Enter opened a result of the search before');
          assert(await inBox(), 'Enter took the keyboard out of the search box before its results were in');
          await results.release();
          const auth = await opened(AUTH, "the current search's first result");
          assert((await auth.getAttribute('body', 'data-highlight')) === '["race condition"]', "the transcript is not marked with the current search's words");
          assert((await tabs()) === 1, 'more than one transcript opened');

          // With the results in, Enter opens at once.
          await frame.fill('#q', '"orders table"');
          await results.waiting('"orders table"');
          await results.release();
          await expectSeeds(frame, [ORDERS], 'the last search');
          await frame.press('#q', 'Enter');
          await opened(ORDERS, 'the first result, with the results in');

          // Going to an editor while the results are on their way takes the Enter back.
          await openTextEditor(ctx);
          await frame.click('#q');
          await frame.fill('#q', '"race condition"');
          await frame.press('#q', 'Enter');
          await results.waiting('"race condition"');
          await clickEditor(ctx);
          await waitFor('the editor to have the keyboard', () => editorHasFocus(ctx), 5_000);
          const before = await tabs();
          await results.release();
          await expectSeeds(frame, [AUTH], 'the search left for the editor');
          assert((await tabs()) === before && !(await tabsWith(ctx.page, TITLES[AUTH]).count()), 'an Enter opened a result although the user had gone to an editor');
          assert(await editorHasFocus(ctx), "the search's results took the keyboard from the editor");

          // The box's words selected by a drag let go outside the view, which the page does not hear of, and another search
          // typed over them: Enter opens that one's result, not the list's before it. Within the 3 seconds a redraw waits.
          await frame.fill('#q', '"orders table"');
          await results.waiting('"orders table"');
          await results.release();
          await expectSeeds(frame, [ORDERS], 'the search before the drag');
          const box = await frame.locator('#q').boundingBox();
          await ctx.page.mouse.move(box.x + 2, box.y + box.height / 2);
          await ctx.page.mouse.down();
          await ctx.page.mouse.move(box.x + 700, box.y + box.height / 2, { steps: 5 });
          await ctx.page.mouse.up();
          await ctx.page.keyboard.type('"race condition"');
          assert((await frame.inputValue('#q')) === '"race condition"', 'the drag did not select the words in the search box');
          await results.waiting('"race condition"');
          await results.release();
          await ctx.page.keyboard.press('Enter');
          await opened(AUTH, 'the result of the search typed after the drag');
        } finally {
          await results.stop();
          await clearSearch(frame);
        }
      },
    },
    {
      name: 'sidebar-search-help',
      prompt: 'E2E sidebar search help',
      async run(ctx) {
        const frame = await sidebar(ctx);
        try {
          // The ? button lists the filters; clicking one adds it to the search.
          assert(await frame.$eval('#search-help', (el) => el.hidden), 'the filter help is open to start with');
          await frame.click('#help-toggle');
          await waitFor('the filter help to open', async () => !(await frame.$eval('#search-help', (el) => el.hidden)));
          const inserts = await frame.$$eval('#search-help [data-insert]', (els) => els.map((e) => e.dataset.insert));
          for (const want of ['""', '-', 'OR', 'file:', 'skill:', 'source:', 'has:commits', 'has:pr', 'has:edits', 'vault:']) {
            assert(inserts.includes(want), `the filter help does not offer ${want}`);
          }
          const note = await frame.$eval('#search-help .note', (el) => el.textContent);
          assert(/Claude Code and Copilot CLI sessions/.test(note), `the filter help's note does not name both tools: ${note}`);
          await frame.click('#search-help [data-insert="has:pr"]');
          assert((await frame.$eval('#q', (el) => el.value)) === 'has:pr ', 'clicking has:pr does not put it in the search box');
          await expectSeeds(frame, [AUTH], 'the has:pr filter from the help');
          await frame.click('#search-help [data-insert="file:"]');
          assert((await frame.$eval('#q', (el) => el.value)) === 'has:pr file:', 'a second filter does not follow the first');
          await frame.press('#q', 'Escape'); // clears the box; the help stays
          assert((await frame.$eval('#q', (el) => el.value)) === '', 'Escape does not clear the search box');
          await frame.press('#search-help [data-insert="OR"]', 'Escape');
          await waitFor('Escape to close the filter help', () => frame.$eval('#search-help', (el) => el.hidden));
          // The clear button.
          await frame.fill('#q', 'redis');
          await frame.click('#clear');
          assert((await frame.$eval('#q', (el) => el.value)) === '', 'the clear button does not empty the search box');
          // "/" jumps to the search box from anywhere in the sidebar.
          await frame.focus('#refresh');
          await frame.press('#refresh', '/');
          assert(await frame.evaluate(() => document.activeElement?.id === 'q'), '/ does not focus the search box');
        } finally {
          await clearSearch(frame);
          if (!(await frame.$eval('#search-help', (el) => el.hidden))) await frame.click('#help-toggle');
        }
      },
    },
    {
      name: 'sidebar-arrow-keys-scroll-the-list',
      prompt: 'E2E sidebar arrow keys',
      async run(ctx) {
        const frame = await sidebar(ctx);
        const ITEMS = '.list .group-header, .list .card:not(.skeleton)';
        const list = (fn, arg) => frame.$eval('.list', fn, arg);
        await list((l) => (l.scrollTop = 0));
        assert(await list((l) => l.scrollHeight > l.clientHeight + 100), 'the list is too short to scroll, so the arrow keys would not need to scroll it');
        const total = await frame.$$eval(ITEMS, (els) => els.length);
        const focused = () => frame.$$eval(ITEMS, (els) => els.indexOf(document.activeElement));
        /** Whether the focused card or header lies wholly inside the list's visible part. */
        const focusedInView = () =>
          list((l) => {
            const v = l.getBoundingClientRect();
            const r = document.activeElement.getBoundingClientRect();
            return r.top >= v.top - 1 && r.bottom <= v.top + l.clientTop + l.clientHeight + 1;
          });
        const press = (key) => frame.press('.list :focus', key);
        try {
          await frame.focus(`:is(${ITEMS})`);
          assert((await focused()) === 0, 'the first header or card does not take the keyboard');
          // Down through the list (the window may list every area's sessions: at most 40 steps), and up again.
          const steps = Math.min(total - 1, 40);
          for (let i = 0; i < steps; i++) await press('ArrowDown');
          await waitFor('the arrow keys to reach the last step', async () => (await focused()) === steps, 5_000).catch(async (err) => {
            throw new Error(`${err.message} (${steps} of ${total} items; focus stopped at item ${await focused()})`);
          });
          assert((await list((l) => l.scrollTop)) > 0, 'ArrowDown past the bottom of the view does not scroll the list');
          assert(await focusedInView(), 'the card ArrowDown moved to is not scrolled into view');
          // The list scrolled, and nothing around it did: not the page, not VS Code's box around the webview (SA-69).
          assert((await frame.evaluate(() => document.scrollingElement.scrollTop)) === 0, 'ArrowDown scrolled the sidebar page itself, not just its list');
          let boxes = await scrolledWebviews(ctx.page);
          assert(!boxes.length, `ArrowDown left the workbench's box around a webview scrolled: ${JSON.stringify(boxes)}`);
          for (let i = 0; i < steps; i++) {
            await press('ArrowUp');
            // A card reached from below stops under its own group's sticky header, not behind it (SA-93).
            const hidden = await frame.evaluate(() => {
              const el = document.activeElement;
              const header = el.classList.contains('card') && el.closest('.group')?.querySelector('.group-header');
              return header ? Math.round(header.getBoundingClientRect().bottom - el.getBoundingClientRect().top) : 0;
            });
            assert(hidden <= 1, `ArrowUp left the focused card ${hidden}px under its group header (step ${i + 1})`);
          }
          await waitFor('the arrow keys to get back to the first step', async () => (await focused()) === 0, 5_000);
          assert(await focusedInView(), 'ArrowUp back to the top does not scroll the list back');
          boxes = await scrolledWebviews(ctx.page);
          assert(!boxes.length, `ArrowUp left the workbench's box around a webview scrolled: ${JSON.stringify(boxes)}`);
          // A group opened and closed again by a click leaves no hidden cards to step on: ArrowDown on its header goes on to
          // the next item, and ArrowUp comes back to it (SA-102). Checked here rather than in the walk above, which may not
          // reach the group when every area's sessions are listed.
          const wasClosed = await openGroup(frame, 'alpha-api');
          await closeGroup(frame, 'alpha-api');
          try {
            const header = group(frame, 'alpha-api').locator('.group-header');
            await header.focus();
            const at = await focused();
            const last = (await frame.$$eval(ITEMS, (els) => els.length)) - 1;
            if (at < last) {
              await press('ArrowDown');
              await waitFor('ArrowDown on a closed group to move past it', async () => (await focused()) === at + 1, 5_000).catch(async (err) => {
                throw new Error(`${err.message} (focus is on item ${await focused()}, the group's header is ${at})`);
              });
              await press('ArrowUp');
              await waitFor('ArrowUp to come back to the closed group', async () => (await focused()) === at, 5_000);
            }
          } finally {
            if (!wasClosed) await openGroup(frame, 'alpha-api').catch(() => undefined);
          }
        } finally {
          await frame.evaluate(() => document.activeElement?.blur()).catch(() => undefined);
          await list((l) => (l.scrollTop = 0)).catch(() => undefined);
        }
      },
    },
    {
      // In a window 480 px high with the Agent Vault view open below, the list is little taller than a project's header
      // (SA-595). The header then scrolls away with its cards; with room for both it sticks to the top as before.
      name: 'sidebar-short-window-cards',
      prompt: `${TAB_PREFIX} in a short window`,
      async run(ctx) {
        const frame = await sidebar(ctx);
        const list = (fn, arg) => frame.$eval('#list', fn, arg);
        const height = () => list((l) => l.clientHeight);
        /** Scrolls the middle of the project's cards to the list's top, and says how far its header is above that. */
        const headerAbove = () =>
          list((l) => {
            const g = [...l.querySelectorAll('.group:not(.collapsed)')].sort((a, b) => b.offsetHeight - a.offsetHeight)[0];
            const top = l.getBoundingClientRect().top;
            l.scrollTop += g.getBoundingClientRect().top - top + g.offsetHeight / 2;
            return Math.round(top - g.querySelector('.group-header').getBoundingClientRect().top);
          });
        const setSize = (to) =>
          ctx.app.evaluate(({ BrowserWindow }, to) => {
            const win = BrowserWindow.getAllWindows()[0];
            const was = { maximized: win.isMaximized(), size: win.getContentSize() };
            if (was.maximized) win.unmaximize();
            win.setContentSize(...to.size);
            if (to.maximized) win.maximize();
            return was;
          }, to);
        const setVault = async (open) => {
          if ((await vaultExpanded(ctx)) === open) return;
          await vaultHeader(ctx).click();
          await waitFor(`the Agent Vault view to ${open ? 'expand' : 'collapse'}`, async () => (await vaultExpanded(ctx)) === open, 5_000);
        };

        const wasOpen = await vaultExpanded(ctx);
        const tall = await height();
        assert((await headerAbove()) <= 0, `in a list ${tall}px high the project's header does not stick to the top`);
        const was = await setSize({ size: [1200, 480] });
        try {
          await setVault(false);
          await waitFor('the list to get shorter', async () => (await height()) < tall, 10_000);
          const alone = await height();
          assert((await headerAbove()) <= 0, `with the Agent Vault view collapsed, in a list ${alone}px high, the project's header does not stick`);

          await setVault(true);
          await waitFor('the list to be too short for a header and a card', async () => (await height()) < 60, 10_000).catch(async (err) => {
            throw new Error(`${err.message} (it is ${await height()}px high)`);
          });

          // By keyboard, down past a few cards and up again: the focused card starts inside the list and nothing covers it.
          await list((l) => (l.scrollTop = 0));
          // Focused without scrolling, as the sidebar's own keys focus. In a full run a second row of source chips leaves
          // the list 19 px, so the 40 px header reaches past the view's end, and Playwright's focus() then scrolls VS
          // Code's box around the webview (by 0.67 px), which the check at the end would blame on the keys (SA-625).
          await list((l) => l.querySelector('.group:not(.collapsed) .group-header').focus({ preventScroll: true }));
          for (const key of [...Array(6).fill('ArrowDown'), ...Array(5).fill('ArrowUp')]) {
            await frame.press('.list :focus', key);
            const at = await list((l) => {
              const el = document.activeElement;
              const v = l.getBoundingClientRect();
              const r = el.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + 30, Math.max(r.top, v.top) + 4);
              return { card: el.classList.contains('card'), top: Math.round(r.top - v.top), clear: el.contains(hit), over: hit?.className };
            });
            assert(at.card && at.clear && at.top >= -1, `${key} left the focused card under something or above the list: ${JSON.stringify(at)}`);
          }

          // By mouse: with the card scrolled to the list's top, the whole list is the card, and a click opens its session.
          const box = await list((l, sel) => {
            const card = l.querySelector(sel);
            const v = l.getBoundingClientRect();
            l.scrollTop += card.getBoundingClientRect().top - v.top;
            const r = card.getBoundingClientRect();
            const until = Math.min(r.bottom, v.top + l.clientHeight);
            let px = 0;
            for (let y = Math.ceil(v.top); y < until; y++) if (card.contains(document.elementFromPoint(r.left + 30, y))) px++;
            return { px, room: Math.floor(until - v.top), list: l.clientHeight, card: Math.round(r.height), y: r.top + 12 };
          }, cardSel(ctx.id));
          assert(box.px >= box.room - 1, `only ${box.px}px of the card show in a list ${box.list}px high`);
          const el = await (await frame.frameElement()).boundingBox();
          await ctx.page.mouse.click(el.x + 60, el.y + box.y);
          await expectTabs(ctx.page, [ctx.title], 'a click on the card in the short list');
          const boxes = await scrolledWebviews(ctx.page);
          assert(!boxes.length, `a box around a webview was left scrolled: ${JSON.stringify(boxes)}`);
        } catch (err) {
          // Reported here, while the window is still short: the cleanup puts its size and the vault view back.
          await ctx.failed?.(err);
          throw err;
        } finally {
          await closeMyTabs(ctx.page).catch(() => undefined);
          await setVault(wasOpen).catch(() => undefined);
          await setSize(was);
          // The view grows back over several frames. The next scenario to centre a card in a list still growing got it cut
          // off at the view's end, and its click scrolled VS Code's box around the webview (SA-625).
          await waitFor('the list to get its height back', async () => Math.abs((await height()) - tall) <= 1, 10_000).catch(() => undefined);
          await list((l) => (l.scrollTop = 0)).catch(() => undefined);
        }
      },
    },
    {
      name: 'sidebar-click-opens-preview-tab',
      prompt: 'E2E sidebar preview',
      async run(ctx) {
        const side = await sidebar(ctx);
        const [alpha, bravo] = [cardOf(ctx, 'alpha'), cardOf(ctx, 'bravo')];
        try {
          await side.click(cardSel(alpha.id));
          await expectTabs(ctx.page, [alpha.title], 'a click');
          // It is the shared preview tab: it offers Keep open, and the next click replaces it.
          await frameWith(ctx.page, `body[data-session*="${alpha.id}"] [data-cmd="keepOpen"]`, 'Keep open in the first transcript');
          await side.click(cardSel(bravo.id));
          await expectTabs(ctx.page, [bravo.title], 'a second click');
          await transcript(bravo);
        } finally {
          await closeMyTabs(ctx.page);
        }
      },
    },
    {
      name: 'sidebar-double-click-keeps-tab',
      prompt: 'E2E sidebar double-click',
      async run(ctx) {
        const side = await sidebar(ctx);
        const [alpha, bravo, charlie] = [cardOf(ctx, 'alpha'), cardOf(ctx, 'bravo'), cardOf(ctx, 'charlie')];
        try {
          await side.dblclick(cardSel(alpha.id));
          await expectTabs(ctx.page, [alpha.title], 'a double-click');
          // Its own tab: the next click opens a preview beside it, and the one after replaces that preview only.
          await side.click(cardSel(bravo.id));
          await expectTabs(ctx.page, [alpha.title, bravo.title], 'a click after a double-click');
          await side.click(cardSel(charlie.id));
          await expectTabs(ctx.page, [alpha.title, charlie.title], 'a second click after a double-click');
        } finally {
          await closeMyTabs(ctx.page);
        }
      },
    },
    {
      name: 'sidebar-keep-open-button',
      prompt: 'E2E sidebar keep open',
      async run(ctx) {
        const side = await sidebar(ctx);
        const [alpha, bravo, charlie] = [cardOf(ctx, 'alpha'), cardOf(ctx, 'bravo'), cardOf(ctx, 'charlie')];
        try {
          await side.click(cardSel(alpha.id));
          const frame = await frameWith(ctx.page, `body[data-session*="${alpha.id}"] [data-cmd="keepOpen"]`, 'Keep open in the first transcript');
          await frame.click('[data-cmd="keepOpen"]');
          // Kept: the preview tab is free again, so the next click opens another tab.
          await side.click(cardSel(bravo.id));
          await expectTabs(ctx.page, [alpha.title, bravo.title], 'a click after Keep open');
          await side.click(cardSel(charlie.id));
          await expectTabs(ctx.page, [alpha.title, charlie.title], 'a second click after Keep open');
        } finally {
          await closeMyTabs(ctx.page);
        }
      },
    },
    {
      name: 'sidebar-keep-warm-right-click',
      prompt: KEEP_WARM_CLICK_PROMPT,
      log: warmLog(KEEP_WARM_CLICK_PROMPT),
      async run(ctx) {
        const { page } = ctx;
        const frame = await sidebar(ctx);
        try {
          // A warm card offers keep-warm, and no Stop yet; a cold one (three days old) offers neither.
          let labels = await cardMenu(page, frame, ctx.id);
          assert(labels.includes('Keep Prompt Cache Warm…') && !labels.includes('Stop Keeping Warm'), `the warm card's menu: ${JSON.stringify(labels)}`);
          labels = await cardMenu(page, frame, ORDERS);
          assert(!labels.includes('Keep Prompt Cache Warm…') && !labels.includes('Stop Keeping Warm'), `the cold card's menu: ${JSON.stringify(labels)}`);
          assert(/^\d+m$/.test((await cacheTag(frame, ctx.id)).text), `the cache tag before: ${JSON.stringify(await cacheTag(frame, ctx.id))}`);
          assert((await keptWarmBar(page)) === '', 'the status bar shows keep-warm before anything is kept warm');

          // Keep Prompt Cache Warm…: the same menu as the transcript's, with the default (1 hour) selected; Enter starts it.
          await cardMenuPick(page, frame, ctx.id, 'Keep Prompt Cache Warm…');
          await atPicker(page, KEEP_WARM_TITLE);
          const rows = await pickerRows(page);
          const focused = rows.find((r) => r.focused);
          assert(focused?.label === 'Keep warm for 1 hour' && / · default$/.test(focused.description), `the menu's selected row: ${JSON.stringify(rows)}`);
          await page.keyboard.press('Enter');
          await waitFor('the picker to close', async () => !(await quickInput(page).isVisible()), 10_000);

          // Kept warm: the card's tag and the status bar say so, and the menu offers Stop.
          await waitFor('the card to show it is kept warm', async () => (await cacheTag(frame, ctx.id)).kept);
          assert(/^kept warm · \d+m$/.test((await cacheTag(frame, ctx.id)).text), `the kept-warm tag: ${(await cacheTag(frame, ctx.id)).text}`);
          await waitFor('the status bar to count it', async () => (await keptWarmBar(page)) === '1 kept warm, $0.00');
          labels = await cardMenu(page, frame, ctx.id);
          assert(labels.includes('Keep Prompt Cache Warm…') && labels.includes('Stop Keeping Warm'), `the kept-warm card's menu: ${JSON.stringify(labels)}`);

          // Stop Keeping Warm: the countdown is back, and the status bar item goes.
          await cardMenuPick(page, frame, ctx.id, 'Stop Keeping Warm');
          await waitFor('the card to stop showing it kept warm', async () => !(await cacheTag(frame, ctx.id)).kept);
          assert(/^\d+m$/.test((await cacheTag(frame, ctx.id)).text), `the cache tag after Stop: ${(await cacheTag(frame, ctx.id)).text}`);
          await waitFor('the status bar item to go', async () => (await keptWarmBar(page)) === '');
          labels = await cardMenu(page, frame, ctx.id);
          assert(!labels.includes('Stop Keeping Warm'), `the menu after Stop: ${JSON.stringify(labels)}`);
          assertNoPing(ctx, [ctx.id]);
        } finally {
          if (await quickInput(page).isVisible()) await page.keyboard.press('Escape');
        }
      },
    },
    {
      name: 'sidebar-menu-keyboard',
      prompt: MENU_KEYBOARD_PROMPT,
      log: warmLog(MENU_KEYBOARD_PROMPT),
      async run(ctx) {
        const { page } = ctx;
        const frame = await sidebar(ctx);
        const box = quickInput(page);
        const closed = (what) => waitFor(`${what} to close`, async () => !(await box.isVisible()), 10_000);
        /** Escape, no sooner than a person would press it: SA-538 (see asAPersonWould). */
        const escape = async (what) => {
          await asAPersonWould();
          await page.keyboard.press('Escape');
          await closed(what);
        };
        const renameBox = async () => {
          await waitFor('the Rename Session box', async () => (await box.isVisible()) && (await box.locator('.quick-input-title').first().innerText()).includes('Rename Session'), 10_000);
          await asAPersonWould();
        };
        const rename = async (byKey) => {
          await pickInCardMenu(ctx, frame, 'Rename Session…', byKey);
          await renameBox();
        };
        const renameTo = async (name) => {
          await box.locator('.quick-input-box input').fill(name);
          await page.keyboard.press('Enter');
          await closed('the Rename Session box');
          await waitFor('the card to show the new name', async () => (await frame.textContent(`${cardSel(ctx.id)} .title`)).includes(name), 10_000);
        };
        const inEditor = async (what) => {
          await waitFor(`the editor to have the keyboard ${what}`, () => editorHasFocus(ctx), 5_000);
          await sleep(1_200);
          assert(await editorHasFocus(ctx), `the Sessions view took the keyboard from the editor ${what}: ${JSON.stringify(await focusState(ctx, Date.now()))}`);
        };
        await openTextEditor(ctx);
        try {
          // Rename, given up: from a right-click, and from Shift+F10 on the card.
          await rename();
          await escape('the Rename Session box');
          await cardKeyboard(ctx, frame, 'after a rename given up');
          await rename(true);
          await escape('the Rename Session box');
          await cardKeyboard(ctx, frame, 'after a rename given up from Shift+F10');
          // Saved. Then with a search on, whose results draw the list again a second or two after the new name.
          await rename();
          await renameTo(`${MENU_KEYBOARD_PROMPT} renamed`);
          await cardKeyboard(ctx, frame, 'after a rename');
          await frame.fill('#q', 'menu keyboard');
          await waitFor('the search to find the card', async () => /^\d+ of \d+ sessions$/.test((await frame.textContent('#summary')).trim()) && (await frame.$(cardSel(ctx.id))), 10_000);
          await rename();
          await renameTo(`${MENU_KEYBOARD_PROMPT} renamed in a search`);
          await cardKeyboard(ctx, frame, 'after a rename with a search on', 4_000);
          await frame.fill('#q', '');

          // The user goes elsewhere while the box is open: the keyboard stays there.
          await rename();
          await clickEditor(ctx);
          await closed('the Rename Session box');
          await inEditor('after a click there closed the box');
          await rename();
          await openCommandPalette(page);
          await sleep(1_200);
          assert((await box.isVisible()) && (await box.locator('.quick-input-box input').inputValue()).startsWith('>'), 'the Command Palette did not stay open over the Rename Session box');
          await page.keyboard.press('Escape');
          await closed('the Command Palette');
          await sleep(1_200);
          assert(!(await frame.evaluate(() => document.hasFocus())), "the Command Palette's own Escape gave the Sessions view the keyboard");

          // Keep Prompt Cache Warm…, given up and started.
          await pickInCardMenu(ctx, frame, 'Keep Prompt Cache Warm…');
          await atPicker(page, KEEP_WARM_TITLE);
          await escape('the keep-warm menu');
          await cardKeyboard(ctx, frame, 'after the keep-warm menu given up');
          await pickInCardMenu(ctx, frame, 'Keep Prompt Cache Warm…');
          await atPicker(page, KEEP_WARM_TITLE);
          await asAPersonWould();
          await page.keyboard.press('Enter');
          await waitFor('the card to show it is kept warm', async () => (await cacheTag(frame, ctx.id)).kept);
          await cardKeyboard(ctx, frame, 'after keep-warm started');
          // Nothing opens, so only VS Code gives the keyboard back. Now and then it does not (3 of 48 tries, SA-538), which is
          // no fault of the page's; when it does, the card has it.
          await pickInCardMenu(ctx, frame, 'Stop Keeping Warm');
          await waitFor('the card to stop showing it kept warm', async () => !(await cacheTag(frame, ctx.id)).kept);
          await sleep(1_200);
          const on = await frame.evaluate(() => (document.hasFocus() ? (document.activeElement?.closest('.card')?.dataset.id ?? document.activeElement?.tagName) : 'not in the view'));
          assert(on === 'not in the view' || on.endsWith(`:${ctx.id}`), `after Stop Keeping Warm the keyboard is in the page, on ${on}`);

          // Continue in New Session with Tool or Model…, given up at its second step.
          await pickInCardMenu(ctx, frame, 'Continue in New Session with Tool or Model…');
          await atPicker(page, 'Continue in New Session: tool');
          await asAPersonWould();
          await pick(page, 'Continue in New Session: tool', 'Claude Code CLI');
          await atPicker(page, 'Continue in New Session (1/3): model');
          await escape('the model step');
          await cardKeyboard(ctx, frame, 'after the model step given up');
          assertNoPing(ctx, [ctx.id]);
        } finally {
          if (await box.isVisible()) await page.keyboard.press('Escape');
          await clearSearch(frame);
        }
      },
    },
    {
      name: 'sidebar-keep-warm-palette-and-status-bar',
      prompt: KEEP_WARM_PALETTE_PROMPT,
      log: warmLog(KEEP_WARM_PALETTE_PROMPT),
      async run(ctx) {
        const { page } = ctx;
        const frame = await sidebar(ctx);
        const PICK_SESSION = "Keep Session's Prompt Cache Warm";
        try {
          // Keep Session's Prompt Cache Warm…: the warm Claude Code sessions only, each with its cache's time left.
          await palette(page, `SessionsAI: ${PICK_SESSION}…`);
          await atPicker(page, PICK_SESSION);
          const sessions = await pickerRows(page);
          const own = sessions.find((r) => r.label === ctx.title);
          assert(own && /^cache \d+m left · /.test(own.description), `the session picker: ${JSON.stringify(sessions)}`);
          assert(sessions.some((r) => r.label === TITLES[WARM2]), `the second warm session is not offered: ${JSON.stringify(sessions)}`);
          assert(!sessions.some((r) => r.label === TITLES[ORDERS] || r.label === TITLES[COPILOT]), `a cold or Copilot session is offered: ${JSON.stringify(sessions)}`);
          await pick(page, PICK_SESSION, ctx.title);
          await pick(page, KEEP_WARM_TITLE, 'Keep warm for 30 min');
          await waitFor('the status bar to count one', async () => (await keptWarmBar(page)) === '1 kept warm, $0.00');
          await palette(page, `SessionsAI: ${PICK_SESSION}…`);
          await pick(page, PICK_SESSION, TITLES[WARM2]);
          await pick(page, KEEP_WARM_TITLE, 'Keep warm until I stop');
          await waitFor('the status bar to count two', async () => (await keptWarmBar(page)) === '2 kept warm, $0.00');

          // The status bar's click: each session with its end and spend, and Stop all. Picking one stops it.
          await page.locator('.statusbar-item', { hasText: 'kept warm' }).first().click();
          await atPicker(page, KEPT_WARM_TITLE);
          const kept = await pickerRows(page);
          assert(
            JSON.stringify(kept.map((r) => r.label)) === JSON.stringify([ctx.title, TITLES[WARM2], 'Stop all']),
            `the kept-warm list: ${JSON.stringify(kept)}`,
          );
          assert(/^until \d.* · \$0\.00 of \$1\.00 this run$/.test(kept[0].description), `the 30-minute run: ${kept[0].description}`);
          assert(kept[1].description === 'until you stop · $0.00 of $1.00 this run', `the until-stopped run: ${kept[1].description}`);
          assert(kept[2].description === '2 kept warm, $0.00', `Stop all: ${kept[2].description}`);
          await pick(page, KEPT_WARM_TITLE, ctx.title);
          await waitFor('the status bar to count one again', async () => (await keptWarmBar(page)) === '1 kept warm, $0.00');
          assert(!(await cacheTag(frame, ctx.id)).kept, 'the stopped session still shows kept warm');

          // Stop Keeping Sessions Warm from the palette: the same list; Stop all ends the rest.
          await palette(page, `SessionsAI: ${PICK_SESSION}…`);
          await pick(page, PICK_SESSION, ctx.title);
          await pick(page, KEEP_WARM_TITLE, 'Keep warm for 1 hour');
          await waitFor('the status bar to count two again', async () => (await keptWarmBar(page)) === '2 kept warm, $0.00');
          await palette(page, 'SessionsAI: Stop Keeping Sessions Warm');
          await pick(page, KEPT_WARM_TITLE, 'Stop all');
          await waitFor('the status bar item to go', async () => (await keptWarmBar(page)) === '');
          assert(!(await cacheTag(frame, ctx.id)).kept, 'Stop all left the session kept warm');
          assertNoPing(ctx, [ctx.id, WARM2]);
        } finally {
          if (await quickInput(page).isVisible()) await page.keyboard.press('Escape');
          // Whatever a failure left running is stopped, so no later scenario sees the status bar item.
          if (await keptWarmBar(page)) {
            await page.locator('.statusbar-item', { hasText: 'kept warm' }).first().click().catch(() => undefined);
            await pick(page, KEPT_WARM_TITLE, 'Stop all').catch(() => undefined);
          }
        }
      },
    },
    // ---- tooltips (SA-289): media/tooltip.js, not Chromium's own ----
    {
      name: 'sidebar-tooltip-hover-stays',
      prompt: 'E2E sidebar tooltip hover',
      async run(ctx) {
        const frame = await sidebar(ctx);
        const card = cardSel(ctx.id);
        await centreCard(frame, card);
        // The card's prompt count: a tag in the middle of the list, with cards below it.
        await checkTooltipHover(ctx, frame, frame.locator(`${card} .meta .tag[data-tip$="prompt"], ${card} .meta .tag[data-tip$="prompts"]`).first(), frame.locator(`${card} .title`));
      },
    },
    {
      name: 'sidebar-tooltip-keyboard-focus',
      prompt: 'E2E sidebar tooltip keyboard',
      async run(ctx) {
        const frame = await sidebar(ctx);
        // From the search box, Tab goes to the toolbar's buttons beside it.
        await checkTooltipFocus(ctx, frame, frame.locator('#q'), ['Tab']);
      },
    },
    {
      name: 'sidebar-tooltip-a11y-unchanged',
      prompt: 'E2E sidebar tooltip accessibility',
      async run(ctx) {
        // Every title the list wrote: the same names and descriptions in Chromium's accessibility tree as before.
        await checkTooltipAccessibility(ctx, await sidebar(ctx), 'the sidebar');
      },
    },
    {
      name: 'sidebar-copy-and-reveal-log',
      prompt: 'E2E sidebar copy and reveal the log',
      async run(ctx) {
        const { page } = ctx;
        const frame = await sidebar(ctx);
        const labels = await cardMenu(page, frame, ctx.id);
        const at = labels.indexOf('Copy Session ID');
        assert(
          at >= 0 && JSON.stringify(labels.slice(at, at + 4)) === JSON.stringify(['Copy Session ID', 'Copy Resume Command', 'Copy Log Path', 'Reveal Log in File Explorer']),
          `the card's menu: ${labels.join(' | ')}`,
        );
        const resume = await copied(ctx, () => cardMenuPick(page, frame, ctx.id, 'Copy Resume Command'), 'the resume command');
        assert(resume.startsWith(`cd "${ctx.s.work}" && `) && resume.endsWith(`--resume ${ctx.id}`), `copied ${JSON.stringify(resume)}`);
        const log = logPath(ctx.s, ctx.id);
        const file = await copied(ctx, () => cardMenuPick(page, frame, ctx.id, 'Copy Log Path'), 'the log path');
        assert(file === log, `copied ${JSON.stringify(file)}, not the log ${log}`);
        const before = events(ctx.s).length;
        await cardMenuPick(page, frame, ctx.id, 'Reveal Log in File Explorer');
        const shown = await waitFor('Reveal Log to show the log', () => events(ctx.s).slice(before).find((e) => e.event === 'reveal-log'), 10_000);
        assert(shown.file === log, `revealed ${shown.file}, not ${log}`);
        assert(events(ctx.s).slice(before).filter((e) => e.event === 'reveal-log').length === 1, 'Reveal Log ran more than once');
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'terminal-resume' || e.event === 'start'), 'something was started for the session');
      },
    },
];

export default {
  name: 'sidebar',
  seed,
  // Four plain sessions to open in tabs. Their titles share TAB_PREFIX, which is how the scenarios tell their tabs
  // from every other.
  // And sixteen more, so the list is longer than the view and the arrow keys have to scroll it.
  sessions: [
    ...['alpha', 'bravo', 'charlie', 'delta'].map((w) => ({ key: w, prompt: `${TAB_PREFIX} ${w}` })),
    ...Array.from({ length: 16 }, (_, i) => ({ key: `long${i + 1}`, prompt: `E2E sidebar long list ${i + 1}` })),
  ],
  scenarios: scenarios.map(wrap),
};

