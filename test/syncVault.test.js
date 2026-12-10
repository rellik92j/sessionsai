const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '../scripts/sync-vault.mjs')).href);

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** A synthetic release: made-up bytes and a manifest that matches them. */
function release(overrides = {}) {
  const assets = new Map([
    ['THIRD-PARTY-NOTICES.txt', Buffer.from('Example notices\n')],
    ['a.cjs', Buffer.from('module.exports = 1;\n')],
    ['a.d.cts', Buffer.from('export declare const a: 1;\n')],
  ]);
  const manifest = {
    manifestVersion: 1,
    version: '1.2.3',
    sha: null,
    dirty: false,
    builtAt: '2026-01-01T00:00:00.000Z',
    node: 'node24',
    files: [...assets].map(([name, buf]) => ({ name, bytes: buf.length, sha256: sha(buf) })),
    ...overrides,
  };
  return { manifest, assets };
}

/** An asset getter over a synthetic release, as syncVault's `get`. */
const getter = ({ manifest, assets }) => async (name) =>
  name === 'embed-manifest.json' ? Buffer.from(JSON.stringify(manifest)) : assets.get(name);

/** A temp folder holding one file from an earlier sync, so a refused sync can be seen to leave it alone. */
const made = [];
test.after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
function outDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-vault-test-'));
  made.push(dir);
  fs.writeFileSync(path.join(dir, 'old.cjs'), 'previous');
  return dir;
}
const untouched = (dir) => assert.deepEqual(fs.readdirSync(dir), ['old.cjs']);

test('sync-vault: a release that matches its manifest replaces the folder contents', async () => {
  const { syncVault } = await load();
  const rel = release();
  const dir = outDir();
  const m = await syncVault({ tag: 'v1.2.3', outDir: dir, get: getter(rel) });
  assert.equal(m.version, '1.2.3');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['THIRD-PARTY-NOTICES.txt', 'a.cjs', 'a.d.cts', 'embed-manifest.json']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'a.cjs')), rel.assets.get('a.cjs'));
});

test('sync-vault: a size mismatch is refused and nothing is written', async () => {
  const { syncVault } = await load();
  const rel = release();
  rel.manifest.files[1].bytes += 1;
  const dir = outDir();
  await assert.rejects(syncVault({ tag: 'v1.2.3', outDir: dir, get: getter(rel) }), /a\.cjs: \d+ bytes, the manifest says/);
  untouched(dir);
});

test('sync-vault: a hash mismatch of the same size is refused and nothing is written', async () => {
  const { syncVault } = await load();
  const rel = release();
  const orig = rel.assets.get('a.cjs');
  rel.assets.set('a.cjs', Buffer.from(orig.toString().replace('1', '2')));
  assert.equal(rel.assets.get('a.cjs').length, orig.length);
  const dir = outDir();
  await assert.rejects(syncVault({ tag: 'v1.2.3', outDir: dir, get: getter(rel) }), /a\.cjs: sha256 [0-9a-f]{64}, the manifest says/);
  untouched(dir);
});

test('sync-vault: a file the manifest lists but the release lacks is refused and nothing is written', async () => {
  const { syncVault } = await load();
  const rel = release();
  rel.assets.delete('a.d.cts');
  const dir = outDir();
  await assert.rejects(syncVault({ tag: 'v1.2.3', outDir: dir, get: getter(rel) }), /a\.d\.cts: missing/);
  untouched(dir);
});

test('sync-vault: a release with no manifest is refused', async () => {
  const { syncVault } = await load();
  const dir = outDir();
  await assert.rejects(syncVault({ tag: 'v1.2.3', outDir: dir, get: async () => undefined }), /has no embed-manifest\.json/);
  untouched(dir);
});

test('sync-vault: unknown manifest fields are ignored; a newer manifestVersion is refused', async () => {
  const { parseManifest, syncVault } = await load();
  const extra = release({ futureField: { anything: true } });
  extra.manifest.files[0].extra = 'ignored';
  const dir = outDir();
  await syncVault({ tag: 'v1.2.3', outDir: dir, get: getter(extra) });
  assert.ok(fs.existsSync(path.join(dir, 'a.cjs')));

  const newer = release({ manifestVersion: 2 });
  assert.throws(() => parseManifest(JSON.stringify(newer.manifest)), /manifestVersion 2 is newer than this script knows/);
});

test('sync-vault: a manifest for another version than the pinned tag is refused', async () => {
  const { parseManifest } = await load();
  const { manifest } = release();
  assert.throws(() => parseManifest(JSON.stringify(manifest), 'v1.2.4'), /does not match the pinned tag v1\.2\.4/);
  assert.equal(parseManifest(JSON.stringify(manifest), 'v1.2.3').version, '1.2.3');
});

test('sync-vault: file names that are paths, duplicates, bad hashes and a missing notices file are refused', async () => {
  const { parseManifest } = await load();
  const bad = (files) => () => parseManifest(JSON.stringify({ ...release().manifest, files }));
  const ok = release().manifest.files;
  assert.throws(bad([...ok, { name: '../evil.cjs', bytes: 1, sha256: 'a'.repeat(64) }]), /bad name: "\.\.\/evil\.cjs"/);
  assert.throws(bad([...ok, { name: 'sub/x.cjs', bytes: 1, sha256: 'a'.repeat(64) }]), /bad name/);
  assert.throws(bad([...ok, ok[1]]), /lists a\.cjs twice/);
  assert.throws(bad([{ ...ok[0] }, { ...ok[1], sha256: 'ABC' }]), /a\.cjs: sha256 must be 64 lowercase hex/);
  assert.throws(bad(ok.slice(1)), /does not list THIRD-PARTY-NOTICES\.txt/);
  assert.throws(bad([]), /non-empty array/);
  assert.throws(() => parseManifest('not json'), /is not JSON/);
});

test('sync-vault: the pin is read from package.json', async () => {
  const { pinnedTag } = await load();
  assert.equal(pinnedTag({ todoVault: { release: 'v0.10.0' } }), 'v0.10.0');
  assert.throws(() => pinnedTag({}), /todoVault/);
  assert.throws(() => pinnedTag({ todoVault: { release: '0.10.0' } }), /todoVault/);
});

test('the committed vendor/vault folder is the pinned release and matches its manifest', async () => {
  // Catches a pin changed without re-running the sync, a file edited by hand, or line endings rewritten on checkout.
  const { parseManifest, pinnedTag, verifyFiles, VENDOR_DIR, MANIFEST } = await load();
  const root = path.join(__dirname, '..');
  const tag = pinnedTag(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')));
  const dir = path.join(root, VENDOR_DIR);
  const manifest = parseManifest(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'), tag);
  const files = new Map(manifest.files.map(({ name }) => [name, fs.readFileSync(path.join(dir, name))]));
  assert.deepEqual(verifyFiles(manifest, files), []);
  const listed = new Set([MANIFEST, ...manifest.files.map((f) => f.name)]);
  assert.deepEqual(fs.readdirSync(dir).filter((n) => !listed.has(n)), [], 'files in vendor/vault the manifest does not list');
});
