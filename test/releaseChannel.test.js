const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const SCRIPT = path.join(__dirname, '../scripts/release-channel.mjs');
const load = () => import(pathToFileURL(SCRIPT).href);

/** The extension.vsixmanifest the repo's own vsce writes for this package.json, with or without --pre-release. */
async function vsceManifest(preRelease) {
  const vsce = require('@vscode/vsce/out/package.js');
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  const processor = new vsce.ManifestProcessor(pkg, { preRelease });
  return vsce.toVsixManifest({ assets: [], ...processor.vsix });
}

const manifestWith = (properties) =>
  `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="sessionsai" Version="0.5.100" Publisher="rellik92j" />
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.123.0" />
      ${properties}
    </Properties>
  </Metadata>
</PackageManifest>`;

test('PATCH below 100 is stable, 100 and up is a preview', async () => {
  const { versionChannel } = await load();
  assert.equal(versionChannel('0.4.17'), 'stable');
  assert.equal(versionChannel('0.4.99'), 'stable');
  assert.equal(versionChannel('0.5.0'), 'stable');
  assert.equal(versionChannel('0.5.100'), 'preview');
  assert.equal(versionChannel('0.5.101'), 'preview');
  assert.equal(versionChannel('1.0.250'), 'preview');
});

test('anything but plain MAJOR.MINOR.PATCH is refused', async () => {
  const { versionChannel, releaseChannel } = await load();
  for (const v of ['0.5', '0.5.100-pre', '0.5.100.1', '00.5.1', '0.05.1', '0.5.0100', '', 'v0.5.100']) {
    assert.throws(() => versionChannel(v), /not MAJOR\.MINOR\.PATCH/, v);
  }
  assert.throws(() => releaseChannel({ tag: '0.5.100', githubPrerelease: true }), /not of the form vMAJOR/);
  assert.throws(() => releaseChannel({ tag: 'v0.5.100-pre', githubPrerelease: true }), /not MAJOR\.MINOR\.PATCH/);
});

test('a stable release: low PATCH, not a GitHub pre-release, .vsix not pre-release', async () => {
  const { releaseChannel } = await load();
  assert.deepEqual(releaseChannel({ tag: 'v0.4.18', githubPrerelease: false, vsixPreRelease: false }), {
    version: '0.4.18',
    channel: 'stable',
  });
  assert.deepEqual(releaseChannel({ tag: 'v0.5.0', githubPrerelease: false }), { version: '0.5.0', channel: 'stable' });
});

test('a preview: PATCH 100+, a GitHub pre-release, .vsix packaged with --pre-release', async () => {
  const { releaseChannel } = await load();
  assert.deepEqual(releaseChannel({ tag: 'v0.5.100', githubPrerelease: true, vsixPreRelease: true }), {
    version: '0.5.100',
    channel: 'preview',
  });
  assert.deepEqual(releaseChannel({ tag: 'v0.5.101', githubPrerelease: true }), { version: '0.5.101', channel: 'preview' });
});

test('a preview whose PATCH is below 100 is refused', async () => {
  const { releaseChannel } = await load();
  assert.throws(
    () => releaseChannel({ tag: 'v0.5.1', githubPrerelease: true, vsixPreRelease: true }),
    /marked as a pre-release, but a preview's PATCH must be 100 or more \(this one is 1\)/,
  );
});

test('a stable release whose PATCH is 100 or more is refused', async () => {
  const { releaseChannel } = await load();
  assert.throws(
    () => releaseChannel({ tag: 'v0.5.100', githubPrerelease: false, vsixPreRelease: false }),
    /PATCH 100, which makes it a preview, but its GitHub release is not marked as a pre-release/,
  );
});

test('a GitHub pre-release flag that disagrees with the number is refused, whatever the .vsix says', async () => {
  const { releaseChannel } = await load();
  for (const vsixPreRelease of [true, false, undefined]) {
    assert.throws(() => releaseChannel({ tag: 'v0.4.18', githubPrerelease: true, vsixPreRelease }), /marked as a pre-release/);
    assert.throws(() => releaseChannel({ tag: 'v0.5.102', githubPrerelease: false, vsixPreRelease }), /not marked as a pre-release/);
  }
});

