// SA-469: an edit made in an item panel is written even when the panel is hidden or closed right after it, when no
// other view holds the vault, and never to another vault when the folder setting changes meanwhile.
// out/vaultItemPanel.js against a fake vscode module, with the real AgentVaultHost on throwaway vaults. All items are
// synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./helpers/gitAnswers');
const { AgentVaultHost, BUNDLED_HOST_PATH, BUNDLED_RULES_PATH } = require('../out/vaultHost');

const EXT = path.join(__dirname, '..');
const HOST = path.join(EXT, BUNDLED_HOST_PATH);
const RULES = path.join(EXT, BUNDLED_RULES_PATH);
const { BriefVaultService } = require('./helpers/briefVault');
const { makeBigVault } = require('./helpers/bigVault');
const { withFakeVscode } = require('./helpers/vaultVscode');

const temps = [];
test.after(() => {
  for (const d of temps) {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const ui = { panels: [], warnings: [], ran: [], pick: undefined, input: undefined, confirm: undefined };
const { VaultItemPanels, RowPickers, ITEM_PICKER_CONTEXT } = withFakeVscode(ui, () => ({ ...require('../out/vaultItemPanel'), ...require('../out/rowPickers') }));

/** What the panels did about the keyboard since the last call: 'on' and 'off' for the Escape binding's context, 'keyboard' when one took it. */
const steps = () =>
  ui.ran.splice(0).map(([id, key, on]) => {
    if (id === 'setContext') {
      assert.equal(key, ITEM_PICKER_CONTEXT);
      return on ? 'on' : 'off';
    }
    return id === 'workbench.action.focusActiveEditorGroup' ? 'keyboard' : id;
  });

async function makeVault() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-panel-'));
  temps.push(root);
  const svc = new BriefVaultService({ log: () => undefined });
  await svc.init(root);
  await svc.createProject({ key: 'SA', name: 'Synthetic' });
  await svc.createItem({ project: 'SA', summary: 'Synthetic item', labels: ['old'] });
  await svc.close();
  fs.writeFileSync(path.join(root, 'PROTOCOL.md'), '# Protocol\n');
  return root;
}

async function setup(root, key = 'SA-1', deps = {}) {
  root ??= await makeVault();
  ui.root = root;
  let folder = root;
  const host = new AgentVaultHost({
    load: () => ({ host: require(HOST), rules: require(RULES) }),
    folder: () => folder,
    probe: { isDirectory: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false, isFile: (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() ?? false },
    personalOk: () => false,
    log: () => undefined,
    env: {},
  });
  const panels = new VaultItemPanels({ extensionUri: { fsPath: EXT }, host, pickers: new RowPickers(ITEM_PICKER_CONTEXT), log: () => undefined, revealInOS: async () => undefined, ...deps });
  ui.warnings.length = 0;
  ui.ran.length = 0;
  return {
    host,
    root,
    setFolder: (f) => void (folder = f),
    /** Points the folder setting at `next`, and waits until that vault is open. */
    async switchTo(next) {
      folder = next;
      host.folderChanged();
      assert.deepEqual(await host.whenSettled(), { kind: 'open', root: next });
    },
    /** The item's panel (SA-1 unless `setup` was given another), the vault open and held by nothing else. */
    async open() {
      panels.open(key);
      assert.equal((await host.whenSettled()).kind, 'open');
      return ui.panels.at(-1);
    },
    /** Runs `then` once, as soon as the edit has asked for its fresh read, and lets the release be acted on first. */
    betweenReadAndWrite(then) {
      const fresh = host.fresh.bind(host);
      host.fresh = async (key) => {
        host.fresh = fresh;
        const read = fresh(key);
        then();
        const got = await read;
        await new Promise((r) => setTimeout(r, 20));
        return got;
      };
    },
    /** The item as another reader of the folder sees it. */
    async onDisk() {
      const svc = new BriefVaultService({ log: () => undefined });
      try {
        await svc.open(root);
        return svc.read((v) => v.getItem(key));
      } finally {
        await svc.close();
      }
    },
  };
}

/** Waits for `check`, or fails naming `what`. */
async function waitFor(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const row = (match) => (rows) => rows.find(match);
/** Every edit the panel makes: the page's message, the picker's and input box's answers, and what must be on disk after. */
const EDITS = [
  { msg: { type: 'addComment', body: 'A synthetic comment' }, saved: (i) => i.comments?.at(-1)?.body === 'A synthetic comment' },
  { msg: { type: 'saveSummary', text: 'Renamed', base: 'Synthetic item' }, saved: (i) => i.summary === 'Renamed' },
  { msg: { type: 'saveDescription', text: 'New text', base: '' }, saved: (i) => i.description === 'New text' },
  { msg: { type: 'pickPriority' }, pick: row((r) => r.priority === 'high'), saved: (i) => i.priority === 'high' },
  { msg: { type: 'pickLabels' }, pick: () => [], saved: (i) => !i.labels?.length },
  { msg: { type: 'pickStatus' }, pick: row((r) => r.status === 'in_progress'), saved: (i) => i.status === 'in_progress' },
  { msg: { type: 'pickAssignee' }, pick: row((r) => r.value === 'other'), input: 'a-synthetic-agent', saved: (i) => i.assignee === 'a-synthetic-agent' },
];

for (const [how, leave] of [
  ['hidden', (p) => p.hide()],
  ['closed', (p) => p.close()],
]) {
  test(`every edit still lands when its panel is ${how} between the fresh read and the write (SA-469)`, async () => {
    const s = await setup();
    try {
      for (const { msg, pick, input, saved } of EDITS) {
        const p = await s.open();
        ui.pick = pick;
        ui.input = input;
        s.betweenReadAndWrite(() => leave(p));
        p.send(msg);
        await waitFor(async () => ui.warnings.length || saved(await s.onDisk()), `${msg.type} to be written`);
        assert.deepEqual(ui.warnings, [], msg.type);
        await waitFor(() => s.host.state.kind === 'closed', 'the vault to be let go of');
        assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' }, `${msg.type}: the vault is let go of after the write`);
        if (how === 'hidden') {
          p.close();
        }
      }
    } finally {
      await s.host.dispose();
    }
  });
}

test('a save still lands when the window closes between the fresh read and the write, before dispose returns (SA-469)', async () => {
  const s = await setup();
  const p = await s.open();
  const root = s.host.state.root;
  let disposing;
  const fresh = s.host.fresh.bind(s.host);
  s.host.fresh = (key) => {
    const read = fresh(key);
    disposing = s.host.dispose();
    return read;
  };
  p.send({ type: 'addComment', body: 'A synthetic comment' });
  await disposing;
  assert.deepEqual(ui.warnings, []);
  assert.match(fs.readFileSync(path.join(root, 'items', 'SA-1.md'), 'utf8'), /A synthetic comment/);
  assert.deepEqual(s.host.state, { kind: 'closed' });
});

test('an edit that is cancelled or refused lets go of the vault too (SA-469)', async () => {
  const s = await setup();
  try {
    let p = await s.open();
    ui.pick = async () => {
      p.close();
      await new Promise((r) => setTimeout(r, 20));
      return undefined;
    };
    p.send({ type: 'pickPriority' });
    assert.equal(s.host.state.kind, 'open');
    await waitFor(() => s.host.state.kind === 'closed', 'the cancelled edit to let go');
    assert.deepEqual(ui.warnings, []);
    assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });

    p = await s.open();
    p.send({ type: 'addComment', body: '   ' });
    p.close();
    await waitFor(() => ui.warnings.length, 'the refusal');
    assert.equal(ui.warnings.length, 1);
    assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });
  } finally {
    await s.host.dispose();
  }
});

const itemFile = (root) => fs.readFileSync(path.join(root, 'items', 'SA-1.md'), 'utf8');

