// Retakes the README and user-guide screenshots in docs/images/ (docs/dev/screenshots.md).
//
//   npm run screenshots                       every shot
//   npm run screenshots -- --only stats,search   only these (file names without .png)
//   npm run screenshots -- --out <folder>     write somewhere other than docs/images
//
// It runs the extension in the end-to-end harness's isolated VS Code (test/e2e/harness.mjs, docs/dev/e2e.md) over
// sample sessions it writes into the sandbox first (scripts/screenshots/sample-sessions.mjs). Chat here talks to the
// stand-in claude, never to a model, and the real ~/.claude, ~/.copilot and VS Code chat folders are never read.
// SCREENSHOTS_KEEP=1 keeps the sandbox and prints where it is.

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ROOT,
  centreCard,
  chatHere,
  frameWith,
  launch,
  makeSandbox,
  removeSandbox,
  resetWorkbench,
  send,
  sidebar,
  sidebarMenu,
  transcript,
  unscrollWebviews,
  waitFor,
  waitEvent,
} from '../test/e2e/harness.mjs';
import { writeChatSession, writeSampleSessions } from './screenshots/sample-sessions.mjs';

/** Every shot is taken in a window of this size, in CSS pixels, at this many device pixels per CSS pixel. */
const WIDTH = 1280;
const HEIGHT = 800;
const SCALE = 1.5;
const THEME = 'Default Dark Modern';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { only: [], dir: path.join(ROOT, 'docs', 'images') };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(only|out)(?:=(.*))?$/.exec(argv[i]);
    if (!m) {
      console.error(`Unknown option ${argv[i]}. Options: --only <shot,shot>, --out <folder>`);
      process.exit(2);
    }
    const value = m[2] ?? argv[++i];
    if (m[1] === 'only') out.only.push(...value.split(',').map((v) => v.trim().replace(/\.png$/, '')).filter(Boolean));
    else out.dir = path.resolve(value);
  }
  return out;
}

// ---------- what the shots share ----------

/** The page coordinates of the workbench below the title bar, which no shot shows. */
async function workbenchBox(page) {
  const title = await page.locator('.part.titlebar').boundingBox();
  const top = title ? title.y + title.height : 0;
  return { x: 0, y: top, width: WIDTH, height: HEIGHT - top };
}

/** The smallest box around `boxes`, grown by `pad` and kept inside the workbench. */
async function around(page, boxes, pad = 0) {
  const wb = await workbenchBox(page);
  const x = Math.max(wb.x, Math.min(...boxes.map((b) => b.x)) - pad);
  const y = Math.max(wb.y, Math.min(...boxes.map((b) => b.y)) - pad);
  const right = Math.min(wb.x + wb.width, Math.max(...boxes.map((b) => b.x + b.width)) + pad);
  const bottom = Math.min(wb.y + wb.height, Math.max(...boxes.map((b) => b.y + b.height)) + pad);
  return { x: Math.round(x), y: Math.round(y), width: Math.round(right - x), height: Math.round(bottom - y) };
}

async function box(locator, what) {
  const b = await locator.first().boundingBox();
  if (!b) throw new Error(`${what} is not on screen`);
  return b;
}

/** Scrolls the page's own scroller (never the workbench's box around the webview) so `selector` sits `offset` px from its top. */
async function scrollTo(frame, selector, offset = 0) {
  await frame.evaluate(
    ([sel, off]) => {
      const el = typeof sel === 'string' ? document.querySelector(sel) : sel;
      let p = el.parentElement;
      while (p && !(p.scrollHeight > p.clientHeight && /(auto|scroll)/.test(getComputedStyle(p).overflowY))) p = p.parentElement;
      const sc = p || document.scrollingElement;
      const top = sc === document.scrollingElement ? 0 : sc.getBoundingClientRect().top;
      sc.scrollTop += el.getBoundingClientRect().top - top - off;
    },
    [selector, offset],
  );
}

