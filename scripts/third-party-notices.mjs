// Writes THIRD-PARTY-NOTICES.txt: the licence of every npm package bundled into the files under dist/. The packages come
// from the metafiles esbuild writes to out/meta/ when it bundles, so they are what is really in the bundles.
// test/thirdPartyNotices.test.js fails when the committed file is not what this would write.
//
//   npm run notices      bundles first, then writes the file

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const META_DIR = path.join(ROOT, 'out', 'meta');
export const NOTICES_FILE = path.join(ROOT, 'THIRD-PARTY-NOTICES.txt');

/** The folder of the npm package a bundled file belongs to, relative to the repo root; undefined for our own files. */
export function packageFolder(input) {
  return /^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/.exec(input.replace(/\\/g, '/'))?.[0];
}

/** package folder -> the bundles it is in, from esbuild metafiles. A file bundled to nothing does not count. */
export function bundledPackages(metafiles) {
  const packages = new Map();
  for (const { outputs } of metafiles) {
    for (const [bundle, { inputs }] of Object.entries(outputs)) {
      for (const [input, { bytesInOutput }] of Object.entries(inputs)) {
        const folder = bytesInOutput > 0 ? packageFolder(input) : undefined;
        if (folder) packages.set(folder, (packages.get(folder) ?? new Set()).add(bundle));
      }
    }
  }
  return packages;
}

/** The text of a package's licence and notice files. Throws when it has no licence file: then someone has to look. */
function licenceText(folder) {
  const names = readdirSync(folder).sort();
  const licences = names.filter((n) => /^(licen[cs]e|copying)([.-]|$)/i.test(n));
  if (!licences.length) throw new Error(`${folder} has no licence file. Find its licence text and add a case for it here.`);
  return [...licences, ...names.filter((n) => /^notice([.-]|$)/i.test(n))]
    .map((n) => readFileSync(path.join(folder, n), 'utf8').replace(/\r\n?/g, '\n').trim())
    .join('\n\n');
}

/** The whole notices file for these metafiles, with \n line endings. */
export function noticesText(metafiles, root = ROOT) {
  const entries = [...bundledPackages(metafiles)].map(([folder, bundles]) => {
    const dir = path.join(root, folder);
    const { name, version, license } = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return { title: `${name}@${version} (${license}), in ${[...bundles].sort().join(', ')}`, text: licenceText(dir) };
  });
  entries.sort((a, b) => (a.title < b.title ? -1 : 1));
  const line = '='.repeat(78);
  return [
    'THIRD-PARTY NOTICES for SessionsAI',
    '',
    'The files in dist/ contain the following packages, under the licenses below.',
    'Two parts of this extension carry their own: the agent vault, in',
    'vendor/vault/THIRD-PARTY-NOTICES.txt, and the codicon font, in',
    'node_modules/@vscode/codicons/LICENSE.',
    ...entries.flatMap(({ title, text }) => ['', line, title, line, '', text]),
    '',
  ].join('\n');
}

/** The metafiles of the last `npm run bundle`. */
export function readMetafiles() {
  return readdirSync(META_DIR)
    .filter((n) => n.endsWith('.json'))
    .map((n) => JSON.parse(readFileSync(path.join(META_DIR, n), 'utf8')));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(NOTICES_FILE, noticesText(readMetafiles()));
  console.log(`Wrote ${path.relative(ROOT, NOTICES_FILE)}.`);
}
