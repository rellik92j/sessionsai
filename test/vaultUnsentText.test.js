// SA-794: a vault item's unsent text on disk. out/vaultUnsentText.js on throwaway folders; all text is synthetic.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UnsentTexts } = require('../out/vaultUnsentText');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sessionsai-unsent-'));
test.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let made = 0;
/** A storage folder, two vault folders, and what a window is: `open()` gives another one on the same storage. */
function setup() {
  const dir = path.join(base, String(++made));
  const [a, b] = ['a', 'b'].map((n) => path.join(dir, n));
  for (const d of [a, b]) fs.mkdirSync(d, { recursive: true });
  const store = path.join(dir, 'store');
  const logged = [];
  return { a, b, store, logged, open: () => new UnsentTexts(store, (l) => logged.push(l)), files: () => (fs.existsSync(store) ? fs.readdirSync(store) : []) };
}

test('unsent text is there for the next window, for its own item and vault only', () => {
  const s = setup();
  const one = s.open();
  one.write(s.a, 'SA-1', 'comment', { text: 'Typed' });
  one.write(s.a, 'SA-1', 'summary', { text: 'New', base: 'Old' });
  one.flush();
  const two = s.open();
  assert.deepEqual(two.read(s.a, 'SA-1'), { summary: { text: 'New', base: 'Old' }, comment: { text: 'Typed' } });
  assert.deepEqual(two.read(s.b, 'SA-1'), {});
  assert.deepEqual(two.read(s.a, 'SA-2'), {});
  assert.deepEqual(two.read(path.join(s.a, '.', path.sep), 'SA-1').comment, { text: 'Typed' }, 'the same folder written another way');
});

