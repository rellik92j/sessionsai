const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = () => import(pathToFileURL(path.join(__dirname, '../scripts/third-party-notices.mjs')).href);

test('THIRD-PARTY-NOTICES.txt covers every package in the shipped bundles', async () => {
  const { bundledPackages, noticesText, readMetafiles, NOTICES_FILE } = await load();
  const metafiles = readMetafiles();
  const bundles = new Set(metafiles.flatMap((m) => Object.keys(m.outputs)).filter((f) => f.endsWith('.js')));
  // Every script that ships from dist/ is made by a build whose metafile is read here.
  const { REQUIRED } = await import(pathToFileURL(path.join(__dirname, '../scripts/check-package.mjs')).href);
  assert.deepEqual([...bundles].sort(), REQUIRED.filter((f) => /^dist\/.*\.js$/.test(f)).sort());

  const committed = fs.readFileSync(NOTICES_FILE, 'utf8').replace(/\r\n/g, '\n');
  for (const folder of bundledPackages(metafiles).keys()) {
    const { name, version } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', folder, 'package.json'), 'utf8'));
    assert.ok(committed.includes(`\n${name}@${version} (`), `${name}@${version} is missing: run npm run notices`);
  }
  for (const name of ['markdown-it', 'highlight.js', '@tiptap/core', 'prosemirror-view']) assert.ok(committed.includes(`\n${name}@`));
  assert.ok(committed === noticesText(metafiles), 'THIRD-PARTY-NOTICES.txt is out of date: run npm run notices');
});

test('a package is found by its folder, scoped or nested, and only when some of it is in the bundle', async () => {
  const { bundledPackages, packageFolder } = await load();
  assert.equal(packageFolder('src/extension.ts'), undefined);
  assert.equal(packageFolder('vendor/vault/rules.cjs'), undefined);
  assert.equal(packageFolder('node_modules/@a/b/dist/x.js'), 'node_modules/@a/b');
  assert.equal(packageFolder('node_modules/a/node_modules/c/i.js'), 'node_modules/a/node_modules/c');
  const packages = bundledPackages([
    { outputs: { 'dist/x.js': { inputs: { 'node_modules/a/i.js': { bytesInOutput: 5 }, 'node_modules/gone/i.js': { bytesInOutput: 0 } } } } },
    { outputs: { 'dist/y.js': { inputs: { 'node_modules/a/j.js': { bytesInOutput: 1 } } } } },
  ]);
  assert.deepEqual([...packages], [['node_modules/a', new Set(['dist/x.js', 'dist/y.js'])]]);
});

test('a package with no licence file stops the script', async (t) => {
  const { noticesText } = await load();
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'notices-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'node_modules', 'bare');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"bare","version":"1.0.0","license":"MIT"}');
  const meta = [{ outputs: { 'dist/x.js': { inputs: { 'node_modules/bare/i.js': { bytesInOutput: 5 } } } } }];
  assert.throws(() => noticesText(meta, root), /no licence file/);
  fs.writeFileSync(path.join(dir, 'LICENSE-MIT'), 'Copyright somebody\r\n');
  assert.match(noticesText(meta, root), /\nbare@1\.0\.0 \(MIT\), in dist\/x\.js\n=+\n\nCopyright somebody\n$/);
});
