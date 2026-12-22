/* Measuring scenarios for SA-488, run on this branch and with origin/dev's src/, media/ and package.json checked out. Not a
   standing test: append this file to test/e2e/scenarios/chat.mjs and add SCENARIOS.push(...askProbes()); above its
   export default, then npm run test:e2e -- probe-480-3-answer and so on. Each prints one PROBE line. */
function askProbes() {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = [];
  for (const h of [480, 560, 620, 800]) for (const n of [2, 3]) for (const part of ['answer', 'up100', 'up250', 'queue', 'layout', 'focus']) {
    out.push({
      name: `probe-${h}-${n}-${part}`,
      prompt: `E2E probe ${h} ${n} ${part}`,
      async run(ctx) {
        const size = await ctx.app.evaluate(({ BrowserWindow }, h) => {
          const win = BrowserWindow.getAllWindows()[0];
          const was = { maximized: win.isMaximized(), size: win.getContentSize() };
          if (was.maximized) win.unmaximize();
          win.setContentSize(1200, h);
          return was;
        }, h);
        const res = {};
        const key = (k) => ctx.page.keyboard.press(k);
        const ev = async (fn, arg) => (await transcript(ctx)).evaluate(fn, arg);
        const pos = () => ev((sel) => {
          const b = document.body; const r = (el) => el && el.getBoundingClientRect();
          const f = document.activeElement; const fr = f && f.closest('.chat-ask') ? r(f) : undefined;
          const top = Math.max(r(document.querySelector('.topbar'))?.bottom ?? 0, r(document.querySelector('.topbar-stats'))?.bottom ?? 0);
          const room = r(document.querySelector('.composer')).top; const c = document.querySelector(sel); const q = [...document.querySelectorAll('#chat-live .queued')].at(-1);
          return { top: Math.round(b.scrollTop), gap: Math.round(b.scrollHeight - b.scrollTop - b.clientHeight), card: c && Math.round(r(c).top), room: Math.round(room),
            queued: q && `${Math.round(r(q).top)}-${Math.round(r(q).bottom)}`, focusSeen: fr ? fr.bottom > top && fr.top < room : undefined, hasNew: document.querySelector('#jump').classList.contains('has-new') };
        }, ASK_CARD);
        const up = (d) => ev((d) => { const b = document.body; b.scrollTop = b.scrollHeight - b.clientHeight - d; return Math.round(b.scrollTop); }, d);
        const open = async () => {
          const from = eventMark(ctx);
          await send(await transcript(ctx), n === 2 ? 'Ask me a question before you start.' : 'Ask me three questions before you start.');
          await waitEvent(ctx.s, ctx.id, 'question-asked', (e) => e.i >= from);
          await waitInTranscript(ctx, `${ASK_CARD} [data-ask="submit"]`, 'the card');
          await pause(200);
        };
        /** Answers by keyboard up to the last press: the focus is on Send answers, or in the last question's Other box. */
        const fill = async (other) => {
          await (await transcript(ctx)).focus('#composer-input');
          // Shift+Tab from the message box up to the first question's choices, as a reader without a mouse would.
          for (let i = 0; ; i++) {
            if (i > 40) throw new Error('Shift+Tab never reached the first question');
            await key('Shift+Tab');
            await pause(40);
            const on = await ev(() => { const f = document.activeElement; return f.closest('.ask-q')?.dataset.q === '0' && f.type !== 'text' ? (f.matches('[data-ask-other]') ? 'other' : 'option') : ''; });
            if (on === 'other') await key('ArrowUp');
            if (on) break;
          }
          const seen = []; for (let i = 0; i < 60; i++) {
            const s = await ev(() => {
              const f = document.activeElement; const q = f.closest('.ask-q');
              const shown = [...document.querySelectorAll('#chat-live .chat-ask.active .ask-q')].filter((x) => x.getClientRects().length);
              return { radio: f.matches('[data-ask-other][type="radio"]'), opt: f.matches('[data-ask-option]'), text: f.matches('[data-ask-text]'), done: !!q?.querySelector('input:checked'), last: q?.matches('.ask-q:last-of-type') || q === [...document.querySelectorAll('#chat-live .chat-ask.active .ask-q')].at(-1),
                next: f.matches('.perm-actions [data-ask-nav="next"]') && !!shown[0]?.querySelector('input:checked'), submit: f.matches('[data-ask="submit"]') && !f.disabled };
            });
            seen.push(Object.keys(s).filter((k) => s[k]).join('+')); if (s.submit) return;
            if (other && s.last && s.text) { await ctx.page.keyboard.type('Shelf'); return; }
            if (s.radio && !s.done && !(other && s.last)) { await key('ArrowUp'); continue; }
            if (s.next) await key('Enter');
            else if (s.opt && !s.done && !(other && s.last)) await key('Space');
            await pause(40);
            if (!s.next) await key('Tab');
          }
          throw new Error('fill never got there: ' + JSON.stringify(seen));
        };
        /** Presses, and gives where the page went at once, and the largest gap (and any move) through the reply. */
        const reply = async (press) => {
          const from = eventMark(ctx);
          const page = await transcript(ctx);
          const before = await pos();
          await page.evaluate(() => {
            window.__g = []; window.__t = [];
            new MutationObserver(() => {
              const b = document.body;
              if (document.querySelector('#chat-live').textContent.includes('Thanks for the answers')) { window.__g.push(Math.round(b.scrollHeight - b.scrollTop - b.clientHeight)); window.__t.push(Math.round(b.scrollTop)); }
            }).observe(document.querySelector('#chat-live'), { childList: true, subtree: true, characterData: true });
          });
          // The page's own position the moment the press is over, before anything new is drawn.
          await page.evaluate(() => { for (const t of ['click', 'keydown']) window.addEventListener(t, () => { window.__p ??= Math.round(document.body.scrollTop); }, { once: true }); window.__p = undefined; });
          await press();
          await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from && e.how === 'completed', 15_000);
          const [g, t, p] = await page.evaluate(() => [window.__g, window.__t, window.__p]);
          await pause(200);
          return { before: `${before.top} gap ${before.gap} card ${before.card}/${before.room}`, atPress: p - before.top, n: g.length, maxGap: Math.max(...g), moved: `${Math.min(...t) - before.top}..${Math.max(...t) - before.top}` };
        };
        const idle = async () => { await pause(2_800); };
        const clickSend = async () => {
          const page = await transcript(ctx);
          for (let q = 0; q < n; q++) {
            const opt = page.locator(`${ASK_CARD} .ask-q[data-q="${q}"] input[data-ask-option]`).first();
            if (!(await opt.isVisible())) continue;
            await opt.click();
            const next = page.locator(`${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
            if (await next.isVisible()) await next.click();
          }
        };
        try {
          const frame = await openTranscript(ctx);
          await chatHere(frame);
          // Something to scroll through first.
          for (let i = 0; i < 2; i++) { const from = eventMark(ctx); await send(await transcript(ctx), 'Hello there.'); await waitEvent(ctx.s, ctx.id, 'turn-end', (e) => e.i >= from, 20_000); await pause(1_000); }
          await idle();
          if (part === 'answer') {
            await open(); res.open = await pos(); await idle(); res.reread = await pos();
            await fill(false); res.tab = await reply(() => key('Enter')); await idle();
            await open(); await fill(true); res.other = await reply(() => key('Enter')); await idle();
            await open(); await clickSend(); res.moved = await pos(); res.mouse = await reply(async () => (await transcript(ctx)).click(`${ASK_CARD} [data-ask="submit"]`));
          } else if (part === 'focus') {
            await open(); await idle(); await clickSend(); await reply(async () => (await transcript(ctx)).click(`${ASK_CARD} [data-ask="submit"]`)); await idle();
            await open(); await (await transcript(ctx)).focus(`${ASK_CARD} .ask-q[data-q="0"] input[data-ask-text]`); await ctx.page.keyboard.type('Teal'); res.f = [];
            for (let i = 0; i < 12; i++) { res.f.push(await ev(() => (document.activeElement.dataset.askText !== undefined ? 'box' : document.activeElement.tagName))); await pause(300); }
            res.f = { d: res.f.join(',') };
          } else if (part === 'layout') {
            await open(); await idle(); res.one = await pos();
            await setSetting(ctx, 'claudeSessions.chatQuestionLayout', 'stacked'); await pause(700); res.stacked = await pos();
            await send(await transcript(ctx), 'Queued one.'); await pause(600); res.stackedSend = await pos();
            await setSetting(ctx, 'claudeSessions.chatQuestionLayout', undefined); await pause(700); res.oneAgain = await pos();
          } else if (part === 'queue') {
            await open(); await idle(); await send(await transcript(ctx), 'Queued one.'); await pause(600); res.q1 = await pos();
            const next = (await transcript(ctx)).locator(`${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
            if (await next.isVisible()) { await next.click(); await pause(200); res.moved = await pos(); }
            res.q2from = await pos();
            await send(await transcript(ctx), 'Queued two.'); await pause(600); res.q2 = await pos();
            const from = eventMark(ctx);
            const prev = (await transcript(ctx)).locator(`${ASK_CARD} .ask-pager [data-ask-nav="prev"]`);
            if (await prev.isVisible()) await prev.click();
            await clickSend(); await (await transcript(ctx)).hover(`${ASK_CARD} [data-ask="submit"]`);
            res.mouseQueued = await reply(async () => (await transcript(ctx)).click(`${ASK_CARD} [data-ask="submit"]`));
            // The two queued messages' own turns.
            for (const _ of [1, 2]) await waitFor('the queued turns', () => events(ctx.s, ctx.id).filter((e) => e.i > from && e.event === 'turn-end').length >= 3, 20_000);
            await idle();
            await open(); await pause(200);
            const next2 = (await transcript(ctx)).locator(`${ASK_CARD} .perm-actions [data-ask-nav="next"]`);
            if (await next2.isVisible()) await next2.click();
            res.movedAtEnd = await pos();
            await send(await transcript(ctx), 'Queued three.'); await pause(600); res.q3 = await pos();
          } else {
            const d = Number(part.slice(2));
            await open(); let at = await up(d); await idle(); let p = await pos(); res.redraw = { d: p.top - at, card: p.card, room: p.room };
            at = await up(d); await pause(100); await fill(false); await up(d); res.enter = await reply(() => key('Enter')); await idle();
            await open(); at = await up(d); await idle(); p = await pos(); res.redraw2 = { d: p.top - at, card: p.card, room: p.room }; at = await up(d); await send(await transcript(ctx), 'Queued up.'); await pause(700); p = await pos(); res.send = { d: p.top - at, card: p.card, room: p.room };
          }
        } finally {
          console.log(`PROBE ${JSON.stringify({ h, n, part, ...res })}`);
          await ctx.app.evaluate(({ BrowserWindow }, was) => { const win = BrowserWindow.getAllWindows()[0]; win.setContentSize(...was.size); if (was.maximized) win.maximize(); }, size);
        }
      },
    });
  }
  return out;
}