test('a .vsix whose pre-release property disagrees with the number and the GitHub flag is refused', async () => {
  const { releaseChannel } = await load();
  assert.throws(
    () => releaseChannel({ tag: 'v0.5.100', githubPrerelease: true, vsixPreRelease: false }),
    /is a preview, but its \.vsix was not packaged with --pre-release/,
  );
  assert.throws(
    () => releaseChannel({ tag: 'v0.4.18', githubPrerelease: false, vsixPreRelease: true }),
    /is a stable release, but its \.vsix was packaged with --pre-release/,
  );
});

test("reads the pre-release property from the manifest this repo's vsce writes", async () => {
  const { vsixManifestPreRelease } = await load();
  assert.equal(vsixManifestPreRelease(await vsceManifest(true)), true);
  assert.equal(vsixManifestPreRelease(await vsceManifest(false)), false);
});

test('a missing, duplicated or odd pre-release property is handled without guessing', async () => {
  const { vsixManifestPreRelease } = await load();
  assert.equal(vsixManifestPreRelease(manifestWith('')), false);
  assert.equal(
    vsixManifestPreRelease(manifestWith('<Property Value="true" Id="Microsoft.VisualStudio.Code.PreRelease"/>')),
    true,
  );
  // A similar-looking id is a different property.
  assert.equal(
    vsixManifestPreRelease(manifestWith('<Property Id="Microsoft.VisualStudio.Code.PreReleaseNotes" Value="true" />')),
    false,
  );
  assert.throws(
    () => vsixManifestPreRelease(manifestWith('<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="false" />')),
    /unexpected Microsoft\.VisualStudio\.Code\.PreRelease property \(Value="false"\)/,
  );
  assert.throws(
    () =>
      vsixManifestPreRelease(
        manifestWith(
          '<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true" />\n<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true" />',
        ),
      ),
    /unexpected/,
  );
  assert.throws(() => vsixManifestPreRelease(''), /no readable extension\.vsixmanifest/);
  assert.throws(() => vsixManifestPreRelease('{"name":"sessionsai"}'), /no readable extension\.vsixmanifest/);
});

test('the command line prints the channel, or an ::error:: line and exit 1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-channel-'));
  try {
    const preview = path.join(dir, 'preview.vsixmanifest');
    const stable = path.join(dir, 'stable.vsixmanifest');
    fs.writeFileSync(preview, await vsceManifest(true));
    fs.writeFileSync(stable, await vsceManifest(false));
    const run = (...args) => execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', stdio: 'pipe' });

    assert.equal(run('--tag', 'v0.5.100', '--github-prerelease', 'true', '--vsix-manifest', preview), 'preview\n');
    assert.equal(run('--tag', 'v0.4.18', '--github-prerelease', 'false', '--vsix-manifest', stable), 'stable\n');
    assert.equal(run('--tag', 'v0.4.18', '--github-prerelease', 'false'), 'stable\n');

    const fails = (args, message) => {
      let err;
      try {
        run(...args);
      } catch (e) {
        err = e;
      }
      assert.ok(err, `expected ${args.join(' ')} to fail`);
      assert.equal(err.status, 1);
      assert.equal(err.stdout, '');
      assert.match(err.stderr, /^::error::/);
      assert.match(err.stderr, message);
    };
    fails(['--tag', 'v0.5.100', '--github-prerelease', 'true', '--vsix-manifest', stable], /not packaged with --pre-release/);
    fails(['--tag', 'v0.4.18', '--github-prerelease', 'false', '--vsix-manifest', preview], /was packaged with --pre-release/);
    fails(['--tag', 'v0.5.100', '--github-prerelease', 'false'], /not marked as a pre-release/);
    fails(['--tag', 'v0.4.18', '--github-prerelease', 'yes'], /must be true or false/);
    fails(['--tag', 'v0.4.18'], /Usage/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
