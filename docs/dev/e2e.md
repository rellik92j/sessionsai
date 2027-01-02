# End-to-end tests of the transcript view's chat

`npm test` checks logic: `activation*.test.js` drive the bundle against a fake VS Code API, but nothing there opens VS
Code or clicks in a webview. `npm run test:e2e` does: it starts a real VS Code with this extension, opens transcripts
from the sidebar, chats with a stand-in `claude`, and clicks the buttons a person would (Send, Stop, End chat, Allow,
Deny, the tab's close button, the sidebar's right-click menu and the modal it opens).

It is local and opt-in. It is not part of `npm test` or of the `test` CI check, and it never calls a model.

## Running it

```
npm run test:e2e                      # every area, about 55 minutes after the first run
npm run test:e2e -- --area chat       # only the chat area; --area chat,sidebar for several
npm run test:e2e -- --only stream     # one scenario, by its exact name (comma-separate for several)
npm run test:e2e -- stop permission   # only scenarios whose name contains one of the words
```

An unknown area or scenario name exits 2 and lists the valid ones. The flags combine: `--area chat --only stop` runs
`stop` if it is in chat.

### When to run what

The e2e suite is for UI changes. A PR runs only the scenarios it adds or touches, once, with
`--only <name>[,<name>]`. A whole area (`--area <name>`) is for a change to something every scenario in that area goes
through: the shared e2e helpers, the stand-in `claude`, or the page's common wiring. A fix round reruns only the
scenarios for what it changed. The full suite (no flag) runs before each release, not on each PR and not in CI. A change
with no UI (parsers, data, docs, scripts) runs none. The PR body names the scenarios run and gives the count from the
last line.

It bundles `dist/extension.js` first, so it tests the working tree as it is. A VS Code window opens on the desktop
while it runs; leave it alone until it closes. The first run downloads VS Code (stable), about 1 GB on disk once
unpacked, into one folder shared by every checkout and worktree; later runs reuse it. `E2E_VSCODE_VERSION=1.148.0`
pins a version. One older than `engines.vscode` in `package.json` is refused before anything starts.

On Windows, a run pinned to VS Code 1.123 to 1.130 (the oldest supported version is 1.123) can fail before its first
scenario with `VS Code 1.123.0 would not start: the installed VS Code is applying an update and holds the
"vscode-updating" mutex`. When the VS Code installed on the machine has downloaded an update, its setup runs in the
background and holds a system-wide mutex named `vscode-updating` until every window of the installed VS Code has
closed and the update is applied. VS Code 1.123 to 1.130 check that mutex even in the zip build the e2e run uses:
they wait 30 seconds, then quit without opening a window. From 1.131 a zip build skips the check, so runs on stable
are not affected. To get past it, let the installed VS Code finish its update: restart it (or close all its windows
and wait for it to update), then rerun. A reboot also clears it. Do not try to release the mutex yourself.

The shared folder is `%LOCALAPPDATA%\sessionsai-e2e\vscode` on Windows and `~/.cache/sessionsai-e2e/vscode`
elsewhere. Set `SESSIONSAI_E2E_CACHE` to use another folder. To clear it, delete that folder (nothing is running
while no e2e run is open); the next run downloads again. It is kept outside the checkout because its deep paths break
`git worktree remove` on Windows. Runs started at the same time take a `.lock` folder in it, so only one downloads;
a lock not refreshed for a minute is taken over. Old checkouts may still have an unused `.vscode-test/`, which is
safe to delete.

The output has one line per scenario (`ok   chat/stream`), then one count per area, and ends with
`Total: N passed, M failed`. The command exits 1 if any scenario failed. For each
failure, `.e2e-out/` holds `<scenario>.png`, a screenshot of the window at the moment it failed (an agent can Read
it), and `<scenario>.events.json`, what the stand-in recorded. A `showed:` line under the `FAIL` line (and `shows` in
`results.json`) says what the window showed then: the open picker or input box with what is typed in it, every
notification since the scenario began, with those already hidden, whether the window had the OS focus, what had the
keyboard, the tabs and any dialog. The vault's item scenarios add the item as its file has it (`onDisk`) and the
edits the extension finished (`edits`). The screenshot and the line are from before the scenario's cleanup when it
fails inside `withSetting`. A new helper whose `finally` changes what is on screen should do the same: call
`await ctx.failed?.(err)` in a `catch` and throw the error again. The first call is the one kept. (SA-479.) The `FAIL`
and `showed:` lines say `<sandbox>` for the run's sandbox folder, whose path holds the user's name. The other lines,
the screenshot and the events file can still have it, so check those before sharing them. The empty pane at the right
of every screenshot, with only a maximize and a close button, is VS Code's secondary side bar, not an editor group.
`E2E_KEEP=1` keeps the sandbox folder (settings, session logs, the events file) and prints its path.

A workbench page that stops answering cannot hold the run. The notification recorder and the reset before a scenario
have 20 seconds each, the scenario 90, and the Escape press after a failure 20 more. A scenario that finds the page
like that fails by name. (SA-549.)

What ran out of its time is not stopped: it goes on in the background, and its key presses and cleanup used to land in
the scenario after it (a vault scenario's cleanup takes the vault folder setting away). So after any of these limits
the runner closes that window and opens the next scenario in a new one, on a new sandbox. The output then has a
`closing this window` line and one more `Sandbox:` line, and the scenario still counts as failed. A run that has given
up six windows stops there with a failing `harness/windows` result that says how many scenarios were not run. (SA-555.)

Each run's sandbox is a `run-*` folder in `%LOCALAPPDATA%\sessionsai-e2e\sandboxes` on Windows and
`~/.cache/sessionsai-e2e/sandboxes` elsewhere, beside the VS Code download, and the run removes it when it ends. It is
not in the temp folder: many seeded logs are back-dated by days or weeks, and Windows' temp cleanup (Storage Sense,
"delete temporary files my apps aren't using") deletes files in `%TEMP%` that old, which once emptied a dozen sidebar
and overview scenarios midway through a full run. A run first removes `run-*` folders a day old or more, left by a run
that was killed or kept with `E2E_KEEP`, so a kept sandbox lasts about a day.

The runner lists every file the sandbox seeded (Claude Code's `projects`, Copilot CLI's `session-state` and the VS Code
Chat folder) before VS Code starts, and checks after each scenario that they are all still there. A seeded file that
has gone prints `LOST <n> seeded files after <area>/<scenario>` with the first few paths, and the run ends with a
failing `harness/seeded-logs` result, so a scenario that fails for want of its sessions points at the real cause.

Windows is where it has been run. The harness has a POSIX terminal stub too, but has not been run on macOS or Linux.

## What keeps it isolated

- **VS Code** is the copy in the shared cache folder above, started with a throwaway `--user-data-dir` and
  `--extensions-dir` in a sandbox folder of the run's own, and in VS Code's portable mode on that folder
  (`VSCODE_PORTABLE`, set by `vscodeEnv`). So the user's own VS Code, settings and extensions are not touched.
  Environment variables starting `VSCODE_` or `ELECTRON_` are dropped, so it cannot attach to a VS Code that is already
  running. So is `NoDefaultCurrentDirectoryInExePath`, which Claude Code sets for the commands it runs.
- **Portable mode is what `--user-data-dir` leaves out** (SA-574). Without it, VS Code rewrites two things of the user's
  at every start on Windows, with its own `Code.exe` and no `--user-data-dir`: the taskbar's list of recent folders,
  which the downloaded copy shares with the installed one, and the handler for `vscode:` links. A click on either then
  opened the downloaded copy on the user's real profile. It also kept its recent folders in `~/.vscode-shared`, which
  that switch does not move. In portable mode it writes neither, and keeps the shared data and `argv.json` in the
  sandbox. Read in the code of 1.123.0 and 1.151.1, and checked in runs of 1.123.0, 1.151.0 and 1.151.1. Portable mode
  reads its settings from `user-data` in the folder it is given, over `--user-data-dir`, so the sandbox's folder must
  keep that name.
- **VS Code's own Copilot folder** is in the sandbox too (SA-726). VS Code's built-in Copilot extension finds the
  sandbox's Copilot CLI sessions through `COPILOT_HOME` and notes each one in `session-state/<id>/vscode.metadata.json`
  and `vscode.session.metadata.cache.json`. From 1.132 it writes those under `COPILOT_HOME` as well. Up to 1.131 it
  writes them to `.copilot` in `XDG_STATE_HOME`, or in the home folder when that is not set, so a run on 1.123.0 left
  test sessions in the user's own `~/.copilot`. `vscodeEnv` sets both, the second to `xdg-state` in the sandbox.
- **Each run checks the taskbar's list and the link handler** and ends with a `harness/real-profile` result
  (`realProfileCheck` in `harness.mjs`; the screenshot script does the same). On Windows it reads the list and the handler before and after, and fails when
  either names a downloaded copy it did not name before. It only reads: it never puts them back. A `note:` line says
  when they already named one before the run, which does not fail it. On every system it fails when the sandbox has no
  `shared-data`. A run going on at the same time from an old checkout, without portable mode, can fail it too.
- **The same result covers `~/.copilot`**, on every system. It compares the session ids named in `session-state` and in
  the cache file before and after, and fails when a test session was added: an id shaped like the scenarios'
  (`e2e…-4000-8000-…`), or one that is in the sandbox. Other new ids are the user's own Copilot sessions and do not
  count. It only reads, and removes nothing. Test sessions already there give a `note:` line, and the check cannot see
  those same ones written again. It does not look at other files there. Give a new scenario's session an id of that shape.
- **Sessions** come from a sandbox `CLAUDE_CONFIG_DIR` holding one synthetic session per scenario. The settings point
  `claudeSessions.projectsDir`, `copilotDir` and `vscodeUserDir` into the sandbox, so the extension never reads the real
  `~/.claude`, `~/.copilot` and VS Code chat folders.
- **`claudeSessions.sources`**, which tools' sessions the sidebar starts on, is set once for the whole run by
  `makeSandbox`: `["claude", "copilot-cli"]` when any chosen scenario has `source: 'copilot-cli'` (the chat area's
  `copilot-` scenarios), otherwise `["claude"]`. So it changes with the areas chosen, and the source chips may be left
  otherwise by an earlier scenario. A scenario that depends on which tools show sets the chips itself and puts them back
  afterwards, as `sidebar`'s `withClaudeOnly` and `other-tools`' `withEveryTool` do; it never relies on the starting
  value.
- **The chat's `claude`** is `test/e2e/stand-in-claude.mjs`. The extension runs it instead of `claude.exe` only when
  the environment variable `SESSIONSAI_E2E_CLAUDE` names it (see `chatLaunch` and `spawnChat` in
  `src/transcriptPanel.ts`); it runs on VS Code's own Node (`ELECTRON_RUN_AS_NODE`). Nobody else sets that variable,
  and there is no setting for it. The Plan usage line's Check now starts it too (`usageCheckLaunch`), with no
  `--resume`. In that mode it only answers `get_usage`, and its `usage-check-*` events carry no session, so a scenario
  reads them with `events(s)` and no session id.
- **The chat's `copilot`**, for a GitHub Copilot CLI session, is `test/e2e/stand-in-copilot.mjs`, run the same way
  when `SESSIONSAI_E2E_COPILOT` names it (see `copilotLaunch` and `spawnCopilot`). Copilot CLI sessions are written to
  the sandbox's `COPILOT_HOME` (`copilotDir`), and the `sources` setting lists them only when a scenario has one. It
  also answers `help config` with a short model list for the model picker (`copilotModelsLaunch`), and fails a turn with
  `--model=e2e-refused`, or the unlisted `--model=e2e-typed-refused`, as a model the account does not have. It answers
  `skill list --json` with six skills, their `SKILL.md` files made under `COPILOT_HOME` (`skills` and `e2e-skills`), of which the `/`
  menu offers two (SA-339), and writes the same list as a `session.skills_loaded` on each turn's stdout. A message with
  the word `todos` makes two `sql` calls that write the session's `session.db` to-do list and send
  `session.todos_changed` (SA-389), noting `todos` (`step`, `phase` `changed` then `complete`); the second holds its
  completion 5 s.
- **A new session's chat** (New Session, Chat Here) starts the same stand-in `claude`, with no `--resume`, in the
  sandbox's work folder. That is the window's one workspace folder, so no folder picker shows.
- **The terminals** Resume, Continue, Send and New Claude Code Session open run `claudeSessions.claudeCommand` (or
  `copilotCommand` for a Copilot CLI session), which the sandbox sets to a stub (`terminal-stub.mjs`, run by a copy of
  Node's own executable, since a `.cmd` file cannot take a multi-line argument; `withCmdShim` puts one in front of it). It appends a `terminal-resume` line to
  the events file with `argv` (each argument, so a multi-line handoff arrives whole), `args` (the same joined by
  spaces) and `cwd` (the folder it started in), and does nothing else. Given `--mcp-config <file>` (the agent vault
  server, SA-430), it also reads that file and records it as `mcpConfig` (`file`, `servers`, `agentVault`), as the
  stand-in `claude` records an inline one in its `start` note. Neither starts a server. The sandbox path must contain no space. A
  scenario run inside `withTerminalStayingUp(ctx, fn)` makes a run with `--resume` stay up instead, as Claude Code at its
  prompt would, for Continue in terminal (SA-218): it writes a `<pid>.json` registry entry (status `idle`) in the
  sandbox's `CLAUDE_CONFIG_DIR/sessions` and records `terminal-up` (with `pid` and `entry`, the file's path; a scenario
  rewrites that file's status to make it busy), then records each line typed into it as `terminal-input`. `/exit`
  records `terminal-exit`, removes the entry and exits 0. Outside that function it exits at once, as before.
- **The Claude Code extension** is `test/e2e/claude-code-stub/`, loaded as a second `--extensionDevelopmentPath` with
  the id `anthropic.claude-code`, so SessionsAI offers Open in Claude Code Chat (sidebar menu and the transcript's
  "Open in chat" button). Its `claude-vscode.editor.open` command only appends a `claude-code-open` line (with the
  session id) to the events file; it opens nothing. It is also how a scenario knows VS Code has read a setting it
  wrote to settings.json: once started, and on every change, it appends a `settings` line whose `values` are the
  `claudeSessions.*` user settings as VS Code sees them (by name under the section, a sub-section's by its dotted name such as `agentVault.folder`, unset ones left out). The chat
  area's `setSetting` waits for the line with the new value, never for a fixed time, and so does the resume area's, which
  also sets `terminal.integrated.env.<os>`: the stub reports that one as a `terminal-env` line. A change to
  `workbench.editorAssociations` gets an `editor-associations` line (`values`, the user setting), which
  `withEditorAssociations(ctx, associations, fn)` in `harness.mjs` waits for the same way: it sets the associations,
  runs `fn`, and removes them again. Each pickup took 0.3 to 0.9 s in a transcript run beside a sidebar run; the wait
  allows 30 s, prints a `note:` line for a pickup over 2 s, and on a timeout says what the stub last reported and what
  settings.json holds. When `fn` fails, its error is the one reported, with a failed removal added to it (SA-401: a
  removal timing out once hid whether the scenario itself had passed). With `MARKDOWN_PREVIEW` (`*.md` to the
  markdown preview), it is how a scenario checks that a diff opens as a text diff (`textDiffShows`, `textDiffOriginal`) and not in the preview
  (`markdownPreviewOpen`). Without a title those two read the first diff editor in the window; a scenario that opens
  more than one diff passes the title of the one it just opened, so a diff left open in another group is never read
  instead (see `transcript-open-edit-diff` below).
- **Reveal Log** (Reveal Log in File Explorer, from a card's menu or the transcript's ⌄) never opens the system's file
  manager in a test: when the environment variable `SESSIONSAI_E2E_REVEAL` names a file, the extension appends a
  `reveal-log` line (with `file`) there instead (`revealInOS` in `src/extension.ts`). The harness points it at the
  events file.
- **A URL from the agent vault's item panel** never opens the browser in a test: when `SESSIONSAI_E2E_OPEN_EXTERNAL`
  names a file, the panel appends a `vault-open-external` line (with `url`) there instead of calling
  `env.openExternal` (`src/vaultItemPanel.ts`). The harness points it at the events file. Every link decision, allowed
  or refused, is also written to the events file as a `vault-open` line (`kind`, `target`, `ok`). A file link runs for
  real (`vscode.open`, an editor tab), and a folder link goes through Reveal Log's `revealInOS`.
- **Managed settings** are never the system's (`C:\Program Files\ClaudeCode` and the like): the harness sets
  `SESSIONSAI_E2E_MANAGED_SETTINGS` to the sandbox's `managed-settings` folder (`s.managed`), and the extension reads
  `managed-settings.json` and `managed-settings.d/` there instead (`settingsFiles` in `src/claudeSettings.ts`). The
  folder does not exist until a scenario writes one, so every other scenario runs with no managed settings. A scenario
  that writes one removes it afterwards, as `claude-managed-effort-pick-overrides` does. The stand-in `claude`'s defaults probe
  reads it too, to report it as Claude Code's `policySettings` (SA-192); its chat processes do not.
- **The GitHub CLI** is `test/e2e/stand-in-gh.mjs`, run on VS Code's own Node when `SESSIONSAI_E2E_GH` names it
  (`gh` in `src/workerWorktreesWiring.ts`), so a test never runs the real `gh`. The extension asks it whether a worker
  worktree's branch has an open PR (SA-459). It answers `pr list --head <branch>` with one open PR when the branch is
  in the JSON list in `s.ghOpen` (`SESSIONSAI_E2E_GH_OPEN`), which a scenario writes and removes afterwards, as
  `vault-worker-worktree-kept-open-pr` does, and with none otherwise. Each call is a `gh` line (`args`, `cwd`, `open`).
- **`SESSIONSAI_E2E_CLAUDE`, `SESSIONSAI_E2E_COPILOT`, `SESSIONSAI_E2E_GH`, `SESSIONSAI_E2E_REVEAL`,
  `SESSIONSAI_E2E_OPEN_EXTERNAL` and `SESSIONSAI_E2E_MANAGED_SETTINGS` count in development mode only.** The extension honours them only when VS Code
  loads it with `--extensionDevelopmentPath` (or as a test extension), as the harness does, and ignores them in an
  installed extension (`e2eEnv` in `src/e2eEnv.ts`). A script that loads it any other way gets the real `claude` and
  `copilot`, the system's file manager for Reveal Log, and the system's managed settings.
- **The clipboard** is the real one. `copied(ctx, copy)` in `harness.mjs` empties it, runs the step that copies, and
  reads it back in VS Code's main process (`ctx.app`, Playwright's Electron app). It is shared with every other e2e
  run on the machine, so a run in another worktree can write it between a scenario's write and its paste. Paste as
  Plain Text (`pastePlainTextFromMenu` in `scenarios/chat.mjs`) writes the clipboard again right before it clicks,
  and tries a paste that went wrong again, up to three times. Ctrl+V (`ctrlV`) does the same: it writes the
  clipboard it is given right before the key, and tries again, with the box put back, when the paste lacks the text
  or the picture that was written.
- `claudeSessions.closeTranscriptOnResume` is off, so the transcript tab stays open after its Resume or Open in chat
  button, and a scenario can check what is left in it.
- `claudeSessions.chatEditorContext` is off, so a file or diff editor an earlier scenario opened never adds an
  `<ide_selection>` or `<ide_opened_file>` block to a later scenario's message. `chat-editor-context` turns it on for
  itself and off again.
- `window.dialogStyle`, `window.titleBarStyle` and `window.menuStyle` are `custom`, so the modals and the sidebar's
  context menu are drawn in the page, where Playwright can see and click them.

## Is this window the test copy?

An e2e run from a checkout without portable mode (above) can leave the taskbar's VS Code list and `vscode:` links
opening the downloaded VS Code on your real profile. It looks like your own VS Code: same settings, same extensions.
Two versions on one profile can go wrong in ways that look like a fault in an extension. On Windows, to tell:

- **Help > About** shows the version. It is the test copy if that is not the version you installed. The two can be the
  same version, so a match proves nothing.
- **Task Manager > Details**, right-click a `Code.exe`, **Open file location**. The test copy is in
  `sessionsai-e2e\vscode`. The installed one is usually in `Programs\Microsoft VS Code`.

If it is the test copy, and no e2e run is going on:

1. Save your work and close that window.
2. Open VS Code from the Start menu, whose shortcut names the installed copy. If it was already running, close all its
   windows first, since it writes the list and the handler when it starts.
3. Both now open the installed copy. The next e2e run prints no `note:` about them.

## Before the first scenario

`launch` (in `harness.mjs`) waits for the workbench and then for the extension host to start, before the runner
starts the first scenario. The Claude Code stub activates on `onStartupFinished` and writes a `settings` line first
thing, so that line shows the extension host is up. The wait allows 120 s and prints a `note:` line when the start
took over 10 s. Its own error, if it runs out, names a slow extension host start.

A start that fails, whichever wait ran out, closes the window it opened before the run ends (`readyPage`): VS Code is
asked to close, and after 20 s its process and those under it are ended. No other window is touched (SA-799).

Without it, the first scenario's own waits also covered the extension host's start, since SessionsAI activates only
when its view opens. Two VS Codes starting at once, two runs from two worktrees say, can push that start past 10 s:
VS Code then shows "Extension host did not start in 10 seconds", and a run's first scenario failed on the sidebar's
loading skeleton after its 20 s wait for a card, while every later scenario passed (SA-400).

The same goes for SessionsAI's listener for setting changes: it exists only once a view or command has activated the
extension. A scenario that checks what a setting change does before it opens anything therefore opens the sidebar
first. Otherwise it passes in an area run, where an earlier scenario activated SessionsAI, and fails alone with
`--only` (`vault-server-not-a-vault`, SA-448).

## Between scenarios

All scenarios share one VS Code window, so before each one the runner calls `resetWorkbench` (in `harness.mjs`): it
presses Escape to close any picker or menu left open, then closes every editor and editor group, unlocks the group
that is left and closes the panel with its terminals, and waits until the editor area is one empty, unlocked group and
no panel shows. One key does it all: Ctrl+Alt+Shift+F12, bound in the sandbox's `keybindings.json` to `runCommands` with
`workbench.action.closeAllGroups`, `workbench.action.unlockEditorGroup`, `workbench.action.terminal.killAll` and
`workbench.action.closePanel`. The sandbox sets `terminal.integrated.confirmOnKill` to `never` so closing the
terminals asks nothing, and lists `runCommands` in `terminal.integrated.commandsToSkipShell` so the key works while a
terminal has focus.

The unlock is there because Resume, Continue and Send open their terminal as an editor in a group of its own, and VS
Code locks that group (`workbench.editor.autoLockGroups`, which covers terminal editors by default). Close All Editor
Groups keeps that locked group, so before the unlock, every editor a scenario opened after any Resume went into a new
group to the right of an empty locked one, and each scenario started in a different layout from the one it got when run
alone (SA-272). The sandbox leaves `autoLockGroups` at its default, so within a scenario an editor opened after a Resume
still goes beside the terminal, as it does for users.

The panel is there because `terminal-round-trip` moves its terminal into it. When that scenario failed, the terminal
stayed there, over the lower part of the editor area, and the scenarios after it failed too (SA-854).

The secondary side bar is not part of the reset: it starts open and empty, and a scenario that closes it opens it again.
`other-tools-vscode-chat-other-folder` turns VS Code's own chat on and off, and the bar closed with the chat. Every later
scenario in a full run then had a wider editor area than when run alone: Session details started docked, Done was on
screen without scrolling, and a window narrowed to fit a panel was too narrow for the View menu. Four scenarios failed in
full runs only (SA-854). `withVsCodeChat` in `scenarios/other-tools.mjs` now puts the bar back.

Three more races came from keys and clicks faster than a person's, each measured in that item:

- **Ctrl+A in a page's text box.** The page selects all at once, and VS Code has it select all again a moment later. Text
  typed in between ends up selected (44 of 60 tries). Empty a box with `fill('')`, or Backspace for one character.
- **A click right after the side bar is shown with Ctrl+B.** The side bar takes the keyboard a moment later, away from what
  was clicked (7 of 20, none after 700 ms).
- **A right-click right after a menu or question closes.** VS Code then gives the keyboard back to the page, which closes
  the new menu (3 of 150). `pickInMenu` in `harness.mjs` opens it again when nothing in it was clicked.

Before the key, the reset blurs whatever has focus, so the key is pressed in the workbench rather than in a webview. A
key pressed in a transcript closes the transcript's own webview while the key is still down. That left the window
with focus nowhere (`document.hasFocus()` false), and once a scenario hung in the reset until its 90 s ran out. After
the editors close, a window that still has no focus (closing a terminal can do it) gets a click on the empty editor
area. The reset has its own 20 s limit, and a reset that runs over fails its scenario with "the reset before the
scenario took over 20s".

Two things could stop the key from closing everything, and the reset handles both. An editor with unsaved text asks whether to save it, and the reset answers Don't Save. No editor the
extension opens is untitled any more, but some chat scenarios open an untitled file themselves or type into a
proposed edit's right side. And once,
in a full run, the key stopped reaching the workbench at all after `transcript-compare-markdown` left a markdown
preview open, and every later scenario's reset timed out. So when the editor area is not one empty, unlocked group 4 s after the key,
the reset puts focus on an editor tab and presses it again. If that fails too, the error names what had focus, the tabs
still open, how many groups are left and how many are locked, and any dialog showing.

The reason: Resume, Continue and Send open their terminal beside the active editor, so each one adds an editor group.
Over a full run, the dozens of them squeezed the side bar to its narrowest. There a card's hover buttons are wider than the
view, so Playwright scrolled the card under the sticky group header to click one, and `continue-card-button` failed in
every full run while passing in its own area. A scenario therefore starts with no tabs open. One that needs a tab opens it
itself. A transcript closed by the reset while its chat is still replying lets the reply finish, as closing the tab does.
The reset leaves the sidebar's own state (grouping, chips, search box) alone. Scenarios that change that state still put
it back themselves.

Nor does it collapse a view. The first scenario to set a vault folder while the extension is active opens the
Agent Vault view, and it stays open for the scenarios after it. In a window 480 px high that leaves the list of sessions
43 px, less than one card, and the cards sat under the project's sticky header there until SA-595 (SA-579). So a scenario
that makes the window short calls `collapseVaultView` (in `chat.mjs`) first.

The reset also scrolls the workbench's box around each webview back to the top (`unscrollWebviews`). VS Code lays each
webview's iframe in a `.webview-overlay-content` box over its view, and that box can scroll by a few pixels (4 in the
sidebar). `scrollIntoView` in a webview scrolls every scrollable ancestor up through the frames, so it scrolls the box
too, and the iframe then sits a few pixels above where VS Code put it. From then on, a click into that webview now and
then reaches the workbench's iframe element instead of the page in it, and is lost: the sidebar's clear button did
nothing, a right-click on a card opened no menu. `resume`'s card buttons did this once in each run (they centred the
card with `scrollIntoView`), and every later sidebar scenario ran with the box scrolled, which is why
`sidebar-search-help` failed in multi-area runs and passed alone (SA-64). So a scenario that needs to scroll in a
webview sets the scroller's `scrollTop` itself, as `cardButton` in `resume.mjs` does, rather than calling
`scrollIntoView`. A plain Playwright click on a card out of view does it too, since Playwright scrolls the card into view
the same way: `transcript-prompt-cost`'s card, left above the list by the scenario before, scrolled the sidebar's box by
0.67 px and its click was now and then lost (SA-70). So `openTranscript` and `cardButton` first centre the card by
scrolling the list itself (`centreCard` in `harness.mjs`), and `openTranscript`'s timeout names any box left scrolled.
A click can also be lost with nothing scrolled. The sidebar draws its whole list again on every state message (a reload
of the logs 1.5 s after the last write to any, or 5 s after the first while writes go on, a live or keep-warm change),
and one that lands between a click's mousedown and mouseup swaps the card under the pointer for a new element: the
browser fires no `click`, Playwright's click resolves all the same, and nothing opens (SA-262). So `openTranscript`
records in the sidebar's page what the click's mouse events reached and when the list was drawn again, and clicks again
(up to twice, with a `note:` line in the output) when no `click` reached the card. A click that did reach it is never
repeated; if no transcript opens after it, the timeout gives those events and the workbench's tabs, editor groups and
focus.
`centreCard` finds the card and scrolls in one `evaluate`. A `$eval` finds the element and runs the function on it in
two round trips, and the sidebar re-renders its whole list on every state message, so a re-render in between handed
the function a card no longer in the page, with no `.list` around it (SA-108).
A card's quick-action buttons need more than that. They fade in over 0.12 s once the card is hovered, so a click right
after the hover finds the button "not stable", and Playwright retries each time with a forced `scrollIntoView` (block
end, center, start, in turn). That moves the list from under the mouse and puts the card under the sticky group header,
and in one multi-area run no retry landed for 25 s (SA-106). So every click on one goes through
`clickCardAction(side, card, action)` in `harness.mjs`, which centres the card and then hovers and clicks with
`scroll: 'none'`: the retries wait out the fade without moving anything.
The pages do the same: the sidebar's arrow keys, the transcript's find (F3) and its jump to a prompt
scroll only the page's own scrollers (SA-69). The jump is a click on an in-page link (`href="#msg-0"`), which VS Code's
own script around the page also handles with a `scrollIntoView` of its own, so the page stops that click from going
further. `sidebar-arrow-keys-scroll-the-list`, `transcript-search-highlights` and `transcript-details-panel` check
with `scrolledWebviews` that every box is still at 0 afterwards.
Focus scrolls the same way. Playwright's `focus()`, and a real Tab, bring the element into view through the frames, so
focusing one that reaches past the view's end scrolls VS Code's box. In `sidebar-short-window-cards` it did so only in a
full run: with sessions of more than one tool the source chips take a second row, the list is 19 px high instead of 43,
and the project's 40 px header no longer fits above the view's end (SA-625). A scenario that puts the keyboard on such an
element calls the element's own `focus({ preventScroll: true })`.

Page Up, Page Down, Home, End and the jump button scroll the conversation smoothly, for up to 1.5 s over a long one, and
"within 80 px of the end" is true about 0.2 s before it stops. A scenario that compares positions after one of them sets
the place itself with `scrollPage` first, which also ends the smooth scroll (SA-650). Windows turns animations off in a
connected Remote Desktop session, and these scrolls are then instant, so a scenario can pass there and fail elsewhere.
Starting VS Code with `--enable-smooth-scrolling` (`launch`'s `args`) brings them back.

The transcript's conversation scrolls in `<body>`, not the window (SA-291), so `window.scrollY` stays 0 there. A
transcript scenario reads and sets the scroll with `scrolledBy`, `scrollPage` and `fromBottom` in
`scenarios/transcript.mjs`, which work in the window's pixels whatever the tab's zoom.

A transcript scenario that only needs the page at some width (`transcript-details-scrollbars`,
`transcript-details-resize`) sets `claudeSessions.transcriptZoom` with `zoomSettingTo` in `scenarios/transcript.mjs`. It
edits settings.json, waits for the Claude Code stub's `settings` line with the new level, writes the file once more
(with a `note:` line) if VS Code reports none within 5 s, and then waits for the tab's zoom. A timeout there lists
what came after the edit: the `settings` lines and the extension's `zoom-setting` lines (`value`, `zoom`, and
`outcome`: `applied`, `unchanged` when the level matches the setting's last known one, `own-write` while its own write
is under way). These have no `session`, so they are in the timeout's message, not the scenario's `.events.json`. The
zoom scenarios, which check how the tab follows the setting, still edit it with `editZoomSetting` and no second write.

A setting the extension changes is written into settings.json by VS Code from its own copy of the file, so a hand edit
that lands just before that write is lost. `transcript-details-resize` timed out once in a full run waiting for 70%
(SA-379): it set the zoom by hand right after a drag, whose `transcriptDetailsWidth` write VS Code had not made yet. In
an experiment, every zoom edited within a few milliseconds of a drag's mouse-up was overwritten by the old level, and
none 15 ms or more after it was. So a scenario that drags the panel waits for the width to reach settings.json before
it edits the file by hand, and the same goes for any setting the extension writes.

One side effect to know when writing a scenario: with no preview tab left to reuse, the first transcript a scenario
opens from the sidebar is a new tab. The workbench focuses a new webview tab before its page has loaded, and that focus
is lost, so the extension focuses the tab again once its first page has loaded (the page's `pageLoaded` message in
`src/transcriptPanel.ts`). It does so provided the page loaded within 1.5 s of being set (`FOCUS_ON_LOAD_MS`; the time
spent reading the log before that does not count) and nothing else took the keyboard since the tab opened: no click or
key in the sidebar, no other terminal made active, and the window kept its focus. Nor does it when the reader clicked
or pressed a key in the page before it loaded (`touched` in the message, SA-473). The page sends `pageLoaded` on its
`load` event, since only then does VS Code's webview host make it the frame that takes focus. Sent sooner, a focus
request could find no such frame and go to the host instead, the likely reason the keyboard now and then stayed in the
sidebar search box in `transcript-search-highlights` (SA-70). A key pressed on the page itself (`frame.press('body', 'F3')`) only reaches the page once
that has happened, since `body` cannot take focus, so a scenario that presses keys in a new transcript first waits until
the page's `document.hasFocus()` is true, as `transcript-search-highlights` does before F3. It does not click into the
page: that would hide a tab that never took the keyboard.