/** Scrolls the conversation to its end. */
async function scrollToEnd(frame) {
  await frame.evaluate(() => {
    const msgs = document.querySelectorAll('.msg');
    let p = msgs[msgs.length - 1]?.parentElement;
    while (p && !(p.scrollHeight > p.clientHeight && /(auto|scroll)/.test(getComputedStyle(p).overflowY))) p = p.parentElement;
    const sc = p || document.scrollingElement;
    sc.scrollTop = sc.scrollHeight;
  });
  await sleep(300);
}

/**
 * Opens a session's transcript from its sidebar card and waits until the page has drawn it, with Session details open
 * or closed as `details` says. The sidebar's list goes back to its top, as a person would see it.
 */
async function open(ctx, session, { details = false } = {}) {
  const c = { ...ctx, ...session };
  const side = await sidebar(c);
  const card = `.card[data-id$=":${session.id}"]`;
  await centreCard(side, card);
  await side.click(card);
  const frame = await transcript(c);
  await frame.waitForSelector('.msg', { timeout: 15_000 });
  await side.evaluate(() => (document.querySelector('#list').scrollTop = 0));
  if ((await frame.$eval('body', (b) => b.classList.contains('side-open'))) !== details) await frame.click(details ? '#side-toggle' : '#side-close');
  return frame;
}

/** The height of the transcript's top bar, which stays over the conversation as it scrolls. */
const topbarHeight = (frame) =>
  frame.evaluate(() => Math.max(0, ...[...document.querySelectorAll('.topbar, .topbar-stats')].map((el) => el.getBoundingClientRect().bottom)));

/**
 * Moves the mouse out of the way, so no hover highlight or tooltip is in the picture: onto the sidebar's session count,
 * which reacts to nothing. Moved out of a webview onto the workbench instead, the mouse leaves the last card it was on
 * looking hovered.
 */
async function restMouse(page) {
  const side = await frameWith(page, '#summary', 'the sidebar');
  const b = await box(side.locator('#summary'), "the sidebar's session count");
  await page.mouse.move(b.x + b.width - 6, b.y + b.height / 2, { steps: 4 });
  await sleep(400);
}

const quickInput = (page) => page.locator('.quick-input-widget');
async function atPicker(page, title) {
  await waitFor(`the picker "${title}"`, async () => {
    const w = quickInput(page);
    return (await w.isVisible()) && ((await w.locator('.quick-input-title').first().innerText()) || '').includes(title) && (await w.locator('.quick-input-list').isVisible());
  });
}

// ---------- the shots ----------

/**
 * Each shot: its file name in docs/images and what it does, given { page, s, sessions }. It sets the window up,
 * returns the box to keep (page coordinates), and is left to the next shot's reset to tidy up after. They run in this
 * order; chat-here comes last, because it adds a project the other shots should not list (see sample-sessions.mjs).
 */
