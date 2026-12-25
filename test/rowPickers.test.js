// src/rowPickers.ts: the Escape key bindings' contexts, and when a side bar view gets the keyboard back (SA-513, SA-528).
// out/rowPickers.js against a fake vscode module.
const test = require('node:test');
const assert = require('node:assert/strict');
const { withFakeVscode } = require('./helpers/vaultVscode');

const ui = { panels: [], warnings: [], ran: [] };
const { RowPickers, ViewKeyboard, ROW_PICKER_CONTEXT, SESSION_PICKER_CONTEXT, showFrom, askFrom } = withFakeVscode(ui, () => require('../out/rowPickers'));

/** What was run since the last call. */
const ran = () => ui.ran.splice(0).map(([id, ...args]) => (id === 'setContext' ? args.join(' ') : id));
const VAULT = ROW_PICKER_CONTEXT;
const SESSIONS = SESSION_PICKER_CONTEXT;

test("the two views' contexts: each is off to begin with, on only around its own picker, and off for good once disposed", async () => {
  const vault = new RowPickers(VAULT);
  const sessions = new RowPickers(SESSIONS);
  assert.notEqual(VAULT, SESSIONS);
  assert.deepEqual(ran(), [`${VAULT} false`, `${SESSIONS} false`], 'VS Code keeps a context of an extension host that is gone');

  assert.equal(await sessions.while(async () => (assert.deepEqual([sessions.open, vault.open], [true, false]), 'chosen')), 'chosen');
  assert.deepEqual(ran(), [`${SESSIONS} true`, `${SESSIONS} false`]);
  assert.equal(await vault.while(async () => undefined), undefined, 'given up');
  assert.deepEqual(ran(), [`${VAULT} true`, `${VAULT} false`]);
  await assert.rejects(sessions.while(() => Promise.reject(new Error('it broke'))), /it broke/);
  assert.deepEqual(ran(), [`${SESSIONS} true`, `${SESSIONS} false`]);

  // Stopped while a picker shows: off at once, and a later one does not switch it on again.
  let close;
  const showing = sessions.while(() => new Promise((r) => (close = r)));
  await new Promise(setImmediate);
  await sessions.dispose();
  assert.deepEqual(ran(), [`${SESSIONS} true`, `${SESSIONS} false`]);
  close();
  await showing;
  await sessions.while(async () => undefined);
  assert.ok(!ran().includes(`${SESSIONS} true`));
});

test('the view gets the keyboard after an answer that stays in it, unless the user had left, and never while hidden', async () => {
  let visible = true;
  const pickers = new RowPickers(SESSIONS);
  const view = new ViewKeyboard({ id: 'a.view', visible: () => visible, pickers, log: () => assert.fail('nothing to log') });
  const ask = (answer, meanwhile = () => undefined, another = false) =>
    askFrom(view, async () => (ui.ran.push(['question']), meanwhile(), answer), (a) => a !== 'Go', another);
  const back = ['question', 'a.view.focus'];
  ran();

  view.onMessage({ on: false, menu: true });
  assert.equal(await ask(undefined), undefined);
  assert.deepEqual(ran(), back, "asked from the page's menu");
  assert.equal(await ask('Go'), 'Go');
  assert.deepEqual(ran(), ['question'], 'something else opens then');
  // The question takes the keyboard from the page too, which is not the user leaving.
  await ask(undefined, () => view.onMessage({ on: false }));
  assert.deepEqual(ran(), back);
  view.onMessage({ on: false });
  await ask(undefined);
  assert.deepEqual(ran(), ['question'], 'the user had gone to the editor');
  ui.elsewhere = true;
  await ask(undefined);
  ui.elsewhere = false;
  assert.deepEqual(ran(), back, 'the user had gone to another program');

  // Two questions in a row (SA-542), from a card's own button or its menu. The first took the keyboard, and VS Code need not
  // give it back before the second: the view asks for it, and the page says when it has it.
  const asked = [{ on: true }, { on: false, menu: true }];
  for (const from of asked) {
    ui.run = (id) => id === 'a.view.focus' && view.onMessage({ on: true });
    view.onMessage(from);
    await ask('Go', () => view.onMessage({ on: false, menu: from.menu }), true);
    assert.deepEqual(ran(), back, 'the view has the keyboard until the second question');
    await ask(undefined, () => view.onMessage({ on: false }));
    assert.deepEqual(ran(), back, 'the first answer did not send the user away');

    view.onMessage(from);
    await ask('Go', () => view.onMessage({ on: false, menu: from.menu }), true);
    view.onMessage({ on: false });
    ran();
    await ask(undefined);
    assert.deepEqual(ran(), ['question'], 'the user went to the editor between the two');

    ui.run = undefined;
    view.onMessage(from);
    await ask('Go', () => view.onMessage({ on: false, menu: from.menu }), true);
    ran();
    await ask(undefined);
    assert.deepEqual(ran(), ['question'], 'a page that never got the keyboard could not say that the user left');
  }
  view.onMessage({ on: false });
  await ask('Go', undefined, true);
  await ask(undefined);
  assert.deepEqual(ran(), ['question', 'question'], 'a user who had gone to the editor is still there after the first');

  // A picker from the menu is not leaving while it shows, and is once it was closed by a click elsewhere.
  view.onMessage({ on: false, menu: true });
  await showFrom(view, async () => assert.equal(view.left(), false));
  assert.equal(view.left(), true);

  visible = false;
  view.onMessage({ on: true });
  ran();
  await ask(undefined);
  await ask('Go', undefined, true);
  assert.deepEqual(ran(), ['question', 'question'], 'asking for the keyboard would show the view again');
});

test('with no view, a picker and a question are only shown', async () => {
  ran();
  assert.equal(await showFrom(undefined, async () => 'chosen'), 'chosen');
  assert.equal(await askFrom(undefined, async () => undefined, () => assert.fail('nothing to decide')), undefined);
  assert.deepEqual(ran(), []);
});
