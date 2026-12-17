// SA-436: the checks every edit from the agent vault's item panel passes in the extension host before it reaches the
// vault. Values are synthetic; core's own refusal is captured from the bundled host.cjs on a throwaway vault.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  checkAssignee,
  checkCommentBody,
  commentAuthor,
  COMMENT_AUTHOR_DEFAULT,
  SIGNED_COMMENTS_SINCE,
  versionAtLeast,
  checkDescription,
  checkLabel,
  checkSummary,
  coreErrorText,
  isPriority,
  knownValues,
  labelDiff,
  legalMoves,
  normalizeText,
  parseTextSave,
  unchangedSince,
  withSlowNotice,
} = require('../out/vaultItemEdits');

const rules = require(path.join(__dirname, '..', 'vendor', 'vault', 'rules.cjs'));

const value = (c) => (assert.equal(c.ok, true, c.reason), c.value);
const refused = (c, re) => (assert.equal(c.ok, false, `accepted ${JSON.stringify(c.value)}`), re && assert.match(c.reason, re));

test('a summary is trimmed, one line, 1 to 255 characters', () => {
  assert.equal(value(checkSummary('  A synthetic summary  ')), 'A synthetic summary');
  assert.equal(value(checkSummary('x'.repeat(255))).length, 255);
  refused(checkSummary('x'.repeat(256)), /255/);
  refused(checkSummary('   '), /empty/);
  refused(checkSummary('line one\nline two'), /one line/);
  refused(checkSummary('line one\r\nline two'), /one line/);
  refused(checkSummary('a b'), /one line/);
  refused(checkSummary(42));
  refused(checkSummary(undefined));
});

test('a description is any text up to 100,000 characters, empty included', () => {
  assert.equal(value(checkDescription('')), '');
  assert.equal(value(checkDescription('## Heading\n\n- a list')), '## Heading\n\n- a list');
  assert.equal(value(checkDescription('x'.repeat(100_000))).length, 100_000);
  refused(checkDescription('x'.repeat(100_001)), /100,000/);
  refused(checkDescription(null));
});

test('an assignee is a trimmed name, never "me"; blank or null unassigns', () => {
  assert.equal(value(checkAssignee('  ext-worker@a-branch ')), 'ext-worker@a-branch');
  assert.equal(value(checkAssignee('')), null);
  assert.equal(value(checkAssignee('   ')), null);
  assert.equal(value(checkAssignee(null)), null);
  assert.equal(value(checkAssignee('x'.repeat(120))).length, 120);
  refused(checkAssignee('x'.repeat(121)), /120/);
  refused(checkAssignee('me'), /names nobody/);
  refused(checkAssignee(' ME '), /names nobody/);
  refused(checkAssignee('a\nb'), /one line/);
  refused(checkAssignee(7));
});

test('a label is trimmed, one line, 1 to 60 characters, with no comma', () => {
  assert.equal(value(checkLabel(' needs-user ')), 'needs-user');
  assert.equal(value(checkLabel('two words')), 'two words');
  assert.equal(value(checkLabel('x'.repeat(60))).length, 60);
  refused(checkLabel('x'.repeat(61)), /60/);
  refused(checkLabel(''), /empty/);
  refused(checkLabel('a,b'), /comma/);
  refused(checkLabel('a\nb'), /one line/);
  refused(checkLabel(['a']));
});

// SA-454: comments from the panel's composer.
test('a comment body is trimmed text that is not blank, up to 100,000 characters', () => {
  assert.equal(value(checkCommentBody('  A synthetic review\n\n- point one\n')), 'A synthetic review\n\n- point one');
  assert.equal(value(checkCommentBody('HANDOFF\nState: synthetic')), 'HANDOFF\nState: synthetic');
  assert.equal(value(checkCommentBody('x'.repeat(100_000))).length, 100_000);
  refused(checkCommentBody('x'.repeat(100_001)), /100,000/);
  refused(checkCommentBody(''), /empty/);
  refused(checkCommentBody(' \n\t '), /empty/);
  refused(checkCommentBody(undefined));
  refused(checkCommentBody({ body: 'x' }));
});

