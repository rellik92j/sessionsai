# GitHub Copilot CLI and VS Code Chat sessions

The sidebar also lists your [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli) sessions and your VS Code Chat (GitHub Copilot Chat) conversations, next to your Claude Code sessions. Each card has a badge naming its tool. You can [search](sidebar-and-search.md#search) all of them and read any of them as a [transcript](transcripts.md).

![A GitHub Copilot CLI session read as a transcript, with Claude Code, Copilot CLI and VS Code Chat sessions in the sidebar](../images/copilot.png)

## Source chips

The source chips under the search box are **All**, then one chip per tool with its session count.

- Click a chip to show only that tool's sessions, then click others to add them.
- Click a chosen chip to remove it. Removing the last one goes back to **All**.

The chips appear once more than one tool has sessions. They change the current window only. The `claudeSessions.sources` setting chooses what a new window starts with.

In the search box, `source:copilot` or `-source:chat` does the same for one search (`claude`, `copilot`, `chat`).

## Resume and continue

- **Resume** runs `copilot --resume <id>` for a Copilot CLI session.
- For a VS Code chat, the button reads **Open in Chat**. It opens the conversation in this window if the chat belongs to this window's folder. If it doesn't, you can open that folder in a new window, because VS Code shows a chat only in the window of its own folder.
- **Continue in New Session** works for these sessions too. By default it continues them in a new Claude Code session in a [Chat here](chat-here.md) tab, as it does for every session. With `claudeSessions.continueInNewSessionTarget` set to `sameTool`, a Copilot CLI session continues in a new Copilot CLI session, and a VS Code chat in a new chat in agent mode, with the handoff in the input box so you can pick a model and press Enter. See [Where it opens](continuing-sessions.md#where-it-opens). A new Copilot CLI session is named "Continued: " and the old session's title, keeping its letters, digits and plain punctuation; symbols a shell could act on, such as `$`, `%`, `!` and backticks, are left out, and the name is kept to 120 characters.
- **Continue in New Session with Tool or Model…** can move the work to another tool, for example from a Copilot chat to Claude Code. See [Continuing sessions](continuing-sessions.md#in-another-tool-or-with-another-model).
- VS Code Chat sessions have no resume command, so they offer only **Copy Log Path** and **Reveal Log in File Explorer**, not **Copy Resume Command**.
- VS Code Chat can't take a message into an existing chat, so a message typed in a VS Code chat's transcript always [starts a new session with a handoff](continuing-sessions.md#this-session-or-a-new-one). In a new VS Code chat it is sent at once only when the session's folder [is open in this window](continuing-sessions.md#vs-code-chat-and-the-sessions-folder).

To chat with a Copilot CLI session in its transcript tab, see [Chat with a Copilot CLI session](chat-here.md#chat-with-a-copilot-cli-session).

A Copilot CLI session shows its tokens and an estimated cost, from the AI credits its log records, wherever a Claude Code session shows its usage and cost. See [Copilot CLI sessions](usage-and-cost.md#copilot-cli-sessions). VS Code Chat logs record no token usage, so a VS Code chat shows none, and the [Overview](usage-and-cost.md#the-overview) labels its cost **VS Code Chat not counted** while those sessions are shown. The Overview has its own source chips.

## What's for Claude Code only

- **Open in Claude Code Chat**.
- Keep warm.
- Stopping one subagent, or sending a message to one, while it runs.

Subagents a Copilot CLI session ran show as cards in its transcript, and under Subagents in **Session details**, as a Claude Code session's do: the prompt it was given, its reply, the model it ran on, and **Open run** for its whole run. See [Subagents](transcripts.md#subagents).

A Copilot CLI session's to-do list shows in **Session details** and in its Chat here tab's to-do panel, as a Claude Code session's does, read from the session's own folder. See [The to-do list](chat-here.md#the-to-do-list).

Images attached to a Copilot CLI prompt show as thumbnails in its transcript, as a Claude Code prompt's do (see [Images](transcripts.md#images)). VS Code chats show no images.

**Rename Session…** works for Copilot CLI sessions as well, but not for VS Code chats. See [Rename a session](sidebar-and-search.md#rename-a-session).

The search filters `file:`, `skill:` and `has:` work for Claude Code and Copilot CLI sessions, not for VS Code chats. A Copilot CLI session that opened a pull request with `gh pr create` gets the pull request badge and **Open Pull Request**, as a Claude Code session does.

## Where the sessions come from

Sessions are read from `~/.copilot/session-state` (or `$COPILOT_HOME`), and from the `workspaceStorage` folders of VS Code and VS Code Insiders. To read them from somewhere else, set `claudeSessions.copilotDir` or `claudeSessions.vscodeUserDir`.

Chats from remote, WSL or SSH windows, and from other editors built on VS Code, are not included.

## What you need

Their sessions are listed whenever their logs are on your machine. To resume or continue them you need:

- **[GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli)**, so that `copilot` runs in a terminal, for Copilot CLI sessions. `claudeSessions.copilotCommand` sets the command used to launch it.
- The **GitHub Copilot Chat** extension, for opening VS Code chats and continuing work in a new chat.