for (const [how, leave] of [
  ['hidden', (p) => p.hide()],
  ['closed', (p) => p.close()],
  ['visible', () => undefined],
]) {
  test(`an edit waiting on a picker or question writes to neither vault when the folder changes, its panel ${how} (SA-469)`, async () => {
    const s = await setup();
    const other = await makeVault();
    try {
      // The user answers after the panel is left and the setting names another vault, which has an SA-1 too.
      const answerLate = (answer) => async (arg) => {
        leave(s.panel);
        await s.switchTo(other);
        return answer(arg);
      };
      for (const { msg, pick, confirm } of [
        { msg: { type: 'pickPriority' }, pick: row((r) => r.priority === 'high') },
        // The base is not what is on disk, so Save asks to overwrite.
        { msg: { type: 'saveSummary', text: 'Renamed', base: 'An older summary' }, confirm: (action) => action },
      ]) {
        const before = [itemFile(s.root), itemFile(other)];
        s.panel = await s.open();
        ui.warnings.length = 0;
        ui.pick = pick && answerLate(pick);
        ui.confirm = confirm && answerLate(confirm);
        s.panel.send(msg);
        const files = () => [itemFile(s.root), itemFile(other)];
        await waitFor(() => ui.warnings.length || files().join() !== before.join(), `${msg.type} to end`);
        assert.deepEqual(files(), before, `${msg.type}: both vaults are as they were`);
        assert.equal(ui.warnings.length, 1);
        assert.match(ui.warnings[0], /SA-1: The agent vault folder changed while this edit was open\. Nothing was changed\.$/);
        if (how === 'visible') {
          // `failed` is what makes the page keep a draft, with the reason beside it.
          const result = s.panel.posts.find((m) => m.type === 'editResult');
          assert.equal(result.outcome, 'failed');
          assert.match(result.error, /folder changed/);
        }
        if (how !== 'closed') {
          s.panel.close();
        }
        assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' }, `${msg.type}: the vault is let go of`);
        s.setFolder(s.root);
      }
    } finally {
      ui.confirm = undefined;
      await s.host.dispose();
    }
  });
}

test('a folder changed during the fresh read stops the edit, saying so, and writes to neither vault (SA-481)', async () => {
  const s = await setup();
  const other = await makeVault();
  try {
    const p = await s.open();
    const before = [itemFile(s.root), itemFile(other)];
    let switched;
    s.betweenReadAndWrite(() => void (switched = s.switchTo(other)));
    p.send({ type: 'addComment', body: 'A synthetic comment' });
    await waitFor(() => ui.warnings.length, 'the refusal');
    await switched;
    assert.match(ui.warnings[0], /SA-1: The agent vault folder changed while this edit was open\. Nothing was changed\.$/);
    assert.deepEqual([itemFile(s.root), itemFile(other)], before);
  } finally {
    await s.host.dispose();
  }
});

test('a write already queued when the folder changes goes to its own vault, never to the next one (SA-598)', async () => {
  const s = await setup();
  const other = await makeVault();
  const lock = path.join(s.root, '.write-lock');
  try {
    for (const { msg, pick, input, saved } of EDITS) {
      const p = await s.open();
      ui.warnings.length = 0;
      ui.pick = pick;
      ui.input = input;
      const before = itemFile(other);
      // As the edit writes, another process holds the lock and a write of this window is ahead of it in the queue.
      let ahead;
      let queued = false;
      const real = {};
      for (const name of ['transition', 'updateItem', 'addComment']) {
        real[name] = s.host[name].bind(s.host);
        s.host[name] = (...args) => {
          fs.mkdirSync(lock);
          ahead = real.updateItem('SA-1', { addLabels: ['ahead'] });
          queued = true;
          return real[name](...args);
        };
      }
      p.send(msg);
      await waitFor(() => queued || ui.warnings.length, `${msg.type} to be queued`);
      Object.assign(s.host, real);
      const switched = s.switchTo(other);
      await waitFor(() => s.host.state.kind === 'opening', 'the switch to start');
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(s.host.state.kind, 'opening', `${msg.type}: the next vault waits for the writes`);
      fs.rmdirSync(lock);
      await Promise.all([ahead, switched]);
      assert.deepEqual(ui.warnings, [], msg.type);
      const item = await s.onDisk();
      assert.ok(saved({ ...item, labels: item.labels.filter((l) => l !== 'ahead') }), `${msg.type} is in the vault it was made in`);
      assert.ok(item.labels.includes('ahead'), `${msg.type}: so is the write before it`);
      assert.equal(itemFile(other), before, `${msg.type}: the next vault's item is as it was`);
      await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { removeLabels: ['ahead'] }));
      p.close();
      assert.deepEqual(await s.host.whenSettled(), { kind: 'closed' });
      s.setFolder(s.root);
    }
  } finally {
    ui.input = undefined;
    fs.rmSync(lock, { recursive: true, force: true });
    await s.host.dispose();
  }
});

test('a closed item past the first 500 of a vault can be edited, moved and commented on (SA-481)', { timeout: 5 * 60_000 }, async (t) => {
  const items = Array.from({ length: 505 }, (_, i) => ({ summary: `Synthetic ${i}`, status: i < 20 ? 'todo' : 'done' }));
  items.push({ summary: 'Synthetic item', status: 'done', priority: 'lowest' });
  const root = await makeBigVault(items);
  temps.push(root);
  // The vault is read whole about 15 times here, one file after another, and most of the test's time went on those reads
  // (SA-505). Nothing changes the other 505 items, so each of their files is read from disk once and then from memory. The
  // edited item's file always comes from disk.
  const readFile = fs.promises.readFile;
  const others = new Map();
  t.mock.method(fs.promises, 'readFile', (file, ...rest) => {
    if (path.dirname(file) !== path.join(root, 'items') || path.basename(file) === 'SA-506.md') {
      return readFile(file, ...rest);
    }
    if (!others.has(file)) {
      others.set(file, readFile(file, ...rest));
    }
    return others.get(file);
  });
  const s = await setup(root, 'SA-506');
  try {
    const p = await s.open();
    ui.pick = (rows) => rows[0];
    // Each edit goes through the whole vault several times, which took over 45 seconds on a busy machine when every file
    // came from disk: hence a limit of its own, above the 3 minutes other tests get and below the 6 a test file gets
    // (helpers/fileLimit.cjs). The edits share one wait that ends before it, so that a stuck edit is still named.
    const end = Date.now() + 4 * 60_000;
    for (const [msg, saved] of [
      [{ type: 'addComment', body: 'A synthetic comment' }, /^    body: A synthetic comment$/m],
      [{ type: 'saveSummary', text: 'Renamed', base: 'Synthetic item' }, /^summary: Renamed$/m],
      // Last, since only a closed item is past the first 500.
      [{ type: 'pickStatus' }, /^status: (?!done)/m],
    ]) {
      p.posts.length = 0;
      p.send(msg);
      await waitFor(() => p.posts.some((m) => m.type === 'editResult'), `${msg.type} to be answered`, end - Date.now());
      assert.deepEqual(ui.warnings, [], msg.type);
      assert.match(fs.readFileSync(path.join(root, 'items', 'SA-506.md'), 'utf8'), saved, `${msg.type} is on disk`);
    }
    p.close();
  } finally {
    await s.host.dispose();
  }
});

test('an edit sent while the vault is still opening is refused, and nothing is written once it opens (SA-469)', async () => {
  const s = await setup();
  try {
    const before = itemFile(s.root);
    const opened = s.open();
    ui.panels.at(-1).send({ type: 'addComment', body: 'A synthetic comment' });
    await opened;
    await waitFor(() => ui.warnings.length, 'the refusal');
    assert.match(ui.warnings[0], /was not open when this edit began/);
    assert.equal(itemFile(s.root), before);
  } finally {
    await s.host.dispose();
  }
});

test('text started in one vault goes to another only when the user agrees, and is kept when not (SA-482)', async () => {
  const s = await setup();
  const other = await makeVault();
  const asked = [];
  try {
    const p = await s.open();
    p.send({ type: 'ready' });
    await waitFor(() => p.posts.some((m) => m.state?.kind === 'open'), 'the first state');
    assert.equal(p.posts.find((m) => m.state?.kind === 'open').state.root, s.root, 'the page is told which vault it shows');
    await s.switchTo(other);
    // The same item in both vaults still gives the page a new state: the vault is part of it.
    await waitFor(() => p.posts.some((m) => m.state?.root === other), 'the other vault\'s state');

    const send = async (msg, answer) => {
      ui.confirm = (action, m, buttons) => (asked.push([m, action, buttons[0]]), answer ? action : undefined);
      asked.length = 0;
      const n = p.posts.length;
      p.send(msg);
      await waitFor(() => p.posts.slice(n).some((m) => m.type === 'editResult'), `${msg.type} to be answered`);
      return p.posts.slice(n).find((m) => m.type === 'editResult').outcome;
    };
    const first = itemFile(s.root);
    for (const [msg, action, keep, saved] of [
      [{ type: 'addComment', body: 'A synthetic comment' }, 'Add Here', 'Keep Text', /A synthetic comment/],
      // Each starts from the text both vaults have, so "changed on disk" alone would not ask.
      [{ type: 'saveSummary', text: 'Renamed', base: 'Synthetic item' }, 'Overwrite', 'Keep Draft', /^summary: Renamed$/m],
      [{ type: 'saveDescription', text: 'New text', base: '' }, 'Overwrite', 'Keep Draft', /New text/],
    ]) {
      const before = itemFile(other);
      assert.equal(await send(msg, false), 'cancelled', msg.type);
      assert.equal(itemFile(other), before, `${msg.type}: Cancel writes nothing`);
      assert.equal(asked.length, 1);
      assert.ok(asked[0][0].includes(s.root), `${msg.type}: the question names the vault the text came from`);
      assert.equal(asked[0][1], action);
      assert.equal(asked[0][2], keep, `${msg.type}: the first button, which has the keyboard, writes nothing (SA-639)`);
      assert.equal(await send(msg, true), 'saved', msg.type);
      assert.equal(asked.length, 1, `${msg.type}: one question`);
      assert.match(itemFile(other), saved);
    }
    // Text started in this vault is not asked about; text that names no vault is.
    assert.equal(await send({ type: 'addComment', body: 'Started here', root: other }, false), 'saved');
    assert.equal(asked.length, 0);
    assert.equal(await send({ type: 'addComment', body: 'From nowhere', root: undefined }, false), 'cancelled');
    assert.equal(asked.length, 1);
    assert.equal(itemFile(s.root), first, 'the first vault is as it was');
    assert.deepEqual(ui.warnings, []);
  } finally {
    ui.confirm = undefined;
    await s.host.dispose();
  }
});