const SHOTS = [
  {
    name: 'cards',
    async take({ page, sessions }) {
      const side = await sidebar({ page, ...sessions.main });
      await centreCard(side, `.card[data-id$=":${sessions.main.id}"]`);
      await side.evaluate(() => (document.querySelector('#list').scrollTop = 0));
      await restMouse(page);
      // Down to the end of the second card, whose context badge shows (the window more than half full).
      const part = await box(page.locator('.part.sidebar'), 'the side bar');
      const second = await box(side.locator('#list .card:not(.skeleton)').nth(1), 'the second card');
      return around(page, [{ ...part, height: second.y + second.height + 6 - part.y }]);
    },
  },
  {
    name: 'overview',
    async take(ctx) {
      const frame = await open(ctx, ctx.sessions.main, { details: true });
      // The end of the conversation: the last prompt, its tool calls and the pull request.
      await scrollToEnd(frame);
      await restMouse(ctx.page);
      return workbenchBox(ctx.page);
    },
  },
  {
    name: 'transcript',
    async take(ctx) {
      const frame = await open(ctx, ctx.sessions.main);
      // The edit of SettingsPage.tsx, expanded to its diff, with the table and the code block below it.
      const row = frame.locator('details.tool', { hasText: 'SettingsPage.tsx' }).first();
      await row.locator('summary').first().click();
      await scrollTo(frame, await row.elementHandle(), (await topbarHeight(frame)) + 8);
      await restMouse(ctx.page);
      return workbenchBox(ctx.page);
    },
  },
  {
    name: 'stats',
    async take(ctx) {
      const frame = await open(ctx, ctx.sessions.main);
      // Plan usage: Check now asks the stand-in, which answers with fixed figures.
      await frame.click('#limits-check');
      await waitFor('the Plan usage figures', () => frame.$('#limits .limit[data-window="five_hour"]'), 20_000);
      await frame.click('details.cost-breakdown > summary');
      await restMouse(ctx.page);
      const limits = await box(frame.locator('#limits'), 'the Plan usage line');
      const editor = await box(ctx.page.locator('.part.editor'), 'the editor');
      return around(ctx.page, [{ x: editor.x, y: editor.y, width: editor.width, height: limits.y + limits.height + 14 - editor.y }]);
    },
  },
  {
    name: 'keep-warm',
    async take(ctx) {
      const frame = await open(ctx, ctx.sessions.main);
      // Off the card the click above left hovered first: once the mouse is in the transcript, the sidebar never hears it left.
      await restMouse(ctx.page);
      await frame.click('.stat.cache');
      await atPicker(ctx.page, 'Keep Prompt Cache Warm');
      // The mouse rests on the menu's title, where it highlights no row.
      const title = await box(quickInput(ctx.page).locator('.quick-input-title'), "the menu's title");
      await ctx.page.mouse.move(title.x + 8, title.y + title.height / 2);
      await sleep(400);
      // The whole width: the menu is centred on the window, over the sidebar as well as the transcript.
      const wb = await workbenchBox(ctx.page);
      const tile = await box(frame.locator('.stat.cache'), 'the prompt cache tile');
      return around(ctx.page, [{ ...wb, height: tile.y + tile.height + 14 - wb.y }]);
    },
  },
  {
    name: 'continue',
    async take(ctx) {
      await open(ctx, ctx.sessions.main);
      // From the session's card: right-click, Continue in New Session with Tool or Model.
      await sidebarMenu({ page: ctx.page, ...ctx.sessions.main }, 'Continue in New Session with Tool or Model');
      await atPicker(ctx.page, 'Continue in New Session: tool');
      await restMouse(ctx.page);
      return workbenchBox(ctx.page);
    },
  },
  {
    name: 'reply',
    async take(ctx) {
      const frame = await open(ctx, ctx.sessions.main);
      await frame.fill('#composer-input', 'Also add a keyboard shortcut for the toggle, Ctrl+Shift+L');
      await frame.click('#composer-more');
      await frame.waitForSelector('#composer-menu:not([hidden])');
      await restMouse(ctx.page);
      const menu = await box(frame.locator('#composer-menu'), 'the message box menu');
      const composer = await box(frame.locator('#composer'), 'the message box');
      const editor = await box(ctx.page.locator('.part.editor'), 'the editor');
      return around(ctx.page, [{ x: editor.x, y: menu.y - 120, width: editor.width, height: 1 }, menu, composer], 12);
    },
  },
  {
    name: 'search',
    async take(ctx) {
      const side = await sidebar({ page: ctx.page, ...ctx.sessions.main });
      await side.fill('#q', 'rate limit');
      await waitFor('the search results with passages', async () => (await side.$$('.card .snippet, .card .match, .card mark')).length >= 3, 15_000);
      await sleep(600);
      // The first result open beside the list, at its first match.
      const first = await side.$eval('.card', (c) => c.dataset.id.split(':').pop());
      await open(ctx, { id: first, title: 'the first search result' });
      await restMouse(ctx.page);
      return workbenchBox(ctx.page);
    },
    async after(ctx) {
      const side = await frameWith(ctx.page, '#q', 'the sidebar');
      await side.fill('#q', '');
      await side.press('#q', 'Escape');
    },
  },
  {
    name: 'copilot',
    async take(ctx) {
      const frame = await open(ctx, ctx.sessions.copilot);
      // From the first prompt.
      await scrollTo(frame, '.msg.user', (await topbarHeight(frame)) + 8);
      await restMouse(ctx.page);
      return workbenchBox(ctx.page);
    },
  },
  {
    name: 'overview-page',
    async take(ctx) {
      await sidebar({ page: ctx.page, ...ctx.sessions.main });
      await ctx.page.locator('a.action-label[aria-label="Open Overview"]').first().click();
      const frame = await frameWith(ctx.page, '#project-btn', 'the overview');
      await frame.click('#project-btn');
      await frame.click('#project-menu [data-scope="all"]');
      await waitFor('All projects', async () => /All projects/.test(await frame.textContent('#project-label')));
      await frame.press('#project-q', 'Escape').catch(() => undefined);
      await sleep(800);
      await restMouse(ctx.page);
      return box(ctx.page.locator('.part.editor'), 'the editor');
    },
  },
  {
    name: 'chat-here',
    async take(ctx) {
      const { page, s } = ctx;
      // A session in a folder that exists, written only now (see sample-sessions.mjs).
      const chat = writeChatSession(s, ctx.now, ctx.chatFolder);
      const side = await sidebar({ page, ...ctx.sessions.main });
      await side.click('#refresh');
      await waitFor('the Chat here session in the sidebar', () => side.$(`.card[data-id$=":${chat.id}"]`), 15_000);
      const frame = await open(ctx, chat);
      await chatHere(frame);
      await send(frame, 'Tag v2.4.0 and push it. Ask my permission before you run anything.');
      await waitEvent(s, chat.id, 'permission-asked', undefined, 20_000);
      const card = frame.locator('#chat-live .chat-permission.active');
      await card.waitFor({ timeout: 10_000 });
      await sleep(500);
      await restMouse(page);
      const user = await box(frame.locator('.msg.user').last(), 'the message just sent');
      const composer = await box(frame.locator('#composer'), 'the message box');
      const editor = await box(page.locator('.part.editor'), 'the editor');
      return around(page, [{ x: editor.x, y: user.y - 16, width: editor.width, height: 1 }, composer], 12);
    },
    async after(ctx) {
      const frame = await frameWith(ctx.page, '#chat-live .chat-permission.active button[data-perm="deny"]', 'the permission card', 2_000).catch(() => undefined);
      await frame?.click('#chat-live button[data-perm="deny"]').catch(() => undefined);
      await sleep(1500);
    },
  },
];

