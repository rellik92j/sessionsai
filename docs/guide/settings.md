# Settings

Every SessionsAI setting starts with `claudeSessions.`. Open them with **Settings** in the sidebar's `…` menu (or **SessionsAI: Settings** in the Command Palette), which shows only SessionsAI's settings. You can also use **File > Preferences > Settings** and search for **SessionsAI**, or edit your `settings.json`.

## The sidebar

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.sources` | all three | Tools whose sessions a new window shows: `claude`, `copilot-cli`, `vscode-chat`. The source chips change this for the current window only. |
| `claudeSessions.groupBy` | `project` | Group sessions by `project` or `date`. |
| `claudeSessions.currentWorkspaceOnly` | `false` | Only show sessions from the open workspace folders. |
| `claudeSessions.hideEmptySessions` | `true` | Hide sessions with no prompts or replies. |

## Where the session logs are

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.projectsDir` | `""` | Folder with Claude Code's session logs. Empty means `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`. |
| `claudeSessions.copilotDir` | `""` | GitHub Copilot CLI's folder. Empty means `$COPILOT_HOME` or `~/.copilot`. |
| `claudeSessions.vscodeUserDir` | `""` | VS Code's user data folder, for chats. Empty means the default folders of VS Code and VS Code Insiders. |

## Resuming and continuing

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.claudeCommand` | `claude` | Command used to launch Claude Code when resuming or continuing. Chat here needs the `claude` executable itself, not an npm `.cmd` shim. For terminals, see [When `claude` is a script on Windows](continuing-sessions.md#when-claude-is-a-script-on-windows). On Windows you can use these VS Code variables after its first word, except with **Resume**: `${env:NAME}`, `${workspaceFolder}`, `${workspaceFolderBasename}`, `${/}` and `${pathSeparator}` (with several folders open, name one: `${workspaceFolder:name}`). With any other, SessionsAI may refuse to start, and says why. Unless the whole setting is a program's path, it is split at spaces, even inside quotes. So for a folder's path or name with a space, or any other variable, put the value in an environment variable, use `${env:NAME}`, and restart VS Code. |
| `claudeSessions.copilotCommand` | `copilot` | Command used to launch GitHub Copilot CLI, both when resuming or continuing in a terminal and for Chat here. If it runs a script you wrote yourself on Windows, see [When `copilot` is a script](continuing-sessions.md#when-copilot-is-a-script). |
| `claudeSessions.terminalLocation` | `editor` | Open CLI terminals as an `editor` tab or in the bottom `panel`. With `editor`, **Continue in terminal** opens its tab in the group beside the transcript. |
| `claudeSessions.continueInNewSessionTarget` | `chatHere` | Where the one-click **Continue in New Session** starts the new session: `chatHere` (a new Claude Code session in a Chat here tab) or `sameTool` (the session's own tool, as in earlier versions). **Continue in New Session with Tool or Model…** always asks. See [Where it opens](continuing-sessions.md#where-it-opens). |

## Chat here

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.chatPermissionMode` | `claudeCode` | The permission mode Chat here starts a Claude Code chat in. `claudeCode`, the default, uses the mode your Claude Code settings give (`permissions.defaultMode`, or Ask me when none sets one; managed settings included, see [Where managed settings come from](chat-here.md#where-managed-settings-come-from)), marked **(Claude Code default)** in the picker's list and tooltip; see [Permission modes and cards](chat-here.md#permission-modes-and-cards). The default used to be `ask`. Any other value starts every chat in that mode, whatever your Claude Code settings say: `ask` (Ask me), `acceptEdits`, `plan`, `auto` or `deny` (Decline prompts). It applies to chats started after you change it; the picker still changes the mode of a running chat. A session that has run before starts in the mode it was last in instead (see [Where the pickers start](chat-here.md#where-the-pickers-start)), so this decides for new sessions and for sessions with no recorded mode. **Permission Mode for New Chats…** in the sidebar's `…` menu sets it too. |
| `claudeSessions.chatEditorContext` | `true` | Send the open file and the selected lines with a Chat here message in a Claude Code session, shown first as a chip above the message box whose **×** leaves it out of the next message. What is sent: the file's path, and for a selection its line numbers and text, up to 20,000 characters. Nothing goes with a slash command or an `@` mention. See [The open file and selected lines](chat-here.md#the-open-file-and-selected-lines). |
| `claudeSessions.chatQuestionLayout` | `oneAtATime` | How a waiting card shows its questions when Claude or Copilot asks several at once: `oneAtATime`, with "1 of 3" and buttons to move between them, or `stacked`, one below the other. An open card follows a change and keeps your answers. See [Plans and questions](chat-here.md#plans-and-questions). |
| `claudeSessions.chatNotifications` | `true` | Notify when a Chat here reply finishes or a permission, plan or question card is waiting, while its transcript tab isn't the active tab of a focused window. The notification's **Show** button brings the tab back. |

## Agent vault

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.agentVault.folder` | `""` | Your agent vault's folder, with `PROTOCOL.md` at its root. Empty means none. The **Agent Vault** view shows its items. **SessionsAI: Create Agent Vault…** makes a new one and sets this. User settings only. See [Creating an agent vault](agent-vault.md#getting-started-creating-an-agent-vault) and [The Agent Vault view](agent-vault.md#the-agent-vault-view). |
| `claudeSessions.agentVault.commentAuthor` | `user` | The name your comments are signed with when you add one from an item's panel. `me` and an empty name are refused. User settings only. See [Who your comments are signed as](agent-vault.md#who-your-comments-are-signed-as). |
| `claudeSessions.agentVault.giveToSessions` | `false` | Give the Claude Code and GitHub Copilot CLI sessions SessionsAI starts the agent vault MCP server that comes with SessionsAI, as `agent-vault`, for that folder. Turning it on gives the server to both tools' sessions. This replaces any `agent-vault` server in your own Claude Code or Copilot CLI config for those sessions; sessions you start yourself and a copied resume command keep your config. User settings only. See [The agent vault server](agent-vault.md). |
| `claudeSessions.agentVault.projects` | `{}` | Where **Start a Worker** starts workers for each vault project, by project key: the repo's `folder` and the `agent` a worker starts as, such as `{ "SA": { "folder": "C:/code/my-repo", "agent": "ext-worker" } }`. `"worktree": false` marks a project whose work is done in the folder itself: its workers start there, with no worktree. [Add Agents to a Repo…](agent-vault.md#how-work-is-done-in-the-folder) saves it. [Add a Project to the Agent Vault…](agent-vault.md#adding-another-project) saves the folder and the worker of a new project. A project with no entry is asked for, with an offer to remember it here. User settings only. See [Starting a worker on an item](agent-vault.md#starting-a-worker-on-an-item). |
| `claudeSessions.agentVault.startWorkerIn` | `chatHere` | Where **Start a Worker** runs the worker, and where [Tailor Agents with Claude…](agent-vault.md#tailoring-the-agents-with-claude) opens its session: `chatHere` (a Chat here tab) or `terminal`. |
| `claudeSessions.agentVault.workerWorktree` | `true` | Start each worker in a new git worktree of the repo, under its `.claude/worktrees/`, so it never moves your own checkout to another branch. SessionsAI offers to remove one once its item is done. Off, a worker starts in the repo's folder itself, as one of a project with `"worktree": false` in `claudeSessions.agentVault.projects` always does. |
| `claudeSessions.agentVault.workerUsageWarnFiveHour` | `85` | **Start a Worker** asks first when at least this percentage of the plan's 5-hour usage window is used. `0` never asks. |
| `claudeSessions.agentVault.workerUsageWarnWeekly` | `97` | **Start a Worker** asks first when at least this percentage of the plan's weekly usage window is used. `0` never asks. |
| `claudeSessions.agentVault.offerWorkerWorktreeRemoval` | `true` | Offer to remove a worktree **Start a Worker** made once its item is done or disregarded and it has no work to lose. Nothing is removed until you click **Remove**; gitignored files in the worktree then go too. Off, **SessionsAI: Remove Finished Worker Worktrees…** still removes them. See [Removing a worker's worktree](agent-vault.md#removing-a-workers-worktree). |

## Keep warm

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.keepWarm.spendCapUsd` | `1` | The most, in US dollars at Claude API prices, that one run of **Keep prompt cache warm** may spend on refreshes for a session. Each start counts from $0, and each window counts its own refreshes. |
| `claudeSessions.keepWarm.defaultDuration` | `1h` | The duration that's already selected when the **Keep prompt cache warm** menu opens, so Enter starts it: `30m`, `1h`, `4h` or `untilStopped`. |

## Transcripts

| Setting | Default | Description |
| --- | --- | --- |
| `claudeSessions.showThinking` | `false` | Show Claude's thinking blocks in transcripts. |
| `claudeSessions.transcriptLineWidth` | `full` | How wide transcript text gets: `full` (the whole column), `comfortable` (about 95 characters) or `narrow` (about 75). Code and tool output always use the full column. |
| `claudeSessions.apiSpendLimitUsd` | `0` | For a Claude Code login billed through the Claude API, or a plan billed by usage whose spend Claude Code doesn't report: the monthly limit, in US dollars, that the spend line under a transcript's stats measures this month's spend against. `0` means no limit. See [API billing](usage-and-cost.md#api-billing-api-spend). |
| `claudeSessions.pinTranscriptHeader` | `false` | Keep a transcript's header (title, chips, stats and plan usage) in view while you scroll. The pin button in a transcript's top bar turns it on and off. |
| `claudeSessions.transcriptZoom` | `100` | How big everything in a transcript tab is drawn, in percent, from 70 to 200. Ctrl+scroll in a transcript changes it. |
| `claudeSessions.transcriptDetailsWidth` | `300` | How wide a transcript's Session details panel is, in pixels at 100% zoom. Dragging the panel's left edge changes it, and double-clicking the edge puts it back to 300. A narrower editor draws the panel narrower. See [Session details](transcripts.md#session-details). |
| `claudeSessions.reuseTranscriptTab` | `true` | Reuse one preview tab for transcripts. When off, every transcript gets its own tab. |
| `claudeSessions.closeTranscriptOnResume` | `true` | Close a transcript tab when you resume, continue or open its session from it. |
