// The chat area: the transcript view's chat (Chat here), its permission cards, ending and stopping it, a message sent
// while an ended chat finishes, and what Resume and Open in Claude Code Chat do while a chat is replying or the
// session is live in another Claude Code process. See docs/dev/e2e.md for how to add a scenario.

import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { assert, clickCardAction, chatHere, chatPicker, chatPickerEntries, chatPickerText, click, clickMenuItem, events, frameWith, isExtensionTrace, logPath, logText, logged, MARKDOWN_PREVIEW, markdownPreviewOpen, modal, openChatPicker, openCommandPalette, openTranscript, pickChatOption, pickModeAndSendAtOnce, resetWorkbench, ROOT, send, sidebar, sidebarMenu, tab, textDiffShows, tooltipDelay, tooltipState, transcript, waitEvent, waitFor, waitForKeyboard, waitInTranscript, withEditorAssociations, withTerminalStayingUp } from '../harness.mjs';
import { leaveWindowAndReturn, sendChecked, strayKey, workbenchActive } from '../harness.mjs';
import { assertVaultEntry, assertVaultRules, withAgentVault } from './resume.mjs';
import { cardKeyboard, openTextEditor, pickInCardMenu } from './sidebar.mjs';
import { asAPersonWould, clickEditor, editorHasFocus, runCommand, staysInEditor } from './vault.mjs';

const FIRST_LINE = 'Line 2 of the stand-in reply.';
const LAST_LINE = 'Line 12 of the stand-in reply. Done.';

// The page is rebuilt (a new frame) when the transcript's shape changes, a tool call for one, so everything below
// looks the frame up again rather than holding on to one.
const liveText = async (ctx) => (await transcript(ctx)).$eval('#chat-live', (el) => el.textContent || '');
/**
 * The page's texts and question cards as a reader meets them, top to bottom, logged and pending, leaving out what is
 * hidden: `logged text: …`, `live text: …`, and `logged card answered: <first question> = <answers>` or
 * `live card waiting: <first question>` (SA-227).
 */
const readingOrder = async (ctx) =>
  (await transcript(ctx)).evaluate(() =>
    [...document.querySelectorAll('.md, .chat-ask')]
      .filter((el) => !(el.classList.contains('md') && el.closest('.chat-ask, details')) && el.getClientRects().length > 0)
      .map((el) => {
        const where = el.closest('#chat-live') ? 'live' : 'logged';
        if (!el.classList.contains('chat-ask')) return `${where} text: ${(el.textContent || '').trim()}`;
        const question = el.querySelector('.ask-question')?.textContent || '';
        const answers = [...el.querySelectorAll('.ask-reply')].map((r) => r.textContent).join(' | ');
        return `${where} card ${el.classList.contains('pending') ? 'waiting' : 'answered'}: ${question}${answers ? ` = ${answers}` : ''}`;
      }),
  );
// The pickers are chips with a list (SA-212); the harness's chatPicker* helpers read and drive them.
const pickerMode = async (ctx) => (await chatPicker(await transcript(ctx), 'mode')).value;
const pickerModel = async (ctx) => (await chatPicker(await transcript(ctx), 'model')).value;
const modelTitle = async (ctx) => (await chatPicker(await transcript(ctx), 'model')).title;
const pickerEffort = async (ctx) => (await chatPicker(await transcript(ctx), 'effort')).value;
/** The effort picker's entries as its list reads: Default, then each level, the session's last one marked. */
const effortOptions = async (frame) => (await chatPickerEntries(frame, 'effort')).map((o) => `${o.value}=${o.text}`);
const argAfter = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
/** The last logged (not live) row for tool `name`: its class, its status icon's title, and the note under it, if any. */
const loggedTool = async (ctx, name) =>
  (await transcript(ctx)).evaluate((name) => {
    const rows = [...document.querySelectorAll('details.tool')].filter((r) => !r.closest('#chat-live') && r.querySelector('.tool-name')?.textContent === name);
    const row = rows.at(-1);
    const next = row?.nextElementSibling;
    const note = next?.classList.contains('tool-declined-note') ? next.textContent.trim() : undefined;
    return row ? { cls: row.className, title: row.querySelector('summary .status')?.getAttribute('data-tip'), note } : undefined;
  }, name);

/**
 * Sets (or with undefined removes) one `claudeSessions.*` user setting in the sandbox's settings.json, and returns
 * once VS Code has picked it up from disk: the Claude Code stub reports the settings as VS Code sees them (`settings`
 * events), so this waits for one with the new value rather than for a fixed time.
 */
async function setSetting(ctx, key, value) {
  const name = key.replace(/^claudeSessions\./, '');
  const seen = () => events(ctx.s).filter((e) => e.event === 'settings');
  const holds = (e) => JSON.stringify(e.values[name]) === JSON.stringify(value);
  // The stub reports the settings once it has started; before that, a change could go unreported.
  await waitFor('the Claude Code stub to report the settings', () => seen().length, 20_000);
  if (holds(seen().at(-1))) return;
  const since = seen().at(-1).i;
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const settings = JSON.parse(readFileSync(file, 'utf8'));
  if (value === undefined) delete settings[key];
  else settings[key] = value;
  writeFileSync(file, JSON.stringify(settings, null, 2));
  await waitFor(`VS Code to pick up ${key} = ${JSON.stringify(value)}`, () => seen().some((e) => e.i > since && holds(e)), 10_000);
}

/** Runs `fn` with a question card's questions stacked (chatQuestionLayout), then puts the default, one at a time, back. */
async function withStackedQuestions(ctx, fn) {
  await setSetting(ctx, 'claudeSessions.chatQuestionLayout', 'stacked');
  try {
    await fn();
  } finally {
    await setSetting(ctx, 'claudeSessions.chatQuestionLayout', undefined);
  }
}

const ASK_CARD = '#chat-live .chat-ask.active';
/** Opens the session, asks for the stand-in's card of three questions, and waits until it shows. */
async function askThree(ctx) {
  const frame = await openTranscript(ctx);
  await chatHere(frame);
  await askThreeAgain(ctx);
}
/** Asks for the card of three questions in a chat that is open, and waits until it shows. */
async function askThreeAgain(ctx) {
  const from = eventMark(ctx);
  await send(await transcript(ctx), 'Ask me three questions before you start.');
  await waitEvent(ctx.s, ctx.id, 'question-asked', (e) => e.i >= from);
  await waitInTranscript(ctx, `${ASK_CARD} [data-ask="submit"]`, 'the question card');
}

const WAITING_CARD = '#chat-live .chat-permission.active';
/** The focused element: whether it is in the card or the message box, and what covers it, if anything. */
const cardFocused = async (ctx, card) =>
  (await transcript(ctx)).evaluate((sel) => {
    const f = document.activeElement;
    const r = f.getBoundingClientRect();
    const inCard = !!f.closest(sel);
    // Near its corners, but inside them: past a rounded corner is what the control stands on.
    const inset = (size) => Math.min(8, size / 4);
    const [ix, iy] = [inset(r.width), inset(r.height)];
    const xs = [r.left + ix, (r.left + r.right) / 2, r.right - ix];
    const over = [r.top + iy, (r.top + r.bottom) / 2, r.bottom - iy].flatMap((y) => xs.map((x) => document.elementFromPoint(x, y))).find((e) => !e || (e !== f && !f.contains(e)));
    const name = (e) => (e ? `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ''}.${e.className}` : 'nothing (out of the window)');
    return {
      inCard,
      inBox: !!f.closest('.composer'),
      control: `${name(f)} "${(f.value || f.textContent).trim().slice(0, 30)}"`,
      at: [Math.round(r.top), Math.round(r.bottom)],
      room: [Math.round(document.querySelector(document.body.classList.contains('header-pinned') ? '.hero' : '.topbar-stats').getBoundingClientRect().bottom), Math.round(document.querySelector('.composer').getBoundingClientRect().top)],
      coveredBy: inCard && over !== undefined ? name(over) : undefined,
    };
  }, card);
/**
 * For the scenarios on a waiting card drawn again (SA-508): opens the chat, past the log's first tool call, and gives
 * what puts the keyboard on a control of the card, draws the card again and looks where the keyboard is.
 */
async function cardRedraws(ctx) {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const onPage = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
  /** What has the keyboard in the page, and whether it is what `sel` matches. */
  const keyboard = (sel) =>
    onPage((s) => {
      const f = document.activeElement;
      return { on: f === document.body ? 'body' : `${f.tagName.toLowerCase()} "${f.textContent.trim().slice(0, 40)}"`, is: !!s && f.matches(s), y: Math.round(f.getBoundingClientRect().top) };
    }, sel);
  const focusOn = async (sel, what) => {
    await onPage((s) => document.querySelector(s)?.focus({ preventScroll: true }), sel);
    const k = await keyboard(sel);
    assert(k.is, `${what}: the keyboard could not be put on it, so this proves nothing: ${JSON.stringify(k)}`);
    return k;
  };
  /** Notes each pending part the extension sends, for `redraw`. */
  const watchLive = () =>
    onPage(() => window.addEventListener('message', (e) => e.data?.type === 'chatLive' && e.data.html && !e.data.e2e && (window.__live = e.data)));
  /**
   * The waiting card's bubble drawn again: the last pending part, sent to the page again with that bubble changed.
   * `change`: also another request in its place (`other`), after the first one answered (`next`), it answered with
   * nothing after it (`answered`), or its Edit, then allow now Allow with my edits (`edited`).
   */
  const redraw = async (change = {}) => {
    const drawn = await onPage((c) => {
      const old = document.querySelector('#chat-live .chat-permission');
      const t = document.createElement('template');
      t.innerHTML = window.__live.html;
      const now = t.content.querySelector('.chat-permission.active');
      now.closest('.msg').dataset.e2e = String(performance.now());
      const rename = (el) => [el, ...el.querySelectorAll('[data-request]')].forEach((x) => (x.dataset.request = 'req-e2e-another'));
      const answer = (el) => {
        el.classList.remove('pending', 'active');
        el.classList.add('allowed');
        el.querySelectorAll('.perm-actions, .perm-note').forEach((x) => x.remove());
      };
      if (c.other) rename(now);
      if (c.next) {
        const next = now.cloneNode(true);
        rename(next);
        now.after(next);
      }
      if (c.next || c.answered) answer(now);
      if (c.edited) now.querySelector('[data-perm-diff="edit"]').dataset.permDiff = 'allow';
      window.dispatchEvent(new MessageEvent('message', { data: { ...window.__live, html: t.innerHTML, e2e: true } }));
      return !old.isConnected;
    }, change);
    assert(drawn, 'the card was not drawn again, so this proves nothing');
    await pause(50);
  };
  const keeps = async (sel, what) => {
    // At its end, where the page stays as the card is drawn again.
    await onPage(() => (document.body.scrollTop = document.body.scrollHeight));
    const was = await focusOn(sel, what);
    await redraw();
    const now = await keyboard(sel);
    assert(now.is, `${what}: the card drawn again took the keyboard from it, to ${now.on}`);
    assert(Math.abs(now.y - was.y) <= 1, `${what}: the card drawn again moved it from ${was.y} to ${now.y}`);
  };
  /** The redraw leaves the keyboard on no control, and Enter answers nothing. */
  const lets = async (sel, change, what) => {
    await focusOn(sel, what);
    const from = eventMark(ctx);
    await redraw(change);
    const now = await keyboard();
    assert(now.on === 'body', `${what}: the keyboard is on ${now.on}`);
    await ctx.page.keyboard.press('Enter');
    await pause(500);
    const answers = events(ctx.s, ctx.id).filter((e) => e.i >= from && /-answered$/.test(e.event));
    assert(!answers.length, `${what}: Enter answered ${JSON.stringify(answers)}`);
    // The card as it is, for what comes next.
    await redraw();
  };
  const inLive = () => onPage(() => !!document.querySelector('#chat-live .msg.user'));
  const logRead = () => waitFor('the log to be read again', async () => !(await inLive()), 15_000);

  await chatHere(await openTranscript(ctx));
  // The first tool call in a log draws the whole page again. After this one, only what changed is.
  await send(await transcript(ctx), 'Run a command that needs permission.');
  await waitInTranscript(ctx, `${WAITING_CARD} button[data-perm="deny"]`, 'the first permission card');
  await click(ctx, `${WAITING_CARD} button[data-perm="deny"]`);
  await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
  await waitFor('the first turn in the logged conversation', async () => onPage(() => !!document.querySelector('.conversation .tool') && !document.querySelector('#chat-live .msg')), 15_000);
  await watchLive();
  return { pause, onPage, keyboard, focusOn, redraw, keeps, lets, inLive, logRead };
}

/** What a waiting card of several questions shows now: the questions and buttons in view, its place, and the focus. */
const askView = async (ctx) =>
  (await transcript(ctx)).$eval(ASK_CARD, (card) => {
    const seen = (el) => !!el && el.getClientRects().length > 0;
    const text = (sel) => (seen(card.querySelector(sel)) ? card.querySelector(sel).textContent.trim() : undefined);
    const off = (sel) => card.querySelector(sel).disabled;
    const f = document.activeElement;
    return {
      questions: [...card.querySelectorAll('.ask-q')].filter(seen).map((q) => q.querySelector('.ask-question').textContent),
      buttons: [...card.querySelectorAll('.perm-actions button')].filter(seen).map((b) => b.textContent.trim() + (b.disabled ? ' (off)' : '')),
      pos: text('.ask-pos'),
      ends: `${off('.ask-pager [data-ask-nav="prev"]') ? 'x' : '<'}${off('.ask-pager [data-ask-nav="next"]') ? 'x' : '>'}`,
      missing: text('.ask-missing'),
      skipped: [...card.querySelectorAll('.ask-skipped')].some(seen),
      focus: card.contains(f) ? (f.dataset.askNav ? `pager ${f.dataset.askNav}` : `${f.closest('.ask-q')?.dataset.q ?? 'button'}:${f.value || f.textContent.trim()}`) : 'outside',
    };
  });
/** Waits until askView has every value in `want`. */
async function askShows(ctx, what, want) {
  let got;
  const same = async () => {
    got = await askView(ctx).catch(() => undefined);
    return !!got && Object.entries(want).every(([k, v]) => JSON.stringify(got[k]) === JSON.stringify(v));
  };
  await waitFor(what, same, 10_000).catch((err) => {
    throw new Error(`${err.message}: ${JSON.stringify(got)}`);
  });
}
const COLOUR_Q = 'Which colour should the label be?';
/** What the stand-in Copilot CLI asks ("ask me"). */
const STORE_Q = 'Where should notes be kept?';
const FEATURES_Q = 'Which features?';
const NAME_Q = 'What is it called?';
const FRUIT_Q = 'Which fruits go in the bowl?';
const PLACE_Q = 'Where should the bowl go?';
const pickOption = (ctx, q, value) => click(ctx, `${ASK_CARD} .ask-q[data-q="${q}"] input[data-ask-option][value="${value}"]`);

/** The --permission-mode the chat's stand-in was started with. */
async function startedMode(ctx) {
  const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
  return start.args[start.args.lastIndexOf('--permission-mode') + 1];
}
/**
 * Approving a plan into a mode (SA-186): the picker is set to `before`, then Plan; the stand-in's plan card offers every
 * approve choice with `before`'s first, and the one for `mode` is pressed. The stand-in gets the `setMode` grant, the
 * picker and the card show `mode` (named `name`), and the next turn runs in the same process, in that mode.
 */
async function planApproveInto(ctx, before, mode, label, name) {
  const frame = await openTranscript(ctx);
  await chatHere(frame);
  for (const m of before === 'ask' ? ['plan'] : [before, 'plan']) {
    await pickChatOption(await transcript(ctx), 'mode', m);
    await waitFor(`the picker to say ${m}`, async () => (await pickerMode(ctx)) === m, 5_000);
  }
  const from = eventMark(ctx);
  await send(await transcript(ctx), 'Show me a plan card.');
  await waitEvent(ctx.s, ctx.id, 'plan-asked', undefined, 10_000);
  const card = '#chat-live .chat-permission.active';
  await (await transcript(ctx)).waitForSelector(`${card} button[data-plan-mode]`, { timeout: 10_000 });
  const buttons = await (await transcript(ctx)).$$eval(`${card} button[data-plan-mode]`, (bs) => bs.map((b) => `${b.dataset.planMode}:${b.classList.contains('primary')}:${b.textContent}`));
  assert(
    JSON.stringify(buttons.map((b) => b.split(':')[0]).sort()) === JSON.stringify(['acceptEdits', 'ask', 'auto']),
    `the card does not offer Auto, Accept edits and Ask me: ${buttons.join(', ')}`,
  );
  assert(buttons[0].startsWith(`${before}:true:`), `the main approve button is not the mode before Plan (${before}): ${buttons.join(', ')}`);
  assert(buttons.filter((b) => b.includes(':true:')).length === 1, `more than one main button: ${buttons.join(', ')}`);
  assert(/Keep planning/.test(await liveText(ctx)), 'no Keep planning on the card');
  // The logged call is in the transcript as a plan card too, hidden while the chat's own card stands for it (SA-228).
  const logged = '.conversation .logged-plan';
  await waitFor('the logged plan to reach the transcript', async () => (await (await transcript(ctx)).locator(logged).count()) === 1, 10_000);
  assert(!(await (await transcript(ctx)).isVisible(logged)), 'the logged plan shows while the chat card for it waits');
  const button = `${card} button[data-plan-mode="${mode}"]`;
  const text = await (await transcript(ctx)).$eval(button, (el) => el.textContent || '');
  assert(text.includes(label), `the ${mode} button says "${text}", not "${label}"`);
  await click(ctx, button);
  const answer = await waitEvent(ctx.s, ctx.id, 'plan-answered', undefined, 5_000);
  assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
  const grants = answer.updatedPermissions ?? [];
  assert(grants.length === 1 && grants[0].type === 'setMode' && grants[0].mode === mode && grants[0].destination === 'session', `the grants were ${JSON.stringify(grants)}`);
  await waitFor(`the picker to show ${name}`, async () => (await pickerMode(ctx)) === mode, 5_000);
  await waitFor('the card to say which mode it approved into', async () => new RegExp(`Plan approved: Claude goes on in ${name}`).test(await liveText(ctx)), 5_000);
  await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);
  // Once the result is logged and the chat's card has gone, the transcript's card shows the plan, approved.
  await waitFor('the logged plan to show as approved', async () => {
    const f = await transcript(ctx);
    return (await f.isVisible(logged)) && /Plan approved/.test(await f.locator(logged).innerText());
  }, 10_000);
  // The next turn runs in the same process, which reports the mode in its init: the picker stays on it.
  await send(await transcript(ctx), 'Say hello after the plan, quick reply.');
  await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed' && events(ctx.s, ctx.id).filter((x) => x.i >= from && x.event === 'turn-end').length >= 2, 15_000);
  assert((await pickerMode(ctx)) === mode, `the picker left ${name} after the next turn: ${await pickerMode(ctx)}`);
  const starts = events(ctx.s, ctx.id).filter((e) => e.i >= from && e.event === 'start');
  assert(starts.length === 1, `expected one process for both turns, got ${starts.length} starts`);
  assert(argAfter(starts[0].args, '--permission-mode') === 'plan', `the process started in ${argAfter(starts[0].args, '--permission-mode')}, not plan`);
  assert(!/may not be available/.test(await liveText(ctx)), 'a fallback notice although Claude Code took the mode');
}

const chatState = async (ctx) => (await transcript(ctx)).$eval('#chat-state', (el) => el.textContent || '');
/**
 * The Chat here controls as drawn (SA-213): the pickers in the box, the status row above it, and whether anything sits
 * outside where it belongs, wraps onto a second row, or is cut. `width` sets the message box's own width first, which is
 * what its container queries go by, as a split editor would.
 */
const composerLayout = async (ctx, width) =>
  (await transcript(ctx)).evaluate((width) => {
    const composer = document.getElementById('composer');
    if (width) composer.style.width = `${width}px`;
    const r = (el) => el.getBoundingClientRect();
    const shown = (el) => !!el && el.getClientRects().length > 0 && r(el).width > 0;
    const mid = (el) => r(el).top + r(el).height / 2;
    const within = (el, o) => r(el).left >= o.left - 0.5 && r(el).right <= o.right + 0.5 && r(el).top >= o.top - 0.5 && r(el).bottom <= o.bottom + 0.5;
    const box = document.querySelector('.composer-box');
    const b = r(box);
    const input = document.getElementById('composer-input');
    const send = document.getElementById('composer-send');
    const more = document.getElementById('composer-more');
    const chips = [...document.querySelectorAll('.chat-pick')].filter(shown);
    const tools = [...chips, send, more].filter(shown);
    const bar = document.getElementById('chat-bar');
    const row = [...bar.children].filter(shown);
    const state = document.getElementById('chat-state');
    return {
      composer: Math.round(r(composer).width),
      chips: chips.map((c) => {
        const label = c.querySelector('.chat-pick-label');
        return { id: c.id, width: Math.round(r(c).width), label: shown(label) ? label.textContent : '', cut: shown(label) && label.scrollWidth > label.clientWidth + 1, caret: shown(c.querySelector('.chat-pick-caret')), name: c.getAttribute('aria-label') || '', title: (c.dataset.tip || '').split('\n')[0] };
      }),
      chipsInBox: chips.length > 0 && chips.every((c) => box.contains(c) && within(c, b)),
      chipsLeftOfSend: chips.every((c) => r(c).right <= r(send).left),
      toolsOneRow: Math.max(...tools.map(mid)) - Math.min(...tools.map(mid)) <= 4,
      toolsInBox: tools.every((t) => within(t, b)),
      inputAbove: r(input).bottom <= Math.min(...tools.map((t) => r(t).top)) + 1,
      inputWide: r(input).width >= b.width - 40,
      send: { width: Math.round(r(send).width), text: send.textContent.trim() },
      barShown: shown(bar),
      barOneLine: row.length > 0 && Math.max(...row.map(mid)) - Math.min(...row.map(mid)) <= 4 && r(bar).height <= 32,
      barRowInside: row.every((el) => within(el, r(bar))),
      barAboveBox: r(bar).bottom <= b.top,
      barButtons: row.filter((el) => el.tagName === 'BUTTON').map((el) => el.id),
      state: { text: state.textContent, title: state.dataset.tip || '', oneLine: r(state).height <= 22 },
      noSpill: composer.scrollWidth <= composer.clientWidth + 1,
    };
  }, width);
/** Where an open menu sits against the message box: above it, and inside its left and right edges. */
const menuOverBox = async (ctx, selector) =>
  (await transcript(ctx)).evaluate((selector) => {
    const m = document.querySelector(selector).getBoundingClientRect();
    const b = document.querySelector('.composer-box').getBoundingClientRect();
    return { above: m.bottom <= b.top + 1, inside: m.left >= b.left - 0.5 && m.right <= b.right + 0.5, left: Math.round(m.left), height: Math.round(m.height) };
  }, selector);
/** Whether an editor's text (its `.view-lines`) shows `needle`: Monaco draws spaces as no-break spaces. */
const editorShows = (text, needle) => (text || '').replace(/ /g, ' ').includes(needle);
/**
 * The diff editor's right (modified) side: its last `.view-lines`. The original side comes first, and in the inline
 * view a narrow window gets, the removed lines' zone in between.
 */
const modifiedSide = (ctx) => ctx.page.locator('.monaco-diff-editor .view-lines').last();

// ---------- a new session in a chat tab (New Session, Chat Here) ----------

const NEW_CHAT_TITLE = 'New Session, Chat Here (Claude Code)';
/** The position in the events file now, so a scenario sees only what came after it. */
const eventMark = (ctx) => (events(ctx.s).at(-1)?.i ?? -1) + 1;
/** Every Claude Code session log in the sandbox, sorted. */
const claudeLogs = (ctx) => {
  const projects = path.join(ctx.s.claudeConfig, 'projects');
  return readdirSync(projects, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.jsonl') && !f.includes('subagents'))
    .sort();
};
/** How many of the page's user messages, logged or pending, show `text`. */
const userBubbles = async (ctx, text) => (await transcript(ctx)).evaluate((t) => [...document.querySelectorAll('.msg.user')].filter((m) => (m.textContent || '').includes(t)).length, text);
/** The tab of a new session not started yet: its page's session key is the stand-in's, `claude:new-…`. */
const newSessionTab = (ctx) => frameWith(ctx.page, 'body[data-session^="claude:new-"] #composer', 'the new session tab');
/** New Session, Chat Here for GitHub Copilot CLI (SA-336), in the Command Palette and the Sessions view's … menu. */
const NEW_COPILOT_CHAT_TITLE = 'New Session, Chat Here (GitHub Copilot CLI)';
/** The tab of a new Copilot CLI session not started yet: its page's session key is the stand-in's, `copilot-cli:new-…`. */
const newCopilotSessionTab = (ctx) => frameWith(ctx.page, 'body[data-session^="copilot-cli:new-"] #composer', 'the new Copilot CLI session tab');

// ---------- the Sessions view's … menu (SA-208) ----------

const NEW_CHAT_MODE_TITLE = 'Permission Mode for New Chats';
/**
 * The Sessions view's header, in the side bar. With the Agent Vault view beside it, each view has a header of its own
 * and the side bar's title "…" is the container's menu, listing the two views (SA-455).
 */
const sessionsHeader = (page) => page.locator('.part.sidebar .pane-header').filter({ has: page.locator('h3.title', { hasText: /^\s*Sessions\s*$/ }) }).first();
/**
 * Shows the sidebar with the Agent Vault view collapsed, as in a new window, for a scenario that makes the window short.
 * The first scenario to set a vault folder leaves that view open. Beside it, in a window 480 px high, the list of sessions
 * gets 43 px, less than one card (SA-579).
 */
async function collapseVaultView(ctx) {
  await sidebar(ctx);
  const header = ctx.page.locator('.part.sidebar .pane-header').filter({ has: ctx.page.locator('h3.title', { hasText: /^\s*Agent Vault\s*$/ }) }).first();
  const expanded = async () => (await header.getAttribute('aria-expanded')) === 'true';
  if (!(await expanded())) return;
  await header.click();
  await waitFor('the Agent Vault view to collapse', async () => !(await expanded()), 5_000);
}
/**
 * The Sessions view's … (More Actions) button: in its own header, which VS Code shows only while the pointer is over
 * the view or it has focus, so it is hovered first. If VS Code ever shows the Sessions view alone, its actions move
 * into the side bar's title, and the button is taken from there.
 */
async function viewMenuButton(page) {
  const header = sessionsHeader(page);
  if (await header.count()) {
    await header.hover();
    return header.locator('.actions a.action-label.codicon-toolbar-more').first();
  }
  return page.locator('.part.sidebar .title-actions a.action-label.codicon-toolbar-more').first();
}
/** The rows of the menu showing, top to bottom: each item's label, and `---` for a separator. */
const menuRows = (page) =>
  page.locator('.monaco-menu .actions-container').first().evaluate((ul) =>
    [...ul.children].map((li) =>
      li.querySelector('.separator') || li.classList.contains('separator') ? '---' : (li.querySelector('.action-label')?.textContent || '').trim(),
    ),
  );
/** Opens the Sessions view's … menu and returns its rows (see menuRows); the menu stays open. */
async function openViewMenu(ctx) {
  await sidebar(ctx);
  await (await viewMenuButton(ctx.page)).click();
  await ctx.page.locator('.monaco-menu .action-item').first().waitFor({ state: 'visible', timeout: 10_000 });
  return menuRows(ctx.page);
}
/** Picks `label` in the … menu (see clickMenuItem). */
async function viewMenuPick(ctx, label) {
  await openViewMenu(ctx);
  const item = ctx.page.locator('.monaco-menu .action-item').filter({ has: ctx.page.locator('.action-label', { hasText: new RegExp(`^\\s*${label}\\s*$`) }) }).first();
  await clickMenuItem(item, { what: `"${label}" in the Sessions view's … menu` });
}
/** The rows of the picker showing: label, description, detail, and whether it is the one Enter picks. */
const quickPickRows = (page) =>
  page.locator('.quick-input-list .monaco-list-row').evaluateAll((rows) =>
    rows.map((r) => ({
      label: (r.querySelector('.label-name')?.textContent || '').replace(/\s+/g, ' ').trim(),
      description: (r.querySelector('.label-description')?.textContent || '').replace(/\s+/g, ' ').trim(),
      // The detail is the row's second line, an icon label of its own.
      detail: (r.querySelector('.quick-input-list-label-meta, .quick-input-list-detail')?.textContent || '').replace(/\s+/g, ' ').trim(),
      text: (r.textContent || '').replace(/\s+/g, ' ').trim(),
      focused: r.classList.contains('focused'),
    })),
  );
const quickPickTitle = async (page) => ((await page.locator('.quick-input-widget .quick-input-title').first().textContent({ timeout: 1_000 }).catch(() => '')) || '').trim();

// ---------- Claude Code's own settings (SA-86) ----------

/**
 * Runs `fn` with project settings in the sandbox's work folder that set a mode, a model and an effort (or `settings`),
 * then removes them, so no other scenario sees them. The stand-in reads the same file when it gets no flag for them.
 */
async function withProjectSettings(ctx, fn, settings = { permissions: { defaultMode: 'acceptEdits' }, model: 'haiku', effortLevel: 'low' }) {
  const dir = path.join(ctx.s.work, '.claude');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'settings.json');
  writeFileSync(file, JSON.stringify(settings));
  try {
    await fn();
  } finally {
    rmSync(file, { force: true });
  }
}
/**
 * A scenario's `log`: the harness's default seeded session (one prompt, one reply, no mode or effort recorded), but
 * with the reply on `model`. A scenario about the settings' defaults seeds its session on the settings' model, so the
 * pickers do not start on a different model the session last used (SA-312) and the settings' defaults still show.
 * `effort`, when given, is the level the reply ran at.
 */
const seededOn = (model, prompt, effort) => ({ id, cwd }) => {
  const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: id, version: '2.1.332', gitBranch: 'main' };
  const at = (ms) => new Date(Date.now() - 86_400_000 + ms).toISOString();
  const u1 = `${id.slice(0, 8)}-0000-4000-8000-000000000001`;
  const u2 = `${id.slice(0, 8)}-0000-4000-8000-000000000002`;
  const records = [
    { parentUuid: null, ...common, type: 'user', message: { role: 'user', content: prompt }, uuid: u1, timestamp: at(0) },
    {
      parentUuid: u1,
      ...common,
      type: 'assistant',
      message: { model, id: `msg_seed_${id.slice(-4)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Ready when you are.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 5 } },
      ...(effort ? { effort } : {}),
      uuid: u2,
      timestamp: at(2000),
    },
  ];
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
};
/**
 * Runs `fn` with user settings, `<CLAUDE_CONFIG_DIR>/settings.json`, that set Auto and nothing else, as a user's
 * `~/.claude/settings.json` does with no project settings in the folder (SA-207); then removes them.
 */
async function withUserAutoSettings(ctx, fn) {
  const file = path.join(ctx.s.claudeConfig, 'settings.json');
  writeFileSync(file, JSON.stringify({ permissions: { defaultMode: 'auto' } }));
  try {
    await fn();
  } finally {
    rmSync(file, { force: true });
  }
}
/**
 * A picker as it shows now, in one read: its chip fields and its tooltip text come from the same screen. Two reads (as
 * chatPicker then chatPickerText do) can straddle a model switch and mix two screens.
 */
const chatPickerShown = async (frame, which) => {
  const p = await chatPicker(frame, which);
  return { ...p, text: p.title.split('\n')[0].replace(/^[^:]*: /, '') };
};
/** The permission-mode picker's entry as its tooltip names it, with its note ("Auto (Claude Code default)"). */
const modeOptionText = async (ctx) => chatPickerText(await transcript(ctx), 'mode');
/**
 * Before the first message, the three pickers show what the project settings give: the chip its short name only, and
 * the tooltip and the open list marked as Claude Code's default (SA-212).
 */
async function expectSettingsPickers(frame) {
  const shown = async (which) => ({ ...(await chatPicker(frame, which)), text: await chatPickerText(frame, which) });
  const picked = { mode: await shown('mode'), model: await shown('model'), effort: await shown('effort') };
  const expect = { mode: ['acceptEdits', 'Accept edits'], model: ['', 'Haiku'], effort: ['', 'Low'] };
  for (const [which, [value, label]] of Object.entries(expect)) {
    const p = picked[which];
    assert(p.value === value && p.label === label && p.text === `${label} (Claude Code default)`, `the ${which} picker shows ${JSON.stringify(p)}`);
    const selected = (await chatPickerEntries(frame, which)).find((e) => e.selected);
    assert(selected?.text === `${label} (Claude Code default)`, `the ${which} picker's list marks ${JSON.stringify(selected)}`);
  }
  assert(/settings\.json/.test(picked.mode.title), `the mode picker does not say where it came from: ${picked.mode.title}`);
}
/** A process left the mode, model and effort to Claude Code's settings: none of the three flags. */
function expectNoFlags(start) {
  for (const flag of ['--permission-mode', '--model', '--effort']) {
    assert(!start.args.includes(flag), `started with ${flag}: ${start.args.join(' ')}`);
  }
}

// ---------- an API-billed login's spend on the Plan usage line (SA-160) ----------

/** While this file is there, the stand-in's get_usage answers as an API-billed login's does. */
const apiBillingFile = (ctx) => path.join(ctx.s.claudeConfig, 'e2e-api-billing');

/** The Plan usage line and the top bar's item as the page draws them, for an API-billed login or a plan. */
const usageLine = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    const box = document.getElementById('limits');
    const strip = document.getElementById('strip-limits');
    const month = box?.querySelector('.limit[data-window="month"]');
    const icon = box?.querySelector('.limits-title .codicon');
    return {
      title: box?.querySelector('.limits-title')?.textContent.trim() || '',
      /** The kind of login detected, and the title's tooltip saying why the line shows spend (SA-160). */
      kind: box?.querySelector('.limits-kind')?.textContent.trim() || '',
      why: box?.querySelector('.limits-title')?.dataset.tip || '',
      source: month?.querySelector('.limit-source')?.textContent.trim() || '',
      /** The line's parts, as their text. */
      parts: box ? [...box.children].map((el) => el.textContent.trim().replace(/\s+/g, ' ')) : [],
      amount: month?.querySelector('.limit-amount')?.textContent || '',
      pct: month?.querySelector('.limit-pct')?.textContent || '',
      level: month ? month.className.replace('limit', '').trim() : '',
      bar: month?.querySelector('.meter span')?.style.width,
      reset: month?.querySelector('.limit-reset')?.textContent || '',
      tip: month?.dataset.tip || '',
      setLimit: !!box?.querySelector('#spend-limit-set'),
      checkNow: !!box?.querySelector('#limits-check'),
      five: box?.querySelector('.limit[data-window="five_hour"] .limit-pct')?.textContent,
      height: box ? box.getBoundingClientRect().height : 0,
      iconSize: icon ? getComputedStyle(icon).fontSize : '',
      empty: !!box?.classList.contains('empty'),
      strip: strip && !strip.hidden ? { text: strip.textContent.trim(), level: strip.className } : undefined,
    };
  });

// ---------- a plan's extra usage on the Plan usage line (SA-161) ----------

/** While this file says `on` or `off`, the stand-in's plan get_usage replies carry the extra usage blocks so. */
const extraUsageFile = (ctx) => path.join(ctx.s.claudeConfig, 'e2e-extra-usage');

/** The Plan usage line's rows in order, its Extra usage row, and the top bar's item, as the page draws them. */
const planLine = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    const box = document.getElementById('limits');
    const strip = document.getElementById('strip-limits');
    const extra = box?.querySelector('.limit[data-window="extra"]');
    return {
      title: box?.querySelector('.limits-title')?.textContent.trim() || '',
      rows: box ? [...box.querySelectorAll('.limit')].map((el) => el.dataset.window) : [],
      parts: box ? [...box.children].map((el) => el.textContent.trim().replace(/\s+/g, ' ')) : [],
      five: box?.querySelector('.limit[data-window="five_hour"] .limit-pct')?.textContent,
      week: box?.querySelector('.limit[data-window="seven_day"] .limit-pct')?.textContent,
      extra: extra && {
        label: extra.querySelector('.limit-label')?.textContent || '',
        pct: extra.querySelector('.limit-pct')?.textContent || '',
        amount: extra.querySelector('.limit-amount')?.textContent || '',
        reset: extra.querySelector('.limit-reset')?.textContent || '',
        level: extra.className.replace(/\b(limit|extra)\b/g, '').trim(),
        bar: extra.querySelector('.meter span')?.style.width,
        tip: extra.dataset.tip || '',
      },
      checking: !!box?.querySelector('#limits-check')?.disabled,
      strip: strip && !strip.hidden ? { text: strip.textContent.trim(), level: strip.className } : undefined,
    };
  });

// ---------- a per-model weekly limit on the Plan usage line (SA-162) ----------

/** While this file says `on` or `none`, the stand-in's plan get_usage replies carry one per-model weekly limit or none. */
const modelScopedFile = (ctx) => path.join(ctx.s.claudeConfig, 'e2e-model-scoped');
/** The stand-in's per-model limit's row, keyed by the name its reply gives the model. */
const MODEL_ROW = 'model:Stand-in Opus';

/** The Plan usage line's rows in order, its per-model row, and the top bar's item, as the page draws them. */
const modelRow = async (ctx) =>
  (await transcript(ctx)).evaluate((id) => {
    const box = document.getElementById('limits');
    const strip = document.getElementById('strip-limits');
    const row = box ? [...box.querySelectorAll('.limit')].find((el) => el.dataset.window === id) : undefined;
    return {
      rows: box ? [...box.querySelectorAll('.limit')].map((el) => el.dataset.window) : [],
      five: box?.querySelector('.limit[data-window="five_hour"] .limit-pct')?.textContent,
      week: box?.querySelector('.limit[data-window="seven_day"] .limit-pct')?.textContent,
      row: row && {
        label: row.querySelector('.limit-label')?.textContent || '',
        pct: row.querySelector('.limit-pct')?.textContent || '',
        reset: row.querySelector('.limit-reset')?.textContent || '',
        level: row.className,
        bar: row.querySelector('.meter span')?.style.width,
        tip: row.dataset.tip || '',
      },
      strip: strip && !strip.hidden ? { text: strip.textContent.trim(), level: strip.className } : undefined,
    };
  }, MODEL_ROW);

/**
 * What a monthly row should say about its reset (SA-185): 00:00 UTC on the 1st of next month, in the page's own time
 * and locale with the day and the time, as "resets Dec 31, 5:00 PM". Worked out here from the date, not from
 * media/resetText.js, so a page that resets at local midnight, or leaves out the time, does not match.
 */
const monthResetShown = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    const d = new Date();
    const at = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
    return `resets ${at.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  });

/**
 * Picks Chat here on the session's open transcript, on the frame found again on each try: the page can be rebuilt (a
 * new frame) under a frame just found, and a `$eval` on that one fails with "Cannot find context with specified id"
 * (SA-243). A try that picked it already finds the chat bar showing and stops there.
 */
const chatHereAgain = (ctx) =>
  waitFor(
    'Chat here on the transcript',
    async () => {
      await chatHere(await transcript(ctx));
      return true;
    },
    40_000,
    250,
  );

/**
 * The login is a subscription again (the stand-in's file gone): a `limits` turn's figures bring the plan line back in
 * place of the spend, and leave the window as the other scenarios expect it. The session's transcript is open already.
 *
 * The stored billing outlives the scenario (globalState), so until this has run every later transcript shows the
 * spend: an `api-spend-` scenario that stopped before it once failed `plan-extra-usage` after it with "API spend · API
 * key" where the Plan usage line should be (SA-243). The `api-spend-` scenarios run it in a `finally`.
 */
async function backToPlan(ctx) {
  // The tab is not opened again from the sidebar: that rebuilds its page (a new frame) while the frame found right
  // after the click is still the old one, and chatHere's $eval on it failed with "Cannot find context with specified
  // id" (SA-243).
  await chatHereAgain(ctx);
  // The page may be rebuilt (a new frame), so a send that finds its frame gone is tried again on the new one. Sent
  // during a reply, it waits for that reply and then runs as the next turn.
  await waitFor(
    'the message to be sent',
    async () => {
      try {
        await send(await transcript(ctx), 'Show the usage limits, quick reply.');
        return true;
      } catch {
        return false;
      }
    },
    10_000,
  );
  await waitFor('the plan line to come back', async () => {
    const s = await usageLine(ctx);
    return s.title === 'Plan usage' && !!s.five;
  }, 30_000);
  assert(!(await usageLine(ctx)).amount, 'the spend is still on the line');
  await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 30_000);
}

/** Waits until part of the reply has streamed into the pending part, and the turn is still running. */
async function midReply(ctx) {
  await waitFor('the reply to start streaming in', async () => (await liveText(ctx)).includes(FIRST_LINE));
  if (events(ctx.s, ctx.id).some((e) => e.event === 'turn-end')) {
    throw new Error('the turn had already ended: the stand-in reply is too quick for this check');
  }
}

/**
 * A slow reply that holds after FIRST_LINE until `releaseReply` (SA-384): a scenario that acts while Claude replies
 * sends it, so however slowly the window takes its steps, the reply is still running when they are done. A Stop needs
 * no release: the interrupt ends the hold at once.
 */
const HELD_REPLY = 'Tell me twelve lines, until released.';

/** Notes each message that plays the entrance animation from here on, for risen. */
async function watchRises(ctx) {
  await (await transcript(ctx)).evaluate(() => {
    window.__rises = [];
    document.addEventListener('animationstart', (e) => {
      if (e.animationName === 'rise') window.__rises.push(e.target.textContent.trim().slice(0, 200));
    });
  });
}

/**
 * The logged messages that played the entrance animation since watchRises, by the start of their text. A page drawn anew
 * meanwhile has lost the watch, so the messages marked for the animation count too.
 */
const risen = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    const marked = [...document.querySelectorAll('.conversation .msg.new')].map((m) => m.textContent.trim().slice(0, 200));
    return [...new Set([...(window.__rises ?? []), ...marked])];
  });

/**
 * Lets the session's held turn go on (a slow reply's next lines, or a long tool's result), once the scenario is in
 * position, and waits until the stand-in has taken the release. Only a turn held since the last release counts. A
 * Copilot CLI tab's stand-in looks for the file in its own home (`dir: ctx.s.copilot`, SA-470).
 */
async function releaseReply(ctx, dir = ctx.s.claudeConfig) {
  const since = events(ctx.s, ctx.id).findLast((e) => e.event === 'reply-released')?.i ?? -1;
  await waitEvent(ctx.s, ctx.id, 'reply-held', (e) => e.i > since, 10_000);
  writeFileSync(path.join(dir, `e2e-release-${ctx.id}`), '');
  await waitEvent(ctx.s, ctx.id, 'reply-released', (e) => e.i > since, 10_000);
}


// ---------- a message sent while an ended chat finishes its reply ----------

const WAITING_PILL = 'waits for the previous reply to finish';
const composerText = async (ctx) => (await transcript(ctx)).$eval('#composer-input', (el) => el.value);
/** Whether the message box's `/` menu is showing; its rows (`/name` and the kind tag); the active row's name. */
const slashOpen = async (ctx) => (await transcript(ctx)).$eval('#slash-menu', (el) => !el.hidden);
const slashRows = async (ctx) =>
  (await transcript(ctx)).$$eval('#slash-menu .slash-item', (els) => els.map((el) => ({ name: el.querySelector('.slash-name')?.textContent || '', kind: el.querySelector('.slash-kind')?.textContent || '' })));
const slashActive = async (ctx) => (await transcript(ctx)).$eval('#slash-menu', (el) => el.querySelector('.slash-item.active .slash-name')?.textContent || '');
/** Whether the message box's `@` menu is showing; its rows' paths; the active row's path. */
const mentionOpen = async (ctx) => (await transcript(ctx)).$eval('#mention-menu', (el) => !el.hidden);
const mentionRows = async (ctx) => (await transcript(ctx)).$$eval('#mention-menu .slash-item', (els) => els.map((el) => el.dataset.path));
const mentionActive = async (ctx) => (await transcript(ctx)).$eval('#mention-menu', (el) => el.querySelector('.slash-item.active')?.dataset.path || '');
/** The menu's line saying its rows are another folder's (SA-187), or '' when it has none. */
const slashFoot = async (frame) => frame.$eval('#slash-menu', (el) => el.querySelector('.slash-foot')?.textContent || '');
/** A row's description (else Chat here's note) and kind tag, by its `/name`; null when the menu does not show it. */
const slashRow = async (frame, name) =>
  frame.$$eval(
    '#slash-menu .slash-item',
    (els, name) => {
      const el = els.find((e) => e.querySelector('.slash-name')?.textContent === name);
      return el ? { note: el.querySelector('.slash-note')?.textContent ?? null, kind: el.querySelector('.slash-kind')?.textContent ?? null } : null;
    },
    name,
  );
/** The `/` menu's probes (SA-187): their events carry no session, so they are read from all of them. */
const probeEvents = (ctx, from) => events(ctx.s).filter((e) => e.i >= from && e.event.startsWith('commands-probe-'));
/**
 * A folder Chat here has never listed commands in: `unseen-<name>` in the work folder. Inside the window's workspace
 * folder, its group in the sidebar starts expanded, so its card can be clicked; its list is its own, not the work
 * folder's. A session logged there (unseenFolderLog) and these skill folders, which tell its skills from its commands.
 */
const unseenFolder = (work, name) => path.join(work, `unseen-${name}`);
function makeUnseenFolder(ctx, name) {
  const dir = unseenFolder(ctx.s.work, name);
  for (const skill of ['e2e-skill', 'e2e-skill-notes']) {
    mkdirSync(path.join(dir, '.claude', 'skills', skill), { recursive: true });
    writeFileSync(path.join(dir, '.claude', 'skills', skill, 'SKILL.md'), `---\nname: ${skill}\ndescription: Synthetic skill for the e2e run.\n---\nSay hello.\n`);
  }
  return dir;
}
/** A two-record session log whose records name the unseen folder as their cwd. */
const unseenFolderLog =
  (name, prompt) =>
  ({ id, cwd }) => {
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd: unseenFolder(cwd, name), sessionId: id, version: '2.1.332', gitBranch: 'main' };
    const u1 = `${id.slice(0, 8)}-0000-4000-8000-000000000001`;
    const records = [
      { parentUuid: null, ...common, type: 'user', message: { role: 'user', content: prompt }, uuid: u1, timestamp: new Date(dayAgo).toISOString() },
      {
        parentUuid: u1,
        ...common,
        type: 'assistant',
        message: { model: 'claude-stand-in', id: `msg_seed_${id.slice(-4)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Ready when you are.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 5 } },
        uuid: `${id.slice(0, 8)}-0000-4000-8000-000000000002`,
        timestamp: new Date(dayAgo + 2000).toISOString(),
      },
    ];
    return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  };
/** Whether `dir` is the sandbox's work folder, the one folder a new session starts in. */
const isWork = (ctx, dir) => path.resolve(dir).toLowerCase() === path.resolve(ctx.s.work).toLowerCase();

/**
 * File: New Untitled Text File, to put another editor in front. The palette fuzzy-matches, and lists File: Compare New
 * Untitled Text Files above it, so Enter would open an untitled compare. The row of the typed command is clicked
 * instead, so exactly one untitled file opens (SA-385).
 */
async function openUntitledFile(ctx) {
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type('File: New Untitled Text File');
  const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'File: New Untitled Text File' }).filter({ hasNotText: 'Compare' }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
}

/**
 * Developer: Restart Extension Host, then waits for the sidebar to be drawn again. The extension forgets what it
 * keeps in memory, as a new window would, and keeps what it stored (globalState).
 */
async function restartExtensionHost(ctx) {
  const before = await sidebar(ctx);
  await openCommandPalette(ctx.page);
  await ctx.page.keyboard.type('Developer: Restart Extension Host');
  const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Restart Extension Host' }).first();
  await row.waitFor({ state: 'visible', timeout: 10_000 });
  await row.click();
  await waitFor('the old sidebar to go', () => before.isDetached(), 30_000);
  await sidebar(ctx);
}

/**
 * New Session, Chat Here from the sidebar, then `/e2e` before the first message: the work folder's skills and
 * commands, with descriptions, from exactly one probe in the work folder (SA-191). The probe runs at most once per folder
 * in a window (SA-193), so when an earlier scenario's `/` already probed the work folder, the extension host is
 * restarted first, as a new window would start. The probe's reply has a plugin's skill and command: the skill is
 * tagged skill before any message, from the plugin's folders. Nothing starts a chat or writes a session.
 */
async function newSessionSlashMenu(ctx) {
  if (probeEvents(ctx, 0).some((e) => e.event === 'commands-probe-start' && isWork(ctx, e.cwd))) {
    await restartExtensionHost(ctx);
  }
  const from = eventMark(ctx);
  const sessionFiles = claudeLogs(ctx);
  await sidebar(ctx);
  await ctx.page.locator(`.part.sidebar .action-label[aria-label^="${NEW_CHAT_TITLE}"]`).first().click();
  const frame = await newSessionTab(ctx);
  await frame.click('#composer-input');
  await ctx.page.keyboard.type('/e2e');
  // The plugin's skill is in the probe's reply only: neither a chat's list nor one stored has it.
  await waitFor("the plugin's skill in the new tab's menu", async () => !!(await slashRow(await newSessionTab(ctx), '/e2e-plugin:e2e-plugin-skill')), 10_000);
  const g = await newSessionTab(ctx);
  const pluginSkill = await slashRow(g, '/e2e-plugin:e2e-plugin-skill');
  assert(pluginSkill.kind === 'skill' && pluginSkill.note === '(e2e-plugin) Synthetic plugin skill for the e2e run.', `the plugin skill row: ${JSON.stringify(pluginSkill)}`);
  const pluginCmd = await slashRow(g, '/e2e-plugin:e2e-plugin-cmd');
  assert(pluginCmd?.kind === 'command', `the plugin command row: ${JSON.stringify(pluginCmd)}`);
  const skill = await slashRow(g, '/e2e-skill');
  assert(skill?.kind === 'skill' && skill.note === 'Synthetic skill for the e2e run. (project)', `the skill row: ${JSON.stringify(skill)}`);
  assert((await slashRow(g, '/e2e-command'))?.kind === 'command', 'the command is missing');
  // A skill claude.ai syncs is in the probe's reply under its bare name, and its `anthropic-skills:` alias marks it.
  const synced = await slashRow(g, '/e2e-synced-skill');
  assert(synced?.kind === 'skill', `the synced skill row: ${JSON.stringify(synced)}`);
  assert(!(await slashFoot(g)), 'the menu says it is not confirmed');
  // Exactly one probe, in the work folder, and it has exited.
  const started = probeEvents(ctx, from).filter((e) => e.event === 'commands-probe-start');
  assert(started.length === 1, `${started.length} probes started`);
  assert(isWork(ctx, started[0].cwd), `the probe ran in ${started[0].cwd}`);
  await waitFor('the probe to exit', () => probeEvents(ctx, from).some((e) => e.event === 'commands-probe-exit'), 10_000);
  assert(!probeEvents(ctx, from).some((e) => e.event === 'commands-probe-unexpected'), 'the probe was sent something other than initialize and get_settings');
  assert(!events(ctx.s).some((e) => e.i >= from && e.event === 'start'), 'the menu started Claude Code');
  assert(JSON.stringify(claudeLogs(ctx)) === JSON.stringify(sessionFiles), 'a session log was written');
  await g.fill('#composer-input', '');
}

/**
 * A plugin installed for the user as Claude Code keeps one under CLAUDE_CONFIG_DIR (docs/dev/claude-stream-json.md
 * section 18): `plugins/installed_plugins.json` naming its folder in `plugins/cache`, which has its manifest, one skill
 * folder and one command file. Returns the `plugins` folder, for the scenario to remove.
 */
function installE2ePlugin(ctx) {
  const plugins = path.join(ctx.s.claudeConfig, 'plugins');
  const dir = path.join(plugins, 'cache', 'e2e-market', 'e2e-plugin', '1.0.0');
  mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'e2e-plugin', description: 'Synthetic plugin for the e2e run.', version: '1.0.0' }));
  mkdirSync(path.join(dir, 'skills', 'e2e-plugin-skill'), { recursive: true });
  writeFileSync(path.join(dir, 'skills', 'e2e-plugin-skill', 'SKILL.md'), '---\nname: e2e-plugin-skill\ndescription: Synthetic plugin skill for the e2e run.\n---\nSay hello.\n');
  mkdirSync(path.join(dir, 'commands'), { recursive: true });
  writeFileSync(path.join(dir, 'commands', 'e2e-plugin-cmd.md'), '---\ndescription: Synthetic plugin command for the e2e run.\n---\nSay hello.\n');
  const installed = { version: 2, plugins: { 'e2e-plugin@e2e-market': [{ scope: 'user', installPath: dir, version: '1.0.0', installedAt: new Date().toISOString(), lastUpdated: new Date().toISOString() }] } };
  writeFileSync(path.join(plugins, 'installed_plugins.json'), JSON.stringify(installed, null, 2));
  return plugins;
}

/** While this file is there, the stand-in started as the `/` menu's probe exits with an error before answering. */
const probeFailFile = (ctx) => path.join(ctx.s.claudeConfig, 'e2e-commands-probe-fail');

/** Files for the `@` menu in the sandbox's work folder, every session's folder: one with a space in its path. */
function writeMentionFiles(ctx) {
  mkdirSync(path.join(ctx.s.work, 'mention docs'), { recursive: true });
  writeFileSync(path.join(ctx.s.work, 'mention docs', 'spaced name.txt'), 'Synthetic file for the @ menu.\n');
  writeFileSync(path.join(ctx.s.work, 'mention-notes.md'), 'Synthetic notes for the @ menu.\n');
}
const sendLabel = async (ctx) => (await transcript(ctx)).$eval('#composer-send span', (el) => el.textContent || '');
/** The text of each message in the pending part marked as waiting for the ended chat. */
const waitingShown = async (ctx) => (await transcript(ctx)).$$eval('#chat-live .chat-pending.waiting', (els) => els.map((el) => el.textContent || ''));

/**
 * Starts a slow reply in Chat here and presses End chat during it; returns once the bar says it is finishing. By
 * default the reply is held (HELD_REPLY), so the scenario calls `releaseReply` when it wants the reply to finish.
 */
async function endMidReply(ctx, message = HELD_REPLY) {
  const frame = await openTranscript(ctx);
  await chatHere(frame);
  await send(frame, message);
  await midReply(ctx);
  await click(ctx, '#chat-end');
  await waitFor('the chat bar to say the reply is finishing', async () => /Chat ended: Claude is finishing/.test(await chatState(ctx)), 5_000);
}

/** Sends `text` while the ended chat finishes (Enter, or the Send button); waits until the box has emptied and the message shows as waiting. */
async function sendWhileFinishing(ctx, text, { button = false } = {}) {
  const frame = await transcript(ctx);
  if (button) {
    await frame.fill('#composer-input', text);
    await frame.click('#composer-send');
  } else {
    await send(frame, text);
  }
  await waitFor(`"${text}" to show as waiting`, async () => (await waitingShown(ctx)).some((t) => t.includes(text) && t.includes(WAITING_PILL)), 5_000);
  await waitFor('the message box to empty', async () => (await composerText(ctx)) === '', 5_000);
  assert(!events(ctx.s, ctx.id).some((e) => e.event === 'exit'), 'the ended chat had already exited: the stand-in reply is too quick for this check');
}

/** The messages that started turns after the first chat process had exited, in order. */
function turnsAfterExit(ctx) {
  const ev = events(ctx.s, ctx.id);
  const exit = ev.find((e) => e.event === 'exit');
  return exit ? ev.filter((e) => e.event === 'turn-start' && e.i > exit.i).map((e) => e.text) : [];
}

/** Waits until the first chat process has exited and a new one has started a turn for each of `texts`, in order. */
async function newChatGets(ctx, texts, timeout = 30_000) {
  const exit = await waitEvent(ctx.s, ctx.id, 'exit', undefined, 30_000);
  await waitFor(`a new chat to get ${texts.map((t) => `"${t}"`).join(', ')}`, () => turnsAfterExit(ctx).length >= texts.length, timeout);
  const got = turnsAfterExit(ctx);
  assert(JSON.stringify(got) === JSON.stringify(texts), `the new chat got ${JSON.stringify(got)}, not ${JSON.stringify(texts)}`);
  const starts = events(ctx.s, ctx.id).filter((e) => e.event === 'start');
  assert(starts.length === 2 && starts[1].i > exit.i, `expected one new chat process after the first had exited, saw ${starts.length} starts`);
  assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && texts.includes(e.text) && e.i < exit.i), 'a waiting message reached the ended chat');
  await waitFor('the waiting marker to go away', async () => (await waitingShown(ctx)).length === 0, 10_000);
}

/**
 * Checks that the message never went anywhere. Nothing happens when it works, so this has to give a wrongly started
 * chat time to show up (a new stand-in records `start` within about a second of being spawned) before looking.
 */
async function neverSent(ctx, text) {
  await new Promise((r) => setTimeout(r, 3_000));
  const ev = events(ctx.s, ctx.id);
  assert(ev.filter((e) => e.event === 'start').length === 1, 'a new chat started');
  assert(!ev.some((e) => e.event === 'turn-start' && e.text === text), `"${text}" was sent`);
}

/**
 * Resume or Open in Claude Code Chat, from the sidebar's right-click menu or the transcript's top bar, while a message
 * waits for the ended chat: the "still replying" modal, then Wait for the Reply or Stop It Now. The waiting message
 * goes back to the box and no new chat starts; the session opens elsewhere once the chat process has exited.
 */
function letGoWhileWaiting({ name, prompt, from, open, choice }) {
  const terminal = open === 'resume';
  return {
    name,
    prompt,
    async run(ctx) {
      const text = `Hold this until the old chat is done (${name}).`;
      await endMidReply(ctx);
      await sendWhileFinishing(ctx, text);
      if (from === 'sidebar') {
        await sidebarMenu(ctx, terminal ? 'Resume Session' : 'Open in Claude Code Chat');
      } else {
        await click(ctx, terminal ? '[data-cmd="resume"]' : '[data-cmd="openInClaudeCode"]');
      }
      const box = await modal(ctx, 'Claude is still replying');
      await box.locator('.monaco-button', { hasText: choice === 'wait' ? 'Wait for the Reply' : 'Stop It Now' }).click();
      await waitFor('the waiting message to come back to the box', async () => (await composerText(ctx)) === text, 5_000);
      assert((await waitingShown(ctx)).length === 0, 'the message still shows as waiting after going back to the box');
      if (choice === 'wait') {
        await releaseReply(ctx);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'interrupt'), 'Wait for the Reply interrupted it');
      } else {
        await waitEvent(ctx.s, ctx.id, 'interrupt', undefined, 5_000);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'interrupted', 5_000);
      }
      const exit = await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      const opened = await waitEvent(ctx.s, ctx.id, terminal ? 'terminal-resume' : 'claude-code-open', undefined, 20_000);
      assert(exit.i < opened.i, `the session opened ${terminal ? 'in the terminal' : 'in the Claude Code chat'} before the chat process had exited`);
      await neverSent(ctx, text);
      assert((await composerText(ctx)) === text, 'the message left the box again');
    },
  };
}

// ---------- a message for a running subagent (SA-279) ----------

/** A subagent run's tab, by its agent id. */
const runFrame = (ctx, agentId) => frameWith(ctx.page, `body.subagent-run[data-session*="${ctx.id}#${agentId}"]`, `the run of ${agentId}`);

/** Clicks Open run on the subagent's block in the session's transcript, once it shows, and returns the run's tab. */
async function openRun(ctx, agentId) {
  const button = `.conversation .subagent-open[data-arg="${agentId}"]`;
  await waitFor(`Open run on the block of ${agentId}`, async () => !!(await (await transcript(ctx)).$(button)), 15_000);
  await click(ctx, button);
  return runFrame(ctx, agentId);
}

/** The run's message box as its page shows it. */
const runBox = async (ctx, agentId) =>
  (await runFrame(ctx, agentId)).evaluate(() => {
    const shown = (id) => {
      const el = document.getElementById(id);
      return el && !el.hidden ? el.textContent || '' : '';
    };
    return {
      disabled: document.getElementById('run-message-input').disabled,
      sendDisabled: document.getElementById('run-message-send').disabled,
      value: document.getElementById('run-message-input').value,
      help: shown('run-message-help'),
      reason: shown('run-message-reason'),
      status: shown('run-message-status'),
    };
  });

/**
 * Clicks the Session details toggle until the panel is `open` (or shut). A page drawn anew (a running subagent's log
 * growing, say) can take the frame away mid-click, and Playwright then fails with "Frame was detached" (SA-470). A new
 * page starts with the panel shut, so the state is read again on the page now in front, and the toggle is clicked
 * only when it is not yet as wanted.
 */
async function setSide(ctx, open) {
  const gone = /Frame (was|has been) detached|Execution context was destroyed|Cannot find context with specified id/;
  const end = Date.now() + 15_000;
  for (;;) {
    try {
      const page = await transcript(ctx);
      if ((await page.$eval('body', (b) => b.classList.contains('side-open'))) === open) return;
      await page.click('#side-toggle', { timeout: 5_000 });
      return;
    } catch (err) {
      if (!gone.test(err.message) || Date.now() > end) throw err;
    }
  }
}

/** Opens the transcript's Session details panel, if it is shut. */
const openSide = (ctx) => setSide(ctx, true);

/** Shuts the Session details panel, if it is open: in the e2e window it lies over the conversation. */
const closeSide = (ctx) => setSide(ctx, false);

/**
 * Presses a subagent's Stop (`press`), waits for the confirm, which names it as `name`, and answers it: a stray Space
 * for `Keep It Running`, or a click on `Stop Subagent` (SA-280). Returns once the extension has the answer.
 */
async function confirmStop(ctx, press, name, answer) {
  await press();
  const box = await modal(ctx, `Stop the ${name}?`);
  if (answer === 'Keep It Running') await strayKey(ctx, box, answer);
  else await box.locator('.monaco-button', { hasText: answer }).first().click();
  await waitEvent(ctx.s, ctx.id, 'subagent-stop-confirm', (e) => e.stop === (answer === 'Stop Subagent'), 5_000);
}

const IDLE_AGENT = 'ae2e0000000000279';
const IDLE_TASK = 'Watch the release notes';

/**
 * A background subagent the session's log launched and its own log has no end for, as a session open in a terminal
 * leaves it: the launch appended to the session's log (the run's log is in idleRunFiles).
 */
function launchIdleRun(ctx) {
  // Ten minutes old, so Chat here later does not take the log for one being written elsewhere and ask first.
  const at = (s) => new Date(Date.now() - 600_000 - s * 1000).toISOString();
  const common = { isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.337' };
  const records = [
    { ...common, type: 'user', message: { role: 'user', content: 'Watch the release notes in the background.' }, uuid: `${ctx.id}-w1`, timestamp: at(40) },
    {
      ...common,
      type: 'assistant',
      message: {
        id: `msg_idle_${ctx.id.slice(-4)}`,
        role: 'assistant',
        model: 'claude-stand-in',
        content: [{ type: 'tool_use', id: 'toolu_idle_agent', name: 'Agent', input: { subagent_type: 'general-purpose', description: IDLE_TASK, prompt: 'Watch them.', run_in_background: true } }],
        usage: { input_tokens: 3, output_tokens: 5 },
      },
      uuid: `${ctx.id}-w2`,
      timestamp: at(39),
    },
    {
      ...common,
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: 'toolu_idle_agent', type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${IDLE_AGENT}` }] },
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: IDLE_AGENT, description: IDLE_TASK },
      uuid: `${ctx.id}-w3`,
      timestamp: at(38),
    },
  ];
  appendFileSync(logPath(ctx.s, ctx.id), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const old = new Date(Date.now() - 600_000);
  utimesSync(logPath(ctx.s, ctx.id), old, old);
}

/** The idle run's own log, mid-step (a Bash call with no result yet), and its meta file saying it is a background run. */
function idleRunFiles({ id, cwd }) {
  const side = (n, rec) => JSON.stringify({ isSidechain: true, agentId: IDLE_AGENT, sessionId: id, cwd, uuid: `${IDLE_AGENT}-${n}`, timestamp: new Date(Date.now() - 30_000 + n * 1000).toISOString(), ...rec });
  const lines = [
    side(1, { type: 'user', message: { role: 'user', content: 'Watch them.' } }),
    side(2, {
      type: 'assistant',
      message: { id: 'msg_e2e_idle_run1', type: 'message', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'tool_use', id: 'toolu_idle_s1', name: 'Bash', input: { command: 'sleep 60' } }], stop_reason: 'tool_use', usage: { input_tokens: 50, output_tokens: 12 } },
    }),
  ];
  const meta = { agentType: 'general-purpose', isBuiltIn: true, description: IDLE_TASK, toolUseId: 'toolu_idle_agent', spawnDepth: 1, requestShape: 'background' };
  return {
    [`${id}/subagents/agent-${IDLE_AGENT}.jsonl`]: lines.join('\n') + '\n',
    [`${id}/subagents/agent-${IDLE_AGENT}.meta.json`]: JSON.stringify(meta),
  };
}

// ---------- a session live in another Claude Code process ----------

const LIVE_LABEL = 'Live in a terminal · idle';
const SUBAGENT = 'Review the pull request';
const SHELL = 'Run the tests in watch mode';
const LIVE_AGENT = 'ae2e0000000000001';

/**
 * Makes the session look open in a terminal's Claude Code, idle at its prompt, with a background subagent and a
 * background shell still running: a registry entry under this runner's own pid (alive for as long as the scenario
 * runs) and the launches appended to the log. Returns a function that ends the subagent in the log, and one that
 * makes the process exit (its registry file goes).
 */
function goLive(ctx) {
  const now = Date.now();
  const at = (s) => new Date(now - s * 1000).toISOString();
  const file = path.join(ctx.s.registry, `${process.pid}.json`);
  const entry = { pid: process.pid, sessionId: ctx.id, cwd: ctx.s.work, startedAt: now - 60_000, kind: 'interactive', entrypoint: 'cli', status: 'idle', updatedAt: now };
  const common = { isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.332' };
  const records = [
    { ...common, type: 'user', message: { role: 'user', content: 'Start the review and the tests in the background.' }, uuid: `${ctx.id}-l1`, timestamp: at(40) },
    {
      ...common,
      type: 'assistant',
      message: {
        id: `msg_live_${ctx.id.slice(-4)}`,
        role: 'assistant',
        model: 'claude-stand-in',
        content: [
          { type: 'tool_use', id: 'toolu_live_agent', name: 'Agent', input: { subagent_type: 'reviewer', description: SUBAGENT, prompt: 'Review it.' } },
          { type: 'tool_use', id: 'toolu_live_shell', name: 'Bash', input: { command: 'npm test -- --watch', description: SHELL, run_in_background: true } },
        ],
        usage: { input_tokens: 3, output_tokens: 5 },
      },
      uuid: `${ctx.id}-l2`,
      timestamp: at(39),
    },
    {
      ...common,
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: 'toolu_live_agent', type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${LIVE_AGENT}` }] },
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: LIVE_AGENT, description: SUBAGENT },
      uuid: `${ctx.id}-l3`,
      timestamp: at(38),
    },
    {
      ...common,
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: 'toolu_live_shell', type: 'tool_result', content: 'Command running in background with ID: be2e00001.' }] },
      toolUseResult: { stdout: '', stderr: '', backgroundTaskId: 'be2e00001' },
      uuid: `${ctx.id}-l4`,
      timestamp: at(38),
    },
  ];
  appendFileSync(logPath(ctx.s, ctx.id), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(file, JSON.stringify(entry));
  return {
    endSubagent: () => {
      const note = `<task-notification>\n<task-id>${LIVE_AGENT}</task-id>\n<tool-use-id>toolu_live_agent</tool-use-id>\n<status>completed</status>\n<summary>Agent "${SUBAGENT}" finished</summary>\n</task-notification>`;
      appendFileSync(logPath(ctx.s, ctx.id), JSON.stringify({ ...common, type: 'user', message: { role: 'user', content: note }, origin: { kind: 'task-notification' }, uuid: `${ctx.id}-l5`, timestamp: new Date().toISOString() }) + '\n');
    },
    exit: () => rmSync(file, { force: true }),
  };
}

/** The running subagent's own log, beside the session's, in the layout Claude Code writes, so Open run has a run to open. */
function liveRunFiles({ id, cwd }) {
  const side = (n, rec) => JSON.stringify({ isSidechain: true, agentId: LIVE_AGENT, sessionId: id, cwd, uuid: `${LIVE_AGENT}-${n}`, timestamp: new Date(Date.now() - 30_000 + n * 1000).toISOString(), ...rec });
  const lines = [
    side(1, { type: 'user', message: { role: 'user', content: 'Review it.' } }),
    side(2, {
      type: 'assistant',
      message: { id: 'msg_e2e_live_run1', type: 'message', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'text', text: 'Read the diff and left two notes so far.' }], usage: { input_tokens: 50, output_tokens: 12 } },
    }),
  ];
  const meta = { agentType: 'reviewer', description: SUBAGENT, toolUseId: 'toolu_live_agent', spawnDepth: 1 };
  return {
    [`${id}/subagents/agent-${LIVE_AGENT}.jsonl`]: lines.join('\n') + '\n',
    [`${id}/subagents/agent-${LIVE_AGENT}.meta.json`]: JSON.stringify(meta),
  };
}

/** Two background agents of a session open in a terminal (SA-899): one works, one waits on background work of its own. */
const STATE_AGENTS = {
  works: { id: 'ae2e0000000000899', description: 'Read the release notes', says: 'I start with the notes.', stop: 'tool_use' },
  waits: { id: 'ae2e0000000000898', description: 'Watch the nightly build', says: 'I wait for the build.', stop: 'end_turn' },
};
const stateRun = (id, cwd, a, n, rec) => JSON.stringify({ isSidechain: true, agentId: a.id, sessionId: id, cwd, uuid: `${a.id}-${n}`, timestamp: new Date().toISOString(), ...rec }) + '\n';
const stateSays = (a, n, text, stop_reason) => ({
  type: 'assistant',
  message: { id: `msg_${a.id}_${n}`, type: 'message', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'text', text }], stop_reason, usage: { input_tokens: 50, output_tokens: 12 } },
});

/** Their own logs: the prompt and the agent's first words. */
function stateFiles({ id, cwd }) {
  return Object.fromEntries(
    Object.values(STATE_AGENTS).flatMap((a) => [
      [`${id}/subagents/agent-${a.id}.jsonl`, stateRun(id, cwd, a, 1, { type: 'user', message: { role: 'user', content: 'Do it.' } }) + stateRun(id, cwd, a, 2, stateSays(a, 2, a.says, a.stop))],
      [`${id}/subagents/agent-${a.id}.meta.json`, JSON.stringify({ agentType: 'general-purpose', isBuiltIn: true, description: a.description, toolUseId: `toolu_${a.id}`, spawnDepth: 1, requestShape: 'background' })],
    ]),
  );
}

/**
 * Opens the session in a terminal's Claude Code (a registry entry under this runner's own pid), with both agents launched
 * and the notice that one waits. `reply` ends the working one with that reply; `exit` ends the process.
 */
function launchStateAgents(ctx) {
  const now = Date.now();
  const registry = path.join(ctx.s.registry, `${process.pid}.json`);
  let n = 0;
  const append = (...records) =>
    appendFileSync(logPath(ctx.s, ctx.id), records.map((r) => JSON.stringify({ isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.358', uuid: `${ctx.id}-s${++n}`, timestamp: new Date().toISOString(), ...r })).join('\n') + '\n');
  const notice = (a, says) =>
    append({ type: 'queue-operation', operation: 'enqueue', content: `<task-notification>\n<task-id>${a.id}</task-id>\n<tool-use-id>toolu_${a.id}</tool-use-id>\n<status>completed</status>\n<summary>Agent "${a.description}" ${says}</summary>\n</task-notification>` });
  const agents = Object.values(STATE_AGENTS);
  append(
    { type: 'user', message: { role: 'user', content: 'Start both in the background.' } },
    {
      type: 'assistant',
      message: {
        id: `msg_states_${ctx.id.slice(-4)}`, role: 'assistant', model: 'claude-stand-in', stop_reason: 'tool_use', usage: { input_tokens: 3, output_tokens: 5 },
        content: agents.map((a) => ({ type: 'tool_use', id: `toolu_${a.id}`, name: 'Agent', input: { subagent_type: 'general-purpose', description: a.description, prompt: 'Do it.', run_in_background: true } })),
      },
    },
    ...agents.map((a) => ({
      type: 'user',
      message: { role: 'user', content: [{ tool_use_id: `toolu_${a.id}`, type: 'tool_result', content: `Async agent launched successfully.\nagentId: ${a.id}` }] },
      toolUseResult: { isAsync: true, status: 'async_launched', agentId: a.id, description: a.description },
    })),
  );
  notice(STATE_AGENTS.waits, 'is waiting on its own background work');
  writeFileSync(registry, JSON.stringify({ pid: process.pid, sessionId: ctx.id, cwd: ctx.s.work, startedAt: now - 60_000, kind: 'interactive', entrypoint: 'cli', status: 'idle', updatedAt: now }));
  return {
    reply(text) {
      appendFileSync(path.join(path.dirname(logPath(ctx.s, ctx.id)), ctx.id, 'subagents', `agent-${STATE_AGENTS.works.id}.jsonl`), stateRun(ctx.id, ctx.s.work, STATE_AGENTS.works, 3, stateSays(STATE_AGENTS.works, 3, text, 'end_turn')));
      notice(STATE_AGENTS.works, 'finished');
    },
    exit: () => rmSync(registry, { force: true }),
  };
}

/** What a background agent's card says: its label, its text in place of a reply, its reply, and if its line is one line. */
const agentCard = async (ctx, description) =>
  (await transcript(ctx)).evaluate((d) => {
    const card = [...document.querySelectorAll('.conversation .msg.subagent')].find((m) => m.querySelector('.subagent-desc')?.textContent === d);
    const mids = [...(card?.querySelector('.msg-meta')?.children ?? [])].map((c) => c.getBoundingClientRect()).map((r) => r.top + r.height / 2);
    return {
      pill: [...(card?.querySelectorAll('.pill.subagent-pill') ?? [])].map((p) => p.textContent.trim()).join(),
      says: card?.querySelector('.subagent-reply.running, .subagent-reply.none')?.textContent.trim() || '',
      reply: card?.querySelector('.subagent-reply .md')?.textContent.trim() || '',
      oneLine: mids.length > 0 && Math.max(...mids) - Math.min(...mids) <= 4,
    };
  }, description);

const noticeText = async (ctx) => (await transcript(ctx)).$eval('#live-elsewhere', (el) => (el.hidden ? '' : el.textContent || ''));
/** Sets the notice's content width (what its container query measures), not its outer width. */
const setNoticeWidth = async (ctx, px) =>
  (await transcript(ctx)).evaluate((w) => {
    const n = document.getElementById('live-elsewhere');
    n.style.boxSizing = 'content-box';
    n.style.width = `${w}px`;
  }, px);
/**
 * The notice's rows as drawn in a wide editor: their text, whether each is one line (every part centred on the same
 * height), its elapsed time and the start time on hover, and its tokens. The e2e window's notice is about 705px
 * inside, under the 720px cut-off for the short row, so the notice is set wide first (SA-261); it is set again on
 * every call, in case the page has been drawn afresh. `live-notice-narrow-rows` covers the short row.
 */
const noticeRows = async (ctx) => {
  await setNoticeWidth(ctx, 1000);
  return (await transcript(ctx)).$$eval('#live-elsewhere .live-tasks li', (lis) =>
    lis.map((li) => {
      const mids = [...li.children].map((c) => {
        const r = c.getBoundingClientRect();
        return r.top + r.height / 2;
      });
      const time = li.querySelector('.live-elapsed');
      return {
        text: li.textContent || '',
        oneLine: mids.length > 0 && Math.max(...mids) - Math.min(...mids) <= 4,
        elapsed: time?.textContent || '',
        started: time?.getAttribute('data-tip') || '',
        tokens: li.querySelector('.live-tokens')?.textContent || '',
      };
    }),
  );
};
const cardLive = async (ctx) => (await sidebar(ctx)).$eval(`.card[data-id$=":${ctx.id}"]`, (el) => el.querySelector('.tag.live-elsewhere')?.textContent || '');

/** Waits for the "live elsewhere" modal, checks it names what runs, and closes it with Cancel or `button`; a "Don't …" by a stray Space. */
async function liveModal(ctx, doing, button = 'Cancel') {
  const box = await modal(ctx, 'is live in a terminal');
  const text = (await box.textContent()) || '';
  assert(text.includes(doing), `the warning does not say "${doing}": ${text}`);
  assert(text.includes(`reviewer "${SUBAGENT}"`) && text.includes(`background shell "${SHELL}"`), `the warning does not name what is running: ${text}`);
  assert(/idle at its prompt/.test(text), `the warning does not say it is idle: ${text}`);
  if (button.startsWith("Don't ")) await strayKey(ctx, box, button);
  else await box.locator('.monaco-button', { hasText: button }).first().click();
}

/** Nothing opened the session: no terminal resume and no Claude Code chat, given time for one to show up. */
async function nothingOpened(ctx) {
  await new Promise((r) => setTimeout(r, 2_500));
  const ev = events(ctx.s, ctx.id);
  assert(!ev.some((e) => e.event === 'terminal-resume' || e.event === 'claude-code-open' || e.event === 'start'), `the session was opened anyway: ${JSON.stringify(ev)}`);
}

const LIVE_QUESTION = 'is live in a terminal';

/** A chat in the session's tab, idle after its reply to `text`. */
async function idleChat(ctx, text) {
  const from = events(ctx.s).length;
  await openTranscript(ctx);
  // A tab whose chat has just ended can be drawn afresh, and a message box used meanwhile goes with the page.
  const steady = async () => {
    const frame = await transcript(ctx);
    await frame.evaluate(() => (window.__e2eSteady = true));
    await new Promise((r) => setTimeout(r, 1_500));
    return (await transcript(ctx)) === frame && (await frame.evaluate(() => window.__e2eSteady === true)) ? frame : undefined;
  };
  await chatHere(await waitFor('the transcript page to stay as it is', () => steady().catch(() => undefined), 20_000));
  await sendChecked(ctx, text);
  await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from, 30_000);
}

/** The same with the session live in a terminal as well, so that resuming asks two questions in a row. */
async function chatAndGoLive(ctx, text) {
  await idleChat(ctx, text);
  const live = goLive(ctx);
  await waitFor('the card to say the session is live again', async () => (await cardLive(ctx)).includes(LIVE_LABEL), 20_000);
  return live;
}

/** Answers the first of the two questions with End Chat and Resume. */
async function endChatAndResume(ctx) {
  const box = await modal(ctx, 'is being chatted with in its transcript tab');
  await asAPersonWould();
  await box.locator('.monaco-button', { hasText: 'End Chat and Resume' }).click();
}

/**
 * The user clicks in the text editor between the two questions `resume` asks, while the chat's process is still ending, and
 * gives the second one up: the keyboard stays in the editor.
 */
async function leftBetweenQuestions(ctx, frame, resume) {
  const live = await chatAndGoLive(ctx, 'Say ok quickly, lingering.');
  try {
    await openTextEditor(ctx);
    const from = events(ctx.s).length;
    await resume();
    await endChatAndResume(ctx);
    await waitEvent(ctx.s, ctx.id, 'stdin-end', (e) => e.i >= from);
    await asAPersonWould();
    await clickEditor(ctx);
    await waitFor('the editor to have the keyboard after the click', () => editorHasFocus(ctx), 2_000);
    assert(!events(ctx.s, ctx.id).some((e) => e.i >= from && e.event === 'exit'), 'the chat process had ended before the click in the editor');
    await modal(ctx, LIVE_QUESTION);
    await asAPersonWould();
    await ctx.page.keyboard.press('Escape');
    await staysInEditor(ctx, frame, 'after a click there between the two questions and Escape in the second');
    assert(!events(ctx.s, ctx.id).some((e) => e.event === 'terminal-resume'), 'the session was resumed after all');
  } finally {
    live.exit();
  }
}

const LIVE_SCENARIOS = [
  {
    name: 'live-indicator',
    prompt: 'E2E live elsewhere, indicator',
    async run(ctx) {
      const live = goLive(ctx);
      try {
        await waitFor('the sidebar card to say the session is live', async () => (await cardLive(ctx)).includes(LIVE_LABEL), 20_000);
        await openTranscript(ctx);
        await waitFor('the transcript notice to show where it is live and what runs', async () => {
          const t = await noticeText(ctx);
          return t.includes(LIVE_LABEL) && t.includes(SUBAGENT) && t.includes(SHELL);
        });
        // The subagent finishes: its line goes, the shell's stays.
        live.endSubagent();
        await waitFor('the finished subagent to leave the notice', async () => {
          const t = await noticeText(ctx);
          return !t.includes(SUBAGENT) && t.includes(SHELL);
        }, 20_000);
        // The process exits: the notice and the card's tag go.
        live.exit();
        await waitFor('the notice to go once the process has exited', async () => (await noticeText(ctx)) === '', 20_000);
        await waitFor('the card tag to go once the process has exited', async () => !(await cardLive(ctx)), 20_000);
      } finally {
        live.exit();
      }
    },
  },
  {
    // SA-581: the main session's SendMessage resumes the subagent after it handed back. The log's only word of it is
    // that call's result.
    name: 'live-subagent-resumed-by-session',
    prompt: 'E2E live elsewhere, a subagent resumed by the session',
    files: liveRunFiles,
    async run(ctx) {
      const live = goLive(ctx);
      const log = logPath(ctx.s, ctx.id);
      const runLog = path.join(path.dirname(log), `${ctx.id}/subagents/agent-${LIVE_AGENT}.jsonl`);
      let n = 0;
      const append = (file, rec) =>
        appendFileSync(file, JSON.stringify({ isSidechain: file === runLog, sessionId: ctx.id, cwd: ctx.s.work, uuid: `${ctx.id}-r${++n}`, timestamp: new Date().toISOString(), ...rec }) + '\n');
      const said = (content) => ({ type: 'assistant', message: { id: `msg_resumed_${n}`, type: 'message', role: 'assistant', model: 'claude-stand-in', content, stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 } } });
      const agentRow = async () =>
        (await transcript(ctx)).$eval(`#side-body details[data-section="agents"] [data-agent="${LIVE_AGENT}"]`, (el) => ({ running: el.classList.contains('running'), step: el.querySelector('.side-step')?.textContent || '' })).catch(() => undefined);
      /** Waits until the notice lists the subagent and its Agents row runs, both at `step`; or neither, with no step. */
      const shows = async (what, step) => {
        let seen;
        await waitFor(what, async () => {
          seen = { notice: await noticeText(ctx), row: await agentRow() };
          return seen.notice.includes(SHELL) && seen.notice.includes(SUBAGENT) === !!step && seen.row?.running === !!step && (!step || (seen.notice.includes(step) && seen.row.step === step));
        }, 20_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(seen)}`);
        });
      };
      try {
        await openTranscript(ctx);
        await waitFor('the transcript notice to list the subagent', async () => (await noticeText(ctx)).includes(SUBAGENT), 20_000);
        const frame = await transcript(ctx);
        if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
        append(runLog, { agentId: LIVE_AGENT, ...said([{ type: 'tool_use', id: 'toolu_resumed_back', name: 'SubagentHandback', input: { message: 'Reviewed.' } }]) });
        live.endSubagent();
        await shows('the finished subagent to leave the notice and stop running in its row');
        // The session resumes it, and it starts on the message.
        const call = 'toolu_resumed_send';
        append(log, said([{ type: 'tool_use', id: call, name: 'SendMessage', input: { to: LIVE_AGENT, summary: 'One more file', message: 'Read one more file.' } }]));
        const toolUseResult = { success: true, message: `Resuming agent ${LIVE_AGENT.slice(0, 7)}`, resumedAgentId: LIVE_AGENT, revivedAgentId: LIVE_AGENT, pin: { id: LIVE_AGENT, name: LIVE_AGENT, ref: 'e58100' } };
        append(runLog, { agentId: LIVE_AGENT, type: 'user', isMeta: true, origin: { kind: 'coordinator' }, message: { role: 'user', content: 'The coordinator sent a message while you were working:\nRead one more file.' } });
        append(runLog, { agentId: LIVE_AGENT, ...said([{ type: 'tool_use', id: 'toolu_resumed_bash', name: 'Bash', input: { command: 'git show' } }]) });
        append(log, { type: 'user', message: { role: 'user', content: [{ tool_use_id: call, type: 'tool_result', content: [{ type: 'text', text: JSON.stringify(toolUseResult) }] }] }, toolUseResult });
        await shows('the resumed subagent to be back in the notice and running in its row', 'Bash: git show');
        // The warning before opening the session a second time counts it again.
        await click(ctx, '[data-cmd="resume"]');
        await liveModal(ctx, 'Resuming it here as well');
        // The resumed run ends: its notice carries the SendMessage call's id.
        append(runLog, { agentId: LIVE_AGENT, ...said([{ type: 'tool_use', id: 'toolu_resumed_back2', name: 'SubagentHandback', input: { message: 'Read it.' } }]) });
        const note = `<task-notification>\n<task-id>${LIVE_AGENT}</task-id>\n<tool-use-id>${call}</tool-use-id>\n<status>completed</status>\n<summary>Agent "${SUBAGENT}" finished</summary>\n</task-notification>`;
        append(log, { type: 'user', message: { role: 'user', content: note }, origin: { kind: 'task-notification' } });
        await shows('the resumed subagent to leave again when it ends');
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'live-open-run',
    prompt: 'E2E live elsewhere, Open run from the notice',
    // The subagent has written its own log by the time the session goes live.
    files: liveRunFiles,
    async run(ctx) {
      const live = goLive(ctx);
      try {
        await openTranscript(ctx);
        await waitFor('the transcript notice to list the subagent and the shell', async () => {
          const t = await noticeText(ctx);
          return t.includes(SUBAGENT) && t.includes(SHELL);
        }, 20_000);
        // The subagent's row has Open run; the shell's has no button.
        const rows = await (await transcript(ctx)).$$eval('#live-elsewhere .live-tasks li', (lis) =>
          lis.map((li) => ({ text: li.textContent || '', open: [...li.querySelectorAll('button')].map((b) => `${b.dataset.cmd}:${b.dataset.arg}:${b.textContent}`) })),
        );
        const agentRow = rows.find((r) => r.text.includes(SUBAGENT));
        const shellRow = rows.find((r) => r.text.includes(SHELL));
        assert(agentRow && JSON.stringify(agentRow.open) === JSON.stringify([`openSubagent:${LIVE_AGENT}:Open run`]), `the subagent's row should have one Open run: ${JSON.stringify(rows)}`);
        assert(shellRow && shellRow.open.length === 0, `the shell's row should have no button: ${JSON.stringify(rows)}`);
        // Each row is one line, as Claude Code's agent list has it: the subagent's with its step, how long it has run
        // and its latest request's tokens (50 in + 12 out); the shell's with its time only.
        let drawn;
        await waitFor('the rows to show the step, elapsed time and tokens on one line each', async () => {
          drawn = await noticeRows(ctx);
          const a = drawn.find((r) => r.text.includes(SUBAGENT));
          const sh = drawn.find((r) => r.text.includes(SHELL));
          return a?.oneLine && sh?.oneLine && a.text.includes('· Writing…') && a.tokens === '↓ 62' && /^\d+s$|^\d+m \d+s$/.test(a.elapsed) && /^Started /.test(a.started) && sh.tokens === '' && /\d+s$/.test(sh.elapsed);
        }, 15_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(drawn)}`);
        });
        // The elapsed time ticks on its own, with nothing new in any log.
        const before = drawn.find((r) => r.text.includes(SUBAGENT)).elapsed;
        await waitFor('the elapsed time to tick', async () => (await noticeRows(ctx)).find((r) => r.text.includes(SUBAGENT))?.elapsed !== before, 5_000);
        await click(ctx, '#live-elsewhere [data-cmd="openSubagent"]');
        // The run opens as a transcript of its own log, the same view the block's Open run gives.
        const run = await frameWith(ctx.page, 'body.subagent-run', 'the subagent run');
        await waitFor("the run to show the subagent's own log", async () => /Read the diff and left two notes/.test(await run.innerText('.conversation')));
        assert(!(await run.$('#composer')), 'a run has no message box to send to');
        assert((await run.textContent('.topbar-actions [data-cmd="openParent"]')).includes('Back to session'), 'the run has a Back to session button');
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'live-sidebar-resume',
    prompt: 'E2E live elsewhere, sidebar Resume',
    async run(ctx) {
      const live = goLive(ctx);
      try {
        await waitFor('the sidebar card to say the session is live', async () => (await cardLive(ctx)).includes(LIVE_LABEL), 20_000);
        await sidebarMenu(ctx, 'Resume Session');
        await liveModal(ctx, 'Resuming it here as well');
        await sidebarMenu(ctx, 'Open in Claude Code Chat');
        await liveModal(ctx, 'Opening it in the Claude Code chat as well');
        await nothingOpened(ctx);
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'sidebar-menu-question-keyboard',
    prompt: 'E2E live elsewhere, the keyboard after the question',
    async run(ctx) {
      await openTextEditor(ctx);
      const live = goLive(ctx);
      try {
        const frame = await sidebar(ctx);
        await waitFor('the sidebar card to say the session is live', async () => (await cardLive(ctx)).includes(LIVE_LABEL), 20_000);
        await pickInCardMenu(ctx, frame, 'Resume Session');
        await modal(ctx, 'is live in a terminal');
        await asAPersonWould();
        await ctx.page.keyboard.press('Escape');
        await cardKeyboard(ctx, frame, 'after Escape in the question from Resume');
        await pickInCardMenu(ctx, frame, 'Open in Claude Code Chat');
        await modal(ctx, 'is live in a terminal');
        await asAPersonWould();
        await liveModal(ctx, 'Opening it in the Claude Code chat as well', "Don't Open");
        await cardKeyboard(ctx, frame, "after Don't Open in the question from Open in Claude Code Chat");
        await nothingOpened(ctx);
        live.exit();
        await waitFor('the card tag to go', async () => !(await cardLive(ctx)), 20_000);
        await leftBetweenQuestions(ctx, frame, () => pickInCardMenu(ctx, frame, 'Resume Session'));
      } finally {
        live.exit();
      }
    },
  },
  {
    // The same questions from the card's own buttons and Ctrl+Enter (SA-542).
    name: 'sidebar-card-question-keyboard',
    prompt: 'E2E live elsewhere, the keyboard after a card button',
    async run(ctx) {
      const { page } = ctx;
      await openTextEditor(ctx);
      const card = `.card[data-id$=":${ctx.id}"]`;
      const frame = await sidebar(ctx);
      const giveUp = async (question, what) => {
        await modal(ctx, question);
        await asAPersonWould();
        await page.keyboard.press('Escape');
        await cardKeyboard(ctx, frame, what);
      };
      let live = goLive(ctx);
      try {
        await waitFor('the sidebar card to say the session is live', async () => (await cardLive(ctx)).includes(LIVE_LABEL), 20_000);
        await clickCardAction(frame, card, 'resume');
        await giveUp(LIVE_QUESTION, "after Escape in the question from the card's Resume button");
        await frame.focus(card);
        await page.keyboard.press('Control+Enter');
        await giveUp(LIVE_QUESTION, 'after Escape in the question from Ctrl+Enter');
        await clickCardAction(frame, card, 'openInClaudeCode');
        await modal(ctx, LIVE_QUESTION);
        await asAPersonWould();
        await liveModal(ctx, 'Opening it in the Claude Code chat as well');
        await cardKeyboard(ctx, frame, "after Cancel in the question from the card's Open in Claude Code Chat button");
        await nothingOpened(ctx);

        // Two questions in a row, the first answered and the second given up: a chat in a tab, then live in a terminal.
        live.exit();
        await waitFor('the card tag to go', async () => !(await cardLive(ctx)), 20_000);
        live = await chatAndGoLive(ctx, 'Say ok quickly.');
        const chatting = events(ctx.s).length;
        await clickCardAction(frame, card, 'resume');
        const first = await modal(ctx, 'is being chatted with in its transcript tab');
        await asAPersonWould();
        await strayKey(ctx, first, 'Keep Chatting');
        await cardKeyboard(ctx, frame, 'after Keep Chatting');
        assert(!events(ctx.s, ctx.id).some((e) => e.i >= chatting && ['stdin-end', 'exit', 'terminal-resume'].includes(e.event)), 'Keep Chatting ended the chat');
        await clickCardAction(frame, card, 'resume');
        await endChatAndResume(ctx);
        await giveUp(LIVE_QUESTION, 'after End Chat and Resume, then Escape in the second question');
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'terminal-resume'), 'the session was resumed after all');

        live.exit();
        await waitFor('the card tag to go again', async () => !(await cardLive(ctx)), 20_000);
        await leftBetweenQuestions(ctx, frame, () => clickCardAction(frame, card, 'resume'));

        // With no second question the terminal opens, and the card does not take the keyboard from it. The window's first
        // terminal does not take the keyboard when shown at once, whatever asked for it, so another one is opened before.
        const inTerminal = () => page.evaluate(() => !!document.activeElement?.closest('.terminal-wrapper, .xterm'));
        await runCommand(ctx, 'Terminal: Create New Terminal');
        await waitFor("the window's first terminal to have the keyboard", inTerminal, 20_000);
        await waitFor('the card tag to go at last', async () => !(await cardLive(ctx)), 20_000);
        await idleChat(ctx, 'Say ok once more.');
        await clickCardAction(frame, card, 'resume');
        await endChatAndResume(ctx);
        await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
        await waitFor('the terminal to have the keyboard', inTerminal, 5_000);
        await new Promise((r) => setTimeout(r, 1_200));
        assert(await inTerminal(), 'the terminal lost the keyboard after End Chat and Resume');
        await runCommand(ctx, 'Terminal: Kill All Terminals');
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'live-topbar-resume',
    prompt: 'E2E live elsewhere, top bar Resume',
    async run(ctx) {
      const live = goLive(ctx);
      try {
        await openTranscript(ctx);
        await waitFor('the transcript notice', async () => (await noticeText(ctx)).includes(LIVE_LABEL), 20_000);
        await click(ctx, '[data-cmd="openInClaudeCode"]');
        await liveModal(ctx, 'Opening it in the Claude Code chat as well');
        await click(ctx, '[data-cmd="resume"]');
        await liveModal(ctx, 'Resuming it here as well', "Don't Resume");
        await nothingOpened(ctx);
        // Resume Anyway goes ahead.
        await click(ctx, '[data-cmd="resume"]');
        await liveModal(ctx, 'Resuming it here as well', 'Resume Anyway');
        await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'live-notice-narrow-rows',
    prompt: 'E2E live elsewhere, notice rows in a narrow editor',
    files: liveRunFiles,
    async run(ctx) {
      const live = goLive(ctx);
      const projectDir = path.dirname(logPath(ctx.s, ctx.id));
      const runLog = path.join(projectDir, `${ctx.id}/subagents/agent-${LIVE_AGENT}.jsonl`);
      const command = `node scripts/check.js --out ${'C:/Users/someone/AppData/Local/Temp/a-long-folder-name/'.repeat(3)}result.json`;
      /** The subagent's row as drawn now: one line (what is shown is centred on one height), what is shown of it, and its button. */
      const drawn = async () =>
        (await transcript(ctx)).$eval(`#live-elsewhere .live-tasks li:has([data-arg="${LIVE_AGENT}"])`, (li) => {
          const shown = [...li.children].filter((c) => c.getBoundingClientRect().width > 0);
          const mids = shown.map((c) => c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2);
          const btn = li.querySelector('button');
          const step = li.querySelector('.live-step');
          const name = li.querySelector('.live-name');
          const right = li.getBoundingClientRect().right;
          return {
            oneLine: mids.length > 0 && Math.max(...mids) - Math.min(...mids) <= 4,
            stepShown: !!step && step.getBoundingClientRect().width > 0,
            stepDisplay: step ? getComputedStyle(step).display : '',
            nameShown: !!name && name.getBoundingClientRect().width > 0,
            nameTip: name?.getAttribute('data-tip') || '',
            // SA-287: the model chip keeps its width; the name gives way to it, so the chip is never cut.
            modelShown: !!li.querySelector('.live-model')?.getBoundingClientRect().width,
            modelWhole: ((m) => !!m && m.scrollWidth <= m.clientWidth)(li.querySelector('.live-model')),
            timeShown: !!li.querySelector('.live-elapsed')?.getBoundingClientRect().width,
            tokensShown: !!li.querySelector('.live-tokens')?.getBoundingClientRect().width,
            buttonWidth: btn ? btn.getBoundingClientRect().width : 0,
            buttonTip: btn?.getAttribute('data-tip') || '',
            inside: shown.every((c) => c.getBoundingClientRect().right <= right + 0.5),
          };
        });
      const setContentWidth = (px) => setNoticeWidth(ctx, px);
      try {
        await openTranscript(ctx);
        await waitFor('the notice to list the subagent', async () => (await noticeText(ctx)).includes(SUBAGENT), 20_000);
        appendFileSync(
          runLog,
          JSON.stringify({
            isSidechain: true,
            agentId: LIVE_AGENT,
            sessionId: ctx.id,
            cwd: ctx.s.work,
            uuid: `${LIVE_AGENT}-3`,
            timestamp: new Date().toISOString(),
            type: 'assistant',
            message: { id: 'msg_e2e_live_run3', type: 'message', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'tool_use', id: 'toolu_e2e_run_narrow', name: 'Bash', input: { command } }], stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 8 } },
          }) + '\n',
        );
        const frame = await transcript(ctx);
        // Wide: the row as it has always been, the command shown and the button labelled.
        await setContentWidth(1000);
        let wide;
        await waitFor('the wide row to show the command on one line', async () => {
          wide = await drawn();
          return wide.stepShown && wide.oneLine && wide.nameTip.includes('Bash: node scripts/check.js');
        }, 15_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(wide)}`);
        });
        assert(wide.nameShown && wide.modelShown && wide.modelWhole && wide.timeShown && wide.tokensShown && wide.inside, `wide: ${JSON.stringify(wide)}`);
        const wideButton = wide.buttonWidth;
        assert(wideButton > 50, `wide, Open run should show its label: ${JSON.stringify(wide)}`);
        // Just over the cut-off (720px inside the notice, an editor of about 790px) the row is still the long one.
        await setContentWidth(721);
        let over;
        await waitFor('the row just over the cut-off to keep the command', async () => {
          over = await drawn();
          return over.stepShown && over.stepDisplay !== 'none';
        }, 10_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(over)}`);
        });
        assert(over.buttonWidth > 50, `just over, Open run should show its label: ${JSON.stringify(over)}`);
        // Just under it (an even two-way split of a 1920px screen) the row is the short one.
        await setContentWidth(719);
        let under;
        await waitFor('the row just under the cut-off to hide the command', async () => {
          under = await drawn();
          return under.stepDisplay === 'none' && under.oneLine;
        }, 10_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(under)}`);
        });
        assert(under.buttonWidth > 0 && under.buttonWidth < wideButton - 20, `just under, Open run should be its icon: ${JSON.stringify(under)}`);
        // Narrow: the command goes (still in the name's tooltip), Open run is its icon, and the rest stays on one line.
        await setContentWidth(300);
        let narrow;
        await waitFor('the narrow row to hide the command and stay on one line', async () => {
          narrow = await drawn();
          return narrow.stepDisplay === 'none' && narrow.oneLine;
        }, 10_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(narrow)}`);
        });
        assert(narrow.nameShown && narrow.modelShown && narrow.modelWhole && narrow.timeShown && narrow.tokensShown && narrow.inside, `narrow: ${JSON.stringify(narrow)}`);
        assert(narrow.buttonWidth > 0 && narrow.buttonWidth < wideButton - 20, `narrow, Open run should be its icon: ${JSON.stringify(narrow)}`);
        assert(narrow.nameTip.includes('Bash: node scripts/check.js') && /Open this run/.test(narrow.buttonTip), `narrow, the tooltips: ${JSON.stringify(narrow)}`);
        // The button is still reached by its name.
        const byName = frame.locator('#live-elsewhere').getByRole('button', { name: 'Open run' });
        const found = { count: await byName.count(), visible: await byName.first().isVisible() };
        assert(found.count === 1 && found.visible, `Open run is not reachable by its name when narrow: ${JSON.stringify(found)}`);
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'live-subagent-progress',
    prompt: 'E2E live elsewhere, subagent progress in Session details',
    async run(ctx) {
      const live = goLive(ctx);
      const projectDir = path.dirname(logPath(ctx.s, ctx.id));
      const files = liveRunFiles({ id: ctx.id, cwd: ctx.s.work });
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(projectDir, rel)), { recursive: true });
        writeFileSync(path.join(projectDir, rel), text);
      }
      const runLog = path.join(projectDir, `${ctx.id}/subagents/agent-${LIVE_AGENT}.jsonl`);
      const appendRun = (n, content, stop) =>
        appendFileSync(
          runLog,
          JSON.stringify({
            isSidechain: true,
            agentId: LIVE_AGENT,
            sessionId: ctx.id,
            cwd: ctx.s.work,
            uuid: `${LIVE_AGENT}-${n}`,
            timestamp: new Date().toISOString(),
            type: 'assistant',
            // From here on it runs on another model and effort than its first request (SA-278).
            effort: 'medium',
            message: { id: `msg_e2e_live_run${n}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content, stop_reason: stop, usage: { input_tokens: 100, output_tokens: 8 } },
          }) + '\n',
        );
      /**
       * The Subagents row in Session details: its counts line and whether it is cut, its model chip (text, tooltip,
       * accessible name, and whether it sits on the title's line), and its current step ('' when none).
       */
      const row = async () =>
        (await transcript(ctx)).$eval(`#side-body details[data-section="agents"] [data-agent="${LIVE_AGENT}"]`, (el) => {
          const sub = el.querySelector('.side-sub');
          const chip = el.querySelector(':scope > .subagent-model');
          const main = el.querySelector('.side-main')?.getBoundingClientRect();
          const c = chip?.getBoundingClientRect();
          return {
            sub: sub?.textContent || '',
            subCut: !!sub && sub.scrollWidth > sub.clientWidth,
            model: chip?.textContent || '',
            modelTip: chip?.getAttribute('data-tip') || '',
            modelName: chip?.getAttribute('aria-label') || '',
            modelOnTitleLine: !!(c && main && c.width > 0 && Math.abs(c.top + c.height / 2 - (main.top + main.height / 2)) <= 4),
            // The title gives way before the chip, so the chip is never cut.
            modelWhole: !!chip && chip.scrollWidth <= chip.clientWidth,
            titleCut: ((m) => !!m && m.scrollWidth > m.clientWidth)(el.querySelector('.side-main')),
            step: el.querySelector('.side-step')?.textContent || '',
          };
        }).catch(() => undefined);
      /** The notice row's model and effort as shown, and whether the row is still one line. */
      const noticeModel = async () => {
        await setNoticeWidth(ctx, 1000);
        return (await transcript(ctx)).$eval(`#live-elsewhere .live-tasks li:has([data-arg="${LIVE_AGENT}"])`, (li) => {
          const m = li.querySelector('.live-model');
          const mids = [...li.children].map((c) => c.getBoundingClientRect().top + c.getBoundingClientRect().height / 2);
          return { text: m?.textContent || '', tip: m?.getAttribute('data-tip') || '', width: m?.getBoundingClientRect().width ?? 0, oneLine: Math.max(...mids) - Math.min(...mids) <= 4 };
        }).catch(() => undefined);
      };
      try {
        await openTranscript(ctx);
        await waitFor('the transcript notice to list the subagent', async () => (await noticeText(ctx)).includes(SUBAGENT), 20_000);
        const frame = await transcript(ctx);
        if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
        // Its own log so far: a prompt and some text, so it is writing, with no tool calls yet.
        await waitFor('the row to show the counts and "Writing…"', async () => {
          const r = await row();
          return r?.sub.includes('0 tool uses · 50 in · 12 out') && r.step === 'Writing…';
        }, 10_000);
        // The row has the keyboard: the redraws that follow its log must not take it away.
        const rowSel = `#side-body details[data-section="agents"] [data-agent="${LIVE_AGENT}"]`;
        const rowFocused = async () => (await transcript(ctx)).evaluate((sel) => document.activeElement === document.querySelector(sel), rowSel);
        const focusedNow = async () => (await transcript(ctx)).evaluate(() => document.activeElement?.outerHTML.slice(0, 160) ?? 'nothing');
        // Just after #side-toggle opened the panel, the keyboard can stay on the toggle, so it is given until it holds.
        await waitFor('the row to take the keyboard', async () => {
          if (!(await rowFocused())) await (await transcript(ctx)).focus(rowSel);
          await new Promise((r) => setTimeout(r, 300));
          return rowFocused();
        }, 10_000);
        // The run calls a tool: the row follows its log without the session's own log changing.
        appendRun(3, [{ type: 'tool_use', id: 'toolu_e2e_run_bash', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }], 'tool_use');
        await waitFor('the row to show the Bash step and 1 tool use', async () => {
          const r = await row();
          return r?.sub.includes('1 tool use · 150 in · 20 out') && r.step === 'Bash: npm test';
        }, 15_000);
        assert(await rowFocused(), `the redrawn panel dropped the keyboard to ${await focusedNow()}`);
        // SA-278, SA-287: the model and effort of its latest request as a chip on the title line, so the second line
        // keeps its type and counts whole; the tooltip has the full names and the pair its first request ran at.
        const withModel = await row();
        assert(withModel.sub.startsWith('reviewer · 1 tool use'), `the row's line reads "${withModel.sub}"`);
        assert(!withModel.subCut, `the row's counts line is cut: ${JSON.stringify(withModel)}`);
        assert(withModel.model === 'Opus · med' && withModel.modelOnTitleLine && withModel.modelWhole,`the row's model chip: ${JSON.stringify(withModel)}`);
        assert(withModel.modelName === 'Model claude-opus-5-5, effort medium', `the chip's accessible name reads ${JSON.stringify(withModel.modelName)}`);
        assert(
          withModel.modelTip === 'Model: claude-opus-5-5 · Effort: medium (its latest request)\nEarlier in this run: Claude Stand In',
          `the row's model tooltip reads ${JSON.stringify(withModel.modelTip)}`,
        );
        // In a panel too narrow for both, the title gives way (cut with "…") and the chip stays whole on its line. The
        // width is set on the panel itself: the page keeps its own on <body>, the width it was dragged to (SA-292).
        const setSide = async (px) =>
          (await transcript(ctx)).evaluate((w) => {
            const side = document.getElementById('side');
            if (w) side.style.setProperty('--side', `${w}px`);
            else side.style.removeProperty('--side');
          }, px);
        await setSide(170);
        let squeezed;
        try {
          await waitFor('the narrowed row to cut its title, not its chip', async () => {
            squeezed = await row();
            return !!squeezed?.titleCut;
          }, 5_000).catch((e) => {
            throw new Error(`${e.message}: ${JSON.stringify(squeezed)}`);
          });
          assert(squeezed.modelWhole && squeezed.modelOnTitleLine, `narrowed, the row's chip is cut or off its line: ${JSON.stringify(squeezed)}`);
        } finally {
          await setSide(0);
        }
        let nm;
        await waitFor('the notice row to show the model and effort on its one line', async () => {
          nm = await noticeModel();
          return nm?.text === 'Opus · med' && nm.width > 0 && nm.oneLine && nm.tip.startsWith('Model: claude-opus-5-5 · Effort: medium');
        }, 10_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(nm)}`);
        });
        // The notice's row shows it too, with the latest request's tokens (100 in + 8 out), not the running total.
        await waitFor('the notice to show the same step and its tokens', async () => {
          const r = (await noticeRows(ctx)).find((x) => x.text.includes(SUBAGENT));
          return r?.text.includes('· Bash: npm test') && r.tokens === '↓ 108';
        }, 10_000);
        // Open run in the notice has the keyboard: a redraw for the next step keeps it there, and a long step stays on
        // one line, cut short.
        const openSel = `#live-elsewhere [data-cmd="openSubagent"][data-arg="${LIVE_AGENT}"]`;
        const openFocused = async () => (await transcript(ctx)).evaluate((sel) => document.activeElement === document.querySelector(sel), openSel);
        await waitFor('Open run to take the keyboard', async () => {
          if (!(await openFocused())) await (await transcript(ctx)).focus(openSel);
          await new Promise((r) => setTimeout(r, 300));
          return openFocused();
        }, 10_000);
        const longCommand = `node scripts/check.js --out ${'C:/Users/someone/AppData/Local/Temp/a-long-folder-name/'.repeat(3)}result.json`;
        appendRun(4, [{ type: 'tool_use', id: 'toolu_e2e_run_long', name: 'Bash', input: { command: longCommand } }], 'tool_use');
        let longRow;
        await waitFor('the notice to show the long step on one line', async () => {
          longRow = (await noticeRows(ctx)).find((x) => x.text.includes(SUBAGENT));
          return longRow?.text.includes('· Bash: node scripts/check.js') && longRow.oneLine;
        }, 10_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(longRow)}`);
        });
        assert(await openFocused(), `the redrawn notice dropped the keyboard to ${await focusedNow()}`);
        // It hands back: the step goes, the totals stay.
        appendRun(5, [{ type: 'tool_use', id: 'toolu_e2e_run_back', name: 'SubagentHandback', input: { message: 'Reviewed.' } }], 'tool_use');
        await waitFor('the step to go and the totals to stay', async () => {
          const r = await row();
          return r?.sub.includes('2 tool uses · 350 in · 36 out') && r.step === '';
        }, 15_000);
        const after = await noticeText(ctx);
        assert(!after.includes('Bash: npm test') && !after.includes('Bash: node scripts'), `the notice still shows the step after the hand-back: ${after}`);
      } finally {
        live.exit();
      }
    },
  },
  {
    // SA-325: a running subagent row's spinner keeps turning through the redraws its log causes, and follows VS Code's
    // Reduce Motion (workbench.reduceMotion) rather than the system's setting alone.
    name: 'live-subagent-spinner',
    prompt: 'E2E live elsewhere, the subagent row spinner',
    async run(ctx) {
      const live = goLive(ctx);
      const projectDir = path.dirname(logPath(ctx.s, ctx.id));
      for (const [rel, text] of Object.entries(liveRunFiles({ id: ctx.id, cwd: ctx.s.work }))) {
        mkdirSync(path.dirname(path.join(projectDir, rel)), { recursive: true });
        writeFileSync(path.join(projectDir, rel), text);
      }
      const runLog = path.join(projectDir, `${ctx.id}/subagents/agent-${LIVE_AGENT}.jsonl`);
      const appendRun = (n, command) =>
        appendFileSync(
          runLog,
          JSON.stringify({
            isSidechain: true,
            agentId: LIVE_AGENT,
            sessionId: ctx.id,
            cwd: ctx.s.work,
            uuid: `${LIVE_AGENT}-${n}`,
            timestamp: new Date().toISOString(),
            type: 'assistant',
            message: { id: `msg_e2e_spin_${n}`, type: 'message', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'tool_use', id: `toolu_e2e_spin_${n}`, name: 'Bash', input: { command } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 2 } },
          }) + '\n',
        );
      const sel = `#side-body details[data-section="agents"] [data-agent="${LIVE_AGENT}"] .side-step .codicon-modifier-spin`;
      /**
       * The row's spinner: its step, whether it is the element `mark` was put on (a redraw replaces it), its CSS
       * animation (play state, start time, how far it is against the page's clock), the glyph it shows and its
       * tooltip, and the page's Reduce Motion class. Marks the element it read with `mark`.
       */
      const spinner = async (mark) =>
        (await transcript(ctx)).evaluate(
          ({ sel, mark }) => {
            const el = document.querySelector(sel);
            if (!el) return undefined;
            const was = el.dataset.e2eMark;
            el.dataset.e2eMark = mark;
            const a = el.getAnimations().find((x) => typeof x.animationName === 'string');
            const now = document.timeline.currentTime;
            return {
              step: el.closest('.side-step')?.textContent || '',
              was: was ?? null,
              playState: a?.playState ?? null,
              startTime: a ? a.startTime : null,
              // How far the animation is behind the page's clock: 0 when it runs from the page's time 0.
              lag: a ? Math.round(now - a.currentTime) : null,
              currentTime: a ? Math.round(a.currentTime) : null,
              glyph: getComputedStyle(el, '::before').content,
              tip: el.getAttribute('title') || el.getAttribute('data-tip') || '',
              motion: [...document.body.classList].filter((c) => c.startsWith('reduce-motion-')).join(' '),
            };
          },
          { sel, mark },
        );
      const turning = (s) => !!s && s.playState === 'running' && s.startTime === 0 && Math.abs(s.lag) <= 50;
      // codicon-loading is U+EB19, an open arc; with motion reduced the page shows codicon-circle-filled (U+EA71).
      const STILL = '""';
      const settingsFile = path.join(ctx.s.userData, 'User', 'settings.json');
      const setReduceMotion = (value) => {
        const settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
        if (value === undefined) delete settings['workbench.reduceMotion'];
        else settings['workbench.reduceMotion'] = value;
        writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
      };
      const motionIs = (cls) => waitFor(`the page's class to be ${cls}`, async () => (await spinner('m'))?.motion === cls, 10_000);
      try {
        await openTranscript(ctx);
        await waitFor('the transcript notice to list the subagent', async () => (await noticeText(ctx)).includes(SUBAGENT), 20_000);
        const frame = await transcript(ctx);
        if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
        await waitFor('the row to show its spinner', async () => (await spinner('0'))?.step === 'Writing…', 10_000);
        let s = await spinner('0');
        assert(s.motion === 'reduce-motion-auto', `the page's Reduce Motion class: ${JSON.stringify(s)}`);
        assert(turning(s), `the spinner is not turning on the page's clock before any update: ${JSON.stringify(s)}`);
        // Two updates to the run's log: each redraws the side panel, and the new spinner carries on where the old one was.
        for (const [n, command] of [[3, 'npm test'], [4, 'npm run lint']]) {
          appendRun(n, command);
          await waitFor(`the row to show "Bash: ${command}"`, async () => (s = await spinner(String(n)))?.step === `Bash: ${command}`, 15_000);
          assert(turning(s), `after update ${n - 2}, the spinner restarted or stopped: ${JSON.stringify(s)}`);
          assert(s.glyph !== STILL && s.tip === 'Running', `after update ${n - 2}, the spinner's glyph or tooltip: ${JSON.stringify(s)}`);
        }
        // The system asks for reduced motion and VS Code's setting is auto (its default): a still circle, not an arc.
        await ctx.page.emulateMedia({ reducedMotion: 'reduce' });
        await waitFor('the spinner to stand still as a circle', async () => {
          s = await spinner('r');
          return s && s.playState === null && s.glyph === STILL;
        }, 5_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(s)}`);
        });
        assert(s.tip === 'Running', `reduced, the still icon's tooltip: ${JSON.stringify(s)}`);
        // workbench.reduceMotion off: VS Code's setting wins over the system's, so it turns again, on the page's clock.
        setReduceMotion('off');
        await motionIs('reduce-motion-off');
        await waitFor('the spinner to turn again with Reduce Motion off', async () => turning((s = await spinner('o'))) && s.glyph !== STILL, 5_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(s)}`);
        });
        // workbench.reduceMotion on: still, whatever the system says.
        await ctx.page.emulateMedia({ reducedMotion: 'no-preference' });
        setReduceMotion('on');
        await motionIs('reduce-motion-on');
        await waitFor('the spinner to stand still with Reduce Motion on', async () => {
          s = await spinner('n');
          return s && s.playState === null && s.glyph === STILL;
        }, 5_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(s)}`);
        });
      } finally {
        await ctx.page.emulateMedia({ reducedMotion: 'no-preference' }).catch(() => {});
        setReduceMotion(undefined);
        await motionIs('reduce-motion-auto').catch(() => {});
        live.exit();
      }
    },
  },
  {
    // SA-286: a long session's running subagent is the 11th row, past the 8 Session details shows; it goes first
    // under Running, and goes back to its place in the order once it has finished and the pointer has left.
    name: 'live-subagents-running-past-eight',
    prompt: 'E2E live elsewhere, a running subagent past the eighth row',
    files: liveRunFiles,
    async run(ctx) {
      // Ten subagents that ran in the foreground and handed back, before the background one goLive starts.
      const common = { isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.332' };
      const at = new Date(Date.now() - 60_000).toISOString();
      const calls = Array.from({ length: 10 }, (_, i) => ({ id: `toolu_e2e_done_${i + 1}`, description: `Earlier task ${i + 1}` }));
      appendFileSync(
        logPath(ctx.s, ctx.id),
        [
          {
            ...common,
            type: 'assistant',
            message: {
              id: `msg_e2e_done_${ctx.id.slice(-4)}`,
              role: 'assistant',
              model: 'claude-stand-in',
              content: calls.map((c) => ({ type: 'tool_use', id: c.id, name: 'Agent', input: { subagent_type: 'Explore', description: c.description, prompt: 'Look.' } })),
              stop_reason: 'tool_use',
              usage: { input_tokens: 3, output_tokens: 5 },
            },
            uuid: `${ctx.id}-d1`,
            timestamp: at,
          },
          {
            ...common,
            type: 'user',
            message: { role: 'user', content: calls.map((c) => ({ tool_use_id: c.id, type: 'tool_result', content: [{ type: 'text', text: 'Done.' }] })) },
            uuid: `${ctx.id}-d2`,
            timestamp: at,
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      const live = goLive(ctx);
      const rowSel = `#side-body details[data-section="agents"] [data-agent="${LIVE_AGENT}"]`;
      /** Where the live subagent's row is: its group, its place among the section's rows, and whether it shows. */
      const where = async () =>
        (await transcript(ctx)).evaluate((sel) => {
          const b = document.querySelector(sel);
          const section = document.querySelector('#side-body details[data-section="agents"]');
          if (!b || !section) return undefined;
          const li = b.closest('li');
          return {
            group: b.closest('.side-group')?.querySelector('.side-group-head')?.textContent || '',
            index: [...section.querySelectorAll('.side-list > li')].indexOf(li),
            shown: !li.hidden && b.getBoundingClientRect().height > 0,
            running: b.classList.contains('running'),
            heads: [...section.querySelectorAll('.side-group-head')].map((h) => h.textContent),
            groupNames: [...section.querySelectorAll('[role="group"]')].map((g) => document.getElementById(g.getAttribute('aria-labelledby'))?.textContent || ''),
            more: section.querySelector('[data-more]')?.textContent || '',
            count: section.querySelector('.side-count')?.textContent || '',
          };
        }, rowSel);
      try {
        await openTranscript(ctx);
        await waitFor('the transcript notice to list the subagent', async () => (await noticeText(ctx)).includes(SUBAGENT), 20_000);
        const frame = await transcript(ctx);
        if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
        // Running: first, under Running, shown without Show more; Done holds the other ten, 7 of them shown.
        let w;
        await waitFor('the running subagent to show first under Running', async () => {
          w = await where();
          return w?.running && w.group === 'Running1' && w.index === 0 && w.shown;
        }, 15_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(w)}`);
        });
        assert(w.count === '11', `the section's count reads ${w.count}`);
        assert(JSON.stringify(w.heads) === '["Running1","Done10"]' && JSON.stringify(w.groupNames) === '["Running1","Done10"]', `the groups: ${JSON.stringify(w)}`);
        assert(w.more === 'Show 3 more', `Show more reads "${w.more}"`);
        // It finishes while the pointer is on its row: the row loses its step but keeps its place.
        const back = frame;
        await back.hover(rowSel);
        live.endSubagent();
        await waitFor('the finished row to stay put under the pointer', async () => {
          w = await where();
          return w && !w.running && w.group === 'Running1' && w.index === 0 && w.shown;
        }, 20_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(w)}`);
        });
        // The pointer leaves: it goes back to its place, the 11th row, behind Show more, and the sub-headings go.
        await back.hover('.hero h1');
        await waitFor('the row to go back to its place once the pointer has left', async () => {
          w = await where();
          return w && w.index === 10 && !w.shown && w.heads.length === 0 && w.more === 'Show 3 more';
        }, 10_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(w)}`);
        });
        // Show more brings it back, and its row still opens the run.
        await back.click('#side-body details[data-section="agents"] [data-more]');
        await back.click(rowSel);
        const run = await frameWith(ctx.page, 'body.subagent-run', 'the subagent run');
        await waitFor("the run to show the subagent's own log", async () => /Read the diff and left two notes/.test(await run.innerText('.conversation')));
      } finally {
        live.exit();
      }
    },
  },
  {
    // SA-299: the subagent's run log is written while the pointer holds the Subagents section still. Its row had no
    // run id before, and gets one in the redraw: the held section shows it once, in its place, and the counts match
    // the rows; once the pointer has left, it goes first under Running.
    name: 'live-subagent-id-arrives-while-held',
    prompt: 'E2E live elsewhere, a subagent run log read while the section is held',
    async run(ctx) {
      const common = { isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.332' };
      const at = new Date(Date.now() - 60_000).toISOString();
      const calls = Array.from({ length: 10 }, (_, i) => ({ id: `toolu_e2e_held_${i + 1}`, description: `Earlier task ${i + 1}` }));
      appendFileSync(
        logPath(ctx.s, ctx.id),
        [
          {
            ...common,
            type: 'assistant',
            message: {
              id: `msg_e2e_held_${ctx.id.slice(-4)}`,
              role: 'assistant',
              model: 'claude-stand-in',
              content: calls.map((c) => ({ type: 'tool_use', id: c.id, name: 'Agent', input: { subagent_type: 'Explore', description: c.description, prompt: 'Look.' } })),
              stop_reason: 'tool_use',
              usage: { input_tokens: 3, output_tokens: 5 },
            },
            uuid: `${ctx.id}-h1`,
            timestamp: at,
          },
          {
            ...common,
            type: 'user',
            message: { role: 'user', content: calls.map((c) => ({ tool_use_id: c.id, type: 'tool_result', content: [{ type: 'text', text: 'Done.' }] })) },
            uuid: `${ctx.id}-h2`,
            timestamp: at,
          },
        ]
          .map((r) => JSON.stringify(r))
          .join('\n') + '\n',
      );
      // The background subagent starts, but its own log is not there yet: its row has no run id.
      const live = goLive(ctx);
      const sectionSel = '#side-body details[data-section="agents"]';
      /** The Subagents section as shown: each row's title and whether it has a run id, the heading's count, and the groups. */
      const state = async () =>
        (await transcript(ctx)).evaluate((sel) => {
          const section = document.querySelector(sel);
          if (!section) return undefined;
          const lis = [...section.querySelectorAll('.side-list > li')];
          return {
            rows: lis.map((li) => ({ title: li.querySelector('.side-main')?.textContent || '', id: li.querySelector('[data-agent]')?.dataset.agent || '', shown: !li.hidden })),
            count: Number(section.querySelector('.side-count')?.textContent || 0),
            heads: [...section.querySelectorAll('.side-group-head')].map((h) => h.textContent),
            groupTotal: [...section.querySelectorAll('.side-group-head span')].reduce((n, s) => n + Number(s.textContent), 0),
            held: section.matches(':hover'),
          };
        }, sectionSel);
      let w;
      const until = (what, check, timeout = 15_000) =>
        waitFor(what, async () => {
          w = await state();
          return !!w && check(w);
        }, timeout).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(w)}`);
        });
      const mine = (s) => s.rows.filter((r) => r.title === SUBAGENT);
      try {
        await openTranscript(ctx);
        await waitFor('the transcript notice to list the subagent', async () => (await noticeText(ctx)).includes(SUBAGENT), 20_000);
        const frame = await transcript(ctx);
        if (!(await frame.$eval('body', (b) => b.classList.contains('side-open')))) await frame.click('#side-toggle');
        await until('the subagent to show as the 11th row, with no run id', (s) => s.count === 11 && s.rows.length === 11 && mine(s).length === 1 && !mine(s)[0].id);
        // The pointer is on the section; its run log is written, and the page is drawn again with the row's run id.
        await frame.hover(`${sectionSel} .side-list > li:first-child`);
        const projectDir = path.dirname(logPath(ctx.s, ctx.id));
        const files = liveRunFiles({ id: ctx.id, cwd: ctx.s.work });
        for (const rel of Object.keys(files).sort((a, b) => Number(b.endsWith('.meta.json')) - Number(a.endsWith('.meta.json')))) {
          mkdirSync(path.dirname(path.join(projectDir, rel)), { recursive: true });
          writeFileSync(path.join(projectDir, rel), files[rel]);
        }
        await until('the held row to take its run id', (s) => s.rows.some((r) => r.id === LIVE_AGENT), 20_000);
        assert(w.held, `the pointer left the section: ${JSON.stringify(w)}`);
        assert(mine(w).length === 1, `the subagent shows ${mine(w).length} times while held: ${JSON.stringify(w)}`);
        assert(w.rows.length === w.count && w.count === 11, `the section counts ${w.count} and shows ${w.rows.length} rows: ${JSON.stringify(w)}`);
        assert(!w.heads.length || w.groupTotal === w.rows.length, `the groups count ${w.groupTotal} of ${w.rows.length} rows: ${JSON.stringify(w)}`);
        assert(w.rows.indexOf(mine(w)[0]) === 10 && !mine(w)[0].shown, `the row moved while held: ${JSON.stringify(w)}`);
        // The pointer leaves: it goes first under Running, once.
        await frame.hover('.hero h1');
        await until('the running subagent to go first under Running once the pointer has left', (s) => s.heads[0] === 'Running1' && s.rows[0]?.id === LIVE_AGENT && s.rows[0].shown);
        assert(mine(w).length === 1 && w.rows.length === 11 && w.groupTotal === 11 && JSON.stringify(w.heads) === '["Running1","Done10"]', `once released: ${JSON.stringify(w)}`);
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'live-chat-here',
    prompt: 'E2E live elsewhere, Chat here',
    async run(ctx) {
      const live = goLive(ctx);
      const text = 'Not while the terminal has it.';
      try {
        const frame = await openTranscript(ctx);
        await waitFor('the transcript notice', async () => (await noticeText(ctx)).includes(LIVE_LABEL), 20_000);
        await chatHere(frame);
        await send(await transcript(ctx), text);
        await liveModal(ctx, 'Chatting here as well', "Don't Chat");
        await nothingOpened(ctx);
        await waitFor('the message to stay in the box', async () => (await composerText(ctx)) === text, 5_000);
      } finally {
        live.exit();
      }
    },
  },
];

// ---------- Chat here with a GitHub Copilot CLI session (stand-in-copilot.mjs) ----------

const COPILOT = 'copilot-cli';
const SHELL_ID = 'e2e00000-shell&echo-e2e-injected';
const SHELL_PROMPT = 'E2E Copilot session id with a shell character';
/** copilot-model-pick's session, which seed() gives a `session.model_change` to e2e-model-one (SA-334). */
const COPILOT_MODEL_PROMPT = 'E2E Copilot pick the model';
/** True once no process has the pid any more: Stop kills a Copilot turn, so its stand-in records no exit. */
const pidGone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return err.code === 'ESRCH';
  }
};
/**
 * The `/` menu's rows in a Copilot CLI tab (SA-339): the stand-in's skills that the model loads, in its order. Its
 * model-only, hidden, disabled and built-in skills are not offered.
 */
const COPILOT_SKILL_ROWS = [
  { name: '/e2e-copilot-skill', kind: 'skill' },
  { name: '/e2e-copilot-notes', kind: 'skill' },
];
/** The user messages in a Copilot session's log, in order. */
const copilotUsers = (ctx) =>
  logText(ctx.s, ctx.id, COPILOT)
    .split('\n')
    .filter((l) => l.includes('"type":"user.message"'))
    .map((l) => JSON.parse(l).data.content);
const starts = (ctx) => events(ctx.s, ctx.id).filter((e) => e.event === 'start');
/**
 * The chat bar after a turn. The long-lived runtime (SA-395) is still up between turns, as a Claude Code chat's process
 * is, so the bar says "Ready · Last turn …"; with a process per message it says "Last turn …".
 */
const LAST_TURN = /^(Ready · )?Last turn \d/;
/** The tool modes need the runtime's permission answers to show: a message with "edit" makes the stand-in ask for a write. */
const toolNotes = (ctx, id = ctx.id) => events(ctx.s, id).filter((e) => e.event === 'tool');
/** Makes the stand-in's runtime report protocol `version`, so the chat falls back to a process per message, for `fn`. */
async function withRuntimeProtocol(ctx, version, fn) {
  const file = path.join(ctx.s.copilot, 'e2e-runtime-protocol.txt');
  writeFileSync(file, String(version));
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}
/** Makes the stand-in's runtime say the session's folder is not trusted in Copilot CLI, for `fn`. */
async function withFolderUntrusted(ctx, fn) {
  const file = path.join(ctx.s.copilot, 'e2e-folder-untrusted.txt');
  writeFileSync(file, '');
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}
/** Whether a turn's `start` says the options that follow Copilot CLI's folder trust are 'on', 'off' or neither. */
const repositoryOptions = (start) => {
  const [discovery, hooks, excluded] = [start.options?.enableConfigDiscovery, start.options?.hooks?.enableRepositoryHooks, JSON.stringify(start.options?.tools?.excludedTools)];
  return discovery === true && hooks === true && excluded === '[]' ? 'on' : discovery === false && hooks === false && excluded === '["lsp"]' ? 'off' : undefined;
};
/** Seeds a Copilot CLI session in a folder of its own, `name`, so what the window keeps about the folder is this scenario's alone. */
const inFolder = (name) => ({
  files: ({ id, cwd }) => {
    const folder = path.join(path.dirname(cwd), name);
    mkdirSync(folder, { recursive: true });
    return { 'workspace.yaml': `id: ${id}\ncwd: ${folder}\n` };
  },
});
/** Runs `fn` with the sidebar's project group `name` open: it starts closed, as it is not the window's folder. */
async function withGroupOpen(ctx, name, fn) {
  const item = ctx.page.locator('.activitybar .action-item', { has: ctx.page.locator('[aria-label^="SessionsAI"]') }).first();
  if (!/\bchecked\b/.test((await item.getAttribute('class')) ?? '')) await item.click();
  const side = await frameWith(ctx.page, '#list.list', 'the sidebar');
  const group = side.locator('.group').filter({ has: side.locator('.group-label', { hasText: new RegExp(`^${name}$`) }) });
  const closed = async () => /\bcollapsed\b/.test((await group.getAttribute('class')) ?? '');
  await group.waitFor({ timeout: 10_000 });
  const wasClosed = await closed();
  if (wasClosed) {
    await group.locator('.group-header').click();
    await waitFor(`the ${name} group to open`, async () => !(await closed()));
  }
  try {
    return await fn();
  } finally {
    if (wasClosed && !(await closed().catch(() => true))) await group.locator('.group-header').click().catch(() => undefined);
  }
}
/**
 * Seeds a Copilot CLI session that was set to Allow All in the terminal: the log as makeSandbox writes it, and the record
 * 1.0.123 adds then.
 */
const allowAllInTerminal = (prompt) => ({
  log: ({ id, cwd }) => {
    const at = (s) => new Date(Date.now() - 24 * 3600 * 1000 + s * 1000).toISOString();
    const ids = [1, 2, 3, 4].map((n) => `${id.slice(0, 8)}-c${n}`);
    return [
      { type: 'session.start', data: { sessionId: id, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd } } },
      { type: 'user.message', data: { content: prompt, transformedContent: prompt } },
      { type: 'assistant.message', data: { messageId: `${id.slice(0, 8)}-m1`, model: 'copilot-stand-in', content: 'Ready when you are.', toolRequests: [] } },
      { type: 'session.permissions_changed', data: { previousAllowAllPermissions: false, allowAllPermissions: true, previousAllowAllPermissionMode: 'off', allowAllPermissionMode: 'on' } },
    ]
      .map((r, i) => JSON.stringify({ ...r, id: ids[i], timestamp: at(i), parentId: ids[i - 1] ?? null }) + '\n')
      .join('');
  },
});
const modeRecords = (ctx) => logText(ctx.s, ctx.id, COPILOT).split('\n').filter((l) => l.includes('"type":"session.permissions_changed"')).length;
/** The permission mode the session's log ends in, as Copilot CLI writes it: `off` (Manual), `auto` (Assisted), `on` (Allow All). */
const lastLoggedMode = (ctx) => {
  const last = logText(ctx.s, ctx.id, COPILOT).split('\n').findLast((l) => l.includes('"type":"session.permissions_changed"'));
  return last && JSON.parse(last).data.allowAllPermissionMode;
};
/** Runs `fn` with `put`, which writes what the user's Copilot CLI settings have under `sandbox`; it is gone afterwards. */
async function withSandboxSetting(ctx, fn) {
  const file = path.join(ctx.s.copilot, 'settings.json');
  try {
    return await fn((sandbox) => writeFileSync(file, JSON.stringify({ sandbox })), file);
  } finally {
    rmSync(file, { force: true });
  }
}
const SANDBOX_ON = "Copilot CLI's sandbox is on here, as in your Copilot CLI settings. Commands run inside it.";
/** The dialog about the folder `name`, checked for what it says. */
async function trustDialog(ctx, name) {
  const box = await modal(ctx, `Trust the folder "${name}" in GitHub Copilot CLI?`);
  const text = (await box.textContent()) || '';
  assert(text.includes("the repository's skills, custom agents, hooks and MCP servers"), `the dialog does not say what trusting loads: ${text}`);
  return box;
}
const trustAnswers = (ctx, since) => events(ctx.s).filter((e) => e.i >= since && e.event === 'copilot-trust-answer').map((e) => e.answer);
const turnEnds = (ctx) => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length;
/** Sends `text`, which starts a background command, and waits for the reply to end: the command's note, its process still there. */
async function startInBackground(ctx, text) {
  const ended = turnEnds(ctx);
  const known = events(ctx.s, ctx.id).filter((e) => e.event === 'background').length;
  await send(await transcript(ctx), text);
  await waitFor('the reply that started it to end', () => turnEnds(ctx) > ended, 30_000);
  const command = events(ctx.s, ctx.id).filter((e) => e.event === 'background')[known];
  assert(command && !pidGone(command.pid), `the background command: ${JSON.stringify(command)}`);
  await waitFor('the bar to name what still runs', async () => (await chatState(ctx)).includes(`"${command.command}"`), 10_000);
  return command;
}
/** Has the stand-in's background command end; its own turn's reply then holds for releaseReply with `hold`. */
const finishBackground = (ctx, hold = false) => writeFileSync(path.join(ctx.s.copilot, `e2e-finish-${ctx.id}`), hold ? 'hold' : '');
const buttonShown = async (ctx, id) => (await transcript(ctx)).$eval(id, (b) => !b.hidden);
const tipOf = async (ctx, id) => (await transcript(ctx)).$eval(id, (b) => b.getAttribute('data-tip') || b.title);
/** Empties the box and types `/` in it, and gives the menu's rows. */
async function slashRowsNow(ctx) {
  // Not Ctrl+A: see copilot-slash-menu-refresh.
  await (await transcript(ctx)).fill('#composer-input', '');
  await (await transcript(ctx)).click('#composer-input');
  await waitFor('the menu to be closed', async () => !(await slashOpen(ctx)), 3_000);
  await ctx.page.keyboard.type('/');
  await waitFor('the / menu to open', () => slashOpen(ctx), 10_000);
  return slashRows(ctx);
}
const toastText = (ctx) => ctx.page.locator('.notifications-toasts .notification-toast').allTextContents().then((t) => t.join('\n'));

// ---------- Continue in terminal and back (SA-218) ----------

const OUT_NOTICE = /This session is open in a terminal\. Come back here to carry on chatting\./;
const BACK_BUTTON = '#chat-live .tab-notice button[data-notice="backToChat"]';
const SHOW_BUTTON = '#chat-live .tab-notice button[data-notice="showTerminal"]';
const tabNoticeText = async (ctx) => (await transcript(ctx)).$eval('#chat-live', (el) => el.querySelector('.tab-notice')?.textContent || '');
/** The terminal's editor tab, named after the session as Continue in terminal names it. */
const terminalTab = (ctx) => ctx.page.locator('.tabs-container .tab', { hasText: `Claude Code · ${ctx.title.slice(0, 40)}` }).first();

/**
 * Continue in terminal from the ⌃ menu next to Send: returns the terminal stub's `terminal-up` event (the stub stays
 * up, withTerminalStayingUp) once it is at its prompt, with the out notice and both its buttons on the page. `picks` are
 * the arguments expected after `--resume <id>`: the tab's model and level, when it passes any.
 */
async function goToTerminal(ctx, picks = []) {
  const since = (events(ctx.s).at(-1)?.i ?? -1) + 1;
  const frame = await transcript(ctx);
  if (await frame.$eval('#composer-menu', (m) => m.hidden)) await frame.click('#composer-more');
  assert(
    (await frame.$eval('#composer-menu [data-to-terminal]', (b) => b.textContent.trim())) === 'Continue in terminal',
    'the ⌃ menu has no Continue in terminal',
  );
  await frame.click('#composer-menu [data-to-terminal]');
  const up = await waitFor('the terminal to start Claude Code', () => events(ctx.s, ctx.id).find((e) => e.event === 'terminal-up' && e.i >= since), 20_000);
  const resumed = events(ctx.s, ctx.id).find((e) => e.event === 'terminal-resume' && e.i >= since);
  assert(resumed && resumed.argv.slice(-2 - picks.length).join(' ') === ['--resume', ctx.id, ...picks].join(' '), `the terminal ran ${JSON.stringify(resumed?.argv)}`);
  await waitFor('the notice that the session is in a terminal', async () => OUT_NOTICE.test(await tabNoticeText(ctx)), 10_000);
  const f = await transcript(ctx);
  assert((await f.$eval(SHOW_BUTTON, (b) => b.textContent.trim())) === 'Show Terminal', 'the notice has no Show Terminal');
  assert((await f.$eval(BACK_BUTTON, (b) => b.textContent.trim())) === 'Back to chat here', 'the notice has no Back to chat here');
  return up;
}

/** A Copilot CLI session's terminal tab, named as Continue in terminal names it (SA-335). */
const copilotTerminalTab = (ctx) => ctx.page.locator('.tabs-container .tab', { hasText: `GitHub Copilot CLI · ${ctx.title.slice(0, 40)}` }).first();

/** Opens the ⌃ menu next to Send and picks Continue in terminal, checking it is there. */
async function openToTerminalItem(ctx) {
  // The item is drawn with the menu from the chat's state, so a page drawn anew just before can open it without the
  // item for a moment; the menu is looked at again, on the page now in front, until it has it (SA-470).
  let frame;
  let items = '';
  await waitFor('Continue in terminal in the ⌃ menu', async () => {
    frame = await transcript(ctx);
    if (await frame.$eval('#composer-menu', (m) => m.hidden)) await frame.click('#composer-more');
    items = await frame.$eval('#composer-menu', (m) => [...m.querySelectorAll('button')].map((b) => b.textContent.trim()).join(' | '));
    return (await frame.$eval('#composer-menu [data-to-terminal]', (b) => b.textContent.trim()).catch(() => '')) === 'Continue in terminal';
  }, 5_000).catch((err) => {
    throw new Error(`${err.message}: the menu has ${items || 'nothing'}`);
  });
  await frame.click('#composer-menu [data-to-terminal]');
}

/**
 * Continue in terminal from a Copilot CLI tab between turns (SA-335): returns the terminal stub's `terminal-resume`
 * event once the stub is up, with the out notice and both its buttons on the page.
 */
async function copilotToTerminal(ctx) {
  const since = (events(ctx.s).at(-1)?.i ?? -1) + 1;
  await openToTerminalItem(ctx);
  await waitFor('the terminal to start Copilot CLI', () => events(ctx.s, ctx.id).find((e) => e.event === 'terminal-up' && e.i >= since), 20_000);
  const resumed = events(ctx.s, ctx.id).find((e) => e.event === 'terminal-resume' && e.i >= since);
  assert(resumed && resumed.argv.slice(-2).join(' ') === `--resume ${ctx.id}`, `the terminal ran ${JSON.stringify(resumed?.argv)}`);
  await waitFor('the notice that the session is in a terminal', async () => OUT_NOTICE.test(await tabNoticeText(ctx)), 10_000);
  const f = await transcript(ctx);
  assert((await f.$eval(SHOW_BUTTON, (b) => b.textContent.trim())) === 'Show Terminal', 'the notice has no Show Terminal');
  // media/tooltip.js moves a title to data-tip.
  const tip = await f.$eval(BACK_BUTTON, (b) => b.getAttribute('data-tip') || b.title);
  assert(tip === 'Exit GitHub Copilot CLI in the terminal and carry on chatting in this tab', `Back to chat here's tooltip is "${tip}"`);
  return resumed;
}

/**
 * Runs `fn()` with `claudeSessions.copilotCommand` naming a `copilot.cmd` that `kind` (npm, npm 12 or pnpm) writes for the
 * @github/copilot package, in a folder of its own, then puts the sandbox's command back. The script runs the PATH's node
 * with a file that notes `script-start`, with the variable it got and which node it is, and goes on as the terminal stub.
 * With `nodeDir`, terminals get a PATH that starts with that folder. Windows only.
 */
async function withCopilotScript(ctx, kind, nodeDir, fn) {
  const { npm12NodeShim, npmNodeShim, pnpmNodeShim } = createRequire(import.meta.url)(path.join(ROOT, 'test', 'helpers', 'cmdShims.js'));
  const stub = ctx.s.terminalStub.split(' ')[1];
  const dir = path.join(ctx.s.dir, `${kind}${nodeDir ? ' own PATH' : ''} copilot`);
  const loader = 'node_modules\\@github\\copilot\\npm-loader.js';
  const command = path.join(dir, 'copilot.cmd');
  mkdirSync(path.dirname(path.join(dir, loader)), { recursive: true });
  writeFileSync(
    path.join(dir, loader),
    `require('fs').appendFileSync(${JSON.stringify(ctx.s.events)}, JSON.stringify({ event: 'script-start', variable: process.env.NoDefaultCurrentDirectoryInExePath ?? null, node: process.execPath }) + '\\n');\nimport(${JSON.stringify(pathToFileURL(stub).href)});\n`,
  );
  writeFileSync(command, { npm: npmNodeShim, 'npm 12': npm12NodeShim, pnpm: pnpmNodeShim }[kind](loader));
  const terminalPath = (value) => {
    const file = path.join(ctx.s.userData, 'User', 'settings.json');
    const { 'terminal.integrated.env.windows': _, ...settings } = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...settings, ...(value ? { 'terminal.integrated.env.windows': { PATH: value } } : {}) }, null, 2));
  };
  try {
    // VS Code reads the whole file again for the change after this one, which setSetting waits for.
    if (nodeDir) terminalPath(`${nodeDir};\${env:PATH}`);
    await setSetting(ctx, 'claudeSessions.copilotCommand', command);
    return await fn();
  } catch (err) {
    await ctx.failed?.(err);
    throw err;
  } finally {
    if (nodeDir) terminalPath(undefined);
    await setSetting(ctx, 'claudeSessions.copilotCommand', ctx.s.terminalStub);
  }
}

/** Waits for the session to be back in Chat here: the notice gone, the chat bar showing, and the keyboard in the box. */
async function backInChat(ctx) {
  await waitFor('the notice to go', async () => !(await tabNoticeText(ctx)), 15_000);
  await waitFor('Chat here to be picked', async () => (await transcript(ctx)).$eval('#chat-bar', (el) => !el.hidden), 5_000);
  await waitFor('the box to have the keyboard', async () => (await transcript(ctx)).evaluate(() => document.activeElement?.id === 'composer-input'), 5_000).catch(async (err) => {
    const page = await (await transcript(ctx)).evaluate(() => ({ active: document.activeElement?.id || document.activeElement?.tagName, hasFocus: document.hasFocus() }));
    const workbench = await ctx.page.evaluate(() => document.activeElement?.className || document.activeElement?.tagName);
    throw new Error(`${err.message}; page ${JSON.stringify(page)}, workbench "${workbench}"`);
  });
}

/**
 * Where the terminal's editor tab is beside the transcript's (SA-219): each one's editor group (its index among the
 * editor area's groups, -1 when it has no tab there) and whether the terminal's group starts at or right of the
 * transcript group's right edge.
 */
const terminalPlace = (ctx) =>
  ctx.page.evaluate(
    ({ transcriptTitle, terminalName }) => {
      const groups = [...document.querySelectorAll('.part.editor .editor-group-container')];
      const groupOf = (has) => groups.findIndex((g) => [...g.querySelectorAll('.tabs-container .tab')].some((t) => has(t.textContent || '')));
      const transcript = groupOf((text) => text.includes(transcriptTitle) && !text.includes(terminalName));
      const terminal = groupOf((text) => text.includes(terminalName));
      const right = transcript >= 0 && terminal >= 0 && groups[terminal].getBoundingClientRect().left >= groups[transcript].getBoundingClientRect().right - 2;
      return { groups: groups.length, transcript, terminal, right };
    },
    { transcriptTitle: ctx.title, terminalName: `Claude Code · ${ctx.title.slice(0, 40)}` },
  );
/** Whether the keyboard is in a terminal, and in which part of the window: 'editor' or 'panel' (or false). */
const terminalKeyboard = (ctx) =>
  ctx.page.evaluate(() => {
    const el = document.activeElement;
    if (!el?.closest('.terminal-wrapper, .xterm')) return false;
    return el.closest('.part.panel') ? 'panel' : el.closest('.part.editor') ? 'editor' : 'elsewhere';
  });

// ---------- Rewind on a prompt (SA-324) ----------

/** The Rewind button of the logged prompt whose text has `needle`. */
const rewindButton = (needle) => `.conversation .msg.user:has-text(${JSON.stringify(needle)}) .msg-rewind`;
/** The Rewind button of the logged prompt with `needle`, as the page has it: greyed out, and what its tooltip says. */
const rewindShown = async (ctx, needle) =>
  (await transcript(ctx)).evaluate((n) => {
    const msg = [...document.querySelectorAll('.conversation .msg.user')].find((m) => (m.textContent || '').includes(n));
    const b = msg?.querySelector('.msg-rewind');
    return b ? { shown: getComputedStyle(b).display !== 'none', disabled: b.getAttribute('aria-disabled') === 'true', tip: b.getAttribute('data-tip') || b.title || '' } : null;
  }, needle);
/** The logged prompts' texts, top to bottom, and whether the "Rewound" line is drawn. */
const loggedPrompts = async (ctx) =>
  (await transcript(ctx)).evaluate(() => ({
    prompts: [...document.querySelectorAll('.conversation .msg.user:not(.chat-pending) .bubble')].map((b) => (b.textContent || '').trim()),
    rewound: [...document.querySelectorAll('.conversation .divider.system')].some((d) => /Rewound/.test(d.textContent || '')),
  }));
/**
 * Presses Rewind on the logged prompt with `needle`, waits for the confirm, and returns its text and buttons. `title`:
 * the confirm's question (a prompt taken into a running turn asks about "this message").
 */
async function rewindConfirmShown(ctx, needle, title = 'Rewind to before this prompt?') {
  await waitInTranscript(ctx, rewindButton(needle), `the Rewind button on "${needle}"`, 15_000);
  let shown;
  await waitFor(`Rewind on "${needle}" to be offered`, async () => (shown = await rewindShown(ctx, needle))?.shown && !shown.disabled, 15_000).catch((e) => {
    throw new Error(`${e.message}: ${JSON.stringify(shown)}`);
  });
  await click(ctx, rewindButton(needle));
  const box = await modal(ctx, title);
  const buttons = (await box.locator('.monaco-button').allTextContents()).map((t) => t.trim()).filter(Boolean);
  return { box, text: (await box.textContent()) || '', buttons };
}
const rewindEvents = (ctx) => events(ctx.s, ctx.id).filter((e) => e.event === 'rewind-files' || e.event === 'rewind-conversation');

/**
 * Sends `prompt` (a "long tool" turn) and, while its tool runs, `now` with Send now, and waits until the turn that took
 * it in has ended and the message is drawn from the log. Returns the message's attachment record, its `source_uuid`,
 * and the uuid of the prompt that started the turn, both of which its Rewind button must name (SA-408, SA-418).
 */
async function messageTakenIn(ctx, prompt, now) {
  const frame = await openTranscript(ctx);
  await chatHere(frame);
  await send(frame, prompt);
  await waitEvent(ctx.s, ctx.id, 'tool-running', undefined, 15_000);
  await send(await transcript(ctx), now);
  await waitFor(`"${now}" to show as queued`, async () => (await queuedShown(ctx)).some((t) => t.includes(now)), 5_000);
  await queuedAction(ctx, now, 'send');
  await waitEvent(ctx.s, ctx.id, 'joined-turn', (e) => e.text === now, 15_000);
  await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
  await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 30_000);
  const records = logText(ctx.s, ctx.id)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const attachment = records.find((r) => r.type === 'attachment' && r.attachment?.type === 'queued_command' && JSON.stringify(r.attachment.prompt).includes(now));
  assert(attachment?.attachment.source_uuid, 'the message was not logged as taken into the turn');
  const source = attachment.attachment.source_uuid;
  const starter = records.find((r) => r.type === 'user' && !r.isMeta && JSON.stringify(r.message?.content ?? '').includes(prompt))?.uuid;
  assert(starter, 'the prompt that started the turn is not in the log');
  await waitFor('the message drawn from the log', async () => (await userBubbles(ctx, now)) === 1 && !(await liveText(ctx)).includes(now), 15_000);
  const button = await (await transcript(ctx)).evaluate((t) => {
    const b = [...document.querySelectorAll('.conversation .msg.user:not(.chat-pending)')].find((m) => (m.textContent || '').includes(t))?.querySelector('.msg-rewind');
    return b ? { rewind: b.dataset.rewind, midTurn: b.dataset.midTurn, turnPrompt: b.dataset.turnPrompt } : null;
  }, now);
  assert(button?.rewind === source && button.midTurn === '1' && button.turnPrompt === starter, `the message's Rewind button: ${JSON.stringify(button)}, source_uuid ${source}, starting prompt ${starter}`);
  return { attachment, source, starter };
}

const REWIND_SCENARIOS = [
  {
    // The latest prompt, conversation and code: the confirm lists the file Claude edited, the edit is undone, the
    // prompt leaves the transcript for the "Rewound" line, and its text is back in the box. The stand-in gets the dry
    // run, then the conversation, then the files.
    name: 'rewind-latest-conversation-and-code',
    prompt: 'E2E rewind the latest prompt with its code',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const prompt = 'Edit file notes, please.';
      await send(frame, prompt);
      const asked = await waitEvent(ctx.s, ctx.id, 'edit-asked');
      await click(ctx, '#chat-live .chat-permission.active button[data-perm="allow"]');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(readFileSync(asked.file, 'utf8') === 'alpha\nhello world\nomega\n', 'the edit did not change the file');
      await waitFor('the prompt in the logged conversation', () => logged(ctx, prompt), 15_000);
      const shown = await rewindShown(ctx, prompt);
      assert(shown && shown.shown && !shown.disabled, `the Rewind button: ${JSON.stringify(shown)}`);
      const { box, text, buttons } = await rewindConfirmShown(ctx, prompt);
      assert(text.includes(path.basename(asked.file)), `the confirm does not list the file: ${text}`);
      assert(text.includes('+1 −1 lines'), `the confirm does not give the line counts: ${text}`);
      assert(text.includes('Changes made by shell commands are not undone.'), `the confirm does not say shell changes stay: ${text}`);
      assert(buttons[0] === "Don't Rewind" && buttons[1] === 'Conversation and Code' && buttons.includes('Conversation Only'), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Conversation and Code' }).first().click();
      await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 10_000);
      assert(readFileSync(asked.file, 'utf8') === 'alpha\nhelo world\nomega\n', `the file was not put back: ${JSON.stringify(readFileSync(asked.file, 'utf8'))}`);
      const order = rewindEvents(ctx).map((e) => (e.event === 'rewind-files' ? `files${e.dryRun ? '-dry' : ''}` : 'conversation'));
      assert(JSON.stringify(order) === JSON.stringify(['files-dry', 'conversation', 'files']), `the stand-in got: ${order.join(', ')}`);
      await waitFor('the prompt to leave the transcript for the Rewound line', async () => {
        const l = await loggedPrompts(ctx);
        return l.rewound && !l.prompts.some((p) => p.includes(prompt));
      }, 15_000);
      await waitFor('the prompt back in the box', async () => (await composerText(ctx)) === prompt, 5_000);
      assert(/restored the files/.test(await liveText(ctx)), `the chat says: ${await liveText(ctx)}`);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'start').length === 1, 'a second chat process started');
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    // Code Only (SA-330): the edit is undone, and nothing else changes. The prompt stays in the transcript with no
    // "Rewound" line, the box stays empty, and the chat says how many files went back. The stand-in gets the dry run
    // and the files, never the conversation.
    name: 'rewind-code-only',
    prompt: 'E2E rewind only the code of the latest prompt',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const prompt = 'Edit file notes, please.';
      await send(frame, prompt);
      const asked = await waitEvent(ctx.s, ctx.id, 'edit-asked');
      await click(ctx, '#chat-live .chat-permission.active button[data-perm="allow"]');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(readFileSync(asked.file, 'utf8') === 'alpha\nhello world\nomega\n', 'the edit did not change the file');
      await waitFor('the prompt in the logged conversation', () => logged(ctx, prompt), 15_000);
      const { box, buttons } = await rewindConfirmShown(ctx, prompt);
      assert(JSON.stringify(buttons.filter((b) => b !== 'Cancel')) === JSON.stringify(["Don't Rewind", 'Conversation and Code', 'Conversation Only', 'Code Only']), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Code Only' }).first().click();
      await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 10_000);
      assert(readFileSync(asked.file, 'utf8') === 'alpha\nhelo world\nomega\n', `the file was not put back: ${JSON.stringify(readFileSync(asked.file, 'utf8'))}`);
      const order = rewindEvents(ctx).map((e) => (e.event === 'rewind-files' ? `files${e.dryRun ? '-dry' : ''}` : 'conversation'));
      assert(JSON.stringify(order) === JSON.stringify(['files-dry', 'files']), `the stand-in got: ${order.join(', ')}`);
      await waitFor('the notice that the files went back', async () => /Files restored to before this prompt \(1 file\)\./.test(await liveText(ctx)), 5_000);
      const l = await loggedPrompts(ctx);
      assert(!l.rewound && l.prompts.some((p) => p.includes(prompt)), `the transcript changed: ${JSON.stringify(l)}`);
      assert((await composerText(ctx)) === '', `the box holds "${await composerText(ctx)}"`);
      assert(!logText(ctx.s, ctx.id).includes('"rewound":true'), 'the log was rewound');
    },
  },
  {
    // `/rewind` typed in the box (SA-330): Claude Code does not run it in Chat here's mode, so it stays in the box and
    // the tab points at the Rewind button. Nothing is sent, with or without a chat running.
    name: 'rewind-command-typed',
    prompt: 'E2E /rewind typed in Chat here',
    async run(ctx) {
      const notice = async () => (await transcript(ctx)).$eval('#chat-live', (el) => el.querySelector('.tab-notice')?.textContent || '');
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, '/rewind');
      await waitFor('the notice to use the Rewind button', async () => /Use the Rewind button on a prompt to rewind here\./.test(await notice()), 5_000);
      assert((await composerText(ctx)) === '/rewind', `the box holds "${await composerText(ctx)}", not /rewind`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'start'), '/rewind started a chat process');
      // A message goes as usual and takes the notice away; then `/rewind` with the chat running is not sent either.
      await send(await transcript(ctx), 'Hello after the refused rewind, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor('the notice to go', async () => !(await notice()), 5_000);
      await send(await transcript(ctx), '/rewind to the start');
      await waitFor('the notice again', async () => /Use the Rewind button on a prompt to rewind here\./.test(await notice()), 5_000);
      assert((await composerText(ctx)) === '/rewind to the start', `the box holds "${await composerText(ctx)}"`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && /^\/rewind/.test(e.text)), '/rewind went to Claude as a turn');
    },
  },
  {
    // An earlier prompt, conversation only, from a tab whose chat has ended: the rewind starts a process for itself,
    // names the latest prompt the page shows (Claude Code refuses an earlier process's prompt without it), and leaves
    // the files alone. The cut prompt had an image: it comes back in the box with the text (SA-330). The next message
    // goes on the new branch, with it.
    name: 'rewind-earlier-conversation-only',
    prompt: 'E2E rewind an earlier prompt, conversation only',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const first = 'Remember the word apple, quick reply.';
      const second = 'Remember the word banana, quick reply.';
      const turnEnds = () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length;
      for (const [k, text] of [first, second].entries()) {
        if (k === 0) {
          await giveImages(await transcript(ctx), [{ name: 'a.png', type: 'image/png', data: PNG }]);
          await waitFor('the thumbnail in the box', async () => (await thumbnails(ctx)).length === 1, 5_000);
        }
        await send(await transcript(ctx), text);
        await waitFor(`turn ${k + 1} to end`, () => turnEnds() > k, 30_000);
        await waitFor(`"${text}" in the logged conversation`, () => logged(ctx, text), 30_000);
        await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 30_000);
      }
      await click(ctx, '#chat-end');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 15_000);
      const prompts = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').length;
      assert(prompts === 2, `the stand-in ran ${prompts} turns`);
      const { box, text, buttons } = await rewindConfirmShown(ctx, first);
      assert(text.includes('Claude changed no files since this prompt.'), `the confirm says: ${text}`);
      assert(JSON.stringify(buttons.filter((b) => b !== 'Cancel')) === JSON.stringify(["Don't Rewind", 'Conversation Only']), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Conversation Only' }).first().click();
      await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 15_000);
      const starts = events(ctx.s, ctx.id).filter((e) => e.event === 'start');
      assert(starts.length === 2, `${starts.length} chat processes started, not a second one for the rewind`);
      const conv = events(ctx.s, ctx.id).find((e) => e.event === 'rewind-conversation');
      assert(conv?.rewound && typeof conv.lastSeen === 'string', `the conversation rewind: ${JSON.stringify(conv)}`);
      assert(!rewindEvents(ctx).some((e) => e.event === 'rewind-files' && !e.dryRun), 'Conversation Only restored files');
      await waitFor('only the first prompt left, with the Rewound line', async () => {
        const l = await loggedPrompts(ctx);
        return l.rewound && !l.prompts.some((p) => p.includes(first) || p.includes(second)) && l.prompts.some((p) => p.includes(ctx.title));
      }, 15_000);
      await waitFor('the cut prompt back in the box', async () => (await composerText(ctx)) === first, 5_000);
      await waitFor('its image back in the box', async () => (await thumbnails(ctx)).length === 1, 5_000);
      assert((await thumbnails(ctx))[0] === `data:image/png;base64,${PNG}`, 'the thumbnail in the box is not the prompt image');
      assert(/Its text and images are back in the message box/.test(await liveText(ctx)), `the chat says: ${await liveText(ctx)}`);
      // Sent again, changed: it goes on the new branch, parented where the cut prompt was, with its image.
      const promptText = (r) => (typeof r.message?.content === 'string' ? r.message.content : Array.isArray(r.message?.content) ? r.message.content.map((b) => b?.text ?? '').join('') : '');
      const cut = logText(ctx.s, ctx.id).split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'user' && promptText(r) === first);
      assert(cut, 'the cut prompt is not in the log');
      const again = 'Remember the word cherry, quick reply.';
      await send(await transcript(ctx), again);
      const restart = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === again, 15_000);
      assert(JSON.stringify(restart.images) === JSON.stringify([{ mediaType: 'image/png', bytes: PNG_BYTES }]), `Claude got ${JSON.stringify(restart.images)}`);
      await waitFor('the new prompt in the log', () => logText(ctx.s, ctx.id).includes(again), 10_000);
      const sent = logText(ctx.s, ctx.id).split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.type === 'user' && promptText(r) === again);
      assert(sent.parentUuid === cut.parentUuid, `the new prompt is parented on ${sent.parentUuid}, not ${cut.parentUuid}`);
      await waitFor('the new turn to end', () => turnEnds() === 3, 30_000);
      await waitFor('the new prompt in the transcript, under the first', async () => (await loggedPrompts(ctx)).prompts.some((p) => p.includes(again)), 15_000);
    },
  },
  {
    // The latest thing sent is a slash command (SA-332): it has no Rewind button, but Claude Code refuses a rewind from
    // a later process unless the request names the command's record as the latest prompt seen. Rewinding the prompt
    // before it, conversation only, from a tab whose chat has ended, names that record and goes through.
    name: 'rewind-after-slash-command',
    prompt: 'E2E rewind after a slash command',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const first = 'Remember the word apple, quick reply.';
      const second = 'Remember the word banana, quick reply.';
      const command = '/e2e-skill';
      const turnEnds = () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length;
      for (const [k, text] of [first, second, command].entries()) {
        await send(await transcript(ctx), text);
        await waitFor(`turn ${k + 1} to end`, () => turnEnds() > k, 30_000);
        await waitFor(`"${text}" in the logged conversation`, () => logged(ctx, text), 30_000);
        await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 30_000);
      }
      // The `/` menu closes once the command has gone (SA-409), so it does not cover the Rewind button below it.
      assert(!(await slashOpen(ctx)), 'the / menu is still open over the conversation after the command was sent');
      const records = () => logText(ctx.s, ctx.id).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const commandRecord = records().find((r) => r.type === 'user' && typeof r.message?.content === 'string' && r.message.content.includes(`<command-name>${command}</command-name>`));
      assert(commandRecord, `the command is not logged as one: ${logText(ctx.s, ctx.id).slice(-600)}`);
      const lastSeenOnPage = async () => (await transcript(ctx)).evaluate(() => [...document.querySelectorAll('.msg.user[data-seen]')].pop()?.dataset.seen ?? null);
      await waitFor('the command to be the latest prompt the page knows', async () => (await lastSeenOnPage()) === commandRecord.uuid, 15_000);
      assert(!(await rewindShown(ctx, command)), 'the command has a Rewind button');
      await click(ctx, '#chat-end');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 15_000);
      const { box, buttons } = await rewindConfirmShown(ctx, second);
      assert(buttons.includes('Conversation Only'), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Conversation Only' }).first().click();
      await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 15_000);
      const conv = events(ctx.s, ctx.id).find((e) => e.event === 'rewind-conversation');
      assert(conv?.rewound === true && conv.lastSeen === commandRecord.uuid, `the conversation rewind: ${JSON.stringify(conv)}, the command record: ${commandRecord.uuid}`);
      await waitFor('the second prompt and the command to leave the transcript', async () => {
        const l = await loggedPrompts(ctx);
        return l.rewound && !l.prompts.some((p) => p.includes(second) || p.includes(command)) && l.prompts.some((p) => p.includes(first));
      }, 15_000);
      await waitFor('the cut prompt back in the box', async () => (await composerText(ctx)) === second, 5_000);
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    // A message sent with Send now while a tool ran, taken into that turn (SA-408): it has a Rewind button. The dry run
    // is for the prompt that started the turn (SA-418), which changed no files, so the confirm says so and offers
    // Conversation Only. The rewind names the message's source_uuid; the stand-in cuts at its attachment, as Claude Code
    // does. The message and the rest of the reply leave the transcript for the Rewound line, the prompt that started the
    // turn stays, and the message is back in the box.
    name: 'rewind-mid-turn-prompt',
    prompt: 'E2E rewind a message taken into a running turn',
    async run(ctx) {
      const prompt = 'Run a long tool call, please.';
      const now = 'Also say how long it took.';
      const { attachment, source, starter } = await messageTakenIn(ctx, prompt, now);
      const { box, text, buttons } = await rewindConfirmShown(ctx, now, 'Rewind to before this message?');
      assert(text.includes(`Claude changed no files since “${prompt}”, the prompt that started this turn.`), `the confirm says: ${text}`);
      assert(JSON.stringify(buttons.filter((b) => b !== 'Cancel')) === JSON.stringify(["Don't Rewind", 'Conversation Only']), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Conversation Only' }).first().click();
      await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 15_000);
      const files = rewindEvents(ctx).filter((e) => e.event === 'rewind-files');
      assert(files.length === 1 && files[0].dryRun && files[0].target === starter, `the files requests: ${JSON.stringify(files)}, not one dry run for ${starter}`);
      const conv = events(ctx.s, ctx.id).find((e) => e.event === 'rewind-conversation');
      assert(conv?.rewound === true && conv.target === source && conv.lastSeen === source && conv.cutUuid === attachment.uuid, `the conversation rewind: ${JSON.stringify(conv)}`);
      await waitFor('the message to leave the transcript for the Rewound line, the prompt staying', async () => {
        const l = await loggedPrompts(ctx);
        return l.rewound && !l.prompts.some((p) => p.includes(now)) && l.prompts.some((p) => p.includes(prompt));
      }, 15_000);
      await waitFor('the message back in the box', async () => (await composerText(ctx)) === now, 5_000);
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    // Code Only on a message taken into a running turn (SA-418): the turn changed a file before the message and again
    // because of it. The confirm says the whole turn's changes go, names the prompt that started it, lists the file, and
    // offers no Conversation and Code. The stand-in gets the dry run and the files for that prompt, never for the
    // message, and no conversation request. The file is as before the turn, and the transcript and the box are unchanged.
    name: 'rewind-mid-turn-code-only',
    prompt: 'E2E rewind the code of a whole turn from a message sent into it',
    async run(ctx) {
      const prompt = 'Run a long tool call while changing a file, please.';
      const now = 'Also say how long it took.';
      const { starter } = await messageTakenIn(ctx, prompt, now);
      const written = events(ctx.s, ctx.id).filter((e) => e.event === 'mid-turn-file');
      assert(written.length === 2, `the turn changed the file ${written.length} times, not before and after the message`);
      const { file } = written[0];
      assert(readFileSync(file, 'utf8') === 'alpha\ntwo\n', `the file after the turn: ${JSON.stringify(readFileSync(file, 'utf8'))}`);
      const before = await loggedPrompts(ctx);
      const { box, text, buttons } = await rewindConfirmShown(ctx, now, 'Rewind to before this message?');
      assert(text.includes("Code Only undoes the whole turn's file changes, not just those after this message"), `the confirm does not say the whole turn goes: ${text}`);
      assert(text.includes(`It puts back 1 file Claude changed since “${prompt}”, in later turns too (+0 −1 lines):`), `the confirm says: ${text}`);
      assert(text.includes(path.basename(file)), `the confirm does not list the file: ${text}`);
      assert(JSON.stringify(buttons.filter((b) => b !== 'Cancel')) === JSON.stringify(["Don't Rewind", 'Conversation Only', 'Code Only']), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Code Only' }).first().click();
      await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 10_000);
      assert(readFileSync(file, 'utf8') === 'alpha\n', `the file was not put back to before the turn: ${JSON.stringify(readFileSync(file, 'utf8'))}`);
      const got = rewindEvents(ctx).map((e) => [e.event, e.target, !!e.dryRun]);
      assert(JSON.stringify(got) === JSON.stringify([['rewind-files', starter, true], ['rewind-files', starter, false]]), `the stand-in got: ${JSON.stringify(got)}, starting prompt ${starter}`);
      await waitFor('the notice that the files went back', async () => /Files restored to before the turn this message was sent into \(1 file\)\./.test(await liveText(ctx)), 5_000);
      const after = await loggedPrompts(ctx);
      assert(JSON.stringify(after) === JSON.stringify(before) && !after.rewound, `the transcript changed: ${JSON.stringify(after)}`);
      assert((await composerText(ctx)) === '', `the box holds "${await composerText(ctx)}"`);
      assert(!logText(ctx.s, ctx.id).includes('"rewound":true'), 'the log was rewound');
    },
  },
  {
    // A prompt with no file checkpoint (made before checkpoints were on): the confirm says why the code can't go back
    // and offers Conversation Only. A stray Space, which presses Don't Rewind, changes nothing.
    name: 'rewind-no-checkpoint',
    prompt: 'E2E rewind a prompt made before file checkpoints',
    async run(ctx) {
      await openTranscript(ctx);
      await chatHere(await transcript(ctx));
      const { box, text, buttons } = await rewindConfirmShown(ctx, ctx.title);
      assert(text.includes("Code can't be restored for this prompt: it was made before SessionsAI turned file checkpoints on"), `the confirm says: ${text}`);
      assert(JSON.stringify(buttons.filter((b) => b !== 'Cancel')) === JSON.stringify(["Don't Rewind", 'Conversation Only']), `the buttons: ${buttons.join(', ')}`);
      await strayKey(ctx, box, "Don't Rewind");
      await new Promise((r) => setTimeout(r, 1_000));
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'rewind-conversation'), "Don't Rewind rewound the conversation");
      assert((await composerText(ctx)) === '', `the box holds "${await composerText(ctx)}"`);
      assert((await loggedPrompts(ctx)).prompts.some((p) => p.includes(ctx.title)), 'the prompt left the transcript');
      const shown = await rewindShown(ctx, ctx.title);
      assert(shown && !shown.disabled, `the Rewind button after Don't Rewind: ${JSON.stringify(shown)}`);
    },
  },
  {
    // Refused, never queued: greyed out with the reason while a turn runs, and while a message waits for the ended
    // chat. The stand-in is never asked.
    name: 'rewind-refused-while-busy',
    prompt: 'E2E rewind while Claude is replying',
    async run(ctx) {
      await endMidReply(ctx);
      await waitFor('Rewind greyed out while the reply finishes', async () => {
        const s = await rewindShown(ctx, ctx.title);
        return s?.disabled && /Wait for/.test(s.tip);
      }, 5_000);
      await sendWhileFinishing(ctx, 'And then this.');
      await waitFor('Rewind greyed out while a message waits', async () => {
        const s = await rewindShown(ctx, ctx.title);
        return s?.disabled && s.tip.includes('Send or remove the queued messages first');
      }, 5_000);
      // Forced: a greyed-out button is aria-disabled, which Playwright would wait on. The page ignores the press.
      await (await transcript(ctx)).click(rewindButton(ctx.title), { force: true });
      await new Promise((r) => setTimeout(r, 500));
      assert(!(await ctx.page.locator('.monaco-dialog-box').isVisible()), 'a confirm opened while the chat was busy');
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === 'And then this.', 30_000);
      await waitFor('Rewind greyed out during the next turn', async () => {
        const s = await rewindShown(ctx, ctx.title);
        return s?.disabled && s.tip.includes('Wait for Claude to finish, or press Stop');
      }, 10_000);
      await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 30_000);
      await waitFor('Rewind to be offered once idle', async () => (await rewindShown(ctx, ctx.title))?.disabled === false, 10_000);
      assert(!rewindEvents(ctx).length, 'the stand-in was asked to rewind');
    },
  },
  {
    // Background shells started before the prompt, still running while the chat is idle: Rewind is offered, the
    // confirm says they keep running and report to the rewound conversation (SA-421), and offers no Stop Them and
    // Rewind, which is only for tasks from the turns the rewind cuts.
    name: 'rewind-background-tasks-warned',
    prompt: 'E2E rewind with background shells still running',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start two background shells to watch the notes.');
      await waitEvent(ctx.s, ctx.id, 'shells-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await waitFor('the two shells in the Live notice', async () => (await (await transcript(ctx)).locator('#live-elsewhere:not([hidden]) .live-tasks li').count()) === 2, 15_000);
      await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 15_000);
      const prompt = 'Remember the word apple.';
      await send(await transcript(ctx), prompt);
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 20_000);
      await waitFor(`"${prompt}" in the logged conversation`, () => logged(ctx, prompt), 15_000);
      await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 15_000);
      const { box, text, buttons } = await rewindConfirmShown(ctx, prompt);
      assert(text.includes('2 background tasks started before this prompt keep running, and their results go to the rewound conversation.'), `the confirm says: ${text}`);
      assert(!buttons.includes('Stop Them and Rewind'), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Cancel' }).first().click();
      await waitFor('the confirm to close', async () => !(await box.isVisible()), 5_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'rewind-conversation'), 'Cancel rewound the conversation');
    },
  },
  {
    // SA-421: a background agent and two background shells started in the turns a rewind cuts. The confirm says Claude
    // Code stops the agent and the shells keep running, and offers Stop Them and Rewind. Picked, it stops the two
    // shells (stop_task each), then rewinds the conversation (no files changed, so Conversation Only); the stand-in
    // stops the agent as Claude Code does, with nothing in the main log. The Live notice then lists nothing: the agent
    // whose launch was cut shows as ended. The prompt is back in the box.
    name: 'rewind-stop-background-then-rewind',
    prompt: 'E2E stop background tasks, then rewind',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const prompt = 'Start a messageable agent to watch the notes.';
      await send(frame, prompt);
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 15_000);
      await send(await transcript(ctx), 'Start two background shells to watch the notes.');
      const { taskIds } = await waitEvent(ctx.s, ctx.id, 'shells-running', undefined, 20_000);
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 20_000);
      const listed = async () => (await transcript(ctx)).locator('#live-elsewhere:not([hidden]) .live-tasks li').count();
      await waitFor('the agent and the two shells in the Live notice', async () => (await listed()) === 3, 15_000);
      await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 15_000);
      const { box, text, buttons } = await rewindConfirmShown(ctx, prompt);
      assert(text.includes('Claude Code stops the 1 background agent started since this prompt when the conversation goes back.'), `the confirm says: ${text}`);
      assert(text.includes('2 background shells started since this prompt keep running after the rewind'), `the confirm says: ${text}`);
      assert(text.includes('Stop Them and Rewind stops them first, then rewinds the conversation.'), `the confirm says: ${text}`);
      assert(JSON.stringify(buttons.filter((b) => b !== 'Cancel')) === JSON.stringify(["Don't Rewind", 'Conversation Only', 'Stop Them and Rewind']), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Stop Them and Rewind' }).first().click();
      const done = await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 20_000);
      assert(done.stopped === 2, `the rewind's record: ${JSON.stringify(done)}`);
      // The order the stand-in got them in: both shells' stops, then the conversation, which stopped the agent.
      const order = events(ctx.s, ctx.id)
        .filter((e) => ['stop-task', 'rewind-conversation', 'rewind-stopped-agent', 'rewind-files'].includes(e.event))
        .map((e) => (e.event === 'stop-task' ? `stop:${e.taskId}` : e.event === 'rewind-stopped-agent' ? `agent:${e.agentId}` : e.event === 'rewind-files' ? `files${e.dryRun ? '-dry' : ''}` : 'conversation'));
      const want = ['files-dry', ...taskIds.map((id) => `stop:${id}`), 'conversation', `agent:${agentId}`];
      assert(JSON.stringify([...order.slice(0, 1), ...order.slice(1, 3).sort(), ...order.slice(3)]) === JSON.stringify([...want.slice(0, 1), ...want.slice(1, 3).sort(), ...want.slice(3)]), `the stand-in got: ${order.join(', ')}`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'stopped-turn-start'), 'the agent stopped by the rewind started a turn');
      await waitFor('the Live notice to list nothing', async () => (await listed()) === 0, 15_000);
      await waitFor('both prompts to leave the transcript for the Rewound line', async () => {
        const l = await loggedPrompts(ctx);
        return l.rewound && !l.prompts.some((p) => p.includes(prompt) || p.includes('background shells'));
      }, 15_000);
      await waitFor('the prompt back in the box', async () => (await composerText(ctx)) === prompt, 5_000);
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    // SA-439: Stop Them and Rewind, and a turn Claude Code queues by itself after the stops (the stand-in's "shells that
    // report"): the first rewind_conversation is refused commands_queued, and it is tried again once that turn has
    // ended. Meanwhile neither the main box nor the run view of an agent from a kept turn sends anything.
    name: 'rewind-stop-then-retry',
    prompt: 'E2E stop background shells, then retry the rewind',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      // The agent's run view, open behind the session's tab: it is from a kept turn and still runs.
      await openRun(ctx, agentId);
      await waitFor("the run's box to take a message", async () => !(await runBox(ctx, agentId)).disabled, 15_000);
      await (await runFrame(ctx, agentId)).click('.topbar [data-cmd="openParent"]');
      await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 15_000);
      const prompt = 'Start two background shells that report when stopped.';
      await sendChecked(ctx, prompt);
      const { taskIds } = await waitEvent(ctx.s, ctx.id, 'shells-running', undefined, 20_000);
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 20_000);
      await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 15_000);
      const { box, buttons } = await rewindConfirmShown(ctx, prompt);
      assert(buttons.includes('Stop Them and Rewind'), `the buttons: ${buttons.join(', ')}`);
      await box.locator('.monaco-button', { hasText: 'Stop Them and Rewind' }).first().click();
      const retry = await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'retry', 15_000);
      assert(retry.reason === 'commands_queued', `the retry's record: ${JSON.stringify(retry)}`);
      // While the rewind waits for the queued turn: the main box keeps what is typed and sends nothing.
      const typed = 'Hold this until the rewind is done.';
      const page = await transcript(ctx);
      await page.fill('#composer-input', typed);
      assert(await page.$eval('#composer-send', (b) => b.disabled), 'Send is offered while the rewind waits');
      await page.press('#composer-input', 'Enter');
      // And the run's box is off, saying why, with nothing passed on.
      await waitFor("the run's box to hold while the rewind waits", async () => {
        const b = await runBox(ctx, agentId);
        return b.disabled && /rewind is under way/.test(b.reason);
      }, 5_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'rewind-conversation' && e.rewound), 'the rewind went before the checks above');
      const done = await waitEvent(ctx.s, ctx.id, 'rewind', (e) => e.phase === 'done', 30_000);
      assert(done.stopped === 2, `the rewind's record: ${JSON.stringify(done)}`);
      // The order the stand-in got them in: both stops, the refused conversation, the queued turn, then the retry.
      const order = events(ctx.s, ctx.id)
        .filter((e) => ['stop-task', 'rewind-conversation', 'shell-report-turn-start'].includes(e.event))
        .map((e) => (e.event === 'stop-task' ? `stop:${e.taskId}` : e.event === 'shell-report-turn-start' ? 'report' : e.rewound ? 'conversation' : `refused:${e.reason}`));
      const want = [...taskIds.map((id) => `stop:${id}`).sort(), 'refused:commands_queued', 'report', 'conversation'];
      assert(JSON.stringify([...order.slice(0, 2).sort(), ...order.slice(2)]) === JSON.stringify(want), `the stand-in got: ${order.join(', ')}`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && e.text === typed), 'the typed message was sent');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'relay'), 'a message was passed on to the agent');
      await waitFor('the second prompt to leave the transcript for the Rewound line', async () => {
        const l = await loggedPrompts(ctx);
        return l.rewound && !l.prompts.some((p) => p.includes('report when stopped'));
      }, 15_000);
      // The cut prompt comes back ahead of what was typed during the wait.
      await waitFor('the prompt back in the box, with the typed text kept', async () => {
        const t = await composerText(ctx);
        return t.includes(prompt) && t.includes(typed) && t.indexOf(prompt) < t.indexOf(typed);
      }, 5_000);
      await waitFor("the run's box to take a message again", async () => !(await runBox(ctx, agentId)).disabled, 10_000);
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    // The session open in a terminal: Rewind is greyed out and says to use /rewind there; pressing it starts nothing.
    name: 'rewind-terminal-open',
    prompt: 'E2E rewind while a terminal has the session',
    async run(ctx) {
      await sidebarMenu(ctx, 'Resume Session');
      await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await waitFor('Rewind greyed out with the terminal reason', async () => {
        const s = await rewindShown(ctx, ctx.title);
        return s?.shown && s.disabled && s.tip.includes('This session is open in a terminal: use /rewind there');
      }, 10_000);
      // Forced: a greyed-out button is aria-disabled, which Playwright would wait on. The page ignores the press.
      await (await transcript(ctx)).click(rewindButton(ctx.title), { force: true });
      await new Promise((r) => setTimeout(r, 1_000));
      assert(!(await ctx.page.locator('.monaco-dialog-box').isVisible()), 'a confirm opened');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'start'), 'a chat process started next to the terminal');
    },
  },
];

/** Sets the status the stand-in terminal's registry file gives its process: 'busy' or 'idle'. */
function terminalStatus(up, status) {
  const entry = JSON.parse(readFileSync(up.entry, 'utf8'));
  writeFileSync(up.entry, JSON.stringify({ ...entry, status, updatedAt: Date.now() }));
}

const TERMINAL_ROUND_TRIP_SCENARIOS = [
  {
    name: 'terminal-round-trip',
    prompt: 'E2E Continue in terminal and back to Chat here',
    async run(ctx) {
      await withTerminalStayingUp(ctx, async () => {
        const kept = 'Typed before going to the terminal.';
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Hello before the terminal.');
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
        await (await transcript(ctx)).fill('#composer-input', kept);
        // Out: the idle chat ends without a question, and Claude Code starts in the terminal only after it has exited.
        await goToTerminal(ctx);
        const exit = events(ctx.s, ctx.id).filter((e) => e.event === 'exit').at(-1);
        const resumed = events(ctx.s, ctx.id).filter((e) => e.event === 'terminal-resume').at(-1);
        assert(exit && exit.i < resumed.i, 'the terminal started before the chat process exited');
        assert(!(await ctx.page.locator('.monaco-dialog-box').count()), 'a modal asked before ending an idle chat');
        assert((await composerText(ctx)) === kept, `the box holds "${await composerText(ctx)}"`);
        assert((await terminalTab(ctx).count()) === 1, 'no terminal tab');
        // The terminal is an editor tab in the group beside the transcript's, and has the keyboard (SA-219).
        const place = await terminalPlace(ctx);
        assert(place.transcript >= 0 && place.terminal === place.transcript + 1 && place.right, `the terminal is not beside the transcript: ${JSON.stringify(place)}`);
        await waitFor('the terminal to have the keyboard', async () => (await terminalKeyboard(ctx)) === 'editor', 5_000).catch(async (err) => {
          const where = await ctx.page.evaluate(() => ({ active: document.activeElement?.className || document.activeElement?.tagName, hasFocus: document.hasFocus() }));
          throw new Error(`${err.message}; workbench ${JSON.stringify(where)}`);
        });
        // While out, Enter keeps the text in the box, unsent, and starts nothing.
        const started = starts(ctx).length;
        await (await transcript(ctx)).press('#composer-input', 'Enter');
        await new Promise((r) => setTimeout(r, 1_000));
        assert((await composerText(ctx)) === kept, `the box holds "${await composerText(ctx)}" after Enter while out`);
        assert(starts(ctx).length === started, 'a chat process started while the session was in the terminal');
        assert(OUT_NOTICE.test(await tabNoticeText(ctx)), 'the notice went');
        // Back: /exit reaches the terminal's Claude Code, it exits, and Chat here is ready with the text still there.
        await click(ctx, BACK_BUTTON);
        await waitEvent(ctx.s, ctx.id, 'terminal-input', (e) => e.text === '/exit', 10_000);
        await waitEvent(ctx.s, ctx.id, 'terminal-exit', undefined, 10_000);
        await backInChat(ctx);
        assert((await composerText(ctx)) === kept, `the box holds "${await composerText(ctx)}" after coming back`);
        await waitFor('the terminal tab to close once its process exited', async () => (await terminalTab(ctx).count()) === 0, 5_000);
        // The next message resumes the session in a new chat process.
        await (await transcript(ctx)).press('#composer-input', 'Enter');
        await waitFor('a new chat to start', () => starts(ctx).length === started + 1, 20_000);
        assert(argAfter(starts(ctx).at(-1).args, '--resume') === ctx.id, `the chat started with ${JSON.stringify(starts(ctx).at(-1).args)}`);
        await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === kept, 20_000);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
        // Out again, and the terminal moved into the panel: Show Terminal and Back to chat here still find it (SA-219).
        // The chat idle first, so going out asks nothing.
        await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 20_000);
        await goToTerminal(ctx);
        await waitFor('the terminal to have the keyboard', async () => (await terminalKeyboard(ctx)) === 'editor', 5_000);
        await openCommandPalette(ctx.page);
        await ctx.page.keyboard.type('Terminal: Move Terminal into Panel');
        await ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Move Terminal into Panel' }).first().waitFor({ state: 'visible', timeout: 10_000 });
        await ctx.page.keyboard.press('Enter');
        await waitFor('the terminal to leave the editor area', async () => (await terminalTab(ctx).count()) === 0, 10_000);
        // The keyboard back in the transcript first, so Show Terminal is what moves it.
        await click(ctx, '#composer-input');
        await waitFor('the keyboard to leave the terminal', async () => !(await terminalKeyboard(ctx)), 5_000);
        await click(ctx, SHOW_BUTTON);
        await waitFor('Show Terminal to give the terminal in the panel the keyboard', async () => (await terminalKeyboard(ctx)) === 'panel', 5_000);
        assert(OUT_NOTICE.test(await tabNoticeText(ctx)), 'Show Terminal took the notice away');
        const exits = events(ctx.s, ctx.id).filter((e) => e.event === 'terminal-exit').length;
        await click(ctx, BACK_BUTTON);
        await waitFor('/exit typed into the terminal in the panel', () => events(ctx.s, ctx.id).filter((e) => e.event === 'terminal-input' && e.text === '/exit').length === 2, 10_000);
        await waitFor('the terminal to exit', () => events(ctx.s, ctx.id).filter((e) => e.event === 'terminal-exit').length === exits + 1, 10_000);
        await backInChat(ctx);
      });
    },
  },
  {
    name: 'terminal-round-trip-busy-exit-when-done',
    prompt: 'E2E Back to chat here while the terminal is busy',
    async run(ctx) {
      await withTerminalStayingUp(ctx, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        const up = await goToTerminal(ctx);
        terminalStatus(up, 'busy');
        await click(ctx, BACK_BUTTON);
        // Busy: asked first; Exit When Done waits, and /exit goes only once the process is idle.
        const box = await modal(ctx, 'still working in the terminal');
        await box.locator('.monaco-button', { hasText: 'Exit When Done' }).click();
        await new Promise((r) => setTimeout(r, 2_000));
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'terminal-input'), 'something was typed into the busy terminal');
        assert(OUT_NOTICE.test(await tabNoticeText(ctx)) || /Waiting for Claude Code/.test(await tabNoticeText(ctx)), 'the notice went while it worked');
        terminalStatus(up, 'idle');
        await waitEvent(ctx.s, ctx.id, 'terminal-input', (e) => e.text === '/exit', 15_000);
        await waitEvent(ctx.s, ctx.id, 'terminal-exit', undefined, 10_000);
        await backInChat(ctx);
      });
    },
  },
  {
    name: 'terminal-round-trip-closed-by-hand',
    prompt: 'E2E close the Continue in terminal terminal by hand',
    async run(ctx) {
      await withTerminalStayingUp(ctx, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await goToTerminal(ctx);
        // Show Terminal brings it forward; the notice stays.
        await click(ctx, SHOW_BUTTON);
        await waitFor('the terminal to have the keyboard', () => ctx.page.evaluate(() => !!document.activeElement?.closest('.terminal-wrapper, .xterm')), 5_000);
        assert(OUT_NOTICE.test(await tabNoticeText(ctx)), 'Show Terminal took the notice away');
        // Closed by hand with its tab's close button: the session comes back the same way, with no note.
        const t = terminalTab(ctx);
        await t.hover();
        await t.locator('.tab-actions .action-label').first().click();
        await waitFor('the terminal tab to close', async () => (await t.count()) === 0, 5_000);
        await backInChat(ctx);
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'terminal-input'), 'something was typed into the terminal');
        // Chat here works again.
        await send(await transcript(ctx), 'Hello after closing the terminal, quick reply.');
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      });
    },
  },
];

/**
 * SA-634: a long path with no spaces wraps inside the chat's red error box, and neither the box nor the page scrolls
 * sideways. The path's error needs the real CLI lookup, which the stand-ins skip, so its text goes into an error box the
 * tab already shows, and is measured in the same call, before the page can draw the box again.
 */
async function assertLongPathWraps(ctx) {
  await waitInTranscript(ctx, '#chat-live .chat-notice.error', 'the error box', 15_000);
  const m = await (await transcript(ctx)).$eval('#chat-live .chat-notice.error', (box) => {
    const text = box.querySelector('span');
    const path = `C:\\${'alongfoldernamewithnospacesorhyphens\\'.repeat(40)}copilot.exe`;
    text.textContent = `Chat here needs the GitHub Copilot CLI executable itself, but claudeSessions.copilotCommand is "${path}".`;
    const outer = box.getBoundingClientRect();
    const inner = text.getBoundingClientRect();
    const sideways = [];
    for (let el = box; el; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth + 1) sideways.push(`${el.tagName}.${el.className} ${el.scrollWidth}>${el.clientWidth}`);
    }
    return { sideways, spill: Math.round(inner.right - outer.right), height: Math.round(inner.height) };
  });
  assert(!m.sideways.length && m.spill <= 0 && m.height > 30, `the long path does not wrap in the error box: ${JSON.stringify(m)}`);
}

const COPILOT_SCENARIOS = [
  {
    name: 'copilot-error-box-wraps',
    source: COPILOT,
    prompt: 'E2E Copilot a long path wraps in the error box',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Tell me twelve lines.');
      const start = await waitEvent(ctx.s, ctx.id, 'start');
      await midReply(ctx);
      process.kill(start.pid);
      await assertLongPathWraps(ctx);
    },
  },
  {
    name: 'copilot-stream',
    source: COPILOT,
    prompt: 'E2E Copilot stream a reply',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Tell me twelve lines.');
      const start = await waitEvent(ctx.s, ctx.id, 'start');
      assert(JSON.stringify(start.args) === JSON.stringify([`--resume=${ctx.id}`, '--output-format', 'json', '--stream', 'on']), `started with ${JSON.stringify(start.args)}`);
      await midReply(ctx);
      assert(!(await liveText(ctx)).includes(LAST_LINE), 'the whole reply showed at once instead of streaming in');
      assert(/Copilot is working/.test(await chatState(ctx)), `the chat bar says "${await chatState(ctx)}"`);
      await waitFor('the finished reply in the logged conversation', () => logged(ctx, LAST_LINE), 30_000);
      await waitFor('the chat bar to show the last turn', async () => LAST_TURN.test(await chatState(ctx)));
      await waitFor('the pending part to empty', async () => !(await liveText(ctx)).includes(LAST_LINE));
    },
  },
  {
    name: 'copilot-image-refused',
    source: COPILOT,
    prompt: 'E2E Copilot refuses a pasted image',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await giveImages(frame, [{ name: 'a.png', type: 'image/png', data: PNG }]);
      await waitFor('the note saying Copilot takes no images', async () => /only Claude Code sessions take them/.test(await composerNote(ctx)), 5_000);
      assert((await thumbnails(ctx)).length === 0, 'a thumbnail was added');
      assert(!events(ctx.s, ctx.id).some((e) => !isExtensionTrace(e)), 'Copilot was started');
    },
  },
  {
    // SA-226: a Copilot tab takes no images, but Excel's cells (text beside a picture) paste as text, with Ctrl+V and
    // with Paste as Plain Text, and no note says the picture was refused.
    name: 'copilot-paste-text-beside-image',
    source: COPILOT,
    prompt: 'E2E Copilot paste cells copied from Excel',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const pasted = await ctrlV(ctx, EXCEL_CLIP);
      assert(pasted.files.includes('image/png'),`the paste carried ${JSON.stringify(pasted)}: it should have a picture`);
      await waitFor('the cells in the box as text', async () => (await composerText(ctx)) === CELLS_IN_BOX, 5_000);
      assert(!(await composerNote(ctx)), `a note showed: "${await composerNote(ctx)}"`);
      // The right-click can move the cursor; the second paste goes at the end.
      await pastePlainTextFromMenu(ctx, {
        text: CELLS_IN_BOX,
        select: [CELLS_IN_BOX.length, CELLS_IN_BOX.length],
        want: CELLS_IN_BOX + CELLS_IN_BOX,
        what: 'the cells pasted a second time',
      });
      assert(!(await composerNote(ctx)), `a note showed: "${await composerNote(ctx)}"`);
      assert(!events(ctx.s, ctx.id).some((e) => !isExtensionTrace(e)), 'Copilot was started');
    },
  },
  {
    name: 'copilot-second-message',
    source: COPILOT,
    prompt: 'E2E Copilot second message continues the session',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Tell me twelve lines, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await send(await transcript(ctx), 'And twelve more, quick reply.');
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      // SA-395: both turns go to one long-lived runtime process, which resumed the session once, for the first.
      const [a, b] = starts(ctx);
      assert(a && b && a.runtime && a.pid === b.pid, `the turns ran in ${JSON.stringify([a, b].map((s) => s && { pid: s.pid, runtime: s.runtime }))}`);
      assert(a.args[0] === `--resume=${ctx.id}` && !b.args.some((x) => x.startsWith('--resume')), `the turns started with ${JSON.stringify([a.args, b.args])}`);
      // The stand-in says the folder is trusted, so both turns have what that turns on.
      assert([a, b].every((s) => repositoryOptions(s) === 'on'), `the turns ran with the options ${JSON.stringify([a.options, b.options])}`);
      const users = copilotUsers(ctx);
      assert(JSON.stringify(users.slice(-2)) === JSON.stringify(['Tell me twelve lines, quick reply.', 'And twelve more, quick reply.']), `the session log has ${JSON.stringify(users)}`);
      await waitFor('both prompts in the logged conversation', async () => (await logged(ctx, 'Tell me twelve lines, quick reply.')) && (await logged(ctx, 'And twelve more, quick reply.')), 15_000);
    },
  },
  {
    // SA-336: New Session, Chat Here (GitHub Copilot CLI) from the Command Palette. The tab starts nothing until the
    // first message, which runs copilot with no --resume; the tab then takes the session it started, the sidebar lists
    // it, and the second message resumes it, into the same log.
    name: 'copilot-new-chat-two-messages',
    source: COPILOT,
    prompt: 'E2E Copilot new session in a chat tab',
    async run(ctx) {
      const since = eventMark(ctx);
      await openCommandPalette(ctx.page);
      await ctx.page.keyboard.type(NEW_COPILOT_CHAT_TITLE);
      const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_COPILOT_CHAT_TITLE }).first();
      await row.waitFor({ state: 'visible', timeout: 10_000 });
      await row.click();
      const frame = await newCopilotSessionTab(ctx);
      const placeholder = await frame.$eval('#composer-input', (el) => el.getAttribute('placeholder'));
      assert(placeholder === 'Message to start a new GitHub Copilot CLI session', `the box says "${placeholder}"`);
      const empty = await frame.$eval('.conversation .empty', (el) => (el.textContent || '').trim());
      assert(/^A new GitHub Copilot CLI session in /.test(empty), `the page says "${empty}"`);
      await new Promise((r) => setTimeout(r, 1_500));
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start'), 'copilot started before the first message');
      const first = 'Start a new Copilot session, quick reply.';
      await send(frame, first);
      const start = await waitFor('a copilot turn with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      assert(start.newSession && !start.args.some((a) => a.startsWith('--resume')), `the first turn started with ${JSON.stringify(start.args)}`);
      const made = { ...ctx, id: start.session, title: first };
      await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="copilot-cli:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      await waitEvent(ctx.s, made.id, 'turn-end', undefined, 30_000);
      await waitFor('the first prompt in the logged conversation', () => logged(made, first), 15_000);
      await waitFor('the tab to be titled by the first prompt', async () => (await tab(made).count()) === 1, 10_000);
      await sidebar(made);
      assert(repositoryOptions(start) === 'on', `in a trusted folder the turn ran with the options ${JSON.stringify(start.options)}`);
      // The second message goes on in the session the first one started, in the same runtime process (SA-395).
      await send(await transcript(made), 'And a second message, quick reply.');
      await waitFor('the second turn to end', () => events(ctx.s, made.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      const turns = events(ctx.s, made.id).filter((e) => e.event === 'start');
      assert(turns.length === 2 && turns[1].session === made.id && turns[1].pid === turns[0].pid && !turns[1].newSession, `the turns started with ${JSON.stringify(turns)}`);
      const users = copilotUsers(made);
      assert(JSON.stringify(users) === JSON.stringify([first, 'And a second message, quick reply.']), `the new session's log has ${JSON.stringify(users)}`);
      await waitFor('both prompts in the logged conversation', async () => (await logged(made, first)) && (await logged(made, 'And a second message, quick reply.')), 15_000);
    },
  },
  {
    // SA-336: the same from the Sessions view's … menu, with a permission mode and a model picked before the first
    // message: both go on the first turn, which has no --resume.
    name: 'copilot-new-chat-mode-model',
    source: COPILOT,
    prompt: 'E2E Copilot new session with a mode and a model',
    async run(ctx) {
      const since = eventMark(ctx);
      // viewMenuPick matches the label as a pattern, so its brackets are escaped.
      await viewMenuPick(ctx, NEW_COPILOT_CHAT_TITLE.replace(/[()]/g, '\\$&'));
      const frame = await newCopilotSessionTab(ctx);
      await pickChatOption(frame, 'mode', 'edits');
      await waitFor('the mode chip to show Allow edits', async () => (await chatPicker(await newCopilotSessionTab(ctx), 'mode')).value === 'edits', 5_000);
      await waitFor(
        'the model list from help config',
        async () => (await chatPickerEntries(await newCopilotSessionTab(ctx), 'model')).some((x) => x.value === 'e2e-model-two'),
        15_000,
      );
      await pickChatOption(await newCopilotSessionTab(ctx), 'model', 'e2e-model-two');
      await waitFor('the model chip to show the pick', async () => (await chatPicker(await newCopilotSessionTab(ctx), 'model')).value === 'e2e-model-two', 5_000);
      // "edit" makes the stand-in ask for a write, which Allow edits lets run (SA-395: the chat answers it by the mode).
      const first = 'Start a Copilot session on a picked model and edit a file, quick reply.';
      await send(await newCopilotSessionTab(ctx), first);
      const start = await waitFor('a copilot turn with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      assert(!start.args.some((a) => a.startsWith('--resume')), `started with ${JSON.stringify(start.args)}`);
      assert(start.args.at(-1) === '--model=e2e-model-two', `the model did not apply: ${JSON.stringify(start.args)}`);
      const made = { ...ctx, id: start.session, title: first };
      const tool = await waitEvent(ctx.s, made.id, 'tool', undefined, 15_000);
      assert(tool.allowed === true, `the mode did not apply: the write was answered ${tool.answer}`);
      await waitEvent(ctx.s, made.id, 'turn-end', undefined, 30_000);
      await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="copilot-cli:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      const p = await chatPicker(await transcript(made), 'model');
      assert(p.value === 'e2e-model-two', `the model chip says ${JSON.stringify(p)} once the tab is the session's`);
      assert((await chatPicker(await transcript(made), 'mode')).value === 'edits', 'the mode chip lost the pick');
    },
  },
  {
    name: 'copilot-stop',
    source: COPILOT,
    prompt: 'E2E Copilot stop the reply',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Tell me twelve lines.');
      await midReply(ctx);
      const { pid } = starts(ctx)[0];
      await click(ctx, '#chat-stop');
      await waitFor('the chat bar to say the turn stopped', async () => /Last turn stopped/.test(await chatState(ctx)), 10_000);
      // SA-395: Stop asks the runtime to abort the turn; the runtime itself stays up for the next message.
      const aborted = await waitEvent(ctx.s, ctx.id, 'aborted', undefined, 10_000);
      assert(aborted.taken === true && aborted.pid === pid, `the abort: ${JSON.stringify(aborted)}`);
      assert(!pidGone(pid), 'Stop ended the runtime');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-end'), 'the turn ran to its end after Stop');
      assert(!logText(ctx.s, ctx.id, COPILOT).includes(LAST_LINE), 'the reply ran to the end after Stop');
      // The chat goes on: the next message is a new turn, in the same process.
      await send(await transcript(ctx), 'Tell me twelve lines again.');
      await waitFor('a new turn to start', () => starts(ctx).length === 2, 10_000);
      assert(starts(ctx)[1].pid === pid, 'the next turn started another process');
    },
  },
  {
    // A reply that leaves a command running in the background is over: the next message goes at once, and the command
    // goes on (SA-781).
    name: 'copilot-message-over-background-command',
    source: COPILOT,
    prompt: 'E2E Copilot message over a background command',
    async run(ctx) {
      await chatHere(await openTranscript(ctx));
      const build = await startInBackground(ctx, 'Start a build, quick reply.');
      assert((await chatState(ctx)) === 'Ready · Still running: "npm run e2e-build". End chat stops it.', `the bar says "${await chatState(ctx)}"`);
      assert(!(await buttonShown(ctx, '#chat-stop')) && (await buttonShown(ctx, '#chat-end')), 'Stop shows, or End chat does not, with only the command left');
      await send(await transcript(ctx), 'And what else? Quick reply.');
      await waitFor('the second reply to end', () => turnEnds(ctx) === 2, 30_000);
      assert(!pidGone(build.pid), 'the command ended with the second message');
      const [a, b] = starts(ctx);
      assert(a.pid === b.pid, 'the second message went to another process');
      assert(JSON.stringify(copilotUsers(ctx).slice(-2)) === JSON.stringify(['Start a build, quick reply.', 'And what else? Quick reply.']), `the log has ${JSON.stringify(copilotUsers(ctx))}`);
    },
  },
  {
    // What Copilot does by itself when the command ends shows as a turn, with Stop, and a message waits for it (SA-781).
    name: 'copilot-own-turn-shown',
    source: COPILOT,
    prompt: 'E2E Copilot goes on by itself',
    async run(ctx) {
      await chatHere(await openTranscript(ctx));
      await startInBackground(ctx, 'Start a build, quick reply.');
      finishBackground(ctx, true);
      await waitFor('the bar to say that Copilot goes on by itself', async () => /going on by itself: something in the background ended\.$/.test(await chatState(ctx)), 15_000);
      assert(await buttonShown(ctx, '#chat-stop'), 'no Stop during it');
      await waitFor('its reply to show', async () => /npm run e2e-build has ended/.test(await (await transcript(ctx)).$eval('#chat-live', (el) => el.textContent || '')), 10_000);
      await send(await transcript(ctx), 'Thanks, quick reply.');
      await waitFor('the bar to say why the message waits', async () => /1 queued until it is done, or until you press Stop\./.test(await chatState(ctx)), 10_000);
      assert(starts(ctx).length === 1, 'the message did not wait');
      await releaseReply(ctx, ctx.s.copilot);
      await waitFor('the message to be answered', () => turnEnds(ctx) === 2, 30_000);
      await waitFor('its reply in the logged conversation', () => logged(ctx, 'npm run e2e-build has ended'), 15_000);
      await waitFor('the bar to be back to the last turn', async () => LAST_TURN.test(await chatState(ctx)), 10_000);

      // One that would not end: Stop frees the tab, and the message is back in the box.
      await startInBackground(ctx, 'Start a build again, quick reply.');
      finishBackground(ctx, true);
      await waitFor('it to go on by itself again', () => events(ctx.s, ctx.id).filter((e) => e.event === 'own-turn').length === 2, 10_000);
      await waitFor('Stop', () => buttonShown(ctx, '#chat-stop'), 10_000);
      await send(await transcript(ctx), 'Are you there?');
      await waitFor('the message to wait', async () => /1 queued/.test(await chatState(ctx)), 10_000);
      await click(ctx, '#chat-stop');
      await waitFor('the bar to say the turn stopped', async () => /Last turn stopped/.test(await chatState(ctx)), 10_000);
      await waitFor('the message back in the box', async () => (await composerText(ctx)) === 'Are you there?', 5_000);
      assert(!pidGone(starts(ctx)[0].pid), 'Stop ended Copilot CLI');
    },
  },
  {
    // A background subagent that asks after the reply has ended: its card stays while a message is answered beside it, and
    // can be answered afterwards (SA-781).
    name: 'copilot-background-card',
    source: COPILOT,
    prompt: 'E2E Copilot background subagent asks',
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      await chatHere(await openTranscript(ctx));
      await send(await transcript(ctx), 'Start a subagent, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked', (e) => !!e.agentId, 30_000);
      assert(turnEnds(ctx) === 1, 'it asked before the reply ended');
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, "the subagent's card");
      await waitFor('the bar to wait for the answer', async () => /Waiting for your answer/.test(await chatState(ctx)), 5_000);
      await send(await transcript(ctx), 'Meanwhile, quick reply.');
      await waitFor('the message to be answered', () => turnEnds(ctx) === 2, 30_000);
      await waitFor('the message in the logged conversation', () => logged(ctx, 'Meanwhile, quick reply.'), 15_000);
      assert(await (await transcript(ctx)).$(card), 'the card went with the reply');
      assert(!toolNotes(ctx).length, `the subagent was answered: ${JSON.stringify(toolNotes(ctx))}`);
      await click(ctx, `${card} button[data-perm="allow"]`);
      const answered = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 10_000);
      assert(answered.allowed === true && answered.agentId, `the answer: ${JSON.stringify(answered)}`);
      await waitFor('the bar to be ready', async () => LAST_TURN.test(await chatState(ctx)), 10_000);
    },
  },
  {
    // Stop ends the reply with the attached command, and leaves a detached one, as its tooltip says (SA-781).
    name: 'copilot-stop-with-background',
    source: COPILOT,
    prompt: 'E2E Copilot stop with background commands',
    async run(ctx) {
      await chatHere(await openTranscript(ctx));
      const server = await startInBackground(ctx, 'Start a server, quick reply.');
      const build = await startInBackground(ctx, 'Start a build, quick reply.');
      assert(/^Ready · Still running: "npm run e2e-server" and "npm run e2e-build"\. End chat stops them\.$/.test(await chatState(ctx)), `the bar says "${await chatState(ctx)}"`);
      await send(await transcript(ctx), 'Tell me more, until released.');
      await waitEvent(ctx.s, ctx.id, 'reply-held', undefined, 15_000);
      const tip = await tipOf(ctx, '#chat-stop');
      assert(/the commands and subagents it has running in the background/.test(tip) && /detached, often a server, goes on/.test(tip), `Stop's tooltip: ${tip}`);
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'aborted', (e) => e.taken === true, 10_000);
      await waitFor('the attached command to be gone', () => pidGone(build.pid), 10_000);
      await waitFor('the bar to name the server alone', async () => (await chatState(ctx)) === 'Ready · Still running: "npm run e2e-server". End chat stops it.', 10_000);
      assert(!pidGone(server.pid), 'Stop ended the detached command');
      assert(!pidGone(starts(ctx)[0].pid), 'Stop ended Copilot CLI');
      await click(ctx, '#chat-end');
      await waitFor('End chat to end it', () => pidGone(server.pid), 10_000);
    },
  },
  {
    // End chat, and closing the tab, stop everything in the background without waiting for it, a detached command too
    // (SA-781).
    name: 'copilot-end-chat-stops-background',
    source: COPILOT,
    prompt: 'E2E Copilot end the chat with a server running',
    async run(ctx) {
      for (const [how, end] of [
        ['End chat', () => click(ctx, '#chat-end')],
        ['closing the tab', () => ctx.page.keyboard.press('Control+F4')],
      ]) {
        const known = starts(ctx).length;
        // The second round goes on in the tab that is open: opening the session again would draw its page anew.
        await chatHere(how === 'End chat' ? await openTranscript(ctx) : await transcript(ctx));
        if (how === 'End chat') assert(/stops everything it has running in the background/.test(await tipOf(ctx, '#chat-end')), `its tooltip: ${await tipOf(ctx, '#chat-end')}`);
        const server = await startInBackground(ctx, 'Start a server, quick reply.');
        const build = await startInBackground(ctx, 'Start a build, quick reply.');
        const runtime = starts(ctx)[known].pid;
        await end();
        await waitFor(`${how} to stop both commands`, () => pidGone(server.pid) && pidGone(build.pid), 10_000);
        await waitEvent(ctx.s, ctx.id, 'exit', (e) => e.pid === runtime, 10_000);
        await waitFor('Copilot CLI to be gone', () => pidGone(runtime), 10_000);
        assert(events(ctx.s, ctx.id).filter((e) => e.event === 'task-cancelled' && e.pid === runtime && e.cancelled).length === 2, `${how}: they were not stopped one by one`);
        if (how === 'End chat') {
          // The log is read once more now, and its first tool call has the page drawn anew: not while the second round types.
          await waitFor('the log to have taken the place of the ended chat', async () => (await logged(ctx, 'Start a build, quick reply.')) && (await (await transcript(ctx)).$eval('#chat-live', (el) => !el.textContent.trim())), 15_000);
        }
      }
    },
  },
  {
    // Continue in terminal and Rename end an idle chat without asking, but not with something running in the background:
    // the question names it, and Space as it opens keeps the chat (SA-781).
    name: 'copilot-continue-in-terminal-with-background',
    source: COPILOT,
    prompt: 'E2E Copilot leave a chat with a server running',
    async run(ctx) {
      await withTerminalStayingUp(ctx, async () => {
        await chatHere(await openTranscript(ctx));
        const server = await startInBackground(ctx, 'Start a server, quick reply.');
        const NAMES = 'also stops what Copilot has running in the background: "npm run e2e-server".';
        await sidebarMenu(ctx, 'Rename Session…');
        const box = ctx.page.locator('.quick-input-widget');
        await waitFor('the Rename Session box', async () => (await box.isVisible()) && ((await box.locator('.quick-input-title').first().innerText()) || '').includes('Rename Session'), 10_000);
        await box.locator('.quick-input-box input').fill('E2E renamed with a server running');
        await box.locator('.quick-input-box input').press('Enter');
        let ask = await modal(ctx, 'ends the chat in its Chat here tab');
        assert(((await ask.textContent()) || '').includes(NAMES), `Rename asks: ${await ask.textContent()}`);
        await strayKey(ctx, ask, 'Keep Chatting');
        await sidebarMenu(ctx, 'Resume Session');
        ask = await modal(ctx, 'is being chatted with in its transcript tab');
        assert(((await ask.textContent()) || '').includes(NAMES), `Resume asks: ${await ask.textContent()}`);
        await strayKey(ctx, ask, 'Keep Chatting');
        await openTranscript(ctx);
        await openToTerminalItem(ctx);
        ask = await modal(ctx, 'in a terminal ends the chat in its transcript tab');
        assert(((await ask.textContent()) || '').includes(NAMES), `Continue in terminal asks: ${await ask.textContent()}`);
        await strayKey(ctx, ask, 'Keep Chatting');
        assert(!pidGone(server.pid) && !events(ctx.s, ctx.id).some((e) => e.event === 'terminal-up'), 'keeping the chat stopped the server or started a terminal');
        await openToTerminalItem(ctx);
        ask = await modal(ctx, 'in a terminal ends the chat in its transcript tab');
        await ask.locator('.monaco-button', { hasText: 'End Chat and Continue' }).click();
        await waitEvent(ctx.s, ctx.id, 'terminal-up', undefined, 20_000);
        assert(pidGone(server.pid), 'the server runs beside the terminal');
        await click(ctx, BACK_BUTTON);
        await waitEvent(ctx.s, ctx.id, 'terminal-exit', undefined, 10_000);
        await backInChat(ctx);
      });
    },
  },
  {
    // Edit and Remove on queued messages (SA-117). No "edit" or "hold" in the texts: those words change the stand-in's turn.
    name: 'copilot-queued-change-and-remove',
    source: COPILOT,
    prompt: 'E2E Copilot change and remove queued messages',
    async run(ctx) {
      const change = 'Change this one first.';
      const drop = 'Drop this one.';
      const keep = 'Keep this one.';
      await queueBehindReply(ctx, [change, drop, keep]);
      await queuedAction(ctx, change, 'edit');
      await waitFor('the message back in the box', async () => (await composerText(ctx)) === change, 5_000);
      await queuedAction(ctx, drop, 'remove');
      assert((await composerText(ctx)) === change, 'Remove changed the box');
      assert((await queuedShown(ctx)).some((t) => t.includes(keep)), 'the last queued message went too');
      // Its turn-end says the running turn's process was not killed.
      await turnCarriedOn(ctx, COPILOT);
      await waitFor('the next turn to start', () => starts(ctx).length === 2, 15_000);
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === keep, 15_000);
      await waitFor('that turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      await new Promise((r) => setTimeout(r, 1_000));
      assert(starts(ctx).length === 2, `${starts(ctx).length} turns started`);
      assert(!copilotUsers(ctx).some((t) => t === change || t === drop), 'the session log has a message taken out of the queue');
      assert((await composerText(ctx)) === change, 'the box changed');
    },
  },
  {
    name: 'copilot-stop-before-taken',
    source: COPILOT,
    prompt: 'E2E Copilot stop before the message is taken',
    async run(ctx) {
      const held = 'Hold this one, then reply.';
      const queued = 'And this one after it.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, held);
      const { pid } = await waitEvent(ctx.s, ctx.id, 'holding');
      await send(await transcript(ctx), queued);
      await waitFor('the message box to empty', async () => (await composerText(ctx)) === '', 5_000);
      await click(ctx, '#chat-stop');
      // Both come back, the one that was running first, as they were typed.
      const both = `${held}\n\n${queued}`;
      await waitFor('both messages to come back to the box', async () => (await composerText(ctx)) === both, 10_000);
      // SA-395: the runtime aborts the turn before it takes the message, and stays up.
      const aborted = await waitEvent(ctx.s, ctx.id, 'aborted', undefined, 10_000);
      assert(aborted.taken === false && aborted.pid === pid && !pidGone(pid), `the abort: ${JSON.stringify(aborted)}`);
      await waitFor('the chat bar to say the turn stopped', async () => /Last turn stopped/.test(await chatState(ctx)), 10_000);
      const live = await liveText(ctx);
      assert(!live.includes(held) && !live.includes(queued), `the pending part still shows a message: ${JSON.stringify(live)}`);
      // Nothing more starts, and the session never got either message.
      await new Promise((r) => setTimeout(r, 3_000));
      assert(starts(ctx).length === 1, `${starts(ctx).length} turns started`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'the held message was taken');
      assert(!copilotUsers(ctx).some((t) => t === held || t === queued), 'the session log has a message that went back to the box');
      assert((await composerText(ctx)) === both, 'the box changed after the stop');
    },
  },
  {
    // SA-703, as send-before-taken-kept-and-queued: messages sent before the page hears the first was taken. No "edit" or
    // "hold" in the texts: those words change the stand-in's turn.
    name: 'copilot-send-before-taken',
    source: COPILOT,
    prompt: 'E2E Copilot messages sent before the first is taken',
    async run(ctx) {
      const first = 'Tell me twelve lines.';
      const second = 'Goes as it is at Enter.';
      const drop = 'Drop this one.';
      const change = 'Change this one first.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await holdSent(ctx);
      await send(await transcript(ctx), first);
      await waitFor('the extension to take the first message', async () => (await heldSent(ctx)) === 1, 15_000);
      for (const text of [second, drop, change]) await send(await transcript(ctx), text);
      assert(JSON.stringify(await waitingInPage(ctx)) === JSON.stringify([second, drop, change]), `waiting in the page: ${JSON.stringify(await waitingInPage(ctx))}`);
      assert(/^3 messages queued\./.test(await composerNote(ctx)), `the note says "${await composerNote(ctx)}"`);
      await waitingAction(ctx, drop, 'remove');
      assert((await composerText(ctx)) === '', 'Remove put something in the box');
      await (await transcript(ctx)).locator('#composer-input').pressSequentially('And a dra');
      await waitingAction(ctx, change, 'edit');
      const box = `${change}\n\nAnd a dra`;
      assert((await composerText(ctx)) === box, `the box holds ${JSON.stringify(await composerText(ctx))} after Edit`);
      assert((await heldSent(ctx)) === 1, 'a message was sent before the first was taken');
      assert((await releaseSent(ctx)) === 1, 'no sent message was held for the first');
      await waitFor('the second to go, taking its bubble and the note away', async () => !(await waitingInPage(ctx)).length && !(await composerNote(ctx)), 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === second, 45_000);
      await waitFor('both turns to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 45_000);
      await new Promise((r) => setTimeout(r, 1_000));
      const turns = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').map((e) => e.text);
      assert(JSON.stringify(turns) === JSON.stringify([first, second]), `the turns were ${JSON.stringify(turns)}`);
      assert((await composerText(ctx)) === box, 'the box changed');
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    name: 'copilot-message-intact',
    source: COPILOT,
    prompt: 'E2E Copilot message arrives intact',
    async run(ctx) {
      const text = 'He said "hi" & \'yo\'\nline 2: %PATH% $HOME `tick` ^caret | pipe <b>';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, text);
      const got = await waitEvent(ctx.s, ctx.id, 'turn-start');
      assert(got.text === text, `the stand-in got ${JSON.stringify(got.text)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      assert(copilotUsers(ctx).at(-1) === text, `the log has ${JSON.stringify(copilotUsers(ctx).at(-1))}`);
      assert(!starts(ctx)[0].args.some((a) => a.includes('PATH') || a.includes('tick')), 'the message was on the command line');
    },
  },
  {
    // SA-318: the @ menu in a Copilot CLI tab, without the paths Copilot CLI cannot take (a space ends its mentions).
    name: 'copilot-mention-menu',
    source: COPILOT,
    prompt: 'E2E Copilot the @ menu',
    async run(ctx) {
      writeMentionFiles(ctx);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      await ctx.page.keyboard.type('Read @ment');
      await waitFor('the @ menu to open', () => mentionOpen(ctx), 10_000);
      const rows = await mentionRows(ctx);
      assert(rows.includes('mention-notes.md'), `the rows: ${JSON.stringify(rows)}`);
      assert(!rows.some((p) => /\s/.test(p)), `a path with a space is offered: ${JSON.stringify(rows)}`);
      assert(!rows.includes('mention docs/'), `the spaced folder is offered: ${JSON.stringify(rows)}`);
      // Picking puts `@path ` in the box, unquoted; nothing is sent.
      await ctx.page.keyboard.type('-no');
      await waitFor('the list to filter', async () => (await mentionActive(ctx)) === 'mention-notes.md', 5_000);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick', async () => (await composerText(ctx)) === 'Read @mention-notes.md ', 3_000);
      assert(!(await mentionOpen(ctx)), 'the menu stayed open after Enter');
      assert(!events(ctx.s, ctx.id).some((e) => !isExtensionTrace(e)), 'picking from the menu started Copilot');
      // Sent, the stand-in gets the mention as picked.
      await ctx.page.keyboard.type('please');
      await f.press('#composer-input', 'Enter');
      const got = await waitEvent(ctx.s, ctx.id, 'turn-start', undefined, 15_000);
      assert(got.text === 'Read @mention-notes.md please', `the stand-in got ${JSON.stringify(got.text)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
    },
  },
  {
    // SA-339: the / menu in a Copilot CLI tab offers the folder's skills that Copilot's model loads from a message, as
    // `copilot skill list --json` lists them, and nothing else: no built-in commands, no Chat here commands, no skill
    // the model may not load, hidden, disabled or built in.
    name: 'copilot-slash-menu',
    source: COPILOT,
    prompt: 'E2E Copilot the / menu',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const f = await transcript(ctx);
      // Opening the tab reads nothing: no copilot runs until `/` is typed.
      const fresh = !events(ctx.s).some((e) => e.event === 'turn-start' || e.event === 'skill-list');
      await f.click('#composer-input');
      await new Promise((r) => setTimeout(r, 500));
      if (fresh) {
        assert(!events(ctx.s).some((e) => e.event === 'skill-list'), 'skill list ran before / was typed');
      }
      await ctx.page.keyboard.type('/');
      await waitFor('the / menu to open', () => slashOpen(ctx), 10_000);
      const rows = await slashRows(ctx);
      assert(JSON.stringify(rows) === JSON.stringify(COPILOT_SKILL_ROWS), `the rows: ${JSON.stringify(rows)}`);
      const row = await slashRow(f, '/e2e-copilot-skill');
      assert(row?.note === 'Synthetic Copilot CLI skill for the e2e run.', `the row: ${JSON.stringify(row)}`);
      // The list came from skill list, run once `/` was typed; or, when an earlier scenario ran a Copilot turn in this
      // window, from that turn's session.skills_loaded, which counts as read.
      if (fresh) {
        const listed = events(ctx.s).filter((e) => e.event === 'skill-list');
        assert(listed.length === 1 && JSON.stringify(listed[0].args) === JSON.stringify(['skill', 'list', '--json']), `skill list ran as ${JSON.stringify(listed.map((e) => e.args))}`);
      }
      // Typing filters; Enter puts the name in the box, ready for what follows; nothing is sent.
      await ctx.page.keyboard.type('e2e-copilot-sk');
      await waitFor('the list to filter', async () => JSON.stringify((await slashRows(ctx)).map((r) => r.name)) === JSON.stringify(['/e2e-copilot-skill']), 3_000);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick', async () => (await composerText(ctx)) === '/e2e-copilot-skill ', 3_000);
      assert(!(await slashOpen(ctx)), 'the menu stayed open after Enter');
      assert(!events(ctx.s, ctx.id).some((e) => !isExtensionTrace(e)), 'picking from the menu started Copilot');
      // Sent, the stand-in gets the skill's name as picked, on stdin.
      await ctx.page.keyboard.type('please');
      await f.press('#composer-input', 'Enter');
      const got = await waitEvent(ctx.s, ctx.id, 'turn-start', undefined, 15_000);
      assert(got.text === '/e2e-copilot-skill please', `the stand-in got ${JSON.stringify(got.text)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      // SA-691: the session has the project's skill that the menu offered.
      const used = await waitEvent(ctx.s, ctx.id, 'skill', undefined, 5_000);
      assert(used.name === 'e2e-copilot-skill' && used.loaded === true, `the session's skill: ${JSON.stringify(used)}`);
      // The turn's session.skills_loaded keeps the same list.
      const after = await transcript(ctx);
      await after.click('#composer-input');
      await ctx.page.keyboard.type('/');
      await waitFor('the / menu to open after the turn', () => slashOpen(ctx), 5_000);
      assert(JSON.stringify(await slashRows(ctx)) === JSON.stringify(COPILOT_SKILL_ROWS), `the rows after the turn: ${JSON.stringify(await slashRows(ctx))}`);
    },
  },
  {
    // SA-691: the question about a folder Copilot CLI doesn't trust. Escape is no answer: the message runs with the
    // user's own skills only, and the next one asks again. Trust and Remember goes through the runtime, and the same
    // message then has the project's skills; no question after that, also in a runtime started later.
    name: 'copilot-trust-ask',
    source: COPILOT,
    prompt: 'E2E Copilot trust the folder when asked',
    ...inFolder('e2e-trust-ask'),
    async run(ctx) {
      const NAME = 'e2e-trust-ask';
      const since = eventMark(ctx);
      await withFolderUntrusted(ctx, () =>
        withGroupOpen(ctx, NAME, async () => {
          await chatHere(await openTranscript(ctx));
          await send(await transcript(ctx), 'Use /e2e-copilot-skill please, quick reply');
          const box = await trustDialog(ctx, NAME);
          assert(!starts(ctx).length, 'the message ran before the question was answered');
          await ctx.page.keyboard.press('Escape');
          await box.waitFor({ state: 'hidden', timeout: 5_000 });
          await waitFor('the first turn to end', () => turnEnds(ctx) === 1, 30_000);
          assert(repositoryOptions(starts(ctx)[0]) === 'off', `after Escape the turn ran with the options ${JSON.stringify(starts(ctx)[0].options)}`);
          assert(!events(ctx.s, ctx.id).some((e) => e.event === 'folder-trusted'), 'Escape trusted the folder');

          await send(await transcript(ctx), 'Again /e2e-copilot-skill please, quick reply');
          const again = await trustDialog(ctx, NAME);
          await again.locator('.monaco-button', { hasText: 'Trust and Remember' }).first().click();
          await waitFor('the second turn to end', () => turnEnds(ctx) === 2, 30_000);
          const trusted = events(ctx.s, ctx.id).filter((e) => e.event === 'folder-trusted');
          assert(trusted.length === 1 && trusted[0].how === 'remember' && path.basename(trusted[0].path) === NAME, `the runtime was told ${JSON.stringify(trusted)}`);
          assert(repositoryOptions(starts(ctx)[1]) === 'on', `once trusted the turn ran with the options ${JSON.stringify(starts(ctx)[1].options)}`);
          const skills = events(ctx.s, ctx.id).filter((e) => e.event === 'skill').map((e) => e.loaded);
          assert(JSON.stringify(skills) === '[false,true]', `the project's skill was loaded: ${JSON.stringify(skills)}`);
          const rows = await slashRowsNow(ctx);
          assert(JSON.stringify(rows) === JSON.stringify(COPILOT_SKILL_ROWS), `the rows once trusted: ${JSON.stringify(rows)}`);

          // A new runtime process finds the folder on Copilot CLI's list. The open menu covers End chat, so it closes first.
          await ctx.page.keyboard.press('Escape');
          await waitFor('the menu to close', async () => !(await slashOpen(ctx)), 3_000);
          await click(ctx, '#chat-end');
          await chatHere(await transcript(ctx));
          await send(await transcript(ctx), 'And once more, quick reply.');
          await waitFor('the third turn to end', () => turnEnds(ctx) === 3, 30_000);
          assert(starts(ctx)[2].pid !== starts(ctx)[1].pid && repositoryOptions(starts(ctx)[2]) === 'on', `the third turn: ${JSON.stringify(starts(ctx)[2])}`);
          assert(JSON.stringify(trustAnswers(ctx, since)) === '[null,"remember"]', `the answers: ${JSON.stringify(trustAnswers(ctx, since))}`);
          const users = copilotUsers(ctx).slice(-3);
          assert(JSON.stringify(users) === JSON.stringify(['Use /e2e-copilot-skill please, quick reply', 'Again /e2e-copilot-skill please, quick reply', 'And once more, quick reply.']), `the session log has ${JSON.stringify(users)}`);
        }),
      );
    },
  },
  {
    // SA-691: a stray key in the question is Don't Trust. The chat then has the user's own skills only, in its menu too
    // and when the list is read again, and the folder isn't asked about again in this window.
    name: 'copilot-trust-refused',
    source: COPILOT,
    prompt: "E2E Copilot don't trust the folder",
    ...inFolder('e2e-trust-refused'),
    async run(ctx) {
      const NAME = 'e2e-trust-refused';
      const OWN = JSON.stringify(COPILOT_SKILL_ROWS.filter((r) => r.name === '/e2e-copilot-notes'));
      const since = eventMark(ctx);
      const clock = path.join(ctx.s.copilot, 'e2e-skills-clock');
      await withFolderUntrusted(ctx, () =>
        withGroupOpen(ctx, NAME, async () => {
          await chatHere(await openTranscript(ctx));
          await send(await transcript(ctx), 'Use /e2e-copilot-skill and /e2e-copilot-notes please, quick reply');
          await strayKey(ctx, await trustDialog(ctx, NAME), "Don't Trust");
          await waitFor('the first turn to end', () => turnEnds(ctx) === 1, 30_000);
          assert(repositoryOptions(starts(ctx)[0]) === 'off', `the turn ran with the options ${JSON.stringify(starts(ctx)[0].options)}`);
          const skills = events(ctx.s, ctx.id).filter((e) => e.event === 'skill').map((e) => [e.name, e.loaded]);
          assert(JSON.stringify(skills) === '[["e2e-copilot-skill",false],["e2e-copilot-notes",true]]', `the skills loaded: ${JSON.stringify(skills)}`);
          const rows = JSON.stringify(await slashRowsNow(ctx));
          assert(rows === OWN, `the rows after Don't Trust: ${rows}`);
          try {
            // The list is ten minutes old, so / reads it again: skill list names the project's skills too.
            const read = events(ctx.s).filter((e) => e.event === 'skill-list').length;
            writeFileSync(clock, String(12 * 60_000));
            await slashRowsNow(ctx);
            await waitFor('the list to be read again', () => events(ctx.s).filter((e) => e.event === 'skill-list').length > read, 10_000);
            await new Promise((r) => setTimeout(r, 1_500));
            const later = JSON.stringify(await slashRows(ctx));
            assert(later === OWN, `the rows once read again: ${later}`);
          } finally {
            rmSync(clock, { force: true });
          }
          // Neither the next message nor a runtime started later asks again.
          await ctx.page.keyboard.press('Control+A');
          await ctx.page.keyboard.press('Backspace');
          await send(await transcript(ctx), 'And a second message, quick reply.');
          await waitFor('the second turn to end', () => turnEnds(ctx) === 2, 30_000);
          await click(ctx, '#chat-end');
          await chatHere(await transcript(ctx));
          await send(await transcript(ctx), 'And a third, quick reply.');
          await waitFor('the third turn to end', () => turnEnds(ctx) === 3, 30_000);
          assert(starts(ctx).every((s) => repositoryOptions(s) === 'off'), `the turns ran with the options ${JSON.stringify(starts(ctx).map((s) => s.options))}`);
          assert(JSON.stringify(trustAnswers(ctx, since)) === '["no"]', `the answers: ${JSON.stringify(trustAnswers(ctx, since))}`);
          assert(!events(ctx.s, ctx.id).some((e) => e.event === 'folder-trusted'), 'the runtime was told to trust the folder');
        }),
      );
    },
  },
  {
    // SA-339: a / later in the message offers the same skills (Copilot's model loads a skill named anywhere), and a
    // click picks one, keeping the text before it.
    name: 'copilot-slash-menu-mid-message',
    source: COPILOT,
    prompt: 'E2E Copilot the / menu mid-message',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      await ctx.page.keyboard.type('Please use /');
      await waitFor('the / menu to open mid-message', () => slashOpen(ctx), 10_000);
      const rows = await slashRows(ctx);
      assert(JSON.stringify(rows) === JSON.stringify(COPILOT_SKILL_ROWS), `the mid-message rows: ${JSON.stringify(rows)}`);
      await f.click('#slash-menu .slash-item:has(.slash-name:text-is("/e2e-copilot-notes"))');
      await waitFor('the click to pick', async () => (await composerText(ctx)) === 'Please use /e2e-copilot-notes ', 3_000);
      assert(!(await slashOpen(ctx)), 'the menu stayed open after the click');
      assert(await f.$eval('#composer-input', (el) => document.activeElement === el), 'the box lost the keyboard to the click');
      assert(!events(ctx.s, ctx.id).some((e) => !isExtensionTrace(e)), 'picking from the menu started Copilot');
    },
  },
  {
    // SA-404: in a Copilot CLI tab that stays open, a later `/` asks again: a skill added since, once the list is ten
    // minutes old, shows in the menu. The extension's clock for the list runs 12 minutes ahead (the e2e-only clock file).
    name: 'copilot-slash-menu-refresh',
    source: COPILOT,
    prompt: 'E2E Copilot the / menu refresh',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      await ctx.page.keyboard.type('/');
      await waitFor('the / menu to open', () => slashOpen(ctx), 10_000);
      assert(JSON.stringify(await slashRows(ctx)) === JSON.stringify(COPILOT_SKILL_ROWS), `the rows: ${JSON.stringify(await slashRows(ctx))}`);
      const marker = path.join(ctx.s.copilot, 'e2e-skills-late');
      const clock = path.join(ctx.s.copilot, 'e2e-skills-clock');
      try {
        // Backspace alone takes the / out. After Ctrl+A, VS Code selects all in the page once more a moment later, which
        // selected the / typed next and closed its menu (SA-854).
        // The tab stays open: the box is emptied, the list has a new skill, and its age is past ten minutes.
        await ctx.page.keyboard.press('Backspace');
        await waitFor('the menu to close', async () => !(await slashOpen(ctx)), 3_000);
        writeFileSync(marker, 'late');
        writeFileSync(clock, String(12 * 60_000));
        await ctx.page.keyboard.type('/');
        await waitFor('the new skill to show', async () => (await slashRows(ctx)).some((r) => r.name === '/e2e-copilot-late'), 10_000);
        // Put the window's list back as the other scenarios expect it: the skill is gone, and a list that old is read again.
        rmSync(marker, { force: true });
        writeFileSync(clock, String(24 * 60_000));
        await ctx.page.keyboard.press('Backspace');
        await waitFor('the menu to close', async () => !(await slashOpen(ctx)), 3_000);
        await ctx.page.keyboard.type('/');
        await waitFor('the list to go back', async () => JSON.stringify(await slashRows(ctx)) === JSON.stringify(COPILOT_SKILL_ROWS), 10_000);
      } finally {
        rmSync(marker, { force: true });
        rmSync(clock, { force: true });
      }
    },
  },
  {
    // SA-339: a new Copilot CLI session's tab has the list before its first message, with no turn run.
    name: 'copilot-slash-menu-new-session',
    source: COPILOT,
    prompt: 'E2E Copilot the / menu in a new session',
    async run(ctx) {
      const since = eventMark(ctx);
      await openCommandPalette(ctx.page);
      await ctx.page.keyboard.type(NEW_COPILOT_CHAT_TITLE);
      const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_COPILOT_CHAT_TITLE }).first();
      await row.waitFor({ state: 'visible', timeout: 10_000 });
      await row.click();
      const frame = await newCopilotSessionTab(ctx);
      // The tab is not ctx's session, so its frame is read directly.
      const open = () => frame.$eval('#slash-menu', (el) => !el.hidden);
      const rowsOf = () =>
        frame.$$eval('#slash-menu .slash-item', (els) => els.map((el) => ({ name: el.querySelector('.slash-name')?.textContent || '', kind: el.querySelector('.slash-kind')?.textContent || '' })));
      await frame.click('#composer-input');
      await ctx.page.keyboard.type('/');
      await waitFor('the / menu to open', open, 10_000);
      const rows = await rowsOf();
      assert(JSON.stringify(rows) === JSON.stringify(COPILOT_SKILL_ROWS), `the rows: ${JSON.stringify(rows)}`);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick', async () => (await frame.$eval('#composer-input', (el) => el.value)) === '/e2e-copilot-skill ', 3_000);
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start'), 'copilot started a turn');
    },
  },
  {
    name: 'copilot-modes',
    source: COPILOT,
    prompt: 'E2E Copilot tool modes',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const modes = (await chatPickerEntries(frame, 'mode')).map((o) => o.text);
      assert(JSON.stringify(modes) === JSON.stringify(['Ask me', 'Assisted', 'Read only', 'Allow edits', 'Allow all tools']), `the picker offers ${JSON.stringify(modes)}`);
      const shown = await chatPicker(frame, 'mode');
      assert(shown.value === 'ask' && shown.name === 'Tool permissions: Ask me', `Ask me is not the default: ${JSON.stringify(shown)}`);
      // Copilot CLI has the permission, model (SA-334) and effort (SA-338) pickers.
      assert(!!(await frame.$('#chat-model')) && !!(await frame.$('#chat-effort')), 'a Copilot CLI tab has no model or no effort picker');
      // Allow edits: the call runs. SA-395: the runtime asks the chat, which answers by the mode.
      await pickChatOption(frame, 'mode', 'edits');
      await send(frame, 'Make an edit, quick reply.');
      const first = await waitEvent(ctx.s, ctx.id, 'start');
      assert(first.runtime, `started with ${JSON.stringify(first)}`);
      const allowed = await waitEvent(ctx.s, ctx.id, 'tool');
      assert(allowed.allowed === true, `the edit was answered ${allowed.answer} with Allow edits`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      // Read only: the same call is declined, in the same process, and the tab says what would let it run.
      await pickChatOption(await transcript(ctx), 'mode', 'read');
      await send(await transcript(ctx), 'Make an edit again.');
      await waitFor('a second turn', () => starts(ctx).length === 2, 10_000);
      assert(starts(ctx)[1].pid === first.pid, 'the mode change started another process');
      await waitFor('the declined call to be noted in the tab', async () => /Declined apply_patch.*"Allow edits"/.test(await liveText(ctx)), 10_000);
      const declined = toolNotes(ctx)[1];
      assert(declined?.allowed === false && declined.answer === 'user-not-available', `the edit in read only: ${JSON.stringify(declined)}`);
    },
  },
  {
    // SA-795: a session set to Allow All in the terminal follows the permission button here. The tab says so once, and
    // the log keeps the terminal's mode.
    name: 'copilot-permission-button-decides',
    source: COPILOT,
    prompt: 'E2E Copilot the permission button decides',
    ...allowAllInTerminal('E2E Copilot the permission button decides'),
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      const NOTE = 'In the terminal, this session runs with Allow All permissions.';
      const notes = path.join(ctx.s.work, `stand-in-notes-${ctx.id}.txt`);
      const changed = () => readFileSync(notes, 'utf8').includes('hello world');
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Change notes, please.');
      await waitFor('the write to ask or run', () => toolNotes(ctx).length || events(ctx.s, ctx.id).some((e) => e.event === 'permission-asked'), 15_000);
      assert(!toolNotes(ctx).length, 'the write ran with no card in Ask me');
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the card');
      assert(!changed(), 'the file changed before Allow');
      const said = await liveText(ctx);
      assert(said.split(NOTE).length === 2, `the tab says: ${said}`);
      await click(ctx, `${card} button[data-perm="allow"]`);
      const first = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
      assert(first.allowed === true && first.interactive === true && changed(), `after Allow: ${JSON.stringify(first)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);

      for (const [mode, answer] of [['read', 'user-not-available'], ['all', 'approve-once']]) {
        await pickChatOption(await transcript(ctx), 'mode', mode);
        const n = toolNotes(ctx).length;
        await send(await transcript(ctx), `Change notes in ${mode}.`);
        await waitFor(`the write in ${mode} to be answered`, () => toolNotes(ctx).length === n + 1, 15_000);
        assert(toolNotes(ctx)[n].answer === answer && changed() === (mode === 'all'), `the write in ${mode}: ${JSON.stringify(toolNotes(ctx)[n])}`);
        // The first turn's note goes when this message is sent, but the page is drawn a moment after the write is answered
        // (SA-854). One said again would stay until the next message, so it is looked for once the turn has ended too.
        await waitFor(`the terminal's mode not to be said again in ${mode}`, async () => !(await liveText(ctx)).includes(NOTE), 5_000);
        await waitFor(`the turn in ${mode} to end`, () => turnEnds(ctx) === n + 1, 30_000);
        assert(!(await liveText(ctx)).includes(NOTE), 'the tab says it again');
      }
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'permission-asked').length === 3, 'a write was not asked about');
      assert(modeRecords(ctx) === 1, `the log has ${modeRecords(ctx)} records of the mode`);
    },
  },
  {
    // SA-795: when Copilot CLI doesn't switch the session to the button's setting, the message isn't sent. It goes once
    // that works.
    name: 'copilot-permission-button-refused',
    source: COPILOT,
    prompt: 'E2E Copilot the permission button has no say',
    ...allowAllInTerminal('E2E Copilot the permission button has no say'),
    async run(ctx) {
      const TEXT = 'Change notes, please.';
      const file = path.join(ctx.s.copilot, 'e2e-mode-stays.txt');
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      writeFileSync(file, '');
      try {
        await send(frame, TEXT);
        // The tab says it first: until the page has taken the message, the box still has it as typed.
        await waitFor('the tab to say why', async () => (await liveText(ctx)).includes("Copilot CLI didn't switch this session to the permission button's setting, so your message wasn't sent."), 15_000);
        await waitFor('the message to be back in the box', async () => (await composerText(ctx)) === TEXT, 5_000);
        assert(!starts(ctx).length && !toolNotes(ctx).length, 'a turn started');
      } finally {
        rmSync(file, { force: true });
      }
      await click(ctx, '#composer-send');
      await waitInTranscript(ctx, '#chat-live .chat-permission.active button[data-perm="deny"]', 'the card');
      await click(ctx, '#chat-live .chat-permission.active button[data-perm="deny"]');
      await waitFor('the turn to end', () => turnEnds(ctx) === 1, 30_000);
      assert(JSON.stringify(copilotUsers(ctx).slice(1)) === JSON.stringify([TEXT]), `the session log has ${JSON.stringify(copilotUsers(ctx))}`);
    },
  },
  {
    // SA-880: in Assisted, a request Copilot CLI's judge approves runs with no card and is answered as the judge's. Another
    // mode picked then has the next request ask, and the session's log goes back to Manual for the terminal.
    name: 'copilot-assisted-approved',
    source: COPILOT,
    prompt: 'E2E Copilot Assisted approves an edit',
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      const notes = path.join(ctx.s.work, `stand-in-notes-${ctx.id}.txt`);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await pickChatOption(frame, 'mode', 'assisted');
      assert((await chatPicker(await transcript(ctx), 'mode')).name === 'Tool permissions: Assisted', 'the button is not on Assisted');
      assert(modeRecords(ctx) === 0, 'the session changed before a message was sent');
      await send(await transcript(ctx), 'Change notes, please, quick reply.');
      const first = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 15_000);
      assert(first.allowed === true && first.by === 'assisted_approval' && !first.interactive, `the write was answered ${JSON.stringify(first)}`);
      assert(readFileSync(notes, 'utf8').includes('hello world'), 'the file did not change');
      assert(lastLoggedMode(ctx) === 'auto', `the log has the mode ${lastLoggedMode(ctx)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      assert(!(await (await transcript(ctx)).$('#chat-live .chat-permission')), 'the approved write got a card');

      await pickChatOption(await transcript(ctx), 'mode', 'ask');
      await waitFor('the log to have Manual again', () => lastLoggedMode(ctx) === 'off', 10_000);
      await send(await transcript(ctx), 'Change notes again, quick reply.');
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the card in Ask me');
      assert(!/Copilot's check/.test(await (await transcript(ctx)).$eval(card, (el) => el.textContent || '')), 'the card in Ask me names the check');
      await click(ctx, `${card} button[data-perm="allow"]`);
      await waitFor('the second write to be answered', () => toolNotes(ctx).length === 2, 5_000);
      assert(toolNotes(ctx)[1].interactive === true && !toolNotes(ctx)[1].by, `the click was answered ${JSON.stringify(toolNotes(ctx)[1])}`);
      await waitFor('the second turn to end', () => turnEnds(ctx) === 2, 30_000);
      assert(modeRecords(ctx) === 2, `the log has ${modeRecords(ctx)} records of the mode`);
    },
  },
  {
    // SA-880: what the judge doesn't approve shows a card with its reason, and nothing runs before the click. Another mode
    // that asks leaves the card. Ending the chat puts the session's log back to Manual.
    name: 'copilot-assisted-card',
    source: COPILOT,
    prompt: 'E2E Copilot Assisted asks about a risky edit',
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      const notes = path.join(ctx.s.work, `stand-in-notes-${ctx.id}.txt`);
      const changed = () => readFileSync(notes, 'utf8').includes('hello world');
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await pickChatOption(frame, 'mode', 'assisted');
      await send(await transcript(ctx), 'A risky one: change notes, quick reply.');
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the card');
      const says = async () => (await transcript(ctx)).$eval(card, (el) => el.textContent || '');
      const text = await says();
      assert(text.includes("Copilot's check didn't approve this: It could change <files> outside the project."), `the card says: ${text}`);
      assert(!!(await (await transcript(ctx)).$(`${card} button[data-perm="session"]`)), 'the card has no Allow for this session');
      for (const mode of ['ask', 'assisted']) {
        await pickChatOption(await transcript(ctx), 'mode', mode);
        await waitFor(`the log to follow ${mode}`, () => lastLoggedMode(ctx) === { ask: 'off', assisted: 'auto' }[mode], 10_000);
        assert((await says()) === text && !toolNotes(ctx).length && !changed(), `${mode} answered the card`);
      }
      await click(ctx, `${card} button[data-perm="allow"]`);
      const tool = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
      assert(tool.allowed === true && tool.interactive === true && !tool.by && changed(), `the write was answered ${JSON.stringify(tool)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await click(ctx, '#chat-end');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      assert(lastLoggedMode(ctx) === 'off', `after End chat the log has the mode ${lastLoggedMode(ctx)}`);
    },
  },
  {
    // SA-895: Copilot CLI killed in Assisted leaves the session's log so. Another mode picked says it once and starts no
    // process. The next message puts Manual back. Killed again, Continue in terminal says it in a message, and after Back to
    // chat here a message in Ask me puts Manual back too.
    name: 'copilot-assisted-crash',
    source: COPILOT,
    prompt: 'E2E Copilot is killed in Assisted',
    async run(ctx) {
      const STILL = 'so the session still runs with Assisted permissions in the terminal.';
      const said = async () => (await liveText(ctx)).split(STILL).length - 1;
      const kill = async (n) => {
        await waitFor(`turn ${n} to end`, () => turnEnds(ctx) === n, 30_000);
        const { pid } = starts(ctx)[n - 1];
        process.kill(pid);
        await waitFor('Copilot CLI to be gone', () => pidGone(pid), 10_000);
        await waitFor('the tab to know', async () => (await transcript(ctx)).$eval('#chat-end', (el) => el.hidden), 10_000);
        assert(lastLoggedMode(ctx) === 'auto' && (await said()) === 0, `the log has ${lastLoggedMode(ctx)}, and the tab says: ${await liveText(ctx)}`);
      };
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await pickChatOption(frame, 'mode', 'assisted');
      await send(await transcript(ctx), 'One line, quick reply.');
      await kill(1);
      for (const mode of ['ask', 'read']) {
        await pickChatOption(await transcript(ctx), 'mode', mode);
        await waitFor('the tab to say so', async () => (await said()) === 1, 5_000);
      }
      assert(starts(ctx).length === 1 && lastLoggedMode(ctx) === 'auto', 'picking a mode changed the session');
      await send(await transcript(ctx), 'One more, quick reply.');
      await waitFor('the log to have Manual again', () => lastLoggedMode(ctx) === 'off', 15_000);
      await waitFor('the second turn to end', () => turnEnds(ctx) === 2, 30_000);
      assert((await said()) === 0, 'the tab still says so');
      await pickChatOption(await transcript(ctx), 'mode', 'assisted');
      await send(await transcript(ctx), 'And another, quick reply.');
      await kill(3);
      await withTerminalStayingUp(ctx, async () => {
        // A message goes away by itself, so it is looked for while the terminal opens.
        await Promise.all([copilotToTerminal(ctx), waitFor('the message to say so', async () => (await toastText(ctx)).includes(STILL), 25_000)]);
        await click(ctx, BACK_BUTTON);
        await backInChat(ctx);
        await pickChatOption(await transcript(ctx), 'mode', 'ask');
        await send(await transcript(ctx), 'Back again, quick reply.');
        await waitFor('the log to have Manual after coming back', () => lastLoggedMode(ctx) === 'off', 15_000);
        await waitFor('the last turn to end', () => turnEnds(ctx) === 4, 30_000);
      });
    },
  },
  {
    // SA-880: where Copilot CLI refuses Assisted, the tab says so, the button goes to Ask me, and the message goes with
    // every request on a card.
    name: 'copilot-assisted-not-available',
    source: COPILOT,
    prompt: 'E2E Copilot Assisted is refused',
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      const file = path.join(ctx.s.copilot, 'e2e-assisted-refused.txt');
      writeFileSync(file, '');
      try {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await pickChatOption(frame, 'mode', 'assisted');
        await send(await transcript(ctx), 'Change notes, please, quick reply.');
        await waitInTranscript(ctx, `${card} button[data-perm="deny"]`, 'the card');
        const said = await liveText(ctx);
        assert(said.split("Copilot CLI didn't turn on Assisted permissions for this session.").length === 2 && said.includes('This chat is in Ask me instead.'), `the tab says: ${said}`);
        assert((await chatPicker(await transcript(ctx), 'mode')).value === 'ask', 'the button is not on Ask me');
        assert(!toolNotes(ctx).length, 'the write was answered before the click');
        await click(ctx, `${card} button[data-perm="deny"]`);
        const tool = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
        assert(tool.allowed === false && tool.by === 'human_response', `the write was answered ${JSON.stringify(tool)}`);
        await waitFor('the turn to end', () => turnEnds(ctx) === 1, 30_000);
        assert(modeRecords(ctx) === 0, 'the log has a record of the mode');
      } finally {
        rmSync(file, { force: true });
      }
    },
  },
  {
    // SA-888: in Allow all tools a tool's own request runs with no card, and a hook's question waits on one, whose Allow
    // lets that call run.
    name: 'copilot-hook-asks-in-allow-all',
    source: COPILOT,
    prompt: 'E2E Copilot a hook asks in Allow all tools',
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await pickChatOption(frame, 'mode', 'all');
      await send(await transcript(ctx), 'Run a command, then ask by a hook, quick reply.');
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the card');
      assert(toolNotes(ctx).length === 1 && toolNotes(ctx)[0].allowed && !toolNotes(ctx)[0].interactive, `before the click: ${JSON.stringify(toolNotes(ctx))}`);
      const text = await (await transcript(ctx)).$eval(card, (el) => el.textContent || '');
      for (const part of ['This folder asks before a <merge>.', 'stand-in', 'If you allow it, Copilot CLI asks nothing more about this call']) assert(text.includes(part), `the card has no "${part}": ${text}`);
      assert(!(await (await transcript(ctx)).$(`${card} button[data-perm="session"]`)), 'the card has Allow for this session');
      await click(ctx, `${card} button[data-perm="allow"]`);
      await waitFor('the call to be answered', () => toolNotes(ctx).length === 2, 5_000);
      assert(toolNotes(ctx)[1].allowed === true, `the click was answered ${JSON.stringify(toolNotes(ctx)[1])}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
    },
  },
  {
    // SA-743: the session runs in the sandbox the user's Copilot CLI settings turn on, and only Ask me can let a command
    // leave it. The card for one says so and has no Allow for this session.
    name: 'copilot-sandbox-follows-setting',
    source: COPILOT,
    prompt: 'E2E Copilot the sandbox follows the setting',
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      const LEFT = 'Declined powershell: it asked to run outside the sandbox.';
      await withSandboxSetting(ctx, async (put) => {
        put({ enabled: true });
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Leave the sandbox, please.');
        const first = await waitEvent(ctx.s, ctx.id, 'start', undefined, 15_000);
        assert(first.sandbox === true, 'the session is not in the sandbox');
        await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the card');
        const text = await (await transcript(ctx)).$eval(card, (el) => el.textContent || '');
        assert(text.includes('Asks to leave the sandbox. If you allow it, this can run with your full access to the computer.') && text.includes('Detached commands cannot run inside the sandbox.'), `the card says: ${text}`);
        assert(!(await (await transcript(ctx)).$(`${card} button[data-perm="session"]`)), 'the card offers Allow for this session');
        const said = await liveText(ctx);
        assert(said.split(SANDBOX_ON).length === 2, `the tab says: ${said}`);

        await pickChatOption(await transcript(ctx), 'mode', 'all');
        const picked = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
        assert(picked.answer === 'user-not-available', `with Allow all tools picked: ${JSON.stringify(picked)}`);
        await waitFor('the card to say which mode declined it', async () => (await liveText(ctx)).includes('Declined by the mode you picked: Allow all tools'), 5_000);
        await waitFor('the first turn to end', () => turnEnds(ctx) === 1, 30_000);

        await send(await transcript(ctx), 'Leave the sandbox again.');
        await waitFor('the second request to be answered', () => toolNotes(ctx).length === 2, 15_000);
        assert(toolNotes(ctx)[1].answer === 'user-not-available', `in Allow all tools: ${JSON.stringify(toolNotes(ctx)[1])}`);
        await waitFor('the note about it', async () => (await liveText(ctx)).includes(LEFT), 5_000);
        const later = await liveText(ctx);
        assert(!later.includes(SANDBOX_ON) && !later.includes('lets commands run'), `the tab says: ${later}`);
        assert(!(await (await transcript(ctx)).$(card)), 'the second request got a card');
        await waitFor('the second turn to end', () => turnEnds(ctx) === 2, 30_000);
      });
    },
  },
  {
    // SA-743: the setting counts from the next message, in the same process, and the tab says so each time.
    name: 'copilot-sandbox-turned-on-while-open',
    source: COPILOT,
    prompt: 'E2E Copilot the sandbox turned on while the tab is open',
    async run(ctx) {
      const OFF = "Copilot CLI's sandbox is off now, as in your Copilot CLI settings. Commands run without it from this message on.";
      await withSandboxSetting(ctx, async (put) => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        const turn = async (n, text, on, note) => {
          await send(await transcript(ctx), text);
          await waitFor(`turn ${n}`, () => starts(ctx).length === n, 15_000);
          const start = starts(ctx)[n - 1];
          assert(start.sandbox === on && start.pid === starts(ctx)[0].pid, `turn ${n}: ${JSON.stringify(start)}`);
          if (note) await waitFor(`the note of turn ${n}`, async () => (await liveText(ctx)).includes(note), 5_000);
          else assert(!/sandbox/.test(await liveText(ctx)), `turn ${n}, the tab says: ${await liveText(ctx)}`);
          await waitFor(`turn ${n} to end`, () => turnEnds(ctx) === n, 30_000);
        };
        await turn(1, 'Hello.', false);
        put({ enabled: true });
        await turn(2, 'And now?', true, SANDBOX_ON);
        put({ enabled: false });
        await turn(3, 'And once more.', false, OFF);
      });
    },
  },
  {
    // SA-743: a session that doesn't get the sandbox, or a settings file Copilot CLI can't read, sends nothing. The message
    // goes once that is right.
    name: 'copilot-sandbox-not-applied',
    source: COPILOT,
    prompt: 'E2E Copilot the sandbox is not applied',
    async run(ctx) {
      const TEXT = 'Hello, please.';
      const stays = path.join(ctx.s.copilot, 'e2e-sandbox-stays-off.txt');
      await withSandboxSetting(ctx, async (put, file) => {
        const back = async (why) => {
          await waitFor(`the tab to say "${why}"`, async () => (await liveText(ctx)).includes(why), 15_000);
          await waitFor('the message to be back in the box', async () => (await composerText(ctx)) === TEXT, 5_000);
          assert(!starts(ctx).length, 'a turn started');
        };
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        put({ enabled: 'true' });
        await send(frame, TEXT);
        await back(`Copilot CLI can't read its settings in ${file}, which name the sandbox, so your message wasn't sent.`);
        put({ enabled: true });
        writeFileSync(stays, '');
        try {
          await click(ctx, '#composer-send');
          await back("Copilot CLI didn't apply your sandbox setting to this session, so your message wasn't sent.");
        } finally {
          rmSync(stays, { force: true });
        }
        await click(ctx, '#composer-send');
        await waitFor('the turn to end', () => turnEnds(ctx) === 1, 30_000);
        assert(starts(ctx)[0].sandbox === true, `the turn: ${JSON.stringify(starts(ctx)[0])}`);
        assert(JSON.stringify(copilotUsers(ctx).slice(1)) === JSON.stringify([TEXT]), `the session log has ${JSON.stringify(copilotUsers(ctx))}`);
      });
    },
  },
  {
    // SA-257: a pick sent before the extension has answered it is the mode the turn runs in.
    name: 'copilot-mode-pick-then-send-at-once',
    source: COPILOT,
    prompt: 'E2E Copilot mode picked just before Send',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      assert((await chatPicker(frame, 'mode')).value === 'ask', 'Ask me is not the default');
      const shown = await pickModeAndSendAtOnce(frame, 'edits', 'Make an edit, quick reply.');
      assert(shown === 'edits', `right after the pick the chip showed ${shown}`);
      const tool = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 15_000);
      assert(tool.allowed === true, `the write was answered ${tool.answer}: the turn did not run in Allow edits`);
      assert((await chatPicker(await transcript(ctx), 'mode')).value === 'edits', 'the chip left Allow edits');
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
    },
  },
  {
    // SA-390: in Ask me, the default, a file edit waits on a card. View diff opens the file now against Copilot's
    // proposal; Allow lets the call run, closes the diff, and the turn goes on.
    name: 'copilot-approval-edit',
    source: COPILOT,
    prompt: 'E2E Copilot approve an edit',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Change notes, please, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked', undefined, 15_000);
      const name = `stand-in-notes-${ctx.id}.txt`;
      const card = '#chat-live .chat-permission.active';
      await waitInTranscript(ctx, `${card} button[data-perm-diff="view"]`, 'the card to offer View diff');
      const text = await (await transcript(ctx)).$eval(card, (el) => el.textContent || '');
      assert(/Copilot wants to use apply_patch/.test(text) && text.includes(name) && text.includes('+hello world'), `the card says: ${text}`);
      assert(!(await (await transcript(ctx)).$(`${card} button[data-perm-diff="edit"], ${card} button[data-perm="project"]`)), 'the card offers what Copilot CLI does not take');
      await click(ctx, `${card} button[data-perm-diff="view"]`);
      const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: `${name} (now) ↔ Copilot's proposal` });
      await waitFor('the diff tab to open', async () => (await diffTab.count()) === 1, 10_000);
      await waitFor("the diff's right side to hold Copilot's change", async () => editorShows(await modifiedSide(ctx).textContent(), 'hello world'), 10_000);
      assert(!toolNotes(ctx).length, 'the call ran before it was allowed');
      await click(ctx, `${card} button[data-perm="allow"]`);
      const tool = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
      assert(tool.allowed === true && tool.interactive === true && !tool.by, `the write was answered ${JSON.stringify(tool)}`);
      await waitFor('Allow to close the diff tab', async () => (await diffTab.count()) === 0, 10_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitFor('the answered card to leave for the logged call', async () => !(await (await transcript(ctx)).$('#chat-live .chat-permission')), 10_000);
      const row = await loggedTool(ctx, 'apply_patch');
      assert(row && !/\b(declined|failed)\b/.test(row.cls), `the logged call: ${JSON.stringify(row)}`);
    },
  },
  {
    // SA-390: a shell command's card shows the whole command, and Allow for this session lets the next one like it run
    // with no card.
    name: 'copilot-approval-shell-session',
    source: COPILOT,
    prompt: 'E2E Copilot approve a command for the session',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Run a command, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked', undefined, 15_000);
      const card = '#chat-live .chat-permission.active';
      await waitInTranscript(ctx, `${card} button[data-perm="session"]`, 'the card to offer Allow for this session');
      const text = await (await transcript(ctx)).$eval(card, (el) => el.textContent || '');
      assert(text.includes('echo "stand-in <command>" --the-end'), `the card says: ${text}`);
      await click(ctx, `${card} button[data-perm="session"]`);
      const first = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
      assert(first.allowed === true && first.answer === 'approve-once', `the command was answered ${JSON.stringify(first)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await send(await transcript(ctx), 'Run a command again, quick reply.');
      await waitFor('the second command to be answered', () => toolNotes(ctx).length === 2, 15_000);
      assert(toolNotes(ctx)[1].allowed === true && !toolNotes(ctx)[1].interactive, `the second command: ${JSON.stringify(toolNotes(ctx)[1])}`);
      assert(!(await (await transcript(ctx)).$(card)), 'the second command got a card');
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
    },
  },
  {
    // SA-390: Deny with note sends the note as the rejection's feedback, the turn goes on, and the logged call reads as
    // declined, with the note.
    name: 'copilot-approval-deny-note',
    source: COPILOT,
    prompt: 'E2E Copilot deny an edit with a note',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Change notes, please, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked', undefined, 15_000);
      const card = '#chat-live .chat-permission.active';
      await waitInTranscript(ctx, `${card} button[data-deny-note="open"]`, 'the card to offer Deny with note');
      await click(ctx, `${card} button[data-deny-note="open"]`);
      const text = `${card} .perm-note input[data-deny-text]`;
      await (await transcript(ctx)).fill(text, 'Leave the notes alone.');
      await (await transcript(ctx)).press(text, 'Enter');
      const tool = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
      assert(tool.answer === 'reject' && tool.feedback === 'Leave the notes alone.', `the write was answered ${JSON.stringify(tool)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitFor('the logged call to read as declined', async () => (await loggedTool(ctx, 'apply_patch'))?.title === 'Declined', 10_000);
      const row = await loggedTool(ctx, 'apply_patch');
      assert(row.note === 'You said: Leave the notes alone.', `the note under the logged call: ${JSON.stringify(row)}`);
    },
  },
  {
    // SA-390: a mode picked while a card waits answers it. Then Stop with a card waiting ends the turn and the card.
    name: 'copilot-approval-mode-change-and-stop',
    source: COPILOT,
    prompt: 'E2E Copilot change the mode while a card waits',
    async run(ctx) {
      const card = '#chat-live .chat-permission.active';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Change notes, please.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked', undefined, 15_000);
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the card');
      await pickChatOption(await transcript(ctx), 'mode', 'edits');
      const tool = await waitEvent(ctx.s, ctx.id, 'tool', undefined, 5_000);
      assert(tool.allowed === true && !tool.interactive && !tool.by, `the write was answered ${JSON.stringify(tool)}`);
      await waitFor('no card to wait any more', async () => !(await (await transcript(ctx)).$(card)), 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);

      await pickChatOption(await transcript(ctx), 'mode', 'ask');
      await send(await transcript(ctx), 'Run a command.');
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the second card');
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'aborted', undefined, 10_000);
      await waitFor('the chat bar to say the turn stopped', async () => /Last turn stopped/.test(await chatState(ctx)), 10_000);
      assert(!(await (await transcript(ctx)).$(card)), 'the card still waits after Stop');
      assert(toolNotes(ctx)[1]?.allowed === false, `the command: ${JSON.stringify(toolNotes(ctx)[1])}`);
    },
  },
  {
    // SA-746: Copilot's own question, on the card Claude's questions have. In Read only, where no permission card shows: a
    // default already picked, check boxes with a text of their own, and a question that is a text box alone.
    name: 'copilot-question-answer',
    source: COPILOT,
    prompt: 'E2E answer Copilot questions',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await pickChatOption(frame, 'mode', 'read');
      await send(frame, 'Ask me first, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'question-asked', undefined, 15_000);
      await askShows(ctx, 'the first question', { questions: [STORE_Q], pos: 'Question 1 of 3', buttons: ['Next', 'Skip'] });
      const text = await (await transcript(ctx)).$eval(ASK_CARD, (el) => el.textContent || '');
      for (const want of ['Copilot has 3 questions for you', 'Three things about the notes tool.', 'You can change it later.']) {
        assert(text.includes(want), `the card does not show "${want}": ${text.slice(0, 300)}`);
      }
      assert(!/Claude/.test(await (await transcript(ctx)).$eval(ASK_CARD, (el) => el.outerHTML)), 'the card names Claude');
      const on = await (await transcript(ctx)).$eval(`${ASK_CARD} .ask-q[data-q="0"] input:checked`, (i) => i.value);
      assert(on === '1', `the default is not picked: ${on}`);
      await pickOption(ctx, 0, 0);
      // Another mode picked while it waits answers nothing and keeps the pick.
      await pickChatOption(await transcript(ctx), 'mode', 'all');
      await pickChatOption(await transcript(ctx), 'mode', 'read');
      await click(ctx, `${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
      await askShows(ctx, 'the second question', { questions: [FEATURES_Q], pos: 'Question 2 of 3' });
      await pickOption(ctx, 1, 0);
      await (await transcript(ctx)).fill(`${ASK_CARD} .ask-q[data-q="1"] input[data-ask-text]`, 'Export');
      await (await transcript(ctx)).press(`${ASK_CARD} .ask-q[data-q="1"] input[data-ask-text]`, 'Enter');
      await askShows(ctx, 'the last question, with the keyboard in its box', { questions: [NAME_Q], focus: '2:', missing: 'Still to answer or skip: this question.', buttons: ['Send answers (off)', 'Skip'] });
      const name = `${ASK_CARD} .ask-q[data-q="2"] input[data-ask-text]`;
      await (await transcript(ctx)).fill(name, 'Plum');
      await askShows(ctx, 'Send answers to be on', { missing: undefined, buttons: ['Send answers', 'Skip'] });
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'question-answered'), 'something answered before Send answers');
      await (await transcript(ctx)).press(name, 'Enter');
      const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 5_000);
      assert(answer.action === 'accept' && JSON.stringify(answer.content) === JSON.stringify({ storage: 'json', features: ['tags', 'Export'], name: 'Plum' }) && answer.by === 'human_response', `the stand-in got ${JSON.stringify(answer)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitFor('the logged card with the answers, and no live one', async () => {
        const seen = (await readingOrder(ctx)).filter((l) => / card /.test(l));
        return seen.length === 1 && seen[0] === `logged card answered: ${STORE_Q} = JSON file | Tags, Export | Plum`;
      }, 15_000);
    },
  },
  {
    // SA-746: a question skipped by itself is left out of what is sent; Skip all cancels the form.
    name: 'copilot-question-skip',
    source: COPILOT,
    prompt: 'E2E skip Copilot questions',
    async run(ctx) {
      const skip = `${ASK_CARD} [data-ask-skip]`;
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Ask me first, quick reply.');
      await askShows(ctx, 'the first question', { questions: [STORE_Q] });
      await click(ctx, `${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
      await click(ctx, skip);
      // A text box skipped, then answered after all.
      await (await transcript(ctx)).fill(`${ASK_CARD} .ask-q[data-q="2"] input[data-ask-text]`, 'Plum');
      await click(ctx, skip);
      await askShows(ctx, 'the last question, skipped', { questions: [NAME_Q], skipped: true, missing: undefined, buttons: ['Send answers', 'Skip (off)'] });
      const box = `${ASK_CARD} .ask-q[data-q="2"] input[data-ask-text]`;
      assert((await (await transcript(ctx)).$eval(box, (i) => i.value)) === '', 'the skipped box still has its text');
      await (await transcript(ctx)).fill(box, 'Pear');
      await askShows(ctx, 'the last question, no longer skipped', { skipped: false, buttons: ['Send answers', 'Skip'] });
      await click(ctx, `${ASK_CARD} [data-ask="submit"]`);
      const first = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 5_000);
      assert(JSON.stringify(first.content) === JSON.stringify({ storage: 'sqlite', name: 'Pear' }), `the stand-in got ${JSON.stringify(first)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);

      await send(await transcript(ctx), 'Ask me again, quick reply.');
      await askShows(ctx, 'the first question of the second form', { questions: [STORE_Q] });
      for (let i = 0; i < 3; i++) await click(ctx, skip);
      await askShows(ctx, 'the button to say Skip all', { buttons: ['Skip all', 'Skip (off)'] });
      const title = await (await transcript(ctx)).$eval(`${ASK_CARD} [data-ask="submit"]`, (b) => b.title || b.dataset.tip || '');
      assert(/Copilot is told you cancelled/.test(title), `Skip all says: ${title}`);
      await click(ctx, `${ASK_CARD} [data-ask="submit"]`);
      const answered = () => events(ctx.s, ctx.id).filter((e) => e.event === 'question-answered');
      await waitFor('the second form to be answered', () => answered().length === 2, 5_000);
      assert(answered()[1].action === 'cancel', `the stand-in got ${JSON.stringify(answered()[1])}`);
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      await waitFor('the logged cards', async () => {
        const page = await (await transcript(ctx)).$$eval('.conversation .logged-ask', (l) => l.map((c) => c.textContent));
        return page.length === 2 && /Skipped/.test(page[0]) && /Not answered/.test(page[1]) && /Copilot was told: User cancelled the request\./.test(page[1]);
      }, 15_000);
    },
  },
  {
    // SA-746: Stop while a question waits sends no answer, as the abort closes it, and the chat goes on after that.
    name: 'copilot-question-stop',
    source: COPILOT,
    prompt: 'E2E stop while Copilot asks',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Ask me first.');
      await askShows(ctx, 'the question', { questions: [STORE_Q] });
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'aborted', undefined, 10_000);
      await waitFor('the chat bar to say the turn stopped', async () => /Last turn stopped/.test(await chatState(ctx)), 10_000);
      assert(!(await (await transcript(ctx)).$(ASK_CARD)), 'the card still waits after Stop');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'question-answered'), 'Stop sent an answer');
      await waitFor('the logged card to say there is no answer', async () => {
        const page = await (await transcript(ctx)).$$eval('.conversation .logged-ask', (l) => l.map((c) => c.textContent));
        return page.length === 1 && /No answer recorded/.test(page[0]);
      }, 10_000);
      await send(await transcript(ctx), 'Go on, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitFor('the next reply in the logged conversation', () => logged(ctx, LAST_LINE), 15_000);
    },
  },
  {
    // SA-746: End chat while a question waits tells Copilot that nobody is there, so the reply is finished without it.
    name: 'copilot-question-end-chat',
    source: COPILOT,
    prompt: 'E2E end the chat while Copilot asks',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Ask me first, quick reply.');
      await askShows(ctx, 'the question', { questions: [STORE_Q] });
      await click(ctx, '#chat-end');
      const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 10_000);
      assert(answer.action === 'decline', `the stand-in got ${JSON.stringify(answer)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 15_000);
      await waitFor('the logged card to say it was not answered', async () => {
        const page = await (await transcript(ctx)).$$eval('.conversation .logged-ask', (l) => l.map((c) => c.textContent));
        return page.length === 1 && /Not answered/.test(page[0]);
      }, 15_000);
      assert(!(await (await transcript(ctx)).$('#chat-live .chat-ask')), 'a card is left below');
    },
  },
  {
    name: 'copilot-resume-while-replying',
    source: COPILOT,
    prompt: 'E2E Copilot resume while replying',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Tell me twelve lines.');
      await midReply(ctx);
      const { pid } = starts(ctx)[0];
      await sidebarMenu(ctx, 'Resume Session');
      const box = await modal(ctx, 'Copilot is still replying');
      const text = (await box.textContent()) || '';
      assert(/two GitHub Copilot CLI processes/.test(text), `the modal says: ${text}`);
      await box.locator('.monaco-button', { hasText: 'Stop It Now' }).click();
      await waitFor("the turn's process to be gone", () => pidGone(pid), 10_000);
      const term = await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-end'), 'Stop It Now let the turn finish');
      assert(String(term.args).includes(ctx.id), `the terminal resumed ${term.args}`);
    },
  },
  {
    name: 'copilot-terminal-guard',
    source: COPILOT,
    prompt: 'E2E Copilot open in a terminal',
    async run(ctx) {
      const text = 'Not while the terminal has it.';
      await sidebarMenu(ctx, 'Resume Session');
      await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, text);
      await waitFor('the warning that the session is open in a terminal', async () => /open in a terminal.*GitHub Copilot CLI/s.test(await toastText(ctx)), 10_000);
      await new Promise((r) => setTimeout(r, 2_500));
      assert(!starts(ctx).length, 'a chat turn started anyway');
      await waitFor('the message to stay in the box', async () => (await composerText(ctx)) === text, 5_000);
      await ctx.page.keyboard.press('Escape');
    },
  },
  {
    // SA-335: Continue in terminal from a Copilot CLI tab between turns: no question, Copilot CLI starts as the
    // terminal's own process with no model, and Back to chat here sends /exit and brings the session back.
    name: 'copilot-continue-in-terminal',
    source: COPILOT,
    prompt: 'E2E Copilot continue in terminal between turns',
    async run(ctx) {
      await withTerminalStayingUp(ctx, async () => {
        const kept = 'Typed before going to the terminal.';
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Hello before the terminal.');
        await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
        await waitFor('the turn to be over in the tab', async () => LAST_TURN.test(await chatState(ctx)), 10_000);
        await (await transcript(ctx)).fill('#composer-input', kept);
        const resumed = await copilotToTerminal(ctx);
        assert(!resumed.argv.includes('--model'), `a model was passed: ${JSON.stringify(resumed.argv)}`);
        // SA-395: the tab's runtime was shut down first, so only the terminal has the session.
        const runtime = starts(ctx)[0].pid;
        await waitEvent(ctx.s, ctx.id, 'exit', (e) => e.pid === runtime, 10_000);
        await waitFor('the runtime to be gone', () => pidGone(runtime), 10_000);
        assert(!(await ctx.page.locator('.monaco-dialog-box').count()), 'a modal asked between turns');
        assert((await composerText(ctx)) === kept, `the box holds "${await composerText(ctx)}"`);
        assert((await copilotTerminalTab(ctx).count()) === 1, 'no terminal tab named for GitHub Copilot CLI');
        // While out, Enter keeps the text in the box and starts no turn.
        const started = starts(ctx).length;
        await (await transcript(ctx)).press('#composer-input', 'Enter');
        await new Promise((r) => setTimeout(r, 1_000));
        assert((await composerText(ctx)) === kept, `the box holds "${await composerText(ctx)}" after Enter while out`);
        assert(starts(ctx).length === started, 'a Copilot turn started while the session was in the terminal');
        // Back: /exit at once, with no question, and Chat here is ready with the text still there.
        await click(ctx, BACK_BUTTON);
        await waitEvent(ctx.s, ctx.id, 'terminal-input', (e) => e.text === '/exit', 10_000);
        await waitEvent(ctx.s, ctx.id, 'terminal-exit', undefined, 10_000);
        assert(!(await ctx.page.locator('.monaco-dialog-box').count()), 'Back to chat here asked a question');
        await backInChat(ctx);
        assert((await composerText(ctx)) === kept, `the box holds "${await composerText(ctx)}" after coming back`);
        await waitFor('the terminal tab to close once its process exited', async () => (await copilotTerminalTab(ctx).count()) === 0, 5_000);
        // The next message is a Copilot turn on the same session again.
        await (await transcript(ctx)).press('#composer-input', 'Enter');
        await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === kept, 20_000);
        await waitFor('the turn after coming back to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      });
    },
  },
  ...(process.platform === 'win32'
    ? [
        {
          // Continue in terminal when `copilot` is a script: npm's is left out and node started with the file it names. pnpm's,
          // and npm's when terminals have a PATH of their own, get the variable that has cmd.exe look for node on the PATH.
          name: 'terminal-through-a-script',
          source: COPILOT,
          prompt: 'E2E Copilot continue in terminal through a script',
          async run(ctx) {
            const own = ['node.exe', 'node.com'].map((n) => path.join(ctx.s.work, n));
            const hostname = path.join(process.env.SystemRoot, 'System32', 'hostname.exe');
            own.forEach((file) => copyFileSync(hostname, file));
            try {
              const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(k)));
              const print = (program, options) => spawnSync(program, { encoding: 'utf8', windowsHide: true, ...options }).stdout;
              assert(print('node', { cwd: ctx.s.work, shell: true, env }) === print(hostname), "the folder's node is not the one its name starts there");
              const other = path.join(ctx.s.dir, 'other node');
              mkdirSync(other);
              copyFileSync(process.execPath, path.join(other, 'node.exe'));
              await withTerminalStayingUp(ctx, async () => {
                const frame = await openTranscript(ctx);
                await chatHere(frame);
                for (const [kind, variable, nodeDir] of [['npm', null], ['npm 12', null], ['npm 12', '1', other], ['pnpm', '1']]) {
                  await withCopilotScript(ctx, kind, nodeDir, async () => {
                    const since = (events(ctx.s).at(-1)?.i ?? -1) + 1;
                    await copilotToTerminal(ctx);
                    const started = events(ctx.s).filter((e) => e.event === 'script-start' && e.i >= since);
                    assert(started.length === 1 && started[0].variable === variable, `${kind}: ${JSON.stringify(started)}`);
                    assert((path.dirname(started[0].node).toLowerCase() === other.toLowerCase()) === !!nodeDir, `${kind}: ${started[0].node}`);
                    await click(ctx, BACK_BUTTON);
                    await waitFor('the terminal to exit', () => events(ctx.s, ctx.id).some((e) => e.event === 'terminal-exit' && e.i >= since), 10_000);
                    await backInChat(ctx);
                  });
                }
              });
            } finally {
              own.forEach((file) => rmSync(file, { force: true, maxRetries: 10, retryDelay: 100 }));
            }
          },
        },
      ]
    : []),
  {
    // SA-335: during a Copilot reply, Continue in terminal asks to wait or stop; Stop It Now kills the turn first.
    name: 'copilot-continue-in-terminal-while-replying',
    source: COPILOT,
    prompt: 'E2E Copilot continue in terminal while replying',
    async run(ctx) {
      await withTerminalStayingUp(ctx, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        // Held, so the reply is still running when Stop It Now is pressed, however slow the window (SA-470). Stop It
        // Now kills the turn, which ends the hold, so it is never released.
        await send(frame, HELD_REPLY);
        await midReply(ctx);
        const { pid } = starts(ctx)[0];
        const since = (events(ctx.s).at(-1)?.i ?? -1) + 1;
        await openToTerminalItem(ctx);
        const box = await modal(ctx, 'Copilot is still replying');
        const text = (await box.textContent()) || '';
        assert(/two GitHub Copilot CLI processes/.test(text), `the modal says: ${text}`);
        await box.locator('.monaco-button', { hasText: 'Stop It Now' }).click();
        await waitFor("the turn's process to be gone", () => pidGone(pid), 10_000);
        await waitFor('the terminal to start Copilot CLI', () => events(ctx.s, ctx.id).find((e) => e.event === 'terminal-up' && e.i >= since), 20_000);
        const resumed = events(ctx.s, ctx.id).find((e) => e.event === 'terminal-resume' && e.i >= since);
        assert(resumed.argv.slice(-2).join(' ') === `--resume ${ctx.id}`, `the terminal ran ${JSON.stringify(resumed.argv)}`);
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-end'), 'Stop It Now let the turn finish');
        await waitFor('the notice that the session is in a terminal', async () => OUT_NOTICE.test(await tabNoticeText(ctx)), 10_000);
        await click(ctx, BACK_BUTTON);
        await waitEvent(ctx.s, ctx.id, 'terminal-exit', undefined, 10_000);
        await backInChat(ctx);
      });
    },
  },
  {
    // SA-407: the tab's runtime holds the session (inuse.<pid>.lock) between turns. Rename Session from the sidebar is
    // refused, naming the tab, while Copilot replies; once the turn is over it ends the chat, renames, and the tab's
    // next message starts a new runtime on the renamed session.
    name: 'copilot-rename-with-idle-chat',
    source: COPILOT,
    prompt: 'E2E Copilot rename while its chat tab is open',
    async run(ctx) {
      const dir = path.join(ctx.s.copilot, 'session-state', ctx.id);
      const yaml = path.join(dir, 'workspace.yaml');
      const locks = () => readdirSync(dir).filter((n) => /^inuse\.\d+\.lock$/.test(n));
      const NAME = 'Renamed while its tab was open';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Held until the refusal has been seen, so the reply is still running when Rename Session is picked (SA-470).
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      await sidebarMenu(ctx, 'Rename Session…');
      await waitFor('the warning that Copilot is replying in the tab', async () => /replying in the Chat here tab/.test(await toastText(ctx)), 10_000);
      const box = ctx.page.locator('.quick-input-widget');
      assert(!(await box.isVisible()), 'the Rename Session box opened mid-reply');
      await releaseReply(ctx, ctx.s.copilot);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitFor('the turn to be over in the tab', async () => LAST_TURN.test(await chatState(ctx)), 10_000);
      const runtime = starts(ctx)[0].pid;
      assert(locks().includes(`inuse.${runtime}.lock`), `the runtime holds no lock between turns: ${locks().join(', ')}`);
      await sidebarMenu(ctx, 'Rename Session…');
      await waitFor('the Rename Session box', async () => (await box.isVisible()) && ((await box.locator('.quick-input-title').first().innerText()) || '').includes('Rename Session'), 10_000);
      await box.locator('.quick-input-box input').fill(NAME);
      await box.locator('.quick-input-box input').press('Enter');
      await waitEvent(ctx.s, ctx.id, 'exit', (e) => e.pid === runtime, 10_000);
      await waitFor('the new name in workspace.yaml', () => /^name: "Renamed while its tab was open"$/m.test(readFileSync(yaml, 'utf8')) && /^user_named: true$/m.test(readFileSync(yaml, 'utf8')), 10_000);
      assert(!/has this session open/.test(await toastText(ctx)), `the rename was refused: ${await toastText(ctx)}`);
      assert(!(await ctx.page.locator('.monaco-dialog-box').count()), 'a modal asked before renaming');
      // The tab carries on: its next message starts a new runtime on the same session.
      await send(await transcript(ctx), 'And twelve more.');
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      const [, again] = starts(ctx);
      assert(again && again.pid !== runtime && again.args[0] === `--resume=${ctx.id}`, `the next turn ran in ${JSON.stringify(again && { pid: again.pid, args: again.args })}`);
    },
  },
  {
    name: 'copilot-shell-id-refused',
    source: COPILOT,
    prompt: 'E2E Copilot shell id (unused: the scenario works on the seeded session)',
    // The failure dump keeps this session's events too, since the scenario works on it and not on its own prompt's. The
    // second id is the part before the `&`: a shell that ran the command line cuts the id there, and that is what the
    // terminal stub records.
    dumpIds: [SHELL_ID, SHELL_ID.split('&')[0]],
    async run(ctx) {
      // The seeded session whose folder name, and so its id, has a `&`.
      const bad = { ...ctx, id: SHELL_ID, title: SHELL_PROMPT };
      const refused = /id, "e2e00000-shell&echo-e2e-injected", has characters a shell could run as a command/;
      const nothingRan = async (what) => {
        await new Promise((r) => setTimeout(r, 2_000));
        const ran = events(ctx.s).filter((e) => !isExtensionTrace(e) && String(e.session ?? e.args ?? '').includes(SHELL_ID.split('&')[0]));
        assert(!ran.length, `${what} started something: ${JSON.stringify(ran)}`);
      };
      const refusedToast = async (what) => {
        await waitFor(`${what}: the refusal`, async () => refused.test(await toastText(ctx)), 10_000);
        await nothingRan(what);
        await ctx.page.keyboard.press('Escape');
        await waitFor(`${what}: the refusal to be dismissed`, async () => !refused.test(await toastText(ctx)), 5_000);
      };
      await sidebarMenu(bad, 'Resume Session');
      await refusedToast('Resume Session from the sidebar');
      await sidebarMenu(bad, 'Copy Resume Command');
      await refusedToast('Copy Resume Command');
      const frame = await openTranscript(bad);
      await click(bad, '[data-cmd="resume"]');
      await refusedToast("The transcript's Resume");
      // The message box, sent to this session in a Copilot CLI terminal.
      const text = 'Do not put my id on a command line.';
      await frame.click('#composer-more');
      await frame.click('#composer-menu [data-target="copilot-cli"]');
      await frame.click('#composer-more');
      await send(frame, text);
      await refusedToast('Send to this session in GitHub Copilot CLI');
      await waitFor('the message to stay in the box', async () => (await composerText(bad)) === text, 5_000);
      // Chat here: the refusal shows in the tab and the message goes back to the box.
      await chatHere(await transcript(bad));
      await send(await transcript(bad), text);
      await waitFor('Chat here: the refusal in the tab', async () => refused.test(await liveText(bad)), 10_000);
      await nothingRan('Chat here');
      await waitFor('the message to come back to the box', async () => (await composerText(bad)) === text, 5_000);
    },
  },
  {
    // SA-334: the model chip in a Copilot CLI tab. The session was last set to e2e-model-one (seed, below); the list is
    // the stand-in's `help config`; a pick goes as --model from the next message, and Default passes none.
    name: 'copilot-model-pick',
    source: COPILOT,
    prompt: COPILOT_MODEL_PROMPT,
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await waitFor('the model chip to start on the last model', async () => (await chatPicker(await transcript(ctx), 'model')).value === 'e2e-model-one', 10_000);
      const entries = await waitFor(
        'the list from help config',
        async () => {
          const e = await chatPickerEntries(await transcript(ctx), 'model');
          return e.some((x) => x.value === 'e2e-model-two') ? e : false;
        },
        15_000,
      );
      assert(
        JSON.stringify(entries.map((e) => e.value)) === JSON.stringify(['', 'auto', 'e2e-model-one', 'e2e-model-two', 'e2e-refused', ':other']),
        `the list: ${JSON.stringify(entries)}`,
      );
      const one = entries.find((e) => e.value === 'e2e-model-one');
      assert(one.selected && /\(last used\)/.test(one.text) && one.detail === 'e2e-model-one', `the last model's entry: ${JSON.stringify(one)}`);
      assert(entries.every((e) => !e.disabled), `an entry cannot be picked: ${JSON.stringify(entries)}`);
      assert(events(ctx.s).some((e) => e.event === 'help'), 'help config was not read');
      // Nothing picked: the last model goes. SA-395: the resumed session is on it already, so the runtime is not told again.
      await send(await transcript(ctx), 'Tell me twelve lines, quick reply.');
      const first = await waitEvent(ctx.s, ctx.id, 'start');
      assert(first.model === 'e2e-model-one' && !first.args.some((a) => a.startsWith('--model')), `started with ${JSON.stringify(first)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      // Another model, with the chat in the tab: the next message runs on it.
      await pickChatOption(await transcript(ctx), 'model', 'e2e-model-two');
      await waitFor('the chip to show the pick', async () => (await chatPicker(await transcript(ctx), 'model')).value === 'e2e-model-two', 5_000);
      await send(await transcript(ctx), 'And twelve more, quick reply.');
      await waitFor('a second turn', () => starts(ctx).length === 2, 10_000);
      assert(starts(ctx)[1].args.at(-1) === '--model=e2e-model-two', `started with ${JSON.stringify(starts(ctx)[1].args)}`);
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      // Default: no --model at all.
      await pickChatOption(await transcript(ctx), 'model', '');
      await waitFor('the chip to show Default', async () => (await chatPicker(await transcript(ctx), 'model')).name === 'Model: Default', 5_000);
      await send(await transcript(ctx), 'And twelve again, quick reply.');
      await waitFor('a third turn', () => starts(ctx).length === 3, 10_000);
      assert(!starts(ctx)[2].args.some((a) => a.startsWith('--model')), `Default started with ${JSON.stringify(starts(ctx)[2].args)}`);
      await waitFor('the third turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 3, 30_000);
    },
  },
  {
    // SA-334: a model the account does not have. The turn fails before taking the message; the tab shows the error and
    // the message goes back to the box. Copilot CLI keeps the refused model as the session's (SA-357), so the chip goes
    // back to the model the session was on before (the stand-in's default, auto), not Default, and sending again passes
    // it and works.
    name: 'copilot-model-refused',
    source: COPILOT,
    prompt: 'E2E Copilot a refused model',
    async run(ctx) {
      const text = 'Try the refused model, quick reply.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await waitFor(
        'the list from help config',
        async () => (await chatPickerEntries(await transcript(ctx), 'model')).some((x) => x.value === 'e2e-refused'),
        15_000,
      );
      await pickChatOption(await transcript(ctx), 'model', 'e2e-refused');
      await send(await transcript(ctx), text);
      await waitEvent(ctx.s, ctx.id, 'model-refused', undefined, 10_000);
      // A log read can move the CLI's error line from the pending part into the logged conversation, so look at the whole tab.
      const tabText = async () => (await transcript(ctx)).$eval('body', (el) => el.textContent || '');
      await waitFor('the error in the tab', async () => /Copilot CLI refused the model e2e-refused on this account/.test(await tabText()), 10_000);
      await waitFor('the CLI error in the tab', async () => /is not available/.test(await tabText()), 5_000);
      await waitFor('the message back in the box', async () => (await composerText(ctx)) === text, 5_000);
      await waitFor('the chip back on Auto', async () => (await chatPicker(await transcript(ctx), 'model')).name === 'Model: Auto', 5_000);
      assert(/refused e2e-refused/.test((await chatPicker(await transcript(ctx), 'model')).title), 'the tooltip does not say what was refused');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'the refused turn took the message');
      // SA-371: the open list's note, and the list's entries, as the list shows them; Escape closes it again.
      const AUTO_ONLY = /Copilot CLI refused other models on this session and only Auto has worked, so your account may allow only Auto\./;
      const modelList = async () => {
        const frame = await transcript(ctx);
        await openChatPicker(frame, 'model');
        const got = await frame.$eval('#chat-pick-menu', (m) => ({
          hint: m.querySelector('.menu-hint')?.textContent || '',
          // A screen reader reads the note as the list's description (aria-describedby), and skips its icon.
          describedBy: (m.getAttribute('aria-describedby') && document.getElementById(m.getAttribute('aria-describedby'))?.textContent) || '',
          iconHidden: m.querySelector('.menu-hint .codicon')?.getAttribute('aria-hidden') === 'true',
          entries: [...m.querySelectorAll('button[data-pick]')].map((b) => b.dataset.value),
          focused: document.activeElement?.dataset?.value,
        }));
        await frame.page().keyboard.press('Escape');
        await waitFor("the model picker's list to close", () => frame.$eval('#chat-pick-menu', (m) => m.hidden), 5_000);
        return got;
      };
      // Refused, but Auto has not gone through yet: no note.
      const before = await modelList();
      assert(!before.hint, `a note before Auto went through: ${JSON.stringify(before)}`);
      // The session is still usable: Send again runs, passing the model it was on before.
      await (await transcript(ctx)).press('#composer-input', 'Enter');
      await waitFor('a second turn', () => starts(ctx).length === 2, 10_000);
      assert(starts(ctx)[1].args.includes('--model=auto'), `started with ${JSON.stringify(starts(ctx)[1].args)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      assert(copilotUsers(ctx).at(-1) === text, `the log has ${JSON.stringify(copilotUsers(ctx).at(-1))}`);
      // SA-371: a model refused and only Auto worked since. The list says the account may allow only Auto, keeps every
      // entry, and the focus goes to an entry, not the note; the chip's tooltip says it too.
      await waitFor('the tooltip to say only Auto may work', async () => AUTO_ONLY.test((await chatPicker(await transcript(ctx), 'model')).title), 10_000);
      const only = await modelList();
      assert(AUTO_ONLY.test(only.hint) && only.describedBy === only.hint && only.iconHidden, `the note: ${JSON.stringify(only)}`);
      assert(JSON.stringify(only.entries) === JSON.stringify(before.entries), `the list changed: ${JSON.stringify(before.entries)} to ${JSON.stringify(only.entries)}`);
      assert(only.focused === 'auto', `the focus is on ${JSON.stringify(only.focused)}`);
      // Another model goes through: the account allows more than Auto, and the note goes.
      await pickChatOption(await transcript(ctx), 'model', 'e2e-model-one');
      await send(await transcript(ctx), 'And on another model, quick reply.');
      await waitFor('a third turn', () => starts(ctx).length === 3, 10_000);
      assert(starts(ctx)[2].args.includes('--model=e2e-model-one'), `started with ${JSON.stringify(starts(ctx)[2].args)}`);
      await waitFor('the third turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end' && e.how === 'completed').length === 2, 30_000);
      await waitFor('the tooltip to drop the note', async () => !AUTO_ONLY.test((await chatPicker(await transcript(ctx), 'model')).title), 10_000);
      const after = await modelList();
      assert(!after.hint && !after.describedBy, `the note is still there: ${JSON.stringify(after)}`);
    },
  },
  {
    // SA-355: Other model… at the end of a Copilot CLI tab's model list asks for an id in an input box. One that could
    // not go on a command line is refused in the box; one the list lacks is taken, goes as --model, and stays offered in
    // the tab. A typed id Copilot CLI refuses goes the way of a listed one, and leaves the list.
    name: 'copilot-model-typed',
    source: COPILOT,
    prompt: 'E2E Copilot a typed model',
    async run(ctx) {
      const BOX = 'Model for this Copilot CLI tab';
      const box = ctx.page.locator('.quick-input-widget');
      const input = box.locator('.quick-input-box input');
      const boxOpen = () =>
        waitFor(
          'the Other model… box',
          async () => (await box.isVisible()) && ((await box.locator('.quick-input-title').first().innerText()) || '').includes(BOX) && !(await box.locator('.quick-input-list').isVisible()),
          10_000,
          150,
        );
      const boxClosed = () => waitFor('the box to close', async () => !(await box.isVisible()), 5_000);
      const chipOn = (value) => waitFor(`the chip on ${value || 'Default'}`, async () => (await chatPicker(await transcript(ctx), 'model')).value === value, 5_000);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const entries = await waitFor(
        'the list from help config',
        async () => {
          const e = await chatPickerEntries(await transcript(ctx), 'model');
          return e.some((x) => x.value === 'e2e-model-two') ? e : false;
        },
        15_000,
      );
      const other = entries.at(-1);
      assert(other.value === ':other' && /^Other model…/.test(other.text) && !other.selected, `the last entry: ${JSON.stringify(other)}`);

      // Escape: nothing changes.
      await pickChatOption(await transcript(ctx), 'model', ':other');
      await boxOpen();
      assert((await input.inputValue()) === '', `the box opened with ${JSON.stringify(await input.inputValue())}`);
      await ctx.page.keyboard.press('Escape');
      await boxClosed();
      await chipOn('');

      // An id with a character a shell could act on is refused in the box; Enter does not take it.
      await pickChatOption(await transcript(ctx), 'model', ':other');
      await boxOpen();
      await input.fill('x&calc');
      await waitFor('the box to say why', async () => /letters, digits/.test((await box.locator('.quick-input-message').first().innerText().catch(() => '')) || ''), 5_000);
      await ctx.page.keyboard.press('Enter');
      await new Promise((r) => setTimeout(r, 500));
      assert(await box.isVisible(), 'Enter took an id the box refused');

      // An id the list lacks: taken, shown on the chip, and passed with the next message.
      await input.fill('e2e-typed-model');
      await ctx.page.keyboard.press('Enter');
      await boxClosed();
      await chipOn('e2e-typed-model');
      await send(await transcript(ctx), 'Tell me twelve lines, quick reply.');
      const first = await waitEvent(ctx.s, ctx.id, 'start');
      assert(first.args.at(-1) === '--model=e2e-typed-model', `started with ${JSON.stringify(first.args)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);

      // Another typed id, which the account does not have: the box opens on the pick; the turn is refused, the message
      // comes back, and the chip goes back to the typed id that went through, which stays in the list.
      const text = 'Try the typed refused model.';
      await pickChatOption(await transcript(ctx), 'model', ':other');
      await boxOpen();
      assert((await input.inputValue()) === 'e2e-typed-model', `the box opened with ${JSON.stringify(await input.inputValue())}`);
      await input.fill('e2e-typed-refused');
      await ctx.page.keyboard.press('Enter');
      await boxClosed();
      await chipOn('e2e-typed-refused');
      await send(await transcript(ctx), text);
      await waitEvent(ctx.s, ctx.id, 'model-refused', (e) => e.model === 'e2e-typed-refused', 10_000);
      await waitFor('the error in the tab', async () => /Copilot CLI refused the model e2e-typed-refused on this account/.test(await liveText(ctx)), 10_000);
      await waitFor('the message back in the box', async () => (await composerText(ctx)) === text, 5_000);
      await chipOn('e2e-typed-model');
      const after = (await chatPickerEntries(await transcript(ctx), 'model')).map((e) => e.value);
      assert(after.includes('e2e-typed-model') && !after.includes('e2e-typed-refused') && after.at(-1) === ':other', `the list after: ${JSON.stringify(after)}`);
    },
  },
  {
    // SA-338: the effort chip in a Copilot CLI tab. It starts on Default and lists Copilot CLI's seven levels; a pick
    // goes as --reasoning-effort from the next message, and Default passes none. With the model on Auto the chip is
    // greyed out (its tooltip says why, and it opens no list) and no level is passed.
    name: 'copilot-effort-pick',
    source: COPILOT,
    prompt: 'E2E Copilot pick the effort',
    async run(ctx) {
      const effortOf = (args) => args.filter((a) => a.startsWith('--reasoning-effort'));
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await waitFor('the effort chip', async () => (await chatPicker(await transcript(ctx), 'effort')).name === 'Effort: Default', 10_000);
      const entries = await chatPickerEntries(await transcript(ctx), 'effort');
      assert(
        JSON.stringify(entries.map((e) => e.value)) === JSON.stringify(['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
        `the list: ${JSON.stringify(entries)}`,
      );
      assert(entries[0].selected && entries.every((e) => !e.disabled), `the entries: ${JSON.stringify(entries)}`);
      // The stand-in's own default model is Auto, which takes no level: an explicit model first.
      await pickChatOption(await transcript(ctx), 'model', 'e2e-model-one');
      await pickChatOption(await transcript(ctx), 'effort', 'high');
      await waitFor('the chip to show High', async () => (await chatPicker(await transcript(ctx), 'effort')).name === 'Effort: High', 5_000);
      await send(await transcript(ctx), 'Tell me twelve lines, quick reply.');
      const first = await waitEvent(ctx.s, ctx.id, 'start');
      assert(JSON.stringify(effortOf(first.args)) === '["--reasoning-effort=high"]', `started with ${JSON.stringify(first.args)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      // Default: no --reasoning-effort at all.
      await pickChatOption(await transcript(ctx), 'effort', '');
      await waitFor('the chip to show Default', async () => (await chatPicker(await transcript(ctx), 'effort')).name === 'Effort: Default', 5_000);
      await send(await transcript(ctx), 'And twelve more, quick reply.');
      await waitFor('a second turn', () => starts(ctx).length === 2, 10_000);
      assert(effortOf(starts(ctx)[1].args).length === 0, `Default started with ${JSON.stringify(starts(ctx)[1].args)}`);
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
      // A level, then Auto: the chip greys out, keeps the level, opens no list, and the turn passes no level.
      await pickChatOption(await transcript(ctx), 'effort', 'low');
      await pickChatOption(await transcript(ctx), 'model', 'auto');
      const chip = '#chat-effort';
      await waitFor('the chip to grey out', async () => (await (await transcript(ctx)).$eval(chip, (b) => b.getAttribute('aria-disabled'))) === 'true', 5_000);
      const off = await chatPicker(await transcript(ctx), 'effort');
      assert(off.value === 'low' && /Auto picks its own effort level/.test(off.title), `the greyed-out chip: ${JSON.stringify(off)}`);
      // Forced: Playwright counts an aria-disabled button as not enabled and would wait for it.
      await (await transcript(ctx)).click(chip, { force: true });
      assert(await (await transcript(ctx)).$eval('#chat-pick-menu', (m) => m.hidden), 'a greyed-out chip opened its list');
      await send(await transcript(ctx), 'And twelve on Auto, quick reply.');
      await waitFor('a third turn', () => starts(ctx).length === 3, 10_000);
      const third = starts(ctx)[2].args;
      assert(third.includes('--model=auto') && effortOf(third).length === 0, `Auto started with ${JSON.stringify(third)}`);
      await waitFor('the third turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 3, 30_000);
      // A typed AUTO (Other model…) is Auto too, in any case or spacing (SA-394): the chip greys out and no level goes.
      await pickChatOption(await transcript(ctx), 'model', 'e2e-model-one');
      await waitFor('the chip to wake up', async () => (await (await transcript(ctx)).$eval(chip, (b) => b.getAttribute('aria-disabled'))) === 'false', 5_000);
      await pickChatOption(await transcript(ctx), 'model', ':other');
      const box = ctx.page.locator('.quick-input-widget');
      const input = box.locator('.quick-input-box input');
      await waitFor('the Other model… box', async () => await box.isVisible(), 10_000, 150);
      await input.fill(' AUTO ');
      await ctx.page.keyboard.press('Enter');
      await waitFor('the box to close', async () => !(await box.isVisible()), 5_000);
      await waitFor('the chip to grey out for AUTO', async () => (await (await transcript(ctx)).$eval(chip, (b) => b.getAttribute('aria-disabled'))) === 'true', 5_000);
      const typed = await chatPicker(await transcript(ctx), 'effort');
      assert(/Auto picks its own effort level/.test(typed.title), `the chip for a typed AUTO: ${JSON.stringify(typed)}`);
      await send(await transcript(ctx), 'And twelve on typed AUTO, quick reply.');
      await waitFor('a fourth turn', () => starts(ctx).length === 4, 10_000);
      assert(effortOf(starts(ctx)[3].args).length === 0, `typed AUTO started with ${JSON.stringify(starts(ctx)[3].args)}`);
      await waitFor('the fourth turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 4, 30_000);
    },
  },
  {
    // SA-338: a level Copilot CLI refuses. With no model picked, the stand-in runs on its own default, Auto, and refuses
    // any level as Copilot CLI 1.0.123 does (plain text on stderr, exit 1, the message not taken). The tab says so, the
    // message goes back to the box, the chip goes back to Default, and sending again passes no level and works. Only a
    // process per message refuses it: the runtime (SA-395) takes Auto and drops the level, so this runs in the fallback.
    name: 'copilot-effort-refused',
    source: COPILOT,
    prompt: 'E2E Copilot a refused effort',
    run: (ctx) => withRuntimeProtocol(ctx, 5, () => effortRefused(ctx)),
  },
  {
    // SA-395: the same pick on the runtime. It would take Auto and drop the level without a word, so the chat sends no
    // level: the tab says so, the chip goes back to Default, and the message runs.
    name: 'copilot-effort-on-auto',
    source: COPILOT,
    prompt: 'E2E Copilot effort on Auto in the runtime',
    async run(ctx) {
      const text = 'Tell me twelve lines.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await pickChatOption(await transcript(ctx), 'effort', 'medium');
      await waitFor('the chip to show Medium', async () => (await chatPicker(await transcript(ctx), 'effort')).name === 'Effort: Medium', 5_000);
      await send(await transcript(ctx), text);
      const first = await waitEvent(ctx.s, ctx.id, 'start', undefined, 15_000);
      assert(first.runtime && !first.args.some((a) => a.startsWith('--reasoning-effort') || a.startsWith('--model')), `started with ${JSON.stringify(first)}`);
      await waitFor('the note in the tab', async () => /runs on Auto, which takes no reasoning effort level, so the message runs without medium/.test(await liveText(ctx)), 10_000);
      await waitFor('the chip back on Default', async () => (await chatPicker(await transcript(ctx), 'effort')).name === 'Effort: Default', 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      assert(copilotUsers(ctx).at(-1) === text, `the log has ${JSON.stringify(copilotUsers(ctx).at(-1))}`);
    },
  },
  {
    // SA-395: a Copilot CLI whose runtime speaks a protocol version Chat here has not been tested with. The tab says so
    // once, the runtime goes, and every message runs in a process of its own, as before the runtime, resuming the session.
    name: 'copilot-runtime-fallback',
    source: COPILOT,
    prompt: 'E2E Copilot runtime protocol not tested',
    async run(ctx) {
      await withRuntimeProtocol(ctx, 5, async () => {
        const since = eventMark(ctx);
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Tell me twelve lines.');
        const rt = await waitFor('the runtime to start', () => events(ctx.s).find((e) => e.i >= since && e.event === 'runtime-start'), 15_000);
        assert(rt.protocolVersion === 5 && rt.args.includes('--headless'), `the runtime: ${JSON.stringify(rt)}`);
        const first = await waitEvent(ctx.s, ctx.id, 'start', undefined, 15_000);
        assert(!first.runtime && first.pid !== rt.pid, `the first turn ran in ${JSON.stringify(first)}`);
        assert(JSON.stringify(first.args) === JSON.stringify([`--resume=${ctx.id}`, '--output-format', 'json', '--stream', 'on']), `started with ${JSON.stringify(first.args)}`);
        const FALLBACK = /speaks version 5 of its runtime protocol, which Chat here has not been tested with, so each message runs in a Copilot CLI process of its own/;
        await waitFor('the tab to say why', async () => FALLBACK.test(await liveText(ctx)), 10_000);
        // SA-390: a process per message cannot ask, so the tab leaves Ask me for Read only and says so.
        assert(/Ask me is not available, and this chat is in Read only/.test(await liveText(ctx)), `the tab says: ${await liveText(ctx)}`);
        await waitFor('the chip to show Read only', async () => (await chatPicker(await transcript(ctx), 'mode')).value === 'read', 5_000);
        await waitFor('the runtime to be gone', () => pidGone(rt.pid), 10_000);
        await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
        await waitFor('the chat bar to show the last turn, with no process up', async () => /^Last turn \d/.test(await chatState(ctx)), 10_000);
        // The second message is a process of its own too, and no runtime is tried again.
        await send(await transcript(ctx), 'And twelve more, quick reply.');
        await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 30_000);
        const [a, b] = starts(ctx);
        assert(!b.runtime && b.pid !== a.pid && b.args[0] === `--resume=${ctx.id}`, `the second turn: ${JSON.stringify(b)}`);
        assert(events(ctx.s).filter((e) => e.i >= since && e.event === 'runtime-start').length === 1, 'the runtime was tried again');
      });
    },
  },
  {
    // SA-389: a Copilot CLI tab's to-do panel. Copilot CLI keeps the list in the session's session.db, written through
    // its sql tool, and says only that it changed (session.todos_changed). The panel shows the list, names Copilot,
    // shows Blocked, and follows a change mid-turn before the sql call has completed in the log.
    name: 'copilot-todos-panel',
    source: COPILOT,
    prompt: 'E2E Copilot follows its to-do list',
    async run(ctx) {
      const panel = async () =>
        (await transcript(ctx)).evaluate(() => {
          const el = document.getElementById('chat-todos');
          return el
            ? {
                hidden: el.hidden || getComputedStyle(el).display === 'none',
                label: el.getAttribute('aria-label') || '',
                title: (() => { const h = el.querySelector('.todos-head'); return h?.getAttribute('title') || h?.getAttribute('data-tip') || ''; })(),
                head: el.querySelector('.todos-head')?.textContent || '',
                items: [...el.querySelectorAll('.todos-list li')].map((li) => `${li.className.replace('todo ', '')}: ${li.querySelector('.codicon')?.getAttribute('title') || li.querySelector('.codicon')?.getAttribute('data-tip')}: ${li.textContent}`),
              }
            : null;
        });
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const before = await panel();
      assert(before && before.hidden, `the to-do panel is missing or showed before there was a list: ${JSON.stringify(before)}`);
      assert(before.label === "Copilot's to-do list", `the panel is labelled "${before.label}"`);
      await send(frame, 'Plan the poem with todos.');
      let p;
      await waitFor('the first list in the panel', async () => {
        p = await panel();
        return !p.hidden && /1 of 4 done/.test(p.head);
      }, 20_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(p)}`);
      });
      assert(p.title === "Show or hide Copilot's to-do list", `the head's tooltip reads "${p.title}"`);
      assert(/Draft the lines/.test(p.head), `the head says "${p.head}", not what Copilot is on`);
      const first = ['done: Done: Pick a topic', 'active: In progress: Draft the lines', 'blocked: Blocked: Polish the wording', 'pending: Not started: Read it aloud'];
      assert(JSON.stringify(p.items) === JSON.stringify(first), `the list is ${JSON.stringify(p.items)}`);
      // The second sql call changes the database and holds its completion: the panel follows session.todos_changed.
      await waitEvent(ctx.s, ctx.id, 'todos', (e) => e.step === 2 && e.phase === 'changed', 20_000);
      await waitFor('the second list', async () => /2 of 4 done/.test((p = await panel()).head), 4_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(p)}`);
      });
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'todos' && e.step === 2 && e.phase === 'complete'), 'the panel changed only once the sql call had completed');
      assert(/Polish the wording/.test(p.head), `the head says "${p.head}"`);
      // Not all done: the list stays once the turn is over.
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 40_000);
      await waitFor('the chat bar to show the last turn', async () => LAST_TURN.test(await chatState(ctx)), 15_000);
      p = await panel();
      assert(!p.hidden && /2 of 4 done/.test(p.head), `after the turn the panel is ${JSON.stringify(p)}`);
    },
  },
  // ---------- the agent vault server for Copilot CLI (SA-431) ----------
  {
    // The runtime gets `--additional-mcp-config @<file>` first, the stand-in reports the server connected, and Session
    // details names the bundled server's version and build.
    name: 'vault-server-copilot-chat-here',
    source: COPILOT,
    prompt: 'E2E Copilot chat with the agent vault server',
    run: (ctx) =>
      withAgentVault(ctx, async (dir) => {
        const since = eventMark(ctx);
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Say ok, quick reply.');
        const rt = await waitFor('the runtime to start', () => events(ctx.s).find((e) => e.i >= since && e.event === 'runtime-start'), 15_000);
        assert(rt.args[0] === '--additional-mcp-config' && /^@.*agent-vault-[0-9a-f]{12}\.json$/.test(rt.args[1] ?? ''), `the runtime started with ${JSON.stringify(rt.args)}`);
        assert(JSON.stringify(rt.args.slice(2)) === JSON.stringify(['--headless', '--no-auto-update', '--stdio']), `the runtime started with ${JSON.stringify(rt.args)}`);
        assertVaultEntry(rt.mcpConfig, dir, 'Copilot Chat here');
        assertVaultRules(ctx, rt.instructionsDirs, 'Copilot Chat here');
        await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
        const manifest = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'vendor', 'vault', 'embed-manifest.json'), 'utf8'));
        await openSide(ctx);
        const row = async () => (await transcript(ctx)).$eval('#side-body', (b) => b.querySelector('details[data-section="vault"] .side-row')?.textContent ?? '').catch(() => '');
        await waitFor('the Agent vault row in Session details', async () => (await row()).includes(`Bundled vault server ${manifest.version} (${manifest.sha.slice(0, 7)})`), 20_000);
        const text = await row();
        assert(text.includes(dir), `the row does not name the vault folder: ${text}`);
        // The stand-in reported it connected, which the row does not tag.
        assert(!/pending|failed/.test(text), `the row has a status: ${text}`);
      }),
  },
  {
    // A runtime this chat has not been tested with: each message's own process gets the flag too.
    name: 'vault-server-copilot-per-message',
    source: COPILOT,
    prompt: 'E2E Copilot chat per message with the agent vault server',
    run: (ctx) =>
      withAgentVault(ctx, (dir) =>
        withRuntimeProtocol(ctx, 5, async () => {
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          await send(frame, 'Say ok, quick reply.');
          const first = await waitEvent(ctx.s, ctx.id, 'start', (e) => !e.runtime, 15_000);
          assert(first.args[0] === '--additional-mcp-config' && first.args[1]?.startsWith('@') && first.args[2] === `--resume=${ctx.id}`, `the turn started with ${JSON.stringify(first.args)}`);
          assertVaultEntry(first.mcpConfig, dir, 'Copilot Chat here, a process per message');
          assertVaultRules(ctx, first.instructionsDirs, 'Copilot Chat here, a process per message');
          await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
        }),
      ),
  },
  {
    name: 'vault-server-copilot-off',
    source: COPILOT,
    prompt: 'E2E Copilot chat with the agent vault server off',
    run: (ctx) =>
      withAgentVault(
        ctx,
        async () => {
          const since = eventMark(ctx);
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          await send(frame, 'Say ok, quick reply.');
          const rt = await waitFor('the runtime to start', () => events(ctx.s).find((e) => e.i >= since && e.event === 'runtime-start'), 15_000);
          assert(!rt.args.includes('--additional-mcp-config') && !rt.mcpConfig, `the runtime got the server with the switch off: ${JSON.stringify(rt.args)}`);
          assert(rt.instructionsDirs === undefined, `the runtime was told of the vault's rules with the switch off: ${rt.instructionsDirs}`);
          await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
          // Resume from the sidebar types the plain line, once the tab's chat has ended.
          await sidebarMenu(ctx, 'Resume Session');
          const box = await modal(ctx, 'is being chatted with in its transcript tab');
          await box.locator('.monaco-button', { hasText: 'End Chat and Resume' }).click();
          const term = await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
          assert(JSON.stringify(term.argv) === JSON.stringify(['--resume', ctx.id]), `the terminal ran ${JSON.stringify(term.argv)}`);
          assert(term.instructionsDirs === undefined, `the terminal was told of the vault's rules with the switch off: ${term.instructionsDirs}`);
        },
        { on: false },
      ),
  },
  {
    // Resume from the sidebar types `copilot --additional-mcp-config "@<file>" --resume <id>`: the shell takes the quotes.
    // The user's terminal setting has instructions folders of its own, with a variable VS Code fills in (SA-523).
    name: 'vault-server-copilot-terminal-resume',
    source: COPILOT,
    prompt: 'E2E Copilot resume with the agent vault server',
    run: (ctx) =>
      withOwnInstructions(ctx, (own) => withAgentVault(ctx, async (dir) => {
        await sidebarMenu(ctx, 'Resume Session');
        const term = await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
        assert(term.argv[0] === '--additional-mcp-config' && /^@.*agent-vault-[0-9a-f]{12}\.json$/.test(term.argv[1] ?? ''), `the terminal ran ${JSON.stringify(term.argv)}`);
        assert(JSON.stringify(term.argv.slice(2)) === JSON.stringify(['--resume', ctx.id]), `the terminal ran ${JSON.stringify(term.argv)}`);
        assertVaultEntry(term.mcpConfig, dir, 'Copilot Resume');
        assertVaultRules(ctx, term.instructionsDirs, 'Copilot Resume', own);
      })),
  },
  {
    // Continue in terminal (the ⌃ menu): Copilot CLI is the terminal's own process, with the flag first.
    name: 'vault-server-copilot-continue-in-terminal',
    source: COPILOT,
    prompt: 'E2E Copilot continue in terminal with the agent vault server',
    run: (ctx) =>
      withAgentVault(ctx, (dir) =>
        withTerminalStayingUp(ctx, async () => {
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          const resumed = await copilotToTerminal(ctx);
          assert(resumed.argv[0] === '--additional-mcp-config' && /^@.*agent-vault-[0-9a-f]{12}\.json$/.test(resumed.argv[1] ?? ''), `the terminal ran ${JSON.stringify(resumed.argv)}`);
          assertVaultEntry(resumed.mcpConfig, dir, 'Copilot Continue in terminal');
          assertVaultRules(ctx, resumed.instructionsDirs, 'Copilot Continue in terminal');
          await click(ctx, BACK_BUTTON);
          await waitEvent(ctx.s, ctx.id, 'terminal-exit', undefined, 10_000);
          await backInChat(ctx);
        }),
      ),
  },
];

/**
 * Runs `fn(own)` with a Copilot CLI instructions folder of the user's own in VS Code's terminal environment setting, then
 * takes the setting away. `own` is the value a terminal gets. Nothing here waits for VS Code to read the setting, so
 * `fn` has to change one through withSetting before it opens a terminal.
 */
async function withOwnInstructions(ctx, fn) {
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const key = `terminal.integrated.env.${{ win32: 'windows', darwin: 'osx' }[process.platform] ?? 'linux'}`;
  const change = (value) => {
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    settings[key] = value;
    writeFileSync(file, JSON.stringify(settings, null, 2));
  };
  change({ COPILOT_CUSTOM_INSTRUCTIONS_DIRS: '${env:COPILOT_HOME}/own-instructions' });
  try {
    return await fn(`${ctx.s.copilot}/own-instructions`);
  } finally {
    change(undefined);
  }
}

/** copilot-effort-refused's body, run in the per-message fallback. */
async function effortRefused(ctx) {
  const text = 'Try a level Auto refuses.';
  const frame = await openTranscript(ctx);
  await chatHere(frame);
  await pickChatOption(await transcript(ctx), 'effort', 'medium');
  await waitFor('the chip to show Medium', async () => (await chatPicker(await transcript(ctx), 'effort')).name === 'Effort: Medium', 5_000);
  await send(await transcript(ctx), text);
  await waitEvent(ctx.s, ctx.id, 'effort-refused', (e) => e.effort === 'medium', 10_000);
  await waitFor('the error in the tab', async () => /Copilot CLI refused the reasoning effort medium/.test(await liveText(ctx)), 10_000);
  await waitFor('the message back in the box', async () => (await composerText(ctx)) === text, 5_000);
  await waitFor('the chip back on Default', async () => (await chatPicker(await transcript(ctx), 'effort')).name === 'Effort: Default', 5_000);
  assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'the refused turn took the message');
  await (await transcript(ctx)).press('#composer-input', 'Enter');
  await waitFor('a second turn', () => starts(ctx).length === 2, 10_000);
  assert(!starts(ctx)[1].args.some((a) => a.startsWith('--reasoning-effort')), `started with ${JSON.stringify(starts(ctx)[1].args)}`);
  await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
  assert(copilotUsers(ctx).at(-1) === text, `the log has ${JSON.stringify(copilotUsers(ctx).at(-1))}`);
}

/**
 * A Copilot CLI session whose folder name has a `&`, which Windows allows. Its id is that name, and cmd.exe would run
 * what follows the `&` if the id reached a command line. Run by the runner before VS Code starts. (SHELL_ID is
 * declared with COPILOT, above the scenarios.)
 */
function seed(s) {
  const dir = path.join(s.copilot, 'session-state', SHELL_ID);
  mkdirSync(dir, { recursive: true });
  const dayAgo = Date.now() - 24 * 3600 * 1000;
  const at = (ms) => new Date(dayAgo + ms).toISOString();
  const records = [
    { type: 'session.start', data: { sessionId: SHELL_ID, version: 1, producer: 'copilot-agent', copilotVersion: '1.0.0', context: { cwd: s.work } }, id: 'shell-c1', timestamp: at(0), parentId: null },
    { type: 'user.message', data: { content: SHELL_PROMPT, transformedContent: SHELL_PROMPT }, id: 'shell-c2', timestamp: at(1000), parentId: 'shell-c1' },
    { type: 'assistant.message', data: { messageId: 'shell-m1', model: 'copilot-stand-in', content: 'Ready when you are.', toolRequests: [] }, id: 'shell-c3', timestamp: at(2000), parentId: 'shell-c2' },
  ];
  const file = path.join(dir, 'events.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'workspace.yaml'), `id: ${SHELL_ID}\ncwd: ${s.work}\ncreated_at: ${at(0)}\nupdated_at: ${at(2000)}\n`);
  utimesSync(file, new Date(dayAgo), new Date(dayAgo));
  // copilot-model-pick's session, when it is in this run, was last set to e2e-model-one (SA-334): a model_change as
  // Copilot CLI logs one, after the two-record default log.
  const states = path.join(s.copilot, 'session-state');
  for (const id of readdirSync(states)) {
    const log = path.join(states, id, 'events.jsonl');
    if (existsSync(log) && readFileSync(log, 'utf8').includes(JSON.stringify(COPILOT_MODEL_PROMPT))) {
      const change = { type: 'session.model_change', data: { previousModel: 'auto', newModel: 'e2e-model-one', source: 'startup' }, id: `${id.slice(0, 8)}-c4`, timestamp: at(3000), parentId: `${id.slice(0, 8)}-c3` };
      appendFileSync(log, JSON.stringify(change) + '\n');
      utimesSync(log, new Date(dayAgo), new Date(dayAgo));
    }
  }
}

// ---------- images in the message box (SA-74) ----------

/** A 2x2 PNG. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNgYPj//w4DA4QCACVmBbUcEHyUAAAAAElFTkSuQmCC';
const PNG_BYTES = Buffer.from(PNG, 'base64').length;

/**
 * Pastes (into the box's textarea) or drops (onto the box, Shift held) files made in the page from `files`
 * ({ name, type, data: base64 }), as the clipboard or a drag from the desktop would hand them over.
 */
async function giveImages(frame, files, how = 'paste') {
  await frame.evaluate(
    ({ files, how }) => {
      const dt = new DataTransfer();
      for (const f of files) {
        // `bytes` instead of `data`: that many zero bytes, made here rather than sent across.
        let bytes;
        if (f.bytes) {
          bytes = new Uint8Array(f.bytes);
        } else {
          const bin = atob(f.data);
          bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        }
        dt.items.add(new File([bytes], f.name, { type: f.type }));
      }
      if (how === 'paste') {
        document.getElementById('composer-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      } else {
        // With Shift held, as VS Code asks for a drop into a view: without it, VS Code takes the drag for the editor
        // area and the view never sees the drop.
        const box = document.querySelector('.composer-box');
        const init = { dataTransfer: dt, bubbles: true, cancelable: true, shiftKey: true };
        box.dispatchEvent(new DragEvent('dragenter', init));
        box.dispatchEvent(new DragEvent('dragover', init));
        box.dispatchEvent(new DragEvent('drop', init));
      }
    },
    { files, how },
  );
}
const thumbnails = async (ctx) => (await transcript(ctx)).$$eval('#composer-images .composer-image img', (els) => els.map((el) => el.getAttribute('src') || ''));
/** The thumbnails of the logged prompts' images, as their src (empty while not loaded). */
const promptThumbnails = async (ctx) =>
  (await transcript(ctx)).$$eval('.msg.user .prompt-image', (els) => els.filter((el) => !el.closest('#chat-live')).map((el) => el.querySelector('img')?.getAttribute('src') || ''));
/** The image open full size over the page, or null when none is. */
const overlayImage = async (ctx) => (await transcript(ctx)).evaluate(() => document.querySelector('.image-overlay img')?.getAttribute('src') ?? null);
/**
 * Holds back the page's reads of pasted and dropped images until `releaseReads`, which makes a short read last as long
 * as a step needs (SA-763). With `fail`, each held read fails instead, as for a file that has gone.
 */
const holdReads = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    if (!window.__e2eReads) {
      const read = FileReader.prototype.readAsDataURL;
      window.__e2eReads = { holding: false, held: [] };
      FileReader.prototype.readAsDataURL = function (blob) {
        const go = (fail) => (fail ? this.dispatchEvent(new ProgressEvent('error')) : read.call(this, blob));
        if (window.__e2eReads.holding) window.__e2eReads.held.push(go);
        else go(false);
      };
    }
    window.__e2eReads.holding = true;
  });
/** Lets the held reads go, or fail; returns how many. Throws if the page holding them has gone (rebuilt). */
const releaseReads = async (ctx, { fail = false } = {}) =>
  (await transcript(ctx)).evaluate((fail) => {
    if (!window.__e2eReads) throw new Error('the page was rebuilt while an image read was held');
    window.__e2eReads.holding = false;
    const held = window.__e2eReads.held.splice(0);
    for (const go of held) go(fail);
    return held.length;
  }, fail);
const composerNote = async (ctx) =>(await transcript(ctx)).$eval('#composer-note', (el) => (el.hidden ? '' : el.textContent || ''));

// ---------- text beside a picture on the clipboard, and Paste as Plain Text (SA-226) ----------

/** Cells copied from Excel: tab-separated columns, a line per row (Windows line breaks), as Excel puts them as text. */
const CELLS = 'a\tb\r\n1\t2';
/** The same cells in the box: a textarea keeps the tabs, and its line breaks are `\n`. */
const CELLS_IN_BOX = 'a\tb\n1\t2';

/**
 * Puts `text`, `html` and a PNG (base64) on the real clipboard at once, any of them left out when not given, as Excel,
 * Word or OneNote do with a selection: its text, its HTML and a picture of it. Written in VS Code's main process.
 */
const setClipboard = (ctx, { text, html, png }) =>
  ctx.app.evaluate(
    ({ clipboard, nativeImage }, c) => {
      clipboard.clear();
      const data = {};
      if (c.text) data.text = c.text;
      if (c.html) data.html = c.html;
      if (c.png) data.image = nativeImage.createFromDataURL(`data:image/png;base64,${c.png}`);
      clipboard.write(data);
    },
    { text, html, png },
  );

/** Excel's three formats for the cells a\tb / 1\t2. */
const EXCEL_CLIP = { text: CELLS, html: '<table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table>', png: PNG };
const excelClipboard = (ctx) => setClipboard(ctx, EXCEL_CLIP);

/**
 * Pastes with Ctrl+V in the message box, as a person would, and returns what the paste carried: its formats and the
 * types of its files. Read by a listener of the scenario's own, so a check can show the clipboard did hold a picture.
 */
async function ctrlV(ctx, clip) {
  const frame = await transcript(ctx);
  const before = await frame.$eval('#composer-input', (el) => el.value);
  for (let attempt = 1; ; attempt++) {
    // Written again right before the key, so a run in another worktree that wrote the clipboard since is undone.
    await setClipboard(ctx, clip);
    await frame.evaluate(() => {
      window.e2ePasted = null;
      document.getElementById('composer-input').addEventListener(
        'paste',
        (e) => (window.e2ePasted = { types: [...e.clipboardData.types], files: [...e.clipboardData.files].map((f) => f.type) }),
        { once: true, capture: true },
      );
    });
    await frame.press('#composer-input', 'Control+V');
    const pasted = await waitFor('the paste to reach the box', () => frame.evaluate(() => window.e2ePasted), 5_000);
    // The paste is the scenario's when its text and picture are there as the clipboard was written (the text type is
    // checked only for what was written; a picture alone has none).
    const mine = pasted.types.includes('text/plain') === Boolean(clip.text) && pasted.files.includes('image/png') === Boolean(clip.png);
    if (mine) return pasted;
    if (attempt === 3) throw new Error(`the paste carried ${JSON.stringify(pasted)} on each of ${attempt} tries, not the clipboard written (${Object.keys(clip).filter((k) => clip[k]).join(', ')})`);
    console.log(`    Ctrl+V carried ${JSON.stringify(pasted)}, not the scenario's clipboard; trying again (another run may have written it)`);
    // Put the box back as it was before the paste that went wrong.
    await frame.$eval(
      '#composer-input',
      (el, value) => {
        if (el.value !== value) {
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
      },
      before,
    );
  }
}

/**
 * Right-clicks `selector` in `frame` and returns the rows of the menu that opens (see menuRows); the menu stays open.
 * Every right-click in a webview opens one, with VS Code's own Cut, Copy and Paste at least.
 */
async function rightClickRows(ctx, frame, selector) {
  await frame.click(selector, { button: 'right' });
  await ctx.page.locator('.monaco-menu .action-item').first().waitFor({ state: 'visible', timeout: 10_000 });
  return menuRows(ctx.page);
}

/** Closes the right-click menu showing. */
async function closeMenu(ctx) {
  await ctx.page.keyboard.press('Escape');
  await ctx.page.locator('.monaco-menu').first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined);
}

/** The text on the real clipboard, read in VS Code's main process. */
const clipboardText = (ctx) => ctx.app.evaluate(({ clipboard }) => clipboard.readText());

/**
 * Right-clicks the message box, picks Paste as Plain Text with Excel's cells on the clipboard, and waits up to 5 s for
 * the box to read `want` (`what` names that wait). While the menu shows, the box is set to `text` with `select`
 * ([start, end]) selected, since the right-click can move the cursor; this is done in the page, so the focus stays and
 * the menu with it.
 *
 * The clipboard is the system's, shared with every other e2e run on the machine. A run in another worktree that
 * writes it between this one's write and the paste puts its own text in the box, or nothing when it emptied it to
 * check a copy (SA-271). So the cells are written again right before the click, and a paste that does not end as
 * `want` is tried again from `text` and `select`, up to three times, saying each time what the clipboard held.
 */
async function pastePlainTextFromMenu(ctx, { text, select, want, what }) {
  const frame = await transcript(ctx);
  for (let attempt = 1; ; attempt++) {
    const rows = await rightClickRows(ctx, frame, '#composer-input');
    const at = rows.indexOf('Paste as Plain Text');
    assert(at > 0 && rows[at - 1] === 'Paste', `the message box's menu is ${JSON.stringify(rows)}: Paste as Plain Text should follow Paste`);
    await frame.$eval(
      '#composer-input',
      (el, [value, [start, end]]) => {
        if (el.value !== value) {
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        el.setSelectionRange(start, end);
      },
      [text, select],
    );
    await excelClipboard(ctx);
    const item = ctx.page.locator('.monaco-menu .action-item').filter({ has: ctx.page.locator('.action-label', { hasText: /^\s*Paste as Plain Text\s*$/ }) }).first();
    await clickMenuItem(item, { what: 'Paste as Plain Text in the message box menu' });
    try {
      await waitFor(what, async () => (await composerText(ctx)) === want, 5_000);
      return;
    } catch (err) {
      const held = await clipboardText(ctx);
      if (attempt === 3) throw new Error(`${err.message} (tried ${attempt} times; the clipboard now holds ${JSON.stringify(held)})`);
      console.log(`    ${what}: the box holds ${JSON.stringify(await composerText(ctx))} and the clipboard ${JSON.stringify(held)}; trying again (another run may have written the clipboard)`);
    }
  }
}

// ---------- the scenarios ----------
// ---------- Edit and Remove on a queued message (SA-117) ----------

/** The queued bubbles in the pending part, by their text. */
const queuedShown = async (ctx) => (await transcript(ctx)).$$eval('#chat-live .chat-pending.queued .bubble', (els) => els.map((el) => el.textContent || ''));

/**
 * Presses Edit, Remove or Send now on the queued bubble showing `text`; waits until that bubble has gone.
 *
 * While a reply streams, the page draws the pending part's changed parts again on each new line (SA-254), and a queued
 * bubble is drawn again when it changes, as when its buttons were turned off or Send now comes or goes (SA-377). A Playwright click finds the button, waits for it to hold still, then clicks, and a redraw in between leaves
 * it holding a button that is gone ("element was detached from the DOM, retrying" until it times out). So the button is
 * found and clicked in one step inside the page, where no redraw can come between, and only when it shows and nothing
 * covers its middle, as a user's click needs. The page turns a bubble's buttons off once one is pressed, so a look that
 * finds them off means an earlier try already pressed it (its answer lost to a rebuilt page) and it is not pressed again.
 */
async function queuedAction(ctx, text, action) {
  let state = '';
  await waitFor(
    `${action} on "${text}" to be pressed`,
    async () => {
      state = await (await transcript(ctx)).evaluate(
        ([want, act]) => {
          const bubble = [...document.querySelectorAll('#chat-live .chat-pending.queued')].find((el) => (el.querySelector('.bubble')?.textContent || '').includes(want));
          const b = bubble?.querySelector(`button[data-queued="${act}"]`);
          if (!b) return 'no button';
          if (b.disabled) return 'pressed';
          b.scrollIntoView({ block: 'nearest' });
          const r = b.getBoundingClientRect();
          if (!r.width || !r.height) return 'hidden';
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!top || !b.contains(top)) return 'covered';
          b.click();
          return 'pressed';
        },
        [text, action],
      );
      return state === 'pressed';
    },
    5_000,
  ).catch((err) => {
    throw new Error(`${err.message}; the button was last ${state || 'not looked at'}`);
  });
  await waitFor(`"${text}" to leave the queue`, async () => !(await queuedShown(ctx)).some((t) => t.includes(text)), 5_000);
}

/**
 * Starts the slow reply (`first`, its message), then queues each of `texts` behind it (images on the first if given);
 * returns once all show queued.
 */
async function queueBehindReply(ctx, texts, images, first = 'Tell me twelve lines.') {
  const frame = await openTranscript(ctx);
  await chatHere(frame);
  await send(frame, first);
  await midReply(ctx);
  for (const [i, text] of texts.entries()) {
    const f = await transcript(ctx);
    if (i === 0 && images) {
      await giveImages(f, images);
      await waitFor('the thumbnails', async () => (await thumbnails(ctx)).length === images.length, 5_000);
    }
    await send(f, text);
    await waitFor(`"${text}" to show as queued`, async () => (await queuedShown(ctx)).some((t) => t.includes(text)), 5_000);
  }
  await waitFor('the message box to empty', async () => (await composerText(ctx)) === '' && (await thumbnails(ctx)).length === 0, 5_000);
}

// ---------- a message typed while the send before it is still being taken (SA-265) ----------

/**
 * Holds back the `sent` and `sendFailed` messages the extension posts to the page, until `releaseSent`. The gap between
 * a send and the page hearing it was taken (or refused) is milliseconds when the extension host is idle; holding makes
 * it as long as a step needs.
 * A listener of the scenario's own cannot get ahead of the page's: on the window itself, listeners run in the order
 * they were added, capturing or not. So this takes the message one step earlier: VS Code's webview host frame hands
 * each one on with `contentWindow.postMessage`, and that frame is the page's origin, so it finds this page's own
 * `postMessage` in place of the built-in one. It stays for the page's life, holding only while asked to.
 */
const holdSent = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    if (!window.__e2eSent) {
      const post = window.postMessage.bind(window);
      window.__e2eSent = { holding: false, held: [] };
      window.postMessage = (message, ...rest) => {
        if ((message?.type === 'sent' || message?.type === 'sendFailed') && window.__e2eSent.holding) window.__e2eSent.held.push(message);
        else post(message, ...rest);
      };
    }
    window.__e2eSent.holding = true;
  });
/** How many `sent` or `sendFailed` messages are held. Throws if the page holding them has gone (rebuilt), which would lose them. */
const heldSent = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    if (!window.__e2eSent) throw new Error('the page was rebuilt while a sent message was held');
    return window.__e2eSent.held.length;
  });
/** Stops holding and hands the page each held message, in order, as the extension would have; returns how many. */
const releaseSent = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    if (!window.__e2eSent) throw new Error('the page was rebuilt while a sent message was held');
    window.__e2eSent.holding = false;
    const held = window.__e2eSent.held.splice(0);
    for (const data of held) window.dispatchEvent(new MessageEvent('message', { data }));
    return held.length;
  });

/**
 * The messages waiting in the page behind a send not taken yet (SA-703), and `waitingAction`, Edit or Remove on the one
 * showing `text`. Nothing streams into their section, so a plain click will do.
 */
const waitingInPage = async (ctx) => (await transcript(ctx)).$$eval('#chat-unsent .chat-pending.queued .bubble', (els) => els.map((el) => el.textContent || ''));
async function waitingAction(ctx, text, action) {
  await (await transcript(ctx)).locator('#chat-unsent .chat-pending', { hasText: text }).locator(`button[data-unsent="${action}"]`).click({ timeout: 5_000 });
  await waitFor(`"${text}" to leave the queue`, async () => !(await waitingInPage(ctx)).some((t) => t.includes(text)), 5_000);
}

/** The running turn was not touched: it ran to its end, and nothing interrupted it. */
async function turnCarriedOn(ctx, source = 'claude') {
  // A Copilot turn that was stopped is killed, and records no turn-end.
  await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
  assert(!events(ctx.s, ctx.id).some((e) => e.event === 'interrupt'), 'the running turn was interrupted');
  await waitFor('the whole reply in the log', () => logText(ctx.s, ctx.id, source).includes(LAST_LINE), 15_000);
}

const QUEUED_SCENARIOS = [
  {
    name: 'queued-edit',
    prompt: 'E2E edit a queued message',
    async run(ctx) {
      const text = 'Look at this picture next.';
      // The reply in front streams slowly (about 18 s): queueing two messages, an image, Edit and the checks below all
      // have to end inside it, which a 5.4 s reply did not always allow in a whole chat-area run (SA-269).
      await queueBehindReply(ctx, [text, 'And then this.'], [{ name: 'a.png', type: 'image/png', data: PNG }], 'Tell me twelve lines, slowly.');
      await queuedAction(ctx, text, 'edit');
      // Back in the box with its image, and the other one still queued.
      await waitFor('the message back in the box', async () => (await composerText(ctx)) === text, 5_000);
      await waitFor('its image back as a thumbnail', async () => (await thumbnails(ctx)).length === 1, 5_000);
      assert((await thumbnails(ctx))[0] === `data:image/png;base64,${PNG}`, 'the thumbnail is not its image');
      assert(await (await transcript(ctx)).evaluate(() => document.activeElement?.id === 'composer-input'), 'the box did not take the keyboard');
      const stillQueued = (await queuedShown(ctx)).some((t) => t.includes('And then this.'));
      // If it has gone, say whether the reply had ended first (and sent it) or Edit took it too.
      assert(stillQueued || !events(ctx.s, ctx.id).some((e) => e.event === 'turn-end'), 'the turn had already ended: the stand-in reply is too quick for this check');
      assert(stillQueued, 'the other queued message went too');
      await turnCarriedOn(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === 'And then this.', 30_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && e.text === text), 'the message taken back was sent');
      // Changed and sent again: it goes with its image.
      const changed = 'Look at this picture, please.';
      await send(await transcript(ctx), changed);
      const start = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === changed, 30_000);
      assert(JSON.stringify(start.images) === JSON.stringify([{ mediaType: 'image/png', bytes: PNG_BYTES }]), `Claude got ${JSON.stringify(start.images)}`);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'start').length === 1, 'a new chat process started');
    },
  },
  {
    name: 'queued-remove',
    prompt: 'E2E remove a queued message',
    async run(ctx) {
      const drop = 'Drop this one.';
      const keep = 'Keep this one.';
      // The reply in front is held (SA-384), so every check below is made while it runs.
      await queueBehindReply(ctx, [drop, keep], [{ name: 'a.png', type: 'image/png', data: PNG }], HELD_REPLY);
      await queuedAction(ctx, drop, 'remove');
      assert((await composerText(ctx)) === '' && (await thumbnails(ctx)).length === 0, 'Remove put something back in the box');
      assert((await queuedShown(ctx)).some((t) => t.includes(keep)), 'the other queued message went too');
      await waitFor('the chat bar to count one queued', async () => /working… 1 queued/.test(await chatState(ctx)), 5_000);
      await releaseReply(ctx);
      await turnCarriedOn(ctx);
      const next = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text !== HELD_REPLY, 30_000);
      assert(next.text === keep, `the next turn was "${next.text}"`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && e.text === drop), 'the removed message was sent');
    },
  },
  {
    // A real mouse press on Remove with a streamed line arriving between the button going down and coming up (SA-377).
    // A user's click takes 80 to 150 ms and Claude Code streams many lines a second, so this is the usual case for them.
    // The press has to land on the same button it went down on: the line may redraw the reply, never the queued bubble.
    name: 'queued-remove-mid-line',
    prompt: 'E2E remove a queued message while a line streams in',
    async run(ctx) {
      const drop = 'Drop this one mid-line.';
      const keep = 'Keep this one mid-line.';
      await queueBehindReply(ctx, [drop, keep]);
      const frame = await transcript(ctx);
      // Counts the pending part's redraws, and notes where the press went down and where its click went.
      await frame.evaluate(() => {
        const live = document.getElementById('chat-live');
        window.__e2ePress = { redraws: 0, down: '', click: '' };
        new MutationObserver(() => window.__e2ePress.redraws++).observe(live, { childList: true, subtree: true, characterData: true });
        const name = (el) => (el?.closest?.('button[data-queued]') ? `button[data-queued="${el.closest('button[data-queued]').dataset.queued}"]` : el?.id ? `#${el.id}` : el?.tagName?.toLowerCase() || String(el));
        document.addEventListener('mousedown', (e) => (window.__e2ePress.down = name(e.target)), true);
        document.addEventListener('click', (e) => (window.__e2ePress.click = name(e.target)), true);
      });
      const button = frame.locator('#chat-live .chat-pending.queued', { hasText: drop }).locator('button[data-queued="remove"]');
      await button.scrollIntoViewIfNeeded();
      const box = await button.boundingBox();
      assert(box, 'the Remove button has no box');
      await ctx.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 3 });
      const before = await frame.evaluate(() => window.__e2ePress.redraws);
      await ctx.page.mouse.down();
      await waitFor('a streamed line to change the pending part', async () => (await frame.evaluate(() => window.__e2ePress.redraws)) > before, 3_000);
      await ctx.page.mouse.up();
      const press = await frame.evaluate(() => window.__e2ePress);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-end'), 'the turn had already ended: the stand-in reply is too quick for this check');
      assert(press.down === 'button[data-queued="remove"]', `the press went down on ${press.down}`);
      await waitFor(`"${drop}" to leave the queue`, async () => !(await queuedShown(ctx)).some((t) => t.includes(drop)), 3_000).catch((err) => {
        throw new Error(`${err.message}; the press went down on ${press.down} and its click went to ${press.click || 'nothing'}`);
      });
      assert(press.click === 'button[data-queued="remove"]', `the click went to ${press.click || 'nothing'}`);
      assert((await queuedShown(ctx)).some((t) => t.includes(keep)), 'the other queued message went too');
      await turnCarriedOn(ctx);
      const next = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text !== 'Tell me twelve lines.', 30_000);
      assert(next.text === keep, `the next turn was "${next.text}"`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && e.text === drop), 'the removed message was sent');
    },
  },
  {
    // Send now (SA-136) during a text-only reply: it loses Edit and Remove, and runs as its own turn after the reply.
    name: 'send-now-hides-edit-remove',
    prompt: 'E2E send a queued message now during a reply',
    async run(ctx) {
      const early = 'Send this one early.';
      const after = 'Then this one.';
      await queueBehindReply(ctx, [early, after], undefined, HELD_REPLY);
      assert(JSON.stringify(await queuedButtons(ctx, early)) === '["send","edit","remove"]', `the queued bubble has ${JSON.stringify(await queuedButtons(ctx, early))}`);
      const tip = await (await transcript(ctx)).locator('#chat-live .chat-pending.queued', { hasText: early }).locator('button[data-queued="send"]').getAttribute('data-tip');
      assert(/If no tool call is running, it runs as its own turn once this reply ends/.test(tip ?? ''), `Send now's tooltip is "${tip}"`);
      await queuedAction(ctx, early, 'send');
      // Sent: marked so, with no buttons; the one still queued keeps all three.
      await waitFor('the sent bubble', async () => (await sentNowShown(ctx)).some((t) => t.includes(early) && t.includes('sent, reaches Claude after the running tool')), 5_000);
      assert((await queuedButtons(ctx, early)).length === 0, `the sent bubble still has ${JSON.stringify(await queuedButtons(ctx, early))}`);
      assert(JSON.stringify(await queuedButtons(ctx, after)) === '["send","edit","remove"]', `the queued one has ${JSON.stringify(await queuedButtons(ctx, after))}`);
      await waitFor('the chat bar to count one queued', async () => /working… 1 queued/.test(await chatState(ctx)), 5_000);
      // The reply carries on; the sent message is the next turn, ahead of the one still queued, in the same process.
      await releaseReply(ctx);
      await turnCarriedOn(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === after, 40_000);
      const turns = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').map((e) => e.text);
      assert(JSON.stringify(turns) === JSON.stringify([HELD_REPLY, early, after]), `the turns were ${JSON.stringify(turns)}`);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'start').length === 1, 'a new chat process started');
      await waitFor('the sent message to show once', async () => (await userBubbles(ctx, early)) === 1, 10_000);
    },
  },
  {
    // Send now on two messages during a text-only reply (SA-529): Claude Code runs them as one turn, with one replay.
    name: 'send-now-two-run-as-one-turn',
    prompt: 'E2E send two queued messages now during a reply',
    async run(ctx) {
      const one = 'Send this one early.';
      const two = 'Send this one early too.';
      await queueBehindReply(ctx, [one, two], undefined, HELD_REPLY);
      // The second first, so that is the order they reach Claude Code and run in.
      await queuedAction(ctx, two, 'send');
      await queuedAction(ctx, one, 'send');
      await waitFor('both to show as sent', async () => (await sentNowShown(ctx)).length === 2, 5_000);
      await releaseReply(ctx);
      await turnCarriedOn(ctx);
      const both = `${two}\n${one}`;
      const start = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text !== HELD_REPLY, 30_000);
      assert(start.text === both, `the next turn was "${start.text}"`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i > start.i, 30_000);
      // No wait for a turn of the other one, which would keep the chat busy for 10 s.
      await chatIdle(ctx, 8_000);
      await waitFor('both to show once, from the log', async () => (await userBubbles(ctx, one)) === 1 && (await userBubbles(ctx, two)) === 1 && !(await liveText(ctx)).includes(one) && !(await liveText(ctx)).includes(two), 10_000);
      const turns = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').map((e) => e.text);
      assert(JSON.stringify(turns) === JSON.stringify([HELD_REPLY, both]), `the turns were ${JSON.stringify(turns)}`);
      assert((await composerText(ctx)) === '', 'a message came back to the box');
    },
  },
  {
    // A message that waits behind a turn of Claude Code's own when the process dies (SA-533): it never ran.
    name: 'message-behind-own-turn-comes-back',
    prompt: 'E2E a message waits behind a turn of Claude Code itself',
    async run(ctx) {
      const typed = 'Answer this behind a task notification.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, typed);
      await waitEvent(ctx.s, ctx.id, 'notified-turn-start', undefined, 15_000);
      await waitEvent(ctx.s, ctx.id, 'reply-held', undefined, 5_000);
      await waitFor('the message to show in the chat', async () => (await liveText(ctx)).includes(typed), 5_000);
      assert(/working…/.test(await chatState(ctx)), `the chat bar says "${await chatState(ctx)}"`);
      assert((await composerText(ctx)) === '', 'the box still has the message');
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'exit', (e) => e.code === 1, 10_000);
      await waitFor('the message to be back in the box', async () => (await composerText(ctx)) === typed, 10_000);
      await waitFor('the error to show', async () => /Claude Code stopped in the middle of the turn \(exit code 1\)/.test(await liveText(ctx)), 5_000);
      assert((await userBubbles(ctx, typed)) === 0, 'the message shows in the chat as well');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'the message ran');
      assert(!logText(ctx.s, ctx.id).includes(typed), 'the message is in the log');
    },
  },
  {
    // Stop It Now before Claude Code has printed anything about the message (SA-576): it never ran, so it comes back.
    name: 'message-never-began-comes-back',
    prompt: 'E2E a message that Claude Code never begins',
    async run(ctx) {
      const typed = 'Answer this, though it never begins a turn.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, typed);
      const { pid } = await waitEvent(ctx.s, ctx.id, 'silent', undefined, 15_000);
      await waitFor('the message to show in the chat', async () => (await liveText(ctx)).includes(typed), 5_000);
      assert(/working…/.test(await chatState(ctx)), `the chat bar says "${await chatState(ctx)}"`);
      assert((await composerText(ctx)) === '', 'the box still has the message');
      await sidebarMenu(ctx, 'Resume Session');
      const box = await modal(ctx, 'Claude is still replying');
      await box.locator('.monaco-button', { hasText: 'Stop It Now' }).click();
      await waitEvent(ctx.s, ctx.id, 'stdin-end', undefined, 5_000);
      // It never exits by itself: the extension kills it once the 3 s it gets are over.
      await waitFor('the silent process to be killed', () => pidGone(pid), 15_000);
      await waitFor('the message to be back in the box', async () => (await composerText(ctx)) === typed, 10_000);
      assert((await userBubbles(ctx, typed)) === 0, 'the message shows in the chat as well');
      await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      await neverSent(ctx, typed);
      assert((await composerText(ctx)) === typed, 'the message left the box again');
      assert(!logText(ctx.s, ctx.id).includes(typed), 'the message is in the log');
    },
  },
  {
    // A message that a turn of Claude Code's own takes in at a tool result (SA-534): logged only as a queued command.
    name: 'message-taken-in-by-own-turn-shows-once',
    prompt: 'E2E a turn of Claude Code itself takes a message in',
    async run(ctx) {
      const typed = 'Answer this during a task notification.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, typed);
      await waitEvent(ctx.s, ctx.id, 'notified-turn-start', undefined, 15_000);
      await waitEvent(ctx.s, ctx.id, 'reply-held', undefined, 5_000);
      await waitFor('the message to show in the chat', async () => (await liveText(ctx)).includes(typed), 5_000);
      assert(/working…/.test(await chatState(ctx)), `the chat bar says "${await chatState(ctx)}"`);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'joined-turn', (e) => e.text === typed, 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 15_000);
      // Idle at once, without the 10 s wait for a turn of the message's own.
      await chatIdle(ctx, 8_000);
      const logged = async () => (await transcript(ctx)).evaluate((t) => [...document.querySelectorAll('.msg.user:not(.chat-pending)')].filter((m) => (m.textContent || '').includes(t)).map((m) => m.textContent), typed);
      await waitFor('the message to show from the log', async () => (await logged()).length === 1, 10_000);
      assert(/sent mid-turn/.test((await logged())[0]), `the logged message has no "sent mid-turn" pill: "${(await logged())[0]}"`);
      await waitFor('the message to show once', async () => (await userBubbles(ctx, typed)) === 1 && !(await liveText(ctx)).includes(typed), 10_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'the message ran as a turn of its own');
      assert((await composerText(ctx)) === '', 'the message came back to the box');
    },
  },
  {
    // Send now (SA-136) during a tool call: the message joins the running turn, one reply answers both, and it shows once.
    name: 'send-now-during-tool-call',
    prompt: 'E2E send a queued message now during a tool call',
    async run(ctx) {
      // Held (SA-384): the tool runs until released, so the steps below always land while it does.
      const prompt = 'Run a long tool call until released, please.';
      const now = 'Also say how long it took.';
      const after = 'And list the files after.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, prompt);
      await waitEvent(ctx.s, ctx.id, 'tool-running', undefined, 15_000);
      for (const text of [now, after]) {
        await send(await transcript(ctx), text);
        await waitFor(`"${text}" to show as queued`, async () => (await queuedShown(ctx)).some((t) => t.includes(text)), 5_000);
      }
      await queuedAction(ctx, now, 'send');
      await waitEvent(ctx.s, ctx.id, 'enqueued-mid-turn', (e) => e.text === now, 5_000);
      assert((await queuedShown(ctx)).some((t) => t.includes(after)), 'the other queued message went too');
      await releaseReply(ctx);
      // Taken in at the tool result: one reply to both, one turn.
      await waitEvent(ctx.s, ctx.id, 'joined-turn', (e) => e.text === now, 15_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitFor('the reply to both in the log', () => logText(ctx.s, ctx.id).includes(`You also said: ${now}`), 15_000);
      const start = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === after, 30_000);
      const turns = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').map((e) => e.text);
      assert(JSON.stringify(turns) === JSON.stringify([prompt, after]), `the turns were ${JSON.stringify(turns)}: the sent message should not be one`);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end' && e.i < start.i).length === 1, 'more than one result before the next queued message');
      // Shown once, where the log has it, marked as sent mid-turn; not also as a pending bubble.
      await waitFor('the sent message to show once, from the log', async () => (await userBubbles(ctx, now)) === 1 && !(await liveText(ctx)).includes(now), 15_000);
      const pill = await (await transcript(ctx)).evaluate((t) => [...document.querySelectorAll('.msg.user:not(.chat-pending)')].find((m) => (m.textContent || '').includes(t))?.textContent || '', now);
      assert(/sent mid-turn/.test(pill), `the logged message should carry the "sent mid-turn" pill: "${pill}"`);
    },
  },
];

/** The text of each bubble sent with Send now and not taken in yet. */
const sentNowShown = async (ctx) => (await transcript(ctx)).$$eval('#chat-live .chat-pending.sent-now', (els) => els.map((el) => el.textContent || ''));
/** The Send now / Edit / Remove buttons on the pending bubble showing `text`, by their `data-queued`. */
const queuedButtons = async (ctx, text) =>
  (await transcript(ctx)).evaluate((t) => {
    const m = [...document.querySelectorAll('#chat-live .chat-pending')].find((el) => (el.querySelector('.bubble')?.textContent || '').includes(t));
    return m ? [...m.querySelectorAll('button[data-queued]')].map((b) => b.dataset.queued) : [];
  }, text);

// ---------- the keyboard stays in the chat (SA-416) ----------

/** What has the keyboard in the transcript page: its id or tag, its selection if a text field, and the page's selected text. */
const pageKeyboard = async (ctx) =>
  (await transcript(ctx)).evaluate(() => {
    const a = document.activeElement;
    const what = !a || a === document.body ? 'body' : a.id ? `#${a.id}` : a.matches('input[data-deny-text]') ? 'note' : a.tagName.toLowerCase();
    return { what, start: a?.selectionStart ?? null, end: a?.selectionEnd ?? null, selected: window.getSelection().toString().trim() };
  });

/**
 * Gives `selector` in the pending part the keyboard and clicks it, in one step in the page, as a mouse click on it does
 * (a click focuses a button first); then reports what has the keyboard a frame later. Throws if it is not there or off.
 */
const focusAndClick = async (ctx, selector, text) =>
  (await transcript(ctx)).evaluate(
    async ([sel, want]) => {
      const scope = want ? [...document.querySelectorAll('#chat-live .chat-pending.queued')].find((el) => (el.querySelector('.bubble')?.textContent || '').includes(want)) : document;
      const b = scope?.querySelector(sel);
      if (!b || b.disabled) return `no ${sel} to press`;
      b.focus();
      if (document.activeElement !== b) return `${sel} did not take the keyboard`;
      b.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const a = document.activeElement;
      return !a || a === document.body ? 'body' : a.id ? `#${a.id}` : a.tagName.toLowerCase();
    },
    [selector, text],
  );

/** Waits until the chat has no turn running and nothing queued. */
const chatIdle = (ctx, timeout = 60_000) => waitFor('the chat to be idle', async () => /^(Ready|Last turn)/.test(await chatState(ctx)), timeout);

/** The transcript page has the keyboard, the workbench's own focus is on its webview (not the menu bar), and the box has `caret`. */
async function boxHasKeyboard(ctx, what, caret) {
  const k = await pageKeyboard(ctx);
  assert(k.what === '#composer-input', `${what}: the keyboard is on ${k.what}, not the box`);
  if (caret) assert(k.start === caret[0] && k.end === caret[1], `${what}: the box's selection is ${k.start}-${k.end}, not ${caret[0]}-${caret[1]}`);
  const active = await workbenchActive(ctx);
  assert(/^IFRAME\.webview/.test(active ?? ''), `${what}: the workbench gave the keyboard to ${active}`);
}

/**
 * The command the active editor group's split button runs now: "Split Editor Right", or "Split Editor Down" while VS
 * Code thinks Alt is held (its toolbars swap in their Alt commands then).
 */
const splitButton = (ctx) =>
  ctx.page.evaluate(() => {
    for (const el of document.querySelectorAll('.editor-group-container.active .editor-actions .action-label')) {
      const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim();
      const m = /^Split Editor (Right|Down)/.exec(label);
      if (m) return m[0];
    }
    return null;
  });

const KEYBOARD_SCENARIOS = [
  {
    // Send now, Allow on a permission card, and Deny with note's Deny each turn off the button that had the keyboard;
    // the box takes it, so the next key typed goes there (SA-416). Deny with note's own text field keeps it while open.
    name: 'send-now-then-type',
    prompt: 'E2E type straight after Send now',
    async run(ctx) {
      const early = 'Send this one now.';
      const after = 'Then this one.';
      await queueBehindReply(ctx, [early, after], undefined, 'Tell me twelve lines, slowly.');
      await waitForKeyboard(ctx, () => transcript(ctx), 'the transcript page to have the keyboard', Date.now());
      const landed = await focusAndClick(ctx, 'button[data-queued="send"]', early);
      assert(landed === '#composer-input', `after Send now the keyboard is on ${landed}, not the box`);
      await ctx.page.keyboard.type('Typed after Send now');
      await waitFor('the typing to land in the box', async () => (await composerText(ctx)) === 'Typed after Send now', 5_000);
      // Away to another window and back: still in the box, at the end of what was typed.
      await leaveWindowAndReturn(ctx, { frame: () => transcript(ctx) });
      await boxHasKeyboard(ctx, 'after Send now and a window switch', [20, 20]);
      await ctx.page.keyboard.type('!');
      await waitFor('the typing after the return to land in the box', async () => (await composerText(ctx)) === 'Typed after Send now!', 5_000);
      await (await transcript(ctx)).fill('#composer-input', '');
      await chatIdle(ctx);

      // Allow on a permission card.
      await send(await transcript(ctx), 'Run a command that needs permission.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      await waitInTranscript(ctx, '#chat-live .chat-permission.active button[data-perm="allow"]');
      const afterAllow = await focusAndClick(ctx, '#chat-live .chat-permission.active button[data-perm="allow"]');
      assert(afterAllow === '#composer-input', `after Allow the keyboard is on ${afterAllow}, not the box`);
      await waitEvent(ctx.s, ctx.id, 'permission-answered', (e) => e.behavior === 'allow', 5_000);
      await chatIdle(ctx);

      // Deny with note: its field has the keyboard while open; once its deny is sent, the box has it.
      const asked = events(ctx.s, ctx.id).filter((e) => e.event === 'permission-asked').length;
      await send(await transcript(ctx), 'Run a command that needs permission.');
      await waitFor('a second permission request', () => events(ctx.s, ctx.id).filter((e) => e.event === 'permission-asked').length > asked, 20_000);
      const card = '#chat-live .chat-permission.active';
      await waitInTranscript(ctx, `${card} button[data-deny-note="open"]`);
      await click(ctx, `${card} button[data-deny-note="open"]`);
      await waitFor('the note field to have the keyboard', async () => (await pageKeyboard(ctx)).what === 'note', 5_000);
      await ctx.page.keyboard.type('Use the scratch folder.');
      await ctx.page.keyboard.press('Enter');
      await waitEvent(ctx.s, ctx.id, 'permission-answered', (e) => e.behavior === 'deny', 5_000);
      await waitFor('the box to have the keyboard after the note was sent', async () => (await pageKeyboard(ctx)).what === '#composer-input', 5_000);
      await chatIdle(ctx);
    },
  },
  {
    // Alt held through a switch to another window and back, as alt-tab does (SA-416). Before, the Alt coming up after
    // the return reached VS Code as a lone Alt press, and the title bar's menu took the keyboard from the box.
    name: 'window-return-keeps-caret',
    prompt: 'E2E keep the caret in the box across a window switch',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await frame.fill('#composer-input', 'Hello world');
      await frame.evaluate(() => {
        const i = document.getElementById('composer-input');
        i.focus();
        i.setSelectionRange(3, 5);
      });
      await waitForKeyboard(ctx, () => transcript(ctx), 'the transcript page to have the keyboard', Date.now());
      const splitBefore = await splitButton(ctx);
      assert(splitBefore === 'Split Editor Right', `before the switch the split button is ${splitBefore}`);
      // Every time the title bar's menu takes the keyboard, however briefly: none is a flash of "File" on return.
      await ctx.page.evaluate(() => {
        window.__e2eMenubarFocus = [];
        document.addEventListener('focusin', (e) => e.target.closest?.('.menubar') && window.__e2eMenubarFocus.push(e.target.className), true);
      });
      await leaveWindowAndReturn(ctx, { altHeld: true, frame: () => transcript(ctx) });
      const flashed = await ctx.page.evaluate(() => window.__e2eMenubarFocus);
      assert(flashed.length === 0, `the menu bar took the keyboard on return with Alt held: ${JSON.stringify(flashed)}`);
      // VS Code saw Alt come up: no key has been pressed since, and its split button is not stuck on its Alt command.
      const splitAfter = await splitButton(ctx);
      assert(splitAfter === 'Split Editor Right', `after the switch with Alt held VS Code still thinks Alt is down: the split button is ${splitAfter}`);
      await boxHasKeyboard(ctx, 'after a window switch with Alt held', [3, 5]);
      await new Promise((r) => setTimeout(r, 1_000));
      const splitLater = await splitButton(ctx);
      assert(splitLater === 'Split Editor Right', `a second after the switch the split button is ${splitLater}`);
      await ctx.page.keyboard.type('X');
      await waitFor('the typing to replace the selection', async () => (await composerText(ctx)) === 'HelX world', 5_000);
      // Without Alt too.
      await leaveWindowAndReturn(ctx, { frame: () => transcript(ctx) });
      await boxHasKeyboard(ctx, 'after a window switch', [4, 4]);
      // An Alt chord typed in the box afterwards reaches the page as before, and leaves the keyboard there.
      await (await transcript(ctx)).evaluate(() => {
        window.__e2eChord = [];
        window.addEventListener('keydown', (e) => e.altKey && e.key !== 'Alt' && window.__e2eChord.push(e.key), true);
      });
      await ctx.page.keyboard.press('Alt+KeyK');
      await new Promise((r) => setTimeout(r, 300));
      assert(JSON.stringify(await (await transcript(ctx)).evaluate(() => window.__e2eChord)) === '["k"]', 'Alt+K did not reach the page');
      await boxHasKeyboard(ctx, 'after Alt+K');
      // A lone Alt pressed and released in the page still gives VS Code's menu bar the keyboard; Escape gives it back.
      await ctx.page.keyboard.press('Alt');
      await waitFor('a lone Alt to focus the menu bar', async () => /menubar/.test((await workbenchActive(ctx)) ?? ''), 3_000).catch(async (err) => {
        throw new Error(`${err.message}; the workbench's focus is on ${await workbenchActive(ctx)}`);
      });
      await ctx.page.keyboard.press('Escape');
      await waitFor('Escape to leave the menu bar', async () => !/menubar/.test((await workbenchActive(ctx)) ?? ''), 3_000);
    },
  },
  {
    // A window switch never pulls the keyboard into the box when it was elsewhere (SA-416): a passage selected in the
    // conversation, VS Code's find widget on the page, another editor.
    name: 'window-return-leaves-other-focus',
    prompt: 'E2E leave the keyboard where it was across a window switch',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await frame.fill('#composer-input', 'Draft');
      await frame.focus('#composer-input');
      await waitForKeyboard(ctx, () => transcript(ctx), 'the transcript page to have the keyboard', Date.now());
      // A return by a click in the conversation whose press reaches the page before the window's focus: the press puts
      // the keyboard where the user clicked (the page's body, for text), and the box does not take it back. The press is
      // made in the page while away, since one sent by the test waits for the window's focus and comes after it.
      await leaveWindowAndReturn(ctx, {
        frame: () => transcript(ctx),
        whileAway: async () =>
          (await transcript(ctx)).evaluate(() => {
            const p = [...document.querySelectorAll('.conversation .msg.assistant .md p')].find((el) => el.textContent.includes('Ready when you are'));
            p.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
            document.activeElement?.blur();
          }),
      });
      let k = await pageKeyboard(ctx);
      assert(k.what === 'body', `after a return by a click in the conversation, the keyboard is on ${k.what}, not where the click put it`);
      // A passage selected with the mouse in the conversation, for Quote in reply.
      await (await transcript(ctx)).locator('.conversation .msg.assistant .md p', { hasText: 'Ready when you are' }).first().click({ clickCount: 3 });
      k = await pageKeyboard(ctx);
      assert(k.what === 'body' && /Ready when you are/.test(k.selected), `the selection was not made: ${JSON.stringify(k)}`);
      await leaveWindowAndReturn(ctx, { altHeld: true, frame: () => transcript(ctx) });
      k = await pageKeyboard(ctx);
      assert(k.what === 'body', `after a window switch with a passage selected, the keyboard is on ${k.what}`);
      assert(/Ready when you are/.test(k.selected), `the selected passage was lost: ${JSON.stringify(k.selected)}`);
      assert(/^IFRAME\.webview/.test((await workbenchActive(ctx)) ?? ''), `the workbench gave the keyboard to ${await workbenchActive(ctx)}`);

      // VS Code's find widget on the page.
      await (await transcript(ctx)).focus('#composer-input');
      await ctx.page.keyboard.press('Control+F');
      const findFocused = async () => /input|textarea/i.test((await workbenchActive(ctx)) ?? '') && !!(await ctx.page.evaluate(() => document.activeElement?.closest('.simple-find-part, .find-widget')));
      await waitFor('the find widget to have the keyboard', findFocused, 5_000).catch(async (err) => {
        throw new Error(`${err.message}; the workbench's focus is on ${await workbenchActive(ctx)}`);
      });
      await leaveWindowAndReturn(ctx);
      assert(await findFocused(), `after a window switch from the find widget, the workbench's focus is on ${await workbenchActive(ctx)}`);
      await ctx.page.keyboard.press('Escape');

      // Another editor in front.
      await (await transcript(ctx)).focus('#composer-input');
      await openUntitledFile(ctx);
      const editorFocused = async () => !!(await ctx.page.evaluate(() => document.activeElement?.closest('.monaco-editor')));
      await waitFor('the new editor to have the keyboard', editorFocused, 10_000);
      await leaveWindowAndReturn(ctx);
      assert(await editorFocused(), `after a window switch from another editor, the workbench's focus is on ${await workbenchActive(ctx)}`);
      assert(!(await (await transcript(ctx)).evaluate(() => document.hasFocus())), 'the transcript page took the keyboard from the other editor');
    },
  },
  {
    // Straight after an alt-held return the user moves the keyboard in the workbench (to the activity bar here), and it
    // stays there (SA-416): nothing in the page takes it back, with the title bar's Alt focus on (the default) or off
    // (`window.customMenuBarAltFocus`, where the late Alt release never moves the keyboard at all).
    name: 'window-return-then-workbench-focus',
    prompt: 'E2E move the keyboard in the workbench straight after a window switch',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const check = async (what) => {
        await (await transcript(ctx)).focus('#composer-input');
        await waitForKeyboard(ctx, () => transcript(ctx), 'the transcript page to have the keyboard', Date.now());
        let moved;
        await leaveWindowAndReturn(ctx, { altHeld: true, frame: () => transcript(ctx), afterRelease: async () => (moved = await focusActivityBar(ctx)) });
        assert(moved, `${what}: the activity bar did not take the keyboard straight after the return (${await workbenchActive(ctx)})`);
        await new Promise((r) => setTimeout(r, 800));
        const active = await workbenchActive(ctx);
        assert(await ctx.page.evaluate(() => !!document.activeElement?.closest('.part.activitybar')), `${what}: the keyboard moved to the activity bar went to ${active}`);
        assert(!(await (await transcript(ctx)).evaluate(() => document.hasFocus())), `${what}: the transcript page took the keyboard back from the activity bar`);
        const split = await splitButton(ctx);
        assert(split === 'Split Editor Right', `${what}: VS Code still thinks Alt is down, the split button is ${split}`);
      };
      await check('with the title bar taking Alt');
      await withMenuBarAltFocus(ctx, false, () => check('with window.customMenuBarAltFocus off'));
    },
  },
  {
    // An Alt release the page never saw pressed, where VS Code does not think Alt is down (SA-416): it must not become
    // a lone Alt press for VS Code, whose menu bar would then take the keyboard from the page. (A) after a return without
    // Alt held, as alt-tab back looks after leaving by a taskbar click; (A2) with no window switch at all; (B) Alt
    // pressed while the workbench had the keyboard, and the page given it while Alt is still down.
    name: 'alt-release-without-press',
    prompt: 'E2E an Alt release the page never saw pressed',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await frame.fill('#composer-input', 'Hello world');
      await watchWorkbenchAlt(ctx);
      const check = async (what, before) => {
        const f = await transcript(ctx);
        await f.evaluate(() => {
          const i = document.getElementById('composer-input');
          i.focus();
          i.setSelectionRange(2, 2);
        });
        await waitForKeyboard(ctx, () => transcript(ctx), 'the transcript page to have the keyboard', Date.now());
        const split = await splitButton(ctx);
        assert(split === 'Split Editor Right', `${what}: before, the split button is ${split}`);
        await ctx.page.evaluate(() => window.__e2eAlt.reset());
        await before();
        await ctx.page.keyboard.up('Alt');
        await new Promise((r) => setTimeout(r, 500));
        const seen = await ctx.page.evaluate(() => window.__e2eAlt.read());
        assert(seen.menubar.length === 0, `${what}: the menu bar took the keyboard: ${JSON.stringify(seen.menubar)}`);
        const after = await splitButton(ctx);
        assert(after === 'Split Editor Right', `${what}: VS Code thinks Alt is down, the split button is ${after}`);
        await boxHasKeyboard(ctx, what, [2, 2]);
        console.log(`    ${what}: Split Editor Down showed ${seen.down.length ? seen.down.map((ms) => `${ms.toFixed(1)} ms`).join(', ') : 'never'}`);
      };
      // Each case is checked even when one before it failed, so one run says which of them hold.
      const failed = [];
      const each = async (what, before) => {
        try {
          await check(what, before);
        } catch (err) {
          failed.push(err.message);
          if (/menubar/.test((await workbenchActive(ctx)) ?? '')) await ctx.page.keyboard.press('Escape');
        }
      };
      await each('(A) after a return without Alt', () => leaveWindowAndReturn(ctx, { frame: () => transcript(ctx) }));
      await each('(A2) with no window switch', async () => undefined);
      await each('(B) Alt pressed in the workbench', async () => {
        assert(await focusActivityBar(ctx), `the activity bar did not take the keyboard (${await workbenchActive(ctx)})`);
        await ctx.page.keyboard.down('Alt');
        await (await transcript(ctx)).focus('#composer-input');
        await waitFor('the page to take the keyboard with Alt down', async () => (await transcript(ctx)).evaluate(() => document.hasFocus()), 5_000);
        await new Promise((r) => setTimeout(r, 200));
      });
      assert(failed.length === 0, failed.join('; '));
    },
  },
];

/**
 * Records in the workbench, from `window.__e2eAlt.reset()` until `read()`: each time the title bar's menu takes the
 * keyboard, however briefly, and how long each spell of the split button showing its Alt command (Split Editor Down)
 * lasted, in ms. A spell still running at `read()` counts up to then.
 */
const watchWorkbenchAlt = (ctx) =>
  ctx.page.evaluate(() => {
    let menubar = [];
    let down = [];
    let since = null;
    const label = () => {
      for (const el of document.querySelectorAll('.editor-group-container.active .editor-actions .action-label')) {
        const m = /^Split Editor (Right|Down)/.exec(`${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.trim());
        if (m) return m[1];
      }
      return null;
    };
    const look = () => {
      const isDown = label() === 'Down';
      if (isDown && since === null) since = performance.now();
      else if (!isDown && since !== null) {
        down.push(performance.now() - since);
        since = null;
      }
    };
    document.addEventListener('focusin', (e) => e.target.closest?.('.menubar') && menubar.push(e.target.className), true);
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label', 'title', 'class'] });
    window.__e2eAlt = {
      reset() {
        menubar = [];
        down = [];
        since = null;
        look();
      },
      read() {
        look();
        return { menubar, down: since === null ? down : [...down, performance.now() - since] };
      },
    };
  });

/** Gives the keyboard to the activity bar's first item, as a click on it does; true once it has it. */
const focusActivityBar = (ctx) =>
  ctx.page.evaluate(() => {
    const item = document.querySelector('.part.activitybar li.action-item');
    item?.focus();
    return !!item && document.activeElement === item;
  });

/**
 * Runs `fn` with the user setting `window.customMenuBarAltFocus` at `value`, then removes it again. VS Code has read the
 * change once a lone Alt pressed in the transcript page focuses the menu bar or not, as the value says.
 */
async function withMenuBarAltFocus(ctx, value, fn) {
  const file = path.join(ctx.s.userData, 'User', 'settings.json');
  const set = async (v) => {
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    if (v === undefined) delete settings['window.customMenuBarAltFocus'];
    else settings['window.customMenuBarAltFocus'] = v;
    writeFileSync(file, JSON.stringify(settings, null, 2));
    const want = v ?? true;
    await waitFor(
      `VS Code to read window.customMenuBarAltFocus = ${want}`,
      async () => {
        await (await transcript(ctx)).focus('#composer-input');
        await ctx.page.keyboard.press('Alt');
        await new Promise((r) => setTimeout(r, 200));
        const menu = /menubar/.test((await workbenchActive(ctx)) ?? '');
        if (menu) await ctx.page.keyboard.press('Escape');
        return menu === want;
      },
      30_000,
      500,
    );
  };
  await set(value);
  try {
    await fn();
  } finally {
    await set(undefined);
  }
}

const SCENARIOS = [
  ...QUEUED_SCENARIOS,
  ...KEYBOARD_SCENARIOS,
  {
    name: 'paste-image',
    prompt: 'E2E paste an image into Chat here',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Three of 9 MB: each is under 10 MB, but the third would take the message past 25 MB, so it is refused with a
      // note. Both others are removed again before going on.
      const big = (name) => ({ name, type: 'image/png', bytes: 9 * 1024 * 1024 });
      await giveImages(frame, [big('big1.png'), big('big2.png'), big('big3.png')]);
      await waitFor('two big thumbnails', async () => (await thumbnails(ctx)).length === 2, 10_000);
      assert(/past 25 MB in all/.test(await composerNote(ctx)), `the note says "${await composerNote(ctx)}"`);
      await frame.click('#composer-images button[data-remove-image="0"]');
      await frame.click('#composer-images button[data-remove-image="0"]');
      await waitFor('no thumbnails', async () => (await thumbnails(ctx)).length === 0, 5_000);
      // Two pasted, one dropped: three thumbnails.
      await giveImages(frame, [
        { name: 'a.png', type: 'image/png', data: PNG },
        { name: 'b.png', type: 'image/png', data: PNG },
      ]);
      await waitFor('two thumbnails', async () => (await thumbnails(ctx)).length === 2, 5_000);
      assert((await thumbnails(ctx)).every((src) => src === `data:image/png;base64,${PNG}`), 'a thumbnail is not the pasted image');
      await giveImages(frame, [{ name: 'c.png', type: 'image/png', data: PNG }], 'drop');
      await waitFor('the dropped image as a third thumbnail', async () => (await thumbnails(ctx)).length === 3, 5_000);
      // A type the API does not take is refused with a note, and nothing is added.
      await giveImages(frame, [{ name: 'd.bmp', type: 'image/bmp', data: PNG }]);
      await waitFor('the note refusing the BMP', async () => /BMP images can't be sent/.test(await composerNote(ctx)), 5_000);
      assert((await thumbnails(ctx)).length === 3, 'the BMP was added');
      // Remove takes one off.
      await frame.click('#composer-images button[data-remove-image="0"]');
      await waitFor('two thumbnails after Remove', async () => (await thumbnails(ctx)).length === 2, 5_000);
      assert(!(await composerNote(ctx)), 'the note stayed after Remove');
      await send(frame, 'What is in these pictures?');
      const start = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === 'What is in these pictures?', 30_000);
      assert(JSON.stringify(start.images) === JSON.stringify([{ mediaType: 'image/png', bytes: PNG_BYTES }, { mediaType: 'image/png', bytes: PNG_BYTES }]), `Claude got ${JSON.stringify(start.images)}`);
      await waitFor('the thumbnails to clear once sent', async () => (await thumbnails(ctx)).length === 0, 5_000);
      assert((await composerText(ctx)) === '', 'the box kept the text');
      // The log has the image blocks: the logged prompt shows them as thumbnails, loaded once in view.
      await waitFor('the prompt in the logged conversation', () => logged(ctx, 'What is in these pictures?'), 30_000);
      await waitFor('two loaded thumbnails under the logged prompt', async () => {
        const srcs = await promptThumbnails(ctx);
        return srcs.length === 2 && srcs.every((src) => src === `data:image/png;base64,${PNG}`);
      }, 15_000);
      assert(!(await logged(ctx, '[2 images]')), 'the placeholder showed beside the thumbnails');
      // A click opens one full size over the page; Escape closes it, and so does a click on it.
      const page = await transcript(ctx);
      const thumbs = page.locator('.msg.user .prompt-image.loaded');
      await thumbs.nth(0).click();
      await waitFor('the image full size', async () => (await overlayImage(ctx)) === `data:image/png;base64,${PNG}`, 5_000);
      await page.press('.image-overlay', 'Escape');
      await waitFor('Escape to close the full-size image', async () => (await overlayImage(ctx)) === null, 5_000);
      await thumbs.nth(1).click();
      await waitFor('the second image full size', async () => (await overlayImage(ctx)) === `data:image/png;base64,${PNG}`, 5_000);
      await page.click('.image-overlay');
      await waitFor('a click to close the full-size image', async () => (await overlayImage(ctx)) === null, 5_000);
    },
  },
  {
    // SA-763: Enter before a pasted image is read. The message waits for it, with and without a send pending before it,
    // and is not sent without it when it cannot be read.
    name: 'image-read-after-enter',
    prompt: 'E2E press Enter before a pasted image is read',
    async run(ctx) {
      const png = [{ name: 'a.png', type: 'image/png', data: PNG }];
      const one = [{ mediaType: 'image/png', bytes: PNG_BYTES }];
      const first = 'First with a slow image, quick reply.';
      const second = 'Second with the later image, quick reply.';
      const third = 'Third with no image, quick reply.';
      const fourth = 'Fourth with a slow image, quick reply.';
      const lost = 'Its image cannot be read.';
      const behind = 'Typed behind it.';
      const turns = () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start');
      const frame = await openTranscript(ctx);
      await chatHere(frame);

      // Enter while the image is read: nothing goes yet. An image added after Enter stays in the box for the next one.
      await holdReads(ctx);
      await giveImages(await transcript(ctx), png);
      await send(await transcript(ctx), first);
      await waitFor('the first to wait for its image', async () => /its images are read/.test(await composerNote(ctx)), 5_000);
      assert(/First with a slow image.*1 image/.test((await waitingInPage(ctx))[0] || ''), `waiting in the page: ${JSON.stringify(await waitingInPage(ctx))}`);
      assert((await composerText(ctx)) === '', `the box holds "${await composerText(ctx)}" while the first waits`);
      await giveImages(await transcript(ctx), png);
      assert(/its images are read/.test(await composerNote(ctx)), `the note says "${await composerNote(ctx)}" after the later image`);
      assert(!turns().length, 'the first was sent without its image');
      assert((await releaseReads(ctx)) === 2, 'two reads were not held');
      const start = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === first, 30_000);
      assert(JSON.stringify(start.images) === JSON.stringify(one), `Claude got ${JSON.stringify(start.images)} with the first`);
      await waitFor('the first to leave the page', async () => !(await waitingInPage(ctx)).length && !(await composerNote(ctx)), 5_000);
      await waitFor('the later image in the box', async () => (await thumbnails(ctx)).length === 1, 5_000);
      await send(await transcript(ctx), second);
      const next = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === second, 30_000);
      assert(JSON.stringify(next.images) === JSON.stringify(one), `Claude got ${JSON.stringify(next.images)} with the second`);
      await waitFor('the second to leave the box', async () => (await composerText(ctx)) === '' && !(await thumbnails(ctx)).length, 5_000);

      // The same behind a send not taken yet: once that one is taken, it still waits for its image.
      await holdSent(ctx);
      await send(await transcript(ctx), third);
      await waitFor('the extension to take the third', async () => (await heldSent(ctx)) === 1, 15_000);
      await holdReads(ctx);
      await giveImages(await transcript(ctx), png);
      await send(await transcript(ctx), fourth);
      await waitFor('the fourth to wait for the third', async () => /message before it is taken/.test(await composerNote(ctx)), 5_000);
      assert((await releaseSent(ctx)) === 1, 'no sent message was held for the third');
      await waitFor('the fourth to wait for its image', async () => /its images are read/.test(await composerNote(ctx)), 5_000);
      assert((await waitingInPage(ctx)).length === 1, 'the fourth left the page without its image');
      assert((await releaseReads(ctx)) === 1, 'no read was held for the fourth');
      const last = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === fourth, 30_000);
      assert(JSON.stringify(last.images) === JSON.stringify(one), `Claude got ${JSON.stringify(last.images)} with the fourth`);
      await waitFor('the fourth to leave the page', async () => !(await waitingInPage(ctx)).length, 5_000);

      // An image that cannot be read: the message and the one behind it are back in the box, unsent, and the note says why.
      await holdReads(ctx);
      await giveImages(await transcript(ctx), png);
      await send(await transcript(ctx), lost);
      await send(await transcript(ctx), behind);
      await waitFor('both to wait', async () => (await waitingInPage(ctx)).length === 2, 5_000);
      assert((await releaseReads(ctx, { fail: true })) === 1, 'no read was held for the last');
      await waitFor('both back in the box', async () => (await composerText(ctx)) === `${lost}\n\n${behind}`, 5_000);
      assert(/^Not sent, as an image could not be read/.test(await composerNote(ctx)), `the note says "${await composerNote(ctx)}"`);
      assert(!(await waitingInPage(ctx)).length && !(await thumbnails(ctx)).length, 'something still waits, or an image showed');
      await new Promise((r) => setTimeout(r, 1_000));
      const sent = turns().map((e) => e.text);
      assert(JSON.stringify(sent) === JSON.stringify([first, second, third, fourth]), `the turns were ${JSON.stringify(sent)}`);
      await (await transcript(ctx)).fill('#composer-input', '');

      // The same behind a send not taken yet, alone and with another message queued between: the note stays as those
      // before it are taken, so the message in the box is not left there with nothing saying why.
      const fifth = 'Fifth with no image, quick reply.';
      const sixth = 'Sixth with no image, quick reply.';
      const between = 'Seventh queued between, quick reply.';
      for (const [ahead, mid] of [[fifth, ''], [sixth, between]]) {
        await holdSent(ctx);
        await send(await transcript(ctx), ahead);
        await waitFor(`the extension to take "${ahead}"`, async () => (await heldSent(ctx)) === 1, 15_000);
        if (mid) await send(await transcript(ctx), mid);
        await holdReads(ctx);
        await giveImages(await transcript(ctx), png);
        await send(await transcript(ctx), lost);
        await waitFor('it to wait behind the one before', async () => (await waitingInPage(ctx)).some((t) => t.includes(lost)) && /queued/i.test(await composerNote(ctx)), 5_000);
        assert((await releaseReads(ctx, { fail: true })) === 1, `no read was held behind "${ahead}"`);
        await waitFor('it back in the box', async () => (await composerText(ctx)) === lost, 5_000);
        assert((await releaseSent(ctx)) === 1, `no sent message was held for "${ahead}"`);
        await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === (mid || ahead), 30_000);
        await waitFor('the page to be done with those before it', async () => !(await waitingInPage(ctx)).length, 5_000);
        await new Promise((r) => setTimeout(r, 1_000));
        assert(/^Not sent, as an image could not be read/.test(await composerNote(ctx)), `the note says "${await composerNote(ctx)}" once "${mid || ahead}" was taken`);
        assert((await composerText(ctx)) === lost, `the box holds "${await composerText(ctx)}"`);
        assert(!turns().some((e) => e.text === lost), 'it was sent without its image');
        if (!mid) await (await transcript(ctx)).fill('#composer-input', '');
      }
      // Sent again as it is, it goes, and the note with it.
      await (await transcript(ctx)).press('#composer-input', 'Enter');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === lost, 30_000);
      await waitFor('the note to go', async () => !(await composerNote(ctx)) && (await composerText(ctx)) === '', 5_000);
    },
  },
  {
    // SA-226: Excel's cells pasted with Ctrl+V go in as text, though the clipboard holds a picture of them too; a
    // picture alone (a screenshot) is still taken as an image.
    name: 'paste-text-beside-image',
    prompt: 'E2E paste cells copied from Excel',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const pasted = await ctrlV(ctx, EXCEL_CLIP);
      assert(pasted.types.includes('text/plain') &&pasted.files.includes('image/png'), `the paste carried ${JSON.stringify(pasted)}: it should have text and a picture`);
      await waitFor('the cells in the box as text', async () => (await composerText(ctx)) === CELLS_IN_BOX, 5_000);
      assert((await thumbnails(ctx)).length === 0, 'the picture of the cells was attached as well');
      assert(!(await composerNote(ctx)), `a note showed: "${await composerNote(ctx)}"`);
      // A picture with no text: attached, and the box keeps its text.
      const image = await ctrlV(ctx, { png: PNG });
      assert(!image.types.includes('text/plain'), `the image-only clipboard carried ${JSON.stringify(image)}`);
      await waitFor('the picture as a thumbnail', async () => (await thumbnails(ctx)).length === 1, 5_000);
      assert((await composerText(ctx)) === CELLS_IN_BOX, `the box holds ${JSON.stringify(await composerText(ctx))}`);
    },
  },
  {
    // SA-226: the message box's right-click menu has Paste as Plain Text after VS Code's Paste. It puts the clipboard's
    // text at the cursor, replacing a selection, and never the picture beside it. The transcript, the sidebar's cards
    // and the Command Palette do not offer it.
    name: 'paste-plain-text-menu',
    prompt: 'E2E Paste as Plain Text from the message box menu',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await excelClipboard(ctx);
      const box = () => frame.$eval('#composer-input', (el) => ({ height: el.offsetHeight, send: !document.getElementById('composer-send').disabled }));
      const empty = await box();
      assert(!empty.send, 'Send is on with an empty box');
      // Into the empty box: the text, as typing it would (Send comes on, the box grows to its two lines).
      await pastePlainTextFromMenu(ctx, { text: '', select: [0, 0], want: CELLS_IN_BOX, what: 'the cells in the box as text' });
      const filled = await box();
      assert(filled.send && filled.height > empty.height, `after the paste the box is ${JSON.stringify(filled)}, before ${JSON.stringify(empty)}`);
      assert((await thumbnails(ctx)).length === 0, 'the picture was attached');
      // Over a selection: it replaces it, and the cursor ends after the text.
      await frame.fill('#composer-input', 'Before CUT after');
      const cut = 'Before '.length;
      await pastePlainTextFromMenu(ctx, { text: 'Before CUT after', select: [cut, cut + 3], want: `Before ${CELLS_IN_BOX} after`, what: 'the selection replaced' });
      const caret = await frame.$eval('#composer-input', (el) => [el.selectionStart, el.selectionEnd]);
      assert(caret[0] === `Before ${CELLS_IN_BOX}`.length && caret[1] === caret[0], `the cursor is at ${JSON.stringify(caret)}`);
      assert((await thumbnails(ctx)).length === 0, 'the picture was attached');
      // Not on the transcript itself.
      const body = await rightClickRows(ctx, frame, '.msg.user');
      await closeMenu(ctx);
      assert(!body.includes('Paste as Plain Text'), `the transcript's menu is ${JSON.stringify(body)}`);
      // Not on a sidebar card.
      const card = await rightClickRows(ctx, await sidebar(ctx), `.card[data-id$=":${ctx.id}"]`);
      await closeMenu(ctx);
      assert(card.includes('Resume Session') && !card.includes('Paste as Plain Text'), `the card's menu is ${JSON.stringify(card)}`);
      // Not in the Command Palette, which does list SessionsAI's other commands for the same words.
      await openCommandPalette(ctx.page);
      await ctx.page.keyboard.type('SessionsAI: P');
      const permission = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: 'Permission Mode for New Chats' }).first();
      await permission.waitFor({ state: 'visible', timeout: 10_000 });
      const rows = await quickPickRows(ctx.page);
      await ctx.page.keyboard.press('Escape');
      assert(!rows.some((r) => /Paste as Plain Text/.test(r.text)), `the palette lists ${JSON.stringify(rows.map((r) => r.text))}`);
    },
  },
  // ---------- the agent vault server (SA-430) ----------
  {
    name: 'vault-server-chat-here',
    prompt: 'E2E chat with the agent vault server',
    run: (ctx) =>
      withAgentVault(ctx, async (dir) => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Say ok, quick reply.');
        const start = await waitEvent(ctx.s, ctx.id, 'start');
        // Inline JSON, first on the line: `--mcp-config` is variadic.
        assert(start.args[0] === '--mcp-config' && start.args[1].trim().startsWith('{'), `the chat started with ${JSON.stringify(start.args.slice(0, 3))}`);
        assert(!start.args.includes('--strict-mcp-config'), 'the chat was started with --strict-mcp-config');
        assertVaultEntry(start.mcpConfig, dir, 'Chat here');
        await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
        // Session details names the bundled server's version and build.
        const manifest = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'vendor', 'vault', 'embed-manifest.json'), 'utf8'));
        await openSide(ctx);
        const row = async () => (await transcript(ctx)).$eval('#side-body', (b) => b.querySelector('details[data-section="vault"] .side-row')?.textContent ?? '').catch(() => '');
        await waitFor('the Agent vault row in Session details', async () => (await row()).includes(`Bundled vault server ${manifest.version} (${manifest.sha.slice(0, 7)})`), 20_000);
        assert((await row()).includes(dir), `the row does not name the vault folder: ${await row()}`);
      }),
  },
  {
    name: 'vault-server-off',
    prompt: 'E2E chat with the agent vault server off',
    run: (ctx) =>
      withAgentVault(
        ctx,
        async () => {
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          await send(frame, 'Say ok, quick reply.');
          const start = await waitEvent(ctx.s, ctx.id, 'start');
          assert(!start.args.includes('--mcp-config') && !start.mcpConfig, `the chat got --mcp-config with the switch off: ${JSON.stringify(start.args.slice(0, 3))}`);
          await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
        },
        { on: false },
      ),
  },
  {
    name: 'vault-server-not-a-vault',
    prompt: 'E2E chat when the agent vault folder is not a vault',
    async run(ctx) {
      // SessionsAI activates only when one of its views or commands is used, and the warning comes from its listener
      // for setting changes. Run first in a window (`--only`), the switch went on before the extension was active, so
      // nothing heard it (SA-448). Opening the sidebar activates it, as an earlier scenario in an area run already has.
      await sidebar(ctx);
      // VS Code takes a warning toast away after 12 s of the window having focus, so by the end of a slow chat turn the
      // one shown may be gone (SA-466). The warnings are counted as their toasts come in, then, not as the end shows them.
      await ctx.page.evaluate(() => {
        const toasts = () => [...document.querySelectorAll('.notifications-toasts .notification-toast')];
        const before = new Set(toasts());
        const seen = new Set();
        const look = () => {
          for (const t of toasts()) {
            if (!before.has(t) && /did not give its sessions the agent vault server.*is not a vault/s.test(t.textContent || '')) seen.add(t);
          }
        };
        const watch = new MutationObserver(look);
        watch.observe(document.body, { subtree: true, childList: true, characterData: true });
        window.__e2eNotVaultToasts = { seen, watch };
      });
      const warned = () => ctx.page.evaluate(() => window.__e2eNotVaultToasts.seen.size);
      try {
        await withAgentVault(
          ctx,
          async (dir) => {
            // The switch went on with the folder already set: the extension said why, once.
            await waitFor('the warning that the folder is not a vault', async () => (await warned()) > 0, 10_000);
            const frame = await openTranscript(ctx);
            await chatHere(frame);
            await send(frame, 'Say ok quickly.');
            const start = await waitEvent(ctx.s, ctx.id, 'start');
            assert(!start.args.includes('--mcp-config'), `the chat got --mcp-config for ${dir}, which is not a vault`);
            await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
            const times = await warned();
            assert(times === 1, `the warning showed ${times} times`);
          },
          { vault: false },
        );
      } finally {
        await ctx.page.evaluate(() => window.__e2eNotVaultToasts?.watch.disconnect()).catch(() => undefined);
      }
    },
  },
  {
    name: 'stream',
    prompt: 'E2E stream a reply',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Tell me twelve lines.');
      await waitEvent(ctx.s, ctx.id, 'start');
      await midReply(ctx);
      assert(!(await liveText(ctx)).includes(LAST_LINE), 'the whole reply showed at once instead of streaming in');
      await waitFor('the finished reply in the logged conversation', () => logged(ctx, LAST_LINE), 30_000);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)));
      await waitFor('the pending part to empty', async () => !(await liveText(ctx)).includes(LAST_LINE));
    },
  },
  {
    name: 'todo-panel',
    prompt: 'E2E follow the to-do list',
    async run(ctx) {
      /** The to-do panel above the chat bar as the page shows it. */
      const panel = async () =>
        (await transcript(ctx)).evaluate(() => {
          const el = document.getElementById('chat-todos');
          const list = el?.querySelector('.todos-list');
          return el
            ? {
                hidden: el.hidden || getComputedStyle(el).display === 'none',
                folded: el.classList.contains('folded'),
                listShown: !!list && getComputedStyle(list).display !== 'none',
                head: el.querySelector('.todos-head')?.textContent || '',
                items: [...el.querySelectorAll('.todos-list li')].map((li) => `${li.className.replace('todo ', '')}: ${li.textContent}`),
              }
            : null;
        });
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const before = await panel();
      assert(before && before.hidden, `the to-do panel showed before there was a list: ${JSON.stringify(before)}`);
      // Held after each list, so each is still the newest when the scenario looks, however slow the window: unheld,
      // the lists came 1.5 s apart and a slow window saw the turn end before the second (SA-470).
      await send(frame, 'Work through a todo list, until released.');
      await waitFor('the first list in the panel', async () => {
        const p = await panel();
        return !p.hidden && /0 of 3 done/.test(p.head);
      }, 20_000);
      let p = await panel();
      assert(/Read the notes/.test(p.head), `the head says "${p.head}", not what Claude is on`);
      assert(
        JSON.stringify(p.items) === JSON.stringify(['active: Read the notes', 'pending: Write the summary', 'pending: Check the summary']),
        `the list is ${JSON.stringify(p.items)}`,
      );
      // Folded, it stays folded through the next update, which redraws the page (a tool call in the log).
      await click(ctx, '#chat-todos .todos-head');
      await waitFor('the list to fold away', async () => {
        const q = await panel();
        return q.folded && !q.listShown && !q.hidden;
      }, 5_000);
      await releaseReply(ctx);
      await waitFor('the second list', async () => /1 of 3 done/.test((await panel()).head), 15_000);
      p = await panel();
      assert(p.folded && !p.listShown, `the update unfolded the list: ${JSON.stringify(p)}`);
      assert(/Write the summary/.test(p.head), `the head says "${p.head}"`);
      await click(ctx, '#chat-todos .todos-head');
      await waitFor('the list to unfold', async () => (await panel()).listShown, 5_000);
      p = await panel();
      assert(p.items[0] === 'done: Read the notes' && p.items[1] === 'active: Write the summary', `the list is ${JSON.stringify(p.items)}`);
      // All done: shown while the turn runs, then hidden once it is over.
      await releaseReply(ctx);
      await waitFor('every item done', async () => /3 of 3 done/.test((await panel()).head), 15_000);
      assert((await panel())?.hidden === false, 'the finished list hid while the turn still ran');
      await releaseReply(ctx);
      await waitFor('the finished list to hide once the turn is over', async () => (await panel()).hidden, 20_000);
      assert(/^Ready/.test(await chatState(ctx)), `the chat bar says "${await chatState(ctx)}"`);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'todo-write').length === 3, 'the stand-in did not write three lists');
    },
  },
  {
    name: 'foreground-subagent-card',
    prompt: 'E2E a foreground subagent runs',
    async run(ctx) {
      /** The logged subagent card and its Agent call's row, as the page shows them. */
      const shown = async () =>
        (await transcript(ctx)).evaluate(() => {
          const card = [...document.querySelectorAll('.conversation .msg.subagent')].find((m) => (m.textContent || '').includes('Count the stand-in notes'));
          const row = [...document.querySelectorAll('.conversation details.tool')].find((d) => (d.querySelector('.tool-hint')?.textContent || '').includes('Count the stand-in notes'));
          return {
            card: !!card,
            running: card?.querySelector('.subagent-reply.running')?.textContent || '',
            pill: !!card?.querySelector('.pill.subagent-pill.running'),
            none: card?.querySelector('.subagent-reply.none')?.textContent || '',
            reply: card?.querySelector('.subagent-reply .md')?.textContent || '',
            row: row?.querySelector('.status')?.getAttribute('data-tip') || '',
            model: card?.querySelector('.msg-meta .subagent-model')?.textContent || '',
            modelTip: card?.querySelector('.msg-meta .subagent-model')?.getAttribute('data-tip') || '',
            metaTop: (() => {
              // The model sits on the speaker line, on one line with the name: every part centred on one height.
              const parts = [...(card?.querySelector('.msg-meta')?.children ?? [])].map((c) => c.getBoundingClientRect());
              const mids = parts.map((r) => r.top + r.height / 2);
              return mids.length ? Math.max(...mids) - Math.min(...mids) : -1;
            })(),
          };
        });
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a foreground subagent to count the notes.');
      await waitEvent(ctx.s, ctx.id, 'subagent-running');
      // Mid-turn, before the main log has the call's result: the card says it runs, with its step, and the row agrees.
      await waitFor('the card to show the subagent running', async () => /^Running/.test((await shown()).running), 15_000);
      await waitFor('the card to show the subagent on its Bash step', async () => (await shown()).running === 'Running · Bash: wc -l stand-in-notes.txt', 15_000);
      let s = await shown();
      assert(s.pill, `the card has no running pill: ${JSON.stringify(s)}`);
      assert(!s.none, `the running card says "${s.none}"`);
      assert(s.row === 'Running', `the Agent row's status is "${s.row}" while the subagent runs`);
      // SA-278: the model and effort its own log records, in short on the speaker line, the full names on hover.
      assert(s.model === 'Sonnet · low', `the running card's model and effort read "${s.model}": ${JSON.stringify(s)}`);
      assert(s.modelTip === 'Model: claude-sonnet-5-5 · Effort: low (its latest request)', `the model's tooltip reads "${s.modelTip}"`);
      assert(s.metaTop >= 0 && s.metaTop <= 4, `the speaker line is not one line: ${JSON.stringify(s)}`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'subagent-done'), 'the subagent was done before the card was checked');
      // Its result arrives: the card shows the reply, the row its tick.
      await waitEvent(ctx.s, ctx.id, 'subagent-done');
      await waitFor('the reply on the card', async () => (await shown()).reply.includes('The stand-in notes have three lines.'), 15_000);
      s = await shown();
      assert(!s.running && !s.pill && !s.none, `the finished card still says it runs, or no reply: ${JSON.stringify(s)}`);
      assert(s.model === 'Sonnet · low', `the finished card's model and effort read "${s.model}"`);
      await waitFor('the Agent row to show its result', async () => (await shown()).row === 'Succeeded', 10_000);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 20_000);
    },
  },
  {
    // SA-233: a foreground subagent reports through SubagentHandback. Its report reaches the main thread as a message
    // Claude Code replays as its own, and the turn goes on. A message queued meanwhile stays queued until the turn ends.
    name: 'subagent-handback-keeps-turn-running',
    prompt: 'E2E a foreground subagent hands back mid-turn',
    async run(ctx) {
      const queued = 'Then tell me what it found.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a foreground subagent that hands back its report.');
      await waitEvent(ctx.s, ctx.id, 'subagent-running');
      await send(await transcript(ctx), queued);
      await waitFor('the message to show as queued', async () => (await queuedShown(ctx)).some((t) => t.includes(queued)), 5_000);
      // The report comes back mid-turn, and the turn carries on with a tool call.
      await waitEvent(ctx.s, ctx.id, 'handback', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'after-handback-tool', undefined, 5_000);
      // Past a log read (1.5 s after a change), which is where a misplaced replay would have shown.
      await new Promise((r) => setTimeout(r, 1_800));
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-end'), 'the turn ended before the checks: the stand-in tool is too quick for them');
      assert((await queuedShown(ctx)).some((t) => t.includes(queued)), `the queued message no longer shows as queued after the hand-back: ${JSON.stringify(await queuedShown(ctx))}`);
      assert(!(await liveText(ctx)).includes('agent-message'), 'the hand-back shows as a message of the user');
      assert(await (await transcript(ctx)).isVisible('#chat-stop'), 'Stop is hidden while the turn runs');
      assert(/working… 1 queued/.test(await chatState(ctx)), `the chat bar says "${await chatState(ctx)}"`);
      assert((await sendLabel(ctx)) === 'Queue', `the Send button reads "${await sendLabel(ctx)}", not Queue`);
      // Only the turn's end sends the queued message, as a turn of its own, and shows it once.
      const start = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === queued, 30_000);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end' && e.i < start.i).length === 1, 'the queued message went before the turn ended');
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 30_000);
      await waitFor('the queued message to show once', async () => (await userBubbles(ctx, queued)) === 1, 15_000);
    },
  },
  {
    // SA-233: a background agent reports back after the turn that started it has ended. Claude Code starts a turn of its
    // own for the report; the chat shows it running, and a message typed meanwhile waits for it.
    name: 'background-agent-handback-turn-runs',
    prompt: 'E2E a background agent reports back between turns',
    async run(ctx) {
      const typed = 'What did it find?';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // The report's turn holds after its first line until released (SA-466): unheld, it ran about 2 s, and in a slow
      // window it had ended before the message below was typed, which then went at once and never showed as queued.
      await send(frame, 'Start a background agent to count the notes until released.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await waitFor('the chat to be ready after the first turn', async () => /^Ready/.test(await chatState(ctx)), 10_000);
      await waitEvent(ctx.s, ctx.id, 'handback-turn-start', undefined, 15_000);
      await waitFor('Stop to show for the turn Claude Code started', async () => (await transcript(ctx)).isVisible('#chat-stop'), 5_000);
      assert(/working…/.test(await chatState(ctx)), `the chat bar says "${await chatState(ctx)}"`);
      // The first turn's Agent call is the log's first tool call, which changes the page's shape, so the log read after
      // it draws the page anew, in a slow window as this message is typed; one typed then can be lost, hence sendChecked.
      await sendChecked(ctx, typed);
      await waitFor('the message to show as queued', async () => (await queuedShown(ctx)).some((t) => t.includes(typed)), 5_000);
      assert(!(await liveText(ctx)).includes('agent-message'), 'the report shows as a message of the user');
      await releaseReply(ctx);
      // It goes once that turn has ended, as a turn of its own.
      const start = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === typed, 30_000);
      const ends = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end' && e.i < start.i).length;
      assert(ends === 2, `${ends} turns had ended before the message went, not 2`);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 30_000);
      await waitFor('the typed message to show once', async () => (await userBubbles(ctx, typed)) === 1, 15_000);
    },
  },
  {
    // SA-899: a background agent's card says how the agent stands, and shows a reply only once it has replied.
    name: 'background-agent-card-states',
    prompt: 'E2E how background agents stand',
    files: stateFiles,
    async run(ctx) {
      const { works, waits } = STATE_AGENTS;
      const live = launchStateAgents(ctx);
      try {
        await openTranscript(ctx);
        await waitFor('the card to say that its agent runs', async () => (await agentCard(ctx, works.description)).says === 'Running in the background.', 15_000);
        let card = await agentCard(ctx, works.description);
        assert(/running$/.test(card.pill) && !card.reply && card.oneLine, `the running agent's card: ${JSON.stringify(card)}`);
        card = await agentCard(ctx, waits.description);
        assert(/waiting$/.test(card.pill) && card.says === 'Waiting on its own background work.' && !card.reply && card.oneLine, `the waiting agent's card: ${JSON.stringify(card)}`);
        live.reply('The notes name three changes.');
        await waitFor('its reply on the card', async () => (await agentCard(ctx, works.description)).reply === 'The notes name three changes.', 15_000);
        card = await agentCard(ctx, works.description);
        assert(!/running|waiting|unfinished|background/.test(card.pill) && !card.says, `the finished agent's card: ${JSON.stringify(card)}`);
        live.exit();
        await waitFor('the waiting one to say that it did not finish', async () => (await agentCard(ctx, waits.description)).says === "Didn't finish, so there is no reply.", 15_000);
        card = await agentCard(ctx, waits.description);
        assert(/unfinished$/.test(card.pill) && !card.reply && card.oneLine, `the unfinished agent's card: ${JSON.stringify(card)}`);
        assert((await agentCard(ctx, works.description)).reply === 'The notes name three changes.', 'the reply went with the terminal');
      } finally {
        live.exit();
      }
    },
  },
  {
    // SA-892: a background subagent's card stays when the turn ends, and while another message is answered.
    name: 'background-agent-card-outlives-turn',
    prompt: 'E2E a background agent asks and the turn ends',
    async run(ctx) {
      const allow = `${WAITING_CARD} button[data-perm="allow"]`;
      await chatHere(await openTranscript(ctx));
      await send(await transcript(ctx), 'Start a background agent that asks.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'agent-asked');
      await waitFor('the turn to end', () => turnEnds(ctx) === 1, 20_000);
      await waitInTranscript(ctx, allow, "the subagent's card");
      await waitFor('the bar to wait for the answer, with no turn', async () => /^Waiting for your answer/.test(await chatState(ctx)), 5_000);
      await waitFor('Stop to go with the turn', async () => !(await (await transcript(ctx)).isVisible('#chat-stop')), 5_000);
      await sendChecked(ctx, 'Meanwhile, quick reply.');
      await waitFor('the message to be answered', () => turnEnds(ctx) === 2, 30_000);
      await waitFor('the message in the logged conversation', () => logged(ctx, 'Meanwhile, quick reply.'), 15_000);
      assert(await (await transcript(ctx)).$(allow), 'the card went with the turn');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'agent-answered'), 'the subagent was answered by itself');
      await click(ctx, allow);
      const answer = await waitEvent(ctx.s, ctx.id, 'agent-answered', undefined, 10_000);
      assert(answer.behavior === 'allow' && answer.agentId === agentId, `the subagent got ${JSON.stringify(answer)}`);
      await waitEvent(ctx.s, ctx.id, 'handback-turn-start', undefined, 10_000);
      await waitFor('its report to be answered', () => turnEnds(ctx) === 3, 20_000);
      await waitFor('the chat to be ready, with no card', async () => /^Ready/.test(await chatState(ctx)) && !(await (await transcript(ctx)).$('#chat-live .chat-permission')), 15_000);
    },
  },
  {
    // SA-892: the same for a fork's question card, which is answered once the turn is over.
    name: 'background-fork-question-outlives-turn',
    prompt: 'E2E a background fork asks and the turn ends',
    async run(ctx) {
      await chatHere(await openTranscript(ctx));
      await send(await transcript(ctx), 'Start a background fork that asks.');
      await waitEvent(ctx.s, ctx.id, 'agent-asked');
      await waitFor('the turn to end', () => turnEnds(ctx) === 1, 20_000);
      await waitInTranscript(ctx, `${ASK_CARD} [data-ask="submit"]`, "the fork's question card");
      await waitFor('the bar to wait for the answer, with no turn', async () => /^Waiting for your answer/.test(await chatState(ctx)), 5_000);
      await click(ctx, `${ASK_CARD} .ask-q[data-q="0"] input[data-ask-option][value="1"]`);
      await click(ctx, `${ASK_CARD} [data-ask="submit"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'agent-answered', undefined, 10_000);
      assert(answer.behavior === 'allow' && answer.answers?.['Which colour should the label be?'] === 'Blue', `the fork got ${JSON.stringify(answer)}`);
      await waitFor('its report to be answered', () => turnEnds(ctx) === 2, 20_000);
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 15_000);
    },
  },
  {
    // SA-279: a running background subagent is sent a message from its own run's view. The main session passes it on
    // with SendMessage, and the subagent's reply shows in that view.
    name: 'subagent-message-send',
    prompt: 'E2E a message for a running background subagent',
    async run(ctx) {
      const typed = 'Also count the "blank" lines.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await openRun(ctx, agentId);
      await waitFor('the run\'s box to take a message', async () => !(await runBox(ctx, agentId)).disabled, 15_000);
      let box = await runBox(ctx, agentId);
      assert(/goes through the main session/.test(box.help) && /costs the main session a short turn/.test(box.help), `the help says "${box.help}"`);
      assert(!box.reason, `the box gives a reason while it can send: "${box.reason}"`);
      assert(box.sendDisabled, 'Send is offered with nothing typed');
      const run = await runFrame(ctx, agentId);
      await run.fill('#run-message-input', typed);
      await run.press('#run-message-input', 'Enter');
      // The main session gets a client-composed turn naming the agent, and passes the text on word for word.
      const relay = await waitEvent(ctx.s, ctx.id, 'relay', undefined, 15_000);
      assert(relay.to === agentId && relay.message === typed && relay.delivered, `the relay was ${JSON.stringify(relay)}`);
      const turn = events(ctx.s, ctx.id).find((e) => e.event === 'turn-start' && e.composed && e.text.includes(typed));
      assert(turn, 'the relay turn was not sent as client-composed');
      await waitFor('the box to empty and say it went', async () => {
        const b = await runBox(ctx, agentId);
        return !b.value && /passes it on/.test(b.status);
      }, 10_000);
      // The subagent takes it in at its next step, and both show in its own view.
      await waitEvent(ctx.s, ctx.id, 'subagent-got-message', (e) => e.agentId === agentId && e.text === typed, 15_000);
      await waitFor('the passed-on message and the reply in the run', async () =>
        (await runFrame(ctx, agentId)).evaluate((t) => {
          const msg = [...document.querySelectorAll('.conversation .msg.user')].find((m) => (m.textContent || '').includes(t));
          return !!msg?.querySelector('.pill.relayed') && (document.querySelector('.conversation')?.textContent || '').includes(`Got your message: ${t}`);
        }, typed),
      15_000);
      box = await runBox(ctx, agentId);
      assert(!box.disabled, 'the box went off while the subagent still runs');
    },
  },
  {
    // SA-279 (was SA-284): a message for a subagent queued behind a running main turn, and Stop pressed there. The main
    // message box does not get the relay's wrapper; the run's view says it was not sent, with its text back in its box.
    name: 'subagent-message-stopped',
    prompt: 'E2E a queued message for a subagent, then Stop',
    async run(ctx) {
      const typed = 'Skip the "draft" notes.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      // A main turn that holds on a permission card, so a message sent now waits in the queue. The first turn's Agent
      // call is the log's first tool call, which changes the page's shape, so the log read after it draws the page anew;
      // a message typed as that happens was lost (SA-466), so it goes with sendChecked.
      await sendChecked(ctx, 'Run a command that needs permission.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked', undefined, 15_000);
      await openRun(ctx, agentId);
      await waitFor('the run\'s box to take a message', async () => !(await runBox(ctx, agentId)).disabled, 15_000);
      const run = await runFrame(ctx, agentId);
      await run.fill('#run-message-input', typed);
      await run.press('#run-message-input', 'Enter');
      await waitFor('the box to say it went to the main session', async () => /passes it on/.test((await runBox(ctx, agentId)).status), 10_000);
      await (await runFrame(ctx, agentId)).click('.topbar [data-cmd="openParent"]');
      await waitFor('the relay to wait in the main queue', async () => /message-for-subagent|Pass the message below/.test(await liveText(ctx)), 10_000);
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'interrupt', undefined, 5_000);
      await waitFor('the chat bar to leave the turn', async () => !/Waiting for your answer/.test(await chatState(ctx)), 10_000);
      const main = await composerText(ctx);
      assert(!/message-for-subagent|Pass the message below|Skip the/.test(main), `the main box got the relay: "${main}"`);
      await openRun(ctx, agentId);
      await waitFor('the run\'s view to say it was not sent, with its text back', async () => {
        const b = await runBox(ctx, agentId);
        return b.value === typed && /^Not sent: the main session was stopped/.test(b.status);
      }, 10_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'relay'), 'the stopped message was passed on');
    },
  },
  {
    // SA-279: where a message can't be passed on, the run's box says why instead of sending: the session has no chat
    // here, then the subagent has finished.
    name: 'subagent-message-unavailable',
    prompt: 'E2E no message for a subagent that cannot take one',
    files: idleRunFiles,
    async run(ctx) {
      launchIdleRun(ctx);
      await openTranscript(ctx);
      await openRun(ctx, IDLE_AGENT);
      await waitFor('the run\'s box to say why it cannot send', async () => /not running in Chat here/.test((await runBox(ctx, IDLE_AGENT)).reason), 10_000);
      let box = await runBox(ctx, IDLE_AGENT);
      assert(box.disabled && box.sendDisabled, `the box can be used: ${JSON.stringify(box)}`);
      assert(!box.help, 'the help shows beside the reason');
      // A chat here with the session, and a background subagent that ends by itself soon.
      await (await runFrame(ctx, IDLE_AGENT)).click('.topbar [data-cmd="openParent"]');
      const frame = await transcript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a quick messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await openRun(ctx, agentId);
      await waitFor('the box to take a message while it runs', async () => !(await runBox(ctx, agentId)).disabled, 10_000);
      await waitEvent(ctx.s, ctx.id, 'subagent-finished', (e) => e.agentId === agentId, 30_000);
      await waitFor('the box to say the subagent has finished', async () => /has finished/.test((await runBox(ctx, agentId)).reason), 10_000);
      box = await runBox(ctx, agentId);
      assert(box.disabled && box.sendDisabled && !box.help, `the box can still be used: ${JSON.stringify(box)}`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'relay'), 'something was passed on');
    },
  },
  {
    // SA-896: Claude Code started again on a session whose background agent hadn't finished says so before the first
    // message, and the conversation shows it there, once.
    name: 'chat-unfinished-agents-on-resume',
    prompt: 'E2E an agent the next start finds unfinished',
    files: idleRunFiles,
    async run(ctx) {
      launchIdleRun(ctx);
      const frame = await openTranscript(ctx);
      const rows = async () =>
        (await transcript(ctx)).evaluate(() =>
          [...document.querySelectorAll('.divider.unfinished')].map((d) => ({
            text: (d.innerText || '').replace(/\s+/g, ' ').trim(),
            agent: d.querySelector('button')?.dataset.arg,
            next: d.closest('.block')?.nextElementSibling?.textContent || '',
          })),
        );
      assert(!(await rows()).length, 'the line shows before Claude Code has said anything');
      // SA-899: no process runs it, so its card says so, before the notice as after it.
      const unfinished = async () => (await agentCard(ctx, IDLE_TASK)).says === "Didn't finish, so there is no reply.";
      await waitFor("the agent's card to say that it did not finish", unfinished, 15_000);
      await chatHere(frame);
      await send(frame, 'What did it find? A quick reply.');
      const { agentIds } = await waitEvent(ctx.s, ctx.id, 'unfinished-notice', undefined, 20_000);
      assert(agentIds.join() === IDLE_AGENT, `the notice names ${agentIds}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await waitFor('the message in the logged conversation', () => logged(ctx, 'What did it find?'), 15_000);
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 15_000);
      const shown = await rows();
      assert(shown.length === 1 && shown[0].text === `1 background agent hadn't finished when Claude Code was started again ${IDLE_TASK}`, `the lines: ${JSON.stringify(shown)}`);
      assert(shown[0].agent === IDLE_AGENT && /What did it find\?/.test(shown[0].next), `the message is not straight under the line, or its name opens nothing: ${JSON.stringify(shown)}`);
      assert((await userBubbles(ctx, 'What did it find?')) === 1, 'the message shows more than once');
      assert(!/task-notification/.test(await (await transcript(ctx)).innerText('body')), 'the notice itself shows');
      assert(await unfinished(), `the agent's card after the notice: ${JSON.stringify(await agentCard(ctx, IDLE_TASK))}`);
    },
  },
  {
    // SA-305: a chat here, and the session opened in a terminal as well. The subagent runs in the terminal's process,
    // and a message passed on from here would start a second copy of it, so the run's box and its Stop both go off and
    // say why, until that process exits.
    name: 'subagent-message-elsewhere',
    prompt: 'E2E no message for a subagent while the session is open elsewhere',
    async run(ctx) {
      const ELSEWHERE = /open in another process .*messaged or stopped from there\. A message sent from here would start a second copy of it\./;
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await openRun(ctx, agentId);
      await waitFor('the run\'s box to take a message', async () => !(await runBox(ctx, agentId)).disabled, 15_000);
      // The same session open in a terminal's Claude Code: a registry entry under this runner's own pid.
      const reg = path.join(ctx.s.registry, `${process.pid}.json`);
      const now = Date.now();
      writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: ctx.id, cwd: ctx.s.work, startedAt: now - 60_000, kind: 'interactive', entrypoint: 'cli', status: 'idle', updatedAt: now }));
      try {
        let box;
        await waitFor('the box to say the session is open in another process', async () => ELSEWHERE.test((box = await runBox(ctx, agentId)).reason), 15_000).catch((e) => {
          throw new Error(`${e.message}: ${JSON.stringify(box)}`);
        });
        assert(box.disabled && box.sendDisabled && !box.help, `the box can be used: ${JSON.stringify(box)}`);
        const stop = await (await runFrame(ctx, agentId)).$eval('#run-stop', (b) => ({ off: b.getAttribute('aria-disabled') === 'true', tip: b.dataset.tip || b.title || '' }));
        assert(stop.off && ELSEWHERE.test(stop.tip), `the run's Stop: ${JSON.stringify(stop)}`);
      } finally {
        rmSync(reg, { force: true });
      }
      // That process exits: the box takes a message again, and nothing was passed on meanwhile.
      await waitFor('the box to take a message again', async () => {
        const b = await runBox(ctx, agentId);
        return !b.disabled && !b.reason && /goes through the main session/.test(b.help);
      }, 15_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'relay'), 'something was passed on');
    },
  },
  {
    // SA-280: Stop on a running foreground subagent's card. No in the confirm leaves it running; Stop Subagent stops it
    // alone, the card says it was stopped, and the main session's turn carries on to its own end.
    name: 'subagent-stop-card',
    prompt: 'E2E stop a foreground subagent from its card',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a long foreground subagent to count the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      const stopSel = `.conversation .msg.subagent .subagent-stop[data-arg="${agentId}"]`;
      const card = async () =>
        (await transcript(ctx)).evaluate((id) => {
          const msg = [...document.querySelectorAll('.conversation .msg.subagent')].find((m) => m.querySelector(`[data-arg="${id}"]`));
          const meta = msg?.querySelector('.msg-meta');
          const kids = [...(meta?.children ?? [])];
          const stop = meta?.querySelector('.subagent-stop');
          const mids = kids.map((c) => c.getBoundingClientRect()).map((r) => r.top + r.height / 2);
          return {
            stop: !!stop,
            afterChip: !!stop && kids.indexOf(stop) === kids.indexOf(meta.querySelector('.subagent-model')) + 1,
            label: stop?.getAttribute('aria-label') || '',
            oneLine: mids.length > 0 && Math.max(...mids) - Math.min(...mids) <= 4,
            running: !!msg?.querySelector('.pill.subagent-pill.running'),
            stoppedPill: msg?.querySelector('.pill.subagent-pill.stopped')?.textContent || '',
            body: msg?.querySelector('.subagent-reply.stopped')?.textContent || '',
          };
        }, agentId);
      await waitFor('Stop on the running card', async () => (await card()).stop, 15_000);
      let c = await card();
      assert(c.afterChip && c.oneLine && c.running, `the card's speaker line: ${JSON.stringify(c)}`);
      assert(c.label === 'Stop subagent "Count the stand-in notes"', `Stop's accessible name reads "${c.label}"`);
      // No: nothing is stopped.
      await confirmStop(ctx, () => click(ctx, stopSel), 'subagent "Count the stand-in notes"', 'Keep It Running');
      await new Promise((r) => setTimeout(r, 1_500));
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'stop-task'), 'Keep It Running in the confirm stopped it');
      c = await card();
      assert(c.running && c.stop, `after Keep It Running the card no longer runs: ${JSON.stringify(c)}`);
      // Stop Subagent: that subagent stops, and the turn goes on to its end.
      await confirmStop(ctx, () => click(ctx, stopSel), 'subagent "Count the stand-in notes"', 'Stop Subagent');
      const stop = await waitEvent(ctx.s, ctx.id, 'stop-task', undefined, 5_000);
      assert(stop.taskId === agentId && stop.running, `stop_task was ${JSON.stringify(stop)}`);
      await waitEvent(ctx.s, ctx.id, 'subagent-stopped', (e) => e.agentId === agentId, 5_000);
      await waitFor('the card to say it was stopped', async () => {
        c = await card();
        return c.stoppedPill === 'stopped' && c.body === 'Stopped before it replied.' && !c.stop && !c.running;
      }, 15_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(c)}`);
      });
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'interrupt'), 'the main turn was interrupted');
    },
  },
  {
    // SA-288: a running subagent card's speaker line in a narrow column (a split). No pill or chip is squeezed onto
    // two lines; Stop and Open run keep only their icons; what does not fit wraps whole, nothing past the line's end.
    name: 'subagent-card-narrow-speaker-line',
    prompt: 'E2E a running subagent card in a narrow column',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a long foreground subagent to count the notes.');
      const first = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      /**
       * Sets the card's column (what its container query measures) to `px` and reads its speaker line as drawn: each
       * part's box and whether its text is cut, the rows it makes (parts centred on one height), and Stop and Open run.
       * Set on every call, in case the page has been drawn afresh.
       */
      const line = async (agentId, px) =>
        (await transcript(ctx)).evaluate(
          ({ id, w }) => {
            const msg = [...document.querySelectorAll('.conversation .msg.subagent')].find((m) => m.querySelector(`[data-arg="${id}"]`));
            const main = msg?.querySelector('.msg-main');
            if (!main) {
              return null;
            }
            main.style.boxSizing = 'content-box';
            main.style.width = `${w}px`;
            const meta = main.querySelector('.msg-meta');
            const right = meta.getBoundingClientRect().right;
            const parts = [...meta.children].map((c) => {
              const r = c.getBoundingClientRect();
              return { cls: c.className || c.tagName.toLowerCase(), text: c.textContent, left: r.left, right: r.right, height: r.height, mid: r.top + r.height / 2, cut: c.scrollWidth > c.clientWidth + 0.5 };
            });
            const rows = [];
            for (const p of parts) {
              const row = rows.find((r) => Math.abs(r[0].mid - p.mid) <= 4);
              row ? row.push(p) : rows.push([p]);
            }
            const overlap = rows.some((r) => r.some((a, i) => r.some((b, j) => i < j && a.left < b.right - 0.5 && b.left < a.right - 0.5)));
            const stop = meta.querySelector('.subagent-stop');
            const open = meta.querySelector('.subagent-open');
            return {
              width: main.getBoundingClientRect().width,
              rows: rows.length,
              overlap,
              inside: parts.every((p) => p.right <= right + 0.5),
              // The pills and the chip, each whole: not cut and no taller than one line of its text.
              pills: parts.filter((p) => /\bpill\b|subagent-model/.test(p.cls)).map((p) => ({ text: p.text, height: p.height, cut: p.cut })),
              stopWidth: stop ? stop.getBoundingClientRect().width : 0,
              stopLabel: stop?.getAttribute('aria-label') || '',
              openWidth: open ? open.getBoundingClientRect().width : 0,
              openLast: !!open && meta.lastElementChild === open,
              openTip: open?.getAttribute('data-tip') || open?.getAttribute('title') || '',
            };
          },
          { id: agentId, w: px },
        );
      /**
       * One running card through 700, 300 and 200 px. A typed one (SA-298) has the "subagent" pill too, so its line is
       * the widest the card makes: type pill, running pill, model chip, Stop, time, Open run.
       */
      const measure = async (agentId, name, typed) => {
        const extra = typed ? 1 : 0;
        await waitFor(`Stop on the running ${name} card`, async () => !!(await line(agentId, 700))?.stopWidth, 15_000);
        // Wide: one line, every label shown.
        const wide = await line(agentId, 700);
        assert(wide.rows === 1 && !wide.overlap && wide.inside, `${name}, at 700 px the line is not one clean line: ${JSON.stringify(wide)}`);
        assert(wide.stopWidth > 35 && wide.openWidth > 50, `${name}, at 700 px Stop or Open run lost its label: ${JSON.stringify(wide)}`);
        // The running pill and the model chip, and for a typed subagent the "subagent" pill as well.
        assert(wide.pills.length >= 2 + extra && wide.pills.every((p) => !p.cut), `${name}, at 700 px a pill or the chip is cut: ${JSON.stringify(wide)}`);
        assert(wide.pills.some((p) => p.text === 'subagent') === typed, `${name}: the "subagent" pill is ${typed ? 'missing' : 'there'}: ${JSON.stringify(wide)}`);
        const pillHeight = Math.max(...wide.pills.map((p) => p.height));
        // Narrow (a 300 px column) and narrower: the pills stay whole, Stop and Open run are their icons, and what does
        // not fit wraps whole with nothing overlapping or past the end of the line.
        for (const px of [300, 200]) {
          const narrow = await line(agentId, px);
          const where = `${name}, at ${px} px: ${JSON.stringify(narrow)}`;
          assert(Math.abs(narrow.width - px) <= 1, `the column did not narrow ${where}`);
          assert(narrow.pills.length === wide.pills.length && narrow.pills.every((p) => !p.cut && p.height <= pillHeight + 1), `a pill or the chip is cut or on two lines ${where}`);
          assert(!narrow.overlap && narrow.inside, `parts overlap or stick out ${where}`);
          assert(narrow.rows <= (px === 300 ? 2 : 3), `the line breaks into too many rows ${where}`);
          assert(narrow.stopWidth > 0 && narrow.stopWidth < wide.stopWidth - 15, `Stop is not its icon ${where}`);
          assert(narrow.openWidth > 0 && narrow.openWidth < wide.openWidth - 20 && narrow.openLast, `Open run is not its icon at the end ${where}`);
          assert(narrow.stopLabel === `Stop ${name} "Count the stand-in notes"` && /Open this run/.test(narrow.openTip), `the names and tooltips ${where}`);
        }
        // Both icons are still reached by their names.
        await line(agentId, 300);
        const now = await transcript(ctx);
        const byName = {
          open: await now.locator(`.conversation .subagent-open[data-arg="${agentId}"]`).and(now.getByRole('button', { name: 'Open run' })).count(),
          stop: await now.locator(`.conversation .subagent-stop[data-arg="${agentId}"]`).and(now.getByRole('button', { name: `Stop ${name} "Count the stand-in notes"` })).count(),
        };
        assert(byName.open === 1 && byName.stop === 1, `${name}: Stop or Open run is not reachable by its name when narrow: ${JSON.stringify(byName)}`);
        // Stop the subagent rather than wait out its minute, and let the turn end.
        await confirmStop(ctx, () => click(ctx, `.conversation .msg.subagent .subagent-stop[data-arg="${agentId}"]`), `${name} "Count the stand-in notes"`, 'Stop Subagent');
        await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 15_000);
      };
      // A subagent with no type: no "subagent" pill.
      await measure(first.agentId, 'subagent', false);
      // One with a type: the widest form of the line.
      await send(await transcript(ctx), 'Start a long foreground subagent with a type to count the notes.');
      const typed = await waitEvent(ctx.s, ctx.id, 'subagent-running', (e) => e.agentId !== first.agentId, 20_000);
      await measure(typed.agentId, 'release-checker', true);
    },
  },
  {
    // SA-280: Stop on a running background subagent's row in Session details, always shown at the end of its title
    // line, clear of the model chip.
    name: 'subagent-stop-side-row',
    prompt: 'E2E stop a background subagent from Session details',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await openSide(ctx);
      const li = `#side-body details[data-section="agents"] li:has([data-agent="${agentId}"])`;
      const row = async () =>
        (await transcript(ctx)).$eval(li, (el) => {
          const stop = el.querySelector(':scope > .side-stop');
          const s = stop?.getBoundingClientRect();
          const chip = el.querySelector('.subagent-model')?.getBoundingClientRect();
          const main = el.querySelector('.side-main')?.getBoundingClientRect();
          return {
            stop: !!stop,
            shown: !!s && s.width > 0 && getComputedStyle(stop).display !== 'none',
            clear: !!s && (!chip || chip.right <= s.left) && !!main && main.right <= s.left,
            onTitleLine: !!s && !!main && Math.abs(s.top + s.height / 2 - (main.top + main.height / 2)) <= 4,
            running: el.querySelector('.subagent-row')?.classList.contains('running') ?? false,
            tag: el.querySelector('.side-tag.stopped')?.textContent || '',
          };
        }).catch(() => undefined);
      let r;
      await waitFor('Stop on the running row', async () => {
        await openSide(ctx);
        return !!(r = await row())?.stop;
      }, 15_000);
      assert(r.shown && r.clear && r.onTitleLine && r.running, `the row's Stop: ${JSON.stringify(r)}`);
      // A page drawn again as the run's log grows starts with the panel shut, so it is opened again right before.
      await confirmStop(ctx, async () => (await openSide(ctx), click(ctx, `${li} .side-stop`)), 'subagent "Watch the stand-in notes"', 'Stop Subagent');
      const stop = await waitEvent(ctx.s, ctx.id, 'stop-task', undefined, 5_000);
      assert(stop.taskId === agentId && stop.running, `stop_task was ${JSON.stringify(stop)}`);
      await waitFor('the row to say it was stopped, with no Stop', async () => {
        r = await row();
        return r && !r.stop && !r.running && r.tag === 'Stopped';
      }, 15_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(r)}`);
      });
      // Claude Code runs a turn by itself to say so; the chat is ready again after it.
      await waitEvent(ctx.s, ctx.id, 'stopped-turn-start', (e) => e.agentId === agentId, 10_000);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 20_000);
    },
  },
  {
    // SA-280: Stop on a running background subagent's line in the Live notice, after its chip and before Open run.
    name: 'subagent-stop-notice',
    prompt: 'E2E stop a background subagent from the Live notice',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      const line = async () => {
        await setNoticeWidth(ctx, 1000);
        return (await transcript(ctx)).$eval(`#live-elsewhere .live-tasks li:has([data-arg="${agentId}"])`, (li) => {
          const kids = [...li.children];
          const at = (sel) => kids.indexOf(li.querySelector(sel));
          const mids = kids.map((c) => c.getBoundingClientRect()).map((b) => b.top + b.height / 2);
          return { stop: at('.live-stop'), open: at('.live-open'), model: at('.subagent-model'), oneLine: Math.max(...mids) - Math.min(...mids) <= 4 };
        }).catch(() => undefined);
      };
      let n;
      // The row can be measured before it settles, so wait for the asserted shape and report the last measurement.
      await waitFor('Stop on the notice line, on one line and in order', async () => {
        n = await line();
        return n?.stop >= 0 && n.stop === n.open - 1 && (n.model < 0 || n.model < n.stop) && n.oneLine;
      }, 15_000).catch((e) => {
        throw new Error(`${e.message}: the notice line: ${JSON.stringify(n)}`);
      });
      // The notice is back at its own width for the click. At 1000 px its Stop sat past the window's right edge (about
      // 930 px into a 790 px wide page), so Playwright had to scroll to it, and the running agent's notice is drawn
      // anew every 2 s or so, each time a new button: in a slow window the click could not land before the button it
      // scrolled to was replaced, and timed out (SA-470).
      const stopButton = `#live-elsewhere [data-cmd="stopSubagent"][data-arg="${agentId}"]`;
      let where;
      await waitFor('Stop on the notice line inside the window', async () => {
        const f = await transcript(ctx);
        await f.evaluate(() => {
          const el = document.getElementById('live-elsewhere');
          el.style.removeProperty('width');
          el.style.removeProperty('box-sizing');
        });
        where = await f.$eval(stopButton, (b) => {
          const r = b.getBoundingClientRect();
          return { left: r.left, right: r.right, width: innerWidth };
        }).catch(() => undefined);
        return where && where.left >= 0 && where.right <= where.width;
      }, 10_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(where)}`);
      });
      await confirmStop(ctx, () => click(ctx, stopButton), 'subagent "Watch the stand-in notes"', 'Stop Subagent');
      const stop = await waitEvent(ctx.s, ctx.id, 'stop-task', undefined, 5_000);
      assert(stop.taskId === agentId && stop.running, `stop_task was ${JSON.stringify(stop)}`);
      await waitFor('the stopped subagent to leave the notice', async () => !(await line()), 20_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'subagent-finished'), 'it ran to its end instead');
    },
  },
  {
    // SA-294: Stop at the end of a running background shell's row in the Live notice. It asks first, naming the shell
    // and its command: No leaves it running; Stop Shell stops that shell only, and its row goes with no turn run.
    name: 'live-shell-stop',
    prompt: 'E2E stop a background shell from the Live notice',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start two background shells to watch the notes.');
      const { taskIds } = await waitEvent(ctx.s, ctx.id, 'shells-running', undefined, 20_000);
      const [first, second] = taskIds;
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      const rows = async () => {
        await setNoticeWidth(ctx, 1000);
        return (await transcript(ctx))
          .$$eval('#live-elsewhere:not([hidden]) .live-tasks li', (lis) =>
            lis.map((li) => {
              const stop = li.querySelector('[data-cmd="stopShell"]');
              const mids = [...li.children].map((c) => c.getBoundingClientRect()).map((b) => b.top + b.height / 2);
              return {
                name: li.querySelector('.live-name')?.textContent || '',
                stop: stop?.dataset.arg || '',
                label: stop?.getAttribute('aria-label') || '',
                last: li.lastElementChild === stop,
                oneLine: Math.max(...mids) - Math.min(...mids) <= 4,
              };
            }),
          )
          .catch(() => []);
      };
      let r;
      await waitFor('a Stop on both shell rows, each on one line', async () => (r = await rows()).filter((x) => x.stop).length === 2 && r.every((x) => x.oneLine), 15_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(r)}`);
      });
      assert(r.every((x) => x.last && x.oneLine), `the rows: ${JSON.stringify(r)}`);
      assert(r[0].stop === first && r[0].label === 'Stop background shell "Watch the stand-in notes"', `the first row: ${JSON.stringify(r[0])}`);
      const press = () => click(ctx, `#live-elsewhere [data-cmd="stopShell"][data-arg="${first}"]`);
      const ask = async (answer) => {
        await press();
        const box = await modal(ctx, 'Stop the background shell "Watch the stand-in notes"?');
        const text = (await box.textContent()) || '';
        assert(text.includes('Command: npm run watch -- --notes'), `the confirm says: ${text}`);
        if (answer === 'Keep It Running') await strayKey(ctx, box, answer);
        else await box.locator('.monaco-button', { hasText: answer }).first().click();
        await waitEvent(ctx.s, ctx.id, 'shell-stop-confirm', (e) => e.taskId === first && e.stop === (answer === 'Stop Shell'), 5_000);
      };
      // No: nothing is stopped.
      await ask('Keep It Running');
      await new Promise((res) => setTimeout(res, 1_500));
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'stop-task'), 'Keep It Running in the confirm stopped it');
      r = await rows();
      assert(r.filter((x) => x.stop).length === 2, `after Keep It Running: ${JSON.stringify(r)}`);
      // Stop Shell: that shell stops, its row goes, the other stays.
      await ask('Stop Shell');
      const stop = await waitEvent(ctx.s, ctx.id, 'stop-task', undefined, 5_000);
      assert(stop.taskId === first && stop.running && stop.kind === 'shell', `stop_task was ${JSON.stringify(stop)}`);
      await waitFor('the stopped shell to leave the notice, the other to stay', async () => {
        r = await rows();
        return r.length === 1 && r[0].stop === second;
      }, 20_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(r)}`);
      });
      // Claude Code runs no turn for a shell stopped while idle: Claude hears of it with the next message.
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').length === 1, 'a turn ran after the stop');
      assert(/^Ready/.test(await chatState(ctx)), `the chat says: ${await chatState(ctx)}`);
    },
  },
  {
    // SA-280: Stop in a running background subagent's own view, beside Send. Stopped, it is off and says it finished.
    name: 'subagent-stop-run-view',
    prompt: 'E2E stop a background subagent from its own view',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a messageable agent to watch the notes.');
      const { agentId } = await waitEvent(ctx.s, ctx.id, 'subagent-running', undefined, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 20_000);
      await openRun(ctx, agentId);
      const stopState = async () =>
        (await runFrame(ctx, agentId)).$eval('#run-stop', (b) => ({ off: b.getAttribute('aria-disabled') === 'true', title: b.dataset.tip || '', text: b.textContent || '' }));
      await waitFor("the run's Stop to be on", async () => !(await stopState()).off, 15_000);
      await confirmStop(ctx, async () => (await runFrame(ctx, agentId)).click('#run-stop'), 'subagent "Watch the stand-in notes"', 'Stop Subagent');
      const stop = await waitEvent(ctx.s, ctx.id, 'stop-task', undefined, 5_000);
      assert(stop.taskId === agentId && stop.running, `stop_task was ${JSON.stringify(stop)}`);
      let s;
      await waitFor("the run's Stop to be off, saying it has finished", async () => {
        s = await stopState();
        return s.off && /has finished, so there is nothing to stop/.test(s.title);
      }, 15_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(s)}`);
      });
      await waitFor('the box to say the subagent has finished', async () => /has finished/.test((await runBox(ctx, agentId)).reason), 10_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'subagent-finished'), 'it ran to its end instead');
    },
  },
  {
    // SA-295: a subagent's own subagent, running in the foreground, has the same Stop on its card in its parent's run
    // view as a card has in the session's view, with the same confirm; stopped, only it stops, and its card says so.
    name: 'subagent-stop-nested-card',
    prompt: 'E2E stop a nested subagent from its parent run view',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Start a nested foreground subagent to count the notes.');
      const { agentId: outer } = await waitEvent(ctx.s, ctx.id, 'subagent-running', (e) => !e.nested, 20_000);
      const { agentId: inner } = await waitEvent(ctx.s, ctx.id, 'subagent-running', (e) => e.nested, 20_000);
      await openRun(ctx, outer);
      const stopSel = `.conversation .msg.subagent .subagent-stop[data-arg="${inner}"]`;
      const card = async () =>
        (await runFrame(ctx, outer)).evaluate((id) => {
          const msg = [...document.querySelectorAll('.conversation .msg.subagent')].find((m) => m.querySelector(`[data-arg="${id}"]`));
          const stop = msg?.querySelector('.msg-meta .subagent-stop');
          return {
            card: !!msg,
            stop: !!stop,
            label: stop?.getAttribute('aria-label') || '',
            running: !!msg?.querySelector('.pill.subagent-pill.running'),
            stoppedPill: msg?.querySelector('.pill.subagent-pill.stopped')?.textContent || '',
            body: msg?.querySelector('.subagent-reply.stopped')?.textContent || '',
          };
        }, inner);
      let c;
      await waitFor("Stop on the nested run's card", async () => (c = await card()).stop, 15_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(c)}`);
      });
      assert(c.running, `the nested card does not say it runs: ${JSON.stringify(c)}`);
      assert(c.label === 'Stop subagent "Recount the stand-in notes"', `Stop's accessible name reads "${c.label}"`);
      // The outer run's own Stop is its box's, not a card's: the only card Stop in its view is the nested run's.
      const cardStops = await (await runFrame(ctx, outer)).$$eval('.conversation .subagent-stop', (els) => els.map((b) => b.dataset.arg));
      assert(cardStops.length === 1 && cardStops[0] === inner, `card Stops in the run view: ${JSON.stringify(cardStops)}`);
      await confirmStop(ctx, async () => (await runFrame(ctx, outer)).click(stopSel), 'subagent "Recount the stand-in notes"', 'Stop Subagent');
      const stop = await waitEvent(ctx.s, ctx.id, 'stop-task', undefined, 5_000);
      assert(stop.taskId === inner && stop.running, `stop_task was ${JSON.stringify(stop)}`);
      await waitEvent(ctx.s, ctx.id, 'subagent-stopped', (e) => e.agentId === inner, 5_000);
      await waitFor('the nested card to say it was stopped, with no Stop', async () => {
        c = await card();
        return c.stoppedPill === 'stopped' && c.body === 'Stopped before it replied.' && !c.stop && !c.running;
      }, 15_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(c)}`);
      });
      // Only the nested run stopped: its parent goes on to its reply, and the main turn to its end.
      await waitEvent(ctx.s, ctx.id, 'subagent-done', (e) => e.agentId === outer, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'stop-task' && e.taskId === outer), 'the outer run was stopped');
    },
  },
  {
    // SA-280: a subagent running in a terminal's Claude Code cannot be stopped from here: no Stop on its card, row or
    // notice line, and its own view's Stop is off and says why.
    name: 'subagent-stop-unavailable',
    prompt: 'E2E no Stop for a subagent running in a terminal',
    files: liveRunFiles,
    async run(ctx) {
      const live = goLive(ctx);
      try {
        await openTranscript(ctx);
        await waitFor('the notice to list the running subagent', async () => (await noticeText(ctx)).includes(SUBAGENT), 20_000);
        await waitFor('its row to show it running', async () => !!(await (await transcript(ctx)).$(`#side-body [data-agent="${LIVE_AGENT}"].running`)), 15_000);
        const stops = await (await transcript(ctx)).$$eval('[data-cmd="stopSubagent"]', (els) => els.length);
        assert(stops === 0, `${stops} Stop buttons for a subagent running in a terminal`);
        await closeSide(ctx);
        await openRun(ctx, LIVE_AGENT);
        await waitFor("its view's Stop to say why it is off", async () =>
          (await runFrame(ctx, LIVE_AGENT)).$eval('#run-stop', (b) => b.getAttribute('aria-disabled') === 'true' && /open in another process .*messaged or stopped from there/.test(b.dataset.tip || '')),
        10_000);
        // Pressed anyway, it asks nothing and stops nothing. (Playwright will not click an aria-disabled button.)
        await (await runFrame(ctx, LIVE_AGENT)).$eval('#run-stop', (b) => b.click());
        await new Promise((r) => setTimeout(r, 1_000));
        assert(!(await ctx.page.locator('.monaco-dialog-box').count()), 'a confirm opened');
      } finally {
        live.exit();
      }
    },
  },
  {
    name: 'hook-blocked',
    prompt: 'E2E a hook blocks a command',
    async run(ctx) {
      const NOTICE = 'PreToolUse:Bash hook blocked this: Shell commands are blocked in this folder by the stand-in hook';
      const hookLine = async () => (await transcript(ctx)).evaluate(() => document.querySelector('#chat-live .chat-hook.blocked')?.textContent || '');
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // The live Bash row shows only until the next log read drops it (the log has the call by then; hook-blocked-slowly
      // checks the logged row), so the page watches for it from before the message is sent rather than polling for it.
      const declined = (await transcript(ctx))
        .evaluate(
          () =>
            new Promise((resolve) => {
              const look = () => {
                const row = [...document.querySelectorAll('#chat-live .chat-tool')].find((r) => r.querySelector('.tool-name')?.textContent === 'Bash');
                return row && row.classList.contains('denied') ? row.querySelector('.status')?.getAttribute('data-tip') : undefined;
              };
              const seen = new MutationObserver(() => {
                const title = look();
                if (title) {
                  seen.disconnect();
                  resolve(title);
                }
              });
              seen.observe(document.body, { childList: true, subtree: true });
              setTimeout(() => {
                seen.disconnect();
                resolve('never shown');
              }, 30_000);
            }),
        )
        .catch((err) => `the page was rebuilt before it showed: ${err.message}`);
      await send(frame, 'List the files, which the hook stops.');
      const start = await waitEvent(ctx.s, ctx.id, 'start');
      assert(start.args.includes('--include-hook-events'), `the stand-in was started with ${JSON.stringify(start.args)}`);
      const blocked = await waitEvent(ctx.s, ctx.id, 'hook-blocked');
      assert(blocked.events, 'the stand-in sent no hook events');
      await waitFor('the hook notice in the chat', async () => (await hookLine()) === NOTICE, 15_000);
      // The call the hook refused is declined, not failed.
      const title = await declined;
      assert(title === 'Declined', `the refused Bash call's row: ${title}`);
      // A small hook line, not an alert.
      const role = await (await transcript(ctx)).evaluate(() => document.querySelector('#chat-live .chat-hook.blocked')?.getAttribute('role'));
      assert(role === 'status', `the notice's role is ${role}`);
      // It outlives the turn, so the reason is still there once Claude has replied.
      await waitFor('the reply in the logged conversation', () => logged(ctx, 'so I could not list the files.'), 20_000);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)));
      assert((await hookLine()) === NOTICE, 'the hook notice went with the turn');
    },
  },
  {
    name: 'hook-blocked-slowly',
    prompt: 'E2E a slow hook blocks a command',
    async run(ctx) {
      /** The logged (not live) Bash row: its class and its status icon's title, or undefined while there is none. */
      const loggedBash = async () =>
        (await transcript(ctx)).evaluate(() => {
          const rows = [...document.querySelectorAll('details.tool')].filter((r) => !r.closest('#chat-live') && r.querySelector('.tool-name')?.textContent === 'Bash');
          const row = rows.at(-1);
          return row ? { cls: row.className, title: row.querySelector('summary .status')?.getAttribute('data-tip') } : undefined;
        });
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'List the files slowly, which the hook stops.');
      await waitEvent(ctx.s, ctx.id, 'hook-running');
      // The log has the call while the hook still runs, so the page draws it from the log with no result yet: the
      // read that drops the live row lands during the hook, as with a real one.
      await waitFor('the logged Bash call while the hook runs', async () => (await loggedBash())?.title === 'No result recorded', 3_500);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'hook-blocked'), 'the hook finished before the log was read');
      await waitEvent(ctx.s, ctx.id, 'hook-blocked');
      // Once the log has the refusal, the logged row reads as declined, not failed.
      await waitFor('the logged Bash call to read as declined', async () => (await loggedBash())?.title === 'Declined by a hook', 15_000);
      const row = await loggedBash();
      assert(/\bdeclined\b/.test(row.cls) && !/\bfailed\b/.test(row.cls), `the logged Bash row's class is "${row.cls}"`);
      await waitFor('the reply in the logged conversation', () => logged(ctx, 'so I could not list the files.'), 20_000);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)));
      assert((await loggedBash())?.title === 'Declined by a hook', 'the logged Bash row changed after the reply');
    },
  },
  {
    // SA-417: a start's SessionStart hooks are one collapsed row at the head of the reply, live and logged alike, so
    // neither a log read in the middle of a multi-step turn nor the turn's end moves it or changes its size.
    name: 'session-start-hooks-stay',
    prompt: 'E2E SessionStart hooks stay in place',
    async run(ctx) {
      const hooksFile = path.join(ctx.s.claudeConfig, 'e2e-session-start-hooks');
      const protocol = ['Protocol: keep every note short.', ...Array.from({ length: 12 }, (_, i) => `Rule ${i + 1}: date each note.`)].join('\n');
      // They finish out of the order they are listed in: the usage line first, then the failed lint, then the protocol.
      writeFileSync(
        hooksFile,
        JSON.stringify([
          { stdout: `${protocol}\n`, ms: 900 },
          { stdout: 'Usage: 12% of the 5-hour window.\n', ms: 200 },
          { stderr: 'lint: not found\n', exitCode: 1, ms: 550 },
        ]),
      );
      try {
        /** The row(s) on the page: where each is (live or logged), whether open, and its place and size. */
        const rows = async () =>
          (await transcript(ctx)).evaluate(() =>
            [...document.querySelectorAll('details.chat-start-hooks')].map((d) => {
              const box = d.getBoundingClientRect();
              // From the top of the conversation, so following the newest line (which scrolls) does not count as a move.
              const top = document.querySelector('.msg')?.getBoundingClientRect().top ?? 0;
              return { live: !!d.closest('#chat-live'), open: d.open, label: d.querySelector('summary')?.textContent || '', y: Math.round(box.top - top), h: Math.round(box.height) };
            }),
          );
        // The seeded history is a day old, and a log read would then put a "Today" separator above the sent prompt that
        // the live messages do not have, moving the whole turn. A session last used today is what is measured here.
        const log = logPath(ctx.s, ctx.id);
        const written = statSync(log).mtime;
        writeFileSync(log, readFileSync(log, 'utf8').replace(/"timestamp":"[^"]+"/g, `"timestamp":"${new Date().toISOString()}"`));
        // Still an old file, or Chat here would ask about a session open somewhere else.
        utimesSync(log, written, written);
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        // The live row shows only until the read that logs the prompt, so the page watches for it from before the send.
        const liveSeen = (await transcript(ctx))
          .evaluate(
            () =>
              new Promise((resolve) => {
                const look = () => document.querySelector('#chat-live details.chat-start-hooks');
                const seen = new MutationObserver(() => {
                  const d = look();
                  if (d && /\(3, 1 failed\)/.test(d.textContent || '')) {
                    seen.disconnect();
                    // Its place and size there and then, as rows() takes them: the next log read replaces it (SA-427).
                    const box = d.getBoundingClientRect();
                    const top = document.querySelector('.msg')?.getBoundingClientRect().top ?? 0;
                    resolve({ open: d.open, label: d.querySelector('summary')?.textContent || '', y: Math.round(box.top - top), h: Math.round(box.height) });
                  }
                });
                seen.observe(document.body, { childList: true, subtree: true, characterData: true });
                setTimeout(() => {
                  seen.disconnect();
                  resolve('never shown');
                }, 30_000);
              }),
          )
          .catch((err) => `the page was rebuilt before it showed: ${err.message}`);
        // Held after each list, so the turn is still running when the row is measured mid-turn, however slow the
        // window (SA-470); the three lists are released once the watch below is in place.
        await watchRises(ctx);
        await send(frame, 'Make a todo list of the notes, until released.');
        const started = await waitEvent(ctx.s, ctx.id, 'session-start-hooks');
        assert(started.count === 3, `the stand-in ran ${started.count} hooks`);
        const live = await liveSeen;
        assert(live?.open === false && live.label === 'SessionStart hooks (3, 1 failed)', `the live row: ${JSON.stringify(live)}`);
        // Mid-turn: the first step is logged, and so is the row, in the logged reply's head.
        await waitEvent(ctx.s, ctx.id, 'todo-write');
        await waitFor('the row in the logged reply', async () => {
          const r = await rows();
          return r.length === 1 && !r[0].live;
        }, 15_000);
        // The read that logged the prompt put its bubble and the reply where the live ones were, without the entrance
        // animation (SA-422), so the row's place can be taken at once.
        const rising = await risen(ctx);
        assert(!rising.length, `logged messages that were on screen live rose into place: ${JSON.stringify(rising)}`);
        assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-end'), 'the turn ended before the row was measured mid-turn');
        const [mid] = await rows();
        assert(!mid.open && mid.label === 'SessionStart hooks (3, 1 failed)', `the logged row mid-turn: ${JSON.stringify(mid)}`);
        // The logged row took the live one's place, at its size. The turn's end is held to mid-turn below.
        assert(live.y === mid.y && live.h === mid.h, `the row moved when the logged reply took the live one's place: live ${JSON.stringify(live)}, logged ${JSON.stringify(mid)}`);
        // From here to the end, every change to the page is checked: one row, logged, collapsed, never moved or resized.
        await (await transcript(ctx)).evaluate(() => {
          const top = () => document.querySelector('.msg')?.getBoundingClientRect().top ?? 0;
          window.__startHooks = [];
          const look = () => {
            const all = [...document.querySelectorAll('details.chat-start-hooks')];
            const d = all[0];
            const box = d?.getBoundingClientRect();
            window.__startHooks.push(d ? `${all.length} ${!!d.closest('#chat-live')} ${d.open} ${Math.round(box.top - top())} ${Math.round(box.height)}` : '0');
          };
          window.__startHooksWatch = new MutationObserver(look);
          window.__startHooksWatch.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
        });
        for (let k = 0; k < 3; k++) await releaseReply(ctx);
        await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
        const [atEnd] = await rows();
        await waitFor('the reply in the logged conversation', () => logged(ctx, 'All three steps are done.'), 20_000);
        await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)));
        const [last] = await rows();
        const seen = await (await transcript(ctx)).evaluate(() => {
          window.__startHooksWatch.disconnect();
          return [...new Set(window.__startHooks)];
        });
        const want = `1 false false ${mid.y} ${mid.h}`;
        assert(JSON.stringify([atEnd, last]) === JSON.stringify([mid, mid]), `the row moved: mid-turn ${JSON.stringify(mid)}, at the turn end ${JSON.stringify(atEnd)}, after ${JSON.stringify(last)}`);
        assert(seen.every((s) => s === want), `the row while the turn ended (count live open y h): ${JSON.stringify(seen)}, not only "${want}"`);
        // Opened, it lists each hook in the order they finished, the failed one marked.
        await (await transcript(ctx)).click('details.chat-start-hooks > summary');
        await waitFor('the row to open', async () => (await rows())[0]?.open === true, 5_000);
        const lines = await (await transcript(ctx)).$$eval('details.chat-start-hooks .chat-hook', (els) => els.map((e) => `${e.className} | ${e.textContent}`));
        const name = lines[0]?.match(/\| (SessionStart:\w+) hook/)?.[1];
        assert(name === 'SessionStart:resume' || name === 'SessionStart:startup', `the lines: ${JSON.stringify(lines)}`);
        assert(
          JSON.stringify(lines) ===
            JSON.stringify([
              `chat-hook ran | ${name} hook: Usage: 12% of the 5-hour window.`,
              `chat-hook failed | ${name} hook failed (exit code 1): lint: not found`,
              `chat-hook ran | ${name} hook: ${protocol}`,
            ]),
          `the lines, in finish order: ${JSON.stringify(lines)}`,
        );
      } finally {
        rmSync(hooksFile, { force: true });
      }
    },
  },
  {
    // SA-422: the entrance animation is for messages from elsewhere, not for a chat's own, which were on screen live.
    name: 'logged-messages-stay-still',
    prompt: 'E2E logged messages take their place without moving',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await watchRises(ctx);
      await send(frame, 'Say hello to the still page.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 30_000);
      await waitFor('the prompt and its reply in the logged conversation, the live ones gone', async () =>
        (await transcript(ctx)).evaluate(() => {
          const msgs = [...document.querySelectorAll('.conversation .msg')];
          const at = msgs.findIndex((m) => m.matches('.user') && m.textContent.includes('Say hello to the still page.'));
          return at >= 0 && !!msgs[at + 1]?.matches('.assistant') && !document.querySelector('#chat-live .msg');
        }), 20_000);
      const own = await risen(ctx);
      assert(!own.length, `the chat's own messages rose into place: ${JSON.stringify(own)}`);
      // A turn a terminal wrote to the same log was not on screen, so it still animates.
      const common = { isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.337' };
      const records = [
        { ...common, type: 'user', message: { role: 'user', content: 'Typed in a terminal.' }, uuid: `${ctx.id}-r1`, timestamp: new Date().toISOString() },
        {
          ...common,
          type: 'assistant',
          message: { id: 'msg_e2e_rise', role: 'assistant', model: 'claude-stand-in', content: [{ type: 'text', text: 'Answered in a terminal.' }], usage: { input_tokens: 3, output_tokens: 5 } },
          uuid: `${ctx.id}-r2`,
          timestamp: new Date().toISOString(),
        },
      ];
      appendFileSync(logPath(ctx.s, ctx.id), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      await waitFor("the terminal's turn in the logged conversation", () => logged(ctx, 'Answered in a terminal.'), 20_000);
      await waitFor("the terminal's prompt and reply to rise into place", async () => {
        const r = await risen(ctx);
        return ['Typed in a terminal.', 'Answered in a terminal.'].every((t) => r.some((m) => m.includes(t))) && r.every((m) => m.includes('in a terminal.'));
      }, 5_000).catch(async (e) => {
        throw new Error(`${e.message}: ${JSON.stringify(await risen(ctx))}`);
      });
    },
  },
  {
    name: 'usage-limits',
    prompt: 'E2E plan usage limits',
    async run(ctx) {
      /** The Plan usage line under the tiles, and the top bar's item, as the page shows them. */
      const shown = async () =>
        (await transcript(ctx)).evaluate(() => {
          const box = document.getElementById('limits');
          const strip = document.getElementById('strip-limits');
          const win = (id) => {
            const el = box?.querySelector(`.limit[data-window="${id}"]`);
            return el && { pct: el.querySelector('.limit-pct')?.textContent, reset: el.querySelector('.limit-reset')?.textContent || '', level: el.className.replace('limit', '').trim(), bar: el.querySelector('.meter span')?.style.width };
          };
          return {
            visible: !!box && !box.hidden,
            five: win('five_hour'),
            week: win('seven_day'),
            age: box?.querySelector('.limits-age')?.textContent || '',
            strip: strip && !strip.hidden ? { text: strip.textContent.trim(), level: strip.className } : undefined,
          };
        });
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Show the usage limits, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'rate-limit-event', undefined, 20_000);
      // The first turn's event: 42% of the 5-hour window (green), 12% of the weekly one, each with its reset time.
      await waitFor('the Plan usage line to show 42% of the 5-hour window', async () => (await shown(ctx)).five?.pct === '42%', 10_000);
      let s = await shown(ctx);
      assert(s.visible, 'the Plan usage line is hidden');
      assert(s.five.level === 'ok' && s.five.bar === '42%', `the 5-hour window: ${JSON.stringify(s.five)}`);
      assert(/^resets /.test(s.five.reset), `the 5-hour reset reads "${s.five.reset}"`);
      assert(s.week?.pct === '12%' && /^resets /.test(s.week.reset), `the weekly window: ${JSON.stringify(s.week)}`);
      assert(s.age === 'Read just now', `the age reads "${s.age}"`);
      // The turn ended, so the chat asked Claude Code for the figures as well.
      await waitEvent(ctx.s, ctx.id, 'usage-asked', undefined, 10_000);
      await waitFor('the top bar to show 5h 42%', async () => (await shown(ctx)).strip?.text === '5h 42%', 15_000);
      assert(/\bok\b/.test((await shown(ctx)).strip.level), 'the top bar item is not green at 42%');
      // The next turn's event moves it to 86%: red, in both places.
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 20_000);
      await send(await transcript(ctx), 'Show the usage limits again, quick reply.');
      await waitFor('the 5-hour window to go to 86%', async () => (await shown(ctx)).five?.pct === '86%', 20_000);
      s = await shown(ctx);
      assert(s.five.level === 'high', `at 86% the 5-hour window is "${s.five.level}", not red`);
      await waitFor('the top bar to follow', async () => (await shown(ctx)).strip?.text === '5h 86%', 5_000);
      assert(/\bhigh\b/.test((await shown(ctx)).strip.level), 'the top bar item is not red at 86%');
      // The colour follows the rounded % the label shows: 49.6 reads "50%" in yellow, 79.6 reads "80%" in red.
      // The figures are posted to the page as the extension posts them, again on each poll in case a late
      // get_usage reply from the turn above lands in between.
      const edge = async (usedPct) => {
        const page = await transcript(ctx);
        const resetsAt = Date.now() + 3 * 3600_000;
        await page.evaluate(
          ({ usedPct, resetsAt }) => window.postMessage({ type: 'limits', limits: { at: Date.now(), windows: [{ id: 'five_hour', label: '5-hour', usedPct, resetsAt }] } }, '*'),
          { usedPct, resetsAt },
        );
        return shown(ctx);
      };
      for (const [usedPct, text, level] of [[49.6, '50%', 'mid'], [79.6, '80%', 'high']]) {
        await waitFor(`${usedPct} to show as ${text}`, async () => (await edge(usedPct)).five?.pct === text, 5_000);
        s = await shown(ctx);
        assert(s.five.level === level, `at ${usedPct} the label reads ${text} but the colour is "${s.five.level}", not "${level}"`);
        assert(new RegExp(`\\b${level}\\b`).test(s.strip?.level ?? ''), `at ${usedPct} the top bar item is "${s.strip?.level}", not "${level}"`);
      }
      // A 5-hour window whose reset time has passed shows as reset, in both places, never its old 86%; the weekly
      // window, not reset yet, keeps its figure. Posted again on each poll, as above.
      const reset = async () => {
        const page = await transcript(ctx);
        await page.evaluate(() => {
          const now = Date.now();
          window.postMessage({ type: 'limits', limits: { at: now - 4 * 3600_000, windows: [{ id: 'five_hour', label: '5-hour', usedPct: 86, resetsAt: now - 60_000, reset: false }, { id: 'seven_day', label: 'Weekly', usedPct: 12, resetsAt: now + 3 * 86_400_000, reset: false }] } }, '*');
        });
        return shown(ctx);
      };
      await waitFor('the passed 5-hour window to show as reset', async () => (await reset()).five?.pct === 'reset', 5_000);
      s = await shown(ctx);
      assert(s.five.level === 'reset' && s.five.bar === '0%' && !s.five.reset, `the reset 5-hour window: ${JSON.stringify(s.five)}`);
      assert(s.strip?.text === '5h reset', `the top bar reads "${s.strip?.text}"`);
      assert(s.week?.pct === '12%', `the weekly window reads ${JSON.stringify(s.week)}`);
    },
  },
  {
    name: 'check-usage-now',
    prompt: 'E2E check the plan usage now',
    async run(ctx) {
      /** The "Check now" process's events: they carry no session, so they are read from all of them. */
      const checks = (from) => events(ctx.s).filter((e) => e.i >= from && e.event.startsWith('usage-check-'));
      const line = async () =>
        (await transcript(ctx)).evaluate(() => {
          const box = document.getElementById('limits');
          const button = document.getElementById('limits-check');
          return {
            visible: !!box && !box.hidden,
            button: button ? { text: button.textContent.trim(), disabled: button.disabled } : undefined,
            five: box?.querySelector('.limit[data-window="five_hour"] .limit-pct')?.textContent,
            week: box?.querySelector('.limit[data-window="seven_day"] .limit-pct')?.textContent,
            age: box?.querySelector('.limits-age')?.textContent || '',
            rows: box?.querySelectorAll('.limit').length ?? 0,
            /** The line's parts, as their text: ["Plan usage", "Check now"] when it has no figures. */
            parts: box ? [...box.children].map((el) => el.textContent.trim()) : [],
          };
        });
      const from = events(ctx.s).length;
      await openTranscript(ctx);
      // With or without figures from an earlier scenario, the line has Check now, and opening the tab checked nothing.
      await waitFor('the Plan usage line to offer Check now', async () => (await line()).button?.text === 'Check now', 10_000);
      const opened = await line();
      assert(opened.visible, 'the Plan usage line is hidden');
      // Run on its own in a fresh sandbox, no figures have been read yet: the line is just "Plan usage" and Check now.
      if (!opened.rows) {
        assert(JSON.stringify(opened.parts) === '["Plan usage","Check now"]', `with no figures the line is ${JSON.stringify(opened.parts)}`);
      }
      await new Promise((r) => setTimeout(r, 1000));
      assert(!checks(from).length, `opening the transcript started a usage check: ${JSON.stringify(checks(from))}`);
      // No chat is running: the click starts one short process with no session, which answers get_usage and exits.
      await click(ctx, '#limits-check');
      await waitFor('the check to show 23% of the 5-hour window', async () => (await line()).five === '23%', 15_000);
      const s = await line();
      assert(s.week === '64%', `the weekly window reads ${s.week}`);
      assert(s.age === 'Read just now', `the age reads "${s.age}"`);
      assert(s.button?.text === 'Check now' && !s.button.disabled, `after the check the button is ${JSON.stringify(s.button)}`);
      const started = checks(from).filter((e) => e.event === 'usage-check-start');
      assert(started.length === 1, `${started.length} check processes started`);
      assert(!started[0].args.includes('--resume'), `the check resumed a session: ${started[0].args.join(' ')}`);
      // In a new folder of its own, not the shared temp folder, and the folder is removed once the process has gone.
      const dir = started[0].cwd;
      assert(path.basename(dir).startsWith('sessionsai-usage-'), `the check ran in ${dir}`);
      assert(!events(ctx.s, ctx.id).some((e) => e.i >= from && e.event === 'start'), 'a chat process started for the session');
      await waitFor('the check process to exit', () => checks(from).some((e) => e.event === 'usage-check-exit'), 10_000);
      await waitFor('the check folder to be removed', () => !existsSync(dir), 5_000);
    },
  },
  {
    name: 'api-spend-no-limit',
    prompt: 'E2E API spend with no limit',
    async run(ctx) {
      writeFileSync(apiBillingFile(ctx), '');
      let passed = false;
      try {
        const from = events(ctx.s).length;
        await openTranscript(ctx);
        await waitFor('the Plan usage line to offer Check now', async () => (await usageLine(ctx)).checkNow, 10_000);
        // With no figures yet (alone on a fresh sandbox), the line is one compact row: not the empty conversation's
        // big centred placeholder, with its 32 px icon and 60 px of padding above and below.
        let s = await usageLine(ctx);
        if (!s.five) {
          assert(!s.empty && s.iconSize === '13px' && s.height < 40, `the line with no figures: ${JSON.stringify(s)}`);
        }
        // Check now finds an API-billed login: the line shows this month's spend instead, with no limit set.
        await click(ctx, '#limits-check');
        await waitFor('the line to show the API spend', async () => (await usageLine(ctx)).title === 'API spend', 15_000);
        assert(events(ctx.s).some((e) => e.i >= from && e.event === 'usage-check-asked' && e.billing === 'api'), 'the check was not answered as an API-billed login');
        s = await usageLine(ctx);
        assert(/^\$\d[\d,]*\.\d\d$/.test(s.amount), `the amount reads "${s.amount}"`);
        assert(JSON.stringify(s.parts) === JSON.stringify(['API spend', 'API key', `This month ${s.amount} on this computer`, 'Set a monthly limit']), `the line is ${JSON.stringify(s.parts)}`);
        // The kind of login detected (initialize's account: an API key in use), and why that means spend.
        assert(s.kind === 'API key' && s.source === 'on this computer' && /billed through the Claude API \(API key\)/.test(s.why), `the kind of login: ${JSON.stringify(s)}`);
        assert(events(ctx.s).some((e) => e.i >= from && e.event === 'usage-check-initialize'), 'the check did not send initialize');
        assert(!s.pct && s.bar === undefined && !s.checkNow, `no bar, no % and no Check now without a limit: ${JSON.stringify(s)}`);
        assert(/sessions on this computer only/.test(s.tip), `the tooltip reads "${s.tip}"`);
        assert(!s.empty && s.iconSize === '13px' && s.height < 40, `the spend line is not one compact row: ${JSON.stringify(s)}`);
        assert(s.strip?.text === `mo ${s.amount}` && !/\b(ok|mid|high)\b/.test(s.strip.level), `the top bar item: ${JSON.stringify(s.strip)}`);
        // Set a monthly limit opens the Settings editor on the setting.
        await click(ctx, '#spend-limit-set');
        await waitFor(
          'the Settings editor on claudeSessions.apiSpendLimitUsd',
          async () => ((await ctx.page.locator('.settings-editor .settings-header').first().textContent({ timeout: 1_000 }).catch(() => '')) || '').includes('apiSpendLimitUsd'),
          10_000,
        );
        // VS Code opens it as a modal editor over the window: Escape (twice, as the first may only leave the search
        // box) closes it, so the sidebar can be clicked again.
        await waitFor(
          'the Settings editor to close',
          async () => {
            if (!(await ctx.page.locator('.settings-editor').count())) return true;
            await ctx.page.keyboard.press('Escape');
            return false;
          },
          10_000,
          500,
        );
        passed = true;
      } finally {
        rmSync(apiBillingFile(ctx), { force: true });
        // Even when the scenario failed midway, so no API billing is left stored for later scenarios. After a failure,
        // the failure is what the run reports, not a cleanup that could not finish.
        await (passed ? backToPlan(ctx) : backToPlan(ctx).catch(() => {}));
      }
    },
  },
  {
    name: 'api-spend-with-limit',
    prompt: 'E2E API spend against a limit',
    async run(ctx) {
      writeFileSync(apiBillingFile(ctx), '');
      let passed = false;
      try {
        // A chat's own get_usage after its turn finds the API-billed login too.
        await openTranscript(ctx);
        await chatHereAgain(ctx);
        await send(await transcript(ctx), 'Say something, quick reply.');
        await waitEvent(ctx.s, ctx.id, 'usage-asked', (e) => e.billing === 'api', 30_000);
        await waitFor('the line to show the API spend', async () => (await usageLine(ctx)).title === 'API spend', 10_000);
        assert((await usageLine(ctx)).kind === 'API key', 'the chat did not tell the API key from its initialize account');
        // A limit set in settings.json: the spend is drawn against it, with a bar, a % and when it starts again.
        await setSetting(ctx, 'claudeSessions.apiSpendLimitUsd', 1000);
        await waitFor('the line to measure the spend against $1,000.00', async () => / of \$1,000\.00$/.test((await usageLine(ctx)).amount), 10_000);
        let s = await usageLine(ctx);
        assert(/^\d+%$/.test(s.pct) && /^resets /.test(s.reset) && s.bar !== undefined && !s.setLimit && !s.checkNow, `the line with a limit: ${JSON.stringify(s)}`);
        // It starts again at 00:00 UTC on the 1st, said in local time with the day and the time (SA-185).
        const expected = await monthResetShown(ctx);
        assert(s.reset === expected && /, \d{1,2}:\d{2}/.test(s.reset), `the reset reads "${s.reset}", not "${expected}"`);
        assert(/counted in UTC/.test(s.tip), `the tooltip does not say the month runs in UTC: ${s.tip}`);
        assert(/^mo \d+%$/.test(s.strip?.text ?? ''), `the top bar item: ${JSON.stringify(s.strip)}`);
        // Coloured as the plan windows are, by the rounded %: green under 50, yellow under 80, red from 80, here and in
        // the top bar. Posted to the page as the extension posts it, again on each poll in case a log read re-sends it.
        const post = async (usd, extra = {}) => {
          const page = await transcript(ctx);
          await page.evaluate(
            ([usd, extra]) => {
              const d = new Date();
              const month = { from: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), resetsAt: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) };
              const spend = { source: 'local', amount: usd, currency: 'USD', limit: 50, limitFrom: 'setting', sessions: 1, ...month, billing: 'api', kind: 'API key', ...extra };
              window.postMessage({ type: 'apiSpend', spend }, '*');
            },
            [usd, extra],
          );
          return usageLine(ctx);
        };
        for (const [usd, pct, amount, level, bar] of [
          [12.5, '25%', '$12.50 of $50.00', 'ok', 25],
          [24.8, '50%', '$24.80 of $50.00', 'mid', 49.6],
          [39.8, '80%', '$39.80 of $50.00', 'high', 79.6],
          [61, '122%', '$61.00 of $50.00', 'high', 100],
        ]) {
          await waitFor(`$${usd} to show as ${pct}`, async () => (await post(usd)).pct === pct, 5_000);
          s = await usageLine(ctx);
          assert(s.amount === amount && s.level === level && Math.abs(parseFloat(s.bar) - bar) < 0.01, `at $${usd}: ${JSON.stringify(s)}`);
          assert(s.strip?.text === `mo ${pct}` && new RegExp(`\\b${level}\\b`).test(s.strip.level), `the top bar item at $${usd}: ${JSON.stringify(s.strip)}`);
        }
        // An Enterprise seat billed by usage whose spend Claude Code reports: "Usage spend", its kind, Claude Code's own
        // figure, limit and % (25.1% shows as 25%), labelled as Claude Code's, not this computer's.
        const enterprise = { source: 'claude', currency: 'USD', limit: 500, limitFrom: 'claude', pct: 25.1, sessions: undefined, billing: 'usage', kind: 'Claude Enterprise, billed by usage', note: 'Synthetic note. Learn more: https://example.com/synthetic' };
        await waitFor("Claude Code's figure to show", async () => (await post(125.5, enterprise)).title === 'Usage spend', 5_000);
        s = await usageLine(ctx);
        assert(
          s.kind === 'Claude Enterprise, billed by usage' && s.amount === '$125.50 of $500.00' && s.pct === '25%' && s.level === 'ok' && s.source === 'per Claude Code',
          `Claude Code's figure: ${JSON.stringify(s)}`,
        );
        assert(
          /Claude Code's own figure/.test(s.tip) && /"Synthetic note\. Learn more: https:\/\/example\.com\/synthetic"/.test(s.tip) && !/\]\(/.test(s.tip) && /limit is the one Claude Code reports/.test(s.tip) && /no 5-hour or weekly limits/.test(s.why),
          `the tooltips: ${JSON.stringify(s)}`,
        );
        // The same figure once its month is over (SA-775): "reset", not last month's spend as this month's.
        await waitFor("last month's figure to show as reset", async () => (await post(125.5, { ...enterprise, resetsAt: Date.now() - 1000 })).pct === 'reset', 5_000);
        s = await usageLine(ctx);
        assert(!s.amount && !s.reset && !s.source && /started again at 0 on /.test(s.tip), `last month's figure: ${JSON.stringify(s)}`);
        assert(s.strip?.text === 'mo reset' && /\breset\b/.test(s.strip.level), `the top bar item after the reset: ${JSON.stringify(s.strip)}`);
        passed = true;
      } finally {
        rmSync(apiBillingFile(ctx), { force: true });
        // As in api-spend-no-limit: the setting and the stored billing are put back even after a failure, which is then
        // what the run reports.
        for (const restore of [() => setSetting(ctx, 'claudeSessions.apiSpendLimitUsd', undefined), () => backToPlan(ctx)]) {
          await (passed ? restore() : restore().catch(() => {}));
        }
      }
    },
  },
  {
    name: 'plan-extra-usage',
    prompt: 'E2E plan extra usage on',
    async run(ctx) {
      await openTranscript(ctx);
      // This needs a plan's line, which has Check now. The login's billing is stored, so an earlier scenario that left
      // an API-billed login there shows its spend instead, with no Check now (SA-243): a `limits` turn makes it a plan
      // again first. The chat it starts does not stop Check now, which runs a process of its own.
      await waitFor('the usage line to show', async () => !!(await usageLine(ctx)).title, 10_000);
      if (!(await usageLine(ctx)).checkNow) await backToPlan(ctx);
      writeFileSync(extraUsageFile(ctx), 'on');
      let passed = false;
      try {
        const from = events(ctx.s).length;
        await waitFor('the Plan usage line to offer Check now', async () => (await usageLine(ctx)).checkNow, 10_000);
        // Check now on a plan with paid extra usage on: the windows, then Extra usage after them.
        await click(ctx, '#limits-check');
        await waitFor('the extra usage to show', async () => (await planLine(ctx)).extra?.pct === '25%', 15_000);
        assert(events(ctx.s).some((e) => e.i >= from && e.event === 'usage-check-asked' && e.billing === 'plan'), 'the check was not answered as a plan');
        let s = await planLine(ctx);
        assert(s.title === 'Plan usage' && s.five === '23%' && s.week === '64%', `the windows: ${JSON.stringify(s)}`);
        assert(JSON.stringify(s.rows) === '["five_hour","seven_day","extra"]', `the rows in order: ${JSON.stringify(s.rows)}`);
        assert(
          s.extra.label === 'Extra usage' && s.extra.amount === '$12.50 of $50.00' && s.extra.level === 'ok' && s.extra.bar === '25%' && s.extra.reset === (await monthResetShown(ctx)),
          `the extra usage: ${JSON.stringify(s.extra)}`,
        );
        assert(/"Synthetic note\. Learn more: https:\/\/example\.com\/synthetic"/.test(s.extra.tip) && !/\]\(/.test(s.extra.tip) && /\$12\.50 of \$50\.00 monthly limit \(25%\)/.test(s.extra.tip), `the tooltip reads "${s.extra.tip}"`);
        // The top bar stays on the first window.
        assert(s.strip?.text === '5h 23%', `the top bar item: ${JSON.stringify(s.strip)}`);
        // In a narrow editor the row wraps between its parts: nothing in it sticks out of the line.
        const narrow = await (await transcript(ctx)).evaluate(() => {
          const box = document.getElementById('limits');
          box.style.maxWidth = '240px';
          const right = box.getBoundingClientRect().right;
          const row = box.querySelector('.limit[data-window="extra"]');
          const out = [row, ...row.children].filter((el) => el.getBoundingClientRect().right > right + 0.5).map((el) => el.className);
          box.style.maxWidth = '';
          return out;
        });
        assert(!narrow.length, `at 240 px these stick out of the line: ${JSON.stringify(narrow)}`);
        // Posted to the page as the extension posts it, again on each poll in case a log read re-sends the figures.
        const post = async (windows, extra) => {
          const page = await transcript(ctx);
          await page.evaluate(
            ([windows, extra]) => {
              const now = Date.now();
              const d = new Date();
              const resetsAt = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
              const w = (id, label, usedPct, h) => ({ id, label, usedPct, resetsAt: now + h * 3600_000, reset: false });
              const shown = windows === 'reset' ? [w('five_hour', '5-hour', 86, -1), w('seven_day', 'Weekly', 12, -2)] : [w('five_hour', '5-hour', 23, 2), w('seven_day', 'Weekly', 64, 50)];
              window.postMessage({ type: 'limits', limits: { at: now, windows: shown, extra: { ...extra, at: now, resetsAt } } }, '*');
            },
            [windows, extra],
          );
          return planLine(ctx);
        };
        const extra = { used: 12.5, currency: 'USD', limit: 50, pct: 25, note: 'A synthetic disclaimer for the e2e run.' };
        // Every window reset: the top bar shows the extra usage instead, coloured as on the line.
        await waitFor('the top bar to show the extra usage', async () => (await post('reset', extra)).strip?.text === 'extra 25%', 5_000);
        assert(/\bok\b/.test((await planLine(ctx)).strip.level), 'the top bar item is not green at 25%');
        // The monthly limit reached: "reached", a full red bar, on the line and in the top bar.
        const reached = { ...extra, used: 50, pct: 100, reached: true };
        await waitFor('the limit to show as reached', async () => (await post('reset', reached)).extra?.pct === 'reached', 5_000);
        s = await planLine(ctx);
        assert(s.extra.level === 'high' && s.extra.bar === '100%' && s.extra.amount === '$50.00 of $50.00', `reached: ${JSON.stringify(s.extra)}`);
        assert(s.strip?.text === 'extra reached' && /\bhigh\b/.test(s.strip.level), `the top bar item at the limit: ${JSON.stringify(s.strip)}`);
        // No monthly limit, in euros: the amount alone, with no bar; the top bar back on the first window.
        await waitFor('the amount with no limit', async () => (await post('windows', { used: 8.4, currency: 'EUR' })).extra?.amount === '€8.40', 5_000);
        s = await planLine(ctx);
        assert(!s.extra.pct && s.extra.bar === undefined && /no monthly limit/.test(s.extra.tip), `no limit: ${JSON.stringify(s.extra)}`);
        assert(s.strip?.text === '5h 23%', `the top bar item: ${JSON.stringify(s.strip)}`);
        passed = true;
      } finally {
        rmSync(extraUsageFile(ctx), { force: true });
        // Leave none behind, even when the scenario failed midway: with the file gone, the next check's reply has no
        // extra usage, which takes the stored figure off the line, so later scenarios in a full run never see the row.
        const clear = async () => {
          await waitFor('Check now to be free', async () => !(await planLine(ctx)).checking, 10_000);
          await click(ctx, '#limits-check');
          await waitFor('the extra usage to go', async () => !(await planLine(ctx)).extra, 15_000);
        };
        // After a failure, the failure is what the run reports, not a cleanup that could not finish.
        await (passed ? clear() : clear().catch(() => {}));
      }
    },
  },
  {
    name: 'plan-extra-usage-off',
    prompt: 'E2E plan extra usage off',
    async run(ctx) {
      writeFileSync(extraUsageFile(ctx), 'off');
      try {
        // A chat's own get_usage after a `limits` turn: both blocks come with numbers, but off, with a disabled_reason.
        await chatHere(await openTranscript(ctx));
        await send(await transcript(ctx), 'Show the usage limits, quick reply.');
        await waitEvent(ctx.s, ctx.id, 'usage-asked', (e) => e.billing === 'plan', 30_000);
        await waitFor('the windows to show', async () => !!(await planLine(ctx)).five, 10_000);
        // The line stays exactly as a plan's: the windows, the age and Check now, and nothing about extra usage, for a
        // while after the reply.
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline) {
          const s = await planLine(ctx);
          assert(!s.extra && !s.rows.includes('extra'), `extra usage shows while off: ${JSON.stringify(s)}`);
          await new Promise((r) => setTimeout(r, 250));
        }
        const s = await planLine(ctx);
        assert(JSON.stringify(s.rows) === '["five_hour","seven_day"]', `the rows: ${JSON.stringify(s.rows)}`);
        assert(s.parts[0] === 'Plan usage' && s.parts.length === 5 && /^Read /.test(s.parts[3]) && s.parts[4] === 'Check now', `the line is ${JSON.stringify(s.parts)}`);
        assert(/^5h \d+%$/.test(s.strip?.text ?? ''), `the top bar item: ${JSON.stringify(s.strip)}`);
        // Check now's reply has them off too: still none.
        const from = events(ctx.s).length;
        await click(ctx, '#limits-check');
        await waitFor('the check to be answered', () => events(ctx.s).some((e) => e.i >= from && e.event === 'usage-check-asked'), 15_000);
        await waitFor('the check to end', async () => !(await planLine(ctx)).checking, 10_000);
        assert(!(await planLine(ctx)).extra, 'extra usage shows after Check now');
      } finally {
        rmSync(extraUsageFile(ctx), { force: true });
      }
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(ctx)), 30_000);
    },
  },
  {
    name: 'plan-model-limit',
    prompt: 'E2E plan per-model weekly limit',
    async run(ctx) {
      await openTranscript(ctx);
      // As plan-extra-usage: this needs a plan's line, with Check now.
      await waitFor('the usage line to show', async () => !!(await usageLine(ctx)).title, 10_000);
      if (!(await usageLine(ctx)).checkNow) await backToPlan(ctx);
      writeFileSync(modelScopedFile(ctx), 'on');
      let passed = false;
      try {
        const from = events(ctx.s).length;
        await waitFor('the Plan usage line to offer Check now', async () => (await usageLine(ctx)).checkNow, 10_000);
        // Check now on a plan whose reply has one per-model weekly limit: a row for it after the weekly window, named
        // as the reply names it. Its limits[] repeats the 5-hour and weekly windows, which show once each.
        await click(ctx, '#limits-check');
        await waitFor('the per-model limit to show', async () => (await modelRow(ctx)).row?.pct === '37%', 15_000);
        assert(events(ctx.s).some((e) => e.i >= from && e.event === 'usage-check-asked' && e.billing === 'plan'), 'the check was not answered as a plan');
        const s = await modelRow(ctx);
        assert(JSON.stringify(s.rows) === `["five_hour","seven_day","${MODEL_ROW}"]`, `the rows in order: ${JSON.stringify(s.rows)}`);
        assert(s.five === '23%' && s.week === '64%', `the windows: ${JSON.stringify(s)}`);
        assert(
          s.row.label === 'Weekly Stand-in Opus' && /\bok\b/.test(s.row.level) && s.row.bar === '37%' && /^resets /.test(s.row.reset),
          `the per-model row: ${JSON.stringify(s.row)}`,
        );
        assert(/Weekly Stand-in Opus limit: 37% used, resets .*A weekly limit for Stand-in Opus only/.test(s.row.tip), `the tooltip reads "${s.row.tip}"`);
        // The top bar stays on the first window.
        assert(s.strip?.text === '5h 23%', `the top bar item: ${JSON.stringify(s.strip)}`);
        // In a narrow editor the row wraps between its parts and a long name is cut: nothing sticks out of the line.
        const narrow = await (await transcript(ctx)).evaluate((id) => {
          const box = document.getElementById('limits');
          box.style.maxWidth = '200px';
          const right = box.getBoundingClientRect().right;
          const row = [...box.querySelectorAll('.limit')].find((el) => el.dataset.window === id);
          const out = [row, ...row.children].filter((el) => el.getBoundingClientRect().right > right + 0.5).map((el) => el.className);
          box.style.maxWidth = '';
          return out;
        }, MODEL_ROW);
        assert(!narrow.length, `at 200 px these stick out of the line: ${JSON.stringify(narrow)}`);
        passed = true;
      } finally {
        // Leave none behind, even when the scenario failed midway: a reply whose model_scoped is empty takes the stored
        // row off the line, so later scenarios in a full run never see it.
        writeFileSync(modelScopedFile(ctx), 'none');
        const clear = async () => {
          await waitFor('Check now to be free', async () => !(await planLine(ctx)).checking, 10_000);
          await click(ctx, '#limits-check');
          await waitFor('the per-model limit to go', async () => !(await modelRow(ctx)).row, 15_000);
        };
        try {
          await (passed ? clear() : clear().catch(() => {}));
        } finally {
          rmSync(modelScopedFile(ctx), { force: true });
        }
      }
    },
  },
  {
    name: 'end-chat-mid-reply',
    prompt: 'E2E end the chat mid-reply',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      await click(ctx, '#chat-end');
      await waitFor('the chat bar to say the reply is finishing', async () => /Chat ended: Claude is finishing/.test(await chatState(ctx)), 5_000);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      await waitEvent(ctx.s, ctx.id, 'exit');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'interrupt'), 'End chat interrupted the reply');
      assert(logText(ctx.s, ctx.id).includes(LAST_LINE), 'the log does not have the whole reply');
      await waitFor('the finished reply in the logged conversation', () => logged(ctx, LAST_LINE), 15_000);
    },
  },
  {
    // SA-503: the live reply went as the process exited, and the logged one came up to 1.5 s later, rising into place.
    name: 'end-chat-reply-stays',
    prompt: 'E2E the reply stays on screen after End chat',
    async run(ctx) {
      await endMidReply(ctx);
      await watchRises(ctx);
      // From here on each frame notes where the reply's last line is: pending, logged, both or neither.
      await (await transcript(ctx)).evaluate((line) => {
        const has = (sel) => [...document.querySelectorAll(sel)].some((m) => m.textContent.includes(line));
        window.__replyAt = [];
        const look = () => {
          const at = [has('#chat-live .msg') && 'live', has('.conversation .msg.assistant') && 'logged'].filter(Boolean).join('+') || 'neither';
          const prev = window.__replyAt.at(-1);
          if (prev?.at === at) prev.ms = Math.round(performance.now() - prev.from);
          else window.__replyAt.push({ at, from: performance.now(), ms: 0 });
          window.__replyLook = requestAnimationFrame(look);
        };
        look();
      }, LAST_LINE);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      await waitEvent(ctx.s, ctx.id, 'exit');
      await waitFor('the logged reply alone', async () =>
        (await transcript(ctx)).evaluate(() => window.__replyAt?.at(-1)?.at === 'logged' && !document.querySelector('#chat-live .msg')), 15_000);
      // The usual log read, 1.5 s after the last write, must not bring the reply in again.
      await new Promise((r) => setTimeout(r, 2_500));
      const seen = await (await transcript(ctx)).evaluate(() => {
        cancelAnimationFrame(window.__replyLook);
        return window.__replyAt.map(({ at, ms }) => ({ at, ms }));
      });
      const from = seen.findIndex((s) => s.at !== 'neither');
      assert(seen[from]?.at === 'live', `the reply's end first showed as ${JSON.stringify(seen)}, not live`);
      assert(!seen.slice(from).some((s) => s.at === 'neither'), `the reply was off the page for a while: ${JSON.stringify(seen)}`);
      const rose = await risen(ctx);
      assert(!rose.length, `messages rose into place: ${JSON.stringify(rose)}`);
    },
  },
  {
    name: 'stop',
    prompt: 'E2E stop the reply',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Held, never released (SA-384): Stop ends the hold, so it always lands mid-reply.
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'interrupt', undefined, 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'interrupted', 5_000);
      await waitFor('the chat bar to say the turn stopped', async () => /Last turn stopped/.test(await chatState(ctx)), 10_000);
      assert(!logText(ctx.s, ctx.id).includes(LAST_LINE), 'the reply ran to the end after Stop');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'exit'), 'Stop ended the process; it should stay up for the next turn');
    },
  },
  {
    // SA-670: Claude Code answers an interrupt it reads before the turn has begun, and begins the turn all the same.
    name: 'stop-before-turn-begins',
    prompt: 'E2E stop before the turn begins',
    async run(ctx) {
      const first = `${HELD_REPLY} This one starts late.`;
      const next = 'Tell me twelve lines after that.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, first);
      await waitEvent(ctx.s, ctx.id, 'turn-waiting');
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'interrupt', undefined, 5_000);
      await waitFor('the chat bar to say that it stops', async () => /^Stopping…/.test(await chatState(ctx)), 5_000);
      assert(await (await transcript(ctx)).isVisible('#chat-stop'), 'Stop is hidden before the turn has ended');
      // Sent after Stop: it waits for the turn that is stopped, with no Send now, and then runs.
      await send(await transcript(ctx), next);
      await waitFor('the next message to be queued', async () => (await queuedShown(ctx)).some((t) => t.includes(next)), 5_000);
      assert((await (await transcript(ctx)).$$('#chat-live button[data-queued="send"]')).length === 0, 'Send now is offered while the stop is under way');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'the turn began before it was let go');
      writeFileSync(path.join(ctx.s.claudeConfig, `e2e-start-${ctx.id}`), '');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'interrupted', 10_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      const count = (event) => events(ctx.s, ctx.id).filter((e) => e.event === event).length;
      assert(count('interrupt') === 2 && count('turn-start') === 2 && count('start') === 1, `interrupts, turns, processes: ${count('interrupt')}, ${count('turn-start')}, ${count('start')}`);
      await waitFor('the chat bar to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
      assert((await composerText(ctx)) === '', 'a message is back in the box though both are in the session');
      assert(logText(ctx.s, ctx.id).includes(first) && logText(ctx.s, ctx.id).includes(next), 'a message is not in the log');
    },
  },
  {
    name: 'permission-allow',
    prompt: 'E2E allow a permission',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Checked: once, as the run's first scenario, this message never reached the extension (SA-250).
      await sendChecked(ctx, 'Run a command that needs permission.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      await (await transcript(ctx)).waitForSelector('#chat-live .chat-permission.active button[data-perm="allow"]', { timeout: 10_000 });
      await waitFor('the chat bar to wait for an answer', async () => /Waiting for your answer/.test(await chatState(ctx)));
      await click(ctx, '#chat-live button[data-perm="allow"]');
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor('the reply after Allow in the logged conversation', () => logged(ctx, 'printed the word stand-in'), 15_000);
    },
  },
  {
    name: 'permission-deny',
    prompt: 'E2E deny a permission',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Run a command that needs permission.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      await (await transcript(ctx)).waitForSelector('#chat-live .chat-permission.active button[data-perm="deny"]', { timeout: 10_000 });
      await click(ctx, '#chat-live button[data-perm="deny"]');
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      assert(answer.behavior === 'deny', `the stand-in got "${answer.behavior}", not deny`);
      assert(/declined/i.test(answer.message ?? ''), `the deny message was "${answer.message}"`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor('the reply after Deny in the logged conversation', () => logged(ctx, 'carrying on without it'), 15_000);
      // The logged call reads as declined, as the card did, not failed (SA-229).
      const row = await loggedTool(ctx, 'Bash');
      assert(row?.title === 'Declined' && /\bdeclined\b/.test(row.cls) && !/\bfailed\b/.test(row.cls), `the logged Bash row: ${JSON.stringify(row)}`);
      assert(row.note === undefined, `the logged Bash row has a note: ${row.note}`);
    },
  },
  {
    // A notification when the reply finishes out of view, with Show to bring the tab back (SA-116); none for a card
    // that came up while the tab was in front.
    name: 'notify-reply-finished',
    prompt: 'E2E notify when the reply finishes',
    async run(ctx) {
      const toasts = () => ctx.page.locator('.notifications-toasts .notification-toast');
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Run a command that needs permission, slowly.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      await (await transcript(ctx)).waitForSelector('#chat-live .chat-permission.active button[data-perm="allow"]', { timeout: 10_000 });
      await new Promise((r) => setTimeout(r, 1000));
      assert(!/wants to use/.test(await toastText(ctx)), 'a card shown in the tab in front was notified');
      await click(ctx, '#chat-live button[data-perm="allow"]');
      await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      // Another editor in front while the reply goes on.
      await openUntitledFile(ctx);
      await waitFor('the transcript tab to go to the back', async () => (await ctx.page.locator('.tabs-container .tab.active', { hasText: ctx.title }).count()) === 0, 10_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      await waitFor('the notification that the reply finished', async () => /finished replying in "E2E notify when the reply finishes"/.test(await toastText(ctx)), 10_000);
      assert(!/wants to use/.test(await toastText(ctx)), 'the card was notified once the tab went to the back');
      await toasts().filter({ hasText: 'finished replying' }).locator('.monaco-button', { hasText: 'Show' }).first().click();
      await waitFor('Show to bring the transcript tab to the front', async () => (await ctx.page.locator('.tabs-container .tab.active', { hasText: ctx.title }).count()) === 1, 10_000);
      await waitFor('the notification to close', async () => !/finished replying/.test(await toastText(ctx)), 5_000);
    },
  },
  {
    // Deny with note (SA-118): the note box opens under the buttons, Cancel closes it, and Enter sends the deny with
    // the typed note, which reaches Claude as the deny message.
    name: 'permission-deny-with-note',
    prompt: 'E2E deny a permission with a note',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Run a command that needs permission.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      const card = '#chat-live .chat-permission.active';
      const open = `${card} button[data-deny-note="open"]`;
      const box = `${card} .perm-note`;
      const text = `${box} input[data-deny-text]`;
      await (await transcript(ctx)).waitForSelector(open, { timeout: 10_000 });
      const shown = async () => (await transcript(ctx)).$eval(box, (el) => !el.hidden);
      assert(!(await shown()), 'the note box was open before Deny with note was pressed');
      await click(ctx, open);
      await waitFor('the note box to open', shown, 5_000);
      await click(ctx, `${box} button[data-deny-note="cancel"]`);
      await waitFor('Cancel to close the note box', async () => !(await shown()), 5_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'permission-answered'), 'Cancel answered the request');
      await click(ctx, open);
      await waitFor('the note box to open again', shown, 5_000);
      const sendEnabled = async () => (await transcript(ctx)).$eval(`${box} button[data-deny-note="send"]`, (b) => !b.disabled);
      assert(!(await sendEnabled()), 'the note Deny was enabled with nothing typed');
      await (await transcript(ctx)).fill(text, 'Use the scratch folder instead.');
      await waitFor('the note Deny to be enabled once a note is typed', sendEnabled, 5_000);
      await (await transcript(ctx)).press(text, 'Enter');
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      assert(answer.behavior === 'deny', `the stand-in got "${answer.behavior}", not deny`);
      assert(answer.message === 'The user declined this tool call and said: Use the scratch folder instead.', `the deny message was "${answer.message}"`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(logText(ctx.s, ctx.id).includes('said: Use the scratch folder instead.'), 'the note is not in the logged tool result');
      await waitFor('the reply after the deny in the logged conversation', () => logged(ctx, 'carrying on without it'), 15_000);
      // The logged call reads as declined, with the note under it (SA-229).
      const row = await loggedTool(ctx, 'Bash');
      assert(row?.title === 'Declined' && /\bdeclined\b/.test(row.cls) && !/\bfailed\b/.test(row.cls), `the logged Bash row: ${JSON.stringify(row)}`);
      assert(row.note === 'You said: Use the scratch folder instead.', `the note under the logged Bash row: ${row.note}`);
    },
  },
  {
    // View diff on an Edit card (SA-123): a read-only diff of the file now against it with Claude's change opens in an
    // editor tab named after the file, and Deny on the card closes it.
    name: 'permission-edit-view-diff',
    prompt: 'E2E view the diff of an edit',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Edit file notes, please.');
      const asked = await waitEvent(ctx.s, ctx.id, 'edit-asked');
      const name = path.basename(asked.file);
      const card = '#chat-live .chat-permission.active';
      // The page can be rebuilt (a new frame) while the card waits beside the diff, so each look and click finds the
      // frame again (SA-222).
      await waitInTranscript(ctx, `${card} button[data-perm-diff="view"]`, 'the card to offer View diff');
      await waitInTranscript(ctx, `${card} button[data-perm-diff="edit"]`, 'the card to offer Edit, then allow', 1_000);
      await click(ctx, `${card} button[data-perm-diff="view"]`);
      const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: `${name} (now) ↔ Claude's proposal` });
      await waitFor('the diff tab to open', async () => (await diffTab.count()) === 1, 10_000);
      await waitFor("the diff's right side to hold Claude's change", async () => editorShows(await modifiedSide(ctx).textContent(), 'hello world'), 10_000);
      await click(ctx, `${card} button[data-perm="deny"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'edit-answered', undefined, 5_000);
      assert(answer.behavior === 'deny', `the stand-in got "${answer.behavior}", not deny`);
      await waitFor('Deny to close the diff tab', async () => (await diffTab.count()) === 0, 10_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(readFileSync(asked.file, 'utf8') === 'alpha\nhelo world\nomega\n', 'the denied edit changed the file');
    },
  },
  {
    // Edit, then allow on an Edit card (SA-123): the diff's right side is editable; Allow with my edits sends the text
    // typed there, not saved, as the call's input, closes the diff without asking to save, and Claude is told.
    name: 'permission-edit-then-allow',
    prompt: 'E2E edit a proposed edit before allowing it',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Edit file notes, please.');
      const asked = await waitEvent(ctx.s, ctx.id, 'edit-asked');
      const name = path.basename(asked.file);
      const card = '#chat-live .chat-permission.active';
      // The page can be rebuilt (a new frame) while the card waits beside the diff, so each look and click finds the
      // frame again (SA-222).
      await waitInTranscript(ctx, `${card} button[data-perm-diff="edit"]`, 'the card to offer Edit, then allow');
      await click(ctx, `${card} button[data-perm-diff="edit"]`);
      const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: `${name} (now) ↔ your edit of Claude's proposal` });
      await waitFor('the editable diff tab to open', async () => (await diffTab.count()) === 1, 10_000);
      await waitInTranscript(ctx, `${card} button[data-perm-diff="allow"]`, 'the card to offer Allow with my edits');
      const right = modifiedSide(ctx);
      await waitFor("the editable side to hold Claude's change", async () => editorShows(await right.textContent(), 'hello world'), 10_000);
      await right.click();
      await ctx.page.keyboard.press('Control+End');
      await ctx.page.keyboard.type('typed by the user');
      await waitFor('the typed text to show in the diff', async () => editorShows(await right.textContent(), 'typed by the user'), 5_000);
      await click(ctx, `${card} button[data-perm-diff="allow"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'edit-answered', undefined, 5_000);
      assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
      const sent = answer.updatedInput ?? {};
      assert(sent.file_path === asked.file, `the edited input names ${sent.file_path}`);
      assert(/typed by the user/.test(sent.new_string ?? ''), `the edited input's new_string is ${JSON.stringify(sent.new_string)}`);
      await waitFor('the diff tab to close, with no save prompt', async () => (await diffTab.count()) === 0, 10_000);
      assert((await ctx.page.locator('.monaco-dialog-box').count()) === 0, 'a dialog opened as the diff closed');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      const text = readFileSync(asked.file, 'utf8');
      assert(text === 'alpha\nhello world\nomega\ntyped by the user', `the file holds ${JSON.stringify(text)}`);
      assert(logText(ctx.s, ctx.id).includes('The user modified your proposed changes'), 'the logged tool result does not say the user changed it');
    },
  },
  {
    // Edit, then allow on an Edit card, with the change edited back to the file as it is (SA-123): the card is denied
    // with the kept message, and the Edit call reads as declined, not failed, in the live row and the logged one (SA-238).
    name: 'permission-edit-kept',
    prompt: 'E2E keep the file as it is on an edit card',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Edit file notes, please.');
      const asked = await waitEvent(ctx.s, ctx.id, 'edit-asked');
      const name = path.basename(asked.file);
      const card = '#chat-live .chat-permission.active';
      // The page can be rebuilt (a new frame) while the card waits beside the diff, so each look and click finds the
      // frame again (SA-222).
      await waitInTranscript(ctx, `${card} button[data-perm-diff="edit"]`, 'the card to offer Edit, then allow');
      await click(ctx, `${card} button[data-perm-diff="edit"]`);
      const diffTab = ctx.page.locator('.tabs-container .tab', { hasText: `${name} (now) ↔ your edit of Claude's proposal` });
      await waitFor('the editable diff tab to open', async () => (await diffTab.count()) === 1, 10_000);
      await waitInTranscript(ctx, `${card} button[data-perm-diff="allow"]`, 'the card to offer Allow with my edits');
      const right = modifiedSide(ctx);
      await waitFor("the editable side to hold Claude's change", async () => editorShows(await right.textContent(), 'hello world'), 10_000);
      // Back to the file as it is: "hello" on line 2 loses its second l.
      await right.click();
      await ctx.page.keyboard.press('Control+Home');
      await ctx.page.keyboard.press('ArrowDown');
      await ctx.page.keyboard.press('Home');
      for (let i = 0; i < 3; i++) {
        await ctx.page.keyboard.press('ArrowRight');
      }
      await ctx.page.keyboard.press('Delete');
      await waitFor('the diff to show the file as it is', async () => editorShows(await right.textContent(), 'helo world'), 5_000);
      // The live Edit row shows only until the next log read drops it, so the page watches for it going denied from
      // before the answer is sent rather than polling for it (as hook-blocked does). That read can come before the
      // answer: it has no set time, and as it brings in the session's first tool call it rebuilds the page (SA-222).
      // Then no live row is left to show the answer, which this run cannot check ("gone"), and the logged row below
      // still must read as declined. A row that shows the answer must show it as declined.
      const liveRow = (await transcript(ctx))
        .evaluate(
          () =>
            new Promise((resolve) => {
              const look = () => {
                const row = [...document.querySelectorAll('#chat-live .chat-tool')].find((r) => r.querySelector('.tool-name')?.textContent === 'Edit');
                if (!row) return 'gone: the log read dropped the live row first';
                const title = row.querySelector('.status')?.getAttribute('data-tip');
                return title !== 'Running' ? `${row.classList.contains('denied') ? 'denied' : 'not denied'}: ${title}` : undefined;
              };
              const now = look();
              if (now) return resolve(now);
              const seen = new MutationObserver(() => {
                const got = look();
                if (got) {
                  seen.disconnect();
                  resolve(got);
                }
              });
              seen.observe(document.body, { childList: true, subtree: true, attributes: true });
              setTimeout(() => {
                seen.disconnect();
                resolve('never shown');
              }, 30_000);
            }),
        )
        .catch((err) => (/Frame (was|has been) detached|Execution context was destroyed/.test(err.message) ? 'gone: the log read rebuilt the page first' : `the watch failed: ${err.message}`));
      await click(ctx, `${card} button[data-perm-diff="allow"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'edit-answered', undefined, 5_000);
      assert(answer.behavior === 'deny', `the stand-in got "${answer.behavior}", not deny`);
      assert(answer.message === 'The user reviewed the change and kept the file as it is.', `the deny message was "${answer.message}"`);
      await waitFor('the diff tab to close, with no save prompt', async () => (await diffTab.count()) === 0, 10_000);
      assert((await ctx.page.locator('.monaco-dialog-box').count()) === 0, 'a dialog opened as the diff closed');
      const live = await liveRow;
      assert(live === 'denied: Declined' || live.startsWith('gone:'), `the live Edit row: ${live}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(readFileSync(asked.file, 'utf8') === 'alpha\nhelo world\nomega\n', 'the kept edit changed the file');
      await waitFor('the reply after the kept edit in the logged conversation', () => logged(ctx, 'carrying on without it'), 15_000);
      const row = await loggedTool(ctx, 'Edit');
      assert(row?.title === 'Declined' && /\bdeclined\b/.test(row.cls) && !/\bfailed\b/.test(row.cls), `the logged Edit row: ${JSON.stringify(row)}`);
      assert(row.note === undefined, `the logged Edit row has a note: ${row.note}`);
    },
  },
  {
    // View diff and Edit, then allow on an Edit card for a .md file while *.md opens in the markdown preview (SA-172):
    // both open VS Code's text diff editor, not the preview, and the editable side can still be typed in.
    name: 'permission-edit-markdown-diff',
    prompt: 'E2E view and edit the diff of a markdown edit',
    async run(ctx) {
      await withEditorAssociations(ctx, MARKDOWN_PREVIEW, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Edit file markdown notes, please.');
        const asked = await waitEvent(ctx.s, ctx.id, 'edit-asked');
        const name = path.basename(asked.file);
        assert(name.endsWith('.md'), `the stand-in asked to edit ${name}, not a .md file`);
        const card = '#chat-live .chat-permission.active';
        // The page can be rebuilt (a new frame) while the card waits beside the diff, so each look and click finds the
        // frame again (SA-222).
        const cardHas = (button, what) => waitInTranscript(ctx, `${card} button[data-perm-diff="${button}"]`, what);
        await cardHas('view', 'the card to offer View diff');
        await click(ctx, `${card} button[data-perm-diff="view"]`);
        const viewTab = ctx.page.locator('.tabs-container .tab', { hasText: `${name} (now) ↔ Claude's proposal` });
        await waitFor('the diff tab to open', async () => (await viewTab.count()) === 1, 10_000);
        await waitFor("a text diff editor with Claude's change on its right", () => textDiffShows(ctx.page, 'hello world'), 10_000);
        assert(!(await markdownPreviewOpen(ctx.page)), 'View diff opened a markdown preview');
        // Closing the read-only diff answers nothing, and leaves one diff open at a time for the editable one.
        await viewTab.hover();
        await viewTab.locator('.tab-actions .action-label').click();
        await waitFor('the diff tab to close', async () => (await viewTab.count()) === 0, 10_000);
        await click(ctx, `${card} button[data-perm-diff="edit"]`);
        const editTab = ctx.page.locator('.tabs-container .tab', { hasText: `${name} (now) ↔ your edit of Claude's proposal` });
        await waitFor('the editable diff tab to open', async () => (await editTab.count()) === 1, 10_000);
        await cardHas('allow', 'the card to offer Allow with my edits');
        assert(!(await markdownPreviewOpen(ctx.page)), 'Edit, then allow opened a markdown preview');
        const right = modifiedSide(ctx);
        await waitFor("the editable side to hold Claude's change", async () => editorShows(await right.textContent(), 'hello world'), 10_000);
        await right.click();
        await ctx.page.keyboard.press('Control+End');
        await ctx.page.keyboard.type('typed by the user');
        await waitFor('the typed text to show in the diff', async () => editorShows(await right.textContent(), 'typed by the user'), 5_000);
        await click(ctx, `${card} button[data-perm-diff="allow"]`);
        const answer = await waitEvent(ctx.s, ctx.id, 'edit-answered', undefined, 5_000);
        assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
        assert(/typed by the user/.test(answer.updatedInput?.new_string ?? ''), `the edited input's new_string is ${JSON.stringify(answer.updatedInput?.new_string)}`);
        await waitFor('the diff tab to close, with no save prompt', async () => (await editTab.count()) === 0, 10_000);
        assert((await ctx.page.locator('.monaco-dialog-box').count()) === 0, 'a dialog opened as the diff closed');
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
        const text = readFileSync(asked.file, 'utf8');
        assert(text === 'alpha\nhello world\nomega\ntyped by the user', `the file holds ${JSON.stringify(text)}`);
      });
    },
  },
  {
    // Claude's questions (AskUserQuestion, SA-114): a card with each question's options, a multi-select and Other.
    name: 'ask-question-answer',
    prompt: 'E2E answer Claude questions',
    async run(ctx) {
      await withStackedQuestions(ctx, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Ask me a question before you start.');
        await waitEvent(ctx.s, ctx.id, 'question-asked');
        const card = '#chat-live .chat-ask.active';
        const submit = `${card} button[data-ask="submit"]`;
        const page = await transcript(ctx);
        await page.waitForSelector(submit, { timeout: 10_000 });
        const text = await page.$eval(card, (el) => el.textContent || '');
        for (const want of ['Claude has 2 questions for you', 'Which colour should the label be?', 'A cool label', 'Which fruits go in the bowl?', 'Pick any that apply', 'Other']) {
          assert(text.includes(want), `the question card does not show "${want}": ${text.slice(0, 300)}`);
        }
        assert(!(await page.$(`${card} button[data-perm="allow"]`)), 'the question card has a plain Allow, which sends no answers');
        const enabled = async () => (await transcript(ctx)).$eval(submit, (b) => !b.disabled);
        assert(!(await enabled()), 'Send answers was enabled before any question was answered');
        await click(ctx, `${card} .ask-q[data-q="0"] input[data-ask-option][value="1"]`);
        assert(!(await enabled()), 'Send answers was enabled with the fruit question unanswered');
        await click(ctx, `${card} .ask-q[data-q="1"] input[data-ask-option][value="0"]`);
        // Typing under Other picks Other, so the typed fruit goes too.
        await (await transcript(ctx)).fill(`${card} .ask-q[data-q="1"] input[data-ask-text]`, 'Plums');
        await waitFor('Send answers to be enabled once every question has an answer', enabled, 5_000);
        await click(ctx, submit);
        const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 5_000);
        assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
        const want = { 'Which colour should the label be?': 'Blue', 'Which fruits go in the bowl?': 'Apple, Plums' };
        assert(JSON.stringify(answer.answers) === JSON.stringify(want), `the stand-in got the answers ${JSON.stringify(answer.answers)}`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
        await waitFor("Claude's reply with the answers in the logged conversation", () => logged(ctx, 'Which fruits go in the bowl? Apple, Plums.'), 15_000);
      });
    },
  },
  {
    name: 'ask-question-skip',
    prompt: 'E2E skip Claude questions',
    async run(ctx) {
      await withStackedQuestions(ctx, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await send(frame, 'Ask me a question before you start.');
        await waitEvent(ctx.s, ctx.id, 'question-asked');
        await (await transcript(ctx)).waitForSelector('#chat-live .chat-ask.active button[data-ask="skip"]', { timeout: 10_000 });
        await click(ctx, '#chat-live .chat-ask.active button[data-ask="skip"]');
        const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 5_000);
        assert(answer.behavior === 'deny', `the stand-in got "${answer.behavior}", not deny`);
        assert(/not to answer/i.test(answer.message ?? ''), `the skip message was "${answer.message}"`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
        await waitFor('the reply after Skip in the logged conversation', () => logged(ctx, 'carrying on without them'), 15_000);
      });
    },
  },
  {
    // Several questions one at a time (SA-488): moving back and forth by mouse and keyboard, picks and Other text kept
    // through that, a page drawn anew and a change of layout, and what is still unanswered said on the last question.
    name: 'ask-one-at-a-time',
    prompt: 'E2E three questions one at a time',
    async run(ctx) {
      await askThree(ctx);
      try {
        await askShows(ctx, 'the first question alone', { questions: [COLOUR_Q], pos: 'Question 1 of 3', ends: 'x>', buttons: ['Next', 'Skip'] });
        await pickOption(ctx, 0, 1);
        await click(ctx, `${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
        await askShows(ctx, 'the second question, with the keyboard in it', { questions: [FRUIT_Q], pos: 'Question 2 of 3', ends: '<>', focus: '1:0' });
        await (await transcript(ctx)).fill(`${ASK_CARD} .ask-q[data-q="1"] input[data-ask-text]`, 'Plums');
        // The pager by keyboard: it keeps the focus while it can go on, and hands it to the question at the end.
        const press = async (dir, key) => (await transcript(ctx)).press(`${ASK_CARD} .ask-pager [data-ask-nav="${dir}"]`, key);
        await press('prev', 'Enter');
        await askShows(ctx, 'the first question again, with its pick', { questions: [COLOUR_Q], ends: 'x>', focus: '0:1' });
        await press('next', 'Space');
        await askShows(ctx, 'the focus to stay on the pager', { questions: [FRUIT_Q], focus: 'pager next' });
        // Enter under Other goes on, as Next does, and does not send.
        await (await transcript(ctx)).press(`${ASK_CARD} .ask-q[data-q="1"] input[data-ask-text]`, 'Enter');
        await askShows(ctx, 'the last question, itself unanswered', { questions: [PLACE_Q], pos: 'Question 3 of 3', ends: '<x', buttons: ['Send answers (off)', 'Skip'], missing: 'Still to answer or skip: this question.' });

        // Reload draws the page anew: the picks, the typed text and the question shown are still there.
        const before = await transcript(ctx);
        await before.click('.topbar [data-cmd="refresh"]');
        await waitFor('the page to be drawn anew', async () => (await transcript(ctx)) !== before || before.isDetached(), 10_000);
        await askShows(ctx, 'the card as it was, after a reload', { questions: [PLACE_Q], pos: 'Question 3 of 3' });
        const typed = async () => (await transcript(ctx)).$eval(`${ASK_CARD} .ask-q[data-q="1"] input[data-ask-text]`, (i) => i.value);
        assert((await typed()) === 'Plums', `the Other text after a reload: ${await typed()}`);

        // The setting changed while the card waits: every question at once, with the answers, and back.
        await setSetting(ctx, 'claudeSessions.chatQuestionLayout', 'stacked');
        await askShows(ctx, 'the questions stacked', { questions: [COLOUR_Q, FRUIT_Q, PLACE_Q], pos: undefined, missing: undefined, buttons: ['Send answers (off)', 'Skip all'] });
        assert((await typed()) === 'Plums', 'the Other text went with the change of layout');
        await setSetting(ctx, 'claudeSessions.chatQuestionLayout', undefined);
        await askShows(ctx, 'one question again', { questions: [PLACE_Q] });

        await pickOption(ctx, 2, 1);
        await askShows(ctx, 'Send answers to be on', { missing: undefined, buttons: ['Send answers', 'Skip'] });
        await click(ctx, `${ASK_CARD} [data-ask="submit"]`);
      } finally {
        await setSetting(ctx, 'claudeSessions.chatQuestionLayout', undefined);
      }
      const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 5_000);
      assert(JSON.stringify(answer.answers) === JSON.stringify({ [COLOUR_Q]: 'Blue', [FRUIT_Q]: 'Plums', [PLACE_Q]: 'Hall' }), `the stand-in got ${JSON.stringify(answer.answers)}`);
      assert(answer.annotations === undefined, `nothing was skipped, but the stand-in got ${JSON.stringify(answer.annotations)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
    },
  },
  {
    // Skip, one question at a time (SA-488), skips the question shown: one skipped then answered after all, one left
    // skipped. Claude is told which, and it reads as Skipped in the logged card, never as an answer.
    name: 'ask-one-skip',
    prompt: 'E2E skip one question of three',
    async run(ctx) {
      await askThree(ctx);
      const skip = `${ASK_CARD} [data-ask-skip]`;
      await click(ctx, skip);
      await askShows(ctx, 'Skip to go to the second question', { questions: [FRUIT_Q], skipped: false });
      await pickOption(ctx, 1, 0);
      await click(ctx, skip);
      await askShows(ctx, 'the last question', { questions: [PLACE_Q], missing: 'Still to answer or skip: this question.' });
      await pickOption(ctx, 2, 0);
      await askShows(ctx, 'Send answers to be on with two skipped', { buttons: ['Send answers', 'Skip'], missing: undefined });
      // Back to the first: it says it was skipped, and a pick answers it after all.
      await click(ctx, `${ASK_CARD} .ask-pager [data-ask-nav="prev"]`);
      await askShows(ctx, 'the second question, skipped, its pick gone', { questions: [FRUIT_Q], skipped: true, buttons: ['Next', 'Skip (off)'] });
      const ticked = await (await transcript(ctx)).$$eval(`${ASK_CARD} .ask-q[data-q="1"] input:checked`, (l) => l.length);
      assert(ticked === 0, 'a skipped question still has a choice picked');
      await click(ctx, `${ASK_CARD} .ask-pager [data-ask-nav="prev"]`);
      await askShows(ctx, 'the first question, skipped', { questions: [COLOUR_Q], skipped: true });
      await pickOption(ctx, 0, 0);
      await askShows(ctx, 'the first question, no longer skipped', { skipped: false, buttons: ['Next', 'Skip'] });
      await click(ctx, `${ASK_CARD} .ask-pager [data-ask-nav="next"]`);
      await click(ctx, `${ASK_CARD} .ask-pager [data-ask-nav="next"]`);
      await click(ctx, `${ASK_CARD} [data-ask="submit"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 5_000);
      assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
      assert(JSON.stringify(answer.answers) === JSON.stringify({ [COLOUR_Q]: 'Red', [FRUIT_Q]: '[No preference]', [PLACE_Q]: 'Kitchen' }), `the stand-in got ${JSON.stringify(answer.answers)}`);
      assert(JSON.stringify(answer.annotations) === JSON.stringify({ [FRUIT_Q]: { unanswered: 'skipped' } }), `the stand-in got the annotations ${JSON.stringify(answer.annotations)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor('the logged card to say what was skipped', async () => (await readingOrder(ctx)).includes(`logged card answered: ${COLOUR_Q} = Red | Skipped | Kitchen`), 15_000);
    },
  },
  {
    // Every question skipped, one at a time (SA-488): Skip on the last one sends nothing; the button beside it then reads
    // Skip all and declines the call.
    name: 'ask-one-skip-all',
    prompt: 'E2E skip all three questions one by one',
    async run(ctx) {
      await askThree(ctx);
      for (let i = 0; i < 3; i++) await click(ctx, `${ASK_CARD} [data-ask-skip]`);
      await askShows(ctx, 'Skip all, with the keyboard on it', { questions: [PLACE_Q], skipped: true, buttons: ['Skip all', 'Skip (off)'], focus: 'button:Skip all' });
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'question-answered'), 'the last Skip sent the card');
      await click(ctx, `${ASK_CARD} [data-ask="submit"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', undefined, 5_000);
      assert(answer.behavior === 'deny' && /not to answer/i.test(answer.message ?? ''), `the stand-in got ${JSON.stringify(answer)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
    },
  },
  {
    // One press never both skips (or goes on) and sends (SA-488): Enter held on the last Skip, whose focus goes to the
    // button that sends, and a double-click on Next or Skip, where that button then appears under the pointer. A press of
    // its own sends, by keyboard, by mouse, and by a click with no pointer behind it, as a screen reader makes.
    name: 'ask-one-press-sends-once',
    prompt: 'E2E held and double presses on a question card',
    async run(ctx) {
      const submit = `${ASK_CARD} [data-ask="submit"]`;
      const skip = `${ASK_CARD} [data-ask-skip]`;
      let from = eventMark(ctx);
      const answered = () => events(ctx.s, ctx.id).filter((e) => e.event === 'question-answered' && e.i >= from);
      const unsent = async (what) => {
        await new Promise((r) => setTimeout(r, 700));
        assert(!answered().length, `${what} sent the card: ${JSON.stringify(answered())}`);
      };
      const sentAs = async (behavior) => {
        const e = await waitEvent(ctx.s, ctx.id, 'question-answered', (e) => e.i >= from, 5_000);
        assert(e.behavior === behavior, `the stand-in got "${e.behavior}", not ${behavior}`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);
        from = eventMark(ctx);
        return e;
      };
      const holdEnter = async () => {
        await ctx.page.keyboard.down('Enter');
        // Without an up in between, each further down is an auto-repeat.
        for (let i = 0; i < 3; i++) {
          await new Promise((r) => setTimeout(r, 60));
          await ctx.page.keyboard.down('Enter');
        }
        await ctx.page.keyboard.up('Enter');
      };

      // Held Enter, every question skipped: the button is Skip all.
      await askThree(ctx);
      await click(ctx, skip);
      await click(ctx, skip);
      await askShows(ctx, 'the last question', { questions: [PLACE_Q] });
      await (await transcript(ctx)).focus(skip);
      await holdEnter();
      await unsent('Enter held on the last Skip');
      await askShows(ctx, 'Skip all, with the keyboard on it', { buttons: ['Skip all', 'Skip (off)'], focus: 'button:Skip all' });
      await ctx.page.keyboard.press('Enter');
      await sentAs('deny');

      // Double-clicks on the second question, with the last one answered: Send answers comes up where Next and Skip were.
      await askThreeAgain(ctx);
      await pickOption(ctx, 0, 0);
      await click(ctx, `${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
      await pickOption(ctx, 1, 0);
      await click(ctx, `${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
      await pickOption(ctx, 2, 0);
      const prev = `${ASK_CARD} .ask-pager [data-ask-nav="prev"]`;
      for (const [name, sel] of [['Next', `${ASK_CARD} .perm-actions [data-ask-nav="next"]`], ['Skip', skip]]) {
        await click(ctx, prev);
        await askShows(ctx, 'the second question', { questions: [FRUIT_Q] });
        await (await transcript(ctx)).evaluate(() => {
          window.__clicks = [];
          document.addEventListener('click', (e) => window.__clicks.push(`${e.target.closest('button')?.dataset.ask ?? 'other'}:${e.detail}`), { capture: true, once: false });
        });
        await (await transcript(ctx)).dblclick(sel);
        const clicks = await (await transcript(ctx)).evaluate(() => window.__clicks);
        assert(clicks.includes('submit:2'), `the second click of a double-click on ${name} did not land on Send answers, so this proves nothing: ${clicks.join(', ')}`);
        await unsent(`A double-click on ${name}`);
        await askShows(ctx, 'the last question, ready to send', { questions: [PLACE_Q], buttons: ['Send answers', 'Skip'] });
      }
      await click(ctx, submit);
      const sent = await sentAs('allow');
      assert(sent.answers[FRUIT_Q] === '[No preference]' && sent.answers[PLACE_Q] === 'Kitchen', `the stand-in got ${JSON.stringify(sent.answers)}`);

      // A click with no pointer behind it (detail 0).
      await askThreeAgain(ctx);
      for (let i = 0; i < 3; i++) await click(ctx, skip);
      await askShows(ctx, 'Skip all', { buttons: ['Skip all', 'Skip (off)'] });
      await (await transcript(ctx)).$eval(submit, (b) => b.click());
      await sentAs('deny');
    },
  },
  {
    // A question card behind a permission card (SA-488): turned to its last question while it waits, it says what is
    // still to answer as soon as the permission is answered, with nothing on it touched.
    name: 'ask-one-behind-permission',
    prompt: 'E2E questions behind a permission card',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Ask me three questions behind a permission.');
      await waitEvent(ctx.s, ctx.id, 'question-asked');
      const next = '#chat-live .chat-ask.pending:not(.active) .ask-pager [data-ask-nav="next"]';
      await waitInTranscript(ctx, next, 'the question card behind the permission card');
      // Past the log's re-read, which draws the page anew.
      await new Promise((r) => setTimeout(r, 3_000));
      await click(ctx, next);
      await click(ctx, next);
      await click(ctx, '#chat-live .chat-permission.active button[data-perm="allow"]');
      await waitEvent(ctx.s, ctx.id, 'permission-answered');
      await waitInTranscript(ctx, ASK_CARD, 'the question card to be the one waiting');
      await askShows(ctx, 'what is still to answer', { questions: [PLACE_Q], buttons: ['Send answers (off)', 'Skip'], missing: 'Still to answer or skip: question 1, question 2, this question.' });
    },
  },
  {
    // In a short panel, where the card is taller than the room for it (SA-488): the page follows the reply to an answer
    // given by keyboard, brings a message queued while the card waits into view, and leaves a reader who scrolled up, with
    // the card's top still in view, where they are.
    name: 'ask-one-short-panel',
    prompt: 'E2E a question card in a short panel',
    async run(ctx) {
      const height = (h) => ctx.app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0].setContentSize(1200, h), h);
      await collapseVaultView(ctx);
      const size = await ctx.app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const was = { maximized: win.isMaximized(), size: win.getContentSize() };
        if (was.maximized) win.unmaximize();
        win.setContentSize(1200, 480);
        return was;
      });
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const onPage = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
      const place = () =>
        onPage((sel) => {
          const box = (el) => el?.getBoundingClientRect();
          const b = document.body;
          const f = box(document.activeElement);
          return {
            card: Math.round(box(document.querySelector(sel))?.top),
            height: Math.round(box(document.querySelector(sel))?.height),
            under: Math.round(box(document.querySelector('.topbar-stats')).bottom),
            room: Math.round(box(document.querySelector('.composer')).top),
            queued: Math.round(box([...document.querySelectorAll('#chat-live .queued')].at(-1))?.top),
            focus: [Math.round(f.top), Math.round(f.bottom)],
            top: Math.round(b.scrollTop),
            gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight),
            hasNew: document.querySelector('#jump').classList.contains('has-new'),
          };
        }, ASK_CARD);
      const key = (k) => ctx.page.keyboard.press(k);
      const input = (q, sel) => `${ASK_CARD} .ask-q[data-q="${q}"] input[${sel}]`;
      /** Presses Tab (or Shift+Tab) until the focus is on what `sel` matches. */
      const tabTo = async (sel, press = 'Tab') => {
        for (let i = 0; i < 9; i++) {
          await key(press);
          if (await onPage((s) => document.activeElement.matches(s), sel)) return;
        }
        throw new Error(`${press} never reached ${sel}`);
      };
      /** Notes where the page is each time the reply grows, from now until its turn ends. */
      const throughReply = async (press) => {
        const from = eventMark(ctx);
        const page = await transcript(ctx);
        await page.evaluate(() => {
          window.__at = [];
          const b = document.body;
          const live = document.querySelector('#chat-live');
          new MutationObserver(() => {
            if (live.textContent.includes('Thanks for the answers')) window.__at.push({ top: Math.round(b.scrollTop), gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight) });
          }).observe(live, { childList: true, subtree: true, characterData: true });
        });
        await press();
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);
        const at = await page.evaluate(() => window.__at);
        assert(at.length, 'the reply was never seen to grow');
        return at;
      };
      const follows = async (how) => {
        const before = await place();
        assert(before.gap <= 80, `${how}: the page was not following before the answer: ${JSON.stringify(before)}`);
        const at = await throughReply(() => key('Enter'));
        assert(at.every((p) => p.gap <= 2), `${how}: the page did not follow the reply to its end: ${JSON.stringify(at)}`);
      };
      /** A message sent now is queued, and comes into view. */
      const queues = async (when, text) => {
        await send(await transcript(ctx), text);
        let p;
        await waitFor(`the queued message to be in view, ${when}`, async () => {
          // The bubble before it is in view until this one is drawn, so its text is looked for first.
          if (!(await liveText(ctx)).includes(text)) return false;
          p = await place();
          return p.gap <= 2 && p.queued >= p.under && p.queued < p.room;
        }, 5_000).catch((err) => {
          throw new Error(`${err.message}: ${JSON.stringify(p)}`);
        });
      };
      /** Scrolls up until the card's top is just in view, well short of the page's end, and gives where that is. */
      const scrollUp = async () => {
        const was = await place();
        await onPage((by) => (document.body.scrollTop += by), was.card - was.under - 10);
        const p = await place();
        assert(p.gap > 80 && p.card >= p.under && p.card < p.room, `the page is not scrolled up with the card's top in view: ${JSON.stringify(p)}`);
        return p.top;
      };
      const stays = async (what, top) => {
        await pause(500);
        const p = await place();
        assert(p.top === top, `${what} moved a reader who had scrolled up from ${top} to ${p.top}`);
      };
      try {
        await askThree(ctx);
        // Past the log's re-read, too.
        for (const ms of [300, 3_000]) {
          await pause(ms);
          const p = await place();
          assert(p.height > p.room - p.under, `the whole card fits, so this proves nothing: ${JSON.stringify(p)}`);
          assert(p.gap <= 2, `the page is not at its end ${ms} ms after the card opened: ${JSON.stringify(p)}`);
          assert(!p.hasNew, 'the page says there are new messages below a card that just opened');
        }

        // chatQuestionLayout changed while the card waits, both ways: a page at its end stays there, and a reader who
        // scrolled up is not moved.
        const layout = async (value) => {
          await setSetting(ctx, 'claudeSessions.chatQuestionLayout', value);
          await askShows(ctx, `the card drawn ${value ?? 'one at a time'}`, { questions: value ? [COLOUR_Q, FRUIT_Q, PLACE_Q] : [COLOUR_Q] });
          await pause(500);
        };
        const oneHigh = (await place()).height;
        for (const value of ['stacked', undefined]) {
          await layout(value);
          const p = await place();
          assert(value ? p.height > oneHigh + 80 : p.height === oneHigh, `the card is not drawn ${value ?? 'one at a time'}: ${JSON.stringify(p)}`);
          assert(p.gap <= 2, `the page did not stay at its end as the layout went to ${value ?? 'one at a time'}: ${JSON.stringify(p)}`);
        }
        const up = await scrollUp();
        for (const value of ['stacked', undefined]) {
          await layout(value);
          await stays(`changing the layout to ${value ?? 'one at a time'}`, up);
        }
        await onPage(() => (document.body.scrollTop = document.body.scrollHeight));

        // Back from the message box to the Other box, which is in view.
        await (await transcript(ctx)).focus('#composer-input');
        await tabTo('[data-ask-text]', 'Shift+Tab');
        const seen = await onPage(() => {
          const f = document.activeElement;
          const r = f.getBoundingClientRect();
          return [r.top + 3, r.bottom - 3].every((y) => document.elementFromPoint(r.left + 20, y) === f);
        });
        assert(seen, `the Other box is covered after Shift+Tab: ${JSON.stringify(await place())}`);

        // Every step by keyboard, sent with Tab and Enter.
        await (await transcript(ctx)).focus(input(0, 'data-ask-option'));
        await key('Space');
        await tabTo('.perm-actions [data-ask-nav="next"]');
        await key('Enter');
        await askShows(ctx, 'the second question', { questions: [FRUIT_Q], focus: '1:0' });
        await key('Space');
        await tabTo('.perm-actions [data-ask-nav="next"]');
        await key('Enter');
        await askShows(ctx, 'the last question', { questions: [PLACE_Q], focus: '2:0' });
        await key('Space');
        await tabTo('[data-ask="submit"]');
        await follows('Tab and Enter');

        // Sent with Enter under Other, which also goes on from each question before the last.
        await pause(2_500);
        await askThreeAgain(ctx);
        await pause(3_000);
        await (await transcript(ctx)).focus('#composer-input');
        await tabTo('[data-ask-text]', 'Shift+Tab');
        await ctx.page.keyboard.type('Teal');
        await key('Enter');
        await askShows(ctx, 'the second question, by Enter under Other', { questions: [FRUIT_Q] });
        assert((await place()).gap <= 2, 'the page did not stay at its end as the card went to another question');
        await click(ctx, input(1, 'data-ask-text'));
        await ctx.page.keyboard.type('Plums');
        await key('Enter');
        await askShows(ctx, 'the last question, by Enter under Other', { questions: [PLACE_Q] });
        // The line on what is still to answer pushes the last question's Other box up under the stats line: a small scroll
        // brings it out, and the page still counts as at its end.
        await onPage(() => (document.body.scrollTop -= 40));
        await click(ctx, input(2, 'data-ask-text'));
        await ctx.page.keyboard.type('Shelf');
        await follows('Enter under Other');

        // A message typed while the card waits: as it opened, and after a move to another question.
        await pause(2_500);
        // In a taller window, where the whole card fits, a longer question keeps the page at its end too.
        await height(800);
        await askThreeAgain(ctx);
        await pause(3_000);
        const go = (dir) => onPage(([sel, d]) => document.querySelector(`${sel} .ask-pager [data-ask-nav="${d}"]`).click(), [ASK_CARD, dir]);
        await go('next');
        await askShows(ctx, 'the longer second question', { questions: [FRUIT_Q] });
        const tall = await place();
        assert(tall.height < tall.room - tall.under && tall.gap <= 2, `the page did not stay at its end in a taller window: ${JSON.stringify(tall)}`);
        await go('prev');
        await height(480);
        await pause(500);
        await onPage(() => (document.body.scrollTop = document.body.scrollHeight));
        await queues('on the first question', 'Queued one.');
        await go('next');
        await askShows(ctx, 'the second question', { questions: [FRUIT_Q] });
        await queues('after going to the next question', 'Queued two.');

        // A reader who scrolled up, with the card's top still in view, is moved by none of these: a message, a redraw
        // (a queued message taken back), a move to another question and an answer.
        let top = await scrollUp();
        await send(await transcript(ctx), 'Queued three.');
        await waitFor('the third queued message', async () => (await liveText(ctx)).includes('Queued three.'), 5_000);
        await stays('sending a message', top);
        await onPage(() => [...document.querySelectorAll('#chat-live .queued')].at(-1).querySelector('[data-queued="remove"]').click());
        await waitFor('the third queued message to go', async () => !(await liveText(ctx)).includes('Queued three.'), 5_000);
        await stays('a redraw', top);
        await go('next');
        await askShows(ctx, 'the last question', { questions: [PLACE_Q] });
        await stays('going to another question', top);
        await onPage((sel) => document.querySelectorAll(`${sel} .ask-q`).forEach((q) => q.querySelector('input[data-ask-option]').click()), ASK_CARD);
        await askShows(ctx, 'Send answers to be on', { buttons: ['Send answers', 'Skip'] });
        top = await scrollUp();
        const at = await throughReply(() => onPage((sel) => document.querySelector(`${sel} [data-ask="submit"]`).click(), ASK_CARD));
        assert(at.every((p) => p.top === top), `answering moved a reader who had scrolled up from ${top}: ${JSON.stringify(at)}`);
      } finally {
        await setSetting(ctx, 'claudeSessions.chatQuestionLayout', undefined);
        await ctx.app.evaluate(({ BrowserWindow }, was) => {
          const win = BrowserWindow.getAllWindows()[0];
          win.setContentSize(...was.size);
          if (was.maximized) win.maximize();
        }, size);
      }
    },
  },
  {
    // Tab and Shift+Tab through a waiting card in a short panel never leave the focused control under the message box, the
    // top bar or its stats line (SA-495), wherever the page was scrolled to when the keyboard went into the card.
    name: 'card-focus-uncovered',
    prompt: 'E2E the focused control of a card in a short panel',
    async run(ctx) {
      const height = (h) => ctx.app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0].setContentSize(1200, h), h);
      await collapseVaultView(ctx);
      const size = await ctx.app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const was = { maximized: win.isMaximized(), size: win.getContentSize() };
        if (was.maximized) win.unmaximize();
        return was;
      });
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const onPage = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
      const focused = (card) => cardFocused(ctx, card);
      /**
       * From the message box up through the card with Shift+Tab until the keyboard leaves it, then back down with Tab.
       * `back` is how far short of its end the page is scrolled before each way in. `stopAt`: a control it must stop at. Gives
       * how many stops were seen.
       */
      const walk = async (card, how, back, stopAt) => {
        const from = () => onPage((by) => (document.body.scrollTop = document.body.scrollHeight - document.body.clientHeight - by), back);
        await (await transcript(ctx)).focus('#composer-input');
        await from();
        let stops = 0;
        let stopped = 0;
        for (const press of ['Shift+Tab', 'Tab']) {
          let inside = false;
          for (let i = 0; ; i++) {
            assert(i < 40, `${how}: ${press} never went through the card`);
            await ctx.page.keyboard.press(press);
            const f = await focused(card);
            if (inside && !f.inCard) break;
            if (!f.inCard) continue;
            inside = true;
            stops++;
            if (stopAt && (await onPage((s) => document.activeElement.matches(s), stopAt))) stopped++;
            assert(!f.coveredBy, `${how}, ${press}, ${back} px from the end: the focused control is covered: ${JSON.stringify(f)}`);
          }
          await from();
        }
        assert(!stopAt || stopped === 2, `${how}: the keyboard stopped at ${stopAt} ${stopped} times, not once each way`);
        return stops;
      };
      const walks = async (card, what, least, { heights = [480, 620], backs = [0, 150], stopAt } = {}) => {
        for (const h of heights) {
          await height(h);
          await pause(400);
          for (const back of backs) {
            const stops = await walk(card, `${what} at ${h} px`, back, stopAt);
            assert(stops >= least, `${what} at ${h} px: only ${stops} stops in the card, both ways together`);
          }
        }
      };
      /** Notes each pending part the extension sends, for `redrawKeeps`. */
      const watchLive = async () =>
        onPage(() => window.addEventListener('message', (e) => e.data?.type === 'chatLive' && e.data.html && !e.data.e2e && (window.__live = e.data)));
      const at = () =>
        onPage(() => ({
          y: Math.round(document.activeElement.getBoundingClientRect().top),
          focus: document.activeElement.id || document.activeElement.className || document.activeElement.type,
          gap: Math.round(document.body.scrollHeight - document.body.scrollTop - document.body.clientHeight),
        }));
      /** Focuses `sel`, then scrolls up until it is under the message box, as a reader would. Gives where it is. */
      const underBox = async (sel, when) => {
        await onPage((s) => {
          const f = document.querySelector(s);
          f.focus({ preventScroll: true });
          document.body.scrollTop -= document.querySelector('.composer').getBoundingClientRect().top + 20 - f.getBoundingClientRect().top;
        }, sel);
        const was = await at();
        const f = await focused('#chat-live .chat-permission');
        assert(f.coveredBy && was.gap > 80, `${when}: the control is not under the message box with the page scrolled up, so this proves nothing: ${JSON.stringify({ f, was })}`);
        return was;
      };
      const stays = async (was, what) => {
        await onPage(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
        const now = await at();
        assert(Math.abs(now.y - was.y) <= 1 && now.focus === was.focus, `${what} moved the focused control or took the keyboard: ${JSON.stringify({ was, now })}`);
      };
      /**
       * The card's own bubble drawn again, as when another tool of its message finishes: the last pending part, sent to the
       * page again with that bubble changed. The control `sel`, under the message box, keeps its place and the keyboard.
       */
      const redrawKeeps = async (sel, what) => {
        await pause(300);
        const was = await underBox(sel, what);
        const redrawn = await onPage((s) => {
          const card = document.querySelector(s).closest('.chat-permission');
          const t = document.createElement('template');
          t.innerHTML = window.__live.html;
          [...t.content.children].find((c) => c.querySelector(`[data-request="${card.dataset.request}"]`)).dataset.e2e = String(performance.now());
          window.dispatchEvent(new MessageEvent('message', { data: { ...window.__live, html: t.innerHTML, e2e: true } }));
          return !card.isConnected;
        }, sel);
        assert(redrawn, `${what}: the card was not drawn again, so this proves nothing`);
        await stays(was, what);
      };
      try {
        await height(480);
        await chatHere(await openTranscript(ctx));
        // The first tool call in a log draws the whole page again. After this one, only what changed is.
        const card = '#chat-live .chat-permission.active';
        await send(await transcript(ctx), 'Run a command that needs permission.');
        await waitInTranscript(ctx, `${card} button[data-perm="deny"]`, 'the first permission card');
        await click(ctx, `${card} button[data-perm="deny"]`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
        await waitFor('the first turn in the logged conversation', async () => onPage(() => !!document.querySelector('.conversation .tool') && !document.querySelector('#chat-live .msg')), 15_000);
        await watchLive();

        await askThreeAgain(ctx);
        // The log is read again soon after the card opens, and the prompt goes from the pending part to the conversation.
        const choice = `${ASK_CARD} .ask-q input`;
        const inLive = () => onPage(() => !!document.querySelector('#chat-live .msg.user'));
        const opened = await underBox(choice, 'as the card opens');
        assert(await inLive(), 'the log was read again before the choice was in place, so this proves nothing');
        await waitFor('the log to be read again', async () => !(await inLive()), 15_000);
        await stays(opened, 'the log read again');
        await pause(2_000);
        await stays(opened, 'the log read again, 2 s later');
        await walks(ASK_CARD, 'the first question', 6);
        await redrawKeeps(choice, 'the question card drawn again');
        // A queued message taken back leaves the card as it is, and the reader too.
        await send(await transcript(ctx), 'Queued.');
        await waitInTranscript(ctx, '#chat-live .queued [data-queued="remove"]', 'the queued message');
        const queued = await underBox(choice, 'with a message queued');
        await onPage(() => document.querySelector('#chat-live .queued [data-queued="remove"]').click());
        await waitFor('the queued message to go', () => onPage(() => !document.querySelector('#chat-live .queued')), 5_000);
        await stays(queued, 'a queued message taken back');
        // The last question, every one answered: Send answers is on.
        await onPage((sel) => {
          document.querySelectorAll(`${sel} .ask-q`).forEach((q) => q.querySelector('input[data-ask-option]').click());
          for (let i = 0; i < 2; i++) document.querySelector(`${sel} .ask-pager [data-ask-nav="next"]`).click();
        }, ASK_CARD);
        await askShows(ctx, 'the last question with Send answers on', { questions: [PLACE_Q], buttons: ['Send answers', 'Skip'] });
        await walks(ASK_CARD, 'the last question', 6);
        await withStackedQuestions(ctx, async () => {
          await askShows(ctx, 'the questions stacked', { questions: [COLOUR_Q, FRUIT_Q, PLACE_Q] });
          await walks(ASK_CARD, 'the stacked questions', 12, { backs: [0] });
        });
        await height(480);
        await redrawKeeps(`${ASK_CARD} [data-ask="submit"]`, 'the question card drawn again with the keyboard on Send answers');
        const from = eventMark(ctx);
        await click(ctx, `${ASK_CARD} [data-ask="submit"]`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);

        await send(await transcript(ctx), 'Run a command that needs permission.');
        await waitInTranscript(ctx, `${card} button[data-deny-note="open"]`, 'the permission card');
        // With the note box focused but scrolled away, the log read again leaves the conversation being read where it is.
        await height(480);
        await click(ctx, `${card} button[data-deny-note="open"]`);
        await onPage((s) => {
          document.querySelector(s).focus({ preventScroll: true });
          document.body.scrollTop -= 200 - document.querySelector('.conversation').getBoundingClientRect().bottom;
        }, `${card} input[data-deny-text]`);
        const reading = () => onPage(() => ({ top: Math.round(document.body.scrollTop), focus: document.activeElement.matches('input[data-deny-text]') }));
        const read = await reading();
        assert(read.focus && (await inLive()), 'the log was read again before the page was scrolled up, so this proves nothing');
        await waitFor('the log to be read again', async () => !(await inLive()), 15_000);
        await pause(300);
        const after = await reading();
        assert(after.focus && Math.abs(after.top - read.top) <= 1, `the log read again moved the conversation being read or took the keyboard: ${JSON.stringify({ read, after })}`);
        await click(ctx, `${card} button[data-deny-note="cancel"]`);
        await pause(1_500);
        await walks(card, 'the permission card', 6);
        await height(480);
        await redrawKeeps(`${card} button[data-perm="allow"]`, 'the permission card drawn again with the keyboard on Allow');
        await click(ctx, `${card} button[data-deny-note="open"]`);
        await (await transcript(ctx)).fill(`${card} input[data-deny-text]`, 'Not now.');
        await walks(card, 'the permission card with its note open', 10);
        await height(480);
        await redrawKeeps(`${card} input[data-deny-text]`, 'the permission card drawn again with its note open');
        // The header pinned under the top bar covers more of the page than the stats line does: at 620 px, all of it down to
        // the message box.
        await onPage(() => document.body.classList.add('header-pinned'));
        await walks(card, 'the permission card under a pinned header', 10, { heights: [800] });
        await onPage(() => document.body.classList.remove('header-pinned'));
        const denied = eventMark(ctx);
        await click(ctx, `${card} button[data-deny-note="send"]`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= denied && e.how === 'completed', 15_000);

        // A plan whose code block is too wide for the card, which makes the block a stop of its own.
        await send(await transcript(ctx), 'Show me a plan card with wide code.');
        await waitEvent(ctx.s, ctx.id, 'plan-asked');
        await waitInTranscript(ctx, `${card} .perm-plan pre`, 'the plan card');
        await pause(3_000);
        await walks(card, 'the plan card', 8, { stopAt: '.perm-plan pre' });
      } finally {
        await ctx.app.evaluate(({ BrowserWindow }, was) => {
          const win = BrowserWindow.getAllWindows()[0];
          win.setContentSize(...was.size);
          if (was.maximized) win.maximize();
        }, size);
      }
    },
  },
  {
    // A shorter tab takes a page at its end back to it (SA-596), short of hiding the card's control that has the keyboard.
    name: 'card-focus-in-view-on-resize',
    prompt: 'E2E the focused control of a card in a tab that gets shorter',
    async run(ctx) {
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const onPage = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
      const height = async (h) => {
        await ctx.app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0].setContentSize(1200, h), h);
        await pause(800);
      };
      const gap = () => onPage(() => Math.round(document.body.scrollHeight - document.body.scrollTop - document.body.clientHeight));
      await collapseVaultView(ctx);
      const size = await ctx.app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const was = { maximized: win.isMaximized(), size: win.getContentSize() };
        if (was.maximized) win.unmaximize();
        return was;
      });
      const inView = async (what) => {
        const f = await cardFocused(ctx, ASK_CARD);
        const at = { ...f, gap: await gap() };
        assert(f.inCard && !f.coveredBy, `${what}: the focused choice is covered: ${JSON.stringify(at)}`);
        return at;
      };
      try {
        await height(640);
        await askThree(ctx);
        // Past the log's re-read, which draws the page anew.
        await pause(3_000);
        // By a little, and by much more than the 80 px that count as being at the end.
        for (const [from, to] of [[640, 500], [800, 480]]) {
          await height(from);
          await (await transcript(ctx)).focus(`${ASK_CARD} .ask-q[data-q="0"] input[data-ask-option]`);
          await onPage(() => (document.body.scrollTop = document.body.scrollHeight));
          await pause(300);
          const before = await inView(`${from} px high, at the end`);
          assert(before.gap <= 2, `the page is not at its end before: ${JSON.stringify(before)}`);
          await height(to);
          const short = await inView(`${from} to ${to} px`);
          assert(to === 480 ? short.gap > 80 : short.gap > 2 && short.gap <= 80, `${from} to ${to} px left the page an unexpected way from its end: ${JSON.stringify(short)}`);
          // Taller and short again, with no scroll between, does the same.
          await height(from);
          assert((await gap()) <= 2, `back at ${from} px the page is ${await gap()} px from its end`);
          await height(to);
          const again = await inView(`${from} to ${to} px again`);
          assert(Math.abs(again.gap - short.gap) <= 1, `the second time the page is elsewhere: ${JSON.stringify({ short, again })}`);
        }
        // From there, more than 80 px short of its end, the page still follows. Drawn again with the keyboard on the choice,
        // it goes as near to its end as leaves the choice in view.
        await onPage(() => window.dispatchEvent(new MessageEvent('message', { data: { type: 'questionLayout', value: 'one' } })));
        await pause(300);
        const drawn = await inView('the card drawn again');
        assert(drawn.gap > 80, `the page is not short of its end, so this proves nothing: ${JSON.stringify(drawn)}`);
        // A message sent from the message box, which takes the keyboard, comes into view.
        await send(await transcript(ctx), 'Queued.');
        await waitFor('the queued message', async () => (await liveText(ctx)).includes('Queued.'), 5_000);
        await pause(300);
        assert((await gap()) <= 2, `the page did not follow a new message: ${await gap()} px from its end`);
      } finally {
        await ctx.app.evaluate(({ BrowserWindow }, was) => {
          const win = BrowserWindow.getAllWindows()[0];
          win.setContentSize(...was.size);
          if (was.maximized) win.maximize();
        }, size);
      }
    },
  },
  {
    // A page that follows the log to its end (SA-602) stops short of hiding the card's control that has the keyboard.
    name: 'card-focus-in-view-as-reply-grows',
    prompt: 'E2E the focused control of a card as the reply above it grows',
    async run(ctx) {
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const onPage = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
      await collapseVaultView(ctx);
      const size = await ctx.app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        const was = { maximized: win.isMaximized(), size: win.getContentSize() };
        if (was.maximized) win.unmaximize();
        return was;
      });
      const look = async () => {
        const f = await cardFocused(ctx, ASK_CARD);
        const page = await onPage(() => {
          const b = document.body;
          return { gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight), height: b.scrollHeight, msgs: document.querySelectorAll('.conversation .msg').length };
        });
        return { ...f, ...page };
      };
      let parentUuid;
      let n = 0;
      const record = (type, message) => {
        const uuid = `${ctx.id}-g${++n}`;
        appendFileSync(logPath(ctx.s, ctx.id), JSON.stringify({ parentUuid, isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.337', type, message, uuid, timestamp: new Date().toISOString() }) + '\n');
        parentUuid = uuid;
      };
      /** One more text of Claude's in the log, several lines tall, ending in `words`. */
      const says = (words) =>
        record('assistant', { id: `msg_e2e_grow${n}`, role: 'assistant', model: 'claude-stand-in', content: [{ type: 'text', text: `One line.\n\nAnother line.\n\nA third line.\n\n${words}` }], usage: { input_tokens: 3, output_tokens: 5 } });
      const after = async (words, append) => {
        const before = await look();
        append();
        await waitFor(`"${words}" in the logged conversation`, () => logged(ctx, words), 20_000);
        await pause(300);
        const now = await look();
        assert(now.height > before.height + 80, `"${words}" did not make the page over 80 px longer, so this proves nothing: ${JSON.stringify({ before, now })}`);
        return { before, now };
      };
      try {
        await ctx.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1200, 520));
        await pause(800);
        await askThree(ctx);
        // Past the log's re-read, which draws the page anew.
        await pause(3_000);
        parentUuid = logText(ctx.s, ctx.id).trim().split('\n').map((l) => JSON.parse(l)).findLast((r) => r.uuid).uuid;
        // At the page's end the first choice is under the top bar. Scrolled up a little, still within the 80 px that count
        // as at the end, it shows.
        await (await transcript(ctx)).focus(`${ASK_CARD} .ask-q[data-q="0"] input[data-ask-option]`);
        await onPage(() => (document.body.scrollTop = document.body.scrollHeight));
        await pause(300);
        const end = await look();
        assert(end.inCard && end.coveredBy, `the choice shows at the page's end, so this proves nothing: ${JSON.stringify(end)}`);
        await onPage((by) => (document.body.scrollTop -= by), end.room[0] + 12 - end.at[0]);
        await pause(300);
        const start = await look();
        assert(start.inCard && !start.coveredBy && start.gap > 2 && start.gap <= 80, `the choice does not show within 80 px of the page's end: ${JSON.stringify(start)}`);

        const stays = (r, what) => assert(r.now.inCard && !r.now.coveredBy && r.now.gap <= 80, `${what} left the focused choice covered or the page behind: ${JSON.stringify(r)}`);
        for (const words of ['The reply goes on.', 'The reply goes on again.']) {
          const r = await after(words, () => says(words));
          assert(r.now.msgs === r.before.msgs, `"${words}" is a new message, so this proves nothing: ${JSON.stringify(r)}`);
          stays(r, 'a growing reply');
        }
        const next = await after('An answer in a new message.', () => {
          record('user', { role: 'user', content: 'One more question.' });
          says('An answer in a new message.');
        });
        assert(next.now.msgs > next.before.msgs, `no new message: ${JSON.stringify(next)}`);
        stays(next, 'a new message');
        // With the keyboard out of the card, the page follows to its very end.
        await (await transcript(ctx)).focus('#composer-input');
        const last = await after('The last of it.', () => says('The last of it.'));
        assert(last.now.gap <= 2, `with the keyboard in the message box the page was left ${last.now.gap} px from its end: ${JSON.stringify(last)}`);

        // Held short for the choice again, by a new message. The message box growing as the user types, and the header
        // above, end no hold: the page is then over 80 px from its end, and the next message is still followed.
        const asks = (words) => () => {
          record('user', { role: 'user', content: 'And another question.' });
          says(words);
        };
        /** With the choice in view, one new message holds the page short; then the keyboard goes to the message box. */
        const heldBy = async (words) => {
          await (await transcript(ctx)).focus(`${ASK_CARD} .ask-q[data-q="0"] input[data-ask-option]`);
          const at = await look();
          await onPage((by) => (document.body.scrollTop -= by), at.room[0] + 12 - at.at[0]);
          await pause(300);
          const r = await after(words, asks(words));
          stays(r, 'a new message');
          assert(r.now.gap > 2, `the page was not held short, so this proves nothing: ${JSON.stringify(r)}`);
          await (await transcript(ctx)).focus('#composer-input');
          return r.now;
        };
        const followed = async (words, what) => {
          const r = await after(words, asks(words));
          assert(r.before.gap > 80, `${what} did not put the page over 80 px from its end, so this proves nothing: ${JSON.stringify(r)}`);
          assert(r.now.gap <= 2, `after ${what} a new message was not followed: ${JSON.stringify(r)}`);
        };
        const types = async (lines) => {
          for (let i = 0; i < lines; i++) {
            await ctx.page.keyboard.type('A line');
            await ctx.page.keyboard.press('Shift+Enter');
          }
          await pause(300);
        };
        await heldBy('A second new message.');
        await types(3);
        await followed('A third new message.', 'three lines in the message box');

        await onPage(() => {
          const input = document.getElementById('composer-input');
          input.value = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await pause(300);
        const held = await heldBy('A fourth new message.');
        for (const rows of [1, 2]) {
          await onPage((rows) => {
            const heroStats = `${document.getElementById('hero-stats').innerHTML}${'<p>One more row.</p>'.repeat(rows)}`;
            window.dispatchEvent(new MessageEvent('message', { data: { type: 'update', heroStats } }));
          }, rows);
          await pause(300);
        }
        const taller = await look();
        assert(taller.height > held.height, `the header did not get taller, so this proves nothing: ${JSON.stringify({ held, taller })}`);
        await types(3);
        await followed('A fifth new message.', 'a taller header and three lines in the message box');
      } finally {
        await ctx.app.evaluate(({ BrowserWindow }, was) => {
          const win = BrowserWindow.getAllWindows()[0];
          win.setContentSize(...was.size);
          if (was.maximized) win.maximize();
        }, size);
      }
    },
  },
  {
    // A waiting card drawn again keeps the keyboard on the control it was on (SA-508). It never goes to another request's
    // card, an answered one or another button, which the user's next Enter would press unread, nor out of another part
    // of the window.
    name: 'card-focus-kept-permission',
    prompt: 'E2E the keyboard on a permission card drawn again',
    async run(ctx) {
      const { pause, onPage, keyboard, focusOn, redraw, keeps, lets, inLive, logRead } = await cardRedraws(ctx);
      const card = WAITING_CARD;
      // A permission card. First the redraw the extension makes by itself: the log read again soon after the card opens.
      const from = eventMark(ctx);
      await send(await transcript(ctx), 'Run a command that needs permission.');
      await waitInTranscript(ctx, `${card} button[data-perm="allow"]`, 'the permission card');
      const allow = `${card} button[data-perm="allow"]`;
      await focusOn(allow, 'Allow as the card opens');
      await onPage((s) => (document.querySelector(s).dataset.e2eOld = '1'), allow);
      assert(await inLive(), 'the log was read again before Allow had the keyboard, so this proves nothing');
      await logRead();
      const reread = await keyboard(allow);
      assert(!(await onPage((s) => document.querySelector(s).dataset.e2eOld, allow)), 'the log read again did not draw the card again, so this proves nothing');
      assert(reread.is, `the log read again took the keyboard from Allow, to ${reread.on}`);
      await pause(1_000);
      await keeps(allow, 'Allow');
      await keeps(`${card} button[data-perm="deny"]`, 'Deny');
      await keeps(`${card} button[data-deny-note="open"]`, 'Deny with note');
      await lets(allow, { other: true }, 'another request in its place');
      await lets(allow, { next: true }, 'the request answered, and another one waiting');
      await lets(allow, { answered: true }, 'the request answered');
      // The note box's own buttons, which are drawn hidden.
      await click(ctx, `${card} button[data-deny-note="open"]`);
      await (await transcript(ctx)).fill(`${card} input[data-deny-text]`, 'Not now.');
      await keeps(`${card} button[data-deny-note="send"]`, "the note's Deny");
      await keeps(`${card} button[data-deny-note="cancel"]`, "the note's Cancel");
      await click(ctx, `${card} button[data-deny-note="cancel"]`);
      // With the keyboard elsewhere in the window, the page does not take it back.
      await focusOn(allow, 'Allow before the activity bar');
      assert(await focusActivityBar(ctx), 'the activity bar did not take the keyboard');
      const inBar = () => ctx.page.evaluate(() => !!document.activeElement?.closest('.part.activitybar'));
      await redraw();
      await pause(500);
      assert(await inBar(), `the card drawn again took the keyboard out of the activity bar, to ${await workbenchActive(ctx)}`);
      // The control still works: Enter on it answers.
      await focusOn(`${card} button[data-perm="deny"]`, 'Deny');
      await redraw();
      await ctx.page.keyboard.press('Enter');
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', (e) => e.i >= from, 5_000);
      assert(answer.behavior === 'deny', `Enter on Deny after a redraw answered ${answer.behavior}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);
    },
  },
  {
    // The same when the whole page is loaded again (SA-517), which the first tool call in a session's log does: here a
    // new chat's first permission card. The later loads are the Reload button's, pressed without moving the keyboard.
    name: 'card-focus-kept-page-load',
    prompt: 'E2E the keyboard on a first permission card',
    async run(ctx) {
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      const onPage = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
      const allow = `${WAITING_CARD} button[data-perm="allow"]`;
      const deny = `${WAITING_CARD} button[data-perm="deny"]`;
      const noteText = `${WAITING_CARD} input[data-deny-text]`;
      const keyboard = (sel) =>
        onPage((s) => {
          const f = document.activeElement;
          return { on: f === document.body ? 'body' : `${f.tagName.toLowerCase()} "${(f.value || f.textContent).trim().slice(0, 40)}"`, is: f.matches(s), inPage: document.hasFocus(), fromEnd: Math.round(document.body.scrollHeight - document.body.clientHeight - document.body.scrollTop) };
        }, sel);
      const focusOn = async (sel, what) => {
        await onPage((s) => document.querySelector(s).focus({ preventScroll: true }), sel);
        const k = await keyboard(sel);
        assert(k.is && k.inPage, `${what}: the keyboard could not be put on it, so this proves nothing: ${JSON.stringify(k)}`);
      };
      const loadedAgain = async (what, timeout) => {
        await waitFor(`the whole page to be loaded again (${what})`, async () => onPage(() => !window.__e2eOld && !!document.querySelector('#chat-live .chat-permission.active')).catch(() => false), timeout);
        await pause(500);
      };
      const mark = () => onPage(() => (window.__e2eOld = true));
      const reload = async (what) => {
        await mark();
        await onPage(() => document.querySelector('.topbar [data-cmd="refresh"]').click());
        await loadedAgain(what, 10_000);
      };
      const has = async (sel, what) => {
        const k = await keyboard(sel);
        assert(k.is && k.inPage, `${what}: the page loaded again took the keyboard from it: ${JSON.stringify(k)}`);
        assert(k.fromEnd <= 2, `${what}: the page loaded again is ${k.fromEnd} px from its end`);
      };

      await chatHere(await openTranscript(ctx));
      await mark();
      await send(await transcript(ctx), 'Run a command that needs permission.');
      await waitInTranscript(ctx, allow, 'the first permission card');
      await focusOn(allow, 'Allow');
      assert(await onPage(() => window.__e2eOld), 'the page was loaded again before Allow had the keyboard, so this proves nothing');
      // The log is written once here. When this is the run's first scenario, VS Code's file watcher can start only after
      // that: the log is touched until it is seen.
      const touch = setInterval(() => utimesSync(logPath(ctx.s, ctx.id), new Date(), new Date()), 4_000);
      try {
        await loadedAgain("the log's first tool call", 20_000);
      } finally {
        clearInterval(touch);
      }
      await has(allow, "Allow, after the log's first tool call");

      // Moved to Deny while the new page loads, out of sight: the keyboard is on Deny, not on Allow, where it was when
      // the load began. `typed` goes at the end of a text input's text.
      const reloadMeanwhile = async (sel, typed, what) => {
        await mark();
        const host = (await transcript(ctx)).parentFrame();
        await host.evaluate(([s, text]) => {
          document.body.dataset.e2eMoved = 'no page seen loading';
          new MutationObserver((_, seen) => {
            if (!document.getElementById('pending-frame')) return;
            seen.disconnect();
            const old = document.getElementById('active-frame').contentDocument;
            const el = old.querySelector(s);
            el.focus({ preventScroll: true });
            if (text) {
              el.setRangeText(text, el.value.length, el.value.length, 'end');
              el.dispatchEvent(new (old.defaultView.Event)('input', { bubbles: true }));
            }
            document.body.dataset.e2eMoved = old.activeElement.matches(s) ? 'yes' : 'not focused';
          }).observe(document.body, { childList: true });
        }, [sel, typed]);
        await onPage(() => document.querySelector('.topbar [data-cmd="refresh"]').click());
        await loadedAgain(what, 10_000);
        const moved = await host.evaluate(() => document.body.dataset.e2eMoved);
        assert(moved === 'yes', `${what}: the keyboard was not moved while the page loaded, so this proves nothing: ${moved}`);
      };
      await reloadMeanwhile(deny, '', 'the keyboard moved meanwhile');
      await has(deny, 'Deny, moved to while the page loaded');

      // The note box, with what is typed in it and the caret.
      await click(ctx, `${WAITING_CARD} button[data-deny-note="open"]`);
      await (await transcript(ctx)).fill(noteText, 'Not now.');
      await onPage((s) => document.querySelector(s).setSelectionRange(3, 3), noteText);
      await reload('the note box');
      await has(noteText, 'the note box');
      const note = await onPage((s) => [document.querySelector(s).value, document.querySelector(s).selectionStart], noteText);
      assert(note[0] === 'Not now.' && note[1] === 3, `the note box after the load: ${JSON.stringify(note)}`);
      await reloadMeanwhile(noteText, ' Later.', 'typing in the note box meanwhile');
      await has(noteText, 'the note box, typed in while the page loaded');
      const typedOn = await onPage((s) => document.querySelector(s).value, noteText);
      assert(typedOn === 'Not now. Later.', `what was typed in the note box while the page loaded: ${JSON.stringify(typedOn)}`);
      await click(ctx, `${WAITING_CARD} button[data-deny-note="cancel"]`);

      // Another request's card had it: this one's Allow does not get it, and Enter answers nothing.
      const from = eventMark(ctx);
      const answers = () => events(ctx.s, ctx.id).filter((e) => e.i >= from && /-answered$/.test(e.event));
      await focusOn(allow, 'Allow of another request');
      await onPage(() => (document.querySelector('#chat-live .chat-permission.active').dataset.request = 'req-e2e-another'));
      await reload('another request');
      const other = await keyboard(allow);
      assert(other.on === 'body', `another request's card: the keyboard is on ${other.on}`);
      await ctx.page.keyboard.press('Enter');
      await pause(500);
      assert(!answers().length, `another request's card: Enter answered ${JSON.stringify(answers())}`);

      // The keyboard gone to the activity bar stays there, and the page does not put it on Allow when it comes back.
      await focusOn(allow, 'Allow before the activity bar');
      assert(await focusActivityBar(ctx), 'the activity bar did not take the keyboard');
      await reload('the keyboard in the activity bar');
      assert(await ctx.page.evaluate(() => !!document.activeElement?.closest('.part.activitybar')), `the page loaded again took the keyboard out of the activity bar, to ${await workbenchActive(ctx)}`);
      await onPage(() => window.focus());
      await waitFor('the page to have the keyboard again', async () => (await keyboard(allow)).inPage, 5_000);
      const back = await keyboard(allow);
      assert(back.on === 'body', `the keyboard back in the page after the activity bar is on ${back.on}`);

      // The control still works: Enter on it answers.
      await focusOn(deny, 'Deny');
      await reload('Deny');
      await has(deny, 'Deny');
      await ctx.page.keyboard.press('Enter');
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', (e) => e.i >= from, 5_000);
      assert(answer.behavior === 'deny', `Enter on Deny after the load answered ${answer.behavior}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);

      // A question card's Other box, typed in as the page is loaded again.
      await askThreeAgain(ctx);
      await pause(2_500);
      const other0 = `${ASK_CARD} .ask-q[data-q="0"] input[data-ask-text]`;
      await click(ctx, `${ASK_CARD} .ask-q[data-q="0"] input[data-ask-other]`);
      await (await transcript(ctx)).fill(other0, 'Teal');
      await focusOn(other0, 'the Other box');
      await reload('the Other box');
      await has(other0, 'the Other box');
      assert((await onPage((s) => document.querySelector(s).value, other0)) === 'Teal', 'the Other text went with the page');
    },
  },
  {
    // An open Deny with note box, with the keyboard elsewhere as the whole page is loaded again, is still open with its
    // text, and the keyboard stays where it was (SA-550). It comes back for the same waiting request only.
    name: 'deny-note-kept-page-load',
    prompt: 'E2E an open deny note and a page load',
    async run(ctx) {
      const onPage = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
      const noteText = `${WAITING_CARD} input[data-deny-text]`;
      const noteOpen = `${WAITING_CARD} button[data-deny-note="open"]`;
      const reload = async (what) => {
        await onPage(() => {
          window.__e2eOld = true;
          document.querySelector('.topbar [data-cmd="refresh"]').click();
        });
        await waitFor(`the whole page to be loaded again (${what})`, async () => onPage((s) => !window.__e2eOld && !!document.querySelector(s), WAITING_CARD).catch(() => false), 10_000);
        await new Promise((r) => setTimeout(r, 500));
      };
      const note = () =>
        onPage((s) => {
          const card = document.querySelector(s);
          const text = card.querySelector('input[data-deny-text]');
          return {
            open: !card.querySelector('.perm-note').hidden,
            value: text.value,
            canSend: !card.querySelector('button[data-deny-note="send"]').disabled,
            keyboard: card.contains(document.activeElement),
            caret: text.selectionStart,
            fromEnd: Math.round(document.body.scrollHeight - document.body.clientHeight - document.body.scrollTop),
          };
        }, WAITING_CARD);
      const kept = async (value, what) => {
        const n = await note();
        assert(n.open && n.value === value && n.canSend === !!value, `${what}: the note box after the load: ${JSON.stringify(n)}`);
        assert(!n.keyboard, `${what}: the page loaded again put the keyboard in the card: ${JSON.stringify(n)}`);
        assert(n.fromEnd <= 2, `${what}: the page loaded again is ${n.fromEnd} px from its end`);
      };
      const closed = async (what) => {
        const n = await note();
        assert(!n.open && !n.value, `${what}: the note box after the load: ${JSON.stringify(n)}`);
      };

      await chatHere(await openTranscript(ctx));
      await send(await transcript(ctx), 'Run a command that needs permission.');
      await waitInTranscript(ctx, noteOpen, 'the permission card');
      await new Promise((r) => setTimeout(r, 2_500));
      await click(ctx, noteOpen);
      await (await transcript(ctx)).fill(noteText, 'Not now.');
      await (await transcript(ctx)).focus('#composer-input');
      await reload('the keyboard in the message box');
      await kept('Not now.', 'the keyboard in the message box');
      assert(await focusActivityBar(ctx), 'the activity bar did not take the keyboard');
      await reload('the keyboard in the activity bar');
      await kept('Not now.', 'the keyboard in the activity bar');
      assert(await ctx.page.evaluate(() => !!document.activeElement?.closest('.part.activitybar')), `the page loaded again took the keyboard out of the activity bar, to ${await workbenchActive(ctx)}`);

      // The keyboard in the box, and the page that goes finds no page waiting, as when the new one is slow to load: what
      // was typed is still there, from the tab's saved state, with the keyboard and the caret.
      await onPage((s) => {
        window.focus();
        document.querySelector(s).focus();
        document.querySelector(s).setSelectionRange(3, 3);
        const getItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          return key === 'sessionsai.cardFocusWaiting' ? null : getItem.call(this, key);
        };
      }, noteText);
      await waitFor('the page to have the keyboard', () => onPage(() => document.hasFocus()), 5_000);
      await reload('no page waiting');
      const slow = await note();
      assert(slow.open && slow.value === 'Not now.' && slow.keyboard && slow.caret === 3, `no page waiting: the note box after the load: ${JSON.stringify(slow)}`);

      // Closed, it stays closed. Another request's card does not get the note.
      await click(ctx, `${WAITING_CARD} button[data-deny-note="cancel"]`);
      await (await transcript(ctx)).focus('#composer-input');
      await reload('the note cancelled');
      await closed('the note cancelled');
      await click(ctx, noteOpen);
      await onPage((s) => (document.querySelector(s).dataset.request = 'req-e2e-another'), WAITING_CARD);
      await (await transcript(ctx)).fill(noteText, 'For another request.');
      await (await transcript(ctx)).focus('#composer-input');
      await reload('another request');
      await closed('another request');

      // The note that came back is sent as any is.
      await click(ctx, noteOpen);
      await (await transcript(ctx)).fill(noteText, 'Use the scratch folder instead.');
      await (await transcript(ctx)).focus('#composer-input');
      await reload('before the note is sent');
      await kept('Use the scratch folder instead.', 'before the note is sent');
      await click(ctx, `${WAITING_CARD} button[data-deny-note="send"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      assert(answer.behavior === 'deny' && answer.message.endsWith('said: Use the scratch folder instead.'), `the stand-in got ${JSON.stringify(answer)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
    },
  },
  {
    // Every transcript tab of a window shares the storage a page leaves its card's keyboard in (SA-551). A tab closed with
    // the keyboard on its card leaves it for no other session, here one whose card has the same request id, and leaves
    // nothing of what was typed.
    name: 'card-focus-note-own-session',
    prompt: 'E2E the keyboard on a card of a tab that is closed',
    async run(ctx) {
      const since = eventMark(ctx);
      const allow = `${WAITING_CARD} button[data-perm="allow"]`;
      const noteText = `${WAITING_CARD} input[data-deny-text]`;
      const active = (frame) => frame.evaluate(() => (document.activeElement === document.body ? 'body' : document.activeElement.outerHTML.slice(0, 120)));
      await sidebar(ctx);
      await ctx.page.locator(`.part.sidebar .action-label[aria-label^="${NEW_CHAT_TITLE}"]`).first().click();
      const draft = await newSessionTab(ctx);
      await send(draft, 'Run a command that needs permission.');
      const start = await waitFor('the new session to start', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      const other = { ...ctx, id: start.session, title: 'the new session' };
      // As in card-focus-kept-page-load: the log is touched until the file watcher sees it.
      const touch = setInterval(() => existsSync(logPath(ctx.s, other.id)) && utimesSync(logPath(ctx.s, other.id), new Date(), new Date()), 4_000);
      try {
        await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${other.id}"] ${allow}`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      } finally {
        clearInterval(touch);
      }
      await new Promise((r) => setTimeout(r, 2_500));

      // Its page loaded again with the keyboard elsewhere: it has not had the keyboard yet, and takes a note when it does.
      assert(await focusActivityBar(ctx), 'the activity bar did not take the keyboard');
      await (await transcript(other)).evaluate(() => {
        window.__e2eOld = true;
        document.querySelector('.topbar [data-cmd="refresh"]').click();
      });
      await waitFor("the new session's page to be loaded again", async () => (await transcript(other)).evaluate((s) => !window.__e2eOld && !!document.querySelector(s), allow).catch(() => false), 10_000);
      const waiting = await transcript(other);
      await waiting.evaluate(() => {
        // What is in the storage as the page first looks there.
        const getItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          window.__e2eLeft ??= Object.entries(sessionStorage).map(([k, v]) => `${k}: ${v}`).join('\n');
          return getItem.call(this, key);
        };
      });

      // This session's tab, closed from the keyboard with the keyboard in its card's note box.
      await chatHere(await openTranscript(ctx));
      await send(await transcript(ctx), 'Run a command that needs permission.');
      await waitInTranscript(ctx, allow, 'the permission card');
      await new Promise((r) => setTimeout(r, 2_500));
      await click(ctx, `${WAITING_CARD} button[data-deny-note="open"]`);
      await (await transcript(ctx)).fill(noteText, 'Typed and left.');
      const request = (frame) => frame.evaluate((s) => document.querySelector(s).dataset.request, WAITING_CARD);
      assert((await request(await transcript(ctx))) === (await request(waiting)), 'the two cards have different request ids, so this proves nothing');
      assert(await (await transcript(ctx)).evaluate((s) => document.hasFocus() && document.activeElement.matches(s), noteText), 'the note box does not have the keyboard, so this proves nothing');
      assert((await waiting.evaluate(() => window.__e2eLeft)) === undefined, 'the other tab had the keyboard before this one closed, so this proves nothing');
      await ctx.page.keyboard.press('Control+F4');
      await waitFor('the tab to close', async () => (await tab(ctx).count()) === 0, 5_000);
      await waiting.evaluate(() => window.focus());
      const left = await waitFor("the new session's page to have the keyboard", async () => ((await waiting.evaluate(() => document.hasFocus())) ? { is: await waiting.evaluate(() => window.__e2eLeft) } : undefined), 5_000);
      assert(left.is?.includes('sessionsai.cardFocus:'), `the closed tab left no note, so this proves nothing: ${left.is}`);
      assert(!left.is.includes('Typed and left.'), `what was typed is still there after its tab closed: ${left.is}`);
      await new Promise((r) => setTimeout(r, 300));
      assert((await active(waiting)) === 'body', `the closed tab's note put the keyboard on another session's card: ${await active(waiting)}`);
      assert(await waiting.$eval(`${WAITING_CARD} .perm-note`, (el) => el.hidden), "the closed tab's note opened another session's note box");
      assert(!(await waiting.evaluate(() => Object.keys(sessionStorage).some((k) => k.startsWith('sessionsai.cardFocus')))), 'the note was not dropped');
      const from = eventMark(ctx);
      await ctx.page.keyboard.press('Enter');
      await new Promise((r) => setTimeout(r, 500));
      assert(!events(ctx.s, other.id).some((e) => e.i >= from && /-answered$/.test(e.event)), "Enter answered the other session's card");
    },
  },
  {
    // The same on a question card: Next, the pager, Skip and Send answers.
    name: 'card-focus-kept-question',
    prompt: 'E2E the keyboard on a question card drawn again',
    async run(ctx) {
      const { pause, onPage, focusOn, redraw, keeps, lets, logRead } = await cardRedraws(ctx);
      await askThreeAgain(ctx);
      await logRead();
      await pause(1_000);
      await keeps(`${ASK_CARD} .perm-actions [data-ask-nav="next"]`, 'Next');
      await keeps(`${ASK_CARD} .ask-pager [data-ask-nav="next"]`, "the pager's Next question");
      await keeps(`${ASK_CARD} [data-ask-skip]`, 'Skip');
      await lets(`${ASK_CARD} [data-ask-skip]`, { other: true }, 'another question card in its place');
      await onPage((sel) => {
        document.querySelectorAll(`${sel} .ask-q`).forEach((q) => q.querySelector('input[data-ask-option]').click());
        for (let i = 0; i < 2; i++) document.querySelector(`${sel} .ask-pager [data-ask-nav="next"]`).click();
      }, ASK_CARD);
      await askShows(ctx, 'the last question with Send answers on', { questions: [PLACE_Q], buttons: ['Send answers', 'Skip'] });
      const submit = `${ASK_CARD} [data-ask="submit"]`;
      await keeps(submit, 'Send answers');
      await focusOn(submit, 'Send answers');
      await redraw();
      const from = eventMark(ctx);
      await ctx.page.keyboard.press('Enter');
      const sent = await waitEvent(ctx.s, ctx.id, 'question-answered', (e) => e.i >= from, 5_000);
      assert(sent.behavior === 'allow', `Enter on Send answers after a redraw answered ${sent.behavior}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);
    },
  },
  {
    // The same on an Edit card and a plan card.
    name: 'card-focus-kept-edit-and-plan',
    prompt: 'E2E the keyboard on an edit and a plan card drawn again',
    async run(ctx) {
      const { pause, keeps, lets, logRead } = await cardRedraws(ctx);
      const card = WAITING_CARD;
      // An Edit card: Edit, then allow becomes Allow with my edits in the same place, which must not get the keyboard.
      await send(await transcript(ctx), 'Edit file notes, please.');
      await waitInTranscript(ctx, `${card} button[data-perm-diff="edit"]`, 'the card to offer Edit, then allow');
      await logRead();
      await pause(1_000);
      await keeps(`${card} button[data-perm-diff="view"]`, 'View diff');
      await keeps(`${card} button[data-perm-diff="edit"]`, 'Edit, then allow');
      await lets(`${card} button[data-perm-diff="edit"]`, { edited: true }, 'Allow with my edits in its place');
      const from = eventMark(ctx);
      await click(ctx, `${card} button[data-perm="deny"]`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);
      await pause(2_500);

      // A plan card: its approve button, and its code block, which is a stop of its own.
      await send(await transcript(ctx), 'Show me a plan card with wide code.');
      await waitEvent(ctx.s, ctx.id, 'plan-asked');
      await waitInTranscript(ctx, `${card} .perm-plan pre`, 'the plan card');
      await logRead();
      await pause(1_000);
      await keeps(`${card} button[data-plan-mode="ask"]`, 'Approve and ask me');
      await keeps(`${card} .perm-plan .copy-code`, "the code block's copy button");
      await keeps(`${card} .perm-plan pre`, 'the code block');
    },
  },
  {
    // Text, a question, text, a second question in one turn (SA-227): each waiting card stands right below the text
    // that asks it, before and after the log is read again, and an answered card moves up into the logged conversation
    // with its answers instead of staying at the bottom, where the next text and card would land below it.
    name: 'ask-two-questions-order',
    prompt: 'E2E two questions in one turn',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Ask me two questions, one after the other.');
      const card = '#chat-live .chat-ask.active';
      const TEXT_1 = /^(logged|live) text: Before I start, the colour\.$/;
      const TEXT_2 = /^(logged|live) text: Thanks\. Now the place\.$/;
      const at = (items, re) => items.findIndex((i) => re.test(i));
      const show = (items) => items.slice(-6).join(' | ');

      await waitEvent(ctx.s, ctx.id, 'question-asked', (e) => e.round === 1);
      await (await transcript(ctx)).waitForSelector(`${card} button[data-ask="submit"]`, { timeout: 10_000 });
      // Past the log's re-read (1.5 s after its last write), which takes text 1 and the call into the transcript.
      await new Promise((r) => setTimeout(r, 3_000));
      let items = await readingOrder(ctx);
      assert(at(items, TEXT_1) === items.length - 2, `text 1 is not right above card 1 while it waits: ${show(items)}`);
      assert(/^live card waiting: Which colour should the label be\?$/.test(items.at(-1)), `card 1 is not last while it waits: ${show(items)}`);
      await click(ctx, `${card} .ask-q[data-q="0"] input[data-ask-option][value="1"]`);
      await click(ctx, `${card} button[data-ask="submit"]`);

      // Card 2 waits: read the order as soon as it shows (most likely before the log's re-read) and again after it.
      await waitEvent(ctx.s, ctx.id, 'question-asked', (e) => e.round === 2, 10_000);
      await waitFor('card 2 to wait for an answer', async () => /Where should the bowl go\?/.test(await (await transcript(ctx)).$eval(card, (el) => el.textContent || '').catch(() => '')), 10_000);
      for (const when of ['as card 2 shows', 'after the log is read again']) {
        if (when !== 'as card 2 shows') await new Promise((r) => setTimeout(r, 3_000));
        items = await readingOrder(ctx);
        const t1 = at(items, TEXT_1);
        const c1 = at(items, /card answered: Which colour should the label be\? = Blue$/);
        const t2 = at(items, TEXT_2);
        const c2 = at(items, /^live card waiting: Where should the bowl go\?$/);
        assert(t1 >= 0 && c1 > t1 && t2 > c1, `${when}: not text 1, question 1 with its answer, then text 2: ${show(items)}`);
        assert(c2 === t2 + 1 && c2 === items.length - 1, `${when}: card 2 is not right below text 2: ${show(items)}`);
        assert(items.filter((i) => / card /.test(i)).length === 2, `${when}: a question shows twice: ${show(items)}`);
      }
      assert(/^logged card answered: Which colour/.test(items[at(items, /card answered: Which colour/)]), `card 1 did not move into the logged conversation: ${show(items)}`);

      await click(ctx, `${card} .ask-q[data-q="0"] input[data-ask-option][value="1"]`);
      await click(ctx, `${card} button[data-ask="submit"]`);
      const answer = await waitEvent(ctx.s, ctx.id, 'question-answered', (e) => e.round === 2, 5_000);
      assert(JSON.stringify(answer.answers) === JSON.stringify({ 'Where should the bowl go?': 'Hall' }), `the stand-in got ${JSON.stringify(answer.answers)}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor("Claude's closing line in the logged conversation", () => logged(ctx, 'Done: Blue, Hall.'), 15_000);
      // The ended turn reads in the order it happened, all logged, with both answers.
      await waitFor('the chat to have nothing pending', async () => !(await readingOrder(ctx)).some((i) => i.startsWith('live ')), 10_000);
      items = await readingOrder(ctx);
      const order = [TEXT_1, /^logged card answered: Which colour should the label be\? = Blue$/, TEXT_2, /^logged card answered: Where should the bowl go\? = Hall$/, /^logged text: Done: Blue, Hall\.$/].map((re) => at(items, re));
      assert(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])) && order.at(-1) === items.length - 1, `the ended turn is not in turn order: ${show(items)}`);
    },
  },
  {
    name: 'permission-allow-for-session',
    prompt: 'E2E allow a permission for the session',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Run a command that needs permission, for the session.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      const button = '#chat-live .chat-permission.active button[data-perm="session"]';
      await (await transcript(ctx)).waitForSelector(button, { timeout: 10_000 });
      const card = await liveText(ctx);
      assert(/Allow for this session/.test(card), 'no Allow for this session button');
      assert(/For this session: allows Bash\(echo \*\) without asking; switches the permission mode to Accept edits/.test(card), `the card does not say what it grants: ${card}`);
      const title = await (await transcript(ctx)).$eval(button, (el) => el.getAttribute('data-tip') || '');
      assert(/Nothing is written to settings files/.test(title), `the button's title does not say it writes no settings: ${title}`);
      await click(ctx, button);
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
      const grants = answer.updatedPermissions ?? [];
      assert(grants.length === 2 && grants.every((g) => g.destination === 'session'), `the grants were ${JSON.stringify(grants)}`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'settings-write'), 'a grant went to a settings file');
      await waitFor('the card to say it was allowed for the session', async () => /Allowed for this session/.test(await liveText(ctx)), 5_000);
      // The process is in Accept edits now, and the picker says so.
      await waitFor('the picker to follow to Accept edits', async () => (await pickerMode(ctx)) === 'acceptEdits', 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      // The same command again in the same chat: no card, the grant holds, and the process was not restarted.
      await send(await transcript(ctx), 'Run that permission command again.');
      await waitEvent(ctx.s, ctx.id, 'permission-skipped', undefined, 15_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed' && events(ctx.s, ctx.id).filter((x) => x.event === 'turn-end').length >= 2, 15_000);
      const all = events(ctx.s, ctx.id);
      assert(all.filter((e) => e.event === 'permission-asked').length === 1, 'asked again after Allow for this session');
      assert(all.filter((e) => e.event === 'start').length === 1, 'the process was restarted, which drops the session grants');
      // The grant ends with the process, but the session last ran in Accept edits (its log says so), so after End chat
      // the picker stays on Accept edits, marked as last used, and the next chat in this tab starts in it (SA-312).
      await click(ctx, '#chat-end');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      await waitFor('the picker to show Accept edits as last used', async () => (await pickerMode(ctx)) === 'acceptEdits' && /\(last used\)/.test(await chatPickerText(await transcript(ctx), 'mode')), 10_000);
      await send(await transcript(ctx), 'Say hello in the next chat, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed' && events(ctx.s, ctx.id).filter((x) => x.event === 'turn-end').length >= 3, 15_000);
      const starts = events(ctx.s, ctx.id).filter((e) => e.event === 'start');
      assert(starts.length === 2, `expected a second process, got ${starts.length} starts`);
      const args = starts[1].args;
      assert(argAfter(args, '--permission-mode') === 'acceptEdits', `the next chat started in "${argAfter(args, '--permission-mode')}", not in the session's last mode, acceptEdits`);
    },
  },
  {
    name: 'permission-always-allow',
    prompt: 'E2E always allow a permission in the local settings',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Run a command that needs permission, for the session.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      const button = '#chat-live .chat-permission.active button[data-perm="project"]';
      await (await transcript(ctx)).waitForSelector(button, { timeout: 10_000 });
      const label = await (await transcript(ctx)).$eval(button, (el) => el.textContent || '');
      assert(/Always allow in settings\.local\.json/.test(label), `the button's label does not name the file: ${label}`);
      const card = await liveText(ctx);
      // Only the Bash rule Claude Code offered for localSettings, not the Accept edits mode it offered for the session.
      assert(/Always allow saves Bash\(echo \*\) to \.claude\/settings\.local\.json\./.test(card), `the card does not show the rule it saves: ${card}`);
      const title = await (await transcript(ctx)).$eval(button, (el) => el.getAttribute('data-tip') || '');
      assert(/save Bash\(echo \*\) to this project's \.claude\/settings\.local\.json/.test(title), `the button's title does not name the rule and the file: ${title}`);
      assert(/git status/.test(title), `the button's title does not say what happens when the file is not ignored: ${title}`);
      await click(ctx, button);
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      assert(answer.behavior === 'allow', `the stand-in got "${answer.behavior}", not allow`);
      const grants = answer.updatedPermissions ?? [];
      assert(
        grants.length === 1 && grants[0].type === 'addRules' && grants[0].destination === 'localSettings' && grants[0].rules?.[0]?.ruleContent === 'echo *',
        `the grants were ${JSON.stringify(grants)}`,
      );
      // The stand-in, standing in for Claude Code, is the one that would write the file; the extension never does.
      await waitEvent(ctx.s, ctx.id, 'settings-write', undefined, 5_000);
      await waitFor('the card to say the rule was saved', async () => /Allowed and saved to \.claude\/settings\.local\.json: Bash\(echo \*\)/.test(await liveText(ctx)), 5_000);
      // No mode switch was sent, so the picker stays on Ask me.
      const mode = await pickerMode(ctx);
      assert(mode === 'ask', `the picker moved to "${mode}"`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
    },
  },
  {
    name: 'start-mode-setting',
    prompt: 'E2E start in the permission mode the setting names',
    async run(ctx) {
      await setSetting(ctx, 'claudeSessions.chatPermissionMode', 'auto');
      try {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await waitFor('the picker to start on Auto', async () => (await pickerMode(ctx)) === 'auto', 5_000);
        await send(frame, 'Say hello in Auto, quick reply.');
        const mode = await startedMode(ctx);
        assert(mode === 'auto', `the chat started with --permission-mode ${mode}, not auto`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
        assert((await pickerMode(ctx)) === 'auto', `the picker left Auto: ${await pickerMode(ctx)}`);
        assert(!/may not be available/.test(await liveText(ctx)), 'a fallback notice although Claude Code took the mode');
        // A mode picked in the tab is the chat's alone: the setting stays Auto.
        await pickChatOption(await transcript(ctx), 'mode', 'plan');
        await waitFor('the picker to say Plan', async () => (await pickerMode(ctx)) === 'plan', 5_000);
        const saved = JSON.parse(readFileSync(path.join(ctx.s.userData, 'User', 'settings.json'), 'utf8'));
        assert(saved['claudeSessions.chatPermissionMode'] === 'auto', `the picker changed the setting to ${saved['claudeSessions.chatPermissionMode']}`);
      } finally {
        await setSetting(ctx, 'claudeSessions.chatPermissionMode', undefined);
      }
    },
  },
  {
    // SA-312: the pickers start on the mode, model and effort the session last ran with, from its log, and a chat
    // resumes with them; a pick before sending wins.
    name: 'chat-starts-on-last-used',
    prompt: 'E2E start the pickers on what the session last used',
    log: ({ id, cwd }) => {
      const common = { isSidechain: false, userType: 'external', entrypoint: 'cli', cwd, sessionId: id, version: '2.1.337', gitBranch: 'main' };
      const at = (ms) => new Date(Date.now() - 86_400_000 + ms).toISOString();
      const u1 = `${id.slice(0, 8)}-0000-4000-8000-000000003121`;
      const a1 = `${id.slice(0, 8)}-0000-4000-8000-000000003122`;
      const records = [
        { parentUuid: null, ...common, type: 'user', message: { role: 'user', content: 'E2E start the pickers on what the session last used' }, uuid: u1, timestamp: at(0), permissionMode: 'default' },
        { type: 'permission-mode', permissionMode: 'auto', sessionId: id },
        {
          parentUuid: u1,
          ...common,
          type: 'assistant',
          message: { model: 'claude-haiku-5-5', id: `msg_seed_${id.slice(-4)}`, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Ready when you are.' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 3, output_tokens: 5 } },
          effort: 'high',
          uuid: a1,
          timestamp: at(2000),
        },
      ];
      return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
    },
    async run(ctx) {
      const frame = await openTranscript(ctx);
      // SA-313: the top bar names the mode the session last ran in, beside the model, as the picker names it.
      const stripMode = async () =>
        (await transcript(ctx)).$eval('.strip-stats', (strip) => {
          const el = strip.querySelector(':scope > .mode');
          return el && { text: el.textContent.trim(), tip: el.getAttribute('data-tip') || el.title, afterModel: !!el.previousElementSibling?.classList.contains('model') };
        });
      const logged = await stripMode();
      assert(logged && logged.text === 'Auto' && logged.afterModel, `the top bar's mode is ${JSON.stringify(logged)}, not Auto after the model`);
      assert(logged.tip === 'Permission mode this session last ran in: Auto', `the top bar's mode tooltip says "${logged.tip}"`);
      await chatHere(frame);
      // Auto, Haiku and High, each marked as last used. The model and level show once Claude Code has said what a chat
      // with no flag would run on, which they differ from.
      await waitFor('the mode picker to start on Auto', async () => (await pickerMode(ctx)) === 'auto', 10_000);
      assert(/\(last used\)/.test(await chatPickerText(await transcript(ctx), 'mode')), `the mode picker reads ${await chatPickerText(await transcript(ctx), 'mode')}`);
      await waitFor('the model picker to start on Haiku', async () => (await pickerModel(ctx)) === 'claude-haiku-5-5', 15_000);
      assert(/\(last used\)/.test(await chatPickerText(await transcript(ctx), 'model')), `the model picker reads ${await chatPickerText(await transcript(ctx), 'model')}`);
      await waitFor('the effort picker to start on High', async () => (await pickerEffort(ctx)) === 'high', 15_000);
      // Default can be picked over the session's model until a chat starts.
      const models = await chatPickerEntries(await transcript(ctx), 'model');
      assert(models.some((m) => m.value === '' && !m.disabled), `the model list has no pickable Default: ${JSON.stringify(models)}`);
      // A pick before sending wins over the session's level; the rest resume as shown.
      await pickChatOption(await transcript(ctx), 'effort', 'low');
      await waitFor('the effort picker to say Low', async () => (await pickerEffort(ctx)) === 'low', 5_000);
      await send(await transcript(ctx), 'Say hello as before, quick reply.');
      const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
      assert(argAfter(start.args, '--permission-mode') === 'auto', `started in ${argAfter(start.args, '--permission-mode')}, not auto`);
      assert(argAfter(start.args, '--model') === 'claude-haiku-5-5', `started on ${argAfter(start.args, '--model')}, not claude-haiku-5-5`);
      assert(argAfter(start.args, '--effort') === 'low', `started at ${argAfter(start.args, '--effort')}, not the picked low`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      // While the chat runs, the top bar shows the chat's own mode.
      await waitFor(
        "the top bar to show the running chat's mode",
        async () => (await stripMode())?.tip === 'Permission mode of the chat running here: Auto',
        10_000,
      );
    },
  },
  {
    // SA-257: a pick sent before the extension has answered it is the mode the turn runs in, on a Claude Code tab too.
    name: 'mode-pick-then-send-at-once',
    prompt: 'E2E Claude Code mode picked just before Send',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      assert((await pickerMode(ctx)) !== 'plan', 'the picker starts on Plan');
      const shown = await pickModeAndSendAtOnce(frame, 'plan', 'Say hello in Plan, quick reply.');
      assert(shown === 'plan', `right after the pick the chip showed ${shown}`);
      const mode = await startedMode(ctx);
      assert(mode === 'plan', `the chat started with --permission-mode ${mode}, not plan`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', undefined, 15_000);
      assert((await pickerMode(ctx)) === 'plan', `the picker left Plan: ${await pickerMode(ctx)}`);
    },
  },
  {
    name: 'start-mode-unavailable',
    prompt: 'E2E start in a mode this Claude Code refuses, no auto mode',
    async run(ctx) {
      await setSetting(ctx, 'claudeSessions.chatPermissionMode', 'auto');
      try {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await waitFor('the picker to start on Auto', async () => (await pickerMode(ctx)) === 'auto', 5_000);
        await send(frame, 'Say hello.');
        const mode = await startedMode(ctx);
        assert(mode === 'auto', `the chat started with --permission-mode ${mode}, not auto`);
        await waitEvent(ctx.s, ctx.id, 'mode-refused', undefined, 10_000);
        // The picker follows Claude Code to the mode it runs in, and the chat says why.
        await waitFor('the picker to fall back to Ask me', async () => (await pickerMode(ctx)) === 'ask', 10_000);
        // It names the modes as the picker does.
        await waitFor('the chat to say Auto was not taken', async () => /started in the "Ask me" mode, not the "Auto" mode/.test(await liveText(ctx)), 5_000);
      } finally {
        await setSetting(ctx, 'claudeSessions.chatPermissionMode', undefined);
      }
    },
  },
  {
    name: 'settings-from-sidebar-menu',
    prompt: 'E2E the sidebar menu opens the settings',
    async run(ctx) {
      // The … menu ends with a group of its own: Settings, then Permission Mode for New Chats….
      const rows = await openViewMenu(ctx);
      const at = rows.indexOf('Settings');
      assert(at > 0 && rows[at + 1] === `${NEW_CHAT_MODE_TITLE}…` && at + 2 === rows.length, `the … menu reads ${JSON.stringify(rows)}`);
      assert(rows[at - 1] === '---' && rows.indexOf('Show All Projects') < at, `Settings is not in a group of its own after the filters: ${JSON.stringify(rows)}`);
      await ctx.page.keyboard.press('Escape');
      await ctx.page.locator('.monaco-menu').first().waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => undefined);
      // Settings opens the Settings editor on SessionsAI's settings alone.
      await viewMenuPick(ctx, 'Settings');
      await waitFor(
        "the Settings editor on SessionsAI's settings",
        async () => ((await ctx.page.locator('.settings-editor .settings-header').first().textContent({ timeout: 1_000 }).catch(() => '')) || '').includes('@ext:rellik92j.sessionsai'),
        10_000,
      );
      // The list draws only the rows in view, sorted by group, so it is checked for SessionsAI's settings, not one by
      // name: the Agent Vault group, first, pushed Chat Permission Mode out of view (SA-455).
      await waitFor(
        "the Settings editor to list SessionsAI's settings",
        async () => ((await ctx.page.locator('.settings-editor .settings-body').first().textContent({ timeout: 1_000 }).catch(() => '')) || '').includes('Claude Sessions ›'),
        10_000,
      );
      // Escape (twice, as the first may only leave the search box) closes it, so the sidebar can be clicked again.
      await waitFor(
        'the Settings editor to close',
        async () => {
          if (!(await ctx.page.locator('.settings-editor').count())) return true;
          await ctx.page.keyboard.press('Escape');
          return false;
        },
        10_000,
        500,
      );
    },
  },
  {
    name: 'new-chat-mode-from-sidebar-menu',
    prompt: 'E2E the sidebar menu picks the mode new chats start in',
    async run(ctx) {
      const file = path.join(ctx.s.userData, 'User', 'settings.json');
      await setSetting(ctx, 'claudeSessions.chatPermissionMode', undefined);
      try {
        await viewMenuPick(ctx, `${NEW_CHAT_MODE_TITLE}…`);
        await waitFor('the Permission Mode for New Chats picker', async () => (await quickPickTitle(ctx.page)).includes(NEW_CHAT_MODE_TITLE) && (await quickPickRows(ctx.page)).length === 6, 10_000);
        // Claude Code's settings first, marked current and the row Enter picks, with what they give now; then the modes.
        const rows = await quickPickRows(ctx.page);
        assert(
          JSON.stringify(rows.map((r) => r.label)) === JSON.stringify(["Claude Code's settings", 'Ask me', 'Accept edits', 'Plan', 'Auto', 'Decline prompts']),
          `the picker lists ${JSON.stringify(rows.map((r) => r.label))}`,
        );
        assert(rows[0].description === 'current' && rows[0].focused && rows.slice(1).every((r) => !r.description), `the current row: ${JSON.stringify(rows)}`);
        assert(/^(Ask me: none of your Claude Code settings sets a mode|.+, from .+)$/.test(rows[0].detail), `Claude Code's row says "${rows[0].detail}" (the row reads "${rows[0].text}")`);
        // Accept edits is written to the user settings.
        const row = ctx.page.locator('.quick-input-list .monaco-list-row').filter({ has: ctx.page.locator('.label-name', { hasText: /^\s*Accept edits\s*$/ }) }).first();
        await row.click();
        await waitFor('the setting to be saved', () => JSON.parse(readFileSync(file, 'utf8'))['claudeSessions.chatPermissionMode'] === 'acceptEdits', 10_000);
        await waitFor('VS Code to report the setting', () => events(ctx.s).some((e) => e.event === 'settings' && e.values.chatPermissionMode === 'acceptEdits'), 10_000);
        // The picker opened again marks it.
        await viewMenuPick(ctx, `${NEW_CHAT_MODE_TITLE}…`);
        await waitFor('the picker to mark Accept edits', async () => (await quickPickRows(ctx.page)).some((r) => r.label === 'Accept edits' && r.description === 'current' && r.focused), 10_000);
        await ctx.page.keyboard.press('Escape');
        await waitFor('the picker to close', async () => !(await ctx.page.locator('.quick-input-widget').isVisible()), 5_000);
        // A new chat opened now starts in it.
        const since = eventMark(ctx);
        await ctx.page.locator(`.part.sidebar .action-label[aria-label^="${NEW_CHAT_TITLE}"]`).first().click();
        const frame = await newSessionTab(ctx);
        await waitFor('the new chat to start on Accept edits', async () => (await chatPicker(frame, 'mode')).value === 'acceptEdits', 5_000);
        await send(frame, 'Start a session in the mode the menu picked, quick reply.');
        const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
        assert(argAfter(start.args, '--permission-mode') === 'acceptEdits', `started with --permission-mode ${argAfter(start.args, '--permission-mode')}, not acceptEdits`);
        await waitEvent(ctx.s, start.session, 'turn-end', (e) => e.how === 'completed', 30_000);
      } finally {
        if (await ctx.page.locator('.quick-input-widget').isVisible()) await ctx.page.keyboard.press('Escape');
        await setSetting(ctx, 'claudeSessions.chatPermissionMode', undefined);
      }
    },
  },
  {
    name: 'plan-approve-auto',
    prompt: 'E2E approve a plan into Auto',
    async run(ctx) {
      await planApproveInto(ctx, 'ask', 'auto', 'Approve and use Auto', 'Auto');
    },
  },
  {
    name: 'plan-approve-accept-edits',
    prompt: 'E2E approve a plan into Accept edits',
    async run(ctx) {
      await planApproveInto(ctx, 'acceptEdits', 'acceptEdits', 'Approve and accept edits', 'Accept edits');
    },
  },
  {
    name: 'remote-control',
    prompt: 'E2E turn Remote Control on and off',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const remoteEvents = () => events(ctx.s, ctx.id).filter((e) => e.event === 'remote-control');
      const infoText = async () => (await transcript(ctx)).$eval('#chat-remote-info', (el) => (el.hidden ? '' : el.textContent || ''));
      // An icon-only toggle (SA-213): named "Remote Control" in either state, with aria-pressed saying whether it is on.
      const button = async () =>
        (await transcript(ctx)).$eval('#chat-remote', (el) => ({ hidden: el.hidden, pressed: el.getAttribute('aria-pressed'), label: el.getAttribute('aria-label'), text: el.textContent.trim() }));
      const url = `https://example.invalid/e2e/remote/${ctx.id}`;
      const b0 = await button();
      assert(!b0.hidden && b0.pressed === 'false' && b0.label === 'Remote Control' && !b0.text, `the button before: ${JSON.stringify(b0)}`);

      // The button: Claude Code starts with no message, and the chat says plainly that the link drives it.
      await click(ctx, '#chat-remote');
      await waitEvent(ctx.s, ctx.id, 'remote-control', (e) => e.enabled === true, 10_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'turning Remote Control on sent a turn');
      await waitFor('the chat to say Remote Control is on, with the link', async () => {
        const t = await infoText();
        return /Remote Control is on\./.test(t) && /Anyone with this link can send messages/.test(t) && t.includes(url);
      }, 5_000);
      const b1 = await button();
      assert(b1.pressed === 'true' && b1.label === 'Remote Control' && !b1.text, `the button while on: ${JSON.stringify(b1)}`);
      const look = await (await transcript(ctx)).$eval('#chat-remote', (el) => ({ on: el.classList.contains('on'), title: el.dataset.tip || '' }));
      assert(look.on && look.title.startsWith('Remote Control is on.'), `the button does not look or say on: ${JSON.stringify(look)}`);
      await click(ctx, '#chat-remote-info button[data-rc="copy"]');
      await ctx.page.locator('.statusbar', { hasText: 'Copied to clipboard' }).first().waitFor({ state: 'visible', timeout: 5_000 });

      // A permission request the remote side answers first is withdrawn: its card closes and nothing answers it here.
      await send(await transcript(ctx), 'Run a command that needs permission, and the remote answers.');
      await waitEvent(ctx.s, ctx.id, 'permission-cancelled', undefined, 15_000);
      await waitFor('the card to say it was answered through Remote Control', async () => /Answered through Remote Control/.test(await liveText(ctx)), 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'answer-after-cancel' || e.event === 'permission-answered'), 'the withdrawn request was answered from the tab');

      // Turn off, from the line under the bar.
      await click(ctx, '#chat-remote-info button[data-rc="off"]');
      await waitFor('Remote Control to be turned off', () => remoteEvents().at(-1)?.enabled === false, 5_000);
      await waitFor('the line to go and the button to say off', async () => !(await infoText()) && (await button()).pressed === 'false', 5_000);

      // /rc and /rc off in the box do the same, and are never sent to Claude. Each command is typed only once the one
      // before it is taken (the box empty) and the bar shows its state: the stand-in can see a toggle before the page
      // hears it was taken, and a command typed in that gap was once dropped, and then wiped from the box when the
      // earlier one was taken (SA-259). It now waits its turn (SA-265, `send-before-taken-kept-and-queued`), but this
      // scenario checks each toggle's own state.
      const settled = (what, on) =>
        waitFor(what, async () => (await composerText(ctx)) === '' && (await button()).pressed === String(on) && (await infoText()).includes(url) === on, 5_000);
      await send(await transcript(ctx), '/rc');
      await waitFor('/rc to turn it on', () => remoteEvents().length === 3 && remoteEvents().at(-1).enabled === true, 5_000);
      await settled('the box to empty and the link again', true);
      await send(await transcript(ctx), '/rc off');
      await waitFor('/rc off to turn it off', () => remoteEvents().length === 4 && remoteEvents().at(-1).enabled === false, 5_000);
      await settled('the box to empty, the line to go and the button to say off', false);
      await send(await transcript(ctx), '/remote-control');
      await waitFor('/remote-control to turn it on', () => remoteEvents().length === 5 && remoteEvents().at(-1).enabled === true, 5_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && /^\/(rc|remote-control)/.test(e.text)), 'a /rc command went to Claude as a turn');

      // End chat turns it off before stdin closes, so the log is left without a live bridge session.
      await settled('the box to empty and the link before End chat', true);
      await click(ctx, '#chat-end');
      const end = await waitEvent(ctx.s, ctx.id, 'stdin-end', undefined, 10_000);
      const last = remoteEvents().at(-1);
      assert(last.enabled === false && last.i < end.i, 'End chat closed stdin without turning Remote Control off first');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      const records = logText(ctx.s, ctx.id).split('\n').filter((l) => l.includes('"bridge-session"'));
      assert(records.length && JSON.parse(records.at(-1)).bridgeSessionId === '', 'the log still names a bridge session');
      await waitFor('the button to say off once the chat has ended', async () => !(await infoText()) && (await button()).pressed === 'false', 5_000);
    },
  },
  {
    name: 'close-tab-mid-reply',
    prompt: 'E2E close the tab mid-reply',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      const t = tab(ctx);
      await t.hover();
      await t.locator('.tab-actions .action-label').first().click();
      await waitFor('the transcript tab to close', async () => (await t.count()) === 0, 5_000);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      await waitEvent(ctx.s, ctx.id, 'stdin-end');
      await waitEvent(ctx.s, ctx.id, 'exit');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'interrupt'), 'closing the tab interrupted the reply');
      assert(logText(ctx.s, ctx.id).includes(LAST_LINE), 'the log does not have the whole reply');
    },
  },
  {
    // SA-246: the session opened again while the chat its closed tab ended still finishes its reply.
    name: 'reopen-tab-mid-reply',
    prompt: 'E2E reopen the tab mid-reply',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Held, never released (SA-384): the reply is still running whenever the reopened tab is ready, and Stop ends it.
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      const t = tab(ctx);
      await t.hover();
      await t.locator('.tab-actions .action-label').first().click();
      await waitFor('the transcript tab to close', async () => (await t.count()) === 0, 5_000);
      const again = await openTranscript(ctx);
      await chatHere(again);
      await waitFor('the reopened tab to say the reply is finishing', async () => /Chat ended: Claude is finishing/.test(await chatState(ctx)), 5_000);
      assert(await (await transcript(ctx)).isVisible('#chat-stop'), 'Stop is hidden in the reopened tab');
      assert((await sendLabel(ctx)) === 'Queue', `the Send button reads "${await sendLabel(ctx)}", not Queue`);
      assert((await liveText(ctx)).includes(FIRST_LINE), 'the reopened tab does not show the reply');
      // Stop there interrupts the finishing reply; once the process has exited the bar is the usual one.
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'interrupt', undefined, 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'interrupted', 5_000);
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      await waitFor(
        'the reopened tab to go back to the usual bar',
        async () => !/finishing/.test(await chatState(ctx)) && (await sendLabel(ctx)) === 'Send' && !(await (await transcript(ctx)).isVisible('#chat-stop')),
        10_000,
      );
      assert(!logText(ctx.s, ctx.id).includes(LAST_LINE), 'the reply ran to the end after Stop');
    },
  },
  {
    // SA-249: the reply its closed tab's chat finishes ends while the reopened tab is not in front: the usual
    // reply-finished notification, whose Show brings the reopened tab back.
    name: 'notify-reopened-tab-reply-finished',
    prompt: 'E2E notify the reopened tab',
    async run(ctx) {
      const toasts = () => ctx.page.locator('.notifications-toasts .notification-toast');
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Held (SA-384): released only once the reopened tab is at the back, so the turn never ends with it in front
      // (a turn that ends with its tab in front counts as seen, and is never notified).
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      const t = tab(ctx);
      await t.hover();
      await t.locator('.tab-actions .action-label').first().click();
      await waitFor('the transcript tab to close', async () => (await t.count()) === 0, 5_000);
      const again = await openTranscript(ctx);
      await chatHere(again);
      await waitFor('the reopened tab to say the reply is finishing', async () => /Chat ended: Claude is finishing/.test(await chatState(ctx)), 5_000);
      // Another editor in front while the reply finishes.
      await openUntitledFile(ctx);
      await waitFor('the reopened tab to go to the back', async () => (await ctx.page.locator('.tabs-container .tab.active', { hasText: ctx.title }).count()) === 0, 10_000);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      await waitFor('the notification that the reply finished', async () => /finished replying in "E2E notify the reopened tab"/.test(await toastText(ctx)), 10_000);
      const shown = await toasts().filter({ hasText: 'finished replying' }).count();
      assert(shown === 1, `${shown} reply-finished notifications, not one`);
      await toasts().filter({ hasText: 'finished replying' }).locator('.monaco-button', { hasText: 'Show' }).first().click();
      await waitFor('Show to bring the reopened tab to the front', async () => (await ctx.page.locator('.tabs-container .tab.active', { hasText: ctx.title }).count()) === 1, 10_000);
      await waitFor('the notification to close', async () => !/finished replying/.test(await toastText(ctx)), 5_000);
    },
  },
  {
    name: 'resume-while-replying-wait',
    prompt: 'E2E resume while replying, wait',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      await sidebarMenu(ctx, 'Resume Session');
      const box = await modal(ctx, 'Claude is still replying');
      await box.locator('.monaco-button', { hasText: 'Wait for the Reply' }).click();
      await releaseReply(ctx);
      const end = await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      const exit = await waitEvent(ctx.s, ctx.id, 'exit');
      const term = await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'interrupt'), 'Wait for the Reply interrupted it');
      assert(end.i < exit.i && exit.i < term.i, 'the terminal started before the chat process had exited');
      assert(logText(ctx.s, ctx.id).includes(LAST_LINE), 'the log does not have the whole reply');
    },
  },
  {
    // SA-619: a message typed in the tab while Resume waits for the reply. Both waits end with the reply, and either may
    // get the session first: the message is answered here and the terminal opens after that, with nothing asked again, or
    // the terminal opens and the message is back in the box. Never a terminal and a chat at once.
    name: 'resume-wait-then-message',
    prompt: 'E2E resume and wait, then a message',
    async run(ctx) {
      const text = 'Typed while Resume waits.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      await sidebarMenu(ctx, 'Resume Session');
      const box = await modal(ctx, 'Claude is still replying');
      await box.locator('.monaco-button', { hasText: 'Wait for the Reply' }).click();
      await waitFor('the chat bar to say the reply is finishing', async () => /Chat ended: Claude is finishing/.test(await chatState(ctx)), 5_000);
      // The first prompt's log entry draws the page anew about now, and a message typed as that happens can be lost (SA-466).
      await sendChecked(ctx, text);
      await waitFor('the message to show as waiting', async () => (await waitingShown(ctx)).some((t) => t.includes(text) && t.includes(WAITING_PILL)), 5_000);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 60_000);
      // Time for a second process to show up.
      await new Promise((r) => setTimeout(r, 3_000));
      const ev = events(ctx.s, ctx.id);
      let up = 0;
      for (const e of ev) {
        up += e.event === 'start' || e.event === 'terminal-resume' ? 1 : e.event === 'exit' ? -1 : 0;
        assert(up <= 1, `two processes on the session: ${JSON.stringify(ev.map((x) => x.event))}`);
      }
      assert(ev.filter((e) => e.event === 'terminal-resume').length === 1, 'more than one terminal opened');
      assert(!ev.some((e) => e.event === 'interrupt'), 'a reply was interrupted');
      const sent = ev.filter((e) => e.event === 'turn-start' && e.text === text).length;
      const kept = (await composerText(ctx)) === text;
      assert(sent + (kept ? 1 : 0) === 1, `the message was sent ${sent} times and is ${kept ? '' : 'not '}in the box`);
      assert(!sent || ev.filter((e) => e.event === 'turn-end' && e.how === 'completed').length === 2, 'the message had no whole reply before the terminal opened');
    },
  },
  {
    name: 'resume-while-replying-stop',
    prompt: 'E2E resume while replying, stop',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Held, never released (SA-384): Stop It Now always lands before the reply's last line.
      await send(frame, HELD_REPLY);
      await midReply(ctx);
      // A stray key keeps the chat: the reply runs on, and the chat is not ending.
      await sidebarMenu(ctx, 'Resume Session');
      await strayKey(ctx, await modal(ctx, 'Claude is still replying'), 'Keep Chatting');
      await new Promise((r) => setTimeout(r, 1_000));
      assert(!events(ctx.s, ctx.id).some((e) => ['interrupt', 'stdin-end', 'exit', 'terminal-resume'].includes(e.event)), 'Keep Chatting ended the chat');
      assert(!/Chat ended/.test(await chatState(ctx)), `the chat bar says: ${await chatState(ctx)}`);
      await sidebarMenu(ctx, 'Resume Session');
      const box = await modal(ctx, 'Claude is still replying');
      await box.locator('.monaco-button', { hasText: 'Stop It Now' }).click();
      await waitEvent(ctx.s, ctx.id, 'interrupt', undefined, 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'interrupted', 5_000);
      const exit = await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      const term = await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      assert(exit.i < term.i, 'the terminal started before the chat process had exited');
      assert(!logText(ctx.s, ctx.id).includes(LAST_LINE), 'the reply ran to the end after Stop It Now');
    },
  },
  {
    name: 'waiting-message-enter',
    prompt: 'E2E send while the ended chat finishes',
    async run(ctx) {
      const first = 'First message for the new chat.';
      const second = 'Second message for the new chat.';
      await endMidReply(ctx);
      await sendWhileFinishing(ctx, first);
      await waitFor('the chat bar to say the message starts a new chat', async () => /Your message starts a new chat after it/.test(await chatState(ctx)), 5_000);
      await sendWhileFinishing(ctx, second);
      await waitFor('the chat bar to count 2 messages', async () => /Your 2 messages start a new chat after it/.test(await chatState(ctx)), 5_000);
      const shown = await waitingShown(ctx);
      assert(shown.length === 2 && shown[0].includes(first) && shown[1].includes(second), `the waiting messages show as ${JSON.stringify(shown)}`);
      const below = await (await transcript(ctx)).evaluate(() => {
        const reply = document.querySelector('#chat-live .msg.assistant.chat-pending');
        const waiting = document.querySelector('#chat-live .chat-pending.waiting');
        return { reply: !!reply, below: !!(reply && waiting && reply.compareDocumentPosition(waiting) & Node.DOCUMENT_POSITION_FOLLOWING) };
      });
      assert(below.reply, 'the finishing reply is not shown');
      assert(below.below, 'the waiting messages are not below the finishing reply');
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'interrupt'), 'sending while it finished interrupted the reply');
      await newChatGets(ctx, [first, second]);
    },
  },
  {
    name: 'waiting-message-rc',
    prompt: 'E2E /rc while a message waits for the ended chat',
    async run(ctx) {
      const first = 'Message for the new chat.';
      await endMidReply(ctx);
      await sendWhileFinishing(ctx, first);
      // `/rc` now: Remote Control needs the new chat, which has not started. The command stays in the box, and the
      // chat says why, below the waiting message.
      await send(await transcript(ctx), '/rc');
      const notice = async () => (await transcript(ctx)).$eval('#chat-live', (el) => el.querySelector('.tab-notice')?.textContent || '');
      await waitFor('the chat to say Remote Control needs a running chat', async () => /Remote Control needs a running chat here/.test(await notice()), 5_000);
      assert((await composerText(ctx)) === '/rc', `the box holds "${await composerText(ctx)}", not /rc`);
      const order = await (await transcript(ctx)).evaluate(() => {
        const waiting = document.querySelector('#chat-live .chat-pending.waiting');
        const note = document.querySelector('#chat-live .tab-notice');
        return !!(waiting && note && waiting.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING);
      });
      assert(order, 'the notice is not below the waiting message');
      const shown = await waitingShown(ctx);
      assert(shown.length === 1 && shown[0].includes(first), `the waiting message shows as ${JSON.stringify(shown)}`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'remote-control'), 'Remote Control was asked for on the ended chat');
      // The wait ends as before: the message starts the new chat, and the notice goes with the wait.
      await releaseReply(ctx);
      await newChatGets(ctx, [first]);
      await waitFor('the notice to go', async () => !(await notice()), 10_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && /^\/rc/.test(e.text)), '/rc went to Claude as a turn');
    },
  },
  {
    name: 'rc-while-finishing',
    prompt: 'E2E /rc while the ended chat finishes',
    async run(ctx) {
      const typed = 'Typed after /rc, kept.';
      const infoText = async () => (await transcript(ctx)).$eval('#chat-remote-info', (el) => (el.hidden ? '' : el.textContent || ''));
      await endMidReply(ctx);
      // `/rc` with nothing waiting: taken at once, so the box empties and the chat shows Remote Control turning on
      // while the ended chat still finishes its reply.
      await send(await transcript(ctx), '/rc');
      await waitFor('the box to empty while the ended chat finishes (/rc taken at once)', async () => (await composerText(ctx)) === '', 5_000);
      assert(/Chat ended: Claude is finishing/.test(await chatState(ctx)), 'the box emptied only once the ended chat had stopped: /rc was not taken at once');
      await waitFor('the chat to show Remote Control turning on', async () => /Turning on Remote Control/.test(await infoText()), 5_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'remote-control'), 'Remote Control was asked for on the ended chat');
      // Typed meanwhile: it stays in the box through the start.
      await (await transcript(ctx)).fill('#composer-input', typed);
      // The reply ends, the process exits, and a new chat starts with no message and takes Remote Control.
      await releaseReply(ctx);
      const exit = await waitEvent(ctx.s, ctx.id, 'exit', undefined, 30_000);
      const rc = await waitEvent(ctx.s, ctx.id, 'remote-control', (e) => e.enabled === true, 15_000);
      assert(rc.i > exit.i, 'Remote Control was asked for before the ended chat had exited');
      await waitFor('the link', async () => (await infoText()).includes(`https://example.invalid/e2e/remote/${ctx.id}`), 5_000);
      assert((await composerText(ctx)) === typed, `the box holds "${await composerText(ctx)}", not what was typed after /rc`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && e.i > exit.i), 'the new chat was sent a turn');
    },
  },
  {
    name: 'rc-while-finishing-resume-wait',
    prompt: 'E2E /rc while the ended chat finishes, then Resume and wait',
    async run(ctx) {
      const infoText = async () => (await transcript(ctx)).$eval('#chat-remote-info', (el) => (el.hidden ? '' : el.textContent || ''));
      await endMidReply(ctx);
      await send(await transcript(ctx), '/rc');
      await waitFor('the chat to show Remote Control turning on', async () => /Turning on Remote Control/.test(await infoText()), 5_000);
      await waitFor('the box to empty', async () => (await composerText(ctx)) === '', 5_000);
      // Resume from the top bar, waiting for the reply: the session goes to a terminal, so the pending start is
      // dropped and `/rc` comes back to the box. A chat started here once the old process exits would be a second
      // writer next to the terminal.
      await click(ctx, '[data-cmd="resume"]');
      const box = await modal(ctx, 'Claude is still replying');
      await box.locator('.monaco-button', { hasText: 'Wait for the Reply' }).click();
      await waitFor('/rc to come back to the box', async () => (await composerText(ctx)) === '/rc', 5_000);
      await waitFor('Remote Control to stop showing as turning on', async () => !/Turning on Remote Control/.test(await infoText()), 5_000);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      const exit = await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      const opened = await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      assert(exit.i < opened.i, 'the session opened in the terminal before the chat process had exited');
      // Give a wrongly started chat time to show up before looking.
      await new Promise((r) => setTimeout(r, 3_000));
      const ev = events(ctx.s, ctx.id);
      assert(ev.filter((e) => e.event === 'start').length === 1, 'a new chat started next to the terminal');
      assert(!ev.some((e) => e.event === 'remote-control'), 'Remote Control was asked for');
      assert((await composerText(ctx)) === '/rc', `the box holds "${await composerText(ctx)}", not /rc`);
    },
  },
  {
    name: 'rc-then-message-while-finishing',
    prompt: 'E2E /rc, then a message, while the ended chat finishes',
    async run(ctx) {
      const first = 'Message after /rc.';
      const infoText = async () => (await transcript(ctx)).$eval('#chat-remote-info', (el) => (el.hidden ? '' : el.textContent || ''));
      const notice = async () => (await transcript(ctx)).$eval('#chat-live', (el) => el.querySelector('.tab-notice')?.textContent || '');
      await endMidReply(ctx);
      await send(await transcript(ctx), '/rc');
      await waitFor('the chat to show Remote Control turning on', async () => /Turning on Remote Control/.test(await infoText()), 5_000);
      await waitFor('the box to empty', async () => (await composerText(ctx)) === '', 5_000);
      // A message now waits as well; the chat it starts takes Remote Control, so nothing is refused or comes back.
      await sendWhileFinishing(ctx, first);
      assert(/Turning on Remote Control/.test(await infoText()), 'Remote Control stopped showing as turning on when the message was sent');
      // `/rc` again (SA-98): the first request carries on, so it is taken and ignored, with no notice to turn it on later.
      await send(await transcript(ctx), '/rc');
      await waitFor('the box to empty after the second /rc', async () => (await composerText(ctx)) === '', 5_000);
      assert(!(await notice()), `the second /rc showed a notice: "${await notice()}"`);
      assert(/Turning on Remote Control/.test(await infoText()), 'Remote Control stopped showing as turning on after the second /rc');
      await releaseReply(ctx);
      await newChatGets(ctx, [first]);
      const exit = events(ctx.s, ctx.id).find((e) => e.event === 'exit');
      const rc = await waitEvent(ctx.s, ctx.id, 'remote-control', (e) => e.enabled === true, 15_000);
      assert(rc.i > exit.i, 'Remote Control was asked for before the ended chat had exited');
      await waitFor('the link', async () => (await infoText()).includes(`https://example.invalid/e2e/remote/${ctx.id}`), 10_000);
      assert(!(await notice()), `the chat shows a notice: "${await notice()}"`);
      assert((await composerText(ctx)) === '', `the box holds "${await composerText(ctx)}"`);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'remote-control').length === 1, 'Remote Control was asked for more than once');
    },
  },
  {
    name: 'rc-terminal-show-terminal',
    prompt: 'E2E /rc while a terminal has the session, then Show Terminal',
    async run(ctx) {
      const notice = async () => (await transcript(ctx)).$eval('#chat-live', (el) => el.querySelector('.tab-notice')?.textContent || '');
      const button = '#chat-live .tab-notice button[data-notice="showTerminal"]';
      const inTerminal = () => ctx.page.evaluate(() => !!document.activeElement?.closest('.terminal-wrapper, .xterm'));
      await sidebarMenu(ctx, 'Resume Session');
      await waitEvent(ctx.s, ctx.id, 'terminal-resume', undefined, 20_000);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // `/rc` with the terminal holding the session: refused, and the notice offers Show Terminal (SA-99).
      await send(frame, '/rc');
      await waitFor('the notice that the session is open in a terminal', async () => /this session is open in a terminal/.test(await notice()), 5_000);
      assert(await frame.$eval(button, (b) => b.textContent.trim() === 'Show Terminal'), 'the notice has no Show Terminal button');
      await frame.click('#composer-input');
      await waitFor('the keyboard to be in the transcript', async () => !(await inTerminal()), 5_000);
      await frame.click(button);
      await waitFor('the terminal to have the keyboard', inTerminal, 5_000);
      assert(/this session is open in a terminal/.test(await notice()), 'Show Terminal took the notice away');
      // Close the terminal (its shell exits), then Show Terminal again: the notice says it has closed, with no button.
      await ctx.page.keyboard.type('exit');
      await ctx.page.keyboard.press('Enter');
      await waitFor(
        'the notice to say the terminal has closed',
        async () => {
          const f = await transcript(ctx);
          if (await f.$(button)) await f.click(button);
          return /That terminal has closed/.test(await notice());
        },
        15_000,
        500,
      );
      assert(!(await (await transcript(ctx)).$(button)), 'the closed notice still has Show Terminal');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'start'), 'a chat process started next to the terminal');
    },
  },
  {
    name: 'clear-refused',
    prompt: 'E2E /clear in Chat here',
    async run(ctx) {
      const notice = async () => (await transcript(ctx)).$eval('#chat-live', (el) => el.querySelector('.tab-notice')?.textContent || '');
      const button = '#chat-live .tab-notice button[data-notice="continueInNewSession"]';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // `/clear` with no chat running (SA-115): Claude Code would move the chat to a new session this tab does not
      // show, so it is not sent. It stays in the box, the tab says why, and no chat process starts.
      await send(frame, '/clear');
      await waitFor('the notice that /clear is not sent', async () => /\/clear isn't sent from here/.test(await notice()), 5_000);
      assert((await composerText(ctx)) === '/clear', `the box holds "${await composerText(ctx)}", not /clear`);
      assert(await (await transcript(ctx)).$eval(button, (b) => b.textContent.trim() === 'Continue in new session'), 'the notice has no Continue in new session button');
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'start'), '/clear started a chat process');
      // A message goes as usual, and takes the notice away.
      await send(await transcript(ctx), 'Hello after the refused clear, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor('the notice to go', async () => !(await notice()), 5_000);
      // `/reset`, an alias, with the chat running: refused the same way, and the running chat is not sent it.
      await send(await transcript(ctx), '/reset');
      await waitFor('the notice for /reset', async () => /\/clear isn't sent from here/.test(await notice()), 5_000);
      assert((await composerText(ctx)) === '/reset', `the box holds "${await composerText(ctx)}", not /reset`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start' && /^\/(clear|reset|new)/.test(e.text)), 'a /clear command went to Claude as a turn');
      // The notice's button is Continue in new session, which by default (continueInNewSessionTarget) starts a new
      // session in a new Chat here tab, sent a handoff of this one at once, and opens no terminal (SA-352).
      const tip = await (await transcript(ctx)).$eval(button, (b) => b.getAttribute('data-tip') ?? b.getAttribute('title'));
      assert(tip === 'Continue in a new Chat here tab, with a handoff of where this one left off', `the button's tooltip reads "${tip}"`);
      const since = events(ctx.s).at(-1).i + 1;
      await (await transcript(ctx)).click(button);
      const turn = await waitFor(
        'the new Chat here session to be sent the handoff',
        () => events(ctx.s).find((e) => e.i >= since && e.event === 'turn-start' && String(e.text).startsWith("I'm continuing work")),
        30_000,
      );
      assert(turn.session !== ctx.id && String(turn.text).includes(`"${ctx.title}"`), `the handoff did not go to a new session about this one: ${turn.session}`);
      const start = events(ctx.s).find((e) => e.i >= since && e.event === 'start' && e.session === turn.session);
      assert(start && !start.args.includes('--resume'), `the handoff went to a resumed session: ${JSON.stringify(start?.args)}`);
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'terminal-resume'), 'a terminal opened as well');
    },
  },
  {
    name: 'slash-menu-keyboard',
    prompt: 'E2E the / menu with the keyboard',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // A turn first, so its init has listed the stand-in's commands (whatever an earlier scenario left stored).
      await send(frame, 'Hello before the slash menu, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      const since = eventMark(ctx);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      // `/` in the empty box opens the list: Chat here's own commands first, then the stand-in's, marked.
      await ctx.page.keyboard.type('/');
      await waitFor('the / menu to open', () => slashOpen(ctx), 5_000);
      const all = await slashRows(ctx);
      assert(all[0].name === '/rc' && all.some((r) => r.name === '/clear' && r.kind === 'Chat here'), `Chat here's own commands are not first: ${JSON.stringify(all.slice(0, 3))}`);
      assert(all.filter((r) => r.name === '/clear').length === 1, 'clear is listed twice');
      assert(all.some((r) => r.name === '/e2e-skill' && r.kind === 'skill'), `the stand-in's skill is missing or not marked: ${JSON.stringify(all)}`);
      assert(all.some((r) => r.name === '/e2e-command' && r.kind === 'command'), 'the stand-in command is missing');
      assert(all.some((r) => r.name === '/color' && r.kind === 'terminal'), 'the terminal command is not marked');
      assert(await f.$eval('#composer-input', (el) => document.activeElement === el && el.getAttribute('aria-expanded') === 'true'), 'the box lost the keyboard, or does not say the list is open');
      // Typing filters, by the start of the name.
      await ctx.page.keyboard.type('e2e');
      await waitFor('the list to filter', async () => JSON.stringify((await slashRows(ctx)).map((r) => r.name)) === JSON.stringify(['/e2e-skill-notes', '/e2e-skill', '/e2e-command']), 5_000);
      assert((await slashActive(ctx)) === '/e2e-skill-notes', 'the first row is not the active one');
      // A name typed out in full goes first, ahead of a longer name listed before it.
      await ctx.page.keyboard.type('-skill');
      await waitFor('the full name to lead', async () => JSON.stringify((await slashRows(ctx)).map((r) => r.name)) === JSON.stringify(['/e2e-skill', '/e2e-skill-notes']), 3_000);
      assert((await slashActive(ctx)) === '/e2e-skill', 'the name typed in full is not the active row');
      for (let i = 0; i < '-skill'.length; i++) await ctx.page.keyboard.press('Backspace');
      await waitFor('the list to widen again', async () => (await slashRows(ctx)).length === 3, 3_000);
      // The arrows move (and wrap); Enter puts the command in the box, with nothing sent.
      await ctx.page.keyboard.press('ArrowDown');
      await ctx.page.keyboard.press('ArrowDown');
      await waitFor('ArrowDown to move', async () => (await slashActive(ctx)) === '/e2e-command', 3_000);
      await ctx.page.keyboard.press('ArrowDown');
      await waitFor('ArrowDown to wrap', async () => (await slashActive(ctx)) === '/e2e-skill-notes', 3_000);
      await ctx.page.keyboard.press('ArrowUp');
      await waitFor('ArrowUp to move', async () => (await slashActive(ctx)) === '/e2e-command', 3_000);
      assert(await f.$eval('#composer-input', (el) => el.getAttribute('aria-activedescendant') === document.querySelector('#slash-menu .slash-item.active')?.id), 'aria-activedescendant does not name the active row');
      await ctx.page.keyboard.press('Enter');
      await waitFor('the menu to close on Enter', async () => !(await slashOpen(ctx)), 3_000);
      assert((await composerText(ctx)) === '/e2e-command ', `the box holds "${await composerText(ctx)}", not "/e2e-command "`);
      // Escape closes it, and it stays closed while the same `/word` is typed on.
      await f.fill('#composer-input', '');
      await ctx.page.keyboard.type('/co');
      await waitFor('the menu to open for /co', () => slashOpen(ctx), 3_000);
      await ctx.page.keyboard.press('Escape');
      await waitFor('Escape to close the menu', async () => !(await slashOpen(ctx)), 3_000);
      assert((await composerText(ctx)) === '/co', 'Escape changed the box');
      await ctx.page.keyboard.type('m');
      await new Promise((r) => setTimeout(r, 300));
      assert(!(await slashOpen(ctx)), 'the menu opened again after Escape');
      // A new `/` opens it again; Tab picks too.
      await f.fill('#composer-input', '');
      await ctx.page.keyboard.type('/cont');
      await waitFor('the menu to open for /cont', async () => (await slashActive(ctx)) === '/context', 3_000);
      await ctx.page.keyboard.press('Tab');
      await waitFor('Tab to pick', async () => (await composerText(ctx)) === '/context ', 3_000);
      assert(!(await slashOpen(ctx)), 'the menu stayed open after Tab');
      assert(!events(ctx.s, ctx.id).some((e) => e.i >= since && e.event === 'turn-start'), 'picking from the menu sent something');
      await f.fill('#composer-input', '');
    },
  },
  {
    name: 'slash-menu-click',
    prompt: 'E2E the / menu with the mouse',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Hello before clicking in the slash menu, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      const since = eventMark(ctx);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      await ctx.page.keyboard.type('/comp');
      await waitFor('the menu to show /compact', async () => (await slashRows(ctx)).some((r) => r.name === '/compact'), 5_000);
      await f.click('#slash-menu .slash-item:has(.slash-name:text-is("/compact"))');
      await waitFor('the click to pick /compact', async () => (await composerText(ctx)) === '/compact ', 3_000);
      assert(!(await slashOpen(ctx)), 'the menu stayed open after the click');
      assert(await f.$eval('#composer-input', (el) => document.activeElement === el), 'the box lost the keyboard to the click');
      // A command typed out in full goes with one Enter, as before there was a menu, even with the longer
      // `e2e-skill-notes` listed ahead of it.
      await f.fill('#composer-input', '/e2e-skill');
      await waitFor('the menu to open for /e2e-skill', () => slashOpen(ctx), 3_000);
      await f.press('#composer-input', 'Enter');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= since && e.text === '/e2e-skill', 15_000);
      // Once it has gone the box is empty, and the menu is closed with it, not left open over the conversation (SA-409).
      await waitFor('the box to empty once /e2e-skill is sent', async () => (await composerText(ctx)) === '', 10_000);
      await waitFor('the menu to close once /e2e-skill is sent', async () => !(await slashOpen(ctx)), 3_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= since && e.how === 'completed', 20_000);
      assert(!(await slashOpen(ctx)), 'the menu opened again after /e2e-skill was sent');
      // The same with the menu closed first (Escape): Enter sends, and the menu does not come back once the box is empty.
      const later = eventMark(ctx);
      await f.fill('#composer-input', '/e2e-command');
      await waitFor('the menu to open for /e2e-command', () => slashOpen(ctx), 3_000);
      await f.press('#composer-input', 'Escape');
      await waitFor('Escape to close the menu', async () => !(await slashOpen(ctx)), 3_000);
      await f.press('#composer-input', 'Enter');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= later && e.text === '/e2e-command', 15_000);
      await waitFor('the box to empty once /e2e-command is sent', async () => (await composerText(ctx)) === '', 10_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= later && e.how === 'completed', 20_000);
      assert(!(await slashOpen(ctx)), 'the menu opened after /e2e-command was sent');
    },
  },
  {
    name: 'slash-menu-mid-message',
    prompt: 'E2E the / menu in the middle of a message',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Hello before a skill mid-message, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      const since = eventMark(ctx);
      const f = await transcript(ctx);
      const names = async () => JSON.stringify((await slashRows(ctx)).map((r) => r.name));
      const cursor = () => f.$eval('#composer-input', (el) => el.selectionStart);
      await f.click('#composer-input');
      // A `/` after a word offers the skills and the folder's own command (SA-188, SA-194): Claude loads those itself,
      // and runs a built-in command only at the start of a message.
      await ctx.page.keyboard.type('Please use /');
      await waitFor('the / menu to open mid-message', () => slashOpen(ctx), 5_000);
      // The command joins once the initialize reply's details have come, which say it is not built in.
      await waitFor('the mid-message rows', async () => (await names()) === JSON.stringify(['/e2e-skill-notes', '/e2e-skill', '/e2e-command']), 5_000);
      const rows = await slashRows(ctx);
      assert(JSON.stringify(rows.map((r) => r.kind)) === JSON.stringify(['skill', 'skill', 'command']), `the mid-message rows: ${JSON.stringify(rows)}`);
      // Typing filters; Enter puts the name in place of the word, the text before it kept, nothing sent.
      await ctx.page.keyboard.type('e2e-sk');
      await waitFor('the list to filter', async () => (await names()) === JSON.stringify(['/e2e-skill-notes', '/e2e-skill']), 3_000);
      await ctx.page.keyboard.press('ArrowDown');
      await waitFor('ArrowDown to move', async () => (await slashActive(ctx)) === '/e2e-skill', 3_000);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick mid-message', async () => (await composerText(ctx)) === 'Please use /e2e-skill ', 3_000);
      assert(!(await slashOpen(ctx)), 'the menu stayed open after Enter');
      assert((await cursor()) === 'Please use /e2e-skill '.length, `the cursor is at ${await cursor()}`);
      // The built-in commands (/compact, /context, /color) do not show mid-message; the folder's own command does, and
      // Enter picks it.
      await ctx.page.keyboard.type('then /co');
      await waitFor('only the own command for /co', async () => (await names()) === JSON.stringify(['/e2e-command']), 3_000);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick the command mid-message', async () => (await composerText(ctx)) === 'Please use /e2e-skill then /e2e-command ', 3_000);
      // A built-in command alone matches nothing mid-message, so no menu.
      await ctx.page.keyboard.type('and /compa');
      await new Promise((r) => setTimeout(r, 300));
      assert(!(await slashOpen(ctx)), 'the menu opened for a built-in command mid-message');
      // At the end of a line with more lines below: the space goes in before the line break, and the cursor stays on
      // the name's line, so what is typed next follows the name rather than starting the next line.
      await f.fill('#composer-input', 'Use \nnext line');
      await f.$eval('#composer-input', (el) => el.setSelectionRange(4, 4));
      await ctx.page.keyboard.type('/e2e-skill-no');
      await waitFor('the menu to open before a line break', async () => (await slashActive(ctx)) === '/e2e-skill-notes', 3_000);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick before a line break', async () => (await composerText(ctx)) === 'Use /e2e-skill-notes \nnext line', 3_000);
      assert((await cursor()) === 'Use /e2e-skill-notes '.length, `the cursor is at ${await cursor()}`);
      await ctx.page.keyboard.type('now');
      await waitFor('the next word to follow the name', async () => (await composerText(ctx)) === 'Use /e2e-skill-notes now\nnext line', 3_000);
      // In front of text already typed (on a later line): Tab picks, and the rest of the message stays after it.
      await f.fill('#composer-input', 'First line.\n on this file');
      await f.$eval('#composer-input', (el) => el.setSelectionRange(12, 12));
      await ctx.page.keyboard.type('/e2e-skill');
      await waitFor('the menu to open before the rest', async () => (await slashActive(ctx)) === '/e2e-skill', 3_000);
      await ctx.page.keyboard.press('Tab');
      await waitFor('Tab to pick', async () => (await composerText(ctx)) === 'First line.\n/e2e-skill on this file', 3_000);
      assert((await cursor()) === 'First line.\n/e2e-skill '.length, `the cursor is at ${await cursor()}`);
      assert(!(await slashOpen(ctx)), 'the menu stayed open after Tab');
      // Escape closes it, and it stays closed while that word is typed on.
      await f.$eval('#composer-input', (el) => el.setSelectionRange(el.value.length, el.value.length));
      await ctx.page.keyboard.type(' and /e2');
      await waitFor('the menu to open at the end', () => slashOpen(ctx), 3_000);
      await ctx.page.keyboard.press('Escape');
      await waitFor('Escape to close the menu', async () => !(await slashOpen(ctx)), 3_000);
      await ctx.page.keyboard.type('e');
      await new Promise((r) => setTimeout(r, 300));
      assert(!(await slashOpen(ctx)), 'the menu opened again after Escape');
      assert(!events(ctx.s, ctx.id).some((e) => e.i >= since && e.event === 'turn-start'), 'picking from the menu sent something');
      // With the menu closed, Enter sends the message as it is.
      await ctx.page.keyboard.press('Enter');
      const text = 'First line.\n/e2e-skill on this file and /e2e';
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= since && e.text === text, 15_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= since && e.how === 'completed', 20_000);
    },
  },
  {
    name: 'slash-menu-not-in-path',
    prompt: 'E2E no / menu inside a path or link',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Hello before typing paths, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      // A `/` inside a word, a path or a link opens nothing, even where the text after it would match a skill.
      for (const typed of ['see src/e2e', ' and http://e2e', ' or ./e2e', ' x//e2e']) {
        await ctx.page.keyboard.type(typed);
        await new Promise((r) => setTimeout(r, 300));
        assert(!(await slashOpen(ctx)), `the menu opened for "${await composerText(ctx)}"`);
      }
      // A path typed at the start of the box closes the menu at its second `/`.
      await f.fill('#composer-input', '');
      await ctx.page.keyboard.type('/e2e');
      await waitFor('the menu to open for /e2e', () => slashOpen(ctx), 3_000);
      await ctx.page.keyboard.type('/notes');
      await waitFor('the second / to close the menu', async () => !(await slashOpen(ctx)), 3_000);
      await f.fill('#composer-input', '');
    },
  },
  {
    name: 'slash-menu-details',
    prompt: 'E2E the / menu descriptions and aliases',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // The process answers the chat's initialize (SA-142) before the turn's init, so the list has the details.
      await send(frame, 'Hello before the slash menu details, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'initialize', () => true, 20_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      const since = eventMark(ctx);
      const f = await transcript(ctx);
      const row = (name) =>
        f.$$eval(
          '#slash-menu .slash-item',
          (els, name) => {
            const el = els.find((e) => e.querySelector('.slash-name')?.textContent === name);
            const t = (sel) => el?.querySelector(sel)?.textContent ?? null;
            return el ? { note: t('.slash-note'), hint: t('.slash-hint'), alias: t('.slash-alias'), kind: t('.slash-kind'), title: el.getAttribute('data-tip') } : null;
          },
          name,
        );
      await f.click('#composer-input');
      // Each row shows Claude Code's description and argument hint; the tooltip names the aliases.
      await ctx.page.keyboard.type('/e2e-c');
      await waitFor('the row to show its description', async () => (await row('/e2e-command'))?.note === 'Synthetic command that greets someone. (project)', 5_000);
      const cmd = await row('/e2e-command');
      assert(cmd.hint === '<name>', `the argument hint is ${JSON.stringify(cmd.hint)}`);
      assert(cmd.kind === 'command' && cmd.alias === null, `the row: ${JSON.stringify(cmd)}`);
      assert(/Also: \/greet/.test(cmd.title || ''), `the tooltip does not name the alias: ${JSON.stringify(cmd.title)}`);
      // A row with an empty hint shows none; a terminal command keeps its note in the tooltip beside the description.
      await f.fill('#composer-input', '');
      await ctx.page.keyboard.type('/co');
      await waitFor('the menu to open for /co', async () => !!(await row('/color')), 5_000);
      const color = await row('/color');
      assert(color.note === 'Set the prompt bar color for this session' && /terminal command/.test(color.title || ''), `the terminal row: ${JSON.stringify(color)}`);
      assert((await row('/context')).hint === null, 'an empty argument hint is shown');
      // Typing an alias finds its command, and says which alias matched.
      await f.fill('#composer-input', '');
      await ctx.page.keyboard.type('/gre');
      await waitFor('the alias to find its command', async () => JSON.stringify((await slashRows(ctx)).map((r) => r.name)) === JSON.stringify(['/e2e-command']), 5_000);
      assert((await row('/e2e-command')).alias === '/greet', 'the row does not show the alias it was found by');
      // Enter or Tab on a part-typed alias puts the command's own name in the box, with nothing sent.
      await ctx.page.keyboard.press('Tab');
      await waitFor('Tab to pick', async () => (await composerText(ctx)) === '/e2e-command ', 3_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.i >= since && e.event === 'turn-start'), 'picking from the menu sent something');
      // An alias typed out in full goes with one Enter, as typed.
      await f.fill('#composer-input', '/greet');
      await waitFor('the menu to open for /greet', () => slashOpen(ctx), 3_000);
      await f.press('#composer-input', 'Enter');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= since && e.text === '/greet', 15_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= since && e.how === 'completed', 20_000);
    },
  },
  {
    name: 'slash-menu-unseen-folder',
    prompt: 'E2E the / menu in a folder with no list yet',
    log: unseenFolderLog('probe', 'E2E the / menu in a folder with no list yet'),
    async run(ctx) {
      const dir = makeUnseenFolder(ctx, 'probe');
      const from = eventMark(ctx);
      const sessionFiles = claudeLogs(ctx);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Opening the tab starts nothing: the probe waits for a `/`.
      await new Promise((r) => setTimeout(r, 1_000));
      assert(!probeEvents(ctx, from).length, `opening the tab started a probe: ${JSON.stringify(probeEvents(ctx, from))}`);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      await ctx.page.keyboard.type('/');
      // At once, the menu: Chat here's own commands (and another folder's list, if one is stored), marked as not this
      // folder's yet.
      await waitFor('the / menu to open', () => slashOpen(ctx), 5_000);
      // The probe answers within a few seconds: this folder's skills and commands, with Claude Code's descriptions,
      // and the mark goes.
      await waitFor('the folder\'s own skill in the menu', async () => (await slashRow(await transcript(ctx), '/e2e-skill'))?.note === 'Synthetic skill for the e2e run. (project)', 10_000);
      const g = await transcript(ctx);
      assert((await slashRow(g, '/e2e-skill')).kind === 'skill', `the skill row: ${JSON.stringify(await slashRow(g, '/e2e-skill'))}`);
      const cmd = await slashRow(g, '/e2e-command');
      assert(cmd?.kind === 'command' && cmd.note === 'Synthetic command that greets someone. (project)', `the command row: ${JSON.stringify(cmd)}`);
      assert((await slashRows(ctx))[0].name === '/rc', "Chat here's own commands are not first");
      assert(!(await slashFoot(g)), `the menu still says it is not confirmed: ${await slashFoot(g)}`);
      // One process, in the session's folder, with no session and no turn: it wrote no log and has exited.
      const started = probeEvents(ctx, from).filter((e) => e.event === 'commands-probe-start');
      assert(started.length === 1, `${started.length} probes started`);
      assert(path.resolve(started[0].cwd).toLowerCase() === path.resolve(dir).toLowerCase(), `the probe ran in ${started[0].cwd}`);
      assert(started[0].args.includes('--no-session-persistence') && !started[0].args.includes('--resume'), `the probe's args: ${started[0].args.join(' ')}`);
      await waitFor('the probe to exit', () => probeEvents(ctx, from).some((e) => e.event === 'commands-probe-exit'), 10_000);
      assert(!probeEvents(ctx, from).some((e) => e.event === 'commands-probe-unexpected'), 'the probe was sent something other than initialize and get_settings');
      assert(JSON.stringify(claudeLogs(ctx)) === JSON.stringify(sessionFiles), `the probe wrote a session log: ${JSON.stringify(claudeLogs(ctx).filter((l) => !sessionFiles.includes(l)))}`);
      assert(!events(ctx.s).some((e) => e.i >= from && e.event === 'start'), 'a chat process started');
      // The folder has its list now: a `/` again starts nothing.
      await g.fill('#composer-input', '');
      await ctx.page.keyboard.type('/');
      await waitFor('the / menu to open again', () => slashOpen(ctx), 5_000);
      await new Promise((r) => setTimeout(r, 1_000));
      assert(probeEvents(ctx, from).filter((e) => e.event === 'commands-probe-start').length === 1, 'a second probe started');
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    name: 'slash-menu-probe-fails',
    prompt: 'E2E the / menu when the probe fails',
    log: unseenFolderLog('probe-fails', 'E2E the / menu when the probe fails'),
    async run(ctx) {
      makeUnseenFolder(ctx, 'probe-fails');
      writeFileSync(probeFailFile(ctx), '');
      try {
        const from = eventMark(ctx);
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        const f = await transcript(ctx);
        await f.click('#composer-input');
        await ctx.page.keyboard.type('/');
        await waitFor('the / menu to open', () => slashOpen(ctx), 5_000);
        assert((await slashFoot(f)) === 'Not yet confirmed for this folder', `the menu's mark: ${JSON.stringify(await slashFoot(f))}`);
        await waitFor('the probe to fail', () => probeEvents(ctx, from).some((e) => e.event === 'commands-probe-exit' && e.code === 1), 10_000);
        await new Promise((r) => setTimeout(r, 1_000));
        // The menu stays as it was, still marked, with no project skill of another folder in it; the chat shows no error.
        const g = await transcript(ctx);
        assert(await slashOpen(ctx), 'the menu closed');
        assert((await slashFoot(g)) === 'Not yet confirmed for this folder', 'the mark went');
        assert((await slashRows(ctx))[0].name === '/rc', "Chat here's own commands are gone");
        assert(!(await slashRow(g, '/e2e-skill')), "another folder's project skill is listed");
        const live = await liveText(ctx);
        assert(!/stand-in cannot start|Claude Code exited|could not/i.test(live), `the chat shows an error: ${live}`);
        assert(!events(ctx.s).some((e) => e.i >= from && e.event === 'start'), 'a chat process started');
        // A `/` again does not try again at once.
        await g.fill('#composer-input', '');
        await ctx.page.keyboard.type('/');
        await waitFor('the / menu to open again', () => slashOpen(ctx), 5_000);
        await new Promise((r) => setTimeout(r, 1_000));
        assert(probeEvents(ctx, from).filter((e) => e.event === 'commands-probe-start').length === 1, 'the failed probe was tried again at once');
        await (await transcript(ctx)).fill('#composer-input', '');
      } finally {
        rmSync(probeFailFile(ctx), { force: true });
      }
    },
  },
  {
    name: 'slash-menu-new-session',
    prompt: 'E2E the / menu in a new session tab',
    async run(ctx) {
      // The user's own skill folder, as Claude Code keeps it under CLAUDE_CONFIG_DIR, and a plugin of theirs: they tell
      // the skills from the commands when a probe gives the list. A skill claude.ai syncs for them sits beside it in
      // `skills/synced/<account>/` (SA-319), with Claude Code's own dot folder next to it.
      const userSkills = path.join(ctx.s.claudeConfig, 'skills');
      mkdirSync(path.join(userSkills, 'e2e-skill'), { recursive: true });
      mkdirSync(path.join(userSkills, 'synced', 'e2e-account', 'e2e-synced-skill'), { recursive: true });
      mkdirSync(path.join(userSkills, 'synced', 'e2e-account', '.staging'), { recursive: true });
      const plugins = installE2ePlugin(ctx);
      try {
        await newSessionSlashMenu(ctx);
      } finally {
        rmSync(userSkills, { recursive: true, force: true });
        rmSync(plugins, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'slash-menu-skill-added',
    prompt: 'E2E the / menu after a skill is added',
    log: unseenFolderLog('skill-added', 'E2E the / menu after a skill is added'),
    async run(ctx) {
      const dir = makeUnseenFolder(ctx, 'skill-added');
      const late = path.join(dir, '.claude', 'skills', 'e2e-skill-late');
      // The folder names an MCP server, so a chat lists its prompt; the probe, which starts no MCP server, does not.
      const prompt = '/mcp__e2e-docs__summarize';
      writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'e2e-docs': { command: 'e2e-none' } } }));
      // A turn first, so its init stores the folder's list, with the MCP prompt and before the new skill is there.
      let frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Hello before the skill is added, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      // The tab closes, which ends its chat, and the skill is added to the folder.
      await resetWorkbench(ctx.page);
      await waitEvent(ctx.s, ctx.id, 'exit', () => true, 10_000);
      mkdirSync(late, { recursive: true });
      writeFileSync(path.join(late, 'SKILL.md'), '---\nname: e2e-skill-late\ndescription: Synthetic skill added after the list was stored.\n---\nSay hello.\n');
      // A new chat in the folder: the stored list shows at once, unmarked, and a `/` checks it in the background.
      const from = eventMark(ctx);
      frame = await openTranscript(ctx);
      await chatHere(frame);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      await ctx.page.keyboard.type('/e2e');
      await waitFor('the / menu to open', () => slashOpen(ctx), 5_000);
      assert(await slashRow(f, '/e2e-skill'), 'the stored list is not shown');
      // With its description, from the `commands_changed` event the first chat's process sent (SA-399).
      const mcpNote = 'Synthetic prompt of the e2e-docs MCP server';
      const stored = await slashRow(f, prompt);
      assert(stored && stored.note === mcpNote, `the stored MCP prompt: ${JSON.stringify(stored)}`);
      assert(!(await slashFoot(f)), `the stored list is marked: ${await slashFoot(f)}`);
      // The probe's reply has the new skill: the open menu shows it in place, as a skill with its description.
      await waitFor('the added skill in the open menu', async () => (await slashRow(await transcript(ctx), '/e2e-skill-late'))?.note === 'Synthetic skill added after the list was stored. (project)', 10_000);
      const g = await transcript(ctx);
      assert(await slashOpen(ctx), 'the menu closed');
      assert((await slashRow(g, '/e2e-skill-late')).kind === 'skill', `the new row: ${JSON.stringify(await slashRow(g, '/e2e-skill-late'))}`);
      // The probe's reply has no MCP prompt, and the stored one stays, as a command, with the description the chat's
      // `commands_changed` gave it (SA-326, SA-399): the probe starts no MCP server, so it has none to give.
      const kept = await slashRow(g, prompt);
      assert(kept && kept.note === mcpNote && kept.kind !== 'skill', `the MCP prompt after the probe: ${JSON.stringify(kept)}`);
      assert((await composerText(ctx)) === '/e2e', `the box changed: ${JSON.stringify(await composerText(ctx))}`);
      // One probe, in the folder, and no chat started; no message was sent.
      const started = probeEvents(ctx, from).filter((e) => e.event === 'commands-probe-start');
      assert(started.length === 1, `${started.length} probes started`);
      assert(path.resolve(started[0].cwd).toLowerCase() === path.resolve(dir).toLowerCase(), `the probe ran in ${started[0].cwd}`);
      await waitFor('the probe to exit', () => probeEvents(ctx, from).some((e) => e.event === 'commands-probe-exit'), 10_000);
      assert(!events(ctx.s).some((e) => e.i >= from && e.event === 'start'), 'a chat process started');
      // The folder was checked in this window: a `/` again starts nothing.
      await g.fill('#composer-input', '');
      await ctx.page.keyboard.type('/');
      await waitFor('the / menu to open again', () => slashOpen(ctx), 5_000);
      await new Promise((r) => setTimeout(r, 1_000));
      assert(probeEvents(ctx, from).filter((e) => e.event === 'commands-probe-start').length === 1, 'a second probe started');
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    // SA-403: Claude Code keeps an MCP prompt's name as it is, `/` included (`mcp__<server>__lookup/page`); the menu
    // lists it, typing past its `/` keeps the menu open, and picking puts the whole name in.
    name: 'slash-menu-mcp-prompt-with-slash',
    prompt: 'E2E an MCP prompt with a slash in its name',
    log: unseenFolderLog('mcp-slash', 'E2E an MCP prompt with a slash in its name'),
    async run(ctx) {
      const dir = makeUnseenFolder(ctx, 'mcp-slash');
      writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { 'e2e-docs': { command: 'e2e-none', e2ePrompts: ['summarize', 'lookup/page'] } } }));
      const name = '/mcp__e2e-docs__lookup/page';
      const note = 'Synthetic prompt lookup/page of the e2e-docs MCP server';
      // A turn first: its init lists the folder's MCP prompts, and its commands_changed their descriptions.
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Hello before the / menu, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      await ctx.page.keyboard.type('/mcp__e2e-docs__look');
      await waitFor('the MCP prompt with a / in the open menu', async () => (await slashRow(await transcript(ctx), name))?.note === note, 10_000);
      assert((await slashRow(await transcript(ctx), '/mcp__e2e-docs__summarize')) === null, 'a prompt that does not match is shown');
      // Typed on past its `/`, the menu stays open and still shows it.
      await ctx.page.keyboard.type('up/pa');
      await waitFor('the row after the / is typed', async () => (await slashOpen(ctx)) && (await slashRow(await transcript(ctx), name))?.note === note, 5_000);
      // Tab puts the whole name in, as Claude Code lists it, and sends nothing.
      const since = eventMark(ctx);
      await ctx.page.keyboard.press('Tab');
      await waitFor('Tab to pick', async () => (await composerText(ctx)) === `${name} `, 3_000);
      assert(!(await slashOpen(ctx)), 'the menu stayed open after Tab');
      assert(!events(ctx.s, ctx.id).some((e) => e.i >= since && e.event === 'turn-start'), 'picking sent something');
      // Sent, the message starts with the name as typed.
      await ctx.page.keyboard.press('Enter');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= since && e.text.trim() === name, 10_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= since && e.how === 'completed', 20_000);
    },
  },
  {
    // SA-345: the last editor's file and selected lines go with a Chat here message, shown first as a chip in the box.
    name: 'chat-editor-context',
    prompt: 'E2E the editor context chip',
    async run(ctx) {
      const name = 'editor-context-demo.js';
      const file = path.join(ctx.s.work, name);
      writeFileSync(file, 'const first = 1;\nconst second = 2;\nconst third = 3;\nconst fourth = 4;\n');
      // Off in the sandbox (so no other scenario's message carries a block), on for this one, and off again after.
      await setSetting(ctx, 'claudeSessions.chatEditorContext', true);
      try {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        const since = eventMark(ctx);
        // Open the file with Quick Open, put the cursor on line 2 and take two lines with Shift+Down: the selection ends
        // at the start of line 4, so it covers lines 2 and 3.
        await openCommandPalette(ctx.page);
        await ctx.page.keyboard.press('Backspace');
        await ctx.page.keyboard.type(name);
        await ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: name }).first().waitFor({ state: 'visible', timeout: 10_000 });
        await ctx.page.keyboard.press('Enter');
        const editorTab = ctx.page.locator('.tabs-container .tab', { hasText: name }).first();
        await editorTab.waitFor({ state: 'visible', timeout: 10_000 });
        // A click on line 2 gives the editor the keyboard, whatever had it; Home goes to the line's start.
        await ctx.page.locator('.quick-input-widget .quick-input-box input').first().waitFor({ state: 'hidden', timeout: 10_000 });
        await ctx.page.locator('.monaco-editor .view-line', { hasText: 'const second = 2;' }).first().click();
        await waitFor('the cursor to be on line 2', async () => /Ln 2, Col \d+/.test((await ctx.page.locator('.statusbar').first().innerText()) || ''), 10_000);
        await ctx.page.keyboard.press('Home');
        await ctx.page.keyboard.press('Shift+ArrowDown');
        await ctx.page.keyboard.press('Shift+ArrowDown');
        // The status bar shows the selection ("(… selected)") once the editor has it.
        await waitFor('the two lines to be selected', async () => /\(\d+ selected\)/.test((await ctx.page.locator('.statusbar').first().innerText()) || ''), 10_000);
        // Back to the transcript tab: it is a webview, so no text editor is active there, and the chip keeps the last one.
        await tab(ctx).click();
        const chip = async () =>
          (await transcript(ctx)).$eval('#composer-context', (el) => (el.hidden ? '' : el.querySelector('.composer-context-label')?.textContent || ''));
        await waitFor('the chip to name the file and lines', async () => (await chip()) === `${name}:2-3`, 10_000);

        // Sent: the typed text, then Claude Code's own selection block with the lines' text.
        await send(await transcript(ctx), 'Explain these lines');
        const block = `<ide_selection>The user selected the lines 2 to 3 from ${name}:\nconst second = 2;\nconst third = 3;\n\n\nThis may or may not be related to the current task.</ide_selection>`;
        const started = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= since && e.text.startsWith('Explain these lines'), 15_000);
        assert(started.text === `Explain these lines${block}`, `the turn's text: ${JSON.stringify(started.text)}`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= since && e.how === 'completed', 30_000);
        // The bubble shows the text and a chip, not the block, once the log has it too.
        await waitFor('the logged bubble to show the chip', async () =>
          (await transcript(ctx)).evaluate(
            (label) => [...document.querySelectorAll('.msg.user:not(.chat-pending) .prompt-context-chip')].some((el) => el.textContent === label),
            `${name}:2-3`,
          ), 20_000);
        const shown = await (await transcript(ctx)).evaluate(() => document.querySelector('#transcript, main, body').innerText);
        assert(!/ide_selection|may or may not be related/.test(shown), 'the block shows as text');
        assert((await chip()) === `${name}:2-3`, 'the chip did not come back for the next message');

        // × leaves it out of the next message, and it is back once that one has gone.
        await click(ctx, '#composer-context button[data-dismiss-context]');
        await waitFor('the chip to go', async () => (await chip()) === '', 5_000);
        const before = eventMark(ctx);
        await send(await transcript(ctx), 'And once more, plainly, quick reply');
        const second = await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= before, 15_000);
        assert(second.text === 'And once more, plainly, quick reply', `the second turn's text: ${JSON.stringify(second.text)}`);
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= before && e.how === 'completed', 30_000);
        await waitFor('the chip to come back after the send', async () => (await chip()) === `${name}:2-3`, 10_000);

        // Closing the file's tab (its only one) clears the chip: back on the transcript tab, nothing is left to send.
        await editorTab.click();
        await ctx.page.locator('.monaco-editor .view-line', { hasText: 'const first = 1;' }).first().click();
        await ctx.page.keyboard.press('Control+W');
        await editorTab.waitFor({ state: 'detached', timeout: 10_000 });
        await tab(ctx).click();
        await waitFor('the chip to go once the file is closed', async () => (await chip()) === '', 8_000);
      } finally {
        await setSetting(ctx, 'claudeSessions.chatEditorContext', false);
        rmSync(file, { force: true });
      }
    },
  },
  {
    name: 'mention-menu-keyboard',
    prompt: 'E2E the @ menu with the keyboard',
    async run(ctx) {
      writeMentionFiles(ctx);
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const since = eventMark(ctx);
      const f = await transcript(ctx);
      await f.click('#composer-input');
      // `@` after a space opens the folder's files and folders, the folder first (shallowest, then by name).
      await ctx.page.keyboard.type('Read @ment');
      await waitFor('the @ menu to open', () => mentionOpen(ctx), 10_000);
      const rows = await mentionRows(ctx);
      assert(JSON.stringify(rows.slice(0, 3)) === JSON.stringify(['mention docs/', 'mention-notes.md', 'mention docs/spaced name.txt']), `the rows: ${JSON.stringify(rows)}`);
      assert(await f.$eval('#composer-input', (el) => document.activeElement === el && el.getAttribute('aria-expanded') === 'true' && el.getAttribute('aria-controls') === 'mention-menu'), 'the box lost the keyboard, or does not say the list is open');
      // Typing filters on the path. A space ends an unquoted mention, so a path with one is typed after `@"`; it goes
      // in quoted, with a space after it, and nothing is sent.
      for (let i = 0; i < 'ment'.length; i++) await ctx.page.keyboard.press('Backspace');
      await ctx.page.keyboard.type('"mention docs/spa');
      await waitFor('the list to filter', async () => JSON.stringify(await mentionRows(ctx)) === JSON.stringify(['mention docs/spaced name.txt']), 5_000);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick', async () => (await composerText(ctx)) === 'Read @"mention docs/spaced name.txt" ', 3_000);
      assert(!(await mentionOpen(ctx)), 'the menu stayed open after Enter');
      // The arrows move; Tab picks.
      await ctx.page.keyboard.type('and @mention');
      await waitFor('the menu to open again', async () => (await mentionActive(ctx)) === 'mention docs/', 5_000);
      await ctx.page.keyboard.press('ArrowDown');
      await waitFor('ArrowDown to move', async () => (await mentionActive(ctx)) === 'mention-notes.md', 3_000);
      await ctx.page.keyboard.press('Tab');
      const typed = 'Read @"mention docs/spaced name.txt" and @mention-notes.md ';
      await waitFor('Tab to pick', async () => (await composerText(ctx)) === typed, 3_000);
      // Escape closes it, and it stays closed while the same mention is typed on.
      await ctx.page.keyboard.type('@men');
      await waitFor('the menu to open for @men', () => mentionOpen(ctx), 3_000);
      await ctx.page.keyboard.press('Escape');
      await waitFor('Escape to close the menu', async () => !(await mentionOpen(ctx)), 3_000);
      await ctx.page.keyboard.type('t');
      await new Promise((r) => setTimeout(r, 300));
      assert(!(await mentionOpen(ctx)), 'the menu opened again after Escape');
      // An `@` inside a word, as in an email address, opens nothing.
      await f.fill('#composer-input', typed);
      await f.press('#composer-input', 'End');
      await ctx.page.keyboard.type('mail me@mention');
      await new Promise((r) => setTimeout(r, 300));
      assert(!(await mentionOpen(ctx)), 'an @ inside a word opened the menu');
      assert(!events(ctx.s, ctx.id).some((e) => e.i >= since && e.event === 'turn-start'), 'picking from the menu sent something');
      // At the end of a line with more lines below: the space goes in before the line break, and the cursor stays on
      // the mention's line, so what is typed next follows the mention rather than starting the next line.
      await f.fill('#composer-input', 'Read \nnext line');
      await f.$eval('#composer-input', (el) => el.setSelectionRange(5, 5));
      await ctx.page.keyboard.type('@mention-no');
      await waitFor('the @ menu to open before a line break', async () => (await mentionActive(ctx)) === 'mention-notes.md', 5_000);
      await ctx.page.keyboard.press('Enter');
      await waitFor('Enter to pick before a line break', async () => (await composerText(ctx)) === 'Read @mention-notes.md \nnext line', 3_000);
      assert((await f.$eval('#composer-input', (el) => el.selectionStart)) === 'Read @mention-notes.md '.length, 'the cursor left the mention\'s line');
      await ctx.page.keyboard.type('now');
      await waitFor('the next word to follow the mention', async () => (await composerText(ctx)) === 'Read @mention-notes.md now\nnext line', 3_000);
      // A message that ends with a path typed out in full goes with one Enter (the menu is open on it), and the turn has
      // the mentions as picked.
      await f.fill('#composer-input', typed.trim());
      await waitFor('the menu to open on the last mention', async () => (await mentionActive(ctx)) === 'mention-notes.md', 5_000);
      await f.press('#composer-input', 'Enter');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.i >= since && e.text === typed.trim(), 15_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= since && e.how === 'completed', 30_000);
    },
  },
  {
    name: 'mention-menu-new-session',
    prompt: 'E2E the @ menu in a new session tab',
    async run(ctx) {
      writeMentionFiles(ctx);
      const since = eventMark(ctx);
      await sidebar(ctx);
      await ctx.page.locator(`.part.sidebar .action-label[aria-label^="${NEW_CHAT_TITLE}"]`).first().click();
      const frame = await newSessionTab(ctx);
      const draft = () => newSessionTab(ctx);
      await frame.click('#composer-input');
      // At the very start of the box, in the new session's folder; a click on a row picks it and keeps the keyboard.
      await ctx.page.keyboard.type('@notes');
      const row = '#mention-menu .slash-item[data-path="mention-notes.md"]';
      await waitFor('the @ menu to show mention-notes.md', async () => !!(await (await draft()).$(row)), 10_000);
      await (await draft()).click(row);
      await waitFor('the click to pick', async () => (await (await draft()).$eval('#composer-input', (el) => el.value)) === '@mention-notes.md ', 3_000);
      assert(await (await draft()).$eval('#composer-input', (el) => document.activeElement === el), 'the box lost the keyboard to the click');
      assert(await (await draft()).$eval('#mention-menu', (el) => el.hidden), 'the menu stayed open after the click');
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start'), 'picking from the menu started Claude Code');
      await (await draft()).fill('#composer-input', '');
    },
  },
  {
    name: 'new-session-chat-sidebar',
    prompt: 'E2E new session in a chat tab from the sidebar',
    async run(ctx) {
      const since = eventMark(ctx);
      const sessionFiles = claudeLogs(ctx);
      await sidebar(ctx);
      await ctx.page.locator(`.part.sidebar .action-label[aria-label^="${NEW_CHAT_TITLE}"]`).first().click();
      const frame = await newSessionTab(ctx);
      // Nothing to act on yet: no top-bar actions, Chat here the only target, no Remote Control; the tab says what the
      // first message does, and its title says it is new.
      assert(!(await frame.$('[data-cmd="resume"]')) && !(await frame.$('[data-cmd="copyId"]')), 'the new tab offers session actions');
      assert(await frame.$eval('#composer-more', (b) => b.hidden), 'the ⌃ menu is offered with nothing else to pick');
      assert(!(await frame.$('#chat-remote')), 'Remote Control is offered before the session exists');
      assert(await frame.$eval('#chat-bar', (el) => !el.hidden), 'the chat bar is not showing');
      assert(/Your first message starts a new Claude Code session/.test(await frame.$eval('#composer-status', (el) => el.textContent || '')), 'the line under the box does not say the first message starts the session');
      assert((await ctx.page.locator('.tabs-container .tab', { hasText: 'New session' }).count()) === 1, 'no tab titled New session');
      // The permission mode picked before the first message is the one Claude Code starts in.
      await pickChatOption(frame, 'mode', 'acceptEdits');
      await new Promise((r) => setTimeout(r, 1_500));
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start'), 'a claude process started before the first message');
      const text = 'Start a brand-new session and tell me twelve lines.';
      await send(frame, text);
      const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      assert(!start.args.includes('--resume'), `started with --resume: ${start.args.join(' ')}`);
      assert(start.args[start.args.lastIndexOf('--permission-mode') + 1] === 'acceptEdits', `started in ${start.args[start.args.lastIndexOf('--permission-mode') + 1]}, not acceptEdits`);
      for (const flag of ['--replay-user-messages', '--permission-prompt-tool', '--include-partial-messages']) {
        assert(start.args.includes(flag), `started without ${flag}`);
      }
      // Its init names the session: the tab becomes that session's own, titled by the first prompt, the reply lands in
      // its log, and the sidebar lists it with no refresh.
      const made = { ...ctx, id: start.session, title: text };
      await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      await waitFor('the reply to start streaming in', async () => (await liveText(made)).includes(FIRST_LINE));
      await waitFor('the prompt in the logged conversation', () => logged(made, text), 15_000);
      assert((await userBubbles(made, text)) === 1, `"${text}" shows ${await userBubbles(made, text)} times during the reply`);
      await waitFor('the finished reply in the logged conversation', () => logged(made, LAST_LINE), 30_000);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(made)));
      assert((await pickerMode(made)) === 'acceptEdits', `the picker says ${await pickerMode(made)} after the first turn`);
      // A second message, in the tab that is now the session's: shown once while its reply runs, too.
      const second = 'And twelve more lines after that.';
      await send(await transcript(made), second);
      await waitFor('the second reply to start streaming in', async () => (await liveText(made)).includes(FIRST_LINE));
      await waitFor('the second prompt in the logged conversation', () => logged(made, second), 15_000);
      assert((await userBubbles(made, second)) === 1, `"${second}" shows ${await userBubbles(made, second)} times during the reply`);
      await waitFor('the second turn to end', async () => /^Ready/.test(await chatState(made)), 30_000);
      await waitFor('the tab to be titled by the first prompt', async () => (await tab(made).count()) === 1, 10_000);
      assert(await (await transcript(made)).$('[data-cmd="resume"]'), 'the session actions did not come back');
      assert(await (await transcript(made)).$('#chat-remote'), 'Remote Control did not come back');
      await sidebar(made);
      const added = claudeLogs(ctx).filter((f) => !sessionFiles.includes(f));
      assert(added.length === 1 && added[0].endsWith(`${made.id}.jsonl`), `expected one new session log, found ${JSON.stringify(added)}`);
      assert(events(ctx.s, made.id).filter((e) => e.event === 'start').length === 1, 'more than one claude process for the new session');
    },
  },
  {
    name: 'new-session-chat-three-turns',
    prompt: 'E2E new session in a chat tab over three turns',
    async run(ctx) {
      const since = eventMark(ctx);
      await sidebar(ctx);
      await ctx.page.locator(`.part.sidebar .action-label[aria-label^="${NEW_CHAT_TITLE}"]`).first().click();
      // "unlogged replay": each prompt's replay names a uuid its log record does not carry, and comes before the record,
      // so only the log's record, by its text, can take the prompt out of the pending part (SA-195).
      const first = 'Start a session that runs for three turns, with an unlogged replay.';
      await send(await newSessionTab(ctx), first);
      const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      const made = { ...ctx, id: start.session, title: first };
      await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      const pendingPrompts = async () => (await transcript(made)).$$eval('#chat-live .msg.user', (ms) => ms.map((m) => (m.textContent || '').trim()));
      const sent = [];
      /** Once a turn is over and its log read, every prompt so far shows once, in the log, and none is pending. */
      const eachOnce = async (turns) => {
        await waitFor(`turn ${turns} to end`, () => events(ctx.s, made.id).filter((e) => e.event === 'turn-end').length === turns, 30_000);
        await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(made)), 15_000);
        await waitFor('the last prompt in the logged conversation', () => logged(made, sent.at(-1)), 15_000);
        // The log is read again (the watcher, then the model) a moment after its last write.
        await waitFor('no prompt left pending', async () => (await pendingPrompts()).length === 0, 10_000).catch(async () => {
          throw new Error(`still pending after turn ${turns}: ${JSON.stringify(await pendingPrompts())}`);
        });
        for (const text of sent) {
          const n = await userBubbles(made, text);
          assert(n === 1, `"${text}" shows ${n} times after turn ${turns}`);
        }
      };
      sent.push(first);
      await eachOnce(1);
      // A turn with a tool call in it, from a message that starts with a skill: logged and echoed as the command's tags.
      sent.push('/e2e-skill Now run a long tool for the second turn, with an unlogged replay.');
      await send(await transcript(made), sent.at(-1));
      await eachOnce(2);
      // Another mode: the process restarts, resuming the session the first one started.
      await pickChatOption(await transcript(made), 'mode', 'acceptEdits');
      await waitFor('the picker to say acceptEdits', async () => (await pickerMode(made)) === 'acceptEdits', 5_000);
      sent.push('And a third turn after the mode change, with an unlogged replay.');
      await send(await transcript(made), sent.at(-1));
      await eachOnce(3);
      const starts = events(ctx.s, made.id).filter((e) => e.event === 'start');
      assert(starts.length === 2 && argAfter(starts[1].args, '--resume') === made.id, `expected the mode change to resume ${made.id}: ${JSON.stringify(starts.map((s) => s.args))}`);
    },
  },
  {
    // SA-809: the session's log is moved away while its tab is open, so Claude Code refuses to resume it.
    name: 'chat-resume-refused',
    prompt: 'E2E give the message back when the resume is refused',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const since = eventMark(ctx);
      const log = logPath(ctx.s, ctx.id);
      const away = path.join(ctx.s.work, 'resume-refused.jsonl.away');
      const text = 'Come back to me, quick reply.';
      const reason = `No conversation found with session ID: ${ctx.id}`;
      renameSync(log, away);
      try {
        await send(frame, text);
        await waitEvent(ctx.s, ctx.id, 'resume-refused', (e) => e.i >= since, 20_000);
        await waitFor('the message back in the box', async () => (await composerText(ctx)) === text, 10_000);
        // Long enough for the exit to add a line of its own, or for a second start.
        await new Promise((r) => setTimeout(r, 1_500));
        const live = await liveText(ctx);
        assert(live.split(reason).length === 2, `the reason should show once: ${JSON.stringify(live)}`);
        assert(/Your message is back in the box\./.test(live) && !/exit code/.test(live), `the tab says ${JSON.stringify(live)}`);
        assert((await userBubbles(ctx, text)) === 0, 'the message still shows as sent');
        assert((await composerText(ctx)) === text, 'the box changed after the message came back');
        assert(events(ctx.s, ctx.id).filter((e) => e.i >= since && e.event === 'resume-refused').length === 1, 'the chat started Claude Code again by itself');
      } finally {
        renameSync(away, log);
      }
      // Sent again from the box, it runs once.
      await click(ctx, '#composer-send');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= since && e.how === 'completed', 30_000);
      await waitFor('the message to show once', async () => (await userBubbles(ctx, text)) === 1 && /^Ready/.test(await chatState(ctx)), 15_000);
      assert(events(ctx.s, ctx.id).filter((e) => e.i >= since && e.event === 'turn-start').length === 1, 'the message ran more than once');
      assert((await composerText(ctx)) === '', 'the box still has the message');
    },
  },
  {
    name: 'fork-session',
    prompt: 'E2E fork a session from its card',
    async run(ctx) {
      const since = eventMark(ctx);
      const sessionFiles = claudeLogs(ctx);
      const before = readFileSync(logPath(ctx.s, ctx.id));
      const side = await sidebar(ctx);
      await pickInCardMenu(ctx, side, 'Fork Session');
      const frame = await newSessionTab(ctx);
      const name = `Fork: ${ctx.title}`;
      // The original's conversation, marked as a fork that has not started, with nothing to act on yet.
      assert(await frame.$eval('.conversation', (el, text) => (el.textContent || '').includes(text), ctx.title), "the fork's tab does not show the original's conversation");
      assert(/Not started/.test(await frame.$eval('.chips', (el) => el.textContent || '')), 'the tab does not say "Not started"');
      assert(/This fork has not started\./.test(await frame.$eval('#chat-live', (el) => el.textContent || '')), 'the notice about the fork is missing');
      assert(/^Your first message starts the fork,/.test((await frame.$eval('#composer-status', (el) => el.textContent || '')).trim()), 'the line under the box does not say that the first message starts the fork');
      assert(!(await frame.$('[data-cmd="resume"]')), 'the tab offers session actions');
      assert((await ctx.page.locator('.tabs-container .tab', { hasText: name }).count()) === 1, `no tab titled ${name}`);
      await pickChatOption(frame, 'mode', 'acceptEdits');
      await new Promise((r) => setTimeout(r, 1_500));
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start'), 'a claude process started before the first message');
      assert(claudeLogs(ctx).length === sessionFiles.length, 'a log was written before the first message');
      const text = 'Go another way in the fork and tell me twelve lines.';
      await send(frame, text);
      const start = await waitFor('the fork to start', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      const forkId = argAfter(start.args, '--session-id');
      assert(argAfter(start.args, '--resume') === ctx.id && start.args.includes('--fork-session') && argAfter(start.args, '--name') === name, `not started as a fork: ${start.args.join(' ')}`);
      assert(argAfter(start.args, '--permission-mode') === 'acceptEdits', `started in ${argAfter(start.args, '--permission-mode')}`);
      const made = { ...ctx, id: forkId, title: name };
      await waitFor('the tab to become the fork', () => frameWith(ctx.page, `body[data-session="claude:${forkId}"] #composer`, "the fork's tab", 1_000).then(Boolean, () => false), 20_000, 300);
      await waitFor('the finished reply in the logged conversation', () => logged(made, LAST_LINE), 30_000);
      await waitFor('the chat to be ready again', async () => /^Ready/.test(await chatState(made)));
      assert((await userBubbles(made, text)) === 1, `"${text}" shows ${await userBubbles(made, text)} times`);
      assert(await logged(made, ctx.title), "the original's conversation went from the tab");
      assert(await (await transcript(made)).$('[data-cmd="resume"]'), 'the session actions did not come');
      const row = (await sidebar(made)).locator(`.card[data-id$=":${forkId}"] .title`);
      await waitFor(`the sidebar row to read "${name}"`, async () => (await row.count()) > 0 && (await row.first().textContent()).trim() === name, 15_000);
      // A second process goes on in the fork.
      await click(made, '#chat-end');
      await waitFor('the first process to exit', () => events(ctx.s).some((e) => e.i >= since && e.event === 'exit'), 15_000);
      const second = 'And twelve more lines in the fork.';
      await send(await transcript(made), second);
      const again = await waitFor('a second process', () => events(ctx.s).filter((e) => e.i >= since && e.event === 'start')[1], 20_000);
      assert(argAfter(again.args, '--resume') === forkId && !again.args.includes('--fork-session'), `the second process did not resume the fork: ${again.args.join(' ')}`);
      await waitFor('the second turn to end', async () => (await userBubbles(made, second)) === 1 && /^Ready/.test(await chatState(made)), 30_000);
      const added = claudeLogs(ctx).filter((f) => !sessionFiles.includes(f));
      assert(added.length === 1 && added[0].endsWith(`${forkId}.jsonl`), `expected one fork, found ${JSON.stringify(added)}`);
      assert(readFileSync(logPath(ctx.s, ctx.id)).equals(before), "the original's log changed");
    },
  },
  {
    // Fork from here (SA-739), on a message with an image and a later turn after it: the fork's tab shows what came before
    // it, with the message in its box, and the fork Claude Code makes on Send holds no more than that.
    name: 'fork-from-earlier-message',
    prompt: 'E2E fork from an earlier message',
    async run(ctx) {
      const opened = await openTranscript(ctx);
      await chatHere(opened);
      const picked = 'Remember the word apple, quick reply.';
      const later = 'Remember the word banana, quick reply.';
      const turnEnds = () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length;
      for (const [k, text] of [picked, later].entries()) {
        if (k === 0) {
          await giveImages(await transcript(ctx), [{ name: 'a.png', type: 'image/png', data: PNG }]);
          await waitFor('the thumbnail in the box', async () => (await thumbnails(ctx)).length === 1, 5_000);
        }
        await send(await transcript(ctx), text);
        await waitFor(`turn ${k + 1} to end`, () => turnEnds() > k, 30_000);
        await waitFor(`"${text}" in the logged conversation`, () => logged(ctx, text), 30_000);
        await waitFor('the chat to be idle', async () => /^Ready/.test(await chatState(ctx)), 30_000);
      }
      await click(ctx, '#chat-end');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 15_000);
      const since = eventMark(ctx);
      const sessionFiles = claudeLogs(ctx);
      const before = readFileSync(logPath(ctx.s, ctx.id));
      const records = (id) => logText(ctx.s, id).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const own = records(ctx.id).find((r) => r.type === 'user' && JSON.stringify(r.message?.content ?? '').includes(picked));
      assert(own?.parentUuid, 'the picked message is not in the log');

      const button = (needle) => `.conversation .msg.user:has-text(${JSON.stringify(needle)}) .msg-fork`;
      await waitInTranscript(ctx, button(picked), 'the Fork button on the picked message', 15_000);
      assert(!(await (await transcript(ctx)).$(button(ctx.title))), 'the first message offers a fork, with nothing before it');
      await click(ctx, button(picked));
      const frame = await newSessionTab(ctx);
      const box = () => frame.$eval('#composer-input', (el) => el.value);
      await waitFor('the picked message in the box', async () => (await box()) === picked, 10_000);
      await waitFor('its image in the box', async () => JSON.stringify(await frame.$$eval('#composer-images img', (els) => els.map((el) => el.getAttribute('src')))) === JSON.stringify([`data:image/png;base64,${PNG}`]), 5_000);
      const shown = await frame.$eval('.conversation', (el) => el.textContent || '');
      assert(shown.includes(ctx.title) && !shown.includes(picked) && !shown.includes(later), "the fork's tab does not end just before the picked message");
      const notice = await frame.$eval('#chat-live', (el) => el.textContent || '');
      assert(/up to the message you picked/.test(notice) && /Files stay as they are now, not as they were at that message/.test(notice), `the notice says: ${notice}`);
      assert(await frame.$$eval('.msg-fork, .msg-rewind', (els) => els.every((el) => getComputedStyle(el).display === 'none')), 'a fork that has not started offers Fork or Rewind');
      await new Promise((r) => setTimeout(r, 1_500));
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start') && claudeLogs(ctx).length === sessionFiles.length, 'something started before the first message');

      const text = 'Remember the word cherry instead, quick reply.';
      await send(frame, text);
      const start = await waitFor('the fork to start', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      const forkId = argAfter(start.args, '--session-id');
      assert(start.args.includes('--fork-session') && argAfter(start.args, '--resume') === ctx.id && argAfter(start.args, '--resume-session-at') === own.parentUuid, `not forked before the picked message: ${start.args.join(' ')}`);
      const made = { ...ctx, id: forkId, title: `Fork: ${ctx.title}` };
      const turn = await waitEvent(ctx.s, forkId, 'turn-start', (e) => e.text === text, 15_000);
      assert(JSON.stringify(turn.images) === JSON.stringify([{ mediaType: 'image/png', bytes: PNG_BYTES }]), `Claude got ${JSON.stringify(turn.images)}`);
      await waitFor('the tab to become the fork', () => frameWith(ctx.page, `body[data-session="claude:${forkId}"] #composer`, "the fork's tab", 1_000).then(Boolean, () => false), 20_000, 300);
      await waitFor('the turn to end', async () => (await userBubbles(made, text)) === 1 && /^Ready/.test(await chatState(made)), 30_000);
      const words = JSON.stringify(records(forkId));
      assert(words.includes(ctx.title) && words.includes(text) && !words.includes(picked) && !words.includes(later), 'the fork holds the wrong part of the original');
      // A started fork is a session like any other: its own message can be forked at too.
      await waitInTranscript(made, button(text), "the Fork button on the fork's own message", 15_000);
      const added = claudeLogs(ctx).filter((l) => !sessionFiles.includes(l));
      assert(added.length === 1 && added[0].endsWith(`${forkId}.jsonl`), `expected one fork, found ${JSON.stringify(added)}`);
      assert(readFileSync(logPath(ctx.s, ctx.id)).equals(before), "the original's log changed");
    },
  },
  {
    name: 'new-session-chat-palette-close',
    prompt: 'E2E new session in a chat tab from the palette, closed unsent',
    async run(ctx) {
      const since = eventMark(ctx);
      const sessionFiles = claudeLogs(ctx);
      await openCommandPalette(ctx.page);
      await ctx.page.keyboard.type(NEW_CHAT_TITLE);
      const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_CHAT_TITLE }).first();
      await row.waitFor({ state: 'visible', timeout: 10_000 });
      await row.click();
      const frame = await newSessionTab(ctx);
      await frame.fill('#composer-input', 'Typed but never sent.');
      const t = ctx.page.locator('.tabs-container .tab', { hasText: 'New session' }).first();
      await t.hover();
      await t.locator('.tab-actions .action-label').first().click();
      await waitFor('the new session tab to close', async () => (await t.count()) === 0, 5_000);
      // A new claude would record `start` within about a second; give it longer than that to show up.
      await new Promise((r) => setTimeout(r, 3_000));
      assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start'), 'closing the unsent tab started a claude process');
      assert(JSON.stringify(claudeLogs(ctx)) === JSON.stringify(sessionFiles), 'closing the unsent tab left a session log behind');
    },
  },
  {
    name: 'model-picker',
    prompt: 'E2E pick the model in Chat here',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Before any chat: the session's own model from its log, then the aliases.
      const options = (await chatPickerEntries(frame, 'model')).map((o) => o.value);
      assert(JSON.stringify(options) === JSON.stringify(['claude-stand-in', 'opus', 'sonnet', 'haiku', 'fable']), `the picker offers ${JSON.stringify(options)}`);
      assert((await pickerModel(ctx)) === 'claude-stand-in', `the picker shows ${await pickerModel(ctx)}, not the log's model`);
      await send(frame, 'Say hello on the model it has, quick reply.');
      const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
      assert(!start.args.includes('--model'), `nothing picked, yet started with ${start.args.join(' ')}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      // Between turns: the running process is switched at once, with no restart, and the next turn runs on it.
      await pickChatOption(await transcript(ctx), 'model', 'sonnet');
      const set = await waitEvent(ctx.s, ctx.id, 'model-set', undefined, 5_000);
      assert(set.model === 'sonnet' && !set.busy, `set_model ${JSON.stringify(set)}`);
      await waitFor('the picker tooltip to name the resolved model', async () => /runs on claude-sonnet-stand-in now/.test(await modelTitle(ctx)), 5_000);
      const chip = await chatPicker(await transcript(ctx), 'model');
      assert(chip.label === 'Sonnet' && chip.name === 'Model: Sonnet', `the chip reads ${JSON.stringify(chip)}`);
      await send(await transcript(ctx), 'Say hello on Sonnet, quick reply.');
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 20_000);
      await waitFor('the reply on Sonnet in the log', () => logText(ctx.s, ctx.id).includes('"model":"claude-sonnet-stand-in"'), 10_000);
      assert((await pickerModel(ctx)) === 'sonnet', `the picker says ${await pickerModel(ctx)} after the turn`);
      // During a turn: set_model waits for the turn to end.
      await send(await transcript(ctx), 'A third reply, picked over.');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => /third reply/.test(e.text), 10_000);
      await pickChatOption(await transcript(ctx), 'model', 'haiku');
      const late = await waitEvent(ctx.s, ctx.id, 'model-set', (e) => e.model === 'haiku', 20_000);
      const third = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end')[2];
      assert(third && !late.busy && late.i > third.i, 'set_model reached the process halfway through the turn');
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'start').length === 1, 'picking a model restarted Claude Code');
      // End chat: the next chat starts on the picked model.
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
      await click(ctx, '#chat-end');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      await send(await transcript(ctx), 'Back after End chat, quick reply.');
      const again = await waitFor('a second claude process', () => events(ctx.s, ctx.id).filter((e) => e.event === 'start')[1], 15_000);
      assert(again.args[again.args.indexOf('--model') + 1] === 'haiku', `the next chat started with ${again.args.join(' ')}`);
      await waitFor('the fourth turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 4, 20_000);
      assert((await pickerModel(ctx)) === 'haiku', `the picker says ${await pickerModel(ctx)} in the new chat`);
    },
  },
  {
    name: 'new-session-chat-model',
    prompt: 'E2E new session in a chat tab on a picked model',
    async run(ctx) {
      const since = eventMark(ctx);
      await openCommandPalette(ctx.page);
      await ctx.page.keyboard.type(NEW_CHAT_TITLE);
      const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_CHAT_TITLE }).first();
      await row.waitFor({ state: 'visible', timeout: 10_000 });
      await row.click();
      const frame = await newSessionTab(ctx);
      // No model picked yet: Default, named by the model Claude Code says it starts on (SA-266, the stand-in's own).
      assert((await chatPicker(frame, 'model')).value === '', 'a new session shows a model before any is known');
      const blank = await waitFor('the Default entry to name the model', async () => {
        const b = (await chatPickerEntries(frame, 'model')).find((o) => o.value === '');
        return b?.text === 'Claude Stand In (Claude Code default)' ? b : false;
      }, 15_000).catch(async () => assert(false, `the Default entry: ${JSON.stringify((await chatPickerEntries(frame, 'model')).find((o) => o.value === ''))}`));
      assert(blank && blank.selected && !blank.disabled, `the Default entry: ${JSON.stringify(blank)}`);
      await pickChatOption(frame, 'model', 'haiku');
      // Until the first message, Default can still be picked back over Haiku (SA-312).
      const after = (await chatPickerEntries(frame, 'model')).find((o) => o.value === '');
      assert(after && !after.selected && !after.disabled, `the Default entry once Haiku is picked: ${JSON.stringify(after)}`);
      const text = 'Start a new session on Haiku, quick reply.';
      await send(frame, text);
      const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      assert(!start.args.includes('--resume'), `started with --resume: ${start.args.join(' ')}`);
      assert(start.args[start.args.indexOf('--model') + 1] === 'haiku', `the first turn did not start on haiku: ${start.args.join(' ')}`);
      assert(!events(ctx.s, start.session).some((e) => e.event === 'model-set'), 'a set_model for a process started on the model');
      const made = { ...ctx, id: start.session, title: text };
      await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      await waitFor('the first reply on Haiku in the log', () => logText(ctx.s, made.id).includes('"model":"claude-haiku-stand-in"'), 20_000);
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(made)), 20_000);
      assert((await pickerModel(made)) === 'haiku', `the picker says ${await pickerModel(made)} once the tab is the session's`);
    },
  },
  {
    name: 'claude-settings-new-session',
    prompt: "E2E a new session in Claude Code's settings' mode, model and effort",
    async run(ctx) {
      await withProjectSettings(ctx, async () => {
        const since = eventMark(ctx);
        await openCommandPalette(ctx.page);
        await ctx.page.keyboard.type(NEW_CHAT_TITLE);
        const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_CHAT_TITLE }).first();
        await row.waitFor({ state: 'visible', timeout: 10_000 });
        await row.click();
        const frame = await newSessionTab(ctx);
        await expectSettingsPickers(frame);
        const text = "Start a new session in the settings' mode, quick reply.";
        await send(frame, text);
        const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
        expectNoFlags(start);
        const made = { ...ctx, id: start.session, title: text };
        await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
        await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(made)), 20_000);
        // The stand-in, as Claude Code, ran in the settings' mode and model, and its init said so.
        assert((await pickerMode(made)) === 'acceptEdits', `the picker says ${await pickerMode(made)} after the first turn`);
        await waitFor('the reply on the settings model in the log', () => logText(ctx.s, made.id).includes('"model":"claude-haiku-stand-in"'), 10_000);
        assert(logText(ctx.s, made.id).includes('"effort":"low"'), 'the reply did not run at the settings effort');
      });
    },
  },
  {
    name: 'claude-settings-continue',
    prompt: "E2E continue a session in Claude Code's settings' mode, model and effort",
    // Seeded on the settings' model, so the pickers show the settings' defaults, not a last-used model (SA-312).
    log: seededOn('claude-haiku-5-5', "E2E continue a session in Claude Code's settings' mode, model and effort"),
    async run(ctx) {
      await withProjectSettings(ctx, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await expectSettingsPickers(frame);
        await send(frame, "Say hello in the settings' mode, quick reply.");
        expectNoFlags(await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000));
        await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
        assert((await pickerMode(ctx)) === 'acceptEdits', `the picker says ${await pickerMode(ctx)} after the turn`);
        // Picking a mode ends following the settings: the mark goes, and the process restarts with the flag.
        await pickChatOption(await transcript(ctx), 'mode', 'plan');
        await waitFor('the mark to go', async () => !(await modeOptionText(ctx)).includes('Claude Code default'), 5_000);
        await send(await transcript(ctx), 'Say hello in Plan.');
        const second = await waitFor('a second claude process', () => events(ctx.s, ctx.id).filter((e) => e.event === 'start')[1], 15_000);
        assert(argAfter(second.args, '--permission-mode') === 'plan', `the picked mode was not passed: ${second.args.join(' ')}`);
      });
    },
  },
  {
    name: 'claude-settings-per-model-effort',
    prompt: "E2E the effort picker's default follows the model through modelSettings",
    // Seeded on the settings' model, so the pickers show the settings' defaults, not a last-used model (SA-312).
    log: seededOn('claude-opus-5-6', "E2E the effort picker's default follows the model through modelSettings"),
    async run(ctx) {
      // The case from SA-234: a top-level effort, and another for one model under modelSettings, keyed by its full name.
      const settings = { model: 'opus', effortLevel: 'low', modelSettings: { 'claude-opus-5-6': { effortLevel: 'high' } } };
      await withProjectSettings(
        ctx,
        async () => {
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          const effort = async () => {
            const f = await transcript(ctx);
            return chatPickerShown(f, 'effort');
          };
          const expectEffort = async (value, label, why) =>
            waitFor(why, async () => {
              const e = await effort();
              return e.value === value && e.label === label && e.text === `${label}${value ? '' : ' (Claude Code default)'}` ? e : false;
            }, 5_000).catch(async () => assert(false, `${why}: the effort picker shows ${JSON.stringify(await effort())}`));
          // On the settings' Opus: its per-model level, saying where it is set.
          const first = await expectEffort('', 'High', 'the per-model effort for the settings model');
          assert(/for claude-opus-5-6 under modelSettings/.test(first.title), `the effort tooltip reads: ${first.title}`);
          // Another model, with no per-model level: the top-level one.
          await pickChatOption(await transcript(ctx), 'model', 'haiku');
          const other = await expectEffort('', 'Low', 'the top-level effort for Haiku');
          assert(!/modelSettings/.test(other.title), `the effort tooltip still names modelSettings: ${other.title}`);
          // Back to Opus: its level again.
          await pickChatOption(await transcript(ctx), 'model', 'opus');
          await expectEffort('', 'High', 'the per-model effort for Opus again');
          // A level picked on the effort chip stays picked whatever the model.
          await pickChatOption(await transcript(ctx), 'effort', 'medium');
          await pickChatOption(await transcript(ctx), 'model', 'haiku');
          await expectEffort('medium', 'Medium', 'the picked effort after a model change');
        },
        settings,
      );
    },
  },
  {
    name: 'claude-user-effort-older-models-only',
    prompt: "E2E the user's top-level effort is the default for an older model, not a newer one",
    // Seeded on the settings' model, so the pickers show the settings' defaults, not a last-used model (SA-312).
    log: seededOn('claude-opus-4-6', "E2E the user's top-level effort is the default for an older model, not a newer one"),
    async run(ctx) {
      // SA-235: Claude Code gives the user's own top-level effortLevel only to older models; newer ones start at theirs.
      const userFile = path.join(ctx.s.claudeConfig, 'settings.json');
      writeFileSync(userFile, JSON.stringify({ effortLevel: 'low' }));
      try {
        await withProjectSettings(
          ctx,
          async () => {
            const frame = await openTranscript(ctx);
            await chatHere(frame);
            const effort = async () => {
              const f = await transcript(ctx);
              return chatPickerShown(f, 'effort');
            };
            const expectEffort = async (label, text, why) =>
              waitFor(why, async () => {
                const e = await effort();
                return e.value === '' && e.label === label && e.text === text ? e : false;
              }, 5_000).catch(async () => assert(false, `${why}: the effort picker shows ${JSON.stringify(await effort())}`));
            // On the settings' older model: the user's level, saying where it is set.
            const older = await expectEffort('Low', 'Low (Claude Code default)', "the user's effort for claude-opus-4-6");
            assert(/~\/\.claude\/settings\.json/.test(older.title), `the effort tooltip reads: ${older.title}`);
            // Opus, a newer model: its own default, as Claude Code reports it (SA-266), never the user's Low.
            await pickChatOption(await transcript(ctx), 'model', 'opus');
            const newer = await expectEffort('Medium', 'Medium (Claude Code default)', "Opus's own level");
            assert(/counts only for older models/.test(newer.title), `the effort tooltip reads: ${newer.title}`);
          },
          { model: 'claude-opus-4-6' },
        );
      } finally {
        rmSync(userFile, { force: true });
      }
    },
  },
  {
    name: 'claude-effort-default-names-model-level',
    prompt: "E2E the effort chip names a newer model's own default level, not the user's top-level one",
    async run(ctx) {
      // SA-266: no settings file sets a level for the session's model, and the user's own top-level Low counts only for
      // older models (SA-235), so Claude Code runs it at the model's own default, which a short process reports.
      const userFile = path.join(ctx.s.claudeConfig, 'settings.json');
      writeFileSync(userFile, JSON.stringify({ effortLevel: 'low' }));
      const since = eventMark(ctx);
      const sessionFiles = claudeLogs(ctx);
      try {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        const shown = await waitFor("the chip to name the model's own level", async () => {
          const e = await chatPickerShown(await transcript(ctx), 'effort');
          return e.value === '' && e.label === 'Medium' && e.text === 'Medium (Claude Code default)' ? e : false;
        }, 15_000).catch(async () => assert(false, `the effort picker shows ${JSON.stringify(await chatPickerShown(await transcript(ctx), 'effort'))}`));
        assert(/runs it at Claude Stand In's own default, Medium, as Claude Code reports it/.test(shown.title), `the effort tooltip reads: ${shown.title}`);
        assert(/top-level effortLevel \(Low\) in your ~\/\.claude\/settings\.json counts only for older models/.test(shown.title), `the effort tooltip reads: ${shown.title}`);
        const first = (await chatPickerEntries(await transcript(ctx), 'effort'))[0];
        assert(first.value === '' && first.text === 'Medium (Claude Code default)' && first.selected, `the list's first entry: ${JSON.stringify(first)}`);
        // A probe, if this window had no answer yet: no session, no turn, and nothing left behind.
        const probes = events(ctx.s).filter((e) => e.i >= since && e.event.startsWith('defaults-probe-'));
        for (const p of probes.filter((e) => e.event === 'defaults-probe-start')) {
          assert(!p.args.includes('--resume') && p.args.includes('--no-session-persistence'), `a probe started with ${p.args.join(' ')}`);
          assert(/^sessionsai-defaults-/.test(path.basename(p.cwd)), `a probe ran in ${p.cwd}`);
          await waitFor("the probe's folder to be removed", () => !existsSync(p.cwd), 10_000);
        }
        assert(!probes.some((e) => e.event === 'defaults-probe-unexpected'), 'a probe was sent something other than get_settings');
        assert(!events(ctx.s).some((e) => e.i >= since && e.event === 'start'), 'a chat process started');
        assert(JSON.stringify(claudeLogs(ctx)) === JSON.stringify(sessionFiles), 'a probe wrote a session log');
      } finally {
        rmSync(userFile, { force: true });
      }
    },
  },
  {
    name: 'claude-effort-default-unknown',
    prompt: "E2E the effort chip says whose default it is when Claude Code cannot say the level",
    // Seeded on the settings' model, so the pickers show the settings' defaults, not a last-used model (SA-312).
    log: seededOn('claude-nodefault-stand-in', "E2E the effort chip says whose default it is when Claude Code cannot say the level"),
    async run(ctx) {
      // SA-266: the probe fails (as a Claude Code that cannot start does), for a model no other scenario asks about, so
      // no earlier answer stands in: the chip names no level, and says whose default it is and why the user's does not count.
      const userFile = path.join(ctx.s.claudeConfig, 'settings.json');
      const failFile = path.join(ctx.s.claudeConfig, 'e2e-defaults-probe-fail');
      writeFileSync(userFile, JSON.stringify({ effortLevel: 'low' }));
      writeFileSync(failFile, '');
      const since = eventMark(ctx);
      try {
        await withProjectSettings(
          ctx,
          async () => {
            const frame = await openTranscript(ctx);
            await chatHere(frame);
            const asked = (e) => e.i >= since && e.event === 'defaults-probe-start' && argAfter(e.args, '--model') === 'claude-nodefault-stand-in';
            const probe = await waitFor('a probe for the model', () => events(ctx.s).find(asked), 15_000);
            await waitFor('the probe to fail', () => events(ctx.s).some((e) => e.i > probe.i && e.pid === probe.pid && e.event === 'defaults-probe-exit' && e.code === 1), 10_000);
            const shown = await waitFor('the chip to say whose default it is', async () => {
              const e = await chatPickerShown(await transcript(ctx), 'effort');
              return e.value === '' && e.label === 'Default' && e.text === "Default (Claude Nodefault Stand In's own default)" ? e : false;
            }, 10_000).catch(async () => assert(false, `the effort picker shows ${JSON.stringify(await chatPickerShown(await transcript(ctx), 'effort'))}`));
            assert(/Claude Code has not said which level that is yet/.test(shown.title), `the effort tooltip reads: ${shown.title}`);
            assert(/top-level effortLevel \(Low\) .* counts only for older models/.test(shown.title), `the effort tooltip reads: ${shown.title}`);
            assert(!/Whatever your Claude Code settings say/.test(shown.title), `the effort tooltip reads: ${shown.title}`);
            const first = (await chatPickerEntries(await transcript(ctx), 'effort'))[0];
            assert(first.value === '' && first.text === "Default (Claude Nodefault Stand In's own default)", `the list's first entry: ${JSON.stringify(first)}`);
          },
          { model: 'claude-nodefault-stand-in' },
        );
      } finally {
        rmSync(failFile, { force: true });
        rmSync(userFile, { force: true });
      }
    },
  },
  {
    name: 'new-session-model-default-names-account-model',
    prompt: 'E2E a new session tab names the model Claude Code starts on',
    async run(ctx) {
      // SA-266: no settings file names a model, so the model chip's Default is the one Claude Code says it starts on.
      const since = eventMark(ctx);
      await openCommandPalette(ctx.page);
      await ctx.page.keyboard.type(NEW_CHAT_TITLE);
      const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_CHAT_TITLE }).first();
      await row.waitFor({ state: 'visible', timeout: 10_000 });
      await row.click();
      const frame = await newSessionTab(ctx);
      const shown = await waitFor('the model chip to name the model', async () => {
        const p = await chatPickerShown(frame, 'model');
        return p.value === '' && p.label === 'Claude Stand In' && /^Claude Stand In \(Claude Code default\)/.test(p.text) ? p : false;
      }, 15_000).catch(async () => assert(false, `the model picker shows ${JSON.stringify(await chatPickerShown(frame, 'model'))}`));
      assert(/None of Claude Code's settings files names a model, so it starts on your account's default, which Claude Code reports as claude-stand-in/.test(shown.title), `the model tooltip reads: ${shown.title}`);
      const blank = (await chatPickerEntries(frame, 'model')).find((o) => o.value === '');
      assert(blank && blank.selected && !blank.disabled && blank.text === 'Claude Stand In (Claude Code default)' && blank.detail === 'claude-stand-in', `the Default entry: ${JSON.stringify(blank)}`);
      // Another model picked, then Default picked back (SA-312): Default is shown again, still naming the model.
      await pickChatOption(frame, 'model', 'haiku');
      await waitFor('the model chip to show Haiku', async () => (await chatPicker(frame, 'model')).value === 'haiku', 5_000);
      await pickChatOption(frame, 'model', '');
      const back = await waitFor('the Default entry to be picked again', async () => {
        const b = (await chatPickerEntries(frame, 'model')).find((o) => o.value === '');
        return b?.selected && b.text === 'Claude Stand In (Claude Code default)' ? b : false;
      }, 5_000).catch(async () => assert(false, `the Default entry: ${JSON.stringify((await chatPickerEntries(frame, 'model')).find((o) => o.value === ''))}`));
      assert(!back.disabled, `the Default entry picked back: ${JSON.stringify(back)}`);
      // The chat starts with no --model, so on that model.
      const text = 'Start a new session on the model Claude Code picks, quick reply.';
      await send(frame, text);
      const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      assert(!start.args.includes('--resume') && !start.args.includes('--model'), `started with ${start.args.join(' ')}`);
      const made = { ...ctx, id: start.session, title: text };
      await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(made)), 20_000);
    },
  },
  {
    name: 'claude-managed-effort-pick-overrides',
    prompt: 'E2E a level picked on the effort chip overrides a managed effort, up to its cap',
    // Seeded on the settings' model, so the pickers show the settings' defaults, not a last-used model (SA-312).
    log: seededOn('claude-opus-5-6', 'E2E a level picked on the effort chip overrides a managed effort, up to its cap'),
    async run(ctx) {
      // SA-475: a managed effortLevel is only where a chat with none picked starts, so the chip names it as theirs and
      // offers every level up to the managed maxEffortLevel (SA-412).
      // Synthetic managed settings in the sandbox's stand-in folder; never the system's.
      mkdirSync(ctx.s.managed, { recursive: true });
      const managedFile = path.join(ctx.s.managed, 'managed-settings.json');
      writeFileSync(managedFile, JSON.stringify({ modelSettings: { 'claude-opus-5-6': { effortLevel: 'low', maxEffortLevel: 'xhigh' } } }));
      try {
        await withProjectSettings(
          ctx,
          async () => {
            const frame = await openTranscript(ctx);
            await chatHere(frame);
            const effort = async () => {
              const f = await transcript(ctx);
              return chatPickerShown(f, 'effort');
            };
            const expectEffort = async (value, text, why) =>
              waitFor(why, async () => {
                const e = await effort();
                return e.value === value && e.text === text ? e : false;
              }, 5_000).catch(async () => assert(false, `${why}: the effort picker shows ${JSON.stringify(await effort())}`));
            const levels = async () => (await chatPickerEntries(await transcript(ctx), 'effort')).filter((e) => e.value);
            // On the settings' Opus: the managed level, saying a pick overrides it, and every level up to the cap to pick.
            const managed = await expectEffort('', 'Low (managed settings)', 'the managed effort for Opus');
            assert(/A level picked here overrides it, up to Extra high\./.test(managed.title), `the effort tooltip reads: ${managed.title}`);
            assert(/from managed settings, for claude-opus-5-6 under modelSettings/.test(managed.title), `the effort tooltip reads: ${managed.title}`);
            const offered = await levels();
            assert(offered.length === 5 && offered.every((e) => e.disabled === (e.value === 'max')), `the levels under a managed effort capped at Extra high: ${JSON.stringify(offered)}`);
            // High picked over it: the chip shows High, and Default is still the managed level.
            await pickChatOption(await transcript(ctx), 'effort', 'high');
            await expectEffort('high', 'High', 'the picked effort over the managed one');
            // The page changes the chip at once, and its tooltip when the extension has answered (SA-854).
            await waitFor('the effort tooltip to follow the pick', async () => !/No level picked|managed settings give|settings decide it/.test((await effort()).title), 5_000).catch(async () =>
              assert(false, `the effort tooltip reads: ${(await effort()).title}`),
            );
            const blank = (await chatPickerEntries(await transcript(ctx), 'effort'))[0];
            assert(blank.value === '' && blank.text === 'Low (managed settings)' && !blank.disabled && !blank.selected, `the Default entry: ${JSON.stringify(blank)}`);
            // Default picked again: back to the managed level.
            await pickChatOption(await transcript(ctx), 'effort', '');
            await expectEffort('', 'Low (managed settings)', 'the managed effort after Default is picked');
            // Haiku, which the managed file does not name: the project's level, and the levels can be picked as before.
            await pickChatOption(await transcript(ctx), 'model', 'haiku');
            const other = await expectEffort('', 'High (Claude Code default)', 'the project effort for Haiku');
            assert(!/managed/.test(other.title), `the effort tooltip still names managed settings: ${other.title}`);
            assert((await levels()).every((e) => !e.disabled), 'a level cannot be picked with no managed effort or cap');
            await pickChatOption(await transcript(ctx), 'effort', 'medium');
            await expectEffort('medium', 'Medium', 'the picked effort for Haiku');
            // Back to Opus: the pick stays, and the first message starts Claude Code at it.
            await pickChatOption(await transcript(ctx), 'model', 'opus');
            await expectEffort('medium', 'Medium', 'the pick kept over the managed effort');
            await send(await transcript(ctx), 'Say hello at the picked effort, quick reply.');
            const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
            assert(argAfter(start.args, '--model') === 'opus' && argAfter(start.args, '--effort') === 'medium', `started with ${start.args.join(' ')}`);
            await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
          },
          { model: 'opus', effortLevel: 'high' },
        );
      } finally {
        rmSync(managedFile, { force: true });
      }
    },
  },
  {
    name: 'claude-effort-stays-across-model-change',
    prompt: 'E2E a running chat keeps the effort it was started at when its model changes',
    // Last on the settings' Haiku at High, so a chat with nothing picked starts at High (SA-312).
    log: seededOn('claude-haiku-5-5', 'E2E a running chat keeps the effort it was started at when its model changes', 'high'),
    async run(ctx) {
      // SA-478: Claude Code keeps its --effort when the model changes, so the chip does too, even on a model managed
      // settings give a level. Synthetic managed settings in the sandbox's stand-in folder; never the system's. The
      // alias is the key, as the stand-in's Opus has a name of its own.
      mkdirSync(ctx.s.managed, { recursive: true });
      const managedFile = path.join(ctx.s.managed, 'managed-settings.json');
      writeFileSync(managedFile, JSON.stringify({ modelSettings: { opus: { effortLevel: 'low' } } }));
      try {
        await withProjectSettings(
          ctx,
          async () => {
            const starts = () => events(ctx.s, ctx.id).filter((e) => e.event === 'start');
            const turnEnds = () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length;
            const effort = async () => chatPickerShown(await transcript(ctx), 'effort');
            const expectEffort = async (value, text, why) =>
              waitFor(why, async () => {
                const e = await effort();
                return e.value === value && e.text === text ? e : false;
              }, 10_000).catch(async () => assert(false, `${why}: the effort picker shows ${JSON.stringify(await effort())}`));
            const entries = async () => chatPickerEntries(await transcript(ctx), 'effort');
            const frame = await openTranscript(ctx);
            await chatHere(frame);
            await expectEffort('high', 'High (last used)', 'the picker to start on the last-used level');
            await send(await transcript(ctx), 'Say hello at the last-used effort, quick reply.');
            const first = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
            assert(argAfter(first.args, '--effort') === 'high', `started with ${first.args.join(' ')}`);
            await waitFor('the first turn to end', () => turnEnds() === 1, 20_000);
            await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
            // On Opus the process still has High, and Default is the managed level.
            await pickChatOption(await transcript(ctx), 'model', 'opus');
            await waitEvent(ctx.s, ctx.id, 'model-set', (e) => e.model === 'opus', 10_000);
            const isDefault = (e) => e?.value === '' && e.text === 'Low (managed settings)';
            await waitFor('Default to be the managed level', async () => isDefault((await entries())[0]), 10_000).catch(async () =>
              assert(false, `the levels on Opus: ${JSON.stringify(await entries())}`),
            );
            await expectEffort('high', 'High (last used)', 'the level the chat was started at, on Opus');
            const levels = await entries();
            assert(levels.filter((e) => e.selected).map((e) => e.value).join() === 'high' && !levels[0].disabled, `the levels on Opus: ${JSON.stringify(levels)}`);
            assert(starts().length === 1, `${starts().length} claude processes, not 1`);
            // Default drops it: the chip shows the managed level, and the next process is given none.
            await pickChatOption(await transcript(ctx), 'effort', '');
            await expectEffort('', 'Low (managed settings)', 'the managed level after Default is picked');
            await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
            await send(await transcript(ctx), 'Say hello at the managed effort, quick reply.');
            const second = await waitFor('a second claude process', () => starts()[1], 15_000);
            assert(argAfter(second.args, '--model') === 'opus' && !second.args.includes('--effort'), `the next chat started with ${second.args.join(' ')}`);
            await waitFor('the second turn to end', () => turnEnds() === 2, 20_000);
            await expectEffort('', 'Low (managed settings)', 'the managed level after the turn');
          },
          { model: 'haiku', effortLevel: 'medium' },
        );
      } finally {
        rmSync(managedFile, { force: true });
      }
    },
  },
  {
    name: 'claude-effort-follows-terminal-after-exit',
    prompt: 'E2E an exited chat gives way to the effort a terminal went on at',
    log: seededOn('claude-haiku-5-5', 'E2E an exited chat gives way to the effort a terminal went on at', 'high'),
    async run(ctx) {
      // SA-478: a mode picked while idle ends the chat's process and leaves the tab its chat. It goes on at its level
      // only while the session stays here: once a terminal went on at another, the picker and the next chat follow that.
      await withProjectSettings(
        ctx,
        () =>
          withTerminalStayingUp(ctx, async () => {
            const chats = () => events(ctx.s, ctx.id).filter((e) => e.event === 'start');
            const effort = async () => chatPickerShown(await transcript(ctx), 'effort');
            const expectEffort = async (value, text, why) =>
              waitFor(why, async () => {
                const e = await effort();
                return e.value === value && e.text === text;
              }, 15_000).catch(async () => assert(false, `${why}: the effort picker shows ${JSON.stringify(await effort())}`));
            await chatHere(await openTranscript(ctx));
            await expectEffort('high', 'High (last used)', 'the picker to start on the last-used level');
            await send(await transcript(ctx), 'Say hello before the terminal, quick reply.');
            const first = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
            assert(argAfter(first.args, '--effort') === 'high', `started with ${first.args.join(' ')}`);
            await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
            await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
            await waitFor("the chat's reply in the logged conversation", () => logged(ctx, 'of the stand-in reply. Done.'), 20_000);
            await pickChatOption(await transcript(ctx), 'mode', 'plan');
            await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
            // The model is the stand-in's own name for Haiku, as its reply logged it.
            await goToTerminal(ctx, ['--model', 'claude-haiku-stand-in', '--effort', 'high']);
            // A turn in the terminal at Low. The log is then dated a minute back, so the next message is not asked about.
            const common = { isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.337', timestamp: new Date().toISOString() };
            const records = [
              { ...common, type: 'user', message: { role: 'user', content: 'Typed in a terminal.' }, uuid: `${ctx.id}-t1` },
              {
                ...common,
                type: 'assistant',
                message: { id: 'msg_e2e_terminal_low', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'Answered in a terminal.' }], usage: { input_tokens: 3, output_tokens: 5 } },
                effort: 'low',
                uuid: `${ctx.id}-t2`,
              },
            ];
            appendFileSync(logPath(ctx.s, ctx.id), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
            const back = new Date(Date.now() - 60_000);
            utimesSync(logPath(ctx.s, ctx.id), back, back);
            await waitFor("the terminal's turn in the logged conversation", () => logged(ctx, 'Answered in a terminal.'), 20_000);
            await click(ctx, BACK_BUTTON);
            await waitEvent(ctx.s, ctx.id, 'terminal-exit', undefined, 10_000);
            await backInChat(ctx);
            await expectEffort('low', 'Low (last used)', 'the level the terminal went on at');
            assert((await pickerMode(ctx)) === 'plan', `the picked mode is gone: ${await pickerMode(ctx)}`);
            await send(await transcript(ctx), 'Say hello after the terminal.');
            const second = await waitFor('a second chat', () => chats()[1], 20_000);
            assert(argAfter(second.args, '--effort') === 'low', `the next chat started with ${second.args.join(' ')}`);
          }),
        { model: 'haiku', effortLevel: 'medium' },
      );
    },
  },
  {
    name: 'claude-error-box-wraps',
    prompt: 'E2E a long path wraps in the error box',
    async run(ctx) {
      await chatHere(await openTranscript(ctx));
      await send(await transcript(ctx), 'Tell me twelve lines, slowly.');
      const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
      await waitInTranscript(ctx, '#chat-live .assistant.chat-pending', 'the reply to stream', 15_000);
      process.kill(start.pid);
      await assertLongPathWraps(ctx);
    },
  },
  {
    name: 'claude-exited-chat-follows-other-writer',
    prompt: 'E2E an exited chat keeps its error and follows what another writer ran the session at',
    log: seededOn('claude-haiku-5-5', 'E2E an exited chat keeps its error and follows what another writer ran the session at', 'high'),
    async run(ctx) {
      // SA-478: a turn from a writer the tab did not start (another window, say) reaches the tab by the log alone. An
      // error the exited chat left stays until the next message; and a turn logged while the chat's process was up and
      // idle counts once that process has exited.
      await withProjectSettings(
        ctx,
        async () => {
          const starts = () => events(ctx.s, ctx.id).filter((e) => e.event === 'start');
          const effort = async () => chatPickerShown(await transcript(ctx), 'effort');
          const expectEffort = async (value, text, why) =>
            waitFor(why, async () => {
              const e = await effort();
              return e.value === value && e.text === text;
            }, 15_000).catch(async () => assert(false, `${why}: the effort picker shows ${JSON.stringify(await effort())}`));
          const errors = async () => (await transcript(ctx)).$$eval('.chat-notice.error', (els) => els.map((el) => el.textContent.trim()));
          const stopped = async () => (await errors()).some((t) => /^Claude Code stopped in the middle of the turn/.test(t));
          // A turn from elsewhere at `level`. The log is then dated a minute back, so the next message is not asked about.
          const elsewhere = async (level) => {
            const common = { isSidechain: false, sessionId: ctx.id, cwd: ctx.s.work, version: '2.1.337', timestamp: new Date().toISOString() };
            const records = [
              { ...common, type: 'user', message: { role: 'user', content: `Typed elsewhere at ${level}.` }, uuid: `${ctx.id}-${level}-1` },
              {
                ...common,
                type: 'assistant',
                message: { id: `msg_e2e_elsewhere_${level}`, role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: `Answered elsewhere at ${level}.` }], usage: { input_tokens: 3, output_tokens: 5 } },
                effort: level,
                uuid: `${ctx.id}-${level}-2`,
              },
            ];
            appendFileSync(logPath(ctx.s, ctx.id), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
            const back = new Date(Date.now() - 60_000);
            utimesSync(logPath(ctx.s, ctx.id), back, back);
            await waitFor('the turn from elsewhere in the logged conversation', () => logged(ctx, `Answered elsewhere at ${level}.`), 20_000);
          };
          await chatHere(await openTranscript(ctx));
          await expectEffort('high', 'High (last used)', 'the picker to start on the last-used level');
          await send(await transcript(ctx), 'Tell me twelve lines, slowly.');
          const first = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
          assert(argAfter(first.args, '--effort') === 'high', `started with ${first.args.join(' ')}`);
          await waitInTranscript(ctx, '#chat-live .assistant.chat-pending', 'the reply to stream', 15_000);
          process.kill(first.pid);
          await waitFor('the error', stopped, 15_000);
          await elsewhere('low');
          await expectEffort('low', 'Low (last used)', 'the level the other writer ran at');
          assert(await stopped(), `the error is gone: ${JSON.stringify(await errors())}`);

          await send(await transcript(ctx), 'Say hello after the error, quick reply.');
          const second = await waitFor('a second chat', () => starts()[1], 20_000);
          assert(argAfter(second.args, '--effort') === 'low', `the next chat started with ${second.args.join(' ')}`);
          await waitFor('the error to go', async () => !(await stopped()), 10_000);
          await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 20_000);
          await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
          await waitFor("the chat's reply in the logged conversation", () => logged(ctx, 'of the stand-in reply. Done.'), 20_000);

          // The other writer goes first this time: the chat's process is up and idle, and keeps its level until it exits.
          await elsewhere('max');
          await expectEffort('low', 'Low', 'the running chat to keep its level');
          await pickChatOption(await transcript(ctx), 'mode', 'plan');
          await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
          await expectEffort('max', 'Max (last used)', 'the level the other writer ran at, once the process exited');
          await send(await transcript(ctx), 'Say hello once more.');
          const third = await waitFor('a third chat', () => starts()[2], 20_000);
          assert(argAfter(third.args, '--effort') === 'max', `the last chat started with ${third.args.join(' ')}`);
        },
        { model: 'haiku', effortLevel: 'medium' },
      );
    },
  },
  {
    name: 'claude-managed-from-claude-code',
    prompt: 'E2E the chips name the managed settings Claude Code reports, over the managed files',
    // Seeded on the managed model, so the pickers show the settings' defaults, not a last-used model (SA-312).
    log: seededOn('claude-sonnet-5-6', 'E2E the chips name the managed settings Claude Code reports, over the managed files'),
    async run(ctx) {
      // SA-192: managed settings from a source the extension cannot read itself (the registry, a plist, the server) reach
      // the chips through Claude Code's own report, and win over the managed files as Claude Code's first-wins ranking
      // has it. The stand-in reports <CLAUDE_CONFIG_DIR>/e2e-policy-settings.json as that source. A managed drop-in with
      // another level is written too: the extension reads it only until Claude Code answers, and writing it makes the
      // window ask again at once. Synthetic files in the sandbox only; never the system's.
      const policyFile = path.join(ctx.s.claudeConfig, 'e2e-policy-settings.json');
      const dropIns = path.join(ctx.s.managed, 'managed-settings.d');
      const dropIn = path.join(dropIns, '00-e2e.json');
      writeFileSync(policyFile, JSON.stringify({ model: 'sonnet', effortLevel: 'low', permissions: { deny: ['Bash(rm:*)'] } }));
      mkdirSync(dropIns, { recursive: true });
      writeFileSync(dropIn, JSON.stringify({ effortLevel: 'high' }));
      const since = eventMark(ctx);
      try {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        await waitFor('a probe with no model', () => events(ctx.s).some((e) => e.i >= since && e.event === 'defaults-probe-start' && argAfter(e.args, '--model') === undefined), 15_000);
        const effort = async () => chatPickerShown(await transcript(ctx), 'effort');
        const shown = await waitFor("the effort chip to name Claude Code's managed level", async () => {
          const e = await effort();
          return e.value === '' && e.text === 'Low (managed settings)' ? e : false;
        }, 15_000).catch(async () => assert(false, `the effort picker shows ${JSON.stringify(await effort())}`));
        assert(/A level picked here overrides it\./.test(shown.title), `the effort tooltip reads: ${shown.title}`);
        assert(/from managed settings/.test(shown.title), `the effort tooltip reads: ${shown.title}`);
        // The managed model: with no settings file naming one, Default would otherwise be the account's (Claude Stand In).
        const model = await chatPickerShown(await transcript(ctx), 'model');
        assert(model.value === '' && model.text === 'Sonnet (Claude Code default)', `the model picker shows ${JSON.stringify(model)}`);
      } finally {
        rmSync(policyFile, { force: true });
        rmSync(dropIns, { recursive: true, force: true });
      }
    },
  },
  {
    name: 'claude-max-effort-cap',
    prompt: 'E2E a maxEffortLevel for the model caps the levels on the effort chip, a picked one included',
    // Seeded on the settings' model, so the pickers show the settings' defaults, not a last-used model (SA-312).
    log: seededOn('claude-opus-5-6', 'E2E a maxEffortLevel for the model caps the levels on the effort chip, a picked one included'),
    async run(ctx) {
      // SA-241: Claude Code runs any level above maxEffortLevel at it, so the chip says so and offers none above it.
      // SA-255: an organization's per-model cap, which Claude Code caches in its state file, caps a model too, on
      // Anthropic's API: the sandbox's state file caps Sonnet at Medium, and Opus at Extra high, above its file's High.
      const stateFile = path.join(ctx.s.claudeConfig, '.claude.json');
      assert(!existsSync(stateFile), `the sandbox already has a state file: ${stateFile}`);
      writeFileSync(
        stateFile,
        JSON.stringify({
          modelAccessCache: [
            { apiName: 'claude-opus-5-6', entitled: true, maxEffortLevel: 'xhigh' },
            { apiName: 'claude-sonnet-5-6', entitled: true, maxEffortLevel: 'medium' },
          ],
        }),
      );
      try {
        await withProjectSettings(
          ctx,
          async () => {
            const frame = await openTranscript(ctx);
            await chatHere(frame);
            const effort = async () => {
              const f = await transcript(ctx);
              return chatPickerShown(f, 'effort');
            };
            const expectEffort = async (value, text, why) =>
              waitFor(why, async () => {
                const e = await effort();
                return e.value === value && e.text === text ? e : false;
              }, 5_000).catch(async () => assert(false, `${why}: the effort picker shows ${JSON.stringify(await effort())}`));
            const levels = async () => (await chatPickerEntries(await transcript(ctx), 'effort')).filter((e) => e.value);
            // On the settings' Opus: its default is above its cap, so it says what it runs at, naming the cap's file.
            const opus = await expectEffort('', 'Extra high (Claude Code default) (runs at High)', 'the capped default for Opus');
            assert(
              /maxEffortLevel caps the effort at High for this model \(from the project's \.claude\/settings\.json, for opus under modelSettings\)/.test(opus.title),
              `the effort tooltip reads: ${opus.title}`,
            );
            const capped = await levels();
            const over = capped.filter((e) => e.value === 'xhigh' || e.value === 'max');
            const under = capped.filter((e) => e.value !== 'xhigh' && e.value !== 'max');
            assert(over.length === 2 && over.every((e) => e.disabled && /\(runs at High\)/.test(e.text)), `levels above the cap: ${JSON.stringify(over)}`);
            assert(under.length && under.every((e) => !e.disabled), `levels up to the cap: ${JSON.stringify(under)}`);
            // Haiku, which the cap does not name: no cap, every level can be picked as before.
            await pickChatOption(await transcript(ctx), 'model', 'haiku');
            const haiku = await expectEffort('', 'Extra high (Claude Code default)', 'the uncapped default for Haiku');
            assert(!/maxEffortLevel/.test(haiku.title), `the effort tooltip still names a cap: ${haiku.title}`);
            assert((await levels()).every((e) => !e.disabled), 'levels cannot be picked with no cap');
            // A level picked above the cap, then the capped model: the pick stays and says it runs at the cap.
            await pickChatOption(await transcript(ctx), 'effort', 'max');
            await expectEffort('max', 'Max', 'Max picked for Haiku');
            await pickChatOption(await transcript(ctx), 'model', 'opus');
            const picked = await expectEffort('max', 'Max (runs at High)', 'the picked Max on Opus');
            assert(/Max is above the cap, so Claude Code runs at High/.test(picked.title), `the effort tooltip reads: ${picked.title}`);
            // Sonnet, which only the organization caps: the pick runs at its cap, and the tooltip names the organization.
            await pickChatOption(await transcript(ctx), 'model', 'sonnet');
            const org = await expectEffort('max', 'Max (runs at Medium)', 'the picked Max on Sonnet');
            assert(
              /Max is above the cap, so Claude Code runs at Medium: Your organization caps the effort at Medium for this model \(from your organization's limits on your Claude account/.test(org.title),
              `the effort tooltip reads: ${org.title}`,
            );
            assert(!/maxEffortLevel/.test(org.title), `the organization's cap is named as a setting: ${org.title}`);
            const sonnet = await levels();
            assert(
              sonnet.length && sonnet.every((e) => !!e.disabled === (e.value === 'high' || e.value === 'xhigh' || e.value === 'max')),
              `levels against the organization's cap: ${JSON.stringify(sonnet)}`,
            );
          },
          { model: 'opus', effortLevel: 'xhigh', modelSettings: { opus: { maxEffortLevel: 'high' } } },
        );
      } finally {
        rmSync(stateFile, { force: true });
      }
    },
  },
  {
    name: 'claude-user-settings-new-session',
    prompt: "E2E a new session from the sidebar in the user settings' Auto",
    async run(ctx) {
      await withUserAutoSettings(ctx, async () => {
        const since = eventMark(ctx);
        await sidebar(ctx);
        await ctx.page.locator(`.part.sidebar .action-label[aria-label^="${NEW_CHAT_TITLE}"]`).first().click();
        const frame = await newSessionTab(ctx);
        // Before any message: Auto, from the user's settings, marked as Claude Code's default.
        const shown = { ...(await chatPicker(frame, 'mode')), text: await chatPickerText(frame, 'mode') };
        assert(shown.value === 'auto' && shown.label === 'Auto' && shown.text === 'Auto (Claude Code default)', `the mode picker shows ${JSON.stringify(shown)}`);
        assert(/~\/\.claude\/settings\.json/.test(shown.title), `the mode picker does not say it came from the user's settings: ${shown.title}`);
        const text = "Start a new session in the user settings' mode, quick reply.";
        await send(frame, text);
        const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
        assert(!start.args.includes('--permission-mode'), `started with --permission-mode: ${start.args.join(' ')}`);
        const made = { ...ctx, id: start.session, title: text };
        await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
        await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(made)), 20_000);
        // The stand-in, as Claude Code, ran in the user settings' mode, and its init said so.
        assert((await pickerMode(made)) === 'auto', `the picker says ${await pickerMode(made)} after the first turn`);
        assert((await modeOptionText(made)) === 'Auto (Claude Code default)', `the picker reads ${await modeOptionText(made)} after the first turn`);
      });
    },
  },
  {
    name: 'claude-user-settings-auto-refused',
    prompt: "E2E the user settings' Auto that this Claude Code refuses, no auto mode",
    async run(ctx) {
      await withUserAutoSettings(ctx, async () => {
        const frame = await openTranscript(ctx);
        await chatHere(frame);
        assert((await modeOptionText(ctx)) === 'Auto (Claude Code default)', `the picker reads ${await modeOptionText(ctx)} before the first message`);
        const modeTitle = async () => (await chatPicker(await transcript(ctx), 'mode')).title;
        const before = await modeTitle();
        assert(/from your ~\/\.claude\/settings\.json/.test(before), `the mode picker does not name the user's settings: ${before}`);
        await send(frame, 'Say hello.');
        const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
        assert(!start.args.includes('--permission-mode'), `started with --permission-mode: ${start.args.join(' ')}`);
        await waitEvent(ctx.s, ctx.id, 'mode-refused', undefined, 10_000);
        // The picker follows Claude Code to the mode it runs in, and the chat says why.
        await waitFor('the picker to fall back to Ask me', async () => (await pickerMode(ctx)) === 'ask', 10_000);
        await waitFor('the chat to say the settings\' Auto was not taken', async () => /started in the "Ask me" mode, not the "Auto" mode its settings files give/.test(await liveText(ctx)), 5_000);
        // The tooltip no longer names the file, which gives Auto, not Ask me (SA-209).
        const after = await modeTitle();
        assert(/Claude Code reports this mode, not the one its settings files give/.test(after), `the mode picker's tooltip reads: ${after}`);
        assert(!/settings\.json/.test(after), `the mode picker still names a settings file: ${after}`);
        assert((await modeOptionText(ctx)) === 'Ask me (Claude Code default)', `the picker reads ${await modeOptionText(ctx)} after the fallback`);
      });
    },
  },
  {
    name: 'effort-picker',
    prompt: 'E2E pick the effort in Chat here',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      // Default first, named by the level Claude Code reports for the model (SA-266), then the levels New Claude Code
      // Session… offers; nothing picked yet.
      const want = JSON.stringify(['=Medium (Claude Code default)', 'low=Low', 'medium=Medium', 'high=High', 'xhigh=Extra high', 'max=Max']);
      const options = await waitFor('the Default entry to name the reported level', async () => {
        const o = await effortOptions(await transcript(ctx));
        return JSON.stringify(o) === want ? o : false;
      }, 15_000).catch(async () => assert(false, `the picker offers ${JSON.stringify(await effortOptions(await transcript(ctx)))}`));
      assert(JSON.stringify(options) === want, `the picker offers ${JSON.stringify(options)}`);
      assert((await pickerEffort(ctx)) === '', `the picker shows ${await pickerEffort(ctx)}, not Default`);
      await send(frame, 'Say hello at the default effort, quick reply.');
      const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
      assert(!start.args.includes('--effort'), `Default, yet started with ${start.args.join(' ')}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      // Between turns: the running process is set at once, with no restart, and the next turn runs at it.
      await pickChatOption(await transcript(ctx), 'effort', 'high');
      const set = await waitEvent(ctx.s, ctx.id, 'effort-set', undefined, 5_000);
      assert(set.effort === 'high' && !set.busy, `apply_flag_settings ${JSON.stringify(set)}`);
      await send(await transcript(ctx), 'Say hello at high effort, quick reply.');
      await waitFor('the second turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 2, 20_000);
      await waitFor('the reply at high effort in the log', () => logText(ctx.s, ctx.id).includes('"effort":"high"'), 10_000);
      assert((await pickerEffort(ctx)) === 'high', `the picker says ${await pickerEffort(ctx)} after the turn`);
      // The log now says the session last ran at high: the picker marks it.
      await waitFor('the picker to mark high as last used', async () => (await effortOptions(await transcript(ctx))).includes('high=High (last used)'), 10_000);
      assert((await chatPickerText(await transcript(ctx), 'effort')) === 'High (last used)', 'the tooltip does not mark High as last used');
      assert((await chatPicker(await transcript(ctx), 'effort')).label === 'High', 'the chip shows more than the level');
      // During a turn: the request waits for the turn to end.
      await send(await transcript(ctx), 'A third reply, picked over.');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => /third reply/.test(e.text), 10_000);
      await pickChatOption(await transcript(ctx), 'effort', 'low');
      const late = await waitEvent(ctx.s, ctx.id, 'effort-set', (e) => e.effort === 'low', 20_000);
      const third = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end')[2];
      assert(third && !late.busy && late.i > third.i, 'the effort reached the process halfway through the turn');
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'start').length === 1, 'picking an effort restarted Claude Code');
      // End chat: the next chat resumes the session at the picked effort.
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
      await click(ctx, '#chat-end');
      await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
      await send(await transcript(ctx), 'Back after End chat, quick reply.');
      const again = await waitFor('a second claude process', () => events(ctx.s, ctx.id).filter((e) => e.event === 'start')[1], 15_000);
      assert(again.args.includes('--resume') && argAfter(again.args, '--effort') === 'low', `the next chat started with ${again.args.join(' ')}`);
      await waitFor('the fourth turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 4, 20_000);
      // Back to Default (SA-242): no request, since null would leave Claude Code at the model's own level, not its
      // settings'. The process, started at low, is closed between turns, and the next message resumes with no --effort.
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
      const setsBefore = events(ctx.s, ctx.id).filter((e) => e.event === 'effort-set').length;
      await pickChatOption(await transcript(ctx), 'effort', '');
      assert((await pickerEffort(ctx)) === '', `the picker says ${await pickerEffort(ctx)} after Default`);
      await waitFor('the process at low to exit', () => events(ctx.s, ctx.id).filter((e) => e.event === 'exit').length === 2, 10_000);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'effort-set').length === setsBefore, 'Default sent an effort request');
      await send(await transcript(ctx), 'Say hello at the default effort again, quick reply.');
      const restarted = await waitFor('a third claude process', () => events(ctx.s, ctx.id).filter((e) => e.event === 'start')[2], 15_000);
      assert(restarted.args.includes('--resume') && !restarted.args.includes('--effort'), `Default, yet the next chat started with ${restarted.args.join(' ')}`);
      await waitFor('the fifth turn to end', () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length === 5, 20_000);
      assert((await pickerEffort(ctx)) === '', `the picker says ${await pickerEffort(ctx)} after the turn at Default`);
    },
  },
  {
    name: 'picker-escape-opens-no-tooltip',
    prompt: 'E2E close a picker with Escape and get no tooltip',
    async run(ctx) {
      // SA-303: Escape put the focus back on the chip, and that focus opened the chip's tooltip, which stayed until the
      // next key or click. It sat where the list had been, and once the page moved the chip under it (a reply ending),
      // over the chip itself, so a click on the chip landed on the tooltip.
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const delay = await tooltipDelay(frame);
      const keys = ctx.page.keyboard;
      // Opened with a click, twice (Chromium marks the focus Escape puts back as keyboard focus from the second time
      // on), then with Space from the keyboard.
      for (const how of ['click', 'click again', 'Space']) {
        const at = Date.now();
        if (how === 'Space') await keys.press('Space');
        else await openChatPicker(frame, 'effort');
        await waitFor(`the effort list to open (${how})`, () => frame.$eval('#chat-pick-menu', (m) => !m.hidden), 5_000);
        await waitForKeyboard(ctx, () => transcript(ctx), `the transcript to have the keyboard (${how})`, at);
        await keys.press('Escape');
        await waitFor(`the effort list to close on Escape (${how})`, () => frame.$eval('#chat-pick-menu', (m) => m.hidden), 5_000);
        assert(await frame.evaluate(() => document.activeElement?.id === 'chat-effort'), `Escape did not put the focus back on the chip (${how})`);
        await new Promise((r) => setTimeout(r, delay + 500));
        const after = await tooltipState(frame);
        assert(!after.open, `Escape left the focus on the chip with its tooltip open (${how}): ${JSON.stringify(after)}`);
      }
      // Moving the focus with the keyboard still opens one: Shift+Tab to the model chip.
      await keys.press('Shift+Tab');
      assert(await frame.evaluate(() => document.activeElement?.id === 'chat-model'), 'Shift+Tab did not go to the model chip');
      const want = await frame.$eval('#chat-model', (b) => b.dataset.tip);
      await waitFor('the model chip to show its tooltip for the focus', async () => {
        const s = await tooltipState(frame);
        return s.open && s.text === want;
      }, delay + 5_000, 50);
      // Its chip moving from under it closes it, with no scroll, as a redraw around it would.
      await frame.evaluate(() => (document.getElementById('chat-model').style.marginLeft = '40px'));
      try {
        await waitFor('the tooltip to close once its chip moved', async () => !(await tooltipState(frame)).open, 2_000, 50);
      } finally {
        await frame.evaluate(() => (document.getElementById('chat-model').style.marginLeft = ''));
      }
    },
  },
  {
    name: 'effort-default-returns-to-settings',
    prompt: "E2E Default on the effort chip goes back to the settings' level",
    async run(ctx) {
      // SA-242: Claude Code takes `effortLevel: null` as the model's own default, not its settings' level. The
      // stand-in does the same (medium), so only a process restarted with no --effort runs at the settings' low.
      await withProjectSettings(
        ctx,
        async () => {
          const records = () =>
            logText(ctx.s, ctx.id)
              .split('\n')
              .flatMap((l) => {
                try {
                  return [JSON.parse(l)];
                } catch {
                  return [];
                }
              })
              .filter((r) => r.type === 'assistant');
          const turnEnds = () => events(ctx.s, ctx.id).filter((e) => e.event === 'turn-end').length;
          const starts = () => events(ctx.s, ctx.id).filter((e) => e.event === 'start');
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          await send(frame, "Say hello at the settings' effort, quick reply.");
          const first = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
          assert(!first.args.includes('--effort'), `Default, yet started with ${first.args.join(' ')}`);
          await waitFor('the first turn to end', () => turnEnds() === 1, 20_000);
          await waitFor('the reply at the settings effort', () => records().at(-1)?.effort === 'low', 10_000);
          // A level picked between turns goes to the running process.
          await pickChatOption(await transcript(ctx), 'effort', 'high');
          await waitEvent(ctx.s, ctx.id, 'effort-set', (e) => e.effort === 'high', 5_000);
          await send(await transcript(ctx), 'Say hello at high effort, quick reply.');
          await waitFor('the second turn to end', () => turnEnds() === 2, 20_000);
          await waitFor('the reply at high effort', () => records().at(-1)?.effort === 'high', 10_000);
          await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
          // Default: the process is restarted with no --effort, and the next reply runs at the settings' level again.
          await pickChatOption(await transcript(ctx), 'effort', '');
          await waitEvent(ctx.s, ctx.id, 'exit', undefined, 10_000);
          await send(await transcript(ctx), "Say hello at the settings' effort again, quick reply.");
          const second = await waitFor('a second claude process', () => starts()[1], 15_000);
          assert(second.args.includes('--resume') && !second.args.includes('--effort'), `the next chat started with ${second.args.join(' ')}`);
          await waitFor('the third turn to end', () => turnEnds() === 3, 20_000);
          await waitFor('the reply back at the settings effort', () => records().at(-1)?.effort === 'low', 10_000).catch(() =>
            assert(false, `the last reply ran at ${records().at(-1)?.effort}, not the settings' low`),
          );
          assert(!events(ctx.s, ctx.id).some((e) => e.event === 'effort-set' && e.effort === null), 'Default sent effortLevel null');
          assert(starts().length === 2, `${starts().length} claude processes, not 2`);
          assert((await pickerEffort(ctx)) === '', `the picker says ${await pickerEffort(ctx)} after the turn at Default`);
        },
        { effortLevel: 'low' },
      );
    },
  },
  {
    name: 'new-session-chat-effort',
    prompt: 'E2E new session in a chat tab at a picked effort',
    async run(ctx) {
      const since = eventMark(ctx);
      await openCommandPalette(ctx.page);
      await ctx.page.keyboard.type(NEW_CHAT_TITLE);
      const row = ctx.page.locator('.quick-input-list .monaco-list-row', { hasText: NEW_CHAT_TITLE }).first();
      await row.waitFor({ state: 'visible', timeout: 10_000 });
      await row.click();
      const frame = await newSessionTab(ctx);
      // A new session has no level of its own yet: Default, with nothing marked.
      assert((await chatPicker(frame, 'effort')).value === '', 'a new session does not show Default');
      const options = await effortOptions(frame);
      assert(!options.some((o) => /last used/.test(o)), `a new session marks a level: ${JSON.stringify(options)}`);
      await pickChatOption(frame, 'effort', 'max');
      const text = 'Start a new session at max effort, quick reply.';
      await send(frame, text);
      const start = await waitFor('a claude process with no --resume', () => events(ctx.s).find((e) => e.i >= since && e.event === 'start'), 15_000);
      assert(!start.args.includes('--resume'), `started with --resume: ${start.args.join(' ')}`);
      assert(argAfter(start.args, '--effort') === 'max', `the first turn did not start at max: ${start.args.join(' ')}`);
      assert(!events(ctx.s, start.session).some((e) => e.event === 'effort-set'), 'an effort request for a process started at it');
      const made = { ...ctx, id: start.session, title: text };
      await waitFor('the tab to become the new session', () => frameWith(ctx.page, `body[data-session="claude:${made.id}"] #composer`, 'the new session tab', 1_000).then(Boolean, () => false), 20_000, 300);
      await waitFor('the first reply at max effort in the log', () => logText(ctx.s, made.id).includes('"effort":"max"'), 20_000);
      await waitFor('the chat to be ready', async () => /^Ready/.test(await chatState(made)), 20_000);
      assert((await pickerEffort(made)) === 'max', `the picker says ${await pickerEffort(made)} once the tab is the session's`);
    },
  },
  {
    name: 'chat-pickers-keyboard',
    prompt: 'E2E pick the mode, model and effort with the keyboard',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      const keys = ctx.page.keyboard;
      const focused = () => frame.evaluate(() => ({ id: document.activeElement?.id || '', value: document.activeElement?.dataset?.value }));
      const menuOpen = () => frame.$eval('#chat-pick-menu', (m) => !m.hidden);
      // The chips are as wide as their short names, side by side on one line.
      const chips = await frame.$$eval('.chat-pick', (bs) => bs.map((b) => ({ id: b.id, top: Math.round(b.getBoundingClientRect().top), width: b.getBoundingClientRect().width })));
      assert(chips.length === 3 && chips.every((c) => c.top === chips[0].top && c.width < 200), `the chips are not compact and on one line: ${JSON.stringify(chips)}`);
      // Mode: Enter opens the list on the mode shown; ArrowDown and Enter pick the next; the focus goes back to the chip.
      await frame.focus('#chat-mode');
      await keys.press('Enter');
      await waitFor('the mode list to open', menuOpen, 5_000);
      assert((await frame.$eval('#chat-mode', (b) => b.getAttribute('aria-expanded'))) === 'true', 'the chip does not say its list is open');
      assert((await frame.$eval('#chat-pick-menu', (m) => `${m.getAttribute('role')}:${m.getAttribute('aria-label')}`)) === 'listbox:Permission mode', 'the list is not named');
      assert((await focused()).value === 'ask', `the focus is on ${JSON.stringify(await focused())}, not the mode shown`);
      await keys.press('ArrowDown');
      assert((await focused()).value === 'acceptEdits', `ArrowDown went to ${JSON.stringify(await focused())}`);
      await keys.press('Enter');
      await waitFor('the mode list to close', async () => !(await menuOpen()), 5_000);
      assert((await focused()).id === 'chat-mode', `the focus went to ${JSON.stringify(await focused())}, not the chip`);
      await waitFor('the chip to show Accept edits', async () => (await chatPicker(frame, 'mode')).name === 'Permission mode: Accept edits', 5_000);
      // Model: ArrowDown opens it too, on the session's own model; two down is Sonnet.
      await frame.focus('#chat-model');
      await keys.press('ArrowDown');
      await waitFor('the model list to open', menuOpen, 5_000);
      assert((await focused()).value === 'claude-stand-in', `the focus is on ${JSON.stringify(await focused())}, not the session's model`);
      await keys.press('ArrowDown');
      await keys.press('ArrowDown');
      await keys.press('Enter');
      await waitFor('the chip to show Sonnet', async () => (await chatPicker(frame, 'model')).name === 'Model: Sonnet', 5_000);
      assert((await focused()).id === 'chat-model', `the focus went to ${JSON.stringify(await focused())}, not the chip`);
      // Effort: Space opens it; Escape closes it with nothing picked; then Home, ArrowDown and Enter pick low.
      await frame.focus('#chat-effort');
      await keys.press('Space');
      await waitFor('the effort list to open', menuOpen, 5_000);
      await keys.press('Escape');
      await waitFor('the effort list to close on Escape', async () => !(await menuOpen()), 5_000);
      assert((await focused()).id === 'chat-effort' && (await chatPicker(frame, 'effort')).value === '', 'Escape picked something or lost the focus');
      await keys.press('Space');
      await waitFor('the effort list to open again', menuOpen, 5_000);
      await keys.press('End');
      assert((await focused()).value === 'max', `End went to ${JSON.stringify(await focused())}`);
      await keys.press('Home');
      await keys.press('ArrowDown');
      await keys.press('Enter');
      await waitFor('the chip to show Low', async () => (await chatPicker(frame, 'effort')).name === 'Effort: Low', 5_000);
      // Tab closes an open list with nothing picked, and carries on from its chip, out of the list.
      await keys.press('Enter');
      await waitFor('the effort list to open on Enter', menuOpen, 5_000);
      await keys.press('Tab');
      await waitFor('the effort list to close on Tab', async () => !(await menuOpen()), 5_000);
      const afterTab = await frame.evaluate(() => {
        const a = document.activeElement;
        return { body: !a || a === document.body, inList: !!a && !!a.closest('#chat-pick-menu') };
      });
      assert(!afterTab.body && !afterTab.inList, `Tab left the focus ${afterTab.body ? 'lost' : 'in the closed list'}`);
      assert((await frame.$eval('#chat-effort', (b) => b.getAttribute('aria-expanded'))) === 'false', 'the chip still says its list is open after Tab');
      assert((await chatPicker(frame, 'effort')).value === 'low', 'Tab picked something');
      // The focus moving to the message box with no click closes the list too. Edit on a queued message does that: the
      // extension puts the message back in the box with the focus (chatRestore), which is sent here as it sends it.
      await frame.focus('#chat-mode');
      await keys.press('ArrowDown');
      await waitFor('the mode list to open on ArrowDown', menuOpen, 5_000);
      const back = 'Back in the box from the queue.';
      await frame.evaluate((text) => window.postMessage({ type: 'chatRestore', text, focus: true }, '*'), back);
      await waitFor('the message back in the box', async () => (await composerText(ctx)) === back, 5_000);
      await waitFor('the list to close as the box takes the focus', async () => !(await menuOpen()), 5_000);
      assert((await focused()).id === 'composer-input', `the focus went to ${JSON.stringify(await focused())}, not the box`);
      assert((await frame.$eval('#chat-mode', (b) => b.getAttribute('aria-expanded'))) === 'false', 'the chip still says its list is open after the box took the focus');
      await frame.fill('#composer-input', '');
      // A click outside closes an open list.
      await frame.click('#chat-mode');
      await waitFor('the mode list to open on a click', menuOpen, 5_000);
      await frame.click('#composer-status');
      await waitFor('the list to close on a click outside', async () => !(await menuOpen()), 5_000);
      assert((await frame.$eval('#chat-mode', (b) => b.getAttribute('aria-expanded'))) === 'false', 'the chip still says its list is open');
      // What was picked is what the chat starts with.
      await send(frame, 'Say hello with what the keyboard picked, quick reply.');
      const start = await waitEvent(ctx.s, ctx.id, 'start', undefined, 10_000);
      const got = ['--permission-mode', '--model', '--effort'].map((f) => argAfter(start.args, f));
      assert(JSON.stringify(got) === JSON.stringify(['acceptEdits', 'sonnet', 'low']), `the chat started with ${start.args.join(' ')}`);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
    },
  },
  {
    name: 'chat-layout-wide',
    prompt: 'E2E the Chat here pickers in the box, wide',
    async run(ctx) {
      await chatHere(await openTranscript(ctx));
      // Enter sends, as before; once the reply is in, the status row says Ready, with End chat and Remote Control.
      await send(await transcript(ctx), 'Say hello for the wide layout, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor('the chat to say Ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
      // The page may have been drawn anew for the reply: look the frame up again.
      const frame = await transcript(ctx);
      let wide;
      await waitFor('the wide layout', async () => {
        wide = await composerLayout(ctx, 700);
        return wide.composer === 700 && wide.barButtons.includes('chat-end');
      }, 5_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(wide)}`);
      });
      const at = (what) => `${what}: ${JSON.stringify(wide)}`;
      // The three chips are in the box, on the row below the text, left of Send and ⌃; the text has the box's width.
      assert(wide.chips.map((c) => c.id).join() === 'chat-mode,chat-model,chat-effort', at('not the three chips'));
      assert(wide.chipsInBox && wide.chipsLeftOfSend && wide.toolsOneRow && wide.toolsInBox, at('the chips are not in a row inside the box, left of Send'));
      assert(wide.inputAbove && wide.inputWide, at('the text is not on its own full-width line above the chips'));
      // Wide, each chip shows its name and ▾, nothing cut, and Send its label.
      assert(wide.chips.every((c) => c.label && c.caret && !c.cut), at('a chip lost its name or ▾, or is cut'));
      assert(wide.send.text === 'Send' && wide.send.width > 50, at('Send lost its label'));
      // The status row: above the box, one line, the state then the buttons, nothing outside it.
      assert(wide.barShown && wide.barAboveBox && wide.barOneLine && wide.barRowInside, at('the status row is not one line above the box'));
      assert(JSON.stringify(wide.barButtons) === JSON.stringify(['chat-remote', 'chat-end']), at('the row does not hold Remote Control and End chat'));
      assert(wide.state.oneLine && wide.state.title === wide.state.text, at('the state is not one line with its text as the tooltip'));
      assert(wide.noSpill, at('something spills out of the message box'));
      // Tab from the text reaches the chips first.
      await frame.focus('#composer-input');
      await ctx.page.keyboard.press('Tab');
      const next = await frame.evaluate(() => document.activeElement?.id || '');
      assert(next === 'chat-mode', `Tab from the text went to "${next}", not the permission chip`);
      // The pickers' list, the Send ⌃ menu and the / menu open over the box, inside its edges.
      await openChatPicker(frame, 'effort');
      const list = await menuOverBox(ctx, '#chat-pick-menu');
      const effortLeft = await frame.$eval('#chat-effort', (b) => Math.round(b.getBoundingClientRect().left));
      assert(list.above && list.inside && Math.abs(list.left - effortLeft) <= 2, `the effort list is not above the box from its chip (${effortLeft}): ${JSON.stringify(list)}`);
      await ctx.page.keyboard.press('Escape');
      await waitFor('the effort list to close', () => frame.$eval('#chat-pick-menu', (m) => m.hidden), 5_000);
      await frame.click('#composer-more');
      await frame.waitForSelector('#composer-menu:not([hidden])', { timeout: 5_000 });
      const sendMenu = await menuOverBox(ctx, '#composer-menu');
      assert(sendMenu.above && sendMenu.inside, `the Send ⌃ menu is not above the box: ${JSON.stringify(sendMenu)}`);
      await frame.click('#composer-more');
      await frame.waitForSelector('#composer-menu', { state: 'hidden', timeout: 5_000 });
      await frame.fill('#composer-input', '/');
      await frame.waitForSelector('#slash-menu:not([hidden])', { timeout: 10_000 });
      const slash = await menuOverBox(ctx, '#slash-menu');
      assert(slash.above && slash.inside && slash.height > 20, `the / menu is not above the box: ${JSON.stringify(slash)}`);
      await frame.fill('#composer-input', '');
    },
  },
  {
    name: 'chat-layout-narrow',
    prompt: 'E2E the Chat here pickers in the box, narrow',
    async run(ctx) {
      let frame = await openTranscript(ctx);
      await chatHere(frame);
      // Another target, with no chat running: the chips and the status row go, and the box is the text and Send on
      // one row, as for any target but Chat here.
      await frame.click('#composer-more');
      await frame.click('#composer-menu [data-target="claude"]');
      if (await frame.$eval('#composer-menu', (m) => !m.hidden)) await frame.click('#composer-more');
      await waitFor('the status row and the chips to hide', () => frame.evaluate(() => document.getElementById('chat-bar').hidden && document.getElementById('chat-pickers').hidden), 5_000);
      const other = await frame.evaluate(() => {
        const input = document.getElementById('composer-input').getBoundingClientRect();
        const send = document.getElementById('composer-send').getBoundingClientRect();
        return { overlap: input.top < send.bottom && send.top < input.bottom, beside: input.right <= send.left, boxClass: document.querySelector('.composer-box').className };
      });
      assert(other.overlap && other.beside && !/has-pickers/.test(other.boxClass), `with another target the box is not the text and Send on one row: ${JSON.stringify(other)}`);
      await chatHere(frame);
      await send(frame, 'Say hello for the narrow layout, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      await waitFor('the chat to say Ready', async () => /^Ready/.test(await chatState(ctx)), 10_000);
      frame = await transcript(ctx);
      const check = (l, what) => {
        const at = `${what} at ${l.composer} px: ${JSON.stringify(l)}`;
        assert(l.chips.length === 3 && l.chipsInBox && l.chipsLeftOfSend && l.toolsOneRow && l.toolsInBox, `the chips and Send are not one row inside the box, ${at}`);
        assert(l.inputAbove && l.inputWide, `the text is not on its own line above the chips, ${at}`);
        assert(l.barShown && l.barAboveBox && l.barOneLine && l.barRowInside && l.state.oneLine, `the status row is not one line, ${at}`);
        assert(l.state.title === l.state.text, `the state's tooltip is not its text, ${at}`);
        assert(l.noSpill, `something spills out of the message box, ${at}`);
        // The value is always in the chip's tooltip and accessible name, whatever the chip shows.
        assert(l.chips.every((c) => /^[^:]+: \S/.test(c.name) && c.title.startsWith(c.name)), `a chip's name or tooltip lost its value, ${at}`);
      };
      // A split editor's width: the chips drop their ▾ and keep their names, Send its label.
      let mid;
      await waitFor('the middle layout', async () => {
        mid = await composerLayout(ctx, 480);
        return mid.composer === 480 && mid.chips.every((c) => !c.caret);
      }, 5_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(mid)}`);
      });
      check(mid, 'the middle layout');
      assert(mid.chips.every((c) => c.label) && mid.send.text === 'Send' && mid.send.width > 50, `the chips lost their names or Send its label at 480 px: ${JSON.stringify(mid)}`);
      // The narrowest: icons only, for the chips and for Send, still one row with nothing cut off.
      let narrow;
      await waitFor('the narrow layout', async () => {
        narrow = await composerLayout(ctx, 320);
        return narrow.composer === 320 && narrow.chips.every((c) => !c.label && !c.caret);
      }, 5_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(narrow)}`);
      });
      check(narrow, 'the narrow layout');
      assert(narrow.chips.every((c) => c.width < 40), `a chip is more than its icon at 320 px: ${JSON.stringify(narrow)}`);
      assert(narrow.send.width < 40 && narrow.send.text === 'Send', `Send is not its icon (still named Send) at 320 px: ${JSON.stringify(narrow)}`);
      // A chip still opens its list at that width, above the box and inside it.
      await openChatPicker(frame, 'model');
      const list = await menuOverBox(ctx, '#chat-pick-menu');
      assert(list.above && list.inside, `the model list at 320 px: ${JSON.stringify(list)}`);
      await ctx.page.keyboard.press('Escape');
      await waitFor('the model list to close', () => frame.$eval('#chat-pick-menu', (m) => m.hidden), 5_000);
    },
  },
  {
    name: 'chat-status-icon-buttons',
    prompt: 'E2E Remote Control and End chat as icon buttons',
    async run(ctx) {
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Say hello before the icon buttons, quick reply.');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 15_000);
      const f = await transcript(ctx);
      const rc = f.locator('#chat-bar').getByRole('button', { name: 'Remote Control', exact: true });
      const end = f.locator('#chat-bar').getByRole('button', { name: 'End chat', exact: true });
      await end.waitFor({ state: 'visible', timeout: 10_000 });
      await rc.waitFor({ state: 'visible', timeout: 5_000 });
      const look = async (l) => l.evaluate((b) => ({ id: b.id, text: b.textContent.trim(), title: b.dataset.tip || '', pressed: b.getAttribute('aria-pressed'), width: Math.round(b.getBoundingClientRect().width) }));
      const r = await look(rc);
      const e = await look(end);
      assert(r.id === 'chat-remote' && !r.text && r.width < 40 && r.pressed === 'false' && /^Turn on Remote Control/.test(r.title), `Remote Control: ${JSON.stringify(r)}`);
      assert(e.id === 'chat-end' && !e.text && e.width < 40 && /^End chat: closes the Claude Code process/.test(e.title), `End chat: ${JSON.stringify(e)}`);
      // Found by its name, End chat ends the chat.
      await end.click();
      await waitEvent(ctx.s, ctx.id, 'stdin-end', undefined, 10_000);
      await end.waitFor({ state: 'hidden', timeout: 10_000 });
    },
  },
  {
    name: 'chat-picker-unlisted-mode',
    prompt: "E2E a mode Claude Code's settings give that the picker cannot set",
    async run(ctx) {
      await withProjectSettings(
        ctx,
        async () => {
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          // dontAsk has no entry of its own: the chip shows it by its CLI name, as Claude Code's default.
          const chip = await chatPicker(frame, 'mode');
          assert(chip.value === 'dontAsk' && chip.label === 'dontAsk' && chip.name === 'Permission mode: dontAsk', `the mode chip reads ${JSON.stringify(chip)}`);
          assert((await chatPickerText(frame, 'mode')) === 'dontAsk (Claude Code default)', `the mode tooltip reads ${await chatPickerText(frame, 'mode')}`);
          // In the list: shown checked, greyed out, and not pickable; the picker's own modes still are.
          const entries = await chatPickerEntries(frame, 'mode');
          const unlisted = entries.find((e) => e.value === 'dontAsk');
          assert(unlisted && unlisted.selected && unlisted.disabled, `the list shows dontAsk as ${JSON.stringify(unlisted)}`);
          assert(entries.filter((e) => e.value !== 'dontAsk').every((e) => !e.disabled), `another mode cannot be picked: ${JSON.stringify(entries)}`);
          const looks = await (async () => {
            await frame.click('#chat-mode');
            await waitFor('the mode list to open', () => frame.$eval('#chat-pick-menu', (m) => !m.hidden), 5_000);
            const got = await frame.$eval('#chat-pick-menu button[data-value="dontAsk"]', (b) => ({ aria: b.getAttribute('aria-disabled'), opacity: Number(getComputedStyle(b).opacity) }));
            // The keys pass over it: End and Home land on the modes that can be picked.
            await ctx.page.keyboard.press('Home');
            got.home = await frame.evaluate(() => document.activeElement?.dataset?.value);
            await ctx.page.keyboard.press('End');
            got.end = await frame.evaluate(() => document.activeElement?.dataset?.value);
            // A click on it picks nothing and leaves the list open.
            await frame.click('#chat-pick-menu button[data-value="dontAsk"]', { force: true });
            got.stillOpen = await frame.$eval('#chat-pick-menu', (m) => !m.hidden);
            return got;
          })();
          assert(looks.aria === 'true' && looks.opacity < 1, `dontAsk is not shown greyed out: ${JSON.stringify(looks)}`);
          assert(looks.home !== 'dontAsk' && looks.end !== 'dontAsk' && looks.home && looks.end, `the keys landed on ${JSON.stringify(looks)}`);
          assert(looks.stillOpen && (await chatPicker(frame, 'mode')).value === 'dontAsk', 'a click on dontAsk picked it or closed the list');
          // Picking one of the picker's own modes takes dontAsk out of the list.
          await frame.click('#chat-pick-menu button[data-value="plan"]');
          await waitFor('the chip to show Plan', async () => (await chatPicker(frame, 'mode')).value === 'plan', 5_000);
          const after = (await chatPickerEntries(frame, 'mode')).map((e) => e.value);
          assert(!after.includes('dontAsk'), `dontAsk is still in the list: ${JSON.stringify(after)}`);
        },
        { permissions: { defaultMode: 'dontAsk' } },
      );
    },
  },
  {
    name: 'waiting-message-queue-button',
    prompt: 'E2E queue with the button while the ended chat finishes',
    async run(ctx) {
      const text = 'Queued with the button for the new chat.';
      await endMidReply(ctx);
      await waitFor('the Send button to read Queue', async () => (await sendLabel(ctx)) === 'Queue', 5_000);
      await sendWhileFinishing(ctx, text, { button: true });
      await waitFor('the chat bar to say the message starts a new chat', async () => /Your message starts a new chat after it/.test(await chatState(ctx)), 5_000);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      await newChatGets(ctx, [text]);
    },
  },
  {
    name: 'waiting-message-stop',
    prompt: 'E2E stop the finishing reply with a message waiting',
    async run(ctx) {
      const text = 'Sent once the stopped chat is gone.';
      await endMidReply(ctx);
      await sendWhileFinishing(ctx, text);
      const stoppedAt = Date.now();
      await click(ctx, '#chat-stop');
      await waitEvent(ctx.s, ctx.id, 'interrupt', undefined, 5_000);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'interrupted', 5_000);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-end' && e.how === 'completed'), 'the reply ran to the end after Stop');
      await newChatGets(ctx, [text]);
      // At once: the new chat gets the message within a couple of seconds of Stop (a new process takes about one to
      // start). The reply is held and never released, so it would never finish by itself.
      const got = events(ctx.s, ctx.id).find((e) => e.event === 'turn-start' && e.text === text);
      const took = got.t - stoppedAt;
      assert(took < 2_500, `the new chat got the message ${took} ms after Stop, not at once`);
    },
  },
  {
    name: 'waiting-message-after-reply-before-exit',
    prompt: 'E2E send after the reply ends, before the chat process exits',
    async run(ctx) {
      const text = 'Sent once the lingering chat has gone.';
      // "lingering": the stand-in stays up for a few seconds after the reply, so the gap can be looked at.
      await endMidReply(ctx, 'Tell me twelve lines, lingering.');
      // The gap is short (the extension kills a process 3 s after its stdin closed), so no waiting on anything else.
      await waitFor('the chat bar to stop saying the reply is finishing', async () => !/finishing/.test(await chatState(ctx)), 15_000);
      const frame = await transcript(ctx);
      await send(frame, text);
      await waitFor('the chat bar to say the message starts a new chat once the ended one has stopped', async () => /Your message starts a new chat once the ended one has stopped/.test(await chatState(ctx)), 5_000);
      assert((await sendLabel(ctx)) === 'Queue', `the Send button reads "${await sendLabel(ctx)}", not Queue`);
      const shown = await waitingShown(ctx);
      assert(shown.length === 1 && shown[0].includes(text) && shown[0].includes(WAITING_PILL), `the waiting message shows as ${JSON.stringify(shown)}`);
      const ev = events(ctx.s, ctx.id);
      assert(ev.some((e) => e.event === 'turn-end' && e.how === 'completed'), 'the reply had not ended in the gap');
      assert(!ev.some((e) => e.event === 'exit'), 'the chat process exited before the gap could be checked');
      await newChatGets(ctx, [text]);
    },
  },
  {
    name: 'waiting-message-below-denied-card',
    prompt: 'E2E end the chat at a permission card, then send',
    async run(ctx) {
      const text = 'A message after the denied card.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Run a command that needs permission, slowly.');
      await waitEvent(ctx.s, ctx.id, 'permission-asked');
      await (await transcript(ctx)).waitForSelector('#chat-live .chat-permission.active button[data-perm="allow"]', { timeout: 10_000 });
      await click(ctx, '#chat-end');
      const answer = await waitEvent(ctx.s, ctx.id, 'permission-answered', undefined, 5_000);
      assert(answer.behavior === 'deny', `ending the chat answered the card with "${answer.behavior}", not deny`);
      await waitFor('the chat bar to say the reply is finishing', async () => /Chat ended: Claude is finishing/.test(await chatState(ctx)), 5_000);
      await sendWhileFinishing(ctx, text);
      const page = await (await transcript(ctx)).evaluate(() => {
        const live = document.getElementById('chat-live');
        const card = live.querySelector('.chat-permission');
        const waiting = live.querySelector('.chat-pending.waiting');
        return {
          card: !!card,
          denied: !!card?.querySelector('.perm-outcome.denied') && /Denied/.test(card.textContent || ''),
          active: !!card?.classList.contains('active'),
          buttons: live.querySelectorAll('button[data-perm]').length,
          below: !!(card && waiting && card.compareDocumentPosition(waiting) & Node.DOCUMENT_POSITION_FOLLOWING),
        };
      });
      assert(page.card, 'the permission card is gone');
      assert(page.denied && !page.active, 'the card does not show as denied');
      assert(page.buttons === 0, 'the denied card still has Allow and Deny buttons');
      assert(page.below, 'the waiting message is not below the card');
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      await newChatGets(ctx, [text]);
    },
  },
  {
    name: 'waiting-message-tab-closed',
    prompt: 'E2E close the tab with a message waiting',
    async run(ctx) {
      const text = 'Never to be sent: the tab closes first.';
      await endMidReply(ctx);
      await sendWhileFinishing(ctx, text);
      const t = tab(ctx);
      await t.hover();
      await t.locator('.tab-actions .action-label').first().click();
      await waitFor('the transcript tab to close', async () => (await t.count()) === 0, 5_000);
      await releaseReply(ctx);
      await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.how === 'completed', 30_000);
      await waitEvent(ctx.s, ctx.id, 'exit');
      await neverSent(ctx, text);
    },
  },
  letGoWhileWaiting({ name: 'waiting-message-sidebar-resume-wait', prompt: 'E2E waiting, sidebar Resume, wait', from: 'sidebar', open: 'resume', choice: 'wait' }),
  letGoWhileWaiting({ name: 'waiting-message-sidebar-resume-stop', prompt: 'E2E waiting, sidebar Resume, stop', from: 'sidebar', open: 'resume', choice: 'stop' }),
  letGoWhileWaiting({ name: 'waiting-message-sidebar-open-chat-wait', prompt: 'E2E waiting, sidebar Open in chat, wait', from: 'sidebar', open: 'chat', choice: 'wait' }),
  letGoWhileWaiting({ name: 'waiting-message-sidebar-open-chat-stop', prompt: 'E2E waiting, sidebar Open in chat, stop', from: 'sidebar', open: 'chat', choice: 'stop' }),
  letGoWhileWaiting({ name: 'waiting-message-topbar-resume-wait', prompt: 'E2E waiting, top bar Resume, wait', from: 'topbar', open: 'resume', choice: 'wait' }),
  letGoWhileWaiting({ name: 'waiting-message-topbar-resume-stop', prompt: 'E2E waiting, top bar Resume, stop', from: 'topbar', open: 'resume', choice: 'stop' }),
  letGoWhileWaiting({ name: 'waiting-message-topbar-open-chat-wait', prompt: 'E2E waiting, top bar Open in chat, wait', from: 'topbar', open: 'chat', choice: 'wait' }),
  letGoWhileWaiting({ name: 'waiting-message-topbar-open-chat-stop', prompt: 'E2E waiting, top bar Open in chat, stop', from: 'topbar', open: 'chat', choice: 'stop' }),
  {
    name: 'queued-not-waiting',
    prompt: 'E2E queue a message in a running chat',
    async run(ctx) {
      const text = 'A follow-up while it replies.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);
      await send(frame, 'Tell me twelve lines.');
      await midReply(ctx);
      await send(await transcript(ctx), text);
      const pills = async () =>
        (await transcript(ctx)).$$eval('#chat-live .chat-pending.user', (els) => els.map((el) => ({ text: el.textContent || '', waiting: el.classList.contains('waiting') })));
      await waitFor(`"${text}" to show as queued`, async () => (await pills()).some((p) => p.text.includes(text) && /queued/.test(p.text)), 5_000);
      const mine = (await pills()).filter((p) => p.text.includes(text));
      assert(mine.every((p) => !p.waiting && !p.text.includes(WAITING_PILL)), 'a message in a running chat shows as waiting for an ended one');
      assert(!/new chat/.test(await chatState(ctx)), 'the chat bar says a new chat starts');
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === text, 30_000);
      assert(events(ctx.s, ctx.id).filter((e) => e.event === 'start').length === 1, 'the queued message started a new chat');
    },
  },
  {
    name: 'send-before-taken-kept-and-queued',
    prompt: 'E2E type while the message before is being taken',
    async run(ctx) {
      const first = 'Tell me twelve lines.';
      const second = 'Typed while the first was being taken.';
      const third = 'Sent before the second was taken.';
      const draft = 'Half typed, not sub';
      const frame = await openTranscript(ctx);
      await chatHere(frame);

      // The first message is taken, but the page has not heard so yet: the box still holds it.
      await holdSent(ctx);
      await send(await transcript(ctx), first);
      await waitFor('the extension to take the first message', async () => (await heldSent(ctx)) === 1, 15_000);
      assert((await composerText(ctx)) === first, `the box holds "${await composerText(ctx)}" before the first was taken`);
      // Enter again on the same text: it is on its way, so nothing is queued and nothing goes twice.
      await (await transcript(ctx)).press('#composer-input', 'Enter');
      assert(!(await composerNote(ctx)), `Enter on the text being sent shows "${await composerNote(ctx)}"`);
      // Text typed in the gap, not sent, stays in the box when the first is taken.
      await (await transcript(ctx)).fill('#composer-input', second);
      assert((await releaseSent(ctx)) === 1, 'no sent message was held for the first');
      assert((await composerText(ctx)) === second, `the box holds "${await composerText(ctx)}" after the first was taken, not the text typed meanwhile`);
      assert(!(await composerNote(ctx)), `a note shows after the first was taken: "${await composerNote(ctx)}"`);

      // The second is sent, and a third with Enter before the second is taken: the third waits as a queued bubble, with
      // the note saying why, and leaves the box to what is typed next. Once the second is taken the third goes as it was
      // at Enter, and the text typed since stays in the box, unsent (SA-703).
      await holdSent(ctx);
      await (await transcript(ctx)).press('#composer-input', 'Enter');
      await waitFor('the extension to take the second message', async () => (await heldSent(ctx)) === 1, 15_000);
      await send(await transcript(ctx), third);
      await waitFor('the note to say the third waits for the second', async () => /Sends once the message before it is taken/.test(await composerNote(ctx)), 5_000);
      assert(JSON.stringify(await waitingInPage(ctx)) === JSON.stringify([third]), `waiting in the page: ${JSON.stringify(await waitingInPage(ctx))}`);
      assert((await composerText(ctx)) === '', `the box holds "${await composerText(ctx)}" while the third waits`);
      await (await transcript(ctx)).locator('#composer-input').pressSequentially(draft);
      assert((await heldSent(ctx)) === 1, 'the third was sent before the second was taken');
      assert((await releaseSent(ctx)) === 1, 'no sent message was held for the second');
      await waitFor('the third to go, taking its bubble and the note away', async () => !(await waitingInPage(ctx)).length && !(await composerNote(ctx)), 5_000);
      assert((await composerText(ctx)) === draft, `the box holds "${await composerText(ctx)}" after the third went, not the draft`);

      // Claude gets each message once, in order.
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === third, 45_000);
      const turns = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').map((e) => e.text);
      assert(JSON.stringify(turns) === JSON.stringify([first, second, third]), `the turns were ${JSON.stringify(turns)}`);
      assert((await composerText(ctx)) === draft, 'the draft left the box');
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    // SA-703: nothing is lost when what was queued behind a send not taken yet cannot go.
    name: 'send-before-taken-refused-and-stopped',
    prompt: 'E2E a message waits behind one that is refused, then stopped',
    async run(ctx) {
      const waiting = 'Waits behind a refused one.';
      const draft = 'Typed after it.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);

      // The first is refused (/clear here): it, the waiting one with its image, and the draft are all in the box.
      await holdSent(ctx);
      await send(await transcript(ctx), '/clear');
      await waitFor('the extension to refuse /clear', async () => (await heldSent(ctx)) === 1, 15_000);
      await (await transcript(ctx)).fill('#composer-input', waiting);
      await giveImages(await transcript(ctx), [{ name: 'a.png', type: 'image/png', data: PNG }]);
      await waitFor('the thumbnail', async () => (await thumbnails(ctx)).length === 1, 5_000);
      await (await transcript(ctx)).press('#composer-input', 'Enter');
      await waitFor('it to wait with its image', async () => /Waits behind a refused one\..*1 image/.test((await waitingInPage(ctx))[0] || ''), 5_000);
      assert((await thumbnails(ctx)).length === 0, 'its image is still in the box');
      await (await transcript(ctx)).fill('#composer-input', draft);
      assert((await releaseSent(ctx)) === 1, 'no sendFailed was held for /clear');
      await waitFor('all three back in the box', async () => (await composerText(ctx)) === `/clear\n\n${waiting}\n\n${draft}`, 5_000);
      assert((await thumbnails(ctx)).length === 1, 'the image did not come back');
      assert(!(await waitingInPage(ctx)).length && /^Not sent/.test(await composerNote(ctx)), `the note says "${await composerNote(ctx)}"`);
      assert(!events(ctx.s, ctx.id).some((e) => e.event === 'turn-start'), 'a message was sent');
      await (await transcript(ctx)).click('#composer-images button[data-remove-image]');

      // Stop while one waits in the page behind one the extension has queued: both come back, in order, before the draft.
      await send(await transcript(ctx), HELD_REPLY);
      await midReply(ctx);
      await holdSent(ctx);
      const queued = 'Queued behind the reply.';
      await send(await transcript(ctx), queued);
      await waitFor('the extension to queue it', async () => (await heldSent(ctx)) === 1, 15_000);
      await send(await transcript(ctx), waiting);
      await waitFor('the other to wait in the page', async () => (await waitingInPage(ctx)).length === 1, 5_000);
      await (await transcript(ctx)).fill('#composer-input', draft);
      await click(ctx, '#chat-stop');
      const all = `${queued}\n\n${waiting}\n\n${draft}`;
      await waitFor('both back in the box before the draft', async () => (await composerText(ctx)) === all, 5_000);
      assert((await releaseSent(ctx)) === 1, 'no sent message was held');
      await waitFor('the chat bar to say the turn stopped', async () => /Last turn stopped/.test(await chatState(ctx)), 10_000);
      await new Promise((r) => setTimeout(r, 1_000));
      assert((await composerText(ctx)) === all, `the box holds ${JSON.stringify(await composerText(ctx))} after the stop`);
      const turns = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').map((e) => e.text);
      assert(JSON.stringify(turns) === JSON.stringify([HELD_REPLY]), `the turns were ${JSON.stringify(turns)}`);
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    name: 'send-before-taken-restore-and-quote-not-resent',
    prompt: 'E2E the page fills the box while a send is being taken',
    async run(ctx) {
      const first = 'Tell me twelve lines.';
      const restored = 'Taken back from the queue while the first was being taken.';
      const second = 'Sent before a quote went in.';
      const frame = await openTranscript(ctx);
      await chatHere(frame);

      // A restore (Stop, Edit on a queued message) lands while the first is taken but not yet heard: the first leaves
      // the box, which holds only what came back, so the next Enter cannot send the first again (SA-275).
      await holdSent(ctx);
      await send(await transcript(ctx), first);
      await waitFor('the extension to take the first message', async () => (await heldSent(ctx)) === 1, 15_000);
      await (await transcript(ctx)).evaluate((text) => window.postMessage({ type: 'chatRestore', text }, '*'), restored);
      await waitFor('the restored message in the box, without the first', async () => (await composerText(ctx)) === restored, 5_000);
      assert((await releaseSent(ctx)) === 1, 'no sent message was held for the first');
      assert((await composerText(ctx)) === restored, `the box holds ${JSON.stringify(await composerText(ctx))} after the first was taken`);
      assert(!(await composerNote(ctx)), `a note shows after the first was taken: "${await composerNote(ctx)}"`);
      await (await transcript(ctx)).press('#composer-input', 'Enter');
      await waitFor('the restored message to be sent', async () => (await composerText(ctx)) === '', 5_000);

      // Quote in reply while the second is taken but not yet heard: the box holds just the quote, then and after.
      await holdSent(ctx);
      await send(await transcript(ctx), second);
      await waitFor('the extension to take the second message', async () => (await heldSent(ctx)) === 1, 15_000);
      // The seeded reply is scrolled into view first. Quote in reply is placed under the selection, `position: fixed`,
      // and by now the replies streamed in below may have pushed the seeded one above the window: the button was then
      // above it too, where no click can reach it (SA-466). The conversation scrolls in <body> (SA-291), and only that is
      // scrolled, not VS Code's box around the page (see unscrollWebviews).
      const selected = await (await transcript(ctx)).evaluate(() => {
        const reply = [...document.querySelectorAll('.conversation .msg.assistant .md p')].find((p) => /Ready when you are/.test(p.textContent || ''));
        if (!reply) return '';
        // A third of the way down the window, clear of the header pinned at the top and the message box at the bottom.
        document.body.scrollTop += (reply.getBoundingClientRect().top - window.innerHeight / 3) / (Number(document.body.style.zoom) || 1);
        window.getSelection().selectAllChildren(reply);
        return window.getSelection().toString().trim();
      });
      assert(selected === 'Ready when you are.', `the reply to quote was not found: ${JSON.stringify(selected)}`);
      const quoteButton = () =>
        transcript(ctx).then((f) =>
          f.$eval('#quote-reply', (b) => {
            const r = b.getBoundingClientRect();
            return { hidden: b.hidden, top: Math.round(r.top), bottom: Math.round(r.bottom), height: window.innerHeight };
          }),
        );
      let button;
      await waitFor('Quote in reply to show in the window', async () => {
        button = await quoteButton();
        return !button.hidden && button.top >= 0 && button.bottom <= button.height;
      }, 5_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(button)}`);
      });
      await (await transcript(ctx)).click('#quote-reply');
      const quote = '> Ready when you are.';
      await waitFor('the quote alone in the box', async () => (await composerText(ctx)).trim() === quote, 5_000);
      assert((await releaseSent(ctx)) === 1, 'no sent message was held for the second');
      assert((await composerText(ctx)).trim() === quote, `the box holds ${JSON.stringify(await composerText(ctx))} after the second was taken`);
      await (await transcript(ctx)).press('#composer-input', 'Enter');
      await waitFor('the quote to be sent', async () => (await composerText(ctx)) === '', 5_000);

      // Claude gets each message once, in order: neither the first nor the second a second time.
      await waitEvent(ctx.s, ctx.id, 'turn-start', (e) => e.text === quote, 60_000);
      const turns = events(ctx.s, ctx.id).filter((e) => e.event === 'turn-start').map((e) => e.text);
      assert(JSON.stringify(turns) === JSON.stringify([first, restored, second, quote]), `the turns were ${JSON.stringify(turns)}`);

      // A send that is refused (/clear here) after a restore landed: the refused text comes back, after the restored
      // text, so nothing typed is lost.
      const again = 'Restored while /clear was being refused.';
      await holdSent(ctx);
      await send(await transcript(ctx), '/clear');
      await waitFor('the extension to refuse /clear', async () => (await heldSent(ctx)) === 1, 15_000);
      await (await transcript(ctx)).evaluate((text) => window.postMessage({ type: 'chatRestore', text }, '*'), again);
      await waitFor('the restored message in the box, without /clear', async () => (await composerText(ctx)) === again, 5_000);
      assert((await releaseSent(ctx)) === 1, 'no sendFailed was held for /clear');
      await waitFor('/clear back in the box after the restored text', async () => (await composerText(ctx)) === `${again}\n\n/clear`, 5_000);
      await (await transcript(ctx)).fill('#composer-input', '');
    },
  },
  {
    name: 'send-to-cli-before-taken-not-queued',
    prompt: 'E2E type while a send to the CLI is being taken',
    async run(ctx) {
      const first = 'Carry on in the terminal.';
      const second = 'Typed while the terminal send was being taken.';
      let frame = await openTranscript(ctx);
      // Another tool: the Claude Code CLI. With closeTranscriptOnResume off (the sandbox), the tab stays and hears `sent`.
      if (await frame.$eval('#composer-menu', (m) => m.hidden)) await frame.click('#composer-more');
      await frame.click('#composer-menu [data-target="claude"]');
      if (await frame.$eval('#composer-menu', (m) => !m.hidden)) await frame.click('#composer-more');

      await holdSent(ctx);
      await send(await transcript(ctx), first);
      await waitFor('the terminal to be started with the first message', () => events(ctx.s, ctx.id).some((e) => e.event === 'terminal-resume' && e.argv?.includes(first)), 20_000);
      await waitFor('the extension to take the first message', async () => (await heldSent(ctx)) === 1, 15_000);
      // Enter on new text before the page hears the first went: nothing is queued, the text stays, and the note says
      // why without promising a send (the tab would close first with closeTranscriptOnResume on).
      await send(await transcript(ctx), second);
      await waitFor('the note that the second was not sent', async () => /^Not sent, as the message before it is still on its way to Claude Code CLI\./.test(await composerNote(ctx)), 5_000);
      assert(!/Sends once/.test(await composerNote(ctx)), `the note promises a send: "${await composerNote(ctx)}"`);
      assert((await composerText(ctx)) === second, `the box holds "${await composerText(ctx)}" while the first is being taken`);
      assert((await releaseSent(ctx)) === 1, 'no sent message was held for the first');
      assert((await composerText(ctx)) === second, `the box holds "${await composerText(ctx)}" after the first was taken`);
      assert(!(await composerNote(ctx)), `a note shows after the first was taken: "${await composerNote(ctx)}"`);
      await new Promise((r) => setTimeout(r, 2_000));
      const runs = events(ctx.s, ctx.id).filter((e) => e.event === 'terminal-resume');
      assert(runs.length === 1, `the terminal was started ${runs.length} times: ${JSON.stringify(runs.map((e) => e.argv))}`);

      // Leave the box empty and on Chat here, as the other scenarios expect.
      frame = await transcript(ctx);
      await frame.fill('#composer-input', '');
      await chatHere(frame);
    },
  },
  ...TERMINAL_ROUND_TRIP_SCENARIOS,
  ...REWIND_SCENARIOS,
  ...LIVE_SCENARIOS,
  ...COPILOT_SCENARIOS,
];
/** The area: every scenario above has its own synthetic session, titled by its `prompt`. */
export default { name: 'chat', seed, scenarios: SCENARIOS };