// ---------- the run ----------

const args = parseArgs(process.argv.slice(2));
const unknown = args.only.filter((n) => !SHOTS.some((sh) => sh.name === n));
if (unknown.length) {
  console.error(`No shot named ${unknown.join(', ')}. Shots: ${SHOTS.map((sh) => sh.name).join(', ')}`);
  process.exit(2);
}
const chosen = SHOTS.filter((sh) => !args.only.length || args.only.includes(sh.name));
mkdirSync(args.dir, { recursive: true });

const now = Date.now();
const s = makeSandbox([]);
const sessions = writeSampleSessions(s, now);
// The folder the Chat here session runs in: it has to exist, so it is the sandbox's work folder, the one the window
// has open (whose group in the sidebar starts open, so its card can be clicked).
const chatFolder = s.work;
// Settings on top of the harness's: one theme, every tool's sessions, no secondary side bar.
const settingsFile = path.join(s.userData, 'User', 'settings.json');
const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
Object.assign(settings, {
  'workbench.colorTheme': THEME,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'workbench.layoutControl.enabled': false,
  'window.commandCenter': false,
  'claudeSessions.sources': ['claude', 'copilot-cli', 'vscode-chat'],
  // The harness points these at its terminal stub in the sandbox, whose path would show in "Copy resume command". No
  // shot runs either, so they are the defaults again.
  'claudeSessions.claudeCommand': 'claude',
  'claudeSessions.copilotCommand': 'copilot',
});
writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
// What the stand-in claude shows in the Chat here shot: a real model name and a plausible command (stand-in-claude.mjs).
process.env.SESSIONSAI_E2E_MODEL = 'claude-opus-5-5';
process.env.SESSIONSAI_E2E_PERMISSION_INPUT = JSON.stringify({ command: 'git tag v2.4.0 && git push origin v2.4.0', description: 'Tag the release and push the tag' });
console.log(`Sandbox: ${s.dir}`);
console.log(`Sample sessions: ${sessions.counts.claude} Claude Code, ${sessions.counts.copilot} Copilot CLI, ${sessions.counts.vscodeChat} VS Code Chat`);

