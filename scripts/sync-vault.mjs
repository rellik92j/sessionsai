// Copies the agent vault's embed bundles (its MCP server, host service, rules, type files and notices) from a
// todo-vault GitHub release into vendor/vault/. The release tag is pinned in package.json, under `todoVault.release`.
// Every file is checked against the release's embed-manifest.json (size and SHA-256) before anything is written: on a
// missing file, a mismatch or a manifest this script does not understand, it stops and leaves vendor/vault/ as it was.
// Both repos are public, so no token is needed. See docs/dev/vault-embed.md.
//
//   node scripts/sync-vault.mjs

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** The folder the bundles are written to, relative to the repo root. check-package.mjs reads it too. */
export const VENDOR_DIR = 'vendor/vault';

/** The release asset that lists the others. */
export const MANIFEST = 'embed-manifest.json';

/** The notices that must travel with the bundles. */
export const NOTICES = 'THIRD-PARTY-NOTICES.txt';

/** The highest `manifestVersion` this script understands. A higher one means the contract broke: refuse. */
export const KNOWN_MANIFEST_VERSION = 1;

/** Where a release's assets are downloaded from. Asset names equal the embed's file names. */
export const assetUrl = (tag, name) =>
  `https://github.com/rellik92j/todo-vault/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;

/** The pinned release tag from package.json, e.g. "v0.10.0". Throws when it is missing or malformed. */
export function pinnedTag(pkg) {
  const tag = pkg?.todoVault?.release;
  if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    throw new Error(`package.json needs "todoVault": { "release": "vX.Y.Z" }; found ${JSON.stringify(tag)}`);
  }
  return tag;
}

/** A file name the manifest may list: a plain name, never a path that could step outside the folder. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Parses and checks embed-manifest.json's text. Unknown fields are ignored; a `manifestVersion` above the one this
 * script knows is refused, as the embed contract asks. When `tag` is given, the manifest's `version` must match it.
 * Returns the manifest, or throws with every problem found.
 */
export function parseManifest(text, tag) {
  let m;
  try {
    m = JSON.parse(text);
  } catch (e) {
    throw new Error(`${MANIFEST} is not JSON: ${e.message}`);
  }
  const problems = [];
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(`${MANIFEST} is not a JSON object`);
  if (!Number.isInteger(m.manifestVersion) || m.manifestVersion < 1) {
    problems.push(`manifestVersion must be a positive integer, found ${JSON.stringify(m.manifestVersion)}`);
  } else if (m.manifestVersion > KNOWN_MANIFEST_VERSION) {
    problems.push(
      `manifestVersion ${m.manifestVersion} is newer than this script knows (${KNOWN_MANIFEST_VERSION}); update scripts/sync-vault.mjs first`,
    );
  }
  if (typeof m.version !== 'string') problems.push('version must be a string');
  else if (tag && `v${m.version}` !== tag) problems.push(`version ${m.version} does not match the pinned tag ${tag}`);
  if (!Array.isArray(m.files) || m.files.length === 0) {
    problems.push('files must be a non-empty array');
  } else {
    const seen = new Set();
    for (const f of m.files) {
      const name = f?.name;
      if (typeof name !== 'string' || !SAFE_NAME.test(name) || name === MANIFEST) {
        problems.push(`files[] has a bad name: ${JSON.stringify(name)}`);
        continue;
      }
      if (seen.has(name)) problems.push(`files[] lists ${name} twice`);
      seen.add(name);
      if (!Number.isInteger(f.bytes) || f.bytes < 0) problems.push(`${name}: bytes must be a non-negative integer`);
      if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) {
        problems.push(`${name}: sha256 must be 64 lowercase hex characters`);
      }
    }
    if (!seen.has(NOTICES)) problems.push(`files[] does not list ${NOTICES}, which must travel with the bundles`);
  }
  if (problems.length) throw new Error(`${MANIFEST} refused:\n  ${problems.join('\n  ')}`);
  return m;
}

/**
 * What is wrong with a set of downloaded files against the manifest's list. `files` maps a name to its bytes, or to
 * undefined when it could not be had. Returns one line per problem; an empty list means every file checks out.
 */
export function verifyFiles(manifest, files) {
  const problems = [];
  for (const { name, bytes, sha256 } of manifest.files) {
    const buf = files.get(name);
    if (!buf) {
      problems.push(`${name}: missing`);
      continue;
    }
    if (buf.length !== bytes) problems.push(`${name}: ${buf.length} bytes, the manifest says ${bytes}`);
    const got = createHash('sha256').update(buf).digest('hex');
    if (got !== sha256) problems.push(`${name}: sha256 ${got}, the manifest says ${sha256}`);
  }
  return problems;
}

/** Downloads one asset with fetch. Returns its bytes, or undefined on a 404. Other failures throw. */
async function download(url) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'sessionsai-sync-vault' } });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Fetches the manifest and every file it lists, checks them all, and only then replaces the contents of `outDir`.
 * `get(name)` returns an asset's bytes or undefined when it does not exist; tests pass their own.
 * Throws, having written nothing, on any problem. Returns the manifest.
 */
export async function syncVault({ tag, outDir, get }) {
  const manifestBytes = await get(MANIFEST);
  if (!manifestBytes) throw new Error(`release ${tag} has no ${MANIFEST}`);
  const manifest = parseManifest(manifestBytes.toString('utf8'), tag);

  const files = new Map();
  for (const { name } of manifest.files) files.set(name, await get(name));
  const problems = verifyFiles(manifest, files);
  if (problems.length) {
    throw new Error(`release ${tag} refused, nothing written:\n  ${problems.join('\n  ')}`);
  }

  // Everything checked: now replace the folder's contents, so a file a newer release dropped does not linger.
  await mkdir(outDir, { recursive: true });
  for (const entry of await readdir(outDir)) await rm(path.join(outDir, entry), { recursive: true, force: true });
  await writeFile(path.join(outDir, MANIFEST), manifestBytes);
  for (const [name, buf] of files) await writeFile(path.join(outDir, name), buf);
  return manifest;
}

async function main() {
  const pkg = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const tag = pinnedTag(pkg);
  const outDir = path.join(ROOT, VENDOR_DIR);
  const manifest = await syncVault({ tag, outDir, get: (name) => download(assetUrl(tag, name)) });
  console.log(
    `sync-vault: ${tag} (sha ${manifest.sha ?? 'unknown'}, built ${manifest.builtAt}, ${manifest.node}): ` +
      `${manifest.files.length + 1} files checked and written to ${VENDOR_DIR}/`,
  );
  for (const f of manifest.files) console.log(`  ${f.name}  ${f.bytes} bytes`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`sync-vault: ${e.message}`);
    process.exit(1);
  });
}
