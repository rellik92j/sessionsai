// The vault area: the Agent Vault view (SA-434) in SessionsAI's activity bar container, and the item panel it opens
// (SA-435). The ready set, the status groups, the filters, a live update from a file written during the test, the
// no-vault states; then a row and the palette opening an item's panel, its fields, the pinned HANDOFF, its related
// items, its links (recorded, never run), and a live update. See docs/dev/e2e.md for how to add a scenario.
//
// `seed` builds a throwaway vault in the sandbox (`vault-view`) before VS Code starts, with the bundled core
// (vendor/vault/host.cjs) in the runner's Node, so the files are core's own format and nothing is hand-written. Its
// items are synthetic. The folder setting is never set for the whole run: each scenario sets it with `withSetting`
// and it is removed afterwards, so the chat and resume areas' vault scenarios are unaffected. Scenarios find rows by
// key, never by total counts.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { assert, chatHere, chatPicker, click, clickCardAction, clickMenuItem, events, focusState, frameWith, modal, openChatPicker, openCommandPalette, openTranscript, pickChatOption, projectDirName, resetWorkbench, ROOT, sendChecked, sidebar, sidebarMenu, strayKey, toastsSince, tooltipState, transcript, waitFor, waitForKeyboard } from '../harness.mjs';
import { assertVaultEntry, messageFile, withCmdShim, withSetting } from './resume.mjs';
import { cardKeyboard, openTextEditor } from './sidebar.mjs';

const require = createRequire(import.meta.url);
const HOST = path.join(ROOT, 'vendor', 'vault', 'host.cjs');
const { makeBigVault } = require(path.join(ROOT, 'test', 'helpers', 'bigVault.js'));
const { addCommits, turnOnHistory } = require(path.join(ROOT, 'test', 'helpers', 'vaultHistory.js'));

/** The seeded vault's folder; not `agent-vault`, which the resume area's `withAgentVault` deletes. */
const vaultDir = (s) => path.join(s.dir, 'vault-view');
const PAGE = 'main[aria-label="Agent vault items"]';
const FOLDER = 'agentVault.folder';

/**
 * DEMO, with an item in every status: 1 done; 2 todo after 1 (ready); 3 todo waiting on 4; 4 in progress, high,
 * assigned; 5 todo, highest, a bug (ready); 6 disregard; 7 blocked; 8 in review; 9 an umbrella; 10 todo but assigned;
 * 11 waiting on 12, which is deleted (a key that names nothing). OTHER: 1, a story (ready). ARC: archived, 1 done.
 */
async function seed(s) {
  const { VaultService } = require(HOST);
  const dir = vaultDir(s);
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(dir);
    // No watcher while seeding: every write below goes through the service's queue, but a reload fired by an earlier
    // write has nothing to tell the seed, and leaving it off keeps the seed from racing one (SA-458).
    // `snapshot()` waits for any reload already started.
    await svc.stopWatching();
    await svc.snapshot();
    await svc.createProject({ key: 'DEMO', name: 'Demo work' });
    await svc.createProject({ key: 'OTHER', name: 'Other work' });
    await svc.createProject({ key: 'ARC', name: 'Archived work' });
    const make = (summary, more = {}) => svc.createItem({ project: 'DEMO', summary, ...more });
    await make('E2E vault finished thing', { status: 'done' });
    await make('E2E vault follows the finished thing', { dependsOn: ['DEMO-1'], labels: ['parsers'] });
    await make('E2E vault waits on open work');
    await make('E2E vault open work', { status: 'in_progress', priority: 'high', assignee: 'ext-worker@e2e-branch' });
    await svc.updateItem('DEMO-3', { dependsOn: ['DEMO-4'] });
    await make('E2E vault urgent ready bug', { priority: 'highest', type: 'bug' });
    await make('E2E vault dropped thing', { status: 'disregard' });
    await make('E2E vault stuck thing', { status: 'blocked' });
    await make('E2E vault thing to review', { status: 'in_review', assignee: 'reviewer' });
    await make('E2E vault gathers others', { labels: ['umbrella'] });
    await make('E2E vault taken todo', { assignee: 'ext-worker@other-branch' });
    await make('E2E vault waits on a gone thing');
    await make('E2E vault gone thing');
    await svc.updateItem('DEMO-11', { dependsOn: ['DEMO-12'] });
    await svc.deleteItem('DEMO-12', false);
    await svc.createItem({ project: 'OTHER', summary: 'E2E vault other project thing', type: 'story' });
    await svc.createItem({ project: 'ARC', summary: 'E2E vault archived thing', status: 'done' });
    await svc.hideProject('ARC');
    await seedItemPanel(s, svc);
    await seedSessionLinks(svc);
  } finally {
    await svc.stopWatching();
  }
  writeFileSync(path.join(dir, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
  await checkSeed(s);
}

/** Reads DEMO-4 back from disk with a fresh service and fails the seed when a write was lost (SA-458). */
async function checkSeed(s) {
  const four = await withOutsideWriter(s, async (svc) => svc.read((v) => v.getItem('DEMO-4')));
  const authors = four.comments.map((c) => c.author);
  const want = ['ext-worker@e2e-older', 'reviewer', 'ext-worker@e2e-branch', 'orchestrator'];
  if (JSON.stringify(authors) !== JSON.stringify(want)) throw new Error(`the seed lost a comment on DEMO-4: ${JSON.stringify(authors)}`);
  if (four.links.length !== Object.keys(LINK).length) throw new Error(`the seed lost a link on DEMO-4: ${four.links.length} of ${Object.keys(LINK).length}`);
}

/** The synthetic files and folder DEMO-4's links name, outside the vault. */
const linkDir = (s) => path.join(s.dir, 'vault-view-files');

/**
 * What the item panel scenarios read (SA-435), with no item's status, readiness or group changed: DEMO-4 gets a
 * markdown description, fields, a met dependency on DEMO-1, comments with two HANDOFFs, and one link of each kind; its
 * child DEMO-14 is a todo already taken, so it is never ready; DEMO-8 links to DEMO-4.
 */
async function seedItemPanel(s, svc) {
  const files = linkDir(s);
  mkdirSync(files, { recursive: true });
  writeFileSync(path.join(files, 'notes.md'), '# Synthetic notes for the end-to-end tests\n');
  writeFileSync(path.join(files, 'evil.exe'), 'synthetic, never run');
  await svc.updateItem('DEMO-4', {
    description: [
      '## What this is',
      '',
      '- a synthetic list item',
      '- another one',
      '',
      '```js',
      'const synthetic = true;',
      '```',
      '',
      'See [the example page](https://example.com/e2e-description) and ![a synthetic shot](https://example.com/e2e-shot.png).',
    ].join('\n'),
    labels: ['e2e-label'],
    category: 'ui',
    reporter: 'user',
    dueDate: '2027-01-15',
    dependsOn: ['DEMO-1'],
  });
  // Signed through VaultService.addComment's author (todo-vault 0.12.0), so each goes through the service's queue.
  const comment = (body, author) => svc.addComment('DEMO-4', body, author);
  await comment('HANDOFF\nState: first synthetic handoff', 'ext-worker@e2e-older');
  await comment('A plain synthetic comment', 'reviewer');
  await comment('HANDOFF\nState: second synthetic handoff\nNext step: none', 'ext-worker@e2e-branch');
  await comment('A comment after the handoff', 'orchestrator');
  const links = [
    { type: 'url', target: 'https://example.com/e2e-link', label: 'PR #1' },
    { type: 'url', target: 'command:workbench.action.quit' },
    { type: 'file', target: path.join(files, 'notes.md') },
    { type: 'file', target: path.join(files, 'evil.exe') },
    { type: 'file', target: `${path.join(files, 'evil.exe')}::$DATA` },
    { type: 'folder', target: files },
    { type: 'item', target: 'DEMO-7' },
    // Core refuses a link to a key that names nothing, so this one names DEMO-13, deleted below.
    { type: 'item', target: 'DEMO-13' },
    { type: 'note', target: 'A synthetic note' },
    { type: 'outlook', target: 'AAMkAGSyntheticId=' },
  ];
  const gone = (await svc.createItem({ project: 'DEMO', summary: 'E2E vault linked then deleted' })).key;
  if (gone !== 'DEMO-13') throw new Error(`the seed expected DEMO-13, not ${gone}`);
  for (const l of links) await svc.addLink('DEMO-4', l);
  await svc.deleteItem(gone, false);
  await svc.createItem({ project: 'DEMO', type: 'subtask', parent: 'DEMO-4', summary: 'E2E vault child of open work', assignee: 'e2e-sub-owner' });
  await svc.addLink('DEMO-8', { type: 'item', target: 'DEMO-4' });
}

/** DEMO-4's links, by index, as the seed adds them. */
const LINK = { url: 0, command: 1, notes: 2, exe: 3, stream: 4, folder: 5, item: 6, missing: 7, note: 8, outlook: 9 };

/** Runs `fn(svc)` with a second VaultService on the seeded vault (or `dir`), as an agent writing it from outside VS Code. */
async function withOutsideWriter(s, fn, dir = vaultDir(s)) {
  const { VaultService } = require(HOST);
  const svc = new VaultService({ log: () => undefined });
  await svc.open(dir);
  try {
    return await fn(svc);
  } finally {
    await svc.stopWatching();
  }
}

/** Core's own ready set for the seeded vault, in its work order. */
const coreReady = (s) => withOutsideWriter(s, async (svc) => svc.listItems({ ready: true, sort: 'work', limit: 500 }).items.map((i) => i.key));

/** Shows the Agent Vault view (SessionsAI: Focus on Agent Vault View) and returns its webview frame. */
export async function vaultView(ctx) {
  for (const f of ctx.page.frames()) {
    if (!f.isDetached() && (await f.$(PAGE).catch(() => null)) && (await f.evaluate(() => document.visibilityState === 'visible').catch(() => false))) return f;
  }
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type('Focus on Agent Vault View');
  const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Focus on Agent Vault View' }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  return frameWith(ctx.page, PAGE, 'the Agent Vault view');
}

/** Runs `fn(frame)` with the view on the seeded vault, or the one in `dir`, once it shows its rows (`key`'s among them). */
function withVault(ctx, fn, dir = vaultDir(ctx.s), key = 'DEMO-4') {
  return withSetting(ctx, FOLDER, dir, async () => {
    const frame = await vaultView(ctx);
    await waitFor('the view to show the vault\'s rows', () => frame.$(`.row[data-key="${key}"]`).catch(() => null), 20_000);
    return fn(frame);
  });
}

// ---------- a vault long enough to scroll ----------

/** A scroll position that leaves the first rows out of view. */
const AWAY = 500;

/**
 * Runs `fn(write)` with the folder setting on a throwaway vault whose list is longer than any window here: SA-1 to
 * SA-80 (or `count` of them), all to do, and TWO-1, so the project chips show. `write(fn)` runs `fn(svc)` on it from
 * outside VS Code, and `fn` gets the vault's folder too.
 */
async function withLongVault(ctx, fn, count = 80) {
  const dir = await makeBigVault(Array.from({ length: count }, (_, i) => ({ summary: `Synthetic item ${i + 1}`, status: 'todo' })), ctx.s.dir);
  const write = (change) => withOutsideWriter(ctx.s, change, dir);
  try {
    await write(async (svc) => {
      await svc.createProject({ key: 'TWO', name: 'Second' });
      await svc.createItem({ project: 'TWO', summary: 'Synthetic other item' });
    });
    const since = Date.now();
    // For the first report of a failure, here or in a helper inside `fn` that cleans up first (withTallVaultView). Only the
    // items written since the scenario began, by it or by the extension: the vault has 81.
    ctx.failedMore = itemReport(ctx, since, () => write((svc) => svc.listItems({ limit: 500 }).items.filter((i) => Date.parse(i.updated) >= since)));
    return await withSetting(ctx, FOLDER, dir, () =>
      fn(write, dir).catch(async (err) => {
        await ctx.failed(err, ctx.failedMore);
        throw err;
      }),
    );
  } finally {
    await removeOtherVault(dir);
  }
}

/** Scrolls the page's list to `top`, and fails when the list is too short to go there with room left. */
async function scrollListTo(frame, top) {
  const at = await frame.evaluate((y) => {
    const list = document.querySelector('main#list');
    list.scrollTop = y;
    return { scrollTop: list.scrollTop, max: list.scrollHeight - list.clientHeight };
  }, top);
  assert(Math.abs(at.scrollTop - top) <= 1 && at.max >= top + 100, `the list cannot scroll to ${top} with room left: ${JSON.stringify(at)}`);
}

/** What has the focus in the page, how far its list is scrolled, and whether the focused row is out of view (`off`). */
const listPlace = (frame) =>
  frame.evaluate(() => {
    const el = document.activeElement;
    const list = document.querySelector('main#list');
    const view = list.getBoundingClientRect();
    const r = el?.dataset?.key ? el.getBoundingClientRect() : null;
    return { key: el?.dataset?.key ?? null, chip: el?.dataset?.project ?? null, on: el?.tagName, scrollTop: list.scrollTop, off: !!r && (r.bottom <= view.top || r.top >= view.bottom) };
  });

/** Changes SA-2's summary from outside VS Code and waits for the page to show it. */
async function changeOnDisk(frame, write) {
  const summary = `Synthetic change ${Date.now()}`;
  await write((svc) => svc.updateItem('SA-2', { summary }));
  await waitFor('the change on disk to show', () => frame.$eval('main#list', (el, text) => el.textContent.includes(text), summary), 15_000);
}

/**
 * What has the keyboard in the view, or the element `sel`, and whether all of it shows: in the list, and not under its
 * group's heading. `on` is an item's key, `start SA-1` for its Start a Worker, a group for its heading, or an id.
 */
const viewPlace = (frame, sel = null) =>
  frame.evaluate((sel) => {
    const el = sel ? document.querySelector(sel) : document.activeElement;
    const list = document.querySelector('main#list');
    const view = list.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    const heading = el.closest('.group')?.querySelector('.group-header');
    const under = heading && heading !== el ? heading.getBoundingClientRect().bottom : view.top;
    const over = (y) => el.contains(document.elementFromPoint(r.left + r.width / 2, y));
    return {
      on: el.dataset.key ?? el.dataset.toggle ?? (el.dataset.start ? `start ${el.dataset.start}` : el.id),
      group: el.closest('.group')?.dataset.group,
      top: r.top,
      bottom: r.bottom,
      under,
      listBottom: view.bottom,
      clear: r.top >= under - 1 && r.bottom <= view.bottom + 1 && over(r.top + 2) && over((r.top + r.bottom) / 2) && over(r.bottom - 2),
      scrollTop: list.scrollTop,
      max: list.scrollHeight - list.clientHeight,
    };
  }, sel);

/** Presses `key` in the view and checks that it takes the keyboard to `on` (as in `viewPlace`), which shows whole. */
async function pressInView(ctx, frame, key, on) {
  await ctx.page.keyboard.press(key);
  await waitFor(`${key} to reach ${on}`, async () => (await viewPlace(frame)).on === on, 5_000).catch(async () => {
    throw new Error(`${key} did not reach ${on}: ${JSON.stringify(await viewPlace(frame))}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
  });
  const now = await viewPlace(frame);
  assert(now.clear, `${key} left ${on} at ${JSON.stringify(now)}`);
  return now;
}

/** With the keyboard on `row` and the list scrolled away from it, a change on disk moves neither. */
async function keepsScrollWhenFocusIsOffScreen(ctx, frame, write, row) {
  await frame.focus(row);
  await scrollListTo(frame, AWAY);
  const before = await listPlace(frame);
  assert(before.key && before.off, `the focused row is still on screen: ${JSON.stringify(before)}`);
  await changeOnDisk(frame, write);
  const after = await listPlace(frame);
  assert(after.key === before.key && Math.abs(after.scrollTop - before.scrollTop) <= 1, `the list was at ${JSON.stringify(before)} and is at ${JSON.stringify(after)}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
}

/**
 * With the keyboard on `el` (a group's heading or a parent's row) and the list scrolled to `top`, away from it, `key`
 * closes or opens it and brings it back on screen, still with the keyboard.
 */
async function comesBackWhenToggled(ctx, frame, el, key, top) {
  const where = () =>
    frame.$eval(el, (e) => {
      const list = document.querySelector('main#list');
      const view = list.getBoundingClientRect();
      const r = e.getBoundingClientRect();
      // The tab's column headings cover the top of its list.
      const from = view.top + (list.querySelector('.head')?.offsetHeight ?? 0);
      return { open: e.getAttribute('aria-expanded'), focused: e === document.activeElement, shown: r.top >= from - 1 && r.bottom <= view.bottom + 1, scrollTop: list.scrollTop };
    });
  await frame.focus(el);
  await scrollListTo(frame, top);
  const before = await where();
  assert(before.focused && !before.shown, `${el} is not both focused and out of view: ${JSON.stringify(before)}`);
  await ctx.page.keyboard.press(key);
  await waitFor(`${key} on ${el} to work`, async () => (await where()).open !== before.open, 5_000);
  const after = await where();
  assert(after.focused && after.shown, `after ${key}, ${el} went from ${JSON.stringify(before)} to ${JSON.stringify(after)}`);
}

/** With the keyboard on a project chip, a change on disk leaves it there. */
async function keepsFocusedChip(ctx, frame, write) {
  await frame.focus('[data-project="TWO"]');
  await changeOnDisk(frame, write);
  const after = await listPlace(frame);
  assert(after.chip === 'TWO', `the keyboard went from the TWO chip to ${JSON.stringify(after)}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
}

/** The keys of the rows in a group ('ready' or a status), in the order shown. */
const groupKeys = (frame, group) => frame.$$eval(`.group[data-group="${group}"] .row[data-key]`, (els) => els.map((e) => e.dataset.key));
/** Every row key shown, in order. */
const shownKeys = (frame) => frame.$$eval('.row[data-key]', (els) => els.map((e) => e.dataset.key));

/** The view's description in its pane header ("3 ready"). */
const description = (ctx) =>
  ctx.page.locator('.pane-header', { hasText: 'Agent Vault' }).locator('.description').first().textContent().catch(() => '');

async function typeFilter(frame, text) {
  await frame.fill('#q', text);
  await frame.dispatchEvent('#q', 'input');
}

/** The Agent Vault pane's header in the SessionsAI sidebar, and whether it says it is expanded. */
export const vaultHeader = (ctx) => ctx.page.locator('.pane-header', { hasText: 'Agent Vault' }).first();
export const vaultExpanded = async (ctx) => (await vaultHeader(ctx).getAttribute('aria-expanded').catch(() => null)) === 'true';
/**
 * Runs `fn()` with the Sessions view collapsed, so the Agent Vault view has the side bar's height. Beside it, the view
 * starts at VS Code's smallest height, where the long vault's list is too short for a heading and a whole row.
 */
async function withTallVaultView(ctx, frame, fn) {
  const sessions = ctx.page.locator('.part.sidebar .pane-header').filter({ has: ctx.page.locator('h3.title', { hasText: /^\s*Sessions\s*$/ }) }).first();
  const expand = async (on) => {
    if ((await sessions.getAttribute('aria-expanded')) !== String(on)) await sessions.click();
    await waitFor(`the Sessions view to be ${on ? 'open' : 'collapsed'}`, async () => (await sessions.getAttribute('aria-expanded')) === String(on), 5_000);
  };
  await expand(false);
  try {
    await waitFor('the Agent Vault list to grow', () => frame.$eval('main#list', (l) => l.clientHeight > 200), 5_000);
    return await fn();
  } catch (err) {
    // Before the click on the Sessions view, which takes the keyboard from wherever the failure left it (SA-621).
    await ctx.failed(err, ctx.failedMore);
    throw err;
  } finally {
    await expand(true);
  }
}
/** Runs `fn(setWidth)`, where `setWidth(px)` drags the side bar's edge until the view is that wide, then puts it back. */
async function withSideBarWidth(ctx, frame, fn) {
  const now = () => frame.evaluate(() => innerWidth);
  const setWidth = async (width) => {
    for (let i = 0; i < 6 && (await now()) !== width; i++) {
      const was = await now();
      const box = await ctx.page.locator('.part.sidebar').boundingBox();
      const [x, y] = [box.x + box.width, box.y + box.height / 2];
      await ctx.page.mouse.move(x, y);
      await ctx.page.mouse.down();
      await ctx.page.mouse.move(x + width - was, y, { steps: 4 });
      await ctx.page.mouse.up();
      await waitFor('the view to take its new width', async () => (await now()) !== was, 2_000).catch(() => undefined);
    }
    const is = await now();
    assert(Math.abs(is - width) <= 1, `the view is ${is} px wide, not ${width}`);
  };
  const before = await now();
  try {
    return await fn(setWidth);
  } catch (err) {
    await ctx.failed(err, ctx.failedMore);
    throw err;
  } finally {
    await setWidth(before);
  }
}

/** How the view's two-line rows lie: which parts show, and `faults` for each that is cut, or over another. */
const twoLines = (frame) =>
  frame.evaluate(() => {
    const list = document.querySelector('main#list');
    const faults = [];
    const rows = {};
    const box = (el) => el.getBoundingClientRect();
    const inside = (a, b) => a.left >= b.left - 0.5 && a.right <= b.right + 0.5 && a.top >= b.top - 0.5 && a.bottom <= b.bottom + 0.5;
    const drawn = (el) => !!el && box(el).width > 0;
    for (const row of list.querySelectorAll('.row')) {
      const { key } = row.dataset;
      const under = row.querySelector('.under');
      const u = box(under);
      const text = box(row.querySelector('.text'));
      const type = box(row.querySelector('.type'));
      if (type.right > text.left || text.bottom > u.top + 0.5 || Math.abs(text.left - u.left) > 1 || u.bottom > box(row).bottom) faults.push([key, 'lines']);
      const shows = {};
      let right = 0;
      for (const part of ['key', 'prio', 'waiting', 'assignee']) {
        const el = under.querySelector(`.${part}`);
        if (!el) continue;
        const r = box(el);
        // Whole on the line, or whole below it, where nothing shows.
        shows[part] = inside(r, u);
        if (!shows[part] && r.top < u.bottom) faults.push([key, part, 'is cut']);
        if (!shows[part]) continue;
        if (r.left < right) faults.push([key, part, 'is over another']);
        right = r.right;
        const icon = el.querySelector('.codicon');
        if (icon && !inside(box(icon), r)) faults.push([key, part, 'icon is cut']);
        if (part !== 'assignee' && el.scrollWidth > el.clientWidth + 1) faults.push([key, part, 'text is cut']);
      }
      const start = row.parentElement.querySelector('.start-worker');
      if (start && (box(start).left < right || !inside(box(start), box(row)))) faults.push([key, 'start-worker']);
      const role = under.querySelector('.assignee span');
      const roleShows = !!shows.assignee && box(role).top < u.bottom;
      if (roleShows && box(role).width < Math.min(20, role.scrollWidth) - 1) faults.push([key, 'role is cut']);
      rows[key] = { ...shows, role: roleShows, word: drawn(under.querySelector('.word')), waitingWords: drawn(under.querySelector('.words')) };
    }
    const head = list.querySelector('.group-header');
    const s = getComputedStyle(head);
    const probe = document.createElement('i');
    probe.style.color = 'var(--vscode-contrastBorder)';
    list.append(probe);
    const contrast = getComputedStyle(probe).color;
    probe.remove();
    return {
      faults,
      sideways: list.scrollWidth > list.clientWidth,
      heights: [...new Set([...list.querySelectorAll('.row')].map((e) => box(e).height))],
      scrolls: list.scrollHeight > list.clientHeight,
      rows,
      band: { color: s.backgroundColor, edge: s.borderBottomColor, opaque: !/^rgba.*, 0(\.\d+)?\)$|\/ 0/.test(s.backgroundColor) },
      page: getComputedStyle(document.body).backgroundColor,
      contrast,
    };
  });

/** Whether the keyboard is in a text editor (not in a view or a webview). */
export const editorHasFocus = (ctx) => ctx.page.evaluate(() => !!document.activeElement?.closest('.editor-group-container .monaco-editor'));

const scenarios = [
  {
    // SA-452. First in the area, before any scenario here opens the view. In a run of this scenario alone the sandbox
    // has never had the folder set, so setting it reveals the view; in a full run an earlier area has set it already,
    // so the view must stay collapsed: once per user, never again.
    name: 'vault-reveal-on-first-folder',
    prompt: 'E2E vault reveal on first folder',
    async run(ctx) {
      const before = events(ctx.s).filter((e) => e.event === 'vaultViewRevealed').length;
      await runCommand(ctx, 'Focus on Sessions View');
      await vaultHeader(ctx).waitFor({ state: 'visible', timeout: 10_000 });
      if (await vaultExpanded(ctx)) {
        await vaultHeader(ctx).click();
        await waitFor('the Agent Vault view to collapse', async () => !(await vaultExpanded(ctx)), 5_000);
      }
      // The keyboard in an editor, where the user would be typing the path in the Settings editor.
      await runCommand(ctx, 'File: New Untitled Text File');
      await waitFor('an editor to have the keyboard', () => editorHasFocus(ctx), 10_000);
      try {
        await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
          if (before === 0) {
            await waitFor('the view to be revealed', () => events(ctx.s).some((e) => e.event === 'vaultViewRevealed'), 10_000);
            await waitFor('the Agent Vault view to expand', () => vaultExpanded(ctx), 10_000);
            const frame = await frameWith(ctx.page, PAGE, 'the Agent Vault view');
            await waitFor('the view to show the vault\'s rows', () => frame.$('.row[data-key="DEMO-4"]').catch(() => null), 20_000);
            assert(await editorHasFocus(ctx), 'revealing the view took the keyboard from the editor');
          } else {
            await new Promise((r) => setTimeout(r, 1_500));
            assert(!(await vaultExpanded(ctx)), 'the view was revealed a second time');
          }
          assert(events(ctx.s).filter((e) => e.event === 'vaultViewRevealed').length <= 1, 'the view was revealed more than once');
        });
      } finally {
        await runCommand(ctx, 'View: Revert and Close Editor').catch(() => undefined);
      }
    },
  },
  {
    name: 'vault-ready-set',
    prompt: 'E2E vault ready set',
    async run(ctx) {
      const expected = (await coreReady(ctx.s)).filter((k) => !k.startsWith('ARC-'));
      assert(expected.includes('DEMO-5') && expected.includes('DEMO-2') && expected.includes('OTHER-1'), `core's ready set is not the seeded one: ${expected}`);
      await withVault(ctx, async (frame) => {
        await waitFor('the Ready section to list core\'s ready set, in its order', async () => JSON.stringify(await groupKeys(frame, 'ready')) === JSON.stringify(expected), 10_000).catch(async () => {
          throw new Error(`Ready shows ${JSON.stringify(await groupKeys(frame, 'ready'))}, core says ${JSON.stringify(expected)}`);
        });
        // Not ready: waiting on open work, on a gone key, an umbrella, an assigned todo.
        for (const k of ['DEMO-3', 'DEMO-11', 'DEMO-9', 'DEMO-10']) assert(!expected.includes(k), `${k} is in the ready set`);
        const header = await frame.$eval('.group[data-group="ready"] .group-header .n', (el) => el.textContent.trim());
        assert(header === String(expected.length), `the Ready count says ${header}`);
        await waitFor(`the view's description to say "${expected.length} ready"`, async () => (await description(ctx)) === `${expected.length} ready`, 5_000).catch(async () => {
          throw new Error(`the description says "${await description(ctx)}"`);
        });
      });
    },
  },
  {
    name: 'vault-status-groups',
    prompt: 'E2E vault status groups',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        const headers = await frame.$$eval('.group-header', (els) =>
          els.map((e) => [e.closest('.group').dataset.group, e.querySelector('.label').textContent, e.querySelector('.n').textContent, e.getAttribute('aria-expanded')]),
        );
        const order = headers.map((h) => h[0]);
        assert(JSON.stringify(order) === JSON.stringify(['ready', 'in_progress', 'in_review', 'blocked', 'todo', 'done', 'disregard']), `the groups are ${JSON.stringify(order)}`);
        const byGroup = Object.fromEntries(headers.map((h) => [h[0], h]));
        assert(byGroup.done[3] === 'false' && byGroup.disregard[3] === 'false', 'Done and Disregard are not collapsed');
        assert(byGroup.todo[3] === 'true', 'To Do is collapsed');
        assert(byGroup.done[2] === '1' && byGroup.disregard[2] === '1', `the closed counts are ${byGroup.done[2]} and ${byGroup.disregard[2]}`);
        assert((await groupKeys(frame, 'done')).length === 0, 'a collapsed group draws its rows');
        assert(JSON.stringify(await groupKeys(frame, 'in_progress')) === '["DEMO-4"]', 'In Progress is not DEMO-4');
        assert(JSON.stringify(await groupKeys(frame, 'in_review')) === '["DEMO-8"]', 'In Review is not DEMO-8');
        assert(JSON.stringify(await groupKeys(frame, 'blocked')) === '["DEMO-7"]', 'Blocked is not DEMO-7');
        const todo = await groupKeys(frame, 'todo');
        for (const k of ['DEMO-2', 'DEMO-3', 'DEMO-5', 'DEMO-9', 'DEMO-10', 'DEMO-11', 'OTHER-1']) assert(todo.includes(k), `To Do has no ${k}`);
        assert(todo.indexOf('OTHER-1') > todo.indexOf('DEMO-11'), 'projects are not in order within To Do');
        assert(!(await shownKeys(frame)).some((k) => k.startsWith('ARC-')), 'an archived project shows');
        assert(!(await frame.$('[data-project="ARC"]')), 'an archived project has a chip');

        // Opening Done shows its row; closing it again puts it back.
        await frame.click('.group[data-group="done"] .group-header');
        await waitFor('Done to open', async () => JSON.stringify(await groupKeys(frame, 'done')) === '["DEMO-1"]', 5_000);
        await frame.click('.group[data-group="done"] .group-header');
        await waitFor('Done to close', async () => (await groupKeys(frame, 'done')).length === 0, 5_000);

        // A row: type and priority icons, the assignee's role with the full name in its tooltip.
        const open = await frame.$eval('.row[data-key="DEMO-4"]', (el) => ({
          type: el.querySelector('.type').className,
          prio: el.querySelector('.prio').className + ' ' + (el.querySelector('.prio .codicon')?.className ?? ''),
          assignee: el.querySelector('.assignee').textContent.trim(),
          assigneeTip: el.querySelector('.assignee').dataset.tip,
          text: el.querySelector('.text').textContent,
        }));
        assert(/codicon-tasklist/.test(open.type) && /t-task/.test(open.type), `DEMO-4's type icon is ${open.type}`);
        assert(/p-high/.test(open.prio) && /codicon-chevron-up/.test(open.prio), `DEMO-4's priority icon is ${open.prio}`);
        assert(open.assignee === 'ext-worker', `DEMO-4's assignee chip says ${open.assignee}`);
        assert(open.assigneeTip === 'Assignee: ext-worker@e2e-branch', `DEMO-4's assignee tooltip is ${open.assigneeTip}`);
        assert(open.text === 'E2E vault open work', `DEMO-4's summary is ${open.text}`);
        const bug = await frame.$eval('.group[data-group="ready"] .row[data-key="DEMO-5"]', (el) => el.querySelector('.type').className + ' ' + el.querySelector('.prio .codicon').className);
        assert(/codicon-bug/.test(bug) && /codicon-arrow-up/.test(bug), `DEMO-5's icons are ${bug}`);
        const medium = await frame.$eval('.row[data-key="DEMO-2"] .prio', (el) => el.querySelector('.codicon').className + ' ' + el.textContent.trim());
        assert(/codicon-dash/.test(medium) && /Medium$/.test(medium), `DEMO-2's medium priority is ${medium}`);

        // Each heading has its status's own icon, as in the tab's table.
        const icons = await frame.$$eval('.group-header', (els) => els.map((e) => /codicon-(\S+)/.exec(e.querySelector('.codicon:not(.twisty)').className)[1]));
        assert(same(icons, ['play', 'play-circle', 'eye', 'debug-pause', 'circle-large-outline', 'pass', 'circle-slash']), `the headings' icons are ${JSON.stringify(icons)}`);

        // What a screen reader hears for a row, and its tooltip, which has what a narrow view leaves out.
        const words = (key) => frame.$eval(`.row[data-key="${key}"]`, (el) => ({ name: el.getAttribute('aria-label'), tip: el.dataset.tip, more: el.getAttribute('aria-description') }));
        const four = await words('DEMO-4');
        assert(four.name === 'DEMO-4: E2E vault open work, Task, high priority, assigned to ext-worker' && four.more === '', `a screen reader hears ${JSON.stringify(four)}`);
        assert(four.tip === 'DEMO-4: E2E vault open work\nTask, high priority\nAssignee: ext-worker@e2e-branch', `DEMO-4's tooltip is ${JSON.stringify(four)}`);
        const three = await words('DEMO-3');
        assert(/, medium priority, waiting on 1$/.test(three.name) && three.tip.endsWith('\nWaiting on:\nDEMO-4: in progress'), `DEMO-3 says ${JSON.stringify(three)}`);

        // Waiting on: the count, and each key with its status in the tooltip.
        const waiting = (key) => frame.$eval(`.row[data-key="${key}"] .waiting`, (el) => ({ text: el.textContent.trim(), tip: el.dataset.tip }));
        const w3 = await waiting('DEMO-3');
        assert(w3.text === 'waiting on 1' && w3.tip === 'Waiting on:\nDEMO-4: in progress', `DEMO-3 waits: ${JSON.stringify(w3)}`);
        const w11 = await waiting('DEMO-11');
        assert(w11.tip === 'Waiting on:\nDEMO-12: no such item', `DEMO-11 waits: ${JSON.stringify(w11)}`);
        assert(!(await frame.$('.row[data-key="DEMO-2"] .waiting')), 'a met dependency shows a waiting chip');
      });
    },
  },
  {
    name: 'vault-filters',
    prompt: 'E2E vault filters',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        try {
          // By assignee: the two ext-worker items, once each (neither is ready).
          await typeFilter(frame, 'EXT-WORKER');
          await waitFor('the filter to leave the ext-worker items', async () => JSON.stringify(await shownKeys(frame)) === '["DEMO-4","DEMO-10"]', 5_000).catch(async () => {
            throw new Error(`the filter left ${JSON.stringify(await shownKeys(frame))}`);
          });
          assert(!(await frame.$('.group[data-group="blocked"]')), 'an empty group shows while filtering');
          // By key, and words across fields: all must match.
          await typeFilter(frame, 'demo-7');
          await waitFor('the filter to leave DEMO-7', async () => JSON.stringify(await shownKeys(frame)) === '["DEMO-7"]', 5_000);
          await typeFilter(frame, 'parsers follows');
          await waitFor('a label and a summary word to leave DEMO-2', async () => (await shownKeys(frame)).every((k) => k === 'DEMO-2'), 5_000);
          await typeFilter(frame, 'parsers nothing-like-this');
          await waitFor('Nothing matches', async () => /Nothing matches/.test(await frame.$eval(PAGE, (el) => el.textContent)), 5_000);
          // Esc clears it.
          await frame.focus('#q');
          await frame.press('#q', 'Escape');
          await waitFor('Esc to clear the filter', async () => (await frame.inputValue('#q')) === '' && (await shownKeys(frame)).includes('DEMO-4'), 5_000);

          // The OTHER chip shows OTHER alone; All puts every project back.
          await frame.click('[data-project="OTHER"]');
          await waitFor('only OTHER to show', async () => {
            const keys = await shownKeys(frame);
            return keys.length > 0 && keys.every((k) => k.startsWith('OTHER-'));
          }, 5_000);
          assert((await frame.getAttribute('[data-project="OTHER"]', 'aria-pressed')) === 'true', 'the OTHER chip is not pressed');
          await showsWhichIsOn(ctx, frame, '[data-project="OTHER"]', '[data-project="*"]');
          await frame.click('[data-project="*"]');
          await waitFor('every project to show again', async () => (await shownKeys(frame)).includes('DEMO-4'), 5_000);

          // The filter outlives the view being hidden and shown (getState).
          await typeFilter(frame, 'stuck');
          await waitFor('the filter to leave DEMO-7', async () => JSON.stringify(await shownKeys(frame)) === '["DEMO-7"]', 5_000);
          const icon = ctx.page.locator('.activitybar .action-item', { has: ctx.page.locator('[aria-label^="SessionsAI"]') }).first();
          await icon.click();
          await waitFor('the view to be hidden', async () => frame.isDetached() || !(await frame.$(PAGE).catch(() => null)) || (await frame.evaluate(() => document.visibilityState !== 'visible').catch(() => true)), 10_000);
          await vaultView(ctx);
          const again = await frameWith(ctx.page, `${PAGE} .row[data-key="DEMO-7"]`, 'the view shown again, with its rows').catch(async (err) => {
            const pages = [];
            for (const f of ctx.page.frames()) {
              if (!f.isDetached() && (await f.$(PAGE).catch(() => null))) pages.push((await f.$eval('#app', (el) => el.textContent).catch(() => '?')).replace(/\s+/g, ' ').slice(0, 200));
            }
            throw new Error(`${err.message}; the view's pages say: ${JSON.stringify(pages)}`);
          });
          assert((await again.inputValue('#q')) === 'stuck', `the filter came back as "${await again.inputValue('#q')}"`);
          await waitFor('the filter to apply again', async () => JSON.stringify(await shownKeys(again)) === '["DEMO-7"]', 5_000);
        } finally {
          // Put the filter back for the next scenario.
          const f = await vaultView(ctx);
          await typeFilter(f, '');
          if ((await f.$('[data-project="*"]')) && (await f.getAttribute('[data-project="*"]', 'aria-pressed')) !== 'true') await f.click('[data-project="*"]');
        }
      });
    },
  },
  {
    name: 'vault-live-update',
    prompt: 'E2E vault live update',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        let created;
        try {
          await withOutsideWriter(ctx.s, async (svc) => {
            created = (await svc.createItem({ project: 'DEMO', summary: 'E2E vault written during the test', priority: 'highest' })).key;
            await svc.transition('DEMO-4', 'in_review');
          });
          await waitFor(`${created} in Ready and DEMO-4 in In Review, with no reload`, async () => (await groupKeys(frame, 'ready')).includes(created) && (await groupKeys(frame, 'in_review')).includes('DEMO-4'), 15_000).catch(async () => {
            throw new Error(`Ready: ${JSON.stringify(await groupKeys(frame, 'ready'))}, In Review: ${JSON.stringify(await groupKeys(frame, 'in_review'))}`);
          });
          assert(!(await groupKeys(frame, 'in_progress')).includes('DEMO-4'), 'DEMO-4 is still in In Progress');
        } finally {
          await withOutsideWriter(ctx.s, async (svc) => {
            if (created) await svc.deleteItem(created, false);
            const now = svc.listItems({ project: 'DEMO', limit: 500 }).items.find((i) => i.key === 'DEMO-4');
            if (now?.status === 'in_review') await svc.transition('DEMO-4', 'in_progress');
          });
        }
        await waitFor('the view to show the vault as it was', async () => (await groupKeys(frame, 'in_progress')).includes('DEMO-4') && !(await groupKeys(frame, 'ready')).includes(created), 15_000);
      });
    },
  },
  {
    // SA-450: a vault change redraws the list without losing the focused row, even when the row moves to another
    // group, and a row whose item panel took focus is focused again when the view gets focus back.
    name: 'vault-keyboard-focus',
    prompt: 'E2E vault keyboard focus',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        const focused = () =>
          frame.evaluate(() => {
            const el = document.activeElement;
            const list = document.querySelector('main#list');
            return {
              key: el?.dataset?.key ?? null,
              group: el?.closest?.('.group')?.dataset.group ?? null,
              top: el && list ? el.getBoundingClientRect().top - list.getBoundingClientRect().top : null,
              scrollTop: list.scrollTop,
              maxScroll: list.scrollHeight - list.clientHeight,
            };
          });
        try {
          // The keyboard on DEMO-7, in Blocked: the filter box first, so the page has focus.
          await frame.click('#q');
          await frame.focus('.group[data-group="blocked"] .row[data-key="DEMO-7"]');
          const before = await focused();
          assert(before.key === 'DEMO-7', `the focus is on ${before.key}`);

          // A change that redraws and leaves DEMO-7 where it is.
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem('DEMO-4', { priority: 'low' }));
          await waitFor('DEMO-4 to show low priority', () => frame.$('.row[data-key="DEMO-4"] .prio.p-low').catch(() => null), 15_000);
          const same = await focused();
          assert(same.key === 'DEMO-7' && same.group === 'blocked', `after a redraw the focus is on ${same.group}/${same.key}`);
          assert(Math.abs(same.top - before.top) <= 1 && same.scrollTop === before.scrollTop, `DEMO-7 moved from ${before.top} to ${same.top}, scroll ${before.scrollTop} to ${same.scrollTop}`);

          // DEMO-7 moves to In Progress: the focus follows its key there.
          await withOutsideWriter(ctx.s, (svc) => svc.transition('DEMO-7', 'in_progress'));
          await waitFor('DEMO-7 in In Progress', async () => (await groupKeys(frame, 'in_progress')).includes('DEMO-7'), 15_000);
          const moved = await focused();
          assert(moved.key === 'DEMO-7' && moved.group === 'in_progress', `after the move the focus is on ${moved.group}/${moved.key}`);
          const pinned = Math.abs(moved.top - before.top) <= 1 || moved.scrollTop <= 0 || moved.scrollTop >= moved.maxScroll - 1;
          assert(pinned, `DEMO-7 moved on screen from ${before.top} to ${moved.top} with room to scroll (${moved.scrollTop} of ${moved.maxScroll})`);

          // A click opens DEMO-7's panel, which takes focus; a change redraws the view; focusing the view puts it back on DEMO-7.
          await frame.click('.row[data-key="DEMO-7"]');
          await itemPanel(ctx, 'DEMO-7');
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem('DEMO-4', { priority: 'high' }));
          await waitFor('DEMO-4 to show high priority', () => frame.$('.row[data-key="DEMO-4"] .prio.p-high').catch(() => null), 15_000);
          await runCommand(ctx, 'Focus on Agent Vault View');
          await waitFor('the focus back on DEMO-7', async () => (await focused()).key === 'DEMO-7', 10_000).catch(async () => {
            throw new Error(`the view's focus is on ${JSON.stringify(await focused())}`);
          });
        } finally {
          await withOutsideWriter(ctx.s, async (svc) => {
            const now = svc.listItems({ project: 'DEMO', limit: 500 }).items;
            if (now.find((i) => i.key === 'DEMO-7')?.status !== 'blocked') await svc.transition('DEMO-7', 'blocked');
            if (now.find((i) => i.key === 'DEMO-4')?.priority !== 'high') await svc.updateItem('DEMO-4', { priority: 'high' });
          });
        }
        await waitFor('the view to show the vault as it was', async () => (await groupKeys(frame, 'blocked')).includes('DEMO-7'), 15_000);
      });
    },
  },
  {
    // SA-496: a vault change never scrolls the list back to a focused row the user has scrolled away from, and leaves
    // the keyboard on a project chip.
    name: 'vault-scroll-and-chip-kept',
    prompt: 'E2E vault scroll and chip kept',
    async run(ctx) {
      await withLongVault(ctx, async (write) => {
        const frame = await vaultView(ctx);
        const row = '.group[data-group="ready"] .row[data-key="SA-3"]';
        await waitFor("the long vault's rows", () => frame.$(row).catch(() => null), 20_000);
        await frame.click('#q');
        await keepsScrollWhenFocusIsOffScreen(ctx, frame, write, row);
        await keepsFocusedChip(ctx, frame, write);

        // The row's item panel has the keyboard when the vault changes, then the list is scrolled: focus put back on
        // the view goes to the row, and the list stays where it was scrolled to.
        await scrollListTo(frame, 0);
        await frame.click(row);
        await itemPanel(ctx, 'SA-3');
        await changeOnDisk(frame, write);
        await scrollListTo(frame, AWAY);
        await runCommand(ctx, 'Focus on Agent Vault View');
        await waitFor('the focus back on SA-3', async () => (await listPlace(frame)).key === 'SA-3', 10_000);
        const after = await listPlace(frame);
        assert(Math.abs(after.scrollTop - AWAY) <= 1, `the list was scrolled to ${AWAY} and is at ${JSON.stringify(after)}`);

        // Closing a group is the user's own doing: its heading comes back, from as far down as To Do's rows.
        const ready = '[data-toggle="ready"]';
        const inToDo = await frame.$eval('.group[data-group="todo"]', (g) => {
          const list = document.querySelector('main#list');
          return Math.round(g.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop) + 200;
        });
        try {
          await comesBackWhenToggled(ctx, frame, ready, 'ArrowLeft', inToDo);
        } finally {
          // The view keeps what is closed for the scenarios after this one.
          if ((await frame.getAttribute(ready, 'aria-expanded')) === 'false') await frame.click(ready);
        }
      });
    },
  },
  {
    // SA-504: Down from the filter box and Left on a row show the heading they move the keyboard to.
    name: 'vault-arrow-keys-show-heading',
    prompt: 'E2E vault arrow keys show heading',
    async run(ctx) {
      await withLongVault(ctx, async (write) => {
        const frame = await vaultView(ctx);
        const row = '.group[data-group="ready"] .row[data-key="SA-3"]';
        await waitFor("the long vault's rows", () => frame.$(row).catch(() => null), 20_000);
        const heading = () =>
          frame.$eval('[data-toggle="ready"]', (h) => {
            const list = document.querySelector('main#list');
            const view = list.getBoundingClientRect();
            const r = h.getBoundingClientRect();
            return { focused: h === document.activeElement, shown: r.top >= view.top - 1 && r.bottom <= view.bottom + 1, open: h.getAttribute('aria-expanded'), scrollTop: list.scrollTop };
          });
        // Ready is the first group, so from To Do's rows its heading is well above what shows.
        const inToDo = await frame.$eval('.group[data-group="todo"]', (g) => {
          const list = document.querySelector('main#list');
          return Math.round(g.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop) + 200;
        });
        for (const [from, key] of [['#q', 'ArrowDown'], [row, 'ArrowLeft']]) {
          await frame.click('#q');
          await frame.focus(from);
          await scrollListTo(frame, inToDo);
          const before = await heading();
          assert(!before.focused && !before.shown, `before ${key}, Ready's heading is at ${JSON.stringify(before)}`);
          await ctx.page.keyboard.press(key);
          await waitFor(`${key} to reach Ready's heading`, async () => (await heading()).focused, 5_000);
          const after = await heading();
          assert(after.shown && after.open === 'true', `${key} left Ready's heading at ${JSON.stringify(after)}`);
        }
        // Only the key scrolls: with the heading focused and scrolled away from again, a change on disk does not.
        await scrollListTo(frame, inToDo);
        await changeOnDisk(frame, write);
        const kept = await heading();
        assert(kept.focused && Math.abs(kept.scrollTop - inToDo) <= 1, `the list was at ${inToDo} and Ready's heading is at ${JSON.stringify(kept)}`);
      });
    },
  },
  {
    // SA-506: the row a key moves the keyboard to is clear of its group's heading, which stays at the list's top.
    name: 'vault-arrow-keys-clear-heading',
    prompt: 'E2E vault arrow keys clear heading',
    async run(ctx) {
      await withLongVault(ctx, async (write) => {
        const frame = await vaultView(ctx);
        const inReady = (key) => `.group[data-group="ready"] .row[data-key="${key}"]`;
        await waitFor("the long vault's rows", () => frame.$(inReady('SA-40')).catch(() => null), 20_000);
        const place = () => viewPlace(frame);
        const press = (key, on) => pressInView(ctx, frame, key, on);
        /** Scrolls the list so the focused row's top is `below` px under the bottom of its group's heading. */
        const putUnderHeading = async (below) => {
          const now = await place();
          await scrollListTo(frame, Math.round(now.scrollTop + now.top - now.under - below));
        };
        const staysOnChange = async (what) => {
          const before = await place();
          await changeOnDisk(frame, write);
          const after = await place();
          assert(after.on === before.on && Math.abs(after.scrollTop - before.scrollTop) <= 1, `${what}: the list was at ${JSON.stringify(before)} and is at ${JSON.stringify(after)}`);
        };

        // Beside the Sessions view the list is too short for a heading and a row, so the heading does not stay (SA-672).
        const short = await frame.$eval('main#list', (l) => l.clientHeight);
        assert(short < 73, `the list is ${short} px high, enough for a heading and a row`);
        await frame.click('#q');
        await waitForKeyboard(ctx, () => frame, 'the short view to have the keyboard', Date.now());
        await frame.focus(inReady('SA-3'));
        for (const [key, on] of [['ArrowDown', 'SA-4'], ['ArrowDown', 'SA-5'], ['ArrowUp', 'SA-4'], ['PageDown', 'SA-5'], ['ArrowLeft', 'ready'], ['ArrowDown', 'SA-1']]) await press(key, on);

        await withTallVaultView(ctx, frame, async () => {
          await frame.click('#q');
          await waitForKeyboard(ctx, () => frame, 'the view to have the keyboard', Date.now());
          // Up from the first row that shows, twice.
          await frame.focus(inReady('SA-40'));
          await scrollListTo(frame, AWAY);
          await putUnderHeading(0);
          await press('ArrowUp', 'SA-39');
          await press('ArrowUp', 'SA-38');
          // Only a key scrolls: a change on disk leaves the row there, partly under the heading, and wholly under it.
          await staysOnChange('SA-38 just under the heading');
          await putUnderHeading(-10);
          assert(!(await place()).clear, 'SA-38 is not partly under the heading');
          await staysOnChange('SA-38 partly under the heading');
          const whole = await place();
          await putUnderHeading(-Math.ceil(whole.bottom - whole.top) - 1);
          await staysOnChange('SA-38 under the heading');
          // Down onto a row under the heading, and onto Ready's first row from its heading, both scrolled away from.
          await press('ArrowDown', 'SA-39');
          await frame.focus('[data-toggle="ready"]');
          await scrollListTo(frame, AWAY);
          await press('ArrowDown', 'SA-1');
          // Down past the bottom edge.
          await frame.focus(inReady('SA-40'));
          const low = await place();
          await scrollListTo(frame, Math.round(low.scrollTop + low.bottom - low.listBottom));
          await press('ArrowDown', 'SA-41');
          // Home and End reach the first and last headings.
          await press('Home', 'ready');
          const all = await frame.$$eval('.group-header, .row[data-key]', (els) => els.map((e) => ({ on: e.dataset.key ?? e.dataset.toggle, group: e.closest('.group').dataset.group })));
          const last = all.at(-1).on;
          await press('End', last);

          // Page Up and Page Down go to either end, a page at a time, each time to a row that shows whole.
          const here = () => frame.evaluate(() => document.activeElement.dataset.key ?? document.activeElement.dataset.toggle);
          for (const [key, end] of [['PageUp', 'ready'], ['PageDown', last]]) {
            let pages = 0;
            for (let at = await here(); at !== end; pages++) {
              assert(pages < 100, `${key} never reached ${end}`);
              await ctx.page.keyboard.press(key);
              await waitFor(`${key} to leave ${at}`, async () => (await here()) !== at || (await place()).on === end, 5_000);
              const now = await place();
              assert(now.clear, `${key} left ${now.on} at ${JSON.stringify(now)}`);
              at = now.on;
            }
            assert(pages > 2 && pages < all.length / 2, `${key} took ${pages} presses for ${all.length} rows`);
          }

          // From a row's Start a Worker, the keys go on from its row.
          await frame.focus(`${inReady('SA-20')} + .start-worker`);
          await press('ArrowDown', 'SA-21');
          await frame.focus(`${inReady('SA-20')} + .start-worker`);
          await press('ArrowLeft', 'SA-20');
        });
      });
    },
  },
  {
    // SA-681: Tab and Shift+Tab show what they move the keyboard to, clear of its group's heading, and a row's Start a
    // Worker keeps the keyboard through a change on disk.
    name: 'vault-row-start-worker-keyboard',
    prompt: 'E2E vault row start worker keyboard',
    async run(ctx) {
      await withLongVault(ctx, async (write) => {
        const frame = await vaultView(ctx);
        const row = (n) => `.group[data-group="ready"] .row[data-key="SA-${n}"]`;
        const start = (n) => `${row(n)} + .start-worker`;
        await waitFor("the long vault's rows", () => frame.$(row(40)).catch(() => null), 20_000);
        const place = () => viewPlace(frame);
        /** Scrolls the list so the top of `sel` is `below` px under the bottom of the heading at the list's top. */
        const putUnderHeading = async (sel, below) => {
          const at = await frame.$eval(sel, (el) => {
            const list = document.querySelector('main#list');
            return el.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop - el.closest('.group').querySelector('.group-header').offsetHeight;
          });
          await scrollListTo(frame, Math.round(at - below));
        };
        const hasKeyboard = (what) => waitForKeyboard(ctx, () => frame, `the view to have the keyboard ${what}`, Date.now());

        // At the view's smallest height, where the heading does not stay.
        await frame.click('#q');
        await hasKeyboard('while it is short');
        await frame.focus(row(4));
        for (const [key, on] of [['Shift+Tab', 'start SA-3'], ['Shift+Tab', 'SA-3'], ['Tab', 'start SA-3'], ['Tab', 'SA-4']]) await pressInView(ctx, frame, key, on);
        // With a filter typed in, the list is lower than a row: each Start a Worker still shows whole.
        await typeFilter(frame, 'synthetic');
        try {
          const low = await frame.$eval('main#list', (l) => l.clientHeight);
          // The button ends 43 px below its row's top: in a list higher than this, showing the row shows it too.
          assert(low < 42, `with a filter the list is ${low} px high, enough for a row's Start a Worker`);
          await frame.focus(row(4));
          for (const [key, n] of [['Shift+Tab', 3], ['Shift+Tab', 2], ['Tab', 3], ['Tab', 4]]) {
            // From a Start a Worker, the first press goes to a row, which cannot show whole here.
            if ((await place()).on.startsWith('start ')) await ctx.page.keyboard.press(key);
            await pressInView(ctx, frame, key, `start SA-${n}`);
          }
        } finally {
          await typeFilter(frame, '');
        }

        await withTallVaultView(ctx, frame, async () => {
          await frame.click('#q');
          await hasKeyboard('for Tab');
          for (const [key, from, to, on, scrollTo, below] of [
            ['Shift+Tab', row(40), start(39), 'start SA-39', row(40), 0],
            ['Shift+Tab', start(39), row(39), 'SA-39', row(39), -10],
            ['Shift+Tab', start(39), row(39), 'SA-39', row(39), -46],
            ['Tab', row(39), start(39), 'start SA-39', row(39), -44],
            ['Tab', start(39), row(40), 'SA-40', row(40), -10],
          ]) {
            await frame.focus(from);
            await putUnderHeading(scrollTo, below);
            const before = await viewPlace(frame, to);
            assert(!before.clear, `before ${key}, ${on} is not under the heading: ${JSON.stringify(before)}`);
            await pressInView(ctx, frame, key, on);
          }
          // Past the bottom edge.
          await frame.focus(start(40));
          const low = await viewPlace(frame, row(40));
          await scrollListTo(frame, Math.round(low.scrollTop + low.bottom - low.listBottom));
          await pressInView(ctx, frame, 'Tab', 'SA-41');

          // A press of the mouse on a row partly under the heading scrolls nothing. Let go elsewhere, it opens nothing.
          await putUnderHeading(row(30), -10);
          const still = await place();
          const box = await (await frame.$(row(30))).boundingBox();
          await ctx.page.mouse.move(box.x + 60, box.y + box.height - 8);
          await ctx.page.mouse.down();
          try {
            await waitFor('the press to give SA-30 the keyboard', async () => (await place()).on === 'SA-30', 5_000);
            const pressed = await place();
            assert(!pressed.clear && Math.abs(pressed.scrollTop - still.scrollTop) <= 1, `a press of the mouse scrolled the list from ${still.scrollTop}: ${JSON.stringify(pressed)}`);
          } finally {
            const q = await (await frame.$('#q')).boundingBox();
            await ctx.page.mouse.move(q.x + 5, q.y + 5);
            await ctx.page.mouse.up();
          }

          // A change on disk: the button keeps the keyboard, and the list stays, wherever its row is.
          for (const below of [100, -10, -200]) {
            await frame.focus(start(20));
            await putUnderHeading(row(20), below);
            await hasKeyboard('before a change on disk');
            const before = await place();
            await changeOnDisk(frame, write);
            const after = await place();
            assert(after.on === 'start SA-20' && after.group === 'ready' && Math.abs(after.scrollTop - before.scrollTop) <= 1, `the keyboard was at ${JSON.stringify(before)} and is at ${JSON.stringify(after)}`);
          }
          // A row more above it: it stays where it was on screen.
          await putUnderHeading(row(20), 100);
          await hasKeyboard('before a row more above it');
          const { top } = await place();
          const created = await write(async (svc) => (await svc.createItem({ project: 'SA', summary: 'Synthetic urgent item', priority: 'highest' })).key);
          await waitFor(`${created} first in Ready`, async () => (await groupKeys(frame, 'ready'))[0] === created, 15_000);
          const moved = await place();
          assert(moved.on === 'start SA-20' && Math.abs(moved.top - top) <= 1, `with a row more above it, the button went from ${top} to ${JSON.stringify(moved)}`);

          // No longer ready: the item's row has the keyboard, in its status group.
          for (const [n, change, group] of [[20, { assignee: 'sam' }, 'todo'], [21, { status: 'blocked' }, 'blocked']]) {
            await frame.focus(start(n));
            await hasKeyboard(`before SA-${n} is no longer ready`);
            await write((svc) => svc.updateItem(`SA-${n}`, change));
            await waitFor(`SA-${n} to leave Ready`, async () => !(await groupKeys(frame, 'ready')).includes(`SA-${n}`), 15_000);
            const now = await place();
            assert(now.on === `SA-${n}` && now.group === group, `with SA-${n} no longer ready, the keyboard is at ${JSON.stringify(now)}`);
          }

          // Changed while an item's panel has the keyboard: back in the view, it is on the button again.
          await frame.focus(start(22));
          await openItemFromPalette(ctx, 'SA-5');
          await itemPanel(ctx, 'SA-5');
          await changeOnDisk(frame, write);
          await runCommand(ctx, 'Focus on Agent Vault View');
          await waitFor("the keyboard back on SA-22's Start a Worker", async () => (await place()).on === 'start SA-22', 10_000).catch(async (err) => {
            throw new Error(`${err.message}: ${JSON.stringify(await place())}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
          });
        });
      });
    },
  },
  {
    // SA-672: an item on two lines, under shaded headings, at the widths and in the themes people have.
    name: 'vault-two-lines',
    prompt: 'E2E vault two lines',
    async run(ctx) {
      await withLongVault(ctx, async (write) => {
        const made = await write(async (svc) => {
          const make = async (summary, more) => (await svc.createItem({ project: 'SA', summary, ...more })).key;
          return {
            full: await make('Synthetic blocked item with a summary that is far too long for any side bar to show whole on its line', { type: 'story', status: 'blocked', priority: 'highest', assignee: 'accounts-and-billing-worker@e2e-branch', dependsOn: ['SA-1', 'SA-2'] }),
            short: await make('Synthetic epic', { type: 'epic', status: 'in_progress', priority: 'high', assignee: 'sam' }),
            medium: await make('Synthetic item somebody works on', { status: 'in_progress', assignee: 'orchestrator' }),
            ready: await make('Synthetic bug that is ready, with a summary longer than a narrow side bar has room for', { type: 'bug', priority: 'low' }),
            dropped: await make('Synthetic dropped item', { status: 'disregard', priority: 'lowest' }),
          };
        });
        const frame = await vaultView(ctx);
        await waitFor('the new rows', () => frame.$(viewRow('in_progress', made.medium)).catch(() => null), 20_000);
        await withTallVaultView(ctx, frame, () => withSideBarWidth(ctx, frame, async (setWidth) => {
          if ((await frame.getAttribute('[data-toggle="disregard"]', 'aria-expanded')) === 'false') await frame.click('[data-toggle="disregard"]');
          await frame.click('#q');
          await typeFilter(frame, 'synthetic');
          await frame.focus(viewRow('in_progress', made.medium));
          const check = async (theme, widths) => {
            for (const width of widths) {
              await setWidth(width);
              const d = await twoLines(frame);
              const where = `${theme}, ${width} px: ${JSON.stringify(d)}`;
              assert(!d.faults.length && !d.sideways && d.scrolls, `a row's parts are out of place: ${where}`);
              const { full, short } = { full: d.rows[made.full], short: d.rows[made.short] };
              assert(same(d.heights, [45]) && full.prio && full.waiting, `a row is not two lines with its pills: ${where}`);
              assert(full.word === width > 260 && full.waitingWords === width > 380, `the pills have the wrong words: ${where}`);
              // The assignee's role shows from 220 px, and at least the person from 170.
              assert(short.assignee && (width < 220 || (short.role && full.role)), `the assignee does not show: ${where}`);
              assert(d.band.opaque && (theme === 'high contrast' ? d.band.edge === d.contrast : d.band.color !== d.page), `a heading does not stand out: ${where}`);
            }
          };
          try {
            // Where a row changes its shape too: just above each cut-off its parts have the least room.
            await check('dark', [170, 201, 220, 261, 300, 381, 450]);
            await inTheme(ctx, frame, 'Default Light Modern', 'vscode-light', () => check('light', [170, 220, 300, 450]));
            await inHighContrast(ctx, frame, async () => {
              await check('high contrast', [170, 220, 300, 450]);
              await frame.hover('.group-header');
              const under = await frame.$eval('.group-header', (h) => ({ hover: h.matches(':hover'), color: getComputedStyle(h).backgroundColor, page: getComputedStyle(document.body).backgroundColor }));
              assert(under.hover && under.color === under.page, `a heading under the pointer changes colour in high contrast: ${JSON.stringify(under)}`);
            });
          } finally {
            await typeFilter(frame, '');
            // The view keeps what is open for the scenarios after this one.
            if ((await frame.getAttribute('[data-toggle="disregard"]', 'aria-expanded')) === 'true') await frame.click('[data-toggle="disregard"]');
          }
        }));
      }, 20);
    },
  },
  {
    // SA-672: at the view's smallest height a row's tooltip has no room for all of it beside the row. Over the row it
    // would take the click. With one project, so no chips push the rows down.
    name: 'vault-row-tooltip-clear-of-row',
    prompt: 'E2E vault row tooltip clear of row',
    async run(ctx) {
      const summary = 'Synthetic item with a summary that takes several lines of a tooltip in a side bar, so that a low view has no room for all of it above the row or below it';
      const dir = await makeBigVault(Array.from({ length: 12 }, () => ({ summary, status: 'todo' })), ctx.s.dir);
      try {
        await withVault(ctx, async (frame) => {
          const { page } = ctx;
          const list = frame.locator('main#list');
          const filter = await frame.locator('#q').boundingBox();
          let shortened = 0;
          let dragged = 0;
          for (const [scroll, part] of [[0, 0.8], [40, 0.5], [95, 0.2], [150, 0.5]]) {
            await page.mouse.move(filter.x + 5, filter.y + 5);
            await waitFor('no tooltip', async () => !(await tooltipState(frame)).open, 3_000);
            const box = await list.boundingBox();
            // The point nearest `part` of the way down the list that has a row's own tooltip, not a pill's.
            const at = await list.evaluate((el, [top, part]) => {
              el.scrollTop = top;
              const r = el.getBoundingClientRect();
              const x = r.width * 0.4;
              const y = Math.round(el.clientHeight * part);
              for (let d = 0; d < el.clientHeight; d++) {
                for (const dy of [y + d, y - d]) {
                  const row = dy > 0 && dy < el.clientHeight && document.elementFromPoint(r.left + x, r.top + dy)?.closest('[data-tip]');
                  if (row?.matches('.row[data-key]')) return { x, dy, key: row.dataset.key };
                }
              }
            }, [scroll, part]);
            assert(at, `no row shows with the list at ${scroll}`);
            await page.mouse.move(box.x + at.x, box.y + at.dy, { steps: 3 });
            await waitFor('the row\'s tooltip', async () => (await tooltipState(frame)).open, 5_000);
            const d = await frame.evaluate(() => {
              const { element: tip, shown } = window.__sessionsTooltip;
              const s = getComputedStyle(tip);
              const [t, r] = [tip.getBoundingClientRect(), shown().getBoundingClientRect()];
              const lines = (tip.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)) / parseFloat(s.lineHeight);
              return { key: shown().dataset.key, view: innerHeight, tip: [t.top, t.bottom], row: [r.top, r.bottom], lines, more: tip.scrollHeight > tip.clientHeight + 1 };
            });
            const where = JSON.stringify({ scroll, at, ...d });
            assert(d.key === at.key && (d.tip[0] >= d.row[1] || d.tip[1] <= d.row[0]), `the tooltip is over its row: ${where}`);
            assert(d.tip[0] >= 0 && d.tip[1] <= d.view && Math.abs(d.lines - Math.round(d.lines)) < 0.05, `the tooltip is cut: ${where}`);
            if (d.more) {
              shortened++;
              // Dragging its scroll bar scrolls it on, and the wheel over it reaches the end of its text. No "…" is left, and
              // the tooltip keeps its place and size.
              const { box: tip } = await tooltipState(frame);
              await page.mouse.move(tip.x + 20, tip.y + tip.height / 2, { steps: 3 });
              const read = () => frame.evaluate(() => {
                const { element: tip, shown } = window.__sessionsTooltip;
                const end = document.createRange();
                end.setStart(tip.firstChild, tip.firstChild.length - 1);
                end.setEnd(tip.firstChild, tip.firstChild.length);
                const [t, e] = [tip.getBoundingClientRect(), end.getBoundingClientRect()];
                const s = getComputedStyle(tip);
                const lines = (tip.scrollHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)) / parseFloat(s.lineHeight);
                return { key: shown()?.dataset.key, dots: Number(s.webkitLineClamp) < lines - 0.5, end: e.top >= t.top && e.bottom <= t.bottom, top: tip.scrollTop, max: tip.scrollHeight - tip.clientHeight, bar: tip.offsetWidth - tip.clientWidth - 2 };
              });
              const before = await read();
              assert(before.dots && !before.end, `a shortened tooltip does not end in "…": ${JSON.stringify(before)}`);
              // The scroll bar first, in steps: taking the "…" away must not stop the scroll under way at its first step. A
              // tooltip of two lines has only a few pixels of bar between the arrow buttons, too little to drag.
              if (d.lines > 2.5) {
                dragged++;
                assert(before.bar > 4, `a shortened tooltip has no scroll bar to drag: ${JSON.stringify(before)}`);
                // The thumb starts under the bar's arrow button, which is as high as the bar is wide.
                const [barX, barY] = [tip.x + tip.width - 1 - before.bar / 2, tip.y + 1 + before.bar + 6];
                await page.mouse.move(barX, barY, { steps: 3 });
                await page.mouse.down();
                const tops = [];
                for (let i = 1; i <= 8; i++) {
                  await page.mouse.move(barX, barY + ((tip.y + tip.height - 2 - barY) * i) / 8);
                  await page.waitForTimeout(50);
                  tops.push(Math.round((await read()).top));
                }
                await page.mouse.up();
                const now = await read();
                assert(now.top > now.max * 0.8 && now.key === at.key, `the drag of the scroll bar stopped early: ${JSON.stringify({ tops, ...now })}`);
                await page.mouse.move(tip.x + 20, tip.y + tip.height / 2, { steps: 3 });
                await page.mouse.wheel(0, -1_000);
                await waitFor('the tooltip at its top again', async () => (await read()).top === 0, 3_000);
              }
              await page.mouse.wheel(0, 1_000);
              const after = await waitFor('the end of the tooltip\'s text', async () => { const r = await read(); return r.end ? r : undefined; }, 3_000);
              assert(after.key === at.key && !after.dots, `the scrolled tooltip still hides text: ${JSON.stringify(after)}`);
              const { box: now } = await tooltipState(frame);
              assert(['x', 'y', 'width', 'height'].every((k) => Math.abs(now[k] - tip[k]) < 0.5), `the tooltip changed when scrolled: ${JSON.stringify([tip, now])}`);
              await page.mouse.move(box.x + at.x, box.y + at.dy, { steps: 3 });
            }
            await page.mouse.down();
            await page.mouse.up();
            await itemPanel(ctx, at.key);
          }
          assert(shortened, 'every tooltip had room for all of it, so nothing was tested');
          assert(dragged, 'no shortened tooltip was tall enough to drag its scroll bar');
        }, dir, 'SA-1');
      } finally {
        await removeOtherVault(dir);
      }
    },
  },
  {
    name: 'vault-no-folder',
    prompt: 'E2E vault no folder',
    async run(ctx) {
      await withSetting(ctx, FOLDER, undefined, async () => {
        const frame = await vaultView(ctx);
        await waitFor('the no-folder state', async () => /No agent vault folder is set/.test(await frame.$eval(PAGE, (el) => el.textContent)), 15_000);
        assert(!(await frame.isVisible('#q')), 'the filter shows with no vault');
        // The welcome (SA-452): Pick Vault Folder… first. Not clicked: it opens the OS folder dialog; the activation test
        // covers what it writes. Create Agent Vault… beside it is the vault-create area's.
        const pick = await frame.$('[data-action="pickFolder"]');
        assert(pick && (await pick.isVisible()), 'no Pick Vault Folder… button');
        assert(/Pick Vault Folder…/.test(await pick.textContent()), `the pick button says ${await pick.textContent()}`);
        assert(await frame.isVisible('[data-action="pickFolder"] + [data-action="createVault"]'), 'no Create Agent Vault… button beside it');
        await frame.click('[data-action="openSetting"]');
        const settings = ctx.page.locator('.settings-editor');
        await settings.waitFor({ state: 'visible', timeout: 10_000 });
        await waitFor('the Settings editor to show the folder setting', async () => /Agent Vault.*Folder/s.test((await settings.innerText().catch(() => '')) || ''), 10_000).catch(async () => {
          throw new Error(`the Settings editor shows: ${((await settings.innerText().catch(() => '')) || '').slice(0, 300)}`);
        });
      });
    },
  },
  {
    name: 'vault-not-a-vault',
    prompt: 'E2E vault not a vault',
    async run(ctx) {
      const dir = path.join(ctx.s.dir, 'vault-view-not-a-vault');
      mkdirSync(dir, { recursive: true });
      try {
        await withSetting(ctx, FOLDER, dir, async () => {
          const frame = await vaultView(ctx);
          await waitFor('the not-a-vault state, with the reason', async () => {
            const text = await frame.$eval(PAGE, (el) => el.textContent);
            return /The agent vault is not open/.test(text) && text.includes('is not a vault: it has no items folder');
          }, 15_000).catch(async () => {
            throw new Error(`the view says: ${(await frame.$eval(PAGE, (el) => el.textContent)).replace(/\s+/g, ' ').trim()}`);
          });
          assert(await frame.isVisible('[data-action="openSetting"]'), 'no Open Setting button');
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'vault-open-item',
    prompt: 'E2E vault open item',
    async run(ctx) {
      await withVault(ctx, async (frame) => {
        await frame.click('.row[data-key="DEMO-4"]');
        await itemPanel(ctx, 'DEMO-4');
        assert((await tabs(ctx, 'DEMO-4').count()) === 1, 'DEMO-4 has no single panel tab');
        assert((await tabs(ctx, 'DEMO-4.md').count()) === 0, 'the item file opened in an editor');
        // The same row again reveals that tab; another row opens a panel of its own.
        await frame.click('.row[data-key="DEMO-4"]');
        await new Promise((r) => setTimeout(r, 500));
        assert((await tabs(ctx, 'DEMO-4').count()) === 1, 'a second click opened a second DEMO-4 tab');
        await frame.click('.row[data-key="DEMO-7"]');
        const seven = await itemPanel(ctx, 'DEMO-7');
        assert((await seven.$eval('.summary', (el) => el.textContent)) === 'E2E vault stuck thing', 'DEMO-7\'s panel shows another summary');
        assert((await tabs(ctx, 'DEMO-4').count()) === 1 && (await tabs(ctx, 'DEMO-7').count()) === 1, 'each item does not have its own tab');
      });
    },
  },
  {
    name: 'vault-item-command',
    prompt: 'E2E vault item command',
    async run(ctx) {
      await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
        await openItemFromPalette(ctx, 'demo-8');
        const frame = await itemPanel(ctx, 'DEMO-8');
        assert((await frame.$eval('.chip.status', (el) => el.textContent.trim())) === 'In review', 'DEMO-8 is not in review');
        // A key that names nothing opens nothing, and says so.
        await openItemFromPalette(ctx, 'DEMO-99');
        await waitFor('the no-such-item warning', async () => /The agent vault has no item DEMO-99\./.test(await toastText(ctx)), 15_000).catch(async () => {
          throw new Error(`the toasts say: ${await toastText(ctx)}`);
        });
        assert((await tabs(ctx, 'DEMO-99').count()) === 0, 'a panel opened for DEMO-99');
      });
    },
  },
  {
    name: 'vault-search-words',
    prompt: 'E2E vault search words',
    async run(ctx) {
      await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
        const input = await openItemSearch(ctx);
        // Words out of order: the open item comes before the closed one that has the lower key.
        await input.fill('thing FINISHED vault');
        await becomes('the items with every word', () => searchKeys(ctx), ['DEMO-2', 'DEMO-1']);
        const [first] = await searchList(ctx);
        for (const part of ['E2E vault follows the finished thing', 'To do', 'Demo work']) assert(first.text.includes(part), `DEMO-2's row says "${first.text}", without "${part}"`);
        await input.press('Enter');
        const frame = await itemPanel(ctx, 'DEMO-2');
        assert((await frame.$eval('.summary', (el) => el.textContent)) === 'E2E vault follows the finished thing', "DEMO-2's panel shows another summary");
        await waitForKeyboard(ctx, () => frame, "DEMO-2's panel to have the keyboard", Date.now(), 10_000);
      });
    },
  },
  {
    name: 'vault-search-key',
    prompt: 'E2E vault search key',
    async run(ctx) {
      await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
        // The full key first, though DEMO-1 is done and longer keys start with it.
        let input = await openItemSearch(ctx);
        await input.fill('demo-1');
        await waitFor('DEMO-1 first, then DEMO-10', async () => same((await searchKeys(ctx)).slice(0, 2), ['DEMO-1', 'DEMO-10']), 15_000).catch(async () => {
          throw new Error(`the rows are ${JSON.stringify(await searchKeys(ctx))}`);
        });
        // Part of a key: by number, with no closed item before an open one. VS Code's own sort would put DEMO-1 first.
        await input.fill('demo-');
        await waitFor('DEMO-2 first', async () => (await searchKeys(ctx))[0] === 'DEMO-2', 10_000).catch(async () => {
          throw new Error(`the rows are ${JSON.stringify(await searchKeys(ctx))}`);
        });
        const shown = await searchList(ctx);
        const open = shown.filter((r) => !/Done|Disregarded/.test(r.text)).map((r) => r.key);
        assert(open.length > 3 && same(shown.slice(0, open.length).map((r) => r.key), open), `a closed item is among the open ones: ${JSON.stringify(shown)}`);
        assert(same(open, [...open].sort(byNumber)), `the open items are not by number: ${JSON.stringify(open)}`);
        await input.fill('demo-1');
        await input.press('Enter');
        await itemPanel(ctx, 'DEMO-1');
        // With another item in front, choosing it again brings its tab back.
        await openItemFromPalette(ctx, 'DEMO-7');
        await itemPanel(ctx, 'DEMO-7');
        input = await openItemSearch(ctx);
        await input.fill('demo-1');
        await input.press('Enter');
        await itemPanel(ctx, 'DEMO-1');
        assert((await tabs(ctx, 'DEMO-1').count()) === 1, 'choosing DEMO-1 again opened a second tab');
      });
    },
  },
  {
    name: 'vault-search-list-changes',
    prompt: 'E2E vault search list changes',
    async run(ctx) {
      const write = (fn) => withOutsideWriter(ctx.s, fn);
      const keys = [];
      try {
        await write(async (svc) => {
          for (const n of ['one', 'two', 'three']) keys.push((await svc.createItem({ project: 'DEMO', summary: `E2E vault kept row ${n}` })).key);
        });
        const [one, two, three] = keys;
        const on = async () => (await searchList(ctx)).filter((r) => r.focused).map((r) => r.key);
        await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
          const input = await openItemSearch(ctx);
          await input.fill('kept row');
          await becomes('the three items, the last made first', () => searchKeys(ctx), [three, two, one]);
          await input.press('ArrowDown');
          await becomes('the second row to be the one', on, [two]);
          // Another item changes and moves up: the user stays on theirs.
          await write((svc) => svc.updateItem(one, { summary: 'E2E vault kept row one again' }));
          await becomes('the changed item first', () => searchKeys(ctx), [one, three, two], 15_000);
          await becomes('the user to stay on their row', on, [two]);
          // Theirs goes: they are on none, and Enter opens nothing.
          await write((svc) => svc.deleteItem(two, false));
          await becomes('the deleted item to go', () => searchKeys(ctx), [one, three], 15_000);
          await becomes('no row to be the one', on, []);
          await input.press('Enter');
          await new Promise((r) => setTimeout(r, 1_000));
          assert(await input.isVisible(), 'Enter on no row closed the box');
          assert((await tabs(ctx, 'E2E vault kept row').count()) === 0, 'Enter on no row opened an item');
          await pickRow(ctx, three);
          await itemPanel(ctx, three);
        });
      } finally {
        await write(async (svc) => {
          for (const k of keys) if (svc.read((v) => v.hasItem(k))) await svc.deleteItem(k, false);
        });
      }
    },
  },
  {
    name: 'vault-search-closed-and-archived',
    prompt: 'E2E vault search closed and archived',
    async run(ctx) {
      await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
        let input = await openItemSearch(ctx);
        await input.fill('dropped');
        await becomes('the disregarded item', () => searchKeys(ctx), ['DEMO-6']);
        assert((await searchList(ctx))[0].text.includes('Disregarded'), "DEMO-6's row does not say it is disregarded");
        await pickRow(ctx, 'DEMO-6');
        await itemPanel(ctx, 'DEMO-6');
        // An archived project's item is not found by its words, only by its key.
        input = await openItemSearch(ctx);
        await input.fill('archived thing');
        await becomes('nothing found', () => searchKeys(ctx), ['No item matches "archived thing"']);
        await input.press('Enter');
        await input.fill('arc-1');
        await becomes("the archived project's item", () => searchKeys(ctx), ['ARC-1']);
        const [row] = await searchList(ctx);
        assert(/archived project/.test(row.text), `ARC-1's row says "${row.text}"`);
        await input.press('Enter');
        await itemPanel(ctx, 'ARC-1');
      });
    },
  },
  {
    name: 'vault-item-fields-and-handoff',
    prompt: 'E2E vault item fields and handoff',
    async run(ctx) {
      await withVault(ctx, async (view) => {
        await view.click('.row[data-key="DEMO-4"]');
        const frame = await itemPanel(ctx, 'DEMO-4');
        const chip = (sel) => frame.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
        assert(JSON.stringify(await chip('.chip.type')) === '["Task"]', `type: ${await chip('.chip.type')}`);
        assert(JSON.stringify(await chip('.chip.status')) === '["In progress"]', `status: ${await chip('.chip.status')}`);
        assert(JSON.stringify(await chip('.chip.prio')) === '["High"]', `priority: ${await chip('.chip.prio')}`);
        assert(JSON.stringify(await chip('.chip.assignee')) === '["ext-worker@e2e-branch"]', `assignee: ${await chip('.chip.assignee')}`);
        assert(JSON.stringify(await chip('.chip.label')) === '["e2e-label"]', `labels: ${await chip('.chip.label')}`);
        assert(JSON.stringify(await chip('.chip.category')) === '["ui"]', `category: ${await chip('.chip.category')}`);
        assert(JSON.stringify(await chip('.chip.reporter')) === '["user"]', `reporter: ${await chip('.chip.reporter')}`);
        // Each field has its name. The dates are in the page's own language, with the date as the file has it in the tooltip.
        assert(JSON.stringify(await chip('.field dt')) === JSON.stringify(['Status', 'Priority', 'Assignee', 'Reporter', 'Category', 'Start', 'Due', 'Updated', 'Labels']), `the fields are ${await chip('.field dt')}`);
        const due = await frame.$eval('.f-due .chip', (el) => ({ text: el.textContent.trim(), tip: el.dataset.tip, want: new Date(2027, 0, 15).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) }));
        assert(due.text === due.want && due.tip === 'Due date: 2027-01-15', `due: ${JSON.stringify(due)}`);
        assert((await chip('.eyebrow .key')).join() === 'DEMO-4', 'the key is not above the title');
        const tip = await frame.$eval('.chip.assignee', (el) => el.dataset.tip);
        assert(tip === 'Assignee: ext-worker@e2e-branch', `the assignee tooltip is ${tip}`);

        // The pinned card is the latest HANDOFF, by its author and text; the older one is marked in the list.
        const pinned = await frame.$eval('.pinned', (el) => ({ author: el.querySelector('.author').textContent, text: el.querySelector('.md').textContent, time: el.querySelector('time')?.dataset.tip ?? el.querySelector('time')?.getAttribute('datetime') }));
        assert(pinned.author === 'ext-worker@e2e-branch', `the pinned author is ${pinned.author}`);
        assert(!/HANDOFF/.test(pinned.text), 'the pinned text says HANDOFF again under its title');
        assert(/State: second synthetic handoff/.test(pinned.text) && /Next step: none/.test(pinned.text), `the pinned text is ${pinned.text}`);
        assert(/^\d{4}-\d{2}-\d{2}T/.test(pinned.time ?? ''), `the pinned time's tooltip is ${pinned.time}`);
        const comments = await frame.$$eval('.comment', (els) => els.map((e) => [e.querySelector('.author').textContent, e.querySelector('.tag')?.textContent ?? '']));
        assert(
          JSON.stringify(comments) ===
            JSON.stringify([['ext-worker@e2e-older', 'HANDOFF (earlier)'], ['reviewer', ''], ['ext-worker@e2e-branch', 'HANDOFF'], ['orchestrator', '']]),
          `the comments are ${JSON.stringify(comments)}`,
        );
        // The pinned card comes before the description.
        const order = await frame.$$eval('.pinned, [data-section]', (els) => els.map((e) => e.dataset.section ?? 'pinned'));
        assert(order[0] === 'pinned' && order[1] === 'description', `the page order is ${order}`);

        // The description: heading, list, code block, and the image as a link.
        const desc = '[data-section="description"] .md';
        assert((await frame.$eval(`${desc} h2`, (el) => el.textContent)) === 'What this is', 'no heading');
        assert((await frame.$$(`${desc} li`)).length === 2, 'no list');
        assert(/const synthetic = true;/.test(await frame.$eval(`${desc} .code-block code`, (el) => el.textContent)), 'no code block');
        assert(!(await frame.$(`${desc} img`)), 'an image was drawn');
        assert(/a synthetic shot/.test(await frame.$eval(`${desc} a.md-image`, (el) => el.textContent)), 'the image is not a link');
      });
    },
  },
  {
    name: 'vault-item-related',
    prompt: 'E2E vault item related',
    async run(ctx) {
      await withVault(ctx, async (view) => {
        await view.click('.row[data-key="DEMO-4"]');
        const frame = await itemPanel(ctx, 'DEMO-4');
        const rows = (section) =>
          frame.$$eval(`[data-section="${section}"] [data-rel]`, (els) => els.map((e) => [e.dataset.rel, e.querySelector('.rstatus').textContent.trim(), e.querySelector('.met, .unmet')?.textContent.trim() ?? '']));
        assert(JSON.stringify(await rows('dependsOn')) === '[["DEMO-1","Done","Met"]]', `Depends on: ${JSON.stringify(await rows('dependsOn'))}`);
        assert(JSON.stringify(await rows('dependents')) === '[["DEMO-3","To do",""]]', `Needed by: ${JSON.stringify(await rows('dependents'))}`);
        assert(JSON.stringify(await rows('children')) === '[["DEMO-14","To do",""]]', `Children: ${JSON.stringify(await rows('children'))}`);
        assert(JSON.stringify(await rows('backlinks')) === '[["DEMO-8","In review",""]]', `Linked from: ${JSON.stringify(await rows('backlinks'))}`);
        const itemLinks = await frame.$$eval('[data-section="links"] .link.t-item', (els) => els.map((e) => [e.querySelector('.ltext').textContent, e.querySelector('.rstatus').textContent]));
        const kinds = await frame.$$eval('[data-section="links"] .lkind', (els) => els.map((e) => e.textContent));
        assert(kinds.join() === 'Web,Web,File,File,File,Folder,Item,Item,Note,Outlook', `the links' kinds are ${kinds}`);
        assert(JSON.stringify(itemLinks) === '[["DEMO-7","Blocked"],["DEMO-13","no such item"]]', `item links: ${JSON.stringify(itemLinks)}`);

        // A dependency opens its own panel.
        await frame.click('[data-section="dependsOn"] [data-rel="DEMO-1"]');
        const one = await itemPanel(ctx, 'DEMO-1');
        assert((await one.$eval('.chip.status', (el) => el.textContent.trim())) === 'Done', 'DEMO-1 is not done');

        // The child's parent chip, and a dependency that names nothing.
        await view.click('.row[data-key="DEMO-11"]');
        const eleven = await itemPanel(ctx, 'DEMO-11');
        const gone = await eleven.$eval('[data-section="dependsOn"] [data-rel="DEMO-12"]', (el) => [el.tagName, el.querySelector('.rstatus').textContent.trim(), el.querySelector('.unmet')?.textContent.trim()]);
        assert(JSON.stringify(gone) === '["DIV","no such item","Waiting"]', `DEMO-12 shows as ${JSON.stringify(gone)}`);
      });
    },
  },
  {
    name: 'vault-item-links',
    prompt: 'E2E vault item links',
    async run(ctx) {
      const files = linkDir(ctx.s);
      await withVault(ctx, async (view) => {
        await view.click('.row[data-key="DEMO-4"]');
        let frame = await itemPanel(ctx, 'DEMO-4');
        const since = () => events(ctx.s).length;
        const after = (n) => events(ctx.s).slice(n);
        const click = async (i) => {
          const n = since();
          await frame.click(`button[data-link="${i}"]`);
          return n;
        };
        const decided = (n, target) => waitFor(`the open decision for ${target}`, () => after(n).find((e) => e.event === 'vault-open' && e.target === target), 10_000);

        // A URL is recorded instead of opened.
        let n = await click(LINK.url);
        await waitFor('the URL to be recorded', () => after(n).find((e) => e.event === 'vault-open-external' && e.url === 'https://example.com/e2e-link'), 10_000);
        // A command: URL is refused by core's allowlist.
        n = await click(LINK.command);
        assert((await decided(n, 'command:workbench.action.quit')).ok === false, 'the command: link was allowed');
        // An executable, and a stream of it, are refused, with no tab.
        n = await click(LINK.exe);
        assert((await decided(n, path.join(files, 'evil.exe'))).ok === false, 'evil.exe was allowed');
        n = await click(LINK.stream);
        assert((await decided(n, `${path.join(files, 'evil.exe')}::$DATA`)).ok === false, 'the stream was allowed');
        await new Promise((r) => setTimeout(r, 300));
        assert(!after(n).some((e) => e.event === 'vault-open-external'), 'a refused link was opened');
        assert((await tabs(ctx, 'evil.exe').count()) === 0, 'evil.exe opened in a tab');
        // A folder is shown in the file manager (recorded).
        n = await click(LINK.folder);
        await waitFor('the folder to be revealed', () => after(n).find((e) => e.event === 'reveal-log' && e.file === files), 10_000);
        // A link inside the description goes through the same URL rule.
        n = since();
        await frame.click('[data-section="description"] .md a[href="https://example.com/e2e-description"]');
        await waitFor('the description link to be recorded', () => after(n).find((e) => e.event === 'vault-open-external' && e.url === 'https://example.com/e2e-description'), 10_000);
        // A note and an Outlook id open nothing.
        assert(!(await frame.$(`button[data-link="${LINK.note}"]`)) && !(await frame.$(`button[data-link="${LINK.outlook}"]`)), 'a note or Outlook link is a button');

        // The file opens in an editor tab; then back to the panel, whose item link opens DEMO-7's.
        await click(LINK.notes);
        await tabs(ctx, 'notes.md').first().waitFor({ state: 'visible', timeout: 10_000 });
        await tabs(ctx, 'DEMO-4').first().click();
        frame = await itemPanel(ctx, 'DEMO-4');
        await frame.click(`button[data-link="${LINK.item}"]`);
        await itemPanel(ctx, 'DEMO-7');
      });
    },
  },
  {
    // VS Code's script around the page opens a clicked link too, whatever the page did with the click (SA-635).
    name: 'vault-item-markdown-links',
    prompt: 'E2E vault item markdown links',
    async run(ctx) {
      // VS Code opens a localhost link without asking first. It opens a vscode-insider: one too, which the vault's rule refuses.
      const WEB = 'http://localhost:9/e2e-';
      const REFUSED = 'vscode-insider://e2e/';
      const text = (where) => `A [web](${WEB}${where}) link and a [refused](${REFUSED}${where}) one.`;
      await withThrowaway(ctx, 'E2E vault markdown links', { description: text('description') }, async (frame, key) => {
        await withOutsideWriter(ctx.s, (svc) => svc.addComment(key, text('comment'), 'e2e-commenter'));
        await frame.waitForSelector('[data-section="comments"] .md a[href]', { timeout: 15_000 });
        await withOpensRecorded(ctx, async (opened) => {
          const check = async (where, url, how, act) => {
            const n = events(ctx.s).length;
            const before = (await opened()).length;
            await act(await frame.waitForSelector(`${where} a[href="${url}"]`, { timeout: 10_000 }));
            const after = () => events(ctx.s).slice(n);
            const allowed = url.startsWith(WEB);
            await waitFor(`the panel's decision on ${url} (${how})`, () => after().some((e) => e.event === 'vault-open' && e.target === url), 10_000);
            await new Promise((r) => setTimeout(r, 1500));
            const decided = after().filter((e) => e.event === 'vault-open').map((e) => e.ok);
            assert(decided.length === 1 && decided[0] === allowed, `${how} on ${url}: the panel decided ${JSON.stringify(decided)}`);
            const byPanel = after().filter((e) => e.event === 'vault-open-external').map((e) => e.url);
            const byCode = (await opened()).slice(before);
            const asked = await ctx.page.locator('.monaco-dialog-box').allTextContents();
            assert(!byCode.length && !asked.length, `${how} on ${url}: VS Code opened ${JSON.stringify(byCode)} as well, and asked ${JSON.stringify(asked)}; the panel opened ${JSON.stringify(byPanel)}`);
            assert(byPanel.join() === (allowed ? url : ''), `${how} on ${url}: the panel opened ${JSON.stringify(byPanel)}`);
          };
          for (const [where, name] of [['[data-section="description"] .md', 'description'], ['[data-section="comments"] .md', 'comment']]) {
            for (const url of [`${WEB}${name}`, `${REFUSED}${name}`]) {
              await check(where, url, 'a click', (a) => a.click());
              await check(where, url, 'a Ctrl+click', (a) => a.click({ modifiers: ['Control'] }));
              await check(where, url, 'Enter', (a) => a.press('Enter'));
            }
          }
        });
      });
    },
  },
  {
    name: 'vault-item-live',
    prompt: 'E2E vault item live',
    async run(ctx) {
      let key;
      try {
        await withVault(ctx, async (view) => {
          key = await withOutsideWriter(ctx.s, async (svc) => (await svc.createItem({ project: 'DEMO', summary: 'E2E vault panel live item' })).key);
          await waitFor(`${key} in the view`, () => view.$(`.row[data-key="${key}"]`).catch(() => null), 15_000);
          await view.click(`.row[data-key="${key}"]`);
          const frame = await itemPanel(ctx, key);
          assert(!(await frame.$('.pinned')), 'a new item has a pinned HANDOFF');
          await withOutsideWriter(ctx.s, async (svc) => {
            await svc.addComment(key, 'HANDOFF\nState: written while the panel was open');
            await svc.transition(key, 'in_progress');
          });
          await waitFor('the pin and the status chip to update, with no reload', async () => {
            const pin = await frame.$eval('.pinned .md', (el) => el.textContent).catch(() => '');
            const status = await frame.$eval('.chip.status', (el) => el.textContent.trim()).catch(() => '');
            return /written while the panel was open/.test(pin) && status === 'In progress';
          }, 15_000);
          await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false));
          await waitFor('the panel to say the item is gone', async () => new RegExp(`${key} is no longer in the vault`).test(await frame.$eval('#app', (el) => el.textContent).catch(() => '')), 15_000);
          key = undefined;
        });
      } finally {
        if (key) await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false)).catch(() => undefined);
      }
    },
  },
  // ---------- edits (SA-436), each on a throwaway item, each checked on disk ----------
  {
    name: 'vault-item-status',
    prompt: 'E2E vault item status',
    async run(ctx) {
      await withThrowaway(ctx, 'E2E vault status edit', {}, async (frame, key) => {
        // A todo item: the picker offers the workflow's moves from todo, and no In review.
        await frame.click('.chip.status');
        let rows = await pickerRows(ctx, `Move ${key} from To do`);
        assert(JSON.stringify(rows) === JSON.stringify(['In progress', 'Blocked', 'Done', 'Disregarded']), `the moves from To do are ${JSON.stringify(rows)}`);
        await pickRow(ctx, 'In progress');
        await waitFor('the chip and the file to say in progress', async () => (await chipText(frame, 'status')) === 'In progress' && (await onDisk(ctx, key)).status === 'in_progress', 15_000);
        await panelKeyboardOn(ctx, frame, '.chip.status', 'after a status was picked');

        // Another writer moves it while the picker is open: Done writes nothing, and the picker opens from Blocked.
        await frame.click('.chip.status');
        await pickerRows(ctx, `Move ${key} from In progress`);
        await withOutsideWriter(ctx.s, (svc) => svc.transition(key, 'blocked'));
        await pickRow(ctx, 'Done');
        await waitFor('the moved-meanwhile message', async () => new RegExp(`${key} moved to Blocked while the picker was open`).test(await toastText(ctx)), 15_000).catch(async () => {
          throw new Error(`the toasts say: ${await toastText(ctx)}`);
        });
        rows = await pickerRows(ctx, `Move ${key} from Blocked`);
        assert(JSON.stringify(rows) === JSON.stringify(['To do', 'In progress', 'Disregarded']), `the moves from Blocked are ${JSON.stringify(rows)}`);
        await ctx.page.keyboard.press('Escape');
        await new Promise((r) => setTimeout(r, 500));
        assert((await onDisk(ctx, key)).status === 'blocked', 'a move was written after the item moved');
        await panelKeyboardOn(ctx, frame, '.chip.status', 'after Escape in the picker');

        // Enter still down when the chip has the keyboard again picks nothing more.
        const since = Date.now();
        await ctx.page.keyboard.press('Enter');
        await pickerRows(ctx, `Move ${key} from Blocked`);
        await ctx.page.keyboard.press('ArrowDown');
        await holdKey(ctx, 'Enter', 'the chip to say In progress', async () => (await chipText(frame, 'status')) === 'In progress');
        await panelKeyboardOn(ctx, frame, '.chip.status', 'after a pick with Enter held down');
        const edits = itemReport(ctx, since, async () => []).edits();
        assert(edits.length === 1 && (await onDisk(ctx, key)).status === 'in_progress', `with Enter held down the edits were ${JSON.stringify(edits)}`);
        assert(!(await ctx.page.locator('.quick-input-widget').isVisible()), 'Enter held down opened the picker again');

        // A click on another control closes the picker, and the keyboard stays there.
        await frame.click('.chip.status');
        await pickerRows(ctx, `Move ${key} from In progress`);
        await frame.click('[data-toggle="comments"]');
        await waitFor('the picker to close', async () => !(await ctx.page.locator('.quick-input-widget').isVisible()), 10_000);
        await new Promise((r) => setTimeout(r, 500));
        await panelKeyboardOn(ctx, frame, '[data-toggle="comments"]', 'after a click on another control');
      });
    },
  },
  {
    name: 'vault-item-priority-and-labels',
    prompt: 'E2E vault item priority and labels',
    async run(ctx) {
      await withThrowaway(ctx, 'E2E vault priority and labels edit', { labels: ['e2e-keep', 'e2e-old'], description: 'A synthetic line.\n\n'.repeat(80) }, async (frame, key) => {
        await frame.click('.chip.prio');
        await pickerRows(ctx, `Priority of ${key}`);
        await pickRow(ctx, 'High');
        await waitFor('the file to say high', async () => (await onDisk(ctx, key)).priority === 'high', 15_000);
        await waitFor('the chip to say High', async () => (await chipText(frame, 'prio')) === 'High', 15_000);

        await panelKeyboardOn(ctx, frame, '.chip.prio', 'after a priority was picked');

        // A press on the page's scrollbar leaves the keyboard on the chip, so the next picker gives it back too.
        const page = await (await frame.$('html')).boundingBox();
        const { inner, client } = await frame.evaluate(() => ({ inner: window.innerWidth, client: document.documentElement.clientWidth }));
        assert(inner > client, 'the page has no scrollbar to press');
        await ctx.page.mouse.click(page.x + (client + inner) / 2, page.y + 20);
        await panelKeyboardOn(ctx, frame, '.chip.prio', 'after a press on the scrollbar');
        await ctx.page.keyboard.press('Enter');
        await pickerRows(ctx, `Priority of ${key}`);
        await ctx.page.keyboard.press('Escape');
        await panelKeyboardOn(ctx, frame, '.chip.prio', 'after a press on the scrollbar and Escape in the picker');

        // Given up, the keyboard is back on the label's own chip, not on the first label's.
        await frame.focus('[data-label="e2e-old"]');
        await ctx.page.keyboard.press('Enter');
        await pickerRows(ctx, `Labels of ${key}`);
        await new Promise((r) => setTimeout(r, 500));
        await ctx.page.keyboard.press('Escape');
        await panelKeyboardOn(ctx, frame, '[data-label="e2e-old"]', 'after Escape in the labels picker');

        // From that chip: untick its label, tick New label…, and type the new one.
        await ctx.page.keyboard.press('Enter');
        await pickerRows(ctx, `Labels of ${key}`);
        await pickRow(ctx, 'e2e-old');
        await pickRow(ctx, 'New label', { prefix: true });
        await ctx.page.locator('.quick-input-widget .quick-input-box input').first().press('Enter');
        const box = await inputBox(ctx, `New label for ${key}`);
        await box.fill('e2e-new');
        await box.press('Enter');
        await waitFor('the file to have e2e-new and not e2e-old', async () => JSON.stringify((await onDisk(ctx, key)).labels) === '["e2e-keep","e2e-new"]', 15_000).catch(async () => {
          throw new Error(`the labels on disk are ${JSON.stringify((await onDisk(ctx, key)).labels)}`);
        });
        await waitFor('the label chips to follow', async () => JSON.stringify(await frame.$$eval('.chip.label', (els) => els.map((e) => e.textContent.trim()))) === '["e2e-keep","e2e-new"]', 15_000);
        await panelKeyboardOn(ctx, frame, '.chip.add-label', 'after the label whose chip opened the picker was removed');
      });
    },
  },
  {
    name: 'vault-item-assignee-and-summary',
    prompt: 'E2E vault item assignee and summary',
    async run(ctx) {
      await withThrowaway(ctx, 'E2E vault assignee and summary edit', {}, async (frame, key) => {
        // Assign by typing a name.
        await frame.click('.chip.add-assignee');
        await pickerRows(ctx, `Assignee of ${key}`);
        await pickRow(ctx, 'Someone else', { prefix: true });
        const box = await inputBox(ctx, `Assignee of ${key}`);
        await box.fill('e2e-assignee');
        await box.press('Enter');
        await waitFor('the file to name e2e-assignee', async () => (await onDisk(ctx, key)).assignee === 'e2e-assignee', 15_000);
        await waitFor('the assignee chip', async () => (await chipText(frame, 'assignee')) === 'e2e-assignee', 15_000);

        // Unassigned: replacing an assignee asks first. Cancel with Space, still down when the chip has the keyboard again.
        await frame.click('.chip.assignee');
        await pickerRows(ctx, `Assignee of ${key}`);
        await pickRow(ctx, 'Unassigned');
        await (await modal(ctx, `e2e-assignee holds ${key}`)).locator('.monaco-button', { hasText: /^Cancel$/ }).focus();
        await holdKey(ctx, 'Space', 'the assignee chip to have the keyboard', () => hasKeyboardOn(frame, '.chip.assignee'));
        await new Promise((r) => setTimeout(r, 500));
        assert(!(await ctx.page.locator('.quick-input-widget').isVisible()), 'Space held down opened the picker again');

        await frame.click('.chip.assignee');
        await pickerRows(ctx, `Assignee of ${key}`);
        await pickRow(ctx, 'Unassigned');
        const ask = await modal(ctx, `e2e-assignee holds ${key}`);
        await ask.locator('.monaco-button', { hasText: /^Unassign$/ }).click();
        await waitFor('the file to have no assignee', async () => (await onDisk(ctx, key)).assignee === undefined, 15_000);
        // A question asked just after a picker closed can leave the keyboard on the webview's outer frame (SA-516).
        await waitForKeyboard(ctx, () => frame, 'the panel to have the keyboard back after the question', Date.now(), 10_000);
        await panelKeyboardOn(ctx, frame, '.chip.add-assignee', 'after the item was unassigned');

        // The summary, inline: Enter saves; a second edit, Escape, saves nothing.
        await frame.dblclick('h1.summary');
        await frame.fill('.summary-input', 'E2E vault summary edited inline');
        await frame.press('.summary-input', 'Enter');
        await waitFor('the file to have the new summary', async () => (await onDisk(ctx, key)).summary === 'E2E vault summary edited inline', 15_000);
        await waitFor('the heading to follow', async () => (await frame.$eval('h1.summary', (el) => el.textContent).catch(() => '')) === 'E2E vault summary edited inline', 15_000);
        await frame.dblclick('h1.summary');
        await frame.fill('.summary-input', 'E2E vault summary not kept');
        await frame.press('.summary-input', 'Escape');
        await new Promise((r) => setTimeout(r, 500));
        assert(!(await frame.$('.summary-input:not([hidden])').then((e) => e && e.isVisible())), 'the summary editor stayed open');
        assert((await onDisk(ctx, key)).summary === 'E2E vault summary edited inline', 'Escape saved the summary');

        // The user goes elsewhere, and the keyboard stays there. A click in the side bar closes the picker.
        const view = await vaultView(ctx);
        await frame.click('.chip.add-assignee');
        await pickerRows(ctx, `Assignee of ${key}`);
        await asAPersonWould();
        await view.click('#q');
        await waitFor('a click in the side bar to close the picker', async () => !(await quickInput(ctx).isVisible()), 5_000);
        await new Promise((r) => setTimeout(r, 1_200));
        assert(await hasKeyboardOn(view, '#q'), `the panel took the keyboard from the side bar: ${JSON.stringify(await focusState(ctx, Date.now()))}`);

        // So does a click in an editor beside the panel.
        await runCommand(ctx, 'File: New Untitled Text File');
        await textEditor(ctx).waitFor({ state: 'visible', timeout: 10_000 });
        await runCommand(ctx, 'View: Move Editor into Right Group');
        await waitFor('the editor beside the panel', async () => (await ctx.page.locator('.part.editor .editor-group-container').count()) === 2, 10_000);
        // The new editor hid the panel for a moment, so its page is a new one.
        const beside = await itemPanel(ctx, key);
        await beside.click('.chip.add-assignee');
        await pickerRows(ctx, `Assignee of ${key}`);
        await asAPersonWould();
        await clickEditor(ctx);
        await waitFor('a click in the editor to close the picker', async () => !(await quickInput(ctx).isVisible()), 5_000);
        await staysInEditor(ctx, beside, 'after a click in it closed the picker');
      });
    },
  },
  {
    name: 'vault-item-description',
    prompt: 'E2E vault item description',
    async run(ctx) {
      await withThrowaway(ctx, 'E2E vault description edit', { description: 'The first synthetic text' }, async (frame, key) => {
        // Edit, see the preview, save.
        await editDescription(ctx, frame, 'markdown');
        assert((await frame.inputValue('.desc-input')) === 'The first synthetic text', 'the editor did not start from the description');
        await frame.fill('.desc-input', '## E2E heading\n\nSome synthetic text.');
        await waitFor('the preview to draw the heading', async () => (await frame.$eval('.desc-preview h2', (el) => el.textContent).catch(() => '')) === 'E2E heading', 10_000);
        // Save with Enter held down: it types nothing in the box, and does not open the editor again.
        await frame.$eval('.desc-input', (el) => el.addEventListener('input', () => (el.dataset.e2eTyped = 'yes')));
        const box = await frame.$('.desc-input');
        await frame.focus('[data-editor="save-description"]');
        await holdKey(ctx, 'Enter', 'the description to be saved', async () => (await onDisk(ctx, key)).description.startsWith('## E2E heading'));
        assert(!(await box.evaluate((el) => el.dataset.e2eTyped)), 'Enter held down on Save typed in the text box');
        await waitFor('the file to have the new description', async () => (await onDisk(ctx, key)).description === '## E2E heading\n\nSome synthetic text.', 15_000);
        await waitFor('the editor to close and the description to show', async () => !(await frame.$('.desc-editor')) && (await frame.$eval('[data-section="description"] .md h2', (el) => el.textContent).catch(() => '')) === 'E2E heading', 15_000);

        // Another writer changes it while it is being edited: the draft survives the live redraw, the text on disk shows
        // under it, and Save asks before overwriting.
        await frame.click('[data-edit="description"]');
        await frame.fill('.desc-input', 'My synthetic draft');
        await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: 'Written by a synthetic agent' }));
        await waitFor('the text on disk to show under the editor', async () => /Written by a synthetic agent/.test(await frame.$eval('.on-disk', (el) => el.textContent).catch(() => '')), 15_000);
        assert((await frame.inputValue('.desc-input')) === 'My synthetic draft', 'the live update lost the draft');
        // Cancel gives the keyboard back to the text box, whether Save was a key or the button.
        const question = () => modal(ctx, `${key}'s description changed on disk while you were editing it`);
        for (const [how, press] of [['Ctrl+Enter', () => frame.press('.desc-input', 'Control+Enter')], ['Save', () => frame.click('[data-editor="save-description"]')]]) {
          await press();
          const asked = await question();
          await asked.locator('.monaco-button', { hasText: /^Cancel$/ }).click();
          await asked.waitFor({ state: 'hidden', timeout: 10_000 });
          await panelKeyboardOn(ctx, frame, '.desc-input', `after ${how} and Cancel`);
        }
        // The key that chose Cancel, still down when the box has the keyboard again, types nothing.
        for (const held of ['Enter', 'Space']) {
          await frame.click('[data-editor="save-description"]');
          await (await question()).locator('.monaco-button', { hasText: /^Cancel$/ }).focus();
          await holdKey(ctx, held, 'the text box to have the keyboard', () => hasKeyboardOn(frame, '.desc-input'));
          const draft = await frame.inputValue('.desc-input');
          assert(draft === 'My synthetic draft', `${held} held down on Cancel made the draft ${JSON.stringify(draft)}`);
        }
        await ctx.page.keyboard.press('Control+End');
        await ctx.page.keyboard.type('!');
        await waitFor('the typing to land in the draft', async () => (await frame.inputValue('.desc-input')) === 'My synthetic draft!', 5_000);
        await frame.click('[data-editor="save-description"]');
        const ask = await question();
        await ask.locator('.monaco-button', { hasText: /^Overwrite$/ }).click();
        await waitFor('the file to have the draft', async () => (await onDisk(ctx, key)).description === 'My synthetic draft!', 15_000);
        await panelKeyboardOn(ctx, frame, '[data-edit="description"]', 'after the draft was saved');

        // Escape still down after it closed the Command Palette does not throw a summary's draft away.
        await frame.dblclick('h1.summary');
        await frame.fill('.summary-input', 'E2E vault summary draft');
        await ctx.page.keyboard.press('F1');
        const palette = ctx.page.locator('.quick-input-widget');
        await palette.waitFor({ state: 'visible', timeout: 10_000 });
        await waitFor('the panel to lose the keyboard', () => frame.evaluate(() => !document.hasFocus()), 5_000);
        await holdKey(ctx, 'Escape', 'the panel to have the keyboard', () => frame.evaluate(() => document.hasFocus()));
        const kept = await frame.$eval('.summary-input', (el) => el.value).catch(() => null);
        assert(kept === 'E2E vault summary draft', `Escape held down on the Command Palette left the draft as ${JSON.stringify(kept)}`);
      });
    },
  },
  ...itemLookScenarios(),
  ...descriptionEditorScenarios(),
  ...commentScenarios(),
  ...timelineScenarios(),
  ...otherVaultScenarios(),
  ...sessionLinkScenarios(),
  ...startWorkerScenarios(),
  ...workerWorktreeScenarios(),
  ...vaultTabScenarios(),
  ...vaultCardScenarios(),
  ...vaultEditScenarios(),
  ...historyScenarios(),
  ...vaultRowEditScenarios(),
  ...vaultDragScenarios(),
  ...vaultRankScenarios(),
  ...vaultFilterScenarios(),
];

// ---------- the item panel's look (SA-663) ----------

/** The panel as drawn: its width, what sticks out of it, the fields' columns, the titles' and headings' sizes, the frames. */
const panelLook = (frame) =>
  frame.evaluate(() => {
    const room = document.documentElement.clientWidth;
    const all = (sel) => [...document.querySelectorAll(sel)];
    const box = (el) => el.getBoundingClientRect();
    const size = (el) => parseFloat(getComputedStyle(el).fontSize);
    const edge = (el) => ({ px: parseFloat(getComputedStyle(el).borderTopWidth), color: getComputedStyle(el).borderTopColor });
    const [status, priority] = ['status', 'priority'].map((f) => box(document.querySelector(`.f-${f}`)));
    // A probe, since a variable's own value need not be written as a computed colour is.
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--vscode-contrastBorder, transparent)';
    const contrast = getComputedStyle(probe).color;
    probe.remove();
    return {
      width: innerWidth,
      sideways: document.documentElement.scrollWidth > room,
      out: all('.page *').filter((e) => box(e).right > room + 1 && !e.closest('pre') && !e.parentElement.closest('.md table')).map((e) => e.className || e.tagName),
      columns: status.top === priority.top ? 2 : 1,
      title: Math.min(...all('.sec-header .label').map(size)),
      heading: Math.max(0, ...all('.md :is(h1, h2, h3, h4)').map(size)),
      contrast,
      frames: all('.sec:not([data-section="comments"]) > .sec-body, .pinned').map((e) => ({ of: e.parentElement.dataset.section ?? 'pinned', ...edge(e) })),
      // A row after the first has a line over it, in whichever section it is.
      lines: all('.rel + .rel, .link + .link').map((e) => edge(e)),
      button: edge(document.querySelector('[data-editor="send-comment"]')),
    };
  });

/** Resizes the window until the panel's page is `width` px wide. */
async function setPanelWidth(ctx, frame, width) {
  const now = () => frame.evaluate(() => innerWidth);
  for (let i = 0; i < 6 && Math.abs((await now()) - width) > 2; i++) {
    const was = await now();
    await ctx.app.evaluate(({ BrowserWindow }, more) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win.isMaximized()) win.unmaximize();
      const [w, h] = win.getContentSize();
      win.setContentSize(Math.round(w + more), h);
    }, width - was);
    await waitFor('the panel to take its new width', async () => (await now()) !== was, 5_000).catch(() => undefined);
    await settle(300);
  }
  const is = await now();
  assert(Math.abs(is - width) <= 2, `the panel is ${is} px wide, not ${width}`);
}

function itemLookScenarios() {
  return [
    {
      // A full item and a nearly empty one, in three themes at three widths: named fields, a frame per section, titles
      // larger than any heading in the text, and nothing past the edge. Then each control with the keyboard alone.
      name: 'vault-item-look',
      prompt: 'E2E vault item look',
      async run(ctx) {
        const size = await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
        const text = '# A first heading\n\nSome `code`.\n\n## A second one\n\n```js\nconst synthetic = "a line of code that is longer than a narrow panel has room for, so it scrolls in its own box";\n```';
        const cells = (name) => `| ${Array.from({ length: 20 }, (_, i) => name(i + 1)).join(' | ')} |`;
        const full = {
          description: `${text}\n\n${cells((i) => `H${i}`)}\n${cells(() => '---')}\n${cells((i) => `cell${i}`)}`,
          type: 'subtask',
          parent: 'DEMO-4',
          assignee: 'ext-worker@a-synthetic-branch-name-that-is-longer-than-its-column-has-room-for',
          reporter: 'user',
          category: 'ui',
          labels: ['e2e-one', 'e2e-two', 'e2e-a-label-that-is-almost-as-long-as-one-is-allowed-to-be'],
          startDate: '2026-12-14',
          dueDate: '2027-01-15',
          cadence: 'weekly',
          estimate: 5,
          dependsOn: ['DEMO-1', 'DEMO-7'],
        };
        const looks = async (frame, key, isFull) => {
          const check = async (theme) => {
            for (const width of [1200, 920, 480]) {
              await setPanelWidth(ctx, frame, width);
              const d = await panelLook(frame);
              const where = `${key}, ${theme}, ${width} px: ${JSON.stringify(d)}`;
              assert(!d.sideways && !d.out.length, `something runs over sideways: ${where}`);
              assert(d.columns === (width > 640 ? 2 : 1), `the fields have the wrong number of columns: ${where}`);
              assert(d.heading < d.title && (d.heading > 0) === isFull, `a heading in the text is as large as a section's title: ${where}`);
              assert(d.frames.length === (isFull ? 5 : 2) && [...d.frames, ...d.lines].every((e) => e.px > 0 && !isClear(e.color)), `a frame or a line is missing: ${where}`);
              if (isFull) assert(d.lines.length === 3, `not every row has a line before it: ${where}`);
              if (theme === 'high contrast') {
                const real = [...d.frames.filter((e) => e.of !== 'pinned'), ...d.lines];
                assert(!isClear(d.contrast) && real.every((e) => e.color === d.contrast) && d.button.px > 0 && !isClear(d.button.color), `an edge does not show: ${where}`);
              }
            }
          };
          await frame.click('[data-toggle="history"]');
          await waitFor('History to be read', () => frame.$('[data-section="history"] .sec-body > .none:not(.reading)').catch(() => null), 15_000);
          await check('dark');
          await inTheme(ctx, frame, 'Default Light Modern', 'vscode-light', () => check('light'));
          await inHighContrast(ctx, frame, () => check('high contrast'));
        };
        try {
          await withThrowaway(ctx, 'E2E vault look of a nearly empty item', {}, (frame, key) => looks(frame, key, false));
          await withThrowaway(ctx, 'E2E vault look of a full item', full, async (frame, key) => {
            await withOutsideWriter(ctx.s, async (svc) => {
              await svc.addLink(key, { type: 'url', target: 'https://example.com/a-synthetic-address-with-a-long-path/that-goes-on/for-a-while', label: 'a label that is far longer than most of the labels that a link has' });
              await svc.addLink(key, { type: 'outlook', target: 'AAMkAGSyntheticId'.repeat(12) });
              await svc.addLink(key, { type: 'note', target: 'A synthetic note' });
              await svc.addComment(key, `HANDOFF\nState: synthetic\n\n${text}`, full.assignee);
            });
            await waitFor('the links and the pinned HANDOFF', async () => (await frame.$$('.link')).length === 3 && !!(await frame.$('.pinned')), 15_000);
            await looks(frame, key, true);

            // Still 480 px wide: the table is wider than its frame, and the keyboard scrolls it to its last cell.
            const table = '[data-section="description"] .md table';
            const past = () => frame.$eval(table, (el) => Math.round([...el.querySelectorAll('td')].pop().getBoundingClientRect().right - el.getBoundingClientRect().right));
            const hidden = await past();
            assert(hidden > 20, `the wide table fits its frame, so scrolling it would show nothing: ${hidden}`);
            await frame.focus(table);
            await waitFor('the arrow key to scroll the last cell into the frame', async () => {
              if ((await past()) <= 1) return true;
              await ctx.page.keyboard.press('ArrowRight');
              return false;
            }, 15_000);

            // Each field that can be changed has a control in view, which opens with Enter and has the keyboard again after.
            const picker = ctx.page.locator('.quick-input-widget');
            for (const [sel, opened, mark] of [
              ['.chip.status', null, '.edit-hint'],
              ['.chip.prio', null, '.edit-hint'],
              ['.chip.assignee', null, '.edit-hint'],
              ['.chip.add-label', null, '.codicon-add'],
              ['[data-edit="summary"]', '.summary-input', '.codicon-edit'],
              ['[data-edit="description"]', '.desc-editor', '.codicon-edit'],
            ]) {
              const shown = await frame.$eval(`${sel} ${mark}`, (el) => {
                const r = el.getBoundingClientRect();
                return r.width > 5 && r.height > 5 && Number(getComputedStyle(el).opacity) * Number(getComputedStyle(el.parentElement).opacity) >= 0.5;
              });
              assert(shown, `${sel} does not show that it can be changed`);
              await frame.focus(sel);
              await ctx.page.keyboard.press('Enter');
              if (opened) await frame.waitForSelector(opened, { timeout: 10_000 });
              else await picker.waitFor({ state: 'visible', timeout: 10_000 });
              await settle(500);
              await ctx.page.keyboard.press('Escape');
              await panelKeyboardOn(ctx, frame, sel, `after ${sel} was opened with Enter and left with Escape`);
            }

            // Edit goes away with the section's text, and comes back with it.
            await frame.click('[data-toggle="description"]');
            assert(!(await frame.$('[data-edit="description"]')) && !(await frame.$('[data-section="description"] .sec-body')), 'Edit or the text shows in a closed section');
            await frame.click('[data-toggle="description"]');
            assert(await frame.isVisible('[data-edit="description"]'), 'Edit did not come back');

            await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false));
            await waitFor('the panel to say the item is gone', () => frame.$('.is-gone .gone').catch(() => null), 15_000);
            assert(!(await frame.$('[data-edit]')) && (await frame.$$('.stale .field')).length > 5, 'an item that is gone can be edited, or shows no fields');
          });
        } finally {
          await ctx.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), size);
        }
      },
    },
  ];
}

// ---------- the comments' timeline (SA-664) ----------

/** A made-up thread: [author, time, body, what its row says: role, sentence, icon or letter, number, tag]. A row right
 *  after another by the same author on the same day has no role, icon or number (SA-665). */
const THREAD = (() => {
  const one = 'ext-worker@e2e-first-synthetic-branch';
  const two = 'ext-worker@e2e-second-synthetic-branch-with-a-name-longer-than-a-narrow-panel-has-room-for';
  const cells = (name) => `| ${Array.from({ length: 20 }, (_, i) => name(i + 1)).join(' | ')} |`;
  const table = `${cells((i) => `H${i}`)}\n${cells(() => '---')}\n${cells((i) => `cell${i}`)}`;
  const handoff = (n) => `HANDOFF\nState: synthetic handoff ${n}\nDone this session:\n- one thing\n- another, which goes on\n  here\nNext step: none\nOpen questions: none\nBranch/PR: a synthetic branch`;
  return [
    ['orchestrator', '2026-11-03T12:00:00.000Z', 'User, in chat: "Show the waiting part." The row comes later.', ['orchestrator', 'recorded what the user said', 'compass', '', '']],
    [one, '2026-11-03T12:10:00.000Z', `PLAN\n\n# Approach\nA synthetic approach.\n\n## Cards\n${table}\n\n\`\`\`js\nconst synthetic = true;\n\`\`\``, ['ext-worker', 'wrote a plan', 'tools', '1', '']],
    ['orchestrator', '2026-11-03T12:20:00.000Z', 'PLAN: approved with one change.\n\n- Hide it under 10 seconds.', ['orchestrator', 'approved the plan', 'compass', '', '']],
    [one, '2026-11-03T12:30:00.000Z', 'PR #12 is open. CI is running.', ['ext-worker', 'commented', 'tools', '1', '']],
    [one, '2026-11-03T12:40:00.000Z', handoff(1), ['', 'handed off', '', '', 'HANDOFF (earlier)']],
    ['reviewer', '2026-11-04T12:00:00.000Z', 'REVIEW: changes needed\n\n1. A synthetic point.', ['reviewer', 'asked for changes', 'law', '', '']],
    ['perf-auditor@nightly', '2026-11-04T12:10:00.000Z', 'Measured: 3 ms more.', ['perf-auditor', 'commented', 'P', '', '']],
    [two, '2026-11-04T12:20:00.000Z', handoff(2), ['ext-worker', 'handed off', 'tools', '2', 'HANDOFF']],
    ['reviewer', '2026-11-04T12:30:00.000Z', 'REVIEW: approve\n\nThe point is fixed.', ['reviewer', 'reviewed it as ready', 'law', '', '']],
    ['user', '2026-11-04T12:40:00.000Z', 'Looks right to me.', ['user', 'commented', 'person', '', '']],
    ['reviewer', '2026-11-04T12:50:00.000Z', 'Review of the plan: ready', ['reviewer', 'reviewed the plan as ready', 'law', '', '']],
    ['reviewer', '2026-11-04T12:55:00.000Z', 'Review of the plan: changes needed', ['', 'asked for changes to the plan', '', '', '']],
    // An invisible direction mark first, and a long time that can't be read; then a name that is only a space.
    ['\u200fzeta', `2026-11-04T12:56:00.${'1'.repeat(180)}+99:99`, 'An odd name and time.', ['\u200fzeta', 'commented', 'Z', '', '']],
    [' ', '2026-11-04T12:58:00.000Z', 'A name of one space.', ['', 'commented', '?', '', '']],
    ['release-manager', '2026-11-06T12:00:00.000Z', 'Released in v0.9.12.', ['release-manager', 'released it', 'package', '', '']],
  ];
})();

/**
 * Adds a thread of [author, time, body, …] to an item. The service stamps a comment with the time it is added, so the
 * times are put in the file, and names the service would not take.
 */
async function addThread(ctx, key, thread) {
  await withOutsideWriter(ctx.s, async (svc) => {
    for (const [author, , body] of thread) await svc.addComment(key, body, author.trim() || 'blank');
  });
  const file = path.join(vaultDir(ctx.s), 'items', `${key}.md`);
  let n = 0;
  let a = 0;
  const dated = readFileSync(file, 'utf8')
    .replace(/^(\s+at: ).*$/gm, (_all, at) => `${at}${JSON.stringify(thread[n++][1])}`)
    .replace(/^(\s+- author: ).*$/gm, (_all, by) => `${by}${JSON.stringify(thread[a++][0])}`);
  assert(n === thread.length && a === n, `${n} times and ${a} names in the file, not ${thread.length}`);
  writeFileSync(file, dated);
}

/** What each comment's row says, in order, with the days between them. */
const timelineRows = (frame) =>
  frame.$$eval('.thread > *', (els) =>
    els.map((e) => {
      const text = (sel) => e.querySelector(sel)?.textContent.trim() ?? '';
      if (e.classList.contains('day')) return e.textContent.trim();
      const icon = [...(e.querySelector('.mark .codicon')?.classList ?? [])].find((c) => c.startsWith('codicon-'));
      return [text('.role'), text('.says'), icon?.slice(8) ?? text('.mark b'), text('.nth'), text('.tag')];
    }),
  );

/** The timeline as drawn: what sticks out, the marks on their line, the edges, and the text that is in view. */
const timelineLook = (frame) =>
  frame.evaluate(() => {
    const all = (sel) => [...document.querySelectorAll(sel)];
    const room = document.documentElement.clientWidth;
    const css = (el, pseudo) => getComputedStyle(el, pseudo);
    const box = (el) => el.getBoundingClientRect();
    const thread = document.querySelector('.thread');
    const line = css(thread, '::before');
    const x = box(thread).left + parseFloat(line.left) + parseFloat(line.width) / 2;
    const edges = (sel) => all(sel).map((e) => ({ px: parseFloat(css(e).borderTopWidth), color: css(e).borderTopColor, style: css(e).borderTopStyle }));
    return {
      width: innerWidth,
      sideways: document.documentElement.scrollWidth > room,
      out: all('[data-section="comments"] *').filter((e) => box(e).right > room + 1 && !e.closest('pre') && !e.parentElement.closest('.md table')).map((e) => e.className || e.tagName),
      line: { width: line.width, color: line.backgroundColor },
      offLine: [
        ...all('.thread .mark, .composer-head .mark').map((e) => box(e).left + box(e).width / 2),
        // A pseudo-element has no box to ask for; its border is outside its width unless it is sized by the border.
        ...all('.day').map((e) => {
          const c = css(e, '::before');
          return box(e).left + parseFloat(c.left) + parseFloat(c.width) / 2 + (c.boxSizing === 'border-box' ? 0 : parseFloat(c.borderLeftWidth));
        }),
      ].filter((mid) => Math.abs(mid - x) > 1).length,
      marks: edges('.comment:not(.joined) .mark, .composer-head .mark'),
      dots: all('.joined .mark').map((e) => ({ width: box(e).width, color: css(e).backgroundColor })),
      chosen: all('.who-chip').map((e) => ({ on: e.getAttribute('aria-pressed') === 'true', background: css(e).backgroundColor, border: css(e).borderTopColor })),
      colors: new Set(all('.comment .mark').map((e) => css(e).borderTopColor)).size,
      tags: edges('.tag.handoff'),
      latest: edges('.is-latest .comment-body'),
      // Each time is at the right end of a line of its row's head, clear of the sentence.
      times: all('.comment time').filter((e) => Math.abs(box(e).right - box(e.closest('.comment')).right) > 1).length,
      heading: Math.max(...all('.comment .md :is(h1, h2, h3, h4)').map((e) => parseFloat(css(e).fontSize))),
      title: parseFloat(css(document.querySelector('[data-section="comments"] .sec-header .label')).fontSize),
    };
  });

/** A comment far longer than one is shown at first, with a link in each paragraph. */
const longText = (name) => Array.from({ length: 30 }, (_, i) => `${name}, line ${i}, with [a link](https://example.com/${i}).`).join('\n\n');

function timelineScenarios() {
  return [
    {
      // Every role and kind of comment on one item: its mark, its sentence and its day, in three themes at two widths.
      // Then the composer at the end of the line keeps its draft while an agent writes, and adds the next comment.
      name: 'vault-item-comment-timeline',
      prompt: 'E2E vault item comment timeline',
      async run(ctx) {
        const size = await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
        try {
          await withThrowaway(ctx, 'E2E vault comment timeline', {}, async (frame, key) => {
            await addThread(ctx, key, THREAD);

            const days = await frame.evaluate(
              (ats) => ats.map((at) => new Date(at).toLocaleDateString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' })),
              THREAD.map((c) => c[1]),
            );
            // A time that can't be read stays under the day before it.
            days.forEach((d, i) => { if (d === 'Invalid Date') days[i] = days[i - 1]; });
            const want = THREAD.flatMap((c, i) => (days[i] === days[i - 1] ? [c[3]] : [days[i], c[3]]));
            assert(want.length === THREAD.length + 3, 'the thread does not cover three days');
            await waitFor('the timeline', async () => JSON.stringify(await timelineRows(frame)) === JSON.stringify(want), 15_000).catch(async () => {
              throw new Error(`the timeline is ${JSON.stringify(await timelineRows(frame))}`);
            });

            // A screen reader hears the author, the kind and the whole time; the branch and the hour are drawn.
            const plan = await frame.$eval('.comment[data-comment="1"]', (el, at) => {
              const time = new Date(at);
              return {
                label: el.getAttribute('aria-label'),
                when: time.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
                hour: time.toLocaleString(undefined, { hour: '2-digit', minute: '2-digit' }),
                time: el.querySelector('time').textContent,
                tip: el.querySelector('time').dataset.tip || el.querySelector('time').title,
                whole: time.toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
                where: el.querySelector('.where').textContent,
                text: el.querySelector('.md').textContent.trim(),
                hidden: el.querySelector('.mark').getAttribute('aria-hidden'),
              };
            }, THREAD[1][1]);
            assert(plan.label === `${THREAD[1][0]} wrote a plan, ${plan.when}` && plan.hidden === 'true', `the plan is read as ${JSON.stringify(plan)}`);
            assert(plan.time === plan.hour && plan.tip === plan.whole && plan.tip.startsWith(days[1]) && plan.where === 'e2e-first-synthetic-branch', `the plan's head is ${JSON.stringify(plan)}`);
            assert(plan.text.startsWith('Approach'), `the plan says PLAN again: ${plan.text.slice(0, 40)}`);
            assert(/^State: synthetic handoff 2/.test(await frame.$eval('.is-latest .md', (el) => el.textContent.trim())), 'the HANDOFF says HANDOFF again');

            // In the pinned card and in both HANDOFFs, the lines after the bullets start where the first line does (SA-660).
            const atLeft = async (where) => {
              const drawn = await frame.$$eval('.pinned .md, .is-handoff .md', (els) => els.map((el) => {
                const left = (text) => {
                  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                  while (walk.nextNode()) {
                    const at = walk.currentNode.data.indexOf(text);
                    if (at < 0) continue;
                    const range = document.createRange();
                    range.setStart(walk.currentNode, at);
                    range.setEnd(walk.currentNode, at + text.length);
                    return Math.round(range.getBoundingClientRect().left);
                  }
                  return null;
                };
                return { state: left('State:'), lines: ['Next step:', 'Open questions:', 'Branch/PR:'].map(left), bullets: ['one thing', 'here'].map(left) };
              }));
              assert(
                drawn.length === 3 && drawn.every((d) => d.state !== null && d.lines.every((x) => x === d.state) && d.bullets.every((x) => x > d.state + 5)),
                `a HANDOFF's lines do not start at the left edge: ${where}: ${JSON.stringify(drawn)}`,
              );
            };

            const check = async (theme) => {
              for (const width of [920, 480]) {
                await setPanelWidth(ctx, frame, width);
                const d = await timelineLook(frame);
                const where = `${theme}, ${width} px: ${JSON.stringify(d)}`;
                assert(!d.sideways && !d.out.length, `something runs over sideways: ${where}`);
                assert(d.line.width === '2px' && !isClear(d.line.color) && !d.offLine && d.marks.length === THREAD.length - 1, `a mark is off the line: ${where}`);
                assert([...d.marks, ...d.tags, ...d.latest].every((e) => e.px > 0 && !isClear(e.color)), `an edge is missing: ${where}`);
                assert(d.dots.length === 2 && d.dots.every((e) => e.width === 10 && !isClear(e.color)), `a joined comment has no dot: ${where}`);
                const [on, ...off] = d.chosen;
                assert(on?.on && off.length === 8 && off.every((e) => !e.on && e.border !== on.border && e.background !== on.background), `the button that is on looks like the others: ${where}`);
                assert(d.marks.pop().style === 'dashed' && d.marks.every((e) => e.style === 'solid'), `the composer's mark is not the dashed one: ${where}`);
                assert(d.colors === 6 && d.tags.length === 2 && d.latest.length === 1 && !d.times, `the marks, the tags or the times are wrong: ${where}`);
                assert(d.heading < d.title, `a comment's heading is as large as the section's title: ${where}`);
                await atLeft(`${theme}, ${width} px`);
              }
            };
            await check('dark');
            await inTheme(ctx, frame, 'Default Light Modern', 'vscode-light', () => check('light'));
            await inHighContrast(ctx, frame, () => check('high contrast'));

            // Still 480 px wide: the plan's table is wider than its comment, and the keyboard scrolls it to its last cell.
            const past = () => frame.$eval('.comment .md table', (el) => Math.round([...el.querySelectorAll('td')].pop().getBoundingClientRect().right - el.getBoundingClientRect().right));
            assert((await past()) > 20, 'the wide table fits its comment, so scrolling it would show nothing');
            await frame.focus('.comment .md table');
            await waitFor('the arrow key to scroll the last cell into view', async () => {
              if ((await past()) <= 1) return true;
              await ctx.page.keyboard.press('ArrowRight');
              return false;
            }, 15_000);

            // The composer ends the timeline, and an agent's comment meanwhile leaves the draft and the keyboard in it.
            assert(await frame.$eval('.thread', (el) => el.nextElementSibling?.classList.contains('comment-composer')), 'the composer is not after the timeline');
            const head = await frame.$eval('.composer-head', (el) => [el.querySelector('.role').textContent, el.querySelector('.new').textContent, !!el.querySelector('.codicon-person')]);
            const lefts = await frame.$$eval('.composer-head .role, .comment-input', (els) => els.map((e) => Math.round(e.getBoundingClientRect().left)));
            assert(lefts.length === 2 && lefts[0] === lefts[1], `the composer's name is not over its box: ${lefts}`);
            assert(JSON.stringify(head) === '["user","new comment",true]', `the composer's head is ${JSON.stringify(head)}`);
            await frame.fill('.comment-input', 'A synthetic draft');
            await withOutsideWriter(ctx.s, (svc) => svc.addComment(key, 'Written meanwhile', 'constructor'));
            const last = async () => (await timelineRows(frame)).pop();
            await waitFor("the agent's comment, by a role with no mark of its own", async () => JSON.stringify(await last()) === '["constructor","commented","C","",""]', 15_000);
            assert((await frame.inputValue('.comment-input')) === 'A synthetic draft', 'the draft was lost');
            await panelKeyboardOn(ctx, frame, '.comment-input', "after an agent's comment");
            await frame.press('.comment-input', 'Control+Enter');
            await waitFor('the comment at the end of the timeline, and the box empty', async () => JSON.stringify(await last()) === '["user","commented","person","",""]' && (await frame.inputValue('.comment-input')) === '', 15_000);
          });
        } finally {
          await ctx.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), size);
        }
      },
    },
    {
      // A long comment shows its start and opens with the keyboard; what is open and what is being read stay through a
      // new HANDOFF, which is pinned above, and through the tab being hidden.
      name: 'vault-item-comment-fold',
      prompt: 'E2E vault item comment fold',
      async run(ctx) {
        const { keyboard } = ctx.page;
        await withThrowaway(ctx, 'E2E vault comment fold', {}, async (first, key) => {
          let frame = first;
          const on = (minute) => `2026-11-03T12:${minute}:00.000Z`;
          await addThread(ctx, key, [
            ['reviewer', on('00'), longText('one')],
            ['orchestrator', on('10'), 'A short one'],
            ['ext-worker@e2e-branch', on('20'), `HANDOFF\n${longText('handoff')}`],
            ['reviewer', on('30'), `${longText('two')}\n\n${longText('two again')}`],
            ['orchestrator', on('40'), longText('three')],
          ]);
          const folds = () => frame.$$eval('.comment', (els) => els.map((e) => e.querySelector('.fold-toggle')?.getAttribute('aria-expanded') ?? ''));
          const say = async (what, want) =>
            waitFor(what, async () => JSON.stringify(await folds()) === JSON.stringify(want), 15_000).catch(async () => {
              throw new Error(`${what}: the comments are ${JSON.stringify(await folds())}`);
            });
          await say('the long comments to be folded, and only those', ['false', '', 'false', 'false', 'false']);
          const drawn = await frame.$eval('[data-comment="0"]', (el) => {
            const box = el.querySelector('.fold');
            const button = el.querySelector('.fold-toggle');
            return { text: button.textContent, of: button.getAttribute('aria-controls') === box.id, shown: box.offsetHeight, whole: box.firstElementChild.offsetHeight, em: parseFloat(getComputedStyle(box).fontSize) };
          });
          assert(drawn.text === 'Show the whole comment' && drawn.of && Math.abs(drawn.shown - 13 * drawn.em) <= 1 && drawn.whole > 18 * drawn.em, `the long comment is ${JSON.stringify(drawn)}`);
          const pinned = await frame.$eval('.pinned', (el) => ({ last: el.querySelector('.md > :last-child').getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom, hidden: el.querySelectorAll('.fold, .under-fold').length }));
          assert(pinned.last && !pinned.hidden, `the pinned HANDOFF is folded: ${JSON.stringify(pinned)}`);

          // Tab goes over the links in view and on to the control, never to one that is folded away.
          await frame.focus('[data-comment="0"] a');
          for (let i = 0; !(await frame.evaluate(() => !!document.activeElement?.matches('.fold-toggle'))); i++) {
            assert(i < 12, 'Tab did not reach the control');
            const past = await frame.evaluate(() => document.activeElement.getBoundingClientRect().bottom - document.activeElement.closest('.fold').getBoundingClientRect().bottom);
            assert(past <= 1, `the keyboard is on a link ${past} px under the fold`);
            await keyboard.press('Tab');
          }
          await frame.focus('[data-comment="3"] .fold-toggle');
          await keyboard.press('Enter');
          await say('Enter to open the fourth comment', ['false', '', 'false', 'true', 'false']);
          await panelKeyboardOn(ctx, frame, '[data-comment="3"] .fold-toggle', 'after it opened a comment');
          assert((await frame.$eval('[data-comment="3"] .fold-toggle', (el) => el.textContent)) === 'Show less', 'the control does not offer to fold it again');

          // Reading in the middle of it, a longer HANDOFF is pinned above.
          const top = () => frame.$eval('[data-comment="3"] .md', (el) => el.getBoundingClientRect().top);
          await frame.evaluate(() => window.scrollBy(0, document.querySelector('[data-comment="3"] .md').getBoundingClientRect().top + 200));
          const before = await top();
          assert(Math.abs(before + 200) <= 1, `the page did not scroll into the comment: ${before}`);
          await withOutsideWriter(ctx.s, (svc) => svc.addComment(key, `HANDOFF\n${longText('newer')}\n\n${longText('and longer')}`, 'ext-worker@e2e-other'));
          await say('the new HANDOFF, with the fourth comment still open', ['false', '', 'false', 'true', 'false', 'false']);
          assert(Math.abs((await top()) - before) <= 1, `the comment being read moved from ${before} to ${await top()}`);
          await settle();

          await openItemFromPalette(ctx, 'DEMO-1');
          await itemPanel(ctx, 'DEMO-1');
          await tabs(ctx, key).first().click();
          frame = await itemPanel(ctx, key);
          await say('the tab to come back with the fourth comment open', ['false', '', 'false', 'true', 'false', 'false']);
          await waitFor('the comment to be where it was', async () => Math.abs((await top()) - before) <= 1, 10_000).catch(async () => {
            throw new Error(`the tab came back with the comment at ${await top()}, not ${before}`);
          });

          // Folded from its end, its start comes back into view, and the control keeps the keyboard.
          await frame.$eval('[data-comment="3"] .fold-toggle', (el) => { el.scrollIntoView({ block: 'end' }); el.focus({ preventScroll: true }); });
          assert((await top()) < 0, 'the open comment fits the window, so folding it would show nothing');
          await keyboard.press('Enter');
          await say('Enter to fold it again', ['false', '', 'false', 'false', 'false', 'false']);
          await panelKeyboardOn(ctx, frame, '[data-comment="3"] .fold-toggle', 'after it folded a comment');
          assert((await top()) >= 0, `the folded comment starts ${await top()} px from the top of the window`);
        });
      },
    },
    {
      // A new width wraps the text anew and folds comments. The line being read stays where it is in the window: made
      // narrow and wide again, twice, by Ctrl+B, with the tab hidden and shown, and when the width changes while it is
      // hidden, with a HANDOFF pinned above it meanwhile too, and after the text being read changed while it was hidden.
      name: 'vault-item-new-width',
      prompt: 'E2E vault item new width',
      async run(ctx) {
        const size = await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
        try {
          await withThrowaway(ctx, 'E2E vault new width', {}, async (first, key) => {
            let frame = first;
            const wide = (name, n) => Array.from({ length: n }, (_, i) => `${name}, line ${i}, ${'with some more words to wrap '.repeat(6)}`).join('\n\n');
            // The short ones are folded only in a narrow panel.
            await addThread(ctx, key, [3, 3, 16, 3].map((n, i) => [i % 2 ? 'reviewer' : 'orchestrator', `2026-11-03T12:${i}0:00.000Z`, wide(`Comment ${i}`, n)]));
            const comments = (n = 4) => waitFor(`the ${n} comments`, async () => (await frame.$$('.comment')).length === n, 15_000);
            await comments();
            const folds = (want) => waitFor(`the folded comments to be ${want}`, async () => (await frame.$$eval('.comment', (els) => els.map((e) => !!e.querySelector('.folded')).join())) === want, 5_000);
            await setPanelWidth(ctx, frame, 920);
            await folds('false,false,true,false');
            await frame.click('[data-comment="2"] .fold-toggle');

            const line = '[data-comment="2"] .md > p:nth-child(9)';
            const top = (sel) => frame.$eval(sel, (el) => el.getBoundingClientRect().top);
            await frame.evaluate((sel) => window.scrollBy(0, document.querySelector(sel).getBoundingClientRect().top - 20), line);
            await settle(200);
            const before = await top(line);
            assert(Math.abs(before - 20) <= 1, `the page did not scroll to the line: it is at ${before}`);
            const start = await top('[data-comment="2"]');
            const stays = async (what) => {
              await settle();
              const now = await top(line);
              assert(Math.abs(now - before) <= 2, `${what}, the line being read moved from ${before} to ${now}`);
            };
            for (const time of ['', ' again']) {
              await setPanelWidth(ctx, frame, 480);
              await folds('true,true,false,true');
              await stays(`made narrow${time}`);
              assert(start - (await top('[data-comment="2"]')) > 100, 'the text above the line did not get longer');
              await setPanelWidth(ctx, frame, 920);
              await folds('false,false,false,false');
              await stays(`made wide${time}`);
            }

            // The side bar hidden and shown from the panel: a key right before the new width that is not scrolling.
            await setPanelWidth(ctx, frame, 480);
            for (const what of ['', ' again']) {
              const was = await frame.evaluate(() => innerWidth);
              await ctx.page.keyboard.press('Control+b');
              await waitFor('Ctrl+B to change the width of the panel', async () => Math.abs((await frame.evaluate(() => innerWidth)) - was) > 100, 5_000);
              await stays(`Ctrl+B pressed${what}`);
            }
            await setPanelWidth(ctx, frame, 920);
            await stays('made wide after Ctrl+B');

            /** Hides the tab, runs `meanwhile`, gives the panel a width, and shows the tab, with `n` comments. */
            const hidden = async (width, n = 4, meanwhile = () => undefined) => {
              await openItemFromPalette(ctx, 'DEMO-1');
              const other = await itemPanel(ctx, 'DEMO-1');
              await meanwhile();
              await setPanelWidth(ctx, other, width);
              await tabs(ctx, key).first().click();
              frame = await itemPanel(ctx, key);
              await comments(n);
            };
            await hidden(480);
            await stays('made narrow while hidden');
            await hidden(480);
            await stays('hidden and shown at one width');
            await hidden(920);
            await stays('made wide while hidden');
            await hidden(480, 5, async () => {
              await withOutsideWriter(ctx.s, (svc) => svc.addComment(key, `HANDOFF\n${wide('Pinned', 7)}`, 'ext-worker@e2e-branch'));
              await settle(1_000);
            });
            assert(await frame.$('.pinned'), 'the HANDOFF is not pinned');
            await stays('made narrow while hidden, with a HANDOFF pinned above');

            // The text being read is another one when the tab is shown: the first new width goes by the line that is at the
            // top then, not by the one from before.
            await setPanelWidth(ctx, frame, 920);
            const has = (text) => waitFor(`"${text}" in the description`, () => frame.evaluate((t) => !!document.querySelector('[data-section="description"]')?.textContent.includes(t), text), 15_000);
            await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: wide('Text', 40) }));
            await has('Text, line 39,');
            await frame.evaluate(() => window.scrollBy(0, document.querySelector('[data-section="description"] .md > p:nth-child(30)').getBoundingClientRect().top - 20));
            await settle(400);
            await hidden(920, 5, async () => {
              await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: `${wide('Added', 2)}\n\n${wide('Text', 40)}` }));
              // A live update once the tab is shown would note the place, and hide the fault.
              await settle(5_000);
            });
            await has('Added, line 1,');
            await settle(1_000);
            const shown = await frame.evaluate(() => {
              window.lineRead = [...document.querySelectorAll('[data-section="description"] .md > p')].find((e) => e.getBoundingClientRect().top >= -1);
              return { text: window.lineRead.textContent.slice(0, 14), top: window.lineRead.getBoundingClientRect().top };
            });
            assert(shown.top < 100 && /^Text, line 2\d,/.test(shown.text), `the tab came back to another place: "${shown.text}" at ${shown.top}`);
            await setPanelWidth(ctx, frame, 480);
            await settle();
            const narrowed = await frame.evaluate(() => (window.lineRead.isConnected ? window.lineRead.getBoundingClientRect().top : null));
            assert(narrowed !== null, 'the page was redrawn, so the check says nothing');
            assert(Math.abs(narrowed - shown.top) <= 2, `made narrow after the text changed while hidden, the line being read moved from ${shown.top} to ${narrowed}`);
          });
        } finally {
          await ctx.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), size);
        }
      },
    },
    {
      // The formatted editor comes a moment after the tab is shown again. The paragraph being typed in, far into a long
      // draft, is then where it was in the window, at one width and at a new one, and so is a comment under the editor.
      name: 'vault-item-long-draft-place',
      prompt: 'E2E vault item long draft place',
      async run(ctx) {
        const size = await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
        const wide = (name, n) => Array.from({ length: n }, (_, i) => `${name}, line ${i}, ${'with some more words to wrap '.repeat(6)}`).join('\n\n');
        try {
          await withThrowaway(ctx, 'E2E vault long draft place', { description: wide('Text', 40) }, async (first, key) => {
            let frame = first;
            // Long enough below the editor for the page to scroll with no editor in it.
            await addThread(ctx, key, [0, 1, 2, 3].map((i) => [i % 2 ? 'reviewer' : 'orchestrator', `2026-11-03T12:${i}0:00.000Z`, wide(`Comment ${i}`, 6)]));
            await waitFor('the comments', async () => (await frame.$$('.comment')).length === 4, 15_000);
            await setPanelWidth(ctx, frame, 920);
            const top = (sel) => frame.$eval(sel, (el) => el.getBoundingClientRect().top);
            const put = async (sel, y) => {
              await frame.evaluate(([q, n]) => window.scrollBy(0, document.querySelector(q).getBoundingClientRect().top - n), [sel, y]);
              await settle(200);
              const is = await top(sel);
              assert(Math.abs(is - y) <= 1, `the page did not scroll to ${sel}: it is at ${is}`);
              return is;
            };
            /** Hides the tab, gives the panel a width, and shows the tab, which must have `sel` where it was. */
            const stays = async (what, sel, before, width) => {
              await openItemFromPalette(ctx, 'DEMO-1');
              await setPanelWidth(ctx, await itemPanel(ctx, 'DEMO-1'), width);
              await tabs(ctx, key).first().click();
              frame = await itemPanel(ctx, key);
              await waitFor('the draft in the formatted editor', () => frame.$(`${RICH} > p:nth-child(40)`), 15_000);
              await settle();
              const now = await top(sel);
              assert(Math.abs(now - before) <= 2, `${what}, moved from ${before} to ${now}`);
            };
            await editDescription(ctx, frame, 'formatted');
            const line = `${RICH} > p:nth-child(30)`;
            await put(line, 200);
            await frame.click(line);
            await ctx.page.keyboard.type('Typed ');
            const before = await put(line, 40);
            await stays('the paragraph typed in, with the tab hidden and shown', line, before, 920);
            assert((await frame.$eval(line, (el) => el.textContent)).includes('Typed '), 'the draft lost what was typed');
            await stays('the paragraph, with the panel made narrow while hidden', line, before, 480);
            await stays('the paragraph, with the panel made wide while hidden', line, before, 920);
            const comment = '[data-comment="1"] .md';
            await stays('a comment under the editor', comment, await put(comment, 60), 920);
            await frame.click('[data-editor="cancel-description"]');
            await waitFor('the editor to close', async () => !(await frame.$('.desc-editor')), 10_000);
          });
        } finally {
          await ctx.app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h), size);
        }
      },
    },
    {
      // One role's comments at a time, chosen with the keyboard, with those in a row by one author joined by what is
      // shown; the choice stays through a redraw and the tab being hidden, and gives way to the user's own comment.
      name: 'vault-item-comment-roles',
      prompt: 'E2E vault item comment roles',
      async run(ctx) {
        const { keyboard } = ctx.page;
        await withThrowaway(ctx, 'E2E vault comment roles', {}, async (first, key) => {
          let frame = first;
          const one = 'ext-worker@e2e-one';
          const two = 'ext-worker@e2e-two';
          await addThread(ctx, key, [
            [one, '2026-11-03T12:00:00.000Z', 'Comment 0'],
            [one, '2026-11-03T12:10:00.000Z', longText('Comment 1')],
          ]);
          // Each comment shown, by its place in the item, with a j when it is joined to the one before it.
          const shown = () => frame.$$eval('.comment', (els) => els.map((e) => `${e.dataset.comment}${e.querySelector('.author') ? '' : 'j'}`).join(' '));
          const chips = () => frame.$$eval('.who-chip', (els) => els.map((e) => `${e.querySelector('.name').textContent} ${e.querySelector('.n').textContent}${e.getAttribute('aria-pressed') === 'true' ? '*' : ''}`).join(', '));
          const say = async (what, comments, buttons) =>
            waitFor(what, async () => (await shown()) === comments && (await chips()) === buttons, 15_000).catch(async () => {
              throw new Error(`${what}: the comments are "${await shown()}" and the buttons "${await chips()}"`);
            });
          await say('two comments of one role, joined, with no buttons', '0 1j', '');
          const file = path.join(vaultDir(ctx.s), 'items', `${key}.md`);
          const alone = readFileSync(file, 'utf8');
          await withOutsideWriter(ctx.s, async (svc) => {
            await svc.addComment(key, 'Comment 2', 'reviewer');
            await svc.addComment(key, 'Comment 3', one);
            await svc.addComment(key, 'Comment 4', two);
          });
          const at = ['12:00', '12:10', '12:20', '12:30', '12:40'];
          let n = 0;
          writeFileSync(file, readFileSync(file, 'utf8').replace(/^(\s+at: ).*$/gm, (_all, is) => `${is}"2026-11-03T${at[n++]}:00.000Z"`));
          await say('the buttons, now that two roles have commented', '0 1j 2 3 4', 'Everyone 5*, ext-worker 4, reviewer 1');
          assert((await frame.getAttribute('.who-bar', 'aria-label')) === 'Show comments by', 'the buttons are not named as a group');

          await frame.focus('[data-who=""]');
          await keyboard.press('Tab');
          await keyboard.press('Enter');
          await say('only the workers, joined by what is shown', '0 1j 3j 4', 'Everyone 5, ext-worker 4*, reviewer 1');
          await panelKeyboardOn(ctx, frame, '[data-who="ext-worker"]', 'after a role was chosen');

          // A redraw with the filter on: another role's comment only counts, and one on a new day starts a new block.
          await withOutsideWriter(ctx.s, async (svc) => {
            await svc.addComment(key, 'Comment 5', 'reviewer');
            await svc.addComment(key, 'Comment 6', two);
          });
          await say('the agents\' new comments, with the role still chosen', '0 1j 3j 4 6', 'Everyone 7, ext-worker 5*, reviewer 2');
          await panelKeyboardOn(ctx, frame, '[data-who="ext-worker"]', 'after a redraw');

          await openItemFromPalette(ctx, 'DEMO-1');
          await itemPanel(ctx, 'DEMO-1');
          await tabs(ctx, key).first().click();
          frame = await itemPanel(ctx, key);
          await say('the tab to come back with the role chosen', '0 1j 3j 4 6', 'Everyone 7, ext-worker 5*, reviewer 2');

          // The user's own comment shows everyone again, and is in view.
          await frame.fill('.comment-input', 'Comment 7');
          await frame.press('.comment-input', 'Control+Enter');
          await say('the user\'s comment, whatever role was chosen', '0 1j 2 3 4 5 6 7', 'Everyone 8*, ext-worker 5, reviewer 2, user 1');
          await waitFor('the user\'s comment to be in view', () => frame.$eval('[data-comment="7"]', (el) => { const r = el.getBoundingClientRect(); return r.top >= -1 && r.bottom <= innerHeight + 1; }), 5_000);
          await panelKeyboardOn(ctx, frame, '.comment-input', 'after the comment was added');

          // A role with no comments left shows everyone.
          await frame.click('[data-who="reviewer"]');
          await say('only the reviewer, on two days', '2 5', 'Everyone 8, ext-worker 5, reviewer 2*, user 1');
          writeFileSync(file, alone);
          await say('everyone, once the reviewer has no comments', '0 1j', '');
        });
      },
    },
    {
      // What is being read stays where it is in the window while others write: with the keyboard left in the empty comment
      // box, in the description's editor and at its end, and when the tab comes back with History open. Each check first
      // makes sure the page is where the place could be lost.
      name: 'vault-item-reading-place',
      prompt: 'E2E vault item reading place',
      async run(ctx) {
        const dir = await makeBigVault([{ summary: 'Synthetic item 1', status: 'todo' }, { summary: 'Synthetic item 2', status: 'todo' }], ctx.s.dir);
        try {
          await turnOnHistory(dir);
          addCommits(dir, 40, () => 1);
          const lines = (name, n) => Array.from({ length: n }, (_, i) => `${name}, line ${i}`).join('\n\n');
          const write = (fn) => withOutsideWriter(ctx.s, fn, dir);
          await write(async (svc) => {
            await svc.updateItem('SA-1', { description: lines('First', 1) });
            // Long ones and HANDOFFs, for the icons above the comment that is read.
            for (let i = 0; i < 8; i++) {
              const body = i % 3 ? lines(`Comment ${i}`, i % 2 ? 30 : 6) : `HANDOFF\n${lines(`Comment ${i}`, 20)}`;
              await svc.addComment('SA-1', body, i % 2 ? 'reviewer' : 'orchestrator');
            }
          });
          await withSetting(ctx, FOLDER, dir, async () => {
            await openItemFromPalette(ctx, 'SA-1');
            let frame = await itemPanel(ctx, 'SA-1');
            const top = (sel) => frame.evaluate((q) => document.querySelector(q)?.getBoundingClientRect().top ?? null, sel).catch(() => null);
            /** Scrolls until `sel` starts `y` px below the window's top, middle or bottom. */
            const put = async (sel, edge, y) => {
              const off = await frame.evaluate(([q, from, n]) => {
                const want = { top: 0, middle: innerHeight / 2, bottom: innerHeight }[from] + n;
                window.scrollBy(0, document.querySelector(q).getBoundingClientRect().top - want);
                return document.querySelector(q).getBoundingClientRect().top - want;
              }, [sel, edge, y]);
              assert(Math.abs(off) <= 1, `the page did not scroll to ${sel}: it is ${off} px off`);
              await settle(200);
            };
            const comments = (n) => waitFor(`${n} comments`, async () => (await frame.$$('.comment')).length === n, 15_000);
            /** Runs `act`, which must leave `sel` where it is in the window. */
            const stays = async (what, sel, act) => {
              const before = await top(sel);
              await act();
              await settle();
              const after = await top(sel);
              assert(before !== null && after !== null && Math.abs(after - before) <= 1, `${what} moved from ${before} to ${after}`);
            };
            await comments(8);
            await frame.click(HISTORY);
            await waitFor('the newest 25 changes', async () => (await historyRows(frame)).length === 25, 15_000);

            // The empty box has the keyboard, with only its edge in view: the comment above it is what is read.
            await frame.focus('.comment-input');
            await put('.comment-composer', 'bottom', -20);
            await stays('the last comment, with the keyboard in the empty box,', '[data-comment="7"]', async () => {
              await write((svc) => svc.addComment('SA-1', lines('Reply', 8), 'reviewer'));
              await comments(9);
            });
            await panelKeyboardOn(ctx, frame, '.comment-input', 'after a reply');
            await frame.fill('.comment-input', 'A draft');
            await put('.comment-composer', 'middle', 0);
            await stays('the box with a draft in it', '.comment-composer', async () => {
              await write((svc) => svc.addComment('SA-1', lines('Another reply', 8), 'orchestrator'));
              await comments(10);
            });
            await frame.fill('.comment-input', '');

            // The first comment starts in the top half of the window, under what is read.
            await editDescription(ctx, frame, 'formatted');
            await ctx.page.keyboard.type('Typed ');
            await put('[data-comment="0"]', 'middle', -40);
            const seen = await frame.$eval(RICH, (el) => { const r = el.getBoundingClientRect(); return Math.min(r.bottom, innerHeight) - Math.max(r.top, 0); });
            assert(seen > 100, `only ${seen} px of the editor is in view`);
            await stays('the description\'s editor', '.desc-editor', async () => {
              await write((svc) => svc.updateItem('SA-1', { description: lines('Second', 30) }));
              await waitFor('the text on disk under the editor', () => frame.$('.on-disk'), 15_000);
            });
            await inRich(ctx, frame, 'after the text changed on disk');
            await frame.click('[data-editor="cancel-description"]');
            await waitFor('the editor to close', async () => !(await frame.$('.desc-editor')), 10_000);
            await put('[data-comment="0"]', 'middle', -40);
            const end = '[data-section="description"] .md > p:nth-child(30)';
            assert((await top(end)) > 0, 'the end of the description is not in view');
            await stays('the end of the description', end, async () => {
              await write((svc) => svc.updateItem('SA-1', { description: `${lines('Second', 30)}\n\n${lines('Third', 12)}` }));
              await waitFor('the longer description', () => frame.$('[data-section="description"] .md > p:nth-child(42)'), 15_000);
            });

            // Near the end of the comments, where the page is long enough only with its history.
            await put('[data-comment="9"]', 'top', 60);
            const spare = await frame.evaluate(() => document.documentElement.scrollHeight - innerHeight - window.scrollY - document.querySelector('.commits').offsetHeight);
            assert(spare < 0, `the page is long enough without its history, by ${spare} px`);
            const hideAndShow = async () => {
              await openItemFromPalette(ctx, 'SA-2');
              await itemPanel(ctx, 'SA-2');
              await openItemFromPalette(ctx, 'SA-1');
              frame = await itemPanel(ctx, 'SA-1');
              await waitFor('the changes again', async () => (await historyRows(frame)).length === 25, 15_000);
            };
            await stays('the last comment, with the tab hidden and shown,', '[data-comment="9"]', hideAndShow);
            // A click on plain text goes nowhere, so it changes nothing. From in the page, to come before the history does.
            const script = await ctx.page.context().addInitScript(() => {
              if (!window.frameElement) return;
              const add = window.addEventListener;
              window.addEventListener = function (type, listener, options) {
                const andClick = (e) => {
                  listener.call(window, e);
                  const text = document.querySelector('[data-section="history"] .reading') && document.querySelector('.comment .md p');
                  if (!text || window.__clickedText) return;
                  window.__clickedText = true;
                  text.click();
                };
                add.call(this, type, type === 'message' ? andClick : listener, options);
              };
            });
            try {
              await stays('the last comment, with a click on text while the history was read,', '[data-comment="9"]', hideAndShow);
            } finally {
              await script.dispose();
            }
            assert(await frame.evaluate(() => window.__clickedText), 'nothing was clicked before the history came');

            // What moves the text with no scrolling: an editor above the window that closes, and a section that opens.
            await editDescription(ctx, frame, 'markdown');
            await waitFor('the preview', () => frame.$('.desc-editor p:nth-child(42)'), 10_000);
            await put('[data-comment="4"]', 'top', 60);
            await ctx.page.keyboard.press('Escape');
            await waitFor('the editor to close', async () => !(await frame.$('.desc-editor')), 10_000);
            await settle(200);
            const moved = (await top('[data-comment="4"]')) - 60;
            assert(Math.abs(moved) > 20, `the comment moved by only ${moved} px when the editor closed`);
            await stays('a comment, with the tab hidden and shown after Escape in the editor,', '[data-comment="4"]', hideAndShow);
            const title = '[data-toggle="comments"]';
            await frame.click(title);
            await put(title, 'top', 2);
            await stays('the title of Comments, opened, with the tab hidden and shown,', title, async () => {
              await frame.click(title);
              await comments(10);
              await settle(200);
              await hideAndShow();
            });
          });
        } finally {
          await removeOtherVault(dir);
        }
      },
    },
  ];
}

// ---------- the formatted description editor (SA-522) ----------

/** The formatted editor's text. */
const RICH = '.desc-rich .ProseMirror';
const richHtml = (frame) => frame.$eval(RICH, (el) => el.innerHTML);
/** The keyboard is in the formatted editor. */
const inRich = (ctx, frame, when) => panelKeyboardOn(ctx, frame, RICH, when);
const pressed = (frame, format) => frame.$eval(`[data-format="${format}"]`, (el) => el.getAttribute('aria-pressed') === 'true');
const settle = (ms = 700) => new Promise((r) => setTimeout(r, ms));

/** Clicks Edit in the Description section and goes over to the editor asked for, which any scenario may have changed. */
async function editDescription(ctx, frame, mode) {
  await frame.click('[data-edit="description"]');
  await frame.waitForSelector('.desc-editor', { timeout: 10_000 });
  if ((await frame.$eval('.desc-editor', (el) => el.classList.contains('is-formatted'))) !== (mode === 'formatted')) await frame.click('[data-switch]');
  await panelKeyboardOn(ctx, frame, mode === 'formatted' ? RICH : '.desc-input', `in the ${mode} editor`);
}

/**
 * Selects the line the element `sel` holds, as a person would: a click in it, Home, Shift+End. The editor hears of a
 * selection a moment after the page has it, so a key pressed at once would act on the one before. And for 200 ms after it
 * gets the keyboard it takes a caret at the very start for the browser's doing, and puts its own back.
 */
async function selectLine(ctx, frame, sel) {
  await frame.click(sel);
  await settle(300);
  await ctx.page.keyboard.press('Home');
  await ctx.page.keyboard.press('Shift+End');
  await waitFor(`the line in ${sel} to be selected`, () => frame.$eval(sel, (el) => window.getSelection().toString() === el.textContent), 5_000);
  await settle(100);
}

/** Pastes with Ctrl+V in the formatted editor, trying again when another run on this machine wrote the clipboard. */
async function pasteRich(ctx, frame, clip) {
  for (let attempt = 1; ; attempt++) {
    const before = await richHtml(frame);
    await frame.evaluate((sel) => {
      window.e2ePasted = null;
      document.querySelector(sel).addEventListener('paste', (e) => (window.e2ePasted = { text: e.clipboardData.getData('text/plain') }), { once: true, capture: true });
    }, RICH);
    await ctx.app.evaluate(({ clipboard }, c) => clipboard.write(c), clip);
    await ctx.page.keyboard.press('Control+V');
    const got = await waitFor('the paste to reach the editor', () => frame.evaluate(() => window.e2ePasted), 5_000);
    if (got.text === clip.text) return;
    assert(attempt < 3, 'the clipboard was another run\'s each time');
    await ctx.page.keyboard.press('Control+Z');
    await waitFor('the wrong paste to be undone', async () => (await richHtml(frame)) === before, 5_000);
  }
}

/** Whether a computed colour shows nothing. */
const isClear = (color) => color === 'transparent' || /^rgba\(.*, 0\)$/.test(color);

/** Runs `fn` with VS Code in its dark high-contrast theme, then puts the theme back. */
const inHighContrast = (ctx, frame, fn) => inTheme(ctx, frame, 'Default High Contrast', 'vscode-high-contrast', fn);

/** Runs `fn` with VS Code in `theme`, which gives the page the class `cls`, then puts the theme back. */
async function inTheme(ctx, frame, name, cls, fn) {
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const KEY = 'workbench.colorTheme';
  const before = JSON.parse(readFileSync(file, 'utf8'))[KEY];
  const set = async (theme, on) => {
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (theme === undefined) delete settings[KEY];
    else settings[KEY] = theme;
    writeFileSync(file, JSON.stringify(settings, null, 2));
    await waitFor(`the page to be ${on ? 'in' : 'out of'} ${name}`, async () => (await frame.evaluate((c) => document.body.classList.contains(c), cls)) === on, 15_000);
  };
  try {
    await set(name, true);
    await fn();
  } finally {
    await set(before, false);
  }
}

/**
 * In both high-contrast themes, the button `on` is filled with a thick edge, and `off`, beside it, is hollow with a thin
 * edge or none: at rest, and with the pointer or the keyboard on it (SA-659).
 */
export async function showsWhichIsOn(ctx, frame, on, off) {
  const check = async (theme) => {
    const looks = (state, wantOff) => {
      let seen;
      return waitFor(`${on} to look on, and ${off} off, ${state} in ${theme}`, async () => {
        seen = await frame.evaluate((sels) => {
          const [lit, unlit] = sels.map((sel) => {
            const el = document.querySelector(sel);
            const s = getComputedStyle(el);
            return { fill: s.backgroundColor, text: s.color, edge: s.borderTopColor, px: parseFloat(s.borderTopWidth), chip: el.classList.contains('chip'), hover: el.matches(':hover'), focus: el === document.activeElement };
          });
          const body = getComputedStyle(document.body);
          return { lit, unlit, page: body.backgroundColor, text: body.color };
        }, [on, off]);
        const { lit, unlit } = seen;
        // A 1 px edge is 0.67 px at a display scale of 150%, so the two edges are compared.
        return lit.fill === seen.text && lit.text === seen.page && lit.px > 1.5 * unlit.px && lit.px > 1 && !isClear(lit.edge) && unlit.fill !== lit.fill && (!unlit.chip || (unlit.px > 0 && !isClear(unlit.edge))) && wantOff(unlit);
      }, 5_000).catch((err) => {
        throw new Error(`${err.message}: ${JSON.stringify(seen)}`);
      });
    };
    await frame.hover(on);
    await looks('at rest', (b) => !b.hover && isClear(b.fill));
    await frame.hover(off);
    await looks('under the pointer', (b) => b.hover);
    await frame.hover(on);
    await frame.focus(off);
    await looks('with the keyboard', (b) => b.focus && !b.hover && isClear(b.fill));
  };
  await inHighContrast(ctx, frame, () => check('Dark High Contrast'));
  await inTheme(ctx, frame, 'Default High Contrast Light', 'vscode-high-contrast-light', () => check('Light High Contrast'));
}

/**
 * Holds the vault's write lock, as another program that is writing does, and returns what lets it go. Core's lock is a
 * folder, taken for a dead program's when it has not been touched for 15 seconds.
 */
async function holdVaultLock(ctx) {
  const lock = path.join(vaultDir(ctx.s), '.write-lock');
  await waitFor('the vault\'s write lock to be free', () => {
    try {
      mkdirSync(lock);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST' && err.code !== 'EPERM') throw err;
      return false;
    }
  }, 10_000);
  const beat = setInterval(() => utimesSync(lock, new Date(), new Date()), 3_000);
  return () => {
    clearInterval(beat);
    rmSync(lock, { recursive: true, force: true });
  };
}

/**
 * Runs `fn(opened)` with Electron's `shell.openExternal` replaced, so nothing reaches the browser; `opened()` gives the
 * URLs it was asked for. VS Code's own open of a clicked link ends there. The panel's goes to the events file instead.
 */
async function withOpensRecorded(ctx, fn) {
  await ctx.app.evaluate(({ shell }) => {
    globalThis.e2eOpened = [];
    globalThis.e2eOpenExternal ??= shell.openExternal;
    shell.openExternal = async (url) => void globalThis.e2eOpened.push(url);
  });
  try {
    await fn(() => ctx.app.evaluate(() => globalThis.e2eOpened));
  } finally {
    await ctx.app.evaluate(({ shell }) => void (shell.openExternal = globalThis.e2eOpenExternal));
  }
}

function descriptionEditorScenarios() {
  const LINKED = 'See [the page](https://example.com/e2e-editor) for more.';
  return [
    {
      // The keys and clicks VS Code would act on too. Its script in a webview takes them at the window, whatever the
      // page did with them.
      name: 'vault-item-description-keys',
      prompt: 'E2E vault item description keys',
      async run(ctx) {
        const { keyboard } = ctx.page;
        const sideBar = () => ctx.page.locator('.part.sidebar').isVisible();
        const chord = () => ctx.page.locator('.part.statusbar', { hasText: 'was pressed' }).isVisible();
        await withThrowaway(ctx, 'E2E vault description keys', { description: `A plain line\n\n\`\`\`js\nlet a = 1;\n\`\`\`\n\n${LINKED}` }, async (frame, key) => {
          await editDescription(ctx, frame, 'formatted');
          // The check itself: outside the editor Ctrl+B is VS Code's.
          assert(await sideBar(), 'the side bar was closed before the test');
          await frame.focus('.chip.status');
          await keyboard.press('Control+B');
          await waitFor('Ctrl+B on a chip to close the side bar', async () => !(await sideBar()), 5_000);
          await keyboard.press('Control+B');
          await waitFor('the side bar to open again', sideBar, 5_000);
          // The side bar takes the keyboard a moment after it shows, and would take it from the line clicked next (SA-854).
          await settle();

          await selectLine(ctx, frame, `${RICH} > p`);
          for (const [press, tag] of [['Control+B', 'strong'], ['Control+I', 'em'], ['Control+E', 'code']]) {
            await keyboard.press(press);
            await waitFor(`${press} to make a ${tag}`, async () => (await frame.$eval(`${RICH} > p ${tag}`, (el) => el.textContent).catch(() => '')) === 'A plain line', 5_000);
            await keyboard.press(press);
            await waitFor(`${press} again to take it off`, async () => !(await frame.$(`${RICH} > p ${tag}`)), 5_000);
          }
          await keyboard.press('Control+Alt+2');
          await waitFor('Ctrl+Alt+2 to make a heading', () => frame.$(`${RICH} > h2`), 5_000);
          await keyboard.press('Control+Alt+0');
          await waitFor('Ctrl+Alt+0 to make it a line again', async () => !(await frame.$(`${RICH} > h2`)), 5_000);
          await settle();
          assert(await sideBar(), 'a formatting key closed the side bar');

          // One undo for one Ctrl+Z: VS Code runs undo in the page too when the key reaches it.
          await keyboard.press('End');
          await keyboard.type(' one');
          await settle();
          await keyboard.type(' two');
          await keyboard.press('Control+Z');
          await settle();
          const undone = await frame.$eval(`${RICH} > p`, (el) => el.textContent);
          assert(undone === 'A plain line one', `one Ctrl+Z left "${undone}"`);
          await keyboard.press('Control+Y');
          await waitFor('Ctrl+Y to bring it back', async () => (await frame.$eval(`${RICH} > p`, (el) => el.textContent)) === 'A plain line one two', 5_000);

          // In a code block the editor has nothing to do with Ctrl+B, and VS Code must not get it there either.
          await frame.click(`${RICH} pre`);
          await waitFor('bold to be off in a code block', () => frame.$eval('[data-format="bold"]', (el) => el.disabled), 5_000);
          for (const press of ['Control+B', 'Control+I', 'Control+E', 'Control+K']) await keyboard.press(press);
          await settle();
          assert(await sideBar(), 'Ctrl+B in a code block closed the side bar');
          assert(!(await chord()), 'Ctrl+K in a code block began one of VS Code\'s two-key shortcuts');
          assert((await frame.$eval(`${RICH} pre`, (el) => el.textContent)) === 'let a = 1;', 'a formatting key changed the code');
          await inRich(ctx, frame, 'after the keys in a code block');

          // A click on a link puts the caret in it, and opens nothing: no question from VS Code, and nothing asked of the panel.
          await withOpensRecorded(ctx, async (opened) => {
            const since = events(ctx.s).length;
            await frame.click(`${RICH} a[href]`);
            await frame.click(`${RICH} a[href]`, { modifiers: ['Control'] });
            await frame.click(`${RICH} a[href]`, { button: 'middle' });
            await settle(1500);
            const asked = await ctx.page.locator('.monaco-dialog-box').allTextContents();
            assert(!asked.length, `a click on a link in the editor made VS Code ask: ${asked.join(' ')}`);
            const urls = await opened();
            assert(!urls.length, `a click on a link in the editor opened ${urls.join(', ')}`);
            const told = events(ctx.s).slice(since).filter((e) => e.event.startsWith('vault-open'));
            assert(!told.length, `a click on a link in the editor asked the panel to open it: ${JSON.stringify(told)}`);
          });
          await inRich(ctx, frame, 'after a click on a link');
          assert(await pressed(frame, 'link'), 'the caret is not in the link that was clicked');

          // Ctrl+K asks for the link's address, and Escape leaves it as it was.
          await keyboard.press('Control+K');
          await panelKeyboardOn(ctx, frame, '.link-input', 'after Ctrl+K');
          assert((await frame.inputValue('.link-input')) === 'https://example.com/e2e-editor', 'the box does not have the link\'s address');
          assert(!(await chord()), 'Ctrl+K began one of VS Code\'s two-key shortcuts');
          await frame.fill('.link-input', 'command:workbench.action.quit');
          await keyboard.press('Enter');
          await waitFor('an address that is not a web page to be refused', async () => /http, https or mailto/.test(await frame.$eval('.link-problem', (el) => el.textContent)), 5_000);
          await keyboard.press('Escape');
          await inRich(ctx, frame, 'after Escape in the link\'s box');

          await keyboard.press('Control+Enter');
          await waitFor('Ctrl+Enter to save the one change', async () => (await onDisk(ctx, key)).description === `A plain line one two\n\n\`\`\`js\nlet a = 1;\n\`\`\`\n\n${LINKED}`, 15_000);
        });
      },
    },
    {
      // Formatting with the bar's buttons, saved: only the changed lines differ, and the list stays under its line.
      name: 'vault-item-description-formatted',
      prompt: 'E2E vault item description formatted',
      async run(ctx) {
        await withThrowaway(ctx, 'E2E vault description formatted', { description: 'Why it matters\n\nDone when:\n- it is fast\n- it is tested' }, async (frame, key) => {
          await editDescription(ctx, frame, 'formatted');
          assert(!(await frame.isVisible('.desc-input')) && !(await frame.isVisible('.desc-preview')), 'the Markdown text shows beside the formatted editor');
          await selectLine(ctx, frame, `${RICH} li:first-child p`);
          await frame.click('[data-format="bold"]');
          await inRich(ctx, frame, 'after a click on Bold');
          await waitFor('Bold to show as on', () => pressed(frame, 'bold'), 5_000);
          await inHighContrast(ctx, frame, async () => {
            const borders = await frame.$$eval('[data-format="bold"], [data-format="italic"]', (all) => all.map((el) => getComputedStyle(el).borderTopColor));
            assert(!isClear(borders[0]) && isClear(borders[1]), `in high contrast the borders of Bold, on, and Italic, off, are ${borders.join(' and ')}`);
          });
          await frame.click(`${RICH} > p`);
          await waitFor('Bold to show as off elsewhere', async () => !(await pressed(frame, 'bold')), 5_000);
          await frame.click('[data-format="h2"]');
          await waitFor('the first line to be a heading', () => frame.$(`${RICH} > h2`), 5_000);
          await selectLine(ctx, frame, `${RICH} li:last-child p`);
          await frame.click('[data-format="link"]');
          await panelKeyboardOn(ctx, frame, '.link-input', 'after a click on Link');
          await ctx.page.keyboard.type('example.com/a_(b)');
          await ctx.page.keyboard.press('Enter');
          await inRich(ctx, frame, 'after the link was made');
          // Enter held down on Save saves once, types nothing, and does not open the editor again.
          await frame.focus('[data-editor="save-description"]');
          await holdKey(ctx, 'Enter', 'the description to be saved', async () => (await onDisk(ctx, key)).description.startsWith('## '));
          const saved = '## Why it matters\n\nDone when:\n- **it is fast**\n- [it is tested](https://example.com/a_(b%29)';
          const { description } = await onDisk(ctx, key);
          assert(description === saved, `the file has ${JSON.stringify(description)}`);
          await waitFor('the editor to close and the description to show', async () => !(await frame.$('.desc-editor')) && (await frame.$eval('[data-section="description"] .md li strong', (el) => el.textContent).catch(() => '')) === 'it is fast', 15_000);
          await panelKeyboardOn(ctx, frame, '[data-edit="description"]', 'after the save');

          // Opened, left alone and saved: no edit of the file, though the outside writer changed it meanwhile.
          await editDescription(ctx, frame, 'formatted');
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: 'Written by a synthetic agent' }));
          await waitFor('the text on disk to show under the editor', async () => /Written by a synthetic agent/.test(await frame.$eval('.on-disk', (el) => el.textContent).catch(() => '')), 15_000);
          await frame.click('[data-editor="save-description"]');
          await waitFor('the editor to close', async () => !(await frame.$('.desc-editor')), 15_000);
          assert((await onDisk(ctx, key)).description === 'Written by a synthetic agent', 'a save with no change wrote the old text');
          // Escape leaves an editor nothing was typed in.
          await editDescription(ctx, frame, 'formatted');
          await ctx.page.keyboard.press('Escape');
          await waitFor('Escape to close the editor', async () => !(await frame.$('.desc-editor')), 5_000);
        });
      },
    },
    {
      // Going over to Markdown and back with the draft, what is remembered, and the texts that only open as Markdown.
      name: 'vault-item-description-switch',
      prompt: 'E2E vault item description switch',
      async run(ctx) {
        const why = (frame) => frame.$eval('.desc-why', (el) => el.textContent).catch(() => '');
        const isFormatted = (frame) => frame.$eval('.desc-editor', (el) => el.classList.contains('is-formatted'));
        await withThrowaway(ctx, 'E2E vault description switch', { description: '- one\n- two' }, async (frame, key) => {
          await editDescription(ctx, frame, 'markdown');
          await frame.click('[data-switch]');
          await inRich(ctx, frame, 'after the switch to formatted');
          await ctx.page.keyboard.press('End');
          await ctx.page.keyboard.type(' more');
          await frame.click('[data-switch]');
          await panelKeyboardOn(ctx, frame, '.desc-input', 'after the switch to Markdown');
          assert((await frame.inputValue('.desc-input')) === '- one more\n- two', `the draft came over as ${JSON.stringify(await frame.inputValue('.desc-input'))}`);
          await waitFor('the preview', async () => /one more/.test(await frame.$eval('.desc-preview', (el) => el.textContent)), 10_000);
          assert((await why(frame)) === '', 'a switch the user made is explained as if it were not theirs');
          // Markdown, chosen, is what the next Edit opens.
          await frame.click('[data-editor="cancel-description"]');
          await frame.click('[data-edit="description"]');
          await frame.waitForSelector('.desc-editor', { timeout: 10_000 });
          assert(!(await isFormatted(frame)), 'the editor last chosen was not remembered');
          // What the formatted editor can't hold keeps it in Markdown, with the reason, until it is changed.
          await frame.fill('.desc-input', '- one\n  - nested');
          await frame.click('[data-switch]');
          await waitFor('the reason it stays Markdown', async () => (await why(frame)).includes('Line 2 would change from "  - nested" to "- nested".'), 5_000);
          assert(!(await isFormatted(frame)) && (await frame.inputValue('.desc-input')) === '- one\n  - nested', 'the text did not stay in the Markdown editor');
          await frame.fill('.desc-input', '- one\n- nested');
          await frame.click('[data-switch]');
          await inRich(ctx, frame, 'after the text was changed');
          assert((await frame.$$(`${RICH} li`)).length === 2, 'the draft is not in the formatted editor');
          await frame.click('[data-editor="cancel-description"]');
          await waitFor('Cancel to close the editor', async () => !(await frame.$('.desc-editor')), 5_000);
          assert((await onDisk(ctx, key)).description === '- one\n- two', 'Cancel wrote the draft');

          // A description with a table opens as Markdown though formatted is what was chosen, and that stays chosen.
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: '| a | b |\n|---|---|\n| 1 | 2 |' }));
          await waitFor('the table to show', () => frame.$('[data-section="description"] .md table'), 15_000);
          await frame.click('[data-edit="description"]');
          await waitFor('the reason it is Markdown', async () => /Line 2 is part of a table/.test(await why(frame)), 10_000);
          await panelKeyboardOn(ctx, frame, '.desc-input', 'in the editor it fell back to');
          await frame.click('[data-editor="save-description"]');
          await waitFor('the editor to close', async () => !(await frame.$('.desc-editor')), 15_000);
          assert((await onDisk(ctx, key)).description === '| a | b |\n|---|---|\n| 1 | 2 |', 'a save with no change changed the table');
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: 'Plain again' }));
          await waitFor('the plain text to show', async () => /Plain again/.test(await frame.$eval('[data-section="description"] .md', (el) => el.textContent).catch(() => '')), 15_000);
          await frame.click('[data-edit="description"]');
          await inRich(ctx, frame, 'after a description that fell back');
        });

        // On a page that has not loaded the script yet, one that can't be loaded: Markdown, saying so.
        await withThrowaway(ctx, 'E2E vault description not loaded', { description: 'Some text' }, async (frame) => {
          const src = await frame.$eval('#app', (el) => {
            const was = el.dataset.descriptionEditor;
            el.dataset.descriptionEditor = was.replace('descriptionEditor.js', 'missing.js');
            return was;
          });
          await frame.click('[data-edit="description"]');
          await waitFor('the note that it could not be loaded', async () => /could not be loaded/.test(await why(frame)), 15_000);
          assert((await frame.inputValue('.desc-input')) === 'Some text', 'the Markdown editor does not have the description');
          await frame.$eval('#app', (el, was) => void (el.dataset.descriptionEditor = was), src);
          await frame.click('[data-switch]');
          await inRich(ctx, frame, 'once it could be loaded');
        });
      },
    },
    {
      // The draft in the formatted editor through a change on disk, a question and a tab switch.
      name: 'vault-item-description-formatted-draft',
      prompt: 'E2E vault item description formatted draft',
      async run(ctx) {
        const { keyboard } = ctx.page;
        await withThrowaway(ctx, 'E2E vault description formatted draft', { description: 'First line\n\nLast line' }, async (frame, key) => {
          await editDescription(ctx, frame, 'formatted');
          await frame.click(`${RICH} > p`);
          await keyboard.press('End');
          await keyboard.type(' and a');
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: 'Written by a synthetic agent' }));
          await waitFor('the text on disk to show under the editor', async () => /Written by a synthetic agent/.test(await frame.$eval('.on-disk', (el) => el.textContent).catch(() => '')), 15_000);
          // The redraw moved the editor: the keyboard and the caret are where they were.
          await keyboard.type(' draft');
          await waitFor('the typing to go on where it was', async () => (await frame.$eval(`${RICH} > p`, (el) => el.textContent)) === 'First line and a draft', 5_000);

          const question = () => modal(ctx, `${key}'s description changed on disk while you were editing it`);
          await keyboard.press('Control+Enter');
          const asked = await question();
          await asked.locator('.monaco-button', { hasText: /^Cancel$/ }).click();
          await asked.waitFor({ state: 'hidden', timeout: 10_000 });
          await inRich(ctx, frame, 'after Ctrl+Enter and Cancel');
          await keyboard.type('!');
          // An empty line, and a `*` that is only a character here: the Markdown would bring back neither.
          await keyboard.press('Enter');
          await keyboard.press('Enter');
          await keyboard.type('2 * 3');
          const before = await richHtml(frame);

          // Another tab in front, and back: the page is a new one, with the same draft.
          await openItemFromPalette(ctx, 'DEMO-1');
          await itemPanel(ctx, 'DEMO-1');
          await tabs(ctx, key).first().click();
          const again = await itemPanel(ctx, key);
          await waitFor('the draft to be back in the formatted editor', () => again.$(RICH), 15_000);
          assert((await richHtml(again)) === before, `the draft came back as ${await richHtml(again)}, not ${before}`);
          assert((await again.$('.on-disk')) !== null, 'the text on disk is not shown any more');
          await again.click(`${RICH} > p`);
          await keyboard.press('Control+Z');
          await settle();
          assert((await richHtml(again)) === before, 'undo went back past the draft');
          await keyboard.press('End');
          await keyboard.type('?');
          await again.click('[data-editor="save-description"]');
          await (await question()).locator('.monaco-button', { hasText: /^Overwrite$/ }).click();
          await waitFor('the file to have the draft', async () => (await onDisk(ctx, key)).description === 'First line and a draft!?\n\n2 * 3\n\nLast line', 15_000);
        });
      },
    },
    {
      // Typing while a save waits for another program that is writing to the vault: in each of the three text boxes.
      name: 'vault-item-description-saving',
      prompt: 'E2E vault item description saving',
      async run(ctx) {
        const { keyboard } = ctx.page;
        const SUMMARY = 'E2E vault description saving';
        await withThrowaway(ctx, SUMMARY, { description: 'First line' }, async (frame, key) => {
          // Read as it is: a service that opens the vault could wait for the lock.
          const file = () => readFileSync(path.join(vaultDir(ctx.s), 'items', `${key}.md`), 'utf8');
          const boxes = [
            { what: 'the formatted editor', field: 'description', editor: '.desc-editor', box: RICH, open: () => editDescription(ctx, frame, 'formatted'), held: () => frame.$eval(RICH, (el) => el.innerText.trim()), press: 'Control+Enter', from: 'First line' },
            { what: 'the Markdown editor', field: 'description', editor: '.desc-editor', box: '.desc-input', open: () => editDescription(ctx, frame, 'markdown'), held: () => frame.inputValue('.desc-input'), press: 'Control+Enter', from: 'First line sent, typed since!' },
            { what: 'the summary', field: 'summary', editor: '.summary-editor', box: '.summary-input', open: () => frame.click('[data-edit="summary"]'), held: () => frame.inputValue('.summary-input'), press: 'Enter', from: SUMMARY },
          ];
          for (const { what, field, editor, box, open, held, press, from } of boxes) {
            await open();
            await panelKeyboardOn(ctx, frame, box, `in ${what}`);
            await settle(300);
            await keyboard.press('Control+End');
            await keyboard.type(' sent');
            const letGo = await holdVaultLock(ctx);
            try {
              await keyboard.press(press);
              await waitFor(`the save from ${what} to begin`, () => frame.$eval(editor, (el) => el.classList.contains('busy')), 5_000);
              await keyboard.type(', typed since');
              await settle(500);
              assert(!file().includes(`${from} sent`), `${what}: the save did not wait for the lock`);
            } finally {
              letGo();
            }
            await waitFor(`the file to have what ${what} sent`, async () => (await onDisk(ctx, key))[field] === `${from} sent`, 15_000);
            await waitFor(`the save from ${what} to end`, () => frame.$eval(editor, (el) => !el.classList.contains('busy')), 15_000);
            await keyboard.type('!');
            const all = `${from} sent, typed since!`;
            await waitFor(`${what} to have all that was typed`, async () => (await held()) === all, 5_000);
            assert(/without what you typed since/.test(await frame.$eval(`${editor} .editor-note`, (el) => el.textContent)), `${what} does not say what was left out`);
            await panelKeyboardOn(ctx, frame, box, `in ${what} after the save`);
            await settle(1000);
            assert(!(await frame.$('.on-disk')), `${what}: the saved text shows as a change made by someone else`);
            // It starts from the saved text now, so the next save asks nothing.
            await keyboard.press(press);
            await waitFor(`the file to have the rest from ${what}`, async () => (await onDisk(ctx, key))[field] === all, 15_000);
            await waitFor(`${what} to close`, async () => !(await frame.$(editor)), 15_000);
            // Edit starts from the text the panel shows, which follows the file a moment later.
            const shown = field === 'summary' ? 'h1.summary' : '[data-section="description"] .md';
            await waitFor(`the panel to show the text from ${what}`, async () => (await frame.$eval(shown, (el) => el.textContent.trim()).catch(() => '')) === all, 15_000);
          }

          // Cancelled while its save ran, and opened again: the end of that save does not close the new draft.
          await editDescription(ctx, frame, 'markdown');
          await frame.fill('.desc-input', 'Sent, then cancelled');
          const letGo = await holdVaultLock(ctx);
          try {
            await keyboard.press('Control+Enter');
            await waitFor('the save to begin', () => frame.$eval('.desc-editor', (el) => el.classList.contains('busy')), 5_000);
            await frame.click('[data-editor="cancel-description"]');
            await editDescription(ctx, frame, 'markdown');
            await frame.fill('.desc-input', 'Another draft');
          } finally {
            letGo();
          }
          await waitFor('the cancelled draft\'s save to land', async () => (await onDisk(ctx, key)).description === 'Sent, then cancelled', 15_000);
          await waitFor('the saved text to show under the new draft', async () => /Sent, then cancelled/.test(await frame.$eval('.on-disk', (el) => el.textContent).catch(() => '')), 15_000);
          await settle(1000);
          assert((await frame.inputValue('.desc-input').catch(() => null)) === 'Another draft', 'the end of the first save took the new draft');
        });
      },
    },
    {
      // The tab is hidden, or closed, while a save waits for another program that is writing to the vault, and shown again
      // before or after that save ended (SA-827): in each of the three text boxes.
      name: 'vault-item-text-saving-hidden',
      prompt: 'E2E vault item text saving hidden',
      async run(ctx) {
        const { keyboard } = ctx.page;
        const SUMMARY = 'E2E vault text saving hidden';
        await withThrowaway(ctx, SUMMARY, { description: 'First line' }, async (first, key) => {
          let frame = first;
          const file = path.join(vaultDir(ctx.s), 'items', `${key}.md`);
          const hide = async () => {
            await openItemFromPalette(ctx, 'DEMO-1');
            await itemPanel(ctx, 'DEMO-1');
          };
          const show = async () => {
            await tabs(ctx, key).first().click();
            frame = await itemPanel(ctx, key);
          };
          const closeTab = async () => {
            const tab = tabs(ctx, key).first();
            await tab.hover();
            await tab.locator('.tab-actions .action-label').first().click();
            await waitFor(`${key}'s tab to close`, async () => (await tabs(ctx, key).count()) === 0, 10_000);
          };
          const reopen = async () => {
            await openItemFromPalette(ctx, key);
            frame = await itemPanel(ctx, key);
          };
          const boxes = [
            { what: 'the formatted editor', field: 'description', editor: '.desc-editor', box: RICH, open: () => editDescription(ctx, frame, 'formatted'), press: 'Control+Enter', from: 'First line' },
            { what: 'the Markdown editor', field: 'description', editor: '.desc-editor', box: '.desc-input', open: () => editDescription(ctx, frame, 'markdown'), press: 'Control+Enter' },
            { what: 'the summary', field: 'summary', editor: '.summary-editor', box: '.summary-input', open: () => frame.click('[data-edit="summary"]'), press: 'Enter', from: SUMMARY },
          ];
          let last = '';
          for (const { what, field, editor, box, open, press, from } of boxes) {
            last = from ?? last;
            /** The editor as the page has it: null when it is closed. */
            const shown = () =>
              frame.evaluate(
                ([e, b]) => {
                  const el = document.querySelector(e);
                  const input = el?.querySelector(b);
                  return el && { text: input ? (input.value ?? input.innerText.trim()) : null, busy: el.classList.contains('busy'), note: el.querySelector('.editor-note').textContent.trim(), error: !!el.querySelector('[data-error]'), onDisk: !!document.querySelector('.on-disk') };
                },
                [editor, box],
              );
            const say = (name, check) =>
              waitFor(`${what}: ${name}`, async () => check(await shown()), 15_000).catch(async () => {
                throw new Error(`${what}: ${name}: it is ${JSON.stringify(await shown().catch(() => 'no page'))}`);
              });
            const typeAndSave = async (more) => {
              await panelKeyboardOn(ctx, frame, box, `in ${what}`);
              await settle(300);
              await keyboard.press('Control+End');
              await keyboard.type(more);
              await keyboard.press(press);
              last += more;
              await say('the save to begin', (e) => e?.busy);
            };
            const landed = async () => {
              await waitFor(`the file to have what ${what} sent`, async () => (await onDisk(ctx, key))[field] === last, 15_000);
              await settle(1000);
            };
            /** Saves `more` with the lock held, does `meanwhile`, and lets the save end. */
            const saveHeld = async (more, meanwhile) => {
              const letGo = await holdVaultLock(ctx);
              try {
                await typeAndSave(more);
                await meanwhile();
                assert(!readFileSync(file, 'utf8').includes(last), `${what}: the save did not wait for the lock`);
              } finally {
                letGo();
              }
            };

            // Saved while hidden: closed on the way back, and not a draft in a new tab either.
            await open();
            await saveHeld(' one', hide);
            await landed();
            await show();
            await say('closed after a save that ended while hidden', (e) => e === null);
            await settle(1000);
            await closeTab();
            await reopen();
            await settle(1000);
            await say('no draft of the saved text in a new tab', (e) => e === null);

            // Back before the save ends: Save waits for it, and what is typed then stays.
            await open();
            await saveHeld(' two', async () => {
              await hide();
              await show();
              await say('still saving when shown again', (e) => e?.busy && e.text === last);
            });
            await landed();
            await say('closed once the save ended', (e) => e === null);

            // More typed before the tab was hidden: open with it, and the next save asks nothing.
            await open();
            await saveHeld(' three', async () => {
              await keyboard.type(', and more');
              await hide();
            });
            await landed();
            await show();
            await say('open with what was typed since', (e) => e && !e.busy && e.text === `${last}, and more` && /without what you typed since/.test(e.note) && !e.onDisk);
            await frame.focus(box);
            await keyboard.press(press);
            last += ', and more';
            await waitFor(`the rest from ${what}, unasked`, async () => (await onDisk(ctx, key))[field] === last, 15_000);
            await say('closed after the rest was saved', (e) => e === null);

            // The tab closed during the save, and opened again before it ends.
            await open();
            await saveHeld(' four', async () => {
              await closeTab();
              await reopen();
              await say('still saving in the new tab', (e) => e?.busy && e.text === last);
            });
            await landed();
            await say('closed in the new tab once the save ended', (e) => e === null);

            // The item's file can't be read once the lock is free, so the vault refuses the save.
            const good = readFileSync(file, 'utf8');
            const before = last;
            await open();
            const refusals = () => events(ctx.s).filter((e) => e.event === 'vault-edit' && e.key === key && e.op === field).length;
            const had = refusals();
            await saveHeld(' five', async () => {
              await hide();
              writeFileSync(file, '---\nthis: [is not: valid\n---\n');
            });
            try {
              await waitFor(`the save from ${what} to be refused`, () => refusals() > had, 15_000);
            } finally {
              writeFileSync(file, good);
            }
            await show();
            await say('open with the refused text and the reason', (e) => e && !e.busy && e.text === last && e.error);
            assert(readFileSync(file, 'utf8') === good, `${what}: the refused text is on disk`);
            await frame.click(`[data-editor="cancel-${field}"]`);
            last = before;
          }
        });
      },
    },
    {
      // Keys still being pressed when Save asks about a newer text answer that it is kept (SA-639). And an editor opened
      // right after a save starts from what was saved.
      name: 'vault-item-description-stray-keys',
      prompt: 'E2E vault item description stray keys',
      async run(ctx) {
        const { keyboard } = ctx.page;
        const SUMMARY = 'E2E vault description stray keys';
        await withThrowaway(ctx, SUMMARY, { description: 'First line' }, async (frame, key) => {
          const NEWER = 'Written by a synthetic agent';
          await editDescription(ctx, frame, 'markdown');
          await frame.fill('.desc-input', 'My draft');
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: NEWER }));
          await waitFor('the text on disk to show under the editor', async () => (await frame.$eval('.on-disk', (el) => el.textContent).catch(() => '')).includes(NEWER), 15_000);
          const edits = () => events(ctx.s).filter((e) => e.event === 'vault-edit' && e.key === key && e.op === 'description');
          for (const stray of ['Space', 'Enter']) {
            const before = edits().length;
            await keyboard.press('Control+Enter');
            await waitFor(`${stray} to answer the question`, async () => (await keyboard.press(stray), edits().length > before), 15_000, 30);
            const { outcome } = edits().at(-1);
            assert(outcome === 'cancelled', `${stray}, pressed on the way to the question, ended the save as ${outcome}`);
            assert((await onDisk(ctx, key)).description === NEWER, `${stray} replaced the newer text`);
            await panelKeyboardOn(ctx, frame, '.desc-input', `after ${stray} answered the question`);
            const draft = await frame.inputValue('.desc-input');
            assert(draft.trim() === 'My draft', `${stray} left the draft as ${JSON.stringify(draft)}`);
          }

          // Once it is there to be read, the keys work on the button that has the keyboard.
          await frame.fill('.desc-input', 'My draft');
          await keyboard.press('Control+Enter');
          let ask = await modal(ctx, `${key}'s description changed on disk while you were editing it`);
          const on = (name) => waitFor(`the keyboard on ${name}`, () => ask.evaluate((el, want) => el.contains(document.activeElement) && document.activeElement.textContent.trim() === want, name), 5_000);
          const overwrite = async () => {
            await on('Keep Draft');
            await keyboard.press('ArrowRight');
            await on('Overwrite');
            await keyboard.press('Enter');
          };
          // It changes once more while the question is open: Overwrite asks again, with the keyboard on Keep Draft (SA-591).
          const NEWEST = 'Written while the question was open';
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { description: NEWEST }));
          await overwrite();
          ask = await modal(ctx, `${key}'s description changed on disk again while you were being asked about it`);
          await on('Keep Draft');
          await settle();
          await on('Keep Draft');
          assert((await onDisk(ctx, key)).description === NEWEST, 'the text written while the question was open was replaced');
          await waitFor('the newest text to show under the editor', async () => (await frame.$eval('.on-disk', (el) => el.textContent).catch(() => '')).includes(NEWEST), 15_000);
          await overwrite();
          await waitFor('the file to have the draft', async () => (await onDisk(ctx, key)).description === 'My draft', 15_000);
          await waitFor('the editor to close', async () => !(await frame.$('.desc-editor')), 15_000);
          await waitFor('the panel to show the draft', async () => (await frame.$eval('[data-section="description"] .md', (el) => el.textContent.trim()).catch(() => '')) === 'My draft', 15_000);

          // From a save's answer on, the panel hears no more of its item until it is let: Edit starts from what it had by then.
          await frame.evaluate(() => {
            const held = [];
            window.e2eAnswers = 0;
            const hold = (e) => {
              if (e.data?.type === 'editResult') window.e2eAnswers++;
              if (e.data?.type !== 'state' || !window.e2eAnswers) return;
              e.stopImmediatePropagation();
              held.push(e.data);
            };
            window.addEventListener('message', hold, true);
            window.e2eLetStatesIn = () => {
              window.e2eAnswers = 0;
              for (const data of held.splice(0)) window.dispatchEvent(new MessageEvent('message', { data }));
            };
          });
          const answered = (what) => waitFor(`the answer to ${what}`, () => frame.evaluate(() => window.e2eAnswers > 0), 15_000);
          const letStatesIn = () => frame.evaluate(() => window.e2eLetStatesIn());
          for (const { field, editor, box, press, cancel } of [
            { field: 'description', editor: '.desc-editor', box: '.desc-input', press: 'Control+Enter' },
            { field: 'summary', editor: '.summary-editor', box: '.summary-input', press: 'Enter' },
            // The draft is given up while its save waits for another program's write.
            { field: 'description', editor: '.desc-editor', box: '.desc-input', press: 'Control+Enter', cancel: '[data-editor="cancel-description"]' },
          ]) {
            const what = `the ${field}'s save${cancel ? ', its draft cancelled' : ''}`;
            const saved = `${SUMMARY}, ${field} saved${cancel ? ' and cancelled' : ''}`;
            await frame.click(`[data-edit="${field}"]`);
            await frame.fill(box, saved);
            const letGo = cancel ? await holdVaultLock(ctx) : () => undefined;
            try {
              await frame.press(box, press);
              if (cancel) await frame.click(cancel);
            } finally {
              letGo();
            }
            await answered(what);
            await waitFor(`the editor to close after ${what}`, async () => !(await frame.$(editor)), 15_000);
            await frame.click(`[data-edit="${field}"]`);
            const from = await frame.inputValue(box);
            assert(from === saved, `Edit right after ${what} started from ${JSON.stringify(from)}`);
            await letStatesIn();
            await frame.fill(box, `${saved}!`);
            assert(!(await frame.$('.on-disk')), `after ${what}, its text shows as a change made by someone else`);
            await frame.press(box, press);
            await waitFor(`the save after ${what}, unasked`, async () => (await onDisk(ctx, key))[field] === `${saved}!`, 15_000);
            await waitFor(`the editor to close again after ${what}`, async () => !(await frame.$(editor)), 15_000);
            await letStatesIn();
          }
        });
      },
    },
    {
      // Ctrl+V, which VS Code does for the page: formatted text comes in as what the file can hold, and plain text as it is.
      name: 'vault-item-description-paste',
      prompt: 'E2E vault item description paste',
      async run(ctx) {
        const { keyboard } = ctx.page;
        const OLD = 'ftp://example.com/old';
        await withThrowaway(ctx, 'E2E vault description paste', { description: `[old](${OLD}) line` }, async (frame, key) => {
          /** Types a line, selects it, and pastes plain text over it. */
          const pasteOver = async (typed, text) => {
            await keyboard.press('Enter');
            await keyboard.type(typed);
            await keyboard.press('Shift+Home');
            await waitFor(`"${typed}" to be selected`, () => frame.evaluate((want) => window.getSelection().toString() === want, typed), 5_000);
            await settle(100);
            await pasteRich(ctx, frame, { text, html: '' });
            await keyboard.press('End');
          };
          await editDescription(ctx, frame, 'formatted');
          // Typing in a link the file has already, though its address would not be let in by a paste.
          await frame.click(`${RICH} > p`);
          await settle(300);
          await keyboard.press('Home');
          await keyboard.press('ArrowRight');
          await keyboard.type('x');
          await waitFor('the typing to land in the link', async () => (await frame.$eval(`${RICH} > p a`, (el) => el.textContent)) === 'oxld', 5_000);
          await keyboard.press('Control+End');
          await keyboard.press('Enter');
          await pasteRich(ctx, frame, { text: 'pasted plain', html: '' });
          await keyboard.press('Enter');
          await pasteRich(ctx, frame, {
            text: 'outer inner page',
            html: '<ul><li><b>outer</b><ul><li>inner <u style="color:red">line</u></li></ul></li></ul><p><a href="https://example.com/a_(b)">page</a><img src="https://example.com/e2e.png"></p>',
          });
          // Only the addresses the panel would open stay links; of the others the text stays.
          await keyboard.press('Enter');
          await pasteRich(ctx, frame, {
            text: 'mail files rel.md call script',
            html: '<p><a href="mailto:someone@example.com">mail</a> <a href="ftp://example.com/f">files</a> <a href="../rel.md">rel.md</a> <a href="tel:+123">call</a> <a href="javascript:alert(1)">script</a></p>',
          });
          await pasteOver('over', 'ftp://example.com/over');
          await pasteOver('page two', 'https://example.com/two');
          await keyboard.press('Control+Enter');
          const want = [
            `[oxld](${OLD}) line`,
            'pasted plain',
            '- **outer**\n- inner line',
            '[page](https://example.com/a_(b%29)',
            '[mail](mailto:someone@example.com) files rel.md call script',
            'ftp://example.com/over',
            '[page two](https://example.com/two)',
          ].join('\n\n');
          await waitFor('the file to have what was pasted', async () => (await onDisk(ctx, key)).description.includes('pasted plain'), 15_000);
          const { description } = await onDisk(ctx, key);
          assert(description === want, `the file has ${JSON.stringify(description)}`);
        });
      },
    },
  ];
}

// ---------- a draft and a change of vault (SA-482) ----------

/**
 * A second throwaway vault whose only item is DEMO-1, a key the seeded vault has too. Each call makes its own folder, so
 * one that `removeOtherVault` had to leave behind is never in the way.
 */
const OTHER_SUMMARY = 'E2E other vault item';
async function makeOtherVault(ctx) {
  const { VaultService } = require(HOST);
  const dir = mkdtempSync(path.join(ctx.s.dir, 'vault-view-other-'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(dir);
    await svc.createProject({ key: 'DEMO', name: 'Other vault' });
    await svc.createItem({ project: 'DEMO', summary: OTHER_SUMMARY, description: 'The other vault\'s text' });
  } finally {
    await svc.stopWatching();
  }
  writeFileSync(path.join(dir, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
  return dir;
}

/**
 * Removes a second vault. The extension can still be using the folder just after the setting moves off it, and Windows
 * then refuses with an EPERM that rmSync's own `maxRetries` does not wait out, so this tries for up to 10 seconds.
 * It never throws: called from a `finally`, that would hide the scenario's own error.
 */
export async function removeOtherVault(dir) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Still in use. Past the deadline it stays; the sandbox goes at the end of the run.
      if (Date.now() >= deadline) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** DEMO-1's file in a vault, as text. */
const demoOne = (dir) => readFileSync(path.join(dir, 'items', 'DEMO-1.md'), 'utf8');

/**
 * Opens DEMO-1's panel on the seeded vault and runs `type(frame)`, then points the folder setting at the other vault
 * and runs `then(frame, other)` once the panel shows its DEMO-1. The seeded DEMO-1 must be unchanged at the end.
 */
async function withDraftAcrossVaults(ctx, type, then) {
  const other = await makeOtherVault(ctx);
  const seeded = demoOne(vaultDir(ctx.s));
  try {
    await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
      await openItemFromPalette(ctx, 'DEMO-1');
      const frame = await itemPanel(ctx, 'DEMO-1');
      await type(frame);
      await withSetting(ctx, FOLDER, other, async () => {
        await waitFor('the panel to show the other vault\'s DEMO-1', async () => (await frame.$eval('h1.summary', (el) => el.textContent).catch(() => '')) === OTHER_SUMMARY, 20_000);
        await then(frame, other);
      });
    });
    assert(demoOne(vaultDir(ctx.s)) === seeded, 'the seeded DEMO-1 was changed');
  } finally {
    await removeOtherVault(other);
  }
}

/** The line under an editor that says its text was started in another vault, or ''. */
const vaultNote = (frame, field) => frame.$eval(`[data-other-vault="${field}"]`, (el) => el.textContent.trim()).catch(() => '');

function otherVaultScenarios() {
  return [
    {
      name: 'vault-item-comment-other-vault',
      prompt: 'E2E vault item comment other vault',
      async run(ctx) {
        const body = 'Typed for the seeded vault';
        await withDraftAcrossVaults(
          ctx,
          async (frame) => {
            await frame.fill('.comment-input', body);
            assert((await vaultNote(frame, 'comment')) === '', 'the box names another vault before the folder changed');
          },
          async (frame, other) => {
            assert((await frame.inputValue('.comment-input')) === body, 'the typed comment was lost');
            const before = demoOne(other);
            const ask = async () => {
              await frame.press('.comment-input', 'Control+Enter');
              return modal(ctx, 'This comment was started for DEMO-1 in another vault').catch(() => {
                throw new Error(`no question was asked; the other vault's item ${demoOne(other).includes(body) ? 'has' : 'does not have'} the comment`);
              });
            };
            const box = await ask();
            assert((await box.innerText()).includes(OTHER_SUMMARY), 'the question does not name the item the comment would go to');
            await box.locator('.monaco-button', { hasText: /^Cancel$/ }).click();
            await waitFor('the box to take typing again', () => frame.$eval('.comment-input', (el) => !el.readOnly), 10_000);
            assert(demoOne(other) === before, 'Cancel added the comment');
            await panelKeyboardOn(ctx, frame, '.comment-input', 'after Cancel');
            assert((await frame.inputValue('.comment-input')) === body, 'Cancel lost the comment');
            assert((await vaultNote(frame, 'comment')).includes(vaultDir(ctx.s)), `the note under the box says "${await vaultNote(frame, 'comment')}"`);

            await (await ask()).locator('.monaco-button', { hasText: /^Add Here$/ }).click();
            await waitFor('the comment in the other vault', () => demoOne(other).includes(body), 15_000);
            await waitFor('the box to empty, and the note to go', async () => (await frame.inputValue('.comment-input')) === '' && (await vaultNote(frame, 'comment')) === '', 15_000);
            // Text started now is this vault's.
            await frame.fill('.comment-input', 'Typed for the other vault');
            assert((await vaultNote(frame, 'comment')) === '', 'a comment started here is said to be another vault\'s');
            await frame.press('.comment-input', 'Control+Enter');
            await waitFor('the second comment, unasked', () => demoOne(other).includes('Typed for the other vault'), 15_000);
          },
        );
      },
    },
    {
      name: 'vault-item-description-other-vault',
      prompt: 'E2E vault item description other vault',
      async run(ctx) {
        const draft = 'A draft for the seeded vault';
        await withDraftAcrossVaults(
          ctx,
          async (frame) => {
            await editDescription(ctx, frame, 'markdown');
            await frame.fill('.desc-input', draft);
          },
          async (frame, other) => {
            assert((await frame.inputValue('.desc-input')) === draft, 'the draft was lost');
            const before = demoOne(other);
            const ask = async () => {
              await frame.click('[data-editor="save-description"]');
              return modal(ctx, 'This description was started for DEMO-1 in another vault');
            };
            await (await ask()).locator('.monaco-button', { hasText: /^Cancel$/ }).click();
            await waitFor('the kept-draft note', async () => /your draft is kept/.test(await frame.$eval('.desc-editor .editor-note', (el) => el.textContent).catch(() => '')), 10_000);
            assert(demoOne(other) === before, 'Cancel wrote the description');
            assert((await frame.inputValue('.desc-input')) === draft, 'Cancel lost the draft');
            assert((await vaultNote(frame, 'description')).includes(vaultDir(ctx.s)), `the note under the editor says "${await vaultNote(frame, 'description')}"`);
            assert(/The other vault's text/.test(await frame.$eval('.on-disk', (el) => el.textContent).catch(() => '')), 'this vault\'s description does not show under the editor');

            // Back on the seeded vault, the draft is that vault's again.
            await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
              await waitFor('the note to go, back on the seeded vault', async () => (await frame.$('.desc-input')) && (await vaultNote(frame, 'description')) === '' && !(await frame.$('.on-disk')), 20_000);
              assert((await frame.inputValue('.desc-input')) === draft, 'the draft was lost on the way back');
            });
            await withSetting(ctx, FOLDER, other, async () => {
              await waitFor('the note to come back', async () => (await vaultNote(frame, 'description')) !== '', 20_000);
              await (await ask()).locator('.monaco-button', { hasText: /^Overwrite$/ }).click();
              await waitFor('the draft in the other vault', () => demoOne(other).includes(draft), 15_000);
              await waitFor('the editor to close', async () => !(await frame.$('.desc-editor')), 15_000);
            });
          },
        );
      },
    },
  ];
}

// ---------- an item's history of changes (SA-520) ----------

/** The History section's title, which opens and closes it. */
const HISTORY = '[data-toggle="history"]';

/** The changes listed in the History section, as text, newest first. */
const historyRows = (frame) => frame.$$eval('.commit .changes', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim())).catch(() => []);

/** Where the change `id` is in the window, or null when it is not drawn. */
const changeTop = (frame, id) => frame.evaluate((c) => document.querySelector(`[data-commit="${c}"]`)?.getBoundingClientRect().top ?? null, id).catch(() => null);

function historyScenarios() {
  return [
    {
      // Closed at first; opening it lists the newest changes, Show Older Changes adds more, and a change from outside
      // arrives without moving the one being read. The tab comes back with the section open, at the same place.
      name: 'vault-item-history',
      prompt: 'E2E vault item history',
      async run(ctx) {
        const dir = await makeBigVault([{ summary: 'Synthetic item 1', status: 'todo' }, { summary: 'Synthetic item 2', status: 'todo' }], ctx.s.dir);
        try {
          await turnOnHistory(dir);
          // Every other commit is SA-1's, so its 60 are not the vault's newest 60.
          addCommits(dir, 120, (i) => (i % 2 ? 2 : 1));
          await withSetting(ctx, FOLDER, dir, async () => {
            await openItemFromPalette(ctx, 'SA-1');
            let frame = await itemPanel(ctx, 'SA-1');
            assert((await frame.getAttribute(HISTORY, 'aria-expanded')) === 'false', 'History is open at first');
            await frame.click(HISTORY);
            await waitFor('the newest 25 changes', async () => (await historyRows(frame)).length === 25, 15_000);
            const newest = (await historyRows(frame))[0];
            assert(newest === 'Summary: Change 118 Change 120', `the newest change says "${newest}"`);
            assert(!/Synthetic Person/.test(await frame.$eval('[data-section="history"]', (el) => el.textContent)), "git's author is shown");

            await frame.click('[data-history="more"]');
            await waitFor('25 older changes', async () => (await historyRows(frame)).length === 50, 15_000);
            assert((await historyRows(frame))[49] === 'Summary: Change 20 Change 22', `the 50th change says "${(await historyRows(frame))[49]}"`);
            assert((await frame.evaluate(() => document.activeElement?.dataset?.history)) === 'more', 'Show Older Changes lost the keyboard');

            const read = await frame.evaluate(() => {
              const row = document.querySelectorAll('.commit')[20];
              window.scrollTo(0, window.scrollY + row.getBoundingClientRect().top + 5);
              return row.dataset.commit;
            });
            const before = await changeTop(frame, read);
            assert(before !== null && Math.abs(before + 5) <= 1, `the page did not scroll to the 21st change: it is at ${before}`);
            await withOutsideWriter(ctx.s, (svc) => svc.transition('SA-1', 'in_progress'), dir);
            await waitFor('the new change', async () => /^Status: To do In progress/.test((await historyRows(frame))[0] ?? ''), 15_000);
            const after = await changeTop(frame, read);
            assert(after !== null && Math.abs(after - before) <= 1, `the change being read moved from ${before} to ${after}`);

            await openItemFromPalette(ctx, 'SA-2');
            await itemPanel(ctx, 'SA-2');
            await openItemFromPalette(ctx, 'SA-1');
            frame = await itemPanel(ctx, 'SA-1');
            await waitFor('the changes again, where they were', async () => {
              const top = await changeTop(frame, read);
              return top !== null && Math.abs(top - after) <= 1;
            }, 15_000).catch(async () => {
              throw new Error(`the tab came back with ${(await historyRows(frame)).length} changes, the one being read at ${await changeTop(frame, read)}, not ${after}`);
            });
            // More first labels than a change has lines: the description's edit still shows, before them.
            const labels = Array.from({ length: 14 }, (_, i) => `l${i}`);
            await withOutsideWriter(ctx.s, (svc) => svc.updateItem('SA-1', { labels, description: 'A synthetic text' }), dir);
            await waitFor('the edited description before the labels', async () => /^Description edited: .*Label added: l0.* more changes$/.test((await historyRows(frame))[0] ?? ''), 15_000).catch(async () => {
              throw new Error(`the newest change says "${(await historyRows(frame))[0]}"`);
            });
            await frame.click(HISTORY);
            assert(!(await frame.$('.commits')), 'History did not close');
          });
        } finally {
          await removeOtherVault(dir);
        }
      },
    },
    {
      // The seeded vault is in no Git repository.
      name: 'vault-item-history-off',
      prompt: 'E2E vault item history off',
      async run(ctx) {
        await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
          await openItemFromPalette(ctx, 'DEMO-4');
          const frame = await itemPanel(ctx, 'DEMO-4');
          await frame.click(HISTORY);
          const said = () => frame.$eval('[data-section="history"] .sec-body', (el) => el.textContent.trim()).catch(() => '');
          await waitFor('the section to say there is no history', async () => (await said()) === 'This vault keeps no history: its folder is not in a Git repository.', 15_000).catch(async () => {
            throw new Error(`the section says "${await said()}"`);
          });
          assert(!(await frame.$('[data-history]')), 'the section offers more');
        });
      },
    },
  ];
}

// ---------- comments and the write lock (SA-454) ----------
// Each on a throwaway item (withThrowaway), so a comment, which cannot be removed, goes when the item does.

/** The composer's send button's text, or '' when there is none. */
const sendButtonText = (frame) => frame.$eval('[data-editor="send-comment"]', (el) => el.textContent.trim()).catch(() => '');

function commentScenarios() {
  return [
    {
      // A comment typed in the panel is on disk signed with Agent Vault: Comment Author; "me" there signs nothing.
      name: 'vault-item-comment',
      prompt: 'E2E vault item comment',
      async run(ctx) {
        await withSetting(ctx, 'agentVault.commentAuthor', 'e2e-reviewer', () =>
          withThrowaway(ctx, 'E2E vault comment', {}, async (frame, key) => {
            await waitFor('the composer to name the author', async () => (await sendButtonText(frame)) === 'Comment as e2e-reviewer', 15_000).catch(async () => {
              throw new Error(`the send button says "${await sendButtonText(frame)}"`);
            });
            assert(await frame.$eval('[data-editor="send-comment"]', (el) => el.disabled), 'Send is enabled with nothing written');
            await frame.fill('.comment-input', 'A synthetic review\n\n- one point');
            await frame.press('.comment-input', 'Control+Enter');
            const body = 'A synthetic review\n\n- one point';
            await waitFor('the comment on disk, signed e2e-reviewer', async () => JSON.stringify(((await onDisk(ctx, key)).comments ?? []).map((c) => [c.author, c.body])) === JSON.stringify([['e2e-reviewer', body]]), 15_000).catch(async () => {
              throw new Error(`the comments on disk are ${JSON.stringify((await onDisk(ctx, key)).comments)}`);
            });
            await waitFor('the comment in the panel, and the box empty', async () =>
              (await frame.$$eval('[data-section="comments"] .comment .author', (els) => els.map((e) => e.textContent.trim())).catch(() => [])).join() === 'e2e-reviewer' &&
              (await frame.inputValue('.comment-input')) === '', 15_000);

            // "me" names nobody: the composer says so, with no send button, and Ctrl+Enter writes nothing.
            await withSetting(ctx, 'agentVault.commentAuthor', 'me', async () => {
              await waitFor('the composer to say "me" is no name', async () => /names nobody/.test(await frame.$eval('.composer-problem', (el) => el.textContent).catch(() => '')), 15_000);
              assert(!(await frame.$('[data-editor="send-comment"]')), 'a send button is offered for "me"');
              assert(await frame.$('[data-action="openCommentSetting"]'), 'no Open Setting button');
              await frame.fill('.comment-input', 'Would be signed me');
              await frame.press('.comment-input', 'Control+Enter');
              await new Promise((r) => setTimeout(r, 1000));
              assert(((await onDisk(ctx, key)).comments ?? []).length === 1, 'a comment was added with "me" as the author');
            });
          }),
        );
      },
    },
    {
      // The tab is hidden while a comment waits on the write lock (SA-787). Shown again before the save ends, the box
      // still has the comment, locked, and it goes in once. Shown after a save that ended meanwhile, the box is empty;
      // after one that failed, it has the text, with the reason, and takes typing.
      name: 'vault-item-comment-saving-hidden',
      prompt: 'E2E vault item comment saving hidden',
      async run(ctx) {
        const { keyboard } = ctx.page;
        await withThrowaway(ctx, 'E2E vault comment saving hidden', {}, async (first, key) => {
          let frame = first;
          // Read as it is: a service that opens the vault could wait for the lock.
          const file = path.join(vaultDir(ctx.s), 'items', `${key}.md`);
          const times = (body) => readFileSync(file, 'utf8').split(body).length - 1;
          const box = () =>
            frame
              .$eval('.comment-composer', (el) => ({
                text: el.querySelector('.comment-input').value,
                locked: el.querySelector('.comment-input').readOnly,
                off: el.querySelector('[data-editor="send-comment"]')?.disabled,
                says: el.querySelector('.hint')?.textContent,
                error: el.querySelector('[data-error="comment"]')?.textContent.trim() ?? '',
              }))
              .catch(() => null);
          const say = (what, check) =>
            waitFor(what, async () => check((await box()) ?? {}), 15_000).catch(async () => {
              throw new Error(`${what}: the box is ${JSON.stringify(await box())}`);
            });
          const hide = async () => {
            await openItemFromPalette(ctx, 'DEMO-1');
            await itemPanel(ctx, 'DEMO-1');
          };
          const show = async () => {
            await tabs(ctx, key).first().click();
            frame = await itemPanel(ctx, key);
          };
          const sending = (body) => say(`"${body}" to be on its way`, (b) => b.text === body && b.locked && b.off && b.says === 'Adding the comment…');
          const send = async (body) => {
            await frame.fill('.comment-input', body);
            await frame.press('.comment-input', 'Control+Enter');
            await sending(body);
          };

          let letGo = await holdVaultLock(ctx);
          try {
            await send('Sent, then back early');
            await hide();
            await show();
            await sending('Sent, then back early');
            await frame.focus('.comment-input');
            await keyboard.press('Control+Enter');
            await keyboard.type('More');
            await settle(300);
            await sending('Sent, then back early');
            assert(times('Sent, then back early') === 0, 'the save did not wait for the lock');
          } finally {
            letGo();
          }
          await say('the box to empty', (b) => b.text === '' && !b.locked);
          await frame.focus('.comment-input');
          await keyboard.type('Typed after it');
          await settle(1000);
          assert((await box()).text === 'Typed after it', `after the save, the box is ${JSON.stringify(await box())}`);
          assert(times('Sent, then back early') === 1, `the comment is there ${times('Sent, then back early')} times`);

          letGo = await holdVaultLock(ctx);
          try {
            await send('Sent, then back late');
            await hide();
          } finally {
            letGo();
          }
          await waitFor('the second comment on disk', () => times('Sent, then back late') === 1, 15_000);
          await settle(1000);
          await show();
          await say('the box to be empty on the way back', (b) => b.text === '' && !b.locked && b.off);
          await waitFor('the second comment in the panel', async () => (await frame.$$('.comment')).length === 2, 15_000);

          // The item's file can't be read once the lock is free, so the vault refuses the comment.
          const good = readFileSync(file, 'utf8');
          letGo = await holdVaultLock(ctx);
          try {
            await send('Sent, then refused');
            await hide();
            writeFileSync(file, '---\nthis: [is not: valid\n---\n');
          } finally {
            letGo();
          }
          try {
            await waitFor('the refusal', async () => (await toastText(ctx)).includes(`Could not add the comment to ${key}`), 15_000).catch(async () => {
              throw new Error(`the toasts say: ${await toastText(ctx)}`);
            });
          } finally {
            writeFileSync(file, good);
          }
          await show();
          await say('the refused text to be back, with the reason', (b) => b.text === 'Sent, then refused' && !b.locked && !b.off && !!b.error);
          assert(times('Sent, then refused') === 0, 'the refused comment is on disk');
        });
      },
    },
    {
      // What is typed in an item's panel outlives its closed tab and a reloaded window, until it is cleared (SA-794). A
      // tab closed during a comment's save and opened again has the comment, locked, and it goes in once.
      name: 'vault-item-unsent-text',
      prompt: 'E2E vault item unsent text',
      async run(ctx) {
        const { keyboard } = ctx.page;
        await withThrowaway(ctx, 'E2E vault unsent text', { description: 'The first words.' }, async (first, key) => {
          let frame = first;
          const file = path.join(vaultDir(ctx.s), 'items', `${key}.md`);
          const before = readFileSync(file, 'utf8');
          const reopen = async () => {
            await openItemFromPalette(ctx, key);
            frame = await itemPanel(ctx, key);
          };
          const closeTab = async () => {
            const tab = tabs(ctx, key).first();
            await tab.hover();
            await tab.locator('.tab-actions .action-label').first().click();
            await waitFor(`${key}'s tab to close`, async () => (await tabs(ctx, key).count()) === 0, 10_000);
          };
          const shown = () =>
            frame
              .evaluate(() => ({
                summary: document.querySelector('.summary-input')?.value ?? null,
                description: document.querySelector('.desc-rich .ProseMirror')?.textContent ?? null,
                comment: document.querySelector('.comment-input').value,
                locked: document.querySelector('.comment-input').readOnly,
                notes: [...document.querySelectorAll('.summary-editor .note-text, .desc-editor .note-text')].map((n) => n.textContent),
                says: document.querySelector('.comment-composer .hint')?.textContent,
              }))
              .catch(() => null);
          const say = (what, check) =>
            waitFor(what, async () => check((await shown()) ?? {}), 15_000).catch(async () => {
              throw new Error(`${what}: the panel has ${JSON.stringify(await shown())}`);
            });
          const all = (d) => d.summary === 'A new summary' && d.description === 'More. The first words.' && d.comment === 'An unsent comment' && !d.locked && d.notes.length === 2;

          await frame.fill('.comment-input', 'An unsent comment');
          await frame.click('[data-edit="summary"]');
          await frame.fill('.summary-input', 'A new summary');
          await editDescription(ctx, frame, 'formatted');
          await settle(300);
          await keyboard.press('Control+Home');
          await keyboard.type('More. ');
          await closeTab();
          await reopen();
          await say('the typed text after closing the tab', all);

          await ctx.page.evaluate(() => (window.__e2eBeforeReload = true));
          await runCommand(ctx, 'Developer: Reload Window');
          await waitFor('the window to be reloaded', () => ctx.page.evaluate(() => !window.__e2eBeforeReload && !!document.querySelector('.monaco-workbench')).catch(() => false), 60_000);
          // The side bar comes back by itself; `sidebar()` would click its icon before it has, and close it.
          await frameWith(ctx.page, `.card[data-id$=":${ctx.id}"]`, 'the sidebar after the reload', 60_000);
          await reopen();
          await say('the typed text after a reload', all);
          assert(readFileSync(file, 'utf8') === before, 'the unsent text is in the vault');

          await frame.click('[data-editor="cancel-summary"]');
          await frame.click('[data-editor="cancel-description"]');
          await frame.fill('.comment-input', '');
          await closeTab();
          await reopen();
          await settle(1000);
          await say('nothing to come back once it is cleared', (d) => d.summary === null && d.description === null && d.comment === '');

          const letGo = await holdVaultLock(ctx);
          try {
            await frame.fill('.comment-input', 'Sent, then closed');
            await frame.press('.comment-input', 'Control+Enter');
            await say('the comment to be on its way', (d) => d.locked);
            await closeTab();
            await reopen();
            await say('the comment to be on its way in the new tab', (d) => d.comment === 'Sent, then closed' && d.locked && d.says === 'Adding the comment…');
            await frame.focus('.comment-input');
            await keyboard.press('Control+Enter');
            await settle(300);
          } finally {
            letGo();
          }
          await say('the box to empty', (d) => d.comment === '' && !d.locked);
          await waitFor('the comment in the panel', async () => (await frame.$$('.comment')).length === 1, 15_000);
          await settle(1000);
          assert(readFileSync(file, 'utf8').split('Sent, then closed').length === 2, 'the comment is not there exactly once');
        });
      },
    },
    {
      // SA-453's notice: a panel write that waits on another process's write lock says so after a second, the notice
      // goes when the write ends, and the edit lands. The lock is a fresh `.write-lock/` folder, removed after ~3 s.
      name: 'vault-item-write-waits-on-lock',
      prompt: 'E2E vault item write waits on lock',
      async run(ctx) {
        const lock = path.join(vaultDir(ctx.s), '.write-lock');
        let timer;
        try {
          await withThrowaway(ctx, 'E2E vault write waits on lock', {}, async (frame, key) => {
            const notice = `Still saving ${key}`;
            mkdirSync(lock);
            await frame.click('.chip.prio');
            await pickerRows(ctx, `Priority of ${key}`);
            await pickRow(ctx, 'High');
            timer = setTimeout(() => rmSync(lock, { recursive: true, force: true }), 3000);
            await waitFor('the still-saving notice', async () => (await toastText(ctx)).includes(notice), 10_000).catch(async () => {
              throw new Error(`the toasts say: ${await toastText(ctx)}`);
            });
            assert(existsSync(lock), 'the notice came only after the lock was gone');
            await frame.focus('[data-toggle="comments"]');
            await waitFor('the lock to be removed', () => !existsSync(lock), 10_000);
            await waitFor('the edit on disk', async () => (await onDisk(ctx, key)).priority === 'high', 15_000);
            await waitFor('the still-saving notice to close', async () => !(await toastText(ctx)).includes(notice), 10_000).catch(async () => {
              throw new Error(`the toasts still say: ${await toastText(ctx)}`);
            });
            await waitFor('the chip to say High', async () => (await chipText(frame, 'prio')) === 'High', 15_000);
            await panelKeyboardOn(ctx, frame, '[data-toggle="comments"]', 'on the control moved to while the edit was saved');
          });
        } finally {
          clearTimeout(timer);
          rmSync(lock, { recursive: true, force: true });
        }
      },
    },
  ];
}

// ---------- Start a worker on a ready item (SA-438) ----------
// A throwaway git repo in the sandbox (`worker-repo`) with a project agent and a settings file in its gitignored
// `.claude/`, named in `agentVault.projects` for DEMO and OTHER, so the start asks nothing. Each start makes a worktree
// under the repo's `.claude/worktrees/`; the repo is deleted after each scenario. No scenario here changes an item's
// status or readiness: the refused one assigns DEMO-2 and takes the assignee away again.

/** A repo of its own per scenario: a worker left running in an earlier one's worktree holds that folder on Windows. */
const workerRepo = (s, id) => path.join(s.dir, `worker-repo-${String(id).replace(/[^a-zA-Z0-9]/g, '').slice(-12)}`);
const WORKER_AGENT = 'e2e-worker';
const RELATIVE_HOOK = 'node e2e-relative-hook.js';

function makeWorkerRepo(s, id, local = {}) {
  const repo = workerRepo(s, id);
  rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  mkdirSync(path.join(repo, '.claude', 'agents'), { recursive: true });
  writeFileSync(path.join(repo, '.gitignore'), '.claude/\n');
  writeFileSync(path.join(repo, 'README.md'), '# Synthetic repo for the end-to-end tests\n');
  writeFileSync(path.join(repo, '.claude', 'agents', `${WORKER_AGENT}.md`), `---\nname: ${WORKER_AGENT}\ndescription: Synthetic worker agent for the end-to-end tests.\n---\n\nSynthetic.\n`);
  writeFileSync(path.join(repo, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Bash(echo e2e)'], ask: ['Bash(echo ask)'], defaultMode: 'bypassPermissions' } }));
  writeFileSync(path.join(repo, '.claude', 'settings.local.json'), JSON.stringify({ ...local, hooks: { ...local.hooks, SessionStart: [{ hooks: [{ type: 'command', command: RELATIVE_HOOK }] }] } }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('add', '.');
  git('commit', '-q', '-m', 'synthetic');
  return repo;
}

/**
 * Runs `fn(repo)` with the repo made, named for DEMO and OTHER, the vault server on, and the view on the seeded vault.
 * The usage warning's thresholds (SA-460) are 100% unless `settings.usageWarn` says otherwise: the start still reads the
 * plan's usage, through the stand-in's Check now answer when none is stored, but no figure a scenario leaves stored
 * (the chat's 86%, say) makes it ask. `settings.agent: null` remembers no agent, so the start asks for one;
 * `settings.vault` is another vault's folder, with a DEMO-1; `settings.local` is more for the repo's `settings.local.json`;
 * `settings.inFolder` takes the repo's Git away and saves the projects as ones whose work is done in the folder (SA-865).
 */
function withWorkerRepo(ctx, fn, settings = {}) {
  const repo = makeWorkerRepo(ctx.s, ctx.id, settings.local);
  if (settings.inFolder) rmSync(path.join(repo, '.git'), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const entry = { folder: repo, ...(settings.agent === null ? {} : { agent: WORKER_AGENT }), ...(settings.inFolder ? { worktree: false } : {}) };
  const projects = { DEMO: entry, OTHER: entry };
  const warn = { fiveHour: 100, weekly: 100, ...settings.usageWarn };
  const onVault = () => (settings.vault ? withVault(ctx, (frame) => fn(repo, frame), settings.vault, 'DEMO-1') : withVault(ctx, (frame) => fn(repo, frame)));
  const view = () => (settings.startWorkerIn ? withSetting(ctx, 'agentVault.startWorkerIn', settings.startWorkerIn, onVault) : onVault());
  const inner = () =>
    withSetting(ctx, 'agentVault.projects', projects, () =>
      withSetting(ctx, 'agentVault.giveToSessions', true, () =>
        withSetting(ctx, 'agentVault.workerUsageWarnFiveHour', warn.fiveHour, () => withSetting(ctx, 'agentVault.workerUsageWarnWeekly', warn.weekly, view)),
      ),
    );
  return inner().finally(() => {
    try {
      rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // A process still in the worktree holds it on Windows; the sandbox goes at the end of the run.
    }
  });
}

/** The events since `since`. */
export const eventsSince = (ctx, since) => events(ctx.s).filter((e) => e.i >= since);
export const markNow = (ctx) => {
  const all = events(ctx.s);
  return all.length ? all[all.length - 1].i + 1 : 0;
};

/** Hovers a row and clicks its Start a Worker. */
export async function clickStart(frame, key) {
  const wrap = frame.locator(`.row-wrap:has(.row[data-key="${key}"])`).first();
  await wrap.hover();
  await wrap.locator(`[data-start="${key}"]`).click();
}

/** A worker's worktree folder: under the repo's `.claude/worktrees/`, named for the key. */
export const assertWorktree = (repo, cwd, key) => {
  const prefix = path.join(repo, '.claude', 'worktrees', `worker-${key.toLowerCase()}-`);
  assert(typeof cwd === 'string' && cwd.toLowerCase().startsWith(prefix.toLowerCase()), `the worker started in ${cwd}, not a worktree under ${prefix}`);
  assert(existsSync(path.join(cwd, '.git')), `${cwd} is not a git worktree`);
};

/** Runs `fn` with `repo` trusted in the sandbox's own `.claude.json`, as Claude Code's trust question leaves it (SA-608). */
async function withTrust(ctx, repo, fn) {
  const file = path.join(ctx.s.claudeConfig, '.claude.json');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const state = before === undefined ? {} : JSON.parse(before);
  const key = realpathSync.native(repo).replace(/\\/g, '/');
  writeFileSync(file, JSON.stringify({ ...state, projects: { ...state.projects, [key]: { hasTrustDialogAccepted: true } } }));
  try {
    return await fn();
  } finally {
    if (before === undefined) rmSync(file, { force: true });
    else writeFileSync(file, before);
  }
}

/**
 * The `--settings` value: one JSON with both of the repo's files in it, without the mode a repo cannot set, and with the
 * shared file's allow rule only when the repo is trusted (SA-608).
 */
function assertSettings(value, what, { trusted = false } = {}) {
  let s;
  try {
    s = JSON.parse(value.trim().startsWith('{') ? value : readFileSync(value, 'utf8'));
  } catch (err) {
    throw new Error(`${what}: --settings is not JSON: ${err.message}`);
  }
  assert(s.hooks?.SessionStart?.[0]?.hooks?.[0]?.command === RELATIVE_HOOK, `${what}: the local file's hook is missing: ${JSON.stringify(s)}`);
  const want = { ...(trusted ? { allow: ['Bash(echo e2e)'] } : {}), ask: ['Bash(echo ask)'] };
  assert(JSON.stringify(s.permissions) === JSON.stringify(want), `${what}: the shared file's permissions are not ${JSON.stringify(want)}: ${JSON.stringify(s)}`);
}

/** The session log a stand-in wrote for `session`, in any projects folder, once it has a line with `needle`. */
function logWith(ctx, session, needle) {
  const projects = path.join(ctx.s.claudeConfig, 'projects');
  return waitFor(`the worker's log to have "${needle}"`, () => {
    for (const d of existsSync(projects) ? readdirSync(projects) : []) {
      const f = path.join(projects, d, `${session}.jsonl`);
      if (existsSync(f)) {
        const text = readFileSync(f, 'utf8');
        if (text.includes(needle)) return text;
      }
    }
    return undefined;
  }, 20_000);
}

const quickInput = (ctx) => ctx.page.locator('.quick-input-widget');
export async function pickerTitled(ctx, title) {
  await waitFor(`the picker "${title}"`, async () => (await quickInput(ctx).isVisible()) && ((await quickInput(ctx).locator('.quick-input-title').first().innerText().catch(() => '')) || '').includes(title), 15_000, 200);
}

/** The message that a worker on `key` started, shown since `from`; it may have hidden itself by the time it is read. */
const startTold = (ctx, key, from) =>
  waitFor('the start to be told', async () => (await toastsSince(ctx, from)).find((t) => t.text.includes(`Started a worker on ${key}`))?.text, 10_000);

function startWorkerScenarios() {
  return [
    {
      name: 'vault-start-worker-chat-here',
      prompt: 'E2E vault start worker chat here',
      async run(ctx) {
        await withWorkerRepo(ctx, (repo, frame) => withTrust(ctx, repo, async () => {
          const since = markNow(ctx);
          const from = Date.now();
          await clickStart(frame, 'DEMO-5');
          const started = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === 'DEMO-5'), 30_000);
          assert(started.how === 'chatHere' && started.agent === WORKER_AGENT, `started ${JSON.stringify(started)}`);
          assertWorktree(repo, started.cwd, 'DEMO-5');
          const ev = await waitFor('the stand-in to start', () => eventsSince(ctx, since).find((e) => e.event === 'start' && e.args.includes('--agent')), 20_000);
          const { args } = ev;
          // `--mcp-config` first, since it is variadic; `--settings` right after it, before chatArgs' first option.
          assert(args[0] === '--mcp-config' && args[2] === '--settings' && args[4] === '-p', `the arguments were ${JSON.stringify(args.map((a) => a.slice(0, 40)))}`);
          assertVaultEntry(ev.mcpConfig, vaultDir(ctx.s), 'the worker');
          // A file's path, never the settings themselves, which the "Starting:" log line would show.
          assert(/settings-[0-9a-f]{16}\.json$/.test(args[3] ?? ''), `--settings is not a settings file: ${String(args[3]).slice(0, 60)}`);
          assertSettings(args[3], 'the worker', { trusted: true });
          assert(args[args.indexOf('--agent') + 1] === WORKER_AGENT, `--agent was ${args[args.indexOf('--agent') + 1]}`);
          assert(args[args.indexOf('--name') + 1] === 'DEMO-5 worker: E2E vault urgent ready bug', `--name was ${args[args.indexOf('--name') + 1]}`);
          const log = await logWith(ctx, ev.session, 'Claim this item, not the first ready one');
          assert(log.includes('Work DEMO-5: \\"E2E vault urgent ready bug\\"'), 'the first message does not name DEMO-5');
          const cwd = log
            .split('\n')
            .filter((l) => l.includes('Claim this item'))
            .map((l) => {
              try {
                return JSON.parse(l);
              } catch {
                return {};
              }
            })
            .find((r) => typeof r.cwd === 'string')?.cwd;
          assert(cwd, 'the first message has no cwd in the log');
          assert(cwd.toLowerCase() === started.cwd.toLowerCase(), `the session ran in ${cwd}, not ${started.cwd}`);
          const told = await startTold(ctx, 'DEMO-5', from);
          assert(told.includes('Started a worker on DEMO-5 as e2e-worker'), `the agent is not named: ${told}`);
          assert(told.includes("with a relative command won't run there"), 'the relative hook is not mentioned');
          assert(told.includes("doesn't take it from a repo's settings files: permissions.defaultMode."), `the mode left out is not mentioned: ${told}`);
          assert(!told.includes('until you trust'), `a trusted repo's rules are said to be left out: ${told}`);
        }));
      },
    },
    {
      name: 'vault-start-worker-terminal',
      prompt: 'E2E vault start worker terminal',
      async run(ctx) {
        await withWorkerRepo(
          ctx,
          async (repo) => {
            const since = markNow(ctx);
            const from = Date.now();
            await openItemFromPalette(ctx, 'OTHER-1');
            const panel = await itemPanel(ctx, 'OTHER-1');
            await panel.locator('.start-worker').click();
            const ev = await waitFor('the terminal stub to be run', () => eventsSince(ctx, since).find((e) => e.event === 'terminal-resume'), 30_000);
            const { argv } = ev;
            assert(argv[0] === '--mcp-config' && /agent-vault-[0-9a-f]{12}\.json$/.test(argv[1] ?? ''), `the terminal ran ${JSON.stringify(argv.map((a) => a.slice(0, 60)))}`);
            assertVaultEntry(ev.mcpConfig, vaultDir(ctx.s), 'the worker terminal');
            assert(argv[2] === '--settings' && /settings-[0-9a-f]{16}\.json$/.test(argv[3] ?? ''), `no --settings file: ${JSON.stringify(argv.slice(0, 6))}`);
            assertSettings(argv[3], 'the worker terminal');
            assert(argv[4] === '--session-id' && /^[0-9a-f-]{36}$/.test(argv[5]), `no --session-id: ${JSON.stringify(argv.slice(4, 6))}`);
            assert(JSON.stringify(argv.slice(6, 10)) === JSON.stringify(['--agent', WORKER_AGENT, '--name', 'OTHER-1 worker: E2E vault other project thing']), `the terminal ran ${JSON.stringify(argv.slice(6, 10))}`);
            const prompt = argv[10];
            assert(argv.length === 11 && prompt.startsWith('Work OTHER-1: "E2E vault other project thing". Claim this item, not the first ready one.'), `the prompt was ${String(prompt).slice(0, 120)}`);
            assertWorktree(repo, ev.cwd, 'OTHER-1');
            const told = await startTold(ctx, 'OTHER-1', from);
            assert(told.includes('until you trust the repo in Claude Code: permissions.allow.'), `the allow rule left out is not mentioned: ${told}`);
            // Two values Claude Code would refuse the local file for: its good hook arrived all the same (SA-614).
            assert(/doesn't accept cleanupPeriodDays, hooks\.PreToolUse in \S.*settings\.local\.json, so only that file's other rules/.test(told), `the refused file is not mentioned: ${told}`);
            await waitFor('the lost hook to be told', async () => (await toastsSince(ctx, from)).some((t) => /Some hooks or permission rules in .*settings\.local\.json were not passed .*: hooks\.PreToolUse has a value/.test(t.text)), 10_000);
            const passed = JSON.parse(readFileSync(argv[3], 'utf8'));
            assert(passed.cleanupPeriodDays === undefined && passed.hooks.PreToolUse === undefined, `a value Claude Code refuses was passed on: ${JSON.stringify(passed)}`);
          },
          { startWorkerIn: 'terminal', local: { cleanupPeriodDays: 'x', hooks: { PreToolUse: 'x' } } },
        );
      },
    },
    {
      // SA-865: a project saved as In the folder, in a folder with no Git, with workerWorktree on. On throwaway items, since
      // the worker's tab stays open.
      name: 'vault-start-worker-in-the-folder',
      prompt: 'E2E vault start worker in the folder',
      async run(ctx) {
        const summary = 'E2E work done in the folder';
        const keys = await withOutsideWriter(ctx.s, async (svc) => [await svc.createItem({ project: 'DEMO', summary }), await svc.createItem({ project: 'DEMO', summary: 'E2E second in the folder' })].map((i) => i.key));
        const [first, second] = keys;
        const press = async (key) => {
          await openItemFromPalette(ctx, key);
          await (await itemPanel(ctx, key)).locator('.start-worker').click();
        };
        try {
          await withWorkerRepo(
            ctx,
            async (repo) => {
              const since = markNow(ctx);
              await press(first);
              // Nothing is asked on the way: a question would hold the start.
              const started = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === first), 30_000);
              assert(started.how === 'chatHere' && started.agent === WORKER_AGENT, `started ${JSON.stringify(started)}`);
              assert(started.cwd.toLowerCase() === repo.toLowerCase(), `the worker started in ${started.cwd}, not ${repo}`);
              const ev = await waitFor('the stand-in to start', () => eventsSince(ctx, since).find((e) => e.event === 'start' && e.args.includes('--agent')), 20_000);
              assert(!ev.args.includes('--settings'), `it was given settings: ${JSON.stringify(ev.args.map((a) => a.slice(0, 40)))}`);
              const want = `Work ${first}: "${summary}". Claim this item, not the first ready one. If it is already assigned to another agent when you check, stop without changing anything and report that. If your claim is refused, stop. Do not pick another item. Follow your role file to where it says to stop, then end with your final report.`;
              const sent = (await logWith(ctx, ev.session, 'Claim this item')).split('\n').filter((l) => l.includes('Claim this item'));
              assert(sent.some((l) => l.includes(JSON.stringify(want))), `the first message was ${sent[0]}`);

              const again = markNow(ctx);
              await press(second);
              const box = await modal(ctx, `A worker on ${first} is still open in`);
              await strayKey(ctx, box, "Don't Start");
              await new Promise((r) => setTimeout(r, 1_500));
              const opened = eventsSince(ctx, again).filter((e) => ['vault-start-worker', 'start', 'terminal-resume'].includes(e.event));
              assert(!opened.length, `something started anyway: ${JSON.stringify(opened)}`);
              for (const made of ['.git', path.join('.claude', 'worktrees')]) assert(!existsSync(path.join(repo, made)), `${made} was made`);
            },
            { inFolder: true },
          );
        } finally {
          await withOutsideWriter(ctx.s, async (svc) => {
            for (const key of keys) await svc.deleteItem(key, false);
          });
        }
      },
    },
    {
      // SA-604: the worker's tab closed, its session opened again from the sidebar and continued in each way.
      name: 'vault-worker-continued',
      prompt: 'E2E vault worker continued',
      async run(ctx) {
        const { key } = await withOutsideWriter(ctx.s, (svc) => svc.createItem({ project: 'DEMO', summary: 'E2E worker continued' }));
        const handLogs = [];
        /** The one `--settings` file on a command line; undefined for none. */
        const settingsFile = (argv) => {
          assert(argv.filter((a) => a === '--settings').length <= 1, `--settings is there twice: ${JSON.stringify(argv)}`);
          return argv.includes('--settings') ? argv[argv.indexOf('--settings') + 1] : undefined;
        };
        const chatStart = async (session, text, before = async () => undefined) => {
          const since = markNow(ctx);
          const frame = await openTranscript(session);
          await chatHere(frame);
          await before(frame);
          await sendChecked(session, text);
          const start = await waitFor('the chat to start', () => eventsSince(ctx, since).find((e) => e.event === 'start' && e.args.includes('--resume') && e.args.includes(session.id)), 20_000);
          // A chat still replying asks before it is continued elsewhere.
          await waitFor('its reply to end', () => eventsSince(ctx, since).find((e) => e.event === 'turn-end' && e.session === session.id), 20_000);
          return start;
        };
        /**
         * SA-610: once Claude Code has said which managed settings apply, every tab's chat bar is drawn again. The page gets what the
         * extension last sent it, with another mode: the draft, the focus and an open picker stay, and the picker shows the new mode.
         */
        const keepsWhatTheUserDoes = async (frame) => {
          await frame.evaluate(() => window.addEventListener('message', (e) => e.data?.type === 'chatState' && (window.e2eState = e.data)));
          await pickChatOption(frame, 'effort', 'low');
          await waitFor('the state of the chat bar', () => frame.evaluate(() => window.e2eState?.effort === 'low'), 5_000);
          const sent = await frame.evaluate(() => window.e2eState);
          const other = sent.mode === 'plan' ? 'ask' : 'plan';
          const draw = async (mode) => {
            await frame.evaluate((state) => window.postMessage(state, '*'), { ...sent, mode });
            await waitFor(`the chip to show ${mode}`, async () => (await chatPicker(frame, 'mode')).value === mode, 5_000);
          };
          const now = () => frame.evaluate(() => {
            const [box, menu, at] = [document.getElementById('composer-input'), document.getElementById('chat-pick-menu'), document.activeElement];
            return { text: box.value, caret: box.selectionStart, open: !menu.hidden, focus: at?.id || at?.dataset.value, shown: menu.querySelector('[aria-selected="true"]')?.dataset.value };
          });
          const is = async (what, want) => {
            const got = await now();
            assert(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
          };
          await frame.fill('#composer-input', 'Half a message');
          await frame.$eval('#composer-input', (el) => (el.focus(), el.setSelectionRange(4, 4)));
          await draw(other);
          await is('drawn again while typing', { text: 'Half a message', caret: 4, open: false, focus: 'composer-input' });
          await draw(sent.mode);
          await openChatPicker(frame, 'mode');
          await ctx.page.keyboard.press('End');
          const { focus } = await now();
          assert(focus && focus !== sent.mode && focus !== 'chat-mode', `End went to ${focus}`);
          await draw(other);
          await is('drawn again with the mode list open', { text: 'Half a message', caret: 4, open: true, focus, shown: other });
          await draw(sent.mode);
          await ctx.page.keyboard.press('Escape');
          await waitFor('the list to close', async () => !(await now()).open, 5_000);
          await frame.fill('#composer-input', '');
        };
        try {
          await withWorkerRepo(ctx, async (repo) => {
            const since = markNow(ctx);
            await openItemFromPalette(ctx, key);
            await (await itemPanel(ctx, key)).locator('.start-worker').click();
            const first = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'start' && e.args.includes('--agent')), 30_000);
            const cwd = (await waitFor('the start to be recorded', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === key), 20_000)).cwd;
            assertSettings(settingsFile(first.args) ?? '{}', 'the first start');
            await waitFor("the worker's first turn to end", () => eventsSince(ctx, since).find((e) => e.event === 'turn-end' && e.session === first.session), 30_000);
            await resetWorkbench(ctx.page);
            await waitFor("the worker's process to end with its tab", () => eventsSince(ctx, since).find((e) => e.event === 'exit' && e.session === first.session), 20_000);

            const worker = { ...ctx, id: first.session, title: `${key} worker` };
            const chat = await chatStart(worker, 'Go on in a new tab.', keepsWhatTheUserDoes);
            assertSettings(settingsFile(chat.args) ?? '{}', 'Chat here in a new tab');

            let at = markNow(ctx);
            await click(worker, '#composer-more');
            await click(worker, '#composer-menu [data-to-terminal]');
            const terminal = () => waitFor('the terminal to run', () => eventsSince(ctx, at).find((e) => e.event === 'terminal-resume' && e.argv.includes(worker.id)), 20_000);
            const inTerminal = await terminal();
            assertSettings(settingsFile(inTerminal.argv) ?? '{}', 'Continue in terminal');
            assert(inTerminal.cwd.toLowerCase() === cwd.toLowerCase(), `it ran in ${inTerminal.cwd}`);

            await resetWorkbench(ctx.page);
            at = markNow(ctx);
            await sidebarMenu(worker, 'Resume Session');
            // Typed into the shell, which hands the path over as one argument.
            const resumed = await terminal();
            assert(resumed.argv[0] === '--mcp-config' && resumed.argv[2] === '--settings' && resumed.argv.slice(4).join(' ') === `--resume ${worker.id}`, `Resume ran ${JSON.stringify(resumed.argv)}`);
            assertSettings(resumed.argv[3], 'Resume');

            /** Continues a session in `name`, a worktree of the same repo that SessionsAI did not make: it gets no settings. */
            const inWorktree = async (name, id, prompt) => {
              const dir = path.join(repo, '.claude', 'worktrees', name);
              execFileSync('git', ['worktree', 'add', '-q', '--detach', dir], { cwd: repo, stdio: 'pipe' });
              const logs = path.join(ctx.s.claudeConfig, 'projects', projectDirName(dir));
              mkdirSync(logs, { recursive: true });
              const log = path.join(logs, `${id}.jsonl`);
              handLogs.push(log);
              writeFileSync(log, linkedLog({ id, cwd: dir }, { prompt, branch: 'e2e-by-hand', hoursAgo: 2 }));
              // A log just written reads as one open somewhere else.
              const old = new Date(Date.now() - 2 * 3_600_000);
              utimesSync(log, old, old);
              // A project other than the workspace's starts collapsed.
              await (await sidebar(ctx)).locator('.group').filter({ hasText: name }).locator('.group-header').click({ timeout: 20_000 });
              const other = await chatStart({ ...ctx, id, title: prompt }, 'Go on here.');
              assert(settingsFile(other.args) === undefined, `a session in ${name} got ${JSON.stringify(other.args)}`);
            };
            await inWorktree('by-hand', 'e2e00000-0000-4000-8000-000000604604', 'E2E vault session in a worktree made by hand');
            assert(!(await toastText(ctx)).includes('could not be passed'), `a warning shows: ${await toastText(ctx)}`);

            // One that looks like a worker's, with no record of it: told, with what to do (SA-853).
            await resetWorkbench(ctx.page);
            const from = Date.now();
            await inWorktree('worker-demo-99-abc123', 'e2e00000-0000-4000-8000-000000853853', 'E2E vault session with no record of its worktree');
            await waitFor('the warning', async () => (await toastsSince(ctx, from)).some((t) => /could not be passed .*SessionsAI has no record that it made that worktree\..* start a new worker on DEMO-99, or commit the settings/.test(t.text)), 10_000);
            await resetWorkbench(ctx.page);
          });
        } finally {
          for (const log of handLogs) rmSync(log, { force: true });
          await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false));
        }
      },
    },
    {
      // SA-622: a value the table of shapes lets through, which Claude Code then refuses.
      name: 'vault-worker-settings-refused',
      prompt: 'E2E vault worker settings refused',
      async run(ctx) {
        const { key } = await withOutsideWriter(ctx.s, (svc) => svc.createItem({ project: 'DEMO', summary: 'E2E worker settings refused' }));
        try {
          await withWorkerRepo(
            ctx,
            async () => {
              const since = markNow(ctx);
              const from = Date.now();
              await openItemFromPalette(ctx, key);
              await (await itemPanel(ctx, key)).locator('.start-worker').click();
              const asked = await waitFor('the settings to be asked about', () => eventsSince(ctx, since).find((e) => e.event === 'settings-asked'), 30_000);
              assert(asked.refused, 'the stand-in took the settings');
              const ended = (n) => waitFor(`turn ${n} to end`, () => eventsSince(ctx, since).filter((e) => e.event === 'turn-end' && e.session === asked.session)[n - 1], 30_000);
              assert((await ended(1)).how === 'interrupted', 'the first turn was not stopped');

              const says = (text) => /it doesn't accept language\. None of the hooks and permission rules passed on from .* apply there, so the turn was stopped\./.test(text) && !text.includes('e2e-refused');
              await waitFor('the warning', async () => (await toastsSince(ctx, from)).some((t) => says(t.text)), 10_000);
              const worker = { ...ctx, id: asked.session, title: `${key} worker` };
              const page = async () => (await transcript(worker)).evaluate(() => document.body.innerText.replace(/\s+/g, ' '));
              await waitFor('the tab to say why', async () => says(await page()), 10_000);

              await sendChecked(worker, 'Go on without them.');
              assert((await ended(2)).how !== 'interrupted', 'the next turn was stopped too');
              const mine = eventsSince(ctx, since).filter((e) => e.session === asked.session);
              assert(mine.filter((e) => e.event === 'start').length === 1, 'the next message started another process');
              assert(mine.filter((e) => e.event === 'settings-asked').length === 1, 'the process was asked twice');
              await resetWorkbench(ctx.page);
            },
            { local: { language: 'e2e-refused' } },
          );
        } finally {
          await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false));
        }
      },
    },
    {
      // SA-530: Default (no agent) picked for each start. The vault is one of its own, in a folder whose name has spaces
      // and characters a shell or Markdown acts on, so the path must arrive as it is in Chat here and in a terminal.
      name: 'vault-worker-no-agent',
      prompt: 'E2E vault worker no agent',
      async run(ctx) {
        const { VaultService } = require(HOST);
        const dir = mkdtempSync(path.join(ctx.s.dir, "vault no agent & it's (a) #1 _x_ $HOME %TEMP% "));
        const svc = new VaultService({ log: () => undefined });
        try {
          try {
            await svc.init(dir);
            await svc.createProject({ key: 'DEMO', name: 'No agent vault' });
            for (const where of ['chat here', 'terminal']) await svc.createItem({ project: 'DEMO', summary: `E2E no agent ${where}` });
          } finally {
            await svc.stopWatching();
          }
          const protocol = path.join(dir, 'PROTOCOL.md');
          writeFileSync(protocol, '# Synthetic protocol for the end-to-end tests\n');
          const message = (key, where) =>
            `Work ${key}: "E2E no agent ${where}". Claim this item, not the first ready one. If it is already assigned to another agent when you check, stop without changing anything and report that. If your claim is refused, stop. Do not pick another item. Follow the agent vault's rules in \`${protocol}\` through to in_review, then end with your final report. If work in this repo goes through pull requests, open one and link it before in_review.`;
          /** Starts a worker on `key` with no agent, and returns what `event` recorded of its process. */
          const start = async (frame, key, event) => {
            const since = markNow(ctx);
            await clickStart(frame, key);
            await pickerTitled(ctx, `Start a Worker on ${key}: agent`);
            await ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Default (no agent)' }).first().click();
            const started = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === key), 30_000);
            assert(started.agent === null, `it started as ${started.agent}`);
            return waitFor('its process', () => eventsSince(ctx, since).find((e) => e.event === event), 30_000);
          };
          await withWorkerRepo(
            ctx,
            async (_repo, frame) => {
              const chat = await start(frame, 'DEMO-1', 'start');
              assert(!chat.args.includes('--agent'), `Chat here ran ${JSON.stringify(chat.args)}`);
              const log = await logWith(ctx, chat.session, 'Claim this item');
              const want = message('DEMO-1', 'chat here');
              const sent = log.split('\n').filter((l) => l.includes('Claim this item'));
              assert(sent.some((l) => l.includes(JSON.stringify(want).slice(1, -1))), `the first message was ${sent[0]}`);
              await withSetting(ctx, 'agentVault.startWorkerIn', 'terminal', async () => {
                const { argv } = await start(frame, 'DEMO-2', 'terminal-resume');
                assert(!argv.includes('--agent'), `the terminal ran ${JSON.stringify(argv)}`);
                assert(argv.at(-1) === message('DEMO-2', 'terminal'), `the prompt was ${argv.at(-1)}`);
              });
            },
            { agent: null, vault: dir },
          );
        } finally {
          await removeOtherVault(dir);
        }
      },
    },
    {
      // SA-594: the repo's committed agents folder lacks the saved agent, so the worktree's copy does too. On a throwaway
      // item, since the start that goes ahead at the end would make a later one on the same item ask first.
      name: 'vault-worker-agent-not-committed',
      prompt: 'E2E vault worker agent not committed',
      async run(ctx) {
        await withWorkerRepo(ctx, async (repo) => {
          const agents = path.join(repo, '.claude', 'agents');
          const git = (...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
          renameSync(path.join(agents, `${WORKER_AGENT}.md`), path.join(agents, 'new-role.md'));
          writeFileSync(path.join(agents, 'other.md'), '---\nname: e2e-other\ndescription: Synthetic committed agent.\n---\n\nSynthetic.\n');
          writeFileSync(path.join(repo, '.gitignore'), '.claude/worktrees/\n');
          git('add', '.gitignore', '.claude/agents/other.md');
          git('commit', '-q', '-m', 'synthetic agent');
          const worktrees = path.join(repo, '.claude', 'worktrees');
          const { key } = await withOutsideWriter(ctx.s, (svc) => svc.createItem({ project: 'DEMO', summary: 'E2E agent not committed' }));
          const start = async () => {
            await openItemFromPalette(ctx, key);
            await (await itemPanel(ctx, key)).locator('.start-worker').click();
          };
          try {
            const since = markNow(ctx);
            await start();
            const refused = await waitFor('the refusal', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker-refused' && e.key === key), 30_000);
            assert(refused.reason.includes(`the agent ${WORKER_AGENT} is not in the worktree`), `it was refused with ${refused.reason}`);
            await waitFor('the refusal to be told', async () => (await toastText(ctx)).includes('Commit .claude/agents/new-role.md'), 10_000);
            assert(!existsSync(worktrees) || !readdirSync(worktrees).length, 'the worktree is still there');
            assert(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length === 1, 'git still lists the worktree');
            await new Promise((r) => setTimeout(r, 1_500));
            const opened = eventsSince(ctx, since).filter((e) => ['vault-start-worker', 'start', 'terminal-resume'].includes(e.event));
            assert(!opened.length, `something started anyway: ${JSON.stringify(opened)}`);

            git('add', '.claude/agents/new-role.md');
            git('commit', '-q', '-m', 'synthetic worker agent');
            const again = markNow(ctx);
            await start();
            const started = await waitFor('the worker to start', () => eventsSince(ctx, again).find((e) => e.event === 'vault-start-worker' && e.key === key), 30_000);
            assert(started.agent === WORKER_AGENT, `it started as ${started.agent}`);
            assertWorktree(repo, started.cwd, key);
          } finally {
            await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false));
          }
        });
      },
    },
    // SA-532: a worker in a terminal whose `claude` is a .cmd file, on a vault of its own. What follows each "&" does
    // nothing, should cmd ever run it.
    ...(process.platform === 'win32'
      ? [
          {
            name: 'vault-start-worker-cmd-shim',
            prompt: 'E2E vault start worker through a cmd file',
            async run(ctx) {
              const { VaultService } = require(HOST);
              const dir = mkdtempSync(path.join(ctx.s.dir, 'vault cmd shim '));
              const svc = new VaultService({ log: () => undefined });
              const summary = 'Make 6" & rem wide, %TEMP% ^up';
              const odd = 'e2e&rem';
              try {
                try {
                  await svc.init(dir);
                  await svc.createProject({ key: 'DEMO', name: 'Cmd shim vault' });
                  for (let i = 0; i < 3; i++) await svc.createItem({ project: 'DEMO', summary });
                } finally {
                  await svc.stopWatching();
                }
                writeFileSync(path.join(dir, 'PROTOCOL.md'), '# Synthetic protocol for the end-to-end tests\n');
                await withWorkerRepo(
                  ctx,
                  async (repo, frame) => {
                    writeFileSync(path.join(repo, '.claude', 'agents', 'odd.md'), `---\nname: ${odd}\ndescription: Synthetic agent with an odd name.\n---\n\nSynthetic.\n`);
                    const worktrees = () => (existsSync(path.join(repo, '.claude', 'worktrees')) ? readdirSync(path.join(repo, '.claude', 'worktrees')).length : 0);
                    /** Starts a worker on `key` as `agent`, picked, and returns the event `event`. */
                    const start = async (key, agent, event) => {
                      const since = markNow(ctx);
                      await clickStart(frame, key);
                      await pickerTitled(ctx, `Start a Worker on ${key}: agent`);
                      await ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: agent }).first().click();
                      return waitFor(`"${event}" for ${key}`, () => eventsSince(ctx, since).find((e) => e.event === event), 30_000);
                    };
                    const prompt = (key) => `Work ${key}: ${JSON.stringify(summary)}. Claim this item, not the first ready one.`;
                    // The options before the message, without the values that differ each time.
                    const check = (argv, agent, name, extra) => {
                      const flags = ['--mcp-config', '--settings', ...extra, '--session-id', '--agent', '--name'];
                      assert(JSON.stringify(argv.filter((_a, i) => i % 2 === 0).slice(0, -1)) === JSON.stringify(flags) && argv.length === flags.length * 2 + 1, `the terminal ran ${JSON.stringify(argv)}`);
                      assert(argv[argv.indexOf('--agent') + 1] === agent && argv[argv.indexOf('--name') + 1] === name, `the terminal ran ${JSON.stringify(argv)}`);
                      assertSettings(argv[3], 'the worker terminal');
                    };

                    // npm's .cmd is left out, so everything arrives as it is, the agent's name too.
                    await withCmdShim(ctx, 'npm', async () => {
                      const ev = await start('DEMO-1', odd, 'terminal-resume');
                      check(ev.argv, odd, `DEMO-1 worker: ${summary}`, []);
                      assert(ev.argv.at(-1).startsWith(prompt('DEMO-1')) && ev.argv.at(-1).endsWith('final report.'), `the prompt was ${ev.argv.at(-1)}`);
                      assertVaultEntry(ev.mcpConfig, dir, 'the worker terminal');
                      assertWorktree(repo, ev.cwd, 'DEMO-1');
                    });
                    // Another .cmd, which may put quotes of its own round its arguments (this one's program is not node.exe): the
                    // message is in a file, and the name is one word, without what cmd can act on (SA-565).
                    await withCmdShim(ctx, 'hand', async () => {
                      const ev = await start('DEMO-2', WORKER_AGENT, 'terminal-resume');
                      check(ev.argv, WORKER_AGENT, 'DEMO-2-worker-Make-6-rem-wide-TEMP-up', ['--add-dir']);
                      const sent = messageFile(ev.argv, 'first');
                      assert(sent.startsWith(prompt('DEMO-2')) && sent.endsWith('final report.'), `the message file holds ${sent}`);
                      assertVaultEntry(ev.mcpConfig, dir, 'the worker terminal');
                      assertWorktree(repo, ev.cwd, 'DEMO-2');
                      // An agent's name has to arrive as it is, so this one starts nothing and makes no worktree.
                      const before = worktrees();
                      const since = markNow(ctx);
                      const refused = await start('DEMO-3', odd, 'vault-start-worker-refused');
                      assert(refused.reason.includes(`the agent name, "${odd}", has "&"`), `it was refused with ${refused.reason}`);
                      await waitFor('the refusal to be told', async () => (await toastText(ctx)).includes('Claude Code was not started'), 10_000);
                      assert(worktrees() === before, 'a worktree was made for a worker that was refused');
                      assert(!eventsSince(ctx, since).some((e) => e.event === 'terminal-resume'), 'a terminal started for a worker that was refused');
                    });
                  },
                  { agent: null, vault: dir, startWorkerIn: 'terminal' },
                );
              } finally {
                await removeOtherVault(dir);
              }
            },
          },
        ]
      : []),
    {
      // SA-460: at 1% for both windows, any figure warns: the stand-in's Check now answer (23% and 64%) when nothing is
      // stored, or what an earlier scenario left. A stray Space, which presses Don't Start, starts nothing. DEMO-2, which no scenario starts in this vault: a
      // start on DEMO-5 (chat-here's) within 15 minutes would ask "Start another?" first. vault-worker-no-agent starts
      // its own vault's DEMO-2, which must not ask here (SA-547).
      name: 'vault-start-worker-usage-warn',
      prompt: 'E2E vault start worker usage warn',
      async run(ctx) {
        await withWorkerRepo(
          ctx,
          async (repo, frame) => {
            const since = markNow(ctx);
            await clickStart(frame, 'DEMO-2');
            const box = await waitFor('the usage warning', () => modal(ctx, "Your plan's usage is high").catch(() => undefined), 30_000, 500);
            const text = (await box.textContent()) || '';
            assert(/5-hour \d+%/.test(text) && /weekly \d+%/.test(text), `the warning does not show both figures: ${text}`);
            assert(/resets /.test(text), `the warning does not show a reset time: ${text}`);
            assert(text.includes('Start a worker on DEMO-2 anyway?'), `the warning does not name DEMO-2: ${text}`);
            const buttons = await box.locator('.monaco-button').allTextContents();
            assert(JSON.stringify(buttons.map((b) => b.trim()).filter((b) => b !== 'Cancel')) === JSON.stringify(["Don't Start", 'Start Anyway']), `the buttons: ${buttons.join(', ')}`);
            await strayKey(ctx, box, "Don't Start");
            await new Promise((r) => setTimeout(r, 2_000));
            const opened = eventsSince(ctx, since).filter((e) => ['vault-start-worker', 'start', 'terminal-resume'].includes(e.event));
            assert(!opened.length, `something started anyway: ${JSON.stringify(opened)}`);
            assert(!existsSync(path.join(repo, '.claude', 'worktrees')), 'a worktree was made for a cancelled start');
          },
          { usageWarn: { fiveHour: 1, weekly: 1 } },
        );
      },
    },
    {
      name: 'vault-start-worker-hidden-when-not-ready',
      prompt: 'E2E vault start worker hidden when not ready',
      async run(ctx) {
        await withVault(ctx, async (frame) => {
          const ready = await coreReady(ctx.s);
          const starts = await frame.$$eval('[data-start]', (els) => els.map((e) => e.dataset.start));
          // Ready items have it in Ready and in their status group alike; nothing else has it.
          for (const k of starts) assert(ready.includes(k), `${k} has Start a Worker but is not ready`);
          for (const k of ['DEMO-5', 'DEMO-2']) assert(starts.filter((s) => s === k).length === 2, `${k} has Start a Worker ${starts.filter((s) => s === k).length} times, not in Ready and To Do`);
          for (const k of ['DEMO-3', 'DEMO-4', 'DEMO-9', 'DEMO-10', 'DEMO-11']) {
            assert(await frame.$(`.row[data-key="${k}"]`), `${k} is not shown`);
            assert(!starts.includes(k), `${k} is not ready but has Start a Worker`);
          }
          await openItemFromPalette(ctx, 'DEMO-4');
          const notReady = await itemPanel(ctx, 'DEMO-4');
          assert(!(await notReady.$('.start-worker')), "DEMO-4's panel has Start a Worker");
          await openItemFromPalette(ctx, 'DEMO-5');
          const isReady = await itemPanel(ctx, 'DEMO-5');
          await isReady.locator('.start-worker').waitFor({ state: 'visible', timeout: 10_000 });
        });
      },
    },
    {
      name: 'vault-start-worker-refused-when-assigned',
      prompt: 'E2E vault start worker refused when assigned',
      async run(ctx) {
        await withWorkerRepo(ctx, async (repo) => {
          const since = markNow(ctx);
          await runCommand(ctx, 'Start a Worker on Vault Item');
          await pickerTitled(ctx, 'Start a Worker on Vault Item');
          // The list was drawn with DEMO-2 ready; another agent claims it before it is picked.
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem('DEMO-2', { assignee: 'ext-worker@e2e-race-winner' }));
          try {
            const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'DEMO-2' }).first();
            await row.waitFor({ state: 'visible', timeout: 10_000 });
            await row.click();
            await waitFor('the refusal naming the holder', async () => (await toastText(ctx)).includes('DEMO-2 is assigned to ext-worker@e2e-race-winner'), 15_000);
            await new Promise((r) => setTimeout(r, 1_500));
            const opened = eventsSince(ctx, since).filter((e) => ['vault-start-worker', 'start', 'terminal-resume'].includes(e.event));
            assert(!opened.length, `something started anyway: ${JSON.stringify(opened)}`);
            assert(eventsSince(ctx, since).some((e) => e.event === 'vault-start-worker-refused' && e.key === 'DEMO-2'), 'no refusal was recorded');
            assert(!existsSync(path.join(repo, '.claude', 'worktrees')), 'a worktree was made for a refused start');
          } finally {
            await withOutsideWriter(ctx.s, (svc) => svc.updateItem('DEMO-2', { assignee: null }));
          }
        });
      },
    },
    {
      name: 'vault-start-worker-other-vault',
      prompt: 'E2E vault start worker other vault',
      async run(ctx) {
        await withWorkerRepo(ctx, async (repo, frame) => {
          const other = await makeOtherVault(ctx);
          try {
            // A ready item there too with the key that is picked.
            await withOutsideWriter(ctx.s, (svc) => svc.createItem({ project: 'DEMO', summary: OTHER_SUMMARY }), other);
            const since = markNow(ctx);
            await runCommand(ctx, 'Start a Worker on Vault Item');
            await pickerTitled(ctx, 'Start a Worker on Vault Item');
            await withSetting(ctx, FOLDER, other, async () => {
              await waitFor("the view to show the other vault's DEMO-2", async () => (await frame.$eval('.row[data-key="DEMO-2"]', (el) => el.textContent).catch(() => '')).includes(OTHER_SUMMARY), 20_000);
              const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'DEMO-2' }).first();
              await row.waitFor({ state: 'visible', timeout: 10_000 });
              assert(!((await row.textContent()) || '').includes(OTHER_SUMMARY), "the picker shows the other vault's item");
              await row.click();
              await waitFor('the refusal', async () => (await toastText(ctx)).includes('Could not start a worker on DEMO-2: The agent vault folder changed since this item was shown. No worker was started.'), 15_000);
              await new Promise((r) => setTimeout(r, 1_500));
              const opened = eventsSince(ctx, since).filter((e) => ['vault-start-worker', 'start', 'terminal-resume'].includes(e.event));
              assert(!opened.length, `something started anyway: ${JSON.stringify(opened)}`);
              assert(!existsSync(path.join(repo, '.claude', 'worktrees')), 'a worktree was made for a refused start');
            });
          } finally {
            await removeOtherVault(other);
          }
        });
      },
    },
  ];
}

// ---------- removing a finished worker's worktree (SA-459) ----------
// Each scenario makes a throwaway ready item, starts a worker on it in a terminal (the stub exits at once, so nothing
// is left running in the worktree), closes the item, and deletes it afterwards, so the seeded items never change.

/** Runs `fn(repo, key, worktree)` with a worker started on a throwaway item, in the worker repo. */
function withStartedWorker(ctx, summary, fn) {
  return withWorkerRepo(
    ctx,
    async (repo, frame) => {
      let key;
      try {
        key = await withOutsideWriter(ctx.s, async (svc) => (await svc.createItem({ project: 'DEMO', summary })).key);
        await waitFor(`${key} in the view`, () => frame.$(`.row[data-key="${key}"]`).catch(() => null), 15_000);
        const since = markNow(ctx);
        await clickStart(frame, key);
        const started = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === key), 30_000);
        assertWorktree(repo, started.cwd, key);
        await waitFor('the terminal stub to run', () => eventsSince(ctx, since).find((e) => e.event === 'terminal-resume'), 30_000);
        await fn(repo, key, started.cwd);
      } finally {
        if (key) await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false)).catch(() => undefined);
      }
    },
    { startWorkerIn: 'terminal' },
  );
}

const closeItem = (ctx, key, status = 'done') => withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { status }));
const listsWorktree = (repo, wt) =>
  execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' })
    .split(/\r?\n/)
    .some((l) => l.startsWith('worktree ') && path.resolve(l.slice(9)).toLowerCase() === path.resolve(wt).toLowerCase());

/** Waits for the offer pass that looked at `key`'s worktree after `since`, and checks it offered nothing. */
async function passFor(ctx, since, key) {
  const pass = await waitFor(`the offer pass to look at ${key}`, () => eventsSince(ctx, since).find((e) => e.event === 'vault-worker-worktree-offer-pass' && e.checked.includes(key)), 30_000);
  assert(!pass.offered.length, `the pass offered ${JSON.stringify(pass.offered)}`);
  assert(!eventsSince(ctx, since).some((e) => e.event === 'vault-worker-worktree-offer'), `${key}'s worktree was offered`);
}

/** Runs Remove Finished Worker Worktrees… and returns its `vault-worker-worktrees-checked` verdict for `wt`. */
async function checkedVerdict(ctx, wt) {
  const since = markNow(ctx);
  await runCommand(ctx, 'Remove Finished Worker Worktrees');
  const ev = await waitFor('the worktrees to be checked', () => eventsSince(ctx, since).find((e) => e.event === 'vault-worker-worktrees-checked'), 30_000);
  const v = ev.verdicts.find((x) => path.resolve(x.path).toLowerCase() === path.resolve(wt).toLowerCase());
  assert(v, `the command did not check ${wt}: ${JSON.stringify(ev.verdicts)}`);
  return v;
}

function workerWorktreeScenarios() {
  return [
    {
      name: 'vault-worker-worktree-offer',
      prompt: 'E2E vault worker worktree offer',
      async run(ctx) {
        await withStartedWorker(ctx, 'E2E worktree offer item', async (repo, key, wt) => {
          const since = markNow(ctx);
          await closeItem(ctx, key);
          const offer = await waitFor('the offer', () => eventsSince(ctx, since).find((e) => e.event === 'vault-worker-worktree-offer' && e.keys.includes(key)), 30_000);
          assert(offer.paths.some((p) => path.resolve(p).toLowerCase() === path.resolve(wt).toLowerCase()), `the offer was for ${JSON.stringify(offer.paths)}`);
          const text = `The worker worktree for ${key} (done) has no uncommitted changes and no open PR. Remove it, along with any gitignored files in it, such as node_modules or .env?`;
          await waitFor('the toast', async () => (await toastText(ctx)).includes(text), 10_000);
          assert(existsSync(wt) && listsWorktree(repo, wt), 'the worktree went before Remove was clicked');
          const toast = ctx.page.locator('.notifications-toasts .notification-toast', { hasText: text }).first();
          for (const b of ['Remove', 'Review…', "Don't Ask Again"]) {
            assert(await toast.locator('.monaco-button', { hasText: b }).count(), `the toast has no ${b}`);
          }
          // Offered once: another change to the vault, while the toast is still up, runs a pass that offers nothing.
          const again = markNow(ctx);
          await withOutsideWriter(ctx.s, (svc) => svc.updateItem(key, { priority: 'low' }));
          const pass = await waitFor('the next offer pass', () => eventsSince(ctx, again).find((e) => e.event === 'vault-worker-worktree-offer-pass'), 30_000);
          assert(!pass.checked.includes(key) && !pass.offered.length, `the next pass was ${JSON.stringify(pass)}`);
          assert(!eventsSince(ctx, again).some((e) => e.event === 'vault-worker-worktree-offer'), 'offered again');
          await toast.locator('.monaco-button', { hasText: /^Remove$/ }).click();
          await waitFor('the worktree to be removed', () => eventsSince(ctx, since).find((e) => e.event === 'vault-worker-worktree-removed' && e.key === key), 30_000);
          assert(!existsSync(wt), `${wt} is still there`);
          assert(!listsWorktree(repo, wt), 'git still lists the worktree');
          await waitFor('the result', async () => (await toastText(ctx)).includes('Removed 1 worker worktree.'), 10_000);
        });
      },
    },
    {
      // SA-548: another vault's finished item with the same key does not decide; the item's own vault does.
      name: 'vault-worker-worktree-other-vault',
      prompt: 'E2E vault worker worktree other vault',
      async run(ctx) {
        const other = await makeOtherVault(ctx);
        try {
          await withStartedWorker(ctx, 'E2E worktree two vaults item', async (repo, key, wt) => {
            writeFileSync(path.join(other, 'items', `${key}.md`), demoOne(other).replace(/DEMO-1\b/g, key).replace(/^status: .*$/m, 'status: done'));
            await withVault(
              ctx,
              async () => {
                // A change to the open vault runs a pass, with `key` done in it.
                const since = markNow(ctx);
                await withOutsideWriter(ctx.s, (svc) => svc.updateItem('DEMO-1', { priority: 'low' }), other);
                const pass = await waitFor('the offer pass in the other vault', () => eventsSince(ctx, since).find((e) => e.event === 'vault-worker-worktree-offer-pass'), 30_000);
                assert(!pass.checked.includes(key) && !pass.offered.length, `the pass was ${JSON.stringify(pass)}`);
                const v = await checkedVerdict(ctx, wt);
                assert(!v.remove && v.reason.startsWith(`its item ${key} is in another agent vault, `), `the verdict was ${JSON.stringify(v)}`);
                await waitFor('the message', async () => (await toastText(ctx)).includes('No worker worktree can be removed now.'), 10_000);
                assert(!eventsSince(ctx, since).some((e) => e.event === 'vault-worker-worktree-offer'), 'the worktree was offered');
                assert(existsSync(wt) && listsWorktree(repo, wt), 'the worktree was removed');
              },
              other,
              'DEMO-1',
            );
            // withSetting left no folder set, so the first vault is opened again.
            await withVault(ctx, async () => {
              const back = markNow(ctx);
              await closeItem(ctx, key);
              await waitFor("the offer in the item's own vault", () => eventsSince(ctx, back).find((e) => e.event === 'vault-worker-worktree-offer' && e.keys.includes(key)), 30_000);
            });
          });
        } finally {
          await removeOtherVault(other);
        }
      },
    },
    {
      name: 'vault-worker-worktree-kept-dirty',
      prompt: 'E2E vault worker worktree kept dirty',
      async run(ctx) {
        await withStartedWorker(ctx, 'E2E worktree dirty item', async (repo, key, wt) => {
          writeFileSync(path.join(wt, 'e2e-untracked-notes.txt'), 'synthetic work in progress\n');
          const since = markNow(ctx);
          await closeItem(ctx, key, 'disregard');
          await passFor(ctx, since, key);
          assert(!eventsSince(ctx, since).some((e) => e.event === 'vault-worker-worktree-offer'), 'a worktree with an untracked file was offered');
          const v = await checkedVerdict(ctx, wt);
          assert(!v.remove && /untracked files/.test(v.reason), `the verdict was ${JSON.stringify(v)}`);
          await waitFor('the message', async () => (await toastText(ctx)).includes('No worker worktree can be removed now.'), 10_000);
          assert(existsSync(path.join(wt, 'e2e-untracked-notes.txt')) && listsWorktree(repo, wt), 'the worktree was removed');
        });
      },
    },
    {
      name: 'vault-worker-worktree-kept-open-pr',
      prompt: 'E2E vault worker worktree kept open pr',
      async run(ctx) {
        await withStartedWorker(ctx, 'E2E worktree open PR item', async (repo, key, wt) => {
          const branch = 'e2e-worker-pr-branch';
          const origin = `${repo}-origin.git`;
          const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.com', ...args], { cwd, stdio: 'pipe' });
          try {
            git(repo, 'init', '-q', '--bare', origin);
            git(repo, 'remote', 'add', 'origin', origin);
            git(wt, 'switch', '-q', '-c', branch);
            git(wt, 'push', '-q', '-u', 'origin', branch);
            writeFileSync(ctx.s.ghOpen, JSON.stringify([branch]));
            const since = markNow(ctx);
            await closeItem(ctx, key);
            await passFor(ctx, since, key);
            assert(!eventsSince(ctx, since).some((e) => e.event === 'vault-worker-worktree-offer'), 'a worktree with an open PR was offered');
            const v = await checkedVerdict(ctx, wt);
            assert(!v.remove && v.reason === `${branch} has an open PR`, `the verdict was ${JSON.stringify(v)}`);
            const asked = eventsSince(ctx, since).find((e) => e.event === 'gh');
            assert(asked && asked.args.join(' ') === `pr list --head ${branch} --state open --json number` && asked.open, `gh was asked ${JSON.stringify(asked)}`);
            assert(existsSync(wt) && listsWorktree(repo, wt), 'the worktree was removed');
          } finally {
            rmSync(ctx.s.ghOpen, { force: true });
            rmSync(origin, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
          }
        });
      },
    },
  ];
}

// ---------- sessions and items, both ways (SA-437) ----------
// A block of its own: its items are in a project of their own (LINK), so their keys are known before the seed runs and
// the session logs that name them can be written with the sandbox. Every item is a todo with an assignee, so none is
// ready, in progress or closed, and the Agent Vault view's scenarios above see the groups they expect.

const LINK_BRANCH = {
  row: 'e2e-row-branch',
  runOne: 'e2e-run-one',
  runTwo: 'e2e-run-two',
  panel: 'e2e-panel-branch',
  search: 'e2e-search-branch',
  copilotRow: 'e2e-copilot-row',
  copilotRun: 'e2e-copilot-run',
};
const LINKED = { row: 'LINK-1', runOne: 'LINK-2', runTwo: 'LINK-3', panel: 'LINK-4', search: 'LINK-5', copilotRow: 'LINK-6', copilotRun: 'LINK-7' };
const LINK_SUMMARY = {
  row: 'E2E vault session row item',
  runOne: 'E2E vault first run item',
  runTwo: 'E2E vault second run item',
  panel: 'E2E vault panel sessions item',
  search: 'E2E vault sidebar search item',
  copilotRow: 'E2E vault Copilot session item',
  copilotRun: 'E2E vault Copilot run item',
};

// VS Code opens a localhost link without asking first. It acts on a vscode-insider: one too, which the vault's rule refuses.
const WEB_LINK = 'http://localhost:9/e2e-';
const REFUSED_LINK = 'vscode-insider://e2e/';
const linkPair = (where) => `a [web](${WEB_LINK}${where}) link and a [refused](${REFUSED_LINK}${where}) one`;

async function seedSessionLinks(svc) {
  await svc.createProject({ key: 'LINK', name: 'Linked work' });
  for (const k of Object.keys(LINKED)) {
    const { key } = await svc.createItem({ project: 'LINK', summary: LINK_SUMMARY[k], assignee: `core-worker@${LINK_BRANCH[k]}` });
    if (key !== LINKED[k]) throw new Error(`the seed expected ${LINKED[k]}, not ${key}`);
    await svc.addLink(key, { type: 'url', target: `https://github.com/example/e2e/tree/${LINK_BRANCH[k]}`, label: 'branch' });
  }
  await svc.addComment(LINKED.row, `HANDOFF\nState: synthetic session handoff\nDone this session:\n- one thing\nNext step: none\nLinks: ${linkPair('handoff')}`, `core-worker@${LINK_BRANCH.row}`);
}

const iso = (hoursAgo, plusMs = 0) => new Date(Date.now() - hoursAgo * 3600_000 + plusMs).toISOString();
const jsonl = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** A two-record Claude Code session on `branch`, as Claude Code writes one, `hoursAgo` hours old; `extra` after it. */
function linkedLog({ id, cwd }, { prompt, branch, hoursAgo = 24, extra = [] }) {
  const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: id, version: '2.1.332', gitBranch: branch };
  const u1 = `${id.slice(0, 8)}-0000-4000-8000-000000000001`;
  return jsonl([
    { parentUuid: null, ...common, type: 'user', message: { role: 'user', content: prompt }, uuid: u1, timestamp: iso(hoursAgo) },
    {
      parentUuid: u1,
      ...common,
      type: 'assistant',
      message: { model: 'claude-stand-in', id: `msg_link_${id.slice(-4)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Ready when you are.' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 5 } },
      uuid: `${id.slice(0, 8)}-0000-4000-8000-000000000002`,
      timestamp: iso(hoursAgo, 2000),
    },
    ...extra.map((r) => ({ ...common, ...r })),
  ]);
}

/** A subagent run of session `id` that claims `key` as `agent`, `hoursAgo` hours ago, with its meta file. */
function runFiles(id, { agentId, key, agent, hoursAgo }) {
  const common = { isSidechain: true, agentId, sessionId: id, gitBranch: 'main', userType: 'external', version: '2.1.332' };
  const call = `toolu_${agentId}`;
  return {
    [`${id}/subagents/agent-${agentId}.jsonl`]: jsonl([
      { ...common, type: 'user', message: { role: 'user', content: `Build ${key}.` }, uuid: `${agentId}-u1`, timestamp: iso(hoursAgo) },
      { ...common, type: 'assistant', message: { id: `msg_${agentId}_1`, role: 'assistant', model: 'claude-stand-in', content: [{ type: 'tool_use', id: call, name: 'mcp__agent-vault__vault_claim', input: { key, agent } }], usage: { input_tokens: 3, output_tokens: 5 } }, uuid: `${agentId}-a1`, timestamp: iso(hoursAgo, 1000) },
      { ...common, type: 'user', message: { role: 'user', content: [{ tool_use_id: call, type: 'tool_result', content: [{ type: 'text', text: '{"claimed":true}' }] }] }, uuid: `${agentId}-u2`, timestamp: iso(hoursAgo, 2000) },
      { ...common, type: 'assistant', message: { id: `msg_${agentId}_2`, role: 'assistant', model: 'claude-stand-in', content: [{ type: 'text', text: `Synthetic work on ${key} is done.` }], usage: { input_tokens: 3, output_tokens: 5 } }, uuid: `${agentId}-a2`, timestamp: iso(hoursAgo, 3000) },
    ]),
    [`${id}/subagents/agent-${agentId}.meta.json`]: JSON.stringify({ agentType: 'core-worker', description: `Build ${key}` }),
  };
}

/**
 * A Copilot CLI session (SA-457) on no git branch whose one vault write is a claim of `key` as `agent`: by its own
 * thread, or with `run` by a `task` subagent run with that agent id. The record shapes are Copilot CLI 1.0.123's.
 */
function copilotVaultLog({ id, cwd }, { prompt, key, agent, run, hoursAgo = 24 }) {
  const rec = (n, type, data, more = {}) => ({ type, data, id: `${id.slice(0, 8)}-c${n}`, timestamp: iso(hoursAgo, n * 1000), ...more });
  const call = `call_e2e_${id.slice(-6)}`;
  const task = `call_e2e_task_${id.slice(-6)}`;
  const mine = run ? { agentId: run } : {};
  const vault = { mcpServerName: 'agent-vault', mcpToolName: 'vault_claim' };
  return jsonl([
    rec(0, 'session.start', { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.123', context: { cwd } }),
    rec(1, 'user.message', { content: prompt, transformedContent: prompt }),
    ...(run
      ? [
          rec(2, 'assistant.message', { messageId: 'm1', model: 'copilot-stand-in', content: '', toolRequests: [{ toolCallId: task, name: 'task', arguments: { description: `Build ${key}`, name: 'e2e-helper', agent_type: 'general-purpose', prompt: `Build ${key}.` }, type: 'function' }] }),
          rec(3, 'tool.execution_start', { toolCallId: task, toolName: 'task', arguments: { description: `Build ${key}`, name: 'e2e-helper', agent_type: 'general-purpose', prompt: `Build ${key}.` } }),
          rec(4, 'subagent.started', { toolCallId: task, agentName: 'general-purpose', agentDisplayName: 'e2e-helper', agentDescription: `Build ${key}`, agentType: 'general-purpose' }, mine),
          rec(5, 'user.message', { content: `Build ${key}.`, transformedContent: `Build ${key}.` }, mine),
        ]
      : []),
    rec(6, 'assistant.message', { messageId: 'm2', model: 'copilot-stand-in', content: '', toolRequests: [{ toolCallId: call, name: 'agent-vault-vault_claim', arguments: { key, agent }, type: 'function', ...vault }] }, mine),
    rec(7, 'tool.execution_start', { toolCallId: call, toolName: 'agent-vault-vault_claim', arguments: { key, agent }, ...vault }, mine),
    rec(8, 'tool.execution_complete', { toolCallId: call, success: true, result: { content: '{"claimed":true}', structuredContent: '{"claimed":true}' } }, mine),
    rec(9, 'assistant.message', { messageId: 'm3', model: 'copilot-stand-in', content: `Synthetic work on ${key} is done.`, toolRequests: [] }, mine),
    ...(run
      ? [
          rec(10, 'subagent.completed', { toolCallId: task, agentName: 'general-purpose', agentDisplayName: 'e2e-helper', totalToolCalls: 1 }, mine),
          rec(11, 'tool.execution_complete', { toolCallId: task, success: true, result: { content: 'Done.', detailedContent: 'Done.' } }),
          rec(12, 'assistant.message', { messageId: 'm4', model: 'copilot-stand-in', content: 'The helper is done.', toolRequests: [] }),
        ]
      : []),
  ]);
}

/** Runs `fn(side)` with the folder set and the sessions sidebar shown, so the sidebar holds the vault. */
function withLinks(ctx, fn) {
  return withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => fn(await sidebar(ctx)));
}

/** A vault chip naming `key` in its tooltip (a title, or the data-tip tooltip.js moves it to). */
const chipFor = (key) => `.chip.vault:is([data-tip*="${key}:"], [title*="${key}:"])`;
/** The run's own transcript tab, by the chip back to its session, once it shows `key`'s vault chip. */
const runTab = (ctx, key) => frameWith(ctx.page, `.hero .chips .chip.parent ~ ${chipFor(key)}`, `the run's tab with ${key}'s chip`, 20_000);

function sessionLinkScenarios() {
  const rowPrompt = 'E2E vault session row chip';
  const linksPrompt = 'E2E vault transcript handoff links';
  const transcriptPrompt = 'E2E vault transcript chip and handoff';
  const runsPrompt = 'E2E vault session runs items';
  const runsKeyboardPrompt = 'E2E vault session items keyboard';
  const panelPrompt = 'E2E vault item sessions';
  const noFolderPrompt = 'E2E vault session no folder';
  const searchPrompt = 'E2E vault session search';
  const copilotRowPrompt = 'E2E vault Copilot session row chip';
  const copilotRunPrompt = 'E2E vault Copilot run chip';
  return [
    {
      // vault:KEY in the sidebar search (SA-456): the session on the item's branch and one that only commented on it,
      // the second marked "touched"; with a word as well, only the sessions both hold for. Then the same in the Search
      // Sessions quick pick (SA-461).
      name: 'vault-session-search',
      prompt: searchPrompt,
      log: (x) => linkedLog(x, { prompt: searchPrompt, branch: LINK_BRANCH.search }),
      async run(ctx) {
        // A reviewer's session that only commented on the item, written now so no other scenario lists it.
        const touchedId = 'e2e00000-0000-4000-8000-000000456456';
        const touchedFile = path.join(ctx.s.claudeConfig, 'projects', projectDirName(ctx.s.work), `${touchedId}.jsonl`);
        const call = 'toolu_e2e_search_touched';
        writeFileSync(
          touchedFile,
          linkedLog({ id: touchedId, cwd: ctx.s.work }, {
            prompt: 'E2E vault search reviewer session',
            branch: 'main',
            hoursAgo: 2,
            extra: [
              { type: 'assistant', message: { id: 'msg_e2e_search_touched', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'tool_use', id: call, name: 'mcp__agent-vault__vault_add_comment', input: { key: LINKED.search, author: 'reviewer', body: 'A synthetic review' } }], usage: { input_tokens: 3, output_tokens: 5 } }, uuid: 'e2e-search-touched-a', timestamp: iso(2, 5000) },
              { type: 'user', message: { role: 'user', content: [{ tool_use_id: call, type: 'tool_result', content: '{}' }] }, uuid: 'e2e-search-touched-u', timestamp: iso(2, 6000) },
            ],
          }),
        );
        // A session in the same folder linked to no item, with the reviewer's words in its title: vault:LINK-5 has to
        // hide it, so no list check can pass on the words alone, or before any results have come back.
        const unlinkedId = 'e2e00000-0000-4000-8000-000000456457';
        const unlinkedFile = path.join(ctx.s.claudeConfig, 'projects', projectDirName(ctx.s.work), `${unlinkedId}.jsonl`);
        writeFileSync(
          unlinkedFile,
          linkedLog({ id: unlinkedId, cwd: ctx.s.work }, { prompt: 'E2E vault search unlinked reviewer session', branch: 'e2e-unlinked-branch', hoursAgo: 2 }),
        );
        const owner = `.card[data-id$=":${ctx.id}"]`;
        const toucher = `.card[data-id$=":${touchedId}"]`;
        try {
          await withLinks(ctx, async (side) => {
            await waitFor("the owner's item tag", () => side.$(`${owner} .tag.vault`).catch(() => null), 20_000);
            await waitFor('the reviewer session in the list', () => side.$(toucher).catch(() => null), 20_000);
            await waitFor('the unlinked session in the list', () => side.$(`.card[data-id$=":${unlinkedId}"]`).catch(() => null), 20_000);
            assert(await side.$('[data-insert="vault:"]'), 'the filter help has no vault:');
            const shown = () => side.$$eval('.card:not(.skeleton)', (els) => els.map((e) => e.dataset.id.slice(e.dataset.id.lastIndexOf(':') + 1)).sort());
            const showsOnly = async (query, ids) => {
              await side.fill('#q', query);
              const want = JSON.stringify([...ids].sort());
              await waitFor(`searching ${query} to show ${want}`, async () => JSON.stringify(await shown()) === want, 15_000).catch(async () => {
                throw new Error(`searching ${query} shows ${JSON.stringify(await shown())}, not ${want}`);
              });
            };
            try {
              await showsOnly(`vault:${LINKED.search.toLowerCase()}`, [ctx.id, touchedId]);
              // The reviewer's row says it only touched the item; the owner's own tag names it already, with no second one.
              const mark = () => side.$eval(`${toucher} .tag.vault-match.touched`, (el) => el.textContent.trim()).catch(() => '');
              await waitFor('the reviewer row marked touched', async () => (await mark()) === `touched ${LINKED.search}`, 15_000).catch(async () => {
                throw new Error(`the reviewer's row is marked "${await mark()}"`);
              });
              assert((await side.$eval(`${owner} .tag.vault`, (el) => el.textContent.trim())) === LINKED.search, "the owner's tag does not name the item");
              assert(!(await side.$(`${owner} .tag.vault-match`)), 'the owner has a second tag for the item');
              await showsOnly(`vault:${LINKED.search} reviewer`, [touchedId]);
              await showsOnly(`vault:${LINKED.search} -reviewer`, [ctx.id]);
            } finally {
              await side.fill('#q', '');
              await side.press('#q', 'Escape');
            }
            // The same search in SessionsAI: Search Sessions… (SA-461), while the sidebar holds the vault: the same two
            // sessions, the reviewer's marked touched at the start of its description and the owner's worked on.
            await openCommandPalette(ctx.page);
            await ctx.page.keyboard.type('SessionsAI: Search Sessions');
            const widget = ctx.page.locator('.quick-input-widget');
            const command = widget.locator('.quick-input-list .monaco-list-row').filter({ has: ctx.page.locator('.label-name', { hasText: /^\s*SessionsAI: Search Sessions…\s*$/ }) }).first();
            await command.waitFor({ state: 'visible', timeout: 10_000 });
            await command.click();
            const input = widget.locator('.quick-input-box input').first();
            await waitFor('the session search picker', async () => ((await input.getAttribute('placeholder')) || '').includes('vault:SA-12'), 10_000, 150);
            try {
              await ctx.page.keyboard.type(`vault:${LINKED.search}`);
              const rows = () =>
                widget.locator('.quick-input-list .monaco-list-row').evaluateAll((els) =>
                  els.map((r) => ({
                    label: (r.querySelector('.label-name')?.textContent || '').trim(),
                    description: (r.querySelector('.label-description')?.textContent || '').replace(/\s+/g, ' ').trim(),
                  })),
                );
              const reviewer = 'E2E vault search reviewer session';
              const want = JSON.stringify([reviewer, searchPrompt].sort());
              await waitFor(`the picker to list ${want}`, async () => JSON.stringify((await rows()).map((r) => r.label).sort()) === want, 15_000).catch(async () => {
                throw new Error(`the picker lists ${JSON.stringify(await rows())}, not ${want}`);
              });
              const listed = await rows();
              const touched = listed.find((r) => r.label === reviewer).description;
              const owned = listed.find((r) => r.label === searchPrompt).description;
              assert(touched.startsWith(`touched ${LINKED.search} · `), `the reviewer's row says "${touched}"`);
              assert(owned.startsWith(`worked on ${LINKED.search} · `) && !owned.includes('touched'), `the owner's row says "${owned}"`);
            } finally {
              await ctx.page.keyboard.press('Escape');
            }
          });
        } finally {
          rmSync(touchedFile, { force: true });
          rmSync(unlinkedFile, { force: true });
        }
      },
    },
    {
      // A session the user ran on an item's branch: the row's tag names the item, opens it, and follows its status.
      name: 'vault-session-row-chip',
      prompt: rowPrompt,
      log: (x) => linkedLog(x, { prompt: rowPrompt, branch: LINK_BRANCH.row }),
      async run(ctx) {
        await withLinks(ctx, async (side) => {
          const card = `.card[data-id$=":${ctx.id}"]`;
          await waitFor("the row's item tag", () => side.$(`${card} .tag.vault.s-todo`).catch(() => null), 20_000);
          // tooltip.js moves a title to data-tip.
          const tag = await side.$eval(`${card} .tag.vault`, (el) => ({ text: el.textContent.trim(), tip: el.dataset.tip || el.title }));
          assert(tag.text === LINKED.row, `the tag says ${tag.text}`);
          assert(tag.tip.includes(LINK_SUMMARY.row) && tag.tip.includes('To do'), `the tag's tooltip is ${tag.tip}`);
          await clickCardAction(side, card, 'openVaultItem');
          await itemPanel(ctx, LINKED.row);
          try {
            await withOutsideWriter(ctx.s, (svc) => svc.transition(LINKED.row, 'in_progress'));
            await waitFor('the tag to follow the item to In progress', () => side.$(`${card} .tag.vault.s-in_progress`).catch(() => null), 15_000);
          } finally {
            await withOutsideWriter(ctx.s, async (svc) => {
              if (svc.read((v) => v.getItem(LINKED.row)).status !== 'todo') await svc.transition(LINKED.row, 'todo');
            });
          }
          await waitFor('the tag back at To do', () => side.$(`${card} .tag.vault.s-todo`).catch(() => null), 15_000);
        });
      },
    },
    {
      // The transcript header's chip opens the item; Session details has the item and its latest HANDOFF.
      name: 'vault-transcript-chip-and-handoff',
      prompt: transcriptPrompt,
      log: (x) => linkedLog(x, { prompt: transcriptPrompt, branch: LINK_BRANCH.row }),
      async run(ctx) {
        await withLinks(ctx, async (side) => {
          await waitFor("the row's item tag", () => side.$(`.card[data-id$=":${ctx.id}"] .tag.vault`).catch(() => null), 20_000);
          const frame = await openTranscript(ctx);
          await waitFor('the header chip', () => frame.$('.hero .chips .chip.vault').catch(() => null), 15_000);
          const chip = await frame.$eval('.hero .chips .chip.vault', (el) => el.textContent.replace(/\s+/g, ' ').trim());
          assert(chip.startsWith(LINKED.row) && chip.includes('To do'), `the chip says ${chip}`);
          const details = await frame.$eval('[data-section="vaultItems"]', (el) => el.textContent.replace(/\s+/g, ' '));
          for (const want of [LINKED.row, LINK_SUMMARY.row, 'Latest HANDOFF', `core-worker@${LINK_BRANCH.row}`, 'State: synthetic session handoff']) {
            assert(details.includes(want), `Session details has no "${want}": ${details.slice(0, 300)}`);
          }
          // The line after the bullets starts where the first line does (SA-686).
          if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
          const lefts = await frame.$eval('.side-handoff-body', (el) =>
            ['State:', 'one thing', 'Next step:'].map((text) => {
              const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
              while (walk.nextNode()) {
                const at = walk.currentNode.data.indexOf(text);
                if (at < 0) continue;
                const range = document.createRange();
                range.setStart(walk.currentNode, at);
                range.setEnd(walk.currentNode, at + text.length);
                return Math.round(range.getBoundingClientRect().left);
              }
              return null;
            }),
          );
          assert(lefts[0] > 0 && lefts[2] === lefts[0] && lefts[1] > lefts[0] + 5, `the HANDOFF's lines do not start at the left edge: ${JSON.stringify(lefts)}`);
          await frame.click('#side-close'); // In a narrow tab it lies over the chip.
          await frame.click('.hero .chips .chip.vault');
          await itemPanel(ctx, LINKED.row);
        });
      },
    },
    {
      // A HANDOFF's links open by the vault's rule only, once (SA-641); the conversation's stay with VS Code.
      name: 'vault-transcript-handoff-links',
      prompt: linksPrompt,
      log: (x) =>
        linkedLog(x, {
          prompt: linksPrompt,
          branch: LINK_BRANCH.row,
          extra: [
            {
              parentUuid: `${x.id.slice(0, 8)}-0000-4000-8000-000000000002`,
              type: 'assistant',
              message: { model: 'claude-stand-in', id: 'msg_link_reply', type: 'message', role: 'assistant', content: [{ type: 'text', text: `Here is ${linkPair('reply')}.` }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 5 } },
              uuid: `${x.id.slice(0, 8)}-0000-4000-8000-000000000003`,
              timestamp: iso(24, 3000),
            },
          ],
        }),
      async run(ctx) {
        await withLinks(ctx, async (side) => {
          await waitFor("the row's item tag", () => side.$(`.card[data-id$=":${ctx.id}"] .tag.vault`).catch(() => null), 20_000);
          const frame = await openTranscript(ctx);
          if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
          await withOpensRecorded(ctx, async (opened) => {
            const dialog = ctx.page.locator('.monaco-dialog-box');
            /** What `act` on the link led to: the vault rule's decisions, what the extension and VS Code opened, what VS Code asked. */
            const after = async (where, url, act) => {
              const n = events(ctx.s).length;
              const before = (await opened()).length;
              await act(await frame.waitForSelector(`${where} a[href="${url}"]`, { timeout: 10_000 }));
              await new Promise((r) => setTimeout(r, 2000));
              const told = events(ctx.s).slice(n);
              return {
                decided: told.filter((e) => e.event === 'vault-open').map((e) => e.ok),
                byRule: told.filter((e) => e.event === 'vault-open-external').map((e) => e.url),
                byCode: (await opened()).slice(before),
                asked: await dialog.allTextContents(),
              };
            };
            const same = (what, got, want) => assert(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
            const web = `${WEB_LINK}handoff`;
            const refused = `${REFUSED_LINK}handoff`;
            for (const [how, act] of [
              ['a click', (a) => a.click()],
              ['a Ctrl+click', (a) => a.click({ modifiers: ['Control'] })],
              ['Enter', (a) => a.press('Enter')],
            ]) {
              same(`${how} on the HANDOFF's refused link`, await after('.side-handoff', refused, act), { decided: [false], byRule: [], byCode: [], asked: [] });
              same(`${how} on the HANDOFF's web link`, await after('.side-handoff', web, act), { decided: [true], byRule: [web], byCode: [], asked: [] });
            }
            // The reply's links, last: VS Code opens the web one, and says it can't open the other.
            const reply = `${WEB_LINK}reply`;
            same("a click on the reply's web link", await after('.msg.assistant', reply, (a) => a.click()), { decided: [], byRule: [], byCode: [reply], asked: [] });
            const other = await after('.msg.assistant', `${REFUSED_LINK}reply`, (a) => a.click());
            assert(!other.decided.length && other.asked.length === 1 && other.asked[0].includes(`${REFUSED_LINK}reply`), `a click on the reply's vscode-insider: link: ${JSON.stringify(other)}`);
            await ctx.page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden', timeout: 5_000 });
          });
        });
      },
    },
    {
      // An orchestrator whose two worker runs claimed two items: "2 items" on its row, a picker, and each run's tab
      // with its own item's chip, reached from the item panel's Sessions section.
      name: 'vault-session-runs-items',
      prompt: runsPrompt,
      log: (x) => linkedLog(x, { prompt: runsPrompt, branch: 'main' }),
      files: ({ id }) => ({
        ...runFiles(id, { agentId: 'e2erunone000000001', key: LINKED.runOne, agent: `core-worker@${LINK_BRANCH.runOne}`, hoursAgo: 23 }),
        ...runFiles(id, { agentId: 'e2eruntwo000000002', key: LINKED.runTwo, agent: `core-worker@${LINK_BRANCH.runTwo}`, hoursAgo: 22 }),
      }),
      async run(ctx) {
        await withLinks(ctx, async (side) => {
          const card = `.card[data-id$=":${ctx.id}"]`;
          await waitFor('the "2 items" tag', async () => /2 items/.test((await side.$eval(`${card} .tag.vault-runs`, (el) => el.textContent).catch(() => '')) || ''), 20_000);
          assert(!(await side.$(`${card} .tag.vault`)), 'an orchestrator row has an item tag of its own');
          await clickCardAction(side, card, 'pickVaultItem');
          const rows = await pickerRows(ctx, 'Agent vault items of');
          assert(rows.some((r) => r.includes(LINKED.runOne)) && rows.some((r) => r.includes(LINKED.runTwo)), `the picker lists ${JSON.stringify(rows)}`);
          await pickRow(ctx, LINKED.runOne, { prefix: true });
          const panel = await itemPanel(ctx, LINKED.runOne);
          // vault-session-items-keyboard's run claimed the same item within a few ms of this one, so either row can be first.
          const mine = panel.locator('[data-section="sessions"] .session-row', { hasText: `core-worker run in ${runsPrompt}` });
          await mine.first().waitFor({ state: 'visible', timeout: 15_000 });
          const row = (await mine.first().textContent()).replace(/\s+/g, ' ').trim();
          assert(row.includes('claimed'), `the Sessions row says ${row}`);
          await mine.first().click();
          const run = await runTab(ctx, LINKED.runOne);
          assert(!(await run.$(chipFor(LINKED.runTwo))), "the run's tab shows the other run's item");
        });
      },
    },
    {
      // The same row's "2 items" tag: its picker given up gives the card the keyboard back (SA-542).
      name: 'vault-session-items-keyboard',
      prompt: runsKeyboardPrompt,
      log: (x) => linkedLog(x, { prompt: runsKeyboardPrompt, branch: 'main' }),
      files: ({ id }) => ({
        ...runFiles(id, { agentId: 'e2erunone000000003', key: LINKED.runOne, agent: `core-worker@${LINK_BRANCH.runOne}`, hoursAgo: 23 }),
        ...runFiles(id, { agentId: 'e2eruntwo000000004', key: LINKED.runTwo, agent: `core-worker@${LINK_BRANCH.runTwo}`, hoursAgo: 22 }),
      }),
      async run(ctx) {
        await withLinks(ctx, async (side) => {
          await openTextEditor(ctx);
          const card = `.card[data-id$=":${ctx.id}"]`;
          await waitFor('the "2 items" tag', async () => /2 items/.test((await side.$eval(`${card} .tag.vault-runs`, (el) => el.textContent).catch(() => '')) || ''), 20_000);
          const closed = () => waitFor('the picker to close', async () => !(await quickInput(ctx).isVisible()), 10_000);
          await clickCardAction(side, card, 'pickVaultItem');
          await pickerRows(ctx, 'Agent vault items of');
          await escapePicker(ctx);
          await closed();
          await cardKeyboard(ctx, side, 'after the picker of the "2 items" tag given up');
          // The same by key.
          await side.focus(`${card} .tag.vault-runs`);
          await ctx.page.keyboard.press('Enter');
          await pickerRows(ctx, 'Agent vault items of');
          await escapePicker(ctx);
          await closed();
          await cardKeyboard(ctx, side, 'after the picker given up again, opened with Enter');
          // The user goes elsewhere while the picker is open: the keyboard stays there.
          await clickCardAction(side, card, 'pickVaultItem');
          await pickerRows(ctx, 'Agent vault items of');
          await asAPersonWould();
          await clickEditor(ctx);
          await closed();
          await staysInEditor(ctx, side, 'after a click there closed the picker');
        });
      },
    },
    {
      // A Copilot CLI session (SA-457) on no branch that claimed an item through the agent vault tools: its row's tag
      // and its transcript's chip name the item, and the item panel's Sessions section lists it.
      name: 'vault-copilot-session-row-chip',
      prompt: copilotRowPrompt,
      source: 'copilot-cli',
      log: (x) => copilotVaultLog(x, { prompt: copilotRowPrompt, key: LINKED.copilotRow, agent: `core-worker@${LINK_BRANCH.copilotRow}` }),
      async run(ctx) {
        await withLinks(ctx, async (side) => {
          const card = `.card[data-id$=":${ctx.id}"]`;
          await waitFor("the Copilot row's item tag", () => side.$(`${card} .tag.vault`).catch(() => null), 20_000);
          const tag = await side.$eval(`${card} .tag.vault`, (el) => ({ text: el.textContent.trim(), tip: el.dataset.tip || el.title }));
          assert(tag.text === LINKED.copilotRow, `the tag says ${tag.text}`);
          assert(tag.tip.includes(LINK_SUMMARY.copilotRow), `the tag's tooltip is ${tag.tip}`);
          const frame = await openTranscript(ctx);
          await waitFor('the header chip', () => frame.$('.hero .chips .chip.vault').catch(() => null), 15_000);
          const chip = await frame.$eval('.hero .chips .chip.vault', (el) => el.textContent.replace(/\s+/g, ' ').trim());
          assert(chip.startsWith(LINKED.copilotRow), `the chip says ${chip}`);
          await frame.click('.hero .chips .chip.vault');
          const panel = await itemPanel(ctx, LINKED.copilotRow);
          await waitFor('the session in the Sessions section', () => panel.$('[data-section="sessions"] .session-row').catch(() => null), 15_000);
          const rows = await panel.$$eval('[data-section="sessions"] .session-row', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
          assert(rows.length === 1 && rows[0].includes(copilotRowPrompt) && rows[0].includes('claimed'), `the Sessions rows are ${JSON.stringify(rows)}`);
        });
      },
    },
    {
      // A Copilot CLI session (SA-457) whose `task` run claimed an item: "1 item" on the row, and the item panel's run
      // row opens the run's own tab with the item's chip.
      name: 'vault-copilot-run-chip',
      prompt: copilotRunPrompt,
      source: 'copilot-cli',
      log: (x) =>
        copilotVaultLog(x, { prompt: copilotRunPrompt, key: LINKED.copilotRun, agent: `core-worker@${LINK_BRANCH.copilotRun}`, run: 'e2ec0911-0000-4000-8000-000000000457', hoursAgo: 23 }),
      async run(ctx) {
        await withLinks(ctx, async (side) => {
          const card = `.card[data-id$=":${ctx.id}"]`;
          await waitFor('the "1 item" tag', async () => /1 item/.test((await side.$eval(`${card} .tag.vault-runs`, (el) => el.textContent).catch(() => '')) || ''), 20_000);
          assert(!(await side.$(`${card} .tag.vault`)), 'the row has an item tag of its own');
          await openItemFromPalette(ctx, LINKED.copilotRun);
          const panel = await itemPanel(ctx, LINKED.copilotRun);
          await waitFor('the run in the Sessions section', () => panel.$('[data-section="sessions"] .session-row').catch(() => null), 15_000);
          const row = await panel.$eval('[data-section="sessions"] .session-row', (el) => el.textContent.replace(/\s+/g, ' ').trim());
          assert(row.includes(copilotRunPrompt) && row.includes('claimed'), `the Sessions row says ${row}`);
          await panel.click('[data-section="sessions"] .session-row');
          await runTab(ctx, LINKED.copilotRun);
        });
      },
    },
    {
      // The item panel lists the session on its branch and a run that claimed it, newest first, each opening its own
      // tab; a session that only commented on it is behind the toggle.
      name: 'vault-item-sessions',
      prompt: panelPrompt,
      log: (x) => linkedLog(x, { prompt: panelPrompt, branch: LINK_BRANCH.panel, hoursAgo: 3 }),
      files: ({ id }) => runFiles(id, { agentId: 'e2epanelrun0000003', key: LINKED.panel, agent: `core-worker@${LINK_BRANCH.panel}`, hoursAgo: 1 }),
      async run(ctx) {
        // A reviewer's session that only commented on the item, written now so no other scenario lists it.
        const touchedId = 'e2e00000-0000-4000-8000-000000437437';
        const touchedFile = path.join(ctx.s.claudeConfig, 'projects', projectDirName(ctx.s.work), `${touchedId}.jsonl`);
        const call = 'toolu_e2e_touched';
        writeFileSync(
          touchedFile,
          linkedLog({ id: touchedId, cwd: ctx.s.work }, {
            prompt: 'E2E vault reviewer session',
            branch: 'main',
            hoursAgo: 2,
            extra: [
              { type: 'assistant', message: { id: 'msg_e2e_touched', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'tool_use', id: call, name: 'mcp__agent-vault__vault_add_comment', input: { key: LINKED.panel, author: 'reviewer', body: 'A synthetic review' } }], usage: { input_tokens: 3, output_tokens: 5 } }, uuid: 'e2e-touched-a', timestamp: iso(2, 5000) },
              { type: 'user', message: { role: 'user', content: [{ tool_use_id: call, type: 'tool_result', content: '{}' }] }, uuid: 'e2e-touched-u', timestamp: iso(2, 6000) },
            ],
          }),
        );
        try {
          await withLinks(ctx, async () => {
            await openItemFromPalette(ctx, LINKED.panel);
            let panel = await itemPanel(ctx, LINKED.panel);
            const rows = () => panel.$$eval('[data-section="sessions"] .session-row', (els) => els.map((e) => [e.querySelector('.stitle').textContent, e.querySelector('.stag').textContent]));
            await waitFor('the session and the run, and the toggle', async () => (await rows()).length === 2 && !!(await panel.$('[data-touched]')), 20_000).catch(async () => {
              throw new Error(`the Sessions section shows ${JSON.stringify(await rows())}`);
            });
            assert(
              JSON.stringify(await rows()) === JSON.stringify([[`core-worker run in ${panelPrompt}`, 'claimed'], [panelPrompt, 'on its branch']]),
              `the rows, newest first, are ${JSON.stringify(await rows())}`,
            );
            assert(/Show 1 session that only touched it/.test(await panel.$eval('[data-touched]', (el) => el.textContent)), 'the toggle does not say 1 session');
            await panel.click('[data-touched]');
            await waitFor('the touched session', async () => (await rows()).some(([t, tag]) => t === 'E2E vault reviewer session' && tag === 'touched'), 10_000);

            // The session's row opens its transcript; the run's, the run's own tab.
            await panel.click(`[data-section="sessions"] .session-row:has(.stag.t-on-its-branch)`);
            await transcript(ctx);
            await tabs(ctx, LINKED.panel).first().click();
            panel = await itemPanel(ctx, LINKED.panel);
            await panel.click(`[data-section="sessions"] .session-row:has(.stag.t-claimed)`);
            await runTab(ctx, LINKED.panel);
          });
        } finally {
          rmSync(touchedFile, { force: true });
        }
      },
    },
    {
      // With no vault folder: the same kind of session shows no tag, no chip and no Vault items section.
      name: 'vault-session-no-folder',
      prompt: noFolderPrompt,
      log: (x) => linkedLog(x, { prompt: noFolderPrompt, branch: LINK_BRANCH.row }),
      files: ({ id }) => runFiles(id, { agentId: 'e2enofolder0000004', key: LINKED.runTwo, agent: `core-worker@${LINK_BRANCH.runTwo}`, hoursAgo: 23 }),
      async run(ctx) {
        await withSetting(ctx, FOLDER, undefined, async () => {
          const side = await sidebar(ctx);
          const card = `.card[data-id$=":${ctx.id}"]`;
          // Time for a vault an earlier scenario left open to be let go of, and the rows drawn again.
          await new Promise((r) => setTimeout(r, 2_000));
          assert(!(await side.$(`${card} .tag.vault, ${card} .tag.vault-runs`)), 'a vault tag with no folder');
          const frame = await openTranscript(ctx);
          await new Promise((r) => setTimeout(r, 500));
          assert(!(await frame.$('.chip.vault, .chip.vault-runs, [data-section="vaultItems"]')), 'a vault chip or section with no folder');
        });
      },
    },
  ];
}

// ---------- the whole vault in an editor tab (SA-496) ----------
// Each scenario opens a tab of its own (the tabs are closed between scenarios), so it starts grouped by status, with no
// sort and no filter. What a scenario changes in the vault it puts back.

const TAB = 'main[aria-label="Agent vault list"]';
const TAB_COMMAND = 'Open Agent Vault in an Editor Tab';
/** The tab's page once it shows `selector`. A hidden tab has no page, so only one showing is found. */
const vaultTab = (ctx, selector = '.item[data-key="DEMO-4"]', what = 'its rows') => frameWith(ctx.page, `${TAB} ${selector}`, `the Agent Vault tab with ${what}`, 30_000);

/** Runs `fn(frame)` with the tab opened from the palette on the seeded vault, once it shows its rows. */
function withTab(ctx, fn) {
  return withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
    await runCommand(ctx, TAB_COMMAND);
    return fn(await vaultTab(ctx));
  });
}

/** The tab's rows in the order shown, as keys; `group` for one status's. */
const tabKeys = (frame, group) => frame.$$eval(`${group ? `.group[data-group="${group}"] ` : ''}.item[data-key]`, (els) => els.map((e) => e.dataset.key));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Waits for `read()` to be `want`, and says what it was if it never is. */
async function becomes(what, read, want, timeout = 10_000) {
  await waitFor(what, async () => same(await read(), want), timeout).catch(async () => {
    throw new Error(`${what}: it is ${JSON.stringify(await read())}, not ${JSON.stringify(want)}`);
  });
}
/** The sorted column and its direction, as a screen reader is told them. */
const ariaSort = (frame) => frame.$$eval('[role="columnheader"][aria-sort]', (els) => els.map((e) => [e.dataset.column, e.getAttribute('aria-sort')]));
const groupBy = async (frame, group) => {
  await frame.click(`[data-group-by="${group}"]`);
  await waitFor(`the list grouped by ${group}`, async () => (await frame.getAttribute(`[data-group-by="${group}"]`, 'aria-pressed')) === 'true', 5_000);
};
/** Where the keyboard is in the tab, and how far its row is from the list's top. */
const tabFocus = (frame) =>
  frame.evaluate(() => {
    const el = document.activeElement;
    const list = document.querySelector('main#list');
    const row = el?.closest?.('.item, .group-header');
    return {
      key: row?.dataset.key ?? row?.dataset.toggle ?? null,
      on: el?.dataset?.start ? 'start' : row ? 'row' : (el?.id || el?.dataset?.sort || el?.tagName),
      top: row ? row.getBoundingClientRect().top - list.getBoundingClientRect().top : null,
      scrollTop: list.scrollTop,
      maxScroll: list.scrollHeight - list.clientHeight,
    };
  });
const byNumber = (a, b) => a.localeCompare(b, undefined, { numeric: true });

/**
 * Runs `fn(frame, write)` with the tab grouped by parent on a throwaway vault longer than any window here. SA-1 is an epic
 * with SA-2 to SA-30 under it, and SA-31 a done one with SA-32 to SA-45, of which SA-33 to SA-35 are under SA-32. SA-46,
 * an epic with nothing under it, and SA-47 to SA-60 have no parent.
 */
async function withFamilyVault(ctx, fn) {
  const parentOf = (n) => (n > 1 && n < 31 ? 1 : n > 32 && n < 36 ? 32 : n > 31 && n < 46 ? 31 : undefined);
  const items = Array.from({ length: 60 }, (_, i) => {
    const n = i + 1;
    return { summary: `Synthetic item ${n}`, status: n === 31 ? 'done' : n % 5 ? 'todo' : 'in_progress', type: [1, 31, 46].includes(n) ? 'epic' : n === 32 ? 'story' : parentOf(n) === 32 ? 'subtask' : 'task', parent: parentOf(n), priority: [1, 31, 46].includes(n) ? 'high' : 'medium' };
  });
  const dir = await makeBigVault(items, ctx.s.dir);
  try {
    return await withSetting(ctx, FOLDER, dir, async () => {
      await runCommand(ctx, TAB_COMMAND);
      const frame = await vaultTab(ctx, '.item[data-key="SA-5"]');
      await groupBy(frame, 'parent');
      return fn(frame, (change) => withOutsideWriter(ctx.s, change, dir));
    });
  } finally {
    await removeOtherVault(dir);
  }
}
/** SA-`from` to SA-`to`. */
const saKeys = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => `SA-${from + i}`);
/** The list's boxes in order, each as the keys of its rows; one with a heading of its own has that first, with its count. */
const boxesOf = (frame) =>
  frame.$$eval('.grid .group', (els) => els.map((g) => [...g.children].map((e) => e.dataset.key ?? `${e.dataset.toggle} ${e.querySelector('.n').textContent}`)));
/** Where the tab's keyboard is, and whether all of that row shows: in the list, and under no heading that stays in view. */
const tabPlace = (frame) =>
  frame.evaluate(() => {
    const el = document.activeElement;
    const list = document.querySelector('main#list');
    const r = el.getBoundingClientRect();
    const head = el.closest('.group')?.querySelector('.group-header, .band');
    const under = (head && head !== el ? head : list.querySelector('.head')).getBoundingClientRect().bottom;
    const over = (y) => el.contains(document.elementFromPoint(r.left + r.width / 2, y));
    const listBottom = list.getBoundingClientRect().top + list.clientHeight;
    return {
      on: el.dataset.key ?? el.dataset.toggle ?? el.id,
      top: r.top,
      under,
      // Between the column headings and a parent or heading that stays under them, rows would show.
      gap: head ? Math.max(0, head.getBoundingClientRect().top - list.querySelector('.head').getBoundingClientRect().bottom) : 0,
      clear: r.top >= under - 1 && r.bottom <= listBottom + 1 && over(r.top + 2) && over((r.top + r.bottom) / 2) && over(r.bottom - 2),
      scrollTop: list.scrollTop,
    };
  });

function vaultTabScenarios() {
  return [
    {
      name: 'vault-tab-title-icon',
      prompt: 'E2E vault tab title icon',
      async run(ctx) {
        const icon = () => vaultHeader(ctx).locator(`.actions [aria-label^="${TAB_COMMAND}"]`);
        await withVault(ctx, async () => {
          await vaultHeader(ctx).hover();
          await icon().first().click({ timeout: 10_000 });
          const frame = await vaultTab(ctx);
          assert((await tabs(ctx, 'Agent Vault').count()) === 1, 'there is no single Agent Vault tab');
          const heads = await frame.$$eval('[role="columnheader"] .word', (els) => els.map((e) => e.textContent));
          assert(same(heads, ['Key', 'Type', 'Summary', 'Status', 'Priority', 'Due', 'Assignee', 'Category', 'Updated']), `the columns are ${JSON.stringify(heads)}`);
          // A row says what the vault says.
          const four = await frame.$$eval('.item[data-key="DEMO-4"] > [role="gridcell"]', (els) => els.map((e) => e.textContent.trim()));
          assert(same(four.toSpliced(5, 1).slice(0, 7), ['DEMO-4', 'Task', 'E2E vault open work', 'In Progress', 'High', 'ext-worker@e2e-branch', 'ui']) && four[5].startsWith('2027-01-15'), `DEMO-4 shows ${JSON.stringify(four)}`);
          assert(/ago$|^just now$/.test(four[8]), `DEMO-4 was updated "${four[8]}"`);
          // The same groups as the view beside it, each with the same rows.
          const view = await vaultView(ctx);
          for (const g of ['in_progress', 'in_review', 'blocked', 'todo']) assert(same(await tabKeys(frame, g), await groupKeys(view, g)), `${g} is not the same in the view and the tab`);
          assert(!(await tabKeys(frame)).some((k) => k.startsWith('ARC-')), 'an archived project shows');
        });
        await waitFor('the icon to go with the folder setting', async () => (await icon().count()) === 0, 10_000);
      },
    },
    {
      name: 'vault-tab-command',
      prompt: 'E2E vault tab command',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          // Another editor in front, then the command again: the same tab comes back, as it was.
          await groupBy(frame, 'none');
          await openItemFromPalette(ctx, 'DEMO-7');
          await itemPanel(ctx, 'DEMO-7');
          await runCommand(ctx, TAB_COMMAND);
          const again = await vaultTab(ctx);
          assert((await tabs(ctx, 'Agent Vault').count()) === 1, 'the command opened a second tab');
          assert((await again.getAttribute('[data-group-by="none"]', 'aria-pressed')) === 'true', 'the tab came back grouped another way');
        });
        // With no folder set the command is not in the palette.
        await openCommandPalette(ctx.page);
        await ctx.page.keyboard.type(TAB_COMMAND);
        await new Promise((r) => setTimeout(r, 1_000));
        const listed = await ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: TAB_COMMAND }).count();
        await ctx.page.keyboard.press('Escape');
        assert(listed === 0, 'the command is in the palette with no vault folder');
      },
    },
    {
      name: 'vault-tab-sort',
      prompt: 'E2E vault tab sort',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          const demo = async () => (await tabKeys(frame)).filter((k) => k.startsWith('DEMO-'));
          await groupBy(frame, 'none');
          const unsorted = await tabKeys(frame);
          const sorted = [...unsorted].sort(byNumber);
          assert(same(await ariaSort(frame), []), 'a column says it is sorted at first');

          // Up, down, unsorted; the heading keeps the keyboard.
          await frame.click('[data-sort="key"]');
          await becomes('the rows sorted by key', () => tabKeys(frame), sorted);
          assert(same(await ariaSort(frame), [['key', 'ascending']]), `aria-sort is ${JSON.stringify(await ariaSort(frame))}`);
          assert((await demo()).indexOf('DEMO-2') < (await demo()).indexOf('DEMO-10'), 'DEMO-10 sorts before DEMO-2');
          assert((await tabFocus(frame)).on === 'key', `the keyboard went to ${JSON.stringify(await tabFocus(frame))}`);
          await becomes('the announcement', () => frame.$eval('#say', (el) => el.textContent), 'Sorted by key, ascending');
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before Enter', Date.now());
          await ctx.page.keyboard.press('Enter');
          await becomes('the rows the other way', () => tabKeys(frame), [...sorted].reverse());
          assert(same(await ariaSort(frame), [['key', 'descending']]), `aria-sort is ${JSON.stringify(await ariaSort(frame))}`);
          await ctx.page.keyboard.press('Enter');
          await becomes('the rows unsorted again', () => tabKeys(frame), unsorted);
          assert(same(await ariaSort(frame), []), 'aria-sort stays once unsorted');

          // Updated goes newest first.
          await frame.click('[data-sort="updated"]');
          await waitFor('Updated to be sorted', async () => same(await ariaSort(frame), [['updated', 'descending']]), 5_000);
          const times = await frame.$$eval('.item time', (els) => els.map((e) => Number(e.dataset.t)));
          assert(times.length > 5 && times.every((t, i) => !i || t <= times[i - 1]), 'the rows are not newest first');

          // By status: sorted inside each group, and Status turns the groups round, with the closed ones still closed.
          await groupBy(frame, 'status');
          await frame.click('[data-sort="priority"]');
          await waitFor('Priority to be sorted', async () => same(await ariaSort(frame), [['priority', 'ascending']]), 5_000);
          assert((await tabKeys(frame, 'todo'))[0] === 'DEMO-5', `To Do starts with ${(await tabKeys(frame, 'todo'))[0]}, not the highest priority`);
          const groups = () => frame.$$eval('.group', (els) => els.map((e) => e.dataset.group));
          const order = await groups();
          await frame.click('[data-sort="status"]');
          await becomes('the groups the other way round', groups, [...order].reverse());
          assert((await tabKeys(frame, 'done')).length === 0 && (await tabKeys(frame, 'disregard')).length === 0, 'Done or Disregard opened');
        });
      },
    },
    {
      name: 'vault-tab-group-by-parent',
      prompt: 'E2E vault tab group by parent',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          await groupBy(frame, 'parent');
          const row = (key) => frame.$eval(`.item[data-key="${key}"]`, (e) => ({ level: e.getAttribute('aria-level'), expanded: e.getAttribute('aria-expanded'), context: e.classList.contains('context'), next: e.nextElementSibling?.dataset.key }));
          assert(same(await row('DEMO-4'), { level: '1', expanded: 'true', context: false, next: 'DEMO-14' }), `DEMO-4 is ${JSON.stringify(await row('DEMO-4'))}`);
          assert((await row('DEMO-14')).level === '2' && (await row('DEMO-14')).expanded === null, `DEMO-14 is ${JSON.stringify(await row('DEMO-14'))}`);
          assert((await frame.getAttribute('.grid', 'role')) === 'treegrid', 'it is not a treegrid');

          // Left on the child goes to its parent, Left again closes it, Right opens it.
          await frame.focus('.item[data-key="DEMO-14"]');
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before the arrows', Date.now());
          await ctx.page.keyboard.press('ArrowLeft');
          await waitFor('Left to go to the parent', async () => (await tabFocus(frame)).key === 'DEMO-4', 5_000);
          await ctx.page.keyboard.press('ArrowLeft');
          await waitFor('Left to close the parent', async () => !(await tabKeys(frame)).includes('DEMO-14'), 5_000);
          assert((await row('DEMO-4')).expanded === 'false' && (await tabFocus(frame)).key === 'DEMO-4', 'the closed parent lost the keyboard');
          assert((await frame.$eval('.item[data-key="DEMO-4"] .inside', (e) => e.textContent)) === '1', 'the closed parent does not say it has 1 item');
          await ctx.page.keyboard.press('ArrowRight');
          await waitFor('Right to open the parent', async () => (await tabKeys(frame)).includes('DEMO-14'), 5_000);

          // A filter that matches only the child keeps its parent, which says why it is there and is not counted.
          await typeFilter(frame, 'child of open');
          await becomes('the child under its parent', () => tabKeys(frame), ['DEMO-4', 'DEMO-14']);
          assert((await row('DEMO-4')).context && !(await row('DEMO-14')).context, 'the parent does not show for its child, or the child is counted out');
          assert((await frame.$eval('.item[data-key="DEMO-4"] .as-parent', (e) => e.textContent)) === 'shown as parent', 'the parent does not say why it shows');
          assert(/^1 of \d+ items$/.test(await frame.$eval('#summary', (e) => e.textContent)), `the count says ${await frame.$eval('#summary', (e) => e.textContent)}`);
        });
      },
    },
    {
      // SA-666.
      name: 'vault-tab-boxes',
      prompt: 'E2E vault tab boxes',
      async run(ctx) {
        await withFamilyVault(ctx, async (frame) => {
          const one = saKeys(1, 30);
          const two = saKeys(31, 45);
          const loose = saKeys(46, 60);
          // A box for each parent, headed by its own row, and one at the end for the items with no parent.
          await becomes('the boxes', () => boxesOf(frame), [one, two, ['no-parent 15', ...loose]]);
          await frame.click('[data-sort="key"]');
          await frame.click('[data-sort="key"]');
          const [first, ...rest] = await waitFor('the boxes the other way round', async () => {
            const b = await boxesOf(frame);
            return b[0][0] === 'SA-31' && b;
          }, 5_000);
          assert(first[1] === 'SA-45' && same(rest, [[one[0], ...one.slice(1).reverse()], ['no-parent 15', ...[...loose].reverse()]]), `sorted, the boxes are ${JSON.stringify([first, ...rest])}`);
          await frame.click('[data-sort="key"]');
          await becomes('the boxes unsorted', () => boxesOf(frame), [one, two, ['no-parent 15', ...loose]]);

          // What a row says to a screen reader, and what shows on a parent: its count, and that it is there for its items.
          const row = (key) =>
            frame.$eval(`.item[data-key="${key}"]`, (e) => {
              const count = e.querySelector('.inside');
              return [e.getAttribute('aria-level'), e.getAttribute('aria-expanded'), count && `${count.textContent}${count.getAttribute('aria-hidden') ? '' : ' read'}`, !!e.querySelector('.as-parent')];
            });
          for (const [key, want] of [['SA-1', ['1', 'true', '29', false]], ['SA-31', ['1', 'true', '14', true]], ['SA-32', ['2', 'true', null, false]], ['SA-33', ['3', null, null, false]], ['SA-46', ['2', null, null, false]]]) {
            assert(same(await row(key), want), `${key} is ${JSON.stringify(await row(key))}, not ${JSON.stringify(want)}`);
          }

          // "No parent" closes and opens as a status's group does.
          await frame.focus('.item[data-key="SA-50"]');
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before Left', Date.now());
          await ctx.page.keyboard.press('ArrowLeft');
          await waitFor('Left to go to the heading', async () => (await tabPlace(frame)).on === 'no-parent', 5_000);
          assert((await tabPlace(frame)).clear, `the heading is at ${JSON.stringify(await tabPlace(frame))}`);
          await ctx.page.keyboard.press('ArrowLeft');
          await becomes('No parent closed', () => boxesOf(frame), [one, two, ['no-parent 15']]);
          assert((await frame.getAttribute('[data-toggle="no-parent"]', 'aria-expanded')) === 'false' && (await tabPlace(frame)).on === 'no-parent', 'the closed heading does not say so, or lost the keyboard');
          await frame.click('[data-toggle="no-parent"]');
          await becomes('No parent open', () => boxesOf(frame), [one, two, ['no-parent 15', ...loose]]);
          // A closed parent says how many are under it.
          await frame.click('.item[data-key="SA-31"] [data-twist]');
          await becomes('SA-31 closed', async () => (await boxesOf(frame))[1], ['SA-31']);
          assert(same(await row('SA-31'), ['1', 'false', '14 read', true]), `the closed SA-31 is ${JSON.stringify(await row('SA-31'))}`);

          // High contrast has lines where the other themes have shades: round each box, under its heading, round each pill.
          await inHighContrast(ctx, frame, async () => {
            const lines = await frame.evaluate(() => {
              const line = (sel, side) => {
                const s = getComputedStyle(document.querySelector(sel));
                return [s[`border${side}Color`], parseFloat(s[`border${side}Width`])];
              };
              return { box: line('.group', 'Left'), heading: line('.band:not(:only-child)', 'Bottom'), status: line('.c-status .pill', 'Left'), priority: line('.c-priority .pill', 'Left') };
            });
            for (const [what, [color, width]] of Object.entries(lines)) assert(!isClear(color) && width > 0, `in high contrast, the ${what} has no line: ${JSON.stringify(lines)}`);
          });
        });
      },
    },
    {
      // SA-666: a parent stays in view over its rows, and no key leaves the row it moves to under it.
      name: 'vault-tab-keys-clear-parent',
      prompt: 'E2E vault tab keys clear parent',
      async run(ctx) {
        await withFamilyVault(ctx, async (frame, write) => {
          const keys = () => frame.$$eval('.item[data-key], .group-header', (els) => els.map((e) => e.dataset.key ?? e.dataset.toggle));
          const press = async (key, on) => {
            const from = (await tabPlace(frame)).on;
            await ctx.page.keyboard.press(key);
            await waitFor(`${key} to leave ${from}`, async () => (await tabPlace(frame)).on !== from, 5_000).catch(async () => {
              throw new Error(`${key} did not leave ${from}: ${JSON.stringify(await focusState(ctx, Date.now()))}`);
            });
            const now = await tabPlace(frame);
            assert(now.clear, `${key} from ${from} left ${now.on} at ${JSON.stringify(now)}`);
            assert(on === undefined || now.on === on, `${key} from ${from} went to ${now.on}, not ${on}`);
            return now.on;
          };
          for (const group of ['parent', 'status']) {
            await groupBy(frame, group);
            const all = await keys();
            await frame.focus(group === 'parent' ? '.item[data-key="SA-1"]' : `[data-toggle="${all[0]}"]`);
            await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard', Date.now());
            // Down and up by pages, to either end, passing over no row that was not in view.
            for (let at = all[0], n = 0; at !== all.at(-1); n++) {
              assert(n < 40, `Page Down never reached ${all.at(-1)}`);
              at = await press('PageDown');
            }
            for (let at = all.at(-1), n = 0; at !== all[0]; n++) {
              assert(n < 40, `Page Up never reached ${all[0]}`);
              at = await press('PageUp');
            }
            await press('End', all.at(-1));
            await press('Home', all[0]);
          }
          await groupBy(frame, 'parent');
          const all = await keys();
          await frame.focus('.item[data-key="SA-26"]');
          for (const next of all.slice(all.indexOf('SA-26') + 1, all.indexOf('SA-36') + 1)) await press('ArrowDown', next);
          await press('End', all.at(-1));
          for (const next of all.slice(0, -1).reverse()) await press('ArrowUp', next);

          // Rows of both heights come above it with a change on disk: the row stays where it is, just under its parent.
          await frame.click('[data-sort="key"]');
          await waitFor('Key to be sorted', async () => same(await ariaSort(frame), [['key', 'ascending']]), 5_000);
          await frame.click('[data-sort="key"]');
          await waitFor('the last parent first', async () => (await tabKeys(frame))[0] === 'SA-31', 5_000);
          await frame.focus('.item[data-key="SA-40"]');
          const low = await tabPlace(frame);
          await frame.evaluate((y) => (document.querySelector('main#list').scrollTop += y), Math.round(low.top - low.under));
          const before = await tabPlace(frame);
          assert(before.gap < 0.1, `rows show between the column headings and the parent: ${JSON.stringify(before)}`);
          assert(before.on === 'SA-40' && before.clear && before.top - before.under < 3, `SA-40 is not just under its parent: ${JSON.stringify(before)}`);
          const parent = await write(async (svc) => {
            const { key } = await svc.createItem({ project: 'SA', type: 'epic', summary: 'Synthetic parent above' });
            await svc.updateItem('SA-47', { parent: 'SA-31' });
            await svc.updateItem('SA-48', { parent: key });
            return key;
          });
          await becomes(`${parent} over SA-48, and SA-47 first under SA-31`, async () => (await boxesOf(frame)).slice(0, 2).map((b) => b.slice(0, 2)), [[parent, 'SA-48'], ['SA-31', 'SA-47']], 15_000);
          const after = await tabPlace(frame);
          assert(after.on === 'SA-40' && after.clear && Math.abs(after.top - before.top) <= 1, `SA-40 was at ${JSON.stringify(before)} and is at ${JSON.stringify(after)}`);
        });
      },
    },
    {
      name: 'vault-tab-filter-and-closed',
      prompt: 'E2E vault tab filter and closed',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          // By status, Done is closed until it is opened.
          assert((await tabKeys(frame, 'done')).length === 0 && (await frame.getAttribute('[data-toggle="done"]', 'aria-expanded')) === 'false', 'Done is open at first');
          await frame.click('[data-toggle="done"]');
          await waitFor('Done to open', async () => (await tabKeys(frame, 'done')).includes('DEMO-1'), 5_000);

          // The same filters as the view's: any case, every word, in any of the fields.
          await typeFilter(frame, 'EXT-WORKER');
          await becomes('the ext-worker items', () => tabKeys(frame), ['DEMO-4', 'DEMO-10']);
          await typeFilter(frame, 'parsers follows');
          await becomes('a label and a summary word', () => tabKeys(frame), ['DEMO-2']);

          // In one list, done and disregarded items wait to be asked for.
          await groupBy(frame, 'none');
          await typeFilter(frame, 'finished thing');
          await becomes('the open match only', () => tabKeys(frame), ['DEMO-2']);
          assert(/^1 done or disregarded item also matches\. Show$/.test(await frame.$eval('#note', (e) => e.textContent.trim())), `the note says ${await frame.$eval('#note', (e) => e.textContent)}`);
          await frame.click('#note [data-action="showClosed"]');
          await waitFor('the done match too', async () => same([...(await tabKeys(frame))].sort(byNumber), ['DEMO-1', 'DEMO-2']), 5_000);
          assert((await frame.getAttribute('#closed', 'aria-pressed')) === 'true', 'the chip is not pressed');
          await frame.click('#closed');
          await becomes('the open match only, again', () => tabKeys(frame), ['DEMO-2']);

          await typeFilter(frame, 'nothing-like-this');
          await waitFor('Nothing matches', async () => /Nothing matches/.test(await frame.$eval(TAB, (el) => el.textContent)), 5_000);
          await frame.click('[data-action="clearFilters"]');
          await waitFor('every row back', async () => (await frame.inputValue('#q')) === '' && (await tabKeys(frame)).includes('DEMO-4'), 5_000);

          await frame.click('[data-project="OTHER"]');
          await waitFor('only OTHER to show', async () => {
            const keys = await tabKeys(frame);
            return keys.length > 0 && keys.every((k) => k.startsWith('OTHER-'));
          }, 5_000);
          await frame.click('[data-project="*"]');
          await waitFor('every project again', async () => (await tabKeys(frame)).includes('DEMO-4'), 5_000);
        });
      },
    },
    {
      name: 'vault-tab-open-item',
      prompt: 'E2E vault tab open item',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          await frame.click('.item[data-key="DEMO-7"] .text');
          await itemPanel(ctx, 'DEMO-7');
          // Back on the tab, the row it was opened from has the keyboard, and the arrows and Enter open the one before.
          await tabs(ctx, 'Agent Vault').first().click();
          let again = await vaultTab(ctx);
          await waitForKeyboard(ctx, () => again, 'the tab to get the keyboard back', Date.now(), 10_000);
          await waitFor('the keyboard back on DEMO-7', async () => (await tabFocus(again)).key === 'DEMO-7', 10_000).catch(async () => {
            throw new Error(`the keyboard is on ${JSON.stringify(await tabFocus(again))}`);
          });
          await ctx.page.keyboard.press('ArrowUp');
          await waitFor("Up to go to the group's heading", async () => (await tabFocus(again)).key === 'blocked', 5_000);
          await ctx.page.keyboard.press('ArrowUp');
          await waitFor('Up to go to DEMO-8', async () => (await tabFocus(again)).key === 'DEMO-8', 5_000);
          // One Tab stop: the row with the keyboard, and no other.
          const stops = await again.$$eval('main#list [tabindex="0"]', (els) => els.map((e) => e.dataset.key ?? e.dataset.toggle ?? e.dataset.start));
          assert(same(stops, ['DEMO-8']), `the Tab stops are ${JSON.stringify(stops)}`);
          await ctx.page.keyboard.press('Enter');
          await itemPanel(ctx, 'DEMO-8');
          await tabs(ctx, 'Agent Vault').first().click();
          again = await vaultTab(ctx);
          await waitForKeyboard(ctx, () => again, 'the tab to get the keyboard back again', Date.now(), 10_000);
          await again.focus('.item[data-key="DEMO-7"]');
          await ctx.page.keyboard.press('Home');
          await waitFor('Home to go to the first heading', async () => (await tabFocus(again)).key === 'in_progress', 5_000);
          await ctx.page.keyboard.press('End');
          await waitFor('End to go to the last heading', async () => (await tabFocus(again)).key === 'disregard', 5_000);
        });
      },
    },
    {
      name: 'vault-tab-start-worker',
      prompt: 'E2E vault tab start worker',
      async run(ctx) {
        // An item of its own: a second start on an item within 15 minutes asks first.
        const key = await withOutsideWriter(ctx.s, async (svc) => (await svc.createItem({ project: 'DEMO', summary: 'E2E vault tab ready thing' })).key);
        await withWorkerRepo(ctx, async (repo) => {
          await runCommand(ctx, TAB_COMMAND);
          const frame = await vaultTab(ctx, `.item[data-key="${key}"]`, key);
          const ready = await coreReady(ctx.s);
          const starts = await frame.$$eval('[data-start]', (els) => els.map((e) => e.dataset.start));
          assert(same([...starts].sort(), ready.filter((k) => !k.startsWith('ARC-')).sort()), `Start a Worker is on ${JSON.stringify(starts)}, ready are ${JSON.stringify(ready)}`);
          // From the row, Tab goes to its button, and Enter there starts a worker rather than opening the item.
          const since = markNow(ctx);
          await frame.focus(`.item[data-key="${key}"]`);
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before Tab', Date.now());
          await ctx.page.keyboard.press('Tab');
          await waitFor("Tab to go to the row's button", async () => same([(await tabFocus(frame)).key, (await tabFocus(frame)).on], [key, 'start']), 5_000);
          await ctx.page.keyboard.press('Enter');
          const started = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === key), 30_000);
          assertWorktree(repo, started.cwd, key);
          assert((await tabs(ctx, `${key} E2E`).count()) === 0, 'the item opened too');
          await waitFor('the start to be told', async () => (await toastText(ctx)).includes(`Started a worker on ${key}`), 15_000);
        }).finally(() => withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false)));
      },
    },
    {
      // On a vault long enough to scroll, so the place kept is a real one.
      name: 'vault-tab-live-update',
      prompt: 'E2E vault tab live update',
      async run(ctx) {
        await withLongVault(ctx, async (write) => {
          await runCommand(ctx, TAB_COMMAND);
          const frame = await vaultTab(ctx, '.item[data-key="SA-7"]');
          await groupBy(frame, 'none');
          await frame.click('[data-sort="updated"]');
          await waitFor('Updated to be sorted', async () => (await ariaSort(frame)).length === 1, 5_000);
          await typeFilter(frame, 'synthetic');
          await frame.focus('.item[data-key="SA-7"]');
          await scrollListTo(frame, 30);
          const before = await tabFocus(frame);
          const atPlace = async (what) => {
            const now = await tabFocus(frame);
            assert(now.key === 'SA-7' && Math.abs(now.top - before.top) <= 1, `${what}: the keyboard was at ${JSON.stringify(before)} and is at ${JSON.stringify(now)}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
          };
          const keyboardBefore = (what) => waitForKeyboard(ctx, () => frame, `the tab to have the keyboard before ${what}`, Date.now());
          await keyboardBefore('a row more above SA-7');
          const created = await write(async (svc) => (await svc.createItem({ project: 'SA', summary: 'Synthetic item written while the tab shows' })).key);
          await waitFor(`${created} first, with no reload`, async () => (await tabKeys(frame))[0] === created, 15_000);
          await atPlace('with a row more above it');
          assert(same(await ariaSort(frame), [['updated', 'descending']]) && (await frame.inputValue('#q')) === 'synthetic', 'the sort or the filter went');
          // One leaving the filter goes; the rest stay.
          await keyboardBefore('a row fewer above SA-7');
          await write((svc) => svc.updateItem(created, { summary: 'Renamed' }));
          await waitFor(`${created} to leave the filter`, async () => !(await tabKeys(frame)).includes(created), 15_000);
          await atPlace('with a row fewer above it');

          await keyboardBefore('a change with SA-7 off screen');
          await keepsScrollWhenFocusIsOffScreen(ctx, frame, write, '.item[data-key="SA-7"]');
          await keyboardBefore('a change with the keyboard on a chip');
          await keepsFocusedChip(ctx, frame, write);

          // Closing and opening are the user's own doing: a parent's row, or a group's heading, comes back.
          const child = await write(async (svc) => (await svc.createItem({ project: 'SA', type: 'subtask', parent: 'SA-7', summary: 'Synthetic step' })).key);
          await groupBy(frame, 'parent');
          await waitFor(`${child} under SA-7`, async () => (await tabKeys(frame)).includes(child), 15_000);
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before closing and opening', Date.now());
          await comesBackWhenToggled(ctx, frame, '.item[data-key="SA-7"]', 'ArrowLeft', AWAY);
          await comesBackWhenToggled(ctx, frame, '.item[data-key="SA-7"]', 'ArrowRight', AWAY);
          await typeFilter(frame, '');
          await groupBy(frame, 'status');
          await comesBackWhenToggled(ctx, frame, '[data-toggle="in_progress"]', 'ArrowLeft', AWAY);
        });
      },
    },
    {
      name: 'vault-tab-hidden-and-back',
      prompt: 'E2E vault tab hidden and back',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          await groupBy(frame, 'parent');
          await frame.click('[data-sort="summary"]');
          await waitFor('Summary to be sorted', async () => (await ariaSort(frame)).length === 1, 5_000);
          await frame.click('#closed');
          await typeFilter(frame, 'demo');
          await frame.focus('.item[data-key="DEMO-4"]');
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before Left', Date.now());
          await ctx.page.keyboard.press('ArrowLeft');
          await waitFor('DEMO-4 to close', async () => !(await tabKeys(frame)).includes('DEMO-14'), 5_000);
          await frame.focus('.item[data-key="DEMO-7"]');
          await frame.evaluate(() => (document.querySelector('main#list').scrollTop = 24));
          await waitFor('the scroll position to be kept', () => frame.evaluate(() => document.querySelector('main#list').scrollTop > 0 || document.querySelector('main#list').scrollHeight <= document.querySelector('main#list').clientHeight), 2_000);
          await new Promise((r) => setTimeout(r, 200));
          const keys = await tabKeys(frame);
          const before = await tabFocus(frame);

          await openItemFromPalette(ctx, 'DEMO-8');
          await itemPanel(ctx, 'DEMO-8');
          await waitFor("the tab's page to go", () => frame.isDetached(), 10_000);
          await tabs(ctx, 'Agent Vault').first().click();
          const again = await vaultTab(ctx);
          await becomes('the same rows in the same order', () => tabKeys(again), keys);
          assert(same(await ariaSort(again), [['summary', 'ascending']]), `the sort came back as ${JSON.stringify(await ariaSort(again))}`);
          assert((await again.inputValue('#q')) === 'demo' && (await again.getAttribute('#closed', 'aria-pressed')) === 'true', 'the filter or the closed items did not come back');
          assert((await again.getAttribute('.item[data-key="DEMO-4"]', 'aria-expanded')) === 'false', 'DEMO-4 came back open');
          await waitForKeyboard(ctx, () => again, 'the tab to get the keyboard back', Date.now(), 10_000);
          await waitFor('the keyboard back on DEMO-7', async () => (await tabFocus(again)).key === 'DEMO-7', 10_000);
          const after = await tabFocus(again);
          assert(Math.abs(after.scrollTop - before.scrollTop) <= 1, `the list came back scrolled to ${after.scrollTop}, not ${before.scrollTop}`);
          await waitFor('the update to end', async () => !/Updating/.test(await again.$eval('#summary', (e) => e.textContent)), 15_000);
        });
      },
    },
    {
      name: 'vault-tab-hidden-and-back-scrolled',
      prompt: 'E2E vault tab hidden and back scrolled',
      async run(ctx) {
        await withLongVault(ctx, async () => {
          await runCommand(ctx, TAB_COMMAND);
          const frame = await vaultTab(ctx, '.item[data-key="SA-3"]');
          await groupBy(frame, 'none');
          await frame.focus('.item[data-key="SA-3"]');
          await scrollListTo(frame, AWAY);
          assert((await listPlace(frame)).off, 'SA-3 is still on screen');
          // The page saves its place on the scroll event.
          await new Promise((r) => setTimeout(r, 300));
          await openItemFromPalette(ctx, 'SA-5');
          await itemPanel(ctx, 'SA-5');
          await waitFor("the tab's page to go", () => frame.isDetached(), 10_000);
          await tabs(ctx, 'Agent Vault').first().click();
          const again = await vaultTab(ctx, '.item[data-key="SA-3"]');
          await waitForKeyboard(ctx, () => again, 'the tab to get the keyboard back', Date.now(), 10_000);
          await waitFor('the keyboard back on SA-3', async () => (await listPlace(again)).key === 'SA-3', 10_000);
          await waitFor('the update to end', async () => !/Updating/.test(await again.$eval('#summary', (e) => e.textContent)), 15_000);
          const after = await listPlace(again);
          assert(after.key === 'SA-3' && Math.abs(after.scrollTop - AWAY) <= 1, `the list came back at ${JSON.stringify(after)}, not scrolled to ${AWAY}`);
        });
      },
    },
    {
      name: 'vault-tab-not-open',
      prompt: 'E2E vault tab not open',
      async run(ctx) {
        const dir = path.join(ctx.s.dir, 'vault-tab-not-a-vault');
        mkdirSync(dir, { recursive: true });
        try {
          await withTab(ctx, async () => undefined);
          // The folder setting cleared with the tab open: the welcome, in place of the rows.
          const none = await vaultTab(ctx, '[data-action="pickFolder"]', 'the no-folder state');
          assert(/No agent vault folder is set/.test(await none.$eval(TAB, (el) => el.textContent)), 'the welcome does not say no folder is set');
          assert(!(await none.isVisible('#q')) && (await tabKeys(none)).length === 0, 'the filter or rows show with no vault');
          assert(await none.isVisible('[data-action="pickFolder"] + [data-action="createVault"]'), 'no Create Agent Vault… button');
          await withSetting(ctx, FOLDER, dir, async () => {
            const refused = await vaultTab(ctx, '.empty .codicon-warning', 'the not-a-vault state');
            const text = await refused.$eval(TAB, (el) => el.textContent);
            assert(/The agent vault is not open/.test(text) && text.includes('is not a vault: it has no items folder'), `the tab says ${text.replace(/\s+/g, ' ').trim()}`);
            await refused.click('[data-action="openSetting"]');
            const settings = ctx.page.locator('.settings-editor');
            await settings.waitFor({ state: 'visible', timeout: 10_000 });
            // VS Code may show the Settings editor over the window; Escape closes it there.
            await ctx.page.keyboard.press('Escape');
          });
          // A vault again: its rows, in the same tab.
          await withSetting(ctx, FOLDER, vaultDir(ctx.s), async () => {
            if (await ctx.page.locator('.monaco-modal-editor-block').isVisible()) await ctx.page.keyboard.press('Escape');
            await tabs(ctx, 'Agent Vault').first().click();
            await vaultTab(ctx);
          });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
    {
      name: 'vault-tab-narrow',
      prompt: 'E2E vault tab narrow',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          const drawn = () =>
            frame.evaluate(() => {
              const list = document.querySelector('main#list');
              const row = document.querySelector('.item[data-key="DEMO-4"]');
              const shows = (sel) => {
                const r = row.querySelector(sel)?.getBoundingClientRect();
                return !!r && r.width > 2 && r.height > 2;
              };
              return {
                width: innerWidth,
                columns: [...document.querySelectorAll('[role="columnheader"]')].filter((e) => e.getBoundingClientRect().width > 8).length,
                typeWord: shows('.c-type .word'),
                statusIcon: shows('.c-status .codicon'),
                pills: ['status', 'priority'].map((c) => {
                  const [pill, cell] = [row.querySelector(`.c-${c} .pill`), row.querySelector(`.c-${c}`)].map((e) => e.getBoundingClientRect());
                  return { word: shows(`.c-${c} .word`), whole: pill.left >= cell.left - 1 && pill.right <= cell.right + 1, wide: pill.width > 30 };
                }),
                branch: shows('.branch'),
                summary: Math.round(row.querySelector('.c-summary').getBoundingClientRect().width),
                sideways: list.scrollWidth > list.clientWidth,
                cells: [...row.querySelectorAll('[role="gridcell"]')].map((e) => e.textContent.trim()).slice(0, 5),
              };
            });
          const check = (d, wide) => {
            const where = JSON.stringify(d);
            assert(d.columns === 10 && d.statusIcon && d.summary >= 60, `a column is gone or the summary has no room: ${where}`);
            assert(d.pills.every((p) => p.whole && p.word === wide && p.wide === wide), `a pill is cut off, or ${wide ? 'has no word' : 'did not shrink to its icon'}: ${where}`);
            assert(d.typeWord === wide && d.branch === wide, `the words are ${wide ? 'not ' : ''}shown: ${where}`);
            // Hidden or not, the words are there for a screen reader.
            assert(same(d.cells, ['DEMO-4', 'Task', 'E2E vault open work', 'In Progress', 'High']), `the cells say ${where}`);
          };
          // As wide as the window gives it, then with editor groups beside it.
          await runCommand(ctx, 'View: Close Primary Side Bar');
          try {
            await waitFor('the tab to be wide', async () => (await drawn()).width > 950, 10_000).catch(async () => {
              throw new Error(`the tab is ${JSON.stringify(await drawn())}`);
            });
            const wide = await drawn();
            check(wide, true);
            assert(!wide.sideways, `a wide tab scrolls sideways: ${JSON.stringify(wide)}`);
            await runCommand(ctx, 'View: New Editor Group to the Right');
            await waitFor('the tab to narrow', async () => (await drawn()).width < wide.width - 200, 10_000);
            const half = await drawn();
            check(half, half.width > 950);
            await runCommand(ctx, 'View: New Editor Group to the Right');
            await waitFor('the tab to narrow again', async () => (await drawn()).width < 560, 10_000).catch(async () => {
              throw new Error(`the tab is ${JSON.stringify(await drawn())}`);
            });
            const third = await drawn();
            check(third, false);
            assert(third.sideways, `a very narrow tab does not scroll sideways: ${JSON.stringify(third)}`);
          } finally {
            await runCommand(ctx, 'Focus on Sessions View');
          }
        });
      },
    },
  ];
}

// ---------- the vault as cards, in the same tab (SA-497) ----------

/** The status columns, in the order of core's board. */
const COLUMN_ORDER = require(path.join(ROOT, 'vendor', 'vault', 'rules.cjs')).visibleBoardStatuses(false, 'all');

/** A scroll position that leaves the first cards out of view: they are taller than the list's rows. */
const CARDS_AWAY = 900;

const layoutIs = async (frame, layout) => (await frame.getAttribute(`[data-layout="${layout}"]`, 'aria-pressed')) === 'true';
async function showAs(frame, layout) {
  await frame.click(`[data-layout="${layout}"]`);
  await waitFor(`the vault shown as ${layout}`, async () => (await layoutIs(frame, layout)) && !!(await frame.$(layout === 'cards' ? '.board' : '.grid')), 5_000);
}

/** Runs `fn(frame)` with the tab showing cards on the seeded vault. */
const withCards = (ctx, fn) =>
  withTab(ctx, async (frame) => {
    await showAs(frame, 'cards');
    return fn(frame);
  });

/** Runs `fn(frame, write, dir)` with the tab showing cards on the long vault (withLongVault). */
const withLongCards = (ctx, fn) =>
  withLongVault(ctx, async (write, dir) => {
    await runCommand(ctx, TAB_COMMAND);
    const frame = await vaultTab(ctx, '.item[data-key="SA-7"]');
    await showAs(frame, 'cards');
    return fn(frame, write, dir);
  });

/** The cards in a status's column, in the order shown; `lane` for one project's. */
const cardKeys = (frame, status, lane) => frame.$$eval(`${lane ? `[data-lane="${lane}"] ` : ''}.cell[data-column="${status}"] .card`, (els) => els.map((e) => e.dataset.key));
const heading = (status) => `[data-toggle="column:${status}"]`;
/** A card, or a column's heading, as `cardPlace` names what has the keyboard. */
const at = (name) => (name.includes('-') ? `.card[data-key="${name}"]` : heading(name));

/** What has the keyboard, whether it is whole on screen, clear of the headings, and where the cards are scrolled to. */
const cardPlace = (frame) =>
  frame.evaluate(() => {
    const el = document.activeElement;
    const list = document.querySelector('main#list');
    const view = list.getBoundingClientRect();
    const own = el?.closest?.('.card, .col-head');
    const r = own?.getBoundingClientRect();
    const head = document.querySelector('.head')?.offsetHeight ?? 0;
    const top = view.top + (own?.matches('.card') ? head + (own.closest('.lane').querySelector('.lane-head')?.offsetHeight ?? 0) : 0);
    return {
      on: own?.dataset.key ?? own?.dataset.toggle?.replace('column:', '') ?? el?.dataset?.project ?? (el?.id || el?.dataset?.layout || el?.tagName),
      shown: !!r && r.top >= top - 1 && r.bottom <= view.top + list.clientHeight + 1 && r.left >= view.left - 1 && r.right <= view.left + list.clientWidth + 1,
      top: list.scrollTop,
      left: list.scrollLeft,
      maxTop: list.scrollHeight - list.clientHeight,
      maxLeft: list.scrollWidth - list.clientWidth,
    };
  });

/** Presses `key` and waits for the keyboard to be on `want`, whole on screen. */
async function pressTo(ctx, frame, key, want) {
  await ctx.page.keyboard.press(key);
  await waitFor(`${key} to go to ${want}`, async () => {
    const p = await cardPlace(frame);
    return p.on === want && p.shown;
  }, 5_000).catch(async () => {
    throw new Error(`${key} did not go to ${want}, on screen: ${JSON.stringify(await cardPlace(frame))}`);
  });
}

/** Scrolls the cards to `top` and `left`, and fails when they cannot go there. */
async function scrollCardsTo(frame, top, left = 0) {
  await frame.evaluate(([t, l]) => Object.assign(document.querySelector('main#list'), { scrollTop: t, scrollLeft: l }), [top, left]);
  const p = await cardPlace(frame);
  assert(Math.abs(p.top - top) <= 1 && Math.abs(p.left - left) <= 1, `the cards cannot scroll to ${top}, ${left}: ${JSON.stringify(p)}`);
}

const samePlace = (a, b) => a.on === b.on && Math.abs(a.top - b.top) <= 1 && Math.abs(a.left - b.left) <= 1;

/** Runs `change()`, which waits for what it did to show, and fails if the keyboard or either scroll position moved. */
async function staysPut(ctx, frame, what, change) {
  await waitForKeyboard(ctx, () => frame, `the tab to have the keyboard before ${what}`, Date.now());
  const before = await cardPlace(frame);
  await change();
  const after = await cardPlace(frame);
  assert(samePlace(before, after), `${what}: the cards were at ${JSON.stringify(before)} and are at ${JSON.stringify(after)}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
}

function vaultCardScenarios() {
  return [
    {
      name: 'vault-cards-switch',
      prompt: 'E2E vault cards switch',
      async run(ctx) {
        await withTab(ctx, async (frame) => {
          assert(await layoutIs(frame, 'list'), 'the tab does not start as a list');
          const listed = Object.fromEntries(await Promise.all(COLUMN_ORDER.map(async (s) => [s, await tabKeys(frame, s)])));
          await showsWhichIsOn(ctx, frame, '[data-layout="list"]', '[data-layout="cards"]');
          await showAs(frame, 'cards');
          assert((await tabKeys(frame)).length === 0, 'rows of the list are left');
          await showsWhichIsOn(ctx, frame, '[data-layout="cards"]', '[data-layout="list"]');
          const heads = await frame.$$eval('.col-head', (els) => els.map((e) => [e.dataset.toggle.replace('column:', ''), e.getAttribute('aria-expanded'), Number(e.querySelector('.n').textContent)]));
          assert(same(heads.map((h) => h[0]), COLUMN_ORDER), `the columns are ${JSON.stringify(heads)}`);
          for (const [status, open, count] of heads) {
            const closed = status === 'done' || status === 'disregard';
            assert(open === String(!closed) && (closed ? count > 0 : count === listed[status].length), `${status}'s heading is ${open} with ${count}`);
            // The list's groups are core's board columns too.
            assert(same(await cardKeys(frame, status), listed[status]), `${status} has ${JSON.stringify(await cardKeys(frame, status))}, the list has ${JSON.stringify(listed[status])}`);
          }
          assert(!(await frame.isVisible('#groupBy')) && !(await frame.isVisible('#closed')), "the list's own controls show with the cards");

          const text = (key) => frame.$eval(at(key), (e) => e.textContent.replace(/\s+/g, ' '));
          const four = await text('DEMO-4');
          for (const part of ['DEMO-4', 'Task', 'High', 'E2E vault open work', 'ext-worker@e2e-branch', 'e2e-label']) assert(four.includes(part), `DEMO-4's card has no "${part}": ${four}`);
          assert(/waiting on 1/.test(await text('DEMO-3')), "DEMO-3's card does not say it waits");
          const ready = (await coreReady(ctx.s)).filter((k) => !k.startsWith('ARC-')).sort();
          for (const sel of ['.card.ready', '.card:has(.ready-chip)', '.card:has([data-start])']) {
            const keys = await frame.$$eval(sel, (els) => els.map((e) => e.dataset.key));
            assert(same([...keys].sort(), ready), `${sel} is ${JSON.stringify(keys)}, ready are ${JSON.stringify(ready)}`);
          }
          // Nothing is cut off at the bottom of a card.
          const cut = await frame.$$eval('.card', (els) => els.filter((e) => e.querySelector('.card-main').getBoundingClientRect().bottom > e.getBoundingClientRect().bottom + 1).map((e) => e.dataset.key));
          assert(!cut.length, `these cards are too short for what they say: ${cut}`);

          // The filters are the list's, and go with the switch.
          await typeFilter(frame, 'EXT-WORKER');
          await waitFor('the ext-worker cards only', async () => same([...(await frame.$$eval('.card', (els) => els.map((e) => e.dataset.key)))].sort(byNumber), ['DEMO-4', 'DEMO-10']), 5_000);
          await showAs(frame, 'list');
          await becomes('the same filter on the list', () => tabKeys(frame), ['DEMO-4', 'DEMO-10']);
          await showAs(frame, 'cards');
          await typeFilter(frame, 'nothing-like-this');
          await waitFor('Nothing matches', async () => /Nothing matches/.test(await frame.$eval(TAB, (el) => el.textContent)), 5_000);
          await frame.click('[data-action="clearFilters"]');
          await waitFor('every card back', async () => (await cardKeys(frame, 'in_progress')).includes('DEMO-4'), 5_000);
          await frame.click('[data-project="OTHER"]');
          await waitFor('only OTHER to show', async () => {
            const keys = await frame.$$eval('.card', (els) => els.map((e) => e.dataset.key));
            return keys.length > 0 && keys.every((k) => k.startsWith('OTHER-'));
          }, 5_000);
        });
      },
    },
    {
      name: 'vault-cards-open-item',
      prompt: 'E2E vault cards open item',
      async run(ctx) {
        await withCards(ctx, async (frame) => {
          await frame.click(`${at('DEMO-7')} .card-text`);
          await itemPanel(ctx, 'DEMO-7');
          await tabs(ctx, 'Agent Vault').first().click();
          const again = await vaultTab(ctx, at('DEMO-7'), 'its cards again');
          await waitForKeyboard(ctx, () => again, 'the tab to get the keyboard back', Date.now());
          await waitFor('the keyboard back on DEMO-7', async () => (await cardPlace(again)).on === 'DEMO-7', 10_000).catch(async () => {
            throw new Error(`the keyboard is on ${JSON.stringify(await cardPlace(again))}`);
          });
          // Up to the heading, across to a card, back over it, and down a column.
          await pressTo(ctx, again, 'ArrowUp', 'blocked');
          await pressTo(ctx, again, 'ArrowDown', 'DEMO-7');
          await pressTo(ctx, again, 'ArrowLeft', 'DEMO-8');
          await pressTo(ctx, again, 'ArrowRight', 'DEMO-7');
          await pressTo(ctx, again, 'ArrowRight', 'done');
          const todo = await cardKeys(again, 'todo');
          await again.focus(at(todo[0]));
          await pressTo(ctx, again, 'ArrowDown', todo[1]);
          await pressTo(ctx, again, 'End', todo.at(-1));
          await pressTo(ctx, again, 'Home', todo[0]);
          const stops = await again.$$eval('main#list :is(.card, .col-head)[tabindex="0"]', (els) => els.map((e) => e.dataset.key ?? e.dataset.toggle));
          assert(same(stops, [todo[0]]), `the Tab stops are ${JSON.stringify(stops)}`);
          await again.focus(at('DEMO-8'));
          await ctx.page.keyboard.press('Enter');
          await itemPanel(ctx, 'DEMO-8');
        });
      },
    },
    {
      name: 'vault-cards-start-worker',
      prompt: 'E2E vault cards start worker',
      async run(ctx) {
        // An item of its own: a second start on an item within 15 minutes asks first.
        const key = await withOutsideWriter(ctx.s, async (svc) => (await svc.createItem({ project: 'DEMO', summary: 'E2E vault cards ready thing' })).key);
        await withWorkerRepo(ctx, async (repo) => {
          await runCommand(ctx, TAB_COMMAND);
          const frame = await vaultTab(ctx, `.item[data-key="${key}"]`, key);
          await showAs(frame, 'cards');
          const since = markNow(ctx);
          await frame.focus(at(key));
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before Tab', Date.now());
          await ctx.page.keyboard.press('Tab');
          await waitFor("Tab to go to the card's button", () => frame.evaluate((k) => document.activeElement?.dataset?.start === k, key), 5_000);
          await ctx.page.keyboard.press('Enter');
          const started = await waitFor('the worker to start', () => eventsSince(ctx, since).find((e) => e.event === 'vault-start-worker' && e.key === key), 30_000);
          assertWorktree(repo, started.cwd, key);
          assert((await tabs(ctx, `${key} E2E`).count()) === 0, 'the item opened too');
          await waitFor('the start to be told', async () => (await toastText(ctx)).includes(`Started a worker on ${key}`), 15_000);
        }).finally(() => withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false)));
      },
    },
    {
      // Several hundred finished items, as an agent vault has after some months.
      name: 'vault-cards-collapsed-columns',
      prompt: 'E2E vault cards collapsed columns',
      async run(ctx) {
        const DONE = 600;
        const items = Array.from({ length: DONE + 30 }, (_, i) => ({ summary: `Synthetic item ${i + 1}`, status: i < 30 ? 'todo' : 'done' }));
        const dir = await makeBigVault(items, ctx.s.dir);
        try {
          await withSetting(ctx, FOLDER, dir, async () => {
            await runCommand(ctx, TAB_COMMAND);
            const frame = await vaultTab(ctx, '.item[data-key="SA-7"]');
            await showAs(frame, 'cards');
            assert((await cardKeys(frame, 'done')).length === 0, 'Done is open at first');
            assert((await frame.$eval(`${heading('done')} .n`, (e) => e.textContent)) === String(DONE), 'Done does not show its count');
            // The click and the two frames after it: the cards are drawn and on screen by then.
            const ms = await frame.$eval(heading('done'), (el) => {
              const from = performance.now();
              el.click();
              return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now() - from))));
            });
            assert((await cardKeys(frame, 'done')).length === DONE, 'Done did not open');
            console.log(`      opening a column of ${DONE} cards took ${Math.round(ms)} ms`);
            assert(ms < 1_500, `opening a column of ${DONE} cards took ${Math.round(ms)} ms`);

            // Down the long column, the heading is still there, and closing it leaves the keyboard on it.
            await frame.focus(at('SA-31'));
            await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before End', Date.now());
            await pressTo(ctx, frame, 'End', `SA-${DONE + 30}`);
            await pressTo(ctx, frame, 'Home', 'SA-31');
            await pressTo(ctx, frame, 'ArrowUp', 'done');
            await ctx.page.keyboard.press('Enter');
            await waitFor('Done to close', async () => (await frame.getAttribute(heading('done'), 'aria-expanded')) === 'false', 5_000);
            assert((await cardPlace(frame)).on === 'done', `the keyboard left the heading: ${JSON.stringify(await cardPlace(frame))}`);
            // The list's Done group is its own.
            await ctx.page.keyboard.press(' ');
            await waitFor('Done to open again', async () => (await cardKeys(frame, 'done')).length === DONE, 5_000);
            await frame.focus(at('SA-31'));
            await showAs(frame, 'list');
            assert((await tabKeys(frame, 'done')).length === 0, "opening the column opened the list's group");
            const row = await frame.$$eval('main#list [tabindex="0"]', (els) => els.map((e) => e.dataset.key ?? e.dataset.toggle ?? e.dataset.start));
            assert(same(row, ['done']), `a card with no row in the list left the Tab stop on ${JSON.stringify(row)}, not its group's heading`);
          });
        } finally {
          await removeOtherVault(dir);
        }
      },
    },
    {
      name: 'vault-cards-lanes',
      prompt: 'E2E vault cards lanes',
      async run(ctx) {
        await withCards(ctx, async (frame) => {
          const lanes = () => frame.$$eval('.lane', (els) => els.map((e) => e.dataset.lane ?? null));
          assert(same(await lanes(), [null]), `the cards start in the lanes ${JSON.stringify(await lanes())}`);
          const together = await cardKeys(frame, 'todo');
          await frame.focus(at('DEMO-4'));
          await frame.click('#lanes');
          await waitFor('a lane per project', async () => (await lanes()).includes('OTHER'), 5_000);
          const shown = await lanes();
          assert(shown.indexOf('DEMO') >= 0 && !shown.includes('ARC'), `the lanes are ${JSON.stringify(shown)}`);
          const apart = await Promise.all(shown.map((l) => cardKeys(frame, 'todo', l)));
          assert(apart.every((keys, i) => keys.every((k) => k.startsWith(`${shown[i]}-`))) && same(apart.flat(), together), `To Do is ${JSON.stringify(apart)} by lane, ${JSON.stringify(together)} together`);
          assert((await frame.$$('.col-head')).length === COLUMN_ORDER.length, 'the headings are repeated');
          assert(/\d/.test(await frame.$eval('[data-lane="DEMO"] .cell[data-column="done"]', (e) => e.textContent)), "DEMO's lane does not say how many are done");
          // Down goes on into the next lane.
          const next = shown.findIndex((_, i) => i > 0 && apart[i].length && apart[i - 1].length);
          await frame.focus(at(apart[next - 1].at(-1)));
          await pressTo(ctx, frame, 'ArrowDown', apart[next][0]);
          // A lane with nothing that matches goes.
          await typeFilter(frame, 'other project');
          await waitFor('OTHER to be the only lane', async () => same(await lanes(), ['OTHER']), 5_000);
          await typeFilter(frame, '');
          await frame.click('#lanes');
          await waitFor('one lane again', async () => same(await lanes(), [null]), 5_000);
        });
      },
    },
    {
      // SA-671: the columns' frames, and the line that names a card's parent.
      name: 'vault-cards-frames-and-parents',
      prompt: 'E2E vault cards frames and parents',
      async run(ctx) {
        const items = [
          { summary: 'Synthetic plan with a name long enough to be cut off in a card', status: 'in_progress', type: 'epic', priority: 'high' },
          { summary: 'Synthetic item under an open plan', status: 'todo', type: 'bug', parent: 1, priority: 'highest' },
          { summary: 'Synthetic item under an open plan with all a card can have, in words that go on for more than two lines of it, so they are cut off there', status: 'in_progress', parent: 1 },
          { summary: 'Synthetic finished plan', status: 'done', type: 'epic' },
          { summary: 'Synthetic item under a finished plan', status: 'todo', parent: 4 },
          { summary: 'Synthetic plan that goes', status: 'blocked', type: 'epic' },
          { summary: 'Synthetic item under a plan that goes', status: 'todo', parent: 6, priority: 'low' },
          { summary: 'Synthetic item with no parent', status: 'blocked' },
          { summary: 'Synthetic blocked item under an open plan', status: 'blocked', type: 'story', parent: 1 },
        ];
        const dir = await makeBigVault(items, ctx.s.dir);
        const write = (change) => withOutsideWriter(ctx.s, change, dir);
        try {
          await write(async (svc) => {
            await svc.updateItem('SA-3', { assignee: 'an-agent@a-long-branch-name-that-is-cut-off', labels: ['one', 'two', 'three'], dueDate: '2027-01-15' });
            await svc.createProject({ key: 'TWO', name: 'Second' });
            await svc.createItem({ project: 'TWO', summary: 'Synthetic item of another project' });
          });
          await withSetting(ctx, FOLDER, dir, async () => {
            await runCommand(ctx, TAB_COMMAND);
            const frame = await vaultTab(ctx, '.item[data-key="SA-2"]');
            await showAs(frame, 'cards');
            const parentOf = (key) => frame.$eval(at(key), (e) => e.querySelector('.card-parent')?.textContent ?? null);
            await becomes('an open parent', () => parentOf('SA-2'), `Parent: SA-1${items[0].summary}`);
            await becomes('a finished parent', () => parentOf('SA-5'), `Parent: SA-4${items[3].summary}`);
            await becomes('no parent', () => parentOf('SA-8'), null);

            // A card is as tall as its class says, which the scroll bar counts on, and nothing on it is cut off or lies over another.
            const cardsAre = async (where) => {
              const wrong = await frame.$$eval('.card', (els) =>
                els.flatMap((e) => {
                  const has = (c) => e.classList.contains(c);
                  const want = 72 + 22 * ((has('lines-1') ? 1 : has('lines-2') ? 2 : 0) + (has('has-parent') ? 1 : 0));
                  const [card, pill] = [e, e.querySelector('.pill')].map((x) => x.getBoundingClientRect());
                  const start = e.querySelector('.card-start')?.getBoundingClientRect();
                  const word = e.querySelector('.pill .word').getBoundingClientRect();
                  const bad = {
                    height: Math.abs(card.height - want) > 0.5 && [card.height, want],
                    cut: e.querySelector('.card-main').getBoundingClientRect().bottom > card.bottom + 1,
                    pill: !(word.width > 10 && pill.right <= (start ? start.left + 1 : card.right)),
                    line: !!e.querySelector('.card-parent') !== has('has-parent'),
                  };
                  return Object.values(bad).some(Boolean) ? [[e.dataset.key, bad]] : [];
                }),
              );
              assert(!wrong.length, `${where}, these cards are wrong: ${JSON.stringify(wrong)}`);
            };
            // Each heading is the top of its column's box, or stands above the lanes' boxes.
            const framesAre = async (where, laned) => {
              const boxes = await frame.evaluate(() =>
                [...document.querySelectorAll('.col-head')].map((h) => {
                  const c = document.querySelector(`.cell[data-column="${h.dataset.column}"]`);
                  const [a, b] = [h, c].map((e) => e.getBoundingClientRect());
                  const line = (e, side) => parseFloat(getComputedStyle(e)[`border${side}Width`]);
                  return { off: Math.max(Math.abs(a.left - b.left), Math.abs(a.right - b.right)), gap: b.top - a.bottom, lines: [line(h, 'Left'), line(h, 'Top'), line(c, 'Left'), line(c, 'Bottom')] };
                }),
              );
              assert(boxes.every((b) => b.off <= 1 && b.lines.every((l) => l > 0) && (laned ? b.gap > 30 : Math.abs(b.gap) <= 1)), `${where}, the columns are ${JSON.stringify(boxes)}`);
            };
            await cardsAre('in one lane');
            await framesAre('in one lane', false);

            // Renamed on disk, and then gone from it.
            await write((svc) => svc.updateItem('SA-1', { summary: 'Synthetic renamed plan' }));
            await becomes('the new name', () => parentOf('SA-2'), 'Parent: SA-1Synthetic renamed plan', 15_000);
            writeFileSync(path.join(dir, 'items', 'SA-6.md'), '---\nkey: [\n---\n');
            await becomes("a parent whose file can't be read", () => parentOf('SA-7'), "Parent: SA-6its file can't be read", 15_000);
            rmSync(path.join(dir, 'items', 'SA-6.md'));
            await becomes('a parent the vault no longer has', () => parentOf('SA-7'), 'Parent: SA-6not in the vault', 15_000);
            // A filter hides the parent's card, not its name.
            await typeFilter(frame, 'SA-2');
            await becomes('the one card', () => frame.$$eval('.card', (els) => els.map((e) => e.dataset.key)), ['SA-2']);
            assert((await parentOf('SA-2')) === 'Parent: SA-1Synthetic renamed plan' && (await frame.$$('.none')).length === 3, 'with a filter, the parent is gone, or an empty column does not say so');
            await typeFilter(frame, '');
            await waitFor('every card back', async () => (await frame.$$('.card')).length === 8, 5_000);

            await frame.click('#lanes');
            await waitFor('the lanes', async () => (await frame.$$('.lane')).length === 2, 5_000);
            await cardsAre('in lanes');
            await framesAre('in lanes', true);
            await frame.click('#lanes');

            // High contrast has lines where the other themes have shades, and a column that takes no drop a dotted one.
            await inHighContrast(ctx, frame, async () => {
              const lines = await frame.evaluate(() =>
                Object.fromEntries(['.col-head', '.cell', '.card', '.card .pill'].map((sel) => [sel, getComputedStyle(document.querySelector(sel)).borderRightColor])),
              );
              for (const [what, color] of Object.entries(lines)) assert(!isClear(color), `in high contrast, ${what} has no line: ${JSON.stringify(lines)}`);
              await pickUp(ctx, frame, 'SA-2');
              await moveOver(ctx, frame, 'in_progress', 60);
              const drag = await frame.evaluate(() => {
                const of = (sel) => {
                  const s = getComputedStyle(document.querySelector(sel));
                  return [s.outlineStyle, parseFloat(s.outlineWidth), s.borderRightColor];
                };
                return { refused: of('.cell.no-drop'), refusedHead: of('.col-head.no-drop'), here: of('.cell.drop-here'), copy: of('.drag-copy') };
              });
              await ctx.page.keyboard.press('Escape');
              await ctx.page.mouse.up();
              assert(
                [drag.refused, drag.refusedHead].every(([style, , border]) => style === 'dotted' && isClear(border)) && drag.here[0] === 'solid' && drag.here[1] > 2 && !isClear(drag.copy[2]),
                `in high contrast, a drag shows ${JSON.stringify(drag)}`,
              );
            });

            // Beside another editor the columns are at their narrowest, and the pills keep their words.
            await runCommand(ctx, 'View: New Editor Group to the Right');
            await waitFor('the columns to need scrolling', async () => (await cardPlace(frame)).maxLeft > 100, 10_000);
            await cardsAre('in a narrow tab');
            await framesAre('in a narrow tab', false);
          });
        } finally {
          await removeOtherVault(dir);
        }
      },
    },
    {
      // On a vault long enough to scroll, so a place kept is a real one.
      name: 'vault-cards-live-update',
      prompt: 'E2E vault cards live update',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write) => {
          const update = (key, change) => write((svc) => svc.updateItem(key, change));
          const inColumn = (key, status) => waitFor(`${key} in ${status}`, async () => (await cardKeys(frame, status)).includes(key), 15_000);

          // The card with the keyboard changes column: it keeps the keyboard, and nothing scrolls.
          await scrollCardsTo(frame, 60);
          await frame.evaluate((sel) => document.querySelector(sel).focus({ preventScroll: true }), at('SA-7'));
          await staysPut(ctx, frame, 'its card moved to In Progress', async () => {
            await update('SA-7', { status: 'in_progress' });
            await inColumn('SA-7', 'in_progress');
          });
          await update('SA-7', { status: 'todo' });
          await inColumn('SA-7', 'todo');

          // Scrolled away from it, a change on disk scrolls nothing back, a move of that very card included.
          await scrollCardsTo(frame, CARDS_AWAY);
          assert(!(await cardPlace(frame)).shown, 'SA-7 is still on screen');
          await staysPut(ctx, frame, 'a change elsewhere', () => changeOnDisk(frame, write));
          await staysPut(ctx, frame, 'its card moved while out of view', async () => {
            await update('SA-7', { status: 'blocked' });
            await inColumn('SA-7', 'blocked');
          });
          // Into a collapsed column, its card goes: the keyboard is still among the cards.
          await update('SA-9', { status: 'in_progress' });
          await inColumn('SA-9', 'in_progress');
          await frame.evaluate((sel) => document.querySelector(sel).focus({ preventScroll: true }), at('SA-9'));
          const { top } = await cardPlace(frame);
          await update('SA-9', { status: 'done' });
          await waitFor('SA-9 to be counted in Done', async () => (await frame.$eval(`${heading('done')} .n`, (e) => e.textContent)) === '1', 15_000);
          const after = await cardPlace(frame);
          assert(/^(SA|TWO)-\d+$/.test(after.on) && Math.abs(after.top - top) <= 1, `with its card gone the keyboard is at ${JSON.stringify(after)}`);

          // A control with the keyboard keeps it.
          for (const [sel, on] of [['[data-project="TWO"]', 'TWO'], ['[data-layout="cards"]', 'cards'], ['#lanes', 'lanes'], [heading('blocked'), 'blocked']]) {
            await frame.focus(sel);
            assert((await cardPlace(frame)).on === on, `${sel} did not take the keyboard`);
            await staysPut(ctx, frame, `the keyboard on ${sel}`, () => changeOnDisk(frame, write));
          }

          // What the user does brings their card back: a filter, a lane per project, a project chip, another layout.
          const back = async (what, act) => {
            await frame.focus(at('SA-3'));
            await scrollCardsTo(frame, CARDS_AWAY);
            assert(!(await cardPlace(frame)).shown, `SA-3 is still on screen before ${what}`);
            await act();
            await waitFor(`${what} to bring SA-3 back`, () =>
              frame.$eval(at('SA-3'), (e) => {
                const list = document.querySelector('main#list').getBoundingClientRect();
                const r = e.getBoundingClientRect();
                return r.top >= list.top + document.querySelector('.head').offsetHeight - 1 && r.bottom <= list.bottom + 1;
              }), 5_000);
          };
          await back('a filter', () => typeFilter(frame, 'synthetic'));
          await back('a lane per project', () => frame.click('#lanes'));
          await back('one lane', () => frame.click('#lanes'));
          await back('a project chip', () => frame.click('[data-project="SA"]'));
          await back('the list and the cards again', async () => {
            await showAs(frame, 'list');
            assert(await frame.$eval('.item[data-key="SA-3"]', (e) => e.getBoundingClientRect().top < innerHeight && e.tabIndex === 0), "the list is not at SA-3's row");
            await showAs(frame, 'cards');
          });
        });
      },
    },
    {
      name: 'vault-cards-hidden-and-back',
      prompt: 'E2E vault cards hidden and back',
      async run(ctx) {
        await withLongCards(ctx, async (frame) => {
          await frame.click('#lanes');
          await frame.click(heading('done'));
          await typeFilter(frame, 'synthetic');
          await frame.focus(at('SA-3'));
          await scrollCardsTo(frame, CARDS_AWAY);
          assert(!(await cardPlace(frame)).shown, 'SA-3 is still on screen');
          // The page saves its place on the scroll event.
          await new Promise((r) => setTimeout(r, 300));
          await openItemFromPalette(ctx, 'SA-5');
          await itemPanel(ctx, 'SA-5');
          await waitFor("the tab's page to go", () => frame.isDetached(), 10_000);
          await tabs(ctx, 'Agent Vault').first().click();
          const again = await vaultTab(ctx, at('SA-3'), 'its cards');
          await waitForKeyboard(ctx, () => again, 'the tab to get the keyboard back', Date.now());
          await waitFor('the keyboard back on SA-3', async () => (await cardPlace(again)).on === 'SA-3', 10_000);
          await waitFor('the update to end', async () => !/Updating/.test(await again.$eval('#summary', (e) => e.textContent)), 15_000);
          const after = await cardPlace(again);
          assert(Math.abs(after.top - CARDS_AWAY) <= 1, `the cards came back at ${JSON.stringify(after)}, not scrolled to ${CARDS_AWAY}`);
          assert((await again.inputValue('#q')) === 'synthetic' && (await again.getAttribute('#lanes', 'aria-pressed')) === 'true', 'the filter or the lanes did not come back');
          assert((await again.getAttribute(heading('done'), 'aria-expanded')) === 'true', 'Done came back collapsed');
        });
      },
    },
    {
      name: 'vault-cards-narrow',
      prompt: 'E2E vault cards narrow',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write) => {
          await write((svc) => svc.updateItem('SA-8', { status: 'blocked' }));
          await waitFor('SA-8 in Blocked', async () => (await cardKeys(frame, 'blocked')).includes('SA-8'), 15_000);
          await runCommand(ctx, 'View: New Editor Group to the Right');
          await waitFor('the columns to need scrolling', async () => (await cardPlace(frame)).maxLeft > 300, 10_000).catch(async () => {
            throw new Error(`the cards are at ${JSON.stringify(await cardPlace(frame))}`);
          });
          const widths = await frame.$$eval('.col-head', (els) => els.map((e) => [e.getAttribute('aria-expanded'), Math.round(e.getBoundingClientRect().width)]));
          assert(widths.every(([open, w]) => w >= (open === 'true' ? 220 : 132)), `the columns are ${JSON.stringify(widths)} wide`);
          const cutHeads = await frame.$$eval('.col-head .label', (els) => els.filter((e) => e.scrollWidth > e.clientWidth).map((e) => e.textContent));
          assert(!cutHeads.length, `these headings are cut off: ${cutHeads}`);

          // The arrow keys bring the next column in; the cards stay under their headings.
          await frame.focus(at('SA-1'));
          await scrollCardsTo(frame, 0);
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard before the arrows', Date.now());
          await pressTo(ctx, frame, 'ArrowRight', 'in_progress');
          await pressTo(ctx, frame, 'ArrowRight', 'in_review');
          await pressTo(ctx, frame, 'ArrowRight', 'blocked');
          await pressTo(ctx, frame, 'ArrowDown', 'SA-8');
          const lined = await frame.evaluate(([card, head]) => Math.abs(document.querySelector(card).closest('.cell').getBoundingClientRect().left - document.querySelector(head).getBoundingClientRect().left), [at('SA-8'), heading('blocked')]);
          assert(lined <= 1, `the cards are ${lined}px off their heading`);

          // A change on disk scrolls sideways no more than it does down, with the card in view or not.
          await staysPut(ctx, frame, 'a change with SA-8 in view', () => changeOnDisk(frame, write));
          await scrollCardsTo(frame, 100, 40);
          await staysPut(ctx, frame, 'a change with SA-8 off to the side', () => changeOnDisk(frame, write));

          // Opening a column off to the side brings it in.
          await frame.focus(heading('disregard'));
          await scrollCardsTo(frame, 0, 0);
          assert(!(await cardPlace(frame)).shown, 'Disregard is still on screen');
          await ctx.page.keyboard.press('Enter');
          await waitFor('Disregard to open, on screen', async () => (await frame.getAttribute(heading('disregard'), 'aria-expanded')) === 'true' && (await cardPlace(frame)).shown, 5_000).catch(async () => {
            throw new Error(`Disregard is at ${JSON.stringify(await cardPlace(frame))}`);
          });
        });
      },
    },
  ];
}

/** The item as it is on disk now, read by the runner's own VaultService. */
const onDisk = (ctx, key) => withOutsideWriter(ctx.s, async (svc) => svc.read((v) => v.getItem(key)));

/** A header chip's text ('status', 'prio', 'assignee'). */
const chipText = (frame, cls) => frame.$eval(`.chip.${cls}`, (el) => el.textContent.trim()).catch(() => '');

// ---------- changing an item from its row or card (SA-498) ----------
// Each on a throwaway vault, or on a throwaway item of the seeded one, since a status cannot always be put back.

/** The labels of VS Code's menu, once it is open. */
async function openMenu(ctx) {
  const items = ctx.page.locator('.monaco-menu .action-item .action-label');
  await items.first().waitFor({ state: 'visible', timeout: 10_000 });
  return (await items.allTextContents()).map((t) => t.trim()).filter(Boolean);
}
const ROW_MENU = ['Open Item', 'Change Status…', 'Change Priority…', 'Assign…', 'Labels…'];

/** Picks `label` from the open menu, which must be a row's or a card's. */
async function pickFromMenu(ctx, label) {
  const labels = await openMenu(ctx);
  assert(same(labels, ROW_MENU), `the menu is ${JSON.stringify(labels)}`);
  const item = ctx.page.locator('.monaco-menu .action-item', { hasText: label }).first();
  await clickMenuItem(item, { what: `"${label}" in the row's menu` });
}

/** Right-clicks `el`, a row or card, and picks `label`. */
async function rightClick(ctx, frame, el, label) {
  await frame.click(el, { button: 'right' });
  await pickFromMenu(ctx, label);
}

/** Waits for `check()`, and says what VS Code shows if it never holds: a picker left open, a warning, where the focus is. */
async function afterEdit(ctx, frame, what, check, timeout = 20_000) {
  const since = Date.now();
  await waitFor(what, check, timeout).catch(async (err) => {
    const picker = ctx.page.locator('.quick-input-widget');
    const shows = {
      picker: (await picker.isVisible()) ? await picker.locator('.quick-input-title').first().innerText().catch(() => '?') : null,
      toasts: await toastText(ctx),
      tab: await frame.evaluate(() => ({ on: document.activeElement?.dataset?.key ?? document.activeElement?.id ?? document.activeElement?.tagName, hasFocus: document.hasFocus(), say: document.getElementById('say').textContent })).catch((e) => e.message),
      focus: await focusState(ctx, since),
    };
    throw new Error(`${err.message}; ${JSON.stringify(shows)}`);
  });
}

/** Waits for the tab to have the keyboard back after a picker, on `want`: a key, a group's toggle or an id. */
async function keyboardOn(ctx, frame, want, what) {
  await waitForKeyboard(ctx, () => frame, `the tab to have the keyboard back ${what}`, Date.now(), 10_000);
  const on = () => frame.evaluate(() => {
    const el = document.activeElement;
    const own = el?.closest?.('.item, .card, .group-header, .col-head');
    return own?.dataset.key ?? own?.dataset.toggle ?? (el?.id || el?.dataset?.project || el?.tagName);
  });
  await becomes(`the keyboard ${what}`, on, want);
}

const itemOf = (write, key) => write((svc) => svc.read((v) => v.getItem(key)));
const said = (frame) => frame.$eval('#say', (e) => e.textContent);

function vaultEditScenarios() {
  return [
    {
      name: 'vault-tab-row-menu',
      prompt: 'E2E vault tab row menu',
      async run(ctx) {
        await withLongVault(ctx, async (write) => {
          await runCommand(ctx, TAB_COMMAND);
          const row = '.item[data-key="SA-12"]';
          const frame = await vaultTab(ctx, row);
          // A right-click takes the keyboard to its row; Escape closes the menu and gives it back.
          await frame.click(row, { button: 'right' });
          assert(same(await openMenu(ctx), ROW_MENU), `the menu is ${JSON.stringify(await openMenu(ctx))}`);
          await ctx.page.keyboard.press('Escape');
          await ctx.page.locator('.monaco-menu').first().waitFor({ state: 'hidden', timeout: 10_000 });
          await keyboardOn(ctx, frame, 'SA-12', 'after Escape');

          // By keyboard: the status's legal moves only, and the row moves group with the keyboard on it.
          await ctx.page.keyboard.press('Shift+F10');
          await pickFromMenu(ctx, 'Change Status…');
          const moves = await pickerRows(ctx, 'Move SA-12 from To do');
          assert(same(moves, ['In progress', 'Blocked', 'Done', 'Disregarded']), `the moves are ${JSON.stringify(moves)}`);
          await pickRow(ctx, 'In progress');
          await afterEdit(ctx, frame, 'SA-12 in In Progress', async () => (await tabKeys(frame, 'in_progress')).includes('SA-12'));
          await keyboardOn(ctx, frame, 'SA-12', 'on the row that moved');
          assert((await itemOf(write, 'SA-12')).status === 'in_progress', 'the vault does not have the new status');
          assert((await said(frame)) === 'SA-12 is now In Progress', `a screen reader hears "${await said(frame)}"`);

          // Back, further down the list: the row stays at the same height on screen.
          const before = await tabFocus(frame);
          await rightClick(ctx, frame, row, 'Change Status…');
          await pickerRows(ctx, 'Move SA-12 from In progress');
          await pickRow(ctx, 'To do');
          await afterEdit(ctx, frame, 'SA-12 in To Do', async () => (await tabKeys(frame, 'todo')).includes('SA-12'));
          await keyboardOn(ctx, frame, 'SA-12', 'on the row that moved back');
          const after = await tabFocus(frame);
          assert(Math.abs(after.top - before.top) <= 1, `the row was at ${JSON.stringify(before)} and is at ${JSON.stringify(after)}`);

          await rightClick(ctx, frame, row, 'Open Item');
          await itemPanel(ctx, 'SA-12');
        });
      },
    },
    {
      name: 'vault-cards-menu',
      prompt: 'E2E vault cards menu',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write) => {
          await frame.focus(at('SA-4'));
          await ctx.page.keyboard.press('ContextMenu');
          await pickFromMenu(ctx, 'Change Priority…');
          await pickerRows(ctx, 'Priority of SA-4');
          await pickRow(ctx, 'High');
          await afterEdit(ctx, frame, 'the card to say High', () => frame.$(`${at('SA-4')} .p-high`));
          await keyboardOn(ctx, frame, 'SA-4', 'on the card with the new priority');
          assert((await itemOf(write, 'SA-4')).priority === 'high', 'the vault does not have the new priority');

          const move = async (key, from, to) => {
            await rightClick(ctx, frame, at(key), 'Change Status…');
            await pickerRows(ctx, `Move ${key} from ${from}`);
            await pickRow(ctx, to);
          };
          // Another open column: the card keeps the keyboard, whole on screen.
          await move('SA-4', 'To do', 'In progress');
          await afterEdit(ctx, frame, 'SA-4 in In Progress', async () => (await cardKeys(frame, 'in_progress')).includes('SA-4'));
          await keyboardOn(ctx, frame, 'SA-4', 'on the card that moved');
          assert((await cardPlace(frame)).shown, `the card that moved is not whole on screen: ${JSON.stringify(await cardPlace(frame))}`);

          // Done is collapsed. The last card of its column leaves the keyboard on the column's heading.
          await move('SA-4', 'In progress', 'Done');
          await afterEdit(ctx, frame, 'SA-4 to be counted in Done', async () => (await frame.$eval(`${heading('done')} .n`, (e) => e.textContent)) === '1');
          await keyboardOn(ctx, frame, 'column:in_progress', 'on the heading of the column left empty');
          // Any other leaves it on the card after it, and nothing scrolls.
          await scrollCardsTo(frame, 60);
          await frame.click(at('SA-7'), { button: 'right' });
          const { top } = await cardPlace(frame);
          await pickFromMenu(ctx, 'Change Status…');
          await pickerRows(ctx, 'Move SA-7 from To do');
          await pickRow(ctx, 'Done');
          await afterEdit(ctx, frame, 'SA-7 to be counted in Done', async () => (await frame.$eval(`${heading('done')} .n`, (e) => e.textContent)) === '2');
          await keyboardOn(ctx, frame, 'SA-8', 'on the card after the one that went');
          assert(Math.abs((await cardPlace(frame)).top - top) <= 1, `the cards were scrolled to ${top} and are at ${JSON.stringify(await cardPlace(frame))}`);
        });
      },
    },
    {
      name: 'vault-tab-edit-refused',
      prompt: 'E2E vault tab edit refused',
      async run(ctx) {
        const write = (change) => withOutsideWriter(ctx.s, change);
        const other = await makeOtherVault(ctx);
        let key;
        try {
          await withTab(ctx, async (frame) => {
            key = await write(async (svc) => (await svc.createItem({ project: 'DEMO', summary: 'E2E vault refused edit', status: 'in_progress' })).key);
            const row = `.item[data-key="${key}"]`;
            await waitFor(`${key} in the tab`, () => frame.$(row), 15_000);

            // Another writer moves it while the picker is open: nothing is written, and the picker asks again.
            await rightClick(ctx, frame, row, 'Change Status…');
            let moves = await pickerRows(ctx, `Move ${key} from In progress`);
            assert(!moves.includes('In progress'), `the moves are ${JSON.stringify(moves)}`);
            await write((svc) => svc.transition(key, 'blocked'));
            await pickRow(ctx, 'Done');
            moves = await pickerRows(ctx, `Move ${key} from Blocked`).catch(async (err) => {
              throw new Error(`${err.message}; the toasts say: ${await toastText(ctx)}`);
            });
            assert(same(moves, ['To do', 'In progress', 'Disregarded']), `the moves from Blocked are ${JSON.stringify(moves)}`);
            await ctx.page.keyboard.press('Escape');
            await keyboardOn(ctx, frame, key, 'after the picker was given up');
            assert((await itemOf(write, key)).status === 'blocked', 'a move was written after the item moved');

            // The folder changes while a picker is open. The other vault has a DEMO-1 too.
            const seeded = demoOne(vaultDir(ctx.s));
            const others = demoOne(other);
            await frame.click('[data-toggle="done"]');
            await rightClick(ctx, frame, '.item[data-key="DEMO-1"]', 'Change Priority…');
            await pickerRows(ctx, 'Priority of DEMO-1');
            await withSetting(ctx, FOLDER, other, async () => {
              await waitFor("the other vault's rows", async () => (await frame.$eval('.item[data-key="DEMO-1"]', (e) => e.textContent).catch(() => '')).includes(OTHER_SUMMARY), 20_000);
              await pickRow(ctx, 'High');
              await afterEdit(ctx, frame, 'the refusal', async () => /Could not change the priority of DEMO-1: The agent vault folder changed/.test(await toastText(ctx)));
              assert(demoOne(vaultDir(ctx.s)) === seeded && demoOne(other) === others, 'a vault was written');
            });
          });
        } finally {
          if (key) await write((svc) => svc.deleteItem(key, false)).catch(() => undefined);
          await removeOtherVault(other);
        }
      },
    },
    {
      name: 'vault-tab-edit-leaves-filter',
      prompt: 'E2E vault tab edit leaves filter',
      async run(ctx) {
        await withLongVault(ctx, async (write) => {
          await write(async (svc) => {
            await svc.updateItem('SA-3', { assignee: 'e2e-holder' });
            await svc.updateItem('SA-6', { assignee: 'e2e-holder', labels: ['e2e-kept'] });
          });
          await runCommand(ctx, TAB_COMMAND);
          const frame = await vaultTab(ctx, '.item[data-key="SA-6"]');
          await typeFilter(frame, 'e2e-holder');
          await becomes('the two rows held', () => tabKeys(frame), ['SA-3', 'SA-6']);

          // Taking the assignee off asks first. The row then leaves the filter, and the one after it has the keyboard.
          await rightClick(ctx, frame, '.item[data-key="SA-3"]', 'Assign…');
          await pickerRows(ctx, 'Assignee of SA-3');
          await pickRow(ctx, 'Unassigned');
          const ask = await modal(ctx, 'e2e-holder holds SA-3');
          await ask.locator('.monaco-button', { hasText: /^Unassign$/ }).click();
          await afterEdit(ctx, frame, 'SA-3 to leave the filter', async () => same(await tabKeys(frame), ['SA-6']));
          await keyboardOn(ctx, frame, 'SA-6', 'on the row after the one that left');
          assert((await itemOf(write, 'SA-3')).assignee === undefined, 'SA-3 is still assigned');

          // The last match leaves: the keyboard goes to the filter box.
          await typeFilter(frame, 'e2e-kept');
          await becomes('the one labelled row', () => tabKeys(frame), ['SA-6']);
          await rightClick(ctx, frame, '.item[data-key="SA-6"]', 'Labels…');
          await pickerRows(ctx, 'Labels of SA-6');
          await pickRow(ctx, 'e2e-kept');
          await ctx.page.locator('.quick-input-widget .quick-input-box input').first().press('Enter');
          await afterEdit(ctx, frame, 'nothing to match', async () => /Nothing matches/.test(await frame.$eval(TAB, (el) => el.textContent)));
          await keyboardOn(ctx, frame, 'q', 'in the filter box');
          assert(!(await itemOf(write, 'SA-6')).labels.length, 'SA-6 still has its label');
          await ctx.page.keyboard.press('Escape');
          await waitFor('every row back', async () => (await tabKeys(frame, 'todo')).includes('SA-6'), 5_000);
        });
      },
    },
    {
      // SA-509.
      name: 'vault-tab-nothing-matches-keyboard',
      prompt: 'E2E vault tab nothing matches keyboard',
      async run(ctx) {
        await withLongVault(ctx, async (write) => {
          const word = 'zebra';
          const rename = (key, summary) => write((svc) => svc.updateItem(key, { summary }));
          await runCommand(ctx, TAB_COMMAND);
          const frame = await vaultTab(ctx, '.item[data-key="SA-7"]');
          const keys = () => frame.$$eval(':is(.item, .card)[data-key]', (els) => els.map((e) => e.dataset.key));
          const empty = () => waitFor('Nothing matches', async () => /Nothing matches/.test(await frame.$eval(TAB, (el) => el.textContent)), 15_000);
          for (const [layout, changed, deleted, held] of [['list', 'SA-7', 'SA-8', 'SA-9'], ['cards', 'SA-17', 'SA-18', 'SA-19']]) {
            await showAs(frame, layout);
            const only = async (key) => {
              await rename(key, `Synthetic ${word}`);
              await becomes(`only ${key} in the ${layout}`, keys, [key], 15_000);
            };
            await typeFilter(frame, word);
            await only(changed);
            await frame.focus(`:is(.item, .card)[data-key="${changed}"]`);
            await rename(changed, 'Synthetic no more');
            await empty();
            await keyboardOn(ctx, frame, 'q', `in the filter box, with the only match changed in the ${layout}`);
            // A match comes back: the keyboard stays where it can be used.
            await only(deleted);
            await keyboardOn(ctx, frame, 'q', `still in the filter box in the ${layout}`);
            await frame.focus(`:is(.item, .card)[data-key="${deleted}"]`);
            await write((svc) => svc.deleteItem(deleted, false));
            await empty();
            await keyboardOn(ctx, frame, 'q', `in the filter box, with the only match deleted in the ${layout}`);
            // Elsewhere in the tab, it stays there.
            await only(held);
            await frame.focus('[data-project="TWO"]');
            await rename(held, 'Synthetic no more');
            await empty();
            await keyboardOn(ctx, frame, 'TWO', `on the project chip in the ${layout}`);
            // On the message's button, it stays through a change on disk that leaves the message as it was (SA-510).
            const total = async () => Number(/of (\d+) items/.exec(await frame.$eval('#summary', (e) => e.textContent))?.[1]);
            const were = await total();
            await frame.focus('.empty [data-action="clearFilters"]');
            await waitForKeyboard(ctx, () => frame, `the tab to have the keyboard on the message's button in the ${layout}`, Date.now());
            await write((svc) => svc.createItem({ project: 'SA', summary: 'Synthetic bystander' }));
            await waitFor('the new item to be counted', async () => (await total()) === were + 1, 15_000);
            const on = await frame.evaluate(() => document.activeElement?.dataset?.action || document.activeElement?.id || document.activeElement?.tagName);
            assert(on === 'clearFilters', `with the message unchanged in the ${layout} the keyboard went from its button to ${on}; ${JSON.stringify(await focusState(ctx, Date.now()))}`);
            await typeFilter(frame, '');
          }
        });
      },
    },
  ];
}

// ---------- changing an item from its row in the Agent Vault view (SA-513) ----------

const viewRow = (group, key) => `.group[data-group="${group}"] .row[data-key="${key}"]`;
export const textEditor = (ctx) => ctx.page.locator('.part.editor .monaco-editor .view-lines').first();
/** Clicks in the text editor, below where a picker opens over it. */
export const clickEditor = (ctx) => textEditor(ctx).click({ position: { x: 5, y: 400 }, force: true });

/**
 * Runs `fn(frame, write, dir)` with the view on the long vault, tall enough for its menus, beside an open text editor.
 * Without one, the keyboard has nowhere to go when VS Code gives it to the editor area, and the fault could not show.
 */
function withEditableView(ctx, fn) {
  return withLongVault(ctx, async (write, dir) => {
    await runCommand(ctx, 'File: New Untitled Text File');
    await textEditor(ctx).waitFor({ state: 'visible', timeout: 10_000 });
    const frame = await vaultView(ctx);
    await waitFor("the long vault's rows", () => frame.$(viewRow('ready', 'SA-12')).catch(() => null), 20_000);
    const done = '[data-toggle="done"]';
    if ((await frame.getAttribute(done, 'aria-expanded')) === 'true') await frame.click(done);
    await withTallVaultView(ctx, frame, () => fn(frame, write, dir));
  });
}

/** Waits for the view to have the keyboard, on `want`: 'group/key' for a row, the group for its heading, or an id. */
async function viewKeyboardOn(ctx, frame, want, what) {
  await waitForKeyboard(ctx, () => frame, `the view to have the keyboard back ${what}`, Date.now(), 10_000);
  const on = () => frame.evaluate(() => {
    const el = document.activeElement;
    return el?.dataset.key ? `${el.closest('.group').dataset.group}/${el.dataset.key}` : (el?.dataset.toggle ?? (el?.id || el?.tagName));
  });
  await becomes(`the keyboard ${what}`, on, want);
}

/**
 * The time a person takes to act on a row's menu or picker that just opened. When it closes within about 270 ms, VS Code
 * now and then leaves the keyboard on the webview's outer frame (2 of 102 tries; none of 102 at 400 ms or more): SA-538.
 */
export const asAPersonWould = () => new Promise((r) => setTimeout(r, 500));

/** Escape in a row's picker, no sooner after it opened than a person would press it. */
async function escapePicker(ctx) {
  await asAPersonWould();
  await ctx.page.keyboard.press('Escape');
}

/** Opens the menu with Shift+F10 on the row that has the keyboard, and picks `label`. */
async function menuByKey(ctx, label) {
  await ctx.page.keyboard.press('Shift+F10');
  await pickFromMenu(ctx, label);
}

/** The keyboard is in the text editor, and still is a while later. */
export async function staysInEditor(ctx, frame, what) {
  await waitFor(`the editor to have the keyboard ${what}`, () => editorHasFocus(ctx), 5_000);
  await new Promise((r) => setTimeout(r, 1_200));
  assert((await editorHasFocus(ctx)) && !(await frame.evaluate(() => document.hasFocus())), `the view took the keyboard from the editor ${what}: ${JSON.stringify(await focusState(ctx, Date.now()))}`);
}

function vaultRowEditScenarios() {
  return [
    {
      name: 'vault-row-menu',
      prompt: 'E2E vault row menu',
      async run(ctx) {
        await withEditableView(ctx, async (frame, write) => {
          const row = viewRow('ready', 'SA-12');
          await frame.click(row, { button: 'right' });
          const labels = await openMenu(ctx);
          assert(same(labels, ROW_MENU), `the menu is ${JSON.stringify(labels)}`);
          await ctx.page.keyboard.press('Escape');
          await ctx.page.locator('.monaco-menu').first().waitFor({ state: 'hidden', timeout: 10_000 });
          // Where the keyboard is now is not checked: VS Code sometimes leaves it on the webview's outer frame when Escape
          // closes a menu opened with the mouse, in the Sessions view too, and tells the extension nothing.
          await frame.click('#q');
          await frame.focus(row);
          await menuByKey(ctx, 'Change Priority…');
          await pickerRows(ctx, 'Priority of SA-12');
          await escapePicker(ctx);
          await viewKeyboardOn(ctx, frame, 'ready/SA-12', 'after Escape in the picker');
          assert((await itemOf(write, 'SA-12')).priority === 'medium', 'a priority was written after Escape');

          // On the row's Start a Worker button: the same menu, and the keyboard goes to the row.
          await rightClick(ctx, frame, '.group[data-group="ready"] [data-start="SA-12"]', 'Change Priority…');
          await pickerRows(ctx, 'Priority of SA-12');
          await pickRow(ctx, 'High');
          await afterEdit(ctx, frame, 'both rows of SA-12 to say High', async () => (await frame.$(`${row} .p-high`)) && (await frame.$(`${viewRow('todo', 'SA-12')} .p-high`)));
          await viewKeyboardOn(ctx, frame, 'ready/SA-12', 'on the row in Ready with the new priority');
          assert((await itemOf(write, 'SA-12')).priority === 'high', 'the vault does not have the new priority');
          assert((await said(frame)) === 'SA-12 now has high priority', `a screen reader hears "${await said(frame)}"`);

          // Started, it leaves Ready: the keyboard goes with it. Back to do, it is in Ready too, and the keyboard is not.
          await menuByKey(ctx, 'Change Status…');
          const moves = await pickerRows(ctx, 'Move SA-12 from To do');
          assert(same(moves, ['In progress', 'Blocked', 'Done', 'Disregarded']), `the moves are ${JSON.stringify(moves)}`);
          await pickRow(ctx, 'In progress');
          await afterEdit(ctx, frame, 'SA-12 in In Progress', async () => (await groupKeys(frame, 'in_progress')).includes('SA-12'));
          await viewKeyboardOn(ctx, frame, 'in_progress/SA-12', 'on the row that moved');
          assert(!(await groupKeys(frame, 'ready')).includes('SA-12'), 'SA-12 is still in Ready');
          await rightClick(ctx, frame, viewRow('in_progress', 'SA-12'), 'Change Status…');
          await pickerRows(ctx, 'Move SA-12 from In progress');
          await pickRow(ctx, 'To do');
          await afterEdit(ctx, frame, 'SA-12 in To Do and Ready', async () => (await groupKeys(frame, 'todo')).includes('SA-12') && (await groupKeys(frame, 'ready')).includes('SA-12'));
          await viewKeyboardOn(ctx, frame, 'todo/SA-12', 'on the row that moved back');

          await menuByKey(ctx, 'Open Item');
          await itemPanel(ctx, 'SA-12');
        });
      },
    },
    {
      name: 'vault-row-edit-keyboard',
      prompt: 'E2E vault row edit keyboard',
      async run(ctx) {
        await withEditableView(ctx, async (frame, write, dir) => {
          await write((svc) => svc.updateItem('SA-3', { assignee: 'e2e-holder' }));
          const row = viewRow('todo', 'SA-3');
          await waitFor('SA-3 to be held', () => frame.$(`${row} .assignee`), 15_000);
          const assignee = async () => (await itemOf(write, 'SA-3')).assignee;

          // A question after the picker, given up.
          await rightClick(ctx, frame, row, 'Assign…');
          await pickerRows(ctx, 'Assignee of SA-3');
          await pickRow(ctx, 'Unassigned');
          await modal(ctx, 'e2e-holder holds SA-3');
          await ctx.page.keyboard.press('Escape');
          await viewKeyboardOn(ctx, frame, 'todo/SA-3', 'after the question was given up');
          assert((await assignee()) === 'e2e-holder', 'SA-3 was reassigned after Escape');

          // The box, given up, then filled in, with its question answered.
          await menuByKey(ctx, 'Assign…');
          await pickerRows(ctx, 'Assignee of SA-3');
          await pickRow(ctx, 'Someone else…');
          await inputBox(ctx, 'Assignee of SA-3');
          await escapePicker(ctx);
          await viewKeyboardOn(ctx, frame, 'todo/SA-3', 'after the box was given up');
          await menuByKey(ctx, 'Assign…');
          await pickerRows(ctx, 'Assignee of SA-3');
          await pickRow(ctx, 'Someone else…');
          const box = await inputBox(ctx, 'Assignee of SA-3');
          await box.fill('e2e-second');
          await box.press('Enter');
          const ask = await modal(ctx, 'Reassign it to e2e-second');
          await ask.locator('.monaco-button', { hasText: /^Reassign$/ }).click();
          await afterEdit(ctx, frame, 'the new assignee', async () => /e2e-second/.test(await frame.$eval(`${row} .assignee`, (e) => e.textContent)));
          await viewKeyboardOn(ctx, frame, 'todo/SA-3', 'after the question was answered');
          assert((await assignee()) === 'e2e-second', `SA-3 is assigned to ${await assignee()}`);

          // The user goes elsewhere: the keyboard stays there. A click in the editor closes the picker.
          await rightClick(ctx, frame, row, 'Change Priority…');
          await pickerRows(ctx, 'Priority of SA-3');
          await clickEditor(ctx);
          await waitFor('a click in the editor to close the picker', async () => !(await quickInput(ctx).isVisible()), 5_000);
          await staysInEditor(ctx, frame, 'after a click in it closed the picker');

          // A click in it while another program holds the vault's write lock, so the write is still running.
          const lock = path.join(dir, '.write-lock');
          mkdirSync(lock);
          try {
            await rightClick(ctx, frame, row, 'Change Priority…');
            await pickerRows(ctx, 'Priority of SA-3');
            await pickRow(ctx, 'High');
            await viewKeyboardOn(ctx, frame, 'todo/SA-3', 'while the change is being saved');
            assert(!(await frame.$(`${row} .p-high`)), 'the row shows High before it is saved');
            await clickEditor(ctx);
          } finally {
            rmSync(lock, { recursive: true, force: true });
          }
          await afterEdit(ctx, frame, 'SA-3 to say High', () => frame.$(`${row} .p-high`));
          await staysInEditor(ctx, frame, 'after a slow save');

          // A late question: the item is read again, which waits for another item's change to be saved, and `meanwhile` runs.
          const file = await write((svc) => svc.read((v) => v.itemPath('SA-3')));
          const lateQuestion = async (saving, theirs, meanwhile) => {
            mkdirSync(lock);
            try {
              await rightClick(ctx, frame, viewRow('todo', 'SA-4'), 'Change Priority…');
              await pickerRows(ctx, 'Priority of SA-4');
              await asAPersonWould();
              await pickRow(ctx, saving);
              await viewKeyboardOn(ctx, frame, 'todo/SA-4', 'while SA-4 is being saved');
              await rightClick(ctx, frame, row, 'Change Priority…');
              await pickerRows(ctx, 'Priority of SA-3');
              writeFileSync(file, readFileSync(file, 'utf8').replace(/^priority: \w+$/m, `priority: ${theirs}`));
              await asAPersonWould();
              await pickRow(ctx, 'Highest');
              await viewKeyboardOn(ctx, frame, 'todo/SA-3', 'while SA-3 is read again');
              await meanwhile();
            } finally {
              rmSync(lock, { recursive: true, force: true });
            }
            await modal(ctx, `SA-3's priority changed to ${theirs[0].toUpperCase()}${theirs.slice(1)}`);
            await asAPersonWould();
            await ctx.page.keyboard.press('Escape');
          };
          await lateQuestion('High', 'low', async () => {
            await clickEditor(ctx);
            await waitFor('the editor to have the keyboard before the question', () => editorHasFocus(ctx), 5_000);
          });
          await staysInEditor(ctx, frame, 'after a late question');
          assert((await itemOf(write, 'SA-3')).priority === 'low', 'a priority was written after Escape in the question');

          // Still in the view, with another row's menu open, which the question closes.
          await lateQuestion('Low', 'high', async () => {
            await frame.click(viewRow('todo', 'SA-6'), { button: 'right' });
            await openMenu(ctx);
            await asAPersonWould();
          });
          await viewKeyboardOn(ctx, frame, 'todo/SA-6', "after a late question closed another row's menu");

          // And with the Command Palette open, from the row.
          const palette = async () => (await quickInput(ctx).isVisible()) && (await quickInput(ctx).locator('.quick-input-box input').first().inputValue()).startsWith('>');
          await lateQuestion('High', 'low', async () => {
            await ctx.page.keyboard.press('F1');
            await waitFor('the Command Palette from the view', palette, 5_000);
            await asAPersonWould();
          });
          await viewKeyboardOn(ctx, frame, 'todo/SA-3', 'after a late question closed the Command Palette');

          // The Command Palette over the picker stays open.
          await rightClick(ctx, frame, row, 'Change Priority…');
          await pickerRows(ctx, 'Priority of SA-3');
          await ctx.page.keyboard.press('F1');
          await waitFor('the Command Palette', palette, 5_000);
          await new Promise((r) => setTimeout(r, 1_200));
          assert((await palette()) && !(await frame.evaluate(() => document.hasFocus())), 'the view took the keyboard from the Command Palette');
          await ctx.page.keyboard.press('Escape');
          await waitFor('Escape to close the Command Palette', async () => !(await quickInput(ctx).isVisible()), 5_000);
        });
      },
    },
    {
      name: 'vault-row-edit-leaves-list',
      prompt: 'E2E vault row edit leaves list',
      async run(ctx) {
        await withEditableView(ctx, async (frame, write) => {
          const inDone = (n) => async () => (await frame.$eval('[data-toggle="done"] .n', (e) => e.textContent)) === String(n);
          const start = async (key) => {
            await write((svc) => svc.transition(key, 'in_progress'));
            await waitFor(`${key} in In Progress`, async () => (await groupKeys(frame, 'in_progress')).includes(key), 15_000);
          };
          // Into the collapsed Done: the next row in Ready, or the heading when it was the only one.
          await rightClick(ctx, frame, viewRow('ready', 'SA-5'), 'Change Status…');
          await pickerRows(ctx, 'Move SA-5 from To do');
          await pickRow(ctx, 'Done');
          await afterEdit(ctx, frame, 'SA-5 to be counted in Done', inDone(1));
          await viewKeyboardOn(ctx, frame, 'ready/SA-6', 'on the row after the one that went');
          await start('SA-7');
          await rightClick(ctx, frame, viewRow('in_progress', 'SA-7'), 'Change Status…');
          await pickerRows(ctx, 'Move SA-7 from In progress');
          await pickRow(ctx, 'Done');
          await afterEdit(ctx, frame, 'SA-7 to be counted in Done', inDone(2));
          await viewKeyboardOn(ctx, frame, 'in_progress', 'on the heading of the group left empty');

          // Another writer moves the item while the picker is open: nothing is written, and the picker asks again.
          await start('SA-8');
          await rightClick(ctx, frame, viewRow('in_progress', 'SA-8'), 'Change Status…');
          await pickerRows(ctx, 'Move SA-8 from In progress');
          await write((svc) => svc.transition('SA-8', 'blocked'));
          await pickRow(ctx, 'Done');
          await pickerRows(ctx, 'Move SA-8 from Blocked');
          await escapePicker(ctx);
          await viewKeyboardOn(ctx, frame, 'blocked/SA-8', 'on the row where the other writer moved it');
          assert((await itemOf(write, 'SA-8')).status === 'blocked', 'a move was written after the item moved');

          // Out of the filter: the next row in Ready, then the filter box when nothing is left.
          await write(async (svc) => {
            for (const key of ['SA-9', 'SA-10']) await svc.updateItem(key, { labels: ['e2e-kept'] });
          });
          await typeFilter(frame, 'e2e-kept');
          await becomes('the two labelled rows in Ready', () => groupKeys(frame, 'ready'), ['SA-9', 'SA-10'], 15_000);
          const untick = async (key) => {
            await rightClick(ctx, frame, viewRow('ready', key), 'Labels…');
            await pickerRows(ctx, `Labels of ${key}`);
            await pickRow(ctx, 'e2e-kept');
            await ctx.page.locator('.quick-input-widget .quick-input-box input').first().press('Enter');
          };
          await untick('SA-9');
          await afterEdit(ctx, frame, 'SA-9 to leave the filter', async () => same(await groupKeys(frame, 'ready'), ['SA-10']));
          await viewKeyboardOn(ctx, frame, 'ready/SA-10', 'on the row after the one that left the filter');
          await untick('SA-10');
          await afterEdit(ctx, frame, 'nothing to match', async () => /Nothing matches/.test(await frame.$eval(PAGE, (el) => el.textContent)));
          await viewKeyboardOn(ctx, frame, 'q', 'in the filter box');
          await ctx.page.keyboard.press('Escape');
          await waitFor('every row back', async () => (await groupKeys(frame, 'ready')).includes('SA-10'), 5_000);
        });
      },
    },
  ];
}

// ---------- dragging a card to another column (SA-518) ----------
// On the long vault, with Playwright's mouse, which makes the page's own pointer events.

/** The columns as a drag shows them, as statuses: those that take no drop, the one a drop goes to, and what else shows. */
const dragState = (frame) =>
  frame.evaluate(() => {
    const statuses = (sel) => [...new Set([...document.querySelectorAll(sel)].map((e) => e.dataset.column))];
    return {
      copy: document.querySelector('.drag-copy .card-key')?.textContent ?? null,
      refused: statuses('.col-head.no-drop'),
      here: statuses('.drop-here'),
      tip: !document.querySelector('.sessions-tip').hidden,
    };
  });

/** Presses on a card and moves far enough for it to be a drag. */
async function pickUp(ctx, frame, key) {
  const box = await frame.locator(`${at(key)} .card-text`).boundingBox();
  await ctx.page.mouse.move(box.x + 30, box.y + box.height / 2);
  await ctx.page.mouse.down();
  await ctx.page.mouse.move(box.x + 50, box.y + box.height / 2 + 8, { steps: 4 });
  await waitFor(`${key} to be picked up`, async () => (await dragState(frame)).copy === key, 5_000);
}

/**
 * Moves the pointer over a column's heading, or `down` pixels under it, among its cards. A column out of view is brought
 * in as a person would, by holding the card at that edge of the cards.
 */
async function moveOver(ctx, frame, status, down = 0) {
  // Clear of where the cards scroll by themselves.
  const EDGE = 45;
  for (let i = 0; i < 80; i++) {
    const list = await frame.locator('main#list').boundingBox();
    const box = await frame.locator(heading(status)).boundingBox();
    const y = box.y + box.height / 2 + down;
    const left = Math.max(box.x, list.x + EDGE);
    const right = Math.min(box.x + box.width, list.x + list.width - EDGE);
    if (right - left > 40) {
      const x = (left + right) / 2;
      await ctx.page.mouse.move(x, y, { steps: 8 });
      // The cards were still scrolling until then.
      const now = await frame.locator(heading(status)).boundingBox();
      if (x > now.x && x < now.x + now.width) return;
      continue;
    }
    const wiggle = i % 2;
    await ctx.page.mouse.move(box.x < list.x + EDGE ? list.x + 15 + wiggle : list.x + list.width - 15 - wiggle, y);
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`${status} did not come into view: ${JSON.stringify(await cardPlace(frame))}`);
}

/** Drags a card to a column and lets go there. */
async function dragCard(ctx, frame, key, status, down = 0) {
  await pickUp(ctx, frame, key);
  await moveOver(ctx, frame, status, down);
  await becomes(`${status} to take the drop`, async () => (await dragState(frame)).here, [status], 5_000);
  await ctx.page.mouse.up();
}

const inColumn = async (frame, key, status) => (await cardKeys(frame, status)).includes(key);
const savingCards = (frame) => frame.$$eval('.card.saving', (els) => els.map((e) => e.dataset.key));
const itemTabs = (ctx) => tabs(ctx, /^\s*SA-\d+/).count();

function vaultDragScenarios() {
  return [
    {
      name: 'vault-cards-drag-status',
      prompt: 'E2E vault cards drag status',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write, dir) => {
          const lock = path.join(dir, '.write-lock');
          try {
            // Another program holds the vault's write lock, so the first two moves wait.
            mkdirSync(lock);
            await pickUp(ctx, frame, 'SA-4');
            let now = await dragState(frame);
            assert(same(now.refused, ['in_review']) && same(now.here, []), `over its own column a card to do shows ${JSON.stringify(now)}`);
            await moveOver(ctx, frame, 'in_progress', 200);
            await becomes('In Progress to be marked', async () => (await dragState(frame)).here, ['in_progress'], 5_000);
            now = await dragState(frame);
            assert(!now.tip, 'a tooltip shows during the drag');
            await ctx.page.mouse.up();
            await waitFor('SA-4 to show in In Progress, being saved', async () => (await inColumn(frame, 'SA-4', 'in_progress')) && same(await savingCards(frame), ['SA-4']), 2_000);
            assert(same(await dragState(frame), { copy: null, refused: [], here: [], tip: false }), `the drag left ${JSON.stringify(await dragState(frame))}`);
            const mark = await frame.$eval(`${at('SA-4')} .saving-mark`, (e) => {
              const [r, card] = [e.getBoundingClientRect(), e.closest('.card').getBoundingClientRect()];
              return { text: e.textContent.trim(), inside: r.left >= card.left && r.right <= card.right && r.bottom <= card.bottom, busy: e.closest('.card').getAttribute('aria-busy') };
            });
            assert(same(mark, { text: 'Saving…', inside: true, busy: 'true' }), `the card's mark is ${JSON.stringify(mark)}`);
            await keyboardOn(ctx, frame, 'SA-4', 'on the dropped card');
            assert(/^status: todo$/m.test(readFileSync(path.join(dir, 'items', 'SA-4.md'), 'utf8')), 'the item was written while the vault was locked');

            // It can't be picked up again yet, and another card can.
            const box = await frame.locator(at('SA-4')).boundingBox();
            await ctx.page.mouse.move(box.x + 30, box.y + 40);
            await ctx.page.mouse.down();
            await ctx.page.mouse.move(box.x + 30, box.y + 160, { steps: 5 });
            assert((await dragState(frame)).copy === null, 'a card being saved was picked up');
            await ctx.page.mouse.up();
            await dragCard(ctx, frame, 'SA-5', 'blocked', 200);
            await becomes('the cards being saved', async () => (await savingCards(frame)).sort(), ['SA-4', 'SA-5'], 2_000);
          } finally {
            rmSync(lock, { recursive: true, force: true });
          }
          await afterEdit(ctx, frame, 'both cards to be saved', async () => same(await savingCards(frame), []), 30_000);
          assert((await inColumn(frame, 'SA-4', 'in_progress')) && (await inColumn(frame, 'SA-5', 'blocked')), 'a saved card is not where it was dropped');
          assert((await itemOf(write, 'SA-4')).status === 'in_progress' && (await itemOf(write, 'SA-5')).status === 'blocked', 'the vault does not have both statuses');
          assert((await said(frame)) === 'SA-5 is now Blocked', `a screen reader hears "${await said(frame)}"`);
          await keyboardOn(ctx, frame, 'SA-5', 'on the card saved last');
          assert((await cardPlace(frame)).shown, `it is not whole on screen: ${JSON.stringify(await cardPlace(frame))}`);

          // Done is collapsed: the card goes there once it is saved, and the keyboard to the one after it. The drag
          // scrolls the cards sideways, and what follows scrolls nothing.
          await scrollCardsTo(frame, 0);
          await dragCard(ctx, frame, 'SA-6', 'done');
          const { top, left } = await cardPlace(frame);
          assert(left > 0 || (await cardPlace(frame)).maxLeft === 0, 'Done was in view already');
          await afterEdit(ctx, frame, 'SA-6 to be counted in Done', async () => (await frame.$eval(`${heading('done')} .n`, (e) => e.textContent)) === '1' && !(await frame.$(at('SA-6'))));
          await keyboardOn(ctx, frame, 'SA-7', 'on the card after the one that went');
          const after = await cardPlace(frame);
          assert(Math.abs(after.top - top) <= 1 && Math.abs(after.left - left) <= 1, `the cards were at ${top}, ${left} and are at ${JSON.stringify(after)}`);
          assert((await itemOf(write, 'SA-6')).status === 'done', 'the vault does not have SA-6 done');
          assert((await itemTabs(ctx)) === 0, 'a drag opened an item');
        });
      },
    },
    {
      name: 'vault-cards-drag-refused',
      prompt: 'E2E vault cards drag refused',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write) => {
          // Two lanes of one card each, both on screen.
          await write(async (svc) => {
            for (const key of ['SA-3', 'TWO-1']) await svc.updateItem(key, { category: 'e2e-dragged' });
          });
          await typeFilter(frame, 'e2e-dragged');
          await frame.click('#lanes');
          await becomes('a lane for each project', () => frame.$$eval('.lane', (els) => els.map((e) => e.dataset.lane)), ['SA', 'TWO'], 15_000);
          const over = async (sel) => {
            const box = await frame.locator(sel).boundingBox();
            await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
          };
          const text = () => write((svc) => svc.read((v) => JSON.stringify([v.getItem('SA-3'), v.getItem('TWO-1')])));
          const before = await text();
          const refusedHere = () => frame.evaluate(() => document.body.classList.contains('drag-refused'));
          for (const [what, sel] of [
            ['In Review', '[data-lane="SA"] .cell[data-column="in_review"]'],
            ["In Review's heading", heading('in_review')],
            ["the other project's In Progress", '[data-lane="TWO"] .cell[data-column="in_progress"]'],
          ]) {
            await pickUp(ctx, frame, 'SA-3');
            const dim = await frame.$eval('[data-lane="TWO"] .cell[data-column="in_progress"]', (e) => Number(getComputedStyle(e).opacity));
            assert(dim < 1, "the other project's lane is not dimmed");
            await over('[data-lane="SA"] .cell[data-column="in_progress"]');
            await becomes('its own In Progress to take it', async () => (await dragState(frame)).here, ['in_progress'], 5_000);
            await over(sel);
            await waitFor(`${what} to refuse it`, async () => (await refusedHere()) && !(await dragState(frame)).here.length, 5_000);
            await ctx.page.mouse.up();
            assert((await dragState(frame)).copy === null && same(await savingCards(frame), []), `a drop on ${what} did something`);
          }
          assert((await text()) === before, 'a refused drop was written');

          // Another writer moves it during the drag. The cards don't change until it ends, and nothing is written over it.
          await pickUp(ctx, frame, 'SA-3');
          await over('[data-lane="SA"] .cell[data-column="in_progress"]');
          await write((svc) => svc.transition('SA-3', 'blocked'));
          await new Promise((r) => setTimeout(r, 3_000));
          assert((await dragState(frame)).copy === 'SA-3' && (await inColumn(frame, 'SA-3', 'todo')), 'the cards changed during the drag');
          await ctx.page.mouse.up();
          await afterEdit(ctx, frame, 'the refusal', async () => /Could not change the status of SA-3: it moved to Blocked while you were dragging it\. Nothing was changed\./.test(await toastText(ctx)));
          await afterEdit(ctx, frame, 'SA-3 in Blocked, unmarked', async () => (await inColumn(frame, 'SA-3', 'blocked')) && same(await savingCards(frame), []));
          await keyboardOn(ctx, frame, 'SA-3', 'on the card that was refused');
          assert((await itemOf(write, 'SA-3')).status === 'blocked', "the other writer's status was written over");
        });
      },
    },
    {
      name: 'vault-cards-drag-cancel',
      prompt: 'E2E vault cards drag cancel',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write, dir) => {
          const file = () => readFileSync(path.join(dir, 'items', 'SA-3.md'), 'utf8');
          const before = file();
          const over = async () => {
            await pickUp(ctx, frame, 'SA-3');
            await moveOver(ctx, frame, 'in_progress', 200);
            await becomes('In Progress to take it', async () => (await dragState(frame)).here, ['in_progress'], 5_000);
          };
          const ended = (what) => waitFor(`${what} to end the drag`, async () => same(await dragState(frame), { copy: null, refused: [], here: [], tip: false }), 5_000);

          await over();
          await ctx.page.keyboard.press('Escape');
          await ended('Escape');
          await ctx.page.mouse.up();
          await keyboardOn(ctx, frame, 'SA-3', 'on the card after Escape');

          // Back over its own card before Escape: the release is then a click on it, which must open nothing.
          await over();
          const card = await frame.locator(at('SA-3')).boundingBox();
          await ctx.page.mouse.move(card.x + 40, card.y + 40, { steps: 8 });
          await ctx.page.keyboard.press('Escape');
          await ended('Escape over the card');
          await ctx.page.mouse.up();

          // Out of the page and back with the button held, the drag goes on. Let go outside it, over the side bar, the
          // drag is over by the time the pointer is back.
          await over();
          const side = await ctx.page.locator('.part.sidebar').boundingBox();
          const leave = () => ctx.page.mouse.move(side.x + side.width / 2, side.y + side.height / 2, { steps: 12 });
          await leave();
          await moveOver(ctx, frame, 'in_progress', 200);
          assert(same((await dragState(frame)).here, ['in_progress']), `after leaving the page and coming back the drag is ${JSON.stringify(await dragState(frame))}`);
          await leave();
          await ctx.page.mouse.up();
          await moveOver(ctx, frame, 'blocked', 200);
          await ended('coming back');

          await new Promise((r) => setTimeout(r, 1_000));
          assert((await inColumn(frame, 'SA-3', 'todo')) && same(await savingCards(frame), []) && file() === before, 'a cancelled drag changed the item');
          assert((await itemTabs(ctx)) === 0, 'a cancelled drag opened the item');
          // A click still opens it.
          await frame.click(`${at('SA-3')} .card-text`);
          await itemPanel(ctx, 'SA-3');
        });
      },
    },
    {
      name: 'vault-cards-drag-scroll-and-update',
      prompt: 'E2E vault cards drag scroll and update',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write) => {
          await runCommand(ctx, 'View: New Editor Group to the Right');
          await waitFor('the columns to need scrolling', async () => (await cardPlace(frame)).maxLeft > 300, 10_000);
          await frame.focus(at('SA-2'));
          await scrollCardsTo(frame, 0);
          const list = await frame.locator('main#list').boundingBox();
          await pickUp(ctx, frame, 'SA-2');

          // Held still at the bottom, the cards scroll on, and stop by themselves.
          await ctx.page.mouse.move(list.x + 120, list.y + list.height - 25, { steps: 6 });
          await waitFor('the cards to scroll down', async () => (await cardPlace(frame)).top > 300, 5_000);
          const stopped = async () => {
            const { top, left } = await cardPlace(frame);
            await new Promise((r) => setTimeout(r, 300));
            const p = await cardPlace(frame);
            return p.top === top && p.left === left ? p : undefined;
          };
          const down = await waitFor('the scrolling to stop', stopped, 6_000);
          assert(down.top < down.maxTop - 100, `the cards scrolled on to the end: ${JSON.stringify(down)}`);

          // The vault changes: what is under the pointer does not, until the drop.
          const summary = `Synthetic change ${Date.now()}`;
          await write((svc) => svc.updateItem('SA-9', { summary, status: 'in_progress' }));
          await new Promise((r) => setTimeout(r, 3_000));
          assert((await inColumn(frame, 'SA-9', 'todo')) && (await dragState(frame)).copy === 'SA-2', 'the cards changed during the drag');

          // Sideways too, to a column that was out of view.
          const right = await frame.$eval(heading('blocked'), (e) => e.getBoundingClientRect().left - document.querySelector('main#list').clientWidth);
          assert(right > 0, 'Blocked is in view already');
          await moveOver(ctx, frame, 'blocked', 200);
          assert((await cardPlace(frame)).left > 0, 'the cards did not scroll sideways');
          await becomes('Blocked to take it', async () => (await dragState(frame)).here, ['blocked'], 5_000);
          await ctx.page.mouse.up();
          await becomes('In Progress once the drag is over', () => cardKeys(frame, 'in_progress'), ['SA-9'], 3_000);
          assert((await frame.$eval(at('SA-9'), (e) => e.textContent)).includes(summary), 'the held change does not show');
          await afterEdit(ctx, frame, 'SA-2 to be saved in Blocked', async () => (await inColumn(frame, 'SA-2', 'blocked')) && same(await savingCards(frame), []), 30_000);
          await keyboardOn(ctx, frame, 'SA-2', 'on the dropped card');
          assert((await cardPlace(frame)).shown, `the dropped card is not whole on screen: ${JSON.stringify(await cardPlace(frame))}`);
          assert((await itemOf(write, 'SA-2')).status === 'blocked', 'the vault does not have the new status');
        });
      },
    },
  ];
}

// ---------- ranking a card within its column (SA-527) ----------
// On the long vault, where SA-2 and SA-5 have a rank and nothing else does, and project TWO has a second item.

/** The vault's cards as core's board has them, as another program reads the vault; `lane` for one project's. */
const coreColumn = (write, status, lane = null) =>
  write(async (svc) => {
    const { boardLanes } = require(path.join(ROOT, 'vendor', 'vault', 'rules.cjs'));
    const lanes = boardLanes(svc.listItems({ limit: 500 }).items, ['SA', 'TWO'], !!lane);
    return lanes.find((l) => l.project === lane).columns.find((c) => c.status === status).items.map((i) => i.key);
  });

/** Runs `fn(frame, write, dir)` with the cards of that vault. Five of them, the last of SA included, match "e2e-rank". */
const withRankedCards = (ctx, fn) =>
  withLongCards(ctx, async (frame, write, dir) => {
    await write(async (svc) => {
      await svc.moveItem('SA-2', { before: 'SA-1' });
      await svc.moveItem('SA-5', { after: 'SA-2' });
      await svc.createItem({ project: 'TWO', summary: 'Synthetic second other item' });
      for (const key of ['SA-1', 'SA-2', 'SA-80', 'TWO-1', 'TWO-2']) await svc.updateItem(key, { category: 'e2e-rank' });
    });
    await becomes('the vault with its ranks', async () => [...(await cardKeys(frame, 'todo')).slice(0, 5), (await cardKeys(frame, 'todo')).at(-1)], ['SA-2', 'SA-5', 'SA-1', 'SA-3', 'SA-4', 'TWO-2'], 15_000);
    // Until the page has the last of the changes, it draws the cards again at any moment.
    await typeFilter(frame, 'e2e-rank');
    await becomes('the last of the changes', () => cardKeys(frame, 'todo'), ['SA-2', 'SA-1', 'SA-80', 'TWO-1', 'TWO-2'], 15_000);
    await typeFilter(frame, '');
    await becomes('every card again', async () => (await cardKeys(frame, 'todo')).length, 82, 5_000);
    return fn(frame, write, dir);
  });

/** The cards above and below the line that shows where a drop goes, or null with no line; and what a drag must not show. */
const rankLine = (frame) =>
  frame.evaluate(() => {
    const line = document.querySelector('.rank-line');
    if (!line) return null;
    const { top, bottom, width } = line.getBoundingClientRect();
    const cards = [...line.parentElement.querySelectorAll('.card')].map((e) => ({ key: e.dataset.key, r: e.getBoundingClientRect() }));
    return {
      above: cards.findLast(({ r }) => r.bottom <= top)?.key ?? null,
      below: cards.find(({ r }) => r.top >= bottom)?.key ?? null,
      wide: width > 150,
      others: document.querySelectorAll('.drop-here, .drag-refused').length,
    };
  });
const lineAt = (above, below) => ({ above, below, wide: true, others: 0 });

/** Moves the pointer onto a card, or `dy` pixels from its middle. */
async function moveOnto(ctx, frame, key, dy = 0) {
  const box = await frame.locator(at(key)).boundingBox();
  await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + dy, { steps: 8 });
}

const rankEdits = (ctx, since) => eventsSince(ctx, since).filter((e) => e.event === 'vault-edit').map((e) => `${e.key} ${e.op} ${e.outcome}`);

function vaultRankScenarios() {
  return [
    {
      name: 'vault-cards-rank-drag',
      prompt: 'E2E vault cards rank drag',
      async run(ctx) {
        await withRankedCards(ctx, async (frame, write, dir) => {
          const top = async (n = 6) => (await cardKeys(frame, 'todo')).slice(0, n);
          const saved = async (key, want) => {
            await afterEdit(ctx, frame, `${key} to be saved`, async () => same(await savingCards(frame), []) && same(await cardKeys(frame, 'todo'), await coreColumn(write, 'todo')), 30_000);
            await becomes(`the cards after ${key} was ranked`, () => top(want.length), want);
            await keyboardOn(ctx, frame, key, 'on the ranked card');
            assert((await cardPlace(frame)).shown, `${key} is not whole on screen: ${JSON.stringify(await cardPlace(frame))}`);
          };

          // Down, while another program holds the vault's write lock: it shows there at once, marked.
          const lock = path.join(dir, '.write-lock');
          try {
            mkdirSync(lock);
            await pickUp(ctx, frame, 'SA-2');
            assert((await rankLine(frame)) === null, 'a line shows over the card itself');
            await moveOnto(ctx, frame, 'SA-1');
            await becomes('the line under SA-1', () => rankLine(frame), lineAt('SA-1', 'SA-3'), 5_000);
            await ctx.page.mouse.up();
            await becomes('SA-2 where it was dropped', () => top(), ['SA-5', 'SA-1', 'SA-2', 'SA-3', 'SA-4', 'SA-6'], 2_000);
            assert(same(await savingCards(frame), ['SA-2']) && (await rankLine(frame)) === null, 'the card is not marked, or the line stayed');
            // The card being saved can't be gone by, and the one after it can.
            await pickUp(ctx, frame, 'SA-5');
            await moveOnto(ctx, frame, 'SA-2');
            await becomes('the line under SA-2', () => rankLine(frame), lineAt('SA-2', 'SA-3'), 5_000);
            await ctx.page.keyboard.press('Escape');
            await waitFor('Escape to end the drag', async () => (await rankLine(frame)) === null && (await dragState(frame)).copy === null, 5_000);
            await ctx.page.mouse.up();
          } finally {
            rmSync(lock, { recursive: true, force: true });
          }
          await frame.focus(at('SA-2'));
          await saved('SA-2', ['SA-5', 'SA-1', 'SA-2', 'SA-3', 'SA-4', 'SA-6']);

          // Up, to the top; the gap between two cards counts as the nearer one.
          await pickUp(ctx, frame, 'SA-3');
          const half = (await frame.locator(at('SA-1')).boundingBox()).height / 2;
          await moveOnto(ctx, frame, 'SA-1', -half - 2);
          await becomes('the line over SA-1', () => rankLine(frame), lineAt('SA-5', 'SA-1'), 5_000);
          await moveOnto(ctx, frame, 'SA-5');
          await becomes('the line over SA-5', () => rankLine(frame), lineAt(null, 'SA-5'), 5_000);
          await ctx.page.mouse.up();
          await saved('SA-3', ['SA-3', 'SA-5', 'SA-1', 'SA-2', 'SA-4', 'SA-6']);

          // Escape, its own place and its own column's heading write nothing.
          const since = markNow(ctx);
          await pickUp(ctx, frame, 'SA-5');
          await moveOnto(ctx, frame, 'SA-2');
          await becomes('the line under SA-2', () => rankLine(frame), lineAt('SA-2', 'SA-4'), 5_000);
          await ctx.page.keyboard.press('Escape');
          await ctx.page.mouse.up();
          for (const to of [() => moveOnto(ctx, frame, 'SA-5'), () => moveOver(ctx, frame, 'todo')]) {
            await pickUp(ctx, frame, 'SA-5');
            await moveOnto(ctx, frame, 'SA-2');
            await to();
            await becomes('no line', () => rankLine(frame), null, 5_000);
            await ctx.page.mouse.up();
          }
          await new Promise((r) => setTimeout(r, 1_000));
          assert(same(rankEdits(ctx, since), []) && same(await savingCards(frame), []), `something was edited: ${rankEdits(ctx, since)}`);
          assert(same(await top(3), ['SA-3', 'SA-5', 'SA-1']) && (await itemTabs(ctx)) === 0, 'a drag that changes nothing did something');

          // Two projects in one column: past the last card, SA-1 goes after the last of its own, which is the end.
          await typeFilter(frame, 'e2e-rank');
          await becomes('the five cards', () => cardKeys(frame, 'todo'), ['SA-1', 'SA-2', 'SA-80', 'TWO-1', 'TWO-2'], 5_000);
          await pickUp(ctx, frame, 'SA-1');
          await moveOnto(ctx, frame, 'TWO-2', (await frame.locator(at('TWO-2')).boundingBox()).height / 2 + 3);
          await becomes('the line under SA-80', () => rankLine(frame), lineAt('SA-80', 'TWO-1'), 5_000);
          await ctx.page.mouse.up();
          await afterEdit(ctx, frame, 'SA-1 to be saved', async () => same(await savingCards(frame), []), 30_000);
          assert(same(await cardKeys(frame, 'todo'), ['SA-2', 'SA-80', 'SA-1', 'TWO-1', 'TWO-2']), `the cards are ${await cardKeys(frame, 'todo')}`);
          assert((await coreColumn(write, 'todo', 'SA')).at(-1) === 'SA-1', "SA-1 is not the last of its project's");

          // A lane for each project: up in its own, and no line in the other's.
          await frame.click('#lanes');
          await becomes('a lane for each project', () => frame.$$eval('.lane', (els) => els.map((e) => e.dataset.lane)), ['SA', 'TWO']);
          await pickUp(ctx, frame, 'TWO-2');
          await moveOnto(ctx, frame, 'SA-80');
          await becomes('no line', () => rankLine(frame), null, 5_000);
          await moveOnto(ctx, frame, 'TWO-1');
          await becomes('the line over TWO-1', () => rankLine(frame), lineAt(null, 'TWO-1'), 5_000);
          await ctx.page.mouse.up();
          await afterEdit(ctx, frame, 'TWO-2 to be saved', async () => same(await savingCards(frame), []), 30_000);
          assert(same(await cardKeys(frame, 'todo', 'TWO'), ['TWO-2', 'TWO-1']) && same(await coreColumn(write, 'todo', 'TWO'), ['TWO-2', 'TWO-1']), 'TWO-2 is not first in its lane');
          await frame.click('#clearFilters');
          for (const lane of ['SA', 'TWO']) assert(same(await cardKeys(frame, 'todo', lane), await coreColumn(write, 'todo', lane)), `the cards of ${lane} are not in core's order`);
        });
      },
    },
    {
      name: 'vault-cards-rank-refused',
      prompt: 'E2E vault cards rank refused',
      async run(ctx) {
        await withRankedCards(ctx, async (frame, write, dir) => {
          const text = () => readFileSync(path.join(dir, 'items', 'SA-2.md'), 'utf8');
          const before = text();
          await pickUp(ctx, frame, 'SA-2');
          await moveOnto(ctx, frame, 'SA-3');
          await becomes('the line under SA-3', () => rankLine(frame), lineAt('SA-3', 'SA-4'), 5_000);
          // Another writer takes the card it goes next to out of the column. The cards don't change until the drop.
          await write((svc) => svc.transition('SA-3', 'blocked'));
          await new Promise((r) => setTimeout(r, 3_000));
          assert(same(await rankLine(frame), lineAt('SA-3', 'SA-4')), `the cards changed during the drag: ${JSON.stringify(await rankLine(frame))}`);
          await ctx.page.mouse.up();
          await afterEdit(ctx, frame, 'the refusal', async () => /Could not change the rank of SA-2: SA-3, which it was to go next to, moved to Blocked\. Nothing was changed\./.test(await toastText(ctx)));
          await afterEdit(ctx, frame, 'SA-2 back in its place, unmarked', async () => same(await savingCards(frame), []) && same((await cardKeys(frame, 'todo')).slice(0, 4), ['SA-2', 'SA-5', 'SA-1', 'SA-4']));
          await keyboardOn(ctx, frame, 'SA-2', 'on the card that was refused');
          assert((await said(frame)) === 'SA-2 was not moved', `a screen reader hears "${await said(frame)}"`);
          assert(text() === before && (await inColumn(frame, 'SA-3', 'blocked')), 'the card was written, or SA-3 is not in Blocked');
        });
      },
    },
    {
      name: 'vault-cards-rank-while-saving',
      prompt: 'E2E vault cards rank while saving',
      async run(ctx) {
        await withRankedCards(ctx, async (frame, write, dir) => {
          const top = async () => (await cardKeys(frame, 'todo')).slice(0, 6);
          const since = markNow(ctx);
          const lock = path.join(dir, '.write-lock');
          try {
            // Another program holds the vault's write lock, so the first move is not saved before the last is made.
            mkdirSync(lock);
            await frame.focus(at('SA-2'));
            await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard', Date.now());
            for (let i = 0; i < 2; i++) await ctx.page.keyboard.press('Alt+ArrowDown');
            await becomes('SA-2 two places down', top, ['SA-5', 'SA-1', 'SA-2', 'SA-3', 'SA-4', 'SA-6'], 5_000);
            // The second press waits for the first one's save, to go after SA-1: that one is moved away, and another put in its place.
            for (const [key, below, after] of [
              ['SA-1', 'SA-7', ['SA-5', 'SA-2', 'SA-3', 'SA-4', 'SA-6', 'SA-1']],
              ['SA-5', 'SA-1', ['SA-2', 'SA-3', 'SA-4', 'SA-6', 'SA-5', 'SA-1']],
            ]) {
              await pickUp(ctx, frame, key);
              await moveOnto(ctx, frame, 'SA-6');
              await becomes(`the line under SA-6, over ${below}`, () => rankLine(frame), lineAt('SA-6', below), 5_000);
              await ctx.page.mouse.up();
              await becomes(`${key} after SA-6`, top, after, 5_000);
            }
            assert(same([...(await savingCards(frame))].sort(), ['SA-1', 'SA-2', 'SA-5']) && same(rankEdits(ctx, since), []), `marked: ${await savingCards(frame)}; edits: ${rankEdits(ctx, since)}`);
          } finally {
            rmSync(lock, { recursive: true, force: true });
          }
          await afterEdit(ctx, frame, 'every card to be saved', async () => same(await savingCards(frame), []), 60_000);
          assert(same(rankEdits(ctx, since), ['SA-2', 'SA-2', 'SA-1', 'SA-5'].map((key) => `${key} rank saved`)), `the edits are ${rankEdits(ctx, since)}`);
          assert(same(await top(), ['SA-2', 'SA-3', 'SA-4', 'SA-6', 'SA-5', 'SA-1']) && same(await cardKeys(frame, 'todo'), await coreColumn(write, 'todo')), `the cards are ${await top()}; core has ${await coreColumn(write, 'todo')}`);
        });
      },
    },
    {
      name: 'vault-cards-rank-keyboard',
      prompt: 'E2E vault cards rank keyboard',
      async run(ctx) {
        await withRankedCards(ctx, async (frame, write) => {
          const { keyboard } = ctx.page;
          const top = async (n) => (await cardKeys(frame, 'todo')).slice(0, n);
          await frame.focus(at('SA-2'));
          await waitForKeyboard(ctx, () => frame, 'the tab to have the keyboard', Date.now());
          let since = markNow(ctx);
          await keyboard.down('Alt');
          for (let i = 0; i < 3; i++) await keyboard.press('ArrowDown');
          await becomes('SA-2 three places down', () => top(5), ['SA-5', 'SA-1', 'SA-3', 'SA-2', 'SA-4'], 5_000);
          assert(same(await savingCards(frame), ['SA-2']) && (await said(frame)) === 'SA-2: 4 of 80 in To Do', `marked: ${await savingCards(frame)}; a screen reader hears "${await said(frame)}"`);
          await keyboard.press('ArrowUp');
          await keyboard.up('Alt');
          await afterEdit(ctx, frame, 'SA-2 to be saved', async () => same(await savingCards(frame), []), 30_000);
          assert(same(rankEdits(ctx, since), ['SA-2 rank saved']), `four presses made these edits: ${rankEdits(ctx, since)}`);
          assert(same(await top(4), ['SA-5', 'SA-1', 'SA-2', 'SA-3']) && same(await cardKeys(frame, 'todo'), await coreColumn(write, 'todo')), `the cards are ${await top(6)}`);
          await keyboardOn(ctx, frame, 'SA-2', 'on the ranked card');

          // To the first place and no further, and back where it was: nothing to save.
          since = markNow(ctx);
          await keyboard.down('Alt');
          for (let i = 0; i < 3; i++) await keyboard.press('ArrowUp');
          await becomes('SA-2 first', () => top(3), ['SA-2', 'SA-5', 'SA-1'], 5_000);
          for (let i = 0; i < 2; i++) await keyboard.press('ArrowDown');
          await keyboard.up('Alt');
          await becomes('SA-2 unmarked where it was', async () => [await savingCards(frame), await top(3)], [[], ['SA-5', 'SA-1', 'SA-2']], 5_000);

          // The last card of the vault's project can't go below another project's.
          await frame.focus(at('SA-80'));
          await keyboard.press('Alt+ArrowDown');
          assert(same((await cardKeys(frame, 'todo')).slice(-3), ['SA-80', 'TWO-1', 'TWO-2']) && same(rankEdits(ctx, since), []), `something was edited: ${rankEdits(ctx, since)}`);

          // It stays on screen, further than the cards show at once. Alt stays down: a pause saves it.
          await frame.focus(at('SA-2'));
          await scrollCardsTo(frame, 0);
          await keyboard.down('Alt');
          for (let i = 0; i < 12; i++) {
            await keyboard.press('ArrowDown');
            const p = await cardPlace(frame);
            assert(p.on === 'SA-2' && p.shown, `after press ${i + 1} the keyboard is not on SA-2, whole on screen: ${JSON.stringify(p)}`);
          }
          assert((await cardPlace(frame)).top > 0, 'the cards did not have to scroll');
          await afterEdit(ctx, frame, 'the pause to save it', async () => same(await savingCards(frame), []) && rankEdits(ctx, since).length === 1, 30_000);
          await keyboard.up('Alt');
          assert((await cardKeys(frame, 'todo'))[14] === 'SA-2' && same(await cardKeys(frame, 'todo'), await coreColumn(write, 'todo')), 'SA-2 is not twelve places down');
          await keyboardOn(ctx, frame, 'SA-2', 'on the ranked card');

          // Hidden or closed with Alt still down, before the pause: the move is dropped, whole.
          const cards = async () => {
            const f = await vaultTab(ctx, at('SA-5'), 'its cards');
            await waitFor('the update to end', async () => !/Updating/.test(await f.$eval('#summary', (e) => e.textContent)), 15_000);
            await f.focus(at('SA-5'));
            await waitForKeyboard(ctx, () => f, 'the tab to have the keyboard', Date.now());
            return f;
          };
          const order = await coreColumn(write, 'todo');
          await openItemFromPalette(ctx, 'SA-7');
          await itemPanel(ctx, 'SA-7');
          for (const how of ['hidden', 'closed']) {
            await tabs(ctx, 'Agent Vault').first().click();
            const page = await cards();
            since = markNow(ctx);
            if (how === 'hidden') {
              await keyboard.down('Alt');
              await keyboard.press('ArrowDown');
              await tabs(ctx, /^\s*SA-7/).first().click();
              await keyboard.up('Alt');
            } else {
              // With the key really down, a click on the tab's cross closes the other tabs instead.
              await page.evaluate(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })));
              await ctx.page.locator('.tab', { hasText: 'Agent Vault' }).first().locator('.tab-actions .action-label').click();
            }
            await waitFor("the tab's page to go", () => page.isDetached(), 10_000);
            await new Promise((r) => setTimeout(r, 3_000));
            assert(same(rankEdits(ctx, since), []) && same(await coreColumn(write, 'todo'), order), `${how}, the tab still saved: ${rankEdits(ctx, since)}`);
          }
          await runCommand(ctx, TAB_COMMAND);
          await showAs(await vaultTab(ctx, '.item[data-key="SA-7"]'), 'cards');
          const again = await cards();
          assert(same(await cardKeys(again, 'todo'), order) && same(await savingCards(again), []), 'the tab opened again does not show what the vault has');
        });
      },
    },
  ];
}

// ---------- the filters by type, reporter and later start, and due dates (SA-521) ----------

/** The day `n` days from today here, as the vault writes days. */
function dayFromNow(n) {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

/**
 * Runs `fn(frame, write)` with the tab on a throwaway vault, as one list: SA-1 a task, overdue, asked for by User; SA-2 a
 * bug due later and SA-3 a bug starting later, both by user; SA-4 an epic in progress with a later start, by an-agent;
 * SA-5 done, due longest ago, by an-agent; SA-6 with none of it.
 */
async function withPlannedVault(ctx, fn) {
  const dir = await makeBigVault(['todo', 'todo', 'todo', 'in_progress', 'done', 'todo'].map((status, i) => ({ summary: `Synthetic plan ${i + 1}`, status })), ctx.s.dir);
  const write = (change) => withOutsideWriter(ctx.s, change, dir);
  try {
    await write(async (svc) => {
      await svc.updateItem('SA-1', { reporter: 'User', dueDate: dayFromNow(-10), labels: ['a-long-label', 'another-long-label', 'third'], assignee: 'an-agent' });
      await svc.updateItem('SA-2', { type: 'bug', reporter: 'user', dueDate: dayFromNow(10) });
      await svc.updateItem('SA-3', { type: 'bug', reporter: 'user', startDate: dayFromNow(5) });
      await svc.updateItem('SA-4', { type: 'epic', reporter: 'an-agent', startDate: dayFromNow(5) });
      await svc.updateItem('SA-5', { reporter: 'an-agent', dueDate: dayFromNow(-20) });
    });
    return await withSetting(ctx, FOLDER, dir, async () => {
      await runCommand(ctx, TAB_COMMAND);
      const frame = await vaultTab(ctx, '.item[data-key="SA-1"]');
      await groupBy(frame, 'none');
      return fn(frame, write);
    });
  } finally {
    await removeOtherVault(dir);
  }
}

/** The keys of the rows or cards that show, by number. */
const keysShown = async (frame) => (await frame.$$eval(':is(.item, .card)[data-key]', (els) => els.map((e) => e.dataset.key))).sort(byNumber);
/** What the filters are set to, as the page shows them, and whether Clear Filters shows. */
const filtersOn = (frame) =>
  frame.evaluate(() => ({
    types: [...document.querySelectorAll('#types [aria-pressed="true"]')].map((e) => e.dataset.type),
    reporter: document.querySelector('#reporter').value,
    later: document.querySelector('#later').getAttribute('aria-pressed') === 'true',
    text: document.querySelector('#q').value,
    clear: !document.querySelector('#clearFilters').hidden,
  }));
const NO_FILTER = { types: [], reporter: '', later: false, text: '', clear: false };

function vaultFilterScenarios() {
  return [
    {
      name: 'vault-tab-filter-type-reporter-later',
      prompt: 'E2E vault tab filter type reporter later',
      async run(ctx) {
        await withPlannedVault(ctx, async (frame, write) => {
          const open = ['SA-1', 'SA-2', 'SA-3', 'SA-4', 'SA-6'];
          await becomes('the open items', () => keysShown(frame), open);
          assert(same(await filtersOn(frame), NO_FILTER), `the filters start as ${JSON.stringify(await filtersOn(frame))}`);
          assert(same(await frame.$$eval('#types .chip', (els) => els.map((e) => e.textContent)), ['Epic', 'Task', 'Bug']), 'the type chips are not the types the vault has');
          assert(same(await frame.$$eval('#reporter option', (els) => els.map((e) => e.textContent)), ['Any reporter', 'an-agent', 'user']), `the reporters are ${JSON.stringify(await frame.$$eval('#reporter option', (els) => els.map((e) => e.textContent)))}`);

          // One at a time.
          await frame.click('#later');
          await becomes('no item to do that starts later', () => keysShown(frame), ['SA-1', 'SA-2', 'SA-4', 'SA-6']);
          await frame.click('#later');
          await frame.selectOption('#reporter', 'user');
          await becomes("user's items, however it is spelled", () => keysShown(frame), ['SA-1', 'SA-2', 'SA-3']);
          await frame.selectOption('#reporter', '');
          await frame.click('[data-type="bug"]');
          await becomes('the bugs', () => keysShown(frame), ['SA-2', 'SA-3']);
          await frame.click('[data-type="epic"]');
          await becomes('the bugs and epics', () => keysShown(frame), ['SA-2', 'SA-3', 'SA-4']);

          // Together, with the text, on both layouts.
          await frame.selectOption('#reporter', 'user');
          await becomes('the bugs and epics user asked for', () => keysShown(frame), ['SA-2', 'SA-3']);
          await frame.click('#later');
          await typeFilter(frame, 'plan');
          await becomes('the one that all of them match', () => keysShown(frame), ['SA-2']);
          const on = { types: ['epic', 'bug'], reporter: 'user', later: true, text: 'plan', clear: true };
          assert(same(await filtersOn(frame), on), `the filters are ${JSON.stringify(await filtersOn(frame))}`);
          assert(/^1 of 5 items$/.test(await frame.$eval('#summary', (e) => e.textContent)), `the count says ${await frame.$eval('#summary', (e) => e.textContent)}`);
          await showAs(frame, 'cards');
          await becomes('the same card', () => keysShown(frame), ['SA-2']);
          assert(same(await filtersOn(frame), on), `with the cards the filters are ${JSON.stringify(await filtersOn(frame))}`);
          await showAs(frame, 'list');
          await becomes('the same row', () => keysShown(frame), ['SA-2']);

          // They come back with the tab.
          await openItemFromPalette(ctx, 'SA-6');
          await itemPanel(ctx, 'SA-6');
          await waitFor("the tab's page to go", () => frame.isDetached(), 10_000);
          await tabs(ctx, 'Agent Vault').first().click();
          const again = await vaultTab(ctx, '.item[data-key="SA-2"]');
          await becomes('the same filters in the tab shown again', () => filtersOn(again), on);
          await waitFor('the update to end', async () => !/Updating/.test(await again.$eval('#summary', (e) => e.textContent)), 15_000);

          // One button clears them all, and the keyboard goes to the filter box.
          await again.click('#clearFilters');
          await becomes('every open item', () => keysShown(again), open);
          await becomes('no filter', () => filtersOn(again), NO_FILTER);
          await keyboardOn(ctx, again, 'q', 'in the filter box');

          // Nothing matches: the message says the filters are why.
          await again.click('[data-type="epic"]');
          await again.selectOption('#reporter', 'user');
          await waitFor('Nothing matches', async () => /Nothing matches\s*No item matches the filters\./.test(await again.$eval(TAB, (el) => el.textContent)), 5_000);
          await again.click('.empty [data-action="clearFilters"]');
          await becomes('every open item again', () => keysShown(again), open);

          // The chosen reporter goes from the vault: back to any, not an empty list.
          await again.selectOption('#reporter', 'an-agent');
          await becomes("an-agent's open item", () => keysShown(again), ['SA-4']);
          await write(async (svc) => {
            await svc.updateItem('SA-4', { reporter: 'user' });
            await svc.updateItem('SA-5', { reporter: 'user' });
          });
          await becomes('every open item once an-agent is gone', () => keysShown(again), open, 15_000);
          await becomes('no filter by reporter', () => filtersOn(again), NO_FILTER);
        });
      },
    },
    {
      name: 'vault-tab-due',
      prompt: 'E2E vault tab due',
      async run(ctx) {
        await withPlannedVault(ctx, async (frame) => {
          await frame.click('#closed');
          await waitFor('the done item too', async () => (await tabKeys(frame)).includes('SA-5'), 5_000);
          const unsorted = await tabKeys(frame);
          const none = unsorted.filter((k) => ['SA-3', 'SA-4', 'SA-6'].includes(k));
          await frame.click('[data-sort="due"]');
          await becomes('the earliest due first, and none last', () => tabKeys(frame), ['SA-5', 'SA-1', 'SA-2', ...none]);
          assert(same(await ariaSort(frame), [['due', 'ascending']]), `aria-sort is ${JSON.stringify(await ariaSort(frame))}`);
          assert((await said(frame)) === 'Sorted by due date, earliest first', `a screen reader hears "${await said(frame)}"`);
          await frame.click('[data-sort="due"]');
          await becomes('the latest due first, and none last', () => tabKeys(frame), ['SA-2', 'SA-1', 'SA-5', ...none]);

          /** An item's due date as it shows: its text, its warning icon, and whether it is all on screen. */
          const due = (key) =>
            frame.$eval(`:is(.item, .card)[data-key="${key}"]`, (row) => {
              const el = row.querySelector('.due');
              if (!el) return null;
              const [r, box] = [el.getBoundingClientRect(), (el.closest('.c-due') ?? row).getBoundingClientRect()];
              return { text: el.textContent.trim(), warns: !!el.querySelector('.codicon-warning'), whole: r.left >= box.left - 1 && r.right <= box.right + 1 && r.bottom <= box.bottom + 1 };
            });
          const check = async (where) => {
            const want = {
              'SA-1': { text: `${dayFromNow(-10)} overdue`, warns: true, whole: true },
              'SA-2': { text: dayFromNow(10), warns: false, whole: true },
              'SA-5': { text: dayFromNow(-20), warns: false, whole: true },
              'SA-6': null,
            };
            for (const [key, w] of Object.entries(want)) assert(same(await due(key), w), `${key} ${where} says ${JSON.stringify(await due(key))}, not ${JSON.stringify(w)}`);
          };
          await check('in the list');
          await showAs(frame, 'cards');
          await frame.click(heading('done'));
          await waitFor('Done to open', async () => (await cardKeys(frame, 'done')).includes('SA-5'), 5_000);
          await check('on its card');
          const cut = await frame.$$eval('.card', (els) => els.filter((e) => e.querySelector('.card-main').getBoundingClientRect().bottom > e.getBoundingClientRect().bottom + 1).map((e) => e.dataset.key));
          assert(!cut.length, `these cards are too short for what they say: ${cut}`);
        });
      },
    },
    {
      name: 'vault-cards-filter-while-saving',
      prompt: 'E2E vault cards filter while saving',
      async run(ctx) {
        await withLongCards(ctx, async (frame, write, dir) => {
          await write(async (svc) => {
            await svc.updateItem('SA-4', { reporter: 'e2e-one' });
            await svc.updateItem('SA-5', { reporter: 'e2e-two' });
          });
          await waitFor('both reporters', async () => (await frame.$$('#reporter option')).length === 3, 15_000);
          const lock = path.join(dir, '.write-lock');
          try {
            // Another program holds the vault's write lock, so the move waits.
            mkdirSync(lock);
            await frame.selectOption('#reporter', 'e2e-one');
            await becomes('the one card', () => keysShown(frame), ['SA-4']);
            await dragCard(ctx, frame, 'SA-4', 'in_progress', 60);
            await becomes('SA-4 being saved', () => savingCards(frame), ['SA-4'], 2_000);
            await frame.selectOption('#reporter', 'e2e-two');
            await becomes('the other card', () => keysShown(frame), ['SA-5']);
            await frame.click('#clearFilters');
            await waitFor('SA-4 where it was dropped, still being saved', async () => (await inColumn(frame, 'SA-4', 'in_progress')) && same(await savingCards(frame), ['SA-4']), 2_000);
          } finally {
            rmSync(lock, { recursive: true, force: true });
          }
          await afterEdit(ctx, frame, 'SA-4 to be saved', async () => same(await savingCards(frame), []) && (await inColumn(frame, 'SA-4', 'in_progress')), 30_000);
          assert((await itemOf(write, 'SA-4')).status === 'in_progress', 'the vault does not have the new status');
        });
      },
    },
  ];
}

/**
 * Runs `fn(frame, key)` on a throwaway item made by the outside writer and opened from the view, then deletes it, so
 * the seeded items and the other scenarios' rows never change, and the edits (which cannot all be undone) go with it.
 */
async function withThrowaway(ctx, summary, more, fn) {
  const since = Date.now();
  let key;
  try {
    await withVault(ctx, async (view) => {
      key = await withOutsideWriter(ctx.s, async (svc) => (await svc.createItem({ project: 'DEMO', summary, ...more })).key);
      await waitFor(`${key} in the view`, () => view.$(`.row[data-key="${key}"]`).catch(() => null), 15_000);
      await view.click(`.row[data-key="${key}"]`);
      await fn(await itemPanel(ctx, key), key).catch(async (err) => {
        await ctx.failed(err, itemReport(ctx, since, async () => [await onDisk(ctx, key)]));
        throw err;
      });
    });
  } finally {
    if (key) await withOutsideWriter(ctx.s, (svc) => svc.deleteItem(key, false)).catch(() => undefined);
  }
}

/**
 * For `ctx.failed`: the items `read` gives as their files have them, and the edits the extension finished since `since`.
 * With what is on screen that tells a pick or a text that never landed, a write still running (no edit, no picker) and
 * one refused (its outcome) apart.
 */
const itemReport = (ctx, since, read) => ({
  onDisk: async () =>
    (await read()).map(({ key, status, priority, assignee, labels, summary, description, comments }) => ({ key, status, priority, assignee: assignee ?? null, labels, summary, description: (description ?? '').slice(0, 200), comments: (comments ?? []).length })),
  edits: () => events(ctx.s).filter((e) => e.event === 'vault-edit' && e.t >= since).map((e) => ({ key: e.key, op: e.op, outcome: e.outcome })),
});

/**
 * Waits for the quick pick titled `title` and returns its rows' labels: each row's first `.label-name`. VS Code reuses the
 * row elements, and a row with no detail line keeps an earlier picker's in a second one, hidden (SA-547).
 */
async function pickerRows(ctx, title) {
  const box = ctx.page.locator('.quick-input-widget');
  await waitFor(`the picker "${title}"`, async () => (await box.isVisible()) && ((await box.locator('.quick-input-title').first().innerText().catch(() => '')) || '').includes(title), 10_000);
  const rows = box.locator('.quick-input-list .monaco-list-row');
  await rows.first().waitFor({ state: 'visible', timeout: 10_000 });
  return rows.evaluateAll((els) => els.map((r) => (r.querySelector('.label-name')?.textContent ?? '').trim()));
}

/**
 * Clicks the picker's row whose label is `text` (in a multi-select, that ticks or unticks it); with `prefix`, whose
 * label starts with it. Exact by default, so High is never taken for Highest.
 */
async function pickRow(ctx, text, { prefix = false } = {}) {
  const escaped = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const name = ctx.page.locator('.label-name', { hasText: new RegExp(`^\\s*${escaped}${prefix ? '' : '\\s*$'}`) });
  const row = ctx.page.locator('.quick-input-widget .quick-input-list .monaco-list-row').filter({ has: name }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
}

/** Waits for the input box titled `title` and returns its input. */
async function inputBox(ctx, title) {
  const box = ctx.page.locator('.quick-input-widget');
  await waitFor(`the input box "${title}"`, async () => (await box.isVisible()) && ((await box.locator('.quick-input-title').first().innerText().catch(() => '')) || '').includes(title) && !(await box.locator('.quick-input-list .monaco-list-row').first().isVisible().catch(() => false)), 10_000);
  return box.locator('.quick-input-box input').first();
}

/** Waits until the item panel has the keyboard, on the control `sel` names. */
async function panelKeyboardOn(ctx, frame, sel, when) {
  await waitForKeyboard(ctx, () => frame, `the panel to have the keyboard ${when}`, Date.now(), 10_000);
  await waitFor(`the keyboard on ${sel} ${when}`, () => frame.evaluate((q) => !!document.activeElement?.matches(q), sel), 5_000).catch(async (err) => {
    throw new Error(`${err.message}; it is on ${await frame.evaluate(() => document.activeElement?.outerHTML.slice(0, 160))}`);
  });
}

const hasKeyboardOn = (frame, sel) => frame.evaluate((q) => document.hasFocus() && !!document.activeElement?.matches(q), sel);

/** Holds `key` down, repeating as the OS does, until `done`, for half a second more, and lets go. */
async function holdKey(ctx, key, what, done) {
  const { keyboard } = ctx.page;
  try {
    await keyboard.down(key);
    await waitFor(`${what}, with ${key} held down`, async () => (await keyboard.down(key), done()), 15_000, 30);
    for (let i = 0; i < 15; i++) {
      await keyboard.down(key);
      await new Promise((r) => setTimeout(r, 33));
    }
  } finally {
    await keyboard.up(key);
  }
}

/** The editor tabs whose label has `text`. */
const tabs = (ctx, text) => ctx.page.locator('.part.editor .tabs-container .tab', { hasText: text });

export const toastText = (ctx) => ctx.page.locator('.notifications-toasts .notification-toast').allTextContents().then((t) => t.join('\n'));

/** The item panel's frame for `key`, once it shows the item. */
function itemPanel(ctx, key) {
  return frameWith(ctx.page, `#app[data-key="${key}"] .head`, `the item panel of ${key}`, 20_000);
}

/** Runs the palette command whose label has `label`. */
export async function runCommand(ctx, label) {
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type(label);
  const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: label }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
}

/** Runs SessionsAI: Open Agent Vault Item… from the palette and returns its box's input. */
async function openItemSearch(ctx) {
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type('Open Agent Vault Item');
  const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Open Agent Vault Item' }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  const box = ctx.page.locator('.quick-input-widget');
  await waitFor('the item search', async () => (await box.isVisible()) && ((await box.locator('.quick-input-title').first().innerText().catch(() => '')) || '').includes('Open Agent Vault Item'), 10_000);
  return box.locator('.quick-input-box input').first();
}

/** Runs the same command, types `key` and presses Enter. */
async function openItemFromPalette(ctx, key) {
  const input = await openItemSearch(ctx);
  await input.fill(key);
  await input.press('Enter');
}

/** The item search's rows that are drawn, in the order shown: each one's label (an item's key), all its text, and whether the user is on it. */
async function searchList(ctx) {
  const rows = await ctx.page.locator('.quick-input-widget .quick-input-list .monaco-list-row').evaluateAll((els) =>
    els.map((el) => ({ index: Number(el.dataset.index), key: el.querySelector('.label-name')?.textContent.trim(), text: el.textContent, focused: el.classList.contains('focused') })),
  );
  return rows.sort((a, b) => a.index - b.index);
}
const searchKeys = async (ctx) => (await searchList(ctx)).map((r) => r.key);

export default {
  name: 'vault',
  seed,
  scenarios,
};