test('the comment author is the setting trimmed, "user" when unset, and never "me", blank or too long', () => {
  assert.equal(COMMENT_AUTHOR_DEFAULT, 'user');
  assert.equal(value(commentAuthor(undefined)), 'user');
  assert.equal(value(commentAuthor(null)), 'user');
  assert.equal(value(commentAuthor('  e2e-reviewer ')), 'e2e-reviewer');
  assert.equal(value(commentAuthor('x'.repeat(120))).length, 120);
  refused(commentAuthor('x'.repeat(121)), /120/);
  refused(commentAuthor('me'), /names nobody/);
  refused(commentAuthor(' Me '), /names nobody/);
  refused(commentAuthor(''), /empty/);
  refused(commentAuthor('   '), /empty/);
  refused(commentAuthor('a\nb'), /one line/);
  refused(commentAuthor(5), /not text/);
});

test('versionAtLeast compares major.minor.patch as numbers', () => {
  assert.equal(versionAtLeast('0.12.0', '0.12.0'), true);
  assert.equal(versionAtLeast('0.12.1', '0.12.0'), true);
  assert.equal(versionAtLeast('0.13.0-beta.1', '0.12.0'), true);
  assert.equal(versionAtLeast('1.0.0', '0.12.0'), true);
  assert.equal(versionAtLeast('0.11.9', '0.12.0'), false);
  assert.equal(versionAtLeast('0.9.0', '0.12.0'), false, 'not compared as text');
  assert.equal(versionAtLeast(undefined, '0.12.0'), false);
  assert.equal(versionAtLeast('nonsense', '0.12.0'), false);
});

test('the vendored vault bundle is a release whose addComment stores the author (TV-75)', () => {
  const { readEmbedVersion } = require('../out/vaultServer');
  const manifest = readEmbedVersion(fs.readFileSync(path.join(__dirname, '..', 'vendor', 'vault', 'embed-manifest.json'), 'utf8'));
  assert.ok(manifest, 'embed-manifest.json has a version');
  assert.ok(versionAtLeast(manifest.version, SIGNED_COMMENTS_SINCE), `vendor/vault is ${manifest.version}, older than ${SIGNED_COMMENTS_SINCE}: its comments would all be signed "me"`);
  // And its types take the author, so AgentVaultHost.addComment compiles only against them.
  const types = fs.readFileSync(path.join(__dirname, '..', 'vendor', 'vault', 'host.d.cts'), 'utf8');
  assert.match(types, /addComment\(key: string, body: string, author\?: string\): Promise<Item>;/);
});

test('labelDiff: what to add and remove, each once', () => {
  assert.deepEqual(labelDiff(['a', 'b'], ['b', 'c', 'c']), { add: ['c'], remove: ['a'] });
  assert.deepEqual(labelDiff([], []), { add: [], remove: [] });
  assert.deepEqual(labelDiff(['a'], ['a']), { add: [], remove: [] });
});

test('text is compared as core stores it: LF endings, no surrounding whitespace', () => {
  assert.equal(normalizeText('a\r\nb\r\n  \n'), 'a\nb');
  assert.equal(normalizeText(undefined), '');
  assert.equal(unchangedSince('## H\r\n\r\ntext  \n', '## H\n\ntext'), true);
  assert.equal(unchangedSince('one', 'two'), false);
  assert.equal(unchangedSince('', undefined), true);
});

test('parseTextSave takes a summary or description save, checks it, and never reads a key', () => {
  const s = value(parseTextSave({ type: 'saveSummary', text: ' New summary ', base: 'Old', key: 'OTHER-1' }));
  assert.deepEqual(s, { field: 'summary', text: 'New summary', base: 'Old' });
  const d = value(parseTextSave({ type: 'saveDescription', text: 'body\n', base: '' }));
  assert.deepEqual(d, { field: 'description', text: 'body\n', base: '' });
  refused(parseTextSave({ type: 'saveSummary', text: 'a\nb', base: 'x' }), /one line/);
  refused(parseTextSave({ type: 'saveSummary', text: 'ok' }), /starting text/);
  refused(parseTextSave({ type: 'saveStatus', text: 'done', base: 'todo' }), /Not a save/);
  refused(parseTextSave(null), /Not a save/);
});

