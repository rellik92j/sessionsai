# Publishing a release to the Marketplace

A release is built locally, and its `.vsix` is attached to a GitHub release as `sessionsai-<version>.vsix` under the
tag `v<version>`. `.github/workflows/publish-marketplace.yml` then publishes that exact file to the VS Code
Marketplace. It does not rebuild it.

The workflow signs in with
[trusted publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#secure-automated-publishing-to-visual-studio-marketplace):
GitHub Actions gives the job a short-lived OIDC token, and the Marketplace exchanges it for a credential that lasts 15
minutes. No PAT and no repository secret is involved. Nothing reaches the Marketplace until a maintainer approves the
run in GitHub.

## What a run does

1. **`check`** runs straight away and needs no approval. It fails, with the reason in the run's annotations, when:
   - the `marketplace` environment is missing or has no required reviewer;
   - the tag is not `vMAJOR.MINOR.PATCH`, or no GitHub release has that tag;
   - the release is a draft or a pre-release;
   - the release has no `sessionsai-<version>.vsix` asset;
   - the `.vsix`'s `package.json` is not `rellik92j.sessionsai`, or its version is not the tag without the `v`.
2. **`publish`** runs in the `marketplace` environment, so it waits for approval. Once approved, it downloads the
   asset again and checks that its SHA-256 still matches what `check` read. Then it runs
   `vsce publish --oidc --packagePath sessionsai-<version>.vsix`.

Pre-releases are skipped. When one is published, both jobs show as skipped, and a manual run for one fails in `check`.
Neither the vsce README nor the VS Code docs say whether `--oidc` works with `--pre-release`, and this extension does
not publish pre-releases.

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

## Publishing a new release

Publish the GitHub release (not a draft or a pre-release) with its `.vsix` attached. The workflow starts on its own.
Open the run from the Actions tab. When `check` is green, `publish` shows **Review deployments**. Select it, tick
`marketplace`, and select **Approve and deploy**. When the job finishes, the version appears on the Marketplace page
(linked from the run) a few minutes later.

To stop a release from being published, reject the deployment, or simply leave it unapproved. GitHub cancels a pending
deployment after 30 days.

## Publishing an existing release

For a release published before this workflow existed, or one whose run failed:

1. Actions, then **Publish to Marketplace**, then **Run workflow**.
2. Leave the branch at `main` and enter the tag, for example `v0.4.14`.
3. Approve the `publish` job as above.

The same works from a terminal with `gh workflow run publish-marketplace.yml -f tag=v0.4.14`.

A version that is already on the Marketplace fails with `rellik92j.sessionsai v<version> already exists`. Nothing
changes on the Marketplace. The Marketplace never accepts the same version twice, so a fix needs a new version.

## If the publish step fails

- **`GitHub Actions did not provide an OIDC token request URL`**: the job lost its `id-token: write` permission.
- **`Marketplace OIDC token exchange` fails (401 or 403)**: the Trusted Publishing policy is missing, or one of its
  fields does not match: owner, repository, workflow file name or environment.
- **`already exists`**: that version is already published. See above.

The credential is never stored. Each run asks for a fresh one, so re-running a failed run after fixing the policy is
safe.
