# The agent vault server

An agent vault is a folder where agents keep track of their work: the tasks, who has claimed which, and what each session handed on to the next. Agents reach it through its MCP server, under the name `agent-vault`, so their tools are `mcp__agent-vault__*` in Claude Code. SessionsAI comes with that server, so the Claude Code and GitHub Copilot CLI sessions it starts can reach your agent vault without an `agent-vault` entry in your own config.

It is off until you turn it on.

## Turning it on

1. Set `claudeSessions.agentVault.folder` to your agent vault's folder: the one with `PROTOCOL.md` at its root.
2. Turn on `claudeSessions.agentVault.giveToSessions`.

The switch covers both tools: turning it on gives the server to the Claude Code sessions and the Copilot CLI sessions SessionsAI starts.

From then on, every Claude Code process SessionsAI starts gets the server:

- **Chat here**, for every message's process, including after a model or mode change and after a rewind. **Keep prompt cache warm** gives its refreshes the server too, so they warm the same cache as the chat.
- **Resume**, **Continue in terminal**, **Send** to a terminal, **Continue in New Session** in a terminal, and **New Claude Code Session**.

And so does every Copilot CLI process SessionsAI starts:

- **Chat here**, whether the tab runs one long-lived Copilot CLI process or a process for each message.
- **Resume**, **Continue in terminal**, **Send** to a terminal, and **Continue in New Session** in Copilot CLI.

Sessions you continue in the Claude Code extension's own chat, or in VS Code Chat, do not get it.

## What it replaces

For the processes SessionsAI starts, the bundled server **replaces any `agent-vault` server in your own Claude Code or Copilot CLI config**, whichever scope it is in, without a warning. Your other MCP servers stay as they are. Sessions you start yourself keep your own config, and so does a command you copy with **Copy Resume Command**: it runs with whatever your config says.

The bundled server may be a different version from a copy of the vault you run yourself. **Session details** has an **Agent vault** section for a session SessionsAI started with the server, naming the server's version and build, the vault folder, and when SessionsAI last started the session with it. If Claude Code or Copilot CLI reported the server as anything but connected in a Chat here chat, the section says so.

## When it is not given

SessionsAI checks the folder before every start. If it is not given the server, your own `agent-vault` entry, if you have one, applies as usual, and SessionsAI says why once in each window:

- The folder setting is empty, is not an absolute path, or names a folder that does not exist.
- The folder is not a vault: it has no `items` folder.
- The vault has no `PROTOCOL.md`, so it may be your personal vault rather than an agent vault. SessionsAI asks before it gives such a vault to sessions, and remembers **Use It** for that folder.
- The path of the server's config file, under VS Code's storage for SessionsAI, has a character a shell could act on. The file's path goes on the command line SessionsAI types into a terminal, and on Copilot CLI's command line, so such a path is never used.

**Keep prompt cache warm** never asks or warns: its refreshes get the server only when a chat start would get it without a question, and otherwise go without it. The reason is written to the **SessionsAI Chat** output channel.

## Turning it off

Turn off `claudeSessions.agentVault.giveToSessions`, or empty `claudeSessions.agentVault.folder`. The next process started gets no server. A Chat here chat that is already running keeps its own until its process ends; for Copilot CLI that can be when the tab closes, since one process may serve the whole tab.

Both settings can be set only in your user settings, not in a workspace's `.vscode/settings.json`, so a folder you open cannot point your sessions at another vault.