test('knownValues: the vault\'s assignees and labels, each once and sorted, without "me"', () => {
  const items = [
    { assignee: 'orchestrator', labels: ['ui', 'plan-first'] },
    { assignee: 'me', labels: ['ui'] },
    { labels: [] },
    { assignee: 'ext-worker@b', labels: ['needs-user'] },
    { assignee: 'orchestrator' },
  ];
  assert.deepEqual(knownValues(items), { assignees: ['ext-worker@b', 'orchestrator'], labels: ['needs-user', 'plan-first', 'ui'] });
});

test('legalMoves is rules.cjs TRANSITIONS, and nothing for a status it does not know', () => {
  assert.deepEqual([...legalMoves(rules.TRANSITIONS, 'todo')], [...rules.TRANSITIONS.todo]);
  assert.ok(!legalMoves(rules.TRANSITIONS, 'todo').includes('in_review'), 'todo -> in_review is offered');
  assert.deepEqual([...legalMoves(rules.TRANSITIONS, 'nonsense')], []);
  assert.deepEqual([...legalMoves(rules.TRANSITIONS, 'constructor')], []);
  assert.equal(isPriority(rules.PRIORITIES, 'high'), true);
  assert.equal(isPriority(rules.PRIORITIES, 'urgent'), false);
  assert.equal(isPriority(rules.PRIORITIES, undefined), false);
});

test('coreErrorText: core\'s zod issue list as "field: message", its own sentences as they are', async () => {
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-edits-'));
  const svc = new VaultService({ log: () => undefined });
  try {
    await svc.init(dir);
    await svc.stopWatching();
    await svc.createProject({ key: 'DEMO', name: 'Demo' });
    const { key } = await svc.createItem({ project: 'DEMO', summary: 'Synthetic' });
    const zod = await svc.updateItem(key, { summary: '' }).then(() => assert.fail('core took a blank summary'), (e) => e);
    assert.match(coreErrorText(zod), /^summary: \S/);
    assert.doesNotMatch(coreErrorText(zod), /[[{]/);
    const move = await svc.transition(key, 'in_review').then(() => assert.fail('core took todo -> in_review'), (e) => e);
    assert.equal(coreErrorText(move), move.message);
    assert.match(coreErrorText(move), /Cannot move an item from todo to in_review/);
  } finally {
    await svc.stopWatching();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(coreErrorText(new Error('[not json')), '[not json');
  assert.equal(coreErrorText('plain'), 'plain');
  assert.equal(coreErrorText(new Error('[{"message":"m","path":["labels",0]}]')), 'labels.0: m');
});

// The slow writes end only once their notice has been shown, not after a fixed sleep. A write that failed on a timer
// of its own (60 ms against the notice's 20 ms) could fail first on a busy Windows machine: the process stalled for
// 200 to 300 ms between setting the two timers, so both were due at once, the write's first, and its notice was
// cleared before it showed (SA-465).
test('withSlowNotice: a quick write shows nothing; a slow one gets a notice that ends with it, failed or not', async () => {
  // Resolves when `fire` is called; rejects with a named message if that has not happened within the deadline.
  const signal = (what, ms = 10_000) => {
    let fire;
    const fired = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms);
      fire = () => (clearTimeout(timer), resolve());
    });
    return { fired, fire };
  };

  let notices = 0;
  assert.equal(await withSlowNotice(async () => 'quick', () => notices++, 40), 'quick');
  // Only time can show a notice never comes. A stall here can only let a wrongly kept timer fire, so it cannot fail a
  // correct withSlowNotice; the 80 ms is twice the notice's 40 ms.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(notices, 0, 'a quick write showed a notice');

  let finish;
  let ended = false;
  const slowShown = signal('the slow write\'s notice');
  const slow = withSlowNotice(
    () => new Promise((r) => (finish = r)),
    (done) => {
      notices++;
      void done.then(() => (ended = true));
      slowShown.fire();
    },
    20,
  );
  await slowShown.fired;
  assert.equal(notices, 1);
  assert.equal(ended, false, 'the notice ended before the write');
  finish('slow');
  assert.equal(await slow, 'slow');
  await new Promise((r) => setImmediate(r));
  assert.equal(ended, true);

  let failEnded = false;
  const failShown = signal('the failing write\'s notice');
  const failing = withSlowNotice(
    async () => {
      await failShown.fired;
      throw new Error('refused');
    },
    (done) => {
      void done.then(() => (failEnded = true));
      failShown.fire();
    },
    20,
  );
  await assert.rejects(failing, /refused/);
  await new Promise((r) => setImmediate(r));
  assert.equal(failEnded, true, 'a failed write left its notice up');
});