test("a save's answer has the number the page gave it, and the vault it was for (SA-522)", async () => {
  const s = await setup();
  try {
    const p = await s.open();
    for (const [msg, outcome] of [
      [{ type: 'saveDescription', text: 'Longer', base: '', n: 7 }, 'saved'],
      [{ type: 'saveSummary', text: 'Renamed', base: 'Synthetic item', n: 8 }, 'saved'],
      [{ type: 'saveSummary', text: '', base: 'Renamed', n: 9 }, 'failed'],
    ]) {
      p.send(msg);
      const answer = () => p.posts.find((m) => m.type === 'editResult' && m.n === msg.n);
      await waitFor(answer, `${msg.type} ${msg.n} to be answered`);
      assert.equal(answer().outcome, outcome);
      assert.equal(answer().root, s.root);
    }
  } finally {
    await s.host.dispose();
  }
});

test('the button that has the keyboard when a save asks about a newer text keeps the draft (SA-639)', async () => {
  const s = await setup();
  try {
    const p = await s.open();
    await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { summary: 'Newer', description: 'Newer' }));
    const newer = itemFile(s.root);
    let asked;
    for (const [type, press, outcome] of [
      ['saveSummary', 0, 'cancelled'],
      ['saveDescription', 0, 'cancelled'],
      ['saveSummary', 1, 'saved'],
      ['saveDescription', 1, 'saved'],
    ]) {
      asked = [];
      ui.confirm = (_action, _m, buttons) => (asked.push(buttons), buttons[press]);
      const n = p.posts.length;
      p.send({ type, text: 'My draft', base: 'Older' });
      const answer = () => p.posts.slice(n).find((m) => m.type === 'editResult');
      await waitFor(answer, `${type} to be answered`);
      assert.equal(answer().outcome, outcome, type);
      assert.deepEqual(asked, [['Keep Draft', 'Overwrite']], type);
      if (press === 0) assert.equal(itemFile(s.root), newer, `${type}: nothing is written`);
    }
    assert.match(itemFile(s.root), /^summary: My draft$/m);
    assert.match(itemFile(s.root), /^My draft$/m);
  } finally {
    ui.confirm = undefined;
    await s.host.dispose();
  }
});

/** Sends a save, and returns the item the page had been told of when its answer came. */
async function shownWhenAnswered(p, msg) {
  p.send(msg);
  const at = () => p.posts.findIndex((m) => m.type === 'editResult' && m.n === msg.n);
  await waitFor(() => at() >= 0, `${msg.type} ${msg.n} to be answered`);
  assert.equal(p.posts[at()].outcome, 'saved');
  return p.posts.slice(0, at()).findLast((m) => m.type === 'state').state.model;
}

for (const [type, field, source] of [
  ['saveSummary', 'summary', 'summary'],
  ['saveDescription', 'description', 'descriptionSource'],
]) {
  test(`the page has the saved ${field} before the save's answer, so also when its draft was cancelled meanwhile (SA-639)`, async () => {
    const s = await setup();
    try {
      const p = await s.open();
      p.send({ type: 'ready' });
      await waitFor(() => p.posts.some((m) => m.state?.kind === 'open'), 'the first state');
      const base = field === 'summary' ? 'Synthetic item' : '';
      assert.equal((await shownWhenAnswered(p, { type, text: 'My draft', base, n: 1 }))[source], 'My draft');
    } finally {
      await s.host.dispose();
    }
  });

  test(`the page has the saved ${field} before the answer to an Overwrite of a text it first heard of while asked (SA-639)`, async () => {
    const s = await setup();
    try {
      const p = await s.open();
      p.send({ type: 'ready' });
      const told = (text) => p.posts.some((m) => m.state?.kind === 'open' && (text === undefined || m.state.model[source] === text));
      await waitFor(() => told(), 'the first state');
      const base = field === 'summary' ? 'Synthetic item' : '';
      // The other writer's text is on disk just before the save reads the item, so the page hears of it after Save.
      const fresh = s.host.fresh.bind(s.host);
      s.host.fresh = async (key) => {
        s.host.fresh = fresh;
        await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { [field]: 'Newer' }));
        return fresh(key);
      };
      let asked = 0;
      ui.confirm = async (action) => {
        asked++;
        await waitFor(() => told('Newer'), 'the page to hear of the newer text');
        return action;
      };
      assert.equal((await shownWhenAnswered(p, { type, text: 'My draft', base, n: 1 }))[source], 'My draft');
      assert.equal(asked, 1);
    } finally {
      ui.confirm = undefined;
      await s.host.dispose();
    }
  });
}

test('a text nobody changed is not written, nor asked about, whatever became of the one on disk (SA-522)', async () => {
  const s = await setup();
  const other = await makeVault();
  const asked = [];
  ui.confirm = (_action, m) => void asked.push(m);
  try {
    const p = await s.open();
    const send = async (msg) => {
      const n = p.posts.length;
      p.send(msg);
      await waitFor(() => p.posts.slice(n).some((m) => m.type === 'editResult'), `${msg.type} to be answered`);
      return p.posts.slice(n).find((m) => m.type === 'editResult').outcome;
    };
    const base = 'Why.\n\nDone when:\n- one';
    await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { description: base }));
    const first = itemFile(s.root);
    assert.equal(await send({ type: 'saveDescription', text: base, base }), 'saved');
    assert.equal(itemFile(s.root), first);

    await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { description: 'Newer', summary: 'Newer too' }));
    const newer = itemFile(s.root);
    assert.equal(await send({ type: 'saveDescription', text: `${base}\n`, base }), 'saved');
    assert.equal(await send({ type: 'saveSummary', text: 'Synthetic item', base: 'Synthetic item' }), 'saved');
    assert.equal(itemFile(s.root), newer, 'the newer text was written over');
    assert.deepEqual(asked, []);
    // One that was changed still asks.
    assert.equal(await send({ type: 'saveDescription', text: `${base}\n- two`, base }), 'cancelled');
    assert.equal(asked.length, 1);

    // In another vault the text it started from says nothing about this one's item.
    await s.switchTo(other);
    const there = itemFile(other);
    assert.equal(await send({ type: 'saveDescription', text: base, base }), 'cancelled');
    assert.match(asked[1], /another vault/);
    assert.equal(itemFile(other), there);
  } finally {
    ui.confirm = undefined;
    await s.host.dispose();
  }
});

test('the description editor last chosen is what every panel is told, and nothing else is kept (SA-522)', async () => {
  const kept = new Map();
  const memento = { get: (k) => kept.get(k), update: async (k, v) => void kept.set(k, v) };
  const s = await setup(undefined, 'SA-1', { memento });
  try {
    const p = await s.open();
    const told = () => p.posts.filter((m) => m.state?.kind === 'open').map((m) => m.state.descriptionEditor);
    p.send({ type: 'ready' });
    await waitFor(() => told().length === 1, 'the first state');
    p.send({ type: 'descriptionEditor', editor: 'markdown' });
    await waitFor(() => told().length === 2, 'the choice');
    for (const editor of ['other', undefined, { markdown: 1 }]) p.send({ type: 'descriptionEditor', editor });
    p.send({ type: 'descriptionEditor', editor: 'formatted' });
    await waitFor(() => told().length === 3, 'the choice taken back');
    assert.deepEqual(told(), ['formatted', 'markdown', 'formatted']);
    assert.deepEqual([...kept], [['claudeSessions.vault.descriptionEditor', 'formatted']]);
  } finally {
    await s.host.dispose();
  }
});

