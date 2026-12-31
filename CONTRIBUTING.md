# Contributing to SessionsAI

This page is for working on SessionsAI itself. To use it, see the [README](README.md) and the [user guide](docs/guide/README.md).

## Build and test

```sh
npm install
npm test          # compile, bundle and run unit tests
npm run test:real-logs  # smoke test over your own Claude Code logs, for a parser change and before a release (see Tests)
npm run test:e2e  # drive the chat in a real VS Code window (local only; see docs/dev/e2e.md)
npm run screenshots  # retake the README and guide screenshots over sample sessions (see docs/dev/screenshots.md)
npm run package   # build releases/sessionsai-<version>.vsix
```

Press F5 with this folder open to run the extension in a development host.

## Branches and pull requests

Work happens on `dev`. `main` holds what has been released, and it stays the repository's default branch, so name `dev` whenever you branch or open a pull request:

```sh
git fetch origin
git switch --no-track -c <what-becomes-true> origin/dev
# work and commit, then:
git push -u origin HEAD
gh pr create --base dev
```

Without `--base dev`, `gh pr create` and the GitHub website open the pull request against `main`. Change a wrong base with `gh pr edit <N> --base dev` before it is merged. Pull requests are merged with a merge commit (`gh pr merge <N> --merge`), never squashed or rebased, so `git log --first-parent` shows one line per change and each change reverts with `git revert -m 1`.

- **A release** is one pull request into `main`. Its branch, `release-X.Y.Z`, is cut from `origin/dev` and adds only the version bump and the CHANGELOG entry, so it carries everything merged into `dev` since the last release. It is merged with a merge commit, and the tag `vX.Y.Z` goes on that merge commit. Tags and Marketplace publishes come only from `main` (see [`release.md`](docs/dev/release.md)). Afterwards `dev` catches up with `main`. If nothing was merged into `dev` while the release was open, `dev` is fast-forwarded to the merge commit. Otherwise a branch cut from `origin/main` is merged into `dev` through a pull request.
- **A hotfix**, for a released bug that can't wait for the next release, branches from `origin/main` and opens its pull request with `--base main`. It ships as a release from `main`, with the release branch cut from `origin/main`, and `main` is then merged back into `dev` as above.

## How the code is laid out

Everything the extension runs is bundled into `dist/extension.js` by esbuild, except the agent vault's files in `vendor/vault/` and `dist/vaultServerMain.js`, which starts its MCP server for a session. The webviews' scripts and styles are in `media/`, except the formatted description editor, which needs npm packages: it is bundled from `src/webview/` into `dist/webview/descriptionEditor.js`, for a browser, and has its own `tsconfig.json`.