// todo-vault 0.12.0's cross-process write lock, as the item panel meets it: a held lock makes a write wait 30 s, then
// fail with a sentence naming the lock; a lock left by a crashed writer is broken; the service's watcher never
// reloads for the lock folder. Takes about 30 s, the length of core's wait.
//
// The vault is set up by one service and watched by a second. The setup's own writes reach a watcher late, after
// awaitWriteFinish's 120 ms and the 150 ms debounce, and much later on a loaded Windows machine: counted from a fixed
// pause, they showed up as reloads during the lock (SA-463). A fresh service opened on the finished vault has nothing
// pending, and its watcher ignores files already there, so once it reports ready any reload is the lock's doing.
test('the vault write lock: a held one refuses after 30 s in words, a stale one is broken, and neither reloads the vault', { timeout: 90_000 }, async () => {
  const { VaultService } = require(path.join(__dirname, '..', 'vendor', 'vault', 'host.cjs'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-vault-lock-'));
  const setup = new VaultService({ log: () => undefined });
  const svc = new VaultService({ log: () => undefined });
  const lock = path.join(dir, '.write-lock');
  let heartbeat;
  try {
    await setup.init(dir);
    await setup.createProject({ key: 'DEMO', name: 'Demo' });
    const { key } = await setup.createItem({ project: 'DEMO', summary: 'Synthetic' });
    await setup.stopWatching();

    await svc.open(dir);
    // The watcher is private to the service, and chokidar's ready event is the only sign that it is watching. It can
    // fire while open() is still reading the vault, before a listener could be added, so check chokidar's flag first.
    const watcher = svc.watcher;
    assert.equal(typeof watcher?.on, 'function', 'VaultService no longer keeps its watcher in `watcher`');
    assert.equal(typeof watcher._readyEmitted, 'boolean', 'chokidar no longer keeps `_readyEmitted`');
    if (!watcher._readyEmitted) await new Promise((r) => watcher.once('ready', r));
    const seen = [];
    watcher.on('all', (event, file) => seen.push(`${event} ${path.relative(dir, file)}`));
    let reloads = 0;
    svc.on('changed', () => reloads++);

    // Another writer holds the lock and keeps it fresh, as a live one does.
    fs.mkdirSync(lock);
    heartbeat = setInterval(() => {
      const now = new Date();
      try {
        fs.utimesSync(lock, now, now);
      } catch {
        // Gone already.
      }
    }, 2000);
    const t0 = Date.now();
    const err = await svc.updateItem(key, { priority: 'high' }).then(() => assert.fail('wrote through a held lock'), (e) => e);
    const waited = Date.now() - t0;
    assert.ok(waited >= 29_000 && waited < 45_000, `waited ${waited} ms`);
    assert.equal(err.name, 'VaultError');
    const text = coreErrorText(err);
    assert.match(text, /over 30s/);
    assert.ok(text.includes(lock), text);
    assert.doesNotMatch(text, /[[{]/);
    assert.equal(reloads, 0, `the lock folder reloaded the vault; the watcher saw: ${seen.join(', ') || 'nothing'}`);
    clearInterval(heartbeat);

    // A crashed writer's lock: a minute old, so the next write breaks it and goes ahead.
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const t1 = Date.now();
    await svc.updateItem(key, { priority: 'high' });
    assert.ok(Date.now() - t1 < 10_000, 'a stale lock was not broken');
    assert.equal(fs.existsSync(lock), false, 'the lock was left behind');
  } finally {
    clearInterval(heartbeat);
    await setup.stopWatching();
    await svc.stopWatching();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