/** Runs `change(svc)` on a vault as another program would. */
async function byAnotherWriter(root, change) {
  const svc = new BriefVaultService({ log: () => undefined });
  try {
    await svc.open(root);
    await change(svc);
  } finally {
    await svc.close();
  }
}

test('a priority or an assignee another writer changed while it was being chosen is replaced only when the user agrees (SA-498)', async () => {
  const s = await setup();
  const asked = [];
  try {
    const p = await s.open();
    const send = async (type) => {
      const n = p.posts.length;
      asked.length = 0;
      p.send({ type });
      await waitFor(() => p.posts.slice(n).some((m) => m.type === 'editResult'), `${type} to be answered`);
      return p.posts.slice(n).find((m) => m.type === 'editResult').outcome;
    };
    /** Answers the picker with `match`, after another writer has made `change`. */
    const lateThan = (change, match) => async (rows) => {
      await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', change));
      return rows.find(match);
    };
    for (const { type, other, match, action, question, kept, saved } of [
      {
        type: 'pickPriority',
        other: { priority: 'low' },
        match: (r) => r.priority === 'high',
        action: 'Set Anyway',
        question: /^SA-1's priority changed to Low while you were choosing\. Set it to High anyway\?$/,
        kept: /^priority: low$/m,
        saved: /^priority: high$/m,
      },
      {
        type: 'pickAssignee',
        other: { assignee: 'another-agent' },
        match: (r) => r.value === 'other',
        action: 'Change Anyway',
        question: /^SA-1's assignee changed to another-agent while you were choosing\. Assign it to a-synthetic-agent anyway\?$/,
        kept: /^assignee: another-agent$/m,
        saved: /^assignee: a-synthetic-agent$/m,
      },
    ]) {
      for (const agree of [false, true]) {
        await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { priority: 'medium', assignee: null }));
        await waitFor(() => s.host.item('SA-1').priority === 'medium' && !s.host.item('SA-1').assignee, 'the item to be as it began');
        ui.pick = lateThan(other, match);
        ui.input = 'a-synthetic-agent';
        ui.confirm = (a, m, buttons) => (asked.push([a, m, buttons]), ui.ran.push(['question']), agree ? a : undefined);
        steps();
        assert.equal(await send(type), agree ? 'saved' : 'cancelled', type);
        assert.equal(asked.length, 1, `${type}: one question`);
        const shown = type === 'pickAssignee' ? ['on', 'off', 'on', 'off'] : ['on', 'off'];
        assert.deepEqual(steps(), [...shown, 'keyboard', 'question', 'keyboard'], `${type}: the panel takes the keyboard after the choice (SA-525) and after the question (SA-516)`);
        assert.equal(asked[0][0], action);
        assert.match(asked[0][1], question);
        assert.deepEqual(asked[0][2], ['Leave It', action], `${type}: the first button, which has the keyboard, writes nothing (SA-639)`);
        assert.match(itemFile(s.root), agree ? saved : kept);
      }
    }
    assert.deepEqual(ui.warnings, []);
  } finally {
    ui.confirm = undefined;
    ui.input = undefined;
    await s.host.dispose();
  }
});

// `mine` is what the user chose or typed. `q` is the question about `v`, which another writer put there; `again` for a further one.
const textSave = (field, type) => ({
  field, start: 'First', mine: 'My draft', msg: { type, text: 'My draft', base: 'First' }, values: ['Second', 'Third', 'Fourth'], keep: 'Keep Draft',
  q: (_v, again) => `SA-1's ${field} changed on disk${again ? ' again while you were being asked about it' : ' while you were editing it'}.`,
});
const TEXT_SAVES = [textSave('summary', 'saveSummary'), textSave('description', 'saveDescription')];
for (const { field, start, mine, msg, pick, values, keep, q, elsewhere } of [
  {
    field: 'priority', start: 'medium', mine: 'high', msg: { type: 'pickPriority' }, pick: row((r) => r.priority === 'high'), values: ['low', 'lowest', 'highest'], keep: 'Leave It',
    q: (v) => `SA-1's priority changed to ${v[0].toUpperCase()}${v.slice(1)} while you were choosing. Set it to High anyway?`,
  },
  {
    field: 'assignee', start: null, mine: 'a-synthetic-agent', msg: { type: 'pickAssignee' }, pick: row((r) => r.value === 'other'), values: ['second-agent', null, 'fourth-agent'], keep: 'Leave It',
    q: (v) => `SA-1's assignee changed to ${v ?? 'nobody'} while you were choosing. Assign it to a-synthetic-agent anyway?`,
  },
  ...TEXT_SAVES,
  ...TEXT_SAVES.map((e) => ({
    ...e,
    msg: { ...e.msg, root: 'elsewhere' },
    elsewhere: true,
    q: (v, again) => (again ? e.q(v, true) : `This ${e.field} was started for SA-1 in another vault, elsewhere.`),
  })),
]) {
  test(`the ${field}${elsewhere ? ', saved from another vault,' : ''} that changes again while its question is open is asked about again, and is saved when it does not (SA-591)`, async () => {
    const s = await setup();
    try {
      const p = await s.open();
      deafen(s.host);
      const change = (patch) => byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', patch));
      const [second, third, fourth] = values;
      for (const { what, during, answers, about, outcome, left } of [
        { what: 'not again', during: [], answers: [1], about: [second], outcome: 'saved', left: mine },
        { what: 'another field', during: [{ category: 'ui' }], answers: [1], about: [second], outcome: 'saved', left: mine },
        { what: 'again, kept', during: [{ [field]: third }], answers: [1, 0], about: [second, third], outcome: 'cancelled', left: third },
        { what: 'twice more, replaced', during: [{ [field]: third }, { [field]: fourth }], answers: [1, 1, 1], about: [second, third, fourth], outcome: 'saved', left: mine },
        { what: 'to what the user chose', during: [{ [field]: mine }], answers: [1], about: [second], outcome: pick ? 'cancelled' : 'saved', left: mine },
      ]) {
        await change({ [field]: start, category: 'data' });
        await s.host.snapshot();
        const asked = [];
        if (!pick) await change({ [field]: second });
        ui.pick = async (rows) => (await change({ [field]: second }), pick(rows));
        ui.input = 'a-synthetic-agent';
        ui.confirm = async (_action, m, buttons) => {
          const n = asked.push(m) - 1;
          assert.equal(buttons[0], keep, `${what}: the first button writes nothing`);
          if (during[n]) await change(during[n]);
          return buttons[answers[n] ?? 0];
        };
        assert.equal(await edited(p, msg), outcome, `${what}: ${ui.warnings}`);
        assert.deepEqual(asked, about.map((v, i) => q(v, i > 0)), what);
        const item = await s.onDisk();
        assert.equal(item[field] ?? null, left, what);
        assert.equal(item.category, what === 'another field' ? 'ui' : 'data', `${what}: the other field is as it was left`);
      }
      assert.deepEqual(ui.warnings, []);
    } finally {
      ui.confirm = ui.input = undefined;
      await s.host.dispose();
    }
  });
}

for (const [how, leave] of [
  ['hidden', (p) => p.hide()],
  ['closed', (p) => p.close()],
]) {
  test(`a panel ${how} while its question is open does not take the keyboard, and the edit still lands (SA-516)`, async () => {
    const s = await setup();
    try {
      await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { assignee: 'a-synthetic-agent' }));
      const p = await s.open();
      ui.pick = (rows) => rows.find((r) => r.value === null);
      ui.confirm = (action) => (leave(p), steps(), action);
      p.send({ type: 'pickAssignee' });
      await waitFor(async () => ui.warnings.length || !(await s.onDisk()).assignee, 'the item to be unassigned');
      assert.deepEqual(ui.warnings, []);
      assert.deepEqual(steps(), []);
    } finally {
      ui.confirm = undefined;
      await s.host.dispose();
    }
  });
}