| Path | What it does |
| --- | --- |
| `src/extension.ts` | Activation, commands, file watching, resuming and continuing sessions |
| `src/sessionStore.ts` | Find and load the session logs of every tool (cached by file size and time), and write a rename |
| `src/sessionParser.ts`, `src/copilotCliParser.ts`, `src/vscodeChatParser.ts` | Parse Claude Code, GitHub Copilot CLI and VS Code Chat logs |
| `src/sources.ts`, `src/transcripts.ts` | What differs between the tools, and picking the right parser for a transcript |
| `src/tools.ts` | What a tool call does, by tool name across the three tools (changes or reads files, runs commands, commits), for the search filters and Session details |
| `src/loggedImages.ts` | Reads a prompt's images back out of the session log for the transcript's thumbnails |
| `src/liveSessions.ts` | Which sessions are open in a Claude Code process right now, and the subagents and shells still running in them, for the **Live** tags and the notice above the message box |
| `src/usage.ts` | Tokens, API-priced cost (also by day and model), context fill and prompt-cache state |
| `src/prices.json`, `scripts/sync-prices.mjs` | Claude API prices per model; the script refreshes them from LiteLLM's price map, and a weekly workflow opens a pull request when they change |
| `vendor/vault/`, `scripts/sync-vault.mjs` | The agent vault's MCP server, host and rules, pre-built by todo-vault and copied from a pinned release; not bundled into `dist/extension.js` (see `docs/dev/vault-embed.md`) |
| `src/webview/` | The formatted editor for a vault item's description, on tiptap and the vault's own grammar, loaded by the item panel (see `docs/dev/vault-embed.md`) |
| `THIRD-PARTY-NOTICES.txt`, `scripts/third-party-notices.mjs` | The licences of the npm packages bundled into `dist/`, and the script that writes them |
| `templates/agent-vault/` | The `PROTOCOL.md` a vault made with Create Agent Vault… starts with, read at run time |
| `templates/agents/` | The orchestrator, worker and reviewer agents Add Agents to a Repo… writes, read at run time |
| `src/model.ts`, `src/query.ts` | Loaded sessions, grouping and filters, and the search syntax |
| `src/format.ts` | Small shared helpers: relative times, date groups, paths, tokens and dollar amounts, HTML escaping |
| `src/sidebarView.ts`, `media/sidebar.*` | The sidebar webview |
| `src/transcriptPanel.ts`, `src/markdown.ts`, `media/transcript.*` | Transcript tabs |
| `src/transcriptUpdate.ts` | Which blocks of an open transcript changed when its log grew, so the tab updates in place |
| `src/claudeChat.ts`, `src/chatView.ts` | Chat here: the long-lived `claude -p --resume` process and its permission requests, and what the tab shows below the transcript (the streaming reply, permission cards, waiting messages, hook notices, and the to-do panel above the chat bar) |
| `src/chatNotify.ts` | Chat here notifications: which finished replies and waiting cards are new since the tab was last looked at |
| `src/slashCommands.ts` | The `/` menu in Chat here: Claude Code's slash commands and skills with their descriptions, and the commands Chat here handles itself |
| `src/commandProbe.ts` | The `/` menu before a tab's first message: one short `claude -p` process in the folder, with no session, that asks `initialize` for the folder's commands and skills (for a folder with no list yet, and once per window for one with a stored list) |
| `src/copilotChat.ts` | Chat here for Copilot CLI sessions: one `copilot --resume=<id> --output-format json` process per message, its JSON output, and the tool allowances each mode grants |
| `src/copilotProcess.ts` | Starting and stopping one Copilot CLI turn's process tree, so **Stop** also ends the commands Copilot started |
| `src/launchFolder.ts` | The folder a CLI is started in (on Windows, with the drive letter in upper case, as Claude Code keys its project settings and checks agent worktrees by it; see `docs/dev/claude-stream-json.md` section 8) |
| `src/programs.ts` | Finding `git` and `gh` on the PATH and starting them. Start either only through this file; `test/programs.test.js` checks it |
| `src/childOutput.ts` | Reading what a program prints as text, with every character whole. Read a stdout or stderr only through this file; `test/childOutput.test.js` checks it |
| `src/insights.ts` | What a session did, for the transcript's Session details panel |
| `src/subagentProgress.ts` | A subagent's tokens, tool calls and current step, read incrementally from its own log for the Session details rows and the live notice |
| `src/usageLimits.ts` | The plan's 5-hour and weekly usage limits, from Claude Code's `rate_limit_event` and `get_usage` reply |
| `src/usageCheck.ts` | **Check now** on the Plan usage line: one short `claude -p` process with no session that asks for the usage limits |
| `src/shortCheck.ts` | What the short `claude -p` checks share (Check now, the chips' defaults and the `/` menu): their settings, which start no hook and no cloud sign-in command, and how their process is let go |
| `src/overview.ts`, `src/overviewPanel.ts`, `media/overview.*` | The overview tab: `overview.ts` builds the numbers, the panel picks the projects |
| `src/tooltips.ts`, `media/tooltip.*` | The tooltips of all three webviews, shown from each element's `title` (see `docs/dev/tooltips.md`) |
| `src/handoff.ts` | The prompt that starts Continue in New Session |
| `src/agents.ts` | The Claude Code agents a new session can start as, and the `claude` arguments that launch it |
| `src/copilotAgents.ts` | The custom agents a GitHub Copilot CLI session can start as, found and read as Copilot CLI does |
| `src/vaultServer.ts`, `src/vaultInjection.ts` | The bundled agent vault MCP server for the Claude Code processes SessionsAI starts: the vault folder check, the `agent-vault` entry and `--mcp-config`, the config file, and what Session details names |
| `src/keepWarm.ts`, `src/keepWarmView.ts` | Keep prompt cache warm: the refresh schedule, spend cap and cross-window claims, and what the transcript's cache tile, the menu and the status bar show |

## Settings and their defaults

When an update is applied with **Restart Extensions** and the window is not reloaded, VS Code keeps the replaced version's setting defaults until the window reloads (checked against VS Code 1.148). `get` then returns the old version's default for a setting whose default changed, and nothing for a setting the old version did not have. So pass `get` the default in code, and when you change a setting's default, read what the user set with `inspect` (`userSetValue` in `src/claudeChat.ts`), not `get`.

## Tests

`npm test` compiles to `out/`, checks the types in `src/webview/`, bundles `dist/` and runs `test/*.test.js` with Node's test runner. A test that takes over 3 minutes fails, unless it sets a longer `timeout` of its own, and so does a test file whose process is still running after 6 (`test/helpers/fileLimit.cjs`), naming what keeps it open.

- Only `extension`, `model`, `sidebarView`, `transcriptPanel` and `overviewPanel` import VS Code. Every other file in `src/` is unit tested from `out/` with plain Node, directly or through the files that use it.
- `test/activation*.test.js` load the bundled extension against a fake VS Code API and drive the webviews' messages, one subject per file: `activation` (the sidebar, the Agent Vault views, keep-warm), `activationTranscript`, `activationChat`, `activationChatState` (a chat's mode, model and effort, and what stays once its process ends), `activationTerminal` (command lines), `activationStarts` and `activationWorkers` (starts that meet). A new runtime dependency has to survive bundling, so these tests must stay green. They share `test/helpers/activation.js`. The files run side by side, so the helper gives each one a temp folder of its own. If one file comes near half the 6 minutes alone, split it.
- Starting Git is the slowest thing the agent vault's tests do: the bundled core asks Git two or three things each time a vault is opened, read or written. A test on a vault with no history requires `test/helpers/gitAnswers.js` before anything that loads the core, so that Git is asked each of those once. Use `test/helpers/briefVault.js` for a service that only makes, changes or reads a vault and closes it again, and copy a repository made once rather than making one for each test. `scripts/measure-test-starts.cjs` counts what a test file starts.
- `test/descriptionEditor.test.js` runs the bundled description editor with no window. Typing, clicks and pasting need a page, so the `vault-item-description-*` end-to-end scenarios cover those.
- `test/thirdPartyNotices.test.js` fails when a package in a bundle is missing from `THIRD-PARTY-NOTICES.txt`, or the file is out of date. After adding or updating a dependency, run `npm run notices` and commit the file.
- `test/realData.test.js` is a smoke test against your real `~/.claude/projects`. It reads every log there, which takes minutes, so `npm test` and CI skip it. Run it with `npm run test:real-logs` when you change a parser (`src/sessionParser.ts` or what it uses) or how `src/sessionStore.ts` finds and reads logs, and before a release. It fails when a session or subagent log cannot be read or parsed, which the side bar only leaves out. It only reads, and prints counts, times and kinds of error, never a title, folder, session id or text from a log, also when it fails. It doesn't read Copilot CLI or VS Code Chat logs. `test/realDataOutput.test.js` checks what it prints, over a made-up session.
- `test/checkPackage.test.js` and `test/syncPrices.test.js` cover the scripts of the same names.

