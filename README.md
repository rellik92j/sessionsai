# SessionsAI

**Find, read and pick up any Claude Code session without leaving VS Code. Your GitHub Copilot CLI and VS Code Chat sessions show up too.**

![The SessionsAI sidebar next to a transcript, with the Session details panel open](docs/images/overview.png)

[Claude Code](https://claude.com/claude-code) saves every conversation you have with it, but finding an old one means scrolling through `claude --resume` and guessing from the first line. SessionsAI adds a sidebar with all of your sessions across every project. Search everything you and Claude said, read any session as a chat, see what it cost, and resume it in one click or carry it over into a fresh session, even in a different tool.

The [user guide](docs/guide/README.md) covers every feature in detail.

## What you can do with it

### Browse and search every session

![Searching sessions for "rate limit": the matching passage under each card, and the first result open at its match](docs/images/search.png)

The sidebar shows a card for each session: its title, your latest prompt, when it happened, its git branch, what it cost and how many prompts it has. Group cards by project or by date, or show only the folders open in this window. Press `/` to search the whole conversation, not just the titles, with filters such as `"exact phrase"`, `-word`, `file:auth.ts` or `has:pr`. Right-click a file in the Explorer and choose **Search Sessions for This File** to find the sessions that worked on it.

[More about the sidebar and search →](docs/guide/sidebar-and-search.md)

### Read a session as a chat

![A transcript with an edit expanded to its diff, and Claude's reply below it with a table](docs/images/transcript.png)

Click a session to open its transcript: your prompts on the right, Claude's replies on the left, with markdown, tables and code you can copy. Tool calls are compact rows you can expand, file edits show as diffs, and subagents open as runs of their own. The **Session details** panel lists the files changed, commits, pull requests, skills and every prompt. An open transcript keeps up as the session goes on.

[More about transcripts →](docs/guide/transcripts.md)

### See what a session used and cost

![Usage stats above a transcript: context, prompt cache, cost and tokens, the cost breakdown expanded, and Plan usage with the 5-hour and weekly limits](docs/images/stats.png)

The top of each transcript shows what Claude Code's status line shows while a session runs: how full the context is, whether the prompt cache is still warm, the cost at Claude API prices and the tokens used. **Plan usage** shows your 5-hour and weekly limits, or with API or usage billing, this month's spend. If you'll come back to a session later, **Keep warm** stops its prompt cache from expiring meanwhile, so resuming stays cheap.

[More about usage, cost and Keep warm →](docs/guide/usage-and-cost.md)

### See all your sessions at a glance

![The Overview for the last 30 days: totals, cost per day split by model, and the projects and models by cost](docs/images/overview-page.png)

Click the dashboard button at the top of the sidebar to open the Overview. For a week, a month or all time it shows your total cost, sessions and prompts, a chart of cost per day split by model or project, and your most recent or most expensive sessions.

[More about the Overview →](docs/guide/usage-and-cost.md#the-overview)

### Pick up where you left off

![Continue in New Session with Tool or Model: choosing Claude Code CLI, Claude Code Chat, GitHub Copilot CLI or VS Code Chat for the new session](docs/images/continue.png)

**Resume** (▶) opens the session in a terminal beside your editor. **Continue in New Session** (⮕) starts a fresh one with a handoff of where the old one stopped, for when a session has grown too long. You can continue in another tool, model or agent, too. Or type in the message box at the bottom of a transcript, and your message goes to that session, or to a new one when that is cheaper.

[More about continuing sessions →](docs/guide/continuing-sessions.md)

### Chat in the transcript tab

![Chat here in a transcript tab: Claude asks to run a command, and the card offers Allow, Deny and Deny with note](docs/images/chat-here.png)

With **Chat here**, you talk to a Claude Code session in its transcript tab, with no terminal. The reply streams in, and you can queue messages, stop a turn, paste images and switch the model. Permission requests, plans and Claude's questions come as cards you answer in the tab. A notification tells you when a reply is done. **New Session, Chat Here** starts a brand-new session the same way.

[More about Chat here →](docs/guide/chat-here.md)

### GitHub Copilot CLI and VS Code Chat sessions too

![A GitHub Copilot CLI session read as a transcript, with Claude Code, Copilot CLI and VS Code Chat sessions in the sidebar](docs/images/copilot.png)

Your GitHub Copilot CLI sessions and VS Code Chat conversations are listed next to your Claude Code sessions, with a badge naming the tool. One search covers them all, and the source chips under the search box show one tool at a time. You can read, resume and continue them as well, and chat with a Copilot CLI session in its tab.

[More about Copilot CLI and VS Code Chat →](docs/guide/copilot-and-vscode-chat.md)

## Install

You need **VS Code 1.90 or newer**. To resume, continue and chat with Claude Code sessions, you also need the **[Claude Code CLI](https://docs.claude.com/en/docs/claude-code/setup)**, so that `claude` runs in a terminal.

The other tools are optional. Their sessions are listed whenever their logs are on your machine, but to resume or continue them you need:

- **[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli)**, so that `copilot` runs in a terminal, for Copilot CLI sessions.
- The **GitHub Copilot Chat** extension, for opening VS Code chats and continuing work in a new chat.
- The **[Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code)** extension, for **Open in Claude Code Chat** and for continuing a session in a Claude Code chat tab.

To install SessionsAI:

1. In VS Code, open the Extensions view, search for **SessionsAI**, and click **Install**. Or install it from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=rellik92j.sessionsai), or from a terminal:

   ```sh
   code --install-extension rellik92j.sessionsai
   ```

2. Click the **SessionsAI** icon in the Activity Bar.

VS Code keeps it up to date on its own. To try new features early, switch to the [pre-release version](docs/guide/pre-release-versions.md).

If you installed an earlier version from a `.vsix` file, uninstall that one first. It was published as `local.claude-sessions`, so VS Code treats it as a different extension and won't update it.

Each release's `.vsix` is also on the [Releases page](https://github.com/rellik92j/sessionsai/releases/latest), for installing with **Install from VSIX…** in the Extensions view's `…` menu.

## Privacy

SessionsAI reads the session logs that are already on your machine: Claude Code's in `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`), GitHub Copilot CLI's in `~/.copilot/session-state` (or `$COPILOT_HOME`), and VS Code Chat's in VS Code's `workspaceStorage` folders. It never deletes them.

SessionsAI itself sends nothing over the network. The tools it starts for you do: when you resume, continue or chat, keep a cache warm or check your plan usage, `claude` or `copilot` talks to its own service, just as it does in a terminal.

SessionsAI writes only these files:

- **Rename** appends one line to a Claude Code session's log, exactly as Claude Code's `/rename` does. For a GitHub Copilot CLI session it changes the name in the session's `workspace.yaml`, where Copilot CLI's `/rename` keeps it.
- A handoff or a long message for GitHub Copilot CLI goes in a file in the `claude-sessions-handoffs` folder of your temp folder, for Copilot to read.
- **Always allow in settings.local.json** on a permission card has Claude Code save that rule to the project's `.claude/settings.local.json`.

## Keyboard shortcuts

In the sidebar:

| Key | Action |
| --- | --- |
| `/` | Focus search |
| Enter (in the search box) | Open the first matching session |
| Esc (in the search box) | Clear the search |
| ↑ / ↓ | Move between sessions |
| ← / → | Collapse or expand a group |
| Enter | Open transcript |
| Ctrl+Enter (Cmd+Enter on macOS) | Resume |

In a transcript: F3 / Shift+F3 step through search matches, and Esc clears them. Ctrl+scroll (Cmd+scroll on macOS) zooms the transcript, and Ctrl+0 (Cmd+0) resets it. In the message box, Enter sends and Shift+Enter adds a line.

## Settings

The settings people change most:

| Setting | Default | What it does |
| --- | --- | --- |
| `claudeSessions.sources` | all three | Tools whose sessions a new window shows: `claude`, `copilot-cli`, `vscode-chat`. |
| `claudeSessions.currentWorkspaceOnly` | `false` | Only show sessions from the open workspace folders. |
| `claudeSessions.showThinking` | `false` | Include Claude's thinking blocks in the transcript view. |
| `claudeSessions.terminalLocation` | `editor` | Open CLI terminals as an `editor` tab or in the bottom `panel`. |
| `claudeSessions.chatPermissionMode` | `claudeCode` | The permission mode a Chat here chat starts in: by default your Claude Code settings' mode (formerly `ask`). |
| `claudeSessions.keepWarm.spendCapUsd` | `1` | The most one run of Keep warm may spend on a session, in US dollars. |

[All settings →](docs/guide/settings.md)

## Contributing

To build, test or change SessionsAI, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