test('a picker or box given up leaves the keyboard where the user went, and a panel that cannot take it still saves (SA-525)', async () => {
  const s = await setup();
  try {
    const p = await s.open();
    const send = async (type) => {
      const n = p.posts.length;
      p.send({ type });
      await waitFor(() => p.posts.slice(n).some((m) => m.type === 'editResult'), `${type} to be answered`);
      return p.posts.slice(n).find((m) => m.type === 'editResult').outcome;
    };
    // Escape has its own key binding: the extension can't tell it from a click elsewhere, so it does nothing itself.
    ui.pick = () => undefined;
    for (const type of ['pickStatus', 'pickPriority', 'pickAssignee', 'pickLabels']) {
      assert.equal(await send(type), 'cancelled', type);
      assert.deepEqual(steps(), ['on', 'off'], type);
    }
    ui.pick = (rows) => rows.find((r) => r.value === 'other');
    assert.equal(await send('pickAssignee'), 'cancelled');
    assert.deepEqual(steps(), ['on', 'off', 'on', 'off'], 'the box given up');

    ui.run = async (id) => {
      if (id === 'workbench.action.focusActiveEditorGroup') throw new Error('refused');
    };
    ui.pick = (rows) => rows.find((r) => r.priority === 'high');
    assert.equal(await send('pickPriority'), 'saved');
    assert.deepEqual(steps(), ['on', 'off', 'keyboard']);
    assert.match(itemFile(s.root), /^priority: high$/m);
    assert.deepEqual(ui.warnings, []);
  } finally {
    ui.run = undefined;
    await s.host.dispose();
  }
});

test('an item whose file cannot be read is not said to be gone, and nothing is written (SA-526)', async () => {
  const s = await setup();
  try {
    const p = await s.open();
    const broken = '---\nthis: [is not: valid\n---\n';
    ui.pick = (rows) => {
      fs.writeFileSync(path.join(s.root, 'items', 'SA-1.md'), broken);
      return rows.find((r) => r.priority === 'high');
    };
    p.send({ type: 'pickPriority' });
    await waitFor(() => ui.warnings.length, 'the refusal');
    assert.match(ui.warnings[0], /^Could not change the priority of SA-1: SA-1 is in the agent vault, but its file could not be read\. items.SA-1\.md: /);
    assert.equal(p.posts.find((m) => m.type === 'editResult').outcome, 'failed');
    assert.equal(itemFile(s.root), broken);
  } finally {
    await s.host.dispose();
  }
});

/**
 * From `on()`, `items/` cannot be listed, so core keeps the items it has, and the item's own file cannot be read, so it
 * keeps the old copy of that too. Another writer has changed the file just before.
 */
function unreadable(t, root) {
  const items = path.join(root, 'items');
  const own = path.join(items, 'SA-1.md');
  let refused;
  for (const [name, target] of [['readdir', items], ['readFile', own]]) {
    const real = fs.promises[name];
    t.mock.method(fs.promises, name, (p, ...rest) => (refused && String(p) === target ? (refused.add(name), Promise.reject(new Error('EBUSY: a synthetic refusal'))) : real(p, ...rest)));
  }
  return {
    on() {
      fs.appendFileSync(own, "\nAnother writer's text\n");
      refused = new Set();
    },
    /** Lets both be read again; whether the folder was refused meanwhile. */
    off() {
      const was = refused?.has('readdir') ?? false;
      refused = undefined;
      return was;
    },
  };
}

test('no edit is written over an item that could not be read again after the choice or the answer (SA-526)', async (t) => {
  const s = await setup();
  const disk = unreadable(t, s.root);
  try {
    const p = await s.open();
    deafen(s.host);
    const high = row((r) => r.priority === 'high');
    const someone = row((r) => r.value === 'other');
    const change = (patch) => byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', patch));
    for (const { what, msg, pick, start, meanwhile, asks } of [
      // It fails while the picker is open.
      ...EDITS.filter((e) => e.pick).map((e) => ({ what: e.msg.type, ...e })),
      // It fails while a question is open.
      { what: 'assignee, Reassign?', msg: { type: 'pickAssignee' }, pick: someone, start: { assignee: 'another-agent' }, asks: /^another-agent holds SA-1\. Reassign it to a-synthetic-agent\?$/ },
      { what: 'priority, asked about', msg: { type: 'pickPriority' }, pick: high, meanwhile: { priority: 'low' }, asks: true },
      { what: 'assignee, asked about', msg: { type: 'pickAssignee' }, pick: someone, meanwhile: { assignee: 'another-agent' }, asks: true },
      { what: 'summary, asked about', msg: { type: 'saveSummary', text: 'Renamed', base: 'An older summary' }, asks: true },
      { what: 'description, asked about', msg: { type: 'saveDescription', text: 'New text', base: 'An older text' }, asks: true },
      { what: 'comment, asked about', msg: { type: 'addComment', body: 'A synthetic comment', root: 'another vault' }, asks: true },
    ]) {
      await change({ priority: 'medium', assignee: null, labels: ['old'], ...start });
      await s.host.snapshot();
      ui.warnings.length = p.posts.length = 0;
      let before;
      const asked = [];
      const fail = () => {
        disk.on();
        before = itemFile(s.root);
      };
      ui.input = 'a-synthetic-agent';
      ui.pick = async (rows) => {
        if (meanwhile) {
          await change(meanwhile);
        }
        if (!asks) {
          fail();
        }
        return pick(rows);
      };
      ui.confirm = (action, m) => (asked.push(m), fail(), action);
      p.send(msg);
      const result = () => p.posts.find((m) => m.type === 'editResult');
      await waitFor(result, `${what} to be answered`);
      assert.equal(asked.length, asks ? 1 : 0, `${what}: ${asked}`);
      if (asks instanceof RegExp) assert.match(asked[0], asks);
      assert.ok(disk.off(), `${what}: the folder was looked at after the choice`);
      assert.equal(itemFile(s.root), before, `${what}: the file is as the other writer left it`);
      assert.equal(result().outcome, 'failed', what);
      assert.match(ui.warnings.join(), /The agent vault could not be read\. items: .*a synthetic refusal/, what);
    }
  } finally {
    disk.off();
    ui.input = ui.confirm = undefined;
    await s.host.dispose();
  }
});

test("a file that breaks after the edit's re-read is not written over, and core's reason is shown (SA-598)", async () => {
  const s = await setup();
  try {
    const p = await s.open();
    deafen(s.host);
    const good = itemFile(s.root);
    const broken = '---\nthis: [is not: valid\n---\nText another program left\n';
    for (const { msg, pick, input } of EDITS) {
      fs.writeFileSync(path.join(s.root, 'items', 'SA-1.md'), good);
      await s.host.fresh('SA-1');
      ui.warnings.length = p.posts.length = 0;
      ui.pick = pick;
      ui.input = input;
      const fresh = s.host.fresh.bind(s.host);
      s.host.fresh = async (key) => {
        s.host.fresh = fresh;
        const got = await fresh(key);
        fs.writeFileSync(path.join(s.root, 'items', 'SA-1.md'), broken);
        return got;
      };
      p.send(msg);
      const result = () => p.posts.find((m) => m.type === 'editResult');
      await waitFor(result, `${msg.type} to be answered`);
      assert.equal(itemFile(s.root), broken, `${msg.type}: the file is as it was left`);
      assert.equal(result().outcome, 'failed', msg.type);
      const reason = /SA-1 was not changed, because its file cannot be read\. .*items\/SA-1\.md: Frontmatter is not valid YAML/;
      assert.match(result().error, reason, `${msg.type}: the page has the reason`);
      assert.equal(ui.warnings.length, 1, msg.type);
      assert.match(ui.warnings[0], reason, `${msg.type}: so does the notification`);
    }
  } finally {
    ui.input = undefined;
    await s.host.dispose();
  }
});

test('an item deleted while an edit of it was open is said to be gone, and nothing is written (SA-498)', async () => {
  const s = await setup();
  try {
    const p = await s.open();
    ui.pick = async (rows) => {
      await byAnotherWriter(s.root, (svc) => svc.deleteItem('SA-1'));
      return rows.find((r) => r.priority === 'high');
    };
    p.send({ type: 'pickPriority' });
    await waitFor(() => ui.warnings.length, 'the refusal');
    assert.deepEqual(ui.warnings, ['Could not change the priority of SA-1: SA-1 is no longer in the vault.']);
    assert.equal(p.posts.find((m) => m.type === 'editResult').outcome, 'failed');
    assert.equal(fs.existsSync(path.join(s.root, 'items', 'SA-1.md')), false);
  } finally {
    await s.host.dispose();
  }
});