let app;
let failed = 0;
try {
  ({ app } = await launch(s, { args: [`--force-device-scale-factor=${SCALE}`] }));
  const page = await app.firstWindow();
  // The window starts at whatever size VS Code picks. It is set to the one size every shot uses, and set again with the
  // difference taken off while it is out: at a fractional scale the window can come out a pixel or two larger. Within
  // two pixels is close enough, since every shot is cut to WIDTH x HEIGHT at most.
  let size = { w: 0, h: 0 };
  let ask = { w: WIDTH, h: HEIGHT };
  for (let i = 0; i < 6; i++) {
    await app.evaluate(({ BrowserWindow }, [w, h]) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win.isMaximized()) win.unmaximize();
      win.setContentSize(w, h);
    }, [ask.w, ask.h]);
    await sleep(700);
    size = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    if (size.w === WIDTH && size.h === HEIGHT) break;
    ask = { w: ask.w + WIDTH - size.w, h: ask.h + HEIGHT - size.h };
  }
  if (Math.abs(size.w - WIDTH) > 2 || Math.abs(size.h - HEIGHT) > 2) throw new Error(`the window is ${size.w}x${size.h}, not ${WIDTH}x${HEIGHT}`);
  // The sidebar, with every sample session loaded.
  await sidebar({ page, ...sessions.main });
  await sleep(1500);
  const ctx = { app, page, s, sessions, now, chatFolder };
  for (const shot of chosen) {
    try {
      await resetWorkbench(page);
      const clip = await shot.take(ctx);
      await unscrollWebviews(page);
      const file = path.join(args.dir, `${shot.name}.png`);
      await page.screenshot({ path: file, clip });
      console.log(`ok   ${shot.name}.png  ${Math.round(clip.width * SCALE)}x${Math.round(clip.height * SCALE)}  ${Math.round(statSync(file).size / 1024)} KB`);
    } catch (err) {
      failed++;
      const file = path.join(args.dir, `${shot.name}.failed.png`);
      await page.screenshot({ path: file }).catch(() => undefined);
      console.log(`FAIL ${shot.name}: ${err.message}\n     window at the time: ${file}`);
    } finally {
      await shot.after?.(ctx).catch(() => undefined);
      await page.keyboard.press('Escape').catch(() => undefined);
    }
  }
} finally {
  if (app) {
    const closed = app.close().catch(() => undefined);
    if (await Promise.race([closed.then(() => false), sleep(20_000).then(() => true)])) app.process()?.kill();
  }
  if (process.env.SCREENSHOTS_KEEP) console.log(`Kept the sandbox: ${s.dir}`);
  else await removeSandbox(s);
}
process.exit(failed ? 1 : 0);