test('typing is written by itself a moment later', async () => {
  const s = setup();
  s.open().write(s.a, 'SA-1', 'comment', { text: 'Typed' });
  assert.deepEqual(s.files(), []);
  const end = Date.now() + 10_000;
  while (!s.files().length && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(s.open().read(s.a, 'SA-1'), { comment: { text: 'Typed' } });
});

test('the file goes with its last text, and another window\'s newer text does not go with this one\'s', () => {
  const s = setup();
  const [one, two] = [s.open(), s.open()];
  one.write(s.a, 'SA-1', 'comment', { text: 'From one' });
  one.flush();
  two.write(s.a, 'SA-1', 'comment', { text: 'From two' });
  two.flush();
  one.remove(s.a, 'SA-1', 'comment', 'From one');
  assert.deepEqual(one.read(s.a, 'SA-1'), { comment: { text: 'From two' } });
  two.remove(s.a, 'SA-1', 'comment', 'From two');
  assert.deepEqual(s.files(), []);
});

test('text the vault has taken goes; what was typed since stays, and starts from it', () => {
  const s = setup();
  const w = s.open();
  w.write(s.a, 'SA-1', 'description', { text: 'Saved', base: 'Old', mode: 'markdown', saving: 1 });
  w.taken(s.a, 'SA-1', 'description', 'Saved', 1);
  assert.deepEqual(s.files(), []);

  w.write(s.a, 'SA-1', 'description', { text: 'Saved, and more', base: 'Old', mode: 'markdown', saving: 2 });
  w.taken(s.a, 'SA-1', 'description', 'Saved', 2);
  assert.deepEqual(s.open().read(s.a, 'SA-1').description, { text: 'Saved, and more', base: 'Saved', mode: 'markdown' });

  // The formatted editor's document is newer than its text.
  const ahead = { source: 'Old', doc: { type: 'doc' } };
  w.write(s.a, 'SA-1', 'description', { text: 'Saved', base: 'Old', mode: 'formatted', ahead, saving: 3 });
  w.taken(s.a, 'SA-1', 'description', 'Saved', 3);
  assert.deepEqual(s.open().read(s.a, 'SA-1').description, { text: 'Saved', base: 'Saved', mode: 'formatted', ahead });

  // Begun after that save was cancelled: it did not start from the saved text.
  const other = { text: 'Another draft', base: 'Old', mode: 'markdown' };
  w.write(s.a, 'SA-1', 'description', other);
  w.taken(s.a, 'SA-1', 'description', 'Saved', 4);
  assert.deepEqual(s.open().read(s.a, 'SA-1').description, other);
});

test('a file with parts missing or broken gives what is whole, and never a comment that waits for no answer', () => {
  const s = setup();
  const w = s.open();
  w.write(s.a, 'SA-1', 'comment', { text: 'Typed' });
  w.flush();
  const file = path.join(s.store, s.files()[0]);
  const read = (texts) => {
    fs.writeFileSync(file, typeof texts === 'string' ? texts : JSON.stringify({ texts }));
    return s.open().read(s.a, 'SA-1');
  };
  const whole = { n: 5, author: 'user', from: 0 };
  assert.deepEqual(read({ comment: { text: 'T', sent: whole } }), { comment: { text: 'T', sent: whole } });
  for (const sent of [{}, { author: 'user', from: 0 }, { ...whole, n: '5' }, { ...whole, from: undefined }, true, null]) {
    assert.deepEqual(read({ comment: { text: 'T', sent } }), { comment: { text: 'T' } }, JSON.stringify(sent));
  }
  assert.deepEqual(read({ comment: { text: '  ' }, summary: { text: 'No base' }, description: { text: 'D', base: '', mode: 'other', ahead: {} } }), { description: { text: 'D', base: '', mode: 'markdown' } });
  for (const broken of ['', '{"texts":', 'null', '[]', '{"texts":3}']) {
    assert.deepEqual(read(broken), {}, broken);
  }
});

test('storage that can\'t be written is said once, without the text, and the text waits', () => {
  const s = setup();
  fs.writeFileSync(s.store, 'a file where the folder goes');
  const w = s.open();
  w.write(s.a, 'SA-1', 'comment', { text: 'Private words' });
  w.flush();
  w.flush();
  assert.equal(s.logged.length, 1);
  assert.doesNotMatch(s.logged[0], /Private words/);
  fs.rmSync(s.store);
  w.flush();
  assert.deepEqual(s.open().read(s.a, 'SA-1'), { comment: { text: 'Private words' } });
});

/** Runs `run` while `fs[name]` is refused, as Windows does while another program has the file open. */
function refused(name, run, code = 'EPERM') {
  const real = fs[name];
  let times = 0;
  fs[name] = () => {
    times++;
    throw Object.assign(new Error(code), { code });
  };
  try {
    run();
  } finally {
    fs[name] = real;
  }
  assert.ok(times, `${name} was asked for`);
}

test('text whose removal is refused once is removed at the next try', () => {
  for (const clear of ['remove', 'taken']) {
    const s = setup();
    const w = s.open();
    w.write(s.a, 'SA-1', 'comment', { text: 'Typed', sent: { n: 1, author: 'user', from: 0 } });
    w.write(s.a, 'SA-1', 'summary', { text: 'New', base: 'Old' });
    w.flush();
    // With another field's text beside it, the removal is a write.
    refused('renameSync', () => w[clear](s.a, 'SA-1', 'comment', 'Typed', 1));
    assert.deepEqual(w.read(s.a, 'SA-1'), { summary: { text: 'New', base: 'Old' } });
    assert.deepEqual(s.open().read(s.a, 'SA-1'), { summary: { text: 'New', base: 'Old' } });

    w.write(s.a, 'SA-2', 'comment', { text: 'Typed' });
    w.flush();
    refused('rmSync', () => {
      w[clear](s.a, 'SA-2', 'comment', 'Typed', 1);
      assert.deepEqual(w.read(s.a, 'SA-2'), {}, 'this window does not show it again either');
    });
    assert.deepEqual(s.open().read(s.a, 'SA-2'), { comment: { text: 'Typed' } }, 'still on disk');
    w.flush();
    assert.deepEqual(s.open().read(s.a, 'SA-2'), {});
    assert.equal(s.logged.length, 1);
    assert.doesNotMatch(s.logged[0], /Typed/);
  }
});

test('a removal waits while the file can\'t be read', () => {
  const s = setup();
  const w = s.open();
  w.write(s.a, 'SA-1', 'comment', { text: 'Typed' });
  w.flush();
  refused('readFileSync', () => w.remove(s.a, 'SA-1', 'comment', 'Typed'), 'EBUSY');
  w.flush();
  assert.deepEqual(s.files(), []);
});

test('text whose write was refused and that is then cancelled is never written, nor the older text it was typed on from', () => {
  const s = setup();
  const w = s.open();
  w.write(s.a, 'SA-1', 'comment', { text: 'Ty' });
  w.flush();
  const both = (run) => refused('renameSync', () => refused('rmSync', run));
  both(() => {
    w.write(s.a, 'SA-1', 'comment', { text: 'Typed' });
    w.flush();
    assert.deepEqual(w.read(s.a, 'SA-1'), { comment: { text: 'Typed' } });
    w.remove(s.a, 'SA-1', 'comment', 'Typed');
  });
  w.write(s.a, 'SA-2', 'comment', { text: 'Another item' });
  w.flush();
  assert.deepEqual(s.open().read(s.a, 'SA-1'), {});
  assert.deepEqual(s.open().read(s.a, 'SA-2'), { comment: { text: 'Another item' } });
});

test('text typed after a refused removal is kept, and another window\'s text is not removed by a later try', () => {
  const s = setup();
  const [w, two] = [s.open(), s.open()];
  w.write(s.a, 'SA-1', 'comment', { text: 'Typed' });
  w.flush();
  refused('rmSync', () => w.remove(s.a, 'SA-1', 'comment', 'Typed'));
  w.write(s.a, 'SA-1', 'comment', { text: 'Typed' });
  w.flush();
  assert.deepEqual(s.open().read(s.a, 'SA-1'), { comment: { text: 'Typed' } }, 'the same words again');
  refused('rmSync', () => w.remove(s.a, 'SA-1', 'comment', 'Typed'));
  two.write(s.a, 'SA-1', 'comment', { text: 'From two' });
  two.flush();
  w.flush();
  assert.deepEqual(s.open().read(s.a, 'SA-1'), { comment: { text: 'From two' } });
});

test('a write that never finished is deleted later, one that may be running is not', () => {
  const s = setup();
  const w = s.open();
  w.write(s.a, 'SA-1', 'comment', { text: 'Typed' });
  w.flush();
  const [kept] = s.files();
  const [old, now] = [`${kept}.0123abcd.tmp`, `${kept}.4567cdef.tmp`];
  for (const name of [old, now, 'other.tmp']) fs.writeFileSync(path.join(s.store, name), 'Typed');
  const hourAgo = new Date(Date.now() - 3_600_000);
  for (const name of [kept, old, 'other.tmp']) fs.utimesSync(path.join(s.store, name), hourAgo, hourAgo);
  assert.deepEqual(s.open().read(s.a, 'SA-2'), {});
  assert.deepEqual(s.files().sort(), [kept, now, 'other.tmp'].sort());
});