test('a page hidden while its comment is saved gets the answer when it comes back, once there is one (SA-787)', async () => {
  const s = await setup();
  const lock = path.join(s.root, '.write-lock');
  try {
    const p = await s.open();
    /** Shows the panel again, its new page waiting for comment `n`, and gives the answers it gets at once. */
    const back = async (n) => {
      p.hide();
      p.posts.length = 0;
      p.show();
      assert.equal((await s.host.whenSettled()).kind, 'open');
      p.send({ type: 'ready', ...(n === undefined ? {} : { waits: [{ op: 'comment', n, root: s.root }] }) });
      await waitFor(() => p.posts.some((m) => m.type === 'state'), 'the page to be drawn');
      await new Promise((r) => setTimeout(r, 20));
      return p.posts.filter((m) => m.type === 'editResult');
    };
    p.send({ type: 'ready' });
    fs.mkdirSync(lock);
    p.send({ type: 'addComment', body: 'A synthetic comment', n: 1 });
    assert.deepEqual(await back(1), [], 'one still being saved is not answered');
    assert.doesNotMatch(itemFile(s.root), /A synthetic comment/);
    p.hide();
    p.posts.length = 0;
    fs.rmdirSync(lock);
    await waitFor(() => p.posts.some((m) => m.type === 'editResult'), 'the comment to be saved');
    assert.deepEqual(await back(1), [{ type: 'editResult', op: 'comment', n: 1, root: s.root, outcome: 'saved' }]);
    assert.deepEqual(await back(), [], 'a page that waits for nothing is told nothing');
    assert.equal(itemFile(s.root).split('A synthetic comment').length, 2, 'it is there once');

    p.posts.length = 0;
    p.send({ type: 'addComment', body: '   ', n: 2 });
    await waitFor(() => p.posts.some((m) => m.type === 'editResult'), 'the refusal');
    assert.deepEqual(await back(2), [{ type: 'editResult', op: 'comment', n: 2, root: s.root, outcome: 'failed', error: 'A comment cannot be empty.' }]);

    // One the panel never heard of: the box must not stay locked.
    const [unknown] = await back(3);
    assert.deepEqual([unknown.n, unknown.outcome], [3, 'failed']);
    assert.match(unknown.error, /may not have been added/);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
    await s.host.dispose();
  }
});

/** From here on, this window no longer hears of changes on disk: what it has in memory changes only by its own reads and writes. */
function deafen(host) {
  // On a change, and once when the watcher is ready.
  for (const name of ['emitSnapshot', 'checkOnceWatching']) {
    assert.equal(typeof host.service[name], 'function', `core reloads through ${name}`);
    host.service[name] = async () => undefined;
  }
}

/** Sends `msg`, or a message of that type, from the page and returns how the edit ended. */
async function edited(p, msg) {
  const n = p.posts.length;
  p.send(typeof msg === 'string' ? { type: msg } : msg);
  const result = () => p.posts.slice(n).find((m) => m.type === 'editResult');
  await waitFor(result, `${msg.type ?? msg} to be answered`);
  return result().outcome;
}

test('each picker opens before anything is read, and an edit looks through the vault twice at most and reads only changed files (SA-514, SA-526)', async (t) => {
  const s = await setup();
  try {
    await byAnotherWriter(s.root, (svc) => svc.createItem({ project: 'SA', summary: 'Another synthetic item' }));
    const p = await s.open();
    // The watcher reloads the vault after each write: not part of the edit, and it would be counted in the next one.
    deafen(s.host);
    // The vault's own files that are read, the items' and the projects'.
    const read = new Set();
    const readFile = fs.promises.readFile;
    t.mock.method(fs.promises, 'readFile', (file, ...rest) => {
      const [folder, name] = path.relative(s.root, String(file)).split(path.sep);
      if (name && ['items', 'projects'].includes(folder)) read.add(name);
      return readFile(file, ...rest);
    });
    // Each look through the vault: what core reads again of it is up to core.
    let loads = 0;
    const vault = s.host.service.requireVault();
    const load = vault.load.bind(vault);
    vault.load = (...args) => (loads++, load(...args));
    let checks = 0;
    const fresh = s.host.fresh.bind(s.host);
    s.host.fresh = (key) => (checks++, fresh(key));
    await s.host.service.reload();
    assert.deepEqual([loads, [...read].sort()], [1, ['SA-1.md', 'SA-2.md', 'SA.md']], 'a read of the whole vault is counted');
    // Core reads a file again for the first few seconds after it changed, whatever its stat says.
    await waitFor(async () => (read.clear(), await s.host.snapshot(), !read.size), 'a look through the vault that reads no file');
    await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-2', { priority: 'low' }));
    read.clear();
    await s.host.fresh('SA-2');
    assert.deepEqual([...read], ['SA-2.md'], 'a changed file is read again, and no other');
    await waitFor(async () => (read.clear(), await s.host.snapshot(), !read.size), 'that file to settle too');
    for (const { msg, pick, input, saved } of EDITS.filter((e) => e.pick)) {
      loads = checks = 0;
      read.clear();
      ui.pick = (rows) => {
        assert.deepEqual([loads, checks, read.size], [0, 0, 0], `${msg.type}: the picker opened before any read`);
        return pick(rows);
      };
      ui.input = input;
      assert.equal(await edited(p, msg.type), 'saved', `${msg.type}: ${ui.warnings}`);
      assert.equal(checks, 1, `${msg.type}: read again after the choice`);
      assert.ok(loads <= 2, `${msg.type}: ${loads} looks through the vault`);
      assert.deepEqual([...read], ['SA-1.md'], `${msg.type}: only the item's own file is read`);
      assert.ok(saved(await s.onDisk()), `${msg.type} is on disk`);
    }
  } finally {
    ui.input = undefined;
    await s.host.dispose();
  }
});

for (const [who, write] of [
  ['another program made', (s, change) => byAnotherWriter(s.root, change)],
  // Not awaited: the picker opens while the write is still running.
  ['this window is still writing', (s, change) => void change(s.host)],
]) {
  test(`a picker opened from memory does not overwrite a change ${who} (SA-514)`, async () => {
    const s = await setup();
    try {
      const p = await s.open();
      deafen(s.host);
      const asked = [];
      ui.confirm = (action, m) => void asked.push(m);
      ui.input = 'a-synthetic-agent';
      const current = (rows) => rows.find((r) => r.description === 'current');

      // Both a new value and the one the picker wrongly marks as current are asked about.
      for (const [choice, other, word] of [['high', 'low', 'Low'], ['medium', 'lowest', 'Lowest']]) {
        await s.host.updateItem('SA-1', { priority: 'medium' });
        await write(s, (v) => v.updateItem('SA-1', { priority: other }));
        ui.pick = (rows) => {
          assert.equal(current(rows).priority, 'medium', 'the picker opened from before the change');
          return rows.find((r) => r.priority === choice);
        };
        asked.length = 0;
        assert.equal(await edited(p, 'pickPriority'), 'cancelled');
        assert.equal(asked.length, 1, `${choice}: one question`);
        assert.match(asked[0], new RegExp(`^SA-1's priority changed to ${word} while you were choosing\\.`));
        assert.equal((await s.onDisk()).priority, other);
      }

      await write(s, (v) => v.updateItem('SA-1', { assignee: 'another-agent' }));
      ui.pick = (rows) => (assert.equal(current(rows), undefined), rows.find((r) => r.value === 'other'));
      asked.length = 0;
      assert.equal(await edited(p, 'pickAssignee'), 'cancelled');
      assert.deepEqual(asked, ["SA-1's assignee changed to another-agent while you were choosing. Assign it to a-synthetic-agent anyway?"]);
      assert.equal((await s.onDisk()).assignee, 'another-agent');
      // Marked current, held by someone else by now.
      await write(s, (v) => v.updateItem('SA-1', { assignee: 'third-agent' }));
      ui.pick = current;
      asked.length = 0;
      assert.equal(await edited(p, 'pickAssignee'), 'cancelled');
      assert.deepEqual(asked, ["SA-1's assignee changed to third-agent while you were choosing. Assign it to another-agent anyway?"]);
      assert.equal((await s.onDisk()).assignee, 'third-agent');

      const { TRANSITIONS } = s.host.rules();
      const offered = [];
      await write(s, (v) => v.transition('SA-1', 'blocked'));
      ui.pick = (rows) => (offered.push(rows.map((r) => r.status)), offered.length === 1 ? rows.find((r) => r.status === 'done') : undefined);
      assert.equal(await edited(p, 'pickStatus'), 'cancelled');
      assert.deepEqual(offered, [[...TRANSITIONS.todo], [...TRANSITIONS.blocked]], 'asked again, from the new status');
      assert.equal((await s.onDisk()).status, 'blocked');

      await write(s, (v) => v.updateItem('SA-1', { addLabels: ['theirs'] }));
      ui.pick = (rows) => (assert.ok(!rows.some((r) => r.label === 'theirs')), []);
      assert.equal(await edited(p, 'pickLabels'), 'saved');
      assert.deepEqual((await s.onDisk()).labels, ['theirs'], 'only the label that was unticked goes');
      assert.deepEqual(ui.warnings, []);
    } finally {
      ui.confirm = undefined;
      ui.input = undefined;
      await s.host.dispose();
    }
  });
}

