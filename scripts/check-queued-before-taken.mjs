// Checks what the transcript page does with messages sent while the one before them is still being taken (SA-703): the
// real page (buildHtml and media/transcript.js) in a headless Edge or Chrome, with this script answering as the
// extension would (`sent`, `sendFailed`, `chatRestore`). No VS Code, no `claude` or `copilot`. The wait lasts as long as
// a step needs, and the images, editor context, mode and target of each message can be read off what the page posts,
// which the end-to-end scenarios (send-before-taken-*) do not all show.
//
// Run: npm run compile && node scripts/check-queued-before-taken.mjs [--page <another transcript.js>]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Module = require('module');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const at = process.argv.indexOf('--page');
const pageJs = at > 0 ? path.resolve(process.argv[at + 1]) : path.join(root, 'media', 'transcript.js');

// out/transcriptPanel.js only needs the vscode module at load time.
const stub = new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub, construct: () => stub });
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'vscode' ? stub : load.call(this, request, ...rest);
};
const { buildHtml } = require('../out/transcriptPanel.js');
const { chatStateMessage } = require('../out/chatView.js');
Module._load = load;
const { chromium } = require('playwright-core');

const HOST = 'http://sessionsai.test';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const TOOLS = {
  claude: { source: 'claude', mode: 'default', other: 'plan' },
  copilot: { source: 'copilot-cli', mode: 'ask', other: 'read' },
};

function html(tool) {
  const session = { id: 's1', key: `${tool.source}:s1`, source: tool.source, title: 'A session', cwd: 'C:\\work', projectPath: 'C:\\work', messageCount: 0, updated: 0, created: 0 };
  return buildHtml(session, [], {
    showThinking: false,
    composerTarget: 'here',
    chat: { mode: tool.mode, live: '', state: chatStateMessage(undefined, tool.mode) },
    hasClaudeCode: false,
    cspSource: HOST,
    codiconCss: `${HOST}/codicon.css`,
    css: `${HOST}/transcript.css`,
    js: `${HOST}/transcript.js`,
    ...Object.fromEntries(['mentions', 'askState', 'resetText', 'tooltip'].map((f) => [`${f}Js`, `${HOST}/${f}.js`])),
  });
}