### Coverage

`npm run coverage` runs the same build and tests as `npm test`, with V8's coverage on, and fails exactly when they fail. Nothing fails on a low figure. CI runs it in place of `npm test` (see [CI and package checks](#ci-and-package-checks)).

- It prints a table of statement, branch, function and line coverage for each `src/*.ts` file and `media/mentions.js`, and writes `coverage/lcov.info`, an HTML report at `coverage/index.html`, and two Markdown tables (`coverage-summary.md` and `coverage-details.md`) that CI shows on the run's summary page. The `coverage/` folder is gitignored and never packaged.
- Code is counted whether a test ran it from `out/` or through the bundle in `dist/extension.js`: both are mapped back to `src/` through their source maps and merged. So `transcriptPanel.ts`, which only the `activation*.test.js` files reach, has a real figure. A `src` file no test loads is listed at 0%.
- It does not cover the webview scripts in `media/` (`transcript.js`, `sidebar.js`, `overview.js` and the rest) apart from `mentions.js`. They run only inside a webview, which only the end-to-end tests reach.
- The settings are in `scripts/coverage.config.js`, read by [monocart-coverage-reports](https://github.com/cenfun/monocart-coverage-reports). If the `test` script in `package.json` changes how it runs the tests, change `coverage` to match.

### Parser fixtures

Claude Code, Copilot CLI and VS Code Chat change their log formats without notice. The fixtures in `test/fixtures/` hold the record shapes the parsers handle, one folder per format: `claude-code`, `claude-stream`, `claude-live`, `claude-subagents`, `claude-agents`, `copilot-cli`, `copilot-stream` and `vscode-chat`.

A parser change needs a fixture for the shape it handles: real record shapes, but synthetic text, with no real paths, ids or log lines. It must still parse the shapes the existing fixtures cover. An unknown field or record type is skipped, never a crash, so one bad line can't hide a whole session.

## End-to-end tests

`npm run test:e2e` goes one step further: it starts a real VS Code with the extension, opens transcripts, chats with a stand-in `claude` (and a stand-in `copilot`), so it never calls a model, and clicks through the sidebar, transcripts, Chat here, resuming, the Overview and the other tools.

- It is local and opt-in: a window opens while it runs, and the first run downloads VS Code. It is not part of `npm test`, and it does not run in CI.
- The scenarios are grouped into areas, one module each in `test/e2e/scenarios/`: `chat`, `transcript`, `sidebar`, `resume`, `overview` and `other-tools`.
- Run one area with `npm run test:e2e -- --area chat`, or single scenarios with `--only <name>`. A change with a UI runs the scenarios it adds or touches; the full suite is run before each release.

See [`docs/dev/e2e.md`](docs/dev/e2e.md) for how it stays isolated, the stand-ins, and how to write a scenario.

## Developer docs and scripts

`docs/dev/` holds the findings behind the features and how releases are published:

- [`claude-stream-json.md`](docs/dev/claude-stream-json.md): how Claude Code's stream-json mode behaves for a resumed chat, which Chat here is built on.
- [`rewind-and-checkpoints.md`](docs/dev/rewind-and-checkpoints.md): what Chat here could offer of the terminal's `/rewind`, and file checkpoints over stream-json.
- [`claude-fork.md`](docs/dev/claude-fork.md): how a fork (`--fork-session`) of a Claude Code session behaves with Chat here's flags.
- [`copilot-chat.md`](docs/dev/copilot-chat.md): Copilot CLI's JSON output, stdin prompts and tool allowances.
- [`keep-alive.md`](docs/dev/keep-alive.md): keeping a session's prompt cache warm.
- [`vault-integration.md`](docs/dev/vault-integration.md): bringing the agent vault and its UI into VS Code beside SessionsAI, the options, the decision (one extension, copied build) and the build order.
- [`vault-embed.md`](docs/dev/vault-embed.md): the vault's server and host files in `vendor/vault/`, copied from a pinned todo-vault release, and how to move to a new release (change the pin, run `scripts/sync-vault.mjs`, commit).
- [`vault-mcp-spike.md`](docs/dev/vault-mcp-spike.md): what Claude Code and Copilot CLI do when SessionsAI hands a session a bundled vault MCP server.
- [`vault-webview-spike.md`](docs/dev/vault-webview-spike.md): the vault's React UI running in a VS Code webview, and what broke.
- [`vault-ui-native.md`](docs/dev/vault-ui-native.md): embedding the vault's React renderer or building native SessionsAI views, and the decision (native, a list, Jira later).
- [`e2e.md`](docs/dev/e2e.md): the end-to-end tests.
- [`tooltips.md`](docs/dev/tooltips.md): the webviews' shared tooltip, and the rule for new UI (write `title`).
- [`screenshots.md`](docs/dev/screenshots.md): retaking the screenshots in `docs/images/`.
- [`release.md`](docs/dev/release.md): version numbers, and publishing a release or a preview to the Marketplace.

`scripts/` holds developer scripts, not part of the extension: they are not bundled or packaged.

- `check-package.mjs` checks what the `.vsix` would contain (see below).
- `check-settings-shapes.mjs` compares the shapes SessionsAI expects of a repo's Claude Code settings (`src/workerSettingsShapes.ts`) with what a real `claude` accepts. Run it by hand after adding a key there, or for a new Claude Code (see [`vault-integration.md`](docs/dev/vault-integration.md)).
- `check-settings-locks.mjs` checks with a real `claude` that a repo's settings loosen no more through SessionsAI than in the repo itself while the user's or managed settings lock them (`LOCKS` in `src/workerSettings.ts`). Run it by hand after changing those.
- `check-copilot-agents.mjs` compares the custom agents SessionsAI lists for GitHub Copilot CLI (`src/copilotAgents.ts`) with what a real `copilot` lists, with no model call. Run it by hand for a new Copilot CLI (see [`copilot-chat.md`](docs/dev/copilot-chat.md)).
- `check-copilot-roles.mjs` checks with a real `copilot` and a real `claude` that the agents **Add Agents to a Repo…** writes get the tools they need in both, with no model call. Run it by hand after changing `templates/agents/`, or for a new version of either tool. `--real` has one of them do a small item, which uses AI credits (see [`copilot-chat.md`](docs/dev/copilot-chat.md)).
- `coverage.config.js` holds the settings for `npm run coverage` (see [Coverage](#coverage)).
- `release-channel.mjs` says whether a release is stable or a preview from its number, and checks that its GitHub release and `.vsix` agree. The publish workflow runs it (see [`release.md`](docs/dev/release.md)).
- `prune-worktrees.mjs` lists, and with `--delete` removes, the agent worktrees under `.claude/worktrees/` whose work is already merged (about 190 MB each, mostly `node_modules`, so they add up). Run it from the main checkout every few weeks, or after a batch of PRs merged outside the orchestrator's merge flow: `node scripts/prune-worktrees.mjs` is a dry run that prints keep or remove with a reason for each worktree, stray folder and loose file, and `--delete` does it. It keeps a worktree with uncommitted changes or untracked files that are not gitignored (a worker's new files before their first commit; `node_modules` and `dist` alone do not keep it), one changed within the last `--min-age-hours` (default 6; the newest of the folder's mtime, the HEAD reflog entry and the index file's mtime, which protects a worker that has only just started), one on a branch with an open PR (it needs `gh`; `--no-gh` skips that check), a locked one, one that holds another worktree, another repo or a link that leads outside it, one with a commit that would be lost, and one it could not check. Such a commit is one on no remote whose change is not in `origin/dev` or `origin/main` either (a rebased copy counts as the same change; an equal subject line, or the same edit at another place in the file, does not), one only the worktree's reflog still has (after an amend or a reset, say), or, with no branch checked out, one that no branch or tag has. A merge commit counts only if it holds a resolved conflict or another edit by hand, so a test merge alone does not keep a worktree. With `--delete` it looks at each one again right before it goes, and keeps it, saying why, if anything about it changed since the plan was made. Only `git worktree remove` deletes a worktree, never with `--force`; what git refuses or leaves behind is named and is yours to look through and delete, and so are loose files and folders git does not know, unless they are empty. Gitignored files, such as `.env`, go with their worktree. It also deletes the local branches those worktrees held, and `worktree-agent-*` branches, when nothing on them, or in their reflog, is unpushed and unmerged. If git deletes only part of a worktree, because a program is running in it, the line says "partly removed". Only one `--delete` runs at a time. `--no-fetch` skips `git fetch --prune origin`.
- `sync-prices.mjs` refreshes `src/prices.json`.
- `third-party-notices.mjs` writes `THIRD-PARTY-NOTICES.txt` from what esbuild put in the bundles. Run it with `npm run notices`.
- `sync-vault.mjs` copies the agent vault's embed files from the todo-vault release pinned in `package.json` (`todoVault.release`) into `vendor/vault/`, after checking each against the release's manifest (see [`vault-embed.md`](docs/dev/vault-embed.md)).
- `screenshots.mjs` retakes the screenshots in `docs/images/` over the sample sessions `screenshots/sample-sessions.mjs` writes (see [`screenshots.md`](docs/dev/screenshots.md)).
- `trial-claude-stream.mjs` and `trial-keep-warm.mjs` are the trial drivers behind `claude-stream-json.md` and `keep-alive.md`. They call the real `claude` CLI.
- `trial-claude-fork.mjs` is the trial driver behind `claude-fork.md`. It runs the real `claude` CLI against a small stand-in for the API, so no model is reached and `~/.claude` is not touched; `--real origin` is the exception (5 short Haiku turns).
- `prepare-keep-warm-check.mjs`, `keep-session-warm.mjs` and `show-session-cache.mjs` are for the manual cache checks in `keep-alive.md`. `keep-session-warm.mjs` calls the real `claude` CLI.
- `usage-now.mjs` prints one line with the plan's 5-hour and weekly usage, the same check as the Plan usage line's Check now (it starts a throwaway `claude -p` that runs no turn, so it costs no tokens). A login with no 5-hour or weekly windows (a Team or Enterprise seat billed by usage) gets its monthly usage-credit spend instead, `Usage spend: $12.34 of $100.00 this month (12%)`, while that spend is switched on; a plan whose paid extra usage is on gets the same figure after its windows. A weekly limit for one model comes last, `weekly Fable 12% (resets …)`, and shows at 0% too. The answer is cached for 5 minutes in the temp folder, and a failed check, or a login with neither windows nor a spend that is on, prints `Plan usage: unavailable (<reason>)` and exits 0. `--hook SubagentStart` (or `--hook SessionStart`) prints the same line as hook JSON.

To give your own Claude Code sessions that line at start, add a `SessionStart` hook that runs it to a settings file that stays local, such as `.claude/settings.json` (gitignored) or `~/.claude/settings.json`. Use the absolute path of your checkout's copy:

```json
{ "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "node \"/path/to/sessionsai/scripts/usage-now.mjs\"", "timeout": 40 }] }] } }
```

Its output is added to the session's context. A hook that fails or times out does not stop the session from starting, and the check's own `claude` loads no settings or hooks, so it cannot start itself again.

Subagents do not run `SessionStart`. To give each subagent the line when it starts, add a `SubagentStart` hook to the same settings file as the `SessionStart` one. A subagent runs the hooks of the session that started it, so that file covers it. The `--hook SubagentStart` flag is required: it prints the line as hook JSON (`hookSpecificOutput.additionalContext`), and a subagent is given only that. Plain output from a `SubagentStart` hook never reaches it.

```json
{ "hooks": { "SubagentStart": [{ "hooks": [{ "type": "command", "command": "node \"/path/to/sessionsai/scripts/usage-now.mjs\" --hook SubagentStart", "timeout": 40 }] }] } }
```

With both hooks, the file's `hooks` object has a `SessionStart` key and a `SubagentStart` key side by side. To give the line only to some agent types, add a `matcher`, which is matched against the subagent's agent type:

```json
{ "hooks": { "SubagentStart": [{ "matcher": "ext-worker|reviewer|release-manager", "hooks": [{ "type": "command", "command": "node \"/path/to/sessionsai/scripts/usage-now.mjs\" --hook SubagentStart", "timeout": 40 }] }] } }
```

Both hooks share the 5-minute cache, so a subagent started within 5 minutes of the last check gets that figure in under 0.1 s; otherwise the check adds about 1 s to its start. A failed check gives the subagent `Plan usage: unavailable (<reason>)`, and a hook that fails or times out does not stop the subagent from starting.

## CI and package checks

Every pull request to `dev` or `main`, and every push to either, runs `.github/workflows/test.yml` (the `test` check):

- On Windows: `npm ci`, `npm run coverage` (the `npm test` suite, run once, with [coverage](#coverage) on), then the file list `vsce` would package (`node scripts/check-package.mjs --list`), then a throwaway `.vsix` to validate the manifest.
  - The run's summary page (the workflow run's **Summary** in the Actions tab) shows the overall line, branch and function coverage, then a table per file with its uncovered lines. It is shown even when a test failed, with a note that the figures are partial.
  - `coverage/lcov.info` is uploaded as the run artifact `coverage-lcov`, kept for 14 days. Its paths are rewritten with forward slashes, so tools on any OS can read it. No outside service is involved.
  - The check fails when a test fails, never on a coverage figure: there is no threshold, and the summary and upload steps cannot fail the job.
- On Ubuntu: only `test/copilotProcess.test.js`, because stopping a Copilot CLI turn kills its process group on Linux and macOS, which Windows can't exercise.

macOS runs that same test file in a workflow of its own, `test-macos.yml`, not on pull requests into `dev`. A macOS-only failure can therefore show up after its pull request has merged. The workflow runs:

- on every pull request into `main`, so macOS is checked before every release and hotfix. Look at its `process-tree-macos` check before merging one;
- weekly, on `dev`;
- by hand: Actions, **Test on macOS**, **Run workflow**, then pick the branch.

GitHub cancels a macOS job after 15 minutes when no hosted macOS runner is free. A run cancelled with no steps run means a missing runner, not a failure: rerun it. A failed step is a real macOS failure.

Two more workflows run outside pull requests:

- `sync-prices.yml` runs weekly, refreshes `src/prices.json` and opens a pull request into `dev` when prices changed.
- `publish-marketplace.yml` publishes a GitHub release's `.vsix` to the Marketplace once a maintainer approves the run, a GitHub pre-release to the Marketplace's pre-release channel. See [`docs/dev/release.md`](docs/dev/release.md).

The file-list check is `scripts/check-package.mjs`, and it also runs on every local `vsce package` or `npm run package` (through `vscode:prepublish`). Packaging stops if a required file is missing (`README.md`, the bundles, `THIRD-PARTY-NOTICES.txt`, the new vault's `PROTOCOL.md`, the codicon font and stylesheet, any file in `media/` that git tracks, or a vault embed file that `vendor/vault/embed-manifest.json` lists, its notices included), or if type declarations, sources, tests, scripts, docs, source maps, `.claude/`, `.tmp/` or any other gitignored local-only file would ship. CI's clean checkout never has those local-only folders, so there it only catches a `.vscodeignore` rule going missing. Files actually sitting in them are caught only by the local run, on the machine where releases are packaged.

If you change `package.json` or `.vscodeignore`, run `npx vsce ls` and check that nothing from `src/`, `test/`, `docs/`, `.claude/` or source maps would ship.
