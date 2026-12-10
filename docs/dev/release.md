# Publishing a release to the Marketplace

A release is built locally, and its `.vsix` is attached to a GitHub release as `sessionsai-<version>.vsix` under the
tag `v<version>`. `.github/workflows/publish-marketplace.yml` then publishes that exact file to the VS Code
Marketplace. It does not rebuild it.

A release is the merge of its `release-X.Y.Z` pull request into `main`, and its tag goes on that merge commit. How
that branch is cut from `dev`, and the hotfix path, are in
[CONTRIBUTING.md](../../CONTRIBUTING.md#branches-and-pull-requests).

There are two kinds of release. A **stable** release goes to everyone. A **preview** goes to the Marketplace's
pre-release channel, which only users who chose **Switch to Pre-Release Version** get. The version number says which
one a release is (see [Version numbers](#version-numbers)), and the workflow refuses a release whose number, GitHub
release and `.vsix` disagree about it.

The workflow signs in with
[trusted publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#secure-automated-publishing-to-visual-studio-marketplace):
GitHub Actions gives the job a short-lived OIDC token, and the Marketplace exchanges it for a credential that lasts 15
minutes. No PAT and no repository secret is involved. Nothing reaches the Marketplace until a maintainer approves the
run in GitHub.

## Version numbers

The Marketplace takes plain `MAJOR.MINOR.PATCH` only (no `-pre` or `-beta` suffix) and never accepts the same version
twice. A stable user gets the highest stable version. A pre-release user gets the highest version of either kind.
This repo numbers releases so that those rules do the right thing:

- **Stable** releases are `0.MINOR.PATCH` with PATCH **below 100**, and minors stay consecutive: 0.4.17, a fix 0.4.18,
  the next feature release 0.5.0.
- **Previews** of the next stable minor are `0.NEXT_MINOR.PATCH` with PATCH **100 or more**. While stable is 0.4.x,
  previews are 0.5.100, 0.5.101, and so on. Once 0.5.0 ships as stable, the next preview is 0.6.100.

So PATCH 100 or more always means a preview, and:

- **The next stable** after a run of previews is next-minor.0. After previews 0.5.100 to 0.5.103, it is 0.5.0, packaged
  and released the stable way. Preview users stay on 0.5.103, which is higher, and move on with the next preview,
  0.6.100.
- **A stable fix during a preview** takes the next PATCH of the current stable minor: 0.4.18 while previews are at
  0.5.10x. It is lower than the preview, so preview users keep their preview. If `main` already has work that is only
  meant for the preview, package the fix from the last stable tag with the fix cherry-picked onto it, not from `main`.

`scripts/release-channel.mjs` holds this rule. Given the tag, the GitHub release's pre-release flag and the `.vsix`'s
`extension.vsixmanifest`, it prints `stable` or `preview`, or fails with the reason. It can be run locally before
creating the GitHub release:

```bash
node scripts/release-channel.mjs --tag v0.5.100 --github-prerelease true \
  --vsix-manifest <(unzip -p releases/sessionsai-0.5.100.vsix extension.vsixmanifest)
```

## How vsce publishes a pre-release

Checked in the source of vsce 4.1.1, the version the workflow pins (`out/main.js` and `out/publish.js`):

- **`vsce publish --oidc --packagePath <vsix> --pre-release` is supported.** `--oidc` conflicts only with `--pat` and
  `--azure-credential`. The OIDC credential is fetched the same way whatever else is passed, and `--pre-release` plays
  no part in signing in.
- **The `.vsix` decides the channel, not the publish flag.** `vsce package --pre-release` writes
  `<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true" />` into the package's `extension.vsixmanifest`.
  The repo's own vsce 3.x writes the same property. With `--packagePath`, vsce uploads the file unchanged, so the flag
  cannot add the property after packaging.
- **On a mismatch, vsce checks one direction only.** `publish --pre-release` with a `.vsix` that lacks the property
  stops with "Cannot use '--pre-release' flag with a package that was not packaged as pre-release". The other way
  round, a pre-release `.vsix` published without the flag, vsce does not check: it uploads the file, which carries the
  property, so it would go out as a pre-release. The workflow's `check` job refuses both before anyone approves.
- `vsce package --pre-release` needs `engines.vscode` of 1.63 or later. This extension needs 1.123.

## What a run does

1. **`check`** runs straight away and needs no approval. It fails, with the reason in the run's annotations, when:
   - the `marketplace` environment is missing or has no required reviewer;
   - the tag is not `vMAJOR.MINOR.PATCH`, or no GitHub release has that tag;
   - the release is a draft;
   - the release has no `sessionsai-<version>.vsix` asset;
   - the `.vsix`'s `package.json` is not `rellik92j.sessionsai`, or its version is not the tag without the `v`;
   - the number, the GitHub release's **Set as a pre-release** box and the `.vsix`'s pre-release property do not all
     say the same channel (`scripts/release-channel.mjs`, checked out from the same commit as the workflow).
2. **`publish`** runs in the `marketplace` environment, so it waits for approval. Once approved, it downloads the
   asset again and checks that its SHA-256 still matches what `check` read. Then it runs
   `vsce publish --oidc --packagePath sessionsai-<version>.vsix`, with `--pre-release` added for a preview.

vsce is pinned in the workflow (`VSCE_VERSION`, 4.1.1, the first stable release with `--oidc`). The repo's own
`@vscode/vsce` devDependency, which packages releases locally, is still 3.x. The workflow never packages, so the two
cannot disagree about the file's contents.

## One-time setup

1. **GitHub environment.** In the repository's Settings, open Environments and select **New environment**. Name it
   `marketplace`, tick **Required reviewers**, and add yourself. Leave **Prevent self-review** off: you start each run
   (by publishing the release, or by hand) and are also the one who approves it. The `check` job refuses to go on if
   this environment is missing or has no required reviewer. Without that check, GitHub would create a missing
   environment on first use, with no protection rules.
2. **Marketplace policy.** Sign in at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage)
   and open publisher **rellik92j**. Select **Trusted Publishing**, expand **Create**, and enter:
   - Policy name: `GitHub release workflow` (any name works)
   - Repository owner: `rellik92j`
   - Repository: `sessionsai`
   - Workflow: `publish-marketplace.yml`
   - Environment: `marketplace`

   Then select **Create**. These must match exactly, or the token exchange fails and nothing is published. The
   repository is public, so the 48-hour activation window that private repositories have does not apply.

Previews use the same environment and policy. Nothing else needs setting up for them.

## Publishing a new release

Publish the GitHub release (not a draft) with its `.vsix` attached. The workflow starts on its own. Open the run from
the Actions tab. When `check` is green, `publish` shows **Review deployments**. Select it, tick `marketplace`, and
select **Approve and deploy**. When the job finishes, the version appears on the Marketplace page (linked from the
run) a few minutes later.

To stop a release from being published, reject the deployment, or simply leave it unapproved. GitHub cancels a pending
deployment after 30 days.

## Cutting a preview

Previews are cut only when the maintainer asks for one.

1. **Pick the number.** Find the latest stable and the latest preview with `gh release list`. If there is no preview
   since the last stable 0.MINOR.x, this one is 0.(MINOR+1).100; otherwise it is the latest preview plus one in PATCH.
   Set it in `package.json` and `package-lock.json` with `npm version 0.5.100 --no-git-tag-version`.
2. **Package it as a pre-release.** `npm run package -- --pre-release` builds `releases/sessionsai-0.5.100.vsix` with
   the pre-release property (the same as `vsce package --pre-release`). Without `--pre-release` the workflow refuses
   it.
3. **Write the CHANGELOG entry**, marked as a preview in its heading, for example
   `## [0.5.100](https://github.com/rellik92j/sessionsai/releases/tag/v0.5.100) - 2026-12-02 (preview)`. When the
   stable 0.5.0 ships, its entry covers everything in the 0.5.10x previews.
4. **Create the GitHub release as a pre-release**, with the `.vsix` attached:

   ```bash
   gh release create v0.5.100 releases/sessionsai-0.5.100.vsix --prerelease --title "0.5.100 (preview)" --notes-file <notes>
   ```

   `--prerelease` keeps it from becoming GitHub's **Latest** release, which the README's download link points to.
5. **Approve the publish** as for a stable release. The run's `check` job prints `Ready to publish v0.5.100 to the
   preview channel.`

## Publishing an existing release

For a release published before this workflow existed, or one whose run failed:

1. Actions, then **Publish to Marketplace**, then **Run workflow**.
2. Leave the branch at `main` and enter the tag, for example `v0.4.14`.
3. Approve the `publish` job as above.

The same works from a terminal with `gh workflow run publish-marketplace.yml -f tag=v0.4.14`. A preview's tag takes the
same route and goes to the pre-release channel.

A version that is already on the Marketplace fails with `rellik92j.sessionsai v<version> already exists`. Nothing
changes on the Marketplace. The Marketplace never accepts the same version twice, so a fix needs a new version.

## If a run fails

- **`marked as a pre-release, but a preview's PATCH must be 100 or more`**: the GitHub release has **Set as a
  pre-release** ticked but a stable number. Untick it, or renumber the release.
- **`which makes it a preview, but its GitHub release is not marked as a pre-release`**: tick **Set as a pre-release**
  on the GitHub release (editing it does not start a new run, so run the workflow by hand afterwards), or renumber.
- **`its .vsix was not packaged with --pre-release`** or **`its .vsix was packaged with --pre-release`**: package it
  again the right way and replace the release's asset, then run the workflow by hand.
- **`GitHub Actions did not provide an OIDC token request URL`**: the job lost its `id-token: write` permission.
- **`Marketplace OIDC token exchange` fails (401 or 403)**: the Trusted Publishing policy is missing, or one of its
  fields does not match: owner, repository, workflow file name or environment.
- **`already exists`**: that version is already published. See above.

The credential is never stored. Each run asks for a fresh one, so re-running a failed run after fixing the policy is
safe.