async function open(browser, tool) {
  const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.stack || e.message));
  await page.route(`${HOST}/**`, (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    if (!name) return route.fulfill({ contentType: 'text/html', body: html(tool) });
    if (name === 'codicon.css') return route.fulfill({ contentType: 'text/css', body: '' });
    if (name === 'transcript.js') return route.fulfill({ contentType: 'text/javascript', body: readFileSync(pageJs, 'utf8') });
    return route.fulfill({ contentType: name.endsWith('.css') ? 'text/css' : 'text/javascript', body: readFileSync(path.join(root, 'media', name), 'utf8') });
  });
  // VS Code's API: what is posted is kept, and the state outlives a page drawn anew, as it does there.
  await page.addInitScript(() => {
    window.posted = [];
    window.acquireVsCodeApi = () => ({
      postMessage: (m) => window.posted.push(m),
      getState: () => JSON.parse(sessionStorage.getItem('state') || 'null') || undefined,
      setState: (s) => sessionStorage.setItem('state', JSON.stringify(s)),
    });
  });
  await page.goto(`${HOST}/`);
  const p = {
    page,
    errors,
    say: (data) => page.evaluate((d) => window.dispatchEvent(new MessageEvent('message', { data: d })), data),
    /** The messages the page has handed to the extension. */
    out: () => page.evaluate(() => window.posted.filter((m) => m.command === 'chatSend' || m.command === 'send')),
    box: () => page.$eval('#composer-input', (el) => el.value),
    note: () => page.$eval('#composer-note', (el) => (el.hidden ? '' : el.textContent)),
    bubbles: () => page.$$eval('#chat-unsent .chat-pending .bubble', (els) => els.map((el) => el.textContent)),
    buttons: () => page.$$eval('#chat-unsent button', (els) => els.length),
    images: () => page.$$eval('#composer-images .composer-image', (els) => els.length),
    /** Types over what the box holds, with real keys. */
    type: async (text) => {
      await page.focus('#composer-input');
      await page.keyboard.press('Control+A');
      if (text) await page.keyboard.insertText(text);
      else await page.keyboard.press('Delete');
    },
    enter: () => page.press('#composer-input', 'Enter'),
    send: async (text) => {
      await p.type(text);
      await p.enter();
    },
    press: (action, text) => page.locator('#chat-unsent .chat-pending', { hasText: text }).locator(`button[data-unsent="${action}"]`).click(),
    paste: async () => {
      const had = await p.images();
      await page.evaluate((data) => {
        const dt = new DataTransfer();
        dt.items.add(new File([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], 'a.png', { type: 'image/png' }));
        document.getElementById('composer-input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      }, PNG);
      await page.waitForFunction((n) => document.querySelectorAll('#composer-images .composer-image').length > n, had);
    },
    texts: async () => (await p.out()).map((m) => m.text),
    pick: async (value) => {
      await page.click('#chat-mode');
      await page.click(`#chat-pick-menu [data-value="${value}"]`);
    },
    target: async (id) => {
      await page.click('#composer-more');
      await page.click(`#composer-menu [data-target="${id}"]`);
      if (await page.$eval('#composer-menu', (m) => m.hidden)) return;
      await page.click('#composer-more');
    },
  };
  return p;
}

const sent = { type: 'sent' };
const failed = { type: 'sendFailed' };

/** Each case gets a fresh page and the tool. */
const CASES = {
  'a follow-up goes as it was at Enter; the draft typed after it stays': async (p) => {
    await p.send('A');
    await p.send('B');
    assert.equal(await p.box(), '');
    assert.deepEqual(await p.bubbles(), ['B']);
    assert.match(await p.note(), /^Queued\. Sends once the message before it is taken\.$/);
    await p.type('half typed C');
    await p.say(sent);
    assert.deepEqual(await p.texts(), ['A', 'B']);
    assert.equal(await p.box(), 'half typed C');
    assert.equal(await p.note(), '');
    // On its way: still shown, and it can't be taken back.
    assert.deepEqual(await p.bubbles(), ['B']);
    assert.equal(await p.buttons(), 0);
    await p.say(sent);
    assert.deepEqual(await p.bubbles(), []);
    assert.equal(await p.box(), 'half typed C');
    await p.enter();
    assert.deepEqual(await p.texts(), ['A', 'B', 'half typed C']);
  },
  'a second and third follow-up go one by one, in order': async (p) => {
    await p.send('A');
    await p.enter();
    for (const t of ['B', 'C', 'C']) await p.send(t);
    await p.type('A');
    assert.deepEqual(await p.bubbles(), ['B', 'C', 'C']);
    assert.match(await p.note(), /^3 messages queued\./);
    for (let i = 2; i <= 4; i++) {
      await p.say(sent);
      assert.equal((await p.out()).length, i);
    }
    await p.say(sent);
    assert.deepEqual(await p.texts(), ['A', 'B', 'C', 'C']);
    assert.equal(await p.box(), 'A', 'a draft with the words of the first message is still a draft');
  },
  'Remove drops one, Edit brings it back before the draft': async (p) => {
    await p.send('A');
    for (const t of ['B', 'C', 'D']) await p.send(t);
    await p.type('draft');
    await p.press('remove', 'B');
    await p.press('edit', 'C');
    assert.equal(await p.box(), 'C\n\ndraft');
    assert.deepEqual(await p.bubbles(), ['D']);
    assert.equal(await p.page.evaluate(() => document.activeElement.id), 'composer-input');
    await p.say(sent);
    await p.say(sent);
    assert.deepEqual(await p.texts(), ['A', 'D']);
    assert.equal(await p.box(), 'C\n\ndraft');
  },
  'the first is refused: it, the queued ones and the draft are all in the box, in order': async (p) => {
    await p.send('/clear');
    await p.send('/compact');
    await p.send('C');
    await p.type('draft');
    await p.say(failed);
    assert.equal(await p.box(), '/clear\n\n/compact\n\nC\n\ndraft');
    assert.deepEqual(await p.bubbles(), []);
    assert.match(await p.note(), /^Not sent/);
    assert.deepEqual(await p.texts(), ['/clear']);
  },
  'the first is refused after a draft was typed over it': async (p) => {
    await p.send('A');
    await p.type('draft');
    await p.say(failed);
    assert.equal(await p.box(), 'A\n\ndraft');
  },
  'the first is refused with nothing typed since: it is as it was': async (p) => {
    await p.send('A');
    await p.say(failed);
    assert.equal(await p.box(), 'A');
    assert.equal(await p.note(), '');
  },
  'the first is refused after text was added to it, sent or not: it is there once': async (p) => {
    await p.send('A');
    await p.type('A and more');
    await p.say(failed);
    assert.equal(await p.box(), 'A and more');
    await p.send('B');
    await p.send('B and more');
    await p.say(failed);
    assert.equal(await p.box(), 'B and more');
    await p.send('D');
    await p.send('D and more');
    await p.press('remove', 'D and more');
    await p.say(failed);
    assert.equal(await p.box(), 'D', 'removing the longer one does not lose the first');
  },
  'a queued one is refused: it and those behind it come back': async (p) => {
    await p.send('A');
    await p.send('B');
    await p.send('C');
    await p.type('draft');
    await p.say(sent);
    await p.say(failed);
    assert.equal(await p.box(), 'B\n\nC\n\ndraft');
    assert.deepEqual(await p.texts(), ['A', 'B']);
  },
  'Stop and End chat bring the waiting ones back, after what the extension gives back': async (p, tool) => {
    for (const button of ['#chat-stop', '#chat-end']) {
      await p.type('');
      await p.say({ ...chatStateMessage({ running: true, busy: true }, tool.mode) });
      await p.send('A');
      await p.send('B');
      await p.type('draft');
      const n = (await p.out()).length;
      await p.page.click(button);
      assert.equal(await p.box(), 'B\n\ndraft');
      assert.deepEqual(await p.bubbles(), []);
      await p.say({ type: 'chatRestore', text: 'A' });
      await p.say(sent);
      assert.equal(await p.box(), 'A\n\nB\n\ndraft');
      assert.equal((await p.out()).length, n, 'nothing more was sent');
    }
  },
  'the page drawn anew during the wait keeps every text, and drops the first once it was sent': async (p) => {
    await p.send('A');
    await p.send('B');
    await p.type('draft');
    await p.page.reload();
    assert.equal(await p.box(), 'A\n\nB\n\ndraft');
    await p.say(sent);
    assert.equal(await p.box(), 'B\n\ndraft');
    assert.deepEqual(await p.texts(), [], 'nothing goes by itself');
    // Refused instead, all of it stays.
    await p.type('');
    await p.send('A');
    await p.send('B');
    await p.page.reload();
    await p.say(failed);
    assert.equal(await p.box(), 'A\n\nB');
  },
  'mode: one picked during the wait goes with what waits, numbered as the pick': async (p, tool) => {
    await p.send('A');
    await p.send('B');
    await p.pick(tool.other);
    await p.send('C');
    await p.say(sent);
    await p.say(sent);
    const [a, b, c] = await p.out();
    assert.deepEqual([a, b, c].map((m) => m.permissionMode), [tool.mode, tool.other, tool.other]);
    assert.ok(b.modeSeq > a.modeSeq && c.modeSeq === b.modeSeq, 'the extension can tell the pick is newer');
  },
  'mode: one that changed during the wait with no pick goes with what waits': async (p, tool) => {
    await p.send('A');
    await p.send('B');
    // The session went on elsewhere, in the other mode: the picker follows, with no new number.
    await p.say(chatStateMessage(undefined, tool.other));
    assert.equal(await p.page.$eval('#chat-mode', (el) => el.dataset.value), tool.other);
    await p.say(sent);
    const [a, b] = await p.out();
    assert.deepEqual([a.permissionMode, b.permissionMode], [tool.mode, tool.other]);
    assert.equal(b.modeSeq, a.modeSeq);
  },
  'mode: a pick wins over a state from before it that arrives during the wait': async (p, tool) => {
    await p.send('A');
    await p.send('B');
    await p.pick(tool.other);
    await p.say(chatStateMessage(undefined, tool.mode));
    await p.say(sent);
    assert.equal((await p.out())[1].permissionMode, tool.other);
  },
  'the keyboard on a waiting message stays there, or goes to the box once the message is taken': async (p) => {
    const at = () => p.page.evaluate(() => `${document.activeElement.id}${document.activeElement.dataset.unsent || ''}${document.activeElement.dataset.id || ''}`);
    await p.send('A');
    await p.send('B');
    await p.send('C');
    await p.page.focus('#chat-unsent [data-unsent="remove"][data-id="2"]');
    await p.say(sent);
    assert.equal(await at(), 'remove2');
    await p.say(sent);
    assert.equal(await at(), 'composer-input');
  },
  'target: a follow-up for a terminal goes there with its options, and nothing queues behind it': async (p, tool) => {
    const cli = await p.page.$eval('#composer', (el) => JSON.parse(el.dataset.composer).targets.find((t) => t.cli).id);
    await p.send('A');
    await p.target(cli);
    await p.type('B');
    await p.page.click('#composer-more');
    await p.page.click('#composer-menu [data-pick-model]');
    await p.target('here');
    await p.send('C');
    assert.match(await p.note(), /^Not sent, as the message before it is still on its way to /);
    assert.equal(await p.box(), 'C');
    await p.say(sent);
    const got = (await p.out()).at(-1);
    assert.deepEqual([got.command, got.text, got.target, got.pickModel], ['send', 'B', cli, true]);
    await p.say(sent);
    assert.equal(await p.box(), 'C');
    assert.equal((await p.out()).length, 2, tool.source);
  },
};

/** Images and editor context go only with Claude Code. */
const CLAUDE_CASES = {
  'images go with the message they were added to': async (p) => {
    await p.paste();
    await p.send('A');
    await p.paste();
    await p.paste();
    await p.send('B');
    assert.equal(await p.images(), 0);
    assert.match((await p.bubbles())[0], /B.*2 images/);
    await p.paste();
    await p.type('draft');
    await p.say(sent);
    assert.equal(await p.images(), 1);
    await p.say(sent);
    assert.equal(await p.images(), 1);
    assert.deepEqual((await p.out()).map((m) => m.images?.length), [1, 2]);
  },
  'an image alone, added while the first is taken, goes without its text again': async (p) => {
    await p.send('A');
    await p.paste();
    await p.enter();
    assert.equal(await p.box(), 'A');
    await p.say(sent);
    assert.equal(await p.box(), '');
    assert.deepEqual((await p.out()).map((m) => [m.text, m.images?.length]), [['A', undefined], ['', 1]]);
  },
  'refused: all the images come back too, once each': async (p) => {
    await p.paste();
    await p.send('A');
    await p.paste();
    await p.send('B');
    await p.paste();
    await p.say(failed);
    assert.equal(await p.images(), 3);
    assert.equal(await p.box(), 'A\n\nB');
  },
  'editor context: the lines the chip named at Enter, and a chip dismissed for one message is back for the next': async (p) => {
    await p.say({ type: 'editorContext', id: 1, label: 'a.ts:1-2' });
    await p.send('A');
    await p.send('B');
    assert.match((await p.bubbles())[0], /a\.ts:1-2/);
    await p.say({ type: 'editorContext', id: 2, label: 'b.ts' });
    await p.page.click('#composer-context [data-dismiss-context]');
    await p.send('C');
    await p.send('/compact');
    await p.send('D');
    for (let i = 0; i < 5; i++) await p.say(sent);
    assert.deepEqual((await p.out()).map((m) => m.context), [1, 1, undefined, undefined, 2]);
  },
  'a chip dismissed for a message stays off when the message comes back': async (p) => {
    const chip = () => p.page.$eval('#composer-context', (el) => (el.hidden ? '' : el.textContent.trim()));
    let id = 0;
    /** A and B on their way, with the chip taken off for the ones named; then a fresh box. */
    const start = async (off) => {
      await p.type('');
      await p.say({ type: 'editorContext', id: ++id, label: `f${id}.ts` });
      assert.equal(await chip(), `f${id}.ts`);
      for (const t of ['A', 'B']) {
        if (off.includes(t)) await p.page.click('#composer-context [data-dismiss-context]');
        await p.send(t);
      }
      assert.equal(await chip(), `f${id}.ts`, 'the chip is there for the next message');
    };
    await p.say({ ...chatStateMessage({ running: true, busy: true }, 'default') });
    // Refused: off when it was off for either. (B is typed with the chip still off for A, so it has none either.)
    for (const off of ['A', 'B']) {
      await start(off);
      await p.say(failed);
      assert.equal(await p.box(), 'A\n\nB');
      assert.equal(await chip(), '', `refused, off for ${off}`);
      await p.enter();
      assert.equal((await p.out()).at(-1).context, undefined);
      await p.say(sent);
      assert.equal(await chip(), `f${id}.ts`);
    }
    // Refused with none taken off: the chip shows.
    await start('');
    await p.say(failed);
    assert.equal(await chip(), `f${id}.ts`);
    // Edit, and the first one's `sent` after it.
    await start('B');
    await p.press('edit', 'B');
    assert.equal(await chip(), '');
    await p.say(sent);
    assert.equal(await chip(), '', 'the box still holds B');
    // Stop and End chat, with the first given back by the extension.
    for (const button of ['#chat-stop', '#chat-end']) {
      for (const off of ['A', 'B']) {
        await start(off);
        await p.page.click(button);
        await p.say({ type: 'chatRestore', text: 'A' });
        await p.say(sent);
        assert.equal(await p.box(), 'A\n\nB');
        assert.equal(await chip(), '', `${button}, off for ${off}`);
      }
    }
    // Another file since: its chip was not taken off, so it shows.
    await start('B');
    await p.say({ type: 'editorContext', id: ++id, label: 'other.ts' });
    await p.say(failed);
    assert.equal(await chip(), 'other.ts');
  },
};

const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch({ channel: 'chrome' }));
let bad = 0;
let n = 0;
try {
  await Promise.all(
    Object.entries(TOOLS).map(async ([name, tool]) => {
      for (const [what, run] of Object.entries(name === 'claude' ? { ...CASES, ...CLAUDE_CASES } : CASES)) {
        n++;
        const p = await open(browser, tool);
        p.page.setDefaultTimeout(5_000);
        try {
          await run(p, tool);
          assert.deepEqual(p.errors, []);
          console.log(`ok   ${name}: ${what}`);
        } catch (e) {
          bad++;
          console.log(`FAIL ${name}: ${what}\n     ${String(e.stack || e).split('\n').slice(0, 14).join('\n     ')}\n${p.errors.join('\n')}`);
        }
        await p.page.context().close();
      }
    }),
  );
} finally {
  await browser.close();
}
console.log(`${n - bad} passed, ${bad} failed`);
process.exitCode = bad ? 1 : 0;