The workbench's own focus on the new tab is lost only some of the time: with the extension's re-focus taken out,
`transcript-search-highlights` still passed now and then (SA-276). So before its click the scenario calls
`loseNextWebviewFocus(ctx)` from `harness.mjs`, which takes the workbench's focus straight back out of the next webview
to get it, once, every time. The workbench focuses the new tab's iframe some 600 ms before its page loads, so only the
extension's re-focus can give the tab the keyboard after that. The helper polls the workbench's
`document.activeElement` rather than listening for `focusin`, since focus moving from one webview's iframe to another's
fires no focus event in the workbench's page. The scenario then checks that the focus was taken before the page loaded
and that the extension's `focus-on-load` line says `refocused: true`. With the re-focus removed it failed 3 runs of 3,
with the workbench's `BODY` holding the focus.

That wait is `waitForKeyboard(ctx, frame, what, since)` in `harness.mjs`. A webview's page has the keyboard only while VS
Code's window has the OS focus. When another window takes it (another e2e run's VS Code, started while this one runs, or
any other program), every page in the window reads `document.hasFocus()` false, however the extension focused the tab.
`transcript-search-highlights` timed out that way twice while other workers' e2e runs were going (SA-274), and a second
window opened and focused in the test's VS Code before the click gives the same failure and the same screenshot. In
that reproduction the window could not see the loss for itself: the workbench page's `document.hasFocus()` stayed true,
and so did `vscode.window.state.focused`, so the extension counted the window as focused and focused the tab as it
should. Only Electron's main process knew (`BrowserWindow.isFocused()`). So when the wait runs out and the window has lost the OS focus, `waitForKeyboard` gives it
back (`focus()`, then on top for a moment if Windows only flashes the taskbar button) and waits once more, with a
`note: another window had the OS focus` line. That hides nothing the extension does wrong: a window that gets the focus
back gives the keyboard to whatever had it inside the window, so a tab the extension never focused still fails. A
timeout names the window's focus, the element that has the focus in the workbench, and the extension's own check when
the page loaded: the extension appends a `focus-on-load` line to the events file (`session`, `first`, `active`,
`windowFocused`, `focusMovesSinceOpen`, `sinceSetMs`, `touched`, `refocused`), in development mode only (`e2eRecord` in
`src/e2eEnv.ts`).

Two other causes were checked and did not fit. A slow page: with sixteen busy processes running (in one run at
above-normal priority), or beside other e2e runs, the page loaded 170 to 765 ms after it was set, well inside
`FOCUS_ON_LOAD_MS`, and the tab was focused each time. And the re-focus skipped because the window lost focus: in the
reproduction VS Code never reported the loss, so `focusMoves` did not change and the extension did focus the tab.

The re-focus can also close a picker. The page's buttons can be clicked before its `load` event, and a focus moving into
the webview closes an open quick pick, leaving its rows in the page, hidden. With another e2e window and busy CPU
threads running, the re-focus came only 70 to 130 ms before `transcript-copy-and-reveal-from-chevron` clicked the ⌄.
Focusing the webview with the ⌄ menu open closed it, and a click on a row then failed as that scenario once did, with
`locator.click: Timeout` (SA-471). So that scenario opens its tab with `openTranscriptSettled(ctx)` in
`scenarios/transcript.mjs`, which waits for the tab's `focus-on-load` line and, when it says `refocused: true`, for the
page to have the keyboard. A scenario that opens a picker as soon as its new tab is open should do the same.

Since SA-473 a click or key in the page before its `load` skips the re-focus, so a picker opened that early stays open.
VS Code shows a page whose `load` has not come 200 ms after writing it, which is how its buttons can be clicked by then.
`transcript-picker-before-load-stays` makes that happen every time with `holdNextPageLoad(ctx)` from `harness.mjs`,
which keeps the `load` listeners of the next page from running until the scenario releases them. With the `touched`
check taken out, the scenario fails. A click that lands after `load` but before the re-focus arrives is not covered, so
`openTranscriptSettled` is still needed.

A Chat here message is traced the same way, from the extension's side, so a first message that never starts the
stand-in shows where it stopped (SA-293: once, `subagent-message-stopped` timed out waiting for `subagent-running` with
the box emptied and no `start` from the stand-in). Each line carries the `session`:

- `chat-send` when the page's message arrives (`chars`, and whether the tab had a chat and it was up);
- `chat-send-closed` once the wait for an ended chat of the session to exit is over (`waited`, `ms`);
- `may-start-chat`, the checks before a chat process starts, one line per step as it starts (`phase`: `start`,
  `live-refresh`, `live-refreshed` with the `elsewhere` pids, `terminal-toast`, `live-dialog`, `recent-write-dialog`)
  and an `end` line with `ok` and `why` (`draft`, `terminal-out`, `terminal`, `live-elsewhere`, `recent-write`,
  `clear`), each with `ms` since the start;