test('choosing the value an item already has writes nothing and asks nothing (SA-514)', async () => {
  const s = await setup();
  try {
    await byAnotherWriter(s.root, (svc) => svc.updateItem('SA-1', { assignee: 'an-agent' }));
    const p = await s.open();
    const before = itemFile(s.root);
    ui.confirm = (_action, m) => assert.fail(m);
    ui.pick = (rows) => rows.find((r) => r.description === 'current');
    for (const type of ['pickPriority', 'pickAssignee']) {
      assert.equal(await edited(p, type), 'cancelled', `${type}: ${ui.warnings}`);
    }
    assert.equal(itemFile(s.root), before);
  } finally {
    ui.confirm = undefined;
    await s.host.dispose();
  }
});

test('a picker asked for on an item already gone does not open, and says so (SA-514)', async () => {
  const s = await setup();
  try {
    const p = await s.open();
    await byAnotherWriter(s.root, (svc) => svc.deleteItem('SA-1'));
    await waitFor(() => !s.host.item('SA-1'), 'the panel to hear of it');
    ui.pick = () => assert.fail('a picker opened');
    for (const [type, op] of [['pickStatus', 'status'], ['pickPriority', 'priority'], ['pickAssignee', 'assignee'], ['pickLabels', 'labels']]) {
      ui.warnings.length = 0;
      assert.equal(await edited(p, type), 'failed');
      assert.deepEqual(ui.warnings, [`Could not change the ${op} of SA-1: SA-1 is no longer in the vault.`]);
    }
  } finally {
    await s.host.dispose();
  }
});

// ---- unsent text (SA-794) ----

const newStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-unsent-'));
  temps.push(dir);
  return dir;
};
const stored = (dir) => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
const typed = (p, field, draft, root) => p.send({ type: 'unsent', field, draft, ...(root ? { root } : {}) });
/** What a page that has just loaded is given: the unsent texts, or undefined. */
async function given(s, p) {
  p.posts.length = 0;
  assert.equal((await s.host.whenSettled()).kind, 'open');
  p.send({ type: 'ready' });
  await waitFor(() => p.posts.some((m) => m.type === 'state'), 'the page to be drawn');
  await new Promise((r) => setTimeout(r, 20));
  return p.posts.find((m) => m.type === 'unsent')?.texts;
}

test('unsent text comes back in a tab opened again and in a new window, until it is cleared or saved (SA-794)', async () => {
  const unsentDir = newStore();
  let s = await setup(undefined, 'SA-1', { unsentDir });
  const { root } = s;
  try {
    let p = await s.open();
    assert.equal(await given(s, p), undefined);
    typed(p, 'comment', { text: 'A comment' });
    typed(p, 'summary', { text: 'Renamed', base: 'Synthetic item' });
    typed(p, 'description', { text: 'New text', base: '', mode: 'markdown' });
    p.close();
    p = await s.open();
    const all = { summary: { text: 'Renamed', base: 'Synthetic item' }, description: { text: 'New text', base: '', mode: 'markdown' }, comment: { text: 'A comment' } };
    assert.deepEqual(await given(s, p), all);

    // Another window, on the same storage.
    await s.host.dispose();
    s = await setup(root, 'SA-1', { unsentDir });
    p = await s.open();
    assert.deepEqual(await given(s, p), all);
    for (const [field, draft] of Object.entries(all)) typed(p, field, draft);

    typed(p, 'description', null);
    assert.equal(await edited(p, { type: 'saveSummary', text: 'Renamed', base: 'Synthetic item' }), 'saved');
    p.close();
    p = await s.open();
    assert.deepEqual(await given(s, p), { comment: { text: 'A comment' } });
    typed(p, 'comment', all.comment);
    typed(p, 'comment', null);
    assert.deepEqual(fs.readdirSync(unsentDir), []);
    assert.doesNotMatch(itemFile(root), /A comment|New text/);
  } finally {
    await s.host.dispose();
  }
});

test('unsent text shows only in its own vault, and waits there while the page has another vault\'s (SA-794)', async () => {
  const unsentDir = newStore();
  const [a, b] = [await makeVault(), await makeVault()];
  const s = await setup(a, 'SA-1', { unsentDir });
  try {
    let p = await s.open();
    await given(s, p);
    typed(p, 'comment', { text: 'For a' }, a);
    p.close();
    p = await s.open();
    await s.switchTo(b);
    assert.equal(await given(s, p), undefined, "b's item is given a's text");
    typed(p, 'comment', { text: 'For b' }, b);

    // Back in a, the page still has b's text: a's is given too, and again once b's is gone from the box.
    p.posts.length = 0;
    await s.switchTo(a);
    const gave = () => p.posts.filter((m) => m.type === 'unsent');
    await waitFor(() => gave().length === 1, "a's text");
    assert.deepEqual([gave()[0].root, gave()[0].texts], [a, { comment: { text: 'For a' } }]);
    typed(p, 'comment', null, b);
    assert.deepEqual(gave()[1]?.texts, { comment: { text: 'For a' } });
    assert.doesNotMatch(stored(unsentDir), /For b/);
  } finally {
    await s.host.dispose();
  }
});

test('a comment being added when its tab closed is still on its way in the next one, and is added once (SA-794)', async () => {
  const unsentDir = newStore();
  const s = await setup(undefined, 'SA-1', { unsentDir });
  const lock = path.join(s.root, '.write-lock');
  const answers = (p) => p.posts.filter((m) => m.type === 'editResult');
  const send = (p, body, n) => {
    const sent = { n, author: 'user', from: 0 };
    typed(p, 'comment', { text: body, sent });
    p.send({ type: 'addComment', body, n });
    return { comment: { text: body, sent } };
  };
  try {
    let p = await s.open();
    await given(s, p);
    fs.mkdirSync(lock);
    const first = send(p, 'A synthetic comment', 1);
    assert.match(stored(unsentDir), /"n":1/, 'that it was sent is on disk before the vault has it');
    p.close();
    p = await s.open();
    assert.deepEqual(await given(s, p), first);
    assert.deepEqual(answers(p), [], 'one still being saved is not answered');
    fs.rmdirSync(lock);
    await waitFor(() => answers(p).length, 'the answer in the new tab');
    assert.deepEqual(answers(p), [{ type: 'editResult', op: 'comment', n: 1, root: s.root, outcome: 'saved' }]);
    assert.ok(p.posts.findLastIndex((m) => m.type === 'state') < p.posts.indexOf(answers(p)[0]), 'the comment is drawn before the answer');
    assert.equal(itemFile(s.root).split('A synthetic comment').length, 2, 'it is there once');

    // Added while no tab is open: nothing is left to send.
    fs.mkdirSync(lock);
    send(p, 'A second comment', 2);
    p.close();
    fs.rmdirSync(lock);
    await waitFor(() => /A second comment/.test(itemFile(s.root)) && !fs.readdirSync(unsentDir).length, 'the second comment');
    p = await s.open();
    assert.equal(await given(s, p), undefined);

    // Refused while no tab is open: the text is back, with the reason.
    const good = itemFile(s.root);
    fs.mkdirSync(lock);
    const third = send(p, 'A third comment', 3);
    p.close();
    fs.writeFileSync(path.join(s.root, 'items', 'SA-1.md'), '---\nthis: [is not: valid\n---\n');
    fs.rmdirSync(lock);
    await waitFor(() => ui.warnings.length, 'the refusal');
    fs.writeFileSync(path.join(s.root, 'items', 'SA-1.md'), good);
    p = await s.open();
    await waitFor(() => s.host.item('SA-1'), 'the item to be read again');
    assert.deepEqual(await given(s, p), third);
    assert.deepEqual(answers(p).map((m) => [m.n, m.outcome]), [[3, 'failed']]);
    assert.doesNotMatch(answers(p)[0].error, /may not have been added/);
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
    await s.host.dispose();
  }
});

