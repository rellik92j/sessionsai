# Pre-release versions

From time to time SessionsAI publishes a pre-release version with features that are coming in the next release, so
you can try them early. Pre-releases have had less use than regular releases, so expect the odd rough edge.

## Switch to the pre-release version

1. Open the Extensions view (`Ctrl+Shift+X`, or `Cmd+Shift+X` on macOS) and select **SessionsAI**.
2. On its page, select **Switch to Pre-Release Version**. If VS Code asks, restart extensions.

If SessionsAI is not installed yet, the arrow next to **Install** offers **Install Pre-Release Version**. From a
terminal:

```sh
code --install-extension rellik92j.sessionsai --pre-release
```

VS Code then keeps you on the pre-release channel and updates you to each new pre-release. If a regular release is
ever newer than the latest pre-release, you get that one instead.

The button only shows while a pre-release is available. If you don't see it, there is no pre-release at the moment.

## Go back to the regular release

On SessionsAI's page in the Extensions view, select **Switch to Release Version**. VS Code installs the latest regular
release. Your settings stay as they are, and nothing changes in your session logs. A feature you used in the
pre-release is gone again until it reaches a regular release.

## Telling them apart

A pre-release's version number has a last part of 100 or more, such as 0.5.100. A regular release's last part is lower,
such as 0.4.18 or 0.5.0. VS Code also labels the version as a pre-release on the extension's page.

What each pre-release adds is in its notes on the [Releases page](https://github.com/rellik92j/sessionsai/releases),
where it is marked **Pre-release**, and in the [changelog](../../CHANGELOG.md), where its heading says **preview**.