- `chat-spawned` (`pid`) when the extension starts the stand-in, `chat-spawn-error` if that fails, and `chat-exited`
  (`code`, `signal`) when it ends. A start with no `--resume` (a new session's chat, the defaults probe) has a null
  `session`, so a scenario's `.events.json` leaves it out;
- `chat-killed` (`pid`, `ok`: what the kill returned, `exitCode`) when the extension kills a process that did not exit
  within 3 s of its stdin closing. A `chat-exited` that comes more than a second after it, with a `chat-send` in
  between, is the chat giving up on the exit and writing the next message to the old process (SA-380);
- `chat-send-done` when the extension has answered the page (`ok`; `answered` when the box was emptied earlier, for a
  message that waited for an ended chat).

So a failure whose last line is a `may-start-chat` step stopped in that step; one with `chat-send-done` and
`chat-spawned` but no `start` had the stand-in started and never running; one with no `chat-send` never reached the
extension. These lines and `focus-on-load` say what the extension checked, not that anything started, so a scenario
that asserts nothing ran for a session leaves them out with `isExtensionTrace(e)` from `harness.mjs`.

`sendChecked(ctx, text)` in `harness.mjs` sends a message as `send` does and then waits up to 10 s for that
`chat-send` line. Once, as the first scenario of a run, `permission-allow`'s first message never reached the stand-in:
the screenshot showed the chat bar up, an empty box and no bubble for the message, which is how a page drawn anew
looks, and the stand-in recorded nothing (SA-250). Twenty-four later runs with it first, some beside a busy CPU or a
second e2e run, did not fail again: the page was always loaded and in front before the message went, and the first
chat started 0.1 to 0.7 s after it was spawned. So when no `chat-send` comes, the extension never had the message and
sending it again cannot send it twice: `sendChecked` sends it once more from the page now in front, with a `note:` line
saying whether the first page was replaced (its frame detached), what its box held and what the workbench showed. A
second miss fails the scenario with the same details. `permission-allow` uses it.

A page drawn anew does lose a message, as it turned out (SA-466). The page is set again, not patched, when its shape
changes, and the log's first tool call changes it, so the log read after a session's first tool call draws the page
anew. A message typed into the old page as that happens never reaches the extension: with the second message of
`subagent-message-stopped` held back by 1.7 s, the first page was replaced and no `chat-send` came. Held back by 1.6 s,
the frame went between the typing and the Enter, and Playwright failed the key with "Frame was detached".
`sendChecked` counts that error as a send that may not have gone, and the `chat-send` check decides. So a message sent
shortly after a turn whose call is the log's first, as in `subagent-message-stopped` and
`background-agent-handback-turn-runs`, goes through `sendChecked`.

Opening a new tab also takes longer than switching the preview tab, so what a click or double-click sets off lands
later. A double-click is two clicks and then the double-click: the first click opens the preview tab, and the
double-click then turns it into a tab of its own and brings it forward, which closes a menu or palette opened in the
meantime. A scenario that double-clicks a card waits until the page has no Keep open button before it goes on, as
`overview-opens` does before View > Command Palette.

A scenario opens the Command Palette with `openCommandPalette(page)` from `harness.mjs`, which uses View > Command
Palette, never its own copy. F1 can be lost to a webview that has the keyboard. An item in a VS Code menu ignores
`click`: it runs on `mouseup`, and it only starts listening for that 100 ms after it is drawn. A click that lands
sooner leaves the menu open with the item highlighted and nothing run (SA-104). So every click on a menu item, in a
right-click menu (`sidebarMenu`, the `sidebar` area's `cardMenuPick`, `other-tools`' `cardMenu`) or the View menu, goes
through `clickMenuItem(item)` in `harness.mjs`. It waits 200 ms after the item shows, and clicks again only while the
item is still showing, since a menu closes as its action runs. It never opens a right-click menu again: if a click did
land, a second pick would run Resume, Keep warm or Copy twice (SA-105). `openCommandPalette` alone opens the View menu
again when it closed with no palette, since a second palette does no harm, and it waits for an input starting with
`>`, so a picker left showing is never taken for the palette.

The Sessions view's … menu is the one in the Sessions view's own header, not the "…" in the side bar's title. The
side bar holds two views, Sessions and Agent Vault, so VS Code gives each its own header and makes the title's "…"
the container's menu, which only lists the two views. The header's actions show only while the pointer is over the
view, so the `chat` area's `viewMenuButton` hovers the Sessions header before it clicks its "…" (SA-455).

The permission mode, model and effort pickers are chips in the message box (`#chat-pickers`, inside `.composer-box`)
that open a list (`#chat-mode`, `#chat-model`, `#chat-effort`, each listing in `#chat-pick-menu`), not selects.
`#chat-bar` is the status row above the box (the state, Stop, Remote Control, End chat); `chatHere` still waits for it
to show. A scenario drives and reads them through
`harness.mjs` only: `pickChatOption(frame, which, value)` clicks the chip and then the entry, `chatPicker(frame,
which)` reads the value, the chip's short name, its tooltip and its accessible name, `chatPickerText` the tooltip's
first line (the entry with its "(Claude Code default)" or "(last used)" note), and `chatPickerEntries(frame, which)`
opens the list, reads every entry, and closes it with Escape. `which` is `mode`, `model` or `effort`.

## The stand-in claude

It speaks the stream-json protocol of `claude -p --resume <id> --input-format stream-json --output-format stream-json`
([claude-stream-json.md](claude-stream-json.md)) with real record shapes and synthetic text, and it appends to the
session's log the records Claude Code would, with the same `uuid`s as its stdout events, so the transcript view
reads the turn from the log as it does for the real CLI. It is deterministic and free. Ordinary messages that wait
together run as one turn, their texts joined by a line break, as Claude Code runs them (section 1 there).

Each user message plays a script, picked by a word in it:

| Message contains | What happens |
|---|---|
| `plan card` | Claude asks to leave plan mode with ExitPlanMode (a two-step plan; with `wide code` in the message too, it ends with a code block too wide for the card), as a `can_use_tool` request with `requires_user_interaction`, in the shape section 6a of `claude-stream-json.md` describes (`plan-asked`). It waits for the answer (`plan-answered`, with `behavior`, `message` and `updatedPermissions`). Allowed, the process goes on in the mode of a `setMode` grant with `destination: "session"`, else `default`, says so in a `system`/`status` event before the tool result, as Claude Code does (`mode-now`, with `permissionMode`), and the next `init` reports it; on a session whose log says `no auto mode`, a grant to `auto` leaves it in `default` (`mode-refused`). Denied, it stays in plan mode. Then a two-line reply. Checked first. |
| `question` | Claude asks two questions with AskUserQuestion (a colour, one of Red and Blue; fruits, any of Apple, Banana and Cherry), as a `can_use_tool` request with `requires_user_interaction`, in the shape section 14 of `claude-stream-json.md` describes (`question-asked`). It waits for the answer (`question-answered`, with `behavior`, `answers` and `message`): allowed with `updatedInput.answers`, the tool result lists them as Claude Code's does and the reply repeats each question with its answer; denied, the result is the error with the extension's message and the reply is "…carrying on without them." Checked before `permission`. |
| `three questions` | As `question`, with a third question in the same card (where the bowl goes, Kitchen or Hall). A question marked skipped in `updatedInput.annotations` (noted on `question-answered`) has no pair in the tool result, which ends with Claude Code's skip sentence. With `behind a permission` in the message as well, a Bash call in the same message asks for permission first (`permission-asked`, `permission-answered`), so the card waits behind that one; the call's result comes only once the questions are answered. Checked before `question`. |
| `two questions` | One turn that asks twice (SA-227): "Before I start, the colour." and an AskUserQuestion with the colour question, in one message; once that is answered, "Thanks. Now the place." with a second AskUserQuestion (Kitchen or Hall) close behind it, 450 ms apart; then "Done: <the answers>." Each question waits and is answered as in a `question` turn, and `question-asked` and `question-answered` carry its `round` (1 or 2). Checked before `question`. |
| `permission` | A Bash call, then a `can_use_tool` control request. It waits for the answer: Allow logs a tool result and "The command ran…"; Deny logs the error result with the extension's deny message and "…carrying on without it." With `slowly` in the message as well, 12 more lines follow the answer, one every 450 ms, so a scenario can act while that reply runs. With `session` as well, the request offers Claude Code's suggestions (a `Bash(echo *)` rule and Accept edits), as Allow for this session needs. What Allow for this session grants holds for the rest of the process: a later `permission` turn runs without asking (`permission-skipped`), and the next `init` reports the new mode. A grant whose `destination` is not `session` is recorded as `settings-write`, which a scenario asserts never happens. With `remote answers` as well and Remote Control on, the remote side answers first: after 0.7 s the request is withdrawn with a `control_cancel_request` (`permission-cancelled`) and the tool runs. An answer sent to it afterwards is recorded as `answer-after-cancel`, which a scenario asserts never happens. |
| `edit file` | An Edit of `e2e-edit-<end of the session id>.txt` in the session's folder, which it first writes with three lines (`alpha`, `helo world`, `omega`): a `can_use_tool` request asking to change `helo world` to `hello world` (`edit-asked`, with `requestId` and `file`). It waits for the answer (`edit-answered`, with `behavior`, `message` and `updatedInput`). Allowed, it applies the answer's `updatedInput` to the file and, when that differs from what it asked, logs Claude Code's "The user modified your proposed changes before accepting them." result (section 6b of `claude-stream-json.md`); denied, the error result with the extension's deny message. Then a one-line reply. With `markdown` in the message as well, the file is `e2e-edit-<end of the session id>.md`. Checked before `permission`. |
| `limits` | The slow reply below, then a `rate_limit_event` just before its `result` (`rate-limit-event`), in the shape section 11 of `claude-stream-json.md` describes: 42% of the 5-hour window in the first such turn, 86% in later ones, and 12% of the weekly window, resetting 3 hours and 4 days later. |
| `todo` (a word) | Three `TodoWrite` calls 1.5 s apart, in the shape section 17 of `claude-stream-json.md` describes, each logged with its result (`todo-write`, with `step`): Read the notes, Write the summary and Check the summary, the first in progress; then the first done and the second in progress; then all done. Then a one-line reply. With `until released` in the message as well, it holds after each call, in place of the 1.5 s, until the scenario releases it, so three releases see it through (see [The held reply](#the-held-reply)). |
| `hook` (a word) | A Bash call that a `PreToolUse` hook blocks with exit code 2: with `--include-hook-events`, a `hook_started` and a `hook_response` (stderr "Shell commands are blocked in this folder by the stand-in hook"), then the error tool result with `tool_result_meta` source `hook`, in the shape section 17 describes (`hook-blocked`, with `events`: whether the hook events were sent). With `slowly` in the message as well, the hook takes 4 s between `hook_started` and `hook_response` (`hook-running` when it starts), as a real hook script takes time, so the extension reads the log, which already has the call, while the hook runs. Then a two-line reply. |
| `long tool` | A Bash call that runs for 5 s (`tool-running` when it starts), or with `until released` until the scenario releases it (see [The held reply](#the-held-reply)). A user line written while it runs joins the turn, as section 1 of `claude-stream-json.md` describes for Claude Code 2.1.332: a `queue-operation` `enqueue` goes to the log when it is written (`enqueued-mid-turn`, with `text`), and no turn starts for it. After the tool result come a `queued_command` attachment (`source_uuid`, `delivery_id`, `rowSource: "local"`, no `origin`), the line's `isReplay` echo with that `source_uuid`, and a `queue-operation` `remove` (`joined-turn`, with `text`). Then one reply, "The long tool call finished." and a "You also said: …" line per joined message, and one `result`. Interrupted while the tool runs, the lines it took in run as the next turns anyway. With `changing a file` in the message as well (SA-418), a Write changes `e2e-mid-turn-<id end>.txt` in the session's folder before the Bash call, and another changes it again once a line has joined (`mid-turn-file`, with `file` and `content`, at each), both under the prompt's file checkpoint. A line written during a text reply is a turn of its own after the `result`, as in every other script. |
| `foreground subagent` | An Agent call with no `run_in_background` (description "Count the stand-in notes"), so the main log has no result for it while the subagent works. The subagent writes its own log, `<session id>/subagents/agent-<agent id>.jsonl` beside the session's, with its meta file (`toolUseId`), in the sidechain record shapes Claude Code writes there: its prompt, a Read of `stand-in-notes.txt`, then a Bash `wc -l stand-in-notes.txt`, 2.5 s apart (`subagent-running`, with `agentId` and `tool`, at each), then its reply "The stand-in notes have three lines." with `end_turn`. Only then does the main log get the call's result, in a finished foreground run's shape (`subagent-done`, with `agentId`), and a one-line reply ends the turn. With `hands back` in the message as well (SA-233), the subagent reports through SubagentHandback, as section 1a of `claude-stream-json.md` describes for Claude Code 2.1.336: the call's result only points at the report, a line written while the subagent runs joins the turn after that result (as in `long tool`), and the report follows as an `agent-message` Claude Code put in itself, a `queued_command` attachment with an `origin` of kind `peer` and a replay with `isSynthetic` (`handback`, with `agentId`). The turn then goes on with a Bash call that runs 4 s (`after-handback-tool`) before a two-line reply and the one `result`. |
| `background agent` | An Agent call with `run_in_background: true` (SA-233), whose result says it was launched, and a one-line reply that ends the turn. 2.5 s later the agent reports back: the stand-in starts a turn of its own for it, ahead of any line written meanwhile (`handback-turn-start`), with its `init`, the report as in `hands back` but starting "Another Claude session sent a message:" (`handback`), a four-line reply and its own `result` (`turn-end`). With `until released` in the message as well, that turn's reply holds after its first line until the scenario releases it (see [The held reply](#the-held-reply)). |
| `background agent that asks`, `background fork that asks` | As `background agent`, but its agent asks at once, while the turn runs (SA-892): for permission to run a command, or, for the fork, one question (the colour), as a `can_use_tool` request with the agent's `agent_id` (`agent-asked`, with `requestId` and `agentId`). The turn ends all the same. Only the answer (`agent-answered`, with `agentId`, `behavior` and `answers`), however late, makes the agent end and report back. |
| `messageable agent` | An Agent call with `run_in_background: true` (SA-279, description "Watch the stand-in notes"), launched as in `background agent`, whose agent keeps running after the turn has ended. Its own log (with a meta file whose `requestShape` is `background`, as Claude Code 2.1.337 writes) gets its prompt and then a Bash call every 1.5 s (`subagent-running`, with `agentId`, at the first). At each tool round it takes in what was passed on to it meanwhile, as a `queued_command` attachment whose `origin` is the coordinator (section 1b of `claude-stream-json.md`; `subagent-got-message`, with `agentId` and `text`), and its next message starts "Got your message: …". Two steps after its first message, or after 40 steps (8 with `quick` in the message as well), it ends with an `end_turn` reply (`subagent-finished`) and reports back as in `background agent`. A `rewind_conversation` that cuts its launch stops it as Claude Code 2.1.340 does (SA-421): its task events and its own log as a stopped run's, but nothing in the main log and no turn (`rewind-stopped-agent`, then `subagent-stopped` with `byRewind`). A `rewind_conversation` while a turn waits to start is refused with `commands_queued`. |
| `background shells` | Two Bash calls with `run_in_background: true` (SA-294, "Watch the stand-in notes" running `npm run watch -- --notes`, and "Tail the stand-in log"), each with a `task_started` (`local_bash`, backgrounded) and a result whose `toolUseResult.backgroundTaskId` is its task id, then a one-line reply (`shells-running`, with `taskIds`). It writes the process's registry entry, as `messageable agent` does, so the notice lists them as this chat's. The shells "run" until a `stop_task` names one: then `task_updated`, `task_notification` `stopped` and `background_tasks_changed`, and in the log only the `queue-operation` `enqueue` of the killed notification, with no turn, as Claude Code does for a shell stopped while idle (`stop-task` with `kind: 'shell'`). |
| `background shells that report` | As `background shells` (SA-439), but stopping the first of them also queues a turn of the stand-in's own, started 1 s later: its prompt is the shell's killed `<task-notification>`, then it holds 5 s and gives a one-line reply (`shell-report-turn-start`, then `turn-end`). A `rewind_conversation` sent before it ends is refused (`commands_queued` while it waits to start, `turn_running` while it runs). A test device for a turn Claude Code queues by itself while a rewind waits: the probe saw one after an agent's stop, not a shell's. |
| a relay turn | A client-composed turn (`client_composed: true` on the stdin line; `turn-start` then has `composed: true`) that asks to pass a message on `with SendMessage`, as Chat here writes one for a run's message box (SA-279). Checked before every other script. A SendMessage call with the agent id and the text the turn names; its result says the message was queued for the agent's next tool round when that `messageable agent` still runs (it goes in that agent's inbox), and is an error otherwise. Then a one-line reply. Noted as `relay`, with `to`, `message` and `delivered`. |
| `behind a task notification` | Before the message, a turn of the stand-in's own for a background task that finished (SA-533): the notification's user record in the log and an `init`, with no replay, as Claude Code 2.1.357 does (`notified-turn-start`). It holds until the scenario releases it (see [The held reply](#the-held-reply)), and then the process exits with code 1 (`exit`), so the message never runs. |
| `during a task notification` | The same kind of turn, with a Bash call in it that runs until the scenario releases it (SA-534). The message is taken in at the tool result, logged and replayed as in `long tool` (`joined-turn`, with `text`), one reply answers it, and one `result` ends the turn (`turn-end`). No turn starts for the message. |
| anything else | A slow reply: 12 lines, one every 450 ms, streamed as `text_delta`s. With `slowly` in the message, one every 1.5 s (about 18 s in all), for a scenario with many steps to take while the reply runs. With `quick reply`, one every 25 ms (0.3 s in all), for a scenario that only waits for the turn to end (see [Writing a scenario](#writing-a-scenario)). With `until released`, it holds after line 2 until the scenario releases it (see below). |

### The held reply

A scenario that acts "while Claude is replying" cannot count on the reply's 5.4 s: in a loaded window its steps took
several times longer, and the reply ended first (SA-384). With `until released` in the message, a slow reply streams
two lines (up to the `FIRST_LINE` the chat area's `midReply` waits for) and then holds (`reply-held`), and a `long
tool` turn's tool runs until released instead of for 5 s. The hold ends when a file named
`e2e-release-<session id>` appears in the sandbox's `CLAUDE_CONFIG_DIR`. The stand-in removes the file and goes on
(`reply-released`), so a later held turn waits for its own release. An interrupt ends the hold at once, as Stop must:
the extension kills a process 3 s after Stop It Now closes its stdin. After 90 s with no release it goes on anyway
(`hold-timed-out`), so a scenario that failed first leaves nothing held.

In the chat area, `HELD_REPLY` is such a message, `endMidReply` sends it by default, and `releaseReply(ctx)` writes the
file once the scenario is in position and waits for `reply-released`. A Wait for the Reply variant releases after the
click, a notification scenario once the tab has gone to the back, and a Stop variant never releases. No "too quick for
this check" guard is needed in a held scenario. The held ones are the `waiting-message-` and `rc-` scenarios that end
the chat mid-reply, `rewind-refused-while-busy`, `end-chat-mid-reply`, `end-chat-reply-stays`, `stop`,
`close-tab-mid-reply`, `reopen-tab-mid-reply`, `notify-reopened-tab-reply-finished`, both `resume-while-replying-`
scenarios, `resume-wait-then-message`, `queued-remove`, `send-now-hides-edit-remove`, `send-now-two-run-as-one-turn`,
`send-now-during-tool-call` (a held `long tool`), and
`background-agent-handback-turn-runs` (a held `background agent`, whose report's turn holds after its first line;
unheld, that turn ran about 2 s, and in a slow window it was over before the scenario's message was typed, SA-466).
`todo-panel` and `session-start-hooks-stay` hold a `todo` turn after each list: unheld, the lists came 1.5 s apart, and
in a slow window the turn was over before the second list was looked for, or before the row was measured mid-turn
(SA-470). `stream` and `queued-remove-mid-line` need lines streaming while they look, so they stay unheld, as do the
`slowly` scenarios and `waiting-message-after-reply-before-exit`, which needs the reply to end.

The stand-in copilot holds the same way in a Chat here turn (its `--headless` runtime): with `until released` in the
message, the reply holds after line 2 (`reply-held`) until a file named `e2e-release-<session id>` appears in its
`COPILOT_HOME`, which is `releaseReply(ctx, ctx.s.copilot)`. An abort, or the runtime killed by Stop It Now, ends the
hold. `copilot-rename-with-idle-chat` and `copilot-continue-in-terminal-while-replying` send `HELD_REPLY`: unheld,
the 5.4 s reply ended before Rename Session was refused, or before Stop It Now was pressed (SA-470). The other Copilot
scenarios are unheld.

Two more clicks in a slow window (SA-470). The Session details toggle is clicked through `openSide`/`closeSide`, which
read the panel's state again on the page in front when a page drawn anew takes the frame mid-click ("Frame was
detached"), since a new page starts with the panel shut. And `subagent-stop-notice` puts the Live notice back at its
own width before it clicks Stop: at the 1000 px its line is measured at, Stop is past the window's right edge, and the
running agent's notice is drawn anew every 2 s or so, so in a slow window the scrolled-to button was replaced before
the click landed, until the click timed out.

Separately, an interrupt that comes once every line of a text block is out no longer counts as cutting it short: the
turn ends `completed`. A Stop that came too late then fails on its wait for `turn-end` `interrupted`, which names the
timing, not on a whole reply found in the log after an interrupted turn.

A `get_usage` control request (`usage-asked`) is answered with the figures of the last `rate_limit_event`, as percentages
with ISO reset times, or with `rate_limits_available: false` before there was one. Either way it names a plan
(`subscription_type: "stand-in"`), so it is never taken for an API-billed login. While a file named `e2e-api-billing`
is in the sandbox's `CLAUDE_CONFIG_DIR`, it answers as an API-key login does instead (`subscription_type: null`,
`rate_limits_available: false`, `rate_limits: null`), and so does Check now's mode; `usage-asked` and
`usage-check-asked` carry `billing` (`api` or `plan`). Since a subscription's setup-token gets that same reply, the
login's `initialize` reply then also carries the API key's `account` (`apiKeySource: "ANTHROPIC_API_KEY"`) and each
`init` its `apiKeySource`; otherwise both are as they always were. Check now's mode answers `initialize` too
(`usage-check-initialize`), with the API key's account or a plan's, and `get_settings`, with no settings set (not recorded). The `api-spend-` scenarios write the file and
remove it. While a file named `e2e-extra-usage` there holds `on` or `off`, a plan's reply, in either mode, also carries
`rate_limits.extra_usage` and `rate_limits.spend` in a real Pro reply's shape (section 11): on, $12.50 of a $50.00
monthly limit (25%) with a synthetic disclaimer; off, the same numbers with `is_enabled` and `enabled` false and a
`disabled_reason`. With no file it sends neither block. The `plan-extra-usage` scenarios write the file and remove it,
in a `finally`, so a scenario that fails midway leaves no file behind. In the same way, while a file named
`e2e-model-scoped` holds `on`, a plan's reply, in either mode, also carries one per-model weekly limit (SA-162):
`rate_limits.model_scoped` with "Stand-in Opus" at 37%, resetting in 3 days, and the `limits[]` it comes from, which
repeats the 5-hour and weekly windows as the real reply does. `none` sends both empty, which takes a stored per-model
row off the line. With no file it sends neither. `plan-model-limit` writes `on`, and in a `finally` writes `none`,
clicks Check now and removes the file.

While a file named `e2e-session-start-hooks` in the sandbox's `CLAUDE_CONFIG_DIR` holds a JSON array of hooks
(`{ stdout, stderr, exitCode, ms }`), each chat process runs them as its SessionStart hooks before its first turn's
`init` (SA-417), in the shapes section 17 of `claude-stream-json.md` describes: a `hook_started` for each at once,
then each `hook_response` after its `ms`, so they finish in their own order, and each logged as it finishes, before the
prompt's record, as a `hook_success` or, for a non-zero exit code, a `hook_non_blocking_error` with Claude Code's
stderr prefix. They are named `SessionStart:startup` in a new session and `SessionStart:resume` otherwise
(`session-start-hooks`, with `count`). `session-start-hooks-stay` writes the file and removes it in a `finally`.

With `unlogged replay` in a message (any script), its `isReplay` echo names a uuid its log record does not carry and comes before the record is written, so the chat can find the prompt in the log only by its text (SA-195).

A message that starts with `/e2e-skill` or `/e2e-skill-notes` is logged and echoed as the command's tags (`<command-message>`, `<command-name>`, `<command-args>`), with a synthetic skill text after it as an `isMeta` user record, as Claude Code does.

With `lingering` in a message (either script), the process stays up for 2.5 s after its last turn has ended and its stdin has closed, before it exits. That holds open the gap where the reply is over but the process is still there. It must stay under the extension's 3 s grace, after which the extension kills the process.

A `remote_control` control request turns Remote Control on or off, in the shapes section 10 of `claude-stream-json.md`
describes. `enabled: true` emits `bridge_state` `ready`, a `background_tasks_changed`, a success reply whose
`session_url` is a synthetic `https://example.invalid/e2e/remote/<session id>` link, then `bridge_state` `connected`,
and appends a `bridge-session` record to the log. `enabled: false` replies with success and appends a `bridge-session`
record with an empty `bridgeSessionId`. The link never connects anywhere.

The model its `init` and assistant records report is `claude-stand-in`, unless `--model` names one. An alias (`opus`,
`sonnet`, `haiku`, `fable`) resolves to `claude-<alias>-stand-in`, as Claude Code resolves it to a full name, and any
other name is kept as given. Started with no `--permission-mode`, `--model` or `--effort`, it takes each from the
folder's `.claude/settings.json` (`permissions.defaultMode`, `model`, `effortLevel`) when that file sets it, as Claude
Code does. For the mode, the user's settings, `<CLAUDE_CONFIG_DIR>/settings.json`, come next. Only those two files are
read; only the `claude-settings-*` scenarios write the first, and only the `claude-user-settings-*` ones the second. Every `init` also lists the same slash commands and skills, in the shape section 18
describes: `slash_commands` `e2e-skill`, `e2e-command`, `compact`, `context`, `clear` and `color`, with `e2e-skill` in
`skills` and `color` in `terminal_slash_commands`. A `set_model` control request (`model-set`, with `model`, `resolved` and whether a turn
was running, `busy`) switches it from the next turn and replies with the resolved name, in the shapes section 16 of
`claude-stream-json.md` describes. A name with `unknown` in it is refused with Claude Code's `not_found` error.

Its assistant records carry the `effort` that `--effort` names, as Claude Code's do, and none without it. An
`apply_flag_settings` control request with `effortLevel` (`effort-set`, with `effort` and `busy`) changes it from the
next turn and gets the empty success section 16a describes. `null` sets `medium`, standing in for the model's own
default, as Claude Code 2.1.336 does, not the settings' level, so a chat that sent it would show.

Started with no `--resume`, with `--no-session-persistence` and without `--setting-sources`, it is the `/` menu's probe
of a folder with no list yet (section 18 of `claude-stream-json.md`, SA-187), started in the session's folder. It only
answers `initialize`, with the same commands and details as above, and `get_settings`, with no settings set (not
recorded), writes nothing, and exits when stdin closes. Its events carry no session: `commands-probe-start` (`args`, `cwd`), `commands-probe-initialize`, `commands-probe-exit`
(`code`), and `commands-probe-unexpected` (`type`) for any other line, which a scenario asserts never happens. While a
file named `e2e-commands-probe-fail` is in the sandbox's `CLAUDE_CONFIG_DIR`, it writes an error to stderr and exits
with code 1 before answering. When `CLAUDE_CONFIG_DIR/plugins/installed_plugins.json` names a plugin folder (a scenario
installed one), the reply also lists each of its skill folders as `<plugin>:<skill>` and each `commands/<name>.md` as
`<plugin>:<name>`, with the plugin's name in brackets ahead of a synthetic description, as Claude Code does; a chat's
`init` does not list them.

Started with no `--resume`, with `--no-session-persistence` and `--setting-sources user`, it is the chat bar's
defaults probe (SA-266, `src/defaultsProbe.ts`), started in a new empty folder under the temp folder. Check now has
that flag too and is told apart by its folder, `sessionsai-usage-*`. The probe only answers
`get_settings`, with an `applied` block in Claude Code's shape: the model `--model` resolves to (else `claude-stand-in`)
and `medium`, the model's own default, whatever the user's top-level `effortLevel` says. It writes nothing and exits when
stdin closes. Its events carry no session: `defaults-probe-start` (`args`, `cwd`), `defaults-probe-asked` (`model`),
`defaults-probe-exit` (`code`), and `defaults-probe-unexpected` (`type`) for any other line. While a file named
`e2e-defaults-probe-fail` is in the sandbox's `CLAUDE_CONFIG_DIR`, it writes an error to stderr and exits with code 1
before answering. The reply's `sources` has a `policySettings` entry (SA-192) when managed settings apply: the object
in `e2e-policy-settings.json` in the sandbox's `CLAUDE_CONFIG_DIR`, which stands for a source the extension cannot read
(the registry, a plist, the server) and wins first, else the sandbox's managed folder, its `managed-settings.json` and
then its non-hidden `managed-settings.d/*.json` in name order, merged. The window keeps each model's answer for 30
minutes, so a scenario that needs a fresh probe, or a failed one, asks about a model no other scenario does; adding,
removing or editing a managed file asks the probe with no model again at once.

Started with no `--resume` (and no `--no-session-persistence`, which is Check now or a probe), it is a new session's first process
(New Session, Chat Here; section 15 of `claude-stream-json.md`): it makes up a session id at once, so all its events
carry it, but writes nothing until the first message. That message creates
`<CLAUDE_CONFIG_DIR>/projects/<its folder, every other character a dash>/<id>.jsonl` (`log-created`, with `file`)
before the turn's `init` names the id, as Claude Code does, and the turn then plays as above. A scenario finds the id in
the `session` of the first `start` event after its own mark.

Two environment variables change what it shows, and only the screenshot script ([screenshots.md](screenshots.md)) sets
them: `SESSIONSAI_E2E_MODEL` replaces `claude-stand-in` as the model when no `--model` is given, and
`SESSIONSAI_E2E_PERMISSION_INPUT` (a JSON object with `command` and `description`) replaces the Bash call the
`permission` script asks about. The scenarios set neither, so they see the stand-in as described here.

A session whose log contains `the next start finds unfinished` (put it in the scenario's `prompt`) gets Claude Code's
notice about the background agents it launched, before the first message of the first process started on it (SA-896): in
the log an `enqueue` and a user record, on stdout a `task_notification` for each, then an `init` and a `result` with
`num_turns: 0` (`unfinished-notice`, with `agentIds`).

A session whose log contains `no auto mode` (put it in the scenario's `prompt`) plays a Claude Code that does not
offer Auto: started with `--permission-mode auto`, it runs in `default`, its `init` reports `default`, and it records
`mode-refused`.

An `interrupt` control request stops either script where it is: the partial text and a `[Request interrupted by
user]` record go to the log, and the turn ends with the interrupted `result`. Closing stdin does not interrupt; the
running turn finishes and then the process exits, as the real CLI does.

It writes what happened to it to the events file (`SESSIONSAI_E2E_EVENTS`), one JSON line each: `start`,
`turn-start`, `permission-asked`, `permission-answered` (with `behavior`, `message` and `updatedPermissions`),
`permission-skipped`, `permission-cancelled`, `answer-after-cancel`, `question-asked`, `question-answered` (with
`behavior`, `answers` and `message`), `agent-asked` (`requestId`, `agentId`), `agent-answered` (`agentId`, `behavior`, `answers`), `edit-asked` (`requestId`, `file`), `edit-answered` (`behavior`, `message`,
`updatedInput`), `remote-control` (`enabled`), `model-set` (`model`, `resolved`, `busy`), `settings-write`,
`mode-refused` (`asked`), `plan-asked` (`requestId`), `plan-answered` (`behavior`, `message`, `updatedPermissions`), `mode-now` (`permissionMode`), `log-created` (`file`), `todo-write` (`step`), `subagent-running` (`agentId`, `tool`), `subagent-done` (`agentId`), `hook-running`, `hook-blocked` (`events`), `session-start-hooks` (`count`), `unfinished-notice` (`agentIds`), `tool-running`, `enqueued-mid-turn` (`text`), `joined-turn` (`text`), `mid-turn-file` (`file`, `content`), `subagent-got-message` (`agentId`, `text`), `subagent-finished` (`agentId`), `relay` (`to`, `message`, `delivered`), `interrupt`, `turn-end`
(`how`: `completed` or `interrupted`), `stdin-end`, `exit`. The terminal stub adds `terminal-resume` and the Claude
Code stub `claude-code-open` and `settings`. Scenarios assert on these, because they show what the process actually saw, which the
page alone cannot.

## The stand-in copilot

Copilot CLI runs one process per message (`copilot --resume=<id> --output-format json --stream on`, the message on
stdin), so the stand-in plays one turn and exits. It writes Copilot CLI's JSON lines to stdout and appends the same
records, with the same `id`s, to the session's `events.jsonl` (shapes from `test/fixtures/copilot-stream/`, synthetic
text). Every message streams the same 12-line reply as the stand-in claude, at its quick pace with `quick reply` in the
message; one containing the word `edit` first makes
an `apply_patch` call, which runs when the arguments allow writes (`--allow-tool=write` or `--allow-all-tools`) and is
declined otherwise, as Copilot CLI declines what it cannot ask about. One containing the word `hold` waits 30 seconds
before taking the message (no `user.message` yet), so a scenario can press Stop before copilot has it. With no
`--resume=` (New Session, Chat Here for Copilot CLI, SA-336) it starts a new session: a new id, its `session-state/<id>/`
folder, and a `session.start` naming it in place of `session.resume`. A `--reasoning-effort=<level>` on a turn that runs
on Auto (passed, or the session's own model, which is Auto unless a turn changed it) is refused as Copilot CLI 1.0.123
refuses it (SA-338): plain text on stderr, exit 1, the message not taken.

Its events: `start` (with `args`, and `newSession: true` for a new session's turn; its `session` is the new id), `holding` (a `hold` message is waiting, with its `text`), `turn-start` (`text`: the message exactly as it came on stdin), `tool` (`allowed`), `effort-refused` (`effort`, `model`),
`turn-end`, `exit`. Stop kills the process, so a stopped turn records neither `turn-end` nor `exit`; scenarios check
that its `pid` is gone instead.

Started with `--headless` it is the long-lived runtime instead (docs/dev/copilot-chat.md, "Long-lived chat"). There a
folder is trusted unless a scenario runs inside `withFolderUntrusted` (`COPILOT_HOME/e2e-folder-untrusted.txt`), and a
session has the skills its options give it: all of them with `enableConfigDiscovery`, else the user's own and the built-in
ones (SA-691). Three more notes go with that. A `start` has `options`, what the session was opened and updated with
(`repositoryOptions` reads it). `skill` (`name`, `loaded`) says whether the session has each `/e2e-…` skill a message names.
`folder-trusted` (`how` `session` or `remember`, `path`) is a request to trust a folder; a remembered one is listed in
`COPILOT_HOME/e2e-trusted-folders.txt`. The extension records `copilot-trust-answer` (`answer`, null when closed) for its
question. The window keeps the answer for a folder, so a scenario that gets the question seeds its session in a folder of
its own (`inFolder`, `withGroupOpen`).

It keeps the session's permission mode as Copilot CLI does (SA-795): a resume takes it from the log's last
`session.permissions_changed`, and in `allow-all` a tool call runs with no `permission-asked`. The call that puts the session in
`manual` is noted as `permission-mode-cleared` (`from`); `COPILOT_HOME/e2e-mode-stays.txt` takes that call away. A
change made with `setMode` is noted as `permission-mode-set` (`from`, `to`, `refused`) and recorded in the log;
`COPILOT_HOME/e2e-assisted-refused.txt` has it refuse Assisted. In Assisted (SA-880) each `permission.requested` carries a
judge's yes, or its no when the message has the word `risky`, and a request to leave the sandbox isn't judged. The `tool` and
`question-answered` notes have `by`, who the chat says answered (`human_response`, `assisted_approval`), if it says so.

Its session has the sandbox the extension passes (SA-743). `user.settings.get` answers with `sandbox` from
`COPILOT_HOME/settings.json`, which `withSandboxSetting` writes, and with the defaults when a value has the wrong type. A `start`
has `sandbox`, whether it is on for that turn. While `COPILOT_HOME/e2e-sandbox-stays-off.txt` exists it stays off whatever is
passed. A message with `leave the sandbox` asks to run a detached command, which with the sandbox on is a request to leave it.
Nothing is run.

It ends a turn as Copilot CLI does (SA-781): `assistant.idle`, then `session.idle` once nothing runs in the background.
`start a build` leaves an attached command running, `start a server` a detached one. Each is a small real process, noted as
`background` (`id`, `pid`, `command`, `detached`), so a scenario can check that it is gone. It ends when
`COPILOT_HOME/e2e-finish-<id>` exists, and the stand-in then goes on by itself (`own-turn`), held like a held reply when
the file says `hold`. `start a subagent` starts one that asks to run a command once the reply has ended (`permission-asked`
and `tool` have its `agentId`). `task-cancelled` (`id`, `cancelled`) is a stop the extension asked for.

## Areas

Scenarios are grouped by what they exercise, one module per area in `test/e2e/scenarios/`: `chat`, `transcript`,
`sidebar`, `resume`, `overview`, `other-tools`, `vault`, `vault-agents` and `vault-create`. The runner finds areas by file name, so an
area's name is its file name and no list needs editing. Two people adding scenarios to different areas never touch the
same file. Shared steps (`openTranscript`, `chatHere`, `send`, `click`, `sidebarMenu`, `openCommandPalette`, `modal`, `assert`, `waitFor`,
`waitEvent`, ...) live in `harness.mjs`; a helper only one area uses stays in that area's module.

An area module exports `{ name, scenarios, sessions? }` as its default. Each scenario's `prompt` creates its own
synthetic session. An area that needs more sessions (a project with several, a log with a particular shape) lists them
in `sessions: [{ key, prompt }]`; they are created for the area alone, and a scenario reads them from
`ctx.fixtures[key]` as `{ id, title }`. To add an area, create `test/e2e/scenarios/<area>.mjs`:

```js
import { assert, openTranscript } from '../harness.mjs';

export default {
  name: 'sidebar', // must equal the file name
  sessions: [{ key: 'second', prompt: 'E2E sidebar, a second session' }], // optional
  scenarios: [{ name: 'sidebar-opens', prompt: 'E2E sidebar opens', async run(ctx) { /* ... */ } }],
};
```

A scenario (or an area session) that needs a log of its own shape gives `log: ({ id, cwd }) => jsonlText`. It gives
`files: ({ id, cwd }) => ({ '<path relative to the project folder>': text })` for files beside its log, such as a
subagent's log. `files` works with or without `log`: a scenario on the default two-record log gets its files too. The
sandbox writes them before VS Code starts. `transcript.mjs` builds its logs with a small `Log` class and keeps
each one by session id, so a scenario can append records to the log of an open session.

An area that needs sessions in several project folders, or another tool's log, exports `seed(s)`, which the runner
calls with the sandbox right after it is made and before VS Code starts, to write them. Use `log` and `files` for a
session in the default project folder whose log has a particular shape; use `seed(s)` for anything beyond that (the
`sidebar` area seeds two projects and a Copilot CLI session). Seeded sessions show beside every other area's, so the
`sidebar` scenarios find theirs by id and ignore every other card, those that count them first set the source chips to
Claude Code alone (see `claudeSessions.sources` above), and a scenario that changes shared state (grouping,
filters, the search box, tabs) puts it back, so the next one starts clean. What `seed(s)` writes is there for every
area in a full run, but not in a run of one area or `--only`, so a file that changes another area's flow (an agent,
which adds an agent step to New Session, Chat Here) is written by the scenarios that need it while they run, not seeded
(see `withAgents` in the `resume` area).

Scenario names stay unique across areas, since `--only` and the failure screenshots use them. Session ids are numbered
over every area, so a scenario's session does not change with the areas chosen. An id written by an area's `seed`
must be unique over every area too: a full run seeds them all, and a scenario that finds its session by id gets
whichever card matches first (`chat` and `resume` once both seeded `e2e00000-shell&echo-e2e-injected`).

## The scenarios

Area `chat`, `test/e2e/scenarios/chat.mjs`, each on its own session (a Claude Code session, or a Copilot CLI one for
the `copilot-` scenarios, which set `source: 'copilot-cli'`):

| Name | What it checks |
|---|---|
| `vault-server-chat-here` | A throwaway agent vault in the sandbox (`items/` and `PROTOCOL.md`), with `claudeSessions.agentVault.folder` naming it and `agentVault.giveToSessions` on (SA-430; `withAgentVault` in `scenarios/resume.mjs`). A Chat here turn: the stand-in's `start` has `--mcp-config` first, as inline JSON, and no `--strict-mcp-config`; its parsed config (`mcpConfig`) is one `agent-vault` stdio server run by VS Code's executable with `dist/vaultServerMain.js` (which loads `vendor/vault/mcp-server.cjs`), and env exactly `VAULT_DIR` (the folder), `VAULT_GIT=0` (the vault is in no Git repository, SA-499) and `ELECTRON_RUN_AS_NODE=1`. After the turn, Session details has an Agent vault row naming the bundled server's version and build from `vendor/vault/embed-manifest.json`, and the folder. |
| `vault-server-off` | The same vault with the switch off: the Chat here process gets no `--mcp-config`. |
| `vault-server-not-a-vault` | The folder setting naming a folder with no `items/`, then the switch turned on: one warning toast says SessionsAI did not give its sessions the server because the folder is not a vault. A Chat here turn then gets no `--mcp-config`, and the warning is not shown again. The warnings are counted as their toasts come in (a `MutationObserver` in the workbench page), since VS Code takes a warning toast away after 12 s with the window focused, and a slow turn outlasted it (SA-466). |
| `vault-server-copilot-chat-here` | A Copilot CLI session with the same throwaway vault given to sessions (SA-431): the stand-in's `runtime-start` has `--additional-mcp-config @<file>` first, the file an `agent-vault-<12 hex>.json`, then the runtime flags, and its parsed `mcpConfig` is the entry `vault-server-chat-here` checks. Its `COPILOT_CUSTOM_INSTRUCTIONS_DIRS` (`instructionsDirs`) is the folder under the extension's storage whose instructions file points at `vault_get_protocol` (SA-523, `assertVaultRules`), as in the other scenarios here that get the server. The stand-in reports the server pending, then connected; after the turn Session details has the Agent vault row with the version, build and folder, and no status tag. |
| `vault-server-copilot-per-message` | The same with the runtime on a protocol version not tested (`withRuntimeProtocol`), so the message runs in a process of its own: its `start` has `--additional-mcp-config @<file>` before `--resume=<id>`, and the entry. |
| `vault-server-copilot-off` | The vault with the switch off: the Copilot runtime gets no `--additional-mcp-config`, and Resume Session from the sidebar types the plain `--resume <id>`. Neither has `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`. |
| `vault-server-copilot-terminal-resume` | Resume Session of a Copilot CLI session from the sidebar types `--additional-mcp-config "@<file>" --resume <id>`: the terminal stub gets `@<file>` (the shell took the quotes), then `--resume <id>`, and the file holds the entry. The user's terminal setting (`terminal.integrated.env.*`) has an instructions folder of its own, written with `${env:...}`: it comes first, filled in, and the extension's after it. |
| `vault-server-copilot-continue-in-terminal` | Continue in terminal from a Copilot CLI tab's ⌃ menu: the terminal's own Copilot process gets `--additional-mcp-config @<file>` first and the entry; Back to chat here brings the session back. |
| `stream` | Open a transcript from the sidebar, pick Chat here in the ⌃ menu, send; the reply streams into the pending part (part of it shows before the rest), then lands in the logged conversation and the chat bar says Ready. |
| `todo-panel` | The to-do panel above the chat bar is hidden until Claude writes a list. A `todo` turn's first list shows "0 of 3 done", the item in progress in the head, and the three items with their status. Clicking the head folds the list away, and it stays folded through the next list ("1 of 3 done"), though that one redraws the page; clicking again unfolds it. With every item done it still shows while the turn runs, then hides once the turn is over. |
| `foreground-subagent-card` | A `foreground subagent` turn, mid-turn, before the main log has the Agent call's result: the logged subagent card says "Running · Bash: wc -l stand-in-notes.txt" with a running pill, not "No reply recorded.", and the Agent call's row shows Running, not the empty circle. Once the result is logged, the card shows the reply ("The stand-in notes have three lines.") with no running state left, the row shows Succeeded, and the chat bar says Ready. |
| `subagent-handback-keeps-turn-running` | A `foreground subagent` turn that `hands back` (SA-233). A message typed while the subagent runs shows as queued. After the report has come back and the turn has gone on with its Bash call, past a log read: the message still shows as queued, no bubble shows the `agent-message`, Stop shows, the chat bar says "working… 1 queued" and the Send button reads Queue. The message goes only after the turn's one `result`, as a turn of its own, the chat bar says Ready, and the message shows once. |
| `background-agent-handback-turn-runs` | A `background agent` turn (SA-233). Once it has ended and the chat bar says Ready, the agent reports back and the stand-in starts a turn of its own: Stop shows and the chat bar says working. That turn is held (`until released`). A message typed then (with `sendChecked`) shows as queued, no bubble shows the `agent-message`, the turn is released, and the message goes only after that turn's `result` (two turns had ended by then), as a turn of its own. Then the chat bar says Ready and the message shows once. |
| `background-agent-card-states` | A session open in another process (a registry entry under the runner's pid) whose log launched two background agents (SA-899). The card of the one that works says "Running in the background." and, once its own log and the notice have its end, its reply. The card of the one that waits says "Waiting on its own background work.", and, with the registry entry gone, that it didn't finish. Each card's speaker line is one line. |
| `background-agent-card-outlives-turn` | A `background agent that asks` turn (SA-892). Once it has ended, the subagent's card is still there, the chat bar says Waiting for your answer and Stop is gone. A message is answered meanwhile and the card stays. Allow then reaches the subagent, its report gets its turn, and the chat is ready with no card. |
| `background-fork-question-outlives-turn` | A `background fork that asks` turn (SA-892). Once it has ended, the fork's question card still takes an answer, which reaches the fork. |
| `subagent-message-send` | A `messageable agent` turn (SA-279). Once it has ended, Open run on the agent's block opens its run, whose message box takes a message: its help says the message goes through the main session and costs it a short turn, and it gives no reason. A message typed there and sent with Enter goes to the main session as a client-composed relay turn naming the agent, is passed on word for word (`relay`), and the box empties and says it went. The agent takes it in (`subagent-got-message`), and the run shows it as a prompt marked passed on mid-run, then the agent's "Got your message: …". The box can still send. |
| `subagent-message-stopped` | A `messageable agent` turn (SA-279), then a main turn held on a permission card. A message sent from the agent's run waits in the main session's queue; Stop there sends `interrupt`. The main message box does not get the relay's wrapper (nor the typed text), and the run's box has the typed text back and says "Not sent: the main session was stopped…". Nothing is passed on. |
| `subagent-message-unavailable` | A session whose log launched a background subagent that its own log (on disk, mid-step, `requestShape` `background`) has no end for, with no chat here: Open run shows the run's box disabled, Send too, with the reason that the main session is not running in Chat here, and no help. Back at the session, Chat here starts a `quick messageable agent`; its run's box can send while it runs, and once it has finished (`subagent-finished`) the box is disabled again and says so. Nothing is passed on. |
| `chat-unfinished-agents-on-resume` | A session whose log launched a background subagent and has no end for it (SA-896). A message sent here starts Claude Code, which logs its notice first: one line, straight above the message, names the agent and opens its run, and it still shows once when the reply is logged. The agent's card says that it didn't finish, before and after (SA-899). |
| `subagent-message-elsewhere` | A `messageable agent` turn with a chat here (SA-305). Its run's box can send; then a registry entry under the runner's pid opens the session in another process as well. The box goes disabled, Send too, with the reason that the session is open in another process and a message from here would start a second copy of the subagent, and no help; the run's Stop is off with the same tooltip. The entry removed, the box can send again and shows its help. Nothing is passed on. |
| `subagent-stop-card` | A `long foreground subagent` turn (SA-280). Its running card has Stop right after the model chip, named "Stop subagent "Count the stand-in notes"", on one line with the rest. Stop, then Space, which presses Keep It Running, in the confirm: no `stop_task`, and the card still runs. Stop, then Stop Subagent: the stand-in gets `stop_task` for that agent, the card shows the **stopped** pill and "Stopped before it replied." with no Stop, and the main turn ends by itself, with no `interrupt`. |
| `subagent-stop-side-row` | A `messageable agent` turn (SA-280). Its running row in Session details has Stop at the end of its title line, shown without hovering, clear of the title and the chip. Stop Subagent in the confirm sends `stop_task`; the row loses its running state and Stop and gets a **Stopped** tag, and the turn Claude Code runs by itself to say so (`stopped-turn-start`) ends with the chat ready. |
| `subagent-stop-notice` | A `messageable agent` turn (SA-280). Its Live notice line has Stop right before Open run (after the model chip), on one line. Stop Subagent in the confirm sends `stop_task`, and the line leaves the notice. |
| `subagent-stop-run-view` | A `messageable agent` turn (SA-280). Open run: the Stop beside Send is on. Stop Subagent in the confirm sends `stop_task`; Stop goes off with "This subagent has finished, so there is nothing to stop." as its tooltip, and the message box says it has finished. |
| `live-shell-stop` | A `background shells` turn (SA-294): two shells in the "Still running in this chat" notice, each line ending with Stop, named "Stop background shell "…"", on one line. Stop, then Space, which presses Keep It Running, in the confirm (which names the shell and says "Command: npm run watch -- --notes"): no `stop_task`, and both lines stay. Stop, then Stop Shell: the stand-in gets `stop_task` for that shell (`kind: 'shell'`) and writes only the log's `enqueue`; its line leaves the notice, the other stays, no turn runs, and the chat is ready. |
| `rewind-background-tasks-warned` | A `background shells` turn, then a plain one (SA-421). Rewind on the second prompt: the confirm says the 2 background tasks started before this prompt keep running and their results go to the rewound conversation, and offers no Stop Them and Rewind. Cancel rewinds nothing. |
| `rewind-stop-background-then-rewind` | A `messageable agent` turn, then a `background shells` turn (SA-421). Rewind on the first prompt: the confirm says Claude Code stops the 1 background agent started since this prompt and the 2 shells keep running, and its buttons are Conversation Only and Stop Them and Rewind. Stop Them and Rewind: after the dry run the stand-in gets `stop_task` for both shells, then `rewind_conversation`, which stops the agent with no turn. The Live notice then lists nothing (the agent whose launch was cut shows as ended), both prompts leave the transcript for the Rewound line, and the first prompt is back in the box. |
| `rewind-stop-then-retry` | A `messageable agent` turn, whose run view is opened and left behind the session's tab, then a `background shells that report` turn (SA-439). Rewind on the second prompt, then Stop Them and Rewind: after both `stop_task`s the first `rewind_conversation` is refused `commands_queued` (a `retry` record). While the queued turn runs, text typed in the main box stays there with Send disabled, and the run view's box is off with "A rewind is under way in the main session"; nothing is sent or passed on. Once that turn ends the rewind is tried again and goes: the second prompt leaves the transcript, it comes back in the box ahead of the typed text, and the run's box takes messages again. |
| `rewind-mid-turn-prompt` | A message sent with Send now into a `long tool` turn (SA-408). Its Rewind button names the message's `source_uuid` and the prompt that started the turn. The dry run is for that prompt, which changed no files, so the confirm says so and offers only Conversation Only. That cuts at the message: it leaves the transcript for the Rewound line, the starting prompt stays, and the message is back in the box. |
| `rewind-mid-turn-code-only` | The same with a `long tool` turn `changing a file` before and after the message (SA-418). The confirm says Code Only undoes the whole turn's file changes, names the starting prompt, lists the file, and offers Conversation Only and Code Only. Code Only: the stand-in gets the dry run and the restore for the starting prompt, never the message, and no conversation request. The file is as before the turn, the chat says so, and the transcript and the box are unchanged. |
| `subagent-stop-unavailable` | The session live in a terminal with a running background subagent (as `live-open-run`), no chat here (SA-280). Its card, row and notice line have no Stop; its run's Stop is off, its tooltip saying the main session is open in another process, where the subagent can be messaged or stopped (SA-305), and pressing it opens no confirm. |
| `hook-blocked` | The stand-in is started with `--include-hook-events`. A `hook` turn's blocked Bash call shows the small hook line "PreToolUse:Bash hook blocked this: Shell commands are blocked in this folder by the stand-in hook", with `role="status"`, not an alert, and its live row shows as Declined, not failed (watched for from before the message is sent, since the next log read drops the row); the hook line is still there after the reply has landed in the log and the chat bar says Ready. |
| `hook-blocked-slowly` | A `hook` turn whose hook takes 4 s (`slowly`): while it runs, the page already draws the Bash call from the log, with no result yet (so the log read that drops the live row has landed during the hook); once the log has the refusal, the logged row reads Declined by a hook, not Failed, and still does after the reply has landed and the chat bar says Ready. |
| `session-start-hooks-stay` | The seeded history is re-dated to today first, so no day separator comes in above the sent prompt once it is logged. Three SessionStart hooks (`e2e-session-start-hooks`) that finish out of the order they are listed in, one of them failing, then a `todo` turn: three logged steps 1.5 s apart and a reply. While the reply runs, before the log has the prompt, the live reply opens with one collapsed row, "SessionStart hooks (3, 1 failed)". Once the first step is logged the row is in the logged reply instead, collapsed, at the same distance from the top of the conversation and the same height as the live row. The logged prompt and reply took the live ones' place without the entrance animation (`.msg.new`). From then until the turn has ended and the chat bar says Ready, every change to the page is watched, and there is only ever that one row, logged and collapsed, at the same distance from the top of the conversation and the same height. Opened, it lists the three hooks in the order they finished: the usage line, the failed lint with its exit code, then the protocol. |
| `logged-messages-stay-still` | A Chat here prompt and its reply, once logged, take the live ones' place with no entrance animation (`rise`). A turn appended to the log as a terminal would write it then plays it, on its prompt and its reply. |
| `usage-limits` | A Chat here turn whose stand-in sends a `rate_limit_event` (42% of the 5-hour window, 12% of the weekly one): the Plan usage line under the tiles shows both, the 5-hour one green with its bar at 42%, each with a "resets" time, and "Read just now". After the turn the chat asks the stand-in `get_usage`, and the top bar shows `5h 42%`. The next turn's event (86%) turns the 5-hour window and the top bar item red. Figures of 49.6% and 79.6%, posted to the page, read "50%" in yellow and "80%" in red: the colour follows the rounded % the label shows. A 5-hour window posted with its reset time already passed shows as "reset" with an empty bar and no reset time, the top bar reads `5h reset`, and the weekly window keeps its 12%. |
| `check-usage-now` | Open a transcript with no chat: the Plan usage line offers Check now, and opening it started no check. With no figures yet (run alone on a fresh sandbox), the line is just "Plan usage" and Check now. Click Check now: the stand-in starts once with no `--resume`, in a new `sessionsai-usage-*` folder, and answers `initialize` and `get_usage`, and the line shows 23% of the 5-hour window, 64% of the weekly one, and "Read just now". No chat process starts, the check's process exits, and its folder is removed. |
| `api-spend-no-limit` | With the stand-in answering as an API-key login: with no figures yet (run alone on a fresh sandbox), the Plan usage line is one compact row (not the empty conversation's class, a 13 px icon, under 40 px high). Check now sends `initialize` too, its account says an API key is in use, and the line becomes "API spend", the kind "API key" (with a tooltip saying it is billed through the Claude API), "This month $N.NN on this computer" and a Set a monthly limit link, with no bar, % or Check now, and a tooltip saying it counts only this computer's sessions; still one compact row. The top bar reads `mo $N.NN`, uncoloured. Set a monthly limit opens the Settings editor searching `claudeSessions.apiSpendLimitUsd`, closed again with Escape. Then, the stand-in a plan again, a `limits` turn brings the Plan usage line back, even when the scenario failed midway. |
| `api-spend-with-limit` | The same login found by a Chat here turn's own `get_usage` (`usage-asked` with `billing: api`), with the kind "API key" from its `initialize` account. With `claudeSessions.apiSpendLimitUsd` set to 1000 in settings.json, the line reads "… of $1,000.00" with a %, a bar and a "resets" time, no link, and the top bar `mo N%`. Spend posted to the page against a $50 limit is coloured by the rounded %, on the line and in the top bar: $12.50 is 25% green, $24.80 is 50% yellow, $39.80 is 80% red, $61.00 is 122% red with a full bar. An Enterprise seat's spend posted with Claude Code's own figure reads "Usage spend", "Claude Enterprise, billed by usage", "$125.50 of $500.00" at 25% green and "per Claude Code", with Claude Code's note and its limit named in the tooltip. The same figure with its month over reads "reset", with `mo reset` in the top bar. The setting is removed, and a `limits` turn brings the Plan usage line back, even when the scenario failed midway. |
| `plan-extra-usage` | If the line shows an API spend an earlier scenario left stored, a `limits` turn first makes the login a plan again. With the stand-in's extra usage on, Check now (answered as a plan) shows the 5-hour window at 23% and the weekly one at 64%, then an Extra usage row after them: "25%", "$12.50 of $50.00", a green bar at 25% and a "resets" time, with the figure and Claude Code's disclaimer in its tooltip. The top bar stays on `5h 23%`. With the line held to 240 px, no part of the row sticks out of it. Posted to the page: with every window reset the top bar reads `extra 25%` in green; at the limit the row reads "reached" with a full red bar and "$50.00 of $50.00", and the top bar `extra reached` in red; with no limit, in euros, the amount alone ("€8.40", no bar or %), a tooltip saying there is no monthly limit, and the top bar back on `5h 23%`. With the file removed, the next Check now takes the row away; that runs even when the scenario fails midway, so no stored figure is left for later scenarios. |
| `plan-extra-usage-off` | With the stand-in's extra usage off (both blocks there with numbers, off, with a `disabled_reason`): after a Chat here `limits` turn and its `get_usage`, the line is the windows alone for 2 s and more, exactly "Plan usage", the two windows, the age and Check now, and the top bar `5h N%`. Check now, answered the same way, leaves it so. |
| `plan-model-limit` | If the line shows an API spend an earlier scenario left stored, a `limits` turn first makes the login a plan again. With the stand-in's per-model limit on, Check now (answered as a plan) shows the rows `five_hour` (23%), `seven_day` (64%) and then one for the per-model limit, once each although the reply's `limits[]` repeats the two windows: "Weekly Stand-in Opus", "37%", a green bar at 37% and a "resets" time, with a tooltip saying it is a weekly limit for that model only. The top bar stays on `5h 23%`. With the line held to 200 px, no part of the row sticks out of it. In a `finally`, a Check now answered with an empty `model_scoped` takes the row away, so none is left for later scenarios. |
| `end-chat-mid-reply` | End chat during the reply: the bar says Claude is finishing, the reply is not interrupted and ends up whole in the log, then the process exits. |
| `end-chat-reply-stays` | End chat during the reply: from the reply's last line on, every frame has it, live or logged, until the logged one stands alone, and nothing plays the entrance animation (`rise`). |
| `stop` | Stop during the reply: the stand-in gets an interrupt, the turn ends interrupted, the bar says "Last turn stopped", and the process stays up. |
| `permission-allow` | A permission card shows with Allow and Deny and the bar waits for an answer; Allow reaches the stand-in as `allow` and the reply carries on. |
| `permission-deny` | Deny reaches the stand-in as `deny` with the extension's deny message, and the reply carries on without the tool. |
| `notify-reply-finished` | A permission card shown while the transcript tab is in front raises no notification. Once it is allowed and another editor is in front, the reply finishing raises "Claude finished replying in …" (and still nothing about the card), and its **Show** button brings the transcript tab back to the front. |
| `permission-deny-with-note` | Deny with note opens a note box under the card's buttons and Cancel closes it without answering. Its Deny stays disabled until a note is typed, and Enter sends it: the stand-in gets `deny` with the note in the message, the logged tool result holds it, and the reply carries on without the tool. |
| `permission-edit-view-diff` | An `edit file` turn's card has View diff and Edit, then allow. View diff opens a diff tab beside the transcript, titled `<file> (now) ↔ Claude's proposal`, whose right side holds `hello world`. Deny on the card reaches the stand-in as `deny`, closes the diff tab, and leaves the file as it was. |
| `permission-edit-then-allow` | Edit, then allow opens the `<file> (now) ↔ your edit of Claude's proposal` tab and the card offers Allow with my edits. Text typed at the end of the diff's right side, not saved, goes with Allow with my edits: the stand-in gets `allow` with an `updatedInput` on the same file whose `new_string` holds it, the diff tab closes with no save dialog, the file ends with the proposal and the typed line, and the logged tool result says the user changed it. |
| `permission-edit-markdown-diff` | With `*.md` associated to the markdown preview (`withEditorAssociations`), an `edit file markdown` turn's card for a `.md` file: View diff opens its tab as a text diff editor with `hello world` on the right, and no markdown preview; the scenario closes it. Edit, then allow does the same. Text typed at the end of its editable side goes with Allow with my edits, the tab closes with no save dialog, and the file ends with the proposal and the typed line. |
| `ask-question-answer` | With `chatQuestionLayout` at `stacked`. Claude's AskUserQuestion shows a question card (no plain Allow) with each question, its options with their descriptions, Pick any that apply, and Other; Send answers stays disabled until every question has an answer; a radio choice, a check box and text typed under Other (which picks Other) reach the stand-in as `updatedInput.answers` keyed by question text (`Blue`, `Apple, Plums`), and the logged reply repeats them. |
| `ask-question-skip` | With `chatQuestionLayout` at `stacked`, Skip all on a question card reaches the stand-in as `deny` with the skip message, and the reply carries on without the answers. |
| `ask-one-at-a-time` | A `three questions` card in the default layout: one question in view, "Question 1 of 3", the pager off at its ends. Next, the pager by keyboard and Enter under Other move between questions, with the focus where it should be. The pick, the Other text and the question shown are kept through Reload and through `chatQuestionLayout` set to `stacked` and back. The last question says what is unanswered, and the three answers reach the stand-in. |
| `ask-one-skip` | Skip skips the question shown and goes on. Going back shows it as skipped with nothing picked, and a pick answers it after all. The question left skipped reaches the stand-in as `[No preference]` with `annotations`, and the logged card reads "Skipped" for it. |
| `ask-one-skip-all` | All three skipped: the last Skip sends nothing, Send answers reads Skip all and has the focus, and pressing it reaches the stand-in as `deny`. |
| `ask-one-press-sends-once` | One press never both moves on and sends. Enter held on the last Skip, and a double-click on Next or Skip whose second click lands on Send answers, leave the card waiting. A press of its own then sends: Enter, a mouse click, and a click with no pointer behind it, as a screen reader makes. |
| `ask-one-behind-permission` | A `three questions behind a permission` card, turned to its last question while it waits behind the permission card, says what is still to answer as soon as the permission is allowed. |
| `ask-one-short-panel` | In a window 480 px high, where the card is taller than the room for it. The page is at its end as the card opens and after the log is read again, and the jump button does not say there are new messages. `chatQuestionLayout` changed to `stacked` and back keeps a page at its end there, and does not move a reader who scrolled up. Shift+Tab from the message box to the Other box leaves the box in view. While the page counts as at its end, an answer given by keyboard (Tab and Enter, and typed under Other with Enter, which also goes on from the earlier questions) is followed to the end each time the reply grows, and a message queued on the first question or after a move to the next comes into view. A longer question keeps the page at its end in a window 800 px high too. A reader who scrolled up, with the card's top in view, is moved by none of: sending a message, a redraw, going to another question, answering. |
| `card-focus-uncovered` | In windows 480 and 620 px high (SA-495), Shift+Tab from the message box up through a waiting card and Tab back down, with the page at its end and scrolled up from it: no focused control is covered by the message box, the top bar or its stats line. Walked on the first and last of three questions, the three stacked, a permission card, the same with its note box open, a plan card with a wide code block, which is a stop of its own, and in a window 800 px high under a pinned header (at 620 px that header reaches the message box). A reader who has scrolled the focused choice, note box, Allow or Send answers under the message box finds it in the same place, with the keyboard, after the log is read again, the card's own bubble is drawn again (the last `chatLive` message sent to the page again, changed), and a queued message is taken back. One who has scrolled up to the conversation, with the note box focused, is not moved when the log is read again. |
| `card-focus-in-view-on-resize` | A question card with the keyboard on its first choice and the page at its end (SA-596): the window made shorter, 640 to 500 px and 800 to 480 px, leaves the choice in view, covered by neither the top bar, its stats line nor the message box, and the page within 80 px of its end in the first case and further in the second. Taller and short again gives the same place. From there, further than 80 px from its end, the card drawn again leaves the choice in view, and a message sent from the message box is still followed to the end. |
| `card-focus-in-view-as-reply-grows` | A question card in a short window, the keyboard on its first choice and the page scrolled up from its end just enough for the choice to show (SA-602). Two records that grow the last message in the log, then a new message, each over 80 px, leave the choice in view, covered by nothing, and the page within 80 px of its end. With the keyboard in the message box, the next record is followed to the very end. Held short for the choice again by a new message, the page still follows the next one to the very end after three lines typed in the message box, over 80 px from its end, and after the header got taller as well. |
| `card-focus-kept-permission` | A permission card drawn again keeps the keyboard on the control it was on (SA-508): Allow when the log is read again after the card opens, then Allow, Deny, Deny with note and the note's own two buttons as the card's bubble is drawn again (the last `chatLive` message sent to the page again, changed). With another request in the card's place, the request answered and another one waiting below it, or the request answered, the keyboard is on no control and Enter answers nothing. With the keyboard on the activity bar, the redraw leaves it there. Enter on Deny after a redraw reaches the stand-in as `deny`. |
| `card-focus-kept-page-load` | The same when the whole page is loaded again (SA-517), on a session with no tool call in its log: Allow on its first permission card, as the log's first tool call loads the page. Then with Reload, pressed without moving the keyboard: Deny, moved to while the new page was still loading (seen from the webview host's own document), the note box with its text and caret, also what was typed in it while the new page was loading, and Enter on Deny, which reaches the stand-in as `deny`. With the card another request's before the load, the keyboard is on no control and Enter answers nothing. In the activity bar it stays there, and it is on no control once the page has it back. Last, a question's Other box with its text. |
| `deny-note-kept-page-load` | An open Deny with note box is still open, with its text, after Reload with the keyboard in the message box and in the activity bar, and the keyboard is not moved into the card (SA-550). With the keyboard in the box and the page made to find no new page waiting, the text, keyboard and caret come back too. Cancelled, the box stays closed, and another request's card does not get the note. The note that came back is sent with the deny. |
| `card-focus-note-own-session` | A tab closed with the keyboard in its card's note box leaves the keyboard to no other session (SA-551). The other session's tab has a card with the same request id, and its page was loaded again with the keyboard in the activity bar, so it first gets the keyboard when the tab closes: it is on no control, the note box is closed, and Enter answers nothing. What was typed is not in the storage the tabs share. |
| `card-focus-kept-question` | The same on a `three questions` card: Next, the pager's Next question, Skip, and Send answers with every question answered. Another question card in its place does not get the keyboard. Enter on Send answers after a redraw sends the answers. |
| `card-focus-kept-edit-and-plan` | The same for View diff and Edit, then allow on an Edit card, and for a plan card's Approve and ask me, its code block and that block's copy button. Allow with my edits drawn where Edit, then allow was does not get the keyboard. |
| `ask-two-questions-order` | A `two questions` turn (SA-227). The page's texts and question cards are read top to bottom, hidden ones left out. While card 1 waits, past the log's re-read, text 1 is right above it and it is last. While card 2 waits, both as it shows and again 3 s later, the page reads text 1, question 1 with its answer (`Blue`), text 2, then card 2 right below text 2 and last, with each question shown once; by then card 1 is in the logged conversation. After the turn ends, it all reads in turn order in the logged conversation, both answers included, ending with `Done: Blue, Hall.`, and nothing is left pending. |
| `permission-allow-for-session` | A card with suggestions offers Allow for this session and says what it grants; the stand-in gets the grants with `destination: "session"` only, the picker follows to Accept edits, and a second turn runs the command without asking or a restart. After End chat the picker stays on Accept edits, marked "(last used)", and the next chat starts with `--permission-mode acceptEdits`. |
| `permission-always-allow` | The same card offers Always allow in settings.local.json: its label names the file, the card shows the exact rule (`Bash(echo *)`), and the tooltip names the rule and the file and mentions git status. Clicking it sends the stand-in only that rule, with `destination: "localSettings"` as offered (no mode switch, so the picker stays on Ask me), the stand-in notes a `settings-write`, and the card says "Allowed and saved to .claude/settings.local.json: Bash(echo *)". |
| `start-mode-setting` | With `claudeSessions.chatPermissionMode` set to `auto` in settings.json, a newly opened transcript's picker starts on Auto, the stand-in is started with `--permission-mode auto`, and after the turn the picker still says Auto with no fallback notice. Picking Plan in the picker leaves the setting at `auto`. The setting is removed at the end. |
| `chat-starts-on-last-used` | A session whose log last records Auto, Haiku and High: before any chat, the top bar shows Auto right after the model, its tooltip naming it the mode the session last ran in. The pickers start on Auto, Haiku and High, each marked "(last used)", and Default can be picked over the model. Low is picked for the effort, and the stand-in is started with `--permission-mode auto`, `--model claude-haiku-5-5` and `--effort low`. After the turn, the top bar's tooltip names Auto as the running chat's mode. |
| `mode-pick-then-send-at-once` | Plan is picked and the message sent with Enter in one go inside the page, before the extension can answer the pick: the chip shows Plan at once, the stand-in is started with `--permission-mode plan`, and the picker still says Plan after the turn. |
| `start-mode-unavailable` | The same setting on a session whose stand-in refuses Auto (`no auto mode`): it is started with `--permission-mode auto`, records `mode-refused`, the picker falls back to Ask me, and the chat says Claude Code started in the "Ask me" mode, not the "Auto" mode, naming them as the picker does. The setting is removed at the end. |
| `settings-from-sidebar-menu` | The Sessions view's … menu ends with a group of its own after the filters: Settings, then Permission Mode for New Chats…. Settings opens the Settings editor searching `@ext:rellik92j.sessionsai`, listing SessionsAI's settings; Escape closes it. |
| `new-chat-mode-from-sidebar-menu` | With `claudeSessions.chatPermissionMode` unset, the … menu's Permission Mode for New Chats… lists Claude Code's settings (marked current, the row Enter picks, its detail naming the mode Claude Code's settings give or saying none sets one), then Ask me, Accept edits, Plan, Auto and Decline prompts. Picking Accept edits writes it to the user settings.json; opened again, the picker marks it. A new session from the sidebar's New Session, Chat Here button then starts with its picker on Accept edits, and the stand-in with `--permission-mode acceptEdits`. The setting is removed at the end. |
| `plan-approve-auto` | Chat here, the picker set to Plan, then a `plan card` message: the plan card offers Approve and use Auto, Approve and accept edits and Approve and ask me (Ask me the main button, as the picker was on Ask me before Plan) and Keep planning. While the card waits, the logged call's plan card is in the transcript's conversation but hidden (SA-228). Approve and use Auto sends the stand-in one `setMode` `auto` grant for the session; the picker shows Auto and the card says "Plan approved: Claude goes on in Auto". Once the turn ends, the logged plan card shows, saying Plan approved. The next message runs in the same process (one `start`, with `--permission-mode plan`), the picker stays on Auto, and no fallback notice shows. |
| `plan-approve-accept-edits` | The same with the picker set to Accept edits before Plan: Approve and accept edits is the main button, and pressing it sends a `setMode` `acceptEdits` grant; the picker and the card show Accept edits, through the next turn, in the same process. |
| `close-tab-mid-reply` | Closing the transcript tab during the reply lets it finish (no interrupt, whole reply in the log), then stdin closes and the process exits. |
| `reopen-tab-mid-reply` | Closing the transcript tab during the reply, then opening the session again from the sidebar: the new tab shows the ended chat finishing its reply (the bar says Claude is finishing, Stop shows, Send reads Queue, the reply's first line is in the pending part). Stop there interrupts it, the process exits, and the bar goes back to the usual one (Send, no Stop). |
| `resume-while-replying-wait` | Right-click the session in the sidebar, Resume Session: the "still replying" modal shows; Wait for the Reply lets the reply finish, the process exits, and only then does the terminal start. |
| `resume-wait-then-message` | The same, with a message sent in the tab once Resume waits (SA-619). There is never a second process on the session, one terminal opens, and the message is in one place: answered here before the terminal opens, with no second question, or back in the box. |
| `resume-while-replying-stop` | The same modal: Space presses Keep Chatting and the reply runs on. Asked again, Stop It Now interrupts the reply, the process exits, then the terminal starts. |
| `waiting-message-enter` | End chat mid-reply, then send with Enter: the box empties, the message shows below the reply (checked by DOM order) with the "waits for the previous reply to finish" pill, and the bar says it starts a new chat after it. A second message makes it "Your 2 messages…". Once the reply ends and the process exits, one new chat gets both, in order, and the pills go. |
| `waiting-message-rc` | End chat mid-reply and send a message, so it waits; then `/rc`: the box keeps `/rc`, a notice below the waiting message says Remote Control needs a running chat here, and nothing asks the ended chat for Remote Control. The message still starts the new chat, and the notice goes with the wait. |
| `rc-while-finishing` | End chat mid-reply, then `/rc` with nothing waiting: the box empties at once and the line under the bar says "Turning on Remote Control…" while the reply finishes; nothing asks the ended chat. Text typed meanwhile stays in the box. Once the process exits, a new chat starts with no turn and takes Remote Control, and the link shows. |
| `rc-while-finishing-resume-wait` | End chat mid-reply, `/rc` (turning on), then the top bar's Resume with Wait for the Reply: `/rc` comes back to the box and stops showing as turning on. The reply finishes, the process exits, the terminal starts, and no new chat starts next to it or asks for Remote Control. |
| `rc-then-message-while-finishing` | End chat mid-reply, `/rc` (turning on), then a message, which waits: it still shows as turning on, nothing comes back to the box and no notice shows. A second `/rc` is taken and ignored, with no notice either. Once the process exits, one new chat gets the message and is asked for Remote Control once, and the link shows. |
| `rc-terminal-show-terminal` | Resume Session from the sidebar, then Chat here and `/rc` in the transcript: the notice says the session is open in a terminal and has a Show Terminal button. With the keyboard in the transcript, Show Terminal gives it to the terminal and the notice stays. `exit` in the terminal closes it; Show Terminal then changes the notice to "That terminal has closed…" with no button, and no chat process starts. |
| `clear-refused` | `/clear` in Chat here with no chat running: the box keeps `/clear`, a notice says it isn't sent from here and has a Continue in new session button, and no chat process starts. A message then goes as usual and takes the notice away. `/reset` with the chat running is refused the same way, and no `/clear`-like turn reaches the stand-in. The notice's button, whose tooltip names Chat here, starts a new session (no `--resume`) in a new Chat here tab whose first turn is a handoff naming this session, and opens no terminal. |
| `slash-menu-keyboard` | After one turn (so its `init` has listed the stand-in's commands), `/` in the empty box opens the `/` menu with the box keeping the keyboard (`aria-expanded`): `/rc` first and `/clear` once, tagged Chat here, then `/e2e-skill` tagged skill, `/e2e-command` command and `/color` terminal. `e2e` typed leaves `/e2e-skill` and `/e2e-command`, the first active. ArrowDown moves and wraps, ArrowUp moves back, `aria-activedescendant` names the active row, and Enter puts `/e2e-command ` in the box. Escape on `/co` closes the menu and leaves the box as it was, and typing on keeps it closed. `/cont` and Tab put `/context ` in the box. Nothing is sent. |
| `slash-menu-click` | After one turn, `/comp` and a click on the `/compact` row put `/compact ` in the box, close the menu, and leave the keyboard in the box. `/e2e-skill` typed out in full with the menu open goes with one Enter, as a turn. |
| `slash-menu-mid-message` | After one turn, `Please use /` opens the `/` menu with the skills and the folder's own command (`/e2e-skill-notes`, `/e2e-skill` tagged skill, `/e2e-command` tagged command, which the `initialize` reply lists without `builtin`; no Chat here, built-in command or terminal rows). ArrowDown and Enter put `Please use /e2e-skill ` in the box with the cursor at its end; `then /co` after it lists `/e2e-command` only (not `/compact`, `/context` or `/color`), and Enter gives `Please use /e2e-skill then /e2e-command `; `and /compa` after that opens nothing. `/e2e-skill-no` typed at the end of `Use ` with `next line` below, and Enter, gives `Use /e2e-skill-notes \nnext line` with the cursor before the line break, so `now` typed next lands on the first line. A `/e2e-skill` typed in front of ` on this file` on a second line opens it, and Tab gives `First line.\n/e2e-skill on this file` with the cursor after the name and its space. Escape on a later `/e2` closes it and typing on keeps it closed. Nothing is sent until Enter on the closed menu sends the message as it stands. |
| `slash-menu-not-in-path` | After one turn, `see src/e2e`, `http://e2e`, `./e2e` and `x//e2e` open no menu. `/e2e` at the start of the box opens it, and a second `/` (`/e2e/notes`) closes it. |
| `slash-menu-details` | The chat sends `initialize` as the process starts, and the stand-in's reply gives each row Claude Code's description and argument hint: `/e2e-command` shows "Synthetic command that greets someone." and `<name>`, its tooltip names `/greet`, a row with an empty hint shows none, and the terminal `/color` keeps its note in the tooltip. `/gre` finds `/e2e-command` by its alias alone and says so; Tab puts `/e2e-command ` in the box with nothing sent, and `/greet` typed out in full goes with one Enter, as typed. |
| `slash-menu-unseen-folder` | A session logged in a folder no chat has listed commands in (`unseen-probe` in the work folder, with the stand-in's two skills as skill folders; inside the workspace folder, so its sidebar group starts expanded). Opening its tab and Chat here start no probe. `/` opens the menu at once; within 10 s the probe's reply gives it `/e2e-skill` tagged skill and `/e2e-command` tagged command, with their descriptions, after Chat here's own, and the "Not yet confirmed for this folder" line goes. One `commands-probe-start`, in that folder, with `--no-session-persistence` and no `--resume`; the probe was sent nothing but `initialize`, exits, wrote no session log, and no chat process started. A `/` again starts no second probe. |
| `slash-menu-probe-fails` | The same in `unseen-probe-fails`, with the stand-in told to fail (`e2e-commands-probe-fail`): `/` opens the menu marked "Not yet confirmed for this folder"; the probe exits with code 1, and the menu stays open, still marked, Chat here's own commands first, with no other folder's project skill. The chat shows no error and no chat process starts. A `/` again does not try again. The file is removed in a `finally`. |
| `slash-menu-new-session` | With a skill folder under the sandbox's `CLAUDE_CONFIG_DIR/skills` and a plugin installed under `CLAUDE_CONFIG_DIR/plugins` (one skill, one command; both removed afterwards): when an earlier scenario's `/` has already probed the work folder in this window, Developer: Restart Extension Host first, since the probe runs once per folder per window. Then the sidebar's New Session, Chat Here (Claude Code), and `/e2e` before the first message: exactly one probe starts, in the work folder, and exits; `/e2e-plugin:e2e-plugin-skill` (only in the probe's reply) shows tagged skill with its description, `/e2e-plugin:e2e-plugin-cmd` tagged command, `/e2e-skill` tagged skill and `/e2e-command`, with no "not yet confirmed" line. No chat process starts and no session log is written. |
| `slash-menu-skill-added` | In `unseen-skill-added`, whose `.mcp.json` names a server `e2e-docs`, one turn stores the folder's list, with that server's prompt `/mcp__e2e-docs__summarize`; the tab closes and its chat exits, and a skill folder `e2e-skill-late` is added. The session's tab again, Chat here, then `/e2e` before any message: the menu opens at once with the stored list (`/e2e-skill`) and no "not yet confirmed" line, and one probe in the folder adds `/e2e-skill-late` (tagged skill, its SKILL.md description) to the open menu, with the box unchanged. The MCP prompt, shown from the stored list with the description its server gave (from the `commands_changed` event the first chat's process sent, since Claude Code's `initialize` reply comes before the MCP server connects), is still there after the probe with that description, though the probe does not list it. No chat process starts. A `/` again starts no second probe. The stand-in's probe lists a skill folder it does not already name; its chats' `init` lists a prompt per server in the folder's `.mcp.json`, which its probe and its `initialize` reply do not; a `commands_changed` event after that reply gives each its description under its display name. |
| `slash-menu-mcp-prompt-with-slash` | SA-403. In `unseen-mcp-slash`, whose `.mcp.json` server `e2e-docs` has `e2ePrompts: ["summarize", "lookup/page"]` (the stand-in's own key: one prompt per name, kept as it is), one turn lists the prompts. Then `/mcp__e2e-docs__look` shows `/mcp__e2e-docs__lookup/page` with its description and not `/mcp__e2e-docs__summarize`; typing on past the `/` (`up/pa`) keeps the menu open on that row. Tab puts `/mcp__e2e-docs__lookup/page ` in the box and sends nothing; Enter sends it with that text. |
| `chat-editor-context` | SA-345. Turns `chatEditorContext` on (it is off in the sandbox) and writes `editor-context-demo.js` to the work folder. Opens it with Quick Open, clicks line 2, and Home, Shift+Down, Shift+Down select lines 2 and 3 (ending at the start of line 4). Back on the transcript tab, the chip above the box reads `editor-context-demo.js:2-3`. The turn's text is the typed text then the `<ide_selection>` block with the two lines, and the logged bubble shows the chip and no block text. The chip's × hides it, the next message goes as typed, and the chip is back after it. The setting goes off and the file is removed afterwards. |
| `mention-menu-keyboard` | With `mention-notes.md` and `mention docs/spaced name.txt` written to the work folder, `Read @ment` opens the `@` menu with the box keeping the keyboard (`aria-expanded`, `aria-controls`): `mention docs/` first, then `mention-notes.md`, then the file in the folder. `@"mention docs/spa` (typed after `@"`, since a space ends an unquoted mention) leaves that file, and Enter puts `@"mention docs/spaced name.txt" ` in the box, quoted for its space. ArrowDown moves and Tab picks `@mention-notes.md `. Escape on `@men` closes the menu and typing on keeps it closed; `me@mention` (inside a word) opens nothing, and nothing is sent. Picking at the end of a line with more lines below (`Read @mention-no` / `next line`) puts the space before the line break and leaves the cursor on that line, so typing `now` follows the mention. The message ending in `@mention-notes.md` typed out in full, with the menu open on it, goes with one Enter, and the turn's text has both mentions as picked. |
| `mention-menu-new-session` | The sidebar's New Session, Chat Here (Claude Code) button opens a new session's tab in the work folder; `@notes` at the very start of its box offers `mention-notes.md`, and a click on the row puts `@mention-notes.md ` in the box, closes the menu and leaves the keyboard in the box. No stand-in starts. |
| `new-session-chat-sidebar` | The sidebar's New Session, Chat Here (Claude Code) button opens a tab titled New session in the one workspace folder, with no picker: no top-bar actions, no ⌄ menu, no Remote Control, the chat bar showing, and the line under the box saying the first message starts a new session. Nothing starts until a message is sent. Picking Accept edits and sending starts one stand-in with no `--resume`, `--permission-mode acceptEdits` and Chat here's other flags. Its init names the session: the tab becomes that session's (its page keyed by the new id, titled by the first prompt, with Resume and Remote Control back), the reply lands in the log, the picker still says Accept edits, the sidebar lists a card for it, and exactly one new session log exists. |
| `new-session-chat-three-turns` | A new session from the sidebar's button, over three turns whose prompts all have `unlogged replay` in them: a slow reply, a `long tool` turn from a message that starts with `/e2e-skill`, and, after Accept edits is picked, a third turn in a restarted stand-in that resumes the new session. After each turn, once its log is read, no prompt is left in the pending part and every prompt so far shows exactly once (SA-195). |
| `chat-resume-refused` | SA-809. The session's log is moved out of the sandbox's `projects` folder while its tab is open, then a message is sent: the stand-in refuses the resume (`resume-refused`), as Claude Code does. The message is back in the box, the tab shows the reason once with no exit code, and nothing starts by itself. With the log put back, Send runs the message once. |
| `new-session-chat-palette-close` | The same command from the palette, text typed but not sent, then the tab closed: no stand-in starts and no session log is written. |
| `new-session-chat-model` | The same command from the palette: the model picker shows a disabled Default, named for the model Claude Code says it starts on (Claude Stand In (Claude Code default)). Picking Haiku and sending starts one stand-in with no `--resume` and `--model haiku`, with no `set_model`; the first reply in the new session's log is on `claude-haiku-stand-in`, and once the tab is the session's the picker still says Haiku. |
| `claude-settings-new-session` | With the work folder's `.claude/settings.json` setting `defaultMode` `acceptEdits`, `model` `haiku` and `effortLevel` `low` (removed at the end): New Session, Chat Here from the palette shows, before any message, the mode chip on Accept edits, the model chip on Haiku and the effort chip on Low, each marked "(Claude Code default)" in its tooltip and as the checked entry of its open list, and the mode's tooltip naming the file. Sending starts one stand-in with none of `--permission-mode`, `--model` and `--effort`; once the tab is the session's, the picker still says Accept edits and the log's reply is on `claude-haiku-stand-in` at `"effort":"low"`. |
| `claude-settings-continue` | The same settings file, and Chat here on an existing session: the same three pickers before the first message, and the stand-in starts with none of the three flags. After the turn the picker still says Accept edits. Picking Plan takes the "(Claude Code default)" mark away, and the next message restarts the stand-in with `--permission-mode plan`. |
| `claude-settings-per-model-effort` | Project settings with a top-level `effortLevel` of low and a `modelSettings` entry giving `claude-opus-5-6` high, on the settings model `opus`. Before any message the effort chip reads High (Claude Code default), and its tooltip names the modelSettings entry. Picking Haiku on the model chip changes it to Low; picking Opus again, back to High. A level picked on the effort chip (Medium) stays when the model changes. |
| `claude-user-effort-older-models-only` | User settings with only a top-level `effortLevel` of low, and project settings giving the model `claude-opus-4-6`. Before any message the effort chip reads Low (Claude Code default), and its tooltip names `~/.claude/settings.json`. Picking Opus (a newer model, which Claude Code starts at its own default) changes it to Medium (Claude Code default), the level the stand-in reports for it, and the tooltip says the top-level level counts only for older models. |
| `claude-effort-default-names-model-level` | User settings with only a top-level `effortLevel` of low, and no project settings (SA-266). On the session's `claude-stand-in`, the effort chip reads Medium, Medium (Claude Code default) in its tooltip and as the list's first entry, and the tooltip says it is the model's own default as Claude Code reports it and that the top-level Low counts only for older models. A probe, if one ran, had no `--resume`, ran in a `sessionsai-defaults-` folder that is gone afterwards, was sent nothing but `get_settings`, wrote no session log, and no chat process started. |
| `claude-effort-default-unknown` | The same user settings, project settings giving the model `claude-nodefault-stand-in`, and `e2e-defaults-probe-fail`: the probe for that model fails, and the chip and the list's first entry read Default (Claude Nodefault Stand In's own default). The tooltip says Claude Code has not said which level that is, and that the top-level Low counts only for older models, and never reads only "Whatever your Claude Code settings say". |
| `claude-managed-effort-pick-overrides` | A managed file giving `claude-opus-5-6` an `effortLevel` of low and a `maxEffortLevel` of xhigh (removed at the end), and project settings with the model `opus` and `effortLevel` high (SA-475). Before any message the effort chip reads Low (managed settings), its tooltip says a level picked here overrides it, up to Extra high, and only Max is greyed out. High can be picked and is shown, with Default still listed as Low (managed settings), and picking Default goes back to it. On Haiku, which the managed file does not name, the chip reads High (Claude Code default) and nothing is greyed out; Medium picked there stays on Opus, and the first message starts the stand-in with `--model opus --effort medium`. |
| `claude-effort-stays-across-model-change` | A managed file giving `opus` an `effortLevel` of low (removed at the end), project settings with the model `haiku` and `effortLevel` medium, and a session last on Haiku at High (SA-478). The effort chip starts on High (last used), and the stand-in is started with `--effort high`. Picking Opus on the running chat restarts nothing: the chip stays on High, with Default listed as Low (managed settings). Picking Default shows Low (managed settings) and ends the process, and the next message starts one with `--model opus` and no `--effort`. |
| `claude-effort-follows-terminal-after-exit` | Project settings with the model `haiku` and `effortLevel` medium, and a session last on Haiku at High (SA-478). A turn started with `--effort high`, then Plan picked while idle, which ends the process. Continue in terminal passes `--effort high`; a turn at Low is added to the log while the session is out, and Back to chat here brings it back. The effort chip reads Low (last used), the mode picker is still on Plan, and the next message starts the stand-in with `--effort low`. |
| `claude-exited-chat-follows-other-writer` | The same settings and session (SA-478). A turn started with `--effort high` has its stand-in killed mid-reply, and the tab says Claude Code stopped in the middle of the turn. A turn at Low is added to the log, as another window's would be: the effort chip reads Low (last used) and the error stays. The next message starts the stand-in with `--effort low`, and the error goes. With that process up and idle, a turn at Max is added: the chip stays on Low until Plan is picked, which ends the process, then reads Max (last used), and the next message starts the stand-in with `--effort max`. |
| `claude-managed-from-claude-code` | `e2e-policy-settings.json` giving `model` `sonnet` and `effortLevel` `low`, and a managed drop-in giving `effortLevel` `high` (SA-192, both removed at the end), on a session seeded on `claude-sonnet-5-6`: a probe with no `--model` runs, the effort chip ends on Low (managed settings) with a tooltip saying a pick overrides it, and the model chip on Sonnet (Claude Code default). Claude Code's report wins over the drop-in. |
| `new-session-model-default-names-account-model` | New Session in a chat tab from the palette, with no settings model (SA-266): the model chip reads Claude Stand In, its tooltip says no settings file names a model so Claude Code starts on the account's default, which it reports as `claude-stand-in`; the list's Default entry is disabled, shown, and reads Claude Stand In (Claude Code default) with `claude-stand-in` beside it. Sending starts the stand-in with no `--resume` and no `--model`. |
| `claude-user-settings-new-session` | With the user's settings (`<CLAUDE_CONFIG_DIR>/settings.json`, removed at the end) setting `defaultMode` `auto` and no project settings: New Session, Chat Here from the sidebar's title button shows, before any message, the mode picker on "Auto (Claude Code default)" with a tooltip naming `~/.claude/settings.json`. Sending starts one stand-in with no `--permission-mode`; once the tab is the session's, the picker still says "Auto (Claude Code default)". |
| `claude-user-settings-auto-refused` | The same user settings, and Chat here on an existing session whose stand-in refuses Auto ("no auto mode"): the picker shows "Auto (Claude Code default)" before the first message, its tooltip naming `~/.claude/settings.json`; the stand-in starts with no `--permission-mode` and runs in default, and the picker falls back to "Ask me (Claude Code default)" while the chat says it started in "Ask me", not the "Auto" mode its settings files give. The tooltip then says Claude Code reports this mode and names no settings file. |
| `model-picker` | Before any chat the model picker shows the log's model (`claude-stand-in`) and then Opus, Sonnet, Haiku and Fable; the first chat starts with no `--model`. Picking Sonnet between turns sends `set_model` at once (the chip reads Sonnet, "Model: Sonnet" to a screen reader, and its tooltip names `claude-sonnet-stand-in`) and the next reply in the log is on it, with no restart. Haiku picked during a turn reaches the stand-in only after that turn ends. After End chat, the next chat starts with `--model haiku` and the picker says Haiku. |
| `new-session-chat-effort` | The same command from the palette: the effort picker shows Default with no level marked. Picking max and sending starts one stand-in with no `--resume` and `--effort max`, with no `apply_flag_settings`; the first reply in the new session's log has `"effort":"max"`, and once the tab is the session's the picker still says max. |
| `effort-picker` | Before any chat the effort picker lists Default, named Medium (Claude Code default) once the defaults probe has answered for the session's model (SA-266), then Low, Medium, High, Extra high (`xhigh`) and Max; the first chat starts with no `--effort`. Picking High between turns sends `apply_flag_settings` at once and the next reply in the log has `"effort":"high"`, with no restart, after which the list and the tooltip mark High as last used while the chip reads High alone. Low picked during a turn reaches the stand-in only after that turn ends. After End chat, the next chat resumes with `--effort low`. Default then sends no request: that process exits between turns, and the next message resumes with no `--effort`. |
| `picker-escape-opens-no-tooltip` | The effort list, opened with a click twice and then with Space, closed each time with Escape: the focus is back on the chip, and no tooltip opens on it after the hover delay (SA-303). Shift+Tab to the model chip still opens its tooltip, and moving that chip 40 px with no scroll closes it. |
| `effort-default-returns-to-settings` | Project settings with `effortLevel` low and nothing else. The first chat starts with no `--effort` and its reply runs at low. High picked between turns reaches the process, and the next reply runs at high. Default then closes the process, and the next message resumes with no `--effort` and its reply runs at low again, never the stand-in's `medium` for `effortLevel: null`. Two `claude` processes in all. |
| `chat-pickers-keyboard` | The three chips sit on one line, each under 200 px wide. Enter on the mode chip opens its list (`aria-expanded`, a listbox named Permission mode) with the focus on Ask me; ArrowDown and Enter pick Accept edits, close the list and put the focus back on the chip, which reads "Permission mode: Accept edits" to a screen reader. ArrowDown opens the model list on the log's model, and two more and Enter pick Sonnet. Space opens the effort list, Escape closes it with nothing picked and the focus on the chip; End, Home, ArrowDown and Enter pick Low. Enter opens it again and Tab closes it with nothing picked, the focus out of the list and not lost. ArrowDown opens the mode list, and a queued message's Edit putting its text back in the box with the focus (the `chatRestore` the extension sends, posted to the page) closes the list, with the box focused and the chip's `aria-expanded` false. A click on the mode chip opens its list and a click outside closes it. The first message then starts the stand-in with `--permission-mode acceptEdits`, `--model sonnet` and `--effort low`. |
| `chat-picker-unlisted-mode` | Project settings giving `permissions.defaultMode: "dontAsk"`, a mode the picker has no entry for. Before any message the mode chip reads dontAsk ("Permission mode: dontAsk"), its tooltip "dontAsk (Claude Code default)". In its list dontAsk is checked, disabled (`aria-disabled`, greyed out) and every other mode can be picked; Home and End skip it, and a click on it picks nothing and leaves the list open. Picking Plan takes dontAsk out of the list. No message is sent. |
| `chat-layout-wide` | The message box set to 700 px wide (its container queries go by its own width, as a split editor would), after one reply sent with Enter. The three chips are inside the box on one row with Send and ⌃, left of Send, below the text, which keeps the box's width; each shows its name and ▾, none cut, and Send its label. The status row is above the box, one line, the state then Remote Control and End chat, with the state's text as its tooltip; nothing spills out of the box. Tab from the text reaches the permission chip. The effort list opens above the box from its chip's left edge, and the Send ⌃ menu and the `/` menu open above the box, inside its edges. |
| `chat-layout-narrow` | With another target picked and no chat running, the chips and the status row hide and the text and Send share one row. Back on Chat here, after one reply: at 480 px the chips drop their ▾ and keep their names, Send its label; at 320 px the chips and Send show their icon only (Send still named Send), all still one row inside the box, the status row one line, nothing spilling out, and each chip's accessible name and tooltip keep its value. The model list still opens above the box at 320 px. |
| `chat-status-icon-buttons` | After one reply, Remote Control and End chat are found in the status row by their accessible names, show no text, are under 40 px wide, and have tooltips that say what they do (Remote Control `aria-pressed` false). End chat, pressed by its name, closes the stand-in's stdin and hides. |
| `waiting-message-queue-button` | While the ended chat finishes, the Send button reads Queue; sending with it waits and goes to the new chat as above. |
| `waiting-message-stop` | Stop on the finishing reply with a message waiting: the reply is interrupted and the message goes to a new chat at once: its turn starts under 2.5 s after Stop, where waiting for the rest of the reply (about 4 s) would take longer. |
| `waiting-message-after-reply-before-exit` | The stand-in lingers after its reply ends. In that gap the bar has stopped saying "finishing"; a message sent then shows as waiting, the bar says "Your message starts a new chat once the ended one has stopped…", the Send button reads Queue, and the message goes to a new chat once the process has exited. |
| `waiting-message-below-denied-card` | End chat at an open permission card, then send: the card shows as denied with no Allow/Deny buttons, the waiting message sits below it, and it goes to a new chat after the reply. |
| `waiting-message-tab-closed` | Close the tab with a message waiting: the reply finishes, and no new chat starts. |
| `waiting-message-{sidebar,topbar}-{resume,open-chat}-{wait,stop}` | With a message waiting, Resume Session or Open in Claude Code Chat, from the sidebar's right-click menu or the transcript's top bar, then Wait for the Reply or Stop It Now in the modal: the message goes back to the box, no new chat starts, and the terminal (or the Claude Code chat stub) opens only after the process has exited. Eight scenarios. |
| `queued-not-waiting` | A second message in a chat that was not ended shows the usual "queued" pill, not the waiting one, and goes to the same process. |
| `send-before-taken-kept-and-queued` | The page's `sent` (and `sendFailed`) messages are held back (`holdSent`, `releaseSent`: the page's own `postMessage` stands in for the built-in one the webview host hands messages on with, since a listener of the scenario's own would run after the page's), so the gap between a send and the page hearing it was taken lasts as long as a step needs (SA-265). Chat here's first message, taken but not yet heard: the box still holds it, and Enter on it again queues nothing and shows no note. Text typed in the gap, not sent, stays in the box when the first is taken. That text sent, and a third with Enter before it is taken: the third leaves the box for a queued bubble in `#chat-unsent`, with the note "Queued. Sends once the message before it is taken.", nothing more is sent, and text typed after it stays in the box. Once the second is taken the third goes as it was at Enter (SA-703), and the bubble and the note go. The stand-in gets the three turns once each, in order, and never the draft. |
| `send-before-taken-refused-and-stopped` | With `/clear`'s `sendFailed` held, a message with an image is queued behind it and a draft typed: once refused, the box holds `/clear`, the message and the draft, with the image, and the note says so. Then, behind a held reply, one message the extension has queued (its `sent` held) and one waiting in the page: Stop brings both back, in order, before the draft, and neither is sent (SA-703). |
| `copilot-send-before-taken` | A Copilot CLI tab, the first message's `sent` held: three more are sent and show as queued bubbles. Remove drops one, Edit puts one back in the box before the draft typed there, and once the first is taken only the one left goes. The stand-in gets two turns (SA-703). |
| `send-before-taken-restore-and-quote-not-resent` | With `sent` held (`holdSent`), the page itself puts text in the box before it hears a send was taken (SA-275). A `chatRestore` posted in the page: the box then holds only the restored text, and still does once the first is taken, with no note. Quote in reply on the seeded reply while the second is held: the box holds only the quote, then and after. The seeded reply is scrolled a third of the way down the window first, since the replies streamed in below can have pushed it above the window, and Quote in reply, fixed under the selection, with it (SA-466). Each goes with Enter, and the stand-in gets the four turns once each, in order. Then `/clear` with its `sendFailed` held and a restore landing meanwhile: once refused, the box holds the restored text, then `/clear`. |
| `send-to-cli-before-taken-not-queued` | Target the Claude Code CLI, hold `sent`, and send: the terminal stub runs once. Enter on new text before the page hears the first went: nothing is queued, the text stays, and the note reads "Not sent, as the message before it is still on its way to Claude Code CLI." with no "Sends once". Once the first is taken (`closeTranscriptOnResume` is off in the sandbox, so the tab stays), the text is still in the box, the note is gone, and the terminal was started only once. The box goes back to Chat here at the end. |
| `terminal-round-trip` | With the terminal stub staying up (`withTerminalStayingUp`): a turn in Chat here, text typed in the box, then the ⌃ menu's Continue in terminal (SA-218). No modal asks, the chat process exits before the stub starts with `--resume <id>`, the box keeps the text, a terminal tab opens in the editor group right of the transcript's (SA-219) and has the keyboard, and the notice says the session is open in a terminal with Show Terminal and Back to chat here. Enter while out leaves the text in the box and starts no chat. Back to chat here types `/exit` into the stub, which exits; the notice goes, Chat here is picked with the keyboard in the box, the terminal tab closes, and Enter sends the kept text in a new chat started with `--resume`. Then out again, with the terminal moved into the panel (Terminal: Move Terminal into Panel): with the keyboard back in the box, Show Terminal gives it to the terminal in the panel, and Back to chat here types `/exit` there and brings the session back. |
| `terminal-round-trip-busy-exit-when-done` | The same, with the stub's registry file rewritten to `busy`: Back to chat here asks, and Exit When Done types nothing into the terminal while it is busy. Rewritten to `idle`, `/exit` goes, the stub exits, and the session is back in Chat here. |
| `terminal-round-trip-closed-by-hand` | The same, out in the terminal: Show Terminal gives it the keyboard and the notice stays. Closing the terminal's tab with its close button brings the session back to Chat here with no note and nothing typed into the terminal, and a message then gets its reply. |
| `queued-edit` | Two messages queued behind a running reply (a `slowly` one, so every check below ends inside it), the first with a pasted image. Edit on the first takes it out of the queue: its text and image come back to the box, which takes the keyboard, and the second stays queued. The reply runs to its end with no interrupt, the second message is the next turn, and the first is never sent. Sent again changed, it goes with its image, to the same process. |
| `queued-remove` | Two messages queued behind a running reply, the first with an image. Remove on the first drops it: nothing comes back to the box, the second stays queued and the bar counts one. The reply runs to its end with no interrupt, the next turn is the second message, and the removed one is never sent. |
| `queued-remove-mid-line` | Two messages queued behind a running reply. A real mouse press on the first one's Remove goes down, waits until a streamed line changes the pending part, then comes up (SA-377). The press went down on Remove and its click reaches Remove, so the first leaves the queue and the second stays. The reply runs to its end, the next turn is the second message, and the removed one is never sent. Before SA-377 the line redrew the queued bubble too, the click went nowhere, and the message stayed queued. |
| `image-read-after-enter` | The page's reads of pasted images are held back (`holdReads`, `releaseReads`, over `FileReader`), so Enter comes before an image is read (SA-763). Nothing goes: the message waits as a queued bubble, with a note, and an image pasted after Enter stays in the box for the next message. Once read, each goes with its own message. The same behind a send not taken yet (`holdSent`): once that one is taken, the message still waits for its image. A read that fails puts the message, and one queued behind it, back in the box unsent, with a note. Behind a send not taken yet, alone and with another message queued between, that note stays once those are taken; sent again, the message goes and the note with it. |
| `paste-text-beside-image` | Excel's cells on the real clipboard as Excel puts them, text (`a<tab>b` / `1<tab>2`), HTML and a picture, all at once (`setClipboard`, in VS Code's main process). Ctrl+V in the box, after Chat here: the paste carries the text and a PNG, the box holds the cells as text with their tab and line break, and no thumbnail or note shows. Then a picture alone on the clipboard: Ctrl+V attaches it as a thumbnail and leaves the text as it was. |
| `paste-plain-text-menu` | The same three formats on the clipboard. Right-click in the box: its menu has Paste as Plain Text right after VS Code's Paste. Into the empty box it puts the cells as text, Send comes on and the box grows; over a selected word it replaces the word, with the cursor after the text. No thumbnail either time. A right-click on a logged prompt, and on the session's sidebar card (which has Resume Session), offer no Paste as Plain Text, and the Command Palette, typed `SessionsAI: P`, lists Permission Mode for New Chats and not it. |
| `send-now-hides-edit-remove` | Two messages queued behind a running text reply, each with Send now, Edit and Remove, and Send now's tooltip says that with no tool call running it runs as its own turn once the reply ends. Send now on the first: its bubble says "sent, reaches Claude after the running tool" and has no buttons, the second keeps all three, and the bar counts one queued. The reply runs to its end with no interrupt; the sent message is the next turn, ahead of the second, in the same process, and it shows once. |
| `send-now-two-run-as-one-turn` | Two messages queued behind a running text reply, and Send now on the second, then on the first (SA-529). The stand-in runs the two as one turn, in the order they reached it, as Claude Code does. When that turn ends the chat is idle at once, without the 10 s wait for another turn. Each message shows once, from the log, and neither comes back to the box. |
| `message-behind-own-turn-comes-back` | A `behind a task notification` message (SA-533): the stand-in runs a turn of its own first, and the message shows in the chat while the bar says working. Released, the process exits with code 1. The message is back in the box, shows no more in the chat and is not in the log, and the chat says Claude Code stopped in the middle of the turn. |
| `message-never-began-comes-back` | A `never begins a turn` message (SA-576): the stand-in says nothing more, and the message shows in the chat while the bar says working. Resume from the sidebar and Stop It Now: stdin closes, the process doesn't exit and is killed after its 3 s. The message is back in the box, shows no more in the chat and is not in the log, the session opens in the terminal, and nothing sends the message again. |
| `message-taken-in-by-own-turn-shows-once` | A `during a task notification` message (SA-534): the stand-in runs a turn of its own with a held tool call, and the message shows in the chat while the bar says working. Released, that turn takes the message in at the tool result and ends. The chat is idle without the 10 s wait for another turn. The message shows once, from the log, with the "sent mid-turn" pill, and not also as a pending bubble; it had no turn of its own, and the box is empty. |
| `send-now-during-tool-call` | A `long tool` turn, with two messages queued during its tool call. Send now on the first reaches the stand-in while the tool runs (`enqueued-mid-turn`) and is taken in at the tool result (`joined-turn`): one turn ends, its logged reply answers it, and the next turn is the second message, never the sent one. The sent message then shows once, from the log, with the "sent mid-turn" pill, and not also as a pending bubble. |
| `send-now-then-type` | Two messages queued behind a slow reply. Send now on the first, given the keyboard and clicked in one step in the page as a mouse click does: a frame later the box has the keyboard, not the page's body (SA-416), and text typed then lands in the box. After a switch to another window and back (`leaveWindowAndReturn`) the box still has it, at the end of that text. With the chat idle, Allow on a permission card leaves the keyboard in the box the same way. On a second card, Deny with note's field has the keyboard while open, and once its note is sent with Enter the box has it. |
| `window-return-keeps-caret` | Text in the box with part of it selected. Alt goes down, another window takes the OS focus, VS Code's window gets it back, and only then Alt comes up, as when alt-tab is held through the switch (`leaveWindowAndReturn` with `altHeld`; a small window of the run's own Electron stands in for the other program, since a real OS Alt+Tab would take over the desktop). The box has the keyboard with the same selection, the workbench's own focus is on the webview rather than its title bar's menu (SA-416: the late Alt release used to reach VS Code as a lone Alt press), the menu never had it at any moment of the return (a `focusin` count in the workbench, so a brief flash of "File" fails too), and VS Code saw Alt come up: with no key pressed since, the editor group's split button reads Split Editor Right, not its Alt command Split Editor Down, right after the return and a second later. A key typed then replaces the selection. The same switch without Alt keeps the caret. Afterwards Alt+K typed in the box reaches the page with the box keeping the keyboard, a lone Alt pressed and released in the page still gives the menu bar the keyboard, and Escape takes it back. |
| `window-return-leaves-other-focus` | A window switch never pulls the keyboard into the box from somewhere else (SA-416). A return by a click in the conversation, its press reaching the page before the window's focus (made in the page while away, since a mouse press the test sends waits for the focus): the keyboard stays where the press put it, not in the box. A passage of the reply selected with a triple click: after a switch with Alt held, the page's body still has the keyboard and the passage is still selected. VS Code's find widget opened with Ctrl+F on the page keeps the keyboard across a switch, and so does an untitled editor opened in front of the transcript, with the transcript page not taking it. |
| `window-return-then-workbench-focus` | Straight after a switch with Alt held (`leaveWindowAndReturn`'s `afterRelease`, run as Alt comes up), the activity bar's first item is given the keyboard, as a click on it does. 800 ms later it still has it, the transcript page has not taken it back, and the split button reads Split Editor Right. Once with the title bar's Alt focus on (the default) and once with `window.customMenuBarAltFocus` off, written to the sandbox's settings.json and taken out again; VS Code has read each change once a lone Alt in the page focuses the menu bar, or no longer does. |
| `alt-release-without-press` | An Alt release the page never saw pressed, where VS Code does not think Alt is down, with the box holding the keyboard: (A) after a switch to another window and back without Alt held, as alt-tab back looks after leaving by a taskbar click; (A2) with no switch at all; (B) Alt pressed while the activity bar has the keyboard, and the page given it while Alt is still down. In each the title bar's menu never takes the keyboard (the same `focusin` count), the box keeps it with its caret, and the split button reads Split Editor Right before any other key. Each case is checked even when one before it failed, and the time the split button showed Split Editor Down is logged per case. |
| `live-indicator` | The session is open in "a terminal" (a synthetic `<pid>.json` in the sandbox's `CLAUDE_CONFIG_DIR/sessions`, under the runner's own pid, and a background subagent and shell appended to its log): the sidebar card says "Live in a terminal · idle", and the transcript's notice above the message box says so and lists both. A task notification in the log takes the subagent off the list; deleting the registry file (the process exited) takes the notice and the card's tag away. |
| `live-subagent-resumed-by-session` | The same live session with the subagent's own log on disk and Session details open. The subagent hands back and its end notice is logged: it leaves the notice, and its row stops running. A `SendMessage` call whose result says it resumed the subagent is appended (SA-581): the notice lists it again and its row runs, both at "Bash: git show", and the warning before Resume names it. The resumed run's end notice, with that call's id, takes it off again. |
| `live-open-run` | The same live session, with the subagent's own log on disk: in the transcript's notice the subagent's row has Open run and the shell's row has no button. With the notice set 1000px wide inside (the e2e window's is about 705px, under the 720px cut-off for the short row; `live-subagent-progress` sets it the same way), each row is one line: the subagent's with "· Writing…", its elapsed time (with "Started …" on hover) and `↓ 62` (its latest request, 50 in + 12 out), the shell's with its elapsed time only, and the elapsed time ticks with no log changing. Open run opens the run's own log, with none of the session's message box (the run has its own, SA-279) and a Back to session button. |
| `live-subagent-progress` | The same live session with the subagent's own log on disk, and Session details open: the subagent's row shows its counts (`0 tool uses · 50 in · 12 out`) and "Writing…". A Bash call appended to the run's log (the session's own log unchanged) moves the row to `1 tool use` and "Bash: npm test", and the notice shows the same step with `↓ 108` (that request's 100 in + 8 out, not the running total). The row, given the keyboard before the call, still has it after the side panel is redrawn. The notice's Open run is then given the keyboard, and a Bash call with a long command keeps it there through the notice's redraw, on one line. A SubagentHandback appended to it takes the step away from the row and the notice, and the totals stay. |
| `live-subagent-spinner` | The same live session with Session details open: the subagent row's spinner runs on the page's clock (its CSS animation's start time is 0 and it is level with `document.timeline`), and two Bash calls appended to the run's log, each redrawing the side panel, leave the new spinner turning where the old one was rather than back at 0deg, with its "Running" tooltip. With reduced motion emulated (`page.emulateMedia`) and `workbench.reduceMotion` at its default (`auto`) it has no animation and shows the still circle (U+EA71); `workbench.reduceMotion: off` in settings.json makes it turn again, and `on` stops it with no reduced motion emulated. The emulation and the setting are put back afterwards, so later scenarios run as before. |
| `live-subagent-id-arrives-while-held` | The same live session after ten earlier subagents, with no run log on disk yet, so the live subagent's row (the 11th) has no run id. With the pointer on the Subagents section, its run log is written and the page drawn again: the held section shows the row once, still 11th behind Show more, and the heading counts the 11 rows shown. Once the pointer leaves, it goes first under Running (`Running1`, `Done10`). |
| `sidebar-menu-question-keyboard` | The same live session, with a text editor open: the keyboard is back on the card after Escape in the question from Resume Session and after Space, which presses Don't Open, in the one from Open in Claude Code Chat. With a chat in the session's tab as well, it stays in the text editor after a click there between the two questions and Escape in the second. |
| `sidebar-card-question-keyboard` | The same live session and text editor, from the card itself: the keyboard is back on it after Escape in the question from its Resume button and from Ctrl+Enter, and after Cancel in the one from its Open in Claude Code Chat button. Then with a chat in the session's tab as well: Space presses Keep Chatting, the card has the keyboard and the chat runs on; End Chat and Resume, then Escape in the second question; and with a click in the text editor between the two, while the chat's process is still ending, it stays in the editor. With no second question, the terminal that opens has it. |
| `live-sidebar-resume` | The same live session: Resume Session and Open in Claude Code Chat from the sidebar's right-click menu each show the modal that names the subagent and the shell; Cancel opens nothing. |
| `live-topbar-resume` | The same from the transcript's top bar (Open in chat, Resume), where Space presses Don't Resume and opens nothing, then Resume Anyway does start the terminal. |
| `live-chat-here` | Chat here on the live session: the modal shows, Space presses Don't Chat and starts no chat process, and the message stays in the box. |
| `copilot-stream` | A Copilot CLI session: Chat here starts `--resume=<id> --output-format json --stream on` with no allowances, the reply streams in (the bar says Copilot is working), lands in the logged conversation, and the bar shows the last turn. |
| `copilot-second-message` | A second message is a new process resuming the same session id, and the session log has both prompts. |
| `copilot-slash-menu` | `/` in a Copilot CLI tab lists the two skills Copilot's model may load, from `skill list`, and starts no turn. One picked and sent is a skill the session has (SA-691), and the menu lists the same two after the turn. |
| `copilot-trust-ask` | A folder Copilot CLI doesn't trust (SA-691): the message waits for the question. Escape sends it with the user's own skills only, and the next message asks again. Trust and Remember reaches the runtime as `addTrusted`, that message has the project's skill, the menu lists both, and a runtime started later doesn't ask. |
| `copilot-trust-refused` | Space as the question opens is Don't Trust: the turn has the user's skill and not the project's, the menu lists only the user's, also once `skill list` is read again, and neither the next message nor a runtime started later asks. |
| `copilot-paste-text-beside-image` | A Copilot CLI tab, which takes no images, with Excel's three formats on the clipboard: Ctrl+V puts the cells in the box as text, and Paste as Plain Text from the box's menu adds them again at the end, with no note that a picture was refused either time. Copilot is not started. |
| `copilot-stop` | Stop kills the turn's process (its pid is gone, no `turn-end`), the bar says "Last turn stopped", the reply never finishes in the log, and the next message starts a new turn. |
| `copilot-message-over-background-command` | A reply leaves a command running (SA-781): the bar names it and says End chat stops it, with no Stop button. The next message is answered in the same process, and the command goes on. |
| `copilot-own-turn-shown` | The command ends, and Copilot goes on by itself: the bar says so, with Stop, its reply shows, and a message sent meanwhile waits and then goes. The second time Stop ends it, the message is back in the box, and Copilot CLI stays up. |
| `copilot-background-card` | A background subagent asks once the reply has ended. A message is answered while its card waits, and Allow then reaches the subagent. |
| `copilot-stop-with-background` | With a server and a build running, Stop during a reply ends the build and leaves the server, as its tooltip says; End chat then ends the server. |
| `copilot-end-chat-stops-background` | End chat, then closing the tab: a detached and an attached command are both gone, and so is Copilot CLI, without waiting for them. |
| `copilot-continue-in-terminal-with-background` | With a server running, Rename, Resume and Continue in terminal each ask and name it. Space as the question opens keeps the chat and the server. End Chat and Continue stops the server, and the terminal starts. |
| `copilot-queued-change-and-remove` | Three messages queued behind a running Copilot reply. Edit on the first puts it back in the box; Remove on the second drops it and leaves the box as it was. The running turn still ends (`turn-end`, so its process was not killed) with the whole reply in the log, the next turn is the third message, no other turn starts, and the session log has neither of the other two. |
| `copilot-stop-before-taken` | Stop while the stand-in holds the message (not taken yet) and a second one waits: both come back to the box, the held one first, the turn's process is gone, no bubble is left, nothing more starts, and the session log has neither. |
| `copilot-message-intact` | A message with quotes, a newline, `%`, `$`, backticks, `^`, a pipe and `<b>` reaches the stand-in's stdin and the log exactly as typed, and none of it is on the command line. |
| `copilot-mention-menu` | In a Copilot CLI tab, `@ment` opens the @ menu with `mention-notes.md` and no path with a space (not `mention docs/` nor the file in it); Enter puts `@mention-notes.md ` in the box unquoted and starts nothing; sent, the stand-in gets `Read @mention-notes.md please`. |
| `copilot-modes` | The picker offers Ask me (the default, "Tool permissions: Ask me" to a screen reader), Assisted, Read only, Allow edits and Allow all tools, and the model and effort pickers are there too (SA-334, SA-338); Allow edits passes `--allow-tool=write` and the edit runs; Read only passes nothing, the edit is declined, and the tab notes that Allow edits would let it run. |
| `copilot-model-refused` | `e2e-refused` picked in a Copilot CLI tab is refused by the stand-in: the tab says so, the message comes back to the box, the chip goes back to Auto and its tooltip names the refused model, and the open list has no "may allow only Auto" note yet. Sent again, the turn passes `--model=auto` and goes through; then the tooltip and the open list (as a row the list names in `aria-describedby`, its icon `aria-hidden`, with the same entries, the focus on Auto) say the account may allow only Auto. A turn on `e2e-model-one` goes through, and the note leaves both (SA-371). |
| `copilot-model-typed` | Other model… is the last entry of a Copilot CLI tab's model list and opens an input box, empty with Default shown. Escape changes nothing. `x&calc` is refused in the box and Enter does not take it. `e2e-typed-model`, which the list lacks, is taken, shown on the chip, and passed as `--model=e2e-typed-model`. The box then opens on that id; `e2e-typed-refused` is refused by the stand-in, the tab says so, the message comes back to the box, the chip goes back to `e2e-typed-model`, and the list keeps `e2e-typed-model` but not the refused id. |
| `copilot-effort-pick` | A Copilot CLI tab's effort chip starts on Default and lists Default, then None, Minimal, Low, Medium, High, Extra high and Max. On `e2e-model-one`, High is passed as `--reasoning-effort=high`, and Default passes no `--reasoning-effort`. With Low picked and the model on Auto, the chip is greyed out (`aria-disabled`), keeps Low, says in its tooltip that Auto picks its own effort level, opens no list on a click, and the turn passes `--model=auto` with no level (SA-338). |
| `copilot-effort-refused` | Medium picked with no model picked: the stand-in runs on Auto and refuses the level. The tab says Copilot CLI refused the reasoning effort, the message comes back to the box, the chip goes back to Default, and the stand-in took no message. Sent again, the turn passes no `--reasoning-effort` and goes through (SA-338). |
| `copilot-permission-button-decides` | A session set to Allow All in the terminal (its log has the record), with the button on Ask me: the write waits on a card, the file changes only after Allow, and the tab says once that the button decides here. Read only then declines the write and Allow all tools lets it run, each asked of the chat. The log has no new record of the mode (SA-795). |
| `copilot-permission-button-refused` | The same kind of session, with a stand-in that doesn't have the call that switches it (`COPILOT_HOME/e2e-mode-stays.txt`): the message is back in the box, the tab says it wasn't sent, and no turn started. With the call there, the same message goes and gets its card (SA-795). |
| `copilot-assisted-approved` | In Assisted, a write the stand-in's judge approves runs with no card, answered as the judge's, and the session's log has Assisted. Ask me picked then puts Manual back in the log, and the next write waits on a card, whose Allow carries no label (SA-880). |
| `copilot-assisted-card` | A write the judge doesn't approve waits on a card with the judge's reason, escaped, and nothing changes before Allow. Picking Ask me and Assisted again leaves the card as it is while the log follows. End chat leaves the log in Manual (SA-880). |
| `copilot-assisted-crash` | The stand-in is killed in Assisted: Ask me, then Read only, picked says once that the terminal still has Assisted, and starts no process. The next message puts Manual back in the log. Killed in Assisted again, Continue in terminal shows a message that says it, and after Back to chat here a message in Ask me puts Manual back (SA-895). |
| `copilot-assisted-not-available` | Copilot CLI refuses Assisted (`COPILOT_HOME/e2e-assisted-refused.txt`): the tab says so once, the button goes to Ask me, the message is sent, and its write waits on a card. Deny reaches the stand-in as a person's answer. The log has no record of the mode (SA-880). |
| `copilot-hook-asks-in-allow-all` | In Allow all tools a command runs with no card, and a hook's question (`ask by a hook` in the message) waits on one with the hook's words, escaped, and no Allow for this session. Allow answers in a hook's words, and the call runs (SA-888). |
| `copilot-sandbox-follows-setting` | With the sandbox on in the Copilot CLI settings, the session runs in it and the tab says so once. A request to leave it gets a card that says so, with no Allow for this session. Picking Allow all tools declines the card; the next request is declined with no card, and the tab says why (SA-743). |
| `copilot-sandbox-turned-on-while-open` | Three messages in one process, with the setting off, turned on, and turned off between them: each turn has the sandbox as the setting then says, and the tab says when it goes on and off (SA-743). |
| `copilot-sandbox-not-applied` | A settings file with `"enabled": "true"`, then a session that stays out of the sandbox: each time the message is back in the box, the tab says why, and no turn started. Once both are right the same message goes, in the sandbox (SA-743). |
| `copilot-mode-pick-then-send-at-once` | Allow edits is picked and the message sent with Enter in one go inside the page, before the extension can answer the pick: the chip shows Allow edits at once and the stand-in is started with `--allow-tool=write`. |
| `copilot-approval-edit` | In Ask me, a `change notes` turn's write waits on a card that names the file and shows its change, with View diff but no Edit, then allow and no Always allow. View diff opens `<file> (now) ↔ Copilot's proposal` with the change on its right side. Allow reaches the stand-in as an approval a person gave (`approvedInteractively`, with no label), closes the diff tab, and the card leaves for the logged call once the turn has it (SA-390). |
| `copilot-approval-shell-session` | A `run a command` turn's card shows the whole command. Allow for this session lets it run, and the next message's same command runs with no card (SA-390). |
| `copilot-approval-deny-note` | Deny with note on a write's card reaches the stand-in as a rejection with the note as its feedback; the turn goes on to its end, and the logged call reads Declined with the note under it (SA-390). |
| `copilot-approval-mode-change-and-stop` | Allow edits picked while a write's card waits approves it and closes the card. Back in Ask me, Stop while a command's card waits ends the turn, closes the card, and the command does not run (SA-390). |
| `copilot-question-answer` | In Read only, an `ask me` turn's form shows as Copilot's question card. It names Copilot, never Claude, and has the form's default picked. Another mode picked while it waits answers nothing. A choice, check boxes and typed text go back to the stand-in as the form's values, and the logged card shows them. The answer is labelled as a person's (SA-746, SA-880). |
| `copilot-question-skip` | One question skipped by itself is left out of what is sent; a skipped text box is emptied, and typing in it answers after all. In a second form every question is skipped: the button says Skip all, the stand-in gets `cancel`, and the logged card says Not answered (SA-746). |
| `copilot-question-stop` | Stop while the card waits ends the turn, closes the card and sends no answer. The next message runs (SA-746). |
| `copilot-question-end-chat` | End chat while the card waits answers it with `decline`, and the turn ends by itself (SA-746). |
| `copilot-resume-while-replying` | Resume Session from the sidebar during a Copilot reply: the "Copilot is still replying" modal names two GitHub Copilot CLI processes; Stop It Now kills the turn's process, and then the terminal starts. |
| `copilot-terminal-guard` | Resume Session from the sidebar opens the terminal; then Chat here refuses with a warning naming two GitHub Copilot CLI processes, starts nothing, and the message stays in the box. |
| `copilot-continue-in-terminal` | With the terminal stub staying up: a Copilot turn in Chat here, text typed in the box, then the ⌃ menu's Continue in terminal (SA-335). No modal asks, the stub starts with `--resume <id>` and no `--model`, a terminal tab named for GitHub Copilot CLI opens, the box keeps the text, and the notice's Back to chat here is worded for Copilot CLI. Enter while out starts no turn. Back to chat here types `/exit` with no question, the stub exits, the session is back in Chat here with the text, the terminal tab closes, and Enter sends the kept text as a new Copilot turn. |
| `terminal-through-a-script` | Windows only. Continue in terminal and back, with `copilotCommand` the `copilot.cmd` npm 11 writes, npm 12's, npm 12's with another node first in the PATH of `terminal.integrated.env.windows`, then pnpm's. All run the PATH's node, and the third the terminal's own. Copilot CLI has no `NoDefaultCurrentDirectoryInExePath` in the first two; in the others it is `1`. |
| `copilot-continue-in-terminal-while-replying` | Continue in terminal during a Copilot reply: the "Copilot is still replying" modal names two GitHub Copilot CLI processes; Stop It Now kills the turn's process, then the stub starts with `--resume <id>`, the turn never ends, and Back to chat here brings the session back. |
| `copilot-rename-with-idle-chat` | Rename Session from the sidebar on a Copilot CLI session whose Chat here tab is open (SA-407): mid-reply it is refused with a warning naming the tab and no name box; between turns the runtime holds its `inuse.<pid>.lock`, and the rename shuts the runtime down, writes the name to `workspace.yaml` with no modal and no refusal, and the tab's next message starts a new runtime with `--resume=<id>`. |
| `copilot-shell-id-refused` | A Copilot CLI session whose folder name, and so its id, has a `&` (written by the area's `seed`; Windows allows `&` in a folder name, not `"` or `\|`): Resume Session and Copy Resume Command from the sidebar, the transcript's Resume, and Send to this session in GitHub Copilot CLI each show the refusal and start no terminal; Chat here shows it in the tab, starts no stand-in, and the message stays in the box. |

Area `transcript`, `test/e2e/scenarios/transcript.mjs`, reading a session as a chat, each on a synthetic log built for it
(and one plain area session, `zoomOther`, for a second tab):

| Name | What it checks |
|---|---|
| `transcript-tool-rows` | The tool group says "3 tool calls · 1 failed"; rows start closed, show a check or the failure mark; opening an edit with no logged `structuredPatch` shows a line diff of its own text (a removed line, then an added one, the changed word marked on each, no line numbers), a command its input and output, a failed one its error; a click closes a row again. |
| `transcript-tooltip-hover-stays` | As `sidebar-tooltip-hover-stays`, on the top bar's Reload button, moving away to the title. |
| `transcript-tooltip-keyboard-focus` | Tab from the top bar's title focuses Resume, whose tooltip opens clear of it; Escape closes it and leaves the focus there. |
| `transcript-tooltip-flips-above` | The disabled Send button still shows its tooltip, clear of it. A button the scenario adds on the panel's bottom edge, with a `title` the page takes over at once, gets its tooltip above it. |
| `transcript-tooltip-a11y-unchanged` | As `sidebar-tooltip-a11y-unchanged`, for the transcript page. |
| `transcript-hide-tool-calls` | The Tool calls switch hides every tool row, keeps the replies, and turns both the hero and the top bar switch off; it is put back at the end. |
| `transcript-user-modified-edit` | An Edit whose logged result says the user changed it (`toolUseResult.userModified`): the closed row is marked "edited by you" with a tooltip; opened, it shows the note "You changed Claude's proposal before allowing it. This is what ran." and the applied text from the result, not Claude's proposal. |
| `transcript-plan-cards` | Two logged ExitPlanMode calls (SA-228): one rejected at the terminal with a note, then one approved, followed by a `permission-mode` record saying `auto`. Both are plan cards, not tool rows (the tool group counts only the Bash call after them). The first says Plan not approved with "You said: …" and nothing reads as failed; the second shows the plan as markdown (a heading, bold text) and says "Plan approved: Claude went on in Auto". Hiding tool calls leaves the plan in view. |
| `transcript-question-preview` | A logged AskUserQuestion whose picked option had a preview, answered with notes (`toolUseResult.annotations`): it is an answered card, not a tool row; under the answer "Boxed" the preview keeps its lines in a fixed-width block, then "Notes: …", and the card says Answered. |
| `transcript-question-unanswered` | A logged AskUserQuestion with one option picked and three questions left without one (`unanswered: "skipped"` with `[No preference]`, `[No preference]` alone, and `unanswered: "dismissed"`): the replies read "Oak", "Skipped", "No preference", "Dismissed", with no stored stand-in shown; the three are muted and in italics with an icon, unlike the picked one, and the card says Answered. |
| `transcript-question-endings` | Three logged AskUserQuestion calls that ended the other ways (SA-252). Text typed instead of picking (`response`) shows as the reply under a muted "Typed reply" label, and the card says Answered. A request for more questions (`followUp`) keeps the answer so far ("Gravel") and the typed text and says Asked for more questions, not Answered. A card that went idle (`afkTimeoutMs` 120000) keeps the selection ("Small") and says "No response after 2 min" and that Claude went on with what was selected, with no result text shown. |
| `transcript-edit-line-numbers` | An Edit whose result logs a `structuredPatch` of two hunks: opened, its rows are context, removed and added lines with the old and new line numbers in the gutter and `⋯` between the hunks, the changed words marked; removed, added and context lines and a marked word each have their own colour. A second Edit of 241 changed lines shows 200 rows, "… 41 more lines", and "−1 +240" in its label. |
| `transcript-write-rows` | A Write that created its file (`type: "create"`) shows its content as added lines numbered from 1; a Write that overwrote it (`type: "update"`) shows the logged diff against the file before. Neither shows its JSON input. |
| `transcript-open-edit-diff` | Two Edits of a file that is not on disk and in no repository. Open diff on the first, whose log has the file before (`originalFile`), opens a text diff tab titled `app.ts, edit 1 of 2`: the whole file before on the left, with a line the edit did not touch, and the file after on the right. Open diff on the second, whose log has no file before, opens `app.ts, edit 2 of 2, changed text only`: the replaced text alone on the left, the replacement on the right. Each check reads the diff editor with the title just opened, so a first diff still in the window is never read instead. |
| `transcript-edit-diff-beside-transcript` | The same session, with Session details open and both edit rows open. Open diff on the first edit (a real click) opens `app.ts, edit 1 of 2` in a second group, which becomes the active one. Then, with that group still active, Show this session's edits on `app.ts` and the second edit's Open diff each take the last diff's place in that group: two groups throughout, the transcript's and one diff. Those two clicks are the buttons' own `click()` in the page, which never gives the page the focus, so VS Code never makes the transcript's group active: the state a second click hits when it reaches the extension before VS Code's 250 ms check of the webview's focus. With `ViewColumn.Beside` they opened a third group. |
| `transcript-open-edit-diff-markdown` | With `*.md` associated to the markdown preview (`withEditorAssociations`), Open diff on a Write that overwrote `NOTES.md` opens `NOTES.md, edit 2 of 2` as a text diff editor, the file before on the left and after on the right, with no markdown preview. |
| `transcript-jump-to-latest` | A transcript opens at its bottom with no jump button; scrolled up, the button shows, and clicking it goes back to the bottom. |
| `transcript-mid-turn-and-session-messages` | A prompt logged as a queued command shows with the "sent mid-turn" pill (a typed one does not); another session's message is a card with its sender, "session message" pill and text. |
| `transcript-subagent-run` | A subagent block in the session has Open run; it opens the run's own log with none of the session's message box (the run has its own, SA-279) and a Back to session button, which returns to the session. |
| `transcript-search-highlights` | Searching in the sidebar and opening the session into an empty editor area marks every match in message text (not in a tool call), starts at the first ("1 of 3", in view); the new tab takes the keyboard without a click, even with the workbench's own focus on it taken away (`loseNextWebviewFocus`), F3 and Shift+F3 move and wrap, Escape clears. No box around a webview is left scrolled (`scrolledWebviews`). |
| `transcript-details-panel` | The panel's sections count and list changed files (with New), to-dos, skills and prompts; a section folds and opens; a folded one (Web) opens; clicking a prompt scrolls to it and flashes it, and leaves no box around a webview scrolled. |
| `transcript-search-marks-while-growing` | With a transcript open from a search and the reader on the third of its three matches, more text in that reply (which draws the message again) and two new messages get their marks too: "3 of 5", still on the same match, and Next goes on to the fourth. Once the marks are cleared, a text drawn later has none. |
| `transcript-details-scrollbars` | With the panel docked (zoomed out if the tab needs it) and both it and the conversation long enough to scroll, the window has no scrollbar of its own, the conversation's ends at the panel's left edge, and the panel's is at the window's right edge. The jump button sits left of the conversation's bar and goes to the bottom; Page Up/Down and Home/End scroll the conversation after a click into it, the panel after a click into the panel, and leave the keyboard in a focused message box; a prompt in the panel scrolls to it with the panel still docked. A wheel over the panel at its end moves neither the panel nor the conversation; a wheel over the jump button, and over the find bar once a search reopens the session, scrolls the conversation. Closed, the bar is at the window's edge; undocked (zoomed in), the open panel covers it. VS Code's own Ctrl+F is not checked: it does not move the page in the test window. |
| `transcript-details-resize` | Zoomed so the page is about 1,120 px wide (70% in the test window), the docked panel starts at 300 with its handle inside its left edge, clear of the conversation's scrollbar. Dragging the handle 180 px left makes it 480: the conversation ends at its new edge, fewer changed files are cut short, the message being read stays in view, and `transcriptDetailsWidth` is 480. Dragged as far left as the page goes, it stops where the conversation keeps 600 and the panel half the page; as far right, at 300, which clears the setting. On the focused handle, Left ×3, End, Shift+Right and Home give 330, the most, 50 less (saved) and 300, without scrolling the conversation. A double-click puts it back to 300. A transcript opened again starts at the saved 450. Zoomed to a 1,000 px page it gives way to the most that page allows, a drag there follows the pointer, and it grows back when zoomed out; zoomed under 900, it opens over the conversation at 300 with no handle. |
| `transcript-todo-in-progress-past-eight` | In a list of 12 to-dos, the 10th, in progress, shows first under an **In progress** group with Others below and Show 4 more; when it is done and the next starts while the pointer is on it, it keeps its place; once the pointer leaves, the new one goes first and the done one back to its place behind Show more. |
| `transcript-compare-markdown` | With `*.md` associated to the markdown preview (`withEditorAssociations`), a session that edited `notes.md` in a repository whose one commit is from before the session: Compare with before the session on its Changed files row opens `notes.md (at <commit>, before the session) ↔ now` as a text diff editor, the file then (`helo world`) on the left and now (`hello world`) on the right, with no markdown preview. The same row's file then opens in the preview, so the association held. |
| `transcript-session-edits-diff` | Show this session's edits on the Changed files row of `app.ts`, which the session edited twice and is not on disk or in a repository, opens a text diff tab titled `app.ts (before the session) ↔ after its 2 changes`: the whole file before the first edit on the left, and on the right the file after both, the second edit (whose log has no file before) applied to what the first left. |
| `transcript-session-edits-new-file` | With `*.md` associated to the markdown preview (`withEditorAssociations`), Show this session's edits on `NOTES.md`, which the session created and then overwrote, opens `NOTES.md (new in the session) ↔ after its 2 changes` as a text diff editor with an empty left side and the file as the session left it on the right, with no markdown preview. |
| `transcript-session-edits-fallback` | Show this session's edits on `server.ts`, whose log has no file before its edit, opens the edits as a diff-text document that starts by saying "This log does not record the file before the edits" and lists the replaced and replacement text, and no diff editor. The document is read-only: its tab, `server.ts (this session's edits).diff`, has no unsaved dot, the status bar names the Diff language, and closing the tab opens no dialog. |
| `transcript-review-all-changes` | With `*.md` associated to the markdown preview (`withEditorAssociations`), a session that changed three files, none on disk or in a repository: `app.ts` twice, `docs/guide.md` once with the file before logged, and `server.ts` once with no file before. Review all changes in the Files changed heading opens a multi-file changes editor titled `Changes in <session>`, with two entries: `app.ts` as the whole file before the first edit against after both, and `guide.md` as a text diff (`helo world` against `hello world`), with no markdown preview. A message says `1 file could not be shown: gone/server.ts`, and the Files changed section stays open. |
| `transcript-commit-changes` | A session that committed in a repository of its own, built in the sandbox's work folder as the sandbox is made: a first commit, then the session's, which changes `app.txt`, adds `added.txt`, deletes `gone.txt` and fixes a typo in `notes.md`. The session's cwd is that repository, so its card is in a project group of its own, which the scenario opens and closes again. With `*.md` associated to the markdown preview (`withEditorAssociations`), the commit's row in Session details opens a multi-file changes editor titled `<short hash> <subject>`, with one entry per file: `app.txt` before and after, `added.txt` with an empty left side, `gone.txt` with an empty right side, and `notes.md` as a text diff (`helo world` against `hello world`), with no markdown preview. The row's hover action then opens the commit's message with its stat (`4 files changed`). |
| `transcript-details-by-subagents` | A session whose subagent changed 400 files in a worktree that is gone, and made one commit. Session details has a **By subagents** group, closed, counting 401, and the main thread's own lists stay out. Opening it shows eight files and the commit, and **Show N more** the rest, each drawn within a second. A click on a file that is in the work folder opens it there; one on a file that is in neither place says so, and so does one on a commit the folder does not have. |
| `transcript-pull-requests` | A session whose log has a `pr-link` record for each of three pull requests, one of them twice, and whose main thread opened only one of them. Session details lists all three, each once. |
| `transcript-prompt-cost` | Each prompt shows `$0.10 · 2m` style cost and duration beside it, and the details panel's prompts show the same figures. |
| `transcript-live-update` | Records appended to an open session's log appear in the tab in place (the page is not rebuilt, the reader's scroll stays), the new-messages dot shows when scrolled up and clears on Jump to latest, and at the bottom the page follows along. |
| `transcript-end-kept-as-reply-grows` | A page at its end stays there as records appended to the log grow its last message, with no new one: one long text, then five short ones with a tool call among them, over 80 px together (SA-602). A new message after them is still followed. A header that gets taller leaves a reader 40 px from the end in place. A reader scrolled up 1500 or 150 px is not moved as the last message grows, by a text or a tool call, and gets the new-messages dot until they reach the end (SA-613). A result filling in, in the last message or an earlier one, gives no dot, nor does a tool call while tool calls are hidden. A reply's first text or tool call gives it too when its hidden thinking was logged before, and that thinking alone doesn't; so does a second list item after a blank line. A subagent run's tab, where the whole run is one reply, stays at its end and leaves a reader 150 px up in place, with the dot, too. |
| `transcript-end-kept-on-resize` | A page at its end stays there when its tab changes size: the window made shorter, taller, narrower and wider, and VS Code's bottom panel (Problems) opened and closed under it (SA-596). In the shorter tab it still follows a new message. A reader scrolled up 1500 px from the end is moved by none of these, nor one 150 px from it by a shorter window or the panel opening, nor one who opened something tall at the end and then got a shorter window; closed again, they are back at the end, and so is one who opened a tool call there, scrolled down in it and closed it. Scrolled up 340 or 150 px in a short tab, a reader stays there through a taller tab, which brings them near the end or to it, and a short one again, with no scroll between: by the window and by the bottom panel. Scrolling to the end themselves counts again. A subagent run's tab stays at its end in a shorter window, and passes the same taller and short check. |
| `transcript-other-branch` | A reply appended to the log from a second writer, parented on the first answer, shows in place with the "other branch" pill, under the question it answers. |
| `transcript-unfinished-agents` | A log with three background launches and Claude Code's notice that they didn't finish (SA-896): one line between the last reply and the next prompt names all three, and the names stay within it. Only the one whose log is there is a button, which opens its run. That one's card says that it didn't finish, not its last words (SA-899). |
| `transcript-rewound-turns` | A log rewound in place (a `rewound` `last-prompt` record, the next prompt parented on the kept reply) shows one "Rewound: 1 later prompt left out of the conversation" line between the kept turn and the new prompt, and the cut prompt and its reply are gone. |
| `transcript-zoom-wheel` | Ctrl+wheel over the tab zooms its page (computed `zoom` on `<body>`) one step a notch, with a "110%" badge that fades; at the bottom it stays at the bottom, scrolled up the same line stays at the top. The Send button and a top-bar icon grow by the same share; VS Code's activity bar keeps its size and `window.zoomLevel` is never written. It stops at 200% and 70%, the level reaches `claudeSessions.transcriptZoom`, and Ctrl+0 in the focused page resets it to 100% (clearing the setting) and leaves the keyboard in the page. |
| `transcript-zoom-tabs-and-persistence` | With two transcript tabs open (the area's `zoomOther` session in the second), Zoom In Transcript from the command palette zooms both, twice, and saves 125 in the setting; a transcript opened again after every tab closed, and its page after Reload, start at 125%. Zoom Out and Reset Transcript Zoom step back down and clear the setting; the setting set to 150 by hand in settings.json reaches the open tab, and removing it goes back to 100%. All three zoom scenarios put the level back to 100% when they end. A window reload or restart is not run; the saved setting is what a restart reads. |
| `transcript-keep-warm-tile` | A session whose 1-hour cache was written two minutes ago: the Prompt cache tile is a button; clicking it opens Keep Prompt Cache Warm with the four durations, each with its estimate ("no refresh needed in that time", "about 1 refresh, $…", "… a refresh, every 50 min, up to the $1.00 cap"). Keep warm for 1 hour: the tile reads "Kept warm until …" over "…m left · $0.00 of $1.00 this run", has Stop, and the top-bar timer says "kept warm". Stop: the countdown is back, the tile says "Stopped keeping the cache warm.", and no menu opened. No claude process starts: the first refresh would be 48 minutes away. |
| `transcript-keep-warm-timer-and-chevron` | The same on a tall page, scrolled down: the top bar's cache timer opens the same menu and does not scroll to the top; Escape starts nothing. The top bar's ⌄ ends with Keep prompt cache warm…, which opens the menu; Keep warm until I stop makes the tile read "Kept warm until you stop". From the timer again, Stop keeping warm comes first and stops it. No claude process starts. |
| `transcript-kept-warm-cache-not-expired` | A session whose 5-minute cache of 150k tokens lapsed, by its log, five minutes ago: the line under the message box says the prompt cache has expired, and the tile reads "Expired". With Claude Code CLI picked in the ⌃ menu (Chat here always continues the session, so only a terminal target shows Send's default), the default is a handoff, for the expired cache. A keep-warm view posted to the page as a refresh would send it (warm for 40 more minutes, one refresh) turns the default back to resuming the session without a reload, drops the expired reason, and the tile reads "Kept warm until you stop" with the spend. A stopped view whose last refresh lapsed a minute ago makes the default a handoff for the expired cache again, and the tile reads "Expired" with no Stop. The refresh is posted rather than run, since a real one comes minutes into the schedule. No claude process starts. |
| `transcript-quote-in-reply` | With nothing selected there is no Quote in reply button, nor for text selected in the message box, in the header, in the top bar's title, in the side panel (opened), or in a selection that runs from a reply into the header. "About this:" typed, then both lines of a reply dragged over with the mouse: the button shows inside the window, and clicking it puts the passage in the box after the typed text as quote lines (`> Quotable first line.`, `>`, `> Quotable second line.`) and an empty line, with the box keeping the keyboard and the cursor at the end. The selection and the button go, and nothing is sent: no claude process and no terminal start. |
| `transcript-copy-and-reveal-from-chevron` | The top bar's ⌄ lists Copy resume command (described with the command), Copy log path and Reveal log in file explorer after the tools, last on a cold cache. Picked in turn: the clipboard holds `cd "<folder>" && <claudeCommand> --resume <id>`, then the log's path, and Reveal records a `reveal-log` for the log. Nothing is continued or started. |
| `transcript-picker-before-load-stays` | With the new tab's `load` held back (`holdNextPageLoad`), a click on the top bar's ⌄ opens the tool picker; once the page loads, in time to be focused again, the picker is still open, the extension's `focus-on-load` line says `touched: true` and `refocused: false`, and Copy log path picked in it copies the log's path. |
| `transcript-top-bar-figures-narrow` | A session with every top-bar figure (model, the permission mode it last ran in, context, a warm cache, cost, tokens) and a tool call, opened at its bottom so the figures are in the top bar. The VS Code window is resized (with Electron's `setContentSize`, put back at the end) so the strip has a set width relative to what its figures need. With 40 px to spare, every figure is whole, the mode reading Accept edits. 60 px short, only the tokens figure is cut short, with an ellipsis, and its title holds the whole value. 150 px short, the cache and the context are cut short too and the model and the mode stay whole. 320 px short, the last figures are left out. At every width, nothing overflows the strip, every shortened figure has its whole value in its title, and the Tool calls switch is in the bar with nothing over it. With room again, every figure is whole. |
| `transcript-zoom-stats-in-top-bar` | The compact stats move into the top bar (`hero-hidden`) just as the hero goes under it: with the hero's bottom 10 px below the bar's they stay out, 10 px above they move in, and back. Checked at 100%, at 150% after Ctrl+wheel (the bar is more than 12 px taller there, so a point measured at the 100% height fails), and at 100% again, all without the page being rebuilt. The old IntersectionObserver failed even the first check: in a webview its `rootMargin` is ignored, so the stats moved only once the hero had left the window. |

Area `sidebar`, `test/e2e/scenarios/sidebar.mjs`. Its sessions are synthetic and seeded: four Claude Code sessions in two
projects (`alpha-api`, two sessions minutes old, one with an edit, a skill, a commit, a pull request, an agent and a
cost; `beta-web`, three and forty days old) and one Copilot CLI session in `beta-web`. Four plain sessions open in tabs,
and sixteen more make the list longer than the view. One more seeded session, in the sandbox's own folder and three
minutes old with a 1-hour prompt cache, is the second session the keep-warm scenarios keep warm; the list scenarios do
not count it.

| Name | What it checks |
|---|---|
| `sidebar-groups-by-project` | Projects are groups with an avatar of their initials, their folder, a count and their sessions newest first; a header folds and unfolds its cards. |
| `sidebar-groups-by-date` | Recent puts each session under its date group (Today, Yesterday, Previous 7 Days, ...), in order, and the cards name their project. |
| `sidebar-workspace-filter` | Workspace leaves only the sessions started in the open folder, and turns off again. |
| `sidebar-source-chips` | A chip per tool with its count, and All; on Claude Code alone only its chip is lit; adding Copilot CLI shows it, with a tag naming each card's tool; with everything on, a click shows just that tool. In both high-contrast themes the lit chip and the chosen grouping are filled with a thick edge, and one that is off is not, under the pointer or with the keyboard either (SA-659). |
| `sidebar-card-details` | A card shows its title, latest prompt, agent, tool, branch, prompt count, pull request and cost; a plain session shows none of the optional ones; hovering shows the quick actions. |
| `sidebar-tooltip-hover-stays` | The scenario's card's prompt count has no `title` left, only `data-tip`. Its tooltip does not open at once; after the hover delay it opens below the tag (and so below the pointer) with the tag's text. It stays where it opened while the pointer moves about the tag and then, across the gap, onto the tooltip for longer than the 200 ms grace, and closes once the pointer goes to the card's title. |
| `sidebar-tooltip-keyboard-focus` | Tab from the search box lands on a toolbar button, whose tooltip opens without the mouse, clear of the button; Escape closes it and leaves the focus on the button. |
| `sidebar-tooltip-a11y-unchanged` | Chromium's accessibility tree of the sidebar (over CDP) is the same with the tooltips taken over and with every `title` put back, except icon-only buttons, which are now named by their tooltip instead of their icon's glyph (see [tooltips.md](tooltips.md)). |
| `sidebar-search-words` | Words in any case, an exact phrase (with the matching passage and its highlight), `-` exclusion, `OR`, file paths searched and tool output not, the no-matches message, the summary. |
| `sidebar-search-filters` | `source:`, `file:`, `skill:`, `has:commits`, `has:pr`, `has:edits` and their `-` forms, and a filter with a word. |
| `sidebar-search-for-this-file` | A session whose only edit and commit are its subagent's, in a worktree that is gone. Search Sessions for This File on the same file in the open folder, from the Explorer's right-click menu, the Command Palette (the active editor's file) and the editor tab's menu: each opens the sidebar with the file's name in the search box and leaves the session, its card showing the subagent's path. Then `file:`, `has:edits` and `has:commits` find it, and their `-` forms leave it out. |
| `sidebar-search-enter` | With the search results held back from the page (`holdSearchResults`), as a busy extension host does: Enter leaves the keyboard in the search box and opens nothing, not even the search before's first result; more typing or Escape takes it back; once the results are in, their first one opens, marked with the current words. With the results already in, Enter opens at once. Going to an editor takes a waiting Enter back too. After a drag from the box that ends outside the view, Enter opens the result of the search typed next. |
| `sidebar-focus-session-search` | Focus Session Search puts the keyboard in the search box, from an editor. Run alone, it also covers a Sessions view that was never opened; in a longer run an earlier scenario has opened it. |
| `sidebar-redraw-keeps-click` | The list sent again while the mouse button is down on a card waits for the release: the card's transcript opens, then the list is drawn. It is drawn too after a release outside the view and after a press on the scrollbar, neither of which opens anything. |
| `sidebar-redraw-keeps-group-keyboard` | A redraw leaves the keyboard on a group's header, where the arrow keys go on from, and does not take it from an editor. |
| `sidebar-redraw-keeps-group-closed-in-search` | A group closed during a search stays closed through a redraw and more typing. After the search it is as it was before, and the next search starts with it open. |
| `sidebar-active-dot-goes-out` | With the page's clock put ten minutes on and nothing new to draw, the card's active mark goes within 30 seconds, when its time is updated. |
| `sidebar-search-help` | The ? button lists the filters, clicking one adds it to the box; Escape, the clear button and `/` behave. |
| `sidebar-arrow-keys-scroll-the-list` | ArrowDown from the first header through up to 40 headers and cards, then ArrowUp back: the list scrolls to keep the focused one in view, and neither the sidebar page itself nor any box around a webview is left scrolled. Then `alpha-api` is opened and closed again by clicks, and ArrowDown on its header moves to the next item and ArrowUp comes back: a closed group leaves no hidden cards to step on (SA-102). |
| `sidebar-fork-label` | A fork's card says "Forked from" and the original's title, at most 200 px wide, on one line, cut with "…" and whole in its tooltip; a fork whose original is gone says so with nothing to click; other sessions have no label. The label opens the original, whose Session details lists the fork; that row opens the fork, and the fork's header label opens the original again. |
| `sidebar-short-window-cards` | In a window 480 px high (SA-595). With the Agent Vault view collapsed, the project's header sticks to the top of the list, as in the full window. With it open, the list is under 60 px: six ArrowDowns from the header and five ArrowUps each leave the focused card inside the list with nothing over it, a card scrolled to the top fills the list, and a mouse click on it opens its transcript. No box around a webview is left scrolled. |
| `sidebar-click-opens-preview-tab` | A click opens a transcript in the preview tab (which offers Keep open) and the next click replaces it. |
| `sidebar-double-click-keeps-tab` | A double-click gives the session a tab of its own; the next clicks use one preview tab beside it. |
| `sidebar-keep-open-button` | Keep open in the transcript does the same. |
| `sidebar-keep-warm-right-click` | The scenario's session wrote a 1-hour cache two minutes ago. Its right-click menu has Keep Prompt Cache Warm… and no Stop Keeping Warm, and a three-day-old session's menu has neither. Keep Prompt Cache Warm… opens the transcript's menu with Keep warm for 1 hour selected and marked "· default", and Enter starts it. The card's cache tag then reads "kept warm · …m", the status bar shows "1 kept warm, $0.00", and the menu has Stop Keeping Warm. Stop Keeping Warm puts the countdown back, removes the status bar item and takes Stop out of the menu. No claude process starts. |
| `sidebar-menu-keyboard` | With a text editor open, the keyboard is back on the session's card after Rename Session… is given up (from a right-click and from Shift+F10), saved, and saved with a search on, 4 s later too; after Keep Prompt Cache Warm… is given up and started; and after Continue in New Session with Tool or Model… is given up at its second step. It stays in the editor after a click there closes the Rename box, and the Command Palette opened over the box stays open and keeps its own Escape. After Stop Keeping Warm, which opens nothing, it is on the card if VS Code gave the page the keyboard at all (SA-538). |
| `sidebar-copy-and-reveal-log` | A card's right-click menu has Copy Session ID, Copy Resume Command, Copy Log Path and Reveal Log in File Explorer, in that order. Copy Resume Command puts `cd "<folder>" && <claudeCommand> --resume <id>` on the clipboard, Copy Log Path the log's path, and Reveal Log records one `reveal-log` for the log. Nothing is started for the session. |
| `sidebar-keep-warm-palette-and-status-bar` | Keep Session's Prompt Cache Warm… from the palette lists the warm Claude Code sessions (the scenario's and the seeded warm one, each with "cache …m left") but not a cold or a Copilot CLI one. It keeps both warm (30 min, until I stop), and the status bar reads "2 kept warm, $0.00". Clicking the status bar lists both, with "until … · $0.00 of $1.00 this run" and "until you stop · …", and Stop all ("2 kept warm, $0.00"). Picking one stops it. Stop Keeping Sessions Warm from the palette opens the same list, and Stop all ends the rest and removes the item. No claude process starts. |

Area `resume`, `test/e2e/scenarios/resume.mjs`: resuming, continuing and starting sessions, on the harness's plain
two-record sessions, one per scenario. `seed` adds a Claude Code session whose log file name has a `&` for
`resume-shell-id-refused`. The scenarios whose agent step lists agents (`continue-with-model-sidebar-menu`,
`continue-chat-here-sidebar-menu`, `send-with-model-effort-and-agent`, `new-session-palette`), and `continue-card-button`, which checks the one-click asks for none, are wrapped in `withAgents`, which writes a project agent
(`e2e-reviewer`) and a user agent (`e2e-planner`) as the scenario starts and removes them when it ends. `withCopilotAgents` does
the same with Copilot CLI's, and gives the work folder an empty `.git` meanwhile: Copilot CLI looks in a folder's parents up to
the repository's root, so without one the list would reach the real home folder. They are not
seeded for the whole run: with any agent on disk, New Session, Chat Here asks for one first, and the `chat` area's
new-session scenarios do not expect that step. Each scenario reads the terminal stub's `argv` and `cwd` (or the Claude Code stub's
`claude-code-open`) recorded since its own action. The pickers are the workbench's quick picks, clicked by their exact
labels (`choose`, `typeIn`, `cancelStep` in the module). Resume Session and the Continue commands are hidden from the
command palette (`when: false` in `package.json`), so the palette's entries here are New Claude Code Session… and
Search Sessions… (whose rows have a Resume button).

| Name | What it checks |
|---|---|
| `resume-sidebar-menu`, `resume-sidebar-card-button`, `resume-sidebar-ctrl-enter`, `resume-topbar`, `resume-search-quick-pick` | Resume Session from the sidebar's right-click menu, the card's play button, Ctrl+Enter on a card, the transcript's top bar and the Search Sessions… picker's Resume button: the terminal runs the stub with `--resume <id>` and starts in the session's folder. |
| `resume-closes-transcript-setting` | With `closeTranscriptOnResume` on, Resume in the top bar closes the transcript tab after the terminal starts. The setting is put back. |
| `resume-shell-id-refused` | A Claude Code session whose log file name, and so its id, has a `&` (written by the area's `seed`): Resume Session from the sidebar's right-click menu, the card's play button, Copy Resume Command, the transcript's Resume, and Send to this session in the Claude Code CLI each show the refusal and start no terminal; the message stays in the box. |
| `continue-sidebar-menu`, `continue-card-button`, `continue-topbar` | Continue in New Session, with `continueInNewSessionTarget` at its default (`chatHere`): the stand-in `claude` starts a new session (no `--resume`, no `--agent`) whose first turn is the handoff, the new tab takes it, and no terminal opens. The card and top-bar ones check the tooltip names Chat here; the card one runs with agents on disk (`withAgents`) and checks no picker opens. |
| `continue-same-tool-setting` | With `continueInNewSessionTarget` set to `sameTool` (put back after): the card's and an open transcript's top-bar tooltips change to the CLI wording without reopening, the card's button runs the terminal stub with `--name "Continued: <title>"` and the handoff as one argument, and the top bar's tooltip goes back to Chat here once the setting is removed. |
| `continue-with-model-sidebar-menu` | Continue in New Session with Tool or Model…: the tool, model, effort and agent pickers list what they should (the session's own model, the project and user agents), and the choices become `--model`, `--effort` and `--agent` before `--name`. |
| `continue-with-model-topbar-chevron` | The top bar's ⌄: a typed model name, effort left on Default (no `--effort`), an empty agent name goes back to the list, a typed agent name is passed. |
| `continue-with-model-defaults` | Every step on Default leaves all three flags out. |
| `continue-with-model-cancel` | Escape at the tool, model, effort, agent and typed-model steps opens nothing. |
| `continue-with-model-other-tools` | Claude Code Chat gets the handoff as a new chat (no further steps); GitHub Copilot CLI has three steps, its effort step lists Copilot CLI's own levels (None and Minimal too), its agent step is left on Default, and it gets `--model`, `--reasoning-effort`, no `--agent`, `--name` and a prompt pointing at a handoff file that holds the handoff. |
| `continue-with-model-copilot-auto` | GitHub Copilot CLI with `auto` typed as the model: the agent step comes next, with no effort step, and the terminal gets `--model auto` and no `--reasoning-effort`. |
| `continue-with-model-copilot-agent` | GitHub Copilot CLI's agent step (SA-676): Default, then the agents Copilot CLI would find, each with where its file is, none cut off, and without the one that is `user-invocable: false`. A typed name with a `&` is refused in the box; Escape goes back to the list, and the agent picked there becomes `--agent`. |
| `continue-with-model-copilot-agent-terminal-home` | The same with a `COPILOT_HOME` in VS Code's terminal setting (`terminal.integrated.env.*`), written with `${env:...}`: the personal agents are that folder's, not VS Code's own, and the terminal stub has that `COPILOT_HOME`. With `${workspaceFolder}` in it instead, no personal agents are listed and the step says why. With `COPILOT_HOME` taken away and the home folder's variable set there, they are that home folder's. |
| `continue-chat-here-sidebar-menu`, `continue-chat-here-topbar-chevron` | Chat here from the sidebar's right-click "with Tool or Model…" (with agents on disk, so its agent step lists them and the pick becomes `--agent`) and from the top bar's ⌄ (no agents, no further step): the stand-in `claude` starts with no `--resume` and its first turn is the handoff, the new tab takes that session and shows the handoff as its first prompt, and no terminal or Claude Code chat opens. The ⌄ one also checks the source tab stays open. |
| `send-to-chat-here-new-tab` | Send to New Chat here session: the same checks, with the handoff ending in the message; the box empties. The box is then sent to the CLI's same session, so the remembered target goes back to one that counts as no choice. |
| `send-to-cli-resumes-session`, `send-to-cli-with-handoff` | The message box's Send menu to the Claude Code CLI: `--resume <id> <message>`, or with "A new session, with a handoff" a handoff that ends with the message. |
| `send-to-cli-message-with-a-dash` | Send to the CLI with a list of two lines, so the message starts with `-` (SA-553): `--resume <id> -- <message>`, the `--` and the message each one argument through VS Code's own terminal. |
| `send-to-cli-message-of-one-word` | Send `update` to the CLI, the name of one of Claude Code's own commands (SA-586): `--resume <id> "update "`, one argument that keeps the space after the word through VS Code's own terminal. |
| `send-to-cli-message-in-quotes` | Send to the CLI with the message `"one two" and "three"` (SA-535). It arrives as one argument through VS Code's own terminal, which on Windows puts no quotes round an argument that starts and ends with `"`. On Windows, then New Claude Code Session with an agent whose name has `"` and `${/}`: it arrives unchanged, although VS Code fills in variables in a terminal's arguments. |
| `send-to-cli-cmd-shim` | Windows only (SA-532). Send to the CLI with a message of two lines that has `"`, `&`, `%TEMP%` and `^`, with `claudeCommand` a `.cmd` file: through npm's it arrives whole; through one written by hand it is unchanged in a file in a folder of its own, which `--add-dir` gives the session, and a notification says so. |
| `send-with-model-and-effort`, `send-with-model-effort-and-agent` | Send with a model and effort…: two steps for the same session (no agent), three for a handoff, and the flags come before the message. |
| `send-with-model-cancel` | Cancelling either step opens nothing and leaves the message in the box. |
| `send-copilot-handoff-agent`, `send-copilot-handoff-default-agent` | Send with a model and effort… to a new GitHub Copilot CLI session: the agent picked becomes `--agent`, Default passes none, and the handoff in the file ends with the message. |
| `send-copilot-resume-agent` | The same into this same Copilot CLI session: the first row keeps the session's agent, a typed name that was not found is warned about and still taken, and the terminal gets `--resume <id> --agent <name>`. |
| `send-to-claude-code-chat` | Send to the Claude Code chat: this session with the message in its input box, then a new chat with a handoff ending in it; the box empties each time. |
| `vault-server-terminal-resume` | With a throwaway agent vault given to sessions (`withAgentVault`, SA-430): Resume Session from the sidebar menu types `--mcp-config "<file>" --resume <id>`, the file an `agent-vault-<12 hex>.json` under the extension's storage, and the terminal stub's parsed `mcpConfig` is the same entry `vault-server-chat-here` checks. |
| `vault-server-new-session-terminal` | The same, for New Claude Code Session… from the palette with every default: the arguments are exactly `--mcp-config <file> --session-id <uuid>`, so the session's id is known before Claude Code writes anything, and the file holds the entry. |
| `new-session-palette`, `new-session-sidebar-plus` | New Claude Code Session… from the palette and the sidebar's +: the folder, model, effort and agent pickers (a blank session is not offered a session model), the flags only (no prompt, no name), the folder; all defaults pass no arguments. |
| `new-session-cancel` | Escape at the folder, model, effort and agent steps opens nothing. |

The folder picker's "Choose a folder…" opens the operating system's dialog, which Playwright cannot drive, so it is not covered.

Area `overview`, `test/e2e/scenarios/overview.mjs`: the Overview tab, and the cost, token, request, context and prompt-cache
figures wherever they appear. Its sessions are synthetic and seeded in two projects of their own (`overview-north` and
`overview-south`): five Claude Code sessions with known token counts, one a day old and a second today (the context
85% full, a warm 1-hour cache, an agent), one half full with an expired 5-minute cache, one nine days old, one forty,
and one on a model with no price. The module computes every expected figure from the token counts and `src/prices.json`,
and the overview scenarios narrow the page to the two projects, so the sessions of other areas do not change a total.
A third project, `overview-east`, holds one Copilot CLI session whose log records one request with its AI credits; only
`overview-copilot-cost` and `overview-source-filter` pick it. The cost label follows the sources counted in the
projects shown: "Estimated cost" or "Cost (Copilot estimated)" with Copilot CLI sessions, and "VS Code Chat not
counted" added with VS Code Chat sessions (another area's, under All projects). `kpis` reads all of them as the Cost
row, as it read the older "Claude only".
Which label goes with which sources is unit-tested in `test/costLabel.test.js`.

`openOverview` clicks the dashboard button, waits until the SessionsAI Overview tab is the active tab, and returns the
overview page only once exactly one overview page is shown: its outer iframe, the one VS Code lays over the editor, is
visible. A page found by its markup alone can be one the workbench is not showing, and a click in it is lost
(SA-264). The Projects menu is opened with `openProjectMenu`, which checks that the menu opened. If any of these
waits gives up, the error lists the editor groups, the tabs, and each overview page (shown or not, when it loaded,
whether its menu is open, whether it has focus). The overview opens in the one editor group the reset leaves, in a full
run as when run alone. Before the reset unlocked that group (SA-272, see "Between scenarios"), a full run opened it in a
second group to the right of an empty one that VS Code had locked for an earlier scenario's terminal.

| Name | What it checks |
|---|---|
| `overview-opens` | The dashboard button at the top of the sidebar opens the tab on the current workspace, with the six ranges; Open Overview from the command palette shows that tab instead of opening a second; the Projects menu offers the workspace and all projects. |
| `overview-tooltips` | The Refresh button's tooltip behaves as in `sidebar-tooltip-hover-stays`, and the overview's accessibility tree is the same as in `sidebar-tooltip-a11y-unchanged`. |
| `overview-projects` | All projects, then picking projects in the menu (search box, no-match message), pills that remove a project, clicking a project's name in the table to show just it and again to go back. |
| `overview-source-filter` | With `overview-north` and the Copilot CLI project picked: Claude only shows the first and keeps both pills, also after another range, and All brings the second back. Then Copilot CLI only, with its folder and VS Code Chat's set to one that doesn't exist: the page is empty, the chips are still there, and All undoes it. |
| `overview-totals-and-tables` | The five totals and their notes, the Projects table (sessions, prompts, cost, most expensive first) and the Models table (cost and share, no unpriced model). |
| `overview-copilot-cost` | With `overview-north` and the Copilot CLI project shown: the totals count the Copilot session at its estimate (credits / 100), the cost is labelled "Cost (Copilot estimated)" and its tooltip names both pricings, the chart says "at Claude API prices and Copilot estimates", the Models table lists `claude-sonnet-4.5` apart from Claude Code's `sonnet-4-5`, and the most expensive list has the session at its estimate. |
| `overview-cost-chart` | One bar a day, each worded with its day, cost, sessions and cost by model; the legend by model and by project, plain bars under Total; hovering a bar shows that day's breakdown. |
| `overview-ranges` | Week, month, 7, 30, 90 days and all time: the totals and the number of bars for each, with the nine- and forty-day-old sessions falling on the right sides; the range survives picking a project. In both high-contrast themes the chosen range is filled, and another under the pointer or with the keyboard is not. |
| `overview-sessions-list` | Recent and Most expensive lists with project, agent chip, prompt count and cost in the range (an unpriced session is left out of the second); clicking a row opens its transcript. |
| `overview-card-figures` | Sidebar cards: the cost; the context badge from half full, yellow from 80%; the cache countdown while warm and no badge once expired; no cost for a model with no price. |
| `overview-transcript-figures` | The tiles at the top of a transcript (context, prompt cache, cost and requests, tokens and the share read from cache), the cost breakdown row by row and its total, the top bar's copy of them, and the message box saying the context is nearly full. |
| `overview-transcript-cold-and-unpriced` | An expired cache (time since, 5-minute), a window half full not warned about, a single request worded as one, and the message box saying resuming would re-cache the whole context. |
| `overview-transcript-unpriced` | A model with no price: tokens counted, cost $0.00, and the breakdown names the model. |
| `overview-session-details-costs` | Session details lists each prompt with its cost and cost bar, and the conversation shows the same cost beside each prompt. |

Area `other-tools`, `test/e2e/scenarios/other-tools.mjs`, README's "GitHub Copilot CLI and VS Code Chat sessions too".
Its sessions are synthetic and seeded: a Copilot CLI session (`session-state/<id>/` with a view, a failing command and an
edit, two prompts, and a record type nobody knows) and a VS Code Chat session (a `.jsonl` patch log under
`workspaceStorage/<hash>/chatSessions/`, with a reading, a tool call and a custom title). Both have "otools" in their
title, and each reply has a word nothing else has. The scenarios switch every tool's chip on, search `otools` (a search
opens every group) and put the chips and the search box back, so they hold whichever areas run beside them. A second
Copilot CLI session, "Ousage Copilot estimate check", has a log that records each request's usage and AI credits (two
prompts, a subagent's request, a checkpoint), for `other-tools-copilot-usage-header`; it has no "otools" anywhere, so
the searches above still find two sessions. A third, "Orename Copilot session to rename" (a generated name,
`user_named: false`), is renamed by `other-tools-copilot-rename`, so the others keep their titles; it and the names it
gets have no "otools" either. A fourth, "Oimages Copilot picture check", has two prompts with images, for
`other-tools-copilot-prompt-images`: one whose bytes the log holds as a `session.binary_asset`, one only its file holds
(`leaf.png`, written into the session's folder by `seed`), and one whose file does not exist. A fifth, "Osubagents
Copilot run check", has two prompts whose agent started a subagent each (`task` calls with their runs' records inline,
in the shapes of `test/fixtures/copilot-cli-subagents`): an `explore` run that searched and replied, and a
`general-purpose` run whose log has no end yet, for the `other-tools-copilot-subagent-*` scenarios.

| Name | What it checks |
|---|---|
| `other-tools-sidebar-marking` | Each card names its tool (Copilot CLI, VS Code Chat) with title, branch and prompt count; the tool's chip shows just its sessions; hovering offers Resume (worded for the tool) and Continue, whose tooltip names Chat here for both, and no Open in Claude Code chat. |
| `other-tools-menu-offers` | The right-click menu offers Resume, Continue, Open Transcript, Open Raw Log and Copy Session ID for both; Copy Resume Command and Rename Session… for Copilot CLI only; Open in Claude Code Chat for neither. |
| `other-tools-copilot-transcript` | The Copilot CLI session reads as prompts and replies in order, with its tool calls (view, bash, edit), the failed one marked and showing its error, and neither the injected context nor the reasoning shown; its page has Resume for the GitHub Copilot CLI, the rename pencil, and no Open in chat. |
| `other-tools-copilot-rename` | The rename session, from its transcript's pencil: the Rename Session box names GitHub Copilot CLI, and the new name (with a `: ` and a `#`) shows on the card and the tab and is in `workspace.yaml` as `name: "…"` with `user_named: true`. Again from the card's menu, then the sidebar's Refresh: the card keeps it. With an `inuse.<pid>.lock` of a live process (the runner's) in the session folder, a third rename is refused with a toast naming `/rename`, and the file and card are unchanged. |
| `other-tools-copilot-prompt-images` | The images session's prompts read as typed, with no placeholder beside the thumbnails. The first prompt's image loads from the log's asset, the second prompt's first image from its file, and its second, whose file is gone, is the `[image]` placeholder. A click opens the one read from its file full size; Escape closes it. |
| `other-tools-copilot-usage-header` | The usage session's card shows its estimated cost with a tooltip saying so. Its transcript header has an Estimated cost tile (no "Cost at API prices") with the AI credits, requests, premium requests and subagent cost under it, the Tokens and Context tiles, a 30-minute cache; the breakdown's rows are Copilot's token types and its note says it is not your bill; each prompt's chip gives the main agent's cost and time, its tooltip saying subagents are left out and that it is an estimate; no keep-warm. |
| `other-tools-copilot-subagent-card` | The subagents session's card counts its two prompts; its transcript shows those two prompts only (no bubble for a run's prompt), the main agent's two `task` calls only, and a card per run: the `explore` one named, with its subagent pill, Haiku model chip, description, prompt, reply and Open run; the other "Subagent", with "No reply recorded.". With an `inuse.<pid>.lock` of a live process (the runner's) and a touch of the log, the second card says "Running · bash: npm run build" with a running pill, and no card has a Stop. The log and lock are put back. |
| `other-tools-copilot-agent-message` | A Copilot CLI session two agents wrote into (a background run, and one the log never started): its card's message count reads 4, "2 prompts, 2 messages from other agents"; its transcript shows each as its own row with its sender ("scout", the run's display name, then "Another agent"), the "agent message" pill and the text; the prompts are the two typed ones, and the run's brief is on its card. |
| `other-tools-copilot-subagent-open-run` | The first card's Open run opens its run's tab: its prompt, its message, its grep call and reply; the header's agent chip is `explore`; its box is off with the "has finished" reason. Back to session returns; Session details lists both runs (descriptions, and type, tool use and token counts on the first). The second run's row opens its tab, with its prompt and bash call, the box off with the reason that a Copilot CLI subagent can't be sent a message, and Stop off with its reason. |
| `other-tools-copilot-mcp-servers` | A Copilot CLI session ("Omcp Copilot notes from two servers") that called tools of two MCP servers: Session details' MCP servers section lists `team-docs-server` with ×2, then `my_wiki`, each by its own name. |
| `other-tools-vscode-chat-transcript` | The VS Code Chat session reads as prompts and replies, a file reference as code, a tool call with its hint and output; Resume is Open in Chat and Continue's tooltip names Chat here; no Claude Code buttons. |
| `other-tools-search` | A word in a reply finds each session and the card shows the highlighted passage; a prompt phrase, `source:copilot`, `source:chat` and `-source:chat` pick the right one; the word is marked in the opened chat. |
| `other-tools-copilot-resume` | Resume Session from the menu runs `<copilotCommand> --resume <id>` in the terminal, once, and starts nothing new. |
| `other-tools-copilot-continue` | With `continueInNewSessionTarget` set to `sameTool` (put back after), Continue in New Session runs the Copilot command with no `--resume`, a `--name` after the session, access to the handoff folder and a prompt pointing at a handoff file that carries the session's prompts. |
| `vault-server-copilot-continue` | The same with a throwaway agent vault given to sessions (SA-431): the line starts `--additional-mcp-config "@<file>" --session-id <uuid>`, so the new session is recorded under the id it will have, has no `--resume`, and the file holds the entry. |
| `other-tools-vscode-chat-open` | Open in Chat (hover button, and the transcript's button) says the chat belongs to another folder, offering Open Folder in New Window and Read Transcript, which opens the conversation; no terminal starts. |
| `other-tools-vscode-chat-other-folder` | With VS Code's own chat turned on for the scenario (nobody is signed in to it, and the box is never sent), a message sent from the VS Code Chat session's transcript, whose folder isn't the window's, waits in a new chat's box: the box holds the handoff, which names the folder and ends with the message, the chat has no request, and the notice says the message was not sent. The transcript tab stays open with the message still in its box, though `closeTranscriptOnResume` is on for this. Continue in New Session from the card's menu, with `continueInNewSessionTarget` set to `sameTool`, leaves its handoff in the box the same way with its own notice. |
| `other-tools-copy-and-reveal-log` | The VS Code Chat card's menu has Copy Log Path and Reveal Log in File Explorer but no Copy Resume Command. The Copilot CLI card's Copy Resume Command copies a `cd "<folder>" && … --resume <id>` line, Copy Log Path its `events.jsonl`, and Reveal Log records it; its transcript's ⌄ does the same three. Nothing is started. |
| `other-tools-quote-in-reply-offered` | A Copilot CLI reply selected offers Quote in reply, which puts `> <the reply>` and an empty line in the box. With the mouse over it, the button's background is still opaque. A VS Code Chat transcript, which has no Chat here, has no Quote in reply button at all. |
| `other-tools-chat-here-offered` | A Copilot CLI session's message-box menu starts with Chat here, chosen, then its tools, including New Chat here session; a VS Code Chat session's has no Chat here, cannot send to the same session, and has no chat bar. |

Not covered: what Continue in a new chat does in VS Code Chat itself (chat is off in the test window), and Open Folder in
New Window (it would open a second window).

Area `vault`, `test/e2e/scenarios/vault.mjs`, the guide's "The Agent Vault view". Its `seed` builds a throwaway vault,
`vault-view` in the sandbox, with the bundled core (`vendor/vault/host.cjs`) in the runner's Node, so its files are
core's own format: project `DEMO` with an item in every status, two ready items, one waiting on an open item and one
on a key that names nothing (its item deleted), an umbrella and an assigned to-do; `OTHER` with one ready story; and
`ARC`, archived. For the item panel (the guide's "The item panel"), DEMO-4 also has a markdown description, labels,
category, reporter and due date, a met dependency on DEMO-1, four comments with their authors (two HANDOFFs, written
through core's `Vault.addComment`, which takes an author), one link of every kind (synthetic files in
`vault-view-files` in the sandbox), and a taken to-do subtask, DEMO-14 (DEMO-13 was made and deleted, so an item link names a key with no item); DEMO-8 links to it. None of this changes an
item's status, readiness or group. The folder setting is never set for the whole run: each scenario sets
`claudeSessions.agentVault.folder` itself with `withSetting` and removes it, so the vault scenarios of `chat` and
`resume` are unaffected. The view is shown with the palette's Focus on Agent Vault View. Rows are found by key, never by
total counts.

| Name | What it checks |
|---|---|
| `vault-reveal-on-first-folder` | First in the area. With the view collapsed and the keyboard in an untitled editor, the folder setting goes from empty to the seeded vault. If no earlier scenario in the run has set the folder (run alone), the view is revealed: a `vaultViewRevealed` event, the pane expanded with the vault's rows, and the keyboard still in the editor. Otherwise (a full run, where `chat` set it first) the view stays collapsed, since the reveal happens once. The editor is closed afterwards. |
| `vault-ready-set` | The Ready section lists exactly the ready set core gives for the seeded vault (`listItems({ ready: true, sort: 'work' })` run in the runner), in that order; the not-ready items (waiting, umbrella, assigned) are not in it; its count and the view's "N ready" description agree. |
| `vault-status-groups` | The groups in order (Ready, In Progress, In Review, Blocked, To Do, Done, Disregard) with their counts; Done and Disregard collapsed with no rows drawn, and Done opening and closing on a click; projects in order within To Do; no archived item or chip. Each heading's icon, the same as in the tab's table. A row's type icon and priority pill (a medium one has a pill too), its assignee (the role, the full name in its tooltip), the name a screen reader hears for a row and the row's tooltip, and "waiting on 1" with each key and its status, or "no such item", in the tooltip. |
| `vault-filters` | Text narrows the rows (by assignee in any case, by key, by a label and a summary word together), an empty group is hidden, no match shows Nothing matches, Esc clears; the OTHER chip shows OTHER alone, is filled with a thick edge in both high-contrast themes while All is not, and All restores; the filter text survives the side bar being hidden and the view shown again (`getState`). |
| `vault-live-update` | A second VaultService in the runner, as an agent outside VS Code, creates a ready item and moves DEMO-4 to in review; the view shows both without a reload, then shows the vault as it was once they are put back. |
| `vault-keyboard-focus` | DEMO-7 (Blocked) has keyboard focus. An outside change to DEMO-4 redraws the view: DEMO-7 keeps focus at the same place on screen and the scroll position stays. DEMO-7 moved to in progress: the focus follows it into In Progress. A click opens DEMO-7's panel, which takes focus; another change redraws the view; Focus on Agent Vault View puts the focus back on DEMO-7. Both items are put back. |
| `vault-scroll-and-chip-kept` | On a throwaway vault of 81 items, long enough to scroll: with SA-3 focused and the list scrolled away from it, a change on disk leaves both as they were; a focused project chip keeps the focus through a change; and with SA-3's panel in front, a change, then a scroll, then Focus on Agent Vault View, the focus is on SA-3 and the list stays where it was scrolled to. Left on Ready's heading, scrolled out of view, closes Ready and brings the heading back. |
| `vault-arrow-keys-show-heading` | On the same long vault, with the list scrolled down to To Do: Down from the filter box, and Left on SA-3 in Ready, each move the keyboard to Ready's heading and scroll it into view, still open. With the heading focused and scrolled away from again, a change on disk leaves the list where it was. |
| `vault-arrow-keys-clear-heading` | On the same long vault, first with the view at its smallest height, where the heading does not stay: each key shows its row whole. Then, with the Sessions view collapsed so a heading and a row fit, each row an arrow key moves the keyboard to shows whole, clear of its group's heading at the list's top: Up from the first row that shows, Down onto a row under the heading, Down from Ready's heading scrolled away from, and Down past the bottom edge. Home and End show the first and last headings whole. Page Up and Page Down go from one end to the other, a page at a time, each time to a row or heading that shows whole. From a row's Start a Worker, Down goes to the next row and Left to its own. A change on disk leaves the list where it was with the focused row just under the heading, partly under it and wholly under it. |
| `vault-row-start-worker-keyboard` | On the same long vault, first with the view at its smallest height, then with the Sessions view collapsed: Tab and Shift+Tab between rows and their Start a Worker buttons, with the next one under the group's heading, partly or wholly, or past the bottom edge, each show it whole. At the smallest height with text in the filter box, where the list is lower than a row, each Start a Worker they reach shows whole. A press of the mouse on a row partly under the heading scrolls nothing. A change on disk leaves the keyboard on SA-20's Start a Worker and the list where it was, with the row in view, partly under the heading and out of view; with a row more above it, the button stays where it was on screen. Assigned, SA-20's row in To Do has the keyboard, and SA-21's in Blocked once it is blocked. After a change with an item's panel in front, Focus on Agent Vault View puts it back on SA-22's Start a Worker. |
| `vault-two-lines` | The view's rows with the side bar dragged to 170, 220, 300 and 450 px, in the dark, light and high-contrast themes, and in the dark one also just above each width where a row changes (201, 261 and 381 px). Each row is two lines of the same height, and no pill, icon or Start a Worker is cut or over another. The priority's word shows above 260 px and "waiting on" above 380 px, both assignees' roles from 220 px, and a short one's person at every width. A heading's band is opaque and stands out from the page, by its line in high contrast, where it stays black under the pointer. |
| `vault-row-tooltip-clear-of-row` | On a throwaway vault of one project, with the view at its smallest height and the list at four places: the pointer rests on a row until its tooltip opens. The tooltip is above or below the row, never over it, and shows whole lines only. Dragging a shortened one's scroll bar in several steps (when it has three lines or more) takes its "…" away and keeps scrolling past the first step, and the wheel over it reaches the end of its text, with the tooltip at the same place and size. A click then opens the row's item. |
| `vault-no-folder` | With the folder setting empty: "No agent vault folder is set", no filter box, a Pick Vault Folder… button (not clicked: it opens the OS folder dialog) with Create Agent Vault… beside it, and Open Setting opens the Settings editor on the folder setting. |
| `vault-not-a-vault` | A folder with no `items`: the view shows the host's reason and Open Setting. |
| `vault-open-item` | Clicking a row opens DEMO-4's item panel in one tab, and no `DEMO-4.md` editor; clicking it again opens no second tab; DEMO-7's row opens a panel of its own, with its summary. |
| `vault-item-command` | With the folder set and the view not opened, the palette's Open Agent Vault Item…, given `demo-8`, opens DEMO-8's panel (In review); given `DEMO-99`, it shows "The agent vault has no item DEMO-99." and opens nothing. |
| `vault-search-words` | The same command with words out of order (`thing FINISHED vault`) lists DEMO-2, open, then DEMO-1, done; DEMO-2's row has its summary, status and project; Enter opens its panel, which has the keyboard. |
| `vault-search-key` | `demo-1` lists DEMO-1 (done) first, then DEMO-10. `demo-` lists the open items by number with no closed one before them, which fails if VS Code stops honouring `sortByLabel` (see [vault-embed.md](vault-embed.md)). With DEMO-7's panel in front, `demo-1` and Enter bring DEMO-1's own tab back. |
| `vault-search-list-changes` | On three throwaway items made by the outside writer, with the second row chosen by Down: a change that moves another item to the top leaves the user on their row; when their own item is deleted, no row is the chosen one, and Enter opens nothing and leaves the box open. A click on another row then opens it. |
| `vault-search-closed-and-archived` | `dropped` finds DEMO-6, marked Disregarded, and a click opens it. `archived thing` finds nothing and says so, and Enter leaves the box open; `arc-1` finds ARC-1, marked as in an archived project, and Enter opens it. |
| `vault-item-fields-and-handoff` | The key above the title; DEMO-4's fields by name and in order, and their values (type, status, priority, assignee with its tooltip, label, category, reporter, due date with the file's own date in its tooltip); the pinned card is the latest HANDOFF by place (its author, text, and the ISO time in its tooltip) and comes before the description; the comments in stored order, the older HANDOFF marked "HANDOFF (earlier)"; the description's heading, list and code block, and its image drawn as a link, not an image. |
| `vault-item-look` | A nearly empty throwaway item and a full one with long names, labels and links, in dark, light and high contrast, with the panel 1200, 920 and 480 px wide: nothing past the edge, a wide table that the arrow key scrolls to its last cell at 480 px, the fields in two columns or one, a frame round each section and a line between rows, no heading in the text as large as a section's title, and in high contrast the theme's own border on each and an edge on Comment. Each field that can be changed shows it, opens with Enter, and has the keyboard again after Escape. Edit goes and comes back with its section. Deleted, the item shows its fields with nothing to edit. |
| `vault-item-related` | Depends on DEMO-1 (Done, Met), Needed by DEMO-3, Children DEMO-14, Linked from DEMO-8 (not repeated as a dependent), and the item links' statuses including "no such item"; clicking DEMO-1 opens its panel; DEMO-11's dependency on the deleted DEMO-12 shows "no such item", unmet, and is not a button. |
| `vault-item-links` | Each of DEMO-4's links, recorded and never run: the https link gives `vault-open-external`; `command:`, `evil.exe` and `evil.exe::$DATA` give a refused `vault-open` and no tab; the folder gives `reveal-log`; the description's link gives `vault-open-external`; a note and an Outlook id are not buttons; the synthetic file opens in an editor tab; back on the panel, the item link opens DEMO-7's panel. |
| `vault-item-markdown-links` | On a throwaway item, a web link and a `vscode-insider:` one, which VS Code would open and the vault's rule refuses, in the description and in a comment. A click, a Ctrl+click and Enter on each: the panel decides once, opens the web link once and not the other, and VS Code opens nothing and asks nothing (Electron's `shell.openExternal` is replaced meanwhile). |
| `vault-item-live` | An outside writer creates an item, which is opened from the view; it adds a HANDOFF comment and moves the item to in progress, and the pin and status chip update with no reload; it deletes the item, and the panel says it is no longer in the vault. |
| `vault-item-status` | On a throwaway item (made by the outside writer, deleted at the end, as are the three below): the status chip's picker lists exactly In progress, Blocked, Done and Disregarded for a to-do item, with no In review; In progress is written to disk and the chip follows. With the picker open, the outside writer moves the item to blocked: picking Done says it moved to Blocked while the picker was open, writes nothing, and the picker opens again with the moves from Blocked. The keyboard is on the status chip after a pick and after Escape; after a click on the Comments title with the picker open, it stays on that title. A pick with Enter held down makes one edit and leaves the picker closed. |
| `vault-item-priority-and-labels` | Priority set to High through its picker, on disk and on the chip. After a press on the page's scrollbar, the next picker still gives the priority chip the keyboard back. In the labels picker, opened from the second seeded label's chip, Escape leaves the keyboard on that chip. Opened from it again, that label unticked and New label… ticked, then `e2e-new` typed: on disk the labels are exactly `["e2e-keep","e2e-new"]`, the label chips follow, and the keyboard is on the Labels… chip. |
| `vault-item-assignee-and-summary` | Someone else… and a typed name assign the item; Unassigned asks first ("… holds …"): Cancel with Space held down does not open the picker again, and Unassign clears it on disk and gives the keyboard back to the assignee chip. The summary, double-clicked, edited and saved with Enter, is on disk and in the heading; a second edit left with Escape writes nothing. With the assignee picker open, a click in the Agent Vault view's search box, or in a text editor beside the panel, closes it, and the keyboard stays where the click was. |
| `vault-item-description` | In the Markdown editor: Edit starts from the stored description; the preview draws the typed heading; Save, with Enter held down, writes it, types nothing and closes the editor. A second edit: the outside writer changes the description meanwhile, the draft survives the live redraw and the text on disk shows under the editor. Save asks; after Cancel, by Ctrl+Enter and by the button, the keyboard is in the text box and typing lands in the draft; Enter or Space held down on Cancel types nothing. Overwrite writes the draft. Escape held down on the Command Palette keeps a summary's draft. |

The formatted description editor (SA-522), each on a throwaway item as above. Any of them can leave the other editor as the
one Edit opens, so a scenario goes through `editDescription(ctx, frame, mode)`, which switches when it has to.

| Name | What it checks |
|---|---|
| `vault-item-description-keys` | Ctrl+B on a chip closes the side bar, so the check can fail. In the editor, Ctrl+B, Ctrl+I, Ctrl+E and Ctrl+Alt+2 format, one Ctrl+Z undoes one step, and in a code block the keys do nothing; the side bar stays open throughout. A click, a Ctrl+click and a middle click on a link open nothing (Electron's `shell.openExternal` is replaced meanwhile) and put the caret in it. Ctrl+K shows its address, a `command:` address is refused, and Ctrl+Enter saves only the changed line. |
| `vault-item-description-saving` | With the vault's write lock held, as by another program, Save and then more typing, in the formatted editor, the Markdown one and the summary: the file gets what was sent, the editor stays open with all of it and says so, and the next Save writes the rest with no question. A draft cancelled during its save and opened again is not closed when that save lands. |
| `vault-item-text-saving-hidden` | With the vault's write lock held, a save from the formatted editor, the Markdown one and the summary, and the tab hidden or closed before it ends. Shown after it ended, the editor is closed, and stays closed in a new tab; with more typed before the tab was hidden, it is open with all of it, says what was left out, and the next Save asks nothing. Shown again, or opened in a new tab, while the save still runs, it is locked for another Save and closes when the save ends. A save refused while hidden shows its reason beside the text. |
| `vault-item-description-stray-keys` | The outside writer changes the description under a draft. Ctrl+Enter, and then Space or Enter pressed over and over until the question has an answer: the newer text stays on disk, and the draft in the editor with the keyboard. Asked again, the keyboard is on Keep Draft, and the right arrow and Enter choose Overwrite. With the page's news of the item held back from a save's answer on, Edit right after a save of the description, of the summary, and of a description whose draft was cancelled during the save, starts from the saved text, and the next save asks nothing. |
| `vault-item-description-formatted` | Bold, a heading and a link by the bar's buttons; In VS Code's dark high-contrast theme a button that is on has a border. Save, with Enter held down, writes exactly those lines, with the list still right under its line. Opened, left alone and saved after the outside writer changed the text: the newer text stays, with no question. Escape closes an untouched editor. |
| `vault-item-description-switch` | The draft goes to Markdown and back; the editor last chosen opens next. A nested list stays in Markdown with the line that would change. A table opens as Markdown though formatted was chosen, is saved unchanged, and the next plain text opens formatted. With the editor's script missing, Edit opens Markdown and says so. |
| `vault-item-description-formatted-draft` | The outside writer changes the text meanwhile: typing goes on where the caret was, Save asks, and Cancel gives the editor the keyboard. After a tab switch the draft is the same, an empty line and a typed `*` included, and undo stops at it. Overwrite writes it. |
| `vault-item-description-paste` | Ctrl+V of plain text, then of HTML with a nested list, underline, a link with parentheses and an image: on disk is a flat list, plain text and the link with its whole address. Links to `ftp:`, `tel:`, `javascript:` and a relative address come in as their text, also an `ftp:` address pasted over a selection, where an `https:` one makes a link. Typing in an `ftp:` link the file already had keeps its address. |

Comments and the write lock (SA-454), in a block of their own after the edits, each on a throwaway item as above.

| Name | What it checks |
|---|---|
| `vault-item-comment-timeline` | A made-up thread on a throwaway item, with every role and kind of comment, a role with no mark of its own, two workers on different branches, a name of one space, one that starts with an invisible mark and a long time that can't be read, over three days: each comment's mark, sentence, number and tag, the day dividers, the time's tooltip, and what a screen reader hears. In dark, light and high contrast at 920 and 480 px: nothing past the edge, each mark and day on the line, every edge visible, a comment's headings smaller than the section's title, and a wide table that the arrow key scrolls. The two comments right after one by the same author have a dot and no name, and the button that is on differs from the others in fill and border. Then a comment another writer adds leaves the draft and the keyboard in the composer, and Ctrl+Enter adds the draft at the end |
| `vault-item-comment-fold` | On a throwaway item: only the long comments are folded, with "Show the whole comment" and `aria-expanded`, and the pinned HANDOFF is whole. Tab stops on no link under the fold. Enter opens one; it stays open, and the text being read stays where it is, when a longer HANDOFF is pinned above and when the tab is hidden and shown. Folded with Enter from its end, its start is in view and the control has the keyboard |
| `vault-item-new-width` | On a throwaway item, with a long comment open and a line far into it being read: the line stays where it is in the window when the panel goes from 920 to 480 px and back, twice, which wraps the text anew and folds and unfolds the comments around it. It also stays when Ctrl+B in the panel hides and shows the side bar, when the width changes while the tab is hidden, both ways and with a HANDOFF pinned above it meanwhile, and when the tab is hidden and shown at 480 px. With text added at the start of the description while the tab is hidden, the line at the top when it is shown stays when the panel is made narrow |
| `vault-item-long-draft-place` | On a throwaway item with a description of 40 paragraphs open in the formatted editor: the paragraph typed in, the 30th, is where it was in the window after the tab is hidden and shown, at 920 px, made 480 px wide while hidden, and made wide again; so is a comment under the editor |
| `vault-item-comment-roles` | On a throwaway item: no buttons while one role has commented, then one for everyone and each role with its count. A role chosen with the keyboard shows only its comments, joined by what is shown and by day; the choice and the keyboard stay when other writers add comments, and the choice when the tab is hidden and shown. The user's own comment is in view, with everyone shown again; everyone also shows once the chosen role has no comments left |
| `vault-item-reading-place` | In a second vault, in a Git repository, with History open, what is being read stays where it is in the window: the last comment when a reply comes, with the keyboard in the empty comment box and only that box's edge in view; the box itself with a draft in it; the formatted description editor when the text changes on disk, and the end of the description when text is added after it, both with a comment in the top half of the window; the last comment when the tab is hidden and shown, where the page is long enough only with its history, also with a click on plain text before the history is there; and, when the tab is hidden and shown with no scrolling since, a comment after Escape in a long Markdown editor above the window, and the title of Comments after that section is opened |
| `vault-item-comment` | With `agentVault.commentAuthor` set to `e2e-reviewer`: the composer's button says "Comment as e2e-reviewer" and is disabled while the box is empty; a comment sent with Ctrl+Enter is on disk, exactly once, signed `e2e-reviewer` with its text, shows in Comments with that author, and the box empties. With the setting `me`: the composer says it names nobody, offers Open Setting and no send button, and Ctrl+Enter writes nothing. |
| `vault-item-unsent-text` | On a throwaway item: a comment, a summary and a description typed in the formatted editor, its tab closed right after the last key, are all there when the item is opened again, and again after Developer: Reload Window; the item's file is as it was. Cancelled and emptied, nothing comes back. A comment sent while the vault's write lock is held, its tab closed and opened again: the box has it, locked, and once the lock is free it is on disk exactly once and the box is empty. |
| `vault-item-write-waits-on-lock` | A fresh `.write-lock/` folder in the seeded vault, as another writer would hold it; High picked in the priority picker waits for it. A "Still saving …" notification shows while the lock is still there; the lock is removed after about 3 s, the priority is high on disk, the notification closes and the chip says High. The keyboard, moved to the Comments title meanwhile, stays there. |

Start a Worker with no agent (SA-530), on a vault of its own that is deleted afterwards. Its folder's name has spaces and
characters that a shell or Markdown acts on.

| Name | What it checks |
|---|---|
| `vault-worker-no-agent` | Default (no agent) picked in the agent picker, once with the worker in Chat here and once in a terminal: no `--agent`, and the whole first message is as expected, with the full path of the vault's `PROTOCOL.md` unchanged. |

Start a Worker with a project agent that is not committed (SA-594).

| Name | What it checks |
|---|---|
| `vault-worker-agent-not-committed` | The repo has one committed agent, and the project's saved agent is a new, uncommitted file whose name differs from the agent's. The start is refused with a message naming the agent and its file; the worktree is gone, from git's list too, and no session started. Once the file is committed, the same item starts as that agent. |

What a worker is given of its repo's settings files (SA-608). The repo's `settings.json` has an allow rule, an ask rule and
`bypassPermissions`; its `settings.local.json` has a hook.

| Name | What it checks |
|---|---|
| `vault-start-worker-chat-here` | With the repo trusted in the sandbox's `.claude.json`, the worker gets both rules and the hook, not the mode, and the message says so. |
| `vault-start-worker-terminal` | With the repo not trusted, it gets the ask rule and the hook only, and the message says how to trust the repo. Its `settings.local.json` also has a value of the wrong type and a broken `PreToolUse` hook (SA-614): neither is passed, the message names the file and both keys, and a warning names the lost hook. |
| `vault-start-worker-in-the-folder` | A project saved with `"worktree": false`, in a folder with no Git (SA-865). The worker starts in Chat here in the folder itself, with no question and no `--settings`, and its whole first message is as expected. A second item asks first, and Don't Start starts nothing. No `.git` and no worktree is made. |
| `vault-worker-continued` | A worker's Chat here tab is closed, and its session is opened from the sidebar and continued in Chat here, with Continue in terminal and with Resume Session (SA-604). The first start and each later one get a settings file with the ask rule and the hook. A session in a worktree made by hand gets none; in one named like a worker's, a warning says that SessionsAI has no record of it and what to do (SA-853). Before the first message the page gets the chat bar's state again with another mode, as when Claude Code has said which managed settings apply (SA-610): the draft, its caret and the open mode list with its focus stay, and the list shows the new mode. |
| `vault-worker-settings-refused` | The stand-in refuses the settings a worker's Chat here is given (SA-622). The first turn is stopped, and the tab and a warning name the key, not its value, and say that the repo's hooks and rules don't apply. A message sent after that runs to its end in the same process. |

Start a Worker in a terminal through a `.cmd` file (SA-532), on a vault of its own too. Windows only. Whatever follows an
`&` in it is `rem`, which does nothing.

| Name | What it checks |
|---|---|
| `vault-start-worker-cmd-shim` | An item whose summary has `"`, `&`, `%TEMP%` and `^`. Through npm's `.cmd`, the message, the session's name and an agent named `e2e&rem` arrive as they are. Through one written by hand, the message is in a file and the name has less in it; with the agent `e2e&rem` the start is refused, with no worktree and no terminal. |

A worker's worktree and a change of vault (SA-548), with the second vault described below.

| Name | What it checks |
|---|---|
| `vault-worker-worktree-other-vault` | A worker is started on a throwaway item of the seeded vault, and the second vault gets a finished item with the same key. With the second vault open, an offer pass does not look at the worktree, and Remove Finished Worker Worktrees… keeps it, saying its item is in another vault. Back in the seeded vault, closing the item offers it. |

Drafts and a change of vault (SA-482). Each scenario makes a second vault, `vault-view-other`, whose only item is DEMO-1,
types in DEMO-1's panel on the seeded vault and then points the folder setting at the second one. The seeded DEMO-1's
file must be unchanged at the end, and the second vault is deleted.

| Name | What it checks |
|---|---|
| `vault-item-comment-other-vault` | The typed comment stays in the box, with a line naming the vault it was started in. Ctrl+Enter asks, naming the item it would go to: Cancel writes nothing, keeps the text and gives the box the keyboard back, Add Here adds it and empties the box. A comment started after the change is added with no question. |
| `vault-item-description-other-vault` | The description draft, in the Markdown editor, stays, with the line and the new vault's own description under it. Save asks: Cancel writes nothing and keeps the draft. With the folder set back, the line goes and the draft is still there; on the second vault again, Overwrite writes it. |

Sessions and items, both ways (SA-437, the guide's "Sessions and items"), in a block of their own at the end of the area.
The seed adds a project `LINK` whose seven to-do items (LINK-1 to LINK-7) each have an assignee `core-worker@<branch>`
and a `branch` link, so their keys are known before the seed runs and none is ready, in progress or closed; LINK-1
also has a HANDOFF. Each scenario's session is a synthetic Claude Code log with a known `gitBranch`, and the runs are
synthetic subagent logs with a `vault_claim` signed `core-worker@<branch>`. The two `vault-copilot-*` scenarios
(SA-457) seed a Copilot CLI session instead (`source: 'copilot-cli'` with a `log` of its own), on no branch, whose
claim is an `agent-vault-vault_claim` call in Copilot CLI 1.0.123's record shape, in its own thread or in a `task` run. The folder is set with `withSetting` and
the Sessions view shown, which is what makes SessionsAI hold the vault for the rows.

| Name | What it checks |
|---|---|
| `vault-session-search` | The sidebar search `vault:link-5` (any case) shows only the session on LINK-5's branch, whose own tag names LINK-5 and has no second tag, and a reviewer session written during the test, which only commented on LINK-5 and is marked "touched LINK-5"; the filter help has `vault:`. A third session written during the test, in the same folder, with "reviewer" in its title and no link to LINK-5, is hidden throughout, so no check passes before the results arrive or on the words alone. With `reviewer` added it shows only the reviewer session, with `-reviewer` only the owner. Both extra logs are deleted afterwards. |
| `vault-session-row-chip` | A session on LINK-1's branch: its row's tag says `LINK-1`, To do in its tooltip, and opens LINK-1's panel. The outside writer moves LINK-1 to in progress and the tag follows with no reload; it is put back. |
| `vault-transcript-chip-and-handoff` | The same kind of session's transcript: the header chip says LINK-1 and To do; the Vault items section in Session details has the item, "Latest HANDOFF", its author and its text; the chip opens LINK-1's panel. |
| `vault-transcript-handoff-links` | The same kind of session with Session details open. LINK-1's HANDOFF has a web link and a `vscode-insider:` one, which VS Code would act on and the vault's rule refuses. A click, a Ctrl+click and Enter on each: the rule decides once, the web link opens once and the other doesn't, and VS Code opens nothing and asks nothing (Electron's `shell.openExternal` is replaced meanwhile). The same two links in a reply of the conversation still go to VS Code, not to the rule. |
| `vault-session-runs-items` | An orchestrator session on `main` with two runs that claimed LINK-2 and LINK-3: its row has "2 items" and no item tag; the tag's picker lists both, and LINK-2 opens its panel, whose Sessions row says "core-worker run in …" and "claimed"; the row opens the run's own tab, with LINK-2's chip and not LINK-3's. |
| `vault-session-items-keyboard` | The same kind of session with a text editor open: the keyboard is back on the card after Escape in the picker of its "2 items" tag, and again when Enter on the tag opened the picker. It stays in the editor after a click there closes the picker. |
| `vault-copilot-session-row-chip` | A Copilot CLI session on no branch whose own thread claimed LINK-6 through the agent vault tools, signed with LINK-6's branch: its row's tag says `LINK-6` with the item's summary in its tooltip, its transcript's header chip says LINK-6 and opens LINK-6's panel, whose Sessions section lists the session as "claimed". |
| `vault-copilot-run-chip` | A Copilot CLI session whose `task` run claimed LINK-7: its row has "1 item" and no item tag; LINK-7's panel, from the palette, lists the run as "claimed", and its row opens the run's own tab with LINK-7's chip. |
| `vault-item-sessions` | LINK-4's panel, from the palette: its Sessions section lists the run that claimed it (newer) and then the session on its branch; a reviewer session written during the test, which only commented on LINK-4, is behind "Show 1 session that only touched it" and shows as touched once toggled. The session's row opens its transcript, the run's row the run's tab. The reviewer log is deleted afterwards. |
| `vault-session-no-folder` | With the folder setting empty, a session on LINK-1's branch with a run that claimed LINK-3: no tag on its row, and no vault chip or Vault items section in its transcript. |

The `vault-tab-*` scenarios cover the guide's "The vault in an editor tab" (SA-496), on the same seeded vault. Each opens
a tab of its own, so it starts grouped by status with no sort and no filter. Those that press keys in the tab, or check
that it has the keyboard back, wait for it with `waitForKeyboard`, which reports the window's focus when it runs out.

| Name | What it checks |
|---|---|
| `vault-tab-title-icon` | The table icon in the Agent Vault view's title opens the tab: one tab, the nine columns in order, DEMO-4's cells, each open status with the same rows as the view beside it, and no archived item. Once the folder setting is removed the icon is gone. |
| `vault-tab-command` | The palette's Open Agent Vault in an Editor Tab opens it; with an item's panel in front, the command brings the same tab back, still grouped as it was. With no folder set the palette does not list it. |
| `vault-tab-sort` | Key goes ascending (DEMO-2 before DEMO-10), descending (Enter on the heading, which keeps the focus), then unsorted, with `aria-sort` and the announcement following; Updated starts with the newest; by status, Priority sorts inside To Do, and Status turns the groups around with Done and Disregard still collapsed. |
| `vault-tab-group-by-parent` | DEMO-14 comes right after DEMO-4, one level deeper, in a `treegrid`. Left goes to the parent, then closes it (it says 1 item is inside), and Right opens it. A filter that matches only DEMO-14 keeps DEMO-4 above it, dimmed and not counted. |
| `vault-tab-filter-and-closed` | By status, Done opens on a click. The text filter finds the same rows as the view's. In one list, done items are left out: a filter that also matches one says so, Show shows it, and the chip hides it again. Nothing matches and Clear Filters; the OTHER chip and All. |
| `vault-tab-open-item` | A click opens DEMO-7's panel. Back on the tab the focus is on DEMO-7, the arrows go to the group's heading and to DEMO-8, the only Tab stop in the list, and Enter opens it. Home and End go to the first and last heading. |
| `vault-tab-start-worker` | Start a Worker is on exactly the items core calls ready. Tab goes from a ready row (made by the outside writer) to its button, and Enter there starts a worker in a worktree and does not open the item. |
| `vault-tab-live-update` | On a throwaway vault of 81 items, long enough to scroll (it fails if the list can't). Sorted by Updated with a filter and the focus on SA-7, the outside writer makes an item: it comes first with no reload, SA-7 keeps the focus and its place on screen, and the sort and filter stay. Renamed out of the filter, it goes. Scrolled away from SA-7, a change on disk leaves the scroll position and the focus as they were. A focused project chip keeps the focus through a change too. Left and Right on a parent's row, and Left on a group's heading, each scrolled out of view, bring it back. |
| `vault-tab-hidden-and-back` | Grouped by parent, sorted, filtered, closed items shown, DEMO-4 closed, scrolled, the focus on DEMO-7: another tab in front takes the page away, and coming back shows all of it again. |
| `vault-tab-hidden-and-back-scrolled` | On the long vault, the focus on SA-3 and the list scrolled away from it: another tab in front, then back, and the list is scrolled to the same place with the focus on SA-3. |
| `vault-tab-not-open` | The folder setting removed with the tab open: the no-folder state, with its Create Agent Vault… button, in place of the rows. A folder with no `items`: the reason and Open Setting. The vault again: its rows, in the same tab. |
| `vault-tab-narrow` | With the side bar closed the words show and nothing scrolls sideways. With one and then two editor groups beside it: every column is still there, Type, Status and Priority as icons with their words kept for screen readers, the assignee's role alone, and at under 560 px the list scrolls sideways. |

The `vault-cards-*` scenarios cover the guide's "The items as cards" (SA-497), in the same tab. "The long vault" is the
81 items `vault-tab-live-update` uses.

| Name | What it checks |
|---|---|
| `vault-cards-switch` | The tab starts as a list. Cards shows core's columns in core's order, each with the same items as the list's group, Done and Disregard collapsed with their counts, and the list's own controls gone. DEMO-4's card has every part, DEMO-3's waits, and the ready mark and Start a Worker are on exactly the items core calls ready. No card is too short for what it says. A filter carries over to the list and back; Nothing matches and Clear Filters; the OTHER chip. In both high-contrast themes List or Cards, whichever is on, is filled and the other is not. |
| `vault-cards-open-item` | A click opens DEMO-7's panel. Back on the tab the focus is on DEMO-7, and the arrows go to its heading, the columns beside it and a collapsed column's heading. Down, End and Home move in To Do, the card with the keyboard is the only Tab stop, and Enter opens an item. |
| `vault-cards-start-worker` | Tab goes from a ready card to its button, and Enter there starts a worker in a worktree and does not open the item. |
| `vault-cards-collapsed-columns` | A vault with 600 done items: Done shows its count and no cards. Opening it takes under 1.5 seconds (it prints how long). End, Home and Up go through the long column and back to its heading, and Enter and Space there close and open it with the keyboard staying on it. The list's Done group stays collapsed, and has the Tab stop when the list has no row for the card. |
| `vault-cards-lanes` | Lane per project: each lane has its own project's cards, together the same as in one lane, under one row of headings; a collapsed column says how many are in the lane. Down goes on into the next lane, and a filter takes away a lane with no match. |
| `vault-cards-frames-and-parents` | SA-671, on a small vault of its own. A card names its parent, open or done, with a filter that hides it, renamed on disk, as "its file can't be read" while its file is broken, and as "not in the vault" once it is gone; a card with no parent has no such line. Every card is as tall as its lines make it, with its priority pill whole, and each heading lines up with its column's box: in one lane, in lanes, and beside another editor. In high contrast every box has a line, and during a drag a column that takes no drop has a dotted one. |
| `vault-cards-live-update` | On the long vault. The card with the keyboard changes column on disk: it keeps the keyboard and nothing scrolls, in view or not. One that goes into a collapsed column leaves the keyboard among the cards. A project chip, the switch, the lanes button and a column's heading each keep the keyboard through a change. A filter, the lanes, a project chip and changing layout each bring the card back into view. |
| `vault-cards-hidden-and-back` | On the long vault, with lanes, a filter, Done open, and the cards scrolled away from the one with the keyboard: another tab in front, then back, and all of it is as it was. |
| `vault-cards-narrow` | On the long vault with an editor group beside the tab: the columns keep their width and scroll sideways, no heading is cut off, and cards line up with their headings. The arrows bring the next column in. A change on disk scrolls neither way, and opening a column off to the side brings it in. |

These cover the guide's "Changing an item from its row or card" (SA-498), in the same tab. They are on the long vault, but
for `vault-tab-edit-refused`, whose own item on the seeded vault is deleted afterwards. A wait for an edit that runs out
gives the picker, the toasts, what a screen reader heard and where the keyboard is.

| Name | What it checks |
|---|---|
| `vault-tab-row-menu` | A right-click opens the five entries and takes the keyboard to its row, and Escape gives it back. Shift+F10, Change Status…: only the workflow's moves; SA-12 moves to In Progress with the keyboard on it, and a screen reader hears so. Moved back to To Do by mouse, it stays at the same height on screen. Open Item opens its panel. |
| `vault-cards-menu` | The Menu key on a card, Change Priority…. A card moved to an open column keeps the keyboard, whole on screen. Moved into the collapsed Done, the last card of a column leaves the keyboard on the column's heading, and any other on the card after it, with nothing scrolled. |
| `vault-tab-edit-refused` | The outside writer moves the item while the status picker is open: nothing is written, and the picker asks again from the new status. The folder setting changes while DEMO-1's priority picker is open, to a vault with a DEMO-1 of its own: a warning, and neither file is written. |
| `vault-tab-edit-leaves-filter` | With a filter on: SA-3 unassigned, after its question, leaves the filter, and the keyboard goes to the next row. SA-6's label unticked leaves nothing to match, and the keyboard goes to the filter box. |
| `vault-tab-nothing-matches-keyboard` | SA-509, in the list and then in the cards. The only match has the keyboard and is changed on disk, or deleted: the keyboard goes to the filter box, and stays there when a match comes back. A project chip that has the keyboard keeps it. The message's Clear Filters button keeps it through a change on disk that only raises the item count (SA-510). |

These cover the same menu on a row of the Agent Vault view (SA-513). They are on the long vault, with a text editor open
beside the view: VS Code gives the keyboard to the editor area when a picker opened from a side bar closes, which could not
show without one.

| Name | What it checks |
|---|---|
| `vault-row-menu` | A right-click: the five entries, and Escape closes the menu. Shift+F10, Change Priority…: Escape gives the keyboard back to the row and writes nothing. The menu on a ready row's Start a Worker button: High shows on both rows of the item, with the keyboard on the one in Ready. A status changed from Ready takes the keyboard to In Progress, and back to To Do it goes to the row in To Do, not the one in Ready. Open Item opens the panel. |
| `vault-row-edit-keyboard` | The keyboard is back on the row after a question given up, a name box given up, and a typed name with its question answered. It stays where the user went: in the editor after a click there closed the picker, in the editor after a click there while a write waited for the vault's lock, in the editor after a click there before a late question was answered, and in the Command Palette opened over the picker. A late question that closes another row's menu gives it back to that row, and one that closes the Command Palette to the row it was opened from. |
| `vault-row-edit-leaves-list` | Into the collapsed Done from Ready: the keyboard goes to the next row there. The only row of In Progress: to its heading. The outside writer moves the item while the status picker is open: nothing is written, and after Escape in the picker that asks again the keyboard is on the item's new row. A label unticked with a filter on: to the next row, then to the filter box when nothing is left. |

These cover the guide's "Dragging a card to another column" (SA-518), on the long vault, with Playwright's mouse. It makes
the page's own pointer events, but a real mouse can behave differently where the pointer leaves the page.

| Name | What it checks |
|---|---|
| `vault-cards-drag-status` | With the vault's write lock held by another program: SA-4 dragged to In Progress, with only In Review dimmed, In Progress outlined and no tooltip. It shows there at once, marked Saving… inside the card, with the keyboard on it and nothing written. It can't be picked up again, and SA-5 can, to Blocked. The lock gone, both are saved, the marks go, and a screen reader hears so. SA-6 dropped on the collapsed Done's heading goes once it is saved: the keyboard is on SA-7, and nothing scrolls. |
| `vault-cards-drag-refused` | A lane per project: In Review, its heading and the other project's In Progress take no drop, and its own In Progress would. The outside writer blocks SA-3 during its drag: the cards don't change until the drop, a warning says why it was refused, and SA-3 is in Blocked with the keyboard. |
| `vault-cards-drag-cancel` | Escape, also over the card itself, where the release is a click: nothing is written and no item opens. Out of the page and back with the button held, the drag goes on; let go outside it, the drag is over once the pointer is back. A click then opens the item. |
| `vault-cards-drag-scroll-and-update` | With an editor group beside the tab: held still at the bottom, the cards scroll and then stop by themselves. A change on disk waits until the drop. Held at the right edge, the cards scroll to Blocked, and the card dropped there is whole on screen with the keyboard. |

These cover the guide's "Ranking a card in its column" (SA-527), on the long vault, where two of the items have a rank and
project TWO has a second item. The order is compared with core's `boardLanes`, as another program reads the vault.

| Name | What it checks |
|---|---|
| `vault-cards-rank-drag` | With the vault's write lock held by another program: SA-2 dragged down over SA-1, with a line under it and no column outlined. It shows there at once, marked. The next drag over SA-2 has its line under it, and Escape takes that away. The lock gone, SA-2 is saved, with the keyboard, whole on screen. SA-3 goes to the top; in a gap the nearer card counts. Escape, its own place and its column's heading edit nothing. With a filter that shows two projects, SA-1 let go under the last card goes after the last of its own project, which is the end. With lanes, a card is ranked in its own lane only. |
| `vault-cards-rank-refused` | The outside writer blocks the card a dragged one is held over: the cards and the line don't change until the drop. A warning names that card, nothing is written, and the dragged one is back in its place with the keyboard. |
| `vault-cards-rank-while-saving` | With the vault's write lock held by another program: SA-2 moved down twice from the keyboard, the second time to go after SA-1, which is then dragged after SA-6, as SA-5 is next. The lock gone, the four are saved in that order, and the column is as it was drawn. |
| `vault-cards-rank-keyboard` | Four presses with Alt down make one edit, and a screen reader hears the place at each. The first place is the last upwards, and a card moved back where it was is not edited. The last card of its project does not go below another project's. Twelve presses keep the card whole on screen, and a pause saves it with Alt still down. The tab hidden, and then closed, before the pause: nothing is edited, and the tab opened again shows what the vault has. |

These cover the guide's "Filtering by type, reporter and start date" and the due dates (SA-521), the first two on a
throwaway vault of six items whose dates are counted from today, the last on the long vault.

| Name | What it checks |
|---|---|
| `vault-tab-filter-type-reporter-later` | The chips are the types the vault has, and the reporters are listed once each, whatever their case. Each filter alone, then all of them with the text: one row, the same as a card, and the same again after another tab was in front. Clear Filters clears them all and leaves the keyboard in the filter box. Nothing matches says the filters are why. The chosen reporter goes from the vault: every item shows again. |
| `vault-tab-due` | Due sorts earliest first, then latest first, with the items that have no date last both times. An overdue open item has the warning icon and says "overdue" to a screen reader; one due later and a done one do not. The same on the cards, where the date is whole and no card is too short. |
| `vault-cards-filter-while-saving` | With the vault's write lock held by another program, a card dragged to In Progress is filtered out while it is being saved, then Clear Filters: it is where it was dropped, still marked. The lock gone, it is saved. |

Area `vault-agents`, `test/e2e/scenarios/vault-agents.mjs`, the guide's "Adding agents to a repo" (SA-500),
"Tailoring the agents with Claude" (SA-867, SA-872) and "Adding another project" (SA-875). Each scenario has a
vault with one ready item and a repo with one commit, both its own (`withRepo`); the repo is the project's saved folder, so
the picker has it.

| Name | What it checks |
|---|---|
| `vault-agents-add-and-start` | From the palette, in a repo with a remote: Pull requests is the first way of working, the base branch and the test command are filled in, a confirmation that names the three files and the way, and nothing written before Add. Then the offer of the rules and of Copilot CLI's hook that ask before a merge, release or publish (SA-600, SA-888), which names both files, each rule and the hook's commands; only Add for Both writes them. The agent is saved for the project only on a click. A worker then starts from the view's button with `--agent worker`, and its `--settings` file has the rules. |
| `vault-agents-local-branches` | In a repo with no remote, Local branches is the first way of working and asking before each change the first choice for live systems. The commands box is left empty. The confirmation says both, the three files hold both texts, and the rules offered have `git merge` and none for `gh pr merge`. |
| `vault-agents-live-rules` | In a folder with no Git, asking before each change: the box for the user's own commands (SA-866) says why it refuses `git` alone and stays open. A command with a subcommand and one without get their rules in the offer, and Only Claude Code writes them and no hook. Run again, it asks for commands, and Add for Both adds the new one's rules, and a hook for it and for the two named before. With agents that leave it to the permission mode there is no box and no rule, then or later. |
| `vault-agents-no-git` | In a folder with no Git: Pull requests is refused with the reason, and Choose Another Way goes back to the question. In the folder, the first way, asks for the checks and for no branch, writes the three files, and offers no rules. The click saves the agent with `"worktree": false`, and the message comes back with Tailor with Claude…, which opens its tab with the message in the box. |
| `vault-agents-existing-kept` | From the view's **…** menu, with a `worker.md` in the repo: the confirmation says it stays, and it does; the other two are added. Not Now to the rules leaves no `settings.json`. Run again, it offers the rules once more, and after Escape says all three agents are there. |
| `vault-agents-cancel` | Escape in the folder picker, at the way of working, at the live systems, at the commands to ask about and at the base branch, and Cancel in the confirmation: each writes nothing, no `settings.json` either. |
| `vault-agents-tailor` | Tailor Agents with Claude… from the palette: a folder with no agents is refused, with Add Agents… and Pick Another Folder. In one with the three files, a tab named for the folder has the message in its box and nothing runs. Sent, it starts the stand-in there with no `--agent`. The files are as they were. |
| `vault-agents-tailor-changeover` | Tailor Agents with Claude… from the view's **…** menu, on agents of template 1 with a line of the user's own: the way of working, live systems, and the base branch and test command as the old files have them. Nothing is written before Write and Start. Then `.claude/agents-new/` has the three new files and `template-1/` the older kind without the user's line, the agents in use are as they were, and the tab has the changeover message in its box. Run again, it offers to go on, and Go On opens a second tab and writes nothing. |
| `vault-agents-add-project` | Add a Project to the Agent Vault… from the view's **…** menu: the window's folder is the first row, marked as one no project uses. A second repo is picked through Choose a folder…, in VS Code's simple dialog. The name and key start from the folder's, and `DEMO` is refused while typing. Nothing is written before Add Project; then the vault has the project and the setting its folder. Add Agents asks for neither, its confirmation says that Add also saves the worker, and the three files have the new key. The setting then has the worker, and DEMO's entry as it was. |
| `vault-agents-second-repo` | Add Agents to a Repo… in a second repo, in a vault with one project (SA-833): the window's folder is the first row, as one no project uses, and the project's repo the second, with whose it is. The second repo is taken through Choose a folder…. It then asks whose agents these are: New project for this folder… is the first row and Enter takes it, and the project's row names its folder. The name, the key and Add Project follow, and nothing is written before that. The three files have the new key and the worker is saved for it. The first repo's agents and its entry in the setting are as they were. |
| `vault-agents-move-workers` | Add Agents to a Repo… in a second repo, for the project whose folder is the first one (SA-878): the message's button is Move …'s Workers Here…, and its question names both folders. Cancel leaves the setting as it was. Run again there from the view's **…** menu, with the agents there, it offers the same, and Move Here saves. Then a run in the first repo moves them back, and its agents are as they were. |
| `vault-agents-add-project-cancel` | The same command from the palette, left at the folder, the name, the key and the first confirmation: no project file, and the same setting, each time. |
| `vault-agents-refused` | The vault's folder is refused, saying why, with nothing written. Pick Another Folder brings the picker back. |

Area `vault-create`, `test/e2e/scenarios/vault-create.mjs`, the guide's "Getting started: creating an agent vault" (SA-499). It is
an area of its own because the `vault` area's scenarios all start
from its seeded vault. Each scenario has an empty folder of its own in the sandbox (`withFolder`), no vault folder set, and
takes both vault settings away afterwards.

The runner can drive a folder dialog when VS Code draws it in the page, which `files.simpleDialog.enable` makes it do.
`withFolder` sets that, then one of SessionsAI's own settings after it, since the stub reports only those: once VS Code
has read the second it has read the first. `pickFolder` types the path and clicks the dialog's button. The dialog gives a
lower-case drive letter, so paths are compared without case.

| Name | What it checks |
|---|---|
| `vault-create-from-view` | The view's Create Agent Vault… button, an empty folder, a project whose suggested key is typed over. The confirmation names PROTOCOL.md, the project and the Git repository, and nothing is made or set before Create. After it: the vault's files in one commit, the folder setting, the view on the new vault, and `giveToSessions` unset until Turn On in the message is clicked. Add Agents… in the message after that opens its folder picker, and the window's folder goes straight on to how work is done: the project was just made, so it isn't asked for (SA-833). The commit is signed with the machine's Git name; one without is asked for it. |
| `vault-create-palette-non-empty` | The palette command and a folder with a file in it: the message names the new `agent-vault` folder, and Use a New Folder, then Create Without History, makes the vault there with no `.git`. The file is as it was. |
| `vault-create-cancel` | Escape in the folder dialog (opened from the button in the vault's editor tab), Escape at the project's name, and Cancel in the confirmation: each leaves the folder empty and the setting unset. |
| `vault-create-refused` | A folder inside a Git repository is refused with nothing in it. Pick Another Folder then takes one that is an agent vault, and Use This Vault sets the folder setting. |

## Writing a scenario

Add an entry to `scenarios` in the area's module under `test/e2e/scenarios/` (or make a new area, above):

```js
{
  name: 'my-scenario',              // what `--only my-scenario` and `npm run test:e2e -- my` match
  prompt: 'E2E my scenario',        // the session's first prompt, which is its title in the sidebar and the tab
  async run(ctx) {                  // ctx: { page, app (Playwright's Electron app), s (the sandbox), id (session id), title }
    const frame = await openTranscript(ctx);
    await chatHere(frame);
    await send(frame, HELD_REPLY);  // held until releaseReply, or a Stop
    await midReply(ctx);
    await click(ctx, '#chat-stop');
    await waitEvent(ctx.s, ctx.id, 'interrupt');
  },
}
```

Throw to fail; `assert(ok, message)` is there for that. Things to know:

- **Webviews are frames.** `frameWith(page, selector)` finds the webview frame whose document has `selector`, and
  `transcript(ctx)` the session's transcript. The transcript page is rebuilt into a new frame when its shape
  changes (a tool call does it), so look the frame up again for each step, as `liveText`, `chatState`, `logged` and
  `click` do, rather than keeping one across a reply. The page can also be rebuilt in the middle of one step, while
  a card waits beside an open diff editor, say. `click` then finds the frame again and retries, unless the click was
  already made, and `waitInTranscript(ctx, selector, what)` waits for an element the same way. Prefer them to the
  frame's own `waitForSelector` and `click`, which fail with "Frame was detached" when their frame goes.
- **The pending part's changed parts are redrawn on every streamed line.** While a reply streams, `#chat-live` gets new
  HTML with each line. The page replaces only the top-level parts whose HTML changed (SA-377), so a queued bubble that
  did not change keeps its elements, but a part that did change (the reply, a bubble whose buttons were turned off, a
  bubble that gains or loses Send now) is new each time. A Playwright click can keep finding a button that is gone by the time it
  clicks, and times out on "element was detached from the DOM, retrying". `queuedAction` in the chat area finds the
  button, checks that it shows and nothing covers it, and clicks it in one `evaluate`, which no redraw can come
  between. Do the same for a button in the pending part that a scenario presses mid-reply.
- **Opening a transcript that is open already rebuilds its page.** A click on its sidebar card renders the page
  again, so the frame `openTranscript` hands back can be the old one, and a `$eval` on it then fails with "Cannot find
  context with specified id" (SA-243). Once the tab is open, use `transcript(ctx)` rather than opening it again, and
  wrap a step that holds one frame (as `chatHere` does) in a `waitFor` that finds the frame again on each try.
- **Some state outlives a scenario.** What the extension keeps in `globalState` (the Plan usage figures, the login's
  billing, the slash commands) stays for every later scenario of the run. A scenario that changes it puts it back in a
  `finally`, as the `api-spend-` scenarios do with `backToPlan`, and a scenario that depends on it checks it first, as
  `plan-extra-usage` does before Check now.
- **The workbench is `page`.** Tabs, modals (`.monaco-dialog-box`), context menus (`.monaco-menu`) and the activity
  bar are in the main page.
- **Tooltips are `data-tip`, not `title`.** Every page hands its `title`s to the shared tooltip module, which moves
  them to `data-tip` (see [tooltips.md](tooltips.md)). Read what an element says on hover with
  `getAttribute('data-tip')`, `el.dataset.tip` or a `[data-tip^="…"]` selector.
- **Wait, do not sleep.** `waitFor(what, check, timeout)` polls; `waitEvent(s, id, name, match)` waits for the
  stand-in to record something. Events carry `i`, their position in the file, to order events from different
  processes (the chat and the terminal stub).
- **Say `quick reply` when the scenario only waits for the turn to end.** The ordinary reply takes 5.4 s, so a scenario
  about pickers, menus or start arguments sends `Say hello in Plan, quick reply.` and gets it in 0.3 s (SA-799). Leave it
  out when anything is checked or done while the reply runs: streaming, Stop, queued messages, live notices, redraws.
- **A new behaviour of the stand-in** goes in `stand-in-claude.mjs` as another script picked by a word in the message.
  Use real record shapes (from `docs/dev/claude-stream-json.md` or `test/fixtures/claude-stream/`) and synthetic text,
  never lines from a real log.

## Running it on a PR branch (reviewers)

In the PR's worktree:

```
git fetch origin
git switch --detach origin/<branch>
npm ci
npm run test:e2e -- --only <the scenarios the PR adds or touches>
```

`npm ci` is needed when the branch changed `package-lock.json`; the VS Code download is shared, so a new worktree
reuses it. Report the `Total` line. For a failure,
Read `.e2e-out/<scenario>.png` and `.e2e-out/<scenario>.events.json`, and say which step timed out (the message
names it). A PR that changes the chat's behaviour on purpose may need its scenario changed in the same PR.
