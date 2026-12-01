// Decides whether a release goes to the Marketplace's stable channel or its pre-release channel, and refuses a release
// whose signals disagree. The publish workflow (.github/workflows/publish-marketplace.yml) runs it in its `check` job,
// before anyone is asked to approve the publish. The numbering rule is in docs/dev/release.md:
//   - stable:  vMAJOR.MINOR.PATCH with PATCH below 100            (0.4.17, 0.4.18, 0.5.0)
//   - preview: vMAJOR.NEXT_MINOR.PATCH with PATCH 100 or more      (0.5.100, 0.5.101)
// Three things must agree: the number, the GitHub release's pre-release flag, and the pre-release property vsce writes
// into the .vsix's extension.vsixmanifest (`vsce package --pre-release`). The .vsix is the one that counts on the
// Marketplace, since vsce uploads it unchanged.
//
//   node scripts/release-channel.mjs --tag v0.5.100 --github-prerelease true [--vsix-manifest extension.vsixmanifest]
//
// Prints `stable` or `preview` on success. On failure, prints `::error::<reason>` to stderr and exits 1.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** PATCH numbers from here up are previews. */
export const PREVIEW_PATCH = 100;

/** The property `vsce package --pre-release` writes into extension.vsixmanifest. */
export const PRE_RELEASE_PROPERTY = 'Microsoft.VisualStudio.Code.PreRelease';

/** The channel a version number belongs to. Throws for anything that is not plain MAJOR.MINOR.PATCH. */
export function versionChannel(version) {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!m) {
    throw new Error(`Version '${version}' is not MAJOR.MINOR.PATCH. The Marketplace takes plain numbers only.`);
  }
  return Number(m[3]) >= PREVIEW_PATCH ? 'preview' : 'stable';
}

/**
 * Whether an extension.vsixmanifest marks the package as a pre-release. vsce writes the property with Value="true"
 * when packaging with --pre-release and leaves it out otherwise; any other value is refused rather than guessed at.
 */
export function vsixManifestPreRelease(xml) {
  if (typeof xml !== 'string' || !/<PackageManifest[\s>]/.test(xml)) {
    throw new Error('The .vsix has no readable extension.vsixmanifest.');
  }
  const values = [];
  for (const tag of xml.matchAll(/<Property\b[^>]*>/g)) {
    const id = /\bId\s*=\s*"([^"]*)"/.exec(tag[0]);
    if (id?.[1] !== PRE_RELEASE_PROPERTY) continue;
    values.push(/\bValue\s*=\s*"([^"]*)"/.exec(tag[0])?.[1]);
  }
  if (values.length === 0) return false;
  if (values.length === 1 && values[0] === 'true') return true;
  throw new Error(
    `The .vsix's extension.vsixmanifest has an unexpected ${PRE_RELEASE_PROPERTY} property (${values.map((v) => `Value="${v}"`).join(', ')}).`,
  );
}

/**
 * The channel for a release, or an Error naming what disagrees.
 * @param {{ tag: string, githubPrerelease: boolean, vsixPreRelease?: boolean }} release
 *   vsixPreRelease is left out when there is no .vsix to read, such as a check before packaging.
 * @returns {{ version: string, channel: 'stable' | 'preview' }}
 */
export function releaseChannel({ tag, githubPrerelease, vsixPreRelease }) {
  if (typeof tag !== 'string' || !tag.startsWith('v')) {
    throw new Error(`Tag '${tag}' is not of the form vMAJOR.MINOR.PATCH.`);
  }
  const version = tag.slice(1);
  const channel = versionChannel(version);
  const patch = version.split('.')[2];

  if (channel === 'stable' && githubPrerelease) {
    throw new Error(
      `The GitHub release ${tag} is marked as a pre-release, but a preview's PATCH must be ${PREVIEW_PATCH} or more (this one is ${patch}). ` +
        `Renumber it as a preview, or untick "Set as a pre-release" to publish it as stable.`,
    );
  }
  if (channel === 'preview' && !githubPrerelease) {
    throw new Error(
      `${tag} has PATCH ${patch}, which makes it a preview, but its GitHub release is not marked as a pre-release. ` +
        `A stable PATCH must be below ${PREVIEW_PATCH}. Tick "Set as a pre-release", or renumber it.`,
    );
  }
  if (vsixPreRelease !== undefined && vsixPreRelease !== (channel === 'preview')) {
    throw new Error(
      vsixPreRelease
        ? `${tag} is a stable release, but its .vsix was packaged with --pre-release. Package it again without the flag.`
        : `${tag} is a preview, but its .vsix was not packaged with --pre-release. Package it again with \`vsce package --pre-release\`.`,
    );
  }
  return { version, channel };
}

function parseBoolean(name, value) {
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`--${name} must be true or false, not '${value}'.`);
}

function main() {
  const { values } = parseArgs({
    options: {
      tag: { type: 'string' },
      'github-prerelease': { type: 'string' },
      'vsix-manifest': { type: 'string' },
    },
  });
  if (values.tag === undefined || values['github-prerelease'] === undefined) {
    throw new Error('Usage: release-channel.mjs --tag <vX.Y.Z> --github-prerelease <true|false> [--vsix-manifest <path>]');
  }
  const vsixPreRelease =
    values['vsix-manifest'] === undefined
      ? undefined
      : vsixManifestPreRelease(readFileSync(values['vsix-manifest'], 'utf8'));
  const { channel } = releaseChannel({
    tag: values.tag,
    githubPrerelease: parseBoolean('github-prerelease', values['github-prerelease']),
    vsixPreRelease,
  });
  console.log(channel);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