test('text that was saved after all is not given back, and a comment sent before a reload is not said to be on its way (SA-794)', async () => {
  const unsentDir = newStore();
  let s = await setup(undefined, 'SA-1', { unsentDir });
  const { root } = s;
  try {
    const p = await s.open();
    await given(s, p);
    typed(p, 'summary', { text: 'Synthetic item', base: 'An older one' });
    typed(p, 'comment', { text: 'Sent', sent: { n: 7, author: 'user', from: 0 } });
    p.close();
    await s.host.dispose();
    s = await setup(root, 'SA-1', { unsentDir });
    const next = await s.open();
    assert.deepEqual(Object.keys(await given(s, next)), ['comment']);
    const [answer] = next.posts.filter((m) => m.type === 'editResult');
    assert.deepEqual([answer.n, answer.outcome], [7, 'failed']);
    assert.match(answer.error, /may not have been added/);
    assert.doesNotMatch(stored(unsentDir), /An older one/);
  } finally {
    await s.host.dispose();
  }
});

// ---- the answer to a summary or description save that ended with no page there (SA-827) ----

const TEXTS = {
  summary: { type: 'saveSummary', base: 'Synthetic item', onDisk: (s) => s.host.item('SA-1')?.summary },
  description: { type: 'saveDescription', base: '', mode: 'markdown', onDisk: (s) => s.host.item('SA-1')?.description },
};
const editAnswers = (p) => p.posts.filter((m) => m.type === 'editResult');
/** The page saves `text` as its save `n`: it says what it has unsent, then asks. */
function saveText(p, field, text, n) {
  const { type, base, mode } = TEXTS[field];
  typed(p, field, { text, base, mode, saving: n });
  p.send({ type, text, base, n });
}

for (const field of ['summary', 'description']) {
  const { base, mode } = TEXTS[field];
  const draft = (text, more = {}) => ({ text, base, ...(mode && { mode }), ...more });

  test(`a page hidden while its ${field} is saved gets the answer when it comes back, and the saved text is never kept again (SA-827)`, async () => {
    const unsentDir = newStore();
    const s = await setup(undefined, 'SA-1', { unsentDir });
    const lock = path.join(s.root, '.write-lock');
    const p = await s.open();
    /** Shows the panel again, its new page waiting for save `n`, and gives the answers it gets at once. */
    const back = async (n) => {
      p.hide();
      p.posts.length = 0;
      p.show();
      assert.equal((await s.host.whenSettled()).kind, 'open');
      p.send({ type: 'ready', waits: [{ op: field, n, root: s.root }] });
      await waitFor(() => p.posts.some((m) => m.type === 'state'), 'the page to be drawn');
      await new Promise((r) => setTimeout(r, 20));
      return editAnswers(p).slice(0, 1);
    };
    try {
      await given(s, p);
      fs.mkdirSync(lock);
      saveText(p, field, 'Saved text', 1);
      assert.deepEqual(await back(1), [], 'one still running is not answered');
      p.hide();
      p.posts.length = 0;
      fs.rmdirSync(lock);
      await waitFor(() => editAnswers(p).length, 'the save to end');
      const saved = { type: 'editResult', op: field, n: 1, root: s.root, text: 'Saved text', outcome: 'saved' };
      assert.deepEqual(await back(1), [saved]);

      // The page opens its editor again and says what it has, before it reads the answer.
      typed(p, field, draft('Saved text', { saving: 1 }));
      assert.deepEqual(fs.readdirSync(unsentDir), [], 'the saved text is kept as unsent');
      typed(p, field, draft('Saved text, and more', { saving: 1 }));
      p.close();
      const next = await s.open();
      assert.deepEqual((await given(s, next))[field], { ...draft('Saved text, and more'), base: 'Saved text' });
      assert.deepEqual(editAnswers(next), [], 'nothing is left to answer');
      typed(next, field, draft('Saved text, and more'));
      typed(next, field, null);

      // One this window never heard of: Save must not stay off.
      next.posts.length = 0;
      next.send({ type: 'ready', waits: [{ op: field, n: 9, root: s.root }] });
      await waitFor(() => editAnswers(next).length, 'an answer');
      assert.deepEqual([editAnswers(next)[0].n, editAnswers(next)[0].outcome], [9, 'failed']);
      assert.match(editAnswers(next)[0].error, /may not have been saved/);
    } finally {
      fs.rmSync(lock, { recursive: true, force: true });
      await s.host.dispose();
    }
  });

  test(`a ${field} saved while its tab is closed is answered in the next one: saved, refused, or kept after the question (SA-827)`, async () => {
    const unsentDir = newStore();
    const s = await setup(undefined, 'SA-1', { unsentDir });
    const lock = path.join(s.root, '.write-lock');
    try {
      let p = await s.open();
      await given(s, p);

      // Back to the text it started from, typed during the save: the vault's text is still that one, and it is kept.
      fs.mkdirSync(lock);
      saveText(p, field, 'First', 1);
      typed(p, field, draft(base, { saving: 1 }));
      p.close();
      p = await s.open();
      assert.deepEqual(await given(s, p), { [field]: draft(base, { saving: 1 }) });
      assert.deepEqual(editAnswers(p), [], 'one still running is not answered');
      typed(p, field, draft(base, { saving: 1 }));
      fs.rmdirSync(lock);
      await waitFor(() => editAnswers(p).length, 'the answer in the new tab');
      assert.deepEqual(editAnswers(p), [{ type: 'editResult', op: field, n: 1, root: s.root, text: 'First', outcome: 'saved' }]);
      assert.equal(TEXTS[field].onDisk(s), 'First');
      assert.ok(p.posts.findLastIndex((m) => m.type === 'state') < p.posts.indexOf(editAnswers(p)[0]), 'the item is drawn before the answer');
      typed(p, field, null);

      // Saved with no tab open: nothing comes back.
      fs.mkdirSync(lock);
      typed(p, field, { ...draft('Second'), base: 'First', saving: 2 });
      p.send({ type: TEXTS[field].type, text: 'Second', base: 'First', n: 2 });
      p.close();
      fs.rmdirSync(lock);
      await waitFor(() => /Second/.test(itemFile(s.root)) && !fs.readdirSync(unsentDir).length, 'the second save');
      p = await s.open();
      assert.equal(await given(s, p), undefined);

      // The question about a newer text, answered with Keep Draft while no tab is open.
      ui.confirm = async () => {
        p.close();
        return undefined;
      };
      const third = { ...draft('Third'), base: 'An older text', saving: 3 };
      typed(p, field, third);
      p.send({ type: TEXTS[field].type, text: 'Third', base: 'An older text', n: 3 });
      await waitFor(() => s.host.state.kind === 'closed', 'the vault to be let go of');
      p = await s.open();
      assert.deepEqual(await given(s, p), { [field]: third });
      assert.deepEqual(editAnswers(p).map((m) => [m.n, m.outcome]), [[3, 'cancelled']]);

      // Refused with no tab open: the text is back, with the reason.
      const good = itemFile(s.root);
      fs.mkdirSync(lock);
      const fourth = { ...draft('Fourth'), base: 'Second', saving: 4 };
      typed(p, field, fourth);
      p.send({ type: TEXTS[field].type, text: 'Fourth', base: 'Second', n: 4 });
      p.close();
      fs.writeFileSync(path.join(s.root, 'items', 'SA-1.md'), '---\nthis: [is not: valid\n---\n');
      fs.rmdirSync(lock);
      await waitFor(() => ui.warnings.length, 'the refusal');
      fs.writeFileSync(path.join(s.root, 'items', 'SA-1.md'), good);
      p = await s.open();
      await waitFor(() => s.host.item('SA-1'), 'the item to be read again');
      assert.deepEqual(await given(s, p), { [field]: fourth });
      assert.deepEqual(editAnswers(p).map((m) => [m.n, m.outcome]), [[4, 'failed']]);
      assert.doesNotMatch(editAnswers(p)[0].error, /may not have been saved/);
      assert.doesNotMatch(itemFile(s.root), /Third|Fourth/);
    } finally {
      ui.confirm = undefined;
      fs.rmSync(lock, { recursive: true, force: true });
      await s.host.dispose();
    }
  });
}

test('a draft whose save another window made, or this one before a reload, waits for no answer (SA-827)', async () => {
  const unsentDir = newStore();
  let s = await setup(undefined, 'SA-1', { unsentDir });
  const { root } = s;
  try {
    const p = await s.open();
    await given(s, p);
    typed(p, 'description', { text: 'Typed', base: '', mode: 'markdown', saving: 5 });
    p.close();
    await s.host.dispose();
    s = await setup(root, 'SA-1', { unsentDir });
    const next = await s.open();
    assert.deepEqual(await given(s, next), { description: { text: 'Typed', base: '', mode: 'markdown' } });
    assert.deepEqual(editAnswers(next), []);
  } finally {
    await s.host.dispose();
  }
});
